/**
 * JSON Schema (draft 2020-12) for the `data` of an event: the module check
 * compiles the files `events.publish[].schema` names and stores them on the
 * revision; `POST /api/platform/events` validates against the stored copy, so
 * publishing never reads the repository.
 *
 * Same compiler as rflgd-base `lib/interop/events/schema`.
 */
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'

export type EventSchemas = Record<string, unknown>

/** Strict: unknown keywords and formats fail compilation; `strictTypes` is noisy for hand-written schemas. */
const ajv = addFormats(
  new Ajv2020({ allErrors: false, strict: true, strictTypes: false, allowUnionTypes: true }),
)

/**
 * Compiled validators by schema content (the rows come fresh from the DB on
 * every publish, so an object key would never hit). Bounded LRU: `Map` keeps
 * insertion order, a hit re-inserts, the oldest entry goes when full.
 */
export const SCHEMA_CACHE_LIMIT = 500
const compiled = new Map<string, ValidateFunction>()

/** For tests. */
export const schemaCacheSize = (): number => compiled.size

export type CompileResult = { ok: true; validate: ValidateFunction } | { ok: false; error: string }

/** Compiles `schema`; the error is ajv's message, English, without the file name. */
export function compileEventSchema(schema: unknown): CompileResult {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { ok: false, error: 'schema must be a JSON object' }
  }
  const key = JSON.stringify(schema)
  const cached = compiled.get(key)
  if (cached) {
    compiled.delete(key)
    compiled.set(key, cached)
    return { ok: true, validate: cached }
  }
  // A fresh instance per `$id` would be needed to re-add the same id; the
  // stored copies carry their own `$id`, so compile without registering it.
  const { $id: _id, ...rest } = schema as Record<string, unknown>
  try {
    const validate = ajv.compile(rest)
    compiled.set(key, validate)
    if (compiled.size > SCHEMA_CACHE_LIMIT) {
      compiled.delete(compiled.keys().next().value as string)
    }
    return { ok: true, validate }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    // ajv keeps every compiled schema in its own cache keyed by object; ours is the only one.
    ajv.removeSchema(rest)
  }
}

/** `null` when `data` matches `schema`, else a one-line description of the first violation. */
