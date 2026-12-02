/**
 * The event envelope of the Interop contract (design 5.3): CloudEvents 1.0 in
 * JSON with `source` = the app's key and `type` = `rflgd.<app-key>.<entity>.<verb>`.
 * `data` carries ids, keys and state, never payloads; `rflgdtenant` is set by
 * the platform from the booking and overwritten when a publisher sends it.
 */

export type RflgdEvent = {
  specversion: '1.0'
  /** UUID; the receiver deduplicates on it. */
  id: string
  /** The publishing app's key. */
  source: string
  /** `rflgd.<app-key>.<entity>.<verb>`, lower case. */
  type: string
  /** RFC 3339. */
  time: string
  /** A reference, `rflgd://<tenant>/<app-key>/<kind>/<id>`. */
  subject?: string
  datacontenttype?: 'application/json'
  data?: Record<string, unknown>
  /** The tenant's slug; the platform sets it. */
  rflgdtenant?: string
}

export type EventInput = {
  type: string
  subject?: string
  data?: Record<string, unknown>
}

/** `rflgd.<app-key>.<entity>.<verb>`; longer entity paths keep adding segments. */
export const EVENT_TYPE_PATTERN = /^rflgd(\.[a-z0-9-]+){3,}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A complete envelope for `input`, published by `source`, dated now. */
export function buildEvent(input: EventInput & { source: string }): RflgdEvent {
  if (!EVENT_TYPE_PATTERN.test(input.type)) throw new TypeError(`event type must match rflgd.<app-key>.<entity>.<verb>: ${input.type}`)
  if (!input.source) throw new TypeError('event source (the app key) is required')
  const event: RflgdEvent = {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: input.source,
    type: input.type,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
  }
  if (input.subject !== undefined) event.subject = input.subject
  if (input.data !== undefined) event.data = input.data
  return event
}

/** `value` as an envelope when it has the shape of one, else null. */
export function parseEvent(value: unknown): RflgdEvent | null {
  if (!isRecord(value)) return null
  const { specversion, id, source, type, time, subject, data, rflgdtenant, datacontenttype } = value
  if (specversion !== '1.0') return null
  if (typeof id !== 'string' || !id) return null
  if (typeof source !== 'string' || !source) return null
  if (typeof type !== 'string' || !EVENT_TYPE_PATTERN.test(type)) return null
  if (typeof time !== 'string' || Number.isNaN(Date.parse(time))) return null
  if (subject !== undefined && typeof subject !== 'string') return null
  if (data !== undefined && !isRecord(data)) return null
  if (rflgdtenant !== undefined && typeof rflgdtenant !== 'string') return null
  if (datacontenttype !== undefined && datacontenttype !== 'application/json') return null
  return value as RflgdEvent
}
