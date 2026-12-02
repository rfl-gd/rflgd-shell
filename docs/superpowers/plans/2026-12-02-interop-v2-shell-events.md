# Interop V2 Shell-Ereignisse (Paket 2.2) – Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `@reflagged/shell` 3.0.0-alpha.2 exportiert `createEventPublisher` (`build`, `publish`, `fetchEvents`),
die Empfangsroute `/api/rflgd/events` mit Signaturprüfung, Entdopplung und Handler-Registrierung je Typ, erweitert
`describeInteropContract` um diese Route und nimmt in `verifyPlatformToken` `aud` mit und ohne Schluss-Slash an.

**Architecture:** Ereignisse liegen in `src/core/events/` (framework-frei): `envelope.ts` (Typ, `buildEvent`,
`parseEvent`), `publisher.ts` (App → Plattform mit Client-Credentials wie `createNotifier`), `receiver.ts`
(`receiveEvent(req, ctx)`, Signatur, Entdopplung, Handler-Registry auf `globalThis` wie `revocations.ts`). Der
Next-Wrapper `src/next/api/rflgd-events.ts` liest `RFLGD_EVENTS_SECRET` und ruft den Core-Handler; Legacy-Entries
`./events` und `./api/rflgd-events` wie bei `./interop` und `./api/oauth-protected-resource`.

**Tech Stack:** TypeScript 5.7, vitest 3, tsup, Web Crypto (`crypto.subtle` HMAC-SHA-256, `crypto.randomUUID`),
Next 15 Route-Handler. Node 22, pnpm 9.15.

**Spec:** Interop-Design `/Users/weller/.orca/bots/reflagged/docs/2026-12-02-reflagged-interop-contract-design.md`
(5.3, 5.5, 6), Ereignis-Vertrag im Auftrag zu Paket 2.2 (Umschlag, Senden, Empfangen, Nachholen), Nachtrag
`/Users/weller/.orca/bots/reflagged/docs/specs/shell-backlog.md` (aud mit Schluss-Slash).

## Global Constraints

- Umschlag CloudEvents 1.0 JSON: `specversion: "1.0"`, `id` (UUID), `source` = App-Key, `type`
  `rflgd.<app-key>.<entity>.<verb>`, `time` (RFC 3339), `subject` optional (`rflgd://<tenant>/<app-key>/<kind>/<id>`),
  `datacontenttype: "application/json"`, `data` kleines Objekt; Zusatzattribut `rflgdtenant` setzt die Plattform.
- Senden: `POST {platform}/api/platform/events`, Client-Credentials der App mit Scope `events:publish`, Rumpf ein
  Ereignis oder Array mit höchstens 100; Antwort 202 `{ accepted: [ids] }`, 400 Schema, 403 ohne Scope.
- Empfangen: `POST {app}/api/rflgd/events`, Header `X-Rflgd-Signature: t=<unix-s>,v1=<hex hmac-sha256(secret, "<t>.<body>")>`,
  `X-Rflgd-Delivery`; Secret aus `RFLGD_EVENTS_SECRET`; Fenster 300 s; 2xx zugestellt, 410 Abo beenden, sonst Wiederholung.
  Entdopplung über `id` im Prozessspeicher, 24 h; Doku nennt, dass eine App mit mehreren Instanzen selbst entdoppelt.
- Nachholen: `GET {platform}/api/platform/events?since=<id|time>&types=a,b&limit=100`, Scope `events:subscribe`,
  Antwort `{ events: [...], next?: string }`.
- `src/core/**` importiert nichts aus `next`, `payload` oder `node:*`; Laufzeit-Dependencies bleiben `jose`, `oauth4webapi`.
- Kein Token, kein Secret, kein Rumpf in Logs; Signaturvergleich in konstanter Zeit.
- Jeder heutige Export-Pfad bleibt; neue Pfade `./events`, `./api/rflgd-events`. Version `3.0.0-alpha.2`, keine
  Veröffentlichung (Tag setzt Reflagged nach dem Merge).
