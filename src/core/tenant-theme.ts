/**
 * The branding of the instance's tenant: the tenant that booked this app, not
 * the organisation the signed-in person has active. A platform admin signed in
 * to a customer instance sees the customer's palette, like the customer does.
 *
 * The platform injects the tenant's slug into every booking
 * (`RFLGD_TENANT_SLUG`, also as `TENANT_SLUG`) and serves its palette publicly
 * at `<platform>/api/branding/theme.css?tenant=<slug>`.
 */

/** `href` of the server-rendered palette `<style>`; React writes it as `data-href`. */
export const TENANT_THEME_STYLE_HREF = 'rflgd-tenant-theme'

const CACHE_TTL_MS = 5 * 60 * 1000
const RETRY_AFTER_FAILURE_MS = 30 * 1000
const FETCH_TIMEOUT_MS = 2000

/** The platform's tenant slug rule (rflgd-base `theme.css` route). */
const TENANT_SLUG = /^[a-z][a-z0-9-]{1,30}$/

/**
 * What the platform's `theme.css` contains: one `:root` rule of custom
 * properties. Anything else is not rendered, so a broken or hijacked response
 * cannot close the `<style>` element or style more than the palette.
 */
const THEME_CSS = /^:root\{(?:--[a-z0-9-]+:[^;{}<>\\]*;)+\}$/i

export type TenantThemeContext = { platformUrl: string; tenantSlug: string }

type Env = Record<string, string | undefined>

function processEnv(): Env {
  return typeof process === 'undefined' ? {} : process.env
}

/** The slug of the tenant that booked this instance, or null outside a booking (local development). */
export function instanceTenantSlug(env: Env = processEnv()): string | null {
  const slug = (env.RFLGD_TENANT_SLUG || env.TENANT_SLUG || '').trim()
  return TENANT_SLUG.test(slug) ? slug : null
}

/** Platform URL and instance tenant from the environment, or null when either is missing. */
export function tenantThemeContext(env: Env = processEnv()): TenantThemeContext | null {
  const issuer = env.OIDC_ISSUER?.trim()
  const tenantSlug = instanceTenantSlug(env)
  if (!issuer || !tenantSlug) return null
  return { platformUrl: issuer.replace(/\/oidc\/?$/, ''), tenantSlug }
}

export function tenantThemeUrl({ platformUrl, tenantSlug }: TenantThemeContext): string {
  const url = new URL('/api/branding/theme.css', platformUrl)
  url.searchParams.set('tenant', tenantSlug)
  return url.toString()
}

/** The tenant a platform `themeCssUrl` belongs to, or null for anything else. */
export function tenantSlugOfThemeUrl(themeCssUrl: string | null | undefined): string | null {
  if (!themeCssUrl) return null
  try {
    return new URL(themeCssUrl).searchParams.get('tenant')
  } catch {
    return null
  }
}

export function isTenantThemeCss(css: string): boolean {
  return THEME_CSS.test(css)
}

/**
 * Which stored image becomes the favicon.
 *
 * The mark is the square asset made for small sizes; the wide logo squeezed
 * into 16×16 looks poor but still tells you which tab you are on. A tenant may
 * have neither: then the tab stays blank rather than showing somebody else's
 * logo, which is worse than no icon at all.
 */
export function faviconHref(
  org: { logoMarkUrl?: string | null; logoUrl?: string | null } | null | undefined,
): string | null {
  return org?.logoMarkUrl?.trim() || org?.logoUrl?.trim() || null
}

type OrgBranding = {
  logoMarkUrl?: string | null
  logoUrl?: string | null
  themeCssUrl?: string | null
}

/** Branding of the instance's tenant as the shell info carries it (`instance`). */
export type InstanceBranding = {
  tenantSlug: string
  themeCssUrl: string
  /**
   * Null when the person's active organisation belongs to another tenant: the
   * platform only sends the logos of that organisation, and a foreign logo in
   * the tab is worse than none.
   */
  faviconUrl: string | null
}

/**
 * The palette always follows the instance. The platform's own URL is kept when
 * the active organisation is the instance's tenant, because it carries a
 * version that turns over with the colour.
 */
export function instanceBranding(ctx: TenantThemeContext, org: OrgBranding | null | undefined): InstanceBranding {
  const ownTenant = tenantSlugOfThemeUrl(org?.themeCssUrl) === ctx.tenantSlug
  return {
    tenantSlug: ctx.tenantSlug,
    themeCssUrl: ownTenant && org?.themeCssUrl ? org.themeCssUrl : tenantThemeUrl(ctx),
    faviconUrl: ownTenant ? faviconHref(org) : null,
  }
}

/**
 * Palette stylesheet and favicon the components apply: the instance's when the
 * shell info names it, else, outside a booking, the active organisation's.
 */
export function tenantBranding(
  shell: { instance?: InstanceBranding | null; org?: OrgBranding | null } | null | undefined,
): { themeCssUrl: string | null; faviconUrl: string | null } {
  if (shell?.instance) return { themeCssUrl: shell.instance.themeCssUrl, faviconUrl: shell.instance.faviconUrl }
  return { themeCssUrl: shell?.org?.themeCssUrl ?? null, faviconUrl: faviconHref(shell?.org) }
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>

export type TenantThemeLoaderOptions = {
  fetch?: FetchLike
  now?: () => number
}

/**
 * Loads the palette CSS of a tenant from the platform, cached per process for
 * five minutes, so a colour change reaches the instance within that time.
 * A failed request keeps the last palette and is retried after 30 seconds;
 * without any palette the result is null and the app keeps its fallback tokens.
 */
export function createTenantThemeLoader(
  options: TenantThemeLoaderOptions = {},
): (ctx: TenantThemeContext) => Promise<string | null> {
  const fetchCss: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const now = options.now ?? Date.now
  const cache = new Map<string, { css: string | null; expiresAt: number }>()
  const pending = new Map<string, Promise<string | null>>()

  async function request(url: string): Promise<string | null> {
    try {
      const res = await fetchCss(url, { cache: 'no-store', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (!res.ok) return null
      const css = (await res.text()).trim()
      return isTenantThemeCss(css) ? css : null
    } catch {
      return null
    }
  }

  return async (ctx) => {
    const url = tenantThemeUrl(ctx)
    const cached = cache.get(url)
    if (cached && cached.expiresAt > now()) return cached.css

    let inflight = pending.get(url)
    if (!inflight) {
      inflight = request(url)
        .then((css) => {
          const value = css ?? cached?.css ?? null
          cache.set(url, { css: value, expiresAt: now() + (css ? CACHE_TTL_MS : RETRY_AFTER_FAILURE_MS) })
          return value
        })
        .finally(() => pending.delete(url))
      pending.set(url, inflight)
    }
    return inflight
  }
}

export const loadTenantThemeCss = createTenantThemeLoader()
