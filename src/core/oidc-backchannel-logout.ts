import type { JWTPayload } from 'jose'

import type { OidcEnv } from './auth/oidc-config'
import { issuerKeys, type IssuerKeys, verifyWithIssuerKeys } from './auth/issuer-keys'
import { recordLogout } from './auth/revocations'
import { jsonResponse } from './http'

export type BackchannelLogoutContext = { env: OidcEnv }

/** The event a logout token must carry (OpenID Connect Back-Channel Logout 1.0, §2.4). */
export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout'

/** How far a logout token's `iat` may be from now, in seconds. */
export const LOGOUT_TOKEN_MAX_SKEW = 300

/** A logout token is a few hundred bytes; anything far larger is not one. */
const MAX_BODY_BYTES = 64 * 1024

async function verifyLogoutToken(token: string, verifier: IssuerKeys, audience: string): Promise<JWTPayload> {
  return verifyWithIssuerKeys(token, verifier, {
    audience,
    typ: 'logout+jwt',
    requiredClaims: ['iat', 'exp', 'jti'],
    clockTolerance: LOGOUT_TOKEN_MAX_SKEW,
  })
}

function invalid(reason: string): Response {
  console.warn(`backchannel-logout refused: ${reason}`)
  return jsonResponse({ error: 'invalid_request' }, 400)
}

/** The checks of §2.6 beyond signature, `iss` and `aud`. Returns the reason a token fails, or null. */
function logoutClaimsProblem(claims: JWTPayload, now: number): string | null {
  if (typeof claims.iat !== 'number') return 'no iat'
  if (Math.abs(now - claims.iat) > LOGOUT_TOKEN_MAX_SKEW) return 'iat out of range'
  const events = claims.events
  if (!events || typeof events !== 'object' || !(BACKCHANNEL_LOGOUT_EVENT in events)) return 'no logout event'
  if ('nonce' in claims) return 'nonce present'
  if (typeof claims.jti !== 'string' || claims.jti.length === 0) return 'no jti'
  const hasSid = typeof claims.sid === 'string' && claims.sid.length > 0
  const hasSub = typeof claims.sub === 'string' && claims.sub.length > 0
  if (!hasSid && !hasSub) return 'neither sid nor sub'
  return null
}

/**
 * `POST /api/oidc/backchannel-logout`: the platform names a provider session
 * (`sid`) or a person (`sub`) whose sessions in this module end now. Every
 * later session read refuses them (see `revocations`). Answers 200 with
 * `Cache-Control: no-store`, or 400 for a token that fails validation.
 */
export async function backchannelLogout(req: Request, ctx: BackchannelLogoutContext): Promise<Response> {
  if (req.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405)

  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return invalid('body too large')
  const body = await req.text().catch(() => '')
  if (body.length > MAX_BODY_BYTES) return invalid('body too large')
  const form = new URLSearchParams(body)
  const token = form.get('logout_token')
  if (!token) return invalid('no logout_token')

  let verifier: IssuerKeys
  try {
    verifier = await issuerKeys(ctx.env.issuer)
  } catch (error) {
    console.warn('backchannel-logout: issuer discovery failed', error instanceof Error ? error.message : error)
    return jsonResponse({ error: 'temporarily_unavailable' }, 503)
  }

  let claims: JWTPayload
  try {
    claims = await verifyLogoutToken(token, verifier, ctx.env.clientId)
  } catch (error) {
    return invalid(error instanceof Error ? error.message : 'unverifiable token')
  }

  const problem = logoutClaimsProblem(claims, Math.floor(Date.now() / 1000))
  if (problem) return invalid(problem)

  // Dated by the token, not by its arrival: a session that signed in again
  // after the platform issued the logout (the push may arrive later) stays,
  // and a replayed token cannot reach sessions newer than the original. Both
  // this and a session's `signedInAt` (its ID token's `iat`) are on the
  // platform's clock, so the module's clock does not matter. The end of the
  // issuing second errs towards ending a session (one silent re-sign-in).
  recordLogout(
    {
      sid: typeof claims.sid === 'string' ? claims.sid : null,
      sub: typeof claims.sub === 'string' ? claims.sub : null,
    },
    (claims.iat as number) * 1000 + 999,
  )
  const res = new Response(null, { status: 200 })
  res.headers.set('Cache-Control', 'no-store')
  return res
}
