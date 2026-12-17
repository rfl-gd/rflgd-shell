import * as oauth from 'oauth4webapi'

import { actorFromClaim, impersonationFromClaim } from './auth/impersonation'
import { OIDC_STATE_COOKIE, secureCookies } from './auth/oidc-config'
import { deniedPage, providerErrorCode } from './denied-page'
import { cookieValue, deleteCookie, jsonResponse, redirectResponse } from './http'
import type { OidcContext } from './oidc-signin'
import { safeCallbackPath } from './safe-callback-path'
import type { ShellSession } from './session-store'

function clearStateCookieOn(res: Response): Response {
  deleteCookie(res, OIDC_STATE_COOKIE, { httpOnly: true, secure: secureCookies(), sameSite: 'lax', path: '/' })
  return res
}

type PkceState = { codeVerifier: string; state: string; nonce: string; callback: string }

function parseStateCookie(value: string | null): PkceState | null {
  if (value === null) return null
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(value))
    return parsed !== null && typeof parsed === 'object' ? (parsed as PkceState) : null
  } catch {
    return null
  }
}

/** Completes the authorization-code flow and saves the session through the session store. */
export async function oidcCallback(req: Request, ctx: OidcContext): Promise<Response> {
  const { env, sessions } = ctx
  const url = new URL(req.url)

  // The provider may come back without a code: `error=access_denied` when the
  // account is not a member of this service instance, `error=server_error`
  // when it is unwell. validateAuthResponse() throws on these, and an
  // unhandled throw is a 500 that swallows the one sentence the person
  // needs. Answer it before anything else — no state cookie is required to
  // say "no". Anyone can craft such a link, so the code is mapped to a known
  // one and the provider's sentence is shown only when the URL carries the
  // state this browser sent.
  const stateCookie = cookieValue(req.headers.get('cookie'), OIDC_STATE_COOKIE)
  const pkce = parseStateCookie(stateCookie)

  const providerError = url.searchParams.get('error')
  if (providerError) {
    const urlState = url.searchParams.get('state')
    const stateMatches = typeof pkce?.state === 'string' && pkce.state !== '' && pkce.state === urlState
    const description = stateMatches ? url.searchParams.get('error_description') : null
    return clearStateCookieOn(deniedPage(providerErrorCode(providerError), description))
  }

  if (stateCookie === null) return jsonResponse({ error: 'missing-state' }, 400)
  if (pkce === null) return jsonResponse({ error: 'corrupt-state' }, 400)

  const issuerUrl = new URL(env.issuer)
  const as = await oauth.discoveryRequest(issuerUrl, { algorithm: 'oidc' }).then((r) =>
    oauth.processDiscoveryResponse(issuerUrl, r),
  )
  const client: oauth.Client = { client_id: env.clientId }
  const clientAuth = oauth.ClientSecretBasic(env.clientSecret)

  const params = oauth.validateAuthResponse(as, client, url, pkce.state)

  // The provider issued a code and may still refuse to exchange it. Seen live:
  // after an "Einloggen als" session ended, the browser's provider session
  // still belonged to the impersonated account, every code was minted for it,
  // and every exchange came back invalid_grant — an unhandled throw, so a bare
  // 500 on each reload.
  let result: Awaited<ReturnType<typeof oauth.processAuthorizationCodeResponse>>
  try {
    const tokenResponse = await oauth.authorizationCodeGrantRequest(
      as, client, clientAuth, params, env.redirectUri, pkce.codeVerifier,
    )
    result = await oauth.processAuthorizationCodeResponse(as, client, tokenResponse, {
      expectedNonce: pkce.nonce,
      requireIdToken: true,
    })
  } catch (error) {
    if (!(error instanceof oauth.ResponseBodyError)) throw error
    return clearStateCookieOn(deniedPage(error.error, error.error_description ?? null))
  }

  const claims = oauth.getValidatedIdTokenClaims(result)
  if (!claims) return jsonResponse({ error: 'no-id-token' }, 400)
  const email = typeof claims.email === 'string' ? claims.email : null
  if (!email) return jsonResponse({ error: 'no-email-claim' }, 400)

  const accessToken = typeof result.access_token === 'string' ? result.access_token : null
  const refreshToken = typeof result.refresh_token === 'string' ? result.refresh_token : null
  const accessTokenExpiresAt =
    typeof result.expires_in === 'number'
      ? Math.floor(Date.now() / 1000) + result.expires_in
      : null

  // Membership/workspace claims (present when the rflgd:memberships scope was
  // requested). Persisted into the session so consumers can gate features
  // via accessibleServices without a /api/shell/me roundtrip.
  const asString = (v: unknown): string | null => (typeof v === 'string' ? v : null)
  const accessibleServices = Array.isArray(claims.accessible_services)
    ? (claims.accessible_services as unknown[]).filter((s): s is string => typeof s === 'string')
    : null

  const session: ShellSession = {
    sub: String(claims.sub),
    email,
    name: typeof claims.name === 'string' ? claims.name : null,
    accessToken,
    refreshToken,
    accessTokenExpiresAt,
    emailVerified: typeof claims.email_verified === 'boolean' ? claims.email_verified : null,
    tenantId: asString(claims.tenant_id),
    tenantSlug: asString(claims.tenant_slug),
    orgSlug: asString(claims.org_slug),
    orgRole: asString(claims.org_role),
    platformRole: asString(claims.platform_role),
    accessibleServices,
    sid: asString(claims.sid),
    // On the platform's clock, like a logout token's `iat` it is compared with.
    signedInAt: typeof claims.iat === 'number' ? claims.iat * 1000 : Date.now(),
    // Present while a platform admin acts as this person: pins the session to
    // that impersonation (see isImpersonationMismatch) and names the admin.
    impersonation: impersonationFromClaim(claims.rflgd_impersonation),
    act: actorFromClaim(claims.act),
  }

  // Checked again here: the state cookie is the browser's to change.
  const origin = env.baseUrl || url.origin
  const target = safeCallbackPath(typeof pkce.callback === 'string' ? pkce.callback : null, origin)
  const res = clearStateCookieOn(redirectResponse(new URL(target, origin)))
  return sessions.save(req, session, res)
}
