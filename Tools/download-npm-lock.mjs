// node Tools/download-npm-lock.mjs <package-lock.json> <packages-dir> [--check] [--registry URL]
// Node.js 18+. --check never uses the network. No install scripts are executed.
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const algorithms = ['sha512', 'sha384', 'sha256', 'sha1']

function checksum(integrity) {
  const tokens = String(integrity ?? '').split(/\s+/).map(token => {
    const match = /^(sha512|sha384|sha256|sha1)-([^?]+)(?:\?.*)?$/.exec(token)
    return match && { algorithm: match[1], digest: match[2] }
  }).filter(Boolean)
  const algorithm = algorithms.find(a => tokens.some(t => t.algorithm === a))
  if (!algorithm) throw new Error('No supported integrity hash in the lockfile')
  return { algorithm, digests: tokens.filter(t => t.algorithm === algorithm).map(t => t.digest) }
}

export function lockedPackages(lock) {
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages) {
    throw new Error('Expected package-lock.json v2 or v3 with a packages section')
  }
  const result = new Map()
  for (const [path, item] of Object.entries(lock.packages)) {
    if (!path.includes('node_modules/') || item.link || item.inBundle) continue
    const name = item.name ?? path.slice(path.lastIndexOf('node_modules/') + 13)
    const version = item.version
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) ||
        name.split('/').some(part => part === '.' || part === '..') ||
        !/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i.test(version ?? '')) {
      throw new Error(`Unsupported package identity: ${name}@${version}`)
    }
    if (item.resolved && !/^https?:\/\//i.test(item.resolved)) {
      throw new Error(`Non-registry dependency must be prepared separately: ${name}@${version}`)
    }
    const sum = checksum(item.integrity)
    const key = `${name}@${version}`
    const existing = result.get(key)
    if (existing && (existing.sum.algorithm !== sum.algorithm ||
        !existing.sum.digests.some(d => sum.digests.includes(d)))) {
      throw new Error(`Conflicting integrity hashes for ${key}`)
    }
    result.set(key, { name, version, integrity: item.integrity, sum })
  }
  return [...result.values()]
}

async function matches(file, sum) {
  try {
    const hash = createHash(sum.algorithm)
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return sum.digests.includes(hash.digest('base64'))
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export async function prepare(lockPath, outputDir, { check = false,
  registry = 'https://registry.npmjs.org', progress = console.log } = {}) {
  const packages = lockedPackages(JSON.parse(await readFile(lockPath, 'utf8')))
  const root = resolve(outputDir)
  const report = { lockPath: resolve(lockPath), total: packages.length,
    valid: 0, downloaded: 0, failed: [], checkOnly: check }
  const legacyOwners = new Map()
  for (const pkg of packages) {
    const key = `${pkg.name.replace(/^@/, '').replaceAll('/', '-')}@${pkg.version}`
    const owners = legacyOwners.get(key) ?? new Set()
    owners.add(pkg.name)
    legacyOwners.set(key, owners)
  }
  await mkdir(root, { recursive: true })
  let next = 0
  async function worker() {
    while (next < packages.length) {
      const pkg = packages[next++]
      const id = `${pkg.name}@${pkg.version}`
      const short = pkg.name.split('/').at(-1)
      const canonical = join(root, ...pkg.name.split('/'), pkg.version, `${short}-${pkg.version}.tgz`)
      const flatName = pkg.name.replace(/^@/, '').replaceAll('/', '-')
      const legacy = join(root, flatName, pkg.version, `${flatName}-${pkg.version}.tgz`)
      let target = canonical
      let tmp
      try {
        // Reuse and repair the directory layout already used by PackageDownloader.
        // Keep scoped/unscoped colliding folder names separate in newly created sets.
        const legacyExists = await stat(legacy).then(s => s.isFile(), e => {
          if (e.code === 'ENOENT') return false
          throw e
        })
        if (legacyExists) {
          if (legacyOwners.get(`${flatName}@${pkg.version}`).size > 1) {
            throw new Error('Existing flattened folder is shared by different packages; use a new output directory')
          }
          target = legacy
        }
        if (await matches(target, pkg.sum)) {
          report.valid++
          progress(`[OK] ${id}`)
          continue
        }
        if (check) throw new Error('Archive is missing or its integrity differs from the lockfile')

        const endpoint = registry.replace(/\/$/, '')
        const metaResponse = await fetch(`${endpoint}/${encodeURIComponent(pkg.name)}/${encodeURIComponent(pkg.version)}`,
          { signal: AbortSignal.timeout(120000) })
        if (!metaResponse.ok) throw new Error(`Registry metadata: HTTP ${metaResponse.status}`)
        const meta = await metaResponse.json()
        if (meta.name !== pkg.name || meta.version !== pkg.version || !meta.dist?.tarball) {
          throw new Error('Registry returned a different package or version')
        }
        const response = await fetch(meta.dist.tarball, { signal: AbortSignal.timeout(120000) })
        if (!response.ok || !response.body) throw new Error(`Tarball: HTTP ${response.status}`)
        await mkdir(dirname(target), { recursive: true })
        tmp = `${target}.${process.pid}.part`
        const hash = createHash(pkg.sum.algorithm)
        const track = new Transform({ transform(chunk, encoding, callback) {
          hash.update(chunk)
          callback(null, chunk)
        } })
        await pipeline(Readable.fromWeb(response.body), track, createWriteStream(tmp))
        if (!pkg.sum.digests.includes(hash.digest('base64'))) {
          throw new Error('Downloaded archive differs from lockfile integrity; original file preserved')
        }
        await rename(tmp, target)
        tmp = undefined
        report.downloaded++
        progress(`[DOWNLOADED] ${id}`)
      } catch (error) {
        report.failed.push({ name: pkg.name, version: pkg.version, reason: error.message })
        progress(`[FAILED] ${id}: ${error.message}`)
      } finally {
        if (tmp) await rm(tmp, { force: true })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, packages.length) }, worker))
  report.failed.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))
  await writeFile(join(root, 'npm-lock-report.json'), JSON.stringify(report, null, 2))
  progress(`Total: ${report.total}; valid: ${report.valid}; downloaded: ${report.downloaded}; failed: ${report.failed.length}`)
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [lockPath, outputDir, ...flags] = process.argv.slice(2)
  try {
    if (!lockPath || !outputDir) throw new Error('Usage: node download-npm-lock.mjs <package-lock.json> <packages-dir> [--check] [--registry URL]')
    if (typeof fetch !== 'function') throw new Error('Требуется Node.js 18 или новее. Обновите Node.js и повторите загрузку.')
    let registry = 'https://registry.npmjs.org'
    let check = false
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--check') check = true
      else if (flags[i] === '--registry' && flags[i + 1]) registry = flags[++i]
      else throw new Error(`Unknown option: ${flags[i]}`)
    }
    const result = await prepare(lockPath, outputDir, { check, registry })
    if (result.failed.length) process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
