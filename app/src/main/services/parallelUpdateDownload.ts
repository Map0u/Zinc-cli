import { createHash } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { createReadStream } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import type { IncomingHttpHeaders } from 'node:http'
import type { DownloadOptions } from 'builder-util-runtime'

// Use the same runtime as electron-updater for its CancellationError check.
const { CancellationError, configureRequestOptionsFromUrl, HttpError, HttpExecutor } =
  require('builder-util-runtime') as typeof import('builder-util-runtime')

type Headers = Record<string, string | string[]>
type Endpoint = { url: URL; headers: Headers }
type RangeRequest = EventEmitter & { end(): void; abort(): void }
type RangeResponse = EventEmitter & { statusCode?: number; headers: IncomingHttpHeaders }
type RangeResult = { redirect: string } | { total: number | null } | { data: Buffer }

export type UpdateRequest = (url: URL, headers: Headers, workerIndex?: number) => RangeRequest
export type UpdateDownload = (url: URL, destination: string, options: DownloadOptions) => Promise<string>
export const DEFAULT_UPDATE_CONCURRENCY = 6

interface DownloadConfig {
  request: UpdateRequest
  fallbackDownload: UpdateDownload
  prepare?: (signal: AbortSignal) => Promise<void>
  threshold?: number
  chunkSize?: number
  concurrency?: number
  idleTimeout?: number
}

const FOUR_MIB = 4 * 1024 * 1024
const MAX_REDIRECTS = 10
const MAX_RETRIES = 3
const PROGRESS_INTERVAL = 250
const SPEED_WINDOW = 1_000

class FatalUpdateDownloadError extends Error {}
class RangeDowngradeError extends Error {}

