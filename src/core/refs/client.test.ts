import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createTokenExchange } from '../auth/platform-token'
import type { ShellSession } from '../session-store'
import { clearResolveCache, MAX_CACHED_REFS, resolveRef } from './client'

const ISSUER = 'https://id.example.test/oidc'
const PLATFORM = 'https://id.example.test'
const CRM = 'https://crm.acme.example.test'
const config = { issuer: ISSUER, clientId: 'memory-client', clientSecret: 'memory-secret' }

const session: ShellSession = {
  sub: 'person-1',
  email: 'p1@example.test',
  accessToken: 'opaque-access-token',
  refreshToken: 'r',
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
  orgSlug: 'acme',
}

let signingKey: KeyLike
const servedKeys: object[] = []
let calls: { shellMe: number; exchanges: string[]; resolves: URL[]; resolveTokens: string[] }
let shellMeStatus = 200
let resolveAnswer: () => Response

async function platformJwt(aud: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ iss: ISSUER, aud, sub: session.sub, azp: config.clientId, org_slug: 'acme', scope: 'read' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' })
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(signingKey)
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  signingKey = pair.privateKey
  servedKeys.push({ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input instanceof Request ? input.url : input)
      if (href === `${ISSUER}/.well-known/openid-configuration`) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, token_endpoint: `${ISSUER}/token` })
      }
      if (href === `${ISSUER}/jwks`) return Response.json({ keys: servedKeys })
      if (href === `${ISSUER}/token`) {
        const form = new URLSearchParams(String(init?.body))
        calls.exchanges.push(form.get('resource') ?? '')
        return Response.json({ access_token: await platformJwt(form.get('resource') ?? ''), expires_in: 300 })
      }
      if (href === `${PLATFORM}/api/shell/me`) {
        calls.shellMe++
        if (new Headers(init?.headers).get('authorization') !== `Bearer ${session.accessToken}`) {
          return Response.json({ error: 'invalid_token' }, { status: 401 })
        }
        if (shellMeStatus !== 200) return new Response(null, { status: shellMeStatus })
        return Response.json({
          bookings: [
            { id: 'b1', service: 'crm', label: 'CRM', status: 'ready', url: `${CRM}/` },
            { id: 'b2', service: 'voice', label: 'Voice', status: 'provisioning', url: 'https://voice.acme.example.test' },
            { id: 'b3', service: 'evil', label: 'Evil', status: 'ready', url: 'javascript:alert(1)' },
          ],
        })
      }
      if (href.startsWith(`${CRM}/api/rflgd/resolve`)) {
        calls.resolves.push(new URL(href))
        calls.resolveTokens.push((new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, ''))
        return resolveAnswer()
      }
      return new Response('not found', { status: 404 })
    }),
  )
})
afterAll(() => vi.unstubAllGlobals())

beforeEach(() => {
  calls = { shellMe: 0, exchanges: [], resolves: [], resolveTokens: [] }
  shellMeStatus = 200
  resolveAnswer = () =>
    Response.json({ ref: 'rflgd://acme/crm/customer/42', kind: 'customer', title: 'Acme Ltd', url: `${CRM}/customers/42`, summary: 'Kunde' })
})
afterEach(() => {
  clearResolveCache()
  createTokenExchange(config).reset()
  vi.useRealTimers()
})

