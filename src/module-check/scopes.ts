/** Opts a client into per-org group claims (`org_role`, `org_slug`, `accessible_services`). */
export const MEMBERSHIPS_SCOPE = 'rflgd:memberships'

/** Scopes a module repository may request in `rflgd.json` (rflgd-base `MODULE_SCOPES`). */
export const MODULE_SCOPES: readonly string[] = [
  'openid',
  'profile',
  'email',
  'offline_access',
  MEMBERSHIPS_SCOPE,
]
