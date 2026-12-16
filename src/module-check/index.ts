/**
 * The platform's module check and the `rflgd.json` schema, shared by
 * rflgd-base (which runs it before approving a module and on every commit) and
 * module repositories (`rflgd-check`, before a commit ever reaches the base).
 * Framework-free; reads files only through the injected `readFile`/`fileMeta`.
 */
export * from './check'
export * from './event-schema'
export * from './icons'
export * from './manifest'
export * from './repo-manifest'
export * from './role-definition'
export * from './scopes'
export * from './settings-definition'
export { checkLocalModule, type LocalCheckOptions } from './local'
