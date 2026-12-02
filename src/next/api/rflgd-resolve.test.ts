import { afterEach, describe, expect, it, vi } from 'vitest'

import { GET } from './rflgd-resolve'

const URL_ = 'https://crm.example.test/api/rflgd/resolve?ref=rflgd%3A%2F%2Facme%2Fcrm%2Fcustomer%2F1'

function configure() {
  vi.stubEnv('OIDC_ISSUER', 'https://id.example.test/oidc')
  vi.stubEnv('OIDC_CLIENT_ID', 'crm-client')
  vi.stubEnv('OIDC_CLIENT_SECRET', 'crm-secret')
  vi.stubEnv('AUTH_SECRET', 'auth-secret')
  vi.stubEnv('RFLGD_SERVER_URL', 'https://crm.example.test')
  vi.stubEnv('NEXT_PUBLIC_RFLGD_APP_KEY', 'crm')
}

afterEach(() => vi.unstubAllEnvs())

describe('GET /api/rflgd/resolve (Next wrapper)', () => {
  it('answers 503 oidc-not-configured without the OIDC environment', async () => {
    vi.stubEnv('OIDC_ISSUER', '')
    const res = await GET(new Request(URL_))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'oidc-not-configured' })
  })

  it('answers 503 app-key-not-configured without NEXT_PUBLIC_RFLGD_APP_KEY', async () => {
    configure()
    vi.stubEnv('NEXT_PUBLIC_RFLGD_APP_KEY', '')
    const res = await GET(new Request(URL_))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'app-key-not-configured' })
  })

  it('answers 401 with the challenge for this app without a token', async () => {
    configure()
    const res = await GET(new Request(URL_))
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://crm.example.test/.well-known/oauth-protected-resource"',
    )
    expect(await res.json()).toEqual({ error: 'unauthorized' })
  })
})
