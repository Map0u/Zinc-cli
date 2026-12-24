import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  shell,
} from "electron";
import type {
  BrowserWindowConstructorOptions,
  IpcMainEvent,
  IpcMainInvokeEvent,
  Input,
} from "electron";
import { startFamilyBridge } from "./services/FamilyBridge";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { applyWindowMaterial } from "./windowMaterial";
import { PtyManager } from "./pty/PtyManager";
import { TabContextService } from "./services/TabContextService";
import { createProjectRootResolver } from "./services/ProjectRoot";
import { installSharedConout } from "./pty/sharedConout";
import conoutPumpWorkerPath from "./pty/conoutPumpWorker?modulePath";
import { SettingsService } from "./services/SettingsService";
import { SessionStateService } from "./services/SessionStateService";
import { ClaudeSessionBindings } from "./services/ClaudeSessionBindings";
import { UpdaterService } from "./services/UpdaterService";
import {
  detectActiveSessionToolMatch,
  detectActiveToolMatch,
  hasActiveActivityTool,
  snapshotProcesses,
} from "./services/ToolDetector";
import { PasteImageService, toWslPath } from "./services/PasteImageService";
import { resolveShellId, ShellDiscoveryService } from "./services/ShellDiscovery";
import { getProcessCwd, getProcessStartedMs } from "./processCwd";
import { getSystemAccentLight2 } from "./accentColor";
import type {
  PtyCreateOptions,
  TerminalOptionsPush,
} from "../shared/ptyProtocol";
import type { SettingsPatch, ZincSettings } from "../shared/settingsTypes";
import { SessionTool, isValidRendererSnapshot } from "../shared/sessionState";
import type { RendererSessionSnapshot } from "../shared/sessionState";
import {
  extractAntigravitySessionId,
  extractClaudeAttachJobId,
  extractCodexSessionId,
  isReportedSessionFresh,
} from "../shared/sessionPersist";
import { prepareClaudeRestoreResolver } from "./services/ClaudeBackgroundJobs";
import type { AiCliTool } from "../shared/aiCliTools";
import { TAB_CONTEXT_CHANNEL, TAB_CONTEXT_SUBSCRIBE_CHANNEL } from "../shared/tabActivity";
import { decideImagePaste, IMAGE_PASTE_KEY } from "../shared/imagePaste";
import {
  MAIN_FALLBACK_ACCELERATORS,
  SHORTCUT_ACTIONS,
} from "../shared/keybindings";
import { acceleratorFromCodeAndModifiers } from "../shared/shortcutAccelerator";

// True only for `npm run dev` (electron-vite sets this to the dev server URL).
// Requires BOTH conditions: `!app.isPackaged` alone is also true for
// `npm run start` (preview of a built app), and `ELECTRON_RENDERER_URL` alone
// could in principle be set as an env var ahead of launching a *packaged*
// binary — neither must be sufficient by itself to open the CDP port on a
// real build.
const isDev = !app.isPackaged && Boolean(process.env["ELECTRON_RENDERER_URL"]);
const APP_ID = "space.457workshop.zinc";

// CDP regression tests must never read or mutate the developer's real
// settings/session-state files. An explicit override is honored only by an
// unpackaged app; a packaged Zinc build ignores the environment variable.
const testUserDataOverride = !app.isPackaged
  ? process.env["ZINC_TEST_USER_DATA"]?.trim()
  : "";
if (testUserDataOverride) {
  const isolatedUserData = resolve(testUserDataOverride);
  mkdirSync(isolatedUserData, { recursive: true });
  app.setPath("userData", isolatedUserData);
}

// Keep renderer timers running when Zinc is minimized or covered by a
// fullscreen window so background/occluded tabs keep draining xterm's VT
// parser in memory instead of accumulating megabytes to replay on refocus.
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");

// CDP debug port — dev only, never enabled in a packaged build or preview.
if (isDev) {
  app.commandLine.appendSwitch("remote-debugging-port", "9336");
}

// Dev-only test flag: keep the window fully non-intrusive during CDP-driven
// verification (never steals foreground focus from whoever is at the
// keyboard). No effect on normal user runs — this env var is never set then.
const isTestSilent = isDev && process.env["ZINC_TEST_SILENT"] === "1";
// Same dark base as renderer/src/colorSchemes.ts's monochrome surfaceBase
// ([18, 18, 18]).
const LINUX_WINDOW_BACKGROUND = "#121212";

// A second process must not register IPC, construct state services or run
// whenReady initialization after losing the lock: it would share the primary
// process's settings and session-state files and could overwrite its snapshot.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {

