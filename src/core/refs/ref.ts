/**
 * References between apps on the platform (Interop contract, design 5.4):
 * `rflgd://<tenant-slug>/<app-key>/<kind>/<id>`. Tenant and app are slugs as
 * in the manifest, `kind` names the entity type (the contract reserves the
 * canonical keys), `id` is URL-encoded. An app resolves a reference at the
 * owning app's `/api/rflgd/resolve`.
 */

export const REF_SCHEME = 'rflgd://'

/** Key kinds the contract reserves; an app that keeps one declares `keys.provides` in its manifest. */
export const CANONICAL_KINDS = ['customer', 'person', 'project'] as const
export type CanonicalKind = (typeof CANONICAL_KINDS)[number]

export type Ref = {
  tenant: string
  app: string
  kind: string
  /** Decoded: what the owning app knows the entity by. */
  id: string
}

export class RefError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
    this.name = 'RefError'
  }
}

const SLUG = /^[a-z0-9-]+$/
const KIND = /^[a-z0-9_-]+$/
/** The encoded id: anything but a segment separator, query, fragment, whitespace or control character. */
const ENCODED_ID = /^[^/?#\s\x00-\x1f\x7f]+$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f]/

const invalid = (reason: string) => new RefError(`invalid ref: ${reason}`, 400, 'invalid_ref')

/** The reference's four segments, decoded; throws `RefError` `invalid_ref` for anything else. */
export function parseRef(ref: string): Ref {
  if (typeof ref !== 'string' || !ref.startsWith(REF_SCHEME)) throw invalid(`expected ${REF_SCHEME}`)
  const segments = ref.slice(REF_SCHEME.length).split('/')
  if (segments.length !== 4) throw invalid('expected <tenant>/<app>/<kind>/<id>')
  const [tenant, app, kind, encodedId] = segments
  if (!SLUG.test(tenant)) throw invalid('tenant')
  if (!SLUG.test(app)) throw invalid('app')
  if (!KIND.test(kind)) throw invalid('kind')
  if (!ENCODED_ID.test(encodedId)) throw invalid('id')
  let id: string
  try {
    id = decodeURIComponent(encodedId)
  } catch {
    throw invalid('id encoding')
  }
  if (CONTROL.test(id)) throw invalid('id control character')
  return { tenant, app, kind, id }
}

/** The reference string for `ref`, its id URL-encoded; throws `RefError` `invalid_ref` for a bad segment. */
export function buildRef({ tenant, app, kind, id }: Ref): string {
  if (!SLUG.test(tenant)) throw invalid('tenant')
  if (!SLUG.test(app)) throw invalid('app')
  if (!KIND.test(kind)) throw invalid('kind')
  if (typeof id !== 'string' || id.length === 0 || CONTROL.test(id)) throw invalid('id')
  return `${REF_SCHEME}${tenant}/${app}/${kind}/${encodeURIComponent(id)}`
}

export function isCanonicalKind(kind: string): kind is CanonicalKind {
  return (CANONICAL_KINDS as readonly string[]).includes(kind)
}
