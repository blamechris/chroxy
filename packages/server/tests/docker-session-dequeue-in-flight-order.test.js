import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { DockerSession } from '../src/docker-session.js'
import { SdkSession } from '../src/sdk-session.js'

/**
 * #10098: input that arrives in the tick between `dequeueNextOutgoing()` shifting an item and
 * that item's deferred send must wait behind it, in arrival order, and must not make the item
 * re-queue (a second `message_queued`). Production CliSession wiring via DockerSession with a
 * fake exec child.
 */

function fakeExec() {
  const c = new EventEmitter()
  c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough()
  c.pid = undefined; c.kill = () => {}
  return c
}
const cwd = mkdtempSync(join(tmpdir(), 'chroxy-dequeue-inflight-'))
after(() => rmSync(cwd, { recursive: true, force: true }))
const tick = () => new Promise((r) => setImmediate(r))
const TIMERS = ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']
const text = (c) => (typeof c === 'string' ? c : c.map((b) => b.text).join(''))

function make(t) {
  const s = new DockerSession({ cwd })
  t.after(() => {
    for (const k of TIMERS) { if (s[k]) { clearTimeout(s[k]); s[k] = null } }
    s._destroying = true
  })
  s._containerId = 'abcdef0123456789'
  s.on('error', () => {})
  const execs = []
  const writes = []
  s._spawnDocker = () => {
    const c = fakeExec()
    c.stdin.on('data', (d) => writes.push(text(JSON.parse(String(d)).message.content)))
    execs.push(c)
    return c
  }
  const events = []
  s.on('message_dequeued', (e) => events.push(['dequeued', e.reason, e.clientMessageId]))
  s.on('message_queued', (e) => events.push(['queued', e.queueLength, e.clientMessageId]))
  const clearTimers = () => { for (const k of TIMERS) { if (s[k]) { clearTimeout(s[k]); s[k] = null } } }
  return { s, execs, writes, events, clearTimers }
}

const countFor = (events, kind, id) => events.filter((e) => e[0] === kind && e[2] === id).length

