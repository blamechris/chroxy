import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { DockerSession } from '../src/docker-session.js'

/**
 * #10103: input that arrives while the child is not ready and input that arrives while a
 * turn runs are delivered in ARRIVAL order. Not-ready input used to wait in a second,
 * CLI-only startup queue that the turn-end drain served only once the outgoing queue was
 * empty, so a follow-up typed during a turn overtook older startup input (P1 and P2 arrive
 * while the child starts, warmup sends P1, B is typed during P1's turn: the writes were P1,
 * B, P2). Not-ready input now joins the one outgoing queue, with its bookkeeping
 * (`message_queued`, the restart not-sent record, Stop, `cancel_queued`, the cap).
 *
 * Production CliSession wiring through DockerSession with a fake exec child: its
 * `_spawnPersistentProcess` marks the session ready and runs the inherited warmup drain
 * synchronously, so the same test drives the real queue code on any revision.
 */

function fakeExec() {
  const c = new EventEmitter()
  c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough()
  c.pid = undefined; c.kill = () => {}
  return c
}
const cwd = mkdtempSync(join(tmpdir(), 'chroxy-queue-arrival-order-'))
after(() => rmSync(cwd, { recursive: true, force: true }))
const tick = () => new Promise((r) => setImmediate(r))
const settle = async () => { await tick(); await tick(); await tick() }
const TIMERS = ['_resultTimeout', '_hardTimeout', '_streamStallTimeout', '_interruptTimer']
const text = (c) => (typeof c === 'string' ? c : c.map((b) => b.text).join(''))

function make(t) {
  const s = new DockerSession({ cwd })
  const clearTimers = () => { for (const k of TIMERS) { if (s[k]) { clearTimeout(s[k]); s[k] = null } } }
  t.after(() => { clearTimers(); s._destroying = true })
  s._containerId = 'abcdef0123456789'
  const errors = []
  s.on('error', (e) => errors.push(e))
  const writes = []
  s._spawnDocker = () => {
    const c = fakeExec()
    c.stdin.on('data', (d) => writes.push(text(JSON.parse(String(d)).message.content)))
    return c
  }
  const events = []
  s.on('message_queued', (e) => events.push(['queued', e.clientMessageId, e.queueLength]))
  s.on('message_dequeued', (e) => events.push(['dequeued', e.clientMessageId, e.reason, e.notSentReason]))
  return { s, writes, events, errors, clearTimers }
}

/** The running turn ends (its `result`), which drains the next queued item. */
async function turnEnds({ s, clearTimers }) { clearTimers(); s._clearMessageState(); await settle() }

const send = (s, prompt, id, extra = {}) => s.sendMessage(prompt, undefined, { clientMessageId: id, ...extra })

