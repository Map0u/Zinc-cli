/// <reference path="../../../preload/index.d.ts" />
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import {
  PTY_PORT_MESSAGE_TYPE,
  type PtyPortExitMessage,
  type PtySpawnOptions,
  type TerminalOptionsPush
} from '../../../shared/ptyProtocol'
import type { AiCliTool } from '../../../shared/aiCliTools'
import { DEFAULT_COLOR_SCHEME_ID, getColorScheme, resolveVariant, type ThemeMode } from '../colorSchemes'
import { getSystemThemeMode, onSystemThemeModeChange } from '../themeMode'
import { shouldTransparentizeTerminalBackgrounds, terminalThemeBackground } from './transparentTerminalBackground'
import { TransparentSgrStream } from './transparentSgrStream'
import { shouldTintSurfaceForGrok, surfaceBaseFor } from './grokFullscreenSurface'
import type { IDisposable } from '@xterm/xterm'

// CJK aliases sit after the Latin monospace fallbacks, before the generic
// `monospace` — Cascadia Mono/Consolas cover Latin glyphs, so those still win
// for ASCII; CJK characters (which they don't cover) fall through per-glyph
// to whichever Source Han Sans/Noto Sans CJK alias is actually installed,
// same rationale as index.css's #root stack.
const FONT_FALLBACK =
  '"Cascadia Mono", Consolas, "Source Han Sans SC", "Source Han Sans CN", "Noto Sans CJK SC", "Noto Sans SC", "思源黑体", monospace'

/**
 * The WebGL renderer rasterises glyphs into a texture atlas, which comes out
 * about a fifth lighter than the DOM renderer's text (measured on ink coverage
 * with JetBrains Mono 17px at 150% scaling, light and dark). A Medium weight
 * brings the two to within 2%; fonts without a Medium simply render Regular.
 */
const WEBGL_FONT_WEIGHT = '500'

/** How long handleExit waits for the port's own exit message before printing the notice itself. */
const EXIT_NOTICE_FALLBACK_MS = 1000
/** Background xterm parsing is deliberately bounded per scheduler frame. */
const BACKGROUND_FRAME_BUDGET_BYTES = 24 * 1024
/** Drain unusually large backlogs faster without pausing the PTY. */
const BACKGROUND_BACKLOG_BUDGET_BYTES = 256 * 1024
const BACKGROUND_FRAME_INTERVAL_MS = 16
const BACKGROUND_BACKLOG_INTERVAL_MS = 4
/** Warn when a sustained producer outruns background parsing; never pause ConPTY. */
const BACKGROUND_QUEUE_HIGH_WATER_BYTES = 8 * 1024 * 1024

const DEFAULT_OPTIONS: Required<TerminalOptionsPush> = {
  fontFamily: 'JetBrains Mono',
  fontSize: 16,
  cursorBlink: true,
  cursorStyle: 'block',
  scrollback: 3000,
  colorScheme: DEFAULT_COLOR_SCHEME_ID,
  themeMode: 'auto',
  // Match SettingsService: 0 = raw Acrylic through the terminal card.
  terminalOpacity: 0,
  gpuRendering: false,
  grokFullscreenSurfaceTint: false,
  imagePaste: 'cli'
}

/**
 * Explicit lifecycle of a terminal host, replacing the old ad-hoc
 * `ptyStarted` boolean + scattered "is the container measurable yet" checks:
 * - `idle`   xterm instance built but NOT opened into the DOM and NO pty
 *            spawned — the container isn't measurable yet (zero-size and/or
 *            web fonts not loaded). `activate()` is the only transition out.
 * - `starting` opened and first-fit done; pty creation is still pending.
 * - `ready`  pty creation succeeded. Input/resize flow to the pty.
 * - `exited` the pty process exited. Input/resize are suppressed; the terminal
 *            stays on screen showing its final buffer + an exit notice.
 */
type HostState = 'idle' | 'starting' | 'ready' | 'exited'

interface HostEntry {
  id: string
  container: HTMLElement
  term: Terminal
  fit: FitAddon
  spawnOptions: PtySpawnOptions
  state: HostState
  resizeObserver: ResizeObserver
  resizeTimer: number | null
  contextMenuListener: ((event: MouseEvent) => void) | null
  port: MessagePort | null
  /** Active OSC 11 handler that keeps the transparent default background; disposed when mode flips off. */
  transparentBgHandlers: IDisposable[]
  /** Rewrites black TUI backgrounds in the pty byte stream while the card is transparent; null otherwise. */
  sgrStream: TransparentSgrStream | null
  /**
   * AI CLI detected under this tab's shell, refreshed once per switch into
   * the alternate buffer (null until the answer arrives, when nothing is
   * detected, or in the normal buffer). Gates the Grok surface tint.
   */
  tool: AiCliTool | null
  /**
   * Bumped on every buffer switch. A tool lookup that returns after another
   * switch has already happened is stale and must be dropped.
   */
  toolLookupSeq: number
  /** True while this tab wears Grok's surface color — see grokFullscreenSurface.ts. */
  grokSurface: boolean
  /** Container size changed while hidden; the fit is deferred until the tab is shown. */
  geometryDirty: boolean
  /** GPU renderer, attached only while this host is the one on screen; null otherwise (DOM renderer). */
  webgl: WebglAddon | null
  /** The "[process exited]" line has been written (from the port or the IPC fallback). */
  exitNoticeShown: boolean
  /** Pending IPC-side fallback for the exit notice; cleared when a new session port arrives. */
  exitNoticeTimer: number | null
  /** Rewritten PTY bytes waiting for the global background parser scheduler. */
  pendingChunks: Uint8Array[]
  pendingBytes: number
  /** True while xterm is parsing one queued background chunk for this host. */
  writeInFlight: boolean
  /** Invalidates delayed callbacks belonging to a replaced PTY session. */
  outputGeneration: number
  /** Exit waits until this host's queued ANSI bytes have been parsed. */
  pendingExitCode: number | null
  /** Avoid repeating a warning for the same high-water event. */
  queueHighWaterLogged: boolean
}

/**
 * Owns every xterm.js instance + its pty binary output port. Deliberately
 * plain TypeScript, not a React component/hook: xterm manages its own DOM
 * inside the container React hands it, and must never be re-rendered by
 * React's reconciler (project rule). React only creates/removes the
 * container div and toggles its visibility.
 */
/** A transient user-facing notice the registry emits (e.g. a failed clipboard op). App maps these to localized toast text. */
export type TerminalNotice = 'copyFailed' | 'pasteFailed' | 'startFailed' | 'openExternalFailed'

