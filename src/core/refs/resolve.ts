/**
 * `GET /api/rflgd/resolve?ref=<ref>`: another app asks, in the name of the
 * signed-in person, what a reference to this app points at. The caller's
 * exchanged platform token is checked first (`verifyPlatformToken`), then the
 * reference must name this tenant and this app, then the handler registered
 * for its `kind` answers. "Unknown" and "no right" are both 404, so a caller
 * learns nothing about entities it may not see.
 */

import { jsonResponse } from '../http'
import { httpUrl } from '../palette/palette'
import { type PlatformPrincipal, verifyPlatformToken, type VerifyPlatformTokenOptions } from '../auth/platform-token'
import { buildRef, parseRef, type Ref, RefError } from './ref'

/** What the resolve route answers with (the contract's `ref` and `kind` are added by the route). */
export type ResolvedRef = {
  ref: string
  kind: string
  title: string
  /** Where the person opens the entity; absolute. */
  url: string
  summary?: string
  /** RFC 3339. */
  updatedAt?: string
}

export type ResolvedRefInput = Pick<ResolvedRef, 'title' | 'url' | 'summary' | 'updatedAt'>

export type ResolveContext = { ref: Ref; principal: PlatformPrincipal }

/** Answers for one `kind`: the entity as `principal` may see it, or null when there is none for them. */
export type ResolveHandler = (id: string, ctx: ResolveContext) => ResolvedRefInput | null | Promise<ResolvedRefInput | null>

export type ResolveRouteContext = VerifyPlatformTokenOptions & {
  /** This app's key as booked (`NEXT_PUBLIC_RFLGD_APP_KEY`); a reference to another app is refused. */
  appKey: string
}

const HANDLERS = Symbol.for('rflgd.shell.resolve-handlers')

/** One handler per kind, shared by every bundle of the process (like the event handlers). */
function handlers(): Map<string, ResolveHandler> {
  const holder = globalThis as { [HANDLERS]?: Map<string, ResolveHandler> }
  return (holder[HANDLERS] ??= new Map())
}

/** Registers the handler for `kind`, replacing an earlier one. Returns the unsubscribe. */
export function onResolve(kind: string, handler: ResolveHandler): () => void {
  handlers().set(kind, handler)
  return () => {
    if (handlers().get(kind) === handler) handlers().delete(kind)
  }
}

/** Forgets every handler. For tests. */
export function clearResolveHandlers(): void {
  handlers().clear()
}

const notFound = () => jsonResponse({ error: 'not_found' }, 404)

/**
 * 200 `ResolvedRef`; 401/403 from `verifyPlatformToken`; 400 `invalid_ref`,
 * `foreign_tenant` (the token's `org_slug` is not the reference's tenant),
 * `foreign_app`; 404 `not_found` without a handler or a hit; 500
 * `handler_failed` when the handler throws or answers no http(s) `url`; 405 for
 * other methods.
 */
export async function resolveRefRequest(req: Request, ctx: ResolveRouteContext): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return jsonResponse({ error: 'method_not_allowed' }, 405)
  const auth = await verifyPlatformToken(req, ctx)
  if (auth instanceof Response) return auth

  let ref: Ref
  try {
    ref = parseRef(new URL(req.url).searchParams.get('ref') ?? '')
  } catch (error) {
    return jsonResponse({ error: error instanceof RefError ? error.code : 'invalid_ref' }, 400)
  }
  if (ref.tenant !== auth.orgSlug) return jsonResponse({ error: 'foreign_tenant' }, 400)
  if (ref.app !== ctx.appKey) return jsonResponse({ error: 'foreign_app' }, 400)

  const handler = handlers().get(ref.kind)
  if (!handler) return notFound()
  let hit: ResolvedRefInput | null
  try {
    hit = await handler(ref.id, { ref, principal: auth })
  } catch (error) {
    // The name only: a handler's message often carries the query or the id; the app's own logger has the rest.
    console.error(`rflgd resolve handler failed: kind=${ref.kind} error=${error instanceof Error ? error.name : typeof error}`)
    return jsonResponse({ error: 'handler_failed' }, 500)
  }
  if (!hit) return notFound()
  // The caller renders `url` as a link: only an absolute http(s) URL leaves this app.
  if (typeof hit.title !== 'string' || !httpUrl(hit.url)) {
    console.error(`rflgd resolve handler failed: kind=${ref.kind}: answered no title or no http(s) url`)
    return jsonResponse({ error: 'handler_failed' }, 500)
  }
  const body: ResolvedRef = { ref: buildRef(ref), kind: ref.kind, title: hit.title, url: hit.url }
  if (hit.summary !== undefined) body.summary = hit.summary
  if (hit.updatedAt !== undefined) body.updatedAt = hit.updatedAt
  return jsonResponse(body)
}
