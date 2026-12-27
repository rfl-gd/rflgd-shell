# reFlagged Shell Contract

Every app that hosts the shell components (`BrandSwitcher`, `NotificationBell`,
`TenantTheme`, `ImpersonationCapsule`) fulfils this contract. The components
then work with fixed URLs and no configuration. The shell's design always wins:
apps place the components, they do not restyle or re-implement them.

The Next route files from `@reflagged/shell/next` (or the `./api/*` entries)
fulfil the HTTP part as they are. Other servers wire the handlers from
`@reflagged/shell/core` to the same paths.

## Routes

All paths are on the app's own origin. From 3.0.0 the contract names these
routes; the Next route files in the table fulfil each one as they are:

| Route | Required of | Since | Next route file (`@reflagged/shell/api/…`) |
|-------|-------------|-------|---------------------------------------------|
| `GET /api/shell-info` | every app | 1.x | `shell-info` |
| `GET /api/oidc/signin` | every app | 1.x | `oidc-signin` |
| `GET /api/oidc/callback` (the registered `redirect_uri`) | every app | 1.x | `oidc-callback` |
| `GET /api/oidc/signout` (`POST` too) | every app | 1.x | `oidc-signout` |
| `POST /api/oidc/backchannel-logout` | every app | 2.2 | `oidc-backchannel-logout` |
| `GET /.well-known/oauth-protected-resource` | every app that takes part in interop | 3.0.0-alpha.1 | `oauth-protected-resource` |
| `POST /api/rflgd/events` | every app that takes part in interop | 3.0.0-alpha.2 | `rflgd-events` |
| `GET /api/rflgd/resolve` | every app that takes part in interop | 3.0.0 | `rflgd-resolve` |

Middleware and auth gates leave `/api/oidc/*`, `/.well-known/*` and
`/api/rflgd/*` alone. `describeShellContract` checks the first group,
`describeInteropContract` the second (see "Checking an app"); the module
check of the platform runs the interop suite for every revision that declares
`tools`, `events` or `keys` (rflgd-base package 3.2). An app that takes no part
in interop adds none of the three interop routes and runs as before.

### `GET /api/shell-info`

What the components render: user, workspace, bookings, catalog, branding.

| Case | Status | Body |
|------|--------|------|
| Session valid | 200 | The platform's shell info JSON (`/api/shell/me`), passed through unchanged |
| No session, or an unreadable one | 401 | `{"error":"no-session"}` |
| Session without access token | 401 | `{"error":"no-access-token"}` |
| Platform refused the session even after a token refresh | 401 | `{"error":"session-ended"}`; the session is ended |
| Platform answered another error | the platform's status | `{"error":"upstream-failed","status":<n>}` |
| Platform unreachable, or its answer unreadable (since 3.4) | 502 | `{"error":"upstream-failed","status":502}` |
| Shell not configured (Next route only) | 503 | `{"error":"oidc-not-configured"}` |

The handler refreshes the access token when it is about to expire or the
platform rejects it, and saves the refreshed session on the response, error
responses included (since 3.4); only `session-ended` ends the session instead.

`BrandSwitcher` reloads the page when it gets 401 or 403 with
`{"error":"session-ended"}`, so the app signs in afresh. Any other 401 or 403
shows a sign-in link (`/api/oidc/signin`) instead of the apps.

Shell info fields the components read: `user` (`email`, `name`, `role`),
`org` (`id`, `slug`, `name`, `logoUrl`, `logoDarkUrl`, `logoMarkUrl`,
`themeCssUrl`), `orgs`, `bookings`, `catalog`, `catalogUrl`, `baseUrl`,
`impersonation`, `unreadNotifications`. Older platforms omit some; the
components fall back.

When the booking names its tenant (`RFLGD_TENANT_SLUG`), the handler adds
`instance` beside the platform's fields: `tenantSlug`, `themeCssUrl` (the
instance tenant's palette, whatever organisation the person has active) and
`faviconUrl` (the active organisation's logo mark when it belongs to the
instance tenant, else null). The components prefer `instance` over `org` for
palette and favicon.

### `GET /api/oidc/signin?callbackUrl=<path>`

Starts the SSO flow directly: a 307 to the identity provider's authorization
endpoint (PKCE, state and nonce in a short-lived `rflgd-oidc-state` cookie). No
intermediate page of the app's own.

- `callbackUrl` is restricted to a path on the app's own origin. Absolute URLs,
  `//host`, `/\host` and anything else fall back to `/admin`. The callback
  route checks the stored value again before redirecting there.
