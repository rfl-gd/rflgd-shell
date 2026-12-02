/**
 * Server-side helper for apps: publish events to the platform's event channel
 * and fetch missed ones (Interop contract, design 5.3).
 *
 *   const events = createEventPublisher({ source: 'demo' }) // OIDC_ISSUER / OIDC_CLIENT_ID / OIDC_CLIENT_SECRET
 *   await events.publish({ type: 'rflgd.demo.ping.sent', subject: 'rflgd://acme/demo/ping/1', data: { pingId: '1' } })
 *
 * Tokens come from the client_credentials grant, one per scope
 * (`events:publish`, `events:subscribe`), cached until shortly before expiry.
 */

import { createClientCredentials, resolveClientCredentials, TokenRequestError } from '../auth/client-credentials'
import { buildEvent, parseEvent, type EventInput, type RflgdEvent } from './envelope'

export class EventError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
    this.name = 'EventError'
  }
}

export type EventPublisherOptions = {
  /** The app's OIDC client; `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` when omitted. */
  issuer?: string
  clientId?: string
  clientSecret?: string
  /** The app's key, the `source` of every event; `NEXT_PUBLIC_RFLGD_APP_KEY` when omitted. */
  source?: string
  fetch?: typeof fetch
  /** Deadline per platform request (default 5 s); a request past it fails with `EventError` status 0, code `network`. */
  requestTimeoutMs?: number
}

export type FetchEventsQuery = {
  /** An event id or an RFC 3339 time; events after it. */
  since?: string
  types?: string[]
  limit?: number
}

export type FetchEventsResult = { events: RflgdEvent[]; next?: string }

/** The platform accepts at most this many events in one request. */
export const MAX_EVENTS_PER_PUBLISH = 100

/** A platform that accepts the connection but never answers must not hold up the app. */
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000

const PUBLISH_SCOPE = 'events:publish'
const SUBSCRIBE_SCOPE = 'events:subscribe'

const isEvent = (value: EventInput | RflgdEvent): value is RflgdEvent => 'id' in value && typeof value.id === 'string'

type PlatformError = { error?: string | { code?: string; message?: string } }

function errorFrom(res: Response, body: PlatformError): EventError {
  const error = typeof body.error === 'object' && body.error ? body.error : {}
  const code =
    error.code ?? (typeof body.error === 'string' ? body.error : null) ?? { 400: 'invalid_event', 403: 'insufficient_scope' }[res.status] ?? 'failed'
  return new EventError(error.message ?? `events request failed (${res.status})`, res.status, code)
}

export function createEventPublisher(options: EventPublisherOptions = {}) {
  const config = resolveClientCredentials(options)
  if (!config) {
    throw new Error('createEventPublisher: OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are required')
  }
  const source = options.source ?? process.env.NEXT_PUBLIC_RFLGD_APP_KEY ?? ''
  if (!source) throw new Error('createEventPublisher: source (the app key) is required')
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const rawFetch = options.fetch ?? fetch
  const doFetch: typeof fetch = async (input, init) => {
    try {
      return await rawFetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      throw new EventError(`events request unreachable: ${error instanceof Error ? error.message : String(error)}`, 0, 'network')
    }
  }
  const endpoint = `${config.baseUrl}/api/platform/events`
  const credentials = {
    [PUBLISH_SCOPE]: createClientCredentials(config, PUBLISH_SCOPE, doFetch),
    [SUBSCRIBE_SCOPE]: createClientCredentials(config, SUBSCRIBE_SCOPE, doFetch),
  }

  async function token(scope: keyof typeof credentials): Promise<string> {
    try {
      return await credentials[scope].token()
    } catch (err) {
      if (err instanceof TokenRequestError) throw new EventError(err.message, err.status, err.code)
      throw err
    }
  }

  /** The request with a token for `scope`; a 401 drops the cached token and tries once more. */
  async function call(scope: keyof typeof credentials, url: string, init: RequestInit): Promise<Response> {
    const send = async (accessToken: string) =>
      doFetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${accessToken}` } })
    let res = await send(await token(scope))
    if (res.status === 401) {
      credentials[scope].reset()
      res = await send(await token(scope))
    }
    return res
  }

  function build(input: EventInput): RflgdEvent {
    return buildEvent({ ...input, source })
  }

  return {
    build,

    /**
     * Publishes one event or a batch of at most 100; inputs without `id` become
     * envelopes first, finished envelopes are checked before any request.
     */
    async publish(events: EventInput | RflgdEvent | Array<EventInput | RflgdEvent>): Promise<{ accepted: string[] }> {
      const list = (Array.isArray(events) ? events : [events]).map((event) => {
        if (!isEvent(event)) return build(event)
        const parsed = parseEvent(event)
        if (!parsed) throw new EventError(`event ${event.id} is no valid envelope`, 400, 'invalid_event')
        return parsed
      })
      if (list.length > MAX_EVENTS_PER_PUBLISH) {
        throw new EventError(`at most ${MAX_EVENTS_PER_PUBLISH} events per publish, got ${list.length}`, 400, 'too_many_events')
      }
      const res = await call(PUBLISH_SCOPE, endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(list),
      })
      const body = (await res.json().catch(() => ({}))) as PlatformError & { accepted?: string[] }
      if (!res.ok || !Array.isArray(body.accepted)) throw errorFrom(res, body)
      return { accepted: body.accepted }
    },

    /** Events the platform kept for this app, for catching up after downtime. */
    async fetchEvents(query: FetchEventsQuery = {}): Promise<FetchEventsResult> {
      const params = new URLSearchParams()
      if (query.since) params.set('since', query.since)
      if (query.types?.length) params.set('types', query.types.join(','))
      if (query.limit !== undefined) params.set('limit', String(query.limit))
      const url = params.size ? `${endpoint}?${params}` : endpoint
      const res = await call(SUBSCRIBE_SCOPE, url, { method: 'GET', headers: { accept: 'application/json' } })
      const body = (await res.json().catch(() => ({}))) as PlatformError & { events?: unknown[]; next?: string }
      if (!res.ok || !Array.isArray(body.events)) throw errorFrom(res, body)
      const events = body.events.map(parseEvent)
      if (events.some((event) => event === null)) {
        throw new EventError('platform returned an event that is no valid envelope', res.status, 'invalid_event')
      }
      return body.next ? { events: events as RflgdEvent[], next: body.next } : { events: events as RflgdEvent[] }
    },
  }
}

export type EventPublisher = ReturnType<typeof createEventPublisher>
