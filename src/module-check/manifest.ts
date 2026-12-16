import { z } from 'zod'

import { ModuleRolesSchema } from './role-definition'
import { ModuleSettingsSchema } from './settings-definition'

/** Visibility of a module for a tenant without an override (rflgd-base `ModulePolicies`). */
export const MODULE_VISIBILITY_STATES = ['invisible', 'requestable', 'bookable'] as const

/** Name of an env var the platform writes into an app. */
export const envName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]*$/, 'env var name must be UPPER_SNAKE_CASE')

/**
 * Authoritative shape of a service template manifest.
 *
 * Templates are deliberately **declarative metadata only** — the actual
 * docker-compose / Dockerfile lives in the service repo on GitHub. Coolify
 * pulls the repo via the configured GitHub App, builds it, and redeploys
 * on every push to defaultBranch.
 */
/** One scope word as the token exchange accepts it (RFC 6749 §3.3, restricted). */
export const MCP_SCOPE_WORD = /^[a-z0-9:_.-]+$/

const scopeList = z
  .array(z.string().regex(MCP_SCOPE_WORD, 'scope must match [a-z0-9:_.-]+'))
  .min(1)
  .refine((scopes) => new Set(scopes).size === scopes.length, 'scopes must not repeat')

/** Route of the MCP server inside the app: absolute path, no query, fragment, whitespace or `..`. */
const mcpPath = z
  .string()
  .max(200)
  .regex(/^\/[^\s?#]*$/, 'path must start with / and contain no query, fragment or whitespace')
  .refine((path) => !path.split('/').includes('..'), 'path must not contain ".."')

/** The `tools` block of `rflgd.json`; see `tools` on the manifest below. */
export const ManifestToolsSchema = z
  .object({
    mcp: z
      .object({
        path: mcpPath,
        label: z.string().min(1).max(80),
        scopes: scopeList,
        /** Every tool of the server is read-only; Botspawn then needs no approval per call. */
        toolsReadOnly: z.boolean().optional(),
      })
      .strict()
      .optional(),
    uses: z
      .array(
        z
          .object({
            app: z.string().regex(/^[a-z][a-z0-9-]*$/, 'uses.app must be a module key'),
            scopes: scopeList,
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict()
  .refine((tools) => tools.mcp !== undefined || tools.uses !== undefined, {
    message: 'tools needs mcp or uses',
  })

export type ManifestTools = z.infer<typeof ManifestToolsSchema>

/** `rflgd.<app-key>.<entity>.<verb>`; longer entity paths keep adding segments (events contract V2 §1). */
export const EVENT_TYPE_PATTERN = /^rflgd(\.[a-z0-9-]+){3,}$/

const eventType = z
  .string()
  .max(200)
  .regex(EVENT_TYPE_PATTERN, 'event type must match rflgd.<app-key>.<entity>.<verb>')

/** A file inside the module repository; the module check applies the full `repoPath` rules too. */
const schemaPath = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (path) =>
      !path.includes('://') &&
      !path.startsWith('/') &&
      !path.includes('\\') &&
      path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
    'schema must be a relative path inside the repository',
  )

/**
 * The `events` block of `rflgd.json` (interop contract §5.3): the types this
 * app publishes, each with the JSON schema of its `data`, and the types it
 * subscribes to, optionally with the route the platform delivers to. An app
 * that subscribes only dynamically (Botspawn) declares `subscribe: []`.
 */
export const ManifestEventsSchema = z
  .object({
    publish: z
      .array(z.object({ type: eventType, schema: schemaPath }).strict())
      .min(1)
      .optional(),
    subscribe: z.array(z.object({ type: eventType, path: mcpPath.optional() }).strict()).optional(),
  })
  .strict()
  .refine((events) => events.publish !== undefined || events.subscribe !== undefined, {
    message: 'events needs publish or subscribe',
  })

export type ManifestEvents = z.infer<typeof ManifestEventsSchema>

/** Key kinds the interop contract reserves (§5.4); one provider per tenant and kind. */
export const RESERVED_KEY_KINDS = ['customer', 'person', 'project'] as const
export type ReservedKeyKind = (typeof RESERVED_KEY_KINDS)[number]

export const isReservedKeyKind = (kind: string): kind is ReservedKeyKind =>
  (RESERVED_KEY_KINDS as readonly string[]).includes(kind)

/** A reserved kind, or `<app-key>:<kind>` (the check demands the module's own key as prefix). */
export const KEY_KIND_PATTERN = /^(?:[a-z][a-z0-9-]*:)?[a-z0-9_-]+$/

const keyKind = z
  .string()
  .max(120)
  .regex(KEY_KIND_PATTERN, 'key kind must be a reserved kind or <app-key>:<kind>')
  .refine(
    (kind) => kind.includes(':') || isReservedKeyKind(kind),
    'a key kind without app prefix must be one of customer, person, project',
  )

/**
 * The `keys` block of `rflgd.json` (interop contract §5.4): the canonical keys
 * this app provides and resolves (`GET /api/rflgd/resolve` for these kinds).
 */
export const ManifestKeysSchema = z
  .object({
    provides: z
      .array(keyKind)
      .min(1)
      .max(20)
      .refine((kinds) => new Set(kinds).size === kinds.length, 'keys.provides must not repeat'),
  })
  .strict()

export type ManifestKeys = z.infer<typeof ManifestKeysSchema>

export const ServiceTemplateManifestSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .regex(/^[a-z][a-z0-9-]*$/, 'key must be lowercase kebab-case'),
    name: z.string().min(1),
    tagline: z.string().max(120).optional(),
    description: z.string().optional(),
    /** URL or path under public/ — rendered in catalog tiles + AppShell. */
    logoUrl: z.string().optional(),
    /** Lucide component name (e.g. "Brain") shown as the module's icon. */
    icon: z
      .string()
      .regex(/^[A-Z][A-Za-z0-9]*$/, 'icon must be a Lucide component name')
      .optional(),
    /** Path to an image file in the module repository; validated, not displayed yet. */
    logo: z.string().optional(),
    /** Optional gallery for the future product detail view. */
    screenshots: z
      .array(
        z.object({
          url: z.string(),
          caption: z.string().optional(),
        }),
      )
      .optional(),
    /** Free-form taxonomy labels for filtering catalog tiles. */
    categories: z.array(z.string()).optional(),

    /**
     * Inhalt der Modul-Detailseite. Vollstaendig optional, und die Seite
     * laesst jeden fehlenden Abschnitt weg — ein Manifest, das nichts davon
     * kennt, bleibt gueltig und ergibt eine kurze, aber vollstaendige Seite.
     *
     * Vorlage sind die Produktseiten auf rfl.gd. Bewusst NICHT dort
     * abgeholt: das Markup der Webseite waere eine zerbrechliche Kopplung,
     * und Module ohne Webseite (7 von 10 am 09.09.2026) haetten nichts.
     * Preise stehen hier absichtlich nicht — die gehoeren ins Gespraech.
     */
    content: z
      .object({
        /** Ablauf in der Reihenfolge, in der er passiert. */
        steps: z
          .array(z.object({ title: z.string().min(1), body: z.string().min(1) }))
          .max(6)
          .optional(),
        /** Was das Modul kann — kurze Punkte zum Ueberfliegen. */
        features: z
          .array(z.object({ title: z.string().min(1), body: z.string().optional() }))
          .max(12)
          .optional(),
        /** Wo es wirkt: Abteilung oder Rolle plus ein Halbsatz. */
        useCases: z
          .array(z.object({ title: z.string().min(1), body: z.string().optional() }))
          .max(9)
          .optional(),
        /** Die Fragen, die vor einer Buchung wirklich gestellt werden. */
        faq: z
          .array(z.object({ question: z.string().min(1), answer: z.string().min(1) }))
          .max(10)
          .optional(),
      })
      .optional(),

    /**
     * Slug of the tenant a private (customer-specific) module belongs to,
     * merged in from the registry's `ownerTenant`. Absent → global module.
     */
    owner: z
      .string()
      .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, 'owner must be a tenant slug')
      .optional(),

    /** GitHub source — owner/repo (e.g. "rfl-gd/contentcreator"). */
    repository: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'repository must be "owner/repo"'),
    defaultBranch: z.string().min(1).default('main'),
    /** Path to the Coolify-flavoured docker-compose inside the repo. */
    composeLocation: z.string().min(1).default('docker-compose.coolify.yml'),
    /**
     * Coolify build pack for the application. Keep at "dockercompose" for
     * services that ship a compose file; "dockerfile" if they only have one.
     */
    buildPack: z.enum(['dockercompose', 'dockerfile', 'nixpacks']).default('dockercompose'),

    /** Service label, used as the leading subdomain → "{label}.{tenantSlug}.{RFLGD_DOMAIN}". */
    subdomainSuffix: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,30}$/, 'subdomainSuffix must be a lowercase DNS label'),
    /** Internal port the service listens on (used as ports_exposes). */
    port: z.number().int().positive().default(3000),
    /**
     * For dockercompose build packs: which service inside the compose
     * file gets the public domain. Defaults to "app".
     */
    composeServiceName: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/, 'composeServiceName must match [A-Za-z0-9_-]+')
      .default('app'),

    env: z
      .object({
        required: z.array(z.string()).optional(),
        optional: z.array(z.string()).optional(),
        /**
         * Platform-secret passthrough: map of instance env var name →
         * rflgd-base process.env name. renderEnv() copies the platform
         * value into the instance env at provisioning time. Lets shared
         * infrastructure credentials (e.g. a service-family's dedicated
         * LiteLLM admin key or Coolify API token) reach per-tenant
         * instances without ever living in the public service repo.
         * Missing platform vars are skipped with a warning.
         */
        platform: z.record(z.string(), z.string().min(1)).optional(),
        /**
         * Secrets the platform generates once at first provisioning, by name.
         * `hex32` = 32 random bytes as 64 hex chars (Langfuse ENCRYPTION_KEY),
         * `base64url32` = 32 random bytes base64url. Never regenerated on
         * re-provision, because re-provision does not push renderEnv().
         */
        generated: z.record(z.string(), z.enum(['hex32', 'base64url32'])).optional(),
      })
      .optional(),

    /**
     * LLM access via the central LiteLLM proxy. When present, provisioning
     * lazily ensures a per-tenant LiteLLM team, mints a per-booking key, and
     * injects it into the deployed app: `apiKeyEnv` ← the key (sk-…),
     * `baseUrlEnv` ← the OpenAI-compatible proxy URL (…/v1). Absent → the
     * app gets no key (non-LLM service). The proxy grants all models.
     */
    llm: z
      .object({
        apiKeyEnv: envName,
        baseUrlEnv: envName,
      })
      .optional(),

    /**
     * Langfuse tracing. When present and the tenant runs a Langfuse instance,
     * the booking gets its own Langfuse project; keys and URL land in the app
     * env under these names. Absent → the service is never traced.
     */
    langfuse: z
      .object({
        publicKeyEnv: envName,
        secretKeyEnv: envName,
        baseUrlEnv: envName,
      })
      .optional(),

    /**
     * Company knowledge from the tenant's Corporate Memory. When present and
     * the tenant has Corporate Memory booked, the platform creates an app
     * contract for this booking inside that instance and writes its MCP URL
     * and credentials into the app env under these names. `nameEnv` receives
     * `name` (the label the app shows for the connection). `writeSource` lets
     * the app write into its own Corporate Memory source. Absent → no link.
     */
    companyKnowledge: z
      .object({
        urlEnv: envName,
        clientIdEnv: envName,
        clientSecretEnv: envName,
        nameEnv: envName.optional(),
        name: z.string().min(1).optional(),
        writeSource: z
          .object({
            key: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/, 'writeSource.key must be snake_case'),
            label: z.string().min(1),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),

    /**
     * Interop tools (contract §5.2). `mcp` is the MCP server this app offers
     * to the tenant's agents: the platform registers `{app}{path}` in the
     * tenant's Corporate Memory and Botspawn once both are booked. `uses`
     * names the foreign apps this app calls via token exchange and with which
     * scopes; the exchange refuses anything outside it (`invalid_scope`).
     * Both are permissions a platform admin approves. Absent → no tools.
     */
    tools: ManifestToolsSchema.optional(),

    /**
     * Interop events (contract §5.3). `publish` lists the types this app sends
     * with a schema file for `data`; `subscribe` lists the types the platform
     * delivers to it. Both are permissions a platform admin approves.
     */
    events: ManifestEventsSchema.optional(),

    /**
     * Interop keys (contract §5.4): the canonical key kinds this app provides.
     * Reserved kinds (`customer`, `person`, `project`) get at most one active
     * provider per tenant (`tenant-key-providers`); `<app-key>:<kind>` names
     * a kind of the app's own. Every kind is a permission a platform admin
     * approves.
     */
    keys: ManifestKeysSchema.optional(),

    /**
     * Platform-owned infrastructure (Langfuse). Never in the catalog, never
     * bookable through the API, never in the app switcher, and only platform
     * admins pass the OIDC gate for it.
     */
    internal: z.boolean().default(false),

    /** Extra OIDC redirect paths for apps with a fixed callback (Langfuse: NextAuth `custom`). */
    oidcCallbackPaths: z.array(z.string().startsWith('/')).default([]),

    /**
     * Path of the module's OIDC Back-Channel Logout route (`@reflagged/shell`:
     * `/api/oidc/backchannel-logout`). Provisioning registers it on the client;
     * without it the module gets no logout push.
     */
    oidcBackchannelLogoutPath: z.string().startsWith('/').optional(),

    /**
     * How visible the product is to a tenant without an override of its own,
     * merged in from the registry's `defaultVisibility`.
     *
     * Only a *default*: a tenant override in `module-policies` beats it, and
     * `active === false` beats both.
     */
    defaultVisibility: z.enum(MODULE_VISIBILITY_STATES).optional(),

    /**
     * Per-tenant settings the base stores and renders for this module (see
     * `@/lib/module-settings`). The module reads them via `@reflagged/shell/settings`.
     */
    settings: ModuleSettingsSchema.default([]),

    /**
     * Roles the module offers for assignment to users and groups (see
     * `@/lib/directory/role-definition`). `access` is implicit and reserved.
     */
    roles: ModuleRolesSchema.default([]),

    /** Lets a module read the tenant's groups without declaring roles. */
    directoryAccess: z.boolean().default(false),

    /** OIDC scopes minted into the auto-created OIDC client. */
    scopes: z.array(z.string()).default(['openid', 'profile', 'email']),
  })
  .strict()

export type ServiceTemplateManifest = z.infer<typeof ServiceTemplateManifestSchema>