- A session the platform revoked is ended and redirected to the platform's
  `/apps?error=no-access` instead.
- Not configured (Next route only): 500 `{"error":"oidc-not-configured"}`.

The callback lives at `/api/oidc/callback` and is the `redirect_uri` registered
with the provider.

### `GET /api/oidc/signout`

Ends the local session and the platform session: a 307 to the provider's
single-logout (`<issuer origin>/api/sso/signout`) with
`post_logout_redirect_uri` set to the app's signed-out page. The Next route
also answers `POST`, and without provider configuration clears the session
cookie and redirects straight to the signed-out page.

The signed-out page is `/login?signed-out=1` unless `RFLGD_SIGNED_OUT_PATH`
names another path. An app may refuse a cross-site `GET` (sign-out CSRF, e.g.
by `Sec-Fetch-Site`); a same-origin click from the switcher must work. The
page must exist, and the app clears its own client state
there (local storage, caches, in-memory stores), because the shell cannot know
it.

### `POST /api/oidc/backchannel-logout`

The platform ends sessions of this app (OpenID Connect Back-Channel Logout 1.0):
when "Einloggen als" starts or ends, on logout at the platform, when a booking
ends or a person loses access. Form body `logout_token=<JWT>`.

| Case | Status | Body |
|------|--------|------|
| Valid logout token | 200 | empty, `Cache-Control: no-store` |
| Missing or invalid token | 400 | `{"error":"invalid_request"}` |
| Issuer cannot be discovered | 503 | `{"error":"temporarily_unavailable"}` |
| Any method but `POST` | 405 | `{"error":"method_not_allowed"}` |
| Shell not configured (Next route only) | 503 | `{"error":"oidc-not-configured"}` |

Validation (§2.6): signature against the issuer's JWKS (from discovery, fetched
again for an unknown key at most once a minute; 5 s timeout), header
`typ: logout+jwt`, `iss` = issuer, `aud` contains the app's client id, `iat`,
`exp` and `jti` present, `iat` within ±300 s, `events` holds
`http://schemas.openid.net/event/backchannel-logout`, `sid` or `sub` present,
no `nonce`. Bodies over 64 KiB are refused.

A token with `sid` ends the sessions of that provider session; one with only
`sub` ends every session of that person. The logout is dated by the token
(end of its `iat` second), not by its arrival: only sessions signed in at or
before then end, so a sign-in after the platform issued the logout survives a
late push or a replayed token, even with the same `sid`. The session therefore
keeps the ID token's `sid` and its `iat` as `signedInAt` (milliseconds) across
refreshes; both times are on the platform's clock. A session minted before 2.2 has no `sid`; it ends with any
logout of its person and signs in afresh. A cookie without `signedInAt` (an
app that signs its own session cookie) is dated by the cookie's own `iat`;
such apps should still store the ID token's `sid` and `iat` like the shell's
callback does.

Every session read honours these logouts: `verifySessionCookie` (and with it the
cookie store and the Payload strategy) returns null for an ended session; a
custom `ShellSessionStore` calls `isSessionRevoked(session)` in `load`. The
record lives in the process's memory and is not shared between instances. A
logout that a restart, another instance or a missed push left unrecorded is
found by the session check below.

The route must be reachable without a session: middleware and auth gates leave
`/api/oidc/*` alone. The app declares the path in its `rflgd.json` as
`"oidcBackchannelLogoutPath": "/api/oidc/backchannel-logout"`; the platform
registers it with the app's OIDC client when the app is provisioned or updated.

### Session check (since 3.4)

**Guarantee.** A session whose grant the platform revoked is refused within 15
minutes, on every kind of session read (pages, REST calls with the session
cookie, `payload.auth`), also after a restart of the app, after a missed push
and on every instance. It holds while the platform answers and offers token
introspection, for sessions with a refresh token.

**How.** `verifySessionCookie`, and with it the cookie store and the Payload
strategy, asks the platform's `introspection_endpoint` (RFC 7662, from the
discovery document) about the session's refresh token, authenticated as the
app's OIDC client. Introspection neither spends nor rotates the token. Each
process asks at most once per session and 10 minutes; concurrent reads share
the request.

**A read waits for the check** when the process has no confirmation younger than
10 minutes. A positive answer takes one request of at most 2 seconds. A negative
one is confirmed first, so that read waits 0.5 seconds and a second request
longer, 4.5 seconds at the very most. All other reads answer from memory. This is
why 15 minutes hold: no read is served on a confirmation older than 10 minutes,
counted from when the check was sent. The read that gets the confirmed negative
answer is already refused, as are all later ones, however long the session was
idle. Reads that arrive meanwhile wait for the same check.

