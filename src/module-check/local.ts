import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { MIN_SHELL_VERSION, RepoReadError, runModuleCheck, type CheckResult } from './check'
import { MODULE_SCOPES } from './scopes'

const MAX_FILE_BYTES = 1024 * 1024

export type LocalCheckOptions = {
  /** Repository root. */
  dir: string
  manifestPath?: string
  /** Registered product key; defaults to the manifest's own key. */
  key?: string
}

/** Joins a repository path to `dir`; refuses anything that leaves it (the platform does the same). */
function resolveInside(dir: string, file: string): string {
  const full = path.resolve(dir, file)
  if (full !== dir && !full.startsWith(dir + path.sep)) throw new RepoReadError('invalid_path')
  return full
}

/**
 * Runs the platform's module check against a local checkout, with the
 * platform's scopes and minimum shell version. Without other modules or
 * grants, so `subdomain.taken` and `platformEnv.ungranted` only show on the
 * platform.
 */
export async function checkLocalModule(options: LocalCheckOptions): Promise<CheckResult> {
  const dir = path.resolve(options.dir)
  const manifestPath = options.manifestPath ?? 'rflgd.json'
  let key = options.key
  if (!key) {
    try {
      const raw = JSON.parse(await readFile(path.join(dir, manifestPath), 'utf8')) as { key?: unknown }
      key = typeof raw.key === 'string' ? raw.key : ''
    } catch {
      key = ''
    }
  }
  return runModuleCheck({
    key,
    manifestPath,
    readFile: async (file) => {
      const full = resolveInside(dir, file)
      const meta = await stat(full).catch(() => null)
      if (!meta?.isFile()) return null
      if (meta.size > MAX_FILE_BYTES) throw new RepoReadError('file_too_large')
      return readFile(full, 'utf8')
    },
    fileMeta: async (file) => {
      const meta = await stat(resolveInside(dir, file)).catch(() => null)
      if (!meta) return null
      return { size: meta.size, type: meta.isDirectory() ? 'dir' : 'file' }
    },
    repo: { archived: false },
    others: [],
    ownerTenantId: null,
    grants: [],
    allowedScopes: MODULE_SCOPES,
    minShellVersion: MIN_SHELL_VERSION,
  })
}