- Tests offline gegen gestubbtes `fetch`; `pnpm test`, `pnpm typecheck`, `pnpm build` grün nach jedem Task.
- Code und Commits Englisch (Conventional Commits); dieser Plan Deutsch; `docs/contract.md` und `README.md` bleiben
  Englisch wie bisher. Branch `feat/interop-v2-events`.

## Review Focus

1. Eine Zustellung mit gültiger Signatur, deren Handler wirft, darf nicht entdoppelt werden: die Wiederholung der
   Plattform muss den Handler erneut erreichen → Task 3 testet „500, dann 200 bei derselben `id`“.
2. Ein Rumpf, der nach der Signaturprüfung als JSON gelesen wird, muss byteidentisch mit dem signierten Text sein:
   Signatur über `req.text()`, Parse danach → Task 3 signiert einen Rumpf mit Leerzeichen und Umlaut.
3. Ohne registrierten Handler für den Typ antwortet die Route 200 `{ status: "ignored" }`, nicht 410: ein 410 würde
   das Abo beenden, obwohl die App nur einen Handler-Import vergessen hat → Task 3 testet den Fall; 410 nur über `EndSubscription`.
4. `publish` mit einem Array von 101 Ereignissen scheitert lokal mit `EventError` `too_many_events`, bevor ein Token
   geholt wird → Task 2 testet, dass `fetch` nicht aufgerufen wird.
5. Ein Token mit `aud: "https://app.example.test/"` (Schluss-Slash vom Aussteller) muss `verifyPlatformToken` mit
   `audience: "https://app.example.test"` passieren → Task 5 testet beide Richtungen.

---

### Task 1: Umschlag – `buildEvent`, `parseEvent`

**Files:**
- Create: `src/core/events/envelope.ts`
- Test: `src/core/events/envelope.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type RflgdEvent = {
    specversion: '1.0'; id: string; source: string; type: string; time: string
    subject?: string; datacontenttype?: 'application/json'; data?: Record<string, unknown>; rflgdtenant?: string
  }
  export type EventInput = { type: string; subject?: string; data?: Record<string, unknown> }
  export const EVENT_TYPE_PATTERN: RegExp   // /^rflgd(\.[a-z0-9-]+){3,}$/
  export function buildEvent(input: EventInput & { source: string }): RflgdEvent
  export function parseEvent(value: unknown): RflgdEvent | null
  ```

- [ ] **Step 1: Failing tests** `envelope.test.ts`:
  - `buildEvent` setzt `specversion '1.0'`, `id` UUID (`/^[0-9a-f-]{36}$/`), `time` = `new Date(time).toISOString()`,
    `datacontenttype 'application/json'`, übernimmt `source`, `type`, `subject`, `data`; lässt `subject` weg, wenn nicht gegeben.
  - `buildEvent` wirft `TypeError` bei `type 'demo.ping'` (ohne `rflgd.`-Präfix, weniger als vier Segmente) und bei leerem `source`.
  - `parseEvent` liefert das Objekt für einen gültigen Umschlag (auch mit `rflgdtenant`), `null` für: kein Objekt,
    `specversion '0.3'`, fehlende `id`, `type` gegen das Muster, `time 'gestern'`, `data` als Array, `subject` als Zahl.
