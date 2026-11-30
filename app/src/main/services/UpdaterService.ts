import { app, BrowserWindow, net, session as electronSession, type Session } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { UpdateInfo } from 'builder-util-runtime'
import type { UpdateState } from '../../shared/updateProtocol'
import {
  DEFAULT_UPDATE_CONCURRENCY,
  parallelUpdateDownload,
  type UpdateDownload
} from './parallelUpdateDownload'

type PushState = (state: UpdateState) => void

export class UpdaterService {
  private backgroundCheckStarted = false
  private checkInFlight = false

  private readonly state: UpdateState = {
    status: app.isPackaged ? 'idle' : 'disabled',
    currentVersion: app.getVersion(),
    availableVersion: null,
    downloadedVersion: null,
    percent: null,
    bytesPerSecond: null,
    error: app.isPackaged ? null : 'Updates are only available in packaged builds.',
    lastCheckedAt: null,
    releaseNotes: null
  }

  constructor(private readonly pushState: PushState) {
    // Discover + download automatically; install only on explicit user action.
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.disableDifferentialDownload = true
    autoUpdater.disableWebInstaller = true

    const { httpExecutor } = autoUpdater as typeof autoUpdater & { httpExecutor?: { download: UpdateDownload } }
    if (typeof httpExecutor?.download === 'function') {
      const fallbackDownload = httpExecutor.download.bind(httpExecutor)
      httpExecutor.download = (url, destination, options) => {
        // netSession is a lazy Electron getter and can only be accessed after app readiness.
        // Give each concurrent worker its own non-persistent partition so Chromium opens
        // independent TCP connections instead of coalescing all Range streams onto one HTTP/2 socket.
        const baseSession = autoUpdater.netSession
        const workerSessions = resolveWorkerSessions(baseSession)
        return parallelUpdateDownload(url, destination, options, {
          fallbackDownload,
          prepare: workerSessions.length > 0
            ? async (signal) => {
                await Promise.all(workerSessions.map((s) => applyEnvironmentProxy(s, url, signal)))
              }
            : undefined,
          request: (target, headers, workerIndex = 0) => {
            const targetSession = workerSessions.length > 0
              ? workerSessions[workerIndex % workerSessions.length]
              : baseSession
            const request = net.request({ url: target.href, headers, redirect: 'manual', session: targetSession })
            request.on('login', (authInfo, callback) => autoUpdater.emit('login', authInfo, callback))
            return request
          }
        })
      }
    }

    autoUpdater.on('checking-for-update', () => this.patch({ status: 'checking', error: null }))
    autoUpdater.on('update-available', (info) => {
      this.patch({
        status: 'available',
        availableVersion: versionFrom(info),
        releaseNotes: releaseNotesFrom(info),
        error: null,
        lastCheckedAt: new Date().toISOString()
      })
    })
    autoUpdater.on('update-not-available', () => {
      this.patch({
        status: 'not-available',
        availableVersion: null,
        releaseNotes: null,
        percent: null,
        bytesPerSecond: null,
        error: null,
        lastCheckedAt: new Date().toISOString()
      })
    })
    autoUpdater.on('download-progress', (progress) => {
      this.patch({
        status: 'downloading',
        percent: Number.isFinite(progress.percent) ? progress.percent : null,
        bytesPerSecond: Number.isFinite(progress.bytesPerSecond) ? progress.bytesPerSecond : null,
        error: null
      })
    })
    autoUpdater.on('update-downloaded', (info) => {
      this.patch({
        status: 'downloaded',
        downloadedVersion: versionFrom(info),
        availableVersion: versionFrom(info),
        releaseNotes: releaseNotesFrom(info) ?? this.state.releaseNotes,
        percent: 100,
        bytesPerSecond: null,
        error: null
      })
    })
    autoUpdater.on('error', (err) => this.setError(err))
  }

  getState(): UpdateState {
    return { ...this.state }
  }

  /**
   * One silent packaged-build check after the window is ready so the rail
   * badge can appear without visiting About. Failures stay in state only —
   * no modal. Skipped when unpackaged or already started / mid-flight /
   * already holding a download.
   */
  startBackgroundCheck(): void {
    if (!app.isPackaged) return
    if (this.backgroundCheckStarted) return
    if (this.checkInFlight) return
    if (
      this.state.status === 'available' ||
      this.state.status === 'downloading' ||
      this.state.status === 'downloaded'
    ) {
      return
    }
    this.backgroundCheckStarted = true
    void this.check().catch(() => {
      // check() records updater failures; never leave a background rejection unhandled.
    })
  }

