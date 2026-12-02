// Node.js 18+. Checks the actual HTTP tarballs against the deployment lockfile.
// Usage: node check-npm-registry.mjs <package-lock.json> [registry-url] [package ...]
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const [lockPath, registry = 'http://localhost:4873/', ...requested] = process.argv.slice(2)
if (!lockPath || lockPath === '--help') {
  console.error('Usage: node check-npm-registry.mjs <package-lock.json> [registry-url] [package ...]')
  process.exit(lockPath === '--help' ? 0 : 1)
}
const names = requested.length ? requested : [
  'mdurl', 'linkify-it', '@react-stately/datepicker', '@react-types/slider',
]
const lock = JSON.parse(await readFile(lockPath, 'utf8'))
if (!lock.packages) throw new Error('Expected package-lock.json v2 or v3')
let failed = 0
for (const name of names) {
  const versions = new Map(Object.entries(lock.packages)
    .filter(([path, item]) => !item.link && (item.name ?? path.split('node_modules/').at(-1)) === name)
    .map(([, item]) => [item.version, item]))
  if (!versions.size) {
    console.error(`[FAIL] ${name}: not found in lockfile`)
    failed++
  }
  for (const [version, item] of versions) {
    try {
      const expected = String(item.integrity ?? '').split(/\s+/).filter(s => s.startsWith('sha512-'))
      if (!expected.length) throw new Error('No sha512 integrity in lockfile')
      const file = `${name.split('/').at(-1)}-${version}.tgz`
      const url = `${registry.replace(/\/$/, '')}/${name}/-/${file}`
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      const actual = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
      const ok = expected.includes(actual)
      console.log(`[${ok ? 'OK' : 'FAIL'}] ${name}@${version}: ${bytes.length} bytes`)
      if (!ok) {
        console.error(`  expected: ${expected.join(' ')}`)
        console.error(`  received: ${actual}`)
        failed++
      }
    } catch (error) {
      console.error(`[FAIL] ${name}@${version}: ${error.message}`)
      failed++
    }
  }
}
console.log(failed ? `Failed: ${failed}` : 'All requested tarballs match the lockfile.')
if (failed) process.exitCode = 1
