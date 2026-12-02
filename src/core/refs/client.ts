/**
 * `resolveRef(session, ref)`: asks the app a reference points at what it is,
 * in the name of the session's person. The target's base URL in this tenant
 * comes from the person's shell info (`{platform}/api/shell/me`, the ready
 * bookings); the call carries a platform token exchanged for that base URL.
 * Answers and the booking list are cached for a minute per person.
 */

import { resolveClientCredentials } from '../auth/client-credentials'
import { createTokenExchange, normalizeResource, type TokenExchange, type TokenExchangeOptions } from '../auth/platform-token'
import { httpUrl } from '../palette/palette'
import type { ShellSession } from '../session-store'
import { buildRef, parseRef, RefError } from './ref'
import type { ResolvedRef } from './resolve'

export const RESOLVE_CACHE_MS = 60_000

/** At most this many answers (and booking lists) are kept; beyond it the oldest entry goes first. */
export const MAX_CACHED_REFS = 10_000

export type ResolveRefOptions = TokenExchangeOptions & {
  /** The exchange to use; one from `options` (or the environment) otherwise. */
  exchange?: TokenExchange
}

const CACHE = Symbol.for('rflgd.shell.resolved-refs')

type Cached<T> = { value: T; expiresAt: number }
type Caches = { refs: Map<string, Cached<ResolvedRef | null>>; apps: Map<string, Cached<Map<string, string>>> }

function caches(): Caches {
  const holder = globalThis as { [CACHE]?: Caches }
  return (holder[CACHE] ??= { refs: new Map(), apps: new Map() })
}

/** Forgets every cached answer and booking list. For tests, sign-out. */
export function clearResolveCache(): void {
  caches().refs.clear()
  caches().apps.clear()
}

function fresh<T>(entry: Cached<T> | undefined): entry is Cached<T> {
  return entry !== undefined && entry.expiresAt > Date.now()
}

/** Re-inserts `key` (insertion order is time order), drops expired entries and caps the size, like the event dedup. */
function remember<T>(cache: Map<string, Cached<T>>, key: string, value: T): void {
  cache.delete(key)
  cache.set(key, { value, expiresAt: Date.now() + RESOLVE_CACHE_MS })
  for (const [k, entry] of cache) {
    if (fresh(entry) && cache.size <= MAX_CACHED_REFS) break
    cache.delete(k)
  }
}

type Booking = { service?: unknown; status?: unknown; url?: unknown }

/** App key → base URL of the ready bookings the person sees, from the platform's shell info. */
async function appBaseUrls(session: ShellSession, platformUrl: string, doFetch: typeof fetch): Promise<Map<string, string>> {
  const cached = caches().apps.get(session.sub)
  if (fresh(cached)) return cached.value
  if (!session.accessToken) throw new RefError('session carries no access token', 401, 'no_subject_token')
  const res = await doFetch(`${platformUrl}/api/shell/me`, {
    headers: { authorization: `Bearer ${session.accessToken}`, accept: 'application/json' },
    cache: 'no-store',
  })
  if (res.status === 401) throw new RefError('platform refused the session; refresh it first', 401, 'unauthorized')
  if (!res.ok) throw new RefError(`shell info failed (${res.status})`, res.status, 'platform_failed')
  const info = (await res.json().catch(() => ({}))) as { bookings?: unknown }
  const urls = new Map<string, string>()
  for (const booking of Array.isArray(info.bookings) ? (info.bookings as Booking[]) : []) {
    const url = httpUrl(booking.url)
    if (booking.status === 'ready' && typeof booking.service === 'string' && url) {
      urls.set(booking.service, normalizeResource(new URL(url).origin + new URL(url).pathname))
    }
  }
  remember(caches().apps, session.sub, urls)
  return urls
}

/**
 * The entity `ref` points at as the person may see it, or null when the owning
 * app answers 404 `not_found` (unknown, or no right: the contract keeps them
 * apart from nobody). Throws `RefError`: `invalid_ref`; `unknown_route` (404)
 * when the app answers another 404 (no resolve route, not cached); `foreign_tenant` (400) when the
 * session's tenant is not the reference's, without a request; `unknown_app`
 * (404) when the tenant has no ready booking of that app; `unauthorized` (401)
 * when the platform refuses the session's access token (refresh it first);
 * the target's own 400/401/403 as its `error` code; `not_configured` (503)
 * without a module client. The exchange's `TokenRequestError` passes through.
 */
export async function resolveRef(session: ShellSession, ref: string, options: ResolveRefOptions = {}): Promise<ResolvedRef | null> {
  const parsed = parseRef(ref)
  if (session.orgSlug && session.orgSlug !== parsed.tenant) {
    throw new RefError(`ref names tenant ${parsed.tenant}, the session is in ${session.orgSlug}`, 400, 'foreign_tenant')
  }
  const canonical = buildRef(parsed)
  const key = `${session.sub}\n${canonical}`
  const cached = caches().refs.get(key)
  if (fresh(cached)) return cached.value

  const config = resolveClientCredentials(options)
  if (!config) throw new RefError('OIDC client for the token exchange is not configured', 503, 'not_configured')
  const doFetch = options.fetch ?? fetch
  const baseUrl = (await appBaseUrls(session, config.baseUrl, doFetch)).get(parsed.app)
  if (!baseUrl) throw new RefError(`no ready booking of app ${parsed.app} in this tenant`, 404, 'unknown_app')

  const exchange = options.exchange ?? createTokenExchange(options)
  const res = await exchange.fetchAsPerson(session, baseUrl, `${baseUrl}/api/rflgd/resolve?ref=${encodeURIComponent(canonical)}`, {
    headers: { accept: 'application/json' },
    cache: 'no-store',
  })
  const body = (await res.json().catch(() => ({}))) as Partial<ResolvedRef> & { error?: unknown }
  if (res.status === 404) {
    // Only the route's own 404 means "unknown or not visible"; an HTML 404 is an app without the route.
    if (body.error !== 'not_found') throw new RefError(`app ${parsed.app} offers no resolve route`, 404, 'unknown_route')
    remember(caches().refs, key, null)
    return null
  }
  if (!res.ok) {
    throw new RefError(`resolve failed (${res.status})`, res.status, typeof body.error === 'string' ? body.error : 'resolve_failed')
  }
  // Rendered as a link by the caller: a neighbour app's answer may not smuggle in a `javascript:` or relative URL.
  const url = httpUrl(body.url)
  if (typeof body.title !== 'string' || !url) {
    throw new RefError('target answered no resolved reference with an http(s) url', res.status, 'invalid_response')
  }
  const resolved: ResolvedRef = { ref: canonical, kind: parsed.kind, title: body.title, url }
  if (typeof body.summary === 'string') resolved.summary = body.summary
  if (typeof body.updatedAt === 'string') resolved.updatedAt = body.updatedAt
  remember(caches().refs, key, resolved)
  return resolved
}
