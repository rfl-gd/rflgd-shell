import { NextResponse } from 'next/server.js'

import { receiveEvent } from '../../core/events/receiver'
import { toNextResponse } from '../context'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** `POST /api/rflgd/events`: the platform delivers one event, signed with `RFLGD_EVENTS_SECRET`. */
export async function POST(req: Request): Promise<NextResponse> {
  const secret = process.env.RFLGD_EVENTS_SECRET ?? ''
  if (!secret) return NextResponse.json({ error: 'events-not-configured' }, { status: 503 })
  return toNextResponse(await receiveEvent(req, { secret }))
}
