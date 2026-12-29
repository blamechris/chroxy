import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { DockerSession } from '../src/docker-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { createAcpSessionClass } from '../src/acp-session.js'

/**
 * #10104: a Stop that lands after `dequeueNextOutgoing()` shifted an item (B) and before
 * that item's deferred dispatch cancels B with the rest of the queue: B gets the same
 * `message_dequeued{interrupted}` the queued items get, and nothing is written. A Stop after
 * B's dispatch behaves as before (B was sent; only what is still queued is cancelled).
 */

function fakeExec() {
  const c = new EventEmitter()
  c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough()
  c.pid = undefined; c.kill = () => {}
  return c
}
const cwd = mkdtempSync(join(tmpdir(), 'chroxy-stop-dequeue-window-'))
after(() => rmSync(cwd, { recursive: true, force: true }))
const tick = () => new Promise((r) => setImmediate(r))
const settle = async () => { await tick(); await tick(); await tick() }
const TIMERS = ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']
const text = (c) => (typeof c === 'string' ? c : c.map((b) => b.text).join(''))

/** CliSession production wiring (DockerSession with a fake exec child); stdin writes are recorded. */
function make(t) {
  const s = new DockerSession({ cwd })
  const clearTimers = () => { for (const k of TIMERS) { if (s[k]) { clearTimeout(s[k]); s[k] = null } } }
  t.after(() => { clearTimers(); s._destroying = true })
  s._containerId = 'abcdef0123456789'
  s.on('error', () => {})
  const writes = []
  s._spawnDocker = () => {
    const c = fakeExec()
    c.stdin.on('data', (d) => writes.push(text(JSON.parse(String(d)).message.content)))
    return c
  }
  const events = []
  s.on('message_dequeued', (e) => events.push(['dequeued', e.clientMessageId, e.reason, e.queueLength]))
  s.on('message_queued', (e) => events.push(['queued', e.clientMessageId, e.queueLength]))
  return { s, writes, events, clearTimers }
}

/** A ready session with A running and B, C waiting. `s._clearMessageState()` is A's result: it shifts B. */
async function windowOpen(t, { b = { clientMessageId: 'b' }, rest = [['C', 'c']] } = {}) {
  const ctx = make(t)
  ctx.s.start()
  await ctx.s.sendMessage('A', undefined, { clientMessageId: 'a' })
  await ctx.s.sendMessage('B', undefined, b)
  for (const [p, id] of rest) await ctx.s.sendMessage(p, undefined, { clientMessageId: id })
  ctx.writes.length = 0
  ctx.events.length = 0
  ctx.clearTimers()
  return ctx
}

const dequeuesOf = (events, id) => events.filter((e) => e[0] === 'dequeued' && e[1] === id).map((e) => e[2])

