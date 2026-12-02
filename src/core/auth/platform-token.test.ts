import { exportJWK, generateKeyPair, SignJWT, type JWTPayload, type KeyLike } from 'jose'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ShellSession } from '../session-store'
import {
  ACCESS_TOKEN_TYPE,
  createTokenExchange,
  exchangeToken,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
  TOKEN_EXCHANGE_GRANT,
  type TokenExchange,
  verifyPlatformToken,
} from './platform-token'

const ISSUER = 'https://id.example.test/oidc'
const OTHER_ISSUER = 'https://id-staging.example.test/oidc'
const TARGET = 'https://memory.example.test'
const CALLER = 'https://crm.example.test'

const config = { issuer: ISSUER, clientId: 'crm-client', clientSecret: 'crm-secret' }

const session: ShellSession = {
  sub: 'person-1',
  email: 'p1@example.test',
  accessToken: 'opaque-platform-access-token',
  refreshToken: 'r',
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
}

let signingKey: KeyLike
let strangerKey: KeyLike
const servedKeys: object[] = []
const now = () => Math.floor(Date.now() / 1000)

/** The platform's exchanged token: what Base will mint (design 5.1). */
async function platformJwt(claims: JWTPayload = {}, key: KeyLike = signingKey, kid = 'k1'): Promise<string> {
  return new SignJWT({
    iss: ISSUER,
    aud: TARGET,
    sub: 'person-1',
    azp: 'crm-client',
    org_slug: 'flagbit',
    org_role: 'member',
    scope: 'read',
    jti: crypto.randomUUID(),
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid, typ: 'at+jwt' })
    .setIssuedAt(now())
    .setExpirationTime(typeof claims.exp === 'number' ? claims.exp : now() + 300)
    .sign(key)
}

/** In-process issuer and target app: every request the helpers make goes through here. */
type Seen = {
  tokenRequests: URLSearchParams[]
  tokenAuth: (string | null)[]
  targetTokens: string[]
  targetHeaders: Headers[]
}
/** JWKS fetches across the whole file: the issuer key cache is per process. */
let jwksFetches = 0
let seen: Seen
let targetAnswers: ((token: string) => Response)[]
let issuedTtl: number | undefined = 300
/** How the stubbed token endpoint behaves: answer, fail like a dead network, or never answer. */
let tokenEndpoint: 'ok' | 'throw' | 'hang' = 'ok'

beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  signingKey = pair.privateKey
  strangerKey = (await generateKeyPair('RS256')).privateKey
  servedKeys.push({ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input instanceof Request ? input.url : input)
      if (href === `${ISSUER}/.well-known/openid-configuration`) {
        return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, token_endpoint: `${ISSUER}/token` })
      }
      if (href === `${ISSUER}/jwks`) {
        jwksFetches++
        return Response.json({ keys: servedKeys })
      }
      if (href === `${ISSUER}/token` || href === `${OTHER_ISSUER}/token`) {
        if (tokenEndpoint === 'throw') throw new TypeError('fetch failed')
        if (tokenEndpoint === 'hang') {
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)),
          )
        }
        const form = new URLSearchParams(String(init?.body))
        seen.tokenRequests.push(form)
        seen.tokenAuth.push(new Headers(init?.headers).get('authorization'))
        if (form.get('subject_token') !== session.accessToken) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        if (form.get('resource') === 'https://forbidden.example.test') {
          return Response.json({ error: 'invalid_target' }, { status: 400 })
        }
        return Response.json({
          access_token: await platformJwt({ aud: form.get('resource') ?? undefined, scope: form.get('scope') ?? 'read' }),
          issued_token_type: 'urn:ietf:params:oauth:token-type:jwt',
          token_type: 'Bearer',
          ...(issuedTtl === undefined ? {} : { expires_in: issuedTtl }),
        })
      }
      if (href.startsWith(`${TARGET}/`)) {
        const headers = new Headers(init?.headers)
        const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '')
        seen.targetTokens.push(token)
        seen.targetHeaders.push(headers)
        const answer = targetAnswers.shift()
        return answer ? answer(token) : Response.json({ ok: true })
      }
      return new Response('not found', { status: 404 })
    }),
  )
})