app.on("second-instance", (_event, commandLine) => {
  // The custom installer launches this exact second instance request before
  // replacing or uninstalling Zinc. app.quit() keeps the normal before-quit
  // persistence path intact instead of terminating Zinc's PTY tree directly.
  if (commandLine.includes("--installer-request-quit")) {
    skipCloseConfirm = true;
    app.quit();
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

// Strip Electron's default application menu. It binds its own accelerators for
// several of our shortcut actions (View role: CmdOrCtrl+0/Plus/- for zoom,
// Window role: CmdOrCtrl+W for close) which would otherwise swallow the
// keydown before our renderer-side shortcut manager ever sees it (M4).
Menu.setApplicationMenu(null);

const settingsService = new SettingsService(
  join(app.getPath("userData"), "settings.json"),
);
const claudeSessionBindings = new ClaudeSessionBindings(app.getPath("userData"));
const sessionStateService = new SessionStateService(
  join(app.getPath("userData"), "session-state.json"),
  () => claudeSessionBindings.settingsFilePath(),
);
// This cache is populated once after Electron is ready. The probe itself is
// asynchronous and its registry/WSL failures are intentionally non-fatal.
const shellDiscoveryService = new ShellDiscoveryService();
const pasteImageService = new PasteImageService(app.getPath("userData"));

/** Projects the persisted settings fields the terminal bridge understands (parity §2.3 `options`). */
function terminalOptionsFrom(settings: ZincSettings): TerminalOptionsPush {
  return {
    fontFamily: settings.FontFamily,
    fontSize: settings.FontSize,
    cursorBlink: settings.CursorBlink,
    cursorStyle: settings.CursorStyle,
    scrollback: settings.Scrollback,
    colorScheme: settings.ColorScheme,
    themeMode: settings.ThemePreference,
    terminalOpacity: settings.TerminalOpacity,
    gpuRendering: settings.GpuRendering,
    grokFullscreenSurfaceTint: settings.GrokFullscreenSurfaceTint,
    imagePaste: settings.ImagePaste,
  };
}

function applyUiZoom(win: BrowserWindow, zoom: number): void {
  if (win.webContents.isDestroyed()) return;
  win.webContents.setZoomFactor(zoom);
}

function windowState(win: BrowserWindow): {
  platform: string;
  fullScreen: boolean;
} {
  return { platform: process.platform, fullScreen: win.isFullScreen() };
}

function pushWindowState(win: BrowserWindow): void {
  if (win.webContents.isDestroyed()) return;
  win.webContents.send("window:stateChanged", windowState(win));
}

// Empirically confirmed (screenshot + live repro): win32's `titleBarOverlay`
// caption buttons can leave a stale ghost paint — a second, slightly offset
// copy of the minimize/maximize/close glyphs — after a fullscreen enter/leave
// transition. A real resize forces Chromium to fully repaint the overlay
// region and the ghost disappears; growing-then-shrinking by 1px is
// imperceptible to the user but has the same effect. win32 only — this
// overlay doesn't exist on Linux/macOS.
function nudgeTitleBarOverlayRepaint(win: BrowserWindow): void {
  if (process.platform !== "win32" || win.isDestroyed()) return;
  const [w, h] = win.getSize();
  win.setSize(w + 1, h);
  setTimeout(() => {
    if (!win.isDestroyed()) win.setSize(w, h);
  }, 50);
}

let mainWindow: BrowserWindow | null = null;

function isTrustedIpcSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents,
  );
}

let lastUiZoom = settingsService.get().UiZoom;

// Set at the top of `before-quit`, before any cleanup runs. Guards the
// window-close handler below: without it, an OS window-close (title-bar X /
// Alt+F4) would destroy this window's webContents *before* `before-quit`
// ever fires (Electron's window-all-closed → app.quit() → before-quit
// ordering runs after the window is already gone), and PtyManager kills
// every pty tied to a destroyed WebContents (see PtyManager.attachWebContents)
// — so persistSessionState() would find no live ptyManager session for any
// tab and silently fall back every cwd to homedir instead of the real one.
let isQuitting = false;
let skipCloseConfirm = false;
let closeConfirmationInProgress = false;

// Set by the renderer's ShortcutManager while the settings page's "record a
// new binding" UI is capturing raw keydowns (see `shortcuts:setRecordingActive`
// below). While true, the before-input-event fallback stands down so a combo
// that happens to match an *existing* binding (e.g. re-recording over
// Ctrl+Tab) reaches the recording handler instead of being actioned here first.
let shortcutRecordingActive = false;

/** Wires the before-input-event fallback for `win` (M4 fix: Ctrl+Tab / Ctrl+Shift+Tab). */
function attachShortcutFallback(win: BrowserWindow): void {
  win.webContents.on("before-input-event", (event, input: Input) => {
    if (shortcutRecordingActive) return;
    if (input.type !== "keyDown") return;
    // Windows treats Alt as a "system" modifier (WM_SYSKEYDOWN) and Chromium's
    // views::FocusManager intercepts Alt+<letter> for its own accelerator/
    // mnemonic processing before the keydown ever reaches the page — the same
    // class of Chromium-swallowed-before-the-renderer-sees-it problem as
    // Ctrl+Tab above, just OS-specific to win32 instead of universal. The
    // renderer's own attachCustomKeyEventHandler (TerminalHostRegistry.ts)
    // still owns this on Linux/macOS, where it isn't swallowed.
    if (
      process.platform === "win32" &&
      input.alt &&
      !input.control &&
      !input.meta &&
      (input.code === "KeyM" || input.code === "KeyV")
    ) {
      const tabId = resolveActiveTabId();
      if (!tabId) return;
      event.preventDefault();
      win.webContents.send(
        "terminal:altSequence",
        tabId,
        input.code === "KeyM" ? "\x1bm" : "\x1bv",
      );
      return;
    }
    const accelerator = acceleratorFromCodeAndModifiers(input.code, {
      ctrl: input.control,
      shift: input.shift,
      alt: input.alt,
      meta: input.meta,
    });
    if (accelerator === null) return;
    // Only the accelerators Chromium may swallow before the renderer sees them
    // need this main-side fallback — every other combo the renderer's own
    // capture-phase ShortcutManager handles. See MAIN_FALLBACK_ACCELERATORS in
    // the single arbitration table (shared/keybindings.ts).
    if (!MAIN_FALLBACK_ACCELERATORS.has(accelerator)) return;
    // Bindings are re-read on every event, so whichever action the user has
    // *currently* bound to this accelerator is the one that gets forwarded —
    // a full reverse lookup across every action, not just nextTab/prevTab.
    const bindings = settingsService.get().Keybindings;
    const action = SHORTCUT_ACTIONS.find(
      (candidate) => bindings[candidate] === accelerator,
    );
    if (!action) return;
    event.preventDefault();
    win.webContents.send("shortcuts:trigger", action);
  });
}

/** Pushes the current appearance options (parity §2.3) to `win`. */
function pushTerminalOptions(win: BrowserWindow): void {
  if (win.webContents.isDestroyed()) return;
  win.webContents.send(
    "terminal:options",
    terminalOptionsFrom(settingsService.get()),
  );
}

function createWindow(): BrowserWindow {
  const windowOptions: BrowserWindowConstructorOptions = {
    width: 1220,
    height: 760,
    // Taskbar/alt-tab icon. `app.getAppPath()` is the project root in dev and
    // the app.asar root in packaged builds; `resources/icon.*` is included by
    // electron-builder's `files` list.
    icon: join(
      app.getAppPath(),
      "resources",
      process.platform === "win32" ? "icon.ico" : "icon.png",
    ),
    show: false,
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  };

  if (process.platform === "win32") {
    // No `backgroundColor` / `transparent` here — both paint an opaque
    // surface over the Acrylic material (MATERIAL-RESULT.md conclusion A).
    // `backgroundMaterial` must be set right here, at construction time;
    // calling `setBackgroundMaterial()` afterwards for the *first*
    // application never renders (same doc).
    windowOptions.backgroundMaterial = "acrylic";
    // Old app: `ExtendsContentIntoTitleBar = true` + `SetTitleBar(DragRegion)`
    // (MainWindow.xaml.cs) — content fills the title bar area, but the
    // *system* min/max/close caption buttons stay put at the top-right,
    // drawn by the OS, not hidden. `titleBarOverlay` is Electron's equivalent:
    // a custom draggable region with native-styled caption buttons overlaid.
    // Height matches the 48px top strip; transparent color lets the overlay
    // blend into our own drag-region background instead of painting its own.
    windowOptions.titleBarStyle = "hidden";
    windowOptions.titleBarOverlay = {
      color: "rgba(0,0,0,0)",
      symbolColor: "#cccccc",
      height: 48,
    };
  } else {
    windowOptions.backgroundColor = LINUX_WINDOW_BACKGROUND;
  }

  const win = new BrowserWindow(windowOptions);
  // Zinc renders a local application document. All external browsing goes
  // through the validated shell:openExternal IPC route; renderer-controlled
  // navigation, popups and webviews are rejected at the WebContents boundary.
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || !sessionSnapshotReady || isQuitting) return;
    // A reload reuses tab-1, tab-2, ... in a new renderer generation. Save
    // the old generation while its PTYs are still alive, then drop its cached
    // identity and processes before the new renderer can reuse those ids.
    try {
      persistSessionState({ scanTools: true, syncWrite: true });
    } catch (err) {
      console.error("[renderer reload] session persist failed", err);
    }
    stopSessionPersistTimers();
    sessionSnapshotReady = false;
    latestSessionSnapshot = { tabs: [], activeIndex: -1 };
    sessionStateService.resetRendererGeneration();
    shortcutRecordingActive = false;
    foregroundToolCache.clear();
    for (const pending of pendingPtyCreates.values()) {
      if (pending.senderId === win.webContents.id) pending.cancelled = true;
    }
    ptyManager.killAllForSender(win.webContents.id, false);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  if (process.platform === "linux") {
    win.maximize();
  }

  applyWindowMaterial(win);

  attachShortcutFallback(win);

  win.once("ready-to-show", () => {
    // Defensive re-apply (same rationale as windowMaterial.ts's restore/focus
    // handlers, MATERIAL-RESULT.md): the `showInactive()` path under
    // ZINC_TEST_SILENT never fires a `focus` event, so without this the
    // Acrylic material's first-paint state on that path would be unverified.
    // Harmless no-op if Acrylic already rendered correctly.
    if (process.platform === "win32" && !win.isDestroyed()) {
      win.setBackgroundMaterial("acrylic");
    }
    if (isTestSilent) {
      win.setPosition(-3000, 0);
      win.showInactive();
    } else {
      win.show();
    }
    // Packaged builds: one quiet GitHub Releases check so the rail badge can
    // appear without opening Settings. CDP/silent test profiles skip network.
    if (!isTestSilent) {
      updaterService.startBackgroundCheck();
    }
  });

  // Renderer's terminal bridge subscribes to `terminal:options` at module-eval
  // time (before React even mounts), so this fires well before any tab is
  // created — first tabs pick up persisted appearance settings, not the
  // registry's hardcoded fallback defaults.
  win.webContents.on("did-finish-load", () => {
    pushTerminalOptions(win);
  });

  if (isDev && process.env["ELECTRON_RENDERER_URL"]) {
    win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  win.on("enter-full-screen", () => pushWindowState(win));
  win.on("leave-full-screen", () => {
    pushWindowState(win);
    // The overlay is hidden during real exclusive fullscreen, so there's
    // nothing to repaint on the way in — only on the way back to windowed,
    // where the ghost from before entering fullscreen can linger.
    nudgeTitleBarOverlayRepaint(win);
  });

  // OS window-close path (title-bar X / Alt+F4): defer to the unified
  // `before-quit` shutdown instead of letting Electron destroy this window
  // (and, via PtyManager, every pty attached to it) immediately. Re-routing
  // through `app.quit()` guarantees `before-quit`'s persistSessionState()
  // runs first, while ptys are still alive — see `isQuitting`'s doc comment.
  // No-op on the renderer-initiated quit path (app:requestQuit → app.quit()):
  // `before-quit` already fires — and sets `isQuitting` — before Electron
  // gets around to closing this window.
  win.on("close", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    if (skipCloseConfirm || latestSessionSnapshot.tabs.length <= 1) {
      skipCloseConfirm = true;
      app.quit();
      return;
    }
    if (closeConfirmationInProgress) return;
    closeConfirmationInProgress = true;
    const language = settingsService.get().Language;
    const useChinese =
      language === "zh" ||
      (language === "auto" && app.getLocale().toLowerCase().startsWith("zh"));
    const tabCount = latestSessionSnapshot.tabs.length;
    void dialog
      .showMessageBox(win, {
        type: "warning",
        buttons: useChinese ? ["关闭", "取消"] : ["Close", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        title: useChinese ? "关闭 Zinc？" : "Close Zinc?",
        message: useChinese
          ? `仍有 ${tabCount} 个标签页打开。确定关闭 Zinc 吗？`
          : `${tabCount} tabs are still open. Close Zinc?`,
      })
      .then(({ response }) => {
        if (response === 0) {
          skipCloseConfirm = true;
          app.quit();
        }
      })
      .catch((err: unknown) => {
        console.error("[window] close confirmation failed", err);
      })
      .finally(() => {
        closeConfirmationInProgress = false;
      });
  });

  return win;
}

app.whenReady().then(() => {
  // Windows toast notifications (renderer's `new Notification()`) need an
  // AUMID to surface at all in an unpackaged dev build — without one,
  // Chromium's notification silently no-ops instead of showing anything.
  if (process.platform === "win32") app.setAppUserModelId(APP_ID);
  shellDiscoveryService.start();
  if (process.platform === 'win32') {
    sessionStateService.onFamilyMismatch = (id, stale) => {
      if (mainWindow && !mainWindow.webContents.isDestroyed() && !isQuitting)
        mainWindow.webContents.send('session:familyMismatch', id, stale);
    };
    const bridge = startFamilyBridge({
      save: () => persistSessionState({scanTools: true}),
      authentic: (id, key) => ptyManager.ownsFamilyKey(id, key),
      snapshot: () => latestSessionSnapshot,
      live: liveClaudeSessions,
      create: async (ownerId, label, ticket, identity) => {
        if (isQuitting || !sessionSnapshotReady || !mainWindow || mainWindow.webContents.isDestroyed()) return false;
        const view = mainWindow.webContents;
        return new Promise<boolean>(resolve => {
          const ttl = 3500;
          const expiresAt = Date.now() + ttl;
          const timeout = setTimeout(() => { childRequests.delete(ticket); resolve(false) }, ttl);
          childRequests.set(ticket, {ownerId, finish: ok => {
            clearTimeout(timeout);
            childRequests.delete(ticket);
            // Bind the requesting conversation before a deferred disk save or a /clear.
            resolve(ok && ptyManager.getRunIdInternal(ownerId) === identity.run &&
              sessionStateService.acceptFamilyIdentity(ownerId, identity.conversation));
          }});
          view.send('session:newChild', ownerId, label, ticket, expiresAt);
        });
      }
    });
    app.once('before-quit', () => bridge.close());
  }
  mainWindow = createWindow();
  applyUiZoom(mainWindow, settingsService.get().UiZoom);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });
}).catch((error: unknown) => {
  console.error("[app] initialization failed", error);
  app.quit();
});

