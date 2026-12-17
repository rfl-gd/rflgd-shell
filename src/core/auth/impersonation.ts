import { decodeJwt } from 'jose'

/**
 * Platform impersonation ("Einloggen als") as a module sees it.
 *
 * While a platform admin acts as a customer, the platform keeps the signed
 * cookie `rflgd-impersonation` on the registrable domain (`.rfl.gd`), so every
 * module host receives it with each request. A module session minted during an
 * impersonation carries the impersonation's `jti` (from the ID token's
 * `rflgd_impersonation` claim). Comparing the two tells a module, on every
 * request and without asking the platform, when its session belongs to a
 * different identity than the browser now has: an impersonation started,
 * switched or ended. The session is then not used, and the module signs in
 * again; the platform decides who that is.
 *
 * The cookie is read without verifying its signature: the module does not hold
 * the platform's key. It therefore only ever causes a fresh sign-in, never an
 * identity, and it cannot keep a session alive: an impersonated session also
 * ends at the expiry the platform signed into it. A cookie issued in the
 * future is ignored, so a planted one cannot make every sign-in look stale.
 *
 * This is the module-side end of a session the platform no longer stands
 * behind; the in-memory back-channel registry (`revocations`) is not the only
 * path. It survives restarts and works across replicas, because the browser
 * brings the state along.
 */

/**
 * Tolerance for clocks: the platform's (cookie, ID token) against the module's.
 * Expiry checks wait this long, so a module whose clock runs ahead does not
 * refuse tokens the platform still issues for the impersonation.
 */
export const MAX_SKEW_MS = 5 * 60_000
const EXPIRY_GRACE_MS = 60_000

/** Name of the platform's impersonation cookie. */
export const IMPERSONATION_COOKIE = 'rflgd-impersonation'

/** The impersonation a module session was minted in (`rflgd_impersonation` claim). */
export type SessionImpersonation = {
  /** Id of the impersonation; null from platforms that do not send it yet. */
  jti: string | null
  /** Platform user id of the admin acting as the person. */
  adminUserId: string | null
  /** Platform tenant id the impersonation targets. */
  tenantId: string | null
  /** Unix ms when the impersonation runs out (as minted; an extension moves it on the platform). */
  expiresAt: number | null
}

/** The impersonator per RFC 8693 §4.1 (`act` claim). */
export type SessionActor = { sub: string }

/** What a module can read from the platform's impersonation cookie. */
export type ImpersonationCookie = {
  jti: string
  tenantId: string
  /** Unix ms. */
  expiresAt: number
  /** Unix ms when the platform issued the cookie (its `iat`), on the platform's clock. */
  issuedAt: number | null
}

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : typeof value === 'number' ? String(value) : null

/** The `rflgd_impersonation` claim as a session marker, or null when the claim is absent or malformed. */
export function impersonationFromClaim(claim: unknown): SessionImpersonation | null {
  if (!claim || typeof claim !== 'object') return null
  const c = claim as Record<string, unknown>
  return {
    jti: str(c.jti),
    adminUserId: str(c.admin_user_id),
    tenantId: str(c.tenant_id),
    expiresAt: typeof c.expires_at === 'number' ? c.expires_at : null,
  }
}

/** A marker as stored in the session cookie (the shape `impersonationFromClaim` returns), or null. */
export function storedImpersonation(value: unknown): SessionImpersonation | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  return {
    jti: str(v.jti),
    adminUserId: str(v.adminUserId),
    tenantId: str(v.tenantId),
    expiresAt: typeof v.expiresAt === 'number' ? v.expiresAt : null,
  }
}

/** The `act` claim, or null. */
export function actorFromClaim(claim: unknown): SessionActor | null {
  if (!claim || typeof claim !== 'object') return null
  const sub = str((claim as { sub?: unknown }).sub)
  return sub ? { sub } : null
}

function cookieValue(cookieHeader: string | null, name: string): string | null {
  const start = `${name}=`
  for (const part of (cookieHeader ?? '').split(';')) {
    const trimmed = part.trim()
    if (trimmed.startsWith(start)) return trimmed.slice(start.length)
  }
  return null
}