afterAll(() => vi.unstubAllGlobals())

let exchange: TokenExchange
beforeEach(() => {
  seen = { tokenRequests: [], tokenAuth: [], targetTokens: [], targetHeaders: [] }
  targetAnswers = []
  issuedTtl = 300
  tokenEndpoint = 'ok'
  exchange = createTokenExchange(config)
})
afterEach(() => {
  exchange.reset()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('exchangeToken (a)', () => {
  it('exchanges the session access token at the platform with the module client and RFC 8693 parameters', async () => {
    const token = await exchange.exchangeToken(session, `${TARGET}/`)
    expect(token.split('.')).toHaveLength(3)
    const form = seen.tokenRequests[0]
    expect(form.get('grant_type')).toBe(TOKEN_EXCHANGE_GRANT)
    expect(form.get('subject_token')).toBe(session.accessToken)
    expect(form.get('subject_token_type')).toBe(ACCESS_TOKEN_TYPE)
    expect(form.get('resource')).toBe(TARGET)
    expect(form.has('scope')).toBe(false)
    expect(seen.tokenAuth[0]).toBe(`Basic ${btoa('crm-client:crm-secret')}`)
  })

  it('caches per person and resource until shortly before expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = await exchange.exchangeToken(session, TARGET)
    expect(await exchange.exchangeToken(session, TARGET)).toBe(first)
    expect(await exchange.exchangeToken(session, `${TARGET}/`)).toBe(first)
    expect(seen.tokenRequests).toHaveLength(1)

    // Another person, another resource: their own tokens.
    await exchange.exchangeToken({ ...session, sub: 'person-2' }, TARGET)
    await exchange.exchangeToken(session, CALLER)
    expect(seen.tokenRequests).toHaveLength(3)

    // 4:31 later the five-minute token is within 30 s of its end: exchanged again.
    vi.setSystemTime(Date.now() + 271_000)
    const renewed = await exchange.exchangeToken(session, TARGET)
    expect(renewed).not.toBe(first)
    expect(seen.tokenRequests).toHaveLength(4)
  })

  it('shares one platform request between concurrent exchanges of the same person and resource', async () => {
    const [a, b] = await Promise.all([exchange.exchangeToken(session, TARGET), exchange.exchangeToken(session, `${TARGET}/`)])
    expect(a).toBe(b)
    expect(seen.tokenRequests).toHaveLength(1)
    // A different resource in the same tick is its own request.
    await Promise.all([exchange.exchangeToken(session, CALLER), exchange.exchangeToken(session, TARGET)])
    expect(seen.tokenRequests).toHaveLength(2)
  })

  it('drops a failed in-flight exchange so the next call tries again', async () => {
    const stale = { ...session, accessToken: 'stale' }
    const results = await Promise.allSettled([exchange.exchangeToken(stale, TARGET), exchange.exchangeToken(stale, TARGET)])
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(seen.tokenRequests).toHaveLength(1)
    await expect(exchange.exchangeToken(stale, TARGET)).rejects.toMatchObject({ code: 'invalid_grant' })
    expect(seen.tokenRequests).toHaveLength(2)
  })

  it('keeps tokens of the same client at different issuers apart', async () => {
    await exchange.exchangeToken(session, TARGET)
    await createTokenExchange({ ...config, issuer: OTHER_ISSUER }).exchangeToken(session, TARGET)
    expect(seen.tokenRequests).toHaveLength(2)
  })

  it('assumes five minutes when the platform omits expires_in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    issuedTtl = undefined
    const first = await exchange.exchangeToken(session, TARGET)
    vi.setSystemTime(Date.now() + 200_000)
    expect(await exchange.exchangeToken(session, TARGET)).toBe(first)
    vi.setSystemTime(Date.now() + 71_000)
    expect(await exchange.exchangeToken(session, TARGET)).not.toBe(first)
  })

  it('passes a requested scope through and caches it apart from the unscoped token', async () => {
    const scoped = await exchange.exchangeToken(session, TARGET, { scope: 'write' })
    const plain = await exchange.exchangeToken(session, TARGET)
    expect(scoped).not.toBe(plain)
    expect(seen.tokenRequests[0].get('scope')).toBe('write')
  })

  it('surfaces the platform refusal as TokenRequestError with its error code', async () => {
    await expect(exchange.exchangeToken({ ...session, accessToken: 'stale' }, TARGET)).rejects.toMatchObject({
      name: 'TokenRequestError',
      status: 400,
      code: 'invalid_grant',
    })
    await expect(exchange.exchangeToken(session, 'https://forbidden.example.test')).rejects.toMatchObject({
      code: 'invalid_target',
    })
    await expect(exchange.exchangeToken({ ...session, accessToken: null }, TARGET)).rejects.toMatchObject({
      code: 'no_subject_token',
    })
    expect(seen.tokenRequests).toHaveLength(2)
  })

  it('keeps a path on the resource (an MCP URL) and normalises only the trailing slash', async () => {
    await exchange.exchangeToken(session, `${TARGET}/api/mcp/`)
    expect(seen.tokenRequests[0].get('resource')).toBe(`${TARGET}/api/mcp`)
  })

  it('maps a failed connection to the platform to TokenRequestError network', async () => {
    tokenEndpoint = 'throw'
    await expect(exchange.exchangeToken(session, TARGET)).rejects.toMatchObject({
      name: 'TokenRequestError',
      status: 0,
      code: 'network',
    })
  })

  it('gives up on a platform that never answers after requestTimeoutMs, as TokenRequestError network', async () => {
    tokenEndpoint = 'hang'
    const quick = createTokenExchange({ ...config, requestTimeoutMs: 20 })
    await expect(quick.exchangeToken(session, TARGET)).rejects.toMatchObject({ code: 'network' })
  })

  it('refuses a resource with a query or fragment', async () => {
    await expect(exchange.exchangeToken(session, `${TARGET}/?x=1`)).rejects.toThrow(TypeError)
    expect(seen.tokenRequests).toHaveLength(0)
  })

  it('fetchAsPerson sends the token as Bearer and re-exchanges once on 401', async () => {
    targetAnswers = [() => new Response(null, { status: 401 })]
    const res = await exchange.fetchAsPerson(session, TARGET, `${TARGET}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(200)
    expect(seen.tokenRequests).toHaveLength(2)
    expect(seen.targetTokens).toHaveLength(2)
    expect(seen.targetTokens[0]).not.toBe(seen.targetTokens[1])
    // The retried token is the cached one now.
    expect(await exchange.exchangeToken(session, TARGET)).toBe(seen.targetTokens[1])
  })

  it('fetchAsPerson gives up after one retry and returns the second 401', async () => {
    targetAnswers = [() => new Response(null, { status: 401 }), () => new Response(null, { status: 401 })]
    const res = await exchange.fetchAsPerson(session, TARGET, `${TARGET}/api/mcp`)
    expect(res.status).toBe(401)
    expect(seen.tokenRequests).toHaveLength(2)
  })

  it('fetchAsPerson passes the caller\'s init (signal included) to the target untouched', async () => {
    const controller = new AbortController()
    await exchange.fetchAsPerson(session, TARGET, `${TARGET}/api/mcp`, { signal: controller.signal })
    const [input, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1) as [unknown, RequestInit]
    expect(String(input)).toBe(`${TARGET}/api/mcp`)
    expect(init.signal).toBe(controller.signal)
  })

  it('fetchAsPerson does not retry a request whose body is a stream (already consumed)', async () => {
    targetAnswers = [() => new Response(null, { status: 401 })]
    const body = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{}')), c.close()) })
    const res = await exchange.fetchAsPerson(session, TARGET, `${TARGET}/api/mcp`, {
      method: 'POST',
      body,
      // @ts-expect-error duplex is required for stream bodies by undici but not yet in lib.dom
      duplex: 'half',
    })
    expect(res.status).toBe(401)
    expect(seen.targetTokens).toHaveLength(1)
    expect(seen.tokenRequests).toHaveLength(1)
  })

  it('fetchAsPerson leaves other errors alone and keeps the token', async () => {
    targetAnswers = [() => new Response(null, { status: 403 })]
    const res = await exchange.fetchAsPerson(session, TARGET, `${TARGET}/api/mcp`)
    expect(res.status).toBe(403)
    expect(seen.tokenRequests).toHaveLength(1)
  })

  it('createTokenExchange reads the module client from the environment', async () => {
    vi.stubEnv('OIDC_ISSUER', ISSUER)
    vi.stubEnv('OIDC_CLIENT_ID', 'crm-client')
    vi.stubEnv('OIDC_CLIENT_SECRET', 'crm-secret')
    const token = await createTokenExchange().exchangeToken(session, TARGET)
    expect(seen.tokenAuth[0]).toBe(`Basic ${btoa('crm-client:crm-secret')}`)
    expect(token.split('.')).toHaveLength(3)
  })

  it('the module-level exchangeToken uses the environment client', async () => {
    vi.stubEnv('OIDC_ISSUER', ISSUER)
    vi.stubEnv('OIDC_CLIENT_ID', 'crm-client')
    vi.stubEnv('OIDC_CLIENT_SECRET', 'crm-secret')
    expect((await exchangeToken(session, TARGET)).split('.')).toHaveLength(3)
    expect(seen.tokenRequests).toHaveLength(1)
  })

  it('rejects with not_configured when the client is incomplete', async () => {
    vi.stubEnv('OIDC_CLIENT_SECRET', '')
    await expect(createTokenExchange({ issuer: ISSUER, clientId: 'c' }).exchangeToken(session, TARGET)).rejects.toMatchObject({
      name: 'TokenRequestError',
      status: 503,
      code: 'not_configured',
    })
    expect(seen.tokenRequests).toHaveLength(0)
  })

  it('fetchAsPerson keeps headers given as a Headers object', async () => {
    await exchange.fetchAsPerson(session, TARGET, `${TARGET}/api/mcp`, {
      headers: new Headers({ 'content-type': 'application/json' }),
    })
    expect(seen.targetHeaders[0].get('content-type')).toBe('application/json')
    expect(seen.targetHeaders[0].get('authorization')).toMatch(/^Bearer /)
  })
})

describe('verifyPlatformToken (b)', () => {
  const request = (token?: string) =>
    new Request(`${TARGET}/api/mcp`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
  const verify = (token?: string, options: Partial<Parameters<typeof verifyPlatformToken>[1]> = {}) =>
    verifyPlatformToken(request(token), { audience: TARGET, issuer: ISSUER, ...options })

  it('accepts a platform token for this audience and returns the person', async () => {
    const result = await verify(await platformJwt())
    expect(result).not.toBeInstanceOf(Response)
    expect(result).toMatchObject({
      sub: 'person-1',
      orgSlug: 'flagbit',
      orgRole: 'member',
      scope: ['read'],
      azp: 'crm-client',
    })
    expect((result as { claims: JWTPayload }).claims.iss).toBe(ISSUER)
  })

  it('accepts the token an exchange produced (round trip through the issuer)', async () => {
    const token = await exchange.exchangeToken(session, TARGET, { scope: 'read write' })
    const result = await verify(token, { requiredScope: ['write'] })
    expect(result).toMatchObject({ sub: 'person-1', scope: ['read', 'write'] })
  })

  it('answers 401 with an RFC 9728 challenge when there is no token', async () => {
    const res = (await verify()) as Response
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${TARGET}/.well-known/oauth-protected-resource"`,
    )
  })

  it.each([
    ['another audience', () => platformJwt({ aud: CALLER })],
    ['another issuer', () => platformJwt({ iss: 'https://evil.example.test/oidc' })],
    ['an expired token', () => platformJwt({ exp: now() - 60 })],
    ['a stranger key', () => platformJwt({}, strangerKey, 'k1')],
    ['an unknown kid', () => platformJwt({}, strangerKey, 'k-unknown')],
    ['a token without azp', () => platformJwt({ azp: undefined })],
    ['a token without org_slug', () => platformJwt({ org_slug: undefined })],
    ['a token without sub', () => platformJwt({ sub: undefined })],
  ])('refuses %s with 401 invalid_token', async (_label, make) => {
    const res = (await verify(await make())) as Response
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toMatch(
      /^Bearer resource_metadata="[^"]+", error="invalid_token"(, error_description="[^"]*")?$/,
    )
    expect(await res.json()).toEqual({ error: 'invalid_token' })
  })

  it('accepts any of several audiences (base URL and MCP URL) and challenges with the first', async () => {
    const audience = [`${TARGET}/`, `${TARGET}/api/mcp/`]
    expect(await verifyPlatformToken(request(await platformJwt({ aud: `${TARGET}/api/mcp` })), { audience, issuer: ISSUER }))
      .toMatchObject({ sub: 'person-1' })
    expect(await verifyPlatformToken(request(await platformJwt({ aud: TARGET })), { audience, issuer: ISSUER }))
      .toMatchObject({ sub: 'person-1' })
    const res = (await verifyPlatformToken(request(), { audience, issuer: ISSUER })) as Response
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${TARGET}/.well-known/oauth-protected-resource"`,
    )
  })

  it('challenges with the origin even when the MCP URL is the first audience', async () => {
    const res = (await verifyPlatformToken(request(), { audience: [`${TARGET}/api/mcp`, TARGET], issuer: ISSUER })) as Response
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${TARGET}/.well-known/oauth-protected-resource"`,
    )
  })

  it('passes rflgd_app, email and name through when present', async () => {
    const full = await verify(await platformJwt({ rflgd_app: 'botspawn', email: 'p1@example.test', name: 'P One' }))
    expect(full).toMatchObject({ app: 'botspawn', email: 'p1@example.test', name: 'P One' })
    const bare = (await verify(await platformJwt())) as object
    expect(bare).not.toHaveProperty('app')
    expect(bare).not.toHaveProperty('email')
  })

  it('reports a missing scope claim as null and leaves requiredScope to the app then', async () => {
    const result = await verify(await platformJwt({ scope: undefined }), { requiredScope: ['memory:write'] })
    expect(result).toMatchObject({ sub: 'person-1', scope: null })
  })

  it('passes an impersonating admin through as actor (act.sub, RFC 8693 §4.1)', async () => {
    const result = await verify(await platformJwt({ act: { sub: 'admin-7' } }))
    expect(result).toMatchObject({ sub: 'person-1', actor: { sub: 'admin-7' } })
    expect((await verify(await platformJwt())) as object).not.toHaveProperty('actor')
  })

  it('refuses an act claim without a sub', async () => {
    const res = (await verify(await platformJwt({ act: { role: 'admin' } }))) as Response
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(401)
  })

  it.each(['bearer %s', 'Bearer  %s'])('accepts the scheme written as "%s"', async (shape) => {
    const req = new Request(`${TARGET}/api/mcp`, {
      headers: { authorization: shape.replace('%s', await platformJwt()) },
    })
    expect(await verifyPlatformToken(req, { audience: TARGET, issuer: ISSUER })).toMatchObject({ sub: 'person-1' })
  })

  it('refuses PS256 and HS256 with 401 invalid_token and without a JWKS refetch (alg pinned to RS256)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000) // past the refetch rate limit, so a refetch attempt would show
    const ps256 = await new SignJWT({ iss: ISSUER, aud: TARGET, sub: 'person-1', azp: 'crm-client', org_slug: 'flagbit' })
      .setProtectedHeader({ alg: 'PS256', kid: 'k1', typ: 'at+jwt' })
      .setIssuedAt(now())
      .setExpirationTime(now() + 300)
      .sign(signingKey)
    const hs256 = await new SignJWT({ iss: ISSUER, aud: TARGET, sub: 'person-1', azp: 'crm-client', org_slug: 'flagbit' })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1', typ: 'at+jwt' })
      .setIssuedAt(now())
      .setExpirationTime(now() + 300)
      .sign(new TextEncoder().encode('shared-secret-of-32-bytes-or-more!'))
    const before = jwksFetches
    for (const token of [ps256, hs256]) {
      const res = (await verify(token)) as Response
      expect(res).toBeInstanceOf(Response)
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"')
    }
    expect(jwksFetches).toBe(before)
  })

  it.each([['typ JWT', 'JWT'], ['no typ', undefined]])('refuses a token with %s with 401 invalid_token (typ at+jwt required)', async (_label, typ) => {
    const header: Record<string, unknown> = { alg: 'RS256', kid: 'k1' }
    if (typ) header.typ = typ
    const token = await new SignJWT({ iss: ISSUER, aud: TARGET, sub: 'person-1', azp: 'crm-client', org_slug: 'flagbit' })
      .setProtectedHeader(header as { alg: string })
      .setIssuedAt(now())
      .setExpirationTime(now() + 300)
      .sign(signingKey)
    const res = (await verify(token)) as Response
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"')
  })

  it('answers 403 insufficient_scope when a required scope is missing', async () => {
    const res = (await verify(await platformJwt({ scope: 'read' }), { requiredScope: ['write'] })) as Response
    expect(res.status).toBe(403)
    expect(res.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
  })

  it('tolerates 30 s of clock skew on exp, not 31', async () => {
    expect(await verify(await platformJwt({ exp: now() - 29 }))).toMatchObject({ sub: 'person-1' })
    const res = (await verify(await platformJwt({ exp: now() - 31 }))) as Response
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(401)
  })

  it('accepts aud given as an array that contains this app', async () => {
    expect(await verify(await platformJwt({ aud: [CALLER, TARGET] }))).toMatchObject({ sub: 'person-1' })
    const res = (await verify(await platformJwt({ aud: [CALLER, 'https://other.example.test'] }))) as Response
    expect(res.status).toBe(401)
  })

  it('accepts a rotated key after one JWKS refetch, and fetches at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000) // past the refetch rate limit left by earlier tests
    const rotated = await generateKeyPair('RS256')
    servedKeys.push({ ...(await exportJWK(rotated.publicKey)), kid: 'k2', alg: 'RS256', use: 'sig' })
    const before = jwksFetches
    expect(await verify(await platformJwt({}, rotated.privateKey, 'k2'))).toMatchObject({ sub: 'person-1' })
    expect(jwksFetches).toBe(before + 1)
    // A second unknown kid within the minute does not reach the issuer again.
    const res = (await verify(await platformJwt({}, strangerKey, 'k3'))) as Response
    expect(res.status).toBe(401)
    expect(jwksFetches).toBe(before + 1)
  })

  it('treats a trailing slash on the audience as the same resource', async () => {
    const result = await verifyPlatformToken(request(await platformJwt()), { audience: `${TARGET}/`, issuer: ISSUER })
    expect(result).toMatchObject({ sub: 'person-1' })
  })

  it('accepts a token whose aud carries a trailing slash', async () => {
    expect(await verifyPlatformToken(request(await platformJwt({ aud: `${TARGET}/` })), { audience: TARGET, issuer: ISSUER })).toMatchObject({ sub: 'person-1' })
    expect(
      await verifyPlatformToken(request(await platformJwt({ aud: `${TARGET}/api/mcp/` })), { audience: [TARGET, `${TARGET}/api/mcp`], issuer: ISSUER }),
    ).toMatchObject({ sub: 'person-1' })
  })

  it('reads the issuer from OIDC_ISSUER when not given', async () => {
    vi.stubEnv('OIDC_ISSUER', ISSUER)
    const result = await verifyPlatformToken(request(await platformJwt()), { audience: TARGET })
    expect(result).toMatchObject({ sub: 'person-1' })
  })
})

describe('/.well-known/oauth-protected-resource (c)', () => {
  const ctx = { resource: `${TARGET}/`, issuer: `${ISSUER}/`, scopesSupported: ['read', 'write'] }

  it('serves the RFC 9728 document naming the platform as authorization server', async () => {
    const res = protectedResourceMetadata(new Request(`${TARGET}/.well-known/oauth-protected-resource`), ctx)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({
      resource: TARGET,
      authorization_servers: [ISSUER],
      scopes_supported: ['read', 'write'],
      bearer_methods_supported: ['header'],
    })
  })

  it('answers 405 for other methods', () => {
    const res = protectedResourceMetadata(
      new Request(`${TARGET}/.well-known/oauth-protected-resource`, { method: 'POST' }),
      ctx,
    )
    expect(res.status).toBe(405)
  })

  it('names the metadata document on the origin, whatever path the resource carries', () => {
    expect(protectedResourceMetadataUrl('https://x.test/api/mcp/')).toBe('https://x.test/.well-known/oauth-protected-resource')
    expect(protectedResourceMetadataUrl('https://x.test')).toBe('https://x.test/.well-known/oauth-protected-resource')
  })
})
