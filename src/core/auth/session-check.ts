import * as oauth from 'oauth4webapi'

import { type ClientCredentialsConfig, resolveClientCredentials } from './client-credentials'

/**
 * Asks the platform whether a session's grant still stands (RFC 7662 token
 * introspection of the refresh token, which never rotates it). It ends the
 * sessions whose back-channel logout this process missed or forgot.
 *
 * A read waits for the check when the last confirmation is older than the
 * interval, so a revoked session is refused by the read that finds out. Only a
 * confirmed `active: false` ends a session; without an answer it stays valid and the
 * check is repeated after a short pause.
 *
 * A rotation consumes the old refresh token, which then reads as inactive too.
 * So the state belongs to the sign-in, not to the token: the session stands as
 * long as one of its tokens does. `trackRotation` tells which token replaced one.
 */

/** A confirmed session is not asked about again for this long. */
export const SESSION_CHECK_INTERVAL_MS = 10 * 60_000

/** Pause after a check without an answer. */
export const SESSION_CHECK_RETRY_MS = 30_000

/** Pause before a negative answer is confirmed by a second request. */
export const SESSION_CHECK_CONFIRM_MS = 500

/** One request, discovery included, gives up after this long; a check makes two at most. */
export const SESSION_CHECK_TIMEOUT_MS = 2_000

/** Sessions and rotations remembered, each; the oldest goes first. Forgetting one only costs a check. */
export const MAX_CHECKED_SESSIONS = 5_000

type SessionState = {
  confirmedAt: number
  /** The token that was active at `confirmedAt`. */
  confirmedToken: string | null
  /** Tokens called inactive once, not confirmed yet. */
  doubtedTokens: Set<string>
  /** Tokens confirmed inactive or replaced; a consumed or revoked token never comes back. */
  inactiveTokens: Set<string>
  retryAt: number
}

type Platform = { server: oauth.AuthorizationServer | null; retryAt: number; failing: boolean }

type Registry = {
  sessions: Map<string, SessionState>
  running: Map<string, Promise<void>>
  platforms: Map<string, Platform>
  rotations: Map<string, Promise<string | null>>
}

const KEY = Symbol.for('rflgd.shell.session-checks')

function registry(): Registry {
  const holder = globalThis as { [KEY]?: Registry }
  return (holder[KEY] ??= { sessions: new Map(), running: new Map(), platforms: new Map(), rotations: new Map() })
}

/** Stores `value` as the newest entry and drops the oldest ones beyond the limit. */
function remember<T>(entries: Map<string, T>, key: string, value: T): void {
  entries.delete(key)
  entries.set(key, value)
  while (entries.size > MAX_CHECKED_SESSIONS) entries.delete(entries.keys().next().value as string)
}

/**
 * Notes a running refresh of `refreshToken`, so a check that finds the token
 * consumed waits for the outcome and goes on with the token that replaced it.
 */
export function trackRotation(refreshToken: string, refresh: Promise<{ refreshToken: string | null } | null>): void {
  const { rotations } = registry()
  const known = rotations.get(refreshToken) ?? null
  const successor = Promise.all([known, refresh]).then(
    ([before, refreshed]) =>
      refreshed?.refreshToken && refreshed.refreshToken !== refreshToken ? refreshed.refreshToken : before,
    () => known,
  )
  remember(rotations, refreshToken, successor)
  void successor.then((token) => {
    if (token === null && rotations.get(refreshToken) === successor) rotations.delete(refreshToken)
  })
}

/** `promise`, or a rejection once `signal` aborts. */
function until<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function platformOf(issuer: string): Platform {
  const { platforms } = registry()
  let platform = platforms.get(issuer)
  if (!platform) {
    platform = { server: null, retryAt: 0, failing: false }
    platforms.set(issuer, platform)
  }
  return platform
}

/** The issuer's metadata; kept only with an introspection endpoint, so an upgraded platform is noticed. */
async function discover(platform: Platform, issuer: string, signal: AbortSignal): Promise<oauth.AuthorizationServer> {
  if (platform.server) return platform.server
  const issuerUrl = new URL(issuer)
  const res = await oauth.discoveryRequest(issuerUrl, { algorithm: 'oidc', signal })
  const server = await oauth.processDiscoveryResponse(issuerUrl, res)
  if (!server.introspection_endpoint) throw new Error('the platform offers no token introspection')
  platform.server = server
  return server
}

/** Whether the platform calls the token active; null when it declines to answer for this token. */
async function introspect(
  platform: Platform,
  config: ClientCredentialsConfig,
  token: string,
  signal: AbortSignal,
): Promise<boolean | null> {
  const server = await discover(platform, config.issuer, signal)
  const client: oauth.Client = { client_id: config.clientId }
  const res = await oauth.introspectionRequest(server, client, oauth.ClientSecretBasic(config.clientSecret), token, {
    additionalParameters: { token_type_hint: 'refresh_token' },
    signal,
  })
  if (res.status >= 400 && res.status < 500 && res.status !== 429) {
    await res.body?.cancel()
    return null
  }
  return (await until(signal, oauth.processIntrospectionResponse(server, client, res))).active
}

type Answer = {
  /** The first token found active, null when all of them are inactive. */
  active: string | null
  inactive: Set<string>
  /** Those of `inactive` this process saw replaced by a rotation. */
  replaced: Set<string>
  /** Sent, not answered: a revocation while the answer is on its way counts from here. */
  sentAt: number
}