// Pushes both the terminal-relevant subset and the full settings object
// (for the settings page's own state) on every applied change.
settingsService.onChange((settings) => {
  if (!mainWindow || mainWindow.webContents.isDestroyed()) return;
  if (settings.UiZoom !== lastUiZoom) {
    lastUiZoom = settings.UiZoom;
    applyUiZoom(mainWindow, settings.UiZoom);
  }
  pushTerminalOptions(mainWindow);
  mainWindow.webContents.send("settings:changed", settings);
});

// node-pty spawns a private Worker per PTY just to drain its conout pipe; share one.
// Must run before the first spawn. Falls back to node-pty's own worker if its
// internals are not the shape we expect.
if (!installSharedConout(require("node-pty/lib/windowsConoutConnection"), conoutPumpWorkerPath).installed) {
  console.warn("[pty] node-pty ConoutConnection not recognised; keeping one worker per PTY");
}

const ptyManager = new PtyManager(
  () => claudeSessionBindings.settingsFilePath(),
  (id) => {
    foregroundToolCache.delete(id);
    tabContexts.drop(id);
  },
  (id, cwdReported) => tabContexts.noteOutput(id, cwdReported),
  () => settingsService.get().PreciseAiStatus,
);
// Per-tab cwd / project / tool, pushed to the rail whenever one changes.
function userFolders(): string[] {
  const home = homedir();
  // getPath follows the shell's known-folder redirects (localized names, OneDrive); the literal
  // names cover a profile where that redirect is missing or points elsewhere.
  const redirected = (["desktop", "downloads", "documents"] as const).map((name) => {
    try {
      return app.getPath(name);
    } catch {
      return "";
    }
  });
  const literal = ["Desktop", "Downloads", "Documents"].flatMap((name) => [join(home, name), join(home, "OneDrive", name)]);
  return [...redirected, ...literal].filter(Boolean);
}
const projectRoots = createProjectRootResolver({ home: homedir(), folders: userFolders() });
const tabContexts = new TabContextService({
  getCwd: (id) => ptyManager.getCwdInternal(id),
  getTool: (id) => detectForegroundTool(id, ptyManager.getPidInternal(id)),
  isActive: (id) => resolveActiveTabId() === id,
  getToolCwd: (id) => {
    const toolPid = foregroundToolCache.get(id)?.pid ?? null;
    return toolPid === null ? null : getProcessCwd(toolPid);
  },
  resolveRoot: (cwd) => projectRoots.resolve(cwd),
  send: (id, context) => {
    if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(TAB_CONTEXT_CHANNEL, id, context);
  },
});
ipcMain.on(TAB_CONTEXT_SUBSCRIBE_CHANNEL, (event: IpcMainEvent) => {
  if (isTrustedIpcSender(event)) tabContexts.resend();
});
const pendingPtyCreates = new Map<string, { senderId: number; cancelled: boolean }>();

