import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearEventHandlers,
  clearSeenEvents,
  DEDUP_TTL_MS,
  DELIVERY_HEADER,
  EndSubscription,
  MAX_BODY_BYTES,
  MAX_SEEN_IDS,
  onEvent,
  rememberDelivered,
  receiveEvent,
  SIGNATURE_HEADER,
  signEventBody,
  verifyEventSignature,
  wasDelivered,
} from './receiver'

const SECRET = 'evsecret-123'
const NOW_MS = Date.UTC(2026, 11, 2, 10, 0, 0)
const NOW_S = NOW_MS / 1000
const URL_ = 'https://app.example.test/api/rflgd/events'
const ctx = { secret: SECRET, now: () => NOW_MS }

const event = (id = 'ev-1') => ({
  specversion: '1.0',
  id,
  source: 'demo',
  type: 'rflgd.demo.ping.sent',
  time: '2026-12-02T09:59:00.000Z',
  rflgdtenant: 'acme',
  data: { pingId: '1' },
})

async function deliver(
  body: string,
  options: { signature?: string | null; delivery?: string; method?: string; nowMs?: number } = {},
) {
  const nowMs = options.nowMs ?? NOW_MS
  const headers = new Headers({ 'content-type': 'application/json' })
  const signature = options.signature === undefined ? await signEventBody(SECRET, body, Math.floor(nowMs / 1000)) : options.signature
  if (signature) headers.set(SIGNATURE_HEADER, signature)
  if (options.delivery) headers.set(DELIVERY_HEADER, options.delivery)
  return receiveEvent(new Request(URL_, { method: options.method ?? 'POST', headers, body }), { secret: SECRET, now: () => nowMs })
}

beforeEach(() => {
  clearEventHandlers()
  clearSeenEvents()
})
afterEach(() => vi.restoreAllMocks())

describe('verifyEventSignature', () => {
  it('accepts the platform signature within the window and refuses it outside', async () => {
    const body = JSON.stringify(event())
    expect(await verifyEventSignature(await signEventBody(SECRET, body, NOW_S - 299), body, SECRET, NOW_MS)).toBe(true)
    expect(await verifyEventSignature(await signEventBody(SECRET, body, NOW_S + 299), body, SECRET, NOW_MS)).toBe(true)
    expect(await verifyEventSignature(await signEventBody(SECRET, body, NOW_S - 301), body, SECRET, NOW_MS)).toBe(false)
    expect(await verifyEventSignature(await signEventBody(SECRET, body, NOW_S + 301), body, SECRET, NOW_MS)).toBe(false)
  })

  it('refuses a missing, malformed or forged header and another secret', async () => {
    const body = JSON.stringify(event())
    const good = await signEventBody(SECRET, body, NOW_S)
    expect(await verifyEventSignature(null, body, SECRET, NOW_MS)).toBe(false)
    expect(await verifyEventSignature('v1=abc', body, SECRET, NOW_MS)).toBe(false)
    expect(await verifyEventSignature(`t=${NOW_S}`, body, SECRET, NOW_MS)).toBe(false)
    expect(await verifyEventSignature(good.replace(/v1=./, 'v1=0'), body, SECRET, NOW_MS)).toBe(false)
    expect(await verifyEventSignature(good, body, 'other', NOW_MS)).toBe(false)
    expect(await verifyEventSignature(good, `${body} `, SECRET, NOW_MS)).toBe(false)
  })

  it('accepts the hex digest in upper case', async () => {
    const body = JSON.stringify(event())
    const good = await signEventBody(SECRET, body, NOW_S)
    expect(await verifyEventSignature(good.toUpperCase().replace('T=', 't=').replace('V1=', 'v1='), body, SECRET, NOW_MS)).toBe(true)
  })

  it('accepts any of several v1 parts (secret rotation)', async () => {
    const body = JSON.stringify(event())
    const good = await signEventBody(SECRET, body, NOW_S)
    expect(await verifyEventSignature(`t=${NOW_S},v1=${'0'.repeat(64)},v1=${good.split('v1=')[1]}`, body, SECRET, NOW_MS)).toBe(true)
  })
})