- [ ] **Step 2: Run** `pnpm vitest run src/core/events/envelope.test.ts` → FAIL (Modul fehlt).
- [ ] **Step 3: Implement** `envelope.ts` mit den Signaturen oben; `id` über `crypto.randomUUID()`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(events): CloudEvents envelope with buildEvent and parseEvent`

---

### Task 2: Senden und Nachholen – `createEventPublisher`

**Files:**
- Create: `src/core/events/publisher.ts`
- Test: `src/core/events/publisher.test.ts`
- Modify: `src/core/index.ts` (Export `./events/envelope`, `./events/publisher`)

**Interfaces:**
- Consumes: `createClientCredentials`, `resolveClientCredentials`, `TokenRequestError` aus `../auth/client-credentials`;
  `buildEvent`, `RflgdEvent`, `EventInput` aus Task 1.
- Produces:
  ```ts
  export class EventError extends Error { constructor(message: string, readonly status: number, readonly code: string) }
  export type EventPublisherOptions = {
    issuer?: string; clientId?: string; clientSecret?: string   // OIDC_* when omitted (like createTokenExchange)
    source?: string                                             // NEXT_PUBLIC_RFLGD_APP_KEY when omitted
    fetch?: typeof fetch
  }
  export type FetchEventsQuery = { since?: string; types?: string[]; limit?: number }
  export type FetchEventsResult = { events: RflgdEvent[]; next?: string }
  export const MAX_EVENTS_PER_PUBLISH = 100
  export function createEventPublisher(options?: EventPublisherOptions): {
    build(input: EventInput): RflgdEvent
    publish(events: EventInput | RflgdEvent | Array<EventInput | RflgdEvent>): Promise<{ accepted: string[] }>
    fetchEvents(query?: FetchEventsQuery): Promise<FetchEventsResult>
  }
  ```
  Ein `EventInput` ohne `id` wird mit `build` zum Umschlag; Rumpf an die Plattform ist immer ein Array.

- [ ] **Step 1: Failing tests** `publisher.test.ts` mit `fakeFetch` nach `notifier.test.ts`:
  - `publish(event)` holt ein Token mit `scope=events:publish` an `${issuer}/token`, sendet `POST {base}/api/platform/events`
    mit `Bearer` und JSON-Array aus einem Umschlag (`source` aus den Optionen), gibt `{ accepted: [id] }` aus 202 zurück.
  - `publish([a, b])` sendet beide in einem Rumpf; fertige `RflgdEvent`s werden unverändert übernommen.
  - 401 vom Ereignis-Endpunkt → Token verwerfen, einmal wiederholen (`Bearer new`).
  - 403 `{ error: { code: 'insufficient_scope' } }` → `EventError` `{ status: 403, code: 'insufficient_scope' }`;
    400 ohne Fehlerrumpf → `code 'invalid_event'`.
  - 101 Ereignisse → `EventError` `too_many_events`, `fetch` nie aufgerufen (Review Focus 4).
  - `fetchEvents({ since: 'ev-1', types: ['a.b.c.d', 'a.b.c.e'], limit: 50 })` holt ein Token mit `scope=events:subscribe`
    und ruft `GET {base}/api/platform/events?since=ev-1&types=a.b.c.d%2Ca.b.c.e&limit=50`; Antwort `{ events, next }`
    kommt unverändert zurück; ohne Query keine Parameter.
  - Ohne Client-Konfiguration wirft `createEventPublisher({ issuer: '', clientId: '', clientSecret: '', source: 'demo' })` `/required/`;
    ohne `source` und ohne `NEXT_PUBLIC_RFLGD_APP_KEY` ebenso.
- [ ] **Step 2: Run** `pnpm vitest run src/core/events/publisher.test.ts` → FAIL.
- [ ] **Step 3: Implement** `publisher.ts`: zwei `createClientCredentials` (je Scope), `send` mit 401-Retry wie
  `createNotifier.notify`; Fehlercode aus `body.error.code ?? body.error` sonst nach Status (400 `invalid_event`,
  403 `insufficient_scope`, sonst `failed`).
- [ ] **Step 4: Run** → PASS; `src/core/index.ts` ergänzen; `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(events): createEventPublisher with publish and fetchEvents`

---

### Task 3: Empfangen – `receiveEvent`, Signatur, Entdopplung, Handler

**Files:**
- Create: `src/core/events/receiver.ts`
- Test: `src/core/events/receiver.test.ts`
- Modify: `src/core/index.ts`

**Interfaces:**
- Consumes: `parseEvent`, `RflgdEvent` aus Task 1; `jsonResponse` aus `../http`.
- Produces:
  ```ts
  export const SIGNATURE_HEADER = 'x-rflgd-signature'
  export const DELIVERY_HEADER = 'x-rflgd-delivery'
  export const SIGNATURE_WINDOW_S = 300
  export const DEDUP_TTL_MS = 24 * 60 * 60 * 1000
  export async function signEventBody(secret: string, body: string, timestampS?: number): Promise<string>  // "t=<s>,v1=<hex>"
  export async function verifyEventSignature(header: string | null, body: string, secret: string, nowMs?: number): Promise<boolean>
  export type EventDelivery = { deliveryId: string | null }
  export type EventHandler = (event: RflgdEvent, delivery: EventDelivery) => void | Promise<void>
  export class EndSubscription extends Error {}        // a handler throws it → 410
  export function onEvent(type: string, handler: EventHandler): () => void   // type or '*'; process-wide registry on globalThis
  export function clearEventHandlers(): void          // tests
  export function clearSeenEvents(): void             // tests
  export type EventReceiverContext = { secret: string; now?: () => number }
  export async function receiveEvent(req: Request, ctx: EventReceiverContext): Promise<Response>
  ```
  Antworten (JSON): 405 `method_not_allowed`; 401 `{ error: 'invalid_signature' }` (Header fehlt, Form falsch, `t` außerhalb
  des Fensters, HMAC falsch); 400 `{ error: 'invalid_event' }` (Rumpf > 64 KiB, kein JSON, `parseEvent` null);
  200 `{ status: 'duplicate' }` bei bekannter `id`; 200 `{ status: 'ignored' }` ohne Handler; 200 `{ status: 'delivered' }`;
  410 `{ error: 'subscription_ended' }` wenn ein Handler `EndSubscription` wirft; 500 `{ error: 'handler_failed' }` bei
  anderem Fehler (`console.error` mit `type`, `id`, `deliveryId`, Fehlermeldung – nie Rumpf oder Secret). Reihenfolge:
  Methode → Signatur → Umschlag → Entdopplung → Handler (`'*'` und Typ, der Reihe nach, sequenziell) → `id` merken.

- [ ] **Step 1: Failing tests** `receiver.test.ts` (`beforeEach`: `clearEventHandlers()`, `clearSeenEvents()`; Hilfsfunktion
  `deliver(body, { signature?, delivery? })` baut den `POST` mit Headern; `now` fest):
  - gültige Signatur, Handler für den Typ registriert → 200 `delivered`, Handler erhält den Umschlag und `deliveryId 'd-1'`.
  - `'*'`-Handler läuft zusätzlich zum Typ-Handler.
  - ohne Header → 401; `v1` manipuliert → 401; `t` 301 s alt → 401; `t` 299 s alt → 200.
  - Rumpf mit Leerzeichen und Umlaut (`{ "specversion": "1.0", …, "data": { "name": "Müller" } }`) signiert → 200 (Review Focus 2).
  - gültige Signatur über `{}` → 400 `invalid_event`; über `not json` → 400.
  - zweite Zustellung derselben `id` → 200 `duplicate`, Handler nur einmal gerufen.
  - Handler wirft `Error` → 500 `handler_failed`; dieselbe `id` noch einmal → Handler läuft erneut, 200 (Review Focus 1);
    `console.error` wurde mit einem String ohne das Secret und ohne `Müller` gerufen.
  - Handler wirft `EndSubscription` → 410 `subscription_ended`.
  - kein Handler für den Typ → 200 `ignored` (Review Focus 3).
  - `GET` → 405.
  - `onEvent` gibt eine Abmeldefunktion zurück; nach Aufruf → `ignored`.
- [ ] **Step 2: Run** `pnpm vitest run src/core/events/receiver.test.ts` → FAIL.
- [ ] **Step 3: Implement** `receiver.ts`: HMAC über `crypto.subtle.importKey('raw', …, { name: 'HMAC', hash: 'SHA-256' })`
  und `crypto.subtle.sign`; Hex-Vergleich in konstanter Zeit (Längen ungleich → false ohne frühen Ausstieg beim Byte-Vergleich;
  XOR-Schleife über alle Bytes). Header-Parse: Kommateile `k=v`; `t` ganzzahlig; alle `v1`-Werte prüfen. Registry und
  Seen-Map auf `globalThis` über `Symbol.for('rflgd.shell.event-handlers')` / `'rflgd.shell.seen-events'`; Prune der
  Seen-Map bei jedem Eintrag wie `revocations.prune`.
- [ ] **Step 4: Run** → PASS; `src/core/index.ts` ergänzen; `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(events): receiveEvent with signature check, dedup and handler registry`

---

### Task 4: Next-Route, Entries, Konformitätssuite

**Files:**
- Create: `src/next/api/rflgd-events.ts`, `src/next/api/rflgd-events.test.ts`
- Create: `src/entries/api/rflgd-events.ts` (`export * from '../../next/api/rflgd-events'`), `src/entries/events.ts`
  (`export * from '../core/events/envelope'`, `'../core/events/publisher'`, `'../core/events/receiver'`)
- Modify: `src/next/index.ts` (`export * as rflgdEventsRoute from './api/rflgd-events'`), `tsup.config.ts` (`legacyPaths`:
  `'api/rflgd-events'`, `'events'`), `package.json` (`exports` `./events`, `./api/rflgd-events`)
- Modify: `src/core/interop-contract-conformance.ts`, `src/core/interop-contract-conformance.test.ts`

**Interfaces:**
- Consumes: `receiveEvent`, `signEventBody` aus Task 3.
- Produces:
  ```ts
  // src/next/api/rflgd-events.ts
  export const runtime = 'nodejs'; export const dynamic = 'force-dynamic'
  export async function POST(req: Request): Promise<NextResponse>   // 503 { error: 'events-not-configured' } without RFLGD_EVENTS_SECRET
  // src/core/interop-contract-conformance.ts
  export type InteropContractTarget = ShellContractTarget & { issuer: string; eventsSecret?: string }
  ```

- [ ] **Step 1: Failing tests**
  - `rflgd-events.test.ts`: ohne `RFLGD_EVENTS_SECRET` → 503 `{ error: 'events-not-configured' }`; mit Secret und
    unsigniertem `POST` → 401 `invalid_signature`; mit `signEventBody(secret, '{}')` als Header → 400 `invalid_event`.
  - Suite: `describeInteropContract` prüft zusätzlich `POST /api/rflgd/events` mit Rumpf `{}` ohne Signatur → 401 JSON mit
    `error` String; wenn `eventsSecret` gegeben: mit `signEventBody(eventsSecret, '{}')` → 400 JSON mit `error`.
    Der Test der Suite (`interop-contract-conformance.test.ts`) leitet `/api/rflgd/events` an `receiveEvent(req, { secret })`
    und übergibt `eventsSecret`.
- [ ] **Step 2: Run** `pnpm vitest run src/next/api/rflgd-events.test.ts src/core/interop-contract-conformance.test.ts` → FAIL.
- [ ] **Step 3: Implement** Route, Entries, Exports, Suite.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck && pnpm build`; `ls dist/events.js dist/api/rflgd-events.js`.
- [ ] **Step 5: Commit** `feat(events): /api/rflgd/events route, ./events entry and interop suite check`

