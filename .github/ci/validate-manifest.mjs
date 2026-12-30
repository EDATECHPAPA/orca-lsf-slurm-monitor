import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const manifestPath = path.join(root, 'orca-plugin.json')
const raw = fs.readFileSync(manifestPath, 'utf8')
const manifest = JSON.parse(raw)

const errors = []
if (manifest.manifestVersion !== 2) errors.push(`manifestVersion must be 2, got ${manifest.manifestVersion}`)
if (typeof manifest.id !== 'string' || !manifest.id.trim()) errors.push('id must be a non-empty string')
else if (manifest.id.startsWith('orca-')) errors.push(`id must not start with "orca-": ${manifest.id}`)
if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
  errors.push(`version must be valid semver, got ${manifest.version}`)
}
if (typeof manifest.main !== 'string' || !fs.existsSync(path.join(root, manifest.main))) {
  errors.push(`main entry does not exist: ${manifest.main}`)
}
for (const panel of manifest.contributes?.panels ?? []) {
  if (typeof panel.entry !== 'string' || !fs.existsSync(path.join(root, panel.entry))) {
    errors.push(`panel entry does not exist: ${panel.entry}`)
  }
}
if (!Array.isArray(manifest.capabilities) || manifest.capabilities.some(c => typeof c?.kind !== 'string')) {
  errors.push('capabilities must be an array of objects with string kind')
}

if (errors.length > 0) {
  console.error('orca-plugin.json validation failed:')
  for (const err of errors) console.error(`  - ${err}`)
  process.exit(1)
}

console.log(`Manifest valid: ${manifest.id}@${manifest.version} (${manifest.main})`)
