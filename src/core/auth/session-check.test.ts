import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createOidcStrategy } from '../../payload/strategy'
import { cookieSessionStore } from '../cookie-session-store'
import { shellInfo } from '../shell-info'
import { OIDC_COOKIE, type OidcEnv } from './oidc-config'
import { signSessionCookie, verifySessionCookie } from './oidc-cookie'
import { refreshAccessToken } from './oidc-refresh'
import { clearRevocations, recordLogout } from './revocations'
import {
  clearSessionChecks,
  isSessionInactive,
  MAX_CHECKED_SESSIONS,
  SESSION_CHECK_CONFIRM_MS,
  SESSION_CHECK_INTERVAL_MS,
  SESSION_CHECK_RETRY_MS,
} from './session-check'

const SECRET = 'x'.repeat(32)
const ISSUER = 'https://id.example.test/oidc'
const MINUTE = 60_000
const START = 1_800_000_000_000
const realSetTimeout = globalThis.setTimeout
const REGISTRY = Symbol.for('rflgd.shell.session-checks')

const env: OidcEnv = {
  issuer: ISSUER,
  clientId: 'module',
  clientSecret: 'secret',
  redirectUri: 'https://app.example.test/api/oidc/callback',
  authSecret: SECRET,
  baseUrl: 'https://app.example.test',
}

