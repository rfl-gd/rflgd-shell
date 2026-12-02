/**
 * Platform tokens for app-to-app calls (Interop contract, V0 identity):
 * `exchangeToken` turns the person's platform access token from the shell
 * session into a short-lived JWT for one target app (RFC 8693 token exchange
 * at the platform), `verifyPlatformToken` accepts such a JWT on the target's
 * side, and `protectedResourceMetadata` is the target's RFC 9728 document that
 * names the platform as its authorization server.
 */
import type { JWTPayload } from 'jose'

import { issuerKeys, verifyWithIssuerKeys } from './issuer-keys'
import { resolveClientCredentials, TokenRequestError } from './client-credentials'
import type { ShellSession } from '../session-store'

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange'
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'

/** A cached exchanged token is reused only while it has at least this long left. */
const EXCHANGE_SKEW_MS = 30_000

/** Should the platform omit `expires_in`, assume the contract's five minutes. */
const DEFAULT_EXCHANGED_TOKEN_TTL_S = 300

/** A platform that accepts the connection but never answers must not hold up the module. */
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000

/** Clock skew between the platform and an app tolerated on `exp` (the token lives five minutes). */
const VERIFY_CLOCK_TOLERANCE_S = 30

export type TokenExchangeOptions = {
  /** The module's OIDC client; `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` when omitted. */
  issuer?: string
  clientId?: string
  clientSecret?: string
  fetch?: typeof fetch
  requestTimeoutMs?: number
}

/**
 * `resource` as sent to the platform and expected back in `aud`: an absolute
 * URL without query, fragment or trailing slash (RFC 8707 §2).
 */
export function normalizeResource(resourceUrl: string): string {
  const url = new URL(resourceUrl)
  if (url.search || url.hash) throw new TypeError('resource must not carry a query or fragment')
  return url.href.replace(/\/$/, '')
}

export type TokenExchange = {
  /**
   * A platform JWT for `resourceUrl` in the name of the session's person,
   * cached per person and resource until shortly before it expires. Throws
   * `TokenRequestError` when the platform refuses (e.g. `invalid_grant` for
   * a stale subject token — refresh the session first, as `shellInfo` does —
   * or `invalid_target` when the person has no access to the target app), and
   * with `status` 0 and code `network` when the platform cannot be reached or
   * does not answer within `requestTimeoutMs`.
   */
  exchangeToken(session: ShellSession, resourceUrl: string, options?: { scope?: string }): Promise<string>
  /**
   * `fetch` with a platform JWT for the app at `resourceUrl` in the
   * Authorization header. A 401 from the target drops the cached token and
   * tries once more with a freshly exchanged one — unless the body is a
   * `ReadableStream`, which the first attempt consumed: that 401 is returned
   * as it is. Use a string, `URLSearchParams`, `FormData` or `Blob` body when
   * the retry matters.
   */
  fetchAsPerson(session: ShellSession, resourceUrl: string, input: string | URL, init?: RequestInit): Promise<Response>
  /** Forgets every cached token (tests, sign-out). */
  reset(): void
}

/** Shared by all exchanges of a process: a module instance serves one tenant and one client. */
const TOKEN_CACHE = Symbol.for('rflgd.shell.exchanged-tokens')

type CachedToken = { token: string; expiresAt: number }

function tokenCache(): Map<string, CachedToken> {
  const holder = globalThis as { [TOKEN_CACHE]?: Map<string, CachedToken> }
  return (holder[TOKEN_CACHE] ??= new Map())
}

/**
 * Token exchange with the module's own OIDC client (`resolveClientCredentials`).
 * Keyed by the session's `sub` and the resource: the exchanged token carries no
 * more than the person's standing in this tenant, which is the same for every
 * session of the person on this instance. An incomplete client makes every
 * call reject with `TokenRequestError` `not_configured`.
 */