describe('receiveEvent', () => {
  it('runs the handlers for the type and for * and answers delivered', async () => {
    const typed = vi.fn()
    const any = vi.fn()
    onEvent('rflgd.demo.ping.sent', typed)
    onEvent('*', any)
    const res = await deliver(JSON.stringify(event()), { delivery: 'd-1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'delivered' })
    expect(typed).toHaveBeenCalledWith(event(), { deliveryId: 'd-1' })
    expect(any).toHaveBeenCalledTimes(1)
  })

  it('verifies the signature over the raw body, spaces and umlauts included', async () => {
    onEvent('*', vi.fn())
    const body = `{ "specversion": "1.0", "id": "ev-u", "source": "demo", "type": "rflgd.demo.ping.sent",
      "time": "2026-12-02T09:59:00Z", "data": { "name": "Müller" } }`
    expect((await deliver(body)).status).toBe(200)
  })

  it.each([
    ['no signature', null],
    ['a forged signature', `t=${NOW_S},v1=${'a'.repeat(64)}`],
  ])('answers 401 for %s', async (_name, signature) => {
    const handler = vi.fn()
    onEvent('*', handler)
    const res = await deliver(JSON.stringify(event()), { signature })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'invalid_signature' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('answers 401 for a signature older than the window and 200 inside it', async () => {
    onEvent('*', vi.fn())
    const body = JSON.stringify(event())
    expect((await deliver(body, { signature: await signEventBody(SECRET, body, NOW_S - 301) })).status).toBe(401)
    expect((await deliver(body, { signature: await signEventBody(SECRET, body, NOW_S - 299) })).status).toBe(200)
  })

  it.each([
    ['an empty object', '{}'],
    ['no JSON', 'not json'],
    ['a type outside the pattern', JSON.stringify({ ...event(), type: 'demo.ping' })],
  ])('answers 400 invalid_event for %s with a valid signature', async (_name, body) => {
    const res = await deliver(body)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_event' })
  })

  it('answers 413 for a body over 64 KiB before computing any HMAC, with and without Content-Length', async () => {
    const sign = vi.spyOn(crypto.subtle, 'sign')
    const big = JSON.stringify({ ...event(), data: { pad: 'x'.repeat(MAX_BODY_BYTES) } })
    const signature = `t=${NOW_S},v1=${'a'.repeat(64)}`
    const headers = { [SIGNATURE_HEADER]: signature }
    const bytes = new TextEncoder().encode(big)
    const chunked = new Request(URL_, {
      method: 'POST',
      headers,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 1000))
          controller.enqueue(bytes.subarray(1000))
          controller.close()
        },
      }),
      // @ts-expect-error duplex is required for a stream body but missing from the lib types
      duplex: 'half',
    })
    expect(chunked.headers.get('content-length')).toBeNull()
    const streamed = await receiveEvent(chunked, ctx)
    expect(streamed.status).toBe(413)
    expect(await streamed.json()).toEqual({ error: 'payload_too_large' })
    const declared = await receiveEvent(
      new Request(URL_, { method: 'POST', headers: { ...headers, 'content-length': String(MAX_BODY_BYTES + 1) }, body: '{}' }),
      ctx,
    )
    expect(declared.status).toBe(413)
    expect(sign).not.toHaveBeenCalled()
  })

  it('accepts a body of exactly 64 KiB', async () => {
    onEvent('*', vi.fn())
    const pad = 'x'.repeat(MAX_BODY_BYTES - JSON.stringify({ ...event(), data: { pad: '' } }).length)
    const body = JSON.stringify({ ...event(), data: { pad } })
    expect(new TextEncoder().encode(body).byteLength).toBe(MAX_BODY_BYTES)
    expect((await deliver(body)).status).toBe(200)
  })

  it('answers duplicate for a second delivery of the same id and runs the handler once', async () => {
    const handler = vi.fn()
    onEvent('rflgd.demo.ping.sent', handler)
    await deliver(JSON.stringify(event()))
    const res = await deliver(JSON.stringify(event()), { delivery: 'd-2' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'duplicate' })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('runs the handlers once for two deliveries of the same id that overlap', async () => {
    let release!: () => void
    const handler = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    onEvent('rflgd.demo.ping.sent', handler)
    const first = deliver(JSON.stringify(event()), { delivery: 'd-1' })
    const second = deliver(JSON.stringify(event()), { delivery: 'd-2' })
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    release()
    const [a, b] = await Promise.all([first, second])
    expect(await a.json()).toEqual({ status: 'delivered' })
    expect(await b.json()).toEqual({ status: 'delivered' })
    expect(handler).toHaveBeenCalledTimes(1)
    // The next repeat, after both finished, is a plain duplicate.
    expect(await (await deliver(JSON.stringify(event()))).json()).toEqual({ status: 'duplicate' })
  })

  it('forgets a delivered id after 24 hours and delivers it again', async () => {
    const handler = vi.fn()
    onEvent('rflgd.demo.ping.sent', handler)
    await deliver(JSON.stringify(event()))
    expect(await (await deliver(JSON.stringify(event()), { nowMs: NOW_MS + DEDUP_TTL_MS })).json()).toEqual({ status: 'duplicate' })
    expect(await (await deliver(JSON.stringify(event()), { nowMs: NOW_MS + DEDUP_TTL_MS + 1 })).json()).toEqual({ status: 'delivered' })
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('keeps at most MAX_SEEN_IDS delivered ids, forgetting the oldest first', () => {
    rememberDelivered('first', NOW_MS)
    for (let i = 0; i < MAX_SEEN_IDS; i++) rememberDelivered(`ev-${i}`, NOW_MS + i)
    expect(wasDelivered('first', NOW_MS + MAX_SEEN_IDS)).toBe(false)
    expect(wasDelivered('ev-0', NOW_MS + MAX_SEEN_IDS)).toBe(true)
    expect(wasDelivered(`ev-${MAX_SEEN_IDS - 1}`, NOW_MS + MAX_SEEN_IDS)).toBe(true)
  })

  it('sweeps expired ids at most once a minute, from the oldest', () => {
    rememberDelivered('old', NOW_MS)
    rememberDelivered('young', NOW_MS + DEDUP_TTL_MS)
    // Within the sweep interval the expired id stays in the map but no longer counts.
    rememberDelivered('x', NOW_MS + DEDUP_TTL_MS + 1)
    expect(wasDelivered('old', NOW_MS + DEDUP_TTL_MS + 1)).toBe(false)
    expect(wasDelivered('young', NOW_MS + DEDUP_TTL_MS + 1)).toBe(true)
    // Past the interval, the next insert drops it and stops at the first live id.
    rememberDelivered('y', NOW_MS + DEDUP_TTL_MS + 60_001)
    expect(wasDelivered('young', NOW_MS + DEDUP_TTL_MS + 60_001)).toBe(true)
  })

  it('answers 500 when a handler throws, logs without body or secret, and lets the retry through', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const handler = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(undefined)
    onEvent('rflgd.demo.ping.sent', handler)
    const body = JSON.stringify({ ...event(), data: { name: 'Müller' } })
    const first = await deliver(body, { delivery: 'd-1' })
    expect(first.status).toBe(500)
    expect(await first.json()).toEqual({ error: 'handler_failed' })
    const logged = error.mock.calls.map((call) => call.join(' ')).join('\n')
    expect(logged).toContain('rflgd.demo.ping.sent')
    expect(logged).toContain('ev-1')
    expect(logged).toContain('db down')
    expect(logged).not.toContain(SECRET)
    expect(logged).not.toContain('Müller')
    const second = await deliver(body, { delivery: 'd-1' })
    expect(second.status).toBe(200)
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('answers 410 when a handler ends the subscription', async () => {
    onEvent('rflgd.demo.ping.sent', () => {
      throw new EndSubscription()
    })
    const res = await deliver(JSON.stringify(event()))
    expect(res.status).toBe(410)
    expect(await res.json()).toEqual({ error: 'subscription_ended' })
  })

  it('answers ignored without a handler for the type', async () => {
    onEvent('rflgd.demo.ping.answered', vi.fn())
    const res = await deliver(JSON.stringify(event()))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ignored' })
  })

  it('stops calling a handler after its unsubscribe', async () => {
    const handler = vi.fn()
    const off = onEvent('rflgd.demo.ping.sent', handler)
    off()
    expect(await (await deliver(JSON.stringify(event()))).json()).toEqual({ status: 'ignored' })
    expect(handler).not.toHaveBeenCalled()
  })

  it('answers 405 for GET', async () => {
    const res = await receiveEvent(new Request(URL_), ctx)
    expect(res.status).toBe(405)
  })
})
