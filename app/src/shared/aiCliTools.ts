// Dependency-free AI CLI identifiers shared by session restore and process
// detection. Kept free of electron/node/koffi so unit tests can load it without
// native bindings.

export type AiCliTool = 'codex' | 'claude' | 'grok' | 'kimi'

// Stable priority only for otherwise indistinguishable process matches.
export const AI_CLI_TOOLS: readonly AiCliTool[] = ['codex', 'claude', 'grok', 'kimi']

function argumentsOf(commandLine: string): string[] {
  // A quoted Windows executable path (or a shell -c argument) is one token.
  // Only invocation positions are examined below; quoted prompts are not CLIs.
  const args: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|([^\s"']+)/g
  for (const match of commandLine.matchAll(pattern)) args.push(match[1] ?? match[2] ?? match[3])
  return args
}

function imageName(path: string): string {
  return path.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
}

function executableTool(path: string): AiCliTool | null {
  const image = imageName(path)
  for (const tool of AI_CLI_TOOLS) {
    const name = tool === 'claude' ? 'claude(?:-code)?' : tool
    if (new RegExp(`^${name}(?:\\.(?:exe|cmd|ps1|js|mjs|cjs))?$`).test(image)) return tool
  }
  return null
}

function entrypointTool(path: string): AiCliTool | null {
  const direct = executableTool(path)
  if (direct) return direct
  // Node-based CLIs often run a generic cli.js inside their own package.
  const packageName = path.toLowerCase().replace(/\\/g, '/')
  if (/(?:^|\/)@anthropic-ai\/claude-code\/(?:[^\s]+\/)*cli\.(?:c?js|mjs)$/.test(packageName)) return 'claude'
  if (/(?:^|\/)@openai\/codex\/(?:[^\s]+\/)*cli\.(?:c?js|mjs)$/.test(packageName)) return 'codex'
  if (/(?:^|\/)@moonshot-ai\/kimi-code\/(?:[^\s]+\/)*cli\.(?:c?js|mjs)$/.test(packageName)) return 'kimi'
  if (/(?:^|\/)(?:@anthropic-ai\/)?claude-code\/bin\/claude\.js$/.test(packageName)) return 'claude'
  return null
}

function identifyDirectToolArgs(args: string[]): AiCliTool | null {
  if (args.length === 0) return null
  const direct = executableTool(args[0])
  if (direct) return direct
  const executable = imageName(args[0])

  if (/^(?:node|nodejs|bun|deno)(?:\.exe)?$/.test(executable)) {
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]
      if (/^(?:-e|--eval|-p|--print)$/.test(arg) || /^(?:-e|-p)=?/.test(arg)) return null
      if (/^(?:-r|--require|--loader|--import)$/.test(arg)) { i++; continue }
      if (arg.startsWith('-')) continue
      return entrypointTool(arg)
    }
  }

  // npm/PowerShell shims keep the entrypoint inside the wrapper command.
  if (/^(?:npx|bunx|npm)(?:\.(?:exe|cmd|ps1))?$/.test(executable)) {
    const entry = args.slice(1).find((arg) => !arg.startsWith('-'))
    if (!entry) return null
    if (entry.toLowerCase() === '@anthropic-ai/claude-code') return 'claude'
    if (entry.toLowerCase() === '@openai/codex') return 'codex'
    if (entry.toLowerCase() === '@moonshot-ai/kimi-code') return 'kimi'
    return executableTool(entry)
  }
  return null
}