---

### Task 5: Nachtrag – `aud` mit und ohne Schluss-Slash

**Files:**
- Modify: `src/core/auth/platform-token.ts` (`verifyPlatformToken`, Aufruf `verifyWithIssuerKeys`)
- Test: `src/core/auth/platform-token.test.ts`

- [ ] **Step 1: Failing test** neben „treats a trailing slash on the audience as the same resource“:
  `accepts a token whose aud carries a trailing slash` – `platformJwt({ aud: `${TARGET}/` })` gegen `audience: TARGET` →
  `{ sub: 'person-1' }`; und `aud: `${TARGET}/api/mcp/`` gegen `audience: [TARGET, `${TARGET}/api/mcp`]`.
- [ ] **Step 2: Run** `pnpm vitest run src/core/auth/platform-token.test.ts -t "trailing slash"` → FAIL (401).
- [ ] **Step 3: Implement** `audience: audiences.flatMap((a) => [a, `${a}/`])` mit Kommentar (Vertrag: Schluss-Slash gleichgültig).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `fix(interop): accept aud with and without trailing slash`

---

### Task 6: Doku und Version

**Files:**
- Modify: `docs/contract.md` (neuer Abschnitt `### Events (`/api/rflgd/events`, `createEventPublisher`)` unter „Interop“
  vor „Checking an app“; „Checking an app“ um `eventsSecret` ergänzen)
