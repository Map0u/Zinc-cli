import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { CancellationError, CancellationToken } from 'builder-util-runtime'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../../src/main/services/parallelUpdateDownload.ts', import.meta.url))],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['builder-util-runtime'],
  banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` }
})
const { parallelUpdateDownload } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
)

const data = Buffer.from(Array.from({ length: 1003 }, (_, index) => index % 251))
const sha512 = createHash('sha512').update(data).digest('base64')

async function serve(t, onRequest) {
  const server = createServer(onRequest)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  })
  return new URL(`http://127.0.0.1:${server.address().port}/installer.exe`)
}

function rangeResponse(req, res) {
  const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range).map(Number)
  res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${data.length}` })
  return data.subarray(start, end + 1)
}

async function downloadFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'zinc-update-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return {
    destination: join(directory, 'installer.exe'),
    options: { sha512, cancellationToken: new CancellationToken() },
    config: {
      request: (url, headers) => request(url, { headers }),
      fallbackDownload: () => assert.fail('Unexpected fallback'),
      threshold: 100,
      chunkSize: 128,
      concurrency: 3,
      idleTimeout: 1_000
    }
  }
}

test('probes once, writes concurrent CDN ranges in order, and reports verified completion', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  const progress = []
  options.onProgress = (entry) => progress.push(entry)
  options.headers = { Authorization: 'Bearer test-value' }
  let active = 0
  let peak = 0
  const ranges = []
  const cdn = await serve(t, async (req, res) => {
    assert.equal(req.headers.authorization, undefined)
    const body = rangeResponse(req, res)
    if (req.headers.range === 'bytes=0-0') return res.end(body)
    ranges.push(req.headers.range)
    active++
    peak = Math.max(peak, active)
    res.write(body.subarray(0, 1))
    await delay(req.headers.range === 'bytes=0-127' ? 320 : 290)
    active--
    res.end(body.subarray(1))
  })
  let originRequests = 0
  const origin = await serve(t, (req, res) => {
    originRequests++
    assert.equal(req.headers.authorization, 'Bearer test-value')
    assert.equal(req.headers.range, 'bytes=0-0')
    res.writeHead(302, { Location: cdn.href }).end()
  })

  assert.equal(await parallelUpdateDownload(origin, destination, options, config), destination)
  assert.deepEqual(await readFile(destination), data)
  assert.equal(originRequests, 1)
  assert.equal(peak, config.concurrency)
  assert.deepEqual(ranges.slice().sort(), [
    'bytes=0-127', 'bytes=128-255', 'bytes=256-383', 'bytes=384-511',
    'bytes=512-639', 'bytes=640-767', 'bytes=768-895', 'bytes=896-1002'
  ])
  assert.ok(progress.length > 1)
  let previous = 0
  for (const entry of progress) {
    assert.equal(entry.total, data.length)
    assert.equal(entry.percent, entry.transferred / data.length * 100)
    assert.equal(entry.delta, entry.transferred - previous)
    assert.ok(entry.delta > 0 && entry.bytesPerSecond > 0)
    previous = entry.transferred
  }
  assert.equal(previous, data.length)
})

test('falls back for a small file, unsupported or invalid ranges, and a failed probe', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  const url = await serve(t, (req, res) => {
    if (req.url === '/small') return res.writeHead(206, { 'Content-Range': 'bytes 0-0/10' }).end('x')
    if (req.url === '/invalid') return res.writeHead(206, { 'Content-Range': 'bytes 1-1/500' }).end('x')
    if (req.url === '/failed') return req.destroy()
    return res.writeHead(200).end(data)
  })
  for (const path of ['/small', '/invalid', '/failed', '/unsupported']) {
    const original = new URL(path, url)
    let calls = 0
    const fallbackDownload = async (target, file, downloadOptions) => {
      assert.equal(target, original)
      assert.equal(downloadOptions, options)
      assert.equal(file, destination)
      calls++
      return file
    }
    assert.equal(await parallelUpdateDownload(original, destination, options, { ...config, fallbackDownload }), destination)
    assert.equal(calls, 1)
  }
})

test('stops probing after ten redirects and fails instead of looping in fallback', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  let requests = 0
  let fallbackCalls = 0
  const url = await serve(t, (_req, res) => {
    requests++
    res.writeHead(302, { Location: '/installer.exe' }).end()
  })
  await assert.rejects(
    parallelUpdateDownload(url, destination, options, {
      ...config,
      fallbackDownload: async () => {
        fallbackCalls++
        return destination
      }
    }),
    /Too many update download redirects/
  )
  assert.equal(requests, 11)
  assert.equal(fallbackCalls, 0)
})

test('aborts an idle partial response and retries the same range', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  let attempts = 0
  let closed
  const url = await serve(t, (req, res) => {
    const body = rangeResponse(req, res)
    if (req.headers.range === 'bytes=0-127' && ++attempts === 1) {
      closed = once(res, 'close')
      res.write(body.subarray(0, 1))
      return
    }
    res.end(body)
  })
  await parallelUpdateDownload(url, destination, options, { ...config, idleTimeout: 150 })
  assert.equal(attempts, 2)
  await closed
  assert.deepEqual(await readFile(destination), data)
})

test('refreshes an expired CDN redirect once for concurrent ranges', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  let probes = 0
  const url = await serve(t, (req, res) => {
    if (req.url === '/installer.exe') {
      probes++
      return res.writeHead(302, { Location: probes === 1 ? '/old' : '/new' }).end()
    }
    if (req.url === '/old' && req.headers.range !== 'bytes=0-0') return res.writeHead(403).end()
    return res.end(rangeResponse(req, res))
  })
  await parallelUpdateDownload(url, destination, options, config)
  assert.equal(probes, 2)
  assert.deepEqual(await readFile(destination), data)
})

test('cleans up after three retries when a chunk has the wrong byte range', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  let failures = 0
  const url = await serve(t, (req, res) => {
    if (req.headers.range === 'bytes=0-127') {
      failures++
      return res.writeHead(206, { 'Content-Range': `bytes 1-128/${data.length}` }).end(data.subarray(1, 129))
    }
    return res.end(rangeResponse(req, res))
  })
  await assert.rejects(parallelUpdateDownload(url, destination, options, config), /Invalid Content-Range/)
  assert.equal(failures, 4)
  await assert.rejects(readFile(destination), { code: 'ENOENT' })
})

test('aborts an in-flight download on cancellation and removes the destination', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  let closed
  const url = await serve(t, (req, res) => {
    const body = rangeResponse(req, res)
    if (req.headers.range === 'bytes=0-0') return res.end(body)
    closed = once(res, 'close')
    res.write(body.subarray(0, 1))
    options.cancellationToken.cancel()
  })
  await assert.rejects(parallelUpdateDownload(url, destination, options, config), CancellationError)
  await closed
  assert.deepEqual(options.cancellationToken.listeners('cancel'), [])
  await assert.rejects(readFile(destination), { code: 'ENOENT' })
})

test('cancels a pending probe without calling the fallback', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  const url = await serve(t, () => options.cancellationToken.cancel())
  await assert.rejects(parallelUpdateDownload(url, destination, options, config), CancellationError)
  await assert.rejects(readFile(destination), { code: 'ENOENT' })
})

test('removes the file and withholds completion if verification fails', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  options.sha512 = 'incorrect'
  options.onProgress = ({ percent }) => assert.ok(percent < 100)
  const url = await serve(t, (req, res) => res.end(rangeResponse(req, res)))
  await assert.rejects(parallelUpdateDownload(url, destination, options, config), /SHA-512 checksum mismatch/)
  await assert.rejects(readFile(destination), { code: 'ENOENT' })
})

test('removes a partial file left by a failed fallback download', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  const url = await serve(t, (_req, res) => res.end(data))
  const fallbackDownload = async () => {
    await writeFile(destination, data.subarray(0, 1))
    throw new Error('Fallback failed')
  }
  await assert.rejects(parallelUpdateDownload(url, destination, options, { ...config, fallbackDownload }), /Fallback failed/)
  await assert.rejects(readFile(destination), { code: 'ENOENT' })
})

test('falls back cleanly when server honors probe range but downgrades chunk range to 200 OK', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  let fallbackCalls = 0
  const url = await serve(t, (req, res) => {
    if (req.headers.range === 'bytes=0-0') return res.end(rangeResponse(req, res))
    res.writeHead(200, { 'Content-Length': String(data.length) }).end(data)
  })
  const fallbackDownload = async () => {
    fallbackCalls++
    await writeFile(destination, data)
    return destination
  }
  assert.equal(await parallelUpdateDownload(url, destination, options, { ...config, fallbackDownload }), destination)
  assert.equal(fallbackCalls, 1)
  assert.deepEqual(await readFile(destination), data)
})

test('accepts 128-character hex SHA-512 checksums in addition to base64', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  const hexSha512 = createHash('sha512').update(data).digest('hex')
  const url = await serve(t, (req, res) => res.end(rangeResponse(req, res)))
  await parallelUpdateDownload(url, destination, { ...options, sha512: hexSha512 }, config)
  assert.deepEqual(await readFile(destination), data)
})

test('does not abort when Electron ClientRequest emits close immediately after end()', async (t) => {
  const { destination, options, config } = await downloadFixture(t)
  const url = await serve(t, (req, res) => res.end(rangeResponse(req, res)))
  const electronLikeRequest = (target, headers) => {
    const req = config.request(target, headers)
    const origEnd = req.end.bind(req)
    req.end = (...args) => {
      const out = origEnd(...args)
      queueMicrotask(() => req.emit('close'))
      return out
    }
    return req
  }
  await parallelUpdateDownload(url, destination, options, { ...config, request: electronLikeRequest })
  assert.deepEqual(await readFile(destination), data)
})