/** Identify an executable or a wrapper's explicit entrypoint, never arbitrary arguments. */
export function identifyToolFromCommandLine(commandLine: string): AiCliTool | null {
  function invocation(args: string[], depth: number): AiCliTool | null {
    if (depth > 3 || args.length === 0) return null
    const direct = identifyDirectToolArgs(args)
    if (direct) return direct
    const executable = imageName(args[0])

    if (/^(?:cmd)(?:\.exe)?$/.test(executable)) {
      const command = args.findIndex((arg, i) => i > 0 && /^\/(?:c|k)$/i.test(arg))
      if (command >= 0) return invocation(argumentsOf(args.slice(command + 1).join(' ')), depth + 1)
    }
    if (/^(?:pwsh|powershell)(?:\.exe)?$/.test(executable)) {
      const file = args.findIndex((arg, i) => i > 0 && /^(?:-file|-f)$/i.test(arg))
      if (file >= 0) return entrypointTool(args[file + 1] ?? '')
      const command = args.findIndex((arg, i) => i > 0 && /^(?:-command|-c)$/i.test(arg))
      if (command >= 0) return invocation(argumentsOf(args.slice(command + 1).join(' ')), depth + 1)
    }
    if (/^(?:sh|bash|zsh|fish)(?:\.exe)?$/.test(executable)) {
      const command = args.findIndex((arg, i) => i > 0 && /^-.*c$/.test(arg))
      if (command >= 0) return invocation(argumentsOf(args.slice(command + 1).join(' ')), depth + 1)
    }
    if (/^wsl(?:\.exe)?$/.test(executable)) {
      let i = 1
      while (i < args.length) {
        if (args[i] === '--') { i++; break }
        if (/^(?:-d|--distribution|-u|--user|--cd)$/.test(args[i])) { i += 2; continue }
        if (args[i].startsWith('-')) { i++; continue }
        break
      }
      return invocation(args.slice(i), depth + 1)
    }
    return null
  }
  return invocation(argumentsOf(commandLine), 0)
}

const SSH_VALUE_FLAGS = new Set([
  '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J',
  '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'
])

function isAgyExecutable(path: string): boolean {
  const image = imageName(path)
  return /^agy(?:\.(?:exe|cmd|ps1))?$/.test(image)
}

function unquoteOuter(text: string): string {
  let s = text.trim()
  for (let i = 0; i < 2; i++) {
    if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
      s = s.slice(1, -1).replace(/'\\''/g, "'").trim()
    } else if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
      s = s.slice(1, -1).trim()
    } else {
      break
    }
  }
  return s
}

function shellScriptAgyArgs(script: string): string[] | null {
  const cleaned = unquoteOuter(script)
  if (!cleaned) return null
  for (const rawStmt of cleaned.split(/[;\n]+|\s*(?:&&|\|\|)\s*/)) {
    let stmt = rawStmt.trim()
    if (!stmt) continue
    let changed = true
    let hadExec = false
    while (changed) {
      changed = false
      const kw = stmt.match(/^(?:then|else|do|elif|!)\s+/i)
      if (kw) {
        stmt = stmt.slice(kw[0].length).trim()
        changed = true
        continue
      }
      const assign = stmt.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+/)
      if (assign) {
        stmt = stmt.slice(assign[0].length).trim()
        changed = true
        continue
      }
      const prefix = stmt.match(/^(exec|command|env)\s+/i)
      if (prefix) {
        if (prefix[1].toLowerCase() === 'exec') hadExec = true
        stmt = stmt.slice(prefix[0].length).trim()
        changed = true
      }
    }
    const tokens = argumentsOf(stmt)
    if (tokens.length === 0) continue
    if (isAgyExecutable(tokens[0])) return tokens
    // Generic `exec <wrapper> [args...] -- agy [args...]` launcher pattern.
    if (hadExec) {
      const sep = tokens.indexOf('--')
      if (sep > 0 && sep + 1 < tokens.length && isAgyExecutable(tokens[sep + 1])) {
        return tokens.slice(sep + 1)
      }
    }
  }
  return null
}

/**
 * Extracts the `agy` argv vector from a native `agy`, shell/WSL wrapper, or
 * SSH command line launching remote `agy`. Returns `null` when the command line
 * does not invoke `agy`.
 */
