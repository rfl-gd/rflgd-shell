import { describe, expect, it, vi } from 'vitest'

import { runModuleCheck, type CheckInput, type FileMeta } from './check'
import { MODULE_SCOPES } from './scopes'

// Ported from rflgd-base tests/unit/modules/check.test.ts: its GitHub client throws errors with a `code`.
class GithubError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

const MIN_SHELL = '1.11.1'

const COMPOSE = [
  'services:',
  '  app:',
  '    image: demo',
  '    environment:',
  '      worker: "1"',
  '  "db":',
  '    image: postgres',
  '',
  'volumes:',
  '  cache:',
].join('\n')

type Repo = {
  files: Record<string, string>
  meta: Record<string, FileMeta>
}

const manifestJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    key: 'demo',
    name: 'Demo',
    description: 'Ein Demo-Modul.',
    subdomainSuffix: 'demo',
    ...overrides,
  })

const baseRepo = (): Repo => ({
  files: {
    'rflgd.json': manifestJson(),
    'docker-compose.coolify.yml': COMPOSE,
    'package.json': JSON.stringify({ dependencies: { '@reflagged/shell': '^1.11.1' } }),
    'README.md': '# Demo',
    // Interop conformance evidence; only read when the manifest has tools, events or keys.
    '.rflgd/interop-conformance.json': JSON.stringify({
      suite: 'describeInteropContract',
      shellVersion: '3.0.0',
      ranAt: new Date().toISOString(),
      passed: true,
    }),
  },
  meta: {},
})

const setup = (
  change: (repo: Repo) => void = () => {},
  overrides: Partial<Omit<CheckInput, 'readFile' | 'fileMeta'>> = {},
) => {
  const repo = baseRepo()
  change(repo)
  const readFile = vi.fn(async (path: string) => repo.files[path] ?? null)
  const fileMeta = vi.fn(async (path: string): Promise<FileMeta | null> => {
    if (path in repo.meta) return repo.meta[path] ?? null
    const text = repo.files[path]
    return text === undefined ? null : { size: text.length, type: 'file' }
  })
  const input: CheckInput = {
    key: 'demo',
    manifestPath: 'rflgd.json',
    readFile,
    fileMeta,
    repo: { archived: false },
    others: [],
    ownerTenantId: null,
    grants: [],
    allowedScopes: ['openid', 'profile', 'email', 'offline_access', 'rflgd:memberships'],
    minShellVersion: MIN_SHELL,
    ...overrides,
  }
  return { input, readFile, fileMeta }
}

const withManifest = (overrides: Record<string, unknown>) => (repo: Repo) => {
  repo.files['rflgd.json'] = manifestJson(overrides)
}

const check = async (...args: Parameters<typeof setup>) => runModuleCheck(setup(...args).input)

const ids = (findings: Array<{ id: string }>) => findings.map((f) => f.id)

const only = async (id: string, ...args: Parameters<typeof setup>) => {
  const { findings } = await check(...args)
  return findings.filter((f) => f.id === id)
}

