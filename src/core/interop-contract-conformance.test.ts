import { protectedResourceMetadata } from './auth/platform-token'
import { receiveEvent } from './events/receiver'
import { describeInteropContract } from './interop-contract-conformance'

const EVENTS_SECRET = 'suite-secret'

/** A host app wired the way the README shows: the core handlers at the contract's paths. */
async function handle(req: Request): Promise<Response> {
  const { pathname } = new URL(req.url)
  if (pathname === '/.well-known/oauth-protected-resource') {
    return protectedResourceMetadata(req, {
      resource: 'https://app.example.test',
      issuer: 'https://id.example.test/oidc',
      scopesSupported: ['read'],
    })
  }
  if (pathname === '/api/rflgd/events') return receiveEvent(req, { secret: EVENTS_SECRET })
  return new Response(null, { status: 404 })
}

// Trailing slashes on purpose: the suite normalises them like the helpers do.
describeInteropContract({
  handle,
  origin: 'https://app.example.test/',
  issuer: 'https://id.example.test/oidc/',
  eventsSecret: EVENTS_SECRET,
})
