import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { CancellationToken } from 'builder-util-runtime'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'

class FakeUpdater extends EventEmitter {
  reset() {
    this.removeAllListeners()
    this.autoDownload = false
    this.autoInstallOnAppQuit = true
    this.disableDifferentialDownload = false
    this.disableWebInstaller = false
    delete this.httpExecutor
    delete this.netSession
    this.checkCalls = 0
    this.downloadCalls = 0
    this.installCalls = 0
  }

  async checkForUpdates() {
    this.checkCalls += 1
  }

  async downloadUpdate() {
    this.downloadCalls += 1
  }

  quitAndInstall() {
    this.installCalls += 1
  }
}

const fakeApp = { isPackaged: true, getVersion: () => '0.5.0' }
const fakeUpdater = new FakeUpdater()
globalThis.__zincUpdaterTestApp = fakeApp
globalThis.__zincUpdaterTestInstance = fakeUpdater

const fakeNet = { request() { throw new Error('Unexpected request') } }
const fakeElectronSession = {}
globalThis.__zincUpdaterTestNet = fakeNet
globalThis.__zincUpdaterTestSession = fakeElectronSession

const serviceModule = await bundleService()
const { UpdaterService } = await import(`data:text/javascript;base64,${Buffer.from(serviceModule).toString('base64')}`)

test.beforeEach(() => {
  fakeApp.isPackaged = true
  fakeUpdater.reset()
})

test('enables full installer downloads and keeps install on quit off', () => {
  const service = new UpdaterService(() => {})
  assert.equal(fakeUpdater.autoDownload, true)
  assert.equal(fakeUpdater.autoInstallOnAppQuit, false)
  assert.equal(fakeUpdater.disableDifferentialDownload, true)
  assert.equal(fakeUpdater.disableWebInstaller, true)
  assert.equal(service.getState().status, 'idle')
  assert.equal(service.getState().releaseNotes, null)
})

test('uses the updater session and applies environment proxies only when OS/PAC routes both origin and CDN DIRECT', async (t) => {
  const url = new URL('https://example.com/installer.exe')
  const options = { cancellationToken: new CancellationToken() }
  const env = { ...process.env }
  const originalRequest = fakeNet.request
  const proxyNames = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'])
  const clearProxyEnv = () => {
    for (const key of Object.keys(process.env)) {
      if (proxyNames.has(key.toUpperCase())) delete process.env[key]
    }
  }
  clearProxyEnv()
  t.after(() => {
    fakeNet.request = originalRequest
    clearProxyEnv()
    for (const [key, value] of Object.entries(env)) {
      if (proxyNames.has(key.toUpperCase())) process.env[key] = value
    }
  })
  process.env.HTTP_PROXY = 'http://proxy.example:8080'
  process.env.HTTPS_PROXY = 'https://secure-proxy.example:8443'
  process.env.NO_PROXY = '.example.org'

  let resolveProxyFor = () => 'DIRECT'
  const configured = []
  const session = fakeUpdater.netSession = {
    async resolveProxy(target) {
      return resolveProxyFor(target)
    },
    async setProxy(proxy) {
      configured.push(proxy)
    }
  }
  let fallbackCalls = 0
  const executor = fakeUpdater.httpExecutor = {
    async download(originalUrl, destination, originalOptions) {
      assert.equal(this, executor)
      assert.equal(originalUrl, url)
      assert.equal(originalOptions, options)
      fallbackCalls++
      return destination
    }
  }
  const requests = []
  fakeNet.request = (requestOptions) => {
    requests.push(requestOptions)
    const request = new EventEmitter()
    request.end = () => {
      if (requestOptions.url === url.href) {
        request.emit('redirect', 302, 'GET', 'https://cdn.example.com/installer.exe')
      } else {
        request.emit('response', Object.assign(new EventEmitter(), { statusCode: 200, headers: {} }))
      }
    }
    request.abort = () => {}
    return request
  }
  new UpdaterService(() => {})

  assert.equal(await executor.download(url, 'installer.exe', options), 'installer.exe')
  assert.deepEqual(configured, [{
    proxyRules: 'http=http://proxy.example:8080;https=https://secure-proxy.example:8443',
    proxyBypassRules: '.example.org'
  }])
  assert.deepEqual(requests.map((request) => request.url), [url.href, 'https://cdn.example.com/installer.exe'])
  assert.ok(requests.every((request) =>
    request.session === session && request.redirect === 'manual' && request.headers.range === 'bytes=0-0'
  ))

  // System proxy configured for origin: must not override.
  resolveProxyFor = () => 'PROXY system-proxy.example:3128; DIRECT'
  await executor.download(url, 'installer.exe', options)
  assert.equal(configured.length, 1)

  // System PAC routes origin DIRECT but CDN through proxy: must not override session PAC.
  resolveProxyFor = (target) => (target === url.href ? 'DIRECT' : 'PROXY pac.example:3128')
  await executor.download(url, 'installer.exe', options)
  assert.equal(configured.length, 1)

  // Lowercase https_proxy is also honored when both origin and CDN resolve DIRECT.
  resolveProxyFor = () => 'DIRECT'
  clearProxyEnv()
  process.env.https_proxy = 'http://lower-proxy.example:8080'
  await executor.download(url, 'installer.exe', options)
  assert.equal(configured.length, 2)
  assert.deepEqual(configured[1], {
    proxyRules: 'https=http://lower-proxy.example:8080',
    proxyBypassRules: ''
  })
  assert.equal(fallbackCalls, 4)
})