ipcMain.handle(
  "pty:create",
  async (event: IpcMainInvokeEvent, id: string, options: PtyCreateOptions) => {
    if (!isTrustedIpcSender(event)) throw new Error("Untrusted PTY sender");
    if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) throw new Error("Invalid PTY session id");
    if (pendingPtyCreates.has(id)) throw new Error("PTY creation already in progress");
    const pending = { senderId: event.sender.id, cancelled: false };
    pendingPtyCreates.set(id, pending);
    try {
      const shells = await shellDiscoveryService.getShells();
      // Closing a tab while discovery is pending must not spawn a shell after
      // its host has been destroyed. An old renderer can also die during await.
      if (pending.cancelled || !isTrustedIpcSender(event)) throw new Error("PTY tab closed during creation");
      const requestedId = typeof options?.shellId === "string" && options.shellId.trim()
        ? options.shellId
        : settingsService.get().DefaultShellId;
      const resolution = resolveShellId(shells, requestedId);
      ptyManager.create(id, options, event.sender, resolution.shell);
      tabContexts.track(id);
    } finally {
      if (pendingPtyCreates.get(id) === pending) pendingPtyCreates.delete(id);
    }
  },
);

ipcMain.handle("shells:getProfiles", async (event: IpcMainInvokeEvent) => {
  if (!isTrustedIpcSender(event)) throw new Error("Untrusted shell sender");
  const profiles = await shellDiscoveryService.getShells();
  const resolution = resolveShellId(profiles, settingsService.get().DefaultShellId);
  return {
    profiles: profiles.map(({ id, label }) => ({ id, label })),
    fallbackNotice: resolution.fellBack
      ? { requestedId: settingsService.get().DefaultShellId, resolvedId: resolution.shell.id }
      : null
  };
});

ipcMain.on("pty:input", (event: IpcMainEvent, id: string, data: Uint8Array) => {
  if (!isTrustedIpcSender(event) || !(data instanceof Uint8Array)) return;
  const senderId = event.sender.id;
  pasteImageService.afterPendingPastes(id, () => ptyManager.write(id, data, senderId));
});

ipcMain.on(
  "pty:resize",
  (event: IpcMainEvent, id: string, cols: number, rows: number) => {
    if (!isTrustedIpcSender(event)) return;
    ptyManager.resize(id, cols, rows, event.sender.id);
  },
);

ipcMain.on("pty:kill", (event: IpcMainEvent, id: string) => {
  if (!isTrustedIpcSender(event)) return;
  const pending = pendingPtyCreates.get(id);
  if (pending?.senderId === event.sender.id) pending.cancelled = true;
  foregroundToolCache.delete(id);
  ptyManager.kill(id, event.sender.id);
});

