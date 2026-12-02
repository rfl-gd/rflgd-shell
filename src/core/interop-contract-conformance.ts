import { describe, expect, it } from 'vitest'

import { SIGNATURE_HEADER, signEventBody } from './events/receiver'
import type { ShellContractTarget } from './shell-contract-conformance'

export type InteropContractTarget = ShellContractTarget & {
  /** The platform's issuer (`OIDC_ISSUER`), which the app must name as its authorization server. */
  issuer: string
  /** The event secret the app's route verifies with (`RFLGD_EVENTS_SECRET` in the test environment). */
  eventsSecret: string
  /** The app's key as booked (`NEXT_PUBLIC_RFLGD_APP_KEY`), which its resolve route accepts references to. */
  appKey: string
  /**
   * A reference the app resolves for the token's person (its kind and decoded
   * id); when given, the suite expects 200 with title and an http(s) url. An
   * app that keeps no entities of its own leaves it out.
   */
  resolvable?: { kind: string; id: string }
  /**
   * A platform token `verifyPlatformToken` in the app accepts (audience the
   * app's base URL, signed by the issuer the test environment stubs), for the
   * checks that need a signed-in caller. Its `org_slug` is the tenant the suite
   * builds a foreign reference against.
   */
  platformToken: () => Promise<string>
}

/**
 * The `org_slug` of the token `platformToken()` returned, without verifying
 * it: the suite builds its own and a foreign tenant from it. Throws a plain
 * message when the token is no JWT or carries no `org_slug`, so a wrong
 * fixture fails by its cause and not by a surprising status.
 */
export function platformTokenTenant(token: string): string {
  const shape = 'platformToken() must return a signed JWT (three segments) with an org_slug claim'
  const parts = typeof token === 'string' ? token.split('.') : []
  if (parts.length !== 3) throw new Error(`${shape}; got ${parts.length} segment(s)`)
  let claims: { org_slug?: unknown }
  try {
    claims = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as { org_slug?: unknown }
  } catch {
    throw new Error(`${shape}; the payload is no base64url JSON`)
  }
  if (typeof claims.org_slug !== 'string' || !claims.org_slug) throw new Error(`${shape}; org_slug is missing`)
  return claims.org_slug
}

/**
 * The observable part of the reFlagged Interop Contract (docs/contract.md,
 * "Interop"): `/.well-known/oauth-protected-resource`, `/api/rflgd/events` and
 * `/api/rflgd/resolve` at their fixed paths. All three are required of an app on
 * 3.0; separate from `describeShellContract` so apps on 2.x stay green with the
 * suite they already run.
 */
export function describeInteropContract({ handle, origin, issuer, eventsSecret, appKey, resolvable, platformToken }: InteropContractTarget): void {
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
      const own = platformTokenTenant(token)
      const foreign = own === 'another-tenant' ? 'another-tenant-2' : 'another-tenant'
      await expectJsonError(await resolve(`rflgd://${foreign}/${appKey}/kind/1`, token), 400)
    })

    it('GET /api/rflgd/resolve with a token answers 400 JSON for a reference to another app of this tenant', async () => {
      const token = await platformToken()
      await expectJsonError(await resolve(`rflgd://${platformTokenTenant(token)}/not-${appKey}/kind/1`, token), 400)
    })

    it('GET /api/rflgd/resolve with a token answers 404 JSON for a kind this app does not resolve', async () => {
      const token = await platformToken()
      await expectJsonError(await resolve(`rflgd://${platformTokenTenant(token)}/${appKey}/no-such-kind-for-the-suite/1`, token), 404)
    })

    it.skipIf(!resolvable)('GET /api/rflgd/resolve with a token answers 200 JSON for a reference the app resolves', async () => {
      const token = await platformToken()
      const { kind, id } = resolvable!
      const ref = `rflgd://${platformTokenTenant(token)}/${appKey}/${kind}/${encodeURIComponent(id)}`
      const res = await resolve(ref, token)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type') ?? '').toContain('application/json')
      const body = (await res.json()) as { ref?: unknown; kind?: unknown; title?: unknown; url?: unknown }
      expect(body.ref).toBe(ref)
      expect(body.kind).toBe(kind)
      expect(typeof body.title).toBe('string')
      expect(String(body.url)).toMatch(/^https?:\/\//)
    })
  })
}
