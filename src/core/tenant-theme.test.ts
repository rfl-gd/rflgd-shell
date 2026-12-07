import { describe, expect, it, vi } from 'vitest'

import {
  createTenantThemeLoader,
  instanceBranding,
  instanceTenantSlug,
  isTenantThemeCss,
  tenantBranding,
  tenantThemeContext,
  tenantThemeUrl,
} from './tenant-theme'

const CSS = ':root{--brass-50:250 245 255;--brass-700:91 33 182;--rflgd-brand-primary:#6D28D9;}'
const ctx = { platformUrl: 'https://app.rfl.gd', tenantSlug: 'mrk' }

describe('instance tenant', () => {
  it('reads the slug the platform injects into every booking', () => {
    expect(instanceTenantSlug({ RFLGD_TENANT_SLUG: 'mrk' })).toBe('mrk')
    expect(instanceTenantSlug({ TENANT_SLUG: 'acme-gmbh' })).toBe('acme-gmbh')
    expect(instanceTenantSlug({ RFLGD_TENANT_SLUG: 'mrk', TENANT_SLUG: 'other' })).toBe('mrk')
  })

  it('is null outside a booking or for a value that is no slug', () => {
    expect(instanceTenantSlug({})).toBeNull()
    expect(instanceTenantSlug({ RFLGD_TENANT_SLUG: '' })).toBeNull()
    expect(instanceTenantSlug({ RFLGD_TENANT_SLUG: 'MRK' })).toBeNull()
    expect(instanceTenantSlug({ RFLGD_TENANT_SLUG: 'mrk&x=1' })).toBeNull()
  })

  it('takes the platform from the issuer', () => {
    expect(tenantThemeContext({ OIDC_ISSUER: 'https://app.rfl.gd/oidc', RFLGD_TENANT_SLUG: 'mrk' })).toEqual(ctx)
    expect(tenantThemeContext({ OIDC_ISSUER: 'https://app.rfl.gd/oidc' })).toBeNull()
    expect(tenantThemeContext({ RFLGD_TENANT_SLUG: 'mrk' })).toBeNull()
  })

  it('points at the public palette route of the platform', () => {
    expect(tenantThemeUrl(ctx)).toBe('https://app.rfl.gd/api/branding/theme.css?tenant=mrk')
  })
})

describe('instanceBranding', () => {
  const mrkOrg = {
    themeCssUrl: 'https://app.rfl.gd/api/branding/theme.css?tenant=mrk&v=abc123',
    logoMarkUrl: 'https://app.rfl.gd/api/media/file/mrk-mark.png',
  }
  const reflaggedOrg = {
    themeCssUrl: 'https://app.rfl.gd/api/branding/theme.css?tenant=reflagged&v=def456',
    logoMarkUrl: 'https://app.rfl.gd/api/media/file/reflagged-mark.png',
  }

  it('keeps the versioned platform URL and the logo for a member of the instance tenant', () => {
    expect(instanceBranding(ctx, mrkOrg)).toEqual({
      tenantSlug: 'mrk',
      themeCssUrl: mrkOrg.themeCssUrl,
      faviconUrl: mrkOrg.logoMarkUrl,
    })
  })

  it('gives a person of another tenant the instance palette and no foreign logo', () => {
    expect(instanceBranding(ctx, reflaggedOrg)).toEqual({
      tenantSlug: 'mrk',
      themeCssUrl: 'https://app.rfl.gd/api/branding/theme.css?tenant=mrk',
      faviconUrl: null,
    })
    expect(instanceBranding(ctx, null).themeCssUrl).toBe('https://app.rfl.gd/api/branding/theme.css?tenant=mrk')
  })
})

describe('tenantBranding', () => {
  it('follows the instance when the shell info names it', () => {
    const instance = { tenantSlug: 'mrk', themeCssUrl: 'https://p/mrk.css', faviconUrl: null }
    expect(
      tenantBranding({ instance, org: { themeCssUrl: 'https://p/own.css', logoMarkUrl: '/own.png' } }),
    ).toEqual({ themeCssUrl: 'https://p/mrk.css', faviconUrl: null })
  })

  it('falls back to the active organisation outside a booking', () => {
    expect(tenantBranding({ org: { themeCssUrl: 'https://p/own.css', logoMarkUrl: '/own.png' } })).toEqual({
      themeCssUrl: 'https://p/own.css',
      faviconUrl: '/own.png',
    })
    expect(tenantBranding(null)).toEqual({ themeCssUrl: null, faviconUrl: null })
  })
})

describe('isTenantThemeCss', () => {
  it('accepts the platform palette', () => {
    expect(isTenantThemeCss(CSS)).toBe(true)
  })

  it('rejects anything that could leave the style element or style more than the palette', () => {
    expect(isTenantThemeCss('')).toBe(false)
    expect(isTenantThemeCss(':root{--a:1;}</style><script>alert(1)</script>')).toBe(false)
    expect(isTenantThemeCss(':root{--a:</style>;}')).toBe(false)
    expect(isTenantThemeCss(':root{--a:1;}body{display:none}')).toBe(false)
    expect(isTenantThemeCss(':root{color:red;}')).toBe(false)
    expect(isTenantThemeCss('<!doctype html><html>')).toBe(false)
  })
})

describe('createTenantThemeLoader', () => {
  function setup(...answers: Array<Response | Error>) {
    let time = 0
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
      const next = answers.shift() ?? new Response(CSS)
      if (next instanceof Error) throw next
      return next
    })
    const load = createTenantThemeLoader({ fetch: fetchMock, now: () => time })
    return { load, fetchMock, advance: (ms: number) => (time += ms) }
  }

  it('loads the palette once and serves it from the cache', async () => {
    const { load, fetchMock } = setup(new Response(`${CSS}\n`))
    expect(await load(ctx)).toBe(CSS)
    expect(await load(ctx)).toBe(CSS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://app.rfl.gd/api/branding/theme.css?tenant=mrk')
  })

  it('shares one request between concurrent renders', async () => {
    const { load, fetchMock } = setup()
    await Promise.all([load(ctx), load(ctx), load(ctx)])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reloads after five minutes, so a colour change arrives', async () => {
    const changed = ':root{--brass-700:1 2 3;}'
    const { load, advance } = setup(new Response(CSS), new Response(changed))
    await load(ctx)
    advance(5 * 60 * 1000 + 1)
    expect(await load(ctx)).toBe(changed)
  })

  it('keeps the last palette when the platform fails', async () => {
    const { load, advance } = setup(new Response(CSS), new Error('offline'), new Response('', { status: 502 }))
    await load(ctx)
    advance(5 * 60 * 1000 + 1)
    expect(await load(ctx)).toBe(CSS)
    advance(30 * 1000 + 1)
    expect(await load(ctx)).toBe(CSS)
  })

  it('answers null without a palette and retries after 30 seconds', async () => {
    const { load, fetchMock, advance } = setup(new Error('offline'), new Response(CSS))
    expect(await load(ctx)).toBeNull()
    expect(await load(ctx)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    advance(30 * 1000 + 1)
    expect(await load(ctx)).toBe(CSS)
  })

  it('does not render a response that is no palette', async () => {
    const { load } = setup(new Response('<html>Bad gateway</html>'))
    expect(await load(ctx)).toBeNull()
  })
})
