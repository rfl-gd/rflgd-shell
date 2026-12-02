# Interop V0 Shell-Helfer (Paket 0.3) – Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `@reflagged/shell` 3.0.0-alpha.1 exportiert `exchangeToken`, `verifyPlatformToken` und die Route
`/.well-known/oauth-protected-resource` samt Konformitätssuite `describeInteropContract`, sodass Paket 0.4
(Corporate Memory) Plattform-JWTs annehmen und Botspawn über `authorization_servers` bei der Base tauschen kann.

**Architecture:** Der Spike-Code in `src/core/auth/platform-token.ts` wird zur öffentlichen API: Core-Helfer
`(req, ctx) => Response` wie bei den OIDC-Routen, ein Next-Wrapper je Route unter `src/next/api/`, ein
Legacy-Entry je Pfad unter `src/entries/`. Die Konformitätssuite ist eine eigene `describeInteropContract`
neben `describeShellContract`, damit 2.x-Apps die bestehende Suite weiter grün haben. Der Interop-Teil ist
additiv; der Session-, Login- und Logout-Vertrag bleibt unverändert.

**Tech Stack:** TypeScript 5.7, vitest 3, tsup, jose 5.10 (`createLocalJWKSet`, `jwtVerify`, `SignJWT` in Tests),
oauth4webapi (Discovery), Next 15 Route-Handler. Node 22, pnpm 9.15.

**Spec:** Interop-Design `/Users/weller/.orca/bots/reflagged/docs/2026-12-02-reflagged-interop-contract-design.md`
(5.1, 5.2, 5.5, 8) und Spike-Befunde `docs/superpowers/specs/2026-12-03-interop-v0-shell-spike.md`.

## Global Constraints

- Entscheidungen aus dem Spike gelten: JWKS über die Discovery per `fetch` und `issuer-keys.ts`, kein
  `createRemoteJWKSet`; Cache getauschter Token im Prozessspeicher je Instanz, Schlüssel Client-ID + `sub` +
  `resource` + Scope, Gültigkeit bis 30 s vor `exp`; `exchangeToken` frischt die Session nicht auf.
- Die Session kommt als `ShellSession` aus `sessions.load(req)`; `exchangeToken(session, resourceUrl)` liest
  `session.sub` und `session.accessToken`. Ein abgelaufenes Access-Token meldet die Plattform als
  `invalid_grant`; der Aufrufer frischt mit `sessions.refresh` auf und speichert mit `sessions.save`, wie `shellInfo`.
- Token-Vertrag (Design 5.1): Aussteller `OIDC_ISSUER`, Claims `sub`, `aud` = Basis-URL der Ziel-App, `azp`,
  `org_slug`, `org_role`, `scope`, `exp` 5 Minuten; Tausch mit `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`,
  `subject_token_type=urn:ietf:params:oauth:token-type:access_token`, `resource`, Client-Auth HTTP Basic.
- `src/core/**` importiert weiter nichts aus `next` oder `payload`; Runtime-Dependencies bleiben `jose` und `oauth4webapi`.
- Jeder heutige Export-Pfad bleibt unverändert; neue Pfade: `./interop`, `./api/oauth-protected-resource`.
- Version `3.0.0-alpha.1` (neue Pflichtroute im Vertrag = Major; 2.x-Konsumenten laufen weiter). Keine
  Veröffentlichung und kein Fan-out in diesem Paket; die Alpha darf nie npm-`latest` werden.
- Tests offline und deterministisch; `pnpm test`, `pnpm typecheck`, `pnpm build` grün nach jedem Task.
- Code und Commits Englisch (Conventional Commits), Docs Deutsch wie `docs/contract.md`-Umfeld (contract.md und
  README sind Englisch und bleiben es). Branch `feat/interop-v0-helpers`.

## Review Focus

1. Eine App mit `NEXT_PUBLIC_SERVER_URL=https://app.example.test/` (Schluss-Slash) muss Token mit
   `aud=https://app.example.test` annehmen und `resource` ohne Slash ausgeben → Task 2 testet beide Werte.