describe('resolveRef', () => {
  it('finds the app in the shell info, exchanges for its base URL and calls its resolve route', async () => {
    const result = await resolveRef(session, 'rflgd://acme/crm/customer/42', config)
    expect(result).toEqual({
      ref: 'rflgd://acme/crm/customer/42',
      kind: 'customer',
      title: 'Acme Ltd',
      url: `${CRM}/customers/42`,
      summary: 'Kunde',
    })
    expect(calls.exchanges).toEqual([CRM])
    expect(calls.resolves[0].searchParams.get('ref')).toBe('rflgd://acme/crm/customer/42')
    // The token the target gets is the exchanged one for its own base URL.
    const payload = JSON.parse(atob(calls.resolveTokens[0].split('.')[1])) as { aud: string }
    expect(payload.aud).toBe(CRM)
  })

  it('caches the answer and the booking list for a minute per person', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await resolveRef(session, 'rflgd://acme/crm/customer/42', config)
    await resolveRef(session, 'rflgd://acme/crm/customer/42', config)
    expect(calls.resolves).toHaveLength(1)
    expect(calls.shellMe).toBe(1)
    // Another id of the same app: the booking list is reused, the target asked once more.
    await resolveRef(session, 'rflgd://acme/crm/customer/43', config)
    expect(calls.resolves).toHaveLength(2)
    expect(calls.shellMe).toBe(1)
    // Another person: their own shell info.
    await resolveRef({ ...session, sub: 'person-2' }, 'rflgd://acme/crm/customer/42', config)
    expect(calls.shellMe).toBe(2)
    vi.setSystemTime(Date.now() + 61_000)
    await resolveRef(session, 'rflgd://acme/crm/customer/42', config)
    expect(calls.resolves).toHaveLength(4)
    expect(calls.shellMe).toBe(3)
  })

  it('drops expired answers on write and keeps at most MAX_CACHED_REFS', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const cache = (globalThis as unknown as Record<symbol, { refs: Map<string, unknown> }>)[Symbol.for('rflgd.shell.resolved-refs')]
    await resolveRef(session, 'rflgd://acme/crm/customer/old', config)
    vi.setSystemTime(Date.now() + 61_000)
    await resolveRef(session, 'rflgd://acme/crm/customer/new', config)
    expect([...cache.refs.keys()]).toEqual([`${session.sub}\nrflgd://acme/crm/customer/new`])
    for (let i = 0; i < MAX_CACHED_REFS + 5; i++) await resolveRef(session, `rflgd://acme/crm/customer/${i}`, config)
    expect(cache.refs.size).toBe(MAX_CACHED_REFS)
    expect(cache.refs.has(`${session.sub}\nrflgd://acme/crm/customer/new`)).toBe(false)
  })

  it('returns null for a 404 and caches that too', async () => {
    resolveAnswer = () => Response.json({ error: 'not_found' }, { status: 404 })
    expect(await resolveRef(session, 'rflgd://acme/crm/customer/9', config)).toBeNull()
    expect(await resolveRef(session, 'rflgd://acme/crm/customer/9', config)).toBeNull()
    expect(calls.resolves).toHaveLength(1)
  })

  it('throws unknown_route for a 404 that is not the resolve route\'s own, and does not cache it', async () => {
    resolveAnswer = () => new Response('<html><body>404</body></html>', { status: 404, headers: { 'content-type': 'text/html' } })
    await expect(resolveRef(session, 'rflgd://acme/crm/customer/9', config)).rejects.toMatchObject({ status: 404, code: 'unknown_route' })
    resolveAnswer = () => Response.json({ error: 'unknown' }, { status: 404 })
    await expect(resolveRef(session, 'rflgd://acme/crm/customer/9', config)).rejects.toMatchObject({ code: 'unknown_route' })
    expect(calls.resolves).toHaveLength(2)
  })

  it('refuses a reference to another tenant locally, without a request', async () => {
    await expect(resolveRef(session, 'rflgd://other/crm/customer/42', config)).rejects.toMatchObject({
      name: 'RefError',
      status: 400,
      code: 'foreign_tenant',
    })
    expect(calls.shellMe).toBe(0)
  })

  it('throws invalid_ref for a malformed reference', async () => {
    await expect(resolveRef(session, 'rflgd://acme/crm/customer', config)).rejects.toMatchObject({ code: 'invalid_ref' })
  })

  it('throws unknown_app when the tenant has no ready booking of the app (unsafe urls and other states ignored)', async () => {
    for (const app of ['voice', 'evil', 'nope']) {
      await expect(resolveRef(session, `rflgd://acme/${app}/customer/1`, config)).rejects.toMatchObject({ status: 404, code: 'unknown_app' })
    }
    expect(calls.shellMe).toBe(1)
  })

  it("surfaces the target's error code", async () => {
    resolveAnswer = () => Response.json({ error: 'foreign_app' }, { status: 400 })
    await expect(resolveRef(session, 'rflgd://acme/crm/customer/1', config)).rejects.toMatchObject({ status: 400, code: 'foreign_app' })
  })

  it('throws unauthorized when the platform refuses the session access token', async () => {
    await expect(resolveRef({ ...session, accessToken: 'stale' }, 'rflgd://acme/crm/customer/1', config)).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    })
    await expect(resolveRef({ ...session, accessToken: null }, 'rflgd://acme/crm/customer/1', config)).rejects.toMatchObject({
      code: 'no_subject_token',
    })
  })

  it('throws platform_failed for another platform error', async () => {
    shellMeStatus = 502
    await expect(resolveRef(session, 'rflgd://acme/crm/customer/1', config)).rejects.toMatchObject({ status: 502, code: 'platform_failed' })
  })

  it.each([
    ['no title or url', { ok: true }],
    ['a javascript: url', { title: 'x', url: 'javascript:alert(1)' }],
    ['a relative url', { title: 'x', url: '/customers/1' }],
    ['a data: url', { title: 'x', url: 'data:text/html,x' }],
  ])('throws invalid_response when the target answers 200 with %s', async (_label, body) => {
    resolveAnswer = () => Response.json(body)
    await expect(resolveRef(session, 'rflgd://acme/crm/customer/1', config)).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('throws not_configured without a module client', async () => {
    vi.stubEnv('OIDC_CLIENT_SECRET', '')
    await expect(resolveRef(session, 'rflgd://acme/crm/customer/1', { issuer: ISSUER, clientId: 'x' })).rejects.toMatchObject({
      status: 503,
      code: 'not_configured',
    })
    vi.unstubAllEnvs()
  })

  it('uses a given exchange', async () => {
    const exchange = createTokenExchange(config)
    const spy = vi.spyOn(exchange, 'fetchAsPerson')
    await resolveRef(session, 'rflgd://acme/crm/customer/42', { ...config, exchange })
    expect(spy).toHaveBeenCalledWith(session, CRM, `${CRM}/api/rflgd/resolve?ref=${encodeURIComponent('rflgd://acme/crm/customer/42')}`, expect.anything())
  })
})
