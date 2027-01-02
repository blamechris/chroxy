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

const queuedIds = (events) => events.filter((e) => e[0] === 'queued').map((e) => e[2])

/** A ready session with A running and B waiting; `s._clearMessageState()` is A's result: it shifts B. */
async function windowOpen(t, extraQueued = []) {
  const ctx = make(t)
  ctx.s.start()
  await ctx.s.sendMessage('A', undefined, { clientMessageId: 'a' })
  await ctx.s.sendMessage('B', undefined, { clientMessageId: 'b' })
  for (const [p, id, o] of extraQueued) await ctx.s.sendMessage(p, undefined, { clientMessageId: id, ...o })
  ctx.writes.length = 0
  return ctx
}
const settle = async () => { await tick(); await tick(); await tick() }
// One result per turn: the child ends the running turn, which drains the next one.
async function turnEnds(ctx) { ctx.clearTimers(); ctx.s._clearMessageState(); await settle() }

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
    const c = s.sendMessage('C', undefined, { clientMessageId: 'c' })
    const e = s.sendMessage('E', undefined, { clientMessageId: 'e' })
    await Promise.all([c, e])
    assert.deepEqual(writes, [], 'nothing is written before the in-flight item')
    await settle()
    assert.deepEqual(writes, ['B'], 'B goes first, alone')
    assert.deepEqual(s._outgoingQueue.map((i) => i.prompt), ['C', 'E'])
    assert.equal(countFor(events, 'queued', 'b'), 1, 'B is never re-queued')
    assert.equal(countFor(events, 'queued', 'c'), 1)
    assert.equal(countFor(events, 'queued', 'e'), 1)
    assert.deepEqual(events.filter((x) => x[2] === 'b' && x[0] === 'dequeued'), [['dequeued', 'flush', 'b']])
    await turnEnds({ s, clearTimers }); await turnEnds({ s, clearTimers })
    assert.deepEqual(writes, ['B', 'C', 'E'])
  })

  it('post-result flush: C and E right after the result that shifts B give B, C, E', async (t) => {
    const ctx = await windowOpen(t)
    const { s, writes, events } = ctx
    s._clearMessageState()
    assert.equal(s.hasDequeueInFlight, true)
    await Promise.all([s.sendMessage('C', undefined, { clientMessageId: 'c' }), s.sendMessage('E', undefined, { clientMessageId: 'e' })])
    assert.deepEqual(writes, [])
    await settle()
    assert.deepEqual(writes, ['B'])
    assert.equal(countFor(events, 'queued', 'b'), 1, 'B is not re-queued')
    assert.deepEqual(queuedIds(events).filter((id) => id === 'c' || id === 'e'), ['c', 'e'], 'one queued event each')
    await turnEnds(ctx); await turnEnds(ctx)
    assert.deepEqual(writes, ['B', 'C', 'E'])
  })

  it('D typed during B\'s turn runs after C: B, C, D', async (t) => {
    const ctx = await windowOpen(t)
    const { s, writes } = ctx
    s._clearMessageState()
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    await settle()
    assert.deepEqual(writes, ['B'])
    await s.sendMessage('D', undefined, { clientMessageId: 'd' })
    await turnEnds(ctx); await turnEnds(ctx)
    assert.deepEqual(writes, ['B', 'C', 'D'])
  })

  it('window input is in the snapshot and the follow-up list, and cancelQueuedMessage finds it', async (t) => {
    const { s } = await windowOpen(t)
    s._clearMessageState()
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    await s.sendMessage('E', undefined, { clientMessageId: 'e' })
    assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, ['b', 'c', 'e'], 'B is still listed until its send begins (#10063)')
    assert.deepEqual(s.getQueuedFollowUps().map((f) => f.id).filter((id) => id !== 'b'), ['c', 'e'])
    assert.equal(s.getQueuedFollowUps().find((f) => f.id === 'c').text, 'C')
    assert.equal(s.cancelQueuedMessage('c'), true)
    assert.deepEqual(s._outgoingQueue.map((i) => i.prompt), ['E'])
    assert.equal(s.getOutgoingQueueSnapshot().recentlyDequeued.at(-1).reason, 'cancelled')
  })

  it('a Stop in the window cancels the window input', async (t) => {
    const { s, writes, events } = await windowOpen(t)
    s._clearMessageState()
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    s.interrupt()
    assert.equal(s._outgoingQueue.length, 0)
    assert.ok(events.some((e) => e[0] === 'dequeued' && e[2] === 'c' && e[1] !== 'flush'), 'C is reported cancelled')
    await settle()
    assert.equal(writes.includes('C'), false, 'C is never written')
  })

  it('admitAtFlush is evaluated at flush for window input: a refusal drops it, the next goes on', async (t) => {
    const ctx = await windowOpen(t)
    const { s, writes } = ctx
    s._clearMessageState()
    await s.sendMessage('C', undefined, { clientMessageId: 'c', admitAtFlush: () => false })
    await s.sendMessage('D', undefined, { clientMessageId: 'd' })
    await settle()
    assert.deepEqual(writes, ['B'])
    await turnEnds(ctx)
    await settle()
    assert.deepEqual(writes, ['B', 'D'], 'C was refused at its flush')
  })

  it('the outgoing cap applies: ten window inputs are accepted, the eleventh is rejected', async (t) => {
    const { s } = await windowOpen(t)
    s._clearMessageState()
    const statuses = []
    for (let i = 0; i < 11; i++) await s.sendMessage(`W${i}`, undefined, { clientMessageId: `w${i}`, onInputAdmission: (a) => statuses.push(a.status) })
    assert.equal(statuses.filter((x) => x === 'queued').length, 10)
    assert.deepEqual(statuses.slice(-1), ['rejected'])
    assert.equal(s._outgoingQueue.length, 10)
  })

  it('a send from a synchronous message_dequeued listener does not overtake the item', async (t) => {
    const ctx = await windowOpen(t)
    const { s, writes } = ctx
    let sent = false
    s.on('message_dequeued', (e) => { if (e.clientMessageId === 'b' && !sent) { sent = true; s.sendMessage('X', undefined, { clientMessageId: 'x' }) } })
    s._clearMessageState()
    await settle()
    assert.deepEqual(writes, ['B'])
    assert.deepEqual(s._outgoingQueue.map((i) => i.prompt), ['X'])
    assert.equal(s.hasDequeueInFlight, false)
    await turnEnds(ctx)
    assert.deepEqual(writes, ['B', 'X'])
  })

  it('the counter returns to zero on every exit: sent, refused, destroyed, a throwing send', async (t) => {
    // sent
    let ctx = await windowOpen(t); ctx.s._clearMessageState(); await settle()
    assert.equal(ctx.s.hasDequeueInFlight, false)
    // refused
    ctx = await windowOpen(t); ctx.s._outgoingQueue[0].sendOptions.admitAtFlush = () => false
    ctx.s._clearMessageState(); await settle()
    assert.equal(ctx.s.hasDequeueInFlight, false)
    // a throwing listener on the dequeue event: run the deferred send by hand to observe the throw
    ctx = await windowOpen(t)
    ctx.s.on('message_dequeued', () => { throw new Error('listener boom') })
    const deferred = []
    const real = process.nextTick
    process.nextTick = (fn, ...args) => { deferred.push(() => fn(...args)) }
    try { ctx.s._clearMessageState() } finally { process.nextTick = real }
    assert.equal(ctx.s.hasDequeueInFlight, true)
    for (const run of deferred) { try { await run() } catch (err) { assert.match(err.message, /listener boom/) } }
    assert.equal(ctx.s.hasDequeueInFlight, false)
    // destroyed
    ctx = await windowOpen(t); ctx.s._clearMessageState(); ctx.s._destroying = true; await settle()
    assert.equal(ctx.s.hasDequeueInFlight, false)
  })

  it('the child gone at B\'s tick (a mid-turn model switch): B goes to the front, is queued once more, and is delivered first', async (t) => {
    const ctx = await windowOpen(t)
    const { s, execs, writes, events } = ctx
    s._clearMessageState() // B shifted, send deferred
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    s._killAndRespawn('model_change') // the child is going away before the tick
    await settle()
    assert.deepEqual(s._outgoingQueue.map((i) => i.prompt), ['B', 'C'], 'B ahead of C')
    assert.deepEqual(s.getQueuedFollowUps().map((f) => f.id), ['b', 'c'])
    assert.equal(countFor(events, 'queued', 'b'), 2, 'queued, dequeued, queued again: one extra message_queued')
    assert.equal(writes.length, 0)
    execs[0].emit('close', 0)
    await settle()
    s.clearTimers?.()
    for (let i = 0; i < 6 && !writes.includes('B'); i++) await settle()
    assert.equal(writes[0], 'B', 'the respawn delivers B before C')
    assert.equal(writes.includes('C'), false, 'one turn at a time')
  })

  it('eventual delivery: a restart whose warmup finished before B was re-inserted still sends B', async (t) => {
    const ctx = await windowOpen(t)
    const { s, writes } = ctx
    s._clearMessageState()
    // The child is retired by a Stop-style latch just before B's tick; revival is synchronous.
    s._stoppedByUser = true; s._processReady = false; s._child = null
    await settle()
    for (let i = 0; i < 4 && !writes.includes('B'); i++) await settle()
    assert.equal(writes[0], 'B')
    assert.equal(s._outgoingQueue.length, 0)
    assert.equal(s.hasDequeueInFlight, false)
  })

  it('the drain does not spin: P1, P2 and B2 queued, the write throwing', async (t) => {
    const ctx = await windowOpen(t)
    const { s, execs } = ctx
    s._clearMessageState()
    await settle()
    // B is running. Now the guard: three items wait (#10103: startup input in the same queue),
    // B's turn failed, a warmup drain runs and every write throws.
    for (const [p, id] of [['P1', 'p1'], ['P2', 'p2'], ['B2', 'b2']]) s.enqueueOutgoingMessage({ prompt: p, attachments: undefined, sendOptions: { clientMessageId: id } })
    s._isBusy = false; s._processReady = true
    execs[execs.length - 1].stdin.write = () => { throw new Error('EPIPE') }
    let calls = 0
    const orig = s.sendMessage.bind(s)
    s.sendMessage = (...a) => { if (++calls > 50) throw new Error('drain spin'); return orig(...a) }
    s._drainQueueOnReady()
    for (let i = 0; i < 4; i++) await settle()
    assert.ok(calls <= 10, `bounded sends, saw ${calls}`)
    assert.equal(s.hasDequeueInFlight, false)
    assert.equal(s._outgoingQueue.length, 0, 'each item was tried once')
  })

  it('message_dequeued carries the queue length at emit time: window input is still counted (the client keeps it)', async (t) => {
    const ctx = await windowOpen(t)
    const { s } = ctx
    const wire = []
    s.on('message_queued', (e) => wire.push({ type: 'message_queued', clientMessageId: e.clientMessageId, text: e.text, queueLength: e.queueLength }))
    s.on('message_dequeued', (e) => wire.push({ type: 'message_dequeued', clientMessageId: e.clientMessageId, queueLength: e.queueLength, reason: e.reason }))
    s._clearMessageState()
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    await settle()
    // The same sequence is replayed through the production store-core handlers in
    // packages/store-core/src/handlers/outgoing-queue-window-order.test.ts.
    assert.deepEqual(wire, [
      { type: 'message_queued', clientMessageId: 'c', text: 'C', queueLength: 2 },
      { type: 'message_dequeued', clientMessageId: 'b', queueLength: 1, reason: 'flush' },
    ])
    assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, ['c'])
  })

  it('a refusal at flush also reports the length at emit time', async (t) => {
    const ctx = await windowOpen(t)
    const { s } = ctx
    s._outgoingQueue[0].sendOptions.admitAtFlush = () => false
    const lens = []
    s.on('message_dequeued', (e) => lens.push([e.clientMessageId, e.reason, e.queueLength]))
    s._clearMessageState()
    await s.sendMessage('C', undefined, { clientMessageId: 'c' })
    await settle()
    assert.deepEqual(lens[0], ['b', 'cancelled', 1])
  })

  for (const verdict of [true, false]) {
    it(`an admitAtFlush callback that sends C synchronously and returns ${verdict}: the dequeue count includes C`, async (t) => {
      const ctx = await windowOpen(t)
      const { s } = ctx
      let sentC = false
      s._outgoingQueue[0].sendOptions.admitAtFlush = () => {
        if (!sentC) { sentC = true; s.sendMessage('C', undefined, { clientMessageId: 'c' }) }
        return verdict
      }
      const wire = []
      s.on('message_queued', (e) => wire.push(['queued', e.clientMessageId, e.queueLength]))
      s.on('message_dequeued', (e) => wire.push(['dequeued', e.clientMessageId, e.reason, e.queueLength]))
      s._clearMessageState()
      await settle()
      // Replayed through the production store-core handlers in outgoing-queue-window-order.test.ts.
      assert.deepEqual(wire.slice(0, 2), [
        ['queued', 'c', 2],
        verdict ? ['dequeued', 'b', 'flush', 1] : ['dequeued', 'b', 'cancelled', 1],
      ])
    })
  }

  it('a send nested in the re-queue of B (a message_queued listener) goes after B, is admitted, and starts no second restart', async (t) => {
    const ctx = await windowOpen(t)
    const { s, execs, writes } = ctx
    s._clearMessageState()
    s._stoppedByUser = true; s._processReady = false; s._child = null
    const admissions = []
    let fired = false
    s.on('message_queued', (e) => {
      if (e.clientMessageId === 'b' && !fired) { fired = true; s.sendMessage('X', undefined, { clientMessageId: 'x', onInputAdmission: (a) => admissions.push(a.status) }) }
    })
    const before = execs.length
    await settle()
    for (let i = 0; i < 4 && !writes.includes('B'); i++) await settle()
    assert.equal(writes[0], 'B', 'B first')
    assert.equal(execs.length - before, 1, 'one restart')
    assert.ok(admissions.length >= 1 && admissions.every((x) => x === 'queued' || x === 'accepted'), `X was admitted: ${admissions}`)
    await turnEnds(ctx)
    assert.deepEqual(writes, ['B', 'X'])
  })

  it('a destroy mid-flight sends nothing', async (t) => {
    const { s, writes } = await windowOpen(t)
    s._clearMessageState()
    await s.sendMessage('C')
    s._destroying = true
    await settle()
    assert.deepEqual(writes, [])
    assert.equal(s.hasDequeueInFlight, false)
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
