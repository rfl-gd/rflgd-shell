import { describe, expect, it } from 'vitest'

import { buildEvent, EVENT_TYPE_PATTERN, parseEvent } from './envelope'

const TYPE = 'rflgd.demo.ping.sent'

describe('buildEvent', () => {
  it('fills the CloudEvents envelope around the input', () => {
    const event = buildEvent({ type: TYPE, source: 'demo', subject: 'rflgd://acme/demo/ping/1', data: { pingId: '1' } })
    expect(event).toMatchObject({
      specversion: '1.0',
      source: 'demo',
      type: TYPE,
      subject: 'rflgd://acme/demo/ping/1',
      datacontenttype: 'application/json',
      data: { pingId: '1' },
    })
    expect(event.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(event.time).toBe(new Date(event.time).toISOString())
  })

  it('leaves subject and data out when not given', () => {
    const event = buildEvent({ type: TYPE, source: 'demo' })
    expect('subject' in event).toBe(false)
    expect('data' in event).toBe(false)
  })

  it('gives every event its own id', () => {
    expect(buildEvent({ type: TYPE, source: 'demo' }).id).not.toBe(buildEvent({ type: TYPE, source: 'demo' }).id)
  })

  it.each(['demo.ping', 'rflgd.demo.ping', 'rflgd.Demo.ping.sent', 'rflgd..ping.sent'])('rejects type %s', (type) => {
    expect(() => buildEvent({ type, source: 'demo' })).toThrow(TypeError)
    expect(EVENT_TYPE_PATTERN.test(type)).toBe(false)
  })

  it('rejects an empty source', () => {
    expect(() => buildEvent({ type: TYPE, source: '' })).toThrow(TypeError)
  })
})

describe('parseEvent', () => {
  const valid = {
    specversion: '1.0',
    id: 'ev-1',
    source: 'demo',
    type: TYPE,
    time: '2026-12-02T10:00:00.000Z',
    datacontenttype: 'application/json',
    data: { pingId: '1' },
  }

  it('returns a well-formed envelope, with the platform tenant when present', () => {
    expect(parseEvent(valid)).toEqual(valid)
    expect(parseEvent({ ...valid, rflgdtenant: 'acme', subject: 'rflgd://acme/demo/ping/1' })).toMatchObject({
      rflgdtenant: 'acme',
      subject: 'rflgd://acme/demo/ping/1',
    })
  })

  it('accepts an envelope without data and subject', () => {
    const { data: _data, ...noData } = valid
    expect(parseEvent(noData)).toEqual(noData)
  })

  it.each<[string, unknown]>([
    ['not an object', 'ev'],
    ['an array', [valid]],
    ['specversion 0.3', { ...valid, specversion: '0.3' }],
    ['missing id', { ...valid, id: '' }],
    ['missing source', { ...valid, source: undefined }],
    ['a type outside the pattern', { ...valid, type: 'demo.ping' }],
    ['an unparsable time', { ...valid, time: 'gestern' }],
    ['data as an array', { ...valid, data: [] }],
    ['subject as a number', { ...valid, subject: 1 }],
    ['rflgdtenant as an object', { ...valid, rflgdtenant: {} }],
  ])('returns null for %s', (_name, value) => {
    expect(parseEvent(value)).toBeNull()
  })
})
