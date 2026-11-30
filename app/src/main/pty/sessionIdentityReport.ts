// Pure PTY OSC 7502 session-identity parser. Dependency-free so unit tests
// can load it without Electron or node-pty.
//
// Protocol (in-band, works across local shells, WSL, Docker, and SSH):
//   ESC ] 7502 ; tool=<name>:session=<id> (ST | BEL)
//   ESC ] 7502 ; tool=<name>:clear        (ST | BEL)
//   ESC ] 7502 ; clear                    (ST | BEL)
//
// Security: only an allowlisted tool identifier and a strict session token
// (isSafeSessionId) are accepted — never arbitrary commands or paths.

import { isSafeSessionId } from '../../shared/sessionPersist'
import { SessionTool } from '../../shared/sessionState'

const OSC_START = '\x1b]'
const MAX_SEQUENCE = 512

export type SessionIdentityEvent =
  | { type: 'set'; tool: SessionTool; sessionId: string }
  | { type: 'clear'; tool?: SessionTool }

const TOOL_NAMES: Readonly<Record<string, SessionTool>> = {
  agy: SessionTool.Antigravity,
  antigravity: SessionTool.Antigravity,
  claude: SessionTool.Claude,
  'claude-code': SessionTool.Claude,
  codex: SessionTool.Codex,
  grok: SessionTool.Grok,
  kimi: SessionTool.Kimi
}

function parseToolName(raw: string | undefined): SessionTool | null {
  if (!raw) return null
  return TOOL_NAMES[raw.trim().toLowerCase()] ?? null
}

function parsePayload(arg: string): SessionIdentityEvent | null {
  const trimmed = arg.trim()
  if (!trimmed) return null
  if (trimmed === 'clear') return { type: 'clear' }

  let tool: SessionTool | null = null
  let hasToolField = false
  let sessionId: string | undefined
  let clear = false

  for (const field of trimmed.split(':')) {
    if (field === 'clear') {
      clear = true
      continue
    }
    const eq = field.indexOf('=')
    if (eq < 0) continue
    const key = field.slice(0, eq).trim().toLowerCase()
    const value = field.slice(eq + 1).trim()
    if (key === 'tool' || key === 'app') {
      hasToolField = true
      tool = parseToolName(value)
    } else if (key === 'session' || key === 'id') {
      sessionId = value
    } else if (key === 'action' && value.toLowerCase() === 'clear') {
      clear = true
    }
  }

  if (hasToolField && tool === null) return null
  if (clear) {
    return tool !== null ? { type: 'clear', tool } : { type: 'clear' }
  }
  if (tool === null || !sessionId || !isSafeSessionId(sessionId)) return null
  return { type: 'set', tool, sessionId }
}

/**
 * Scans a PTY output stream for OSC 7502 session-identity reports without
 * assuming chunk boundaries. Chunks without ESC `]` cost one `indexOf`.
 */
export function createSessionIdentityReader(
  onEvent: (event: SessionIdentityEvent) => void
): (data: string) => void {
  let carry = ''
  return (data) => {
    if (carry === '' && data.indexOf(OSC_START) < 0 && !data.endsWith('\x1b')) return
    const text = carry + data
    carry = ''
    let from = 0
    for (;;) {
      const start = text.indexOf(OSC_START, from)
      if (start < 0) break
      let end = -1
      let terminator = 1
      let aborted = false
      const limit = Math.min(text.length, start + 2 + MAX_SEQUENCE)
      for (let i = start + 2; i < limit; i++) {
        const c = text.charCodeAt(i)
        if (c === 0x07) {
          end = i
          break
        }
        if (c === 0x1b) {
          if (i + 1 >= text.length) break
          if (text[i + 1] === '\\') {
            end = i
            terminator = 2
          } else {
            aborted = true
          }
          break
        }
      }
      if (end < 0) {
        if (!aborted && limit === text.length) {
          carry = text.slice(start)
          break
        }
        from = start + 2
        continue
      }
      const body = text.slice(start + 2, end)
      if (body.startsWith('7502;')) {
        const parsed = parsePayload(body.slice(5))
        if (parsed) onEvent(parsed)
      }
      from = end + terminator
    }
    if (carry === '' && text.endsWith('\x1b')) carry = '\x1b'
  }
}
