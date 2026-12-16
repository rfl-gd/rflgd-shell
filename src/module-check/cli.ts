#!/usr/bin/env node
/**
 * rflgd-check [dir] [--key <product-key>] [--manifest <path>] [--strict]
 *
 * Runs the platform's module check against a local checkout. Exits 1 on an
 * error finding, with --strict also on a warning (e.g. an unknown icon).
 */
import { parseArgs } from 'node:util'

import { checkLocalModule } from './local'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    key: { type: 'string' },
    manifest: { type: 'string' },
    strict: { type: 'boolean', default: false },
  },
})

const result = await checkLocalModule({
  dir: positionals[0] ?? '.',
  key: values.key,
  manifestPath: values.manifest,
})

for (const finding of result.findings) {
  const where = finding.path ? ` (${finding.path})` : ''
  console.log(`${finding.severity === 'error' ? 'Fehler' : 'Hinweis'} ${finding.id}${where}: ${finding.message}`)
}
const failing = result.findings.filter((f) => f.severity === 'error' || values.strict)
if (failing.length === 0) console.log('rflgd-check: Modul-Check bestanden.')
process.exit(failing.length > 0 ? 1 : 0)
