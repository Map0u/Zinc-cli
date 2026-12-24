import { copyFileSync, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  isSessionId,
  MAX_GROUP_KEY_LENGTH,
  MAX_GROUP_NAME_LENGTH,
  MAX_SESSION_GROUPS,
  MAX_TAB_TITLE_LENGTH,
  SessionTool
} from '../../shared/sessionState'
import type {
  RendererGroupSnapshot,
  RestoreGroup,
  RestorePayload,
  RestoreTab,
  SessionGroupState,
  SessionState,
  SessionTabState
} from '../../shared/sessionState'
import {
  isSafeSessionId,
  mergeTabPersistState,
  shouldWriteSessionSnapshot,
  startupCommandForRestore,
  type ClaudeRestoreTarget,
  type LastKnownTab
} from '../../shared/sessionPersist'
import { AtomicWriteQueue, atomicWriteFileSync } from './atomicWrite'

export type PersistToolMatch = { tool: SessionTool; pid: number; sessionId?: string }

function isJsonLeadingByte(byte: number): boolean {
  return byte === 0x7b || byte === 0x5b || byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function decodeSessionFile(bytes: Buffer): string {
  let encoding: 'utf-8' | 'utf-16le' | 'utf-16be' = 'utf-8'
  let offset = 0
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) offset = 3
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'utf-16le'
    offset = 2
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = 'utf-16be'
    offset = 2
  } else if (bytes.length >= 2 && isJsonLeadingByte(bytes[0]) && bytes[1] === 0) {
    encoding = 'utf-16le'
  } else if (bytes.length >= 2 && bytes[0] === 0 && isJsonLeadingByte(bytes[1])) {
    encoding = 'utf-16be'
  }
  return new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset))
}

export interface PersistOptions {
  budgetMs?: number
  /** Expensive process-tree scan. Tab-list debounce passes set this false. */
  scanTools?: boolean
  /** Empty tab lists may overwrite the file only on the unified quit path. */
  quitting?: boolean
  /** Queue running-app disk writes off the main event loop. */
  asyncWrite?: boolean
  /** The rail's tab groups; tabs name theirs through `groupId`. Omitted = no groups. */
  groups?: readonly RendererGroupSnapshot[]
}

function toTabState(
  shellId: string | undefined,
  customTitle: string | undefined,
  known: LastKnownTab,
  groupId?: string,
  manual?: boolean
): SessionTabState {
  return {
    WorkingDirectory: known.cwd,
    Tool: known.tool,
    ...(shellId ? { ShellId: shellId } : {}),
    ...(known.sessionId ? { SessionId: known.sessionId } : {}),
    ...(customTitle ? { CustomTitle: customTitle } : {}),
    ...(groupId ? { GroupId: groupId } : {}),
    ...(manual ? { Pinned: true } : {})
  }
}

function toGroupState(group: RendererGroupSnapshot): SessionGroupState {
  return {
    Id: group.id,
    ...(group.name ? { Name: group.name } : {}),
    ...(group.title ? { Title: group.title } : {}),
    ...(group.collapsed ? { Collapsed: true } : {}),
    ...(group.auto ? { Auto: true } : {}),
    ...(group.key ? { Key: group.key } : {})
  }
}

/**
 * Groups out of a session file. Anything malformed is dropped rather than
 * failing the whole restore: a hand-edited or newer file must still open its tabs.
 */
function readGroups(raw: unknown): RestoreGroup[] {
  if (!Array.isArray(raw)) return []
  const groups: RestoreGroup[] = []
  const seen = new Set<string>()
  for (const entry of raw.slice(0, MAX_SESSION_GROUPS)) {
    const item = entry as Partial<SessionGroupState> | null
    if (!item || !isSessionId(item.Id) || seen.has(item.Id)) continue
    seen.add(item.Id)
    const name = typeof item.Name === 'string' ? item.Name.trim().slice(0, MAX_GROUP_NAME_LENGTH).trim() : ''
    const title = typeof item.Title === 'string' ? item.Title.trim().slice(0, MAX_GROUP_NAME_LENGTH).trim() : ''
    const key = typeof item.Key === 'string' && item.Key.length <= MAX_GROUP_KEY_LENGTH ? item.Key : ''
    groups.push({
      id: item.Id,
      collapsed: item.Collapsed === true,
      auto: item.Auto === true,
      ...(name ? { name } : {}),
      ...(title ? { title } : {}),
      ...(key ? { key } : {})
    })
  }
  return groups
}