- Modify: `README.md` („Changes in 3.0“: Absatz `3.0.0-alpha.2`; „Entry points“: `./events`)
- Modify: `package.json` (`version: "3.0.0-alpha.2"`)

- [ ] **Step 1: `docs/contract.md`**: Umschlag (Felder, `rflgdtenant` setzt die Plattform), Route-Tabelle (401/400/200
  `delivered|duplicate|ignored`/410/500/503/405), Header `X-Rflgd-Signature` und `X-Rflgd-Delivery`, Fenster 300 s,
  `RFLGD_EVENTS_SECRET`, Entdopplung im Prozessspeicher 24 h mit Hinweis auf mehrere Instanzen, Route ohne Session
  und außerhalb des Auth-Gates, Codebeispiel Route-Datei mit `onEvent`, Senden (`publish`, 202/400/403, höchstens 100),
  Nachholen (`fetchEvents`), Verweis auf Base `docs/INTEGRATION.md` „Interop: Ereignisse“.
- [ ] **Step 2: `README.md`**: Beispiel Route-Datei mit `onEvent`, Beispiel `createEventPublisher().publish(...)`, Hinweis
  `EndSubscription` → 410, Entry-Zeile `@reflagged/shell/events`.
- [ ] **Step 3: Version** `3.0.0-alpha.2`.
- [ ] **Step 4: Verify** `pnpm test && pnpm typecheck && pnpm build`.
- [ ] **Step 5: Commit** `docs(contract): describe the events route and helpers` und
  `chore(release): 3.0.0-alpha.2`.

---

## Nicht in diesem Paket

- Abo-Verwaltung (`/api/platform/subscriptions`), Botspawn (2.3), Test-App (2.4), Abnahme (2.5).
- Persistente Entdopplung über Instanzen hinweg (App-Sache; Doku nennt es).
- `ref.parse`/`ref.build`, `/api/rflgd/resolve`, Release 3.0.0, Fan-out (3.1).

## Abweichungswünsche am Ereignis-Vertrag (für Paket 2.1)

- Antwort der Empfangsroute auf eine bekannte `id` ist 200 `{ status: "duplicate" }`; die Plattform wertet jedes 2xx als
  zugestellt (kein eigener Code nötig).
- Fehlerrumpf der Plattform bei 400/403 bitte als `{ error: { code, message } }` wie bei `/api/notifications`, damit
  `EventError.code` den Plattform-Code trägt; sonst fällt der Helfer auf `invalid_event` / `insufficient_scope` zurück.
- Signatur-Header darf mehrere `v1=`-Teile tragen (Secret-Rotation); der Empfänger akzeptiert jeden passenden.
