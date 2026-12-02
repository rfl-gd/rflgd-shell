import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet, type JWTPayload, type JWTVerifyOptions } from 'jose'
import * as oauth from 'oauth4webapi'

/** A key set is fetched again for an unknown `kid` at most this often (key rotation). */
export const JWKS_REFETCH_MS = 60_000

/** Discovery and key set requests give up after this long, so a hung issuer cannot pile up requests. */
export const ISSUER_TIMEOUT_MS = 5_000

export type IssuerKeys = {
  /** The issuer as its discovery document states it (what `iss` must equal). */
  issuer: string
  jwksUri: string
  keys: ReturnType<typeof createLocalJWKSet>
  fetchedAt: number
  refetching: Promise<void> | null
}

const ISSUER_KEYS = Symbol.for('rflgd.shell.issuer-keys')

/**
 * Fetched with `fetch`, like the discovery, rather than jose's own HTTP client:
 * jose 5's `createRemoteJWKSet` goes through `node:https`, which a test cannot
 * stub and which knows nothing of the issuer's discovery document.
 */
async function fetchKeys(jwksUri: string): Promise<ReturnType<typeof createLocalJWKSet>> {
  const res = await fetch(jwksUri, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`jwks answered ${res.status}`)
  return createLocalJWKSet((await res.json()) as JSONWebKeySet)
}

/**
 * The issuer's metadata and key set, discovered once per process and issuer
 * and shared by every verifier in the shell (back-channel logout, platform
 * tokens). A failed discovery is not cached: the next call tries again.
 */
export async function issuerKeys(issuer: string): Promise<IssuerKeys> {
  const holder = globalThis as { [ISSUER_KEYS]?: Map<string, Promise<IssuerKeys>> }
  const cache = (holder[ISSUER_KEYS] ??= new Map())
  let pending = cache.get(issuer)
  if (!pending) {
    const issuerUrl = new URL(issuer)
    pending = oauth
      .discoveryRequest(issuerUrl, { algorithm: 'oidc', signal: AbortSignal.timeout(ISSUER_TIMEOUT_MS) })
      .then((res) => oauth.processDiscoveryResponse(issuerUrl, res))
      .then(async (as) => {
        if (!as.jwks_uri) throw new Error('issuer publishes no jwks_uri')
        return {
          issuer: as.issuer,
          jwksUri: as.jwks_uri,
          keys: await fetchKeys(as.jwks_uri),
          fetchedAt: Date.now(),
          refetching: null,
        }
      })
    pending.catch(() => cache.delete(issuer))
    cache.set(issuer, pending)
  }
  return pending
}

/**
 * Fetches the key set again after a rotation: at most once a minute, one
 * request for everyone who waits on it, and a failure counts as an attempt so
 * unknown `kid`s cannot drive requests to the issuer.
 */
async function refetchKeys(verifier: IssuerKeys): Promise<void> {
  if (!verifier.refetching) {
    if (Date.now() - verifier.fetchedAt < JWKS_REFETCH_MS) return
    verifier.fetchedAt = Date.now()
    verifier.refetching = fetchKeys(verifier.jwksUri)
      .then((keys) => {
        verifier.keys = keys
      })
      .finally(() => {
        verifier.refetching = null
      })
  }
  await verifier.refetching
}

/**
 * Verifies `token` against the issuer's keys with `issuer` pinned to the
 * discovered one; an unknown `kid` triggers one key refetch and a second try.
 * Throws jose's errors for anything that does not verify.
 */
export async function verifyWithIssuerKeys(
  token: string,
  verifier: IssuerKeys,
  options: Omit<JWTVerifyOptions, 'issuer'>,
): Promise<JWTPayload> {
  const verifyOptions = { ...options, issuer: verifier.issuer }
  try {
    return (await jwtVerify(token, verifier.keys, verifyOptions)).payload
  } catch (error) {
    if (!(error instanceof errors.JWKSNoMatchingKey)) throw error
    // The platform may have rotated its keys.
    await refetchKeys(verifier)
    return (await jwtVerify(token, verifier.keys, verifyOptions)).payload
  }
}
