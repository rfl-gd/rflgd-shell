import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GET } from './oauth-protected-resource'

const URL_ = 'https://app.example.test/.well-known/oauth-protected-resource'

function stubConfiguredEnv(): void {
  vi.stubEnv('OIDC_ISSUER', 'https://id.example.test/oidc')
  vi.stubEnv('OIDC_CLIENT_ID', 'client')
  vi.stubEnv('OIDC_CLIENT_SECRET', 'secret')
  vi.stubEnv('AUTH_SECRET', 'x'.repeat(32))
  vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://app.example.test/')
}

afterEach(() => vi.unstubAllEnvs())

describe('GET /.well-known/oauth-protected-resource (Next wrapper)', () => {
  beforeEach(() => vi.stubEnv('RFLGD_SERVER_URL', ''))

  it('serves the metadata for the app from the environment', async () => {
    stubConfiguredEnv()
    vi.stubEnv('RFLGD_INTEROP_SCOPES', ' read  write ')
    const res = await GET(new Request(URL_))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      resource: 'https://app.example.test',
      authorization_servers: ['https://id.example.test/oidc'],
      scopes_supported: ['read', 'write'],
      bearer_methods_supported: ['header'],
    })
  })

  it('defaults scopes_supported to read', async () => {
    stubConfiguredEnv()
    vi.stubEnv('RFLGD_INTEROP_SCOPES', '')
    const res = await GET(new Request(URL_))
    expect((await res.json()).scopes_supported).toEqual(['read'])
  })

  it('answers 503 oidc-not-configured without OIDC env', async () => {
    vi.stubEnv('OIDC_ISSUER', '')
    const res = await GET(new Request(URL_))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'oidc-not-configured' })
  })
})
