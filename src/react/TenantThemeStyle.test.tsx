import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TenantPaletteStyle, TenantThemeStyle } from './TenantThemeStyle'

const CSS = ':root{--brass-700:91 33 182;--rflgd-brand-primary:#6D28D9;}'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('TenantPaletteStyle', () => {
  it('renders the palette as a hoisted style the client hook recognises', () => {
    const html = renderToString(
      <TenantPaletteStyle css={CSS}>
        <main>app</main>
      </TenantPaletteStyle>,
    )
    expect(html).toContain('data-href="rflgd-tenant-theme"')
    expect(html).toContain(CSS)
    expect(html.indexOf(CSS)).toBeLessThan(html.indexOf('<main>'))
  })

  it('renders only the children without a palette', () => {
    expect(renderToString(<TenantPaletteStyle css={null}>app</TenantPaletteStyle>)).toBe('app')
  })
})

describe('TenantThemeStyle', () => {
  it('loads the palette of the booked tenant from the platform', async () => {
    vi.stubEnv('OIDC_ISSUER', 'https://app.rfl.gd/oidc')
    vi.stubEnv('RFLGD_TENANT_SLUG', 'mrk')
    const fetchMock = vi.fn(async (_url: string) => new Response(CSS))
    vi.stubGlobal('fetch', fetchMock)

    const html = renderToString(await TenantThemeStyle({ children: 'app' }))

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://app.rfl.gd/api/branding/theme.css?tenant=mrk')
    expect(html).toContain(CSS)
    expect(html).toContain('app')
  })

  it('renders nothing of its own outside a booking', async () => {
    vi.stubEnv('OIDC_ISSUER', 'https://app.rfl.gd/oidc')
    vi.stubEnv('RFLGD_TENANT_SLUG', '')
    vi.stubEnv('TENANT_SLUG', '')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(renderToString(await TenantThemeStyle({ children: 'app' }))).toBe('app')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