describe('CliSession: input during an in-flight dequeue waits behind it (#10098)', () => {
  it('revival: C and E back to back while B is shifted give B, C, E; B is queued once', async (t) => {
    const { s, execs, writes, events, clearTimers } = make(t)
    s.start()
    await s.sendMessage('A', undefined, { clientMessageId: 'a' })
    s.interrupt()
    await s.sendMessage('B', undefined, { clientMessageId: 'b' })
    execs[0].emit('close', 0)
    assert.equal(s._stoppedByUser, true)
    clearTimers()
    writes.length = 0
    // Same tick, no await between: two frames of one data callback.
    const c = s.sendMessage('C', undefined, { clientMessageId: 'c' })
    const e = s.sendMessage('E', undefined, { clientMessageId: 'e' })
    await Promise.all([c, e])
    assert.deepEqual(writes, [], 'nothing is written before the in-flight item')
    await tick(); await tick()
    assert.deepEqual(writes, ['B'], 'B goes first, alone')
    assert.deepEqual(s._pendingQueue.map((i) => i.prompt), ['C', 'E'])
    assert.equal(countFor(events, 'queued', 'b'), 1, 'B is never re-queued')
    assert.deepEqual(events.filter((x) => x[2] === 'b' && x[0] === 'dequeued'), [['dequeued', 'flush', 'b']])
    s._clearMessageState(); await tick(); await tick()
    clearTimers()
    s._clearMessageState(); await tick(); await tick()
    assert.deepEqual(writes, ['B', 'C', 'E'])
  })

  it('post-result flush: C and E right after the result that shifts B give B, C, E', async (t) => {
    const { s, writes, events, clearTimers } = make(t)
    s.start()
    await s.sendMessage('A', undefined, { clientMessageId: 'a' })
    await s.sendMessage('B', undefined, { clientMessageId: 'b' })
    assert.equal(s._outgoingQueue.length, 1)
    writes.length = 0
    s._clearMessageState() // the result: shifts B, defers its send
    assert.equal(s.hasDequeueInFlight, true)
    const c = s.sendMessage('C', undefined, { clientMessageId: 'c' })
    const e = s.sendMessage('E', undefined, { clientMessageId: 'e' })
    await Promise.all([c, e])
    assert.deepEqual(writes, [])
    await tick(); await tick()
    assert.deepEqual(writes, ['B'])
    assert.equal(countFor(events, 'queued', 'b'), 1)
    assert.equal(countFor(events, 'queued', 'c'), 0, 'parked input is not mirrored as a second queued event')
    clearTimers()
    s._clearMessageState(); await tick(); await tick()
    clearTimers()
    s._clearMessageState(); await tick(); await tick()
    assert.deepEqual(writes, ['B', 'C', 'E'])
  })

  it('the startup-queue cap still applies to input parked behind the in-flight item', async (t) => {
    const { s } = make(t)
    s.start()
    await s.sendMessage('A'); await s.sendMessage('B')
    s._clearMessageState()
    const admissions = []
    for (const p of ['C', 'D', 'E', 'F']) await s.sendMessage(p, undefined, { onInputAdmission: (a) => admissions.push([p, a.status]) })
    assert.deepEqual(admissions, [['C', 'queued'], ['D', 'queued'], ['E', 'queued'], ['F', 'rejected']])
  })

  it('the in-flight item is not lost when the child is gone at its tick: it goes ahead of parked input', async (t) => {
    const { s, execs, writes, clearTimers } = make(t)
    s.start()
    await s.sendMessage('A'); await s.sendMessage('B')
    s._clearMessageState()
    await s.sendMessage('C')
    assert.deepEqual(s._pendingQueue.map((i) => i.prompt), ['C'])
    execs[0].emit('close', 1) // crash between the shift and the tick
    s._processReady = false
    s._isBusy = false
    await tick(); await tick()
    assert.deepEqual(s._pendingQueue.map((i) => i.prompt), ['B', 'C'], 'B first, not behind C')
    assert.deepEqual(writes.filter((w) => w === 'B' || w === 'C'), [])
    clearTimers()
  })

  it('a destroy mid-flight sends nothing and leaves the counter balanced', async (t) => {
    const { s, writes } = make(t)
    s.start()
    await s.sendMessage('A'); await s.sendMessage('B')
    s._clearMessageState()
    await s.sendMessage('C')
    const before = writes.length
    s._destroying = true
    await tick(); await tick()
    assert.equal(writes.length, before)
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('a refused in-flight dispatch falls through to the parked input', async (t) => {
    const { s, writes, clearTimers } = make(t)
    s.start()
    await s.sendMessage('A')
    await s.sendMessage('B', undefined, { admitAtFlush: () => false })
    s._clearMessageState()
    await s.sendMessage('C')
    writes.length = 0
    await tick(); await tick(); await tick()
    assert.deepEqual(writes, ['C'], 'B was refused at flush; C is not stranded')
    assert.equal(s.hasDequeueInFlight, false)
    clearTimers()
  })
})

describe('SdkSession: input during an in-flight dequeue queues behind it (#10098)', () => {
  it('a send in the shift-to-tick window queues instead of starting a turn ahead of the item', async (t) => {
    const s = new SdkSession({ cwd })
    t.after(() => { s._destroying = true })
    s.on('error', () => {})
    const events = []
    s.on('message_queued', (e) => events.push(e.clientMessageId))
    s.enqueueOutgoingMessage({ prompt: 'B', sendOptions: { clientMessageId: 'b' } })
    s.dequeueNextOutgoing()
    assert.equal(s.hasDequeueInFlight, true)
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    assert.equal(s._isBusy, false, 'no turn started ahead of B')
    assert.deepEqual(s._outgoingQueue.map((i) => i.prompt), ['C'])
    assert.deepEqual(events, ['b', 'c'])
    s._destroying = true
    await tick()
    assert.equal(s.hasDequeueInFlight, false)
  })
})
