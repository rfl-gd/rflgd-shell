// Writes dist/rflgd.schema.json: the JSON Schema of `rflgd.json`, generated from the
// same zod schema the module check uses, with the icon names as an enum for editors.
import { writeFileSync } from 'node:fs'
import { zodToJsonSchema } from 'zod-to-json-schema'

import { MODULE_ICON_NAMES, MODULE_SCOPES, RepoManifestSchema } from '../dist/module-check.js'

const schema = zodToJsonSchema(RepoManifestSchema, { target: 'jsonSchema7', $refStrategy: 'none' })
schema.title = 'rflgd.json — Reflagged module manifest'
const props = schema.properties
props.icon = { type: 'string', enum: [...MODULE_ICON_NAMES], description: 'Lucide icon name the platform knows (MODULE_ICON_NAMES).' }
props.key.description =
  'Permanent product key in the platform registry: lowercase kebab-case, starts with a letter. ' +
  'Derive it from the module name, never change it. "neu" and "quellen" are reserved.'
props.scopes = { type: 'array', items: { type: 'string', enum: [...MODULE_SCOPES] }, description: 'OIDC scopes the platform offers modules.' }
writeFileSync('dist/rflgd.schema.json', JSON.stringify(schema, null, 2) + '\n')
