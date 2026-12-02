import { NextResponse } from 'next/server.js'

import { protectedResourceMetadata } from '../../core/auth/platform-token'
import { protectedResourceContext, toNextResponse } from '../context'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** `GET /.well-known/oauth-protected-resource` (RFC 9728) for the app the environment describes. */
export async function GET(req: Request): Promise<NextResponse> {
  const ctx = protectedResourceContext()
  if (!ctx) return NextResponse.json({ error: 'oidc-not-configured' }, { status: 503 })
  return toNextResponse(protectedResourceMetadata(req, ctx))
}
