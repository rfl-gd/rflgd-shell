# Interop V3 Shell-Verweise (Paket 3.1) – Implementation Plan

**Goal:** `@reflagged/shell` 3.0.0 (final) exportiert `parseRef`/`buildRef`/`isCanonicalKind` (`./refs`), die
Auflösungsroute `GET /api/rflgd/resolve` mit Token-Prüfung und Handler-Registrierung je `kind`, den Client
`resolveRef(session, ref)` (`./interop`) und vervollständigt `describeInteropContract` um alle drei Pflichtrouten.

**Architecture:** Verweise liegen in `src/core/refs/` (framework-frei): `ref.ts` (Format, `parseRef`, `buildRef`,
`isCanonicalKind`, `RefError`), `resolve.ts` (`resolveRefRequest(req, ctx)` über `verifyPlatformToken`, Registry
`onResolve(kind, handler)` auf `globalThis` wie `onEvent`), `client.ts` (`resolveRef`: Basis-URL der Ziel-App aus
`{platform}/api/shell/me` der Person, Tausch über `createTokenExchange`, `fetchAsPerson`, Cache 60 s). Next-Wrapper
`src/next/api/rflgd-resolve.ts` liest `NEXT_PUBLIC_RFLGD_APP_KEY` und den Protected-Resource-Kontext; Legacy-Entries
`./refs` und `./api/rflgd-resolve` wie bei `./events` und `./api/rflgd-events`.

**Spec:** Interop-Design `/Users/weller/.orca/bots/reflagged/docs/2026-12-02-reflagged-interop-contract-design.md`
(5.4, 5.5, 8), Auftrag Paket 3.1 (Verweisformat, Statuswege, Schlüsselarten). Nachtrag `shell-backlog.md`
(aud mit Schluss-Slash) ist seit alpha.2 erledigt.

## Vertrag

- Verweis `rflgd://<tenant-slug>/<app-key>/<kind>/<id>`; tenant/app `[a-z0-9-]+`, kind `[a-z0-9_-]+`, id
  URL-kodiert, nicht leer, ohne `/`, `?`, `#`. Genau vier Segmente, kein Schluss-Slash.
- Kanonische Schlüsselarten: `customer`, `person`, `project` (`CANONICAL_KINDS`, `isCanonicalKind`).
- `GET {app}/api/rflgd/resolve?ref=<ref>` mit getauschtem Plattform-JWT (Audience = Basis-URL der App):
  200 `{ ref, kind, title, url, summary?, updatedAt? }`; 401 ohne gültiges Token (RFC 9728-Challenge);
  400 `invalid_ref` (kein oder ungültiger Verweis), `foreign_tenant` (`org_slug` ≠ Tenant), `foreign_app`
  (App ≠ `NEXT_PUBLIC_RFLGD_APP_KEY`); 404 `not_found` ohne Handler für die Art oder ohne Treffer (unbekannt und
  ohne Recht sind nicht unterscheidbar); 500 `handler_failed`; 405 andere Methoden.
- Reihenfolge: Token → Verweis → Tenant → App → Handler. Ein Aufrufer ohne Token erfährt nichts über Verweise.

## Tasks

- [x] `src/core/refs/ref.ts` + `ref.test.ts`: `parseRef`, `buildRef`, `isCanonicalKind`, Grenzfälle (Kodierung,
  Großschreibung, Leerstellen, fünf Segmente, Schluss-Slash, kaputtes `%`).
- [x] `src/core/refs/resolve.ts` + `resolve.test.ts`: alle Statuswege gegen gestubbten Issuer (JWKS wie in
  `platform-token.test.ts`).
- [x] `src/core/refs/client.ts` + `client.test.ts`: `resolveRef` mit gestubbtem Tausch, `/api/shell/me` und Ziel;
  Cache 60 s, lokale Tenant-Prüfung, unbekannte App, 404 → `null`.
- [x] `src/next/api/rflgd-resolve.ts` + Test (503 ohne Konfiguration, 401 ohne Token), Entries `./refs`,
  `./api/rflgd-resolve`, `./interop` um `resolveRef`, `./core` und `./next` ergänzen; `package.json` exports,
  `tsup.config.ts` legacyPaths.
- [x] `describeInteropContract`: `eventsSecret` und `platformToken` Pflicht; Resolve 401 ohne Token, 400 bei
  fremdem Tenant; Suite-Test mit Minimal-Handler.
- [x] Version 3.0.0, README „Changes in 3.0" abschließen (Verweise, Pflichtrouten je App), `docs/contract.md`
  Abschnitt Refs und „Checking an app"; fan-out prüfen (3.0.0 ist normale Version, Bump nur package.json/Lockfile).