export function findAntigravityInvocationArgs(commandLine: string): string[] | null {
  function invocation(args: string[], depth: number): string[] | null {
    if (depth > 4 || args.length === 0) return null
    const executable = imageName(args[0])
    if (isAgyExecutable(args[0])) return args

    if (/^(?:cmd)(?:\.exe)?$/.test(executable)) {
      const command = args.findIndex((arg, i) => i > 0 && /^\/(?:c|k)$/i.test(arg))
      if (command >= 0) return invocation(argumentsOf(args.slice(command + 1).join(' ')), depth + 1)
    }
    if (/^(?:pwsh|powershell)(?:\.exe)?$/.test(executable)) {
      const file = args.findIndex((arg, i) => i > 0 && /^(?:-file|-f)$/i.test(arg))
      if (file >= 0) {
        const target = args[file + 1] ?? ''
        return isAgyExecutable(target) ? args.slice(file + 1) : null
      }
      const command = args.findIndex((arg, i) => i > 0 && /^(?:-command|-c)$/i.test(arg))
      if (command >= 0) return invocation(argumentsOf(args.slice(command + 1).join(' ')), depth + 1)
    }
    if (/^(?:sh|bash|zsh|fish)(?:\.exe)?$/.test(executable)) {
      const command = args.findIndex((arg, i) => i > 0 && /^-.*c$/.test(arg))
      if (command >= 0) {
        const body = args.slice(command + 1).join(' ')
        return shellScriptAgyArgs(body) ?? invocation(argumentsOf(body), depth + 1)
      }
    }
    if (/^wsl(?:\.exe)?$/.test(executable)) {
      let i = 1
      while (i < args.length) {
        if (args[i] === '--') { i++; break }
        if (/^(?:-d|--distribution|-u|--user|--cd)$/.test(args[i])) { i += 2; continue }
        if (args[i].startsWith('-')) { i++; continue }
        break
      }
      return invocation(args.slice(i), depth + 1)
    }
    if (/^ssh(?:\.exe)?$/.test(executable)) {
      let i = 1
      while (i < args.length) {
        const arg = args[i]
        if (arg === '--') { i++; break }
        if (SSH_VALUE_FLAGS.has(arg)) { i += 2; continue }
        if (arg.startsWith('-')) { i++; continue }
        break
      }
      // Skip destination `[user@]host` and optional `--` before remote command.
      if (i >= args.length) return null
      i++
      if (args[i] === '--') i++
      if (i >= args.length) return null
      return invocation(args.slice(i), depth + 1) ?? shellScriptAgyArgs(args.slice(i).join(' '))
    }
    return null
  }
  return invocation(argumentsOf(commandLine), 0)
}

/**
 * Recognizes Antigravity CLI (`agy`) invocations — native `agy`, shell/WSL
 * wrappers, or an SSH session launching remote `agy` — for tab activity
 * keep-alive and session restore without altering clipboard `ESC v` routing.
 */
export function isAntigravityCommandLine(commandLine: string): boolean {
  return findAntigravityInvocationArgs(commandLine) !== null
}

const SSH_VALUE_FLAG_CHARS = new Set('BbcDEeFIiJLlmOopPQRSwW')
const SSH_NO_COMMAND_FLAG_CHARS = new Set('NsGVOWQ')

/** Splits Windows CommandLineToArgvW quoting while keeping single quotes intact. */
function splitWindowsArgs(commandLine: string): string[] {
  const args: string[] = []
  let i = 0
  const n = commandLine.length
  while (i < n) {
    while (i < n && /\s/.test(commandLine[i])) i++
    if (i >= n) break
    let arg = ''
    let inQuotes = false
    while (i < n) {
      const ch = commandLine[i]
      if (!inQuotes && /\s/.test(ch)) break
      if (ch === '\\') {
        let bs = 0
        while (i < n && commandLine[i] === '\\') { bs++; i++ }
        if (i < n && commandLine[i] === '"') {
          arg += '\\'.repeat(Math.floor(bs / 2))
          if (bs % 2 === 1) arg += '"'
          else if (inQuotes && commandLine[i + 1] === '"') { arg += '"'; i++ }
          else inQuotes = !inQuotes
          i++
        } else {
          arg += '\\'.repeat(bs)
        }
      } else if (ch === '"') {
        if (inQuotes && commandLine[i + 1] === '"') { arg += '"'; i += 2 }
        else { inQuotes = !inQuotes; i++ }
      } else {
        arg += ch
        i++
      }
    }
    args.push(arg)
  }
  return args
}

/** Extracts remote argv from a direct `ssh`/`ssh.exe` invocation, or `null`. */
function extractSshRemoteArgs(args: string[]): string[] | null {
  if (args.length === 0 || !/^ssh(?:\.exe)?$/.test(imageName(args[0]))) return null
  let i = 1
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--') { i++; break }
    if (!arg.startsWith('-') || arg === '-') break
    if (arg.startsWith('--')) { i++; continue }
    let consumesNext = false
    for (let k = 1; k < arg.length; k++) {
      const ch = arg[k]
      if (SSH_NO_COMMAND_FLAG_CHARS.has(ch)) return null
      if (SSH_VALUE_FLAG_CHARS.has(ch)) {
        if (k === arg.length - 1) consumesNext = true
        break
      }
    }
    i += consumesNext ? 2 : 1
  }
  // Skip `[user@]host` and optional `--` before the remote command.
  if (i >= args.length) return null
  i++
  if (args[i] === '--') i++
  return i < args.length ? args.slice(i) : null
}