/**
 * Owns `session-state.json` (in `app.getPath('userData')`): reads it back into
 * a restore plan at startup, and writes snapshots on a running-app timer,
 * after tab-list changes, and on the unified quit path (see `before-quit` in
 * main/index.ts). Closing the last tab still routes through that quit flow so
 * an empty tab list is persisted instead of being silently dropped.
 */
export class SessionStateService {
  private readonly lastKnown = new Map<string, LastKnownTab>()
  private readonly familySessions = new Map<string, string>()
  private readonly mismatches = new Set<string>()
  onFamilyMismatch?: (id: string, stale: boolean) => void
  private mismatch(id: string, stale: boolean): void {
    if (stale === this.mismatches.has(id)) return
    if (stale) this.mismatches.add(id)
    else this.mismatches.delete(id)
    this.onFamilyMismatch?.(id, stale)
  }
  /** A tab may host many conversations. Only its original one belongs to this family. */
  acceptFamilyIdentity(id: string, sessionId: string): boolean {
    if (!isSafeSessionId(sessionId)) return false
    const expected = this.familySessions.get(id)
    this.mismatch(id, !!expected && expected !== sessionId)
    if (expected) return expected === sessionId
    this.familySessions.set(id, sessionId)
    return true
  }

  releaseFamilyIdentity(id: string): void { this.familySessions.delete(id); this.mismatch(id, false) }

  private pendingRestoreRows: SessionTabState[] | null = null
  private readonly writeQueue: AtomicWriteQueue

  constructor(
    private readonly filePath: string,
    /**
     * Supplies the per-process `--settings` path that registers the Claude
     * SessionStart binding hook. Injected so this service stays testable
     * without touching userData; returns null when hooks are unavailable.
     */
    private readonly claudeSettingsProvider: () => string | null = () => null
  ) { this.writeQueue = new AtomicWriteQueue(filePath) }

  /** Wait for running-app snapshots, primarily for controlled shutdown/tests. */
  async flushPendingWrites(): Promise<void> { await this.writeQueue.flush() }

  /** Cheap pre-check so restore only asks Claude about jobs when a tab needs it. */
  hasClaudeSessionIds(): boolean {
    try {
      if (!existsSync(this.filePath)) return false
      const parsed = JSON.parse(decodeSessionFile(readFileSync(this.filePath))) as Partial<SessionState>
      return Array.isArray(parsed?.Tabs) &&
        parsed.Tabs.some((t) => t?.Tool === SessionTool.Claude && typeof t.SessionId === 'string')
    } catch {
      return false
    }
  }

  /** Last-known row for a live tab, used to prefer that tool during detection. */
  peekLastKnown(id: string): LastKnownTab | undefined {
    return this.lastKnown.get(id)
  }

  /**
   * Bind persisted rows to freshly-created renderer ids before the first
   * cheap tab-list persist. If order or count changed during hydration, do
   * not guess which conversation belongs to which tab.
   */
  bindRestoredTabs(tabs: readonly { id: string; shellId?: string }[]): void {
    const rows = this.pendingRestoreRows
    this.pendingRestoreRows = null
    if (!rows || rows.length !== tabs.length) return
    if (rows.some((row, index) => row.ShellId && tabs[index].shellId !== row.ShellId)) return
    rows.forEach((row, index) => {
      const id = tabs[index].id
      if (!id || this.lastKnown.has(id)) return
      if (row.FamilySession) {
        // Restoring only the shell must not authorize a different conversation.
        this.familySessions.set(id, row.FamilySession)
        this.mismatch(id, row.FamilySession !== row.SessionId)
      }
      this.lastKnown.set(id, {
        cwd: row.WorkingDirectory,
        tool: row.Tool,
        ...(row.SessionId ? { sessionId: row.SessionId } : {})
      })
    })
  }