export function createTokenExchange(options: TokenExchangeOptions = {}): TokenExchange {
  const config = resolveClientCredentials(options)
  const doFetch = options.fetch ?? fetch
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  // The deadline is for the platform only: a target's call (an MCP tool) takes as long as the caller allows.
  const platformFetch: typeof fetch = (input, init) =>
    doFetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const cache = tokenCache()
  const keyPrefix = `${config?.issuer ?? ''}\n${config?.clientId ?? ''}\n`
  const cacheKey = (session: ShellSession, resource: string, scope?: string) =>
    `${keyPrefix}${session.sub}\n${resource}\n${scope ?? ''}`

  async function exchange(session: ShellSession, resource: string, scope?: string): Promise<CachedToken> {
    if (!config) throw new TokenRequestError('OIDC client for the token exchange is not configured', 503, 'not_configured')
    if (!session.accessToken) throw new TokenRequestError('session carries no access token', 401, 'no_subject_token')
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: session.accessToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      resource,
    })
    if (scope) body.set('scope', scope)
    let res: Response
    try {
      res = await platformFetch(`${config.issuer}/token`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`)}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body,
      })
    } catch (error) {
      // A dead network or the deadline: no HTTP status, so status 0 and one code for both.
      throw new TokenRequestError(
        `token exchange unreachable: ${error instanceof Error ? error.message : String(error)}`,
        0,
        'network',
      )
    }
    const payload = (await res.json().catch(() => ({}))) as {
      access_token?: string
      expires_in?: number
      error?: string
    }
    if (!res.ok || !payload.access_token) {
      throw new TokenRequestError(
        `token exchange failed: ${payload.error ?? res.status}`,
        res.status,
        payload.error ?? 'token_exchange',
      )
    }
    return {
      token: payload.access_token,
      expiresAt: Date.now() + (payload.expires_in ?? DEFAULT_EXCHANGED_TOKEN_TTL_S) * 1000,
    }
  }

  /** Exchanges in flight, so concurrent calls for one person and resource share a platform request. */
  const pending = new Map<string, Promise<CachedToken>>()

  async function exchangeToken(session: ShellSession, resourceUrl: string, options?: { scope?: string }) {
    const resource = normalizeResource(resourceUrl)
    const key = cacheKey(session, resource, options?.scope)
    const cached = cache.get(key)
    if (cached && cached.expiresAt - EXCHANGE_SKEW_MS > Date.now()) return cached.token
    let inFlight = pending.get(key)
    if (!inFlight) {
      inFlight = exchange(session, resource, options?.scope)
        .then((fresh) => {
          cache.set(key, fresh)
          return fresh
        })
        .finally(() => pending.delete(key))
      pending.set(key, inFlight)
    }
    return (await inFlight).token
  }

  return {
    exchangeToken,

    async fetchAsPerson(session, resourceUrl, input, init) {
      const call = async (token: string) => {
        const headers = new Headers(init?.headers)
        headers.set('authorization', `Bearer ${token}`)
        return doFetch(input, { ...init, headers })
      }
      const res = await call(await exchangeToken(session, resourceUrl))
      if (res.status !== 401 || init?.body instanceof ReadableStream) return res
      // The target refused a token we thought valid (revoked, clock skew, key
      // rotation on its side): exchange once more and retry once.
      cache.delete(cacheKey(session, normalizeResource(resourceUrl)))
      return call(await exchangeToken(session, resourceUrl))
    },

    reset() {
      for (const key of cache.keys()) if (key.startsWith(keyPrefix)) cache.delete(key)
    },
  }
}

let defaultExchange: TokenExchange | null = null
/** Memoised once the environment holds a complete client, so a later-set env is not locked out. */
const defaults = () =>
  defaultExchange ?? (resolveClientCredentials({}) ? (defaultExchange = createTokenExchange()) : createTokenExchange())

/** `exchangeToken` with the module client from the environment (design 5.5). */
export const exchangeToken: TokenExchange['exchangeToken'] = (session, resourceUrl, options) =>
  defaults().exchangeToken(session, resourceUrl, options)

/** `fetchAsPerson` with the module client from the environment. */
export const fetchAsPerson: TokenExchange['fetchAsPerson'] = (session, resourceUrl, input, init) =>
  defaults().fetchAsPerson(session, resourceUrl, input, init)

/** The person an exchanged platform token speaks for, as the target app sees it. */
export type PlatformPrincipal = {
  sub: string
  orgSlug: string
  orgRole: string | null
  /**
   * The scopes the calling app requested for this target (`scope` claim, split),
   * or null when the token carries no `scope`: the app's declared set applies
   * then, and `requiredScope` is not enforced.
   */
  scope: string[] | null
  /** OIDC client id of the calling app (`azp`). */
  azp: string
  /** Module key of the calling app as booked (`rflgd_app`), when the platform sends it. */
  app?: string
  /** The person's email and name, when the platform knows them. */
  email?: string
  name?: string
  /** The platform admin impersonating the person (`act.sub`, RFC 8693 §4.1); absent without impersonation. */
  actor?: { sub: string }
  /** Every claim of the token, for apps that need more than the typed fields. */
  claims: JWTPayload
}

export type VerifyPlatformTokenOptions = {
  /**
   * The `aud` an exchanged token may carry: this app's base URL, or a list of
   * it and the URLs callers address directly (its MCP URL). The challenge
   * names the metadata document on the first one's origin.
   */
  audience: string | string[]
  /** The platform's issuer; `OIDC_ISSUER` when omitted. */
  issuer?: string
  /** Scopes the route needs; every one must be in the token's `scope`. */
  requiredScope?: string[]
}

/**
 * `/.well-known/oauth-protected-resource` on the resource's origin. RFC 9728
 * §3.1 would append a resource path; the shell serves one document per app at
 * the origin, and an MCP URL as audience must still point callers there.
 */
export function protectedResourceMetadataUrl(resource: string): string {
  return `${new URL(normalizeResource(resource)).origin}/.well-known/oauth-protected-resource`
}

/** 401 with the `WWW-Authenticate` challenge of RFC 9728 §5.1 (and RFC 6750 §3 for a bad token). */
export function unauthorizedResponse(audience: string, error?: 'invalid_token' | 'insufficient_scope', description?: string): Response {
  const params = [`resource_metadata="${protectedResourceMetadataUrl(audience)}"`]
  if (error) params.push(`error="${error}"`)
  if (description) params.push(`error_description="${description.replace(/["\\]/g, '')}"`)
  return new Response(JSON.stringify({ error: error ?? 'unauthorized' }), {
    status: error === 'insufficient_scope' ? 403 : 401,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': `Bearer ${params.join(', ')}`,
    },
  })
}

