import { createServer, type Server } from 'node:net'
import { randomUUID } from 'node:crypto'
import type { RendererSessionSnapshot } from '../../shared/sessionState'
import { readClaudeAgents } from './ClaudeBackgroundJobs'

/** A tab label, a conversation UUID and a native messaging address are different things. */
export function peerLookup(stdout: string | null) {
  let available = false
  let rows: { kind?: string; id?: string; pid: number; sessionId?: string; name?: string; status?: unknown }[] = []
  try {
    const data = JSON.parse(stdout ?? 'null')
    if (Array.isArray(data)) {
      available = true
      rows = data.filter(row => Number.isInteger(row?.pid))
    }
  } catch { /* An unavailable roster must never fall back to addressing a tab by title. */ }
  return (target?: SessionIdentity) => {
    if (!available) return { peer: null, reason: 'roster unavailable' }
    const matches = target && rows.filter(row => row.sessionId === target.conversation &&
      (target.jobId ? row.kind === 'background' && row.id === target.jobId : row.pid === target.pid))
    const match = matches?.length === 1 ? matches[0] : undefined
    const name = match?.name
    if (typeof name !== 'string' || !name.trim()) return { peer: null, reason: 'not listed or unnamed' }
    if (rows.some(row => row !== match && typeof row.name === 'string' && row.name.trim().toLowerCase() === name.trim().toLowerCase())) {
      return { peer: null, reason: 'duplicate name; rename in Claude' }
    }
    return { peer: name.trim(), status: typeof match?.status === 'string' ? match.status : undefined }
  }
}

interface SessionIdentity {
  conversation: string
  jobId?: string
  run: string
  pid: number
}
type Endpoint = {
  save(): void
  authentic(tab: string, key: unknown): boolean
  snapshot(): RendererSessionSnapshot
  live(): (tab: string) => SessionIdentity | undefined
  create(parent: string, label: string, ticket: string, identity: SessionIdentity): Promise<boolean>
}

/** No transcript access, terminal input, directory selection or arbitrary command RPC. */
export function startFamilyBridge(endpoint: Endpoint): Server {
  const name = `\\\\.\\pipe\\zinc-${randomUUID()}`
  let roster: Promise<string | null> | undefined
  const readRoster = () => roster ??= readClaudeAgents(3000).finally(() => { roster = undefined })
  const pending = new Map<string, { label: string; ticket: string; run: string }>()
  const server = createServer(socket => {
    socket.setTimeout(5000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.setEncoding('utf8')
    let buffer = ''
    let answered = false
    function reply(data: object): void {
      answered = true
      socket.end(JSON.stringify(data) + '\n')
    }
    socket.on('data', async chunk => {
      if (answered) return
      buffer += chunk
      if (buffer.length > 4096) return socket.destroy()
      if (!buffer.includes('\n')) return
      try {
        answered = true
        const req = JSON.parse(buffer)
        if (typeof req?.tab !== 'string' || !endpoint.authentic(req.tab, req.key)) return reply({error:'unavailable'})
        // Only an explicit list pays for a CLI query. Recheck the live PTY and tree after the await.
        const lookup = req.action === 'list' ? peerLookup(await readRoster()) : undefined
        const { tabs } = endpoint.snapshot()
        const index = tabs.findIndex(tab => tab.id === req.tab)
        const current = tabs[index]
        if (!current || !endpoint.authentic(req.tab,req.key) || !['list', 'create', 'bind'].includes(req.action)) return reply({error: 'unavailable'})
        const inFamily = current.ownerIndex !== undefined || tabs.some(t => t.ownerIndex === index)
        if (req.action === 'bind' && !inFamily) return reply({status:'standalone'})
        const live = endpoint.live()
        const identity = live(current.id)
        if (!identity || !identity.run || identity.run !== req.run || identity.conversation !== req.session) return reply({error: 'stale session'})
        if (req.action === 'bind') {
          endpoint.save()
          return reply({status:'bound'})
        }
        const owner = current.ownerIndex
        const related = tabs.filter((tab,i) => owner === undefined ? tab.ownerIndex === index : i === owner)
        if (lookup) {
          return reply({role: owner === undefined ? 'root' : 'member', related: related.map(tab => {
            const target = live(tab.id)
            return {label:tab.customTitle, session:target?.conversation ?? null, ...lookup(target)}
          })})
        }
        const label = req.label
        if (owner !== undefined || typeof label !== 'string' || !/^[\p{L}\p{M}\p{N} _.-]{1,60}$/u.test(label) || !label.trim() || label !== label.trim() || label.startsWith('-')) return reply({error: 'invalid parent or label'})
        if (related.some(t => t.customTitle?.toLowerCase() === label.toLowerCase())) return reply({status:'already present; list before dispatch'})
        if ([...pending.values()].some(p => p.run === identity.run && p.label.toLowerCase() === label.toLowerCase())) return reply({status:'pending; verify before retry'})
        const ticket = randomUUID()
        pending.set(ticket,{label,ticket,run:identity.run})
        try {
          if (tabs.length + pending.size > 256 || !await endpoint.create(current.id, label, ticket, identity)) return reply({error:'opening unconfirmed; check existing tabs before retry'})
          reply({status:'tab created; check list for live session before sending work'})
        } finally { pending.delete(ticket) }
      } catch { reply({error:'unavailable'}) }
    })
  })
  server.on('error', () => { delete process.env.ZINC_FAMILY_PIPE })
  server.listen(name, () => { process.env.ZINC_FAMILY_PIPE = name })
  server.unref()
  return server
}
