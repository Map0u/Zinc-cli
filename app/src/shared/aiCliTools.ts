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

/** Identify an executable or a wrapper's explicit entrypoint, never arbitrary arguments. */
export function identifyToolFromCommandLine(commandLine: string): AiCliTool | null {
  function invocation(args: string[], depth: number): AiCliTool | null {
    if (depth > 3 || args.length === 0) return null
    const executable = imageName(args[0])
    const direct = executableTool(args[0])
    if (direct) return direct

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