/** Asks about `tokens` and the ones that replaced them; null when the platform declines to answer. */
async function ask(platform: Platform, tokens: string[], config: ClientCredentialsConfig): Promise<Answer | null> {
  const signal = AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS)
  const answer: Answer = { active: null, inactive: new Set(), replaced: new Set(), sentAt: Date.now() }
  const queue = [...tokens]
  for (let token = queue.shift(); token !== undefined; token = queue.shift()) {
    if (answer.inactive.has(token)) continue
    const active = await introspect(platform, config, token, signal)
    if (active === null) return null
    platform.failing = false
    if (active) return { ...answer, active: token }
    answer.inactive.add(token)
    const successor = await until(signal, registry().rotations.get(token) ?? Promise.resolve(null))
    if (successor !== null) {
      answer.replaced.add(token)
      queue.push(successor)
    }
  }
  return answer
}

/**
 * Runs one check and records its outcome in `state`. Never throws.
 *
 * The platform replaces its session rows by deleting and creating them, so a
 * token can read as inactive for a moment. A negative answer therefore counts
 * only once a second request confirms it: after a short pause, or, when that
 * one gets no answer, with the next check.
 */
async function check(state: SessionState, tokens: string[], config: ClientCredentialsConfig): Promise<void> {
  const platform = platformOf(config.issuer)
  try {
    let answer = await ask(platform, tokens, config)
    if (answer?.active === null && [...answer.inactive].some((token) => !state.doubtedTokens.has(token))) {
      for (const token of answer.inactive) state.doubtedTokens.add(token)
      await new Promise((resolve) => setTimeout(resolve, SESSION_CHECK_CONFIRM_MS))
      answer = await ask(platform, tokens, config)
    }
    if (answer === null) {
      state.retryAt = Date.now() + SESSION_CHECK_RETRY_MS
      noteNoAnswer(platform, 'the platform refused the introspection request')
      return
    }
    if (answer.active !== null) {
      state.confirmedAt = answer.sentAt
      state.confirmedToken = answer.active
      state.doubtedTokens.clear()
    }
    for (const token of answer.active === null ? answer.inactive : answer.replaced) state.inactiveTokens.add(token)
  } catch (error) {
    state.retryAt = platform.retryAt = Date.now() + SESSION_CHECK_RETRY_MS
    noteNoAnswer(platform, error instanceof Error ? error.message : 'unknown error')
  }
}

/** Warns once per outage and has the next check discover the endpoint again. */
function noteNoAnswer(platform: Platform, reason: string): void {
  platform.server = null
  if (!platform.failing) console.warn(`session check without an answer, sessions stay valid: ${reason}`)
  platform.failing = true
}

export type CheckedSession = {
  sub: string
  sid?: string | null
  signedInAt?: number | null
  refreshToken?: string | null
}

/**
 * What tells this sign-in from every other one: provider session and sign-in
 * time, or the token itself when either is unknown. Never the person alone, who
 * can have several sessions, one of them an impersonation.
 */
function signInOf({ sub, sid, signedInAt }: CheckedSession, refreshToken: string): unknown[] {
  return sid && typeof signedInAt === 'number' ? [sub, sid, signedInAt] : [sub, null, refreshToken]
}

/**
 * True when the platform no longer honours this session's grant. Asks at most
 * once per session and `SESSION_CHECK_INTERVAL_MS`; concurrent reads share the
 * request. False without a refresh token, without provider configuration and
 * whenever the platform gives no answer. Never throws.
 *
 * `client` defaults to the `OIDC_*` environment. `verifySessionCookie` calls
 * this; a custom `ShellSessionStore` calls it in `load` after `isSessionRevoked`.
 */
export async function isSessionInactive(
  session: CheckedSession,
  client: { issuer?: string; clientId?: string; clientSecret?: string } = {},
): Promise<boolean> {
  const token = session.refreshToken
  const config = resolveClientCredentials(client)
  if (!token || !config) return false

  const { sessions, running } = registry()
  const key = JSON.stringify([config.issuer, config.clientId, ...signInOf(session, token)])
  for (;;) {
    const current = running.get(key)
    if (current) {
      await current
      continue
    }
    const state = sessions.get(key) ?? {
      confirmedAt: -Infinity,
      confirmedToken: null,
      doubtedTokens: new Set<string>(),
      inactiveTokens: new Set<string>(),
      retryAt: 0,
    }
    const now = Date.now()
    if (now - state.confirmedAt < SESSION_CHECK_INTERVAL_MS) return false
    const candidates = [token, state.confirmedToken].filter(
      (candidate): candidate is string => candidate !== null && !state.inactiveTokens.has(candidate),
    )
    if (candidates.length === 0) return true
    if (now < state.retryAt || now < platformOf(config.issuer).retryAt) return false
    const run = check(state, candidates, config).finally(() => {
      remember(sessions, key, state)
      running.delete(key)
    })
    running.set(key, run)
    await run
  }
}

/** Forgets every check and rotation. For tests. */
export function clearSessionChecks(): void {
  const { sessions, running, platforms, rotations } = registry()
  for (const entries of [sessions, running, platforms, rotations]) entries.clear()
}