// The renderer reports that the user has looked at a tab, so its finished-turn
// `done` activity can fade to `idle`.
ipcMain.on("pty:activitySeen", (event: IpcMainEvent, id: string) => {
  if (!isTrustedIpcSender(event) || typeof id !== "string") return;
  ptyManager.markActivitySeen(id, event.sender.id);
});

ipcMain.handle("pty:getCwd", (event: IpcMainInvokeEvent, id: string) =>
  isTrustedIpcSender(event) ? ptyManager.getCwd(id, event.sender.id) : null,
);

// Which AI CLI is in this tab right now. The renderer asks on every switch
// into the alternate buffer so the Grok surface tint can apply to Grok
// only; entering a TUI is rare, but a quick vim in/out would still pay for a
// full process-table walk each time, hence the short TTL. Deliberately not
// routed through SessionStateService: that layer's sticky-tool merge exists
// to keep a good persisted snapshot, while this needs the raw current value.
const FOREGROUND_TOOL_TTL_MS = 1000;
const foregroundToolCache = new Map<
  string,
  { at: number; tool: AiCliTool | null; pid: number | null }
>();
let interactiveProcessSnapshot: { at: number; rows: ReturnType<typeof snapshotProcesses> } | null = null;

function recentProcessSnapshot(): ReturnType<typeof snapshotProcesses> {
  const now = Date.now();
  if (interactiveProcessSnapshot && now - interactiveProcessSnapshot.at < FOREGROUND_TOOL_TTL_MS)
    return interactiveProcessSnapshot.rows;
  // Failed native snapshots must never become a cached "no tool" answer.
  const rows = snapshotProcesses();
  if (rows.length === 0) throw new Error("Process snapshot is unexpectedly empty");
  interactiveProcessSnapshot = { at: now, rows };
  return rows;
}

// Shared by the renderer's query above and the tab-context tracker, so both ride
// one cache and one process snapshot.
function detectForegroundTool(id: string, pid: number | null): AiCliTool | null {
  const cached = foregroundToolCache.get(id);
  if (cached && Date.now() - cached.at < FOREGROUND_TOOL_TTL_MS)
    return cached.tool;
  let tool: AiCliTool | null = null;
  let toolPid: number | null = null;
  try {
    // No preferredTool: a tab's last-known tool must not colour the answer.
    const match = pid !== null ? detectActiveToolMatch(pid, recentProcessSnapshot()) : null;
    tool = match?.tool ?? null;
    toolPid = match?.pid ?? null;
  } catch (err) {
    console.warn("[pty:getForegroundTool] detection failed", err);
    throw err;
  }
  foregroundToolCache.set(id, { at: Date.now(), tool, pid: toolPid });
  return tool;
}

// Staleness sweep for the tab activity state: a tab shown as working/waiting
// whose AI CLI is gone (crashed without a final report) falls back to a plain
// shell. Only tabs in those states are checked, through the same cache and
// process snapshot as the renderer's foreground-tool query.
const ACTIVITY_SWEEP_MS = 2500;
function isAiToolRunning(id: string, shellPid: number): boolean {
  if (detectForegroundTool(id, shellPid) !== null) return true;
  return hasActiveActivityTool(shellPid, recentProcessSnapshot());
}
setInterval(() => ptyManager.sweepActivity(isAiToolRunning), ACTIVITY_SWEEP_MS).unref();

ipcMain.handle(
  "pty:getForegroundTool",
  (event: IpcMainInvokeEvent, id: string): AiCliTool | null => {
    if (!isTrustedIpcSender(event)) return null;
    return detectForegroundTool(id, ptyManager.getPid(id, event.sender.id));
  },
);

// Clipboard image paste, 'cli' mode: the renderer asks first. When the tab's
// foreground is a native AI CLI, the CLI reads the clipboard itself on ESC v
// (Alt+V) and no file is written. The key is typed here, synchronously and
// behind any file paste still being saved, so keys typed right after Ctrl+V
// (same renderer channel, so they arrive after this call) stay behind it.
// false = nothing sent, the renderer falls back to pty:pasteImage.
ipcMain.handle("pty:pasteImageToCli", (event: IpcMainInvokeEvent, id: string): boolean => {
  if (!isTrustedIpcSender(event) || settingsService.get().ImagePaste !== "cli") return false;
  const senderId = event.sender.id;
  let match: ReturnType<typeof detectActiveToolMatch> = null;
  try {
    match = detectActiveToolMatch(ptyManager.getPid(id, senderId), recentProcessSnapshot());
  } catch (err) {
    console.warn("[pty:pasteImageToCli] process detection failed", err);
  }
  const action = decideImagePaste({
    hasText: false,
    hasImage: true,
    mode: "cli",
    tool: match?.tool ?? null,
    runtime: match?.runtime ?? null,
  });
  if (action !== "send-key") return false;
  const key = new TextEncoder().encode(IMAGE_PASTE_KEY);
  pasteImageService.afterPendingPastes(id, () => ptyManager.write(id, key, senderId));
  return true;
});

// Clipboard image paste, file path (parity §1.5): saves the bytes, decides
// Windows vs. WSL path form by checking whether this tab's shell has a
// codex/claude child (M5's detector, reused here), then types the path into
// the pty — no trailing newline, matching the WinUI behavior. Under an AI CLI
// the path is wrapped in bracketed paste, since a bare typed path is not
// attached as an image (verified with Claude Code); a plain shell gets it
// bare. Failed saves and detection are logged without printing clipboard
// data. The file write is asynchronous (main-thread disk I/O delays keystroke
// forwarding); pastes for one tab are delivered in order, and a tab whose pty
// run changed while the file was being written gets nothing typed into it.
ipcMain.on(
  "pty:pasteImage",
  (event: IpcMainEvent, id: string, data: Uint8Array, mime: string) => {
    if (!isTrustedIpcSender(event) || !(data instanceof Uint8Array)) return;
    const senderId = event.sender.id;
    pasteImageService
      .pasteForTab(
        id,
        ptyManager.getRunId(id, senderId),
        () => ptyManager.getRunId(id, senderId),
        data,
        mime,
        (filePath) => {
          let pathText = filePath;
          let match: ReturnType<typeof detectActiveToolMatch> = null;
          try {
            match = detectActiveToolMatch(
              ptyManager.getPid(id, senderId),
              recentProcessSnapshot(),
            );
          } catch (err) {
            // Keep the existing Windows-path fallback when the detector is unavailable.
            console.warn("[pty:pasteImage] process detection failed", err);
          }
          if (match?.runtime === "wsl") {
            const wslPath = toWslPath(filePath);
            if (wslPath === null) {
              console.warn(
                "[pty:pasteImage] unsupported Windows path for WSL; paste skipped",
                filePath,
              );
              return;
            }
            pathText = wslPath;
          }
          const action = decideImagePaste({
            hasText: false,
            hasImage: true,
            mode: "file",
            tool: match?.tool ?? null,
            runtime: match?.runtime ?? null,
          });
          if (action === "file-bracketed") pathText = `\x1b[200~${pathText}\x1b[201~`;
          ptyManager.write(id, new TextEncoder().encode(pathText), senderId);
        },
      )
      .then((result) => {
        if (result === "save-failed")
          console.warn("[pty:pasteImage] clipboard image could not be saved");
        else if (result === "tab-changed")
          console.warn("[pty:pasteImage] tab changed while saving; paste skipped");
      })
      .catch((err) => {
        console.warn("[pty:pasteImage] failed to paste clipboard image", err);
      });
  },
);