2. `fetchAsPerson` mit einem `init.headers` als `Headers`-Objekt oder Array darf vorhandene Header nicht verlieren
   → Task 1 testet `content-type` aus `Headers` bleibt neben `authorization`.
3. Ohne `OIDC_CLIENT_SECRET` darf `exchangeToken` nicht mit einem `btoa`-Fehler scheitern, sondern mit
   `TokenRequestError` `not_configured` → Task 1 testet den Fall.
4. Eine Anfrage mit `Authorization: bearer <token>` (Kleinschreibung) oder mit zwei Leerzeichen muss als Bearer
   gelesen werden → Task 1 testet beide Schreibweisen gegen `verifyPlatformToken`.
5. Ein Konsument, der `describeInteropContract` ohne `RFLGD_INTEROP_SCOPES` fährt, bekommt `scopes_supported:
   ["read"]`; die Suite verlangt ein Array, keinen bestimmten Inhalt → Task 3 testet die Suite gegen die Route
   mit und ohne Env.

---

### Task 1: `createTokenExchange` nach Shell-Muster und Export `./interop`

**Files:**
- Modify: `src/core/auth/platform-token.ts` (Spike, Signatur von `createTokenExchange` ändern)
- Modify: `src/core/auth/platform-token.test.ts`
- Modify: `src/core/index.ts` (`export * from './auth/platform-token'`)
- Create: `src/entries/interop.ts`
- Modify: `package.json` (`exports["./interop"]`), `tsup.config.ts` (`legacyPaths` + `'interop'`)
- Test: `src/dist.test.ts` prüft alle Exporte schon generisch; kein neuer Test nötig

**Interfaces:**
- Consumes: `resolveClientCredentials(options)`, `TokenRequestError`, `ShellSession`, `issuerKeys`, `verifyWithIssuerKeys`.
- Produces (alle aus `@reflagged/shell/interop` und `@reflagged/shell/core`):
  - `type TokenExchangeOptions = { issuer?: string; clientId?: string; clientSecret?: string; fetch?: typeof fetch; requestTimeoutMs?: number }`
  - `createTokenExchange(options?: TokenExchangeOptions): TokenExchange` – Env-Fallback `OIDC_ISSUER`, `OIDC_CLIENT_ID`,
    `OIDC_CLIENT_SECRET` wie `createModuleSettings`; `requestTimeoutMs` Default 5000 (`AbortSignal.timeout`).
  - `type TokenExchange = { exchangeToken(session: ShellSession, resourceUrl: string, options?: { scope?: string }): Promise<string>; fetchAsPerson(session: ShellSession, resourceUrl: string, input: string | URL, init?: RequestInit): Promise<Response>; reset(): void }`
  - `exchangeToken(session, resourceUrl, options?)` und `fetchAsPerson(...)`: Modul-Funktionen über eine lazily
    erzeugte Default-Instanz aus der Env (die Signatur des Designs).
  - Unkonfiguriert: `exchangeToken` rejected mit `TokenRequestError('…', 503, 'not_configured')`.
  - `verifyPlatformToken(req: Request, options: VerifyPlatformTokenOptions): Promise<PlatformPrincipal | Response>`,
    `PlatformPrincipal`, `VerifyPlatformTokenOptions`, `unauthorizedResponse`, `protectedResourceMetadata`,
    `ProtectedResourceContext`, `protectedResourceMetadataUrl`, `normalizeResource`, `TOKEN_EXCHANGE_GRANT`,
    `ACCESS_TOKEN_TYPE` – wie im Spike.

- [ ] **Step 1: Failing tests** in `src/core/auth/platform-token.test.ts` ergänzen

