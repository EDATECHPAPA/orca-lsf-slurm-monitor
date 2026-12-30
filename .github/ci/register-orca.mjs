import Module, { register } from 'node:module'
import * as orcaRuntime from './orca-runtime.mjs'

const ORCA_SPECIFIERS = new Set([
  'orca',
  'orca/testing',
  'orca/jsx-runtime',
  'orca/jsx-dev-runtime'
])

// Intercept ESM imports
register(new URL('./orca-loader.mjs', import.meta.url))

// Intercept CJS requires (used by tsx when no package.json "type": "module" is present)
const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (ORCA_SPECIFIERS.has(request)) return orcaRuntime
  return origLoad.call(this, request, parent, isMain)
}
