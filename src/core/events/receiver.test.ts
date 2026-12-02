import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearEventHandlers,
  clearSeenEvents,
  DELIVERY_HEADER,
  EndSubscription,
  onEvent,
  receiveEvent,
  SIGNATURE_HEADER,
  signEventBody,
  verifyEventSignature,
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

async function deliver(body: string, options: { signature?: string | null; delivery?: string; method?: string } = {}) {
  const headers = new Headers({ 'content-type': 'application/json' })
  const signature = options.signature === undefined ? await signEventBody(SECRET, body, NOW_S) : options.signature
  if (signature) headers.set(SIGNATURE_HEADER, signature)
  if (options.delivery) headers.set(DELIVERY_HEADER, options.delivery)
  return receiveEvent(new Request(URL_, { method: options.method ?? 'POST', headers, body }), ctx)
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

  it('answers duplicate for a second delivery of the same id and runs the handler once', async () => {
    const handler = vi.fn()
    onEvent('rflgd.demo.ping.sent', handler)
    await deliver(JSON.stringify(event()))
    const res = await deliver(JSON.stringify(event()), { delivery: 'd-2' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'duplicate' })
    expect(handler).toHaveBeenCalledTimes(1)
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
