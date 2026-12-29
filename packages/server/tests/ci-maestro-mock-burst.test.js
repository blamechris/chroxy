// #9925 — the Maestro mock's `--burst SxE` option: a connect burst of S sessions
// with E replayed entries each, for reproducing the phone's burst lag on a device.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

const root = resolve(import.meta.dirname, '../../..')
const mockServer = resolve(root, 'packages/app/.maestro/mock-server.mjs')

async function startMock(t, args) {
  const child = spawn(process.execPath, [mockServer, '--port', '0', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(async () => {
    if (child.exitCode === null) child.kill()
    if (child.exitCode === null) {
      try { await once(child, 'exit', { signal: AbortSignal.timeout(2000) }) } catch { child.kill('SIGKILL') }
    }
  })
  let logs = ''
  return new Promise((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new Error(`mock never reported a port\n${logs}`)), 10000)
    child.stdout.on('data', chunk => {
      logs += chunk
      const match = /listening on port (\d+)/.exec(logs)
      if (match) { clearTimeout(timer); resolvePort(Number(match[1])) }
    })
    child.stderr.on('data', chunk => { logs += chunk })
  })
}

async function login(t, port, until) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  t.after(() => ws.terminate())
  const frames = []
  ws.on('message', raw => frames.push(JSON.parse(raw.toString())))
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  ws.send(JSON.stringify({ type: 'auth', token: 'test-token-maestro' }))
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && !until(frames)) await delay(20)
  return frames
}

describe('Maestro mock --burst (#9925)', () => {
  it('replays E entries for each of S sessions, bracketed by replay start/end, in per-session order', { timeout: 20000 }, async t => {
    const port = await startMock(t, ['--burst', '3x120'])
    const frames = await login(t, port, f => f.filter(x => x.type === 'history_replay_end').length === 3)
    const list = frames.find(f => f.type === 'session_list' && f.sessions.length === 3)
    assert.deepEqual(list.sessions.map(s => s.sessionId), ['mock-sess-1', 'burst-2', 'burst-3'])
    for (const { sessionId } of list.sessions) {
      const mine = frames.filter(f => f.sessionId === sessionId)
      const kinds = mine.map(f => f.type)
      assert.equal(kinds.filter(k => k === 'history_replay_start').length, 1)
      assert.equal(kinds.filter(k => k === 'history_replay_end').length, 1)
      const entries = mine.filter(f => f.type === 'message' && f.historySeq)
      assert.deepEqual(entries.map(f => f.historySeq), Array.from({ length: 120 }, (_, i) => i + 1))
      assert.ok(kinds.indexOf('history_replay_start') < kinds.indexOf('message'))
      assert.equal(kinds.at(-1), 'history_replay_end')
    }
  })

  it('sends no burst without the option, or with a malformed one', { timeout: 20000 }, async t => {
    for (const args of [[], ['--burst', 'lots']]) {
      const port = await startMock(t, args)
      const frames = await login(t, port, f => f.some(x => x.type === 'permission_mode_changed'))
      assert.ok(!frames.some(f => f.type === 'history_replay_start'))
      assert.equal(frames.find(f => f.type === 'session_list').sessions.length, 1)
    }
  })
})