// Terminal text copy/paste go through the main-process clipboard API rather
// than the renderer's navigator.clipboard, which is permission-gated and
// document-focus-dependent in a sandboxed renderer. `writeText` returns
// whether the write succeeded and `readText` returns null on failure (vs. ''
// for a genuinely empty clipboard) so the terminal can surface a visible
// notice. Image paste keeps its own dedicated `pty:pasteImage` path.
ipcMain.handle(
  "clipboard:writeText",
  (_event: IpcMainInvokeEvent, text: string): boolean => {
    if (typeof text !== "string") return false;
    try {
      clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  },
);

ipcMain.handle("clipboard:readText", (): string | null => {
  try {
    return clipboard.readText();
  } catch {
    return null;
  }
});

ipcMain.handle(
  "shell:openExternal",
  async (_event: IpcMainInvokeEvent, url: string) => {
    if (typeof url !== "string") return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        return false;
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  },
);

// Session restore (parity §1.4): renderer pulls this once at startup instead
// of always creating a single default tab.
// Background job id → the conversation it carries, for tabs restored with
// `claude attach`. Attach fires no SessionStart hook, so without this the
// next persist would drop the tab's conversation id.
const claudeAttachedSessions = new Map<string, string>();

ipcMain.handle(
  "session:getRestorePayload",
  async (event: IpcMainInvokeEvent) => {
    if (!isTrustedIpcSender(event)) return null;
    const settings = settingsService.get();
    const resolve =
      settings.RestoreSessionsOnStartup &&
      settings.ResumeAiConversations &&
      sessionStateService.hasClaudeSessionIds()
        ? await prepareClaudeRestoreResolver()
        : undefined;
    return sessionStateService.loadRestorePayload(
      settings.RestoreSessionsOnStartup,
      settings.ResumeAiConversations,
      resolve &&
        ((sessionId, cwd) => {
          const target = resolve(sessionId, cwd);
          if (target.kind === "attach")
            claudeAttachedSessions.set(target.jobId, target.sessionId);
          return target;
        }),
    );
  },
);

// Live cache of "what tabs does the renderer currently have open, in what
// order, with which one active" — pushed on every tab open/close/switch.
// `before-quit` reads this synchronously rather than asking the renderer at
// quit time: on an OS window-close (title-bar X / Alt+F4), webContents is
// already destroyed by the time `before-quit` fires, so a live round trip
// would be impossible and would silently persist an empty session over a
// good one. Keeping this warm continuously sidesteps that entirely.
let latestSessionSnapshot: RendererSessionSnapshot = {
  tabs: [],
  activeIndex: -1,
};

/** Active terminal id for main-side Alt-sequence forwarding (from the live session cache). */
function resolveActiveTabId(): string | null {
  const { tabs, activeIndex } = latestSessionSnapshot;
  if (activeIndex < 0 || activeIndex >= tabs.length) return null;
  return tabs[activeIndex]?.id ?? null;
}
// Flips true the first time the renderer actually pushes a snapshot (which it
// only ever does once its own `sessionReady` gate opens, post-restore/
// default-tab hydration — see App.tsx). Guards `before-quit`: if the app is
// closed before that first push ever arrives (crash-fast-quit, restore still
// in flight), `latestSessionSnapshot` is still the module-init empty default,
// and persisting it would stomp a perfectly good existing session-state.json
// with an empty one. persistSessionState() below no-ops until this flips.
let sessionSnapshotReady = false;
function liveClaudeSessions() {
  const processes = snapshotProcesses();
  const bindings = claudeSessionBindings.snapshot();
  return (id: string) => {
    const run = ptyManager.getRunIdInternal(id);
    const match = detectActiveSessionToolMatch(ptyManager.getPidInternal(id), processes, SessionTool.Claude);
    if (!run || match?.tool !== SessionTool.Claude) return;
    const jobId = extractClaudeAttachJobId(match.commandLine);
    const conversation = claudeAttachedSessions.get(jobId ?? '') ??
      bindings.sessionIdFor(id, run, match.pid, getProcessStartedMs(match.pid));
    if (!conversation) return;
    const rows = latestSessionSnapshot.tabs;
    const index = rows.findIndex(row => row.id === id);
    if (index < 0) return;
    if ((rows[index].ownerIndex !== undefined || rows.some(row => row.ownerIndex === index)) &&
        !sessionStateService.acceptFamilyIdentity(id, conversation)) return;
    return {run, pid: match.pid, conversation, jobId};
  };
}

const childRequests = new Map<string, {ownerId: string; finish(ok: boolean): void}>();
ipcMain.on('session:rejectChild', (event, ticket: string) => {
  if (isTrustedIpcSender(event)) childRequests.get(ticket)?.finish(false);
});
const SESSION_SAVE_INTERVAL_MS = 20_000;
const SESSION_SAVE_DEBOUNCE_MS = 1_000;
let persistDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let persistIntervalTimer: ReturnType<typeof setInterval> | null = null;

function stopSessionPersistTimers(): void {
  if (persistDebounceTimer !== null) {
    clearTimeout(persistDebounceTimer);
    persistDebounceTimer = null;
  }
  if (persistIntervalTimer !== null) {
    clearInterval(persistIntervalTimer);
    persistIntervalTimer = null;
  }
}

function scheduleDebouncedSessionPersist(): void {
  if (isQuitting) return;
  if (persistDebounceTimer !== null) clearTimeout(persistDebounceTimer);
  persistDebounceTimer = setTimeout(() => {
    persistDebounceTimer = null;
    persistSessionState({ scanTools: false });
  }, SESSION_SAVE_DEBOUNCE_MS);
}

function ensurePeriodicSessionPersist(): void {
  if (persistIntervalTimer !== null || isQuitting) return;
  persistIntervalTimer = setInterval(() => {
    persistSessionState({ scanTools: true });
  }, SESSION_SAVE_INTERVAL_MS);
  persistIntervalTimer.unref();
}

ipcMain.on(
  "session:tabsChanged",
  (event: IpcMainEvent, value: unknown) => {
    if (!isTrustedIpcSender(event) || !isValidRendererSnapshot(value)) return;
    const snapshot = value;
    if (!sessionSnapshotReady) sessionStateService.bindRestoredTabs(snapshot.tabs);
    const previousActiveId = resolveActiveTabId();
    const owned = (list: RendererSessionSnapshot) => {
      const ids = new Set<string>();
      for (const row of list.tabs) if (row.ownerIndex !== undefined) {
        ids.add(row.id); ids.add(list.tabs[row.ownerIndex].id);
      }
      return ids;
    };
    const previousFamily = owned(latestSessionSnapshot);
    const nextFamily = owned(snapshot);
    for (const id of previousFamily) if (!nextFamily.has(id)) sessionStateService.releaseFamilyIdentity(id);
    latestSessionSnapshot = snapshot;
    for (const tab of snapshot.tabs) {
      if (!tab.requestTicket || tab.ownerIndex === undefined) continue;
      const req = childRequests.get(tab.requestTicket);
      if (req) req.finish(snapshot.tabs[tab.ownerIndex].id === req.ownerId);
    }
    const activeId = resolveActiveTabId();
    if (activeId !== previousActiveId) tabContexts.setActiveTab(activeId);
    sessionSnapshotReady = true;
    sessionStateService.pruneLastKnown(snapshot.tabs.map((tab) => tab.id));
    const joined = [...nextFamily].filter(id => !previousFamily.has(id));
    if (joined.length) {
      // Explicit UI attachments also need an identity while a PTY is starting or restore is off.
      const live = liveClaudeSessions();
      for (const id of joined) live(id);
      persistSessionState({scanTools:true});
    }
    ensurePeriodicSessionPersist();
    scheduleDebouncedSessionPersist();
  },
);

const updaterService = new UpdaterService((state) => {
  if (!mainWindow || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send("update:state", state);
});

// Renderer's `window.matchMedia('(prefers-color-scheme: dark)')` measurably
// disagreed with the OS's actual dark-mode registry value on this machine
// (confirmed: AppsUseLightTheme=0 in the registry, matchMedia still reported
// light). `nativeTheme.shouldUseDarkColors` is Electron's own dedicated,
// natively-implemented reader of the same OS setting — authoritative
// independent of however Blink derives its own CSS media feature — so the
// renderer now takes light/dark from this over IPC instead of trusting its
// own `matchMedia` (see themeMode.ts). `theme:get-sync` is the same read
// exposed synchronously so the renderer can seed its initial value before
// first paint instead of a `matchMedia`-derived placeholder that's proven
// unreliable on this machine and would otherwise cause a flash on cold start.
ipcMain.handle("theme:get", () =>
  nativeTheme.shouldUseDarkColors ? "dark" : "light",
);
ipcMain.on("theme:get-sync", (event) => {
  event.returnValue = nativeTheme.shouldUseDarkColors ? "dark" : "light";
});
nativeTheme.on("updated", () => {
  if (!mainWindow || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send(
    "theme:changed",
    nativeTheme.shouldUseDarkColors ? "dark" : "light",
  );
});

ipcMain.handle("settings:get", () => settingsService.get());

// `process.env['npm_package_version']` is only set by npm at dev-server time —
// a packaged build has no such env var, so the About card was permanently
// stuck on preload's hardcoded fallback string regardless of the real
// installed version. `app.getVersion()` reads package.json directly and is
// correct in both dev and packaged contexts.
ipcMain.on("app:get-version-sync", (event) => {
  event.returnValue = app.getVersion();
});

ipcMain.on(
  "settings:updateImmediate",
  (_event: IpcMainEvent, patch: SettingsPatch) => {
    settingsService.updateImmediate(patch);
  },
);

ipcMain.on(
  "settings:updateDebounced",
  (_event: IpcMainEvent, patch: SettingsPatch) => {
    settingsService.updateDebounced(patch);
  },
);

ipcMain.handle("update:get-state", () => updaterService.getState());
ipcMain.handle("update:check", () => updaterService.check());
ipcMain.handle("update:download", () => updaterService.download());
ipcMain.handle("update:install", () => updaterService.install(mainWindow));

// See `shortcutRecordingActive`'s doc comment above.
ipcMain.on(
  "shortcuts:setRecordingActive",
  (_event: IpcMainEvent, active: boolean) => {
    shortcutRecordingActive = active;
  },
);

// Renderer's single "close tab" path funnels here once the last tab goes
// away, so quitting always goes through `before-quit` — never a bare
// `app.exit()`/window.close() bypass (parity §3 #9's bug, fixed here).
ipcMain.on("app:requestQuit", () => {
  skipCloseConfirm = true;
  app.quit();
});

// Same accent the old WinUI3 app rendered (its `AccentFillColorDefaultBrush`
// ThemeResource) — falls back to the fixed steel-blue chosen during the
// Electron migration if the registry read ever fails (non-Windows, locked
// down account, etc.), rather than leaving the chrome accent-less.
ipcMain.handle(
  "window:getAccentColor",
  () => getSystemAccentLight2() ?? "#3f7fbf",
);
ipcMain.handle("window:getPlatform", () => process.platform);
ipcMain.on("window:get-state-sync", (event) => {
  event.returnValue = mainWindow
    ? windowState(mainWindow)
    : { platform: process.platform, fullScreen: false };
});
ipcMain.handle("window:minimize", () => {
  mainWindow?.minimize();
});
ipcMain.handle("window:close", () => {
  mainWindow?.close();
});

const SESSION_SAVE_BUDGET_MS = 2000;

/**
 * Best-effort session snapshot + write. Tab-list changes debounce a cheap
 * rewrite of last-known rows; the 20s timer and `before-quit` also scan the
 * process tree (budgeted to `SESSION_SAVE_BUDGET_MS`). Reads
 * `latestSessionSnapshot` rather than asking the renderer live — see that
 * variable's doc comment for why.
 */
function persistSessionState(
  options: { scanTools?: boolean; quitting?: boolean; syncWrite?: boolean } = {},
): void {
  const scanTools = options.scanTools !== false;
  const quitting = options.quitting === true;
  // A second persist after `before-quit` already ran would observe dead PTYs
  // and must not replace the quit-time snapshot.
  if (isQuitting && !quitting) return;
  // Disabling restore is also a persistence/privacy decision: do not write a
  // fresh list of working directories, and remove any snapshot left by an
  // earlier run. This only touches the on-disk restore file; live tabs and
  // PTYs remain intact until the normal shutdown cleanup below.
  if (!settingsService.get().RestoreSessionsOnStartup) {
    sessionStateService.clear();
    return;
  }
  // Nothing valid to persist yet (see `sessionSnapshotReady`'s doc comment) —
  // leave any existing session-state.json exactly as-is rather than
  // overwriting it with the empty startup default.
  if (!sessionSnapshotReady) return;
  // A newly spawned tab can exist before React's next tabsChanged notification;
  // writing the old tab list now would erase it on a fast close/restart.
  const snapshotIds = new Set(latestSessionSnapshot.tabs.map((tab) => tab.id));
  const closingLastTab = quitting && latestSessionSnapshot.tabs.length === 0;
  if (!closingLastTab && (pendingPtyCreates.size > 0 || ptyManager.liveIdsInternal().some((id) => !snapshotIds.has(id)))) return;
  const deadline = Date.now() + (scanTools ? SESSION_SAVE_BUDGET_MS : 0);
  // One Toolhelp32Snapshot + full process-table walk, reused for every tab's
  // detectActiveToolMatch() call below instead of paying that cost per tab.
  // Cheap tab-list persists skip this entirely. Guarded on its own: a throw
  // degrades to "no tool detected this pass" and last-known rows stay put.
  let processSnapshot: ReturnType<typeof snapshotProcesses> = [];
  let snapshotSucceeded = false;
  if (scanTools) {
    try {
      processSnapshot = snapshotProcesses();
      snapshotSucceeded = processSnapshot.length > 0;
    } catch (err) {
      console.error("[persistSessionState] snapshotProcesses failed", err);
    }
  }
  // The bindings file is read at most once per pass (on the first Claude tab),
  // not once per tab; a fresh snapshot per pass keeps later hook writes visible.
  const claudeBindings = claudeSessionBindings.snapshot();
  sessionStateService.persist(
    latestSessionSnapshot.tabs,
    latestSessionSnapshot.activeIndex,
    (id) => ptyManager.getCwdInternal(id),
    (id) => {
      const preferred =
        sessionStateService.peekLastKnown(id)?.tool ?? SessionTool.None;
      const shellPid = ptyManager.getPidInternal(id);
      const match = detectActiveSessionToolMatch(
        shellPid,
        processSnapshot,
        preferred,
      );
      if (!match) {
        if (shellPid !== null) ptyManager.clearReportedSessionInternal(id);
        return null;
      }
      const startedMs = getProcessStartedMs(match.pid);
      const reportedSessionId = isReportedSessionFresh(
        ptyManager.getReportedSessionInternal(id),
        match.tool,
        startedMs,
      );
      // Explicit CLI resume arguments win over in-band OSC 7502 reports so
      // unrelated output on the same PTY cannot replace an explicitly resumed
      // conversation id. Fresh launches (no id on argv) use OSC 7502 or
      // Claude's local SessionStart hook (ClaudeSessionBindings).
      const sessionId =
        match.tool === SessionTool.Codex
          ? extractCodexSessionId(match.commandLine) ?? reportedSessionId
          : match.tool === SessionTool.Claude
            ? claudeAttachedSessions.get(
                extractClaudeAttachJobId(match.commandLine) ?? "",
              ) ??
              claudeBindings.sessionIdFor(
                id,
                ptyManager.getRunIdInternal(id),
                match.pid,
                startedMs,
              ) ??
              reportedSessionId
            : match.tool === SessionTool.Antigravity
              ? extractAntigravitySessionId(match.commandLine) ?? reportedSessionId
              : undefined;
      return {
        tool: match.tool,
        pid: match.pid,
        ...(sessionId ? { sessionId } : {}),
      };
    },
    (pid) => getProcessCwd(pid),
    {
      budgetMs: Math.max(0, deadline - Date.now()),
      scanTools: scanTools && snapshotSucceeded,
      quitting,
      asyncWrite: !quitting && !options.syncWrite,
      groups: latestSessionSnapshot.groups,
    },
  );
}

// Unified shutdown path. Both a normal last-window close and the renderer's
// "closed the last tab" request end up here via app.quit(). Each step is
// independently guarded: persistSessionState() reaches into native process
// inspection (koffi/PEB reads via detectActiveToolMatch) that can throw for
// reasons having nothing to do with settings/pty/poller cleanup, and a crash
// in any one step must never skip the remaining ones (a skipped
// settingsService.flush() drops the last debounced edit; a skipped
// ptyManager.killAll() leaks every still-running shell as a zombie process).
app.on("before-quit", () => {
  // `before-quit` can fire more than once for a single quit sequence (e.g.
  // our window-close guard's `app.quit()` plus `window-all-closed`'s own
  // `app.quit()` once the window actually finishes closing) — this whole
  // handler must run exactly once, or a second pass would persist a
  // degraded snapshot (ptys/webContents already torn down by then, so every
  // cwd would fall back to homedir) right over the first, good one.
  if (isQuitting) return;
  isQuitting = true;
  stopSessionPersistTimers();
  try {
    persistSessionState({ scanTools: true, quitting: true });
  } catch (err) {
    console.error("[before-quit] persistSessionState failed", err);
  }
  try {
    settingsService.flush();
  } catch (err) {
    console.error("[before-quit] settingsService.flush failed", err);
  }
  try {
    ptyManager.killAll();
  } catch (err) {
    console.error("[before-quit] ptyManager.killAll failed", err);
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
} // Primary instance only.
