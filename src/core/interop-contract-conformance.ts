import { describe, expect, it } from 'vitest'

import { SIGNATURE_HEADER, signEventBody } from './events/receiver'
import type { ShellContractTarget } from './shell-contract-conformance'

export type InteropContractTarget = ShellContractTarget & {
  /** The platform's issuer (`OIDC_ISSUER`), which the app must name as its authorization server. */
  issuer: string
  /**
   * The event secret the app's route verifies with (`RFLGD_EVENTS_SECRET`).
   * When given, the suite also checks that a signed body which is no envelope
   * answers 400.
   */
  eventsSecret?: string
}

/**
 * The observable part of the reFlagged Interop Contract (docs/contract.md,
 * "Interop") for a visitor without a token: `/.well-known/oauth-protected-resource`
 * and `/api/rflgd/events` at their fixed paths. Separate from
 * `describeShellContract` so apps on 2.x stay green with the suite they already run.
 */
export function describeInteropContract({ handle, origin, issuer, eventsSecret }: InteropContractTarget): void {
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

    it.skipIf(!eventsSecret)('POST /api/rflgd/events with a signed non-envelope answers 400 JSON with an error', async () => {
      await expectJsonError(await deliver({ [SIGNATURE_HEADER]: await signEventBody(eventsSecret!, '{}') }), 400)
    })
  })
}