export async function parallelUpdateDownload(
  url: URL,
  destination: string,
  options: DownloadOptions,
  {
    request,
    fallbackDownload,
    prepare,
    threshold = FOUR_MIB,
    chunkSize = FOUR_MIB,
    concurrency = DEFAULT_UPDATE_CONCURRENCY,
    idleTimeout = 20_000
  }: DownloadConfig
): Promise<string> {
  const controller = new AbortController()
  const { signal } = controller
  const token = options.cancellationToken
  const cancel = () => controller.abort(new CancellationError())
  const headers: Headers = {}
  const defaults = Object.entries(configureRequestOptionsFromUrl(url.href, {}).headers ?? {})
  for (const [name, value] of [...defaults, ...Object.entries(options.headers ?? {})]) {
    if (value === undefined) continue
    headers[name.toLowerCase()] = typeof value === 'number' ? String(value) : value
  }
  headers['accept-encoding'] = 'identity'
  const source = { url, headers }

  async function probe() {
    let endpoint = source
    for (let redirects = 0; ; redirects++) {
      const result = await readRange(request, endpoint, 0, 0, null, signal, idleTimeout, undefined, 0)
      if ('total' in result) return { endpoint, total: result.total }
      if (!('redirect' in result) || redirects === MAX_REDIRECTS) {
        throw new FatalUpdateDownloadError('Too many update download redirects')
      }
      endpoint = redirectEndpoint(endpoint, result.redirect)
    }
  }

  token.once('cancel', cancel)
  if (token.cancelled) cancel()
  try {
    signal.throwIfAborted()
    if (prepare) {
      await token.createPromise<void>((resolve, reject) => {
        void prepare(signal).then(resolve, reject)
      })
    }
    let initial: Awaited<ReturnType<typeof probe>> | undefined
    try {
      initial = await probe()
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof FatalUpdateDownloadError) throw error
    }
    signal.throwIfAborted()
    if (initial?.total == null || initial.total < threshold) {
      const result = await fallbackDownload(url, destination, options)
      signal.throwIfAborted()
      return result
    }

    const { total } = initial
    let endpoint = initial.endpoint
    let refresh: Promise<void> | undefined
    let nextOffset = 0
    let transferred = 0
    const progress = createProgressReporter(total, options.onProgress)
    const file = await open(destination, 'w')

    async function refreshEndpoint(expired: Endpoint) {
      if (endpoint !== expired) return
      refresh ??= probe().then((latest) => {
        if (latest.total !== total) throw new Error('Update size changed during download')
        endpoint = latest.endpoint
      }).finally(() => { refresh = undefined })
      await refresh
    }

    async function downloadChunk(start: number, end: number, workerIndex: number): Promise<Buffer> {
      let received = 0
      let expired: Endpoint | undefined
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted()
        let current: Endpoint | undefined
        try {
          if (expired) await refreshEndpoint(expired)
          current = endpoint
          expired = undefined
          const result = await readRange(request, current, start, end, total, signal, idleTimeout, (size) => {
            if (size <= received) return
            transferred += size - received
            received = size
            if (transferred < total) progress(transferred)
          }, workerIndex)
          if ('data' in result) return result.data
          if ('redirect' in result) {
            expired = current
            throw new Error('Redirected while downloading an update range')
          }
          throw new RangeDowngradeError('Unexpected response while downloading an update range')
        } catch (error) {
          if (error instanceof RangeDowngradeError || error instanceof FatalUpdateDownloadError) throw error
          if (attempt === MAX_RETRIES) throw error
          if (current && error instanceof HttpError && [403, 404, 410].includes(error.statusCode)) expired = current
        }
      }
    }

    async function worker(workerIndex: number) {
      try {
        while (nextOffset < total) {
          signal.throwIfAborted()
          const start = nextOffset
          nextOffset = Math.min(start + chunkSize, total)
          const data = await downloadChunk(start, nextOffset - 1, workerIndex)
          for (let written = 0; written < data.length;) {
            signal.throwIfAborted()
            const { bytesWritten } = await file.write(data, written, data.length - written, start + written)
            if (bytesWritten === 0) throw new Error('Unable to write update data')
            written += bytesWritten
          }
        }
      } catch (error) {
        controller.abort(error)
      }
    }

    try {
      await Promise.all(
        Array.from({ length: Math.min(concurrency, Math.ceil(total / chunkSize)) }, (_, index) => worker(index))
      )
      signal.throwIfAborted()
    } catch (error) {
      await file.close()
      if (error instanceof RangeDowngradeError && !token.cancelled) {
        await rm(destination, { force: true })
        const result = await fallbackDownload(url, destination, options)
        if (token.cancelled) throw new CancellationError()
        return result
      }
      throw error
    }
    await file.close()

    await verifyDownload(destination, options, signal)
    signal.throwIfAborted()
    progress(total, true)
    signal.throwIfAborted()
    return destination
  } catch (error) {
    await rm(destination, { force: true })
    throw error
  } finally {
    token.removeListener('cancel', cancel)
  }
}

function redirectEndpoint(endpoint: Endpoint, location: string): Endpoint {
  const url = new URL(location, endpoint.url)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new FatalUpdateDownloadError('Unsupported update download redirect protocol')
  }
  const requestOptions = configureRequestOptionsFromUrl(endpoint.url.href, { headers: endpoint.headers })
  const { headers } = HttpExecutor.prepareRedirectUrlOptions(url.href, requestOptions)
  const forwarded = { ...endpoint.headers }
  for (const name of Object.keys(forwarded)) {
    if (!Object.hasOwn(headers ?? {}, name)) delete forwarded[name]
  }
  if (endpoint.url.origin !== url.origin) delete forwarded.host
  return { url, headers: forwarded }
}

