import { z } from 'zod'

/**
 * How a module declares its per-tenant settings in its manifest.
 *
 * Deliberately a small, plain-data format (VS Code / Shopify style) rather
 * than JSON Schema: the base renders every form from it, so each field type
 * here needs a control there. Keys are permanent identifiers — a stored value
 * outlives its declaration and is shown as orphaned instead of being dropped.
 */

export type SettingValue = boolean | number | string

export const EDITABLE_BY = ['platform', 'tenant', 'both'] as const
export type EditableBy = (typeof EDITABLE_BY)[number]

export const SETTING_TYPES = ['boolean', 'select', 'text', 'number', 'secret'] as const
export type SettingType = (typeof SETTING_TYPES)[number]

const KEY_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/

const DefinitionShape = z
  .object({
    key: z.string().regex(KEY_PATTERN, 'key must be lowercase, dot-separated'),
    type: z.enum(SETTING_TYPES),
    label: z.string().min(1),
    description: z.string().optional(),
    /** Required for every type except `secret`, which has no default (absent or ""). */
    default: z.union([z.boolean(), z.number(), z.string()]).optional(),
    /** Only on `secret`: the UI flags it until a value is set. */
    required: z.boolean().optional(),
    editableBy: z.enum(EDITABLE_BY),
    group: z.string().min(1).optional(),
    order: z.number().int().optional(),
    options: z
      .array(z.object({ value: z.string().min(1), label: z.string().min(1) }).strict())
      .min(1)
      .optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    deprecated: z.string().min(1).optional(),
  })
  .strict()

export type ModuleSettingDefinition = z.infer<typeof DefinitionShape>

/**
 * Secrets are write-only credentials: stored encrypted apart from `values`,
 * never part of the plain settings a module or a page receives.
 */
export function isSecret(def: ModuleSettingDefinition): boolean {
  return def.type === 'secret'
}

/** Whether `value` is a legal value for `def` — type, options and range. */
export function isValidValue(def: ModuleSettingDefinition, value: unknown): value is SettingValue {
  switch (def.type) {
    case 'secret':
      // Never a plain value: a secret stored in `values` is orphaned, not used.
      return false
    case 'boolean':
      return typeof value === 'boolean'
    case 'text':
      return typeof value === 'string'
    case 'select':
      return typeof value === 'string' && (def.options ?? []).some((o) => o.value === value)
    case 'number':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (def.min === undefined || value >= def.min) &&
        (def.max === undefined || value <= def.max)
      )
  }
}

const ModuleSettingDefinitionSchema = DefinitionShape.superRefine((def, ctx) => {
  if (def.options && def.type !== 'select') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'options are only allowed on select' })
  }
  if (def.type === 'select' && !def.options) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'select needs options' })
  }
  if ((def.min !== undefined || def.max !== undefined) && def.type !== 'number') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'min/max are only allowed on number' })
  }
  if (def.required !== undefined && def.type !== 'secret') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'required is only allowed on secret' })
  }
  if (def.type === 'secret') {
    if (def.default !== undefined && def.default !== '') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `secret ${def.key} must not have a default`,
      })
    }
  } else if (!isValidValue(def, def.default)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `default of ${def.key} does not fit its type`,
    })
  }
})

export const ModuleSettingsSchema = z
  .array(ModuleSettingDefinitionSchema)
  .superRefine((defs, ctx) => {
    const seen = new Set<string>()
    for (const def of defs) {
      if (seen.has(def.key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate setting key ${def.key}` })
      }
      seen.add(def.key)
    }
  })