interface PosixParseResult {
  statements: string[][]
  singleQuotedWord: string | null
}

/**
 * Quote-aware POSIX statement splitter for simple `ssh` / `bash -lc` remote
 * commands. Conservatively returns `null` on unclosed quotes, heredocs (`<<`),
 * or command substitutions (`$(...)` / backticks) outside single quotes.
 */
function parsePosixStatements(input: string): PosixParseResult | null {
  const statements: string[][] = []
  let current: string[] = []
  let skipRedirTarget = false
  let wordCount = 0
  let firstWordQuoted = false
  let hasSeparator = false
  let i = 0
  const n = input.length

  const flush = (): void => {
    if (current.length > 0) {
      statements.push(current)
      current = []
    }
    skipRedirTarget = false
  }

  while (i < n) {
    while (i < n && (input[i] === ' ' || input[i] === '\t' || input[i] === '\r')) i++
    if (i >= n) break
    const ch = input[i]

    if (ch === '#') {
      while (i < n && input[i] !== '\n') i++
      continue
    }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '(' || ch === ')') {
      hasSeparator = true
      flush()
      i += (ch === ';' && input[i + 1] === ';') || (ch === '|' && (input[i + 1] === '|' || input[i + 1] === '&')) ? 2 : 1
      continue
    }
    if (ch === '&') {
      if (input[i + 1] === '>') {
        skipRedirTarget = true
        i += input[i + 2] === '>' ? 3 : 2
      } else {
        hasSeparator = true
        flush()
        i += input[i + 1] === '&' ? 2 : 1
      }
      continue
    }

    // Optional IO_NUMBER (`2>`, `2>&1`) or bare redirection operator.
    let r = i
    while (r < n && input[r] >= '0' && input[r] <= '9') r++
    if (r < n && (input[r] === '<' || input[r] === '>')) {
      const rch = input[r]
      i = r
      if (rch === '<' && input[i + 1] === '<') {
        if (input[i + 2] !== '<') return null // heredoc: bail conservatively
        i += 3
      } else if (
        (rch === '>' && (input[i + 1] === '>' || input[i + 1] === '&' || input[i + 1] === '|')) ||
        (rch === '<' && (input[i + 1] === '&' || input[i + 1] === '>'))
      ) {
        i += 2
      } else {
        i++
      }
      skipRedirTarget = true
      continue
    }

    let word = ''
    let quoted = false
    while (i < n && !' \t\r\n;|&()<>'.includes(input[i])) {
      const c = input[i]
      if (c === "'") {
        quoted = true
        i++
        const start = i
        while (i < n && input[i] !== "'") i++
        if (i >= n) return null
        word += input.slice(start, i)
        i++
      } else if (c === '"') {
        quoted = true
        i++
        while (i < n && input[i] !== '"') {
          if (input[i] === '\\' && i + 1 < n) {
            const next = input[i + 1]
            if (next === '"' || next === '\\' || next === '$' || next === '`') word += next
            else if (next !== '\n') word += '\\' + next
            i += 2
          } else if ((input[i] === '$' && input[i + 1] === '(') || input[i] === '`') {
            return null
          } else {
            word += input[i++]
          }
        }
        if (i >= n) return null
        i++
      } else if (c === '\\') {
        if (i + 1 >= n) return null
        if (input[i + 1] !== '\n') word += input[i + 1]
        i += 2
      } else if ((c === '$' && input[i + 1] === '(') || c === '`') {
        return null
      } else {
        word += c
        i++
      }
    }
    wordCount++
    if (wordCount === 1) firstWordQuoted = quoted
    if (skipRedirTarget) skipRedirTarget = false
    else current.push(word)
  }
  flush()

  const singleQuotedWord =
    !hasSeparator && wordCount === 1 && firstWordQuoted && statements.length === 1 && statements[0].length === 1
      ? statements[0][0]
      : null
  return { statements, singleQuotedWord }
}

