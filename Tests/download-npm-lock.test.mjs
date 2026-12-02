import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { lockedPackages, prepare } from '../Tools/download-npm-lock.mjs'

const integrity = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64')

test('lockfile import retains exact nested versions and deduplicates identical entries', () => {
  const entry = { version: '1.0.0', integrity: integrity('first') }
  const packages = lockedPackages({ lockfileVersion: 3, packages: {
    '': { name: 'app', version: '1.0.0' },
    'node_modules/@demo/tool': entry,
    'node_modules/parent/node_modules/@demo/tool': { version: '2.0.0', integrity: integrity('second') },
    'node_modules/other/node_modules/@demo/tool': entry,
    'node_modules/workspace': { link: true, resolved: 'packages/workspace' },
  } })
  assert.deepEqual(packages.map(p => `${p.name}@${p.version}`), ['@demo/tool@1.0.0', '@demo/tool@2.0.0'])
  assert.throws(() => lockedPackages({ lockfileVersion: 1 }), /v2 or v3/)
  assert.throws(() => lockedPackages({ lockfileVersion: 3, packages: {
    'node_modules/demo': { version: '1.0.0' },
  } }), /integrity/)
  for (const [name, version] of [['..', '1.0.0'], ['demo', '..']]) {
    assert.throws(() => lockedPackages({ lockfileVersion: 3, packages: {
      [`node_modules/${name}`]: { version, integrity: integrity('x') },
    } }), /identity/)
  }
})

test('check is offline, exact downloads repair invalid files, mismatched hashes preserve originals', async t => {
  const root = await mkdtemp(join(tmpdir(), 'PackageDownloader-lock-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = Buffer.from('original registry tarball bytes')
  const lock = { lockfileVersion: 3, packages: {
    'node_modules/@demo/tool': { version: '1.0.0', integrity: integrity(bytes) },
  } }
  const lockPath = join(root, 'package-lock.json')
  await writeFile(lockPath, JSON.stringify(lock))
  const outputDir = join(root, 'packages')
  const target = join(outputDir, 'demo-tool/1.0.0/demo-tool-1.0.0.tgz')
  await mkdir(join(outputDir, 'demo-tool/1.0.0'), { recursive: true })
  await writeFile(target, 'broken bytes')
  let requests = 0
  let wrongBytes = false
  const server = createServer((req, res) => {
    requests++
    if (req.url === '/%40demo%2Ftool/1.0.0') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ name: '@demo/tool', version: '1.0.0',
        dist: { tarball: `http://127.0.0.1:${server.address().port}/original.tgz` } }))
    } else if (req.url === '/original.tgz') {
      res.end(wrongBytes ? Buffer.from('wrong bytes from server') : bytes)
    } else { res.writeHead(404); res.end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const options = { registry: `http://127.0.0.1:${server.address().port}`, progress() {} }
  let result = await prepare(lockPath, outputDir, { ...options, check: true })
  assert.equal(result.failed.length, 1)
  assert.equal(requests, 0)
  result = await prepare(lockPath, outputDir, options)
  assert.equal(result.downloaded, 1)
  assert.equal(result.failed.length, 0)
  assert.deepEqual(await readFile(target), bytes)
  assert.equal(requests, 2)
  result = await prepare(lockPath, outputDir, { ...options, check: true })
  assert.equal(result.valid, 1)
  assert.equal(requests, 2)
  await writeFile(target, 'original file to preserve')
  wrongBytes = true
  result = await prepare(lockPath, outputDir, options)
  assert.equal(result.failed.length, 1)
  assert.equal(result.downloaded, 0)
  assert.equal(await readFile(target, 'utf8'), 'original file to preserve')
})