export class TerminalHostRegistry {
  private readonly hosts = new Map<string, HostEntry>()
  private readonly titleHandlers = new Set<(id: string, title: string) => void>()
  private readonly noticeHandlers = new Set<(notice: TerminalNotice) => void>()
  private readonly surfaceHandlers = new Set<(id: string, tinted: boolean) => void>()
  private currentOptions: TerminalOptionsPush = { ...DEFAULT_OPTIONS }
  private systemMode: ThemeMode = getSystemThemeMode()
  /** Explicit user override from settings ('auto' defers to systemMode) — see themeMode.ts's ThemePreference. */
  private themePreference: 'auto' | 'light' | 'dark' = 'auto'
  /**
   * Web fonts must be loaded before an xterm is opened/fit: measuring cell
   * geometry against a fallback font and then reflowing once the real font
   * swaps in is exactly the garbage-first-fit class of bug the state machine
   * exists to prevent. Flips true once `document.fonts.ready` resolves, at
   * which point every still-`idle` host is re-checked for activation.
   */
  private fontsReady = false
  /**
   * The one host that is on screen (null while Settings is showing). Only it
   * may take keyboard focus, and only it re-fits eagerly: hidden hosts stay
   * laid out at full size, so without this a late-finishing background pty
   * start would steal focus, and every window resize would reflow every
   * hidden scrollback at once.
   */
  private activeId: string | null = null
  /** One xterm.write callback at a time keeps background parsing bounded and ordered. */
  private backgroundWriteOwner: { entry: HostEntry; token: object } | null = null
  private backgroundPumpTimer: number | null = null
  private backgroundPumpFast = false
  private backgroundCursor = 0
  /**
   * Set once WebGL failed to load or lost its context for good; every host
   * then stays on the DOM renderer for the rest of the session instead of
   * retrying a broken GPU path on each tab switch.
   */
  private webglDisabled = false

  private get mode(): ThemeMode {
    return this.themePreference === 'auto' ? this.systemMode : this.themePreference
  }