function extractShellCommandArg(words: string[]): { script: string; trailing: number } | null {
  if (words.length === 0 || !/^(?:sh|bash|zsh|fish)$/.test(imageName(words[0]))) return null
  let hasC = false
  let i = 1
  while (i < words.length) {
    const arg = words[i]
    if (arg === '--') { i++; break }
    if (arg === '-o' || arg === '+o' || arg === '--rcfile' || arg === '--init-file') { i += 2; continue }
    if (arg.startsWith('--') || (arg.startsWith('+') && arg.length > 1)) { i++; continue }
    if (arg.startsWith('-') && arg.length > 1) {
      if (arg.slice(1).includes('c')) hasC = true
      i++
      continue
    }
    break
  }
  return hasC && i < words.length ? { script: words[i], trailing: words.length - i - 1 } : null
}

function stripLeadingPrefixes(rawWords: string[]): string[] | null {
  let words = rawWords
  let i = 0
  while (i < words.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) { i++; continue }
    const cmd = imageName(words[i])
    if (cmd === 'exec') {
      i++
      while (i < words.length) {
        const arg = words[i]
        if (arg === '--') { i++; break }
        if (/^-[cl]*a$/.test(arg)) { i += 2; continue }
        if (arg.startsWith('-') && arg.length > 1) { i++; continue }
        break
      }
      continue
    }
    if (cmd === 'env') {
      i++
      while (i < words.length) {
        const arg = words[i]
        if (arg === '--') { i++; break }
        if (/^-[iv0]*[uC]$/.test(arg) || arg === '--unset' || arg === '--chdir') { i += 2; continue }
        if ((arg.startsWith('-') && arg.length > 1) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { i++; continue }
        break
      }
      continue
    }
    if (cmd === 'command') {
      i++
      while (i < words.length) {
        const arg = words[i]
        if (arg === '--') { i++; break }
        if (arg.startsWith('-') && arg.length > 1) {
          if (arg.includes('v') || arg.includes('V')) return null
          i++
          continue
        }
        break
      }
      continue
    }
    break
  }
  words = words.slice(i)
  return words.length > 0 ? words : null
}

function identifyRemoteDirectTool(words: string[]): AiCliTool | null {
  if (words.length === 0 || /\s/.test(words[0])) return null
  return identifyDirectToolArgs(words)
}

function identifyLastStatementTool(script: string): AiCliTool | null {
  const parsed = parsePosixStatements(script)
  if (!parsed || parsed.statements.length === 0) return null
  const words = stripLeadingPrefixes(parsed.statements[parsed.statements.length - 1])
  return words ? identifyRemoteDirectTool(words) : null
}

/**
 * Recognizes a direct `ssh`/`ssh.exe` child process launching a remote AI CLI
 * (Claude Code, Codex, Grok, or Kimi) — either directly or as the final command
 * of a remote `bash -lc` / `sh -c` setup script. Used only for activity
 * liveness keep-alive, never for local CLI detection, paste, or session restore.
 */
export function identifySshActivityToolFromCommandLine(commandLine: string): AiCliTool | null {
  const remoteArgs = extractSshRemoteArgs(splitWindowsArgs(commandLine))
  if (!remoteArgs) return null

  const shellArg = extractShellCommandArg(remoteArgs)
  if (shellArg && shellArg.trailing === 0) {
    const parsed = parsePosixStatements(shellArg.script)
    if (!parsed) return null
    if (parsed.singleQuotedWord !== null) {
      return identifyLastStatementTool(parsed.singleQuotedWord)
    }
    if (parsed.statements.length === 0) return null
    const words = stripLeadingPrefixes(parsed.statements[parsed.statements.length - 1])
    return words ? identifyRemoteDirectTool(words) : null
  }

  const hasBareOp = remoteArgs.some((a) => a === ';' || a === '&&' || a === '||' || a === '|')
  if (remoteArgs.length > 1 && !hasBareOp) {
    const directWords = stripLeadingPrefixes(remoteArgs)
    if (directWords && !/[\s;|&()<>'"]/.test(directWords[0])) {
      const direct = executableTool(directWords[0])
      if (direct) return direct
    }
  }

  const joined = parsePosixStatements(remoteArgs.join(' '))
  if (!joined || joined.statements.length === 0) return null
  const last = stripLeadingPrefixes(joined.statements[joined.statements.length - 1])
  if (!last) return null
  const direct = identifyRemoteDirectTool(last)
  if (direct) return direct
  const innerShell = extractShellCommandArg(last)
  return innerShell ? identifyLastStatementTool(innerShell.script) : null
}