```ts
it('createTokenExchange reads the module client from the environment', async () => {
  vi.stubEnv('OIDC_ISSUER', ISSUER); vi.stubEnv('OIDC_CLIENT_ID', 'crm-client'); vi.stubEnv('OIDC_CLIENT_SECRET', 'crm-secret')
  const token = await createTokenExchange().exchangeToken(session, TARGET)
  expect(seen.tokenAuth[0]).toBe(`Basic ${btoa('crm-client:crm-secret')}`)
  expect(token.split('.')).toHaveLength(3)
})
it('rejects with not_configured when the client is incomplete', async () => {
  vi.stubEnv('OIDC_CLIENT_SECRET', '')
  await expect(createTokenExchange({ issuer: ISSUER, clientId: 'c' }).exchangeToken(session, TARGET))
    .rejects.toMatchObject({ name: 'TokenRequestError', status: 503, code: 'not_configured' })
  expect(seen.tokenRequests).toHaveLength(0)
})
it('fetchAsPerson keeps headers given as a Headers object', async () => {
  await exchange.fetchAsPerson(session, TARGET, `${TARGET}/api/mcp`, { headers: new Headers({ 'content-type': 'application/json' }) })
  expect(seen.targetHeaders[0].get('content-type')).toBe('application/json')
  expect(seen.targetHeaders[0].get('authorization')).toMatch(/^Bearer /)
})
it.each(['bearer %s', 'Bearer  %s'])('accepts the scheme as "%s"', async (shape) => {
  const req = new Request(`${TARGET}/api/mcp`, { headers: { authorization: shape.replace('%s', await platformJwt()) } })
  expect(await verifyPlatformToken(req, { audience: TARGET, issuer: ISSUER })).toMatchObject({ sub: 'person-1' })
})
```

Dazu im Fetch-Stub `seen.targetHeaders: Headers[]` mitschreiben. Bestehende Tests von `createTokenExchange(config)`
auf `createTokenExchange({ issuer: ISSUER, clientId: 'crm-client', clientSecret: 'crm-secret' })` umstellen.

- [ ] **Step 2: Run** `pnpm vitest run src/core/auth/platform-token.test.ts` → FAIL (Signatur, `not_configured`).

- [ ] **Step 3: Implement** in `platform-token.ts`: `createTokenExchange(options: TokenExchangeOptions = {})` löst
  `resolveClientCredentials(options)` auf; `config === null` → beide Methoden rejecten `not_configured`.
  `doFetch` = `options.fetch ?? fetch`, mit `AbortSignal.timeout(requestTimeoutMs)` wie in `module-settings.ts`.
  Default-Instanz: `let defaultExchange: TokenExchange | null`; `export const exchangeToken = (s, r, o) => (defaultExchange ??= createTokenExchange()).exchangeToken(s, r, o)`, gleiches für `fetchAsPerson`.
  Bearer-Regex `/^Bearer\s+(\S+)$/i` bleibt (deckt Fall 4 ab; der Test pinnt es).

- [ ] **Step 4: Exporte**: `src/core/index.ts` + `export * from './auth/platform-token'`; `src/entries/interop.ts`
  = `export * from '../core/auth/platform-token'`; `package.json` `"./interop": { types: "./dist/interop.d.ts", import: "./dist/interop.js", default: "./dist/interop.js" }`;
  `tsup.config.ts` `legacyPaths` + `'interop'`. Kopfkommentar „Not exported yet“ in `platform-token.ts` entfernen.

- [ ] **Step 5: Run** `pnpm test && pnpm typecheck && pnpm build && pnpm test` (zweiter Lauf mit `dist/` für
  `dist.test.ts`) → PASS.

- [ ] **Step 6: Commit**

```bash
git add src/core/auth/platform-token.ts src/core/auth/platform-token.test.ts src/core/index.ts src/entries/interop.ts package.json tsup.config.ts
git commit -m "feat(interop): export exchangeToken, verifyPlatformToken and protected-resource metadata"
```

---

### Task 2: Next-Route `/.well-known/oauth-protected-resource`

**Files:**
- Create: `src/next/api/oauth-protected-resource.ts`
- Modify: `src/next/context.ts` (`protectedResourceContext()`), `src/next/index.ts` (`oauthProtectedResourceRoute`)
- Create: `src/entries/api/oauth-protected-resource.ts`
- Modify: `package.json` (`exports["./api/oauth-protected-resource"]`), `tsup.config.ts` (`legacyPaths` + `'api/oauth-protected-resource'`)
- Test: `src/next/api/oauth-protected-resource.test.ts`

