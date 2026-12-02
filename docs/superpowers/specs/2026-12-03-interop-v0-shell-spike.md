# Interop V0, Paket 0.3: Spike der Shell-Helfer (2026-12-03)

Gehört zu: Interop-Design `2026-12-02-reflagged-interop-contract-design.md` (Abschnitte 5.1, 5.2, 5.5),
Programmplan Welle V0, Paket 0.3. Code: `src/core/auth/platform-token.ts`, `src/core/auth/issuer-keys.ts`,
Tests `src/core/auth/platform-token.test.ts`. Noch nicht exportiert; die Umsetzung folgt dem Plan
`docs/superpowers/plans/2026-12-03-interop-v0-shell-helpers.md`.

## Was der Spike zeigt

Alle drei Helfer laufen gegen einen In-Process-Issuer (eigenes RS256-Schlüsselpaar aus `jose`, Discovery,
JWKS, Token-Endpunkt und Ziel-App über ein gestubbtes `fetch`). 26 Tests, offline, deterministisch.

**a) `exchangeToken(session, resourceUrl)`** sendet `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`,
`subject_token` = Access-Token der Shell-Session, `subject_token_type=urn:ietf:params:oauth:token-type:access_token`,
`resource` = normalisierte Ziel-URL (RFC 8707: absolut, ohne Query, Fragment und Schluss-Slash) mit
HTTP-Basic-Auth des Modul-Clients an `{issuer}/token`. Das JWT wird je Modul-Client, Person (`sub`), Resource
und Scope zwischengespeichert, bis 30 s vor `exp` (aus `expires_in`, sonst 300 s). `fetchAsPerson(session,
resourceUrl, input, init)` setzt den Bearer und tauscht bei 401 der Ziel-App genau einmal neu; 403 und andere
Fehler bleiben, das Token auch. Absagen der Plattform kommen als `TokenRequestError` mit `status` und `code`
(`invalid_grant`, `invalid_target`) an, wie bei `createClientCredentials`.

**b) `verifyPlatformToken(req, { audience })`** prüft Signatur gegen die JWKS der Discovery, `iss`, `aud` =
Basis-URL der App (Schluss-Slash gleichgültig), `exp`, Pflicht-Claims `sub`, `azp`, `org_slug`; optional
`requiredScope`. Erfolg: `PlatformPrincipal { sub, orgSlug, orgRole, scope[], azp, claims }`. Sonst eine
fertige `Response`: 401 mit `WWW-Authenticate: Bearer resource_metadata="https://app/.well-known/oauth-protected-resource"`
(RFC 9728 §5.1), bei ungültigem Token zusätzlich `error="invalid_token"`, bei fehlendem Scope 403
`insufficient_scope`. Unbekannte `kid` lösen einen JWKS-Refetch aus (höchstens einmal pro Minute).

**c) `protectedResourceMetadata(req, { resource, issuer, scopesSupported })`** liefert
`{ resource, authorization_servers: [issuer], scopes_supported, bearer_methods_supported: ["header"] }`,
`Cache-Control: public, max-age=3600`, 405 für andere Methoden als GET/HEAD.

## Befunde

1. **`createRemoteJWKSet` aus jose 5 scheidet aus.** Es holt die Keys über `node:https`, nicht über
   `fetch`: in Tests nicht stubbar, und es kennt die Discovery nicht. Die Shell hatte dafür schon im
   Back-Channel-Logout einen eigenen Verifier (Discovery per `oauth4webapi`, JWKS per `fetch`,
   `createLocalJWKSet`, Refetch bei unbekannter `kid` höchstens einmal pro Minute, Cache je Prozess und Issuer
   unter einem `Symbol.for`). Der Spike zieht ihn nach `src/core/auth/issuer-keys.ts`; Back-Channel-Logout
   und `verifyPlatformToken` teilen jetzt denselben Key-Cache. Die 18 Logout-Tests laufen unverändert.
2. **JWKS-Pfad:** nicht geraten, sondern aus `jwks_uri` der Discovery (`{issuer}/.well-known/openid-configuration`).
   Beim `oidc-provider` der Base ist das `{issuer}/jwks`.
3. **Cache-Schlüssel reicht `sub` + `resource`.** Eine Modul-Instanz bedient einen Tenant und einen Client
   (Design 5.1); das getauschte Token trägt nur die Stellung der Person in diesem Tenant. Der Schlüssel
   enthält zusätzlich Client-ID und Scope, damit zwei `createTokenExchange`-Instanzen in einem Prozess (Tests,
   Mehrfach-Clients) und gescopte Anfragen sich nicht vermischen. Prozessspeicher je Instanz genügt: bei
   5 Minuten Laufzeit lohnt kein geteilter Store.
