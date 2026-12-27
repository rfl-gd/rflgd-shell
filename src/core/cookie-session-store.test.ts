import { SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'
import { signSessionCookie } from './auth/oidc-cookie'
import type { OidcEnv } from './auth/oidc-config'
import { cookieSessionStore } from './cookie-session-store'
import { jsonResponse } from './http'
import type { ShellSession } from './session-store'
import { sessionStoreConformance } from './session-store-conformance'

vi.mock('./auth/oidc-refresh', () => ({
  refreshAccessToken: vi.fn(async () => ({ accessToken: 'new', refreshToken: 'r2', accessTokenExpiresAt: 9e9 })),
}))

const env: OidcEnv = {
  issuer: 'https://id.example.test/oidc',
  clientId: 'c',
  clientSecret: 's',
  redirectUri: 'https://app.example.test/api/oidc/callback',
  authSecret: 'x'.repeat(32),
  baseUrl: 'https://app.example.test',
}

const session: ShellSession = {
  sub: 'u1',
  email: 'ada@example.test',
  name: 'Ada',
  accessToken: 'old',
  refreshToken: null,
  accessTokenExpiresAt: 1000,
  emailVerified: true,
  tenantId: 't1',
  tenantSlug: 'acme-tenant',
  orgSlug: 'acme',
  orgRole: 'member',
  platformRole: 'member',
  accessibleServices: ['*'],
  sid: 'sid-1',
  signedInAt: 1_700_000_000_000,
}

const req = new Request('https://app.example.test/api/shell-info', {
  headers: { cookie: `rflgd-session=${await signSessionCookie(env.authSecret, session)}` },
})
const store = cookieSessionStore(env)

sessionStoreConformance('cookie', () => ({ store, req, session }))

describe('cookieSessionStore', () => {
  it('load returns null without a session cookie', async () => {
    expect(await store.load(new Request('https://app.example.test/'))).toBeNull()
  })

  it('refresh keeps every membership claim', async () => {
    const s = await store.refresh(req, { ...session, refreshToken: 'r1' })
    expect(s).toMatchObject({ accessToken: 'new', orgSlug: 'acme', accessibleServices: ['*'] })
  })

  it('a refreshed session keeps its sid and sign-in time through save and load', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {})
    const refreshed = await store.refresh(req, { ...session, refreshToken: 'r1' })
    const res = await store.save(req, refreshed as ShellSession, jsonResponse({}))
    const cookie = res.headers.getSetCookie()[0]?.split(';')[0] ?? ''
    const loaded = await store.load(new Request('https://app.example.test/', { headers: { cookie } }))
    vi.unstubAllGlobals()
    expect(loaded).toMatchObject({ accessToken: 'new', sid: 'sid-1', signedInAt: 1_700_000_000_000 })
  })

  it('save sets the session cookie with the login attributes', async () => {
    const res = await store.save(req, session, jsonResponse({}))
    expect(res.headers.get('set-cookie')).toMatch(/^rflgd-session=.+; Path=\/; Max-Age=2592000; HttpOnly; SameSite=lax$/)
  })

  it('save marks the cookie Secure in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    try {
      const res = await store.save(req, session, jsonResponse({}))
      expect(res.headers.get('set-cookie')).toContain('; Secure')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('end deletes the session cookie with the login attributes', async () => {
    const res = await store.end(req, jsonResponse({}))
    expect(res.headers.get('set-cookie')).toMatch(/^rflgd-session=; Path=\/; Max-Age=0; HttpOnly; SameSite=lax$/)
  })

  describe('with an impersonation cookie of the platform', () => {
    const impersonationCookie = async (jti: string, tenant: string, issuedAt: number) =>
      `rflgd-impersonation=${await new SignJWT({ target_tenant_id: Number(tenant), expires_at: Date.now() + 3_600_000 })
        .setProtectedHeader({ alg: 'HS256' })
        .setJti(jti)
        .setIssuedAt(Math.floor(issuedAt / 1000))
        .sign(new TextEncoder().encode('p'.repeat(32)))}`
    const loadWith = async (s: ShellSession, extraCookie: string) => {
      const cookie = `rflgd-session=${await signSessionCookie(env.authSecret, s)}; ${extraCookie}`
      return store.load(new Request('https://app.example.test/', { headers: { cookie } }))
    }

    it('refuses an ordinary session of the impersonated tenant signed in before the impersonation', async () => {
      const ordinary = { ...session, tenantId: '7', signedInAt: Date.now() - 600_000 }
      expect(await loadWith(ordinary, await impersonationCookie('imp-1', '7', Date.now() - 60_000))).toBeNull()
    })

    it('loads the session of that impersonation, with its marker and act', async () => {
      const marked: ShellSession = {
        ...session,
        tenantId: '7',
        signedInAt: Date.now() - 30_000,
        impersonation: { jti: 'imp-1', adminUserId: '15', tenantId: '7', expiresAt: Date.now() + 3_600_000 },
        act: { sub: '15' },
      }
      const loaded = await loadWith(marked, await impersonationCookie('imp-1', '7', Date.now() - 60_000))
      expect(loaded).toMatchObject({ impersonation: { jti: 'imp-1' }, act: { sub: '15' } })
    })

    it('refuses an impersonated session once the impersonation cookie is gone', async () => {
      const marked: ShellSession = {
        ...session,
        tenantId: '7',
        impersonation: { jti: 'imp-1', adminUserId: '15', tenantId: '7', expiresAt: Date.now() + 3_600_000 },
      }
      expect(await loadWith(marked, 'other=1')).toBeNull()
    })
  })
})