test('assigns distinct in-memory worker sessions for parallel range workers when session.fromPartition is available', async (t) => {
  const url = new URL('https://example.com/big-installer.exe')
  const options = { cancellationToken: new CancellationToken() }
  const originalRequest = fakeNet.request
  const partitions = new Map()
  const partitionCalls = []
  fakeElectronSession.fromPartition = (name, opts) => {
    partitionCalls.push({ name, opts })
    if (!partitions.has(name)) {
      partitions.set(name, {
        name,
        async resolveProxy() { return 'DIRECT' },
        async setProxy() {}
      })
    }
    return partitions.get(name)
  }
  t.after(() => {
    fakeNet.request = originalRequest
    delete fakeElectronSession.fromPartition
  })

  const baseSession = fakeUpdater.netSession = {
    name: 'base',
    async resolveProxy() { return 'DIRECT' },
    async setProxy() {}
  }
  fakeUpdater.httpExecutor = {
    async download(_u, dest) { return dest }
  }

  // 8 MiB payload triggers 2 concurrent 4 MiB chunks -> worker 0 (base) + worker 1 (zinc-updater-worker-1).
  const total = 8 * 1024 * 1024
  const chunkSessions = new Set()
  fakeNet.request = (requestOptions) => {
    const req = new EventEmitter()
    req.abort = () => {}
    req.end = () => {
      const range = String(requestOptions.headers.range || '')
      const match = /^bytes=(\d+)-(\d+)$/.exec(range)
      const start = Number(match[1])
      const end = Number(match[2])
      const res = new EventEmitter()
      res.statusCode = 206
      res.headers = { 'content-range': `bytes ${start}-${end}/${total}` }
      if (end > start) chunkSessions.add(requestOptions.session?.name)
      queueMicrotask(() => {
        req.emit('response', res)
        if (end > start) {
          res.emit('data', Buffer.alloc(end - start + 1, 0x61))
        }
        res.emit('end')
      })
    }
    return req
  }

  new UpdaterService(() => {})
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'zinc-upd-sess-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  await fakeUpdater.httpExecutor.download(url, join(dir, 'setup.exe'), options)
  assert.equal(partitionCalls.length, 5)
  assert.ok(partitionCalls.every((c) => c.name.startsWith('zinc-updater-worker-') && c.opts?.cache === false))
  assert.ok(chunkSessions.has('base'))
  assert.ok(chunkSessions.has('zinc-updater-worker-1'))
})

