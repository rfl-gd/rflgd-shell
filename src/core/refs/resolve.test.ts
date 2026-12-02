import { exportJWK, generateKeyPair, SignJWT, type JWTPayload, type KeyLike } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { clearResolveHandlers, onResolve, resolveRefRequest, type ResolveContext } from './resolve'

const ISSUER = 'https://id.example.test/oidc'
const APP = 'https://crm.example.test'
const ctx = { audience: APP, issuer: ISSUER, appKey: 'crm' }

let signingKey: KeyLike
const servedKeys: object[] = []

async function platformJwt(claims: JWTPayload = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ iss: ISSUER, aud: APP, sub: 'person-1', azp: 'botspawn-client', org_slug: 'acme', scope: 'read', ...claims })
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
    vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input instanceof Request ? input.url : input)
      if (href === `${ISSUER}/.well-known/openid-configuration`) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, token_endpoint: `${ISSUER}/token` })
      }
      if (href === `${ISSUER}/jwks`) return Response.json({ keys: servedKeys })
      return new Response('not found', { status: 404 })
    }),
  )
})
afterAll(() => vi.unstubAllGlobals())
afterEach(() => {
  clearResolveHandlers()
  vi.restoreAllMocks()
})

const request = async (ref: string | null, init: { token?: string | null; method?: string } = {}) => {
  const url = new URL(`${APP}/api/rflgd/resolve`)
  if (ref !== null) url.searchParams.set('ref', ref)
  const token = init.token === undefined ? await platformJwt() : init.token
  return resolveRefRequest(
    new Request(url, { method: init.method ?? 'GET', headers: token ? { authorization: `Bearer ${token}` } : {} }),
    ctx,
  )
}

describe('GET /api/rflgd/resolve', () => {
  it('answers 200 with the resolved reference from the handler of its kind', async () => {
    const seen: ResolveContext[] = []
    onResolve('customer', (id, context) => {
      seen.push(context)
      return { title: `Customer ${id}`, url: `${APP}/customers/${encodeURIComponent(id)}`, summary: 'Acme Ltd', updatedAt: '2026-12-01T10:00:00Z' }
    })
    const res = await request('rflgd://acme/crm/customer/K%2F42')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({
      ref: 'rflgd://acme/crm/customer/K%2F42',
      kind: 'customer',
      title: 'Customer K/42',
      url: `${APP}/customers/K%2F42`,
      summary: 'Acme Ltd',
      updatedAt: '2026-12-01T10:00:00Z',
    })
    expect(seen[0].ref).toEqual({ tenant: 'acme', app: 'crm', kind: 'customer', id: 'K/42' })
    expect(seen[0].principal).toMatchObject({ sub: 'person-1', orgSlug: 'acme', azp: 'botspawn-client' })
  })

  it('leaves optional fields out when the handler gives none and normalises the ref', async () => {
    onResolve('project', () => ({ title: 'P', url: `${APP}/p/1` }))
    const body = await (await request('rflgd://acme/crm/project/%31')).json()
    expect(body).toEqual({ ref: 'rflgd://acme/crm/project/1', kind: 'project', title: 'P', url: `${APP}/p/1` })
  })

  it('answers 401 with the RFC 9728 challenge without a token, whatever the ref', async () => {
    onResolve('customer', () => ({ title: 'x', url: 'x' }))
    for (const ref of ['rflgd://acme/crm/customer/1', 'garbage', null]) {
      const res = await request(ref, { token: null })
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${APP}/.well-known/oauth-protected-resource"`)
      expect(await res.json()).toEqual({ error: 'unauthorized' })
    }
  })

  it('answers 401 invalid_token for a token of another audience', async () => {
    const res = await request('rflgd://acme/crm/customer/1', { token: await platformJwt({ aud: 'https://other.example.test' }) })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'invalid_token' })
  })

  it.each([
    ['no ref', null],
    ['an empty ref', ''],
    ['a malformed ref', 'rflgd://acme/crm/customer'],
    ['another scheme', 'https://acme/crm/customer/1'],
  ])('answers 400 invalid_ref for %s', async (_label, ref) => {
    const res = await request(ref)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_ref' })
  })

  it("answers 400 foreign_tenant when the token's org_slug is not the ref's tenant", async () => {
    onResolve('customer', () => ({ title: 'x', url: 'x' }))
    const res = await request('rflgd://other-org/crm/customer/1')
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'foreign_tenant' })
  })

  it('answers 400 foreign_app for a reference to another app', async () => {
    onResolve('customer', () => ({ title: 'x', url: 'x' }))
    const res = await request('rflgd://acme/memory/customer/1')
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'foreign_app' })
  })

  it('answers 404 not_found without a handler for the kind, and when the handler finds nothing', async () => {
    expect((await request('rflgd://acme/crm/customer/1')).status).toBe(404)
    onResolve('customer', () => null)
    const res = await request('rflgd://acme/crm/customer/1')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'not_found' })
  })

  it('answers 500 handler_failed when the handler throws, and logs kind and error name without the message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    onResolve('customer', () => {
      throw new RangeError('SELECT * FROM customers WHERE id = secret-id')
    })
    const res = await request('rflgd://acme/crm/customer/secret-id')
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'handler_failed' })
    expect(log.mock.calls[0][0]).toBe('rflgd resolve handler failed: kind=customer error=RangeError')
  })

  it.each(['javascript:alert(1)', '/customers/1', 'data:text/html,x', 42])('answers 500 handler_failed for a handler url that is no absolute http(s) URL (%s)', async (url) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    onResolve('customer', () => ({ title: 'x', url: url as string }))
    const res = await request('rflgd://acme/crm/customer/1')
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'handler_failed' })
  })

  it.each(['POST', 'HEAD'])('answers 405 for %s before any token work', async (method) => {
    const res = await request('rflgd://acme/crm/customer/1', { method, token: null })
    expect(res.status).toBe(405)
    expect(await res.json()).toEqual({ error: 'method_not_allowed' })
  })

  it('a later handler for the same kind replaces the earlier one; the unsubscribe removes its own only', async () => {
    const off = onResolve('customer', () => ({ title: 'first', url: `${APP}/c/1` }))
    onResolve('customer', () => ({ title: 'second', url: `${APP}/c/1` }))
    expect((await (await request('rflgd://acme/crm/customer/1')).json()).title).toBe('second')
    off()
    expect((await (await request('rflgd://acme/crm/customer/1')).json()).title).toBe('second')
  })
})
