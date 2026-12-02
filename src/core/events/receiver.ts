/**
 * `POST /api/rflgd/events`: the platform delivers one event per request,
 * signed with the booking's event secret (`RFLGD_EVENTS_SECRET`). The handler
 * checks the signature, drops repeats of an `id` it has seen, and runs the
 * handlers registered for the event's type (and `'*'`).
 *
 * Deduplication lives in memory on `globalThis` (every route bundle of one
 * process shares it, 24 hours), so an app with several instances deduplicates
 * on `id` itself. Nothing of the body or the secret is logged.
 */

import { jsonResponse } from '../http'
import { parseEvent, type RflgdEvent } from './envelope'

export const SIGNATURE_HEADER = 'x-rflgd-signature'
export const DELIVERY_HEADER = 'x-rflgd-delivery'

/** How far a delivery's timestamp may be from now, in seconds (design 6). */
export const SIGNATURE_WINDOW_S = 300

/** How long a delivered `id` is remembered. */
export const DEDUP_TTL_MS = 24 * 60 * 60 * 1000

/** At most this many delivered ids are kept; beyond it the oldest is forgotten first. */
export const MAX_SEEN_IDS = 10_000

/** Expired ids are swept at most this often; the cap is enforced on every insert. */
const SWEEP_INTERVAL_MS = 60_000

/** An event is a few hundred bytes; anything far larger is not one and is refused before any signature work. */
export const MAX_BODY_BYTES = 64 * 1024

export type EventDelivery = { deliveryId: string | null }
export type EventHandler = (event: RflgdEvent, delivery: EventDelivery) => void | Promise<void>

/** Thrown by a handler to answer 410: the platform ends the subscription. */
export class EndSubscription extends Error {
  constructor(message = 'subscription ended') {
    super(message)
    this.name = 'EndSubscription'
  }
}

export type EventReceiverContext = {
  secret: string
  /** Milliseconds since the epoch; for tests. */
  now?: () => number
}

const HANDLERS = Symbol.for('rflgd.shell.event-handlers')
const SEEN = Symbol.for('rflgd.shell.seen-events')
const IN_FLIGHT = Symbol.for('rflgd.shell.events-in-flight')

function handlers(): Map<string, Set<EventHandler>> {
  const holder = globalThis as { [HANDLERS]?: Map<string, Set<EventHandler>> }
  return (holder[HANDLERS] ??= new Map())
}

/** Delivered ids with their time, in insertion (= time) order, and when they were last swept. */
type SeenRegistry = { ids: Map<string, number>; sweptAt: number }

function seen(): SeenRegistry {
  const holder = globalThis as { [SEEN]?: SeenRegistry }
  return (holder[SEEN] ??= { ids: new Map(), sweptAt: 0 })
}

/** Deliveries whose handlers are running right now, by event id: a parallel repeat joins instead of running them again. */
function inFlight(): Map<string, Promise<[body: unknown, status: number]>> {
  const holder = globalThis as { [IN_FLIGHT]?: Map<string, Promise<[unknown, number]>> }
  return (holder[IN_FLIGHT] ??= new Map())
}

/** Runs `handler` for every delivered event of `type` (`'*'` for all). Returns the unsubscribe. */
export function onEvent(type: string, handler: EventHandler): () => void {
  const set = handlers().get(type) ?? new Set()
  handlers().set(type, set)
  set.add(handler)
  return () => {
    set.delete(handler)
  }
}

/** Forgets every handler. For tests. */
export function clearEventHandlers(): void {
  handlers().clear()
}

/** Forgets every delivered id. For tests. */
export function clearSeenEvents(): void {
  seen().ids.clear()
  seen().sweptAt = 0
}

/** True when `id` was delivered within the last `DEDUP_TTL_MS`. */
export function wasDelivered(id: string, nowMs = Date.now()): boolean {
  const at = seen().ids.get(id)
  return at !== undefined && nowMs - at <= DEDUP_TTL_MS
}

/** Records a delivered `id`; sweeps expired ids at most once a minute and keeps at most `MAX_SEEN_IDS`. */
export function rememberDelivered(id: string, nowMs = Date.now()): void {
  const registry = seen()
  const { ids } = registry
  if (nowMs - registry.sweptAt >= SWEEP_INTERVAL_MS) {
    registry.sweptAt = nowMs
    // Insertion order is time order: stop at the first id still alive.
    for (const [key, at] of ids) {
      if (nowMs - at > DEDUP_TTL_MS) ids.delete(key)
      else break
    }
  }
  ids.delete(id)
  ids.set(id, nowMs)
  while (ids.size > MAX_SEEN_IDS) ids.delete(ids.keys().next().value as string)
}