**Interfaces:**
- Consumes: `protectedResourceMetadata(req, ctx)`, `ProtectedResourceContext`, `loadOidcEnv()`.
- Produces:
  - `protectedResourceContext(): ProtectedResourceContext | null` – `resource` = `env.baseUrl`, `issuer` = `env.issuer`,
    `scopesSupported` = `RFLGD_INTEROP_SCOPES` (leerzeichengetrennt, getrimmt), Default `['read']`.
  - Route-Modul: `export const runtime = 'nodejs'`, `export const dynamic = 'force-dynamic'`,
    `export async function GET(req: Request): Promise<NextResponse>`; ohne Env 503 `{"error":"oidc-not-configured"}`.
  - Konsumenten-Datei: `app/.well-known/oauth-protected-resource/route.ts` mit
    `export { GET, dynamic, runtime } from '@reflagged/shell/api/oauth-protected-resource'`.

- [ ] **Step 1: Failing test** `src/next/api/oauth-protected-resource.test.ts` nach dem Muster von
  `src/next/api/shell-info.test.ts` (Env stubben wie `shell-contract-conformance.test.ts`):

```ts
it('serves the metadata for the app from the environment', async () => {
  vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://app.example.test/')
  vi.stubEnv('RFLGD_INTEROP_SCOPES', ' read  write ')
  const res = await GET(new Request('https://app.example.test/.well-known/oauth-protected-resource'))
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    resource: 'https://app.example.test',
    authorization_servers: ['https://id.example.test/oidc'],
    scopes_supported: ['read', 'write'],
    bearer_methods_supported: ['header'],
  })
})
it('defaults scopes_supported to read', …)   // ohne RFLGD_INTEROP_SCOPES → ['read']
it('answers 503 oidc-not-configured without OIDC env', …)
```

- [ ] **Step 2: Run** `pnpm vitest run src/next/api/oauth-protected-resource.test.ts` → FAIL (Modul fehlt).
- [ ] **Step 3: Implement** Route und Kontext nach `src/next/api/shell-info.ts` / `shellInfoContext`; Entry und
  Exporte wie in Task 1 Step 4.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck && pnpm build && pnpm test` → PASS.
- [ ] **Step 5: Commit** `feat(next): serve /.well-known/oauth-protected-resource from the shell`

---

### Task 3: `describeInteropContract`

**Files:**
- Create: `src/core/interop-contract-conformance.ts`
- Modify: `src/testing/index.ts` (`export * from '../core/interop-contract-conformance'`)
- Test: `src/core/interop-contract-conformance.test.ts`

**Interfaces:**
- Consumes: `ShellContractTarget` aus `shell-contract-conformance.ts`.
- Produces: `describeInteropContract(target: ShellContractTarget & { issuer: string }): void` – ein `describe('reFlagged Interop Contract')`
  mit: `GET /.well-known/oauth-protected-resource` → 200, `content-type` JSON, `resource` = `origin` ohne
  Schluss-Slash, `authorization_servers` enthält `issuer` (ohne Schluss-Slash), `scopes_supported` ist ein Array von Strings.
  `describeShellContract` bleibt unverändert (2.x-Apps).

- [ ] **Step 1: Failing test** `src/core/interop-contract-conformance.test.ts`: `handle` wie in
  `shell-contract-conformance.test.ts`, Pfad `/.well-known/oauth-protected-resource` →
  `protectedResourceMetadata(req, { resource: 'https://app.example.test', issuer: 'https://id.example.test/oidc', scopesSupported: ['read'] })`;
  Aufruf `describeInteropContract({ handle, origin: 'https://app.example.test/', issuer: 'https://id.example.test/oidc/' })`.
- [ ] **Step 2: Run** → FAIL (Modul fehlt).
- [ ] **Step 3: Implement** die Suite; Request wie `describeShellContract` baut (same-origin-Header sind hier
  unnötig, ein schlichter `GET` genügt).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` → PASS; `dist.test.ts` prüft weiter, dass `core.js` kein `vitest` enthält.
- [ ] **Step 5: Commit** `feat(testing): describeInteropContract checks the protected-resource route`

---

### Task 4: Vertrag, README, Version und Workflows