| The platform answers | Session |
|----------------------|---------|
| `active: true` | valid, next check after 10 minutes |
| `active: false` twice | refused |
| `active: false`, then `active: true` | valid, next check after 10 minutes |
| `active: false`, then no answer | stays valid, next check after 30 seconds; one more `active: false` refuses it |
| Timeout, network error, any 4xx or 5xx, invalid JSON, no `introspection_endpoint` (older platform) | stays valid, next check after 30 seconds |

`active: false` means that the grant was revoked, that the provider session
behind the sign-in has ended (a logout at the platform, for example), that the
account is locked, or that the refresh token expired. The platform does not say
which. It replaces a provider session by deleting and creating it, so a token can
read as inactive for a moment; that is what the second request rules out.

During an outage nobody is signed out, and the guarantee is suspended until the
platform answers again. Timeouts, network errors, 429 and 5xx pause the checks
of all sessions for those 30 seconds, so one read at a time feels the outage. The process logs
one warning when checks stop getting answers. A client the platform no longer
accepts (401 `invalid_client`) is no answer about the session either.

An expired refresh token ends the session too. The session cookie lives for 30
days, so a session that never refreshes its tokens (REST only) can end earlier
than before, when its refresh token or grant expires (14 days on the platform
today). Signing in again is silent while the platform session lasts.

**Token rotation.** A refresh may replace the refresh token. The old one is then
consumed and reads as `active: false`, although nobody signed out. The check
therefore judges the sign-in, not the single token:

- The process that refreshed knows which token replaced the old one and checks
  that one. A check that overlaps the refresh waits for its result.
- A confirmation counts for the sign-in (`sub`, `sid` and `signedInAt` together),
  so within those 10 minutes the previous cookie is accepted as well. Later it stays
  accepted as long as the newest token this process has seen is active.
- A session without `sid` or `signedInAt` cannot be told from another sign-in of
  the same person. Its confirmation counts for its own refresh token only.
- A process that knows neither (another instance, or after a restart) cannot tell
  a consumed token from a revoked one. It refuses the request that still carries
  the previous cookie, and only that: the session cookie is not deleted, and the
  renewed cookie is accepted at once.

**What an app provides.** Nothing when it uses the shell's cookie store, the
Payload strategy or `verifySessionCookie`. In addition:

- A custom `ShellSessionStore` awaits `isSessionInactive(session)` in `load`,
  after `isSessionRevoked(session)`. It keeps the `sid` and `signedInAt` the
  shell's callback passes to `save`, and refreshes with `refreshAccessToken`, so
  the check can follow a rotation.
- Code that calls `sessions.refresh` or `refreshAccessToken` saves the result
  (`sessions.save`) on its response. A refreshed session that is thrown away
  leaves a consumed token in the cookie, and the session ends with the next
  check after a restart or on another instance.
- Sessions without a refresh token are not checked. They depend on the recorded
  logouts and on `shell-info`, as before 3.4.

## Interop (since 3.0.0-alpha.1)

How apps on the platform call each other in the name of the signed-in person
(Interop contract, V0 identity; the platform side is described in
rflgd-base `docs/INTEGRATION.md`, section "Interop"). The platform is the only
token issuer: the calling app exchanges the person's platform access token for
a short-lived JWT bound to the target app, and the target checks it locally.

**What is required.** From 3.0.0 all three interop routes
(`/.well-known/oauth-protected-resource`, `/api/rflgd/events`,
`/api/rflgd/resolve`) are required of every app that takes part in interop:
the module check runs `describeInteropContract` against the app, and without
a green suite the platform grants no `tools`, `events` or `keys` block in the
manifest (design 8). An app that takes no part in interop, on 2.x or on 3.0,
is unaffected: it adds none of the routes and runs as before.

### `GET /.well-known/oauth-protected-resource`

