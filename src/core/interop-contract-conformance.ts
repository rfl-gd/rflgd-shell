import { describe, expect, it } from 'vitest'

import { SIGNATURE_HEADER, signEventBody } from './events/receiver'
import type { ShellContractTarget } from './shell-contract-conformance'

export type InteropContractTarget = ShellContractTarget & {
  /** The platform's issuer (`OIDC_ISSUER`), which the app must name as its authorization server. */
  issuer: string
  /** The event secret the app's route verifies with (`RFLGD_EVENTS_SECRET` in the test environment). */
  eventsSecret: string
  /**
   * A platform token `verifyPlatformToken` in the app accepts (audience the
   * app's base URL, signed by the issuer the test environment stubs), for the
   * checks that need a signed-in caller. Its `org_slug` is the tenant the suite
   * builds a foreign reference against.
   */
  platformToken: () => Promise<string>
}

/** The `org_slug` of a JWT, without verifying it: the suite only needs a tenant that is not this one. */
function orgSlugOf(token: string): string {
  const payload = token.split('.')[1] ?? ''
  const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { org_slug?: unknown }
  return typeof claims.org_slug === 'string' ? claims.org_slug : ''
}

/**
 * The observable part of the reFlagged Interop Contract (docs/contract.md,
 * "Interop"): `/.well-known/oauth-protected-resource`, `/api/rflgd/events` and
 * `/api/rflgd/resolve` at their fixed paths. All three are required of an app on
 * 3.0; separate from `describeShellContract` so apps on 2.x stay green with the
 * suite they already run.
 */
export function describeInteropContract({ handle, origin, issuer, eventsSecret, platformToken }: InteropContractTarget): void {
  const base = origin.replace(/\/$/, '')
  const expectedIssuer = issuer.replace(/\/$/, '')

  const deliver = (headers: Record<string, string>) =>
    handle(
      new Request(`${base}/api/rflgd/events`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json', ...headers },
        body: '{}',
      }),
    )

  const resolve = (ref: string, token?: string) =>
    handle(
      new Request(`${base}/api/rflgd/resolve?ref=${encodeURIComponent(ref)}`, {
        redirect: 'manual',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
    )

  const expectJsonError = async (res: Response, status: number) => {
    expect(res.status).toBe(status)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
    const body = (await res.json()) as { error?: unknown }
    expect(typeof body.error).toBe('string')
  }

  describe('reFlagged Interop Contract', () => {
    it('GET /.well-known/oauth-protected-resource names this app and the platform', async () => {
      const res = await handle(new Request(`${base}/.well-known/oauth-protected-resource`, { redirect: 'manual' }))
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type') ?? '').toContain('application/json')
      // Cacheable: callers look the document up before every exchange.
      expect(res.headers.get('cache-control') ?? '').toMatch(/max-age=\d+/)
      const body = (await res.json()) as {
        resource?: unknown
        authorization_servers?: unknown
        scopes_supported?: unknown
        bearer_methods_supported?: unknown
      }
      expect(body.resource).toBe(base)
      expect(body.authorization_servers).toContain(expectedIssuer)
      expect(Array.isArray(body.scopes_supported)).toBe(true)
      for (const scope of body.scopes_supported as unknown[]) expect(typeof scope).toBe('string')
      expect(body.bearer_methods_supported).toContain('header')
    })

    it('POST /api/rflgd/events without a signature answers 401 JSON with an error', async () => {
      await expectJsonError(await deliver({}), 401)
    })

    it('POST /api/rflgd/events with a signed non-envelope answers 400 JSON with an error', async () => {
      await expectJsonError(await deliver({ [SIGNATURE_HEADER]: await signEventBody(eventsSecret, '{}') }), 400)
    })

    it('GET /api/rflgd/resolve without a token answers 401 JSON with the RFC 9728 challenge', async () => {
      const res = await resolve('rflgd://tenant/app/kind/1')
      await expectJsonError(res, 401)
      expect(res.headers.get('www-authenticate') ?? '').toMatch(/^Bearer .*resource_metadata="[^"]+"/)
    })

    it('GET /api/rflgd/resolve with a token answers 400 JSON for a reference to another tenant', async () => {
      const token = await platformToken()
      const own = orgSlugOf(token)
      const foreign = own === 'another-tenant' ? 'another-tenant-2' : 'another-tenant'
      await expectJsonError(await resolve(`rflgd://${foreign}/app/kind/1`, token), 400)
    })
  })
}
