import { protectedResourceMetadata } from './auth/platform-token'
import { describeInteropContract } from './interop-contract-conformance'

/** A host app wired the way the README shows: the core handler at the contract's path. */
async function handle(req: Request): Promise<Response> {
  if (new URL(req.url).pathname === '/.well-known/oauth-protected-resource') {
    return protectedResourceMetadata(req, {
      resource: 'https://app.example.test',
      issuer: 'https://id.example.test/oidc',
      scopesSupported: ['read'],
    })
  }
  return new Response(null, { status: 404 })
}

// Trailing slashes on purpose: the suite normalises them like the helpers do.
describeInteropContract({ handle, origin: 'https://app.example.test/', issuer: 'https://id.example.test/oidc/' })