type Introspect = (token: string, init: RequestInit) => Response | Promise<Response>

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** The platform: refresh tokens that are active, rotated on refresh, and revoked together. */
function stubPlatform() {
  const platform = {
    active: new Set(['r1']),
    introspected: [] as string[],
    authorization: [] as (string | null)[],
    discoveries: 0,
    hasEndpoint: true,
    introspect: null as Introspect | null,
    beforeRefreshAnswer: null as (() => Promise<void>) | null,
  }
  const fetchMock = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input)
    if (url.endsWith('/.well-known/openid-configuration')) {
      platform.discoveries += 1
      return json({
        issuer: ISSUER,
        token_endpoint: `${ISSUER}/token`,
        ...(platform.hasEndpoint ? { introspection_endpoint: `${ISSUER}/token/introspection` } : {}),
      })
    }
    const form = new URLSearchParams(String(init.body))
    if (url === `${ISSUER}/token/introspection`) {
      const token = form.get('token') ?? ''
      platform.introspected.push(token)
      platform.authorization.push(new Headers(init.headers).get('authorization'))
      return platform.introspect?.(token, init) ?? json({ active: platform.active.has(token) })
    }
    if (url === `${ISSUER}/token`) {
      const old = form.get('refresh_token') ?? ''
      if (!platform.active.delete(old)) return json({ error: 'invalid_grant' }, 400)
      const next = `${old}+`
      platform.active.add(next)
      await platform.beforeRefreshAnswer?.()
      return json({ access_token: 'at', token_type: 'bearer', refresh_token: next, expires_in: 3600 })
    }
    throw new Error(`unexpected request to ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return platform
}

let platform: ReturnType<typeof stubPlatform>
let confirmPauses = 0

const person = { sub: 'u-1', email: 'a@example.test', sid: 's-1', signedInAt: START - 60 * MINUTE }
const cookieWith = (refreshToken: string | null, overrides = {}) =>
  signSessionCookie(SECRET, { ...person, refreshToken, ...overrides })
const read = async (cookie: string) => (await verifySessionCookie(SECRET, cookie, env)) !== null
const passMinutes = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE)
const restart = () => {
  clearSessionChecks()
  clearRevocations()
}

/** Runs `fn` as another module process: its own registry, the same platform. */
async function onOtherInstance<T>(other: { registry?: unknown }, fn: () => Promise<T>): Promise<T> {
  const holder = globalThis as Record<symbol, unknown>
  const own = holder[REGISTRY]
  holder[REGISTRY] = other.registry
  try {
    return await fn()
  } finally {
    other.registry = holder[REGISTRY]
    holder[REGISTRY] = own
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ['Date'] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  // The pause before a negative answer is confirmed: recorded, not waited for.
  confirmPauses = 0
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms !== SESSION_CHECK_CONFIRM_MS) return realSetTimeout(fn, ms)
    confirmPauses += 1
    return realSetTimeout(fn, 0)
  }) as typeof setTimeout)
  restart()
  platform = stubPlatform()
})

afterEach(() => {
  restart()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a session the platform revoked', () => {
  it('ends within 15 minutes although the push was missed', async () => {
    const cookie = await cookieWith('r1')
    expect(await read(cookie)).toBe(true)
    platform.active.clear()
    passMinutes(9)
    expect(await read(cookie)).toBe(true)
    passMinutes(1)
    expect(await read(cookie)).toBe(false)
  })

  it('is refused by the first read after a restart that lost the logout', async () => {
    const cookie = await cookieWith('r1')
    recordLogout({ sid: 's-1', sub: 'u-1' }, Date.now())
    platform.active.clear()
    expect(await read(cookie)).toBe(false)
    restart()
    expect(await read(cookie)).toBe(false)
  })

  it('is refused by the first read after a long idle time', async () => {
    const cookie = await cookieWith('r1')
    expect(await read(cookie)).toBe(true)
    platform.active.clear()
    passMinutes(24 * 60)
    expect(await read(cookie)).toBe(false)
  })

  it('ends on every instance, each with its own check', async () => {
    const cookie = await cookieWith('r1')
    const other = {}
    expect(await read(cookie)).toBe(true)
    expect(await onOtherInstance(other, () => read(cookie))).toBe(true)
    platform.active.clear()
    passMinutes(10)
    expect(await read(cookie)).toBe(false)
    expect(await onOtherInstance(other, () => read(cookie))).toBe(false)
  })

  it('ends for a client that only calls the REST API with the session cookie', async () => {
    vi.stubEnv('AUTH_SECRET', SECRET)
    vi.stubEnv('OIDC_ISSUER', ISSUER)
    vi.stubEnv('OIDC_CLIENT_ID', 'module')
    vi.stubEnv('OIDC_CLIENT_SECRET', 'secret')
    vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://app.example.test')
    vi.stubEnv('RFLGD_DIRECTORY_ENFORCE', 'false')
    const payload = { find: async () => ({ docs: [{ id: 1, email: person.email }] }) }
    const headers = new Headers({ cookie: `${OIDC_COOKIE}=${await cookieWith('r1')}` })
    const authenticate = async () =>
      (await createOidcStrategy().authenticate({ payload, headers } as never)).user

    expect(await authenticate()).not.toBeNull()
    platform.active.clear()
    passMinutes(10)
    expect(await authenticate()).toBeNull()
  })

  it('ends through the cookie session store', async () => {
    platform.active.clear()
    const req = new Request('https://app.example.test/', {
      headers: { cookie: `${OIDC_COOKIE}=${await cookieWith('r1')}` },
    })
    expect(await cookieSessionStore(env).load(req)).toBeNull()
  })

  it('ends at once when the push arrives, without asking the platform', async () => {
    const cookie = await cookieWith('r1')
    expect(await read(cookie)).toBe(true)
    recordLogout({ sid: 's-1', sub: 'u-1' }, Date.now())
    expect(await read(cookie)).toBe(false)
    expect(platform.introspected).toHaveLength(1)
  })

  it('is not asked about again once refused', async () => {
    platform.active.clear()
    const cookie = await cookieWith('r1')
    for (let i = 0; i < 3; i++) {
      expect(await read(cookie)).toBe(false)
      passMinutes(20)
    }
    expect(platform.introspected).toEqual(['r1', 'r1'])
  })

  it('counts the interval from when the check was sent, not answered', async () => {
    const cookie = await cookieWith('r1')
    platform.introspect = async () => {
      platform.active.clear()
      passMinutes(1)
      return json({ active: true })
    }
    expect(await read(cookie)).toBe(true)
    platform.introspect = null
    passMinutes(9)
    expect(await read(cookie)).toBe(false)
  })
})

describe('a negative answer', () => {
  /** Answers `answers` in turn, then like the platform. */
  const answering = (...answers: Response[]): Introspect => (token) =>
    answers.shift() ?? json({ active: platform.active.has(token) })

  it('is confirmed after a short pause before the read is refused', async () => {
    platform.active.clear()
    expect(await read(await cookieWith('r1'))).toBe(false)
    expect(platform.introspected).toEqual(['r1', 'r1'])
    expect(confirmPauses).toBe(1)
  })

  it('that was momentary keeps the session and leaves no trace', async () => {
    const cookie = await cookieWith('r1')
    platform.introspect = answering(json({ active: false }))
    expect(await read(cookie)).toBe(true)
    expect(await read(cookie)).toBe(true)
    expect(platform.introspected).toEqual(['r1', 'r1'])
    platform.introspect = answering(json({ active: false }))
    passMinutes(10)
    expect(await read(cookie)).toBe(true)
    expect(platform.introspected).toHaveLength(4)
  })

  it('holds back every concurrent read until it is confirmed', async () => {
    platform.active.clear()
    const cookie = await cookieWith('r1')
    expect(await Promise.all([read(cookie), read(cookie), read(cookie)])).toEqual([false, false, false])
    expect(platform.introspected).toHaveLength(2)
  })

  it('without an answer to the second request keeps the session, and the next negative one ends it', async () => {
    platform.active.clear()
    const cookie = await cookieWith('r1')
    platform.introspect = answering(json({ active: false }), new Response('', { status: 503 }))
    expect(await read(cookie)).toBe(true)
    vi.setSystemTime(Date.now() + SESSION_CHECK_RETRY_MS)
    expect(await read(cookie)).toBe(false)
    expect(platform.introspected).toHaveLength(3)
  })

  it('for the renewed cookie is not stored when another token of the sign-in is active', async () => {
    expect(await read(await cookieWith('r1'))).toBe(true)
    passMinutes(10)
    platform.active.add('r2')
    platform.introspect = answering(json({ active: false }))
    expect(await read(await cookieWith('r2'))).toBe(true)
    platform.active.delete('r1')
    passMinutes(10)
    expect(await read(await cookieWith('r2'))).toBe(true)
  })
})

describe('sign-ins that cannot be told apart', () => {
  const unnamed = (refreshToken: string, overrides = {}) =>
    isSessionInactive({ sub: 'u-1', refreshToken, ...overrides }, env)

  it.each([
    ['neither sid nor signedInAt', {}],
    ['no sid', { signedInAt: START }],
    ['no signedInAt', { sid: 's-1' }],
  ])('share no confirmation: %s', async (_name, fields) => {
    expect(await unnamed('r1', fields)).toBe(false)
    expect(await unnamed('revoked', fields)).toBe(true)
    expect(await unnamed('r1', fields)).toBe(false)
  })

  it('still share the check of one token', async () => {
    await Promise.all([unnamed('r1'), unnamed('r1')])
    expect(await unnamed('r1')).toBe(false)
    expect(platform.introspected).toEqual(['r1'])
  })

  it('still follow a rotation of this process', async () => {
    await refreshAccessToken(env, 'r1')
    expect(await unnamed('r1')).toBe(false)
    expect(await unnamed('r1+')).toBe(false)
    platform.active.clear()
    passMinutes(10)
    expect(await unnamed('r1')).toBe(true)
    expect(await unnamed('r1+')).toBe(true)
  })
})

describe('the number of checks', () => {
  it('is one per session and interval, shared by concurrent reads', async () => {
    const cookie = await cookieWith('r1')
    expect(await Promise.all(Array.from({ length: 20 }, () => read(cookie)))).not.toContain(false)
    passMinutes(9)
    expect(await read(cookie)).toBe(true)
    expect(platform.introspected).toEqual(['r1'])
    passMinutes(1)
    await Promise.all([read(cookie), read(cookie)])
    expect(platform.introspected).toEqual(['r1', 'r1'])
    expect(platform.discoveries).toBe(1)
  })

  it('is zero for a session without refresh token', async () => {
    expect(await read(await cookieWith(null))).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('is zero without provider configuration', async () => {
    for (const name of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) vi.stubEnv(name, '')
    expect(await verifySessionCookie(SECRET, await cookieWith('r1'))).not.toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('authenticates as the module', async () => {
    await read(await cookieWith('r1'))
    expect(platform.authorization).toEqual([`Basic ${btoa('module:secret')}`])
  })

  it('remembers a bounded number of sessions', async () => {
    platform.introspect = () => json({ active: true })
    const session = (i: number) => ({ sub: `u-${i}`, sid: `s-${i}`, signedInAt: START, refreshToken: `t-${i}` })
    for (let i = 0; i <= MAX_CHECKED_SESSIONS; i++) await isSessionInactive(session(i), env)
    const { sessions } = (globalThis as Record<symbol, unknown>)[REGISTRY] as { sessions: Map<string, unknown> }
    expect(sessions.size).toBe(MAX_CHECKED_SESSIONS)
    const before = platform.introspected.length
    await isSessionInactive(session(MAX_CHECKED_SESSIONS), env)
    expect(platform.introspected).toHaveLength(before)
    await isSessionInactive(session(0), env)
    expect(platform.introspected).toHaveLength(before + 1)
  })
})

describe('a platform that gives no answer', () => {
  const hang: Introspect = (_token, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    })

  it.each<[string, Introspect]>([
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['timeout', hang],
    ['400', () => json({ error: 'invalid_request' }, 400)],
    ['401', () => json({ error: 'invalid_client' }, 401)],
    ['404', () => new Response('not found', { status: 404 })],
    ['429', () => new Response('slow down', { status: 429 })],
    ['500 with active: false', () => json({ active: false }, 500)],
    ['503', () => new Response('', { status: 503 })],
    ['invalid JSON', () => new Response('<html>', { headers: { 'content-type': 'application/json' } })],
    ['no boolean', () => json({ active: 'false' })],
    ['empty object', () => json({})],
  ])('keeps the session and asks again after the back-off: %s', async (_name, introspect) => {
    const cookie = await cookieWith('r1')
    platform.active.clear()
    platform.introspect = introspect
    expect(await read(cookie)).toBe(true)
    expect(await read(cookie)).toBe(true)
    expect(platform.introspected).toHaveLength(1)
    platform.introspect = null
    vi.setSystemTime(Date.now() + SESSION_CHECK_RETRY_MS)
    expect(await read(cookie)).toBe(false)
  })

  it('keeps the session with an older platform and notices its upgrade', async () => {
    const cookie = await cookieWith('r1')
    platform.active.clear()
    platform.hasEndpoint = false
    expect(await read(cookie)).toBe(true)
    expect(await read(cookie)).toBe(true)
    expect(platform.discoveries).toBe(1)
    platform.hasEndpoint = true
    vi.setSystemTime(Date.now() + SESSION_CHECK_RETRY_MS)
    expect(await read(cookie)).toBe(false)
  })

  it('pauses the checks of every session during an outage', async () => {
    platform.introspect = () => new Response('', { status: 503 })
    await read(await cookieWith('r1'))
    await read(await cookieWith('r2', { sub: 'u-2', sid: 's-2' }))
    expect(platform.introspected).toEqual(['r1'])
  })

  it('does not pause other sessions when it refuses to answer for one', async () => {
    platform.introspect = (token) => (token === 'r1' ? json({ error: 'invalid_request' }, 400) : json({ active: false }))
    expect(await read(await cookieWith('r1'))).toBe(true)
    expect(await read(await cookieWith('r2', { sub: 'u-2', sid: 's-2' }))).toBe(false)
  })

  it('warns once per outage and never logs the token', async () => {
    platform.introspect = () => Promise.reject(new TypeError('fetch failed'))
    const cookie = await cookieWith('r1')
    await read(cookie)
    vi.setSystemTime(Date.now() + SESSION_CHECK_RETRY_MS)
    await read(cookie)
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('r1')
  })
})

describe('after a refresh token rotation', () => {
  it('a request with the previous cookie stays signed in', async () => {
    const previous = await cookieWith('r1')
    await refreshAccessToken(env, 'r1')
    expect(await read(previous)).toBe(true)
    expect(platform.introspected).toEqual(['r1', 'r1+'])
    expect(await read(await cookieWith('r1+'))).toBe(true)
    expect(platform.introspected).toHaveLength(2)
  })

  it('a check that overlaps the refresh waits for its result', async () => {
    const previous = await cookieWith('r1')
    let answer = () => {}
    platform.beforeRefreshAnswer = () => new Promise<void>((resolve) => (answer = resolve))
    const refresh = refreshAccessToken(env, 'r1')
    await vi.waitFor(() => expect(platform.active.has('r1+')).toBe(true))
    const reads = Promise.all([read(previous), read(previous)])
    await vi.waitFor(() => expect(platform.introspected).toEqual(['r1']))
    answer()
    await refresh
    expect(await reads).toEqual([true, true])
  })

  it('an overlapping refresh that hangs is no answer either', async () => {
    const previous = await cookieWith('r1')
    platform.beforeRefreshAnswer = () => new Promise<void>(() => {})
    void refreshAccessToken(env, 'r1')
    await vi.waitFor(() => expect(platform.active.has('r1+')).toBe(true))
    expect(await read(previous)).toBe(true)
  })

  it('follows several rotations, and still ends with the grant', async () => {
    const first = await cookieWith('r1')
    await refreshAccessToken(env, 'r1')
    await refreshAccessToken(env, 'r1+')
    expect(await read(first)).toBe(true)
    platform.active.clear()
    passMinutes(10)
    expect(await read(first)).toBe(false)
  })

  it('a refused second refresh of the old token does not hide the rotation', async () => {
    await refreshAccessToken(env, 'r1')
    expect(await refreshAccessToken(env, 'r1')).toBeNull()
    expect(await read(await cookieWith('r1'))).toBe(true)
  })

  it('a second instance that confirmed the session keeps accepting the previous cookie', async () => {
    const previous = await cookieWith('r1')
    const other = {}
    expect(await onOtherInstance(other, () => read(previous))).toBe(true)
    await refreshAccessToken(env, 'r1')
    passMinutes(5)
    expect(await onOtherInstance(other, () => read(previous))).toBe(true)
  })

  it('a second instance accepts the previous cookie once it has seen the renewed one', async () => {
    const other = {}
    await refreshAccessToken(env, 'r1')
    await onOtherInstance(other, async () => {
      expect(await read(await cookieWith('r1+'))).toBe(true)
      passMinutes(11)
      expect(await read(await cookieWith('r1'))).toBe(true)
    })
  })

  it('a second instance that knows nothing refuses only the old cookie, never the renewed one', async () => {
    const other = {}
    await refreshAccessToken(env, 'r1')
    await onOtherInstance(other, async () => {
      expect(await read(await cookieWith('r1'))).toBe(false)
      expect(await read(await cookieWith('r1+'))).toBe(true)
      expect(await read(await cookieWith('r1'))).toBe(true)
    })
  })

  it('refusing the old cookie leaves the browser its renewed one', async () => {
    const req = new Request('https://app.example.test/api/shell-info', {
      headers: { cookie: `${OIDC_COOKIE}=${await cookieWith('r1')}` },
    })
    await refreshAccessToken(env, 'r1')
    const res = await onOtherInstance({}, () =>
      shellInfo(req, { platformUrl: 'https://id.example.test', sessions: cookieSessionStore(env) }),
    )
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(platform.active).toEqual(new Set(['r1+']))
  })

  it('concurrent reads with both cookies on an instance that knows nothing keep the renewed one', async () => {
    const [previous, renewed] = [await cookieWith('r1'), await cookieWith('r1+')]
    await refreshAccessToken(env, 'r1')
    await onOtherInstance({}, async () => {
      const [, renewedValid] = await Promise.all([read(previous), read(renewed)])
      expect(renewedValid).toBe(true)
    })
  })

  it('checks never spend a refresh token', async () => {
    const cookie = await cookieWith('r1')
    for (let i = 0; i < 5; i++) {
      await Promise.all([read(cookie), read(cookie)])
      passMinutes(SESSION_CHECK_INTERVAL_MS / MINUTE)
    }
    expect(platform.active).toEqual(new Set(['r1']))
  })
})