One of the three required interop routes (see "What is required"); RFC 9728. A
caller that follows `authorization_servers` (Botspawn's platform MCP) learns
where to exchange.

| Case | Status | Body |
|------|--------|------|
| `GET` or `HEAD` | 200 | `{"resource":"<app base URL>","authorization_servers":["<OIDC_ISSUER>"],"scopes_supported":[…],"bearer_methods_supported":["header"]}`, `Cache-Control: public, max-age=3600` |
| Any other method | 405 | `{"error":"method_not_allowed"}` |
| Shell not configured (Next route only) | 503 | `{"error":"oidc-not-configured"}` |

`resource` is the app's base URL without a trailing slash, taken from
`RFLGD_SERVER_URL`, else `NEXT_PUBLIC_SERVER_URL` (`loadOidcEnv().baseUrl`), the
same value `verifyPlatformToken` must get as `audience`; `scopes_supported`
comes from `RFLGD_INTEROP_SCOPES` (space-separated, `read` by default) and
names the coarse scopes the app's tools understand (`tools.mcp.scopes` in the
manifest, from V1). The route must be reachable without a session: middleware
and auth gates leave `/.well-known/*` alone.

```ts
// app/.well-known/oauth-protected-resource/route.ts
export { GET, dynamic, runtime } from '@reflagged/shell/api/oauth-protected-resource'
```

Next 15.5 serves the dot folder as a route without a rewrite. TypeScript
leaves dot directories out of wildcard `include` patterns (microsoft/TypeScript#49555), so
an app on Next before 15.5 adds `"app/.well-known/**/*"` to `include` in its
`tsconfig.json`; otherwise a handler written in that file is not typechecked.

### Accepting platform tokens (`verifyPlatformToken`)

A route another app calls (an MCP server, an API) reads the bearer token with
`verifyPlatformToken(req, { audience })` from `@reflagged/shell/interop`.
`audience` is this app's base URL, or a list of it and the URLs callers address
directly (its MCP URL): `resource` may be any absolute URL whose origin is a
booked app's base URL, and `aud` is that URL normalised (path kept; no query,
fragment or trailing slash). The
check is local: signature against the platform's JWKS (from the issuer's
discovery document, fetched again for an unknown `kid` at most once a minute,
shared with the back-channel logout), `iss` = `OIDC_ISSUER`, `aud` = audience,
`exp`, and the claims `sub`, `azp`, `org_slug` present; `requiredScope` lists
scopes the token's `scope` must contain. No call to the platform per request.