const encoder = new TextEncoder()

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)))
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Equal strings without an early exit on the first differing character. */
function constantTimeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

/** `t=<unix seconds>,v1=<hex hmac-sha256(secret, "<t>.<body>")>`, as the platform signs a delivery. */
export async function signEventBody(secret: string, body: string, timestampS = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${timestampS},v1=${await hmacHex(secret, `${timestampS}.${body}`)}`
}

/** True when `header` signs `body` with `secret` and its timestamp is within the window of `nowMs`. */
export async function verifyEventSignature(
  header: string | null,
  body: string,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!header || !secret) return false
  let timestamp: number | null = null
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (key === 't' && /^\d+$/.test(value)) timestamp = Number(value)
    // Several v1 parts are allowed, so the platform can rotate the secret.
    else if (key === 'v1' && value) signatures.push(value)
  }
  if (timestamp === null || signatures.length === 0) return false
  if (Math.abs(Math.floor(nowMs / 1000) - timestamp) > SIGNATURE_WINDOW_S) return false
  const expected = await hmacHex(secret, `${timestamp}.${body}`)
  let valid = false
  // Hex digits in either case name the same MAC.
  for (const signature of signatures) valid = constantTimeEqual(expected, signature.toLowerCase()) || valid
  return valid
}

/**
 * The body as text, or null once it exceeds `limit` bytes. Read in chunks, so
 * a body without (or with a wrong) `Content-Length` is never held or signed whole.
 */
async function readBodyWithin(req: Request, limit: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > limit) return null
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return new Blob(chunks as BlobPart[]).text()
}

/**
 * Answers 200 `{status}` (`delivered`, `duplicate`, `ignored`), 401
 * `invalid_signature`, 400 `invalid_event`, 410 `subscription_ended` when a
 * handler throws `EndSubscription`, 500 `handler_failed` when one throws
 * anything else (the platform retries), 413 `payload_too_large` over
 * `MAX_BODY_BYTES`, 405 for other methods. The `id` is
 * remembered only after every handler succeeded, so a retry reaches them again.
 */
export async function receiveEvent(req: Request, ctx: EventReceiverContext): Promise<Response> {
  if (req.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405)
  const now = ctx.now ?? Date.now

  const body = await readBodyWithin(req, MAX_BODY_BYTES).catch(() => '')
  if (body === null) return jsonResponse({ error: 'payload_too_large' }, 413)
  if (!(await verifyEventSignature(req.headers.get(SIGNATURE_HEADER), body, ctx.secret, now()))) {
    return jsonResponse({ error: 'invalid_signature' }, 401)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return jsonResponse({ error: 'invalid_event' }, 400)
  }
  const event = parseEvent(parsed)
  if (!event) return jsonResponse({ error: 'invalid_event' }, 400)

  if (wasDelivered(event.id, now())) return jsonResponse({ status: 'duplicate' }, 200)

  const delivery: EventDelivery = { deliveryId: req.headers.get(DELIVERY_HEADER) }
  const targets = [...(handlers().get('*') ?? []), ...(handlers().get(event.type) ?? [])]
  if (targets.length === 0) return jsonResponse({ status: 'ignored' }, 200)

  // Single flight per id: a repeat that arrives while the handlers run shares their outcome.
  let run = inFlight().get(event.id)
  if (!run) {
    run = dispatch(event, delivery, targets, now).finally(() => inFlight().delete(event.id))
    inFlight().set(event.id, run)
  }
  const [result, status] = await run
  return jsonResponse(result, status)
}

async function dispatch(
  event: RflgdEvent,
  delivery: EventDelivery,
  targets: EventHandler[],
  now: () => number,
): Promise<[body: unknown, status: number]> {
  try {
    for (const handler of targets) await handler(event, delivery)
  } catch (error) {
    if (error instanceof EndSubscription) return [{ error: 'subscription_ended' }, 410]
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`rflgd event handler failed: type=${event.type} id=${event.id} delivery=${delivery.deliveryId ?? '-'}: ${reason}`)
    return [{ error: 'handler_failed' }, 500]
  }
  rememberDelivered(event.id, now())
  return [{ status: 'delivered' }, 200]
}