describe('CliSession: startup input and send-while-busy input leave in arrival order (#10103)', () => {
  it('P1, P2 while starting; B typed during P1\'s turn: the writes are P1, P2, B', async (t) => {
    const ctx = make(t)
    const { s, writes } = ctx
    await send(s, 'P1', 'p1')
    await send(s, 'P2', 'p2')
    assert.deepEqual(writes, [], 'nothing is written before the child is ready')
    s.start()
    await settle()
    assert.deepEqual(writes, ['P1'], 'warmup sends the oldest startup input, alone')
    await send(s, 'B', 'b')
    await turnEnds(ctx)
    assert.deepEqual(writes, ['P1', 'P2'], 'the older startup input goes before B')
    await turnEnds(ctx)
    assert.deepEqual(writes, ['P1', 'P2', 'B'])
    assert.equal(s._outgoingQueue.length, 0)
  })

  it('C arriving in P2\'s dequeue window waits behind B: P1, P2, B, C', async (t) => {
    const ctx = make(t)
    const { s, writes } = ctx
    await send(s, 'P1', 'p1')
    await send(s, 'P2', 'p2')
    s.start()
    await settle()
    await send(s, 'B', 'b')
    ctx.clearTimers()
    s._clearMessageState() // P1's result shifts P2; its send is deferred a tick
    assert.equal(s.hasDequeueInFlight, true)
    await send(s, 'C', 'c')
    await settle()
    assert.deepEqual(writes, ['P1', 'P2'])
    await turnEnds(ctx)
    await turnEnds(ctx)
    assert.deepEqual(writes, ['P1', 'P2', 'B', 'C'])
  })

  it('the first startup input is held unannounced (it is the turn being started); input behind it is announced', async (t) => {
    const { s, events } = make(t)
    const admissions = []
    await send(s, 'P1', 'p1', { onInputAdmission: (a) => admissions.push(a) })
    assert.deepEqual(events, [], 'nothing queued ahead of P1 and nothing in flight: no message_queued')
    assert.deepEqual(admissions, [{ status: 'queued', delivery: 'queued' }])
    await send(s, 'P2', 'p2')
    assert.deepEqual(events, [['queued', 'p2', 2]], 'P2 waits behind P1: announced, and the count includes P1')
    s.start()
    await settle()
    assert.deepEqual(events.slice(1), [['dequeued', 'p1', 'flush', undefined]])
    assert.deepEqual(admissions.at(-1), { status: 'accepted', delivery: 'dispatch_started' })
  })

  it('a send after a Stop that revives the child is not announced as queued: the client keeps its working indicator', async (t) => {
    const ctx = make(t)
    const { s, writes, events } = ctx
    s.start()
    await send(s, 'A', 'a')
    s.interrupt()
    ctx.clearTimers()
    s._child.emit('close', 0) // the stopped child exits; the session is revivable
    assert.equal(s._stoppedByUser, true)
    writes.length = 0
    const wire = []
    s.on('message_queued', (e) => wire.push(['message_queued', e.clientMessageId]))
    s.on('message_dequeued', (e) => wire.push(['message_dequeued', e.clientMessageId, e.reason]))
    await send(s, 'N', 'n')
    await settle()
    ctx.clearTimers()
    // The frames a client sees for N: no message_queued (which would retire the turn it
    // optimistically started), then the flush. The same frames are replayed through the
    // store-core handlers in packages/store-core/src/handlers/outgoing-queue-revival-send.test.ts.
    assert.deepEqual(wire, [['message_dequeued', 'n', 'flush']])
    assert.deepEqual(writes, ['N'])
    assert.equal(events.some((e) => e[0] === 'queued' && e[1] === 'n'), false)
  })

  it('startup input is in the queue snapshot, the restart not-sent list and the restart blockers', async (t) => {
    const { s } = make(t)
    await send(s, 'P1', 'p1')
    await send(s, 'P2', 'p2')
    assert.deepEqual(s.getOutgoingQueueSnapshot().queuedClientMessageIds, ['p1', 'p2'])
    assert.deepEqual(s.getQueuedFollowUps(), [{ id: 'p1', text: 'P1' }, { id: 'p2', text: 'P2' }])
    assert.ok(s.getRestartBlockers().includes('2 queued message(s) not yet dispatched'), s.getRestartBlockers().join('|'))
    assert.deepEqual(s.getHandoffBlockers().find((b) => b.code === 'queued_prompts'), { code: 'queued_prompts', detail: { count: 2 } })
  })

  it('cancel_queued removes one startup input; the rest is still delivered', async (t) => {
    const ctx = make(t)
    const { s, writes, events } = ctx
    await send(s, 'P1', 'p1')
    await send(s, 'P2', 'p2')
    await send(s, 'P3', 'p3')
    assert.equal(s.cancelQueuedMessage('p2'), true)
    assert.deepEqual(events.at(-1), ['dequeued', 'p2', 'cancelled', 'cancelled'])
    s.start()
    await settle()
    await turnEnds(ctx)
    assert.deepEqual(writes, ['P1', 'P3'])
  })

  it('a Stop before the child is ready cancels the startup input, which is never written', async (t) => {
    const { s, writes, events } = make(t)
    await send(s, 'P1', 'p1')
    await send(s, 'P2', 'p2')
    s.interrupt()
    assert.equal(s._outgoingQueue.length, 0)
    assert.deepEqual(events.filter((e) => e[0] === 'dequeued'), [['dequeued', 'p1', 'interrupted', undefined], ['dequeued', 'p2', 'interrupted', undefined]])
    s.start()
    await settle()
    assert.deepEqual(writes, [], 'nothing the Stop cancelled reaches the child')
    await send(s, 'N', 'n')
    await settle()
    assert.deepEqual(writes, ['N'], 'input after the Stop is delivered')
  })

  it('startup input shares the outgoing cap: ten are queued, the eleventh is rejected', async (t) => {
    const { s, errors } = make(t)
    const statuses = []
    for (let i = 0; i < 11; i++) await send(s, `P${i}`, `p${i}`, { onInputAdmission: (a) => statuses.push(a.status) })
    assert.equal(statuses.filter((x) => x === 'queued').length, 10)
    assert.deepEqual(statuses.slice(-1), ['rejected'])
    assert.equal(s._outgoingQueue.length, 10)
    assert.equal(errors.at(-1)?.code, 'queue_full')
  })

  it('a startup input whose connection is revoked is cancelled at warmup and the next is sent', async (t) => {
    const { s, writes, events } = make(t)
    let authorized = true
    await send(s, 'P1', 'p1', { isAuthorized: () => authorized })
    await send(s, 'P2', 'p2', { isAuthorized: () => true })
    authorized = false
    s.start()
    await settle()
    assert.deepEqual(writes, ['P2'])
    assert.deepEqual(events.filter((e) => e[0] === 'dequeued'), [['dequeued', 'p1', 'cancelled', 'refused'], ['dequeued', 'p2', 'flush', undefined]])
  })

  it('admitAtFlush is evaluated when startup input leaves the queue, not when it arrives', async (t) => {
    const { s, writes } = make(t)
    let admit = true
    await send(s, 'P1', 'p1', { admitAtFlush: () => admit })
    await send(s, 'P2', 'p2')
    admit = false
    s.start()
    await settle()
    assert.deepEqual(writes, ['P2'], 'P1 was refused at its flush')
  })
})
