/**
 * The manifest a module repository ships (`rflgd.json`): the runtime manifest
 * schema minus everything only a platform admin may set (owner tenant,
 * `internal`, default visibility, repository, branch, `env.platform`). The
 * schema is strict: a repo manifest that names one of these fields fails
 * instead of being silently stripped. rflgd-base joins the registry fields back
 * in (`mergeManifest`).
 */
import { z } from 'zod'

import { envName, ServiceTemplateManifestSchema } from './manifest'

/**
 * A relative path inside the module repository: no URL, not anchored at the
 * root, no `..`, `.` or empty segment, forward slashes only. Reading it can
 * never leave the repository, and the GitHub client (which refuses the same
 * segments) never rejects a path that passed here.
 */
export const repoPath = z
  .string()
  .min(1)
  .max(200)
  .refine((path) => !path.includes('://'), 'path must not be a URL')
  .refine((path) => !path.startsWith('/'), 'path must be relative to the repository root')
  .refine((path) => !path.includes('\\'), 'path must use forward slashes')
  .refine((path) => !path.split('/').includes('..'), 'path must stay inside the repository')
  .refine(
    (path) => path.split('/').every((segment) => segment !== '' && segment !== '.'),
    'path must not contain empty or "." segments',
  )

const GeneratedSecretSchema = ServiceTemplateManifestSchema.shape.env
  .unwrap()
  .shape.generated.unwrap().valueSchema

export const RepoManifestSchema = ServiceTemplateManifestSchema.omit({
  owner: true,
  internal: true,
  defaultVisibility: true,
  repository: true,
  defaultBranch: true,
  logoUrl: true,
  screenshots: true,
  env: true,
})
  .extend({
    schemaVersion: z.literal(1),
    /** Image file in the repository; validated, not displayed yet. */
    logo: repoPath.optional(),
    /** Image files in the repository. */
    screenshots: z
      .array(z.object({ path: repoPath, caption: z.string().optional() }).strict())
      .optional(),
    composeLocation: repoPath.default('docker-compose.coolify.yml'),
    env: z
      .object({
        required: z.array(envName).optional(),
        optional: z.array(envName).optional(),
        generated: z.record(envName, GeneratedSecretSchema).optional(),
      })
      .strict()
      .optional(),
    /** Platform variables the module asks for. A request only; grants live in the registry. */
    platformEnv: z
      .array(z.object({ name: envName, reason: z.string().min(1) }).strict())
      .default([]),
  })
  .strict()

export type RepoManifest = z.infer<typeof RepoManifestSchema>
