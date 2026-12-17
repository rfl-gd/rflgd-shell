import { SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'

import {
  actorFromClaim,
  impersonationCookieReaches,
  impersonationFromClaim,
  isImpersonationMismatch,
  readImpersonationCookie,
} from './impersonation'

const NOW = 1_800_000_000_000
const MIN = 60_000

/** The platform's cookie, signed with a key the module never has. */
async function platformCookie(claims: {
  jti: string
  tenant: number
  expiresAt: number
  issuedAt: number
}): Promise<string> {
  const jwt = await new SignJWT({
    admin_user_id: 15,
    target_tenant_id: claims.tenant,
    target_user_id: 101,
    expires_at: claims.expiresAt,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setJti(claims.jti)
    .setIssuedAt(Math.floor(claims.issuedAt / 1000))
    .sign(new TextEncoder().encode('p'.repeat(32)))
  return `other=1; rflgd-impersonation=${jwt}; rflgd-session=abc`
}

const running = (jti = 'imp-1', tenant = 7) =>
  platformCookie({ jti, tenant, expiresAt: NOW + 30 * MIN, issuedAt: NOW - 10 * MIN })

const ordinary = { tenantId: '7', signedInAt: NOW - 60 * MIN, impersonation: null }
const impersonated = (jti: string | null = 'imp-1', signedInAt = NOW - 5 * MIN) => ({
  tenantId: '7',
  signedInAt,
  impersonation: { jti, adminUserId: '15', tenantId: '7', expiresAt: NOW + 30 * MIN },
})

describe('readImpersonationCookie', () => {
  it('reads jti, tenant, expiry and issue time without the key', async () => {
    expect(readImpersonationCookie(await running(), NOW)).toEqual({
      jti: 'imp-1',
      tenantId: '7',
      expiresAt: NOW + 30 * MIN,
      issuedAt: NOW - 10 * MIN,
    })
  })

  it('ignores a cookie issued in the future (forged), which would make every sign-in look stale', async () => {
    const planted = await platformCookie({ jti: 'x', tenant: 7, expiresAt: NOW + 60 * MIN, issuedAt: NOW + 60 * MIN })
    expect(readImpersonationCookie(planted, NOW)).toBeNull()
    expect(isImpersonationMismatch({ ...ordinary, signedInAt: NOW - MIN }, planted, { now: NOW })).toBe(false)
  })

  it('is null without the cookie or for a malformed one', () => {
    expect(readImpersonationCookie(null)).toBeNull()
    expect(readImpersonationCookie('rflgd-session=abc')).toBeNull()
    expect(readImpersonationCookie('rflgd-impersonation=not-a-jwt')).toBeNull()
  })
})

describe('isImpersonationMismatch', () => {
  const at = { now: NOW }

  it('keeps an ordinary session while nobody impersonates', () => {
    expect(isImpersonationMismatch(ordinary, 'rflgd-session=abc', at)).toBe(false)
  })

  it('refuses an ordinary session once an impersonation of its tenant started (start)', async () => {
    expect(isImpersonationMismatch(ordinary, await running(), at)).toBe(true)
  })

  it("keeps an ordinary session when the impersonation targets another tenant's modules", async () => {
    expect(isImpersonationMismatch(ordinary, await running('imp-1', 99), at)).toBe(false)
  })

  it('keeps a session without tenant (platform clients)', async () => {
    expect(isImpersonationMismatch({ ...ordinary, tenantId: null }, await running(), at)).toBe(false)
  })

  it('keeps the session minted during the impersonation', async () => {
    expect(isImpersonationMismatch(impersonated(), await running(), at)).toBe(false)
  })

  it('refuses an impersonated session once the cookie is gone (stop)', () => {
    expect(isImpersonationMismatch(impersonated(), 'rflgd-session=abc', at)).toBe(true)
  })

  it('refuses an impersonated session once the cookie ran out (expiry)', async () => {
    const expired = await platformCookie({
      jti: 'imp-1',
      tenant: 7,
      expiresAt: NOW - MIN,
      issuedAt: NOW - 61 * MIN,
    })
    expect(isImpersonationMismatch(impersonated('imp-1', NOW - 50 * MIN), expired, at)).toBe(true)
  })

  it('ends an impersonated session at its own expiry even if a (forged) cookie claims more time', async () => {
    const forged = await platformCookie({ jti: 'imp-1', tenant: 7, expiresAt: NOW + 600 * MIN, issuedAt: NOW - 61 * MIN })
    const session = impersonated('imp-1', NOW - 61 * MIN)
    session.impersonation.expiresAt = NOW - 2 * MIN
    expect(isImpersonationMismatch(session, forged, at)).toBe(true)
  })

  it('tolerates a module clock running slightly ahead at the expiry', async () => {
    const cookie = await platformCookie({ jti: 'imp-1', tenant: 7, expiresAt: NOW - 30_000, issuedAt: NOW - 60 * MIN })
    const session = impersonated('imp-1', NOW - 59 * MIN)
    session.impersonation.expiresAt = NOW - 30_000
    expect(isImpersonationMismatch(session, cookie, at)).toBe(false)
  })

  it('refuses a session of an earlier impersonation (switch)', async () => {
    expect(isImpersonationMismatch(impersonated('imp-0', NOW - 20 * MIN), await running('imp-1'), at)).toBe(
      true,
    )
  })

  it('keeps any session signed in after the cookie was issued, so a re-sign-in cannot loop', async () => {
    // The platform answered the re-sign-in without impersonating (e.g. older platform, admin host).
    expect(isImpersonationMismatch({ ...ordinary, signedInAt: NOW - MIN }, await running(), at)).toBe(false)
    // An older platform sends the claim without jti.
    expect(isImpersonationMismatch(impersonated(null, NOW - MIN), await running(), at)).toBe(false)
  })

  it('never mismatches on a module the cookie cannot reach', () => {
    const options = { now: NOW, issuer: 'https://app.rfl.gd/oidc', moduleUrl: 'https://crm.kunde.example' }
    expect(isImpersonationMismatch(impersonated(), 'rflgd-session=abc', options)).toBe(false)
  })
})

describe('impersonationCookieReaches', () => {
  it.each([
    ['https://app.rfl.gd/oidc', 'https://crm.acme.rfl.gd', true],
    ['https://app.rfl.gd/oidc', 'https://rfl.gd', true],
    ['https://app.rfl.gd/oidc', 'https://app.rfl.gd', true],
    ['https://app.rfl.gd/oidc', 'https://crm.kunde.example', false],
    ['https://app.rfl.gd/oidc', 'https://evilrfl.gd', false],
    ['http://localhost:3100/oidc', 'http://localhost:3000', true],
    ['http://localhost:3100/oidc', 'http://127.0.0.1:3000', false],
  ])('%s → %s: %s', (issuer, moduleUrl, expected) => {
    expect(impersonationCookieReaches(issuer, moduleUrl)).toBe(expected)
  })
})

describe('claims', () => {
  it('maps rflgd_impersonation and act', () => {
    expect(
      impersonationFromClaim({ jti: 'imp-1', admin_user_id: 15, tenant_id: 7, expires_at: NOW }),
    ).toEqual({ jti: 'imp-1', adminUserId: '15', tenantId: '7', expiresAt: NOW })
    expect(actorFromClaim({ sub: '15' })).toEqual({ sub: '15' })
  })

  it('is null for absent or malformed claims', () => {
    expect(impersonationFromClaim(undefined)).toBeNull()
    expect(impersonationFromClaim('x')).toBeNull()
    expect(actorFromClaim({})).toBeNull()
    expect(actorFromClaim(null)).toBeNull()
  })
})
