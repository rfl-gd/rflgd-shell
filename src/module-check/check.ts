/**
 * The static check of a module repository, run before platform admins approve a
 * module and for every new commit. It reads files at one commit through the
 * injected `readFile`/`fileMeta` (no network code here, no build) and returns
 * German findings: errors fail the revision, warnings are only shown.
 *
 * Module repositories are untrusted input, also from foreign organisations.
 * Every path is validated before anything is read, so no request leaves the
 * repository; files over 1 MB are refused (the GitHub client throws
 * `file_too_large`, a logo is judged by its size).
 *
 * Moved from rflgd-base `lib/modules/check`; the platform runs this exact code.
 */

import type { z } from 'zod'

import { compileEventSchema, type EventSchemas } from './event-schema'
import { MODULE_ICON_NAMES } from './icons'
import { RESERVED_KEY_KINDS } from './manifest'
import { repoPath, RepoManifestSchema, type RepoManifest } from './repo-manifest'

/**
 * A refusal of the repository reader that is a property of the module, not a
 * failure of the reader: rflgd-base's GitHub client throws these (`GithubError`),
 * the local reader of `rflgd-check` throws them for files over 1 MB.
 */
export class RepoReadError extends Error {
  constructor(readonly code: 'file_too_large' | 'invalid_path', message?: string) {
    super(message ?? code)
    this.name = 'RepoReadError'
  }
}

const readErrorCode = (err: unknown): unknown =>
  typeof err === 'object' && err !== null && 'code' in err ? (err as { code: unknown }).code : undefined

export type Finding = { id: string; severity: 'error' | 'warning'; message: string; path?: string }

/**
 * Every finding id the check emits. `error`/`warning` only take these, and the
 * fix guide (`@/lib/modules/fix-guide`) has an instruction for each.
 */
export const FINDING_IDS = [
  'compose.missing',
  'compose.service',
  'description.missing',
  'dockerfile.missing',
  'env.reserved',
  'events.schema',
  'events.type',
  'file.too_large',
  'icon.unknown',
  'interop.conformance',
  'keys.kind',
  'logo.missing',
  'manifest.json',
  'manifest.key',
  'manifest.missing',
  'manifest.schema',
  'oidc.none',
  'path.invalid',
  'platformEnv.ungranted',
  'readme.missing',
  'repo.archived',
  'scopes.unknown',
  'shell.missing',
  'shell.outdated',
  'subdomain.taken',
] as const

export type FindingId = (typeof FINDING_IDS)[number]

/** Lowest `@reflagged/shell` version the platform supports. */
export const MIN_SHELL_VERSION = '1.11.1'

/** Lowest shell version whose `describeInteropContract` counts as conformance evidence. */
export const MIN_INTEROP_SHELL_VERSION = '3.0.0'
/** Evidence the module's own test run writes; the check reads it at the checked commit. */
export const CONFORMANCE_PATH = '.rflgd/interop-conformance.json'
export const CONFORMANCE_SUITE = 'describeInteropContract'
/** How old the conformance run may be, relative to the commit (or the check). */
export const CONFORMANCE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
/** Until then a missing or stale conformance run is a warning (transition for modules already on tools/events). */
export const CONFORMANCE_ERROR_FROM = '2027-01-15T00:00:00.000Z'

export type FileMeta = { size: number; type: 'file' | 'dir' }

export type CheckInput = {
  /** Registered key of the module. */
  key: string
  manifestPath: string
  /** File text at the checked commit; `null` when missing. Throws the GitHub client's errors. */
  readFile: (path: string) => Promise<string | null>
  /** Size and kind of a path at the checked commit (`getRepoFileMeta`); never downloads it. */
  fileMeta: (path: string) => Promise<FileMeta | null>
  repo: { archived: boolean }
  /** Other approved modules. */
  others: Array<{ key: string; subdomainSuffix: string; ownerTenantId: number | null }>
  ownerTenantId: number | null
  grants: Array<{ name: string; from: string }>
  /** Scopes the platform offers modules (`MODULE_SCOPES`). */
  allowedScopes: readonly string[]
  /** Lowest supported `@reflagged/shell` version, e.g. '1.11.1'. */
  minShellVersion: string
  /** Commit date; the conformance run must be no older than 30 days before it. Check time without it. */
  committedAt?: string | null
  /** Injected clock (tests). */
  now?: () => Date
}

const MAX_FILE_BYTES = 1024 * 1024