  /** Tab ids may be reused after a renderer reload; never inherit the old generation's identities. */
  resetRendererGeneration(): void {
    this.familySessions.clear()
    this.mismatches.clear()
    this.lastKnown.clear()
    this.pendingRestoreRows = null
  }

  /** Drop sticky state for tabs that are no longer in the renderer snapshot. */
  pruneLastKnown(liveIds: readonly string[]): void {
    const live = new Set(liveIds)
    for (const id of this.familySessions.keys()) if (!live.has(id)) this.releaseFamilyIdentity(id)
    for (const id of [...this.lastKnown.keys()]) {
      if (!live.has(id)) this.lastKnown.delete(id)
    }
  }

  /**
   * `null` means "don't restore" — startup should fall back to the normal
   * single-default-tab behavior (restore disabled, first run, or the file is
   * missing/corrupt/empty).
   */
  loadRestorePayload(
    restoreEnabled: boolean,
    resumeAiConversations: boolean,
    /** Maps a saved Claude id to where that conversation lives now (background job, handoff). */
    resolveClaude?: (sessionId: string, cwd: string) => ClaudeRestoreTarget
  ): RestorePayload | null {
    if (!restoreEnabled) {
      this.clear()
      return null
    }
    try {
      if (!existsSync(this.filePath)) return null
      const parsed = JSON.parse(decodeSessionFile(readFileSync(this.filePath))) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new TypeError('session-state.json must contain an object')
      }
      const raw = parsed as Partial<SessionState>
      const tabsRaw = Array.isArray(raw.Tabs) ? raw.Tabs : []
      if (tabsRaw.length === 0) return null

      const savedActiveIndex = raw.ActiveIndex
      const activeIndex =
        typeof savedActiveIndex === 'number' && Number.isInteger(savedActiveIndex) &&
        savedActiveIndex >= 0 && savedActiveIndex < tabsRaw.length
          ? savedActiveIndex
          : 0

      const cwdFor = (t: Partial<SessionTabState> | undefined): string =>
        typeof t?.WorkingDirectory === 'string' && t.WorkingDirectory.length > 0 ? t.WorkingDirectory : homedir()

      // Grouping key: normalize only spelling-level equivalences — slash
      // direction, a trailing separator (not on a bare drive/UNC root), and
      // case. Junctions/8.3 aliases intentionally stay distinct: the CLI's
      // own `process.cwd()` preserves those aliases, so collapsing them could
      // merge genuinely separate per-directory conversation histories.
      const groupCwdFor = (cwd: string): string => {
        const normalized = cwd.replace(/\//g, '\\').toLowerCase()
        const rootOnly = /^([a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)$/
        return rootOnly.test(normalized) ? normalized : normalized.replace(/\\+$/, '')
      }

      // Never start the same exact conversation twice, including when an old
      // or corrupt snapshot contains a duplicate id. Give the active tab
      // priority; duplicate rows reopen as plain shells.
      const sessionIds = new Map<number, string>()
      const claimedIds = new Set<string>()
      const duplicateExact = new Set<number>()
      const priority = [activeIndex, ...tabsRaw.map((_, index) => index)].filter((index) => index >= 0)
      for (const index of priority) {
        const t = tabsRaw[index]
        if (
          t?.Tool !== SessionTool.Claude &&
          t?.Tool !== SessionTool.Codex &&
          t?.Tool !== SessionTool.Antigravity
        ) continue
        // Windows hook settings and session files are not accessible from a
        // WSL Claude. A stale stored id must not be passed into Linux Claude.
        if (t.Tool === SessionTool.Claude && t.ShellId?.startsWith('wsl:')) continue
        const id = t.SessionId
        if (typeof id !== 'string' || !isSafeSessionId(id)) continue
        const key = `${t?.Tool}\u0000${id.toLowerCase()}`
        if (claimedIds.has(key)) {
          duplicateExact.add(index)
          continue
        }
        claimedIds.add(key)
        sessionIds.set(index, id)
      }

      // The saved id can be stale: Claude may have moved the conversation to
      // a background job. Re-point each tab at the current owner, keeping the
      // one-tab-per-conversation rule on the resolved ids too.
      const claudeAttach = new Map<number, string>()
      // Tabs whose conversation another tab already took; they open as plain
      // shells and must not fall into the --continue election below.
      const duplicateClaude = new Set<number>()
      if (resumeAiConversations && resolveClaude) {
        const claimedTargets = new Set<string>()
        for (const index of new Set(priority)) {
          const id = sessionIds.get(index)
          if (id === undefined || tabsRaw[index]?.Tool !== SessionTool.Claude) continue
          let target: ClaudeRestoreTarget
          try {
            target = resolveClaude(id, cwdFor(tabsRaw[index]))
          } catch (err) {
            console.warn('[SessionStateService] Claude restore target lookup failed', err)
            continue
          }
          const key = target.sessionId.toLowerCase()
          if (claimedTargets.has(key)) {
            sessionIds.delete(index)
            duplicateClaude.add(index)
            continue
          }
          claimedTargets.add(key)
          sessionIds.set(index, target.sessionId)
          if (target.kind === 'attach') claudeAttach.set(index, target.jobId)
        }
      }
      // `codex resume --last` might select a session already claimed by an
      // exact ID, depending on the CLI version's cwd filtering. Until the VM
      // test establishes its scope, give it to at most one unknown tab, and
      // never in a snapshot that already has any exact Codex ID.
      const hasExactCodexId = [...sessionIds.keys()].some((index) => tabsRaw[index]?.Tool === SessionTool.Codex)

      // `--continue` can select a conversation already assigned an exact id
      // in the same directory. In that mixed group unknown tabs of that tool
      // must reopen as shells rather than silently attaching to someone else's
      // conversation. All-unknown groups keep the single-tab fallback.
      const exactToolGroups = new Set<string>()
      for (const [index] of sessionIds) {
        const t = tabsRaw[index]
        if (t?.Tool === SessionTool.Claude || t?.Tool === SessionTool.Antigravity) {
          exactToolGroups.add(`${t.Tool}\u0000${groupCwdFor(cwdFor(t))}`)
        }
      }
      const continueWinners = new Set<number>()
      const groupWinner = new Map<string, number>()
      tabsRaw.forEach((t, index) => {
        if (t?.Tool === undefined || t.Tool === SessionTool.None || t.Tool === SessionTool.Codex) return
        if (sessionIds.has(index) || duplicateClaude.has(index) || duplicateExact.has(index)) return
        const groupCwd = groupCwdFor(cwdFor(t))
        const key = `${t.Tool}\u0000${groupCwd}`
        if (exactToolGroups.has(key)) return
        const current = groupWinner.get(key)
        if (current === undefined || index === activeIndex) groupWinner.set(key, index)
      })
      for (const index of groupWinner.values()) continueWinners.add(index)

      // Resolve once: every restored Claude tab gets the same injected
      // `--settings` so its SessionStart hook reports the new session id back.
      const claudeSettings = resumeAiConversations ? this.claudeSettingsProvider() ?? undefined : undefined

      const groups = readGroups(raw.Groups)
      const groupIds = new Set(groups.map((group) => group.id))

      const tabs: RestoreTab[] = tabsRaw.map((t, index) => {
        const cwd = cwdFor(t)
        const shellId = typeof t?.ShellId === 'string' && t.ShellId.length > 0 ? t.ShellId : undefined
        const sessionId = sessionIds.get(index)
        // If the persisted directory was moved or deleted, the shell itself
        // falls back to homedir — running `claude --resume`/`--continue` there
        // would attach a conversation in the wrong project context. Drop the
        // AI command but still open the shell where it lands.
        let cwdExists = false
        try { cwdExists = statSync(cwd).isDirectory() } catch { /* deleted or inaccessible */ }
        const startupCommand = cwdExists
          ? startupCommandForRestore(t?.Tool, {
              resumeAi: resumeAiConversations,
              sessionId,
              allowCodexLast: t?.Tool === SessionTool.Codex && index === activeIndex && !hasExactCodexId,
              allowContinue: t?.OwnerIndex === undefined && !tabsRaw.some(row => row.OwnerIndex === index) && continueWinners.has(index),
              claudeSettings: t?.Tool === SessionTool.Claude && !shellId?.startsWith('wsl:')
                ? claudeSettings
                : undefined,
              claudeAttachJobId: claudeAttach.get(index)
            })
          : undefined
        // Old session files have no CustomTitle; anything else must be a sane string.
        const customTitle =
          typeof t?.CustomTitle === 'string' && t.CustomTitle.trim().length > 0
            ? t.CustomTitle.trim().slice(0, MAX_TAB_TITLE_LENGTH)
            : undefined
        // A tab naming a group the file does not list (or an old file with none) restores ungrouped.
        const groupId = typeof t?.GroupId === 'string' && groupIds.has(t.GroupId) ? t.GroupId : undefined
        return {
          cwd,
          shellId,
          ...(customTitle ? { customTitle } : {}),
          ...(startupCommand ? { startupCommand } : {}),
          ...(groupId ? { groupId } : {}),
          ...(typeof t?.OwnerIndex === 'number' && Number.isInteger(t.OwnerIndex) && t.OwnerIndex >= 0 && t.OwnerIndex < index && tabsRaw[t.OwnerIndex]?.OwnerIndex === undefined
            ? { ownerIndex: t.OwnerIndex } : {}),
          ...(t?.ChildrenCollapsed === true ? { childrenCollapsed: true } : {}),
          ...(t?.Pinned === true ? { manual: true } : {})
        }
      })

      // Keep the source rows until the first persist: tabs spawn before the
      // renderer's first snapshot push, and without them a persist in that
      // window would write a real homedir/None row over restored identities.
      this.pendingRestoreRows = tabsRaw.map((t, index) => ({
        WorkingDirectory: cwdFor(t),
        ...(typeof t?.FamilySession === 'string' && isSafeSessionId(t.FamilySession)
          ? { FamilySession: t.FamilySession === t.SessionId ? sessionIds.get(index) ?? t.FamilySession : t.FamilySession }
          : {}),
        Tool: resumeAiConversations && Object.values(SessionTool).includes(t?.Tool as SessionTool)
          ? t.Tool
          : SessionTool.None,
        ...(typeof t?.ShellId === 'string' ? { ShellId: t.ShellId } : {}),
        ...(resumeAiConversations && sessionIds.has(index) ? { SessionId: sessionIds.get(index) } : {})
      }))
      return { tabs, activeIndex, ...(groups.length > 0 ? { groups } : {}) }
    } catch (err) {
      // A damaged snapshot must not block startup, but save the original bytes
      // before a later persist replaces them. Never overwrite an existing
      // .bak: it may be the only copy of an earlier, partly recoverable file.
      try {
        if (existsSync(this.filePath) && !existsSync(`${this.filePath}.bak`)) {
          copyFileSync(this.filePath, `${this.filePath}.bak`)
        }
      } catch (backupError) {
        console.warn(`[SessionStateService] failed to back up ${this.filePath}`, backupError)
      }
      console.warn(`[SessionStateService] failed to load ${this.filePath}, skipping restore`, err)
      return null
    }
  }

  /**
   * Removes the persisted restore snapshot without touching any live PTY or
   * renderer tab state. This is used when session restore is disabled so old
   * working-directory paths do not remain on disk or get written again at
   * shutdown.
   */
  clear(): void {
    this.writeQueue.invalidate()
    this.lastKnown.clear()
    this.pendingRestoreRows = null
    try {
      if (existsSync(this.filePath)) unlinkSync(this.filePath)
    } catch (err) {
      // Best-effort privacy cleanup — inability to delete a stale snapshot
      // must not block startup or shutdown.
      console.error('[SessionStateService] failed to clear persisted session state', err)
    }
  }

  /**
   * Best-effort snapshot + write. Tool detection is budgeted to `budgetMs`
   * when `scanTools` is on (parity §1.4: timeout degrades to last-known /
   * shell cwd instead of Tool.None). Cheap tab-list persists skip the scan
   * and rewrite last-known rows so a crash still has a recent tab order.
   *
   * Dead PTYs and failed scans keep last-known cwd/tool. An all-fallback
   * snapshot (every tab is homedir + Tool.None with no prior sticky state)
   * is not written over a good file. Empty tab lists write only on quit.
   */
  persist(
    tabsSnapshot: Array<{ id: string; shellId?: string; customTitle?: string; groupId?: string; manual?: boolean; ownerIndex?: number; childrenCollapsed?: boolean }>,
    activeIndex: number,
    resolveShellCwd: (id: string) => string | null,
    resolveToolMatch: (id: string) => PersistToolMatch | null,
    resolveAiCwd: (pid: number) => string | null,
    options: PersistOptions = {}
  ): boolean {
    const fallbackCwd = homedir()
    const scanTools = options.scanTools !== false
    const quitting = options.quitting === true
    const deadline = Date.now() + (scanTools ? (options.budgetMs ?? 2000) : 0)

    this.pruneLastKnown(tabsSnapshot.map((tab) => tab.id))

    let usedFallbackCount = 0
    const tabs: SessionTabState[] = tabsSnapshot.map(({ id, shellId, customTitle, groupId, manual, ownerIndex, childrenCollapsed }, index) => {
      let shellCwd: string | null = null
      try {
        shellCwd = resolveShellCwd(id)
      } catch {
        shellCwd = null
      }

      const known = this.lastKnown.get(id)
      const withinBudget = scanTools && Date.now() < deadline
      let match: PersistToolMatch | null = null
      let detectionFailed = false
      if (withinBudget) {
        try {
          match = resolveToolMatch(id)
        } catch {
          match = null
          detectionFailed = true
        }
      }

      let aiCwd: string | null = null
      if (match && Date.now() < deadline) {
        try {
          aiCwd = resolveAiCwd(match.pid)
        } catch {
          aiCwd = null
        }
      }

      const merged = mergeTabPersistState(
        {
          shellCwd,
          match: match ? { tool: match.tool, sessionId: match.sessionId } : null,
          aiCwd,
          ptyAlive: shellCwd !== null,
          // "Scanned" must mean a detection actually ran for this tab — a
          // budget-exhausted pass (withinBudget=false) or a throwing scan
          // must keep sticky state, not mark the tool as exited.
          scannedTool: withinBudget && !detectionFailed
        },
        known,
        fallbackCwd
      )

      if (merged.usedFallbackOnly) usedFallbackCount += 1
      else this.lastKnown.set(id, merged.state)

      const state = toTabState(shellId, customTitle, merged.state, groupId, manual)
      const inFamily = ownerIndex !== undefined || tabsSnapshot.some(tab => tab.ownerIndex === index)
      if (inFamily) {
        if (match?.tool === SessionTool.Claude && match.sessionId) this.acceptFamilyIdentity(id, match.sessionId)
        const pinned = this.familySessions.get(id)
        if (pinned) state.FamilySession = pinned
      } else this.releaseFamilyIdentity(id)
      if (ownerIndex !== undefined) state.OwnerIndex = ownerIndex
      if (childrenCollapsed) state.ChildrenCollapsed = true
      return state
    })

    // A single unknown/dead tab's generic homedir + None row is not a valid
    // replacement for a previously good snapshot. Wait for that tab to report
    // a real cwd rather than writing a partly degraded file on quit.
    if (usedFallbackCount > 0) return false
    const allDegradedToFallback = tabsSnapshot.length > 0 && usedFallbackCount === tabsSnapshot.length
    if (
      !shouldWriteSessionSnapshot({
        snapshotReady: true,
        tabCount: tabsSnapshot.length,
        quitting,
        allDegradedToFallback
      })
    ) {
      return false
    }

    const groups = (options.groups ?? []).filter((group) => tabsSnapshot.some((tab) => tab.groupId === group.id))
    const state: SessionState = {
      Tabs: tabs,
      ActiveIndex: activeIndex,
      ...(groups.length > 0 ? { Groups: groups.map(toGroupState) } : {})
    }
    try {
      const contents = JSON.stringify(state, null, 2)
      if (options.asyncWrite && !quitting) {
        this.writeQueue.write(contents)
      } else {
        this.writeQueue.invalidate()
        atomicWriteFileSync(this.filePath, contents)
      }
      return true
    } catch (err) {
      // Best-effort write — a failed save must not block quitting or the timer.
      console.error(`[SessionStateService] failed to persist ${this.filePath}`, err)
      return false
    }
  }
}
