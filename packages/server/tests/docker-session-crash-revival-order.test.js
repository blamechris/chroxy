import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { DockerSession } from '../src/docker-session.js'

/**
 * #10094: a revival whose warmup runs synchronously (existing container, no trust scan)
 * drains the OLDER outgoing send first. The input that triggered the revival must not
 * overtake it: its own ready-and-idle drain waits for that deferred dispatch.
 * Real `DockerSession.start()`; only `_spawnDocker` is replaced by mocked streams.
 */
function fakeExec() {
  const c = new EventEmitter()
  c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough()
  c.pid = undefined; c.kill = () => {}
  return c
}
const cwd = mkdtempSync(join(tmpdir(), 'chroxy-docker-revival-'))
after(() => rmSync(cwd, { recursive: true, force: true }))
const tick = () => new Promise((r) => setImmediate(r))

describe('DockerSession revival keeps FIFO order (#10094)', () => {
  it('B, D queued behind a stopped turn run before C, which revived the session; B is not re-queued', async (t) => {
    const s = new DockerSession({ cwd })
    // Registered up front so it also runs when an assertion throws: the armed 5 min
    // stream-stall and 2 h hard-cap timers would otherwise keep the process alive and
    // turn a regression into a runner-timeout hang (#10097).
    t.after(() => {
      for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']) {
        if (s[k]) { clearTimeout(s[k]); s[k] = null }
      }
      s._destroying = true
    })
    s._containerId = 'abcdef0123456789'
    s.on('error', () => {})
    const execs = []
    const writes = []
    s._spawnDocker = () => {
      const c = fakeExec()
      c.stdin.on('data', (d) => writes.push(JSON.parse(String(d)).message.content))
      execs.push(c)
      return c
    }
    const events = []
    s.on('message_dequeued', (e) => events.push(['dequeued', e.reason, e.clientMessageId]))
    s.on('message_queued', (e) => events.push(['queued', e.queueLength, e.clientMessageId]))
    s.start()
    assert.equal(s._processReady, true)
    await s.sendMessage('A', undefined, { clientMessageId: 'a' })
    s.interrupt()
    await s.sendMessage('B', undefined, { clientMessageId: 'b' })
    await s.sendMessage('D', undefined, { clientMessageId: 'd' })
    assert.equal(s._outgoingQueue.length, 2)
    execs[0].emit('close', 0)
    assert.equal(s._stoppedByUser, true)
    for (const k of ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']) {
      if (s[k]) { clearTimeout(s[k]); s[k] = null }
    }
    writes.length = 0
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    await tick(); await tick()
    const texts = writes.map((c) => (typeof c === 'string' ? c : JSON.stringify(c)))
    assert.equal(texts.length, 1, 'one turn at a time')
    assert.match(texts[0], /B/)
    // #10098: C arrived while B's send was in flight, so it queues behind D in arrival order.
    assert.deepEqual(s._outgoingQueue.map((i) => i.prompt), ['D', 'C'])
    assert.deepEqual(s._pendingQueue.map((i) => i.prompt), [])
    const forB = events.filter((e) => e[2] === 'b')
    assert.equal(forB.filter((e) => e[0] === 'queued').length, 1, 'B is queued once and never re-queued')
    assert.deepEqual(forB.filter((e) => e[0] === 'dequeued'), [['dequeued', 'flush', 'b']], 'B is flushed exactly once')
  })
})
