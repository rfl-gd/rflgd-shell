import { SignJWT, jwtVerify } from 'jose'
import type { OidcSessionToken } from './oidc-config'
import { OIDC_COOKIE, OIDC_SESSION_TTL } from './oidc-config'
import { actorFromClaim, storedImpersonation, type SessionActor, type SessionImpersonation } from './impersonation'
import { isSessionRevoked } from './revocations'
import { isSessionInactive } from './session-check'

const ALG = 'HS256'

function secretKey(authSecret: string): Uint8Array {
  return new TextEncoder().encode(authSecret)
}

export async function signSessionCookie(
  authSecret: string,
  payload: {
    sub: string
    email: string
    name?: string | null
    accessToken?: string | null
    refreshToken?: string | null
    accessTokenExpiresAt?: number | null
    emailVerified?: boolean | null
    tenantId?: string | null
    tenantSlug?: string | null
    orgSlug?: string | null
    orgRole?: string | null
    platformRole?: string | null
    accessibleServices?: string[] | null
    sid?: string | null
    signedInAt?: number | null
    impersonation?: SessionImpersonation | null
    act?: SessionActor | null
  },
): Promise<string> {
  return new SignJWT({
    email: payload.email,
    name: payload.name ?? null,
    accessToken: payload.accessToken ?? null,
    refreshToken: payload.refreshToken ?? null,
    accessTokenExpiresAt: payload.accessTokenExpiresAt ?? null,
    emailVerified: payload.emailVerified ?? null,
    tenantId: payload.tenantId ?? null,
    tenantSlug: payload.tenantSlug ?? null,
    orgSlug: payload.orgSlug ?? null,
    orgRole: payload.orgRole ?? null,
    platformRole: payload.platformRole ?? null,
    accessibleServices: payload.accessibleServices ?? null,
    sid: payload.sid ?? null,
    signedInAt: payload.signedInAt ?? null,
    impersonation: payload.impersonation ?? null,
    act: payload.act ?? null,
  })
    .setProtectedHeader({ alg: ALG })
    .setIssuedAt()
    .setSubject(payload.sub)
    .setExpirationTime(`${OIDC_SESSION_TTL}s`)
    .sign(secretKey(authSecret))
}

/**
 * The session in a cookie value, or null when it is invalid or the platform
 * ended it. May wait for the platform (see `isSessionInactive`), which is
 * asked as `client`, by default the `OIDC_*` environment.
 */
export async function verifySessionCookie(
  authSecret: string,
  token: string,
  client?: { issuer: string; clientId: string; clientSecret: string },
): Promise<OidcSessionToken | null> {
  try {
    const { payload } = await jwtVerify(token, secretKey(authSecret), { algorithms: [ALG] })
    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') return null
    const sid = typeof payload.sid === 'string' ? payload.sid : null
    // Without signedInAt (an app's own callback, or before 2.2) the cookie's
    // own issue time stands in, so a sign-in after a logout is not taken for an
    // older one. It is returned as signedInAt, so the next save pins it and a
    // refresh (which re-signs the cookie) cannot move it forward.
    const signedInAt =
      typeof payload.signedInAt === 'number'
        ? payload.signedInAt
        : typeof payload.iat === 'number'
          ? payload.iat * 1000
          : 0
    // Every session read goes through here; a session the platform logged out is gone.
    if (isSessionRevoked({ sub: payload.sub, sid, signedInAt })) return null
    const refreshToken = typeof payload.refreshToken === 'string' ? payload.refreshToken : null
    if (await isSessionInactive({ sub: payload.sub, sid, signedInAt, refreshToken }, client)) return null
    return {
      sub: payload.sub,
      email: payload.email,
      name: typeof payload.name === 'string' ? payload.name : null,
      accessToken: typeof payload.accessToken === 'string' ? payload.accessToken : null,
      refreshToken,
      accessTokenExpiresAt:
        typeof payload.accessTokenExpiresAt === 'number' ? payload.accessTokenExpiresAt : null,
      emailVerified: typeof payload.emailVerified === 'boolean' ? payload.emailVerified : null,
      tenantId: typeof payload.tenantId === 'string' ? payload.tenantId : null,
      tenantSlug: typeof payload.tenantSlug === 'string' ? payload.tenantSlug : null,
      orgSlug: typeof payload.orgSlug === 'string' ? payload.orgSlug : null,
      orgRole: typeof payload.orgRole === 'string' ? payload.orgRole : null,
      platformRole: typeof payload.platformRole === 'string' ? payload.platformRole : null,
      accessibleServices: Array.isArray(payload.accessibleServices)
        ? (payload.accessibleServices as unknown[]).filter((s): s is string => typeof s === 'string')
        : null,
      sid,
      signedInAt,
      // Undefined rather than null when absent, so a session reads back as it was saved.
      impersonation: storedImpersonation(payload.impersonation) ?? undefined,
      act: actorFromClaim(payload.act) ?? undefined,
      iat: payload.iat ?? 0,
      exp: payload.exp ?? 0,
    }
  } catch {
    return null
  }
}

/** The session cookie's raw value from a `Cookie` request header, or null. */
export function sessionCookieValue(cookieHeader: string | null): string | null {
  const cookieStart = `${OIDC_COOKIE}=`
  const segment = (cookieHeader ?? '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(cookieStart))
  return segment ? segment.slice(cookieStart.length) : null
}
