import { z } from 'zod'

/**
 * How a module declares its roles in its manifest, next to `settings`.
 *
 * Keys are permanent identifiers: an assignment outlives its declaration and is
 * kept (but grants nothing) when the manifest drops the role. `access` is
 * reserved for "may open the module" and cannot be declared.
 */

export const ACCESS_ROLE = 'access'

export type ModuleRoleDefinition = {
  key: string
  label: string
  description?: string
  default?: boolean
}

const KEY_PATTERN = /^[a-z][a-z0-9-]*$/

const ROLE_SHAPE = {
  key: z.string(),
  label: z.string().min(1),
  description: z.string().optional(),
  default: z.boolean().optional(),
}

const KNOWN_PROPERTIES = new Set(Object.keys(ROLE_SHAPE))

// Passthrough + manual check instead of `.strict()` so the error names the role, not only the property.
const ModuleRoleDefinitionSchema = z
  .object(ROLE_SHAPE)
  .passthrough()
  .superRefine((role, ctx) => {
    if (!KEY_PATTERN.test(role.key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['key'],
        message: `role key ${role.key} must be lowercase letters, digits and dashes`,
      })
    }
    if (role.key === ACCESS_ROLE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['key'],
        message: `role key ${ACCESS_ROLE} is reserved`,
      })
    }
    const unknown = Object.keys(role).filter((property) => !KNOWN_PROPERTIES.has(property))
    if (unknown.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `role ${role.key} has unknown properties: ${unknown.join(', ')}`,
      })
    }
  })
  .transform(
    ({ key, label, description, default: isDefault }): ModuleRoleDefinition => ({
      key,
      label,
      ...(description !== undefined && { description }),
      ...(isDefault !== undefined && { default: isDefault }),
    }),
  )

export const ModuleRolesSchema: z.ZodType<ModuleRoleDefinition[]> = z
  .array(ModuleRoleDefinitionSchema)
  .superRefine((roles, ctx) => {
    const seen = new Set<string>()
    for (const role of roles) {
      if (seen.has(role.key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate role key ${role.key}` })
      }
      seen.add(role.key)
    }
    const defaults = roles.filter((role) => role.default === true).map((role) => role.key)
    if (defaults.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `only one default role allowed, found: ${defaults.join(', ')}`,
      })
    }
  })
