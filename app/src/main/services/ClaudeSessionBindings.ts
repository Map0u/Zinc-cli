import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Exact Claude session-id capture for sessions Zinc itself launches.
 *
 * `--continue` resumes the newest conversation for a working directory, so it
 * can only ever restore ONE conversation per directory. To restore each of
 * several Claude tabs in the same directory to its own conversation we need a
 * real session id — which Claude does not put on the process command line.
 *
 * The mechanism (verified 2026-09-29): Claude Code accepts a per-process
 * `--settings <file-or-json>` that can register a SessionStart hook WITHOUT
 * touching the user's global ~/.claude/settings.json. The hook receives
 * `session_id`/`cwd` on stdin and inherits the environment Zinc injected into
 * the PTY (`ZINC_TAB_ID`, `ZINC_RUN_ID`), so the reported id binds to the exact
 * tab that launched it. The hook appends one JSON line per event to
 * `session-bindings.jsonl` under userData.
 */

/** One line of session-bindings.jsonl written by the injected hook. */
export interface ClaudeBinding {
  session_id: string
  cwd?: string
  zinc_tab_id?: string | null
  zinc_run_id?: string | null
  source?: string
  /** PID and creation time of the Claude ancestor while the hook was alive. */
  claude_pid?: number
  claude_started_ms?: number
}

const HOOK_MATCHERS = ['startup', 'resume', 'clear', 'compact']

function hookSettingsJson(reportCommand: string): string {
  return JSON.stringify({
    hooks: {
      SessionStart: HOOK_MATCHERS.map((matcher) => ({
        matcher,
        hooks: [{ type: 'command', command: reportCommand }],
      })),
    },
  })
}

export class ClaudeSessionBindings {
  private readonly bindingsPath: string
  private readonly settingsPath: string
  private readonly reportScriptPath: string
  private readonly reportCmdPath: string
  private readonly bindingFileCache: ClaudeBindingsFileCache
  private settingsMaterialized = false

  /**
   * `electronExe` is `process.execPath` — the packaged Zinc binary doubles as a
   * Node runtime via ELECTRON_RUN_AS_NODE, so the hook works on machines with
   * no system Node on PATH (a clean VM install is the common case).
   */
  constructor(userDataDir: string, electronExe: string = process.execPath) {
    const dir = join(userDataDir, 'session-hooks')
    this.bindingsPath = join(dir, 'session-bindings.jsonl')
    this.bindingFileCache = new ClaudeBindingsFileCache(this.bindingsPath)
    this.settingsPath = join(dir, 'settings.json')
    this.reportScriptPath = join(dir, 'report.js')
    this.reportCmdPath = join(dir, 'report.cmd')
    this.electronExe = electronExe
  }

  private readonly electronExe: string

  /**
   * Path passed to `claude --settings`. Returns null when hooks can't be set
   * up. Uses forward slashes so the value survives being embedded in a
   * `sh -c` / `-Command` startup command, where a backslash would act as an
   * escape.
   */
  settingsFilePath(): string | null {
    if (!this.materialize()) return null
    return this.settingsPath.replace(/\\/g, '/')
  }

  /**
   * A binding is valid only for the exact live Claude process instance: tab,
   * PTY run, PID AND creation time must all match. PID alone may be recycled;
   * the tab/run pair alone persists across sequential CLI launches.
   *
   * Unchanged files reuse the parsed cache; a caller resolving several tabs in
   * one pass should use `snapshot()` to share a consistent view.
   */
  sessionIdFor(
    tabId: string,
    runId: string | null,
    matchPid: number,
    matchStartedMs: number | null,
  ): string | undefined {
    return this.snapshot().sessionIdFor(tabId, runId, matchPid, matchStartedMs)
  }

  /**
   * A lazy, consistent view for one persist pass. A fresh snapshot checks the
   * file metadata and shares the existing parsed view when it has not changed.
   */
  snapshot(): ClaudeBindingsSnapshot {
    return new ClaudeBindingsSnapshot(() => this.bindingFileCache.snapshot())
  }