/** Keys no module may have: they are routes under /platform/modules. */
export const RESERVED_MODULE_KEYS: readonly string[] = ['neu', 'quellen']

/** Variables the platform injects into every module itself. */
export const RESERVED_ENV = [
  'RFLGD_HOSTNAME',
  'NEXT_PUBLIC_SERVER_URL',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'PAYLOAD_SECRET',
  'AUTH_SECRET',
  'AUTH_TRUST_HOST',
  'DB_PASSWORD',
  'ADMIN_EMAILS',
  // Interop events: the delivery secret of the booking (lib/interop/events/secret)
  'RFLGD_EVENTS_SECRET',
  'RFLGD_TENANT_SLUG',
  'TENANT_SLUG',
] as const

const LOGO_EXTENSIONS = ['png', 'svg', 'webp', 'jpg', 'jpeg']
const README_PATHS = ['README.md', 'readme.md', 'README']
const DOCKERFILE_PATH = 'Dockerfile'
const PACKAGE_JSON_PATH = 'package.json'
const SHELL_PACKAGE = '@reflagged/shell'

/**
 * Two approved modules that already share `app` in production. Their
 * collision is a warning during the migration instead of an error.
 */
const LEGACY_SUBDOMAIN_PAIR = ['simple-crm', 'eisen-baerle-ai-platform']

const error = (id: FindingId, message: string, path?: string): Finding => ({
  id,
  severity: 'error',
  message,
  ...(path === undefined ? {} : { path }),
})

const warning = (id: FindingId, message: string, path?: string): Finding => ({
  id,
  severity: 'warning',
  message,
  ...(path === undefined ? {} : { path }),
})

const invalidPath = (path: string) =>
  error(
    'path.invalid',
    `Der Pfad „${path}“ ist ungültig: Er muss relativ zum Repository sein und darf es nicht verlassen.`,
    path,
  )

const tooLarge = (path: string) => error('file.too_large', `${path} ist größer als 1 MB.`, path)

/**
 * Runs one repository read. The GitHub client's refusals (path outside the
 * repository, file over 1 MB) are properties of the module: they become
 * findings and the result is `undefined`. Anything else (installation gone,
 * timeout) is not, and propagates to the caller.
 */
async function attempt<T>(
  path: string,
  findings: Finding[],
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read()
  } catch (err) {
    if (readErrorCode(err) === 'file_too_large') {
      findings.push(tooLarge(path))
      return undefined
    }
    if (readErrorCode(err) === 'invalid_path') {
      findings.push(invalidPath(path))
      return undefined
    }
    throw err
  }
}

/** Fields the schema validates with `repoPath`. */
function isRepoPathField(path: Array<string | number>): boolean {
  if (path.length === 1) return path[0] === 'composeLocation' || path[0] === 'logo'
  return path.length === 3 && path[0] === 'screenshots' && path[2] === 'path'
}

function valueAt(raw: unknown, path: Array<string | number>): unknown {
  return path.reduce<unknown>(
    (value, segment) =>
      typeof value === 'object' && value !== null
        ? (value as Record<string | number, unknown>)[segment]
        : undefined,
    raw,
  )
}

function schemaFindings(issue: z.ZodIssue, raw: unknown, manifestPath: string): Finding[] {
  const field = issue.path.join('.')
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) =>
      error(
        'manifest.schema',
        `Das Feld „${field ? `${field}.${key}` : key}“ ist in ${manifestPath} nicht erlaubt.`,
        manifestPath,
      ),
    )
  }
  if (issue.code === 'custom' && isRepoPathField(issue.path)) {
    return [invalidPath(String(valueAt(raw, issue.path)))]
  }
  if (issue.path.length === 0) {
    return [error('manifest.schema', `${manifestPath} muss ein JSON-Objekt sein.`, manifestPath)]
  }
  if (issue.code === 'invalid_type' && issue.received === 'undefined') {
    return [
      error(
        'manifest.schema',
        `Das Pflichtfeld „${field}“ fehlt in ${manifestPath}.`,
        manifestPath,
      ),
    ]
  }
  return [
    error(
      'manifest.schema',
      `Ungültiger Wert für „${field}“ in ${manifestPath}: ${issue.message}`,
      manifestPath,
    ),
  ]
}

