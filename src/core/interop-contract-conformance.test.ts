import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { protectedResourceMetadata } from './auth/platform-token'
import { receiveEvent } from './events/receiver'
import { describeInteropContract, platformTokenTenant } from './interop-contract-conformance'
import { onResolve, resolveRefRequest } from './refs/resolve'

const ORIGIN = 'https://app.example.test'
const ISSUER = 'https://id.example.test/oidc'
const EVENTS_SECRET = 'suite-secret'

let signingKey: KeyLike
const servedKeys: object[] = []

/** The issuer's discovery and key set, as an app's test environment stubs them. */
beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  signingKey = pair.privateKey
  servedKeys.push({ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input instanceof Request ? input.url : input)
      if (href === `${ISSUER}/.well-known/openid-configuration`) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` })
      }
      if (href === `${ISSUER}/jwks`) return Response.json({ keys: servedKeys })
      return new Response('not found', { status: 404 })
    }),
  )
})
afterAll(() => vi.unstubAllGlobals())

/** A host app wired the way the README shows: the core handlers at the contract's paths. */
async function handle(req: Request): Promise<Response> {
  const { pathname } = new URL(req.url)
  if (pathname === '/.well-known/oauth-protected-resource') {
    return protectedResourceMetadata(req, { resource: ORIGIN, issuer: ISSUER, scopesSupported: ['read'] })
  }
  if (pathname === '/api/rflgd/events') return receiveEvent(req, { secret: EVENTS_SECRET })
  if (pathname === '/api/rflgd/resolve') return resolveRefRequest(req, { audience: ORIGIN, issuer: ISSUER, appKey: 'app' })
  return new Response(null, { status: 404 })
}

// A minimal handler: the suite must pass with one kind answered and nothing else.
onResolve('kind', (id) => ({ title: `Kind ${id}`, url: `${ORIGIN}/kind/${id}` }))

// Trailing slashes on purpose: the suite normalises them like the helpers do.
describeInteropContract({
  handle,
  origin: `${ORIGIN}/`,
  issuer: `${ISSUER}/`,
  eventsSecret: EVENTS_SECRET,
  appKey: 'app',
  resolvable: { kind: 'kind', id: '1' },
  platformToken: () => {
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({ iss: ISSUER, aud: ORIGIN, sub: 'person-1', azp: 'caller-client', org_slug: 'acme' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'at+jwt' })
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(signingKey)
  },
})

describe('platformTokenTenant', () => {
  it('reads org_slug from an unverified JWT', () => {
    const payload = btoa(JSON.stringify({ org_slug: 'acme' })).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    expect(platformTokenTenant(`h.${payload}.s`)).toBe('acme')
  })

  it.each([
    ['an opaque token', 'opaque-access-token', /three segments.*got 1 segment/],
    ['a payload that is no JSON', 'h.!!!.s', /no base64url JSON/],
    ['a JWT without org_slug', `h.${btoa(JSON.stringify({ sub: 'p' }))}.s`, /org_slug is missing/],
  ])('names the cause for %s', (_label, token, message) => {
    expect(() => platformTokenTenant(token)).toThrow(message)
  })
})