function bearerToken(req: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')
  return match ? match[1] : null
}

function requiredString(claims: JWTPayload, name: string): string {
  const value = claims[name]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} missing`)
  return value
}

/**
 * Accepts an exchanged platform token on a request: signature against the
 * platform's JWKS, `iss`, `aud` = this app, `exp`; `sub`, `azp` and `org_slug`
 * present. Returns the person as `PlatformPrincipal`, or the 401 (403 for a
 * missing scope) `Response` the route should send as it is.
 */
export async function verifyPlatformToken(
  req: Request,
  options: VerifyPlatformTokenOptions,
): Promise<PlatformPrincipal | Response> {
  const audiences = (Array.isArray(options.audience) ? options.audience : [options.audience]).map(normalizeResource)
  const audience = audiences[0]
  const token = bearerToken(req)
  if (!token) return unauthorizedResponse(audience)

  const issuer = (options.issuer ?? process.env.OIDC_ISSUER ?? '').replace(/\/$/, '')
  if (!issuer) return unauthorizedResponse(audience, 'invalid_token', 'issuer not configured')

  let claims: JWTPayload
  try {
    claims = await verifyWithIssuerKeys(token, await issuerKeys(issuer), {
      algorithms: ['RS256'],
      typ: 'at+jwt',
      // The contract leaves a trailing slash on `aud` to the issuer; both spellings name the same resource.
      audience: audiences.flatMap((a) => [a, `${a}/`]),
      requiredClaims: ['sub', 'exp', 'azp', 'org_slug'],
      clockTolerance: VERIFY_CLOCK_TOLERANCE_S,
    })
  } catch (error) {
    return unauthorizedResponse(audience, 'invalid_token', error instanceof Error ? error.message : 'unverifiable token')
  }

  const scope = typeof claims.scope === 'string' ? claims.scope.split(' ').filter(Boolean) : null
  const missing = scope ? (options.requiredScope ?? []).filter((s) => !scope.includes(s)) : []
  if (missing.length) return unauthorizedResponse(audience, 'insufficient_scope', `scope ${missing.join(' ')} required`)

  try {
    const principal: PlatformPrincipal = {
      sub: requiredString(claims, 'sub'),
      orgSlug: requiredString(claims, 'org_slug'),
      orgRole: typeof claims.org_role === 'string' ? claims.org_role : null,
      scope,
      azp: requiredString(claims, 'azp'),
      claims,
    }
    for (const [field, claim] of [['app', 'rflgd_app'], ['email', 'email'], ['name', 'name']] as const) {
      if (typeof claims[claim] === 'string' && claims[claim]) principal[field] = claims[claim] as string
    }
    if (claims.act !== undefined) {
      if (!claims.act || typeof claims.act !== 'object') throw new Error('act malformed')
      principal.actor = { sub: requiredString(claims.act as JWTPayload, 'sub') }
    }
    return principal
  } catch (error) {
    return unauthorizedResponse(audience, 'invalid_token', error instanceof Error ? error.message : 'claims incomplete')
  }
}

export type ProtectedResourceContext = {
  /** This app's base URL (the `resource` of RFC 9728, equal to the `aud` of its tokens). */
  resource: string
  /** The platform's issuer. */
  issuer: string
  /** Coarse scopes this app's tools understand (`tools.mcp.scopes` in the manifest). */
  scopesSupported: string[]
}

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): names the platform as
 * the only authorization server, so a caller with an `authorization_servers`
 * lookup (Botspawn's platform MCP) exchanges at the platform.
 */
export function protectedResourceMetadata(req: Request, ctx: ProtectedResourceContext): Response {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405,
      headers: { 'content-type': 'application/json', allow: 'GET, HEAD' },
    })
  }
  return new Response(
    JSON.stringify({
      resource: normalizeResource(ctx.resource),
      authorization_servers: [ctx.issuer.replace(/\/$/, '')],
      scopes_supported: ctx.scopesSupported,
      bearer_methods_supported: ['header'],
    }),
    { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' } },
  )
}