/** Reads and validates the manifest; `null` (with findings) when that fails. */
async function loadManifest(
  i: Pick<CheckInput, 'manifestPath' | 'readFile'>,
  findings: Finding[],
): Promise<RepoManifest | null> {
  if (!repoPath.safeParse(i.manifestPath).success) {
    findings.push(invalidPath(i.manifestPath))
    return null
  }
  const text = await attempt(i.manifestPath, findings, () => i.readFile(i.manifestPath))
  if (text === undefined) return null
  if (text === null) {
    findings.push(
      error('manifest.missing', `${i.manifestPath} fehlt im Repository.`, i.manifestPath),
    )
    return null
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    findings.push(
      error('manifest.json', `${i.manifestPath} ist kein gültiges JSON.`, i.manifestPath),
    )
    return null
  }

  const parsed = RepoManifestSchema.safeParse(raw)
  if (!parsed.success) {
    // One bad path breaks several `repoPath` rules at once; report it once.
    const messages = new Set<string>()
    for (const finding of parsed.error.issues.flatMap((issue) =>
      schemaFindings(issue, raw, i.manifestPath),
    )) {
      if (messages.has(finding.message)) continue
      messages.add(finding.message)
      findings.push(finding)
    }
    return null
  }
  return parsed.data
}

function checkKey(manifest: RepoManifest, i: CheckInput): Finding[] {
  if (RESERVED_MODULE_KEYS.includes(manifest.key)) {
    return [
      error('manifest.key', `Der Schlüssel „${manifest.key}“ ist reserviert.`, i.manifestPath),
    ]
  }
  if (manifest.key === i.key) return []
  const taken = i.others.some((other) => other.key === manifest.key)
  return [
    error(
      'manifest.key',
      taken
        ? `Der Schlüssel „${manifest.key}“ gehört bereits zu einem anderen Modul.`
        : `Der Schlüssel „${manifest.key}“ weicht vom registrierten Schlüssel „${i.key}“ ab.`,
      i.manifestPath,
    ),
  ]
}

/**
 * Service names of a compose file without a YAML parser: the keys indented one
 * level below the top-level `services:` line, up to the next top-level key.
 * `null` when there is no `services:` block.
 */