  async check(): Promise<UpdateState> {
    if (!this.ensureEnabled()) return this.getState()
    if (this.checkInFlight) return this.getState()
    this.checkInFlight = true
    this.patch({ status: 'checking', error: null })
    try {
      const result = await autoUpdater.checkForUpdates()
      // autoDownload starts a separate promise; the check itself can succeed while it rejects.
      if (result?.downloadPromise) {
        void result.downloadPromise.catch((error) => {
          try {
            this.setError(error)
          } catch {
            // State was patched even if notifying the renderer failed.
          }
        })
      }
    } catch (error) {
      this.setError(error)
    } finally {
      this.checkInFlight = false
    }
    return this.getState()
  }

  /** Manual download / retry when autoDownload did not complete. */
  async download(): Promise<UpdateState> {
    if (!this.ensureEnabled()) return this.getState()
    if (this.state.status !== 'available' && this.state.status !== 'error') return this.getState()
    this.patch({ status: 'downloading', percent: 0, bytesPerSecond: null, error: null })
    try {
      await autoUpdater.downloadUpdate()
    } catch (error) {
      this.setError(error)
    }
    return this.getState()
  }

  install(win: BrowserWindow | null): UpdateState {
    if (!this.ensureEnabled()) return this.getState()
    if (this.state.status !== 'downloaded') return this.getState()
    try {
      if (win && !win.isDestroyed()) {
        win.webContents.send('update:state', this.getState())
      }
      autoUpdater.quitAndInstall(false, true)
    } catch (error) {
      this.setError(error)
    }
    return this.getState()
  }

  private setError(error: unknown): void {
    this.patch({
      status: 'error',
      error: errorMessage(error),
      percent: null,
      bytesPerSecond: null
    })
  }

  private ensureEnabled(): boolean {
    if (app.isPackaged) return true
    this.patch({ status: 'disabled', error: 'Updates are only available in packaged builds.' })
    return false
  }

  private patch(patch: Partial<UpdateState>): void {
    Object.assign(this.state, patch)
    this.pushState(this.getState())
  }
}

function resolveWorkerSessions(baseSession: Session | undefined): Session[] {
  if (!baseSession) return []
  if (typeof electronSession?.fromPartition !== 'function') return [baseSession]
  const sessions: Session[] = [baseSession]
  for (let i = 1; i < DEFAULT_UPDATE_CONCURRENCY; i++) {
    sessions.push(electronSession.fromPartition(`zinc-updater-worker-${i}`, { cache: false }))
  }
  return sessions
}

async function applyEnvironmentProxy(session: Session, url: URL, signal: AbortSignal): Promise<void> {
  const http = proxyServer(process.env.HTTP_PROXY ?? process.env.http_proxy)
  const https = proxyServer(process.env.HTTPS_PROXY ?? process.env.https_proxy) ?? http
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? ''
  if (!(url.protocol === 'https:' ? https : http)) return
  const proxyRules = [http && `http=${http}`, https && `https=${https}`].filter(Boolean).join(';')
  try {
    // Check both the requested host and the release CDN host before applying
    // environment proxies: if a system PAC routes one host directly and another
    // through a proxy, leave the OS/PAC policy untouched.
    const probes = [url.href, 'https://objects.githubusercontent.com/']
    for (const target of probes) {
      const proxy = await session.resolveProxy(target)
      if (signal.aborted || proxy.trim() !== 'DIRECT') return
    }
    await session.setProxy({ proxyRules, proxyBypassRules: noProxy })
  } catch {
    // The environment proxy is optional. Keep using the updater session if it cannot be configured.
  }
}

function proxyServer(value: string | undefined): string | undefined {
  if (!value?.trim()) return
  try {
    const proxy = new URL(value.includes('://') ? value : `http://${value}`)
    if (proxy.host && ['http:', 'https:', 'socks4:', 'socks5:'].includes(proxy.protocol)) {
      return `${proxy.protocol}//${proxy.host}`
    }
  } catch {
    // Ignore malformed environment values.
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || String(error)
  if (error !== null && typeof error === 'object' && 'message' in error) {
    const message = error.message
    if (typeof message === 'string' && message) return message
  }
  return String(error)
}

function versionFrom(info: UpdateInfo): string {
  return info.version || app.getVersion()
}

function releaseNotesFrom(info: UpdateInfo): string | null {
  const notes: unknown = info.releaseNotes
  if (notes == null) return null
  if (typeof notes === 'string') {
    const trimmed = notes.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (Array.isArray(notes)) {
    const parts: string[] = []
    for (const entry of notes as unknown[]) {
      if (typeof entry === 'string') {
        const trimmed = entry.trim()
        if (trimmed) parts.push(trimmed)
        continue
      }
      if (entry && typeof entry === 'object' && 'note' in entry) {
        const note = (entry as { note: unknown }).note
        if (typeof note === 'string') {
          const trimmed = note.trim()
          if (trimmed) parts.push(trimmed)
        }
      }
    }
    return parts.length > 0 ? parts.join('\n\n') : null
  }
  return null
}