| Case | Result |
|------|--------|
| Token valid | `PlatformPrincipal`: `sub`, `orgSlug` (the tenant), `orgRole`, `scope` (the requested scopes, or null without a `scope` claim), `azp` (the calling app's client id), `app` (its module key, `rflgd_app`), `email`, `name`, `actor` (`{ sub }` of an impersonating admin, from `act`; absent otherwise), `claims` |
| No bearer token | 401, `WWW-Authenticate: Bearer resource_metadata="<app>/.well-known/oauth-protected-resource"` |
| Signature, `iss`, `aud`, `exp` or a required claim fails | 401, same header plus `error="invalid_token"`, body `{"error":"invalid_token"}` |
| A required scope is missing | 403, header with `error="insufficient_scope"`, body `{"error":"insufficient_scope"}` |

In V0 the platform passes the requested `scope` through unchanged; a token
without the claim stands for the set the app declared, so `requiredScope` is
enforced only when the claim is present and the app applies its own scope logic
otherwise (`scope === null`).

The failure cases come back as a finished `Response`; the route returns it as it
is. The challenge names the metadata document on the origin of the first audience. The app then acts as the person in `sub` with that person's rights: the
token's scope narrows, it never widens. With `actor` present the app logs both.

```ts
import { verifyPlatformToken } from '@reflagged/shell/interop'
import { protectedResourceContext } from '@reflagged/shell/next'

export async function POST(req: Request) {
  // The same base URL the metadata route publishes as `resource`.
  const { resource } = protectedResourceContext()!
  const auth = await verifyPlatformToken(req, { audience: [resource, `${resource}/api/mcp`], requiredScope: ['read'] })
  if (auth instanceof Response) return auth
  // auth.sub, auth.orgSlug, auth.scope, auth.actor?.sub
}
```

Hosts outside Next take `audience` from `loadOidcEnv().baseUrl` (`./core`),
which is what `protectedResourceContext()` reads.

### Calling another app (`exchangeToken`, `fetchAsPerson`)

`exchangeToken(session, resourceUrl)` trades the session's platform access
token for a JWT addressed to the app at `resourceUrl` (RFC 8693 token exchange
at `<OIDC_ISSUER>/token`, `resource` per RFC 8707: an absolute URL on a
booked app, path allowed, without query, fragment or trailing slash; client authentication with the module's own OIDC
client from `OIDC_CLIENT_ID`/`OIDC_CLIENT_SECRET`). The token lives five
minutes and is cached in the process per person and resource until 30 s before
it expires. `fetchAsPerson(session, resourceUrl, input, init)` sends it as
`Authorization: Bearer` and, when the target answers 401, exchanges once more
and retries once.

The session is the `ShellSession` from `sessions.load(req)`; the helper reads
`sub` and `accessToken`. It does not refresh the session: an expired access
token is refused by the platform as `invalid_grant`, and the caller refreshes
with `sessions.refresh` and saves with `sessions.save`, as `shellInfo` does.
Platform refusals arrive as `TokenRequestError` with `status` and `code`
(`invalid_grant`, `invalid_target` when the person has no access to the target
in this tenant, `invalid_scope`, `not_configured` without a module client); a
platform that cannot be reached or does not answer within the deadline
(`requestTimeoutMs`, 5 s) is `status` 0 with code `network`.
`createTokenExchange(options)` builds an instance with explicit client,
`fetch` or timeout.

### Events (`/api/rflgd/events`, `createEventPublisher`, since 3.0.0-alpha.2)

Apps tell each other what happened through the platform's event channel
(Interop contract, V2; the platform side is in rflgd-base `docs/INTEGRATION.md`,
section "Interop: Ereignisse"). An event is a CloudEvents 1.0 envelope in JSON:

| Attribute | Value |
|-----------|-------|
| `specversion` | `"1.0"` |
| `id` | UUID; receivers deduplicate on it |
| `source` | the publishing app's key |
| `type` | `rflgd.<app-key>.<entity>.<verb>`, lower case (`rflgd.demo.ping.sent`) |
| `time` | RFC 3339 |
| `subject` | optional, a reference `rflgd://<tenant>/<app-key>/<kind>/<id>` |
| `datacontenttype` | `"application/json"` |
| `data` | a small object: ids, keys, state. No payloads, texts or amounts |
| `rflgdtenant` | the tenant's slug. The platform sets it from the booking and overwrites whatever a publisher sends |

#### Receiving: `POST /api/rflgd/events`

One of the three required interop routes (see "What is required"); without a
subscription (`events.subscribe` in the manifest, or a dynamic one) the
platform simply never calls it. The platform delivers one event per
request, at least once, and signs it with the booking's event secret, which it
injects as `RFLGD_EVENTS_SECRET`:

```
X-Rflgd-Signature: t=<unix seconds>,v1=<hex hmac-sha256(secret, "<t>.<body>")>
X-Rflgd-Delivery: <delivery id>
```

| Case | Status | Body |
|------|--------|------|
| Signature valid, envelope valid, handlers ran | 200 | `{"status":"delivered"}` |
| An `id` this process has already delivered | 200 | `{"status":"duplicate"}` |
| No handler registered for the type | 200 | `{"status":"ignored"}` |
| A handler threw `EndSubscription` | 410 | `{"error":"subscription_ended"}` — the platform ends the subscription |
| A handler threw anything else | 500 | `{"error":"handler_failed"}` — the platform retries |
| Header missing or malformed, `t` more than 300 s from now, HMAC wrong | 401 | `{"error":"invalid_signature"}` |
| Body over 64 KiB, checked before any signature work | 413 | `{"error":"payload_too_large"}` |
| Body not JSON or not an envelope | 400 | `{"error":"invalid_event"}` |
| Any other method | 405 | `{"error":"method_not_allowed"}` from `receiveEvent`; the Next route exports only `POST`, so Next itself answers `GET`/`HEAD` with an empty 405 and `OPTIONS` with 204 and `Allow` |
| `RFLGD_EVENTS_SECRET` not set (Next route only) | 503 | `{"error":"events-not-configured"}` |

The signature is checked before the body is parsed, in constant time (hex in
either case), and several `v1=` parts are accepted (secret rotation). Handlers
run in order, `'*'` first, then the type's; the `id` is remembered only after
all of them succeeded, so a retry after a 500 reaches them again, and a repeat
that arrives while they still run waits for the same run instead of starting
another. Deduplication is per process, in memory, for 24 hours and at most
10 000 ids (the oldest go first): **an app with several instances deduplicates
on `id` itself** (a unique index on the event id, for instance). Nothing of the
body or the secret is logged; a failed handler logs type, id, delivery id and
the error message. The route must be reachable without a session: middleware
and auth gates leave `/api/rflgd/*` alone.

```ts
// app/api/rflgd/events/route.ts
import { onEvent, EndSubscription } from '@reflagged/shell/events'

onEvent('rflgd.demo.ping.sent', async (event, { deliveryId }) => {
  await pings.record(event.data?.pingId, event.rflgdtenant)
})

export { POST, dynamic, runtime } from '@reflagged/shell/api/rflgd-events'
```

Handlers may be registered from any module of the process (`onEvent` keeps
them on `globalThis`, like the shell's other registries); the route file is the
place that is loaded for sure. Outside Next, `receiveEvent(req, { secret })`
from `./core` is the same handler over `Request`/`Response`.

#### Publishing and catching up: `createEventPublisher`

```ts
import { createEventPublisher } from '@reflagged/shell/events'

const events = createEventPublisher({ source: 'demo' }) // OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET
await events.publish({ type: 'rflgd.demo.ping.sent', subject: 'rflgd://acme/demo/ping/1', data: { pingId: '1' } })
const { events: missed, next } = await events.fetchEvents({ since: lastId, types: ['rflgd.demo.ping.sent'], limit: 100 })
```

`publish` sends one event or an array of at most 100 (`EventError`
`too_many_events` before any request otherwise) as `POST
<platform>/api/platform/events` with a client-credentials token of scope
`events:publish`, and returns the platform's `{ accepted: [ids] }` (202). An
input without `id` becomes an envelope first (`build`, or `buildEvent` from the
same entry); `source` is the app's key, `NEXT_PUBLIC_RFLGD_APP_KEY` when not
given. The platform's 400 (schema) and 403 (scope) arrive as `EventError` with
`status` and `code` (`invalid_event`, `insufficient_scope`, or the code the
platform names). A finished envelope is checked locally
first and refused as `invalid_event` without a request. `fetchEvents({ since,
types, limit })` reads `GET <platform>/api/platform/events` with scope
`events:subscribe` and returns `{ events, next? }`; `since` is an event id or
an RFC 3339 time. Tokens are cached per scope until shortly before they
expire; a 401 from the platform drops the token and retries once; a request
that takes longer than `requestTimeoutMs` (5 s) fails with `EventError`
status 0, code `network`.

### Refs (`/api/rflgd/resolve`, `parseRef`, `resolveRef`, since 3.0.0)

A reference names an entity of one app in one tenant:
`rflgd://<tenant-slug>/<app-key>/<kind>/<id>`. Tenant and app are slugs as in
the manifest (`[a-z0-9-]`), `kind` is `[a-z0-9_-]`, `id` is URL-encoded (no
`/`, `?`, `#`, whitespace or control characters, raw or encoded), exactly four
segments, no trailing slash. `parseRef`, `buildRef` and `isCanonicalKind` live
in `@reflagged/shell/refs` (and `./core`); `parseRef` throws `RefError`
`invalid_ref` for anything else. `parseRef` accepts every encoding of an id
(`%31` and `1` are the same id), `buildRef` writes the canonical one
(`encodeURIComponent`), and the resolve route answers with the canonical `ref`.
The contract reserves the canonical key kinds `customer`, `person` and
`project` (`CANONICAL_KINDS`): an app that keeps one declares `keys.provides`
in its manifest (from 3.2) and answers `resolve` for those kinds. Events carry
a reference in `subject`.

#### Resolving: `GET /api/rflgd/resolve?ref=<ref>`

One of the three required interop routes (see "What is required"). An app
without entities of its own registers no handler and answers 404. The caller
sends a platform token exchanged for
this app's base URL; the route checks it with `verifyPlatformToken` (audience
the base URL), then the reference, then asks the handler registered for its
`kind`:

```ts
// app/api/rflgd/resolve/route.ts
import { onResolve } from '@reflagged/shell/refs'
onResolve('customer', async (id, { principal }) => {
  const customer = await customers.findVisibleTo(principal.sub, id) // the person's rights, not the app's
  return customer && { title: customer.name, url: `${baseUrl}/customers/${id}`, summary: customer.city, updatedAt: customer.updatedAt }
})
export { GET, dynamic, runtime } from '@reflagged/shell/api/rflgd-resolve'
```

| Case | Status | Body |
|------|--------|------|
| Handler found the entity for this person | 200 | `{"ref":"<normalised ref>","kind":"<kind>","title":"…","url":"<absolute>","summary"?:"…","updatedAt"?:"<RFC 3339>"}` |
| No bearer token | 401 | `{"error":"unauthorized"}`, `WWW-Authenticate` challenge as for `verifyPlatformToken` |
| Token invalid (signature, `iss`, `aud`, `exp`, claims) | 401 | `{"error":"invalid_token"}` |
| No or malformed `ref` | 400 | `{"error":"invalid_ref"}` |
| The token's `org_slug` is not the reference's tenant | 400 | `{"error":"foreign_tenant"}` |
| The reference names another app than `NEXT_PUBLIC_RFLGD_APP_KEY` | 400 | `{"error":"foreign_app"}` |
| No handler for the kind, or the handler returned null (unknown, or not visible to the person: the same answer) | 404 | `{"error":"not_found"}` |
| The handler threw, or answered no title or no absolute http(s) `url` | 500 | `{"error":"handler_failed"}` |
| Any other method, `HEAD` included | 405 | `{"error":"method_not_allowed"}` |
| Shell or `NEXT_PUBLIC_RFLGD_APP_KEY` not configured (Next route only) | 503 | `{"error":"oidc-not-configured"}` or `{"error":"app-key-not-configured"}` |

The order is token, reference, tenant, app, handler: a caller without a token
learns nothing about references. One handler per kind; a later `onResolve`
replaces the earlier one. The handler gets the decoded `id` and
`{ ref, principal }` and answers as the person may see the entity (their
rights, not the app's). A failed handler is logged by kind and error name
only; its message stays with the app's logger. The route must be reachable without a session:
middleware and auth gates leave `/api/rflgd/*` alone. Outside Next,
`resolveRefRequest(req, { audience, issuer?, appKey })` from `./core` is the
same handler.

#### Following a reference: `resolveRef`

```ts
import { resolveRef } from '@reflagged/shell/interop'
const hit = await resolveRef(session, 'rflgd://acme/crm/customer/42') // ResolvedRef | null
```

`resolveRef(session, ref, options?)` finds the app's base URL in this tenant
from the person's shell info (`GET <platform>/api/shell/me` with the session's
access token: the booking with `service` = app key, `status` `ready` and an
http(s) `url`), exchanges a token for that base URL (`createTokenExchange`,
`OIDC_*` from the environment or `options`) and calls the app's resolve route
with `fetchAsPerson` (one retry on 401). Answers, 404 included, and the
booking list are cached for 60 s per person (`clearResolveCache` forgets
them). It returns null for the route's own 404 (`{"error":"not_found"}`) and
throws `RefError` (`status`, `code`) otherwise: `invalid_ref`;
`unknown_route` (404) for any other 404, such as the HTML page of an app
without the route (not cached); `foreign_tenant` (400) when the session's `orgSlug`
is not the reference's tenant, without any request; `unknown_app` (404) when
the tenant has no ready booking of the app; `unauthorized` (401) when the
platform refuses the session's access token (refresh the session first, as
`shellInfo` does); `platform_failed`; `invalid_response` when the 200 carries
no title or no absolute http(s) `url`; `not_configured`
(503); the target's own 400 and 403 with its `error` code. The exchange's
`TokenRequestError` passes through unchanged.