describe('CliSession: a Stop inside the dequeue window cancels the shifted item (#10104)', () => {
  it('the issue order: B shifted, Stop before its tick: nothing is written, B and C are both interrupted', async (t) => {
    const { s, writes, events } = await windowOpen(t)
    s._clearMessageState() // A's result: B is shifted, its dispatch deferred
    assert.equal(s.hasDequeueInFlight, true)
    s.interrupt()
    await settle()
    assert.deepEqual(writes, [], 'neither B nor C is written')
    assert.deepEqual(dequeuesOf(events, 'b'), ['interrupted'], 'B is announced interrupted, never flushed')
    assert.deepEqual(dequeuesOf(events, 'c'), ['interrupted'])
    assert.equal(s.hasDequeueInFlight, false, 'the in-flight counter is released')
    assert.equal(s._outgoingQueue.length, 0)
    const snap = s.getOutgoingQueueSnapshot()
    assert.deepEqual(snap.queuedClientMessageIds, [])
    assert.deepEqual(snap.recentlyDequeued.slice(-2), [
      { clientMessageId: 'c', reason: 'interrupted', origin: 'user' },
      { clientMessageId: 'b', reason: 'interrupted', origin: 'user' },
    ])
    assert.deepEqual(s.getQueuedFollowUps(), [])
  })

  it('wire frames: C\'s count still includes B, and B\'s own frame ends at 0 (the client never trims B early)', async (t) => {
    const { s, events } = await windowOpen(t)
    s._clearMessageState()
    s.interrupt()
    // Between the Stop and B's tick, B is still listed (#10063) and C is gone.
    assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, ['b'])
    assert.deepEqual(s.getQueuedFollowUps(), [{ id: 'b', text: 'B' }])
    await settle()
    // Replayed through the production store-core handlers in
    // packages/store-core/src/handlers/outgoing-queue-window-order.test.ts.
    assert.deepEqual(events, [
      ['dequeued', 'c', 'interrupted', 1],
      ['dequeued', 'b', 'interrupted', 0],
    ])
  })

  it('B alone in the queue: a Stop before its tick still cancels it', async (t) => {
    const { s, writes, events } = await windowOpen(t, { rest: [] })
    s._clearMessageState()
    s.interrupt()
    await settle()
    assert.deepEqual(writes, [])
    assert.deepEqual(events, [['dequeued', 'b', 'interrupted', 0]])
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('an input without clientMessageId is cancelled with its assigned id and no write', async (t) => {
    const { s, writes, events } = await windowOpen(t, { b: {}, rest: [] })
    const id = s.getOutgoingQueueSnapshot().queuedClientMessageIds[0]
    assert.ok(/^srv-[a-f0-9]{32}$/.test(id))
    s._clearMessageState()
    s.interrupt()
    await settle()
    assert.deepEqual(writes, [])
    assert.deepEqual(events, [['dequeued', id, 'interrupted', 0]])
  })

  it('control: a Stop after B\'s dispatch behaves as before: B was flushed and written, only C is cancelled', async (t) => {
    const { s, writes, events } = await windowOpen(t)
    s._clearMessageState()
    await settle()
    assert.deepEqual(writes, ['B'])
    s.interrupt()
    await settle()
    assert.deepEqual(writes, ['B'])
    assert.deepEqual(dequeuesOf(events, 'b'), ['flush'], 'B is not reported interrupted after it was sent')
    assert.deepEqual(dequeuesOf(events, 'c'), ['interrupted'])
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('input typed after the Stop (it waits behind B) is sent once B is cancelled, so it is not stranded', async (t) => {
    const { s, writes, events } = await windowOpen(t)
    s._clearMessageState()
    s.interrupt()
    await s.sendMessage('D', undefined, { clientMessageId: 'd' })
    assert.deepEqual(writes, [], 'D waits behind the in-flight B')
    // #10108: D's queued frame counts B, still in flight, like the clear frames do.
    assert.deepEqual(events.filter((e) => e[0] === 'queued' && e[1] === 'd'), [['queued', 'd', 2]])
    await settle()
    assert.deepEqual(writes, ['D'], 'B is not sent; D is')
    assert.deepEqual(dequeuesOf(events, 'b'), ['interrupted'])
    assert.deepEqual(dequeuesOf(events, 'd'), ['flush'])
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('a Stop pressed from inside B\'s admitAtFlush check cancels B with no rejection ack', async (t) => {
    const { s, writes, events } = await windowOpen(t, { rest: [] })
    const acks = []
    const item = s._outgoingQueue[0]
    item.sendOptions.onInputAdmission = (a) => acks.push(a.status)
    item.sendOptions.admitAtFlush = () => { s.interrupt(); return false }
    s._clearMessageState()
    await settle()
    assert.deepEqual(writes, [])
    assert.deepEqual(events, [['dequeued', 'b', 'interrupted', 0]], 'interrupted, not a refusal')
    assert.deepEqual(acks, [], 'no rejection ack follows a Stop cancellation')
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('a Stop from a listener of B\'s own flush event does not take back the flush: B is still sent', async (t) => {
    const { s, writes, events } = await windowOpen(t)
    let pressed = false
    s.on('message_dequeued', (e) => { if (e.clientMessageId === 'b' && e.reason === 'flush' && !pressed) { pressed = true; s.interrupt() } })
    s._clearMessageState()
    await settle()
    assert.deepEqual(writes, ['B'])
    assert.deepEqual(dequeuesOf(events, 'b'), ['flush'])
    assert.deepEqual(dequeuesOf(events, 'c'), ['interrupted'])
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('a Stop does not cancel an item shifted after it: that item is flushed and written', async (t) => {
    const { s, writes, events } = await windowOpen(t, { rest: [] })
    s.interrupt() // nothing shifted yet: B is cleared from the queue
    s.enqueueOutgoingMessage({ prompt: 'E', sendOptions: { clientMessageId: 'e' } })
    s._clearMessageState() // the stopped turn's result: E is shifted after the Stop
    await settle()
    assert.deepEqual(writes, ['E'])
    assert.deepEqual(dequeuesOf(events, 'b'), ['interrupted'])
    assert.deepEqual(dequeuesOf(events, 'e'), ['flush'])
  })
})

/** Other queueing providers: the shared dispatch with their real `interrupt()`, the send recorded. */
function rosterSession(name) {
  if (name === 'SdkSession') return new SdkSession({ cwd })
  if (name === 'CodexAppServerSession') return new CodexAppServerSession({ cwd })
  const Acp = createAcpSessionClass({ id: 'stop-window-acp', command: process.execPath, args: [], env: {} })
  return new Acp({ cwd })
}

for (const name of ['SdkSession', 'CodexAppServerSession', 'AcpSession']) {
  describe(`${name}: a Stop inside the dequeue window cancels the shifted item (#10104)`, () => {
    function setup(t) {
      const s = rosterSession(name)
      t.after(() => { s._destroying = true })
      s.on('error', () => {})
      const sent = []
      s.sendMessage = (p) => { sent.push(p) }
      const events = []
      s.on('message_dequeued', (e) => events.push([e.clientMessageId, e.reason, e.queueLength]))
      s.enqueueOutgoingMessage({ prompt: 'B', sendOptions: { clientMessageId: 'b' } })
      s.enqueueOutgoingMessage({ prompt: 'C', sendOptions: { clientMessageId: 'c' } })
      return { s, sent, events }
    }

    it('shift B, Stop before its tick: no send, B and C interrupted, counter released', async (t) => {
      const { s, sent, events } = setup(t)
      s.dequeueNextOutgoing()
      await s.interrupt()
      await settle()
      assert.deepEqual(sent, [])
      assert.deepEqual(events, [['c', 'interrupted', 1], ['b', 'interrupted', 0]])
      assert.equal(s.hasDequeueInFlight, false)
    })

    it('control: a Stop after B\'s dispatch: B was sent and flushed, C is interrupted', async (t) => {
      const { s, sent, events } = setup(t)
      s.dequeueNextOutgoing()
      await settle()
      assert.deepEqual(sent, ['B'])
      await s.interrupt()
      await settle()
      assert.deepEqual(sent, ['B'])
      assert.deepEqual(events, [['b', 'flush', 1], ['c', 'interrupted', 0]])
      assert.equal(s.hasDequeueInFlight, false)
    })
  })
}

describe('queue lengths count the item shifted and in flight (#10108)', () => {
  it('cancelling C while B is shifted reports 1 (B), so a second client does not trim B early', async (t) => {
    const { s, events } = await windowOpen(t)
    s._clearMessageState() // shifts B
    assert.equal(s.cancelQueuedMessage('c'), true)
    assert.deepEqual(events, [['dequeued', 'c', 'cancelled', 1]])
    await settle()
  })

  it('a result emitted while B is in flight is stamped with the count including B', async (t) => {
    const { s } = await windowOpen(t)
    const stamps = []
    s.on('result', (r) => stamps.push(r.queueLength))
    s._clearMessageState() // shifts B; C stays queued
    s.emit('result', { interrupted: true })
    assert.deepEqual(stamps, [2])
    await settle()
  })

  it('a re-queued B reports itself, C and any other item in flight', async (t) => {
    const { s, events } = await windowOpen(t, { rest: [['C', 'c']] })
    s._dequeuesInFlight = 1 // another item shifted and in flight
    events.length = 0
    s._requeueDequeuedFirst({ prompt: 'X', sendOptions: { clientMessageId: 'x' } })
    assert.deepEqual(events, [['queued', 'x', 4]])
    s._dequeuesInFlight = 0
  })
})

describe('overlapping dequeues: remaining counts include every other shifted item (#10110)', () => {
  /** B and C are both shifted before either tick; D is still queued. sendMessage is recorded, not run. */
  function overlap(t, { bOptions = {} } = {}) {
    const { s, events } = make(t)
    const sent = []
    s.sendMessage = (p) => { sent.push(p) }
    s.enqueueOutgoingMessage({ prompt: 'B', sendOptions: { clientMessageId: 'b', ...bOptions } })
    s.enqueueOutgoingMessage({ prompt: 'C', sendOptions: { clientMessageId: 'c' } })
    s.enqueueOutgoingMessage({ prompt: 'D', sendOptions: { clientMessageId: 'd' } })
    events.length = 0
    s.dequeueNextOutgoing()
    s.dequeueNextOutgoing()
    assert.equal(s._dequeuesInFlight, 2)
    assert.equal(s._outgoingQueue.length, 1)
    return { s, sent, events }
  }
  const framesFor = (events, id) => events.filter((e) => e[0] === 'dequeued' && e[1] === id).map((e) => [e[2], e[3]])

  it('flush: B\'s frame carries 2 (C in flight, D queued), then C\'s carries 1', async (t) => {
    const { s, sent, events } = overlap(t)
    await settle()
    assert.deepEqual(sent, ['B', 'C'])
    assert.deepEqual(framesFor(events, 'b'), [['flush', 2]])
    assert.deepEqual(framesFor(events, 'c'), [['flush', 1]])
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('refusal: admitAtFlush refuses B, whose frame carries 2', async (t) => {
    const { s, events } = overlap(t, { bOptions: { admitAtFlush: () => false } })
    await settle()
    assert.deepEqual(framesFor(events, 'b'), [['cancelled', 2]])
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('Stop before dispatch: B carries 1 (C still shifted), C carries 0; D was cancelled by the Stop', async (t) => {
    const { s, sent, events } = overlap(t)
    s.interrupt()
    await settle()
    assert.deepEqual(sent, [])
    assert.deepEqual(framesFor(events, 'd'), [['interrupted', 2]])
    assert.deepEqual(framesFor(events, 'b'), [['interrupted', 1]])
    assert.deepEqual(framesFor(events, 'c'), [['interrupted', 0]])
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('Stop during B\'s admission: B carries 1 (C still shifted), C carries 0', async (t) => {
    let s2
    const ctx = overlap(t, { bOptions: { admitAtFlush: () => { s2.interrupt(); return false } } })
    s2 = ctx.s
    await settle()
    assert.deepEqual(ctx.sent, [])
    assert.deepEqual(framesFor(ctx.events, 'b'), [['interrupted', 1]])
    assert.deepEqual(framesFor(ctx.events, 'c'), [['interrupted', 0]])
    assert.equal(s2.hasDequeueInFlight, false)
  })
})