  /** Ensure the hook settings + report script exist on disk. Idempotent. */
  private materialize(): boolean {
    if (this.settingsMaterialized) return true
    try {
      mkdirSync(dirname(this.settingsPath), { recursive: true })
      // Include the PTY identity from the hook's environment, not just Claude's
      // stdin. Parse and re-serialize so every event occupies exactly one line.
      // This file is append-only, NOT capped: truncating it while independent
      // reporter processes append would lose bindings. Do not promise retention
      // or add unlocked compaction here.
      const report = [
        `'use strict'`,
        `const fs=require('node:fs')`,
        `const {spawnSync}=require('node:child_process')`,
        `// Resolve the Claude ancestor NOW, while its temporary cmd.exe hook`,
        `// launcher still exists. Once the hook exits it cannot be traced.`,
        `function claudeProcess(){`,
        `const script=[`,
        `'$ErrorActionPreference="Stop";',`,
        `'$current='+process.pid+';$seen=@{};',`,
        `'for($i=0;$i -lt 32 -and $current -gt 0;$i++){',`,
        `'if($seen.ContainsKey($current)){break};$seen[$current]=$true;',`,
        `'$p=Get-CimInstance Win32_Process -Filter ("ProcessId = " + $current) -ErrorAction Stop;',`,
        `'if(!$p){break};',`,
        `'if($p.Name -match "^(claude|claude-code)\\.exe$" -or',`,
        `' ($p.Name -match "^(node|bun|deno)\\.exe$" -and $p.CommandLine -match "[\\\\/]claude-code[\\\\/]cli\\.js")){',`,
        `'$ms=[DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds();',`,
        `'[Console]::Out.WriteLine([string]$p.ProcessId+"|"+[string]$ms);exit 0};',`,
        `'$current=[int]$p.ParentProcessId}',`,
        `].join('')`,
        `const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true,timeout:10000})`,
        `if(r.status!==0)return null`,
        `const m=r.stdout.trim().match(/^([0-9]+)\\|([0-9]+)$/)`,
        `return m?{pid:Number(m[1]),startedMs:Number(m[2])}:null`,
        `}`,
        `if(process.argv[2]==='--family'){`,
        `  const {ZINC_FAMILY_PIPE:pipe,ZINC_TAB_ID:tab,ZINC_RUN_ID:run,ZINC_FAMILY_KEY:key,CLAUDE_CODE_SESSION_ID:session}=process.env`,
        `  if(!session||!pipe||!tab||!run){console.error('Zinc: missing '+Object.entries({session,pipe,tab,run}).filter(([,v])=>!v).map(([k])=>k).join(','));process.exit(1)}`,
        `  const [action,label]=process.argv.slice(3)`,
        `  const client=require('node:net').connect(pipe,()=>client.write(JSON.stringify({action,label,tab,run,session,key})+'\\n'))`,
        `  client.setTimeout(7000,()=>client.destroy(Error('timeout')))`,
        `  client.on('error',()=>{console.error('Zinc: no reply; check existing tabs before retry');process.exitCode=1})`,
        `  let reply=''`,
        `  client.setEncoding('utf8');client.on('data',buf=>{reply+=buf})`,
        `  client.on('end',()=>{`,
        `    try{const result=JSON.parse(reply);console.log(JSON.stringify(result));if(result.error)process.exitCode=1}`,
        `    catch{console.error('Zinc: incomplete reply; check existing tabs before retry');process.exitCode=1}`,
        `  })`,
        `  return`,
        `}`,
        `let d=''`,
        `process.stdin.on('data',c=>{if(d.length<65536)d+=c})`,
        `process.stdin.on('end',()=>{try{`,
        `const event=JSON.parse(d)`,
        `if(!event.session_id||!process.env.ZINC_TAB_ID||!process.env.ZINC_RUN_ID)return`,
        `const identity=claudeProcess();if(!identity){console.error('[Zinc] Claude session binding: ancestor not found');return}`,
        `const p=${JSON.stringify(this.bindingsPath)}`,
        `const line=JSON.stringify({session_id:event.session_id,cwd:event.cwd,source:event.source,claude_pid:identity.pid,claude_started_ms:identity.startedMs,zinc_tab_id:process.env.ZINC_TAB_ID,zinc_run_id:process.env.ZINC_RUN_ID})+'\\n'`,
        `fs.appendFileSync(p,line)`,
        `if(process.env.ZINC_FAMILY_PIPE && process.env.ZINC_FAMILY_CLI){`,
        `const client=require('node:net').connect(process.env.ZINC_FAMILY_PIPE,()=>client.write(JSON.stringify({action:'bind',tab:process.env.ZINC_TAB_ID,run:process.env.ZINC_RUN_ID,key:process.env.ZINC_FAMILY_KEY,session:event.session_id})+'\\n'))`,
        `client.setTimeout(1600,()=>client.destroy());client.on('error',()=>{});client.resume()`,
        `const additionalContext='Zinc: For long-lived teams use Bash: "$ZINC_FAMILY_CLI" create "Short name" or "$ZINC_FAMILY_CLI" list. Match peer (not tab label) to one current ListAgents row before SendMessage. If missing or ambiguous, do not guess. Confirm receipt; never replay uncertain work. Direct user corrections override older assignments; tell the owner before continuing.'`,
        `console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext}}))`,
        `}`,

        `}catch(error){console.error('[Zinc] Claude session binding reporter failed:',error)}})`,
        `process.stdin.resume()`,
      ].join('\n')
      writeFileSync(this.reportScriptPath, report, 'utf8')
      // The hook command must not assume `node` is on PATH — a packaged Zinc
      // install on a clean machine usually has none. ELECTRON_RUN_AS_NODE turns
      // this app's own Electron binary into a plain Node runtime; cmd.exe runs
      // the wrapper which sets it then execs report.js under the app binary.
      const cmd = [
        `@echo off`,
        `set "ELECTRON_RUN_AS_NODE=1"`,
        `"${this.electronExe}" "${this.reportScriptPath}"`,
      ].join('\r\n')
      writeFileSync(this.reportCmdPath, `${cmd}\r\n`, 'utf8')
      const cli = join(dirname(this.settingsPath), 'family.sh')
      const literal = (v: string) => "'" + v.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'"
      writeFileSync(cli, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${literal(this.electronExe)} ${literal(this.reportScriptPath)} --family "$@"\n`, 'utf8')
      process.env.ZINC_FAMILY_CLI = cli.replace(/\\/g, '/')
      writeFileSync(this.settingsPath, hookSettingsJson(quoteArg(this.reportCmdPath)), 'utf8')
      this.settingsMaterialized = true
      return true
    } catch (err) {
      console.error('[ClaudeSessionBindings] failed to materialize hook settings', err)
      return false
    }
  }
}

interface CachedBindingFile {
  lines: string[]
  parsed: Map<number, ClaudeBinding | null>
}

/** Cache a complete immutable file view. Reporter processes append independently. */
class ClaudeBindingsFileCache {
  private metadata: { size: number; mtimeMs: number; ctimeMs: number } | null = null
  private cached: CachedBindingFile | null = null

  constructor(private readonly bindingsPath: string) {}

  snapshot(): CachedBindingFile | null {
    try {
      const stat = statSync(this.bindingsPath)
      if (this.cached && this.metadata && stat.size === this.metadata.size &&
          stat.mtimeMs === this.metadata.mtimeMs && stat.ctimeMs === this.metadata.ctimeMs) return this.cached
      const lines = readFileSync(this.bindingsPath, 'utf8').split(/\r?\n/)
      // If a reporter appended while reading, don't cache this view under stale
      // metadata. The current pass still sees its coherent read; the next pass
      // re-reads rather than accidentally treating a partial line as complete.
      const after = statSync(this.bindingsPath)
      const view = { lines, parsed: new Map<number, ClaudeBinding | null>() }
      if (stat.size === after.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs) {
        this.metadata = { size: after.size, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs }
        this.cached = view
      } else {
        this.metadata = null
        this.cached = null
      }
      return view
    } catch {
      this.metadata = null
      this.cached = null
      return null
    }
  }
}

/** See `ClaudeSessionBindings.snapshot()`. Matching rules live here, unchanged. */
export class ClaudeBindingsSnapshot {
  /** View is frozen on first lookup, even if the hook appends during a pass. */
  private view: CachedBindingFile | null | undefined

  constructor(private readonly loadView: () => CachedBindingFile | null) {}

  sessionIdFor(
    tabId: string,
    runId: string | null,
    matchPid: number,
    matchStartedMs: number | null,
  ): string | undefined {
    if (!Number.isSafeInteger(matchPid) || matchPid <= 0 || matchStartedMs === null) return undefined
    if (this.view === undefined) this.view = this.loadView()
    const view = this.view
    if (!view) return undefined
    for (let i = view.lines.length - 1; i >= 0; i--) {
      const b = this.bindingAt(view, i)
      if (!b) continue
      // Strict: a binding only counts when BOTH the tab and the exact PTY run
      // match — a stale record from an earlier spawn of this tab must never be
      // picked up for a restarted Claude that has not reported yet.
      if (b.zinc_tab_id !== tabId || !runId || b.zinc_run_id !== runId) continue
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.session_id)) continue
      // The reporter resolved this PID while the temporary cmd.exe ancestor
      // was still alive. Never infer ancestry from a later process snapshot:
      // that cmd has exited by then, and a surviving shell ancestor could
      // belong to a different invocation in the same tab.
      if (b.claude_pid !== matchPid || b.claude_started_ms !== matchStartedMs) continue
      return b.session_id
    }
    return undefined
  }

  private bindingAt(view: CachedBindingFile, index: number): ClaudeBinding | null {
    const cached = view.parsed.get(index)
    if (cached !== undefined) return cached
    let binding: ClaudeBinding | null = null
    const line = view.lines[index].trim()
    if (line) {
      try {
        binding = JSON.parse(line)
      } catch {
        binding = null
      }
    }
    view.parsed.set(index, binding)
    return binding
  }
}

function quoteArg(p: string): string {
  return `"${p.replace(/\//g, '\\')}"`
}

/** Test seam: allow appending a binding without spawning a hook. */
export function appendClaudeBinding(bindingsPath: string, binding: ClaudeBinding): void {
  appendFileSync(bindingsPath, `${JSON.stringify(binding)}\n`, 'utf8')
}
