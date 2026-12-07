import type { ReactNode } from 'react'
import { loadTenantThemeCss, TENANT_THEME_STYLE_HREF, tenantThemeContext } from '../core/tenant-theme'

/**
 * The palette as a `<style>` React hoists into `<head>`, so it is part of the
 * first paint and stays across client navigation. Rendering only; the loading
 * happens in `TenantThemeStyle`.
 */
export function TenantPaletteStyle({ css, children }: { css: string | null; children?: ReactNode }) {
  return (
    <>
      {css ? (
        <style href={TENANT_THEME_STYLE_HREF} precedence="rflgd-tenant">
          {css}
        </style>
      ) : null}
      {children}
    </>
  )
}

/**
 * Server component: renders the palette of the instance's tenant into the
 * page, before the first paint and whoever is signed in. Without a booking
 * (`RFLGD_TENANT_SLUG`) or when the platform does not answer it renders
 * nothing and the app keeps its fallback tokens.
 *
 * Takes `children` so Payload can mount it as an admin provider; other props
 * Payload passes are ignored.
 */
export async function TenantThemeStyle({ children }: { children?: ReactNode }) {
  const ctx = tenantThemeContext()
  const css = ctx ? await loadTenantThemeCss(ctx) : null
  return <TenantPaletteStyle css={css}>{children}</TenantPaletteStyle>
}
