import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RflgdEvent } from './envelope'
import { createEventPublisher, EventError } from './publisher'

const ISSUER = 'https://app.rfl.gd/oidc'
const options = { issuer: ISSUER, clientId: 'c', clientSecret: 's', source: 'demo' }
const input = { type: 'rflgd.demo.ping.sent', subject: 'rflgd://acme/demo/ping/1', data: { pingId: '1' } }

function fakeFetch(responses: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    const next = responses.shift()
    if (!next) throw new Error(`unexpected call ${String(url)}`)
    return new Response(JSON.stringify(next[1]), { status: next[0] })
  })
  return { fn: fn as unknown as typeof fetch, calls }
}

const token = (value: string) => [200, { access_token: value, expires_in: 600 }] as [number, unknown]
const accepted = (ids: string[]) => [202, { accepted: ids }] as [number, unknown]
const headerOf = (call: { init?: RequestInit }, name: string) => (call.init?.headers as Record<string, string>)[name]
const bodyOf = (call: { init?: RequestInit }) => JSON.parse(String(call.init?.body)) as RflgdEvent[]

afterEach(() => vi.unstubAllEnvs())

describe('createEventPublisher', () => {
  it('publishes one event as a signed-in app with the events:publish scope', async () => {
    const { fn, calls } = fakeFetch([token('t1'), accepted(['x'])])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    await expect(publisher.publish(input)).resolves.toEqual({ accepted: ['x'] })
    expect(calls.map((c) => c.url)).toEqual([`${ISSUER}/token`, 'https://app.rfl.gd/api/platform/events'])
    expect(String(calls[0]?.init?.body)).toContain('scope=events%3Apublish')
    expect(calls[1]?.init?.method).toBe('POST')
    expect(headerOf(calls[1]!, 'authorization')).toBe('Bearer t1')
    expect(headerOf(calls[1]!, 'content-type')).toBe('application/json')
    const [event] = bodyOf(calls[1]!)
    expect(event).toMatchObject({ specversion: '1.0', source: 'demo', ...input })
    expect(event?.id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('sends a batch in one body and keeps finished envelopes as they are', async () => {
    const { fn, calls } = fakeFetch([token('t1'), accepted(['a', 'b'])])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    const ready = publisher.build(input)
    await publisher.publish([ready, { type: 'rflgd.demo.ping.answered' }])
    const body = bodyOf(calls[1]!)
    expect(body).toHaveLength(2)
    expect(body[0]).toEqual(ready)
    expect(body[1]).toMatchObject({ type: 'rflgd.demo.ping.answered', source: 'demo' })
  })

  it('refreshes the token once on 401', async () => {
    const { fn, calls } = fakeFetch([token('old'), [401, {}], token('new'), accepted(['x'])])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    await publisher.publish(input)
    expect(headerOf(calls[3]!, 'authorization')).toBe('Bearer new')
  })

  it('throws an EventError with the platform code on 403 and 400', async () => {
    const { fn } = fakeFetch([
      token('t'),
      [403, { error: { code: 'insufficient_scope', message: 'Scope events:publish fehlt' } }],
      [400, {}],
    ])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    const forbidden = await publisher.publish(input).catch((e: unknown) => e)
    expect(forbidden).toBeInstanceOf(EventError)
    expect(forbidden).toMatchObject({ status: 403, code: 'insufficient_scope', message: 'Scope events:publish fehlt' })
    const invalid = await publisher.publish(input).catch((e: unknown) => e)
    expect(invalid).toMatchObject({ status: 400, code: 'invalid_event' })
  })

  it('refuses a finished envelope that is no valid event before touching the network', async () => {
    const { fn, calls } = fakeFetch([])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    const broken = { ...publisher.build(input), specversion: '0.3' } as unknown as RflgdEvent
    await expect(publisher.publish([broken])).rejects.toMatchObject({ code: 'invalid_event', status: 400 })
    expect(calls).toHaveLength(0)
  })

  it('fails with 401 failed when the platform refuses the refreshed token too', async () => {
    const { fn, calls } = fakeFetch([token('old'), [401, {}], token('new'), [401, {}]])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    await expect(publisher.publish(input)).rejects.toMatchObject({ status: 401, code: 'failed' })
    expect(calls).toHaveLength(4)
  })

  it('refuses more than 100 events before touching the network', async () => {
    const { fn, calls } = fakeFetch([])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    const many = Array.from({ length: 101 }, () => input)
    await expect(publisher.publish(many)).rejects.toMatchObject({ code: 'too_many_events', status: 400 })
    expect(calls).toHaveLength(0)
  })

  it('fetches missed events with the events:subscribe scope', async () => {
    const page = { events: [{ ...input, specversion: '1.0', id: 'ev-2', source: 'demo', time: '2026-12-02T10:00:00Z' }], next: 'ev-2' }
    const { fn, calls } = fakeFetch([token('t'), [200, page], [200, { events: [] }]])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    await expect(
      publisher.fetchEvents({ since: 'ev-1', types: ['rflgd.demo.ping.sent', 'rflgd.demo.ping.answered'], limit: 50 }),
    ).resolves.toEqual(page)
    expect(String(calls[0]?.init?.body)).toContain('scope=events%3Asubscribe')
    expect(calls[1]?.url).toBe(
      'https://app.rfl.gd/api/platform/events?since=ev-1&types=rflgd.demo.ping.sent%2Crflgd.demo.ping.answered&limit=50',
    )
    expect(calls[1]?.init?.method).toBe('GET')
    await expect(publisher.fetchEvents()).resolves.toEqual({ events: [] })
    expect(calls[2]?.url).toBe('https://app.rfl.gd/api/platform/events')
  })

  it('turns a fetchEvents failure and a malformed page into EventError', async () => {
    const { fn } = fakeFetch([
      token('t'),
      [403, { error: { code: 'insufficient_scope', message: 'Scope events:subscribe fehlt' } }],
      [200, { events: [{ id: 'x' }] }],
      [200, { nope: true }],
    ])
    const publisher = createEventPublisher({ ...options, fetch: fn })
    await expect(publisher.fetchEvents()).rejects.toMatchObject({ status: 403, code: 'insufficient_scope' })
    await expect(publisher.fetchEvents()).rejects.toMatchObject({ status: 200, code: 'invalid_event' })
    await expect(publisher.fetchEvents()).rejects.toMatchObject({ status: 200, code: 'failed' })
  })

  it('gives up on a platform request after requestTimeoutMs with status 0 and code network', async () => {
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error))
      })) as unknown as typeof fetch
    const publisher = createEventPublisher({ ...options, fetch: hanging, requestTimeoutMs: 20 })
    await expect(publisher.publish(input)).rejects.toMatchObject({ status: 0, code: 'network' })
  })

  it('reads the source from NEXT_PUBLIC_RFLGD_APP_KEY when not given', async () => {
    vi.stubEnv('NEXT_PUBLIC_RFLGD_APP_KEY', 'kollega')
    const { fn, calls } = fakeFetch([token('t'), accepted(['x'])])
    await createEventPublisher({ ...options, source: undefined, fetch: fn }).publish(input)
    expect(bodyOf(calls[1]!)[0]?.source).toBe('kollega')
  })

  it('requires the OIDC client and a source', () => {
    expect(() => createEventPublisher({ issuer: '', clientId: '', clientSecret: '', source: 'demo' })).toThrow(/required/)
    vi.stubEnv('NEXT_PUBLIC_RFLGD_APP_KEY', '')
    expect(() => createEventPublisher({ ...options, source: undefined })).toThrow(/source/)
  })
})
