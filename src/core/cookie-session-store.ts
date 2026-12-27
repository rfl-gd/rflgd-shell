import { OIDC_COOKIE, OIDC_SESSION_TTL, secureCookies } from './auth/oidc-config'
import type { OidcEnv } from './auth/oidc-config'
import { isImpersonationMismatch } from './auth/impersonation'
import { sessionCookieValue, signSessionCookie, verifySessionCookie } from './auth/oidc-cookie'
import { refreshAccessToken } from './auth/oidc-refresh'
import { deleteCookie, setCookie } from './http'
import type { ShellSession, ShellSessionStore } from './session-store'

/** Deletes the session cookie on `res` with the attributes it was set with. */
export function clearSessionCookieOn(res: Response): void {
  deleteCookie(res, OIDC_COOKIE, { httpOnly: true, secure: secureCookies(), sameSite: 'lax', path: '/' })
}

/** Keeps the session in the signed `rflgd-session` cookie. */
export function cookieSessionStore(env: OidcEnv): ShellSessionStore {
  return {
    async load(req) {
      const cookieHeader = req.headers.get('cookie')
      const token = sessionCookieValue(cookieHeader)
      if (!token) return null
      const verified = await verifySessionCookie(env.authSecret, token, env)
      if (!verified) return null
      // An impersonation started, switched or ended since this sign-in: the
      // session is someone else's now; signing in again asks the platform.
      const moduleUrl = env.baseUrl || req.url
      if (isImpersonationMismatch(verified, cookieHeader, { issuer: env.issuer, moduleUrl })) return null
      const { iat: _iat, exp: _exp, ...session } = verified
      return session
    },

    async refresh(_req, session) {
      if (!session.refreshToken) return null
      const refreshed = await refreshAccessToken(env, session.refreshToken)
      return refreshed ? { ...session, ...refreshed } : null
    },

    async save(_req, session: ShellSession, res) {
      // Re-sign with every membership/workspace claim preserved; dropping one
      // would silently degrade entitlement gating after each refresh.
      const token = await signSessionCookie(env.authSecret, session)
      setCookie(res, OIDC_COOKIE, token, {
        httpOnly: true,
        secure: secureCookies(),
        sameSite: 'lax',
        path: '/',
        maxAge: OIDC_SESSION_TTL,
      })
      return res
    },

    async end(_req, res) {
      clearSessionCookieOn(res)
      return res
    },
  }
}
