import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { checkLocalModule } from './local'

function repo(manifest: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'rflgd-check-'))
  writeFileSync(path.join(dir, 'rflgd.json'), JSON.stringify(manifest))
  writeFileSync(path.join(dir, 'docker-compose.coolify.yml'), 'services:\n  app:\n    build: .\n')
  writeFileSync(path.join(dir, 'README.md'), '# demo\n')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ dependencies: { '@reflagged/shell': '^3.1.1' } }),
  )
  return dir
}

const MANIFEST = {
  schemaVersion: 1,
  key: 'demo',
  name: 'Demo',
  icon: 'Box',
  description: 'Demo module.',
  subdomainSuffix: 'demo',
  scopes: ['openid', 'profile', 'email'],
}

describe('checkLocalModule', () => {
  it('passes a valid module without findings', async () => {
    const { findings } = await checkLocalModule({ dir: repo(MANIFEST) })
    expect(findings).toEqual([])
  })

  it('warns about an icon the platform does not know', async () => {
    const { findings } = await checkLocalModule({ dir: repo({ ...MANIFEST, icon: 'Rocket' }) })
    expect(findings.map((f) => [f.id, f.severity])).toEqual([['icon.unknown', 'warning']])
  })

  it('fails when the key differs from the registered key', async () => {
    const { findings } = await checkLocalModule({ dir: repo(MANIFEST), key: 'other' })
    expect(findings.map((f) => [f.id, f.severity])).toEqual([['manifest.key', 'error']])
  })

  it('fails on a platform field', async () => {
    const { findings } = await checkLocalModule({
      dir: repo({ ...MANIFEST, repository: 'rfl-gd/demo' }),
    })
    expect(findings.map((f) => f.id)).toEqual(['manifest.schema'])
  })

  it('refuses paths outside the repository', async () => {
    const { findings } = await checkLocalModule({
      dir: repo({ ...MANIFEST, composeLocation: 'sub/../../x.yml' }),
    })
    expect(findings.map((f) => f.id)).toContain('path.invalid')
  })
})