4. **Abgelaufenes Subject-Token:** `exchangeToken` frischt die Session nicht selbst auf. Die Plattform
   antwortet dann `invalid_grant`; der Aufrufer macht das, was `shellInfo` heute tut (`sessions.refresh`,
   `sessions.save`). Der Plan hält die Signatur `exchangeToken(session, resourceUrl)` aus dem Design und
   dokumentiert das Rezept; ein Refresh im Helfer bräuchte `req` und den Store und gehört in eine spätere
   Next-Komfortschicht.
5. **Zwei gleiche JWTs in derselben Sekunde** sind bei RS256 byteidentisch (deterministische Signatur). Die
   Base sollte `jti` setzen; der Test-Issuer tut es.
6. **Veröffentlichung einer Alpha:** `publish.yml` führt `npm publish --access public` ohne `--tag` aus, eine
   `3.0.0-alpha.1` würde zum npm-`latest` und von Renovate in alle Konsumenten gezogen. `fan-out.yml` bricht
   bei einer Version, die nicht `x.y.z` ist, mit Fehler ab (statt sauber zu überspringen). Beides regelt der
   Plan.

## Abweichungswünsche am JWT-Vertrag (für Paket 0.2, Base)

- `typ: "at+jwt"` im JWS-Header (RFC 9068), damit Verifier den Typ pinnen können; `kid` immer gesetzt.
- Antwort des Token-Endpunkts mit `issued_token_type: "urn:ietf:params:oauth:token-type:jwt"`, `token_type:
  "Bearer"` und `expires_in` (RFC 8693 §2.2.1). Ohne `expires_in` nimmt die Shell 300 s an.
- `aud` als String gleich dem übergebenen `resource` nach Normalisierung (absolute URL, kein Query, kein
  Fragment, kein Schluss-Slash); die Base soll denselben Vergleich anwenden, sonst scheitert die `aud`-Prüfung an
  einem Slash.
- `scope` als leerzeichengetrennter String (RFC 8693 §2.2.1), nicht als Array.
- `jti` je Token; `iat` gesetzt.
- Fehlercodes: `invalid_grant` für ein abgelaufenes oder widerrufenes Subject-Token, `invalid_target` wenn die
  Person keinen Zugang zur Ziel-App hat oder die Apps nicht dieselbe Buchung teilen (RFC 8693 §2.2.2),
  `invalid_scope` für einen Scope außerhalb von `tools.uses`.
- Klärung: Das Design nennt `tenant` **und** `org_slug` im Token. Die Shell verlangt nur `org_slug`; falls
  `tenant` ein eigener Claim wird, bitte mit Slug-Wert und als Pflicht-Claim im Vertrag nachtragen.
- `org_role` ist optional in der Prüfung; wenn die Base Impersonation abbildet, bitte den Claim-Namen (`act`
  nach RFC 8693 §4.1 oder wie im ID-Token) vor 0.4 festlegen, Memory will die handelnde Person protokollieren.

## Stand nach Umsetzung (2026-12-02, PR #29)

Der Spike-Text oben beschreibt den Stand vor der Umsetzung; verbindlich sind jetzt `docs/contract.md`
(Abschnitt „Interop“) und der Code. Abweichungen gegenüber dem Spike:

- Die Helfer sind exportiert: `@reflagged/shell/interop` (auch `./core`), Next-Route unter
  `@reflagged/shell/api/oauth-protected-resource`, `describeInteropContract` in `./testing`.
- `createTokenExchange(options)` liest den Modul-Client aus Optionen oder `OIDC_*`-Env wie `createModuleSettings`;
  Cache-Schlüssel ist Issuer + Client-ID + `sub` + `resource` + Scope; gleichzeitige Tauschanfragen teilen sich
  eine Plattform-Anfrage; Netzwerkfehler und die 5-s-Deadline kommen als `TokenRequestError` mit `status` 0 und
  Code `network`; die Deadline gilt nur für die Plattform, nicht für den Zielaufruf.
- `fetchAsPerson` wiederholt nach 401 nicht, wenn der Body ein `ReadableStream` ist.
- `verifyPlatformToken` pinnt `alg` RS256 und `typ` `at+jwt`, toleriert 30 s Uhrversatz auf `exp`, nimmt
  `audience` als String oder Liste (Resource darf einen Pfad tragen), reicht `rflgd_app`/`email`/`name` als
  `app`/`email`/`name` und `act.sub` als `actor` durch; `scope` ist `string[] | null` (null ohne Claim, dann wird
  `requiredScope` nicht erzwungen). Die Challenge-URL kommt immer aus der Origin der ersten Audience.
- Die Abweichungswünsche an die Base sind in der Vertragspräzisierung (Ergänzung 1 und 2) entschieden: kein
  `tenant`-Claim, `org_slug` ist der Tenant; Impersonation als `act`; `scope` in V0 unverändert durchgereicht.
