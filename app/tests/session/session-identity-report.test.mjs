import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { buildSync } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const outDir = mkdtempSync(join(tmpdir(), 'zinc-session-identity-'))

function bundle(entry, name) {
  const outfile = join(outDir, name)
  buildSync({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent'
  })
  return pathToFileURL(outfile).href
}

const { createSessionIdentityReader } = await import(
  bundle(join(root, 'src/main/pty/sessionIdentityReport.ts'), 'sessionIdentityReport.mjs')
)
const { SessionTool } = await import(
  bundle(join(root, 'src/shared/sessionState.ts'), 'sessionState.mjs')
)

test.after(() => {
  rmSync(outDir, { recursive: true, force: true })
})

test('parses OSC 7502 set and clear reports with both ST and BEL terminators', () => {
  const events = []
  const feed = createSessionIdentityReader((event) => events.push(event))

  feed('normal text \x1b]7502;tool=agy:session=11111111-2222-4333-8444-555555555555\x1b\\ more')
  feed('\x1b]7502;app=antigravity:id=aaaaaaaa-1111-4111-8111-111111111111\x07')
  feed('\x1b]7502;tool=claude-code:session=bbbbbbbb-2222-4222-8222-222222222222\x1b\\')
  feed('\x1b]7502;tool=agy:clear\x07')
  feed('\x1b]7502;clear\x1b\\')

  assert.deepEqual(events, [
    { type: 'set', tool: SessionTool.Antigravity, sessionId: '11111111-2222-4333-8444-555555555555' },
    { type: 'set', tool: SessionTool.Antigravity, sessionId: 'aaaaaaaa-1111-4111-8111-111111111111' },
    { type: 'set', tool: SessionTool.Claude, sessionId: 'bbbbbbbb-2222-4222-8222-222222222222' },
    { type: 'clear', tool: SessionTool.Antigravity },
    { type: 'clear' }
  ])
})

test('reassembles OSC 7502 sequences split arbitrarily across PTY chunks', () => {
  const events = []
  const feed = createSessionIdentityReader((event) => events.push(event))

  const seq = '\x1b]7502;tool=agy:session=12345678-1234-4123-8123-123456789abc\x1b\\'
  for (const ch of seq) feed(ch)

  assert.deepEqual(events, [
    { type: 'set', tool: SessionTool.Antigravity, sessionId: '12345678-1234-4123-8123-123456789abc' }
  ])
})

test('rejects unknown tools, unsafe session ids, arbitrary commands, and oversized payloads', () => {
  const events = []
  const feed = createSessionIdentityReader((event) => events.push(event))

  // Unknown tool / arbitrary shell command attempts (including targeted clear)
  feed('\x1b]7502;tool=pwsh:session=12345678-1234-4123-8123-123456789abc\x07')
  feed('\x1b]7502;tool=unknown:clear\x07')
  feed('\x1b]7502;tool=agy:cmd=calc.exe\x07')
  feed('\x1b]7502;tool=agy:session=12345678;whoami\x07')
  feed('\x1b]7502;tool=agy:session=--dangerously-skip-permissions\x07')
  feed('\x1b]7502;tool=agy:session=short\x07')
  // Unrelated OSC codes ignored
  feed('\x1b]7501;state=working\x1b\\')
  feed('\x1b]2;window title\x07')
  // Oversized unterminated sequence dropped cleanly; next valid sequence still parsed
  feed(`\x1b]7502;tool=agy:session=${'a'.repeat(700)}\x07`)
  feed('\x1b]7502;tool=codex:session=sess-valid-1234\x07')

  assert.deepEqual(events, [
    { type: 'set', tool: SessionTool.Codex, sessionId: 'sess-valid-1234' }
  ])
})