/** The platform's impersonation cookie from a `Cookie` header, unverified; null when absent or malformed. */
export function readImpersonationCookie(
  cookieHeader: string | null,
  now: number = Date.now(),
): ImpersonationCookie | null {
  const raw = cookieValue(cookieHeader, IMPERSONATION_COOKIE)
  if (!raw) return null
  try {
    const claims = decodeJwt(decodeURIComponent(raw))
    const jti = str(claims.jti)
    const tenantId = str(claims.target_tenant_id)
    const expiresAt = claims.expires_at
    if (!jti || !tenantId || typeof expiresAt !== 'number') return null
    const issuedAt = typeof claims.iat === 'number' ? claims.iat * 1000 : null
    // Issued in the future: forged (the platform signs with its own clock).
    // Such a cookie would make every later sign-in look older than it.
    if (issuedAt !== null && issuedAt > now + MAX_SKEW_MS) return null
    return { jti, tenantId, expiresAt, issuedAt }
  } catch {
    return null
  }
}

/**
 * Whether the platform's cookie can reach this module at all: the platform
 * sets it on the parent domain of its issuer host (`app.rfl.gd` → `.rfl.gd`),
 * so a module on another domain never sees it. Without this check an
 * impersonated session on such a host would look ended on every request and
 * sign in again forever.
 */
export function impersonationCookieReaches(issuer: string, moduleUrl: string): boolean {
  try {
    const issuerHost = new URL(issuer).hostname
    const moduleHost = new URL(moduleUrl).hostname
    if (issuerHost === moduleHost) return true
    const labels = issuerHost.split('.')
    // An IP or single-label host (localhost) sets a host-only cookie.
    if (labels.length < 3 || /^[\d.]+$/.test(issuerHost)) return false
    const parent = labels.slice(1).join('.')
    return moduleHost === parent || moduleHost.endsWith(`.${parent}`)
  } catch {
    return false
  }
}

type MarkedSession = {
  tenantId?: string | null
  signedInAt?: number | null
  impersonation?: SessionImpersonation | null
}

/**
 * True when the session belongs to another identity than the browser's
 * current impersonation state, so it must not be used:
 *
 * - an impersonated session whose impersonation is gone (cookie absent or run
 *   out) — it ended;
 * - an impersonated session from another impersonation than the cookie names —
 *   a switch;
 * - an ordinary session in the module of the tenant an impersonation targets —
 *   it started.
 *
 * A session signed in after the cookie was issued is the platform's answer to
 * that impersonation and stays, whatever it holds; that is what keeps a
 * re-sign-in from looping when the platform does not (or cannot) impersonate.
 *
 * With `issuer` and `moduleUrl`, a module the cookie cannot reach (see
 * `impersonationCookieReaches`) never mismatches.
 */
export function isImpersonationMismatch(
  session: MarkedSession,
  cookieHeader: string | null,
  options: { now?: number; issuer?: string; moduleUrl?: string } = {},
): boolean {
  const { now = Date.now(), issuer, moduleUrl } = options
  if (issuer && moduleUrl && !impersonationCookieReaches(issuer, moduleUrl)) return false
  const cookie = readImpersonationCookie(cookieHeader, now)
  const active = cookie !== null && cookie.expiresAt + EXPIRY_GRACE_MS > now
  const signedInBeforeCookie =
    cookie?.issuedAt != null && (session.signedInAt ?? 0) < cookie.issuedAt

  if (session.impersonation) {
    if (!active) return true
    // The cookie is unverified, so it cannot keep a session alive on its own:
    // the expiry the platform signed into the session wins. After a "+30 min"
    // this costs one silent sign-in, which brings the new expiry along.
    const expiresAt = session.impersonation.expiresAt
    if (expiresAt !== null && expiresAt + EXPIRY_GRACE_MS <= now) return true
    return cookie.jti !== session.impersonation.jti && signedInBeforeCookie
  }

  if (!active || !session.tenantId) return false
  return cookie.tenantId === session.tenantId && signedInBeforeCookie
}