function readRange(
  createRequest: UpdateRequest,
  endpoint: Endpoint,
  start: number,
  end: number,
  total: number | null,
  signal: AbortSignal,
  idleTimeout: number,
  onBytes?: (size: number) => void,
  workerIndex = 0
): Promise<RangeResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const request = createRequest(endpoint.url, { ...endpoint.headers, range: `bytes=${start}-${end}` }, workerIndex)
    let settled = false
    let ended = false
    let timer: ReturnType<typeof setTimeout>

    function finish(settle: () => void) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      settle()
      if (!ended) request.abort()
    }

    const fail = (error: unknown) => finish(() => reject(error))
    const done = (result: RangeResult) => finish(() => resolve(result))
    const cancel = () => fail(signal.reason)
    const interrupted = () => fail(new Error('Update range request closed before completion'))
    const resetTimeout = () => {
      clearTimeout(timer)
      timer = setTimeout(() => fail(new Error('Update range request timed out')), idleTimeout)
    }

    request.on('error', fail)
    request.on('abort', interrupted)
    request.on('redirect', (_status: number, _method: string, location: string) => done({ redirect: location }))
    request.on('response', (response: RangeResponse) => {
      response.on('error', fail)
      response.on('aborted', interrupted)
      response.on('close', () => { if (!ended) interrupted() })
      if (settled) return

      const status = response.statusCode ?? 0
      const { location, 'content-range': range, 'content-encoding': encoding } = response.headers
      if (status >= 300 && status < 400 && typeof location === 'string') return done({ redirect: location })

      const match = typeof range === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(range) : null
      const size = match ? Number(match[3]) : NaN
      const valid = status === 206 && match !== null && Number(match[1]) === start &&
        Number(match[2]) === end && Number.isSafeInteger(size) && size > end &&
        (encoding === undefined || encoding === 'identity')

      if (total === null) return done({ total: valid ? size : null })
      if (status === 200) return fail(new RangeDowngradeError('Server ignored Range header for update download'))
      if (status !== 206) return fail(new HttpError(status))
      if (!valid || size !== total) return fail(new Error('Invalid Content-Range for update download'))

      const data = Buffer.allocUnsafe(end - start + 1)
      let received = 0
      response.on('end', () => {
        ended = true
        if (received === data.length) done({ data })
        else fail(new Error('Incomplete update range'))
      })
      response.on('data', (chunk: Buffer) => {
        if (settled || chunk.length === 0) return
        if (received + chunk.length > data.length) return fail(new Error('Update range exceeded its expected size'))
        resetTimeout()
        received += chunk.copy(data, received)
        try {
          onBytes?.(received)
        } catch (error) {
          fail(error)
        }
      })
    })

    signal.addEventListener('abort', cancel, { once: true })
    resetTimeout()
    try {
      request.end()
    } catch (error) {
      fail(error)
    }
  })
}

function createProgressReporter(total: number, onProgress: DownloadOptions['onProgress']) {
  const samples = [{ time: performance.now(), transferred: 0 }]
  return (transferred: number, complete = false) => {
    if (!onProgress) return
    const time = performance.now()
    const last = samples[samples.length - 1]
    if (!complete && time - last.time < PROGRESS_INTERVAL) return
    while (samples.length > 1 && samples[1].time <= time - SPEED_WINDOW) samples.shift()
    const first = samples[0]
    samples.push({ time, transferred })
    onProgress({
      total,
      transferred,
      delta: transferred - last.transferred,
      percent: transferred / total * 100,
      bytesPerSecond: Math.round((transferred - first.transferred) * 1_000 / Math.max(1, time - first.time))
    })
  }
}

async function verifyDownload(destination: string, options: DownloadOptions, signal: AbortSignal) {
  const sha512 = options.sha512 != null ? createHash('sha512') : null
  const sha256 = options.sha2 != null ? createHash('sha256') : null
  if (!sha512 && !sha256) return
  try {
    for await (const chunk of createReadStream(destination, { signal })) {
      sha512?.update(chunk)
      sha256?.update(chunk)
    }
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
  if (sha512) {
    const expected = options.sha512!.trim()
    const isHex = expected.length === 128 && /^[0-9a-f]+$/i.test(expected)
    const actual = sha512.digest(isHex ? 'hex' : 'base64')
    if (isHex ? actual.toLowerCase() !== expected.toLowerCase() : actual !== expected) {
      throw new Error('Update SHA-512 checksum mismatch')
    }
  }
  if (sha256 && sha256.digest('hex').toLowerCase() !== options.sha2!.trim().toLowerCase()) {
    throw new Error('Update SHA-256 checksum mismatch')
  }
}