**Files:**
- Modify: `docs/contract.md` (neuer Abschnitt „Interop (since 3.0.0-alpha.1)“ nach dem Back-Channel-Logout),
  `README.md` („Changes in 3.0“ vor „Changes in 2.2“, Eintrag `./interop` unter „Entry points“, Releasing-Hinweis zu Prereleases),
  `package.json` (`version: "3.0.0-alpha.1"`), `.github/workflows/publish.yml`, `.github/workflows/fan-out.yml`

**Interfaces:** keine neuen Typen.

- [ ] **Step 1: `docs/contract.md`** – Abschnitt mit: Route `GET /.well-known/oauth-protected-resource` (Tabelle
  200 / 405 / 503 wie oben), Pflicht nur für Apps, die Werkzeuge oder APIs für andere Apps anbieten; Env
  `RFLGD_INTEROP_SCOPES`; Prüfung eingehender Token (`verifyPlatformToken`: Signatur per JWKS der Discovery,
  `iss`, `aud` = Basis-URL, `exp`, Claims `sub`, `azp`, `org_slug`; 401 mit `WWW-Authenticate … resource_metadata`,
  403 `insufficient_scope`); Beschaffung ausgehender Token (`exchangeToken`, Cache 5 min je Person und
  Ziel, `invalid_grant` → Session auffrischen); `describeInteropContract` unter „Checking an app“. Verweis auf
  das Interop-Design (Base-Repo `docs/INTEGRATION.md`, Abschnitt „Interop“).
- [ ] **Step 2: `README.md`** – „Changes in 3.0“: drei Codebeispiele (Route-Datei, `verifyPlatformToken` in einer
  MCP-Route mit `if (auth instanceof Response) return auth`, `fetchAsPerson` aus einer Server-Action mit
  `sessions.load(req)`); Hinweis, dass 2.x-Apps unverändert laufen.
- [ ] **Step 3: Version** `package.json` → `3.0.0-alpha.1`.
- [ ] **Step 4: `publish.yml`** – Publish-Schritt: `npm publish --access public --tag "$( [[ "$TAG" == *-* ]] && echo next || echo latest )"`
  (Prerelease landet unter `next`, nie unter `latest`); `TAG` aus `GITHUB_REF_NAME#v` wie im Guard.
- [ ] **Step 5: `fan-out.yml`** – im Job `consumers`: statt `exit 1` bei einer Version mit `-` (Prerelease)
  `echo "::notice::Prerelease $version is not rolled out"`, `repos='[]'` ausgeben und normal enden; der
  `bump`-Job bleibt über `needs.consumers.outputs.repos != '[]'` aus. Andere Nicht-Versionen weiterhin Fehler.
- [ ] **Step 6: Verify** `pnpm test && pnpm typecheck && pnpm build`; `node -e "require('./package.json').version"` → `3.0.0-alpha.1`;
  `actionlint` falls installiert, sonst `yq '.jobs' .github/workflows/*.yml` parst.
- [ ] **Step 7: Commit** in zwei Schritten: `docs(contract): describe the interop routes and helpers` (Steps 1–2),
  dann `chore(release): 3.0.0-alpha.1 with prerelease-safe publish and fan-out` (Steps 3–5).

---

## Nicht in diesem Paket

- Refresh des Subject-Tokens im Helfer (Next-Komfortschicht `exchangeToken(req, …)`), Paket 2.2 oder später.
- MCP-Server-Hilfe, die `verifyPlatformToken` einhängt (Design 5.5), nach 0.4 mit Memorys Erfahrung.
- `publishEvent`, `/api/rflgd/events`, `fetchEvents` (2.2); `ref`, `/api/rflgd/resolve`, Release 3.0.0 und
  Fan-out (3.1). `describeInteropContract` wächst dort um die weiteren Pflichtrouten.
- Messung der Tauschlatenz (0.5, Tenant reflagged-demo).

## Aufwand

Task 1 0,5 AT, Task 2 0,5 AT, Task 3 0,25 AT, Task 4 0,5 AT, Review-Schleife 0,25 AT: **2 Arbeitstage**
inklusive Spike-Nacharbeit; ohne Abhängigkeit von 0.2, da die Tests den Issuer selbst stellen.
