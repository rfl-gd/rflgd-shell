import { NextResponse } from 'next/server.js'

import { resolveRefRequest } from '../../core/refs/resolve'
import { protectedResourceContext, toNextResponse } from '../context'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * `GET /api/rflgd/resolve?ref=<ref>`: resolves a reference to this app for the
 * person behind the caller's platform token. Audience is this app's base URL
 * (as the metadata route publishes it), the app key `NEXT_PUBLIC_RFLGD_APP_KEY`.
 */
export async function GET(req: Request): Promise<NextResponse> {
  const ctx = protectedResourceContext()
  if (!ctx) return NextResponse.json({ error: 'oidc-not-configured' }, { status: 503 })
  const appKey = process.env.NEXT_PUBLIC_RFLGD_APP_KEY ?? ''
  if (!appKey) return NextResponse.json({ error: 'app-key-not-configured' }, { status: 503 })
  return toNextResponse(await resolveRefRequest(req, { audience: ctx.resource, issuer: ctx.issuer, appKey }))
}