## Dark mode

A `.dark` class on an ancestor switches the shell components to their dark
colours (Tailwind `darkMode: 'class'`, the platform's convention). Put it on
`<html>`: the open palette is rendered into `<body>`. A `.dark` further down
still works for the palette as long as it encloses the trigger when it opens.

The components bring their own stylesheet (hoisted once into `<head>`); the
app adds nothing. Without `.dark` they render light. Apps do not set the
`--rflgd-shell-*` properties; they are the shell's internals.

## Theme tokens

The tenant palette is the instance tenant's and comes from the platform
(`<platform>/api/branding/theme.css?tenant=<RFLGD_TENANT_SLUG>`). The server
component `TenantThemeStyle` renders it into `<head>` before the first paint
(`<style data-href="rflgd-tenant-theme">`). Without it, `BrandSwitcher` (or
`<TenantTheme />` in apps without it) loads `instance.themeCssUrl` of the shell
info, or `org.themeCssUrl` outside a booking, as
`<link id="rflgd-tenant-theme">` once the shell info has answered. It sets on
`:root`:

- `--brass-50` … `--brass-900`: RGB channels (`125 85 26`) of the tenant-tinted
  brass scale.
- `--rflgd-brand-primary`: the raw tenant colour, decorative use only.

The shell components read both, always with the Reflagged brass fallback. Apps
point their own tokens at them the same way (see the README's "Tenant
branding").

## Environment

The shell reads its configuration from the environment. The platform injects
the first group with every booking; the app sets the rest (`NEXT_PUBLIC_*` at
build time).

| Variable | Set by | Read for |
|----------|--------|----------|
| `OIDC_ISSUER` | platform | Discovery, JWKS, sign-in, back-channel logout, session check, token exchange (`<issuer>/token`), client-credentials of the publisher |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | platform | The app's own OIDC client: sign-in, session check, `exchangeToken`, `createEventPublisher`, `resolveRef` |
| `AUTH_SECRET` | platform | Signing the session cookie |
| `NEXT_PUBLIC_SERVER_URL` | platform | The app's base URL: `redirect_uri`, `resource` of the protected-resource metadata, `audience` for `verifyPlatformToken` |
| `RFLGD_SERVER_URL` | app (hosts outside Next) | Base URL when there is no `NEXT_PUBLIC_SERVER_URL`; the first non-empty wins |
| `RFLGD_TENANT_SLUG` | platform | The instance tenant: its palette (`TenantThemeStyle`, `instance` in the shell info). `TENANT_SLUG` is read when it is missing |
| `RFLGD_EVENTS_SECRET` | platform, only for a manifest with `events` | HMAC secret of `POST /api/rflgd/events`; the Next route answers 503 `events-not-configured` without it |
| `NEXT_PUBLIC_RFLGD_APP_KEY` | app | Module key: "aktuell" in the palette, `source` of published events, the app check of `/api/rflgd/resolve` (503 `app-key-not-configured` without it) |
| `NEXT_PUBLIC_RFLGD_APP_LABEL` | app | Display name in `BrandSwitcher` |
| `RFLGD_INTEROP_SCOPES` | app, optional | `scopes_supported` of the protected-resource metadata, space-separated; default `read`. The platform does not inject it |
| `OIDC_SCOPES` | app, optional | Scopes requested at sign-in; default `openid profile email offline_access rflgd:memberships` |
| `RFLGD_DEFAULT_USER_ROLE` | app, optional | Role for users the Payload strategy creates; default `user` |
| `RFLGD_SIGNED_OUT_PATH` | app, optional | Landing page after sign-out; default `/login?signed-out=1` |
| `RFLGD_DIRECTORY_ENFORCE` | app, optional | `false` keeps a session alive although the platform reported the person lost access |

## Checking an app

`describeShellContract` from `@reflagged/shell/testing` (needs `vitest`) checks
the routes above without a session through the app's own request handler:

```ts
import { describeShellContract } from '@reflagged/shell/testing'
import { app } from '../src/server'

describeShellContract({ handle: (req) => app.fetch(req), origin: 'https://app.example.test' })
```

It sends `GET` requests shaped like a same-origin browser navigation
(`Sec-Fetch-Site: same-origin`, a same-origin `Referer`) and expects: `/api/shell-info` answers 401 JSON with an
`error`; `/api/oidc/signin?callbackUrl=/x` redirects, and not back to itself;
an external `callbackUrl` is neither a server error nor the redirect target;
`/api/oidc/signout` redirects. Stub the provider's discovery document
(`fetch`) and the OIDC environment the routes read, as the shell's own test
does (`src/core/shell-contract-conformance.test.ts`).

`describeInteropContract({ handle, origin, issuer, eventsSecret, appKey, resolvable?, platformToken })`
from the same entry checks the interop part, all of it required of an app that
takes part in interop: `/.well-known/oauth-protected-resource` answers 200 JSON whose `resource`
is `origin`, whose `authorization_servers` contains `issuer` and whose
`scopes_supported` is an array of strings; `POST /api/rflgd/events` without a
signature answers 401 JSON with an `error`, and a `{}` signed with
`eventsSecret` answers 400; `GET /api/rflgd/resolve` without a token answers
401 JSON with the RFC 9728 challenge, and with the token from `platformToken()`
a reference to another tenant than the token's `org_slug` answers 400, one to
another app than `appKey` 400, one of a kind the app does not resolve 404, and
`resolvable` (`{ kind, id }`, when given) 200 with a `title` and an http(s)
`url`. `platformToken` returns a token the app's `verifyPlatformToken` accepts
(`aud` the app's base URL, signed by the issuer whose discovery document and
JWKS the test environment stubs, as the shell's own test does in
`src/core/interop-contract-conformance.test.ts`); a fixture that is no JWT or
has no `org_slug` fails with that message. The Next routes answer 503
without `RFLGD_EVENTS_SECRET` (set it to `eventsSecret`) or without
`NEXT_PUBLIC_RFLGD_APP_KEY`, so the test environment sets both. It is a
separate suite, so apps on 2.x keep running `describeShellContract` unchanged.
