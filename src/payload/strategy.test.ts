import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveNewUserRole, type NewUserContext } from './strategy'

/**
 * Who becomes an administrator on a fresh instance is decided here. A silent
 * mistake in these five lines is expensive, so they carry their own test.
 */

const context = (over: Partial<NewUserContext> = {}): NewUserContext => ({
  orgRole: null,
  platformRole: null,
  email: 'someone@example.de',
  isFirstUser: false,
  ...over,
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('resolveNewUserRole', () => {
  it('makes the first account an administrator', () => {
    expect(resolveNewUserRole(context({ isFirstUser: true }))).toBe('admin')
  })

  it('falls back to RFLGD_DEFAULT_USER_ROLE for everyone after that', () => {
    vi.stubEnv('RFLGD_DEFAULT_USER_ROLE', 'employee')

    expect(resolveNewUserRole(context())).toBe('employee')
  })

  it("uses the package's own default when the variable is unset", () => {
    vi.stubEnv('RFLGD_DEFAULT_USER_ROLE', undefined)

    expect(resolveNewUserRole(context())).toBe('user')
  })

  it('lets the app decide when it supplies a callback', () => {
    vi.stubEnv('RFLGD_DEFAULT_USER_ROLE', 'employee')

    const role = resolveNewUserRole(context({ orgRole: 'admin' }), ({ orgRole }) =>
      orgRole === 'admin' ? 'hr-admin' : 'employee',
    )

    expect(role).toBe('hr-admin')
  })

  it('hands the callback the first-user flag, so it can keep that rule', () => {
    // Without this the app cannot reproduce today's behaviour, and a fresh
    // instance can end up with no administrator at all.
    const role = resolveNewUserRole(context({ isFirstUser: true }), ({ isFirstUser }) =>
      isFirstUser ? 'admin' : 'employee',
    )

    expect(role).toBe('admin')
  })

  it('passes null claims through untouched — the standalone case', () => {
    // No rflgd:memberships scope, or a session older than the field. The app
    // must be able to tell "not an org admin" from "no platform at all".
    const seen: NewUserContext[] = []
    resolveNewUserRole(context(), (ctx) => {
      seen.push(ctx)
      return 'employee'
    })

    expect(seen[0]?.orgRole).toBeNull()
    expect(seen[0]?.platformRole).toBeNull()
  })
})

describe('the OIDC strategy and platform impersonation', () => {
  const secret = 'x'.repeat(32)
  const payload = {
    find: async () => ({ docs: [{ id: 1, email: 'ada@example.test' }] }),
    count: async () => ({ totalDocs: 1 }),
    create: async () => ({ id: 2 }),
  } as never

  const authenticate = async (cookie: string) => {
    const { createOidcStrategy } = await import('./strategy')
    const result = await createOidcStrategy().authenticate({
      payload,
      headers: new Headers({ cookie }),
    } as never)
    return (result as { user: unknown }).user
  }

  const sessionCookie = async (signedInAt: number) => {
    const { signSessionCookie } = await import('../core/auth/oidc-cookie')
    return `rflgd-session=${await signSessionCookie(secret, {
      sub: 'u1',
      email: 'ada@example.test',
      tenantId: '7',
      signedInAt,
    })}`
  }

  const impersonationCookie = async (issuedAt: number) => {
    const { SignJWT } = await import('jose')
    const jwt = await new SignJWT({ target_tenant_id: 7, expires_at: Date.now() + 3_600_000 })
      .setProtectedHeader({ alg: 'HS256' })
      .setJti('imp-1')
      .setIssuedAt(Math.floor(issuedAt / 1000))
      .sign(new TextEncoder().encode('p'.repeat(32)))
    return `rflgd-impersonation=${jwt}`
  }

  const stubEnv = () => {
    vi.stubEnv('AUTH_SECRET', secret)
    vi.stubEnv('OIDC_ISSUER', 'https://app.rfl.gd/oidc')
    vi.stubEnv('OIDC_CLIENT_ID', 'c')
    vi.stubEnv('OIDC_CLIENT_SECRET', 's')
    vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://crm.acme.rfl.gd')
  }

  it('signs the person in while nobody impersonates', async () => {
    stubEnv()
    expect(await authenticate(await sessionCookie(Date.now() - 60_000))).toMatchObject({ id: 1 })
  })

  it("refuses the admin's earlier session once an impersonation of this tenant started", async () => {
    stubEnv()
    const cookie = `${await sessionCookie(Date.now() - 600_000)}; ${await impersonationCookie(Date.now() - 60_000)}`
    expect(await authenticate(cookie)).toBeNull()
  })
})