test('tracks the complete available, download, and install lifecycle with notes', async () => {
  const pushed = []
  const service = new UpdaterService((state) => pushed.push(state))

  await service.check()
  assert.equal(fakeUpdater.checkCalls, 1)
  fakeUpdater.emit('update-available', {
    version: '0.5.1',
    releaseNotes: '  Fixed updater UX.  '
  })
  assert.equal(service.getState().status, 'available')
  assert.equal(service.getState().availableVersion, '0.5.1')
  assert.equal(service.getState().releaseNotes, 'Fixed updater UX.')

  // autoDownload is on; manual download remains for retries.
  await service.download()
  assert.equal(fakeUpdater.downloadCalls, 1)
  fakeUpdater.emit('download-progress', { percent: 48.5, bytesPerSecond: 2048 })
  assert.deepEqual(
    {
      status: service.getState().status,
      percent: service.getState().percent,
      bytesPerSecond: service.getState().bytesPerSecond
    },
    { status: 'downloading', percent: 48.5, bytesPerSecond: 2048 }
  )
  fakeUpdater.emit('update-downloaded', {
    version: '0.5.1',
    releaseNotes: [{ note: 'Fixed updater UX.' }]
  })
  assert.equal(service.getState().downloadedVersion, '0.5.1')
  assert.equal(service.getState().releaseNotes, 'Fixed updater UX.')

  const sent = []
  service.install({ isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } })
  assert.equal(fakeUpdater.installCalls, 1)
  assert.equal(sent[0][0], 'update:state')
  assert.ok(pushed.length >= 4)
})

test('background check runs once on packaged builds', async () => {
  const service = new UpdaterService(() => {})
  service.startBackgroundCheck()
  service.startBackgroundCheck()
  // first check is in-flight; second start is ignored; allow the promise to settle
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fakeUpdater.checkCalls, 1)
})

test('reports no-update and error states without stale progress', () => {
  const service = new UpdaterService(() => {})
  fakeUpdater.emit('download-progress', { percent: 12, bytesPerSecond: 128 })
  fakeUpdater.emit('update-not-available', { version: '0.5.0' })
  assert.deepEqual(
    {
      status: service.getState().status,
      percent: service.getState().percent,
      bytesPerSecond: service.getState().bytesPerSecond,
      releaseNotes: service.getState().releaseNotes
    },
    { status: 'not-available', percent: null, bytesPerSecond: null, releaseNotes: null }
  )

  fakeUpdater.emit('error', new Error('network unavailable'))
  assert.equal(service.getState().status, 'error')
  assert.equal(service.getState().error, 'network unavailable')
})

test('keeps every updater action disabled in unpackaged builds', async () => {
  fakeApp.isPackaged = false
  const service = new UpdaterService(() => {})
  assert.equal(service.getState().status, 'disabled')

  service.startBackgroundCheck()
  await service.check()
  await service.download()
  service.install(null)
  assert.equal(fakeUpdater.checkCalls, 0)
  assert.equal(fakeUpdater.downloadCalls, 0)
  assert.equal(fakeUpdater.installCalls, 0)
})

async function bundleService() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../../src/main/services/UpdaterService.ts', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['builder-util-runtime'],
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
    plugins: [
      {
        name: 'updater-test-doubles',
        setup(builder) {
          builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'test-double' }))
          builder.onResolve({ filter: /^electron-updater$/ }, () => ({ path: 'electron-updater', namespace: 'test-double' }))
          builder.onLoad({ filter: /^electron$/, namespace: 'test-double' }, () => ({
            contents: 'export const app = globalThis.__zincUpdaterTestApp; export class BrowserWindow {}; export const net = globalThis.__zincUpdaterTestNet; export const session = globalThis.__zincUpdaterTestSession;',
            loader: 'js'
          }))
          builder.onLoad({ filter: /^electron-updater$/, namespace: 'test-double' }, () => ({
            contents: 'export const autoUpdater = globalThis.__zincUpdaterTestInstance;',
            loader: 'js'
          }))
        }
      }
    ]
  })
  return result.outputFiles[0].text
}