function composeServices(text: string): string[] | null {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^services:\s*(#.*)?$/.test(line))
  if (start === -1) return null

  const services: string[] = []
  let indent: number | null = null
  for (const line of lines.slice(start + 1)) {
    const content = line.trimStart()
    if (content === '' || content.startsWith('#')) continue
    const width = line.length - content.length
    if (width === 0) break
    indent ??= width
    if (width !== indent) continue
    const match = /^["']?([A-Za-z0-9_.-]+)["']?\s*:/.exec(content)
    if (match?.[1]) services.push(match[1])
  }
  return services
}

/**
 * The file Coolify builds from: the compose file at `composeLocation`, or the
 * root `Dockerfile` (the booking passes no Dockerfile location). Nixpacks
 * needs neither.
 */
async function checkBuildFiles(manifest: RepoManifest, i: CheckInput, findings: Finding[]) {
  if (manifest.buildPack === 'dockerfile') {
    const text = await attempt(DOCKERFILE_PATH, findings, () => i.readFile(DOCKERFILE_PATH))
    if (text === null) {
      findings.push(
        error('dockerfile.missing', 'Das Dockerfile fehlt im Repository.', DOCKERFILE_PATH),
      )
    }
    return
  }
  if (manifest.buildPack !== 'dockercompose') return

  const location = manifest.composeLocation
  const text = await attempt(location, findings, () => i.readFile(location))
  if (text === undefined) return
  if (text === null) {
    findings.push(
      error('compose.missing', `Die Compose-Datei ${location} fehlt im Repository.`, location),
    )
    return
  }
  const services = composeServices(text)
  if (services === null) {
    findings.push(error('compose.service', `${location} enthält keinen services-Block.`, location))
  } else if (!services.includes(manifest.composeServiceName)) {
    const found = services.length > 0 ? ` Gefunden: ${services.join(', ')}.` : ''
    findings.push(
      error(
        'compose.service',
        `Der Dienst „${manifest.composeServiceName}“ (composeServiceName) fehlt in ${location}.${found}`,
        location,
      ),
    )
  }
}

function checkScopes(manifest: RepoManifest, i: CheckInput): Finding[] {
  const unknown = manifest.scopes.filter((scope) => !i.allowedScopes.includes(scope))
  if (unknown.length === 0) return []
  return [
    error(
      'scopes.unknown',
      `Diese Scopes bietet die Plattform Modulen nicht an: ${unknown.join(', ')}. ` +
        `Erlaubt sind: ${i.allowedScopes.join(', ')}.`,
      i.manifestPath,
    ),
  ]
}

/** A module uses other apps' tools, never its own (`tools.uses` is a foreign-app list). */
function checkTools(manifest: RepoManifest): Finding[] {
  return (manifest.tools?.uses ?? []).flatMap((entry, index) =>
    entry.app === manifest.key
      ? [
          error(
            'manifest.schema',
            `tools.uses darf nicht das Modul selbst nennen („${entry.app}“).`,
            `tools.uses.${index}.app`,
          ),
        ]
      : [],
  )
}

/**
 * `events` (interop contract §5.3): published types carry the module's own
 * key, are unique, and each schema file exists, is JSON and compiles as a
 * JSON Schema. Returns the compiled-able schemas by type for the revision.
 */
async function checkEvents(
  manifest: RepoManifest,
  i: CheckInput,
  findings: Finding[],
): Promise<EventSchemas> {
  const schemas: EventSchemas = {}
  const publish = manifest.events?.publish ?? []
  const seen = new Set<string>()
  for (const [index, entry] of publish.entries()) {
    const where = `events.publish.${index}`
    if (!entry.type.startsWith(`rflgd.${manifest.key}.`)) {
      findings.push(
        error(
          'events.type',
          `Der Ereignistyp „${entry.type}“ muss mit „rflgd.${manifest.key}.“ beginnen.`,
          `${where}.type`,
        ),
      )
    }
    if (seen.has(entry.type)) {
      findings.push(
        error('events.type', `Der Ereignistyp „${entry.type}“ ist mehrfach deklariert.`, where),
      )
      continue
    }
    seen.add(entry.type)
    if (!repoPath.safeParse(entry.schema).success) {
      findings.push(invalidPath(entry.schema))
      continue
    }
    const text = await attempt(entry.schema, findings, () => i.readFile(entry.schema))
    if (text === undefined) continue
    if (text === null) {
      findings.push(
        error(
          'events.schema',
          `Die Schema-Datei ${entry.schema} fehlt im Repository.`,
          entry.schema,
        ),
      )
      continue
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      findings.push(error('events.schema', `${entry.schema} ist kein gültiges JSON.`, entry.schema))
      continue
    }
    const compiled = compileEventSchema(raw)
    if (!compiled.ok) {
      findings.push(
        error(
          'events.schema',
          `${entry.schema} ist kein gültiges JSON Schema (Draft 2020-12): ${compiled.error}`,
          entry.schema,
        ),
      )
      continue
    }
    schemas[entry.type] = raw
  }
  return schemas
}

/**
 * `keys` (interop contract §5.4): a free kind carries the module's own key as
 * prefix (`demo:ticket`); reserved kinds need none. The schema already rules
 * out every other shape.
 */
function checkKeys(manifest: RepoManifest): Finding[] {
  return (manifest.keys?.provides ?? []).flatMap((kind, index) => {
    const prefix = kind.includes(':') ? kind.slice(0, kind.indexOf(':')) : null
    if (prefix === null || prefix === manifest.key) return []
    return [
      error(
        'keys.kind',
        `Die Schlüsselart „${kind}“ muss mit „${manifest.key}:“ beginnen oder eine reservierte Art sein (${RESERVED_KEY_KINDS.join(', ')}).`,
        `keys.provides.${index}`,
      ),
    ]
  })
}

/** Whether the manifest takes part in interop (and so owes conformance evidence). */
export const hasInteropBlocks = (manifest: RepoManifest): boolean =>
  manifest.tools !== undefined || manifest.events !== undefined || manifest.keys !== undefined

/** `x.y.z` with an optional `-prerelease`, which sorts below the release. */
function parseEvidenceVersion(value: unknown): { parts: number[]; prerelease: boolean } | null {
  if (typeof value !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (!match) return null
  return { parts: match.slice(1, 4).map(Number), prerelease: match[4] !== undefined }
}

/**
 * Conformance (interop contract §8): a revision with `tools`, `events` or
 * `keys` must ship `.rflgd/interop-conformance.json`, written by
 * `describeInteropContract` of `@reflagged/shell` ≥ 3.0.0 when the module's
 * tests ran, no more than 30 days before the commit (`committedAt`, capped at
 * the check time; the check time without it) and not in the future. The file
 * is the app's own statement, not something the platform can reproduce: it is
 * checked for form (suite, shell version, timestamp, `passed`) only. Until `CONFORMANCE_ERROR_FROM` a
 * failing evidence is a warning, so modules already on `tools`/`events` can
 * add the run before it blocks their revisions.
 */
async function checkInteropConformance(
  manifest: RepoManifest,
  i: CheckInput,
  findings: Finding[],
): Promise<void> {
  if (!hasInteropBlocks(manifest)) return
  const now = i.now?.() ?? new Date()
  const severity: Finding['severity'] =
    now.getTime() >= Date.parse(CONFORMANCE_ERROR_FROM) ? 'error' : 'warning'
  const report = (message: string) =>
    findings.push({ id: 'interop.conformance', severity, message, path: CONFORMANCE_PATH })

  const text = await attempt(CONFORMANCE_PATH, findings, () => i.readFile(CONFORMANCE_PATH))
  if (text === undefined) return
  if (text === null) {
    report(
      `${CONFORMANCE_PATH} fehlt: tools, events oder keys verlangen, dass die Tests des Moduls ` +
        `describeInteropContract aus @reflagged/shell ausführen und den Nachweis committen.`,
    )
    return
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    report(`${CONFORMANCE_PATH} ist kein gültiges JSON.`)
    return
  }
  const evidence = (raw ?? {}) as Record<string, unknown>
  if (evidence.passed !== true) {
    report(`${CONFORMANCE_PATH} meldet keinen bestandenen Lauf (passed muss true sein).`)
    return
  }
  if (evidence.suite !== CONFORMANCE_SUITE) {
    report(
      `${CONFORMANCE_PATH} nennt die Suite „${String(evidence.suite ?? 'keine')}“; erwartet ist ${CONFORMANCE_SUITE}.`,
    )
    return
  }
  const version = parseEvidenceVersion(evidence.shellVersion)
  const minimum = parseVersion(MIN_INTEROP_SHELL_VERSION) as number[]
  // A prerelease counts only above the minimum: 3.0.0-alpha.2 is not yet 3.0.0.
  const tooOld =
    !version ||
    isBelow(version.parts, minimum) ||
    (version.prerelease && !isBelow(minimum, version.parts))
  if (tooOld) {
    const shown = typeof evidence.shellVersion === 'string' ? evidence.shellVersion : 'unbekannt'
    report(
      `${CONFORMANCE_PATH} stammt von @reflagged/shell „${shown}“; die Konformitätssuite zählt ab ${MIN_INTEROP_SHELL_VERSION}.`,
    )
    return
  }
  const ranAt = typeof evidence.ranAt === 'string' ? Date.parse(evidence.ranAt) : NaN
  if (!Number.isFinite(ranAt)) {
    report(`${CONFORMANCE_PATH} hat keinen auswertbaren Zeitstempel (ranAt, RFC 3339).`)
    return
  }
  // The commit date is set by the author, so it can only move the window into
  // the past: the anchor never lies beyond the check time.
  const reference = i.committedAt ? Date.parse(i.committedAt) : NaN
  const anchor = Number.isFinite(reference) ? Math.min(reference, now.getTime()) : now.getTime()
  if (ranAt > anchor + 5 * 60_000) {
    report(`${CONFORMANCE_PATH} liegt in der Zukunft (ranAt ${evidence.ranAt}).`)
    return
  }
  if (anchor - ranAt > CONFORMANCE_MAX_AGE_MS) {
    report(
      `${CONFORMANCE_PATH} ist älter als 30 Tage (ranAt ${evidence.ranAt}); die Suite muss in den Tests ` +
        `des Moduls regelmäßig laufen und den Nachweis erneuern.`,
    )
  }
}

/** `env.generated` and `platformEnv` must not shadow what the platform injects. */
function checkReservedEnv(manifest: RepoManifest, i: CheckInput): Finding[] {
  const { llm, langfuse, companyKnowledge } = manifest
  const reserved = new Set([
    ...RESERVED_ENV,
    ...(llm ? [llm.apiKeyEnv, llm.baseUrlEnv] : []),
    ...(langfuse ? [langfuse.publicKeyEnv, langfuse.secretKeyEnv, langfuse.baseUrlEnv] : []),
    ...(companyKnowledge
      ? [
          companyKnowledge.urlEnv,
          companyKnowledge.clientIdEnv,
          companyKnowledge.clientSecretEnv,
          ...(companyKnowledge.nameEnv ? [companyKnowledge.nameEnv] : []),
        ]
      : []),
  ])
  const names = [
    ...Object.keys(manifest.env?.generated ?? {}),
    ...manifest.platformEnv.map((request) => request.name),
  ]
  const clashes = [...new Set(names.filter((name) => reserved.has(name)))]
  if (clashes.length === 0) return []
  return [
    error(
      'env.reserved',
      `Diese Variablen setzt die Plattform selbst: ${clashes.join(', ')}.`,
      i.manifestPath,
    ),
  ]
}

/**
 * Modules one tenant could book together must not share a subdomain: a global
 * module collides with every module, private modules only with those of the
 * same owner.
 */
function checkSubdomain(manifest: RepoManifest, i: CheckInput): Finding[] {
  const bookableTogether = (ownerTenantId: number | null) =>
    i.ownerTenantId === null || ownerTenantId === null || ownerTenantId === i.ownerTenantId
  const isLegacyPair = (otherKey: string) =>
    otherKey !== i.key &&
    LEGACY_SUBDOMAIN_PAIR.includes(i.key) &&
    LEGACY_SUBDOMAIN_PAIR.includes(otherKey)

  return i.others
    .filter(
      (other) =>
        other.key !== i.key &&
        other.subdomainSuffix === manifest.subdomainSuffix &&
        bookableTogether(other.ownerTenantId),
    )
    .map((other) => {
      const message = `Die Subdomain „${manifest.subdomainSuffix}“ nutzt bereits das Modul „${other.key}“.`
      return isLegacyPair(other.key)
        ? warning(
            'subdomain.taken',
            `${message} Das Paar besteht bereits; während der Migration ist das nur ein Hinweis.`,
            i.manifestPath,
          )
        : error('subdomain.taken', message, i.manifestPath)
    })
}

async function checkLogo(manifest: RepoManifest, i: CheckInput, findings: Finding[]) {
  const { logo } = manifest
  if (!logo) return
  const missing = error(
    'logo.missing',
    `Das Logo ${logo} fehlt oder ist kein Bild (PNG, SVG, WebP, JPG).`,
    logo,
  )
  const extension = logo.split('.').pop()?.toLowerCase() ?? ''
  if (!logo.includes('.') || !LOGO_EXTENSIONS.includes(extension)) {
    findings.push(missing)
    return
  }
  const meta = await attempt(logo, findings, () => i.fileMeta(logo))
  if (meta === undefined) return
  if (meta === null || meta.type !== 'file') findings.push(missing)
  else if (meta.size > MAX_FILE_BYTES) findings.push(tooLarge(logo))
}

function checkGrants(manifest: RepoManifest, i: CheckInput): Finding[] {
  const granted = new Set(i.grants.map((grant) => grant.name))
  const ungranted = manifest.platformEnv
    .map((request) => request.name)
    .filter((name) => !granted.has(name))
  if (ungranted.length === 0) return []
  return [
    warning(
      'platformEnv.ungranted',
      `Angefragte Plattform-Variablen ohne Freigabe: ${ungranted.join(', ')}.`,
      i.manifestPath,
    ),
  ]
}

/** `x.y.z`, optionally behind `^` or `~`; anything else is not evaluable. */
function parseVersion(spec: string): number[] | null {
  const match = /^[\^~]?(\d+)\.(\d+)\.(\d+)$/.exec(spec.trim())
  return match ? match.slice(1).map(Number) : null
}

function isBelow(version: number[], minimum: number[]): boolean {
  for (const [index, part] of version.entries()) {
    const min = minimum[index] ?? 0
    if (part !== min) return part < min
  }
  return false
}

/**
 * `@reflagged/shell` in the root package.json. Returns whether the module
 * depends on the shell at all (for `oidc.none`).
 */
async function checkShell(i: CheckInput, findings: Finding[]): Promise<boolean> {
  const minimum = parseVersion(i.minShellVersion)
  if (!minimum) throw new Error(`invalid minShellVersion: ${i.minShellVersion}`)

  const text = await attempt(PACKAGE_JSON_PATH, findings, () => i.readFile(PACKAGE_JSON_PATH))
  if (text === undefined) return false
  if (text === null) {
    findings.push(
      warning('shell.missing', `Keine package.json im Repository; ${SHELL_PACKAGE} fehlt.`),
    )
    return false
  }

  let pkg: unknown
  try {
    pkg = JSON.parse(text)
  } catch {
    findings.push(
      warning(
        'shell.missing',
        `package.json ist kein gültiges JSON; ${SHELL_PACKAGE} ist nicht feststellbar.`,
        PACKAGE_JSON_PATH,
      ),
    )
    return false
  }

  const spec = [
    valueAt(pkg, ['dependencies', SHELL_PACKAGE]),
    valueAt(pkg, ['devDependencies', SHELL_PACKAGE]),
  ].find((value): value is string => typeof value === 'string')
  if (spec === undefined) {
    findings.push(
      warning('shell.missing', `${SHELL_PACKAGE} steht nicht in package.json.`, PACKAGE_JSON_PATH),
    )
    return false
  }

  const version = parseVersion(spec)
  if (!version) {
    findings.push(
      warning(
        'shell.outdated',
        `Die Version von ${SHELL_PACKAGE} („${spec}“) ist nicht auswertbar; ` +
          `unterstützt wird mindestens ${i.minShellVersion}.`,
        PACKAGE_JSON_PATH,
      ),
    )
  } else if (isBelow(version, minimum)) {
    findings.push(
      warning(
        'shell.outdated',
        `${SHELL_PACKAGE} ${spec} ist älter als die unterstützte Mindestversion ${i.minShellVersion}.`,
        PACKAGE_JSON_PATH,
      ),
    )
  }
  return true
}

async function checkReadme(i: CheckInput, findings: Finding[]) {
  for (const path of README_PATHS) {
    const meta = await attempt(path, findings, () => i.fileMeta(path))
    if (meta === undefined || meta?.type === 'file') return
  }
  findings.push(warning('readme.missing', 'Das Repository hat keine README.'))
}

/**
 * Only the manifest part of the check: reads and validates `manifestPath`.
 * Adding a module needs it before the module, and so its key, exists.
 */
export async function loadRepoManifest(
  i: Pick<CheckInput, 'manifestPath' | 'readFile'>,
): Promise<{ manifest: RepoManifest | null; findings: Finding[] }> {
  const findings: Finding[] = []
  const manifest = await loadManifest(i, findings)
  return { manifest, findings }
}

export type CheckResult = {
  manifest: RepoManifest | null
  findings: Finding[]
  /** JSON schemas of `events.publish`, by type; stored on the revision. */
  eventSchemas: EventSchemas
}

export async function runModuleCheck(i: CheckInput): Promise<CheckResult> {
  const findings: Finding[] = []
  if (i.repo.archived) findings.push(error('repo.archived', 'Das Repository ist archiviert.'))

  const manifest = await loadManifest(i, findings)
  if (!manifest) return { manifest: null, findings, eventSchemas: {} }

  findings.push(...checkKey(manifest, i))
  await checkBuildFiles(manifest, i, findings)
  findings.push(
    ...checkScopes(manifest, i),
    ...checkTools(manifest),
    ...checkKeys(manifest),
    ...checkReservedEnv(manifest, i),
  )
  const eventSchemas = await checkEvents(manifest, i, findings)
  await checkInteropConformance(manifest, i, findings)
  findings.push(...checkSubdomain(manifest, i))
  await checkLogo(manifest, i, findings)
  findings.push(...checkGrants(manifest, i))

  const hasShell = await checkShell(i, findings)
  if (!hasShell && manifest.oidcCallbackPaths.length === 0) {
    findings.push(
      warning(
        'oidc.none',
        `Weder ${SHELL_PACKAGE} noch oidcCallbackPaths: Das Modul meldet sich vermutlich nicht über die Plattform an.`,
        i.manifestPath,
      ),
    )
  }
  await checkReadme(i, findings)
  if (!manifest.description?.trim()) {
    findings.push(
      warning(
        'description.missing',
        `${i.manifestPath} enthält keine Beschreibung (description).`,
        i.manifestPath,
      ),
    )
  }
  if (manifest.icon && !(MODULE_ICON_NAMES as readonly string[]).includes(manifest.icon)) {
    findings.push(
      warning(
        'icon.unknown',
        `Das Icon „${manifest.icon}“ kennt die Plattform nicht; angezeigt wird ein Standard-Icon.`,
        i.manifestPath,
      ),
    )
  }

  return { manifest, findings, eventSchemas }
}