  constructor() {
    // The pty output port arrives via window.postMessage, not the zinc API —
    // see PTY_PORT_MESSAGE_TYPE's doc comment (contextBridge can't carry a
    // live MessagePort through a callback argument).
    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== window || event.data?.type !== PTY_PORT_MESSAGE_TYPE) return
      const port = event.ports[0]
      if (port) this.attachPort(event.data.id as string, port)
    })
    window.zinc.pty.onExit((id, exitCode) => this.handleExit(id, exitCode))
    window.zinc.onTerminalOptions((options) => this.applyOptions(options))
    // Windows-only fallback (see main's before-input-event handler): Alt+M/
    // Alt+V get swallowed by Chromium's system-accelerator handling before
    // this host's own attachCustomKeyEventHandler below ever sees them, so
    // main resolves the target host itself and hands us the raw sequence.
    window.zinc.shortcuts.onAltSequence((hostId, sequence) => {
      const entry = this.hosts.get(hostId)
      if (entry?.state !== 'ready') return
      window.zinc.pty.write(hostId, new TextEncoder().encode(sequence))
    })
    // Once real fonts are loaded, every host that was waiting on them (built
    // but not yet opened) can activate. Cell geometry measured against the
    // fallback font would otherwise force a reflow when the real font swaps in.
    document.fonts.ready
      .then(() => {
        this.fontsReady = true
        for (const entry of this.hosts.values()) this.tryActivate(entry)
      })
      .catch(() => {
        // `document.fonts.ready` rejecting is not something the spec really
        // allows, but never leave hosts stuck idle over it — treat fonts as
        // ready and let activation proceed against whatever is loaded.
        this.fontsReady = true
        for (const entry of this.hosts.values()) this.tryActivate(entry)
      })
    // Flipping the OS light/dark setting must re-theme already-open tabs the
    // same way a manual ColorScheme change does (same glyph-atlas staleness
    // problem — see applyOptions's comment).
    onSystemThemeModeChange((mode) => {
      this.systemMode = mode
      for (const entry of this.hosts.values()) this.retheme(entry)
    })
  }

  /** Creates an xterm instance in `container` and lazily spawns its pty once the terminal is open+fit. */
  createHost(id: string, container: HTMLElement, spawnOptions: PtySpawnOptions): void {
    if (this.hosts.has(id)) return

    // OSC 8 hyperlinks (Grok/Claude CLI etc.) use xterm's built-in OscLinkProvider.
    // Without linkHandler it shows a confirm() then window.open(), which Zinc's
    // setWindowOpenHandler denies — so even "OK" never opens a browser. Route
    // both OSC 8 and plain-text WebLinksAddon clicks through shell.openExternal.
    const openExternalLink = (_event: MouseEvent, uri: string): void => {
      try {
        void window.zinc.shell.openExternal(uri)
          .then((opened) => {
            if (!opened) this.notify('openExternalFailed')
          })
          .catch(() => this.notify('openExternalFailed'))
      } catch {
        this.notify('openExternalFailed')
      }
    }

    const term = new Terminal({
      fontFamily: this.fontFamilyString(),
      fontSize: this.currentOptions.fontSize ?? DEFAULT_OPTIONS.fontSize,
      cursorBlink: this.currentOptions.cursorBlink ?? DEFAULT_OPTIONS.cursorBlink,
      cursorStyle: this.currentOptions.cursorStyle ?? DEFAULT_OPTIONS.cursorStyle,
      scrollback: this.currentOptions.scrollback ?? DEFAULT_OPTIONS.scrollback,
      allowProposedApi: true,
      // Needed so xterm actually renders its (always fully transparent, see
      // themeFor) theme background instead of forcing it opaque - the real
      // TerminalOpacity tint comes entirely from the host div's CSS
      // background (App.tsx's `terminalSurfaceBg`, see chromeBackground.ts)
      // sitting behind the canvas.
      allowTransparency: true,
      // AI CLIs paint their own true-colour backgrounds (Claude Code's diff rows) and pick their own text colours;
      // where the pair is too close, xterm nudges the text lighter or darker until it reads (WCAG AA).
      minimumContrastRatio: 4.5,
      theme: this.themeFor(false),
      linkHandler: {
        activate: openExternalLink
      }
    })
    term.onTitleChange((title) => {
      for (const handler of this.titleHandlers) handler(id, title)
    })
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      const key = event.key.toLowerCase()

      // Copy. Ctrl+Shift+C always copies the selection (WT-style). Bare Ctrl+C
      // copies only when there IS a selection, otherwise it falls through as
      // the shell's interrupt (\x03) — the retained legacy behavior.
      if (event.ctrlKey && !event.altKey && !event.metaKey && key === 'c') {
        if (event.shiftKey) {
          this.copySelection(term)
          return false
        }
        return !this.copySelection(term)
      }

      // Ctrl+Shift+V: explicit paste via the native clipboard (text only).
      // Returning false only makes xterm skip the key — Chromium's own
      // Ctrl+Shift+V "paste as plain text" default still fires a native paste
      // event into the textarea, so it must be preventDefault-ed here or the
      // text lands twice (once native, once via pasteFromClipboard).
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && key === 'v') {
        event.preventDefault()
        this.pasteFromClipboard(term)
        return false
      }

      // Alt+M and Alt+V: pass through to PTY as ESC sequences.
      if (event.altKey && !event.ctrlKey && !event.metaKey && (key === 'm' || key === 'v')) {
        const sequence = key === 'm' ? '\x1bm' : '\x1bv'
        window.zinc.pty.write(id, new TextEncoder().encode(sequence))
        return false
      }

      // Ctrl+V (without Shift): let the browser's native paste event drive the
      // existing handlePaste/xterm chain (this is also the image-paste path).
      // Returning false only stops xterm from writing Ctrl+V (\x16) to the pty.
      // Kept as the native path deliberately — the a5385c3 double-paste fix.
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && key === 'v') {
        return false
      }

      return true
    })

    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new Unicode11Addon())
    term.loadAddon(new WebLinksAddon(openExternalLink))
    term.unicode.activeVersion = '11'

    const entry: HostEntry = {
      id,
      container,
      term,
      fit,
      spawnOptions,
      state: 'idle',
      resizeObserver: null as unknown as ResizeObserver,
      resizeTimer: null,
      contextMenuListener: null,
      port: null,
      transparentBgHandlers: [],
      sgrStream: null,
      tool: null,
      toolLookupSeq: 0,
      grokSurface: false,
      geometryDirty: false,
      webgl: null,
      exitNoticeShown: false,
      exitNoticeTimer: null,
      pendingChunks: [],
      pendingBytes: 0,
      writeInFlight: false,
      outputGeneration: 0,
      pendingExitCode: null,
      queueHighWaterLogged: false
    }
    this.syncTransparentBackgroundHandlers(entry)

    entry.contextMenuListener = (event) => this.handleContextMenu(entry, event)
    container.addEventListener('contextmenu', entry.contextMenuListener)

    term.buffer.onBufferChange(() => this.refreshToolForBuffer(entry))
    this.syncFullscreenState(entry)

    // Single resize path: the ResizeObserver is the *only* thing that reacts to
    // the container changing size. When the host is still `idle` a size change
    // is an activation trigger (the container just became measurable); once
    // `ready` it debounces a re-fit, and the resulting `term.resize` (below)
    // is what reports the new size to the pty — there is no separate resize
    // report anywhere, so a size is never sent twice. The 40ms debounce
    // coalesces resize storms (drag-resizing the window) into one fit.
    const observer = new ResizeObserver(() => {
      if (entry.resizeTimer !== null) window.clearTimeout(entry.resizeTimer)
      entry.resizeTimer = window.setTimeout(() => {
        if (entry.state === 'idle') {
          this.tryActivate(entry)
          return
        }
        if (!this.canFit(entry)) return
        if (entry.id !== this.activeId) {
          entry.geometryDirty = true
          return
        }
        // display:none/block toggles fire the observer even at 0x0 — never fit
        // a hidden container (that was the garbage-tiny-size regression).
        if (container.clientWidth > 0 && container.clientHeight > 0) {
          this.fitTerminal(entry)
        }
      }, 40)
    })
    observer.observe(container)
    entry.resizeObserver = observer

    term.onData((data) => {
      // Suppress input once the shell has exited (state !== 'ready'): the pty
      // is gone, so keystrokes have nowhere to go and must not resurrect a
      // dead session's write path.
      if (entry.state !== 'ready') return
      window.zinc.pty.write(id, new TextEncoder().encode(data))
    })
    term.onResize(({ cols, rows }) => {
      // The sole resize-report path. Gated on `ready` (Trap: the initial fit in
      // activate() fires this before the pty exists, and activate() sends the
      // starting size to create() itself — reporting here too would double-send
      // it). Also suppressed after exit.
      if (entry.state === 'ready') window.zinc.pty.resize(id, cols, rows)
    })

    this.hosts.set(id, entry)

    // Spawn is deferred to activate(): don't open/fit/spawn until the container
    // is actually measurable (non-zero size) and web fonts are loaded. Attempt
    // it now (the always-laid-out container usually already has a size); if not
    // yet ready, the ResizeObserver above and/or the fonts.ready handler will
    // retry.
    this.tryActivate(entry)
  }

  /**
   * Advances an `idle` host to `ready` iff its container is measurable and web
   * fonts are loaded. Idempotent and safe to call from any of the three
   * activation triggers (createHost, the ResizeObserver, fonts.ready) — a
   * no-op for hosts that are already activated or not yet eligible.
   */
  private tryActivate(entry: HostEntry): void {
    if (entry.state !== 'idle') return
    if (!this.fontsReady) return
    const rect = entry.container.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    this.activate(entry)
  }

  /** Opens the terminal, does the first fit, and starts its pty (state idle → starting → ready). */
  private activate(entry: HostEntry): void {
    entry.term.open(entry.container)

    // Capture-phase paste interception (parity §1.5): if the clipboard holds
    // an image file item, stop xterm from ever seeing it (preventDefault +
    // stopImmediatePropagation before xterm's own bubble-phase listener runs)
    // and route the bytes to main over IPC instead. Plain-text pastes fall
    // through untouched — xterm's own handler still runs them. Attached here,
    // not in createHost, because `term.textarea` only exists after open().
    entry.term.textarea?.addEventListener('paste', (event: ClipboardEvent) => this.handlePaste(entry.id, event), true)

    // First fit happens while still `idle`, so the onResize it triggers does
    // NOT report to the pty — create() below sends the starting size instead.
    this.fitTerminal(entry)
    entry.state = 'starting'

    // Lazily start the pty now, mirroring the WinUI `ready{cols,rows}` handshake.
    window.zinc.pty
      .create(entry.id, { ...entry.spawnOptions, cols: entry.term.cols, rows: entry.term.rows })
      .then(() => {
        // The tab may have been closed (or the process may already have
        // exited) while the async create handshake was in flight.
        if (this.hosts.get(entry.id) !== entry || entry.state !== 'starting') {
          window.zinc.pty.kill(entry.id)
          return
        }
        entry.state = 'ready'
        this.syncFullscreenState(entry)
        if (entry.container.clientWidth > 0 && entry.container.clientHeight > 0) {
          this.fitTerminal(entry)
          // Restored background tabs finish starting in any order; only the
          // tab on screen may take the keyboard.
          if (entry.id === this.activeId) {
            this.attachWebgl(entry)
            entry.term.focus()
          }
        }
      })
      .catch((err: unknown) => {
        console.error(`[terminal] failed to start pty for ${entry.id}:`, err)
        if (this.hosts.get(entry.id) !== entry || entry.state !== 'starting') return
        entry.state = 'exited'
        this.closePort(entry)
        this.notify('startFailed')
      })
  }

  /** Subscribes to transient notices (e.g. failed clipboard ops). Returns an unsubscribe function. */
  onNotice(handler: (notice: TerminalNotice) => void): () => void {
    this.noticeHandlers.add(handler)
    return () => this.noticeHandlers.delete(handler)
  }

  private notify(notice: TerminalNotice): void {
    for (const handler of this.noticeHandlers) handler(notice)
  }

  /**
   * Copies the terminal's current selection via the main-process clipboard
   * (never navigator.clipboard, which is permission/focus-gated in a sandboxed
   * renderer). Returns whether a copy was initiated (i.e. there was a
   * selection); emits a `copyFailed` notice if the write itself fails.
   */
  private copySelection(term: Terminal): boolean {
    if (!term.hasSelection()) return false
    const text = term.getSelection()
    term.clearSelection()
    window.zinc.clipboard
      .writeText(text)
      .then((ok) => {
        if (!ok) this.notify('copyFailed')
      })
      .catch(() => this.notify('copyFailed'))
    return true
  }

  /** Pastes clipboard text into the terminal via the main-process clipboard; emits a `pasteFailed` notice on read failure. */
  private pasteFromClipboard(term: Terminal): void {
    window.zinc.clipboard
      .readText()
      .then((text) => {
        // null = read failed (surface it); '' = genuinely empty clipboard (no-op).
        if (text === null) {
          this.notify('pasteFailed')
          return
        }
        if (text) term.paste(text)
      })
      .catch(() => this.notify('pasteFailed'))
  }

  /** Re-fits and refocuses a host after its container becomes visible (e.g. tab switch from display:none). */
  fitOnShow(id: string): void {
    const entry = this.hosts.get(id)
    if (!entry) return
    this.activeId = id
    // Wait a frame to let React fully update the DOM (especially important for
    // display:none→block transitions), then fit. This RAF is a transition-settle
    // delay, distinct from the readiness state machine: the ResizeObserver would
    // normally catch the size change, but delaying here ensures fit runs before
    // any subsequent ResizeObserver callbacks.
    requestAnimationFrame(() => {
      // The tab may have been closed, or another one shown, since this was queued.
      if (this.hosts.get(id) !== entry || this.activeId !== id) return
      if (entry.container.clientWidth <= 0 || entry.container.clientHeight <= 0) return
      // A host that never became measurable while hidden may still be idle when
      // first shown — activate it now rather than fit an unopened terminal.
      if (entry.state === 'idle') {
        this.tryActivate(entry)
        return
      }
      this.attachWebgl(entry)
      if (this.canFit(entry)) {
        entry.geometryDirty = false
        this.fitTerminal(entry)
      }
      entry.term.focus()
    })
  }

  focus(id: string): void {
    this.hosts.get(id)?.term.focus()
  }

  /**
   * Records which host is on screen (null = none, e.g. Settings is showing).
   * Call this before fitOnShow() for the newly shown tab.
   */
  setActiveHost(id: string | null): void {
    this.activeId = id
    for (const entry of this.hosts.values()) {
      if (entry.id !== id) this.detachWebgl(entry)
    }
    // A tab can become active with a backlog accumulated while hidden. The
    // scheduler sees the new active id and drains that backlog before any
    // subsequent bytes are written directly.
    if (id && this.hosts.get(id)?.pendingBytes) this.scheduleBackgroundPump()
    else if (this.hasPendingBackgroundOutput()) this.scheduleBackgroundPump()
  }

  /**
   * GPU rendering for the on-screen host only. Hidden hosts are paused
   * anyway (parked off-screen), and Chromium caps live WebGL contexts per
   * page, so one context follows the visible tab around. Any failure falls
   * back to xterm's DOM renderer for the rest of the session.
   */
  private attachWebgl(entry: HostEntry): void {
    if (!this.gpuRendering() || this.webglDisabled || entry.webgl || entry.state === 'idle' || entry.id !== this.activeId) return
    let addon: WebglAddon | null = null
    try {
      addon = new WebglAddon()
      addon.onContextLoss(() => {
        this.webglDisabled = true
        this.detachWebgl(entry)
      })
      entry.term.loadAddon(addon)
      entry.webgl = addon
      entry.term.options.fontWeight = WEBGL_FONT_WEIGHT
    } catch (err) {
      console.warn('[terminal] WebGL renderer unavailable, staying on DOM:', err)
      this.webglDisabled = true
      try {
        addon?.dispose()
      } catch {
        // A half-initialized addon may throw again on dispose; DOM rendering continues regardless.
      }
      entry.term.refresh(0, entry.term.rows - 1)
    }
  }

  private gpuRendering(): boolean {
    return this.currentOptions.gpuRendering ?? DEFAULT_OPTIONS.gpuRendering
  }

  private detachWebgl(entry: HostEntry): void {
    const addon = entry.webgl
    if (!addon) return
    entry.webgl = null
    entry.term.options.fontWeight = 'normal'
    try {
      addon.dispose()
    } catch {
      // Disposing after a context loss can throw; the DOM renderer takes over either way.
    }
    if (this.hosts.get(entry.id) === entry) entry.term.refresh(0, entry.term.rows - 1)
  }

  /** Opened hosts can re-fit locally; an exited one too (its final output must not clip), it just no longer reports to the pty. */
  private canFit(entry: HostEntry): boolean {
    return entry.state === 'ready' || entry.state === 'exited'
  }

  onTitleChange(handler: (id: string, title: string) => void): () => void {
    this.titleHandlers.add(handler)
    return () => this.titleHandlers.delete(handler)
  }

  /** Applies only changed settings to open terminals; geometry changes alone trigger a fit (parity §2.3). */
  applyOptions(options: TerminalOptionsPush): void {
    const previous = this.currentOptions
    const changed = <K extends keyof TerminalOptionsPush>(key: K): boolean =>
      options[key] !== undefined && options[key] !== previous[key]
    const fontFamilyChanged = changed('fontFamily')
    const fontSizeChanged = changed('fontSize')
    const cursorBlinkChanged = changed('cursorBlink')
    const cursorStyleChanged = changed('cursorStyle')
    const scrollbackChanged = changed('scrollback')
    const appearanceChanged = changed('colorScheme') || changed('themeMode')
    const opacityChanged = changed('terminalOpacity')
    const gpuRenderingChanged = changed('gpuRendering')
    const fullscreenChanged = changed('grokFullscreenSurfaceTint')
    this.currentOptions = { ...previous, ...options }
    if (options.themeMode !== undefined && (options.themeMode === 'auto' || options.themeMode === 'light' || options.themeMode === 'dark')) {
      this.themePreference = options.themeMode
    }
    for (const entry of this.hosts.values()) {
      if (fontFamilyChanged) entry.term.options.fontFamily = this.fontFamilyString()
      if (fontSizeChanged) entry.term.options.fontSize = options.fontSize
      if (cursorBlinkChanged) entry.term.options.cursorBlink = options.cursorBlink
      if (cursorStyleChanged) entry.term.options.cursorStyle = options.cursorStyle
      if (scrollbackChanged) entry.term.options.scrollback = options.scrollback
      if (gpuRenderingChanged) this.applyGpuRendering(entry)
      if (opacityChanged) this.syncTransparentBackgroundHandlers(entry)
      const wasTinted = entry.grokSurface
      if (fullscreenChanged || opacityChanged) this.syncFullscreenState(entry)
      // A tint transition already re-themes in syncGrokSurface; otherwise
      // repaint on an actual palette/opacity change, not on duplicate pushes.
      if ((appearanceChanged || opacityChanged) && wasTinted === entry.grokSurface) this.retheme(entry)
      // Font metrics or the scrollback scrollbar can change cols/rows. The
      // fit's onResize is the sole pty report path; cosmetic settings don't fit.
      if (this.canFit(entry) && (fontFamilyChanged || fontSizeChanged || scrollbackChanged)) {
        if (entry.id === this.activeId) this.fitTerminal(entry)
        else entry.geometryDirty = true
      }
    }
  }

  /**
   * The setting flipped: move this host to the other renderer. The two measure
   * cells differently, so the host on screen re-fits once the swap has painted;
   * hidden hosts re-fit when next shown.
   */
  private applyGpuRendering(entry: HostEntry): void {
    if (this.gpuRendering()) {
      // A deliberate opt-in gets a fresh try even after an earlier context loss.
      this.webglDisabled = false
      this.attachWebgl(entry)
    } else {
      this.detachWebgl(entry)
    }
    if (!this.canFit(entry)) return
    if (entry.id !== this.activeId) {
      entry.geometryDirty = true
      return
    }
    requestAnimationFrame(() => {
      if (this.hosts.get(entry.id) === entry && entry.id === this.activeId) this.fitTerminal(entry)
    })
  }

  destroyHost(id: string): void {
    const entry = this.hosts.get(id)
    if (!entry) return
    entry.resizeObserver.disconnect()
    if (entry.resizeTimer !== null) window.clearTimeout(entry.resizeTimer)
    if (entry.contextMenuListener) entry.container.removeEventListener('contextmenu', entry.contextMenuListener)
    this.clearTransparentBackgroundHandlers(entry)
    this.closePort(entry)
    this.resetBufferedOutput(entry)
    if (entry.exitNoticeTimer !== null) window.clearTimeout(entry.exitNoticeTimer)
    this.detachWebgl(entry)
    entry.term.dispose()
    window.zinc.pty.kill(id)
    this.hosts.delete(id)
    if (this.hasPendingBackgroundOutput()) this.scheduleBackgroundPump()
  }

  /**
   * While TerminalOpacity is 0, install xterm parser hooks that map black /
   * near-black *background* SGR (and OSC 11 default-bg) onto the transparent
   * default background so full-screen TUIs do not cover Acrylic. See
   * transparentTerminalBackground.ts.
   */
  private syncTransparentBackgroundHandlers(entry: HostEntry): void {
    const want = shouldTransparentizeTerminalBackgrounds(
      this.currentOptions.terminalOpacity ?? DEFAULT_OPTIONS.terminalOpacity
    )
    const have = entry.transparentBgHandlers.length > 0
    if (want === have) return
    if (!want) {
      this.clearTransparentBackgroundHandlers(entry)
      return
    }

    // Black SGR backgrounds are rewritten in the byte stream before xterm
    // sees them (writePtyOutput) — see transparentSgrStream.ts for why not
    // from a CSI handler.
    entry.sgrStream = new TransparentSgrStream()
    // OSC 11 sets the terminal's default background color. TUIs often push
    // `#000000` here for a "theme"; swallowing it keeps our transparent default.
    // A bare query (`OSC 11 ; ?`) still goes to xterm, which answers with the
    // scheme surface color, so TUIs can tell light from dark.
    const osc11 = entry.term.parser.registerOscHandler(11, (data) => data.trim() !== '?')
    entry.transparentBgHandlers = [osc11]
  }

  private clearTransparentBackgroundHandlers(entry: HostEntry): void {
    for (const d of entry.transparentBgHandlers) {
      try {
        d.dispose()
      } catch {
        // dispose is idempotent in practice; never block host teardown on it.
      }
    }
    entry.transparentBgHandlers = []
    if (entry.sgrStream) {
      // Hand xterm any partial sequence still held back, unmodified.
      const pending = entry.sgrStream.reset()
      entry.sgrStream = null
      if (pending.length > 0) this.writePtyOutput(entry, pending)
    }
  }

  /** Debug/verification helper: current scrollback+viewport text for a host. */
  getBufferText(id: string): string {
    const entry = this.hosts.get(id)
    if (!entry) return ''
    const buffer = entry.term.buffer.active
    const lines: string[] = []
    for (let i = 0; i < buffer.length; i++) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
    }
    return lines.join('\n')
  }

  /**
   * Intercepts a clipboard image paste (parity §1.5). Text on the clipboard
   * wins (a spreadsheet cell or a web selection also carries an image), so only
   * an image with no text is taken over.
   */
  private handlePaste(id: string, event: ClipboardEvent): void {
    const items = event.clipboardData?.items
    if (!items) return
    if ((event.clipboardData?.getData('text/plain') ?? '') !== '') return
    let imageFile: File | null = null
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        imageFile = item.getAsFile()
        if (imageFile) break
      }
    }
    if (!imageFile) return // plain text/no image: let xterm's own handler run normally.

    event.preventDefault()
    event.stopImmediatePropagation()

    const mime = imageFile.type
    // Read now, while the clipboard item is live; only the file fallback uses it.
    const bytes = imageFile.arrayBuffer()
    const saveToFile = (): void => {
      bytes
        .then((buffer) => {
          window.zinc.pty.pasteImage(id, new Uint8Array(buffer), mime)
        })
        .catch(() => {
          // Silent on failure per spec — a failed read just means the paste
          // has no visible effect.
        })
    }
    if ((this.currentOptions.imagePaste ?? DEFAULT_OPTIONS.imagePaste) !== 'cli') {
      saveToFile()
      return
    }
    // Main types the CLI's own image-paste key when an AI CLI is in front;
    // otherwise (or if the lookup fails) the image goes through a saved file.
    window.zinc.pty
      .pasteImageToCli(id)
      .then((handled) => {
        if (!handled) saveToFile()
      })
      .catch(saveToFile)
  }

  /**
   * Recomputes everything that depends on "which full-screen TUI is running in
   * this tab": today just the Grok surface tint, which reads three signals
   * (setting, buffer type, detected tool) that are refreshed together at every
   * point where one of them can have changed.
   */
  private syncFullscreenState(entry: HostEntry): void {
    this.syncGrokSurface(entry)
  }

  private syncGrokSurface(entry: HostEntry): void {
    const next = shouldTintSurfaceForGrok({
      enabled: this.currentOptions.grokFullscreenSurfaceTint ?? DEFAULT_OPTIONS.grokFullscreenSurfaceTint,
      hostReady: entry.state === 'ready',
      bufferType: entry.term.buffer.active.type,
      tool: entry.tool,
      terminalOpacity: this.currentOptions.terminalOpacity ?? DEFAULT_OPTIONS.terminalOpacity
    })
    if (next === entry.grokSurface) return
    entry.grokSurface = next
    // xterm's own background has to move with the card's, or the canvas and
    // the padding around it end up different colors — and inverse text would
    // be derived from the wrong surface (the 0.6.10 bug, inside Grok).
    this.retheme(entry)
    for (const handler of this.surfaceHandlers) handler(entry.id, next)
  }

  /** Subscribes to per-tab Grok surface-tint changes so React can retint the card. Returns an unsubscribe function. */
  onSurfaceTintChange(handler: (id: string, tinted: boolean) => void): () => void {
    this.surfaceHandlers.add(handler)
    return () => this.surfaceHandlers.delete(handler)
  }

  /** Whether `id` currently wears Grok's surface color (for a late subscriber / first render). */
  isSurfaceTinted(id: string): boolean {
    return this.hosts.get(id)?.grokSurface ?? false
  }

  /**
   * Entering the alternate buffer means *some* full-screen TUI started — vim,
   * less, htop, Codex and Grok all land here too, and only Grok gets the surface
   * tint. The renderer cannot see which CLI is running, so ask main once per
   * switch (rare event, so no polling) and cache it on the entry.
   *
   * Everything about this is deliberately fail-open: until the answer lands,
   * and whenever it is null or the call throws, `entry.tool` stays null and no
   * tint is applied.
   */
  private refreshToolForBuffer(entry: HostEntry): void {
    const seq = ++entry.toolLookupSeq
    if (entry.term.buffer.active.type !== 'alternate') {
      entry.tool = null
      this.syncFullscreenState(entry)
      return
    }
    entry.tool = null
    this.syncFullscreenState(entry)
    void window.zinc.pty
      .getForegroundTool(entry.id)
      .then((tool) => {
        // Dropped when the buffer switched again while we were waiting (a
        // quick `vim` in and out) or the host was destroyed meanwhile.
        if (seq !== entry.toolLookupSeq) return
        if (!this.hosts.has(entry.id)) return
        entry.tool = tool
        this.syncFullscreenState(entry)
      })
      .catch(() => {
        // Detection is best-effort; a failure just leaves the tint off.
      })
  }

  private handleContextMenu(entry: HostEntry, event: MouseEvent): void {
    event.preventDefault()
    // No copy/paste target before the terminal is opened or after it exits.
    if (entry.state !== 'ready') return
    // Right-click copies a selection if there is one, otherwise pastes —
    // matching the WinUI original. Both route through the main-process
    // clipboard helpers (which surface a notice on failure).
    if (entry.term.hasSelection()) {
      this.copySelection(entry.term)
    } else {
      this.pasteFromClipboard(entry.term)
    }
    entry.term.focus()
  }

  private attachPort(id: string, port: MessagePort): void {
    const entry = this.hosts.get(id)
    if (!entry) {
      port.close()
      return
    }
    // A session replacement (e.g. reconnect) can hand us a new port for an
    // id that already has one open — close the stale port and its listener
    // before wiring up the new one, otherwise both stay live until teardown.
    this.closePort(entry)
    this.resetBufferedOutput(entry)
    entry.port = port
    // A new port is a new pty session for this host: forget the previous
    // session's exit notice and its pending fallback.
    if (entry.exitNoticeTimer !== null) window.clearTimeout(entry.exitNoticeTimer)
    entry.exitNoticeTimer = null
    entry.exitNoticeShown = false
    // Write raw bytes straight into xterm's own streaming UTF-8 decoder —
    // do not TextDecoder.decode() to a string first, which can mangle a
    // multibyte character split across two chunks.
    port.onmessage = (event: MessageEvent<ArrayBuffer | PtyPortExitMessage>) => {
      const data = event.data
      if (data instanceof ArrayBuffer) {
        this.writePtyOutput(entry, new Uint8Array(data))
        return
      }
      if (data?.type === 'exit') {
        // The port preserves producer order, but background xterm parsing may
        // still be draining queued chunks. Keep the exit notice behind that
        // queue so no final ANSI bytes are overtaken or discarded.
        this.closePort(entry)
        this.finishExitAfterPendingOutput(entry, data.exitCode)
      }
    }
  }

  private resetBufferedOutput(entry: HostEntry): void {
    entry.outputGeneration += 1
    entry.pendingChunks = []
    entry.pendingBytes = 0
    entry.pendingExitCode = null
    entry.writeInFlight = false
    entry.queueHighWaterLogged = false
    entry.sgrStream?.reset()
    if (this.backgroundWriteOwner?.entry === entry) this.backgroundWriteOwner = null
    if (this.hasPendingBackgroundOutput()) this.scheduleBackgroundPump()
  }

  private closePort(entry: HostEntry): void {
    if (!entry.port) return
    entry.port.onmessage = null
    entry.port.close()
    entry.port = null
  }

  private handleExit(id: string, exitCode: number): void {
    const entry = this.hosts.get(id)
    if (!entry) return
    // Unbind immediately: mark the host exited so onData/onResize stop routing
    // to the now-dead pty, then leave the final buffer on screen with a notice.
    entry.state = 'exited'
    // The notice normally comes from the exit message on the output port,
    // behind the process's last output (this IPC can overtake it — even the
    // port itself may still be on its way to attachPort). Only if that
    // message never arrives is it printed from here.
    if (entry.exitNoticeTimer !== null) window.clearTimeout(entry.exitNoticeTimer)
    entry.exitNoticeTimer = window.setTimeout(() => {
      entry.exitNoticeTimer = null
      if (this.hosts.get(id) === entry) this.finishExitAfterPendingOutput(entry, exitCode)
    }, EXIT_NOTICE_FALLBACK_MS)
  }

  private showExitNotice(entry: HostEntry, exitCode: number): void {
    if (entry.exitNoticeTimer !== null) window.clearTimeout(entry.exitNoticeTimer)
    entry.exitNoticeTimer = null
    if (entry.exitNoticeShown) return
    entry.exitNoticeShown = true
    // A partial escape sequence still held by the SGR stream goes out first.
    const pending = entry.sgrStream?.reset()
    if (pending && pending.length > 0) entry.term.write(pending)
    entry.term.write(`\r\n\x1b[31m[process exited with code ${exitCode}]\x1b[0m\r\n`)
  }

  // Reassigning `theme` alone isn't enough for already-painted rows —
  // `refresh()` forces xterm to actually repaint every row against the new
  // theme instead of only the next line of fresh pty output. An idle host has
  // no opened terminal to refresh; the new theme option it's given here applies
  // when it opens.
  private retheme(entry: HostEntry): void {
    entry.term.options.theme = this.themeFor(entry.grokSurface)
    if (entry.state !== 'idle') entry.term.refresh(0, entry.term.rows - 1)
  }

  private fitTerminal(entry: HostEntry): void {
    this.preserveScrollPosition(entry, () => {
      const viewport = entry.term.element?.querySelector('.xterm-viewport') as HTMLElement | null
      if (viewport) viewport.scrollLeft = 0

      const dimensions = this.proposeDimensions(entry)
      if (!dimensions) return
      if (entry.term.cols === dimensions.cols && entry.term.rows === dimensions.rows) return

      // Keep the custom dimension proposal's scroll-position behavior, but
      // preserve FitAddon's other critical resize semantic: clear every canvas
      // layer before changing cols/rows. Without this, transparent xterm canvas
      // layers can retain pieces of the previous frame after a resize (most
      // visibly a full-screen TUI's right border), which reads as clipped or
      // horizontally displaced terminal content.
      const core = (entry.term as any)._core
      core?._renderService?.clear()
      entry.term.resize(dimensions.cols, dimensions.rows)
      entry.term.refresh(0, entry.term.rows - 1)

      // A hidden horizontal overflow axis can retain a non-zero scroll offset
      // even though it exposes no scrollbar. Reset immediately and once more
      // after Chromium has committed the resized canvas geometry.
      if (viewport) {
        viewport.scrollLeft = 0
        requestAnimationFrame(() => {
          if (viewport.isConnected) viewport.scrollLeft = 0
        })
      }
    })
  }

  private proposeDimensions(entry: HostEntry): { cols: number; rows: number } | null {
    const core = (entry.term as any)._core
    const cell = core?._renderService?.dimensions?.css?.cell
    if (!cell || cell.width <= 0 || cell.height <= 0) return null

    const rect = entry.container.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null

    const viewport = entry.term.element?.querySelector('.xterm-viewport') as HTMLElement | null
    const measuredScrollbarWidth = viewport ? Math.max(0, viewport.offsetWidth - viewport.clientWidth) : 0
    const coreScrollbarWidth = entry.term.options.scrollback === 0 ? 0 : (core?.viewport?.scrollBarWidth ?? 0)
    const scrollbarWidth = Math.max(measuredScrollbarWidth, coreScrollbarWidth)

    const availableWidth = Math.max(0, rect.width - scrollbarWidth - 1)
    const availableHeight = Math.max(0, rect.height)
    return {
      cols: Math.max(2, Math.floor(availableWidth / cell.width)),
      rows: Math.max(1, Math.floor(availableHeight / cell.height))
    }
  }

  private writePtyOutput(entry: HostEntry, raw: Uint8Array): void {
    const data = entry.sgrStream ? entry.sgrStream.push(raw) : raw
    if (data.length === 0) return
    // An active host with no history takes the zero-extra-delay path. Once a
    // host has queued bytes, every later chunk joins that queue so xterm sees a
    // single ordered byte stream when a tab is switched back into view.
    if (entry.id === this.activeId && entry.pendingChunks.length === 0 && !entry.writeInFlight) {
      entry.term.write(data)
      return
    }
    entry.pendingChunks.push(data)
    entry.pendingBytes += data.byteLength
    if (entry.pendingBytes >= BACKGROUND_QUEUE_HIGH_WATER_BYTES && !entry.queueHighWaterLogged) {
      entry.queueHighWaterLogged = true
      console.warn(`[terminal] output queue for ${entry.id} exceeded ${BACKGROUND_QUEUE_HIGH_WATER_BYTES} bytes`)
    }
    this.scheduleBackgroundPump()
  }

  private hasPendingBackgroundOutput(): boolean {
    for (const entry of this.hosts.values()) if (entry.pendingBytes > 0) return true
    return false
  }

  private scheduleBackgroundPump(): void {
    if (this.backgroundWriteOwner) return
    const fast = [...this.hosts.values()].some((entry) =>
      (entry.id === this.activeId && entry.pendingBytes > 0) ||
      entry.pendingBytes >= BACKGROUND_QUEUE_HIGH_WATER_BYTES
    )
    if (this.backgroundPumpTimer !== null) {
      if (!fast || this.backgroundPumpFast) return
      // A queue crossed the high watermark or became active after a normal timer was armed.
      window.clearTimeout(this.backgroundPumpTimer)
    }
    this.backgroundPumpFast = fast
    // Main disables Chromium background throttling so this timer continues
    // draining offscreen/minimized queues instead of replaying history on focus.
    this.backgroundPumpTimer = window.setTimeout(() => {
      this.backgroundPumpTimer = null
      this.pumpBackgroundOutput()
    }, fast ? BACKGROUND_BACKLOG_INTERVAL_MS : BACKGROUND_FRAME_INTERVAL_MS)
  }

  /**
   * One queued xterm.write per frame keeps the parser cooperative. Active
   * output is selected first; otherwise hosts rotate so one busy background
   * tab cannot monopolize the renderer.
   */
  private pumpBackgroundOutput(): void {
    if (this.backgroundWriteOwner) return
    const entries = [...this.hosts.values()]
    if (entries.length === 0) return

    const active = this.activeId ? this.hosts.get(this.activeId) : undefined
    const candidate = active?.pendingBytes
      ? active
      : this.nextBackgroundEntry(entries)
    if (!candidate || candidate.pendingBytes === 0) {
      this.finishPendingExitNotices()
      return
    }

    const budget = (candidate.id === this.activeId || candidate.pendingBytes >= BACKGROUND_QUEUE_HIGH_WATER_BYTES)
      ? BACKGROUND_BACKLOG_BUDGET_BYTES : BACKGROUND_FRAME_BUDGET_BYTES
    const chunk = this.takePendingBytes(candidate, Math.min(budget, candidate.pendingBytes))
    if (!chunk) return
    candidate.pendingBytes -= chunk.byteLength
    if (candidate.pendingBytes < BACKGROUND_QUEUE_HIGH_WATER_BYTES / 2) candidate.queueHighWaterLogged = false
    candidate.writeInFlight = true
    const generation = candidate.outputGeneration
    const token = {}
    this.backgroundWriteOwner = { entry: candidate, token }
    candidate.term.write(chunk, () => {
      // Old callbacks must neither clear a new generation's in-flight write
      // nor release a newer pump that happens to use the same HostEntry.
      if (this.backgroundWriteOwner?.token === token) this.backgroundWriteOwner = null
      if (candidate.outputGeneration === generation) candidate.writeInFlight = false
      this.finishPendingExitNotices()
      if (this.hasPendingBackgroundOutput()) this.scheduleBackgroundPump()
    })
  }

  /**
   * Coalesces consecutive small chunks up to `limit` bytes so bursts of tiny
   * TUI/spinner frames drain in budgeted batches instead of replaying one
   * chunk per timer tick.
   */
  private takePendingBytes(entry: HostEntry, limit: number): Uint8Array | null {
    const queue = entry.pendingChunks
    if (queue.length === 0 || limit <= 0) return null
    const first = queue[0]
    if (first.byteLength > limit) {
      const piece = this.slicePendingChunk(first, limit)
      queue[0] = first.subarray(piece.byteLength)
      return piece
    }
    if (queue.length === 1 || first.byteLength === limit) {
      queue.shift()
      return first
    }
    let total = 0
    let count = 0
    while (count < queue.length && total + queue[count].byteLength <= limit) {
      total += queue[count].byteLength
      count += 1
    }
    let tail: Uint8Array | null = null
    if (count < queue.length && limit - total >= 64) {
      const remaining = limit - total
      const next = queue[count]
      const sliced = this.slicePendingChunk(next, remaining)
      if (sliced.byteLength > 0 && sliced.byteLength < next.byteLength) {
        tail = sliced
        queue[count] = next.subarray(sliced.byteLength)
      }
    }
    const merged = new Uint8Array(total + (tail ? tail.byteLength : 0))
    let offset = 0
    for (let i = 0; i < count; i += 1) {
      merged.set(queue[i], offset)
      offset += queue[i].byteLength
    }
    if (tail) merged.set(tail, offset)
    if (count > 0) queue.splice(0, count)
    return merged
  }

  /** Prefer a nearby newline; otherwise cut before a UTF-8 continuation and not after ESC. */
  private slicePendingChunk(chunk: Uint8Array, limit: number): Uint8Array {
    let cut = limit
    for (let i = limit - 1; i >= Math.max(0, limit - 1024); i -= 1) {
      if (chunk[i] === 0x0a) return chunk.subarray(0, i + 1)
    }
    while (cut > 0 && (chunk[cut] & 0xc0) === 0x80) cut -= 1
    while (cut > 1 && chunk[cut - 1] === 0x1b) cut -= 1
    return chunk.subarray(0, cut || limit)
  }

  private nextBackgroundEntry(entries: HostEntry[]): HostEntry | undefined {
    const count = entries.length
    for (let offset = 0; offset < count; offset += 1) {
      const index = (this.backgroundCursor + offset) % count
      const entry = entries[index]
      if (entry.id === this.activeId || entry.pendingBytes === 0) continue
      this.backgroundCursor = (index + 1) % count
      return entry
    }
    return undefined
  }

  private finishExitAfterPendingOutput(entry: HostEntry, exitCode: number): void {
    entry.pendingExitCode = exitCode
    if (entry.pendingBytes > 0 || entry.writeInFlight) {
      this.scheduleBackgroundPump()
      return
    }
    entry.pendingExitCode = null
    this.showExitNotice(entry, exitCode)
  }

  private finishPendingExitNotices(): void {
    for (const entry of this.hosts.values()) {
      if (entry.pendingExitCode !== null && entry.pendingBytes === 0 && !entry.writeInFlight) {
        const exitCode = entry.pendingExitCode
        entry.pendingExitCode = null
        this.showExitNotice(entry, exitCode)
      }
    }
  }

  private preserveScrollPosition(entry: HostEntry, action: () => void): void {
    const before = this.captureScrollPosition(entry)
    action()
    this.restoreScrollPosition(entry, before)
  }

  private captureScrollPosition(entry: HostEntry): {
    viewportY: number
    wasAtBottom: boolean
    alternate: boolean
  } {
    const buffer = entry.term.buffer.active
    return {
      viewportY: buffer.viewportY,
      wasAtBottom: buffer.viewportY >= buffer.baseY,
      alternate: buffer.type === 'alternate'
    }
  }

  private restoreScrollPosition(
    entry: HostEntry,
    before: { viewportY: number; wasAtBottom: boolean; alternate: boolean }
  ): void {
    // Alternate buffer has no scrollback. Forcing "at bottom" on every PTY
    // chunk fights a full-screen TUI redraw.
    if (before.alternate) return

    const restore = (): void => {
      if (before.wasAtBottom) {
        entry.term.scrollToBottom()
        return
      }
      entry.term.scrollToLine(Math.min(before.viewportY, entry.term.buffer.active.baseY))
    }

    restore()
    requestAnimationFrame(restore)
  }

  private fontFamilyString(): string {
    return `"${this.currentOptions.fontFamily ?? DEFAULT_OPTIONS.fontFamily}", ${FONT_FALLBACK}`
  }

  // Fully transparent (surface RGB at alpha 0) ONLY while the card itself is
  // see-through (TerminalOpacity 0); otherwise the scheme's own surface color,
  // opaque. terminalThemeBackground() carries the reason: xterm also derives
  // the color of inverse (SGR 7) text from theme.background.
  //
  // The transparent branch stays because xterm paints ON TOP of the host div's
  // CSS background (App.tsx's `terminalSurfaceBg`, see chromeBackground.ts,
  // which already carries the real rgba(12,12,12,opacity) tint). A *partially*
  // transparent theme background would make both layers blend against the
  // window backdrop independently and stack (two 0.4-alpha layers compose to
  // ~0.64, not 0.4) - measured via direct pixel sampling: an older WebGL
  // addon showed A=255 (it ignored theme alpha; 0.18 clears to alpha 0, which
  // is all Zinc now asks of it), and the DOM renderer showed A=163 (0.4 + 0.4*(1-0.4) = 0.64 ≈ 163/255), while the
  // surrounding CSS-only padding gap correctly showed A=102 (0.4). An *opaque*
  // theme background does not stack - it simply repaints the same color the
  // CSS layer already resolves to (Acrylic renders any alpha > 0 as fully
  // opaque, see chromeBackground.ts), so only the gap the canvas doesn't cover
  // is still CSS-only, and it matches.
  private themeFor(grokSurface: boolean): ITheme {
    const scheme = getColorScheme(this.currentOptions.colorScheme)
    const variant = resolveVariant(scheme, this.mode)
    return {
      // Only the surface follows Grok. The ANSI palette stays the user's:
      // Grok paints every cell of its canvas itself, so the 16 colors are not
      // what clashes — only the frame around the canvas is.
      ...variant.ansi,
      background: terminalThemeBackground(
        this.currentOptions.terminalOpacity ?? DEFAULT_OPTIONS.terminalOpacity,
        surfaceBaseFor(grokSurface, this.currentOptions.colorScheme, this.mode)
      )
    }
  }
}

export const terminalHostRegistry = new TerminalHostRegistry()
