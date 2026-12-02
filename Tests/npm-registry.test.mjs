import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const script = process.env.NPM_REGISTRY_TEST_SCRIPT ??
  fileURLToPath(new URL('../Resources/npm-registry.mjs', import.meta.url))

function archive(pkg, prefix = 'package', legacyTimes = false) {
  const data = Buffer.from(JSON.stringify(pkg))
  const header = Buffer.alloc(512)
  header.write(`${prefix}/package.json`)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
  header.write('00000000000\0', 136)
  header.fill(32, 148, 156)
  header[156] = 48
  header.write('ustar\0', 257)
  header.write('00', 263)
  if (legacyTimes) {
    header.write('14614502361\0', 476)
    header.write('14614502361\0', 488)
  }
  const checksum = [...header].reduce((sum, value) => sum + value, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  return gzipSync(Buffer.concat([
    header, data, Buffer.alloc((512 - data.length % 512) % 512), Buffer.alloc(1024),
  ]))
}

async function addPackage(root, folder, filename, pkg, prefix = 'package', legacyTimes = false) {
  const path = join(root, folder)
  await mkdir(path, { recursive: true })
  const bytes = archive(pkg, prefix, legacyTimes)
  await writeFile(join(path, filename), bytes)
  return bytes
}

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

test('offline registry: scoped names, versions, archives, rescan and npm install',
  { timeout: 45000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'PackageDownloader-registry-test-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const packages = join(root, 'packages')
    const demo = await addPackage(packages, 'demo/1.0.0', 'tool-1.0.0.tgz', {
      name: '@demo/tool', version: '1.0.0', dependencies: { plain: '1.0.0' },
    })
    const other = await addPackage(packages, 'other/1.0.0', 'tool-1.0.0.tgz', {
      name: '@other/tool', version: '1.0.0',
    })
    const renamed = await addPackage(packages, 'types-router/5.3.3', 'types-router-5.3.3.tgz', {
      name: '@types/router', version: '5.3.3',
    })
    // Regression: mdurl and @types/mdurl publish the same tarball basename.
    const mdurl = await addPackage(packages, 'mdurl/2.0.0', 'mdurl-2.0.0.tgz', {
      name: 'mdurl', version: '2.0.0',
    })
    const mdurlTypes = await addPackage(packages, 'types-mdurl/2.0.0', 'mdurl-2.0.0.tgz', {
      name: '@types/mdurl', version: '2.0.0',
    }, 'mdurl', true)
    await addPackage(packages, 'plain/1.0.0', 'plain-1.0.0.tgz', {
      name: 'plain', version: '1.0.0',
    })
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, NPM_REGISTRY_PORT: String(port), NPM_PACKAGES_DIR: packages },
      windowsHide: true,
    })
    let output = ''
    child.stdout.on('data', bytes => { output += bytes })
    child.stderr.on('data', bytes => { output += bytes })
    t.after(async () => {
      if (child.exitCode === null) {
        const closed = once(child, 'close')
        child.kill()
        await closed
      }
    })
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Registry startup timeout: ${output}`)), 5000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Registry exited: ${code}; ${output}`)) })
      child.stdout.on('data', () => {
        if (output.includes('Сервер запущен')) { clearTimeout(timer); resolve() }
      })
    })

    await t.test('all npm scoped URL forms identify the same package', async () => {
      for (const path of ['/@demo/tool', '/@demo%2ftool', '/%40demo%2Ftool']) {
        const response = await fetch(url + path)
        assert.equal(response.status, 200, path)
        assert.equal((await response.json()).name, '@demo/tool')
      }
    })

    await t.test('version and tag routes return version metadata; missing versions return 404', async () => {
      for (const path of ['/@demo%2ftool/1.0.0', '/@demo/tool/latest', '/plain/1.0.0']) {
        const response = await fetch(url + path)
        assert.equal(response.status, 200, path)
        const meta = await response.json()
        assert.equal(meta.version, '1.0.0')
        assert.ok(meta.dist.tarball.startsWith(url + '/'))
      }
      assert.equal((await fetch(url + '/plain/9.0.0')).status, 404)
    })

    await t.test('identically named archives belong to their own packages', async () => {
      for (const [name, expected] of [['@demo/tool', demo], ['@other/tool', other]]) {
        const response = await fetch(url + '/' + encodeURIComponent(name))
        const doc = await response.json()
        const tarball = await fetch(doc.versions['1.0.0'].dist.tarball)
        assert.equal(tarball.status, 200)
        assert.deepEqual(Buffer.from(await tarball.arrayBuffer()), expected)
      }
    })

    await t.test('malformed URLs do not terminate the registry', async () => {
      assert.equal((await fetch(url + '/bad%ZZ')).status, 400)
      const ping = await fetch(url + '/-/ping')
      assert.equal(ping.status, 200)
      assert.equal((await ping.json()).revision, '2026-10-15-package-paths')
    })

    await t.test('mdurl and @types/mdurl keep distinct bytes at identical archive basenames', async () => {
      for (const [name, expected] of [['mdurl', mdurl], ['@types/mdurl', mdurlTypes]]) {
        const response = await fetch(`${url}/${name}/-/mdurl-2.0.0.tgz`)
        assert.equal(response.status, 200)
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected, name)
      }
    })

    await t.test('original lockfile URLs work even when the downloader renamed the archive', async () => {
      for (const path of [
        '/@types/router/-/router-5.3.3.tgz',
        '/@types%2frouter/-/router-5.3.3.tgz',
        '/%40types%2Frouter/-/types-router-5.3.3.tgz',
      ]) {
        const response = await fetch(url + path)
        assert.equal(response.status, 200, path)
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), renamed)
      }
    })

    await t.test('packages copied after startup become available without restart', async () => {
      assert.equal((await fetch(url + '/late')).status, 404)
      await addPackage(packages, 'late/1.0.0', 'late-1.0.0.tgz', {
        name: 'late', version: '1.0.0',
      })
      const deadline = Date.now() + 8000
      let status
      do {
        await new Promise(resolve => setTimeout(resolve, 200))
        status = (await fetch(url + '/late')).status
      } while (status === 404 && Date.now() < deadline)
      assert.equal(status, 200)
    })

    await t.test('real npm installs scoped packages and dependencies using an empty cache', async () => {
      const npmCli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      assert.ok(existsSync(npmCli), `npm CLI not found: ${npmCli}`)
      const client = join(root, 'client')
      await mkdir(client)
      await writeFile(join(client, 'package.json'), JSON.stringify({
        name: 'offline-install-test', version: '1.0.0', private: true,
        dependencies: { '@demo/tool': '1.0.0', '@other/tool': '1.0.0', late: '1.0.0' },
      }))
      const userConfig = join(root, 'user.npmrc')
      const globalConfig = join(root, 'global.npmrc')
      await writeFile(userConfig, '')
      await writeFile(globalConfig, '')
      const npm = spawn(process.execPath, [npmCli, 'install',
        '--registry', url, '--cache', join(root, 'empty-cache'),
        '--userconfig', userConfig, '--globalconfig', globalConfig,
        '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0',
      ], { cwd: client, windowsHide: true })
      let npmOutput = ''
      npm.stdout.on('data', bytes => { npmOutput += bytes })
      npm.stderr.on('data', bytes => { npmOutput += bytes })
      t.after(() => { if (npm.exitCode === null) npm.kill() })
      const [code] = await once(npm, 'close')
      assert.equal(code, 0, npmOutput)
      for (const name of ['@demo/tool', '@other/tool', 'plain', 'late']) {
        const installed = JSON.parse(await readFile(join(client, 'node_modules', name, 'package.json'), 'utf8'))
        assert.equal(installed.name, name)
        assert.equal(installed.version, '1.0.0')
      }
    })

    await t.test('real npm ci uses original tarball URLs and integrity from a lockfile', async () => {
      const npmCli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
      const { createHash } = await import('node:crypto')
      const client = join(root, 'ci-client')
      await mkdir(client)
      const manifest = { name: 'locked-install-test', version: '1.0.0', private: true,
        dependencies: { '@types/router': '5.3.3', mdurl: '2.0.0', '@types/mdurl': '2.0.0' } }
      await writeFile(join(client, 'package.json'), JSON.stringify(manifest))
      await writeFile(join(client, 'package-lock.json'), JSON.stringify({
        name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true,
        packages: {
          '': manifest,
          'node_modules/@types/router': {
            version: '5.3.3', resolved: `${url}/@types/router/-/router-5.3.3.tgz`,
            integrity: 'sha512-' + createHash('sha512').update(renamed).digest('base64'),
          },
          'node_modules/mdurl': {
            version: '2.0.0', resolved: `${url}/mdurl/-/mdurl-2.0.0.tgz`,
            integrity: 'sha512-' + createHash('sha512').update(mdurl).digest('base64'),
          },
          'node_modules/@types/mdurl': {
            version: '2.0.0', resolved: `${url}/@types/mdurl/-/mdurl-2.0.0.tgz`,
            integrity: 'sha512-' + createHash('sha512').update(mdurlTypes).digest('base64'),
          },
        },
      }))
      const npm = spawn(process.execPath, [npmCli, 'ci', '--registry', url,
        '--cache', join(root, 'empty-ci-cache'),
        '--userconfig', join(root, 'user.npmrc'), '--globalconfig', join(root, 'global.npmrc'),
        '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0',
      ], { cwd: client, windowsHide: true })
      let npmOutput = ''
      npm.stdout.on('data', bytes => { npmOutput += bytes })
      npm.stderr.on('data', bytes => { npmOutput += bytes })
      t.after(() => { if (npm.exitCode === null) npm.kill() })
      const [code] = await once(npm, 'close')
      assert.equal(code, 0, npmOutput)
      const installed = JSON.parse(await readFile(join(client, 'node_modules/@types/router/package.json'), 'utf8'))
      assert.equal(installed.version, '5.3.3')
      for (const name of ['mdurl', '@types/mdurl']) {
        const pkg = JSON.parse(await readFile(join(client, 'node_modules', name, 'package.json'), 'utf8'))
        assert.equal(pkg.name, name)
        assert.equal(pkg.version, '2.0.0')
      }
    })
  })