describe('runModuleCheck', () => {
  it('passes a complete module without findings and returns its manifest', async () => {
    const { manifest, findings } = await check()
    expect(findings).toEqual([])
    expect(manifest?.key).toBe('demo')
    expect(manifest?.composeServiceName).toBe('app')
  })

  it('reports an archived repository (repo.archived)', async () => {
    const found = await only('repo.archived', undefined, { repo: { archived: true } })
    expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
    expect(found[0]?.message).toMatch(/archiviert/)
  })

  describe('reading the manifest', () => {
    it('reports a missing manifest (manifest.missing)', async () => {
      const { manifest, findings } = await check((repo) => delete repo.files['rflgd.json'])
      expect(manifest).toBeNull()
      expect(findings).toEqual([
        expect.objectContaining({ id: 'manifest.missing', severity: 'error', path: 'rflgd.json' }),
      ])
    })

    it('reads the manifest from the registered manifestPath', async () => {
      const { input, readFile } = setup(
        (repo) => {
          repo.files['deploy/rflgd.json'] = manifestJson()
          delete repo.files['rflgd.json']
        },
        { manifestPath: 'deploy/rflgd.json' },
      )
      const { findings } = await runModuleCheck(input)
      expect(findings).toEqual([])
      expect(readFile).toHaveBeenCalledWith('deploy/rflgd.json')
    })

    it('reports a manifest that is not JSON (manifest.json)', async () => {
      const { manifest, findings } = await check((repo) => {
        repo.files['rflgd.json'] = '{ "key": '
      })
      expect(manifest).toBeNull()
      expect(ids(findings)).toEqual(['manifest.json'])
    })

    it('reports a manifest outside the schema (manifest.schema)', async () => {
      const { manifest, findings } = await check((repo) => {
        repo.files['rflgd.json'] = JSON.stringify({ schemaVersion: 1, key: 'demo' })
      })
      expect(manifest).toBeNull()
      expect(findings.length).toBeGreaterThan(0)
      expect(new Set(ids(findings))).toEqual(new Set(['manifest.schema']))
      expect(findings.map((f) => f.message).join(' ')).toMatch(/„name“ fehlt/)
    })

    it('accepts a tools block and reports a bad tools.mcp.path (manifest.schema)', async () => {
      const mcp = { path: '/api/mcp', label: 'Demo-Werkzeuge', scopes: ['demo:read'] }
      const ok = await only('manifest.schema', withManifest({ tools: { mcp } }))
      expect(ok).toEqual([])
      const bad = await only(
        'manifest.schema',
        withManifest({ tools: { mcp: { ...mcp, path: 'api/mcp' } } }),
      )
      expect(bad).toEqual([
        expect.objectContaining({
          severity: 'error',
          message: expect.stringContaining('„tools.mcp.path“'),
        }),
      ])
    })

    it('reports tools.uses that names the module itself (manifest.schema)', async () => {
      const found = await only(
        'manifest.schema',
        withManifest({ tools: { uses: [{ app: 'demo', scopes: ['demo:read'] }] } }),
      )
      expect(found).toEqual([
        expect.objectContaining({
          severity: 'error',
          path: 'tools.uses.0.app',
          message: expect.stringContaining('selbst'),
        }),
      ])
    })

    it('reports a manifest that is not a JSON object (manifest.schema)', async () => {
      const found = await only('manifest.schema', (repo) => {
        repo.files['rflgd.json'] = '[]'
      })
      expect(found).toHaveLength(1)
    })

    it.each([
      ['internal', { internal: true }],
      ['owner', { owner: 'flagbit' }],
      ['env.platform', { env: { platform: { COOLIFY_API_TOKEN: 'AGENT_COOLIFY_API_TOKEN' } } }],
      ['repository', { repository: 'acme/demo' }],
      ['defaultVisibility', { defaultVisibility: 'bookable' }],
    ])('refuses the platform-only field %s and returns no manifest', async (field, extra) => {
      const { manifest, findings } = await check(withManifest(extra))
      expect(manifest).toBeNull()
      expect(findings).toEqual([
        expect.objectContaining({
          id: 'manifest.schema',
          severity: 'error',
          message: expect.stringContaining(`„${field}“`),
        }),
      ])
    })

    it('reports a manifest over 1 MB (file.too_large)', async () => {
      const { input, readFile } = setup()
      readFile.mockRejectedValueOnce(new GithubError('file_too_large', 0, 'zu groß'))
      const { manifest, findings } = await runModuleCheck(input)
      expect(manifest).toBeNull()
      expect(findings).toEqual([
        expect.objectContaining({ id: 'file.too_large', severity: 'error', path: 'rflgd.json' }),
      ])
    })

    it('lets other GitHub failures propagate', async () => {
      const { input, readFile } = setup()
      readFile.mockRejectedValueOnce(new GithubError('installation_gone', 401, 'weg'))
      await expect(runModuleCheck(input)).rejects.toMatchObject({ code: 'installation_gone' })
    })
  })

  describe('paths stay inside the repository (path.invalid)', () => {
    it.each([
      '../rflgd.json',
      '/rflgd.json',
      'https://evil.example/rflgd.json',
      './rflgd.json',
      'a//rflgd.json',
    ])('refuses manifestPath %j without reading anything', async (manifestPath) => {
      const { input, readFile, fileMeta } = setup(undefined, { manifestPath })
      const { manifest, findings } = await runModuleCheck(input)
      expect(manifest).toBeNull()
      expect(findings).toEqual([
        expect.objectContaining({ id: 'path.invalid', severity: 'error', path: manifestPath }),
      ])
      expect(readFile).not.toHaveBeenCalled()
      expect(fileMeta).not.toHaveBeenCalled()
    })

    it.each(['../docker-compose.yml', '/etc/compose.yml', 'https://evil.example/c.yml', './c.yml'])(
      'refuses composeLocation %j without reading it',
      async (composeLocation) => {
        const { input, readFile } = setup(withManifest({ composeLocation }))
        const { manifest, findings } = await runModuleCheck(input)
        expect(manifest).toBeNull()
        expect(findings).toEqual([
          expect.objectContaining({ id: 'path.invalid', severity: 'error', path: composeLocation }),
        ])
        expect(readFile).toHaveBeenCalledTimes(1)
        expect(readFile).toHaveBeenCalledWith('rflgd.json')
      },
    )

    it.each(['../logo.png', '/etc/logo.png', 'https://tracker.example/logo.png'])(
      'refuses logo %j without asking GitHub for it',
      async (logo) => {
        const { input, fileMeta } = setup(withManifest({ logo }))
        const { findings } = await runModuleCheck(input)
        expect(findings).toEqual([
          expect.objectContaining({ id: 'path.invalid', severity: 'error', path: logo }),
        ])
        expect(fileMeta).not.toHaveBeenCalled()
      },
    )

    it('turns a path refusal of the GitHub client into path.invalid', async () => {
      const { input, readFile } = setup()
      readFile.mockImplementation(async (path: string) => {
        if (path === 'docker-compose.coolify.yml') {
          throw new GithubError('invalid_path', 0, 'ungültig')
        }
        return baseRepo().files[path] ?? null
      })
      const found = (await runModuleCheck(input)).findings.filter((f) => f.id === 'path.invalid')
      expect(found).toEqual([expect.objectContaining({ path: 'docker-compose.coolify.yml' })])
    })
  })

  describe('key (manifest.key)', () => {
    it('reports a key that differs from the registered one', async () => {
      const found = await only('manifest.key', withManifest({ key: 'renamed' }))
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
      expect(found[0]?.message).toMatch(/„renamed“.*„demo“/)
    })

    it('reports a key another module already uses', async () => {
      const found = await only('manifest.key', withManifest({ key: 'chat' }), {
        others: [{ key: 'chat', subdomainSuffix: 'chat', ownerTenantId: null }],
      })
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
      expect(found[0]?.message).toMatch(/anderen Modul/)
    })

    it.each(['neu', 'quellen'])(
      'reports the reserved key %s, a route under /platform/modules',
      async (key) => {
        const found = await only('manifest.key', withManifest({ key }), { key })
        expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
        expect(found[0]?.message).toBe(`Der Schlüssel „${key}“ ist reserviert.`)
      },
    )
  })

  describe('build files', () => {
    it('reports a missing compose file (compose.missing)', async () => {
      const found = await only('compose.missing', (repo) => {
        delete repo.files['docker-compose.coolify.yml']
      })
      expect(found).toEqual([
        expect.objectContaining({ severity: 'error', path: 'docker-compose.coolify.yml' }),
      ])
    })

    it('reads the compose file from composeLocation', async () => {
      const { findings } = await check((repo) => {
        repo.files['rflgd.json'] = manifestJson({ composeLocation: 'deploy/compose.yml' })
        repo.files['deploy/compose.yml'] = COMPOSE
        delete repo.files['docker-compose.coolify.yml']
      })
      expect(findings).toEqual([])
    })

    it('reports a compose file without a services block (compose.service)', async () => {
      const found = await only('compose.service', (repo) => {
        repo.files['docker-compose.coolify.yml'] = 'volumes:\n  services:\n    app: {}\n'
      })
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
    })

    it('reports a composeServiceName that is not a service (compose.service)', async () => {
      const found = await only('compose.service', withManifest({ composeServiceName: 'web' }))
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
      expect(found[0]?.message).toMatch(/„web“/)
    })

    it.each([
      ['a quoted service name', 'db', []],
      ['a key nested inside a service', 'worker', ['compose.service']],
      ['a key under the next top-level key', 'cache', ['compose.service']],
    ])('handles %s', async (_case, composeServiceName, expected) => {
      const { findings } = await check(withManifest({ composeServiceName }))
      expect(ids(findings)).toEqual(expected)
    })

    it('reports a missing Dockerfile for the dockerfile build pack (dockerfile.missing)', async () => {
      const { input, readFile } = setup(withManifest({ buildPack: 'dockerfile' }))
      const { findings } = await runModuleCheck(input)
      expect(findings).toEqual([
        expect.objectContaining({
          id: 'dockerfile.missing',
          severity: 'error',
          path: 'Dockerfile',
        }),
      ])
      expect(readFile).not.toHaveBeenCalledWith('docker-compose.coolify.yml')
    })

    it('accepts the dockerfile build pack with a Dockerfile', async () => {
      const { findings } = await check((repo) => {
        repo.files['rflgd.json'] = manifestJson({ buildPack: 'dockerfile' })
        repo.files.Dockerfile = 'FROM node:22'
      })
      expect(findings).toEqual([])
    })

    it('needs no build file for nixpacks', async () => {
      const { findings } = await check((repo) => {
        repo.files['rflgd.json'] = manifestJson({ buildPack: 'nixpacks' })
        delete repo.files['docker-compose.coolify.yml']
      })
      expect(findings).toEqual([])
    })

    it('reports a compose file over 1 MB (file.too_large)', async () => {
      const { input, readFile } = setup()
      readFile.mockImplementation(async (path: string) => {
        if (path === 'docker-compose.coolify.yml') {
          throw new GithubError('file_too_large', 0, 'zu groß')
        }
        return baseRepo().files[path] ?? null
      })
      const { findings } = await runModuleCheck(input)
      expect(findings).toEqual([
        expect.objectContaining({
          id: 'file.too_large',
          severity: 'error',
          path: 'docker-compose.coolify.yml',
        }),
      ])
    })
  })

  it('reports scopes the platform does not offer (scopes.unknown)', async () => {
    const found = await only(
      'scopes.unknown',
      withManifest({ scopes: ['openid', 'admin:all', 'rflgd:memberships'] }),
    )
    expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
    expect(found[0]?.message).toMatch(/nicht an: admin:all\./)
  })

  describe('events (events.type, events.schema)', () => {
    const SCHEMA = JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { pingId: { type: 'string', format: 'uuid' } },
      required: ['pingId'],
      additionalProperties: false,
    })
    const events = (publish: Array<Record<string, unknown>>) => ({ events: { publish } })
    const withSchema =
      (text: string | null, overrides: Record<string, unknown>) => (repo: Repo) => {
        withManifest(overrides)(repo)
        if (text !== null) repo.files['events/ping.schema.json'] = text
      }
    const PING = { type: 'rflgd.demo.ping.sent', schema: 'events/ping.schema.json' }

    it('returns the schema of each published type and no finding', async () => {
      const { findings, eventSchemas } = await check(
        withSchema(SCHEMA, {
          events: { publish: [PING], subscribe: [{ type: 'rflgd.crm.deal.won' }] },
        }),
      )
      expect(findings).toEqual([])
      expect(eventSchemas).toEqual({ 'rflgd.demo.ping.sent': JSON.parse(SCHEMA) })
    })

    it('returns no schemas for a manifest without events', async () => {
      expect((await check()).eventSchemas).toEqual({})
    })

    it('reports a published type without the module key (events.type)', async () => {
      const found = await only(
        'events.type',
        withSchema(SCHEMA, events([{ ...PING, type: 'rflgd.crm.ping.sent' }])),
      )
      expect(found).toEqual([
        expect.objectContaining({
          severity: 'error',
          path: 'events.publish.0.type',
          message: expect.stringContaining('rflgd.demo.'),
        }),
      ])
    })

    it('reports a type declared twice (events.type)', async () => {
      const found = await only('events.type', withSchema(SCHEMA, events([PING, PING])))
      expect(found).toEqual([expect.objectContaining({ path: 'events.publish.1' })])
    })

    it('reports a missing schema file (events.schema)', async () => {
      const { findings, eventSchemas } = await check(withSchema(null, events([PING])))
      expect(ids(findings)).toEqual(['events.schema'])
      expect(findings[0]?.path).toBe('events/ping.schema.json')
      expect(eventSchemas).toEqual({})
    })

    it('reports a schema file that is not JSON (events.schema)', async () => {
      const found = await only('events.schema', withSchema('{ "type": ', events([PING])))
      expect(found[0]?.message).toMatch(/JSON/)
    })

    it('reports a schema that does not compile (events.schema)', async () => {
      const found = await only(
        'events.schema',
        withSchema(
          JSON.stringify({ type: 'object', properties: { a: { type: 'nope' } } }),
          events([PING]),
        ),
      )
      expect(found[0]?.message).toMatch(/JSON Schema/)
    })
  })

  describe('keys (keys.kind)', () => {
    const withKeys = (provides: unknown[]) => withManifest({ keys: { provides } })

    it('accepts reserved kinds and kinds with the module prefix', async () => {
      const { findings, manifest } = await check(withKeys(['customer', 'demo:ticket']))
      expect(findings).toEqual([])
      expect(manifest?.keys?.provides).toEqual(['customer', 'demo:ticket'])
    })

    it('reports a kind with a foreign app prefix (keys.kind)', async () => {
      const found = await only('keys.kind', withKeys(['customer', 'crm:deal']))
      expect(found).toEqual([
        expect.objectContaining({
          severity: 'error',
          path: 'keys.provides.1',
          message: expect.stringContaining('demo:'),
        }),
      ])
    })

    it('rejects an unreserved kind without prefix and a repeated kind through the schema', async () => {
      expect(ids((await check(withKeys(['deal']))).findings)).toEqual(['manifest.schema'])
      expect(ids((await check(withKeys(['customer', 'customer']))).findings)).toEqual([
        'manifest.schema',
      ])
      expect(ids((await check(withKeys([]))).findings)).toEqual(['manifest.schema'])
    })
  })

  describe('interop conformance (interop.conformance)', () => {
    const NOW = new Date('2026-12-10T12:00:00.000Z')
    const AFTER_GRACE = new Date('2027-02-01T12:00:00.000Z')
    const TOOLS = { tools: { mcp: { path: '/api/mcp', label: 'Demo', scopes: ['demo:read'] } } }
    const evidence = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        suite: 'describeInteropContract',
        shellVersion: '3.0.0',
        ranAt: '2026-12-01T10:00:00.000Z',
        passed: true,
        ...overrides,
      })
    const withEvidence =
      (text: string | null, manifest: Record<string, unknown> = TOOLS) =>
      (repo: Repo) => {
        withManifest(manifest)(repo)
        if (text === null) delete repo.files['.rflgd/interop-conformance.json']
        else repo.files['.rflgd/interop-conformance.json'] = text
      }
    const conformance = async (text: string | null, now = NOW, committedAt?: string) =>
      only('interop.conformance', withEvidence(text), { now: () => now, committedAt })

    it('asks nothing of a module without tools, events or keys', async () => {
      expect(await only('interop.conformance', undefined, { now: () => AFTER_GRACE })).toEqual([])
    })

    it('accepts a fresh, passed run of shell 3.0.0', async () => {
      expect(await conformance(evidence())).toEqual([])
      expect(await conformance(evidence({ shellVersion: '3.1.0-beta.1' }))).toEqual([])
    })

    it('reports a missing file as a warning before 2027-01-15 and as an error after', async () => {
      const before = await conformance(null)
      expect(before).toEqual([
        expect.objectContaining({
          severity: 'warning',
          path: '.rflgd/interop-conformance.json',
          message: expect.stringContaining('describeInteropContract'),
        }),
      ])
      const after = await conformance(null, AFTER_GRACE)
      expect(after[0]?.severity).toBe('error')
    })

    it('reports invalid JSON, a failed run and a missing timestamp', async () => {
      expect((await conformance('{ "passed": '))[0]?.message).toMatch(/JSON/)
      expect((await conformance(evidence({ passed: false })))[0]?.message).toMatch(/passed/)
      expect((await conformance(evidence({ ranAt: 'gestern' })))[0]?.message).toMatch(/ranAt/)
    })

    it('reports a shell below 3.0.0, including 3.0.0 prereleases', async () => {
      for (const shellVersion of ['2.9.0', '3.0.0-alpha.2', undefined, 7]) {
        const found = await conformance(evidence({ shellVersion }))
        expect(found[0]?.message, String(shellVersion)).toMatch(/3\.0\.0/)
      }
    })

    it('measures the 30 days against the commit date when given, else the check time', async () => {
      const old = evidence({ ranAt: '2026-10-01T10:00:00.000Z' })
      expect((await conformance(old))[0]?.message).toMatch(/30 Tage/)
      expect(await conformance(old, NOW, '2026-10-20T10:00:00.000Z')).toEqual([])
      expect(await conformance(evidence(), AFTER_GRACE)).toHaveLength(1)
      expect(await conformance(evidence(), AFTER_GRACE, '2026-12-05T10:00:00.000Z')).toEqual([])
    })

    it('caps the anchor at the check time: a future commit date does not extend the window', async () => {
      // Author-set commit date 2027-03-01 would make a 2026-12-01 run "fresh" on 2027-02-01.
      const stale = evidence({ ranAt: '2026-12-01T10:00:00.000Z' })
      expect(await conformance(stale, AFTER_GRACE, '2027-03-01T10:00:00.000Z')).toHaveLength(1)
      // A run dated after the check time is "in the future" even with a matching future commit.
      const future = evidence({ ranAt: '2027-03-01T10:00:00.000Z' })
      const found = await conformance(future, NOW, '2027-03-01T10:00:00.000Z')
      expect(found[0]?.message).toMatch(/Zukunft/)
    })

    it('reports a different or missing suite name', async () => {
      for (const suite of ['other', undefined, 3]) {
        const found = await conformance(evidence({ suite }))
        expect(found[0]?.message, String(suite)).toMatch(/Suite/)
      }
    })

    it('reports a run in the future', async () => {
      const future = evidence({ ranAt: '2026-12-11T12:00:00.000Z' })
      expect((await conformance(future))[0]?.message).toMatch(/Zukunft/)
    })

    it('applies to events and keys as well', async () => {
      const keys = { keys: { provides: ['customer'] } }
      expect(await only('interop.conformance', withEvidence(null, keys))).toHaveLength(1)
      const events = { events: { subscribe: [] } }
      expect(await only('interop.conformance', withEvidence(null, events))).toHaveLength(1)
    })
  })

  describe('reserved variables (env.reserved)', () => {
    it.each([
      ['a generated secret', { env: { generated: { PAYLOAD_SECRET: 'hex32' } } }, 'PAYLOAD_SECRET'],
      [
        'a platform variable request',
        { platformEnv: [{ name: 'OIDC_CLIENT_SECRET', reason: 'Login' }] },
        'OIDC_CLIENT_SECRET',
      ],
      [
        "the manifest's own LLM variable",
        {
          llm: { apiKeyEnv: 'LLM_API_KEY', baseUrlEnv: 'LLM_BASE_URL' },
          env: { generated: { LLM_API_KEY: 'hex32' } },
        },
        'LLM_API_KEY',
      ],
      [
        "the manifest's own Langfuse variable",
        {
          langfuse: {
            publicKeyEnv: 'LANGFUSE_PUBLIC_KEY',
            secretKeyEnv: 'LANGFUSE_SECRET_KEY',
            baseUrlEnv: 'LANGFUSE_BASE_URL',
          },
          platformEnv: [{ name: 'LANGFUSE_BASE_URL', reason: 'Tracing' }],
        },
        'LANGFUSE_BASE_URL',
      ],
      [
        "the manifest's own company knowledge variable",
        {
          companyKnowledge: {
            urlEnv: 'MCP_URL',
            clientIdEnv: 'MCP_CLIENT_ID',
            clientSecretEnv: 'MCP_CLIENT_SECRET',
            nameEnv: 'MCP_NAME',
          },
          env: { generated: { MCP_NAME: 'hex32' } },
        },
        'MCP_NAME',
      ],
    ])('reports %s', async (_case, overrides, name) => {
      const found = await only('env.reserved', withManifest(overrides))
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
      expect(found[0]?.message).toContain(name)
    })

    it('does not check env.required against the reserved names', async () => {
      const found = await only(
        'env.reserved',
        withManifest({ env: { required: ['OIDC_CLIENT_ID', 'AUTH_SECRET'] } }),
      )
      expect(found).toEqual([])
    })
  })

  describe('subdomain (subdomain.taken)', () => {
    const other = (key: string, ownerTenantId: number | null, subdomainSuffix = 'demo') => ({
      key,
      subdomainSuffix,
      ownerTenantId,
    })

    it('collides between two global modules', async () => {
      const found = await only('subdomain.taken', undefined, { others: [other('crm', null)] })
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
      expect(found[0]?.message).toMatch(/„demo“.*„crm“/)
    })

    it('collides between a global and a private module, both ways', async () => {
      const globalChecked = await only('subdomain.taken', undefined, {
        others: [other('crm', 7)],
      })
      const privateChecked = await only('subdomain.taken', undefined, {
        ownerTenantId: 7,
        others: [other('crm', null)],
      })
      expect(globalChecked).toEqual([expect.objectContaining({ severity: 'error' })])
      expect(privateChecked).toEqual([expect.objectContaining({ severity: 'error' })])
    })

    it('collides between private modules of the same owner', async () => {
      const found = await only('subdomain.taken', undefined, {
        ownerTenantId: 7,
        others: [other('crm', 7)],
      })
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
    })

    it('does not collide between private modules of different owners', async () => {
      const found = await only('subdomain.taken', undefined, {
        ownerTenantId: 7,
        others: [other('crm', 8)],
      })
      expect(found).toEqual([])
    })

    it('ignores other suffixes and the module itself', async () => {
      const found = await only('subdomain.taken', undefined, {
        others: [other('crm', null, 'crm'), other('demo', null)],
      })
      expect(found).toEqual([])
    })

    it('downgrades the existing simple-crm / eisen-baerle-ai-platform pair to a warning', async () => {
      const crm = await only(
        'subdomain.taken',
        withManifest({ key: 'simple-crm', subdomainSuffix: 'app' }),
        {
          key: 'simple-crm',
          others: [other('eisen-baerle-ai-platform', 12, 'app')],
        },
      )
      const platform = await only(
        'subdomain.taken',
        withManifest({ key: 'eisen-baerle-ai-platform', subdomainSuffix: 'app' }),
        {
          key: 'eisen-baerle-ai-platform',
          ownerTenantId: 12,
          others: [other('simple-crm', null, 'app')],
        },
      )
      expect(crm).toEqual([expect.objectContaining({ severity: 'warning' })])
      expect(platform).toEqual([expect.objectContaining({ severity: 'warning' })])
    })

    it('keeps the error when only one side of the legacy pair is involved', async () => {
      const found = await only(
        'subdomain.taken',
        withManifest({ key: 'simple-crm', subdomainSuffix: 'app' }),
        {
          key: 'simple-crm',
          others: [other('chat', null, 'app')],
        },
      )
      expect(found).toEqual([expect.objectContaining({ severity: 'error' })])
    })
  })

  describe('logo', () => {
    it('accepts an image file up to 1 MB', async () => {
      const { findings } = await check((repo) => {
        repo.files['rflgd.json'] = manifestJson({ logo: 'public/logo.SVG' })
        repo.meta['public/logo.SVG'] = { size: 1024 * 1024, type: 'file' }
      })
      expect(findings).toEqual([])
    })

    it.each([
      ['a missing file', 'public/logo.png', null],
      ['a directory', 'public/logo.png', { size: 0, type: 'dir' as const }],
    ])('reports %s (logo.missing)', async (_case, logo, meta) => {
      const found = await only('logo.missing', (repo) => {
        repo.files['rflgd.json'] = manifestJson({ logo })
        if (meta) repo.meta[logo] = meta
      })
      expect(found).toEqual([expect.objectContaining({ severity: 'error', path: logo })])
    })

    it('reports a file that is not an image without asking GitHub (logo.missing)', async () => {
      const { input, fileMeta } = setup(withManifest({ logo: 'public/logo.gif' }))
      const { findings } = await runModuleCheck(input)
      expect(findings).toEqual([
        expect.objectContaining({ id: 'logo.missing', path: 'public/logo.gif' }),
      ])
      expect(fileMeta).not.toHaveBeenCalledWith('public/logo.gif')
    })

    it('reports a logo over 1 MB (file.too_large)', async () => {
      const found = await only('file.too_large', (repo) => {
        repo.files['rflgd.json'] = manifestJson({ logo: 'logo.webp' })
        repo.meta['logo.webp'] = { size: 1024 * 1024 + 1, type: 'file' }
      })
      expect(found).toEqual([expect.objectContaining({ severity: 'error', path: 'logo.webp' })])
    })
  })

  describe('shell dependency', () => {
    const withShell = (deps: Record<string, unknown>) => (repo: Repo) => {
      repo.files['package.json'] = JSON.stringify(deps)
    }

    it('reports a repository without package.json (shell.missing)', async () => {
      const found = await only('shell.missing', (repo) => delete repo.files['package.json'])
      expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
    })

    it('reports a package.json without @reflagged/shell (shell.missing)', async () => {
      const found = await only('shell.missing', withShell({ dependencies: { next: '15.0.0' } }))
      expect(found).toEqual([
        expect.objectContaining({ severity: 'warning', path: 'package.json' }),
      ])
    })

    it('reports a package.json that is not JSON (shell.missing)', async () => {
      const found = await only('shell.missing', (repo) => {
        repo.files['package.json'] = '{'
      })
      expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
    })

    it.each(['^1.10.0', '1.9.9', '~1.11.0', '0.99.99', 'workspace:*', 'latest'])(
      'reports %j as outdated against 1.11.1 (shell.outdated)',
      async (version) => {
        const found = await only(
          'shell.outdated',
          withShell({ dependencies: { '@reflagged/shell': version } }),
        )
        expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
      },
    )

    it.each([
      ['dependencies', '^1.11.1'],
      ['dependencies', '1.12.0'],
      ['dependencies', '~2.0.0'],
      ['devDependencies', '1.11.10'],
    ])('accepts %s %j', async (field, version) => {
      const { findings } = await check(withShell({ [field]: { '@reflagged/shell': version } }))
      expect(findings).toEqual([])
    })
  })

  describe('platform variable requests (platformEnv.ungranted)', () => {
    const requests = withManifest({
      platformEnv: [
        { name: 'SMTP_HOST', reason: 'Mailversand' },
        { name: 'SMTP_PASS', reason: 'Mailversand' },
      ],
    })

    it('warns about requests without a grant', async () => {
      const found = await only('platformEnv.ungranted', requests, {
        grants: [{ name: 'SMTP_HOST', from: 'SMTP_HOST' }],
      })
      expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
      expect(found[0]?.message).toContain('SMTP_PASS')
      expect(found[0]?.message).not.toContain('SMTP_HOST')
    })

    it('stays quiet when every request is granted', async () => {
      const found = await only('platformEnv.ungranted', requests, {
        grants: [
          { name: 'SMTP_HOST', from: 'SMTP_HOST' },
          { name: 'SMTP_PASS', from: 'SMTP_PASS' },
        ],
      })
      expect(found).toEqual([])
    })
  })

  describe('README (readme.missing)', () => {
    it('warns when the repository has no README', async () => {
      const found = await only('readme.missing', (repo) => delete repo.files['README.md'])
      expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
    })

    it('accepts a lower-case readme.md', async () => {
      const found = await only('readme.missing', (repo) => {
        delete repo.files['README.md']
        repo.files['readme.md'] = '# Demo'
      })
      expect(found).toEqual([])
    })
  })

  it.each([
    ['no description', { description: undefined }],
    ['a blank description', { description: '   ' }],
  ])('warns about %s (description.missing)', async (_case, overrides) => {
    const found = await only('description.missing', withManifest(overrides))
    expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
  })

  describe('platform sign-in (oidc.none)', () => {
    const noShell = (repo: Repo) => delete repo.files['package.json']

    it('warns when there is neither a shell dependency nor an OIDC callback path', async () => {
      const found = await only('oidc.none', noShell)
      expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
    })

    it('stays quiet with an OIDC callback path', async () => {
      const found = await only('oidc.none', (repo) => {
        noShell(repo)
        repo.files['rflgd.json'] = manifestJson({
          oidcCallbackPaths: ['/api/auth/callback/custom'],
        })
      })
      expect(found).toEqual([])
    })

    it('stays quiet with an outdated shell dependency', async () => {
      const found = await only('oidc.none', (repo) => {
        repo.files['package.json'] = JSON.stringify({
          dependencies: { '@reflagged/shell': '^1.0.0' },
        })
      })
      expect(found).toEqual([])
    })
  })

  describe('icon (icon.unknown)', () => {
    it('warns about an icon the platform does not know', async () => {
      const found = await only('icon.unknown', withManifest({ icon: 'NotAnIcon' }))
      expect(found).toEqual([expect.objectContaining({ severity: 'warning' })])
    })

    it('accepts a known icon and a missing one', async () => {
      expect(await only('icon.unknown', withManifest({ icon: 'Box' }))).toEqual([])
      expect(await only('icon.unknown')).toEqual([])
    })
  })

  it('collects independent findings in one run', async () => {
    const { manifest, findings } = await check(
      (repo) => {
        repo.files['rflgd.json'] = manifestJson({ scopes: ['openid', 'admin:all'] })
        delete repo.files['docker-compose.coolify.yml']
        delete repo.files['README.md']
      },
      { repo: { archived: true } },
    )
    expect(manifest?.key).toBe('demo')
    expect(ids(findings)).toEqual(
      expect.arrayContaining([
        'repo.archived',
        'compose.missing',
        'scopes.unknown',
        'readme.missing',
      ]),
    )
  })
})
