import { afterEach, describe, expect, it, vi } from 'vitest'

import { SIGNATURE_HEADER, signEventBody } from '../../core/events/receiver'
import { POST } from './rflgd-events'

const URL_ = 'https://app.example.test/api/rflgd/events'
const SECRET = 'evsecret'

afterEach(() => vi.unstubAllEnvs())

describe('POST /api/rflgd/events (Next wrapper)', () => {
  it('answers 503 events-not-configured without RFLGD_EVENTS_SECRET', async () => {
    vi.stubEnv('RFLGD_EVENTS_SECRET', '')
    const res = await POST(new Request(URL_, { method: 'POST', body: '{}' }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'events-not-configured' })
  })

  it('answers 401 for an unsigned delivery', async () => {
    vi.stubEnv('RFLGD_EVENTS_SECRET', SECRET)
    const res = await POST(new Request(URL_, { method: 'POST', body: '{}' }))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'invalid_signature' })
  })

  it('answers 400 for a signed body that is no envelope', async () => {
    vi.stubEnv('RFLGD_EVENTS_SECRET', SECRET)
    const res = await POST(
      new Request(URL_, { method: 'POST', headers: { [SIGNATURE_HEADER]: await signEventBody(SECRET, '{}') }, body: '{}' }),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'invalid_event' })
  })
})
