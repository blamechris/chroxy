import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession, OUTGOING_QUEUE_MAX, NOT_ADMITTED_ADMISSION, reportInputAdmission } from '../src/base-session.js'
import { CliSession } from '../src/cli-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { EventNormalizer } from '../src/event-normalizer.js'

/**
 * #5936 (epic #5935): server-authoritative outgoing-message queue.
 *
 * Replaces the SDK's ad-hoc `_pendingInput` (cap 3) and the CLI's mid-turn
 * "Already processing a message" reject with one shared session-level queue on
 * BaseSession: a send-while-busy message ENQUEUES and flushes FIFO on the
 * turn-complete `result` event. These tests pin the queue mechanics
 * (enqueue / flush-FIFO / overflow cap / interrupt policy / mirror events) at
 * the BaseSession layer plus the provider `interrupt()` wiring and the
 * normalizer → wire mapping.
 *
 * None of these construct a SessionManager, so no `stateFilePath` is needed —
 * BaseSession / the providers never touch `~/.chroxy/` here.
 */

// Minimal concrete session: BaseSession's queue methods are provider-agnostic,
// so a tiny subclass that models the provider contract (busy → enqueue; idle →
// send + go busy; turn-complete → clear busy + flush head) exercises the full
// queue lifecycle deterministically without a child process or SDK query.
class FakeSession extends BaseSession {
  constructor(opts = {}) {
    super({ cwd: '/tmp', ...opts })
    this.sent = []
  }

  sendMessage(prompt, attachments, sendOptions) {
    if (this._isBusy) {
      this.enqueueOutgoingMessage({ prompt, attachments, sendOptions })
      return
    }
    this._isBusy = true
    this.sent.push({ prompt, sendOptions })
  }

  // Mirror the providers' _clearMessageState / post-turn finally: turn ends,
  // busy clears, the queue head flushes.
  completeTurn() {
    this._isBusy = false
    this.dequeueNextOutgoing()
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

describe('outgoing-message queue (#5936)', () => {
  describe('enqueue while busy', () => {
    it('enqueues a send-while-busy message and emits message_queued', () => {
      const s = new FakeSession()
      s.sendMessage('first') // goes busy, sent
      assert.equal(s._isBusy, true)
      assert.equal(s.sent.length, 1)

      const queued = []
      s.on('message_queued', (e) => queued.push(e))

      s.sendMessage('follow-up', undefined, { clientMessageId: 'uin-7' })
      assert.equal(s.outgoingQueueLength, 1)
      assert.equal(s.sent.length, 1, 'a queued message is NOT sent immediately')
      assert.equal(queued.length, 1)
      assert.deepEqual(queued[0], { clientMessageId: 'uin-7', text: 'follow-up', queueLength: 1, origin: 'user' })
    })

    it('assigns clientMessageId on message_queued when none was supplied', () => {
      const s = new FakeSession()
      s.sendMessage('first')
      const queued = []
      s.on('message_queued', (e) => queued.push(e))
      s.sendMessage('follow-up')
      assert.ok(/^srv-[a-f0-9]{32}$/.test(queued[0].clientMessageId))
      assert.equal(s._outgoingQueue[0].sendOptions.clientMessageId, queued[0].clientMessageId)
      assert.equal(queued[0].text, 'follow-up')
    })
  })

  describe('flush on turn-complete (FIFO)', () => {
    it('flushes queued follow-ups one per turn, in order, emitting message_dequeued', async () => {
      const s = new FakeSession()
      s.sendMessage('a') // busy, sent=[a]
      s.sendMessage('b') // queued
      s.sendMessage('c') // queued
      assert.equal(s.outgoingQueueLength, 2)

      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))

      // Turn for 'a' completes → flush head 'b'. The message_dequeued(flush)
      // event + the re-dispatch both land on the next tick (so the event only
      // fires when the send actually happens).
      s.completeTurn()
      await tick()
      assert.equal(dequeued.length, 1)
      assert.equal(dequeued[0].reason, 'flush')
      assert.equal(dequeued[0].queueLength, 1, 'queueLength is the count remaining after dequeue')
      assert.deepEqual(s.sent.map((m) => m.prompt), ['a', 'b'])

      // Turn for 'b' completes → flush 'c'.
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['a', 'b', 'c'])

      // Nothing left — a completing turn is a no-op.
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['a', 'b', 'c'])
      assert.equal(dequeued.length, 2, 'exactly two flush events for two queued messages')
    })

    it('preserves the sender clientMessageId through a flush', async () => {
      const s = new FakeSession()
      s.sendMessage('a')
      s.sendMessage('b', undefined, { clientMessageId: 'uin-b' })
      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      s.completeTurn()
      await tick()
      assert.equal(dequeued[0].clientMessageId, 'uin-b')
      assert.equal(s.sent[1].sendOptions.clientMessageId, 'uin-b', 're-dispatch carries the original sendOptions')
    })
  })

  describe('overflow cap', () => {
    it('discards past OUTGOING_QUEUE_MAX with a surfaced error (not a silent drop)', () => {
      const s = new FakeSession()
      s.sendMessage('turn') // busy
      const errors = []
      const queued = []
      s.on('error', (e) => errors.push(e))
      s.on('message_queued', (e) => queued.push(e))

      for (let i = 0; i < OUTGOING_QUEUE_MAX; i++) s.sendMessage(`q${i}`)
      assert.equal(s.outgoingQueueLength, OUTGOING_QUEUE_MAX)
      assert.equal(errors.length, 0)
      assert.equal(queued.length, OUTGOING_QUEUE_MAX)

      // One past the cap → error, no growth, no message_queued.
      const accepted = s.enqueueOutgoingMessage({ prompt: 'overflow' })
      assert.equal(accepted, false)
      assert.equal(s.outgoingQueueLength, OUTGOING_QUEUE_MAX)
      assert.equal(errors.length, 1)
      assert.equal(errors[0].code, 'queue_full')
      assert.equal(errors[0].recoverable, true)
      assert.match(errors[0].message, new RegExp(`max ${OUTGOING_QUEUE_MAX}`))
      assert.equal(queued.length, OUTGOING_QUEUE_MAX, 'no message_queued for the discarded overflow')
    })
  })

  describe('interrupt policy — cancel (clear), not flush', () => {
    it('clearOutgoingQueue emits message_dequeued(interrupted) per item and empties the queue', () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1', undefined, { clientMessageId: 'uin-1' })
      s.sendMessage('q2')
      assert.equal(s.outgoingQueueLength, 2)

      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      const cleared = s.clearOutgoingQueue()
      assert.equal(cleared, 2)
      assert.equal(s.outgoingQueueLength, 0)
      assert.equal(dequeued.length, 2)
      assert.ok(dequeued.every((e) => e.reason === 'interrupted'))
      assert.equal(dequeued[0].clientMessageId, 'uin-1')
      // queueLength stays the documented "count remaining AFTER this item left":
      // a descending sequence ending at 0, not 0 for every item (Copilot #5941).
      assert.deepEqual(dequeued.map((e) => e.queueLength), [1, 0])
    })

    it('clearOutgoingQueue({ reason }) stamps that reason on every item; the default stays interrupted', () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1', undefined, { clientMessageId: 'r-1' })
      s.sendMessage('q2', undefined, { clientMessageId: 'r-2' })
      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      assert.equal(s.clearOutgoingQueue({ reason: 'cancelled' }), 2)
      assert.deepEqual(dequeued.map((e) => [e.clientMessageId, e.reason, e.queueLength]), [['r-1', 'cancelled', 1], ['r-2', 'cancelled', 0]])
      s.sendMessage('q3', undefined, { clientMessageId: 'r-3' })
      dequeued.length = 0
      s.clearOutgoingQueue()
      assert.deepEqual(dequeued.map((e) => e.reason), ['interrupted'])
    })

    it('clearOutgoingQueue({ emit: false }) tears down silently (destroy path)', () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1')
      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      const cleared = s.clearOutgoingQueue({ emit: false })
      assert.equal(cleared, 1)
      assert.equal(s.outgoingQueueLength, 0)
      assert.equal(dequeued.length, 0, 'silent clear emits nothing')
    })

    it('a completing turn after an interrupt does NOT flush (queue was cancelled)', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1')
      s.clearOutgoingQueue() // interrupt cancels the queued follow-up
      s.completeTurn()       // the (now interrupted) turn settles
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn'], 'no cancelled follow-up auto-fires')
    })
  })

  // The providers wire clearOutgoingQueue into interrupt() so a deliberate Stop
  // cancels queued follow-ups before the turn-end `result` can flush them.
  describe('provider interrupt() cancels the queue', () => {
    it('SdkSession.interrupt() clears queued follow-ups', async () => {
      const s = new SdkSession({ cwd: '/tmp' })
      s._isBusy = true
      s.sendMessage('q1', undefined, { clientMessageId: 'uin-a' })
      s.sendMessage('q2')
      assert.equal(s.outgoingQueueLength, 2)

      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      await s.interrupt() // no active _query → clears, then returns
      assert.equal(s.outgoingQueueLength, 0)
      assert.equal(dequeued.length, 2)
      assert.ok(dequeued.every((e) => e.reason === 'interrupted'))
      s.destroy()
    })

    it('CliSession.interrupt() clears queued follow-ups', async () => {
      const s = new CliSession({ cwd: '/tmp' })
      s._isBusy = true
      await s.sendMessage('q1')
      await s.sendMessage('q2')
      assert.equal(s.outgoingQueueLength, 2)

      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      s.interrupt() // no child → clears, then returns
      assert.equal(s.outgoingQueueLength, 0)
      assert.equal(dequeued.length, 2)
      assert.ok(dequeued.every((e) => e.reason === 'interrupted'))
      s.destroy()
    })
  })

  // #5943: cancel ONE queued follow-up by clientMessageId, leaving the rest —
  // the per-item analogue of clearOutgoingQueue (which cancels the whole queue).
  describe('cancel single queued message (#5943)', () => {
    it('removes the matching entry, leaves the rest, and emits message_dequeued(cancelled)', () => {
      const s = new FakeSession()
      s.sendMessage('turn')                                   // busy
      s.sendMessage('q1', undefined, { clientMessageId: 'uin-1' })
      s.sendMessage('q2', undefined, { clientMessageId: 'uin-2' })
      s.sendMessage('q3', undefined, { clientMessageId: 'uin-3' })
      assert.equal(s.outgoingQueueLength, 3)

      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      const ok = s.cancelQueuedMessage('uin-2')

      assert.equal(ok, true)
      assert.equal(s.outgoingQueueLength, 2, 'cancelled item removed; the other two remain')
      // #9824: `notSentReason` is the session's note to the manager (the history mark); the wire frame omits it.
      assert.deepEqual(dequeued, [{ clientMessageId: 'uin-2', queueLength: 2, reason: 'cancelled', notSentReason: 'cancelled', origin: 'user' }])
    })

    it('still flushes the surviving entries FIFO after a mid-queue cancel', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1', undefined, { clientMessageId: 'uin-1' })
      s.sendMessage('q2', undefined, { clientMessageId: 'uin-2' })
      s.sendMessage('q3', undefined, { clientMessageId: 'uin-3' })

      s.cancelQueuedMessage('uin-2')
      // Drain: each completeTurn flushes one head, going busy again.
      s.completeTurn(); await tick()
      s.completeTurn(); await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn', 'q1', 'q3'], 'q2 dropped, q1/q3 sent in order')
    })

    it('is a no-op (returns false, no event) for an unknown or missing id', () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1', undefined, { clientMessageId: 'uin-1' })
      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))

      assert.equal(s.cancelQueuedMessage('uin-does-not-exist'), false)
      assert.equal(s.cancelQueuedMessage(''), false)
      assert.equal(s.cancelQueuedMessage(undefined), false)
      assert.equal(s.outgoingQueueLength, 1, 'queue untouched')
      assert.equal(dequeued.length, 0, 'no spurious dequeue')
    })

    it('cannot target an entry queued without a clientMessageId', () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1') // no clientMessageId
      assert.equal(s.cancelQueuedMessage('uin-1'), false)
      assert.equal(s.outgoingQueueLength, 1)
    })

    it('interrupt still clears the WHOLE queue after a single cancel', () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('q1', undefined, { clientMessageId: 'uin-1' })
      s.sendMessage('q2', undefined, { clientMessageId: 'uin-2' })

      assert.equal(s.cancelQueuedMessage('uin-1'), true)
      assert.equal(s.outgoingQueueLength, 1)

      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push(e))
      const cleared = s.clearOutgoingQueue()
      assert.equal(cleared, 1)
      assert.equal(s.outgoingQueueLength, 0)
      assert.ok(dequeued.every((e) => e.reason === 'interrupted'))
    })
  })

  // #8301 — a queued item can carry `sendOptions.admitAtFlush`, a LOCAL callback
  // the queue re-asks at the moment it would dispatch the item. The daemon's CI
  // wake uses it so a wake queued behind a turn does not run if that turn's own
  // result trips the cost-budget pause. Typed input never sets it.
  describe('flush-time admission (admitAtFlush, #8301)', () => {
    const collect = (s) => {
      const dequeued = []
      s.on('message_dequeued', (e) => dequeued.push({ id: e.clientMessageId, reason: e.reason, queueLength: e.queueLength }))
      return dequeued
    }

    it('dispatches an item whose predicate returns true, exactly like an unconditioned one', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('wake', undefined, { clientMessageId: 'w1', admitAtFlush: () => true })
      const dequeued = collect(s)
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn', 'wake'])
      assert.deepEqual(dequeued.map((d) => d.reason), ['flush'])
    })

    it('drops an item whose predicate returns false: not dispatched, dequeued as cancelled', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('wake', undefined, { clientMessageId: 'w1', admitAtFlush: () => false })
      const dequeued = collect(s)
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn'], 'the refused item was never sent')
      assert.deepEqual(dequeued, [{ id: 'w1', reason: 'cancelled', queueLength: 0 }])
      assert.equal(s.outgoingQueueLength, 0)
    })

    it('evaluates the predicate at FLUSH time, not at enqueue time', async () => {
      const s = new FakeSession()
      let allowed = true
      s.sendMessage('turn')
      s.sendMessage('wake', undefined, { clientMessageId: 'w1', admitAtFlush: () => allowed })
      allowed = false // the turn's result trips the pause AFTER the wake was queued
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn'])
    })

    it('treats a throwing predicate as a refusal (fail safe)', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('wake', undefined, { clientMessageId: 'w1', admitAtFlush: () => { throw new Error('boom') } })
      const dequeued = collect(s)
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn'])
      assert.deepEqual(dequeued.map((d) => d.reason), ['cancelled'])
    })

    it('accepts only a literal true — a truthy non-boolean is a refusal', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('wake', undefined, { admitAtFlush: () => 1 })
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn'])
    })

    it('keeps draining: after a refused item the NEXT queued item is considered and sent', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('wake', undefined, { clientMessageId: 'w1', admitAtFlush: () => false })
      s.sendMessage('typed follow-up', undefined, { clientMessageId: 'u1' })
      const dequeued = collect(s)
      s.completeTurn()
      await tick(); await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn', 'typed follow-up'])
      assert.deepEqual(dequeued.map((d) => [d.id, d.reason]), [['w1', 'cancelled'], ['u1', 'flush']])
    })

    it('an item without a predicate (typed input) is unaffected', async () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      s.sendMessage('typed', undefined, { clientMessageId: 'u1' })
      s.completeTurn()
      await tick()
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn', 'typed'])
    })

    it('never puts the predicate on the wire: message_queued carries only id, origin, text and length', () => {
      const s = new FakeSession()
      s.sendMessage('turn')
      const queued = []
      s.on('message_queued', (e) => queued.push(e))
      s.sendMessage('wake', undefined, { clientMessageId: 'w1', admitAtFlush: () => true })
      assert.deepEqual(queued, [{ clientMessageId: 'w1', text: 'wake', queueLength: 1, origin: 'user' }])
      // `deepEqual` above is the real check: it fails if any extra key — the
      // predicate included — rides on the event. (A JSON.stringify scan cannot:
      // JSON silently drops function values.)
      assert.deepEqual(Object.keys(queued[0]).sort(), ['clientMessageId', 'origin', 'queueLength', 'text'])
    })

    it('a destroy landing before the flush tick drops the item without evaluating the predicate', async () => {
      const s = new FakeSession()
      let asked = 0
      s.sendMessage('turn')
      s.sendMessage('wake', undefined, { admitAtFlush: () => { asked++; return true } })
      s.completeTurn()
      s._destroying = true
      await tick()
      assert.equal(asked, 0)
      assert.deepEqual(s.sent.map((m) => m.prompt), ['turn'])
    })
  })

  describe('normalizer → wire mapping injects sessionId', () => {
    const norm = new EventNormalizer()

    it('maps message_queued with the canonical ctx.sessionId', () => {
      const out = norm.normalize(
        'message_queued',
        { clientMessageId: 'uin-9', text: 'hi', queueLength: 2 },
        { sessionId: 'sess-1' },
      )
      assert.deepEqual(out.messages[0].msg, {
        type: 'message_queued',
        sessionId: 'sess-1',
        origin: 'user',
        clientMessageId: 'uin-9',
        text: 'hi',
        queueLength: 2,
      })
    })

    it('maps message_dequeued and defaults a missing reason to flush', () => {
      const out = norm.normalize(
        'message_dequeued',
        { queueLength: 0 },
        { sessionId: 'sess-1' },
      )
      assert.deepEqual(out.messages[0].msg, {
        type: 'message_dequeued',
        sessionId: 'sess-1',
        origin: 'user',
        queueLength: 0,
        reason: 'flush',
      })
    })

    it('passes through reason: interrupted', () => {
      const out = norm.normalize(
        'message_dequeued',
        { clientMessageId: 'uin-1', queueLength: 1, reason: 'interrupted' },
        { sessionId: 'sess-2' },
      )
      assert.equal(out.messages[0].msg.reason, 'interrupted')
      assert.equal(out.messages[0].msg.clientMessageId, 'uin-1')
    })

    it('passes through reason: cancelled (#5943)', () => {
      const out = norm.normalize(
        'message_dequeued',
        { clientMessageId: 'uin-2', queueLength: 0, reason: 'cancelled' },
        { sessionId: 'sess-3' },
      )
      assert.equal(out.messages[0].msg.reason, 'cancelled')
      assert.equal(out.messages[0].msg.clientMessageId, 'uin-2')
    })
  })
})

describe('a queued send refused at flush reports in the order a client needs (#10088)', () => {
  class NativeModelSession extends BaseSession {
    static nativeModelCommand = true
    sendMessage() { throw new Error('a refused send must not be dispatched') }
  }
  const run = async (sendOptions, prompt = '/model opus') => {
    const session = new NativeModelSession({ cwd: '/tmp', model: 'sonnet' })
    const order = []
    session.on('message_dequeued', (d) => order.push(`dequeued:${d.reason}:${d.notSentReason}`))
    session.on('error', () => {})
    session.enqueueOutgoingMessage({ prompt, attachments: [], sendOptions: { clientMessageId: 'q1', ...sendOptions, onInputAdmission: (a) => order.push(`admission:${a.status}:${a.retrySafe}:${a.reason}`) } })
    session.dequeueNextOutgoing()
    await new Promise((r) => setImmediate(r))
    return order
  }

  it('message_dequeued(cancelled, refused) comes BEFORE the retry-safe rejection', async () => {
    assert.deepEqual(await run({}), ['dequeued:cancelled:refused', 'admission:rejected:true:model_command_refused'])
  })

  it('a refusal by the flush-time predicate reports no admission and still emits the dequeue', async () => {
    assert.deepEqual(await run({ admitAtFlush: () => false }, 'hello'), ['dequeued:cancelled:refused'])
  })
})

describe('post-flush refusal broadcasts (#10092)', () => {
  class DeferredSession extends BaseSession {
    sendMessage(prompt, attachments, options) {
      this._takeDequeueDispatch()
      this.options = options
    }
  }
  const setup = async (sendOptions = {}) => {
    const session = new DeferredSession({ cwd: '/tmp' })
    const events = []
    session.on('message_dequeued', (e) => events.push(e))
    session.enqueueOutgoingMessage({ prompt: 'text', sendOptions: { clientMessageId: 'q1', ...sendOptions } })
    session.dequeueNextOutgoing()
    await tick()
    return { session, events }
  }

  it('retains recovery text through provider preflight without keeping the live queue bubble (#10160)', async () => {
    const { session } = await setup()
    assert.deepEqual(session.getOutgoingQueueSnapshot().queuedClientMessageIds, [])
    assert.equal(session.outgoingQueueLength, 0)
    assert.deepEqual(session.getQueuedFollowUps(), [{ id: 'q1', text: 'text' }])
    session.enqueueOutgoingMessage({ prompt: 'next', sendOptions: { clientMessageId: 'q2' } })
    session.clearOutgoingQueue()
    assert.deepEqual(session.getQueuedFollowUps(), [{ id: 'q1', text: 'text' }], 'clearing later items does not erase the pending send')
    reportInputAdmission(session.options, { status: 'accepted', delivery: 'dispatch_started' })
    assert.deepEqual(session.getQueuedFollowUps(), [])
  })

  it('full provider teardown drops unsettled in-flight recovery (#10160)', async () => {
    const { session } = await setup()
    session._destroying = true
    session.removeAllListeners()
    assert.deepEqual(session.getQueuedFollowUps(), [])
  })

  for (const outcome of [
    { status: 'accepted', delivery: 'dispatch_started' },
    { status: 'uncertain', delivery: 'unknown' },
    NOT_ADMITTED_ADMISSION,
  ]) {
    it(`settles recovery once on ${outcome.status}, keeping the next follow-up (#10160)`, async () => {
      const { session } = await setup()
      session.enqueueOutgoingMessage({ prompt: 'next', sendOptions: { clientMessageId: 'q2' } })
      assert.deepEqual(session.getQueuedFollowUps(), [{ id: 'q1', text: 'text' }, { id: 'q2', text: 'next' }])
      reportInputAdmission(session.options, outcome)
      reportInputAdmission(session.options, outcome)
      assert.deepEqual(session.getQueuedFollowUps(), [{ id: 'q2', text: 'next' }])
    })
  }

  it('emits without a sender admission callback, counting other items still waiting', async () => {
    const { session, events } = await setup()
    session.enqueueOutgoingMessage({ prompt: 'next', sendOptions: { clientMessageId: 'q2' } })
    reportInputAdmission(session.options, NOT_ADMITTED_ADMISSION)
    reportInputAdmission(session.options, NOT_ADMITTED_ADMISSION)
    assert.deepEqual(events, [
      { clientMessageId: 'q1', queueLength: 0, reason: 'flush', origin: 'user' },
      { clientMessageId: 'q1', queueLength: 1, reason: 'cancelled', notSentReason: 'refused', origin: 'user' },
    ])
  })

  it('a previously idless refused item sends a correlated second dequeue without consuming the next item', async () => {
    const session = new DeferredSession({ cwd: '/tmp' })
    const events = []
    session.on('message_dequeued', (e) => events.push(e))
    session.enqueueOutgoingMessage({ prompt: 'anon', sendOptions: {} })
    const id = session._outgoingQueue[0].sendOptions.clientMessageId
    assert.ok(/^srv-[a-f0-9]{32}$/.test(id))
    session.enqueueOutgoingMessage({ prompt: 'next', sendOptions: { clientMessageId: 'q2' } })
    session.dequeueNextOutgoing()
    await tick()
    reportInputAdmission(session.options, NOT_ADMITTED_ADMISSION)
    assert.deepEqual(events.map((e) => [e.clientMessageId, e.reason]), [[id, 'flush'], [id, 'cancelled']])
    assert.equal(session._outgoingQueue.length, 1, 'the id-bearing item is still queued')
    assert.equal(session._outgoingQueue[0].sendOptions.clientMessageId, 'q2')
  })

  for (const outcome of [
    { status: 'accepted', delivery: 'dispatch_started' },
    { status: 'uncertain', delivery: 'unknown' },
  ]) {
    it(`does not undo a terminal ${outcome.status} outcome with a stray rejection`, async () => {
      const { session, events } = await setup()
      reportInputAdmission(session.options, outcome)
      reportInputAdmission(session.options, NOT_ADMITTED_ADMISSION)
      assert.deepEqual(events.map((e) => e.reason), ['flush'])
    })
  }

  it('a requeued item gets one refusal at its next dispatch, without nesting observers', async () => {
    const admissions = []
    const { session, events } = await setup({ onInputAdmission: (a) => admissions.push(a) })
    // CLI can put an item back without another queued admission when its child disappears.
    session._requeueDequeuedFirst({ prompt: 'text', sendOptions: session.options })
    session.dequeueNextOutgoing()
    await tick()
    reportInputAdmission(session.options, NOT_ADMITTED_ADMISSION)
    reportInputAdmission(session.options, NOT_ADMITTED_ADMISSION)
    assert.equal(events.filter((e) => e.notSentReason === 'refused').length, 1)
    assert.equal(admissions.length, 2, 'the original callback still receives provider reports')
  })
})

describe('continuation seed rides the item that is written, not the one queued (#10103)', () => {
  /** What the input handler passes: a claim it may hold, released or re-taken by the queue. */
  function seedOptions(log, { attach } = {}) {
    return {
      plainPrompt: 'plain',
      release: () => log.push('release'),
      attach: attach || (() => { log.push('attach'); return { prompt: 'seeded+plain', release: () => log.push('release-flush') } }),
    }
  }
  function busyWith(sendOptions) {
    const s = new FakeSession()
    s.errors = []
    s.on('error', (e) => s.errors.push(e))
    s.sendMessage('running')
    s.sendMessage('seeded+plain', undefined, { clientMessageId: 'h', ...sendOptions })
    return s
  }

  it('the queue holds the plain text, everywhere it is read, and the claim is released', () => {
    const log = []
    const queued = []
    const s = new FakeSession()
    s.on('message_queued', (e) => queued.push(e.text))
    s.sendMessage('running')
    s.sendMessage('seeded+plain', undefined, { clientMessageId: 'h', continuationSeed: seedOptions(log) })
    assert.deepEqual(log, ['release'])
    assert.equal(s._outgoingQueue[0].prompt, 'plain')
    assert.deepEqual(queued, ['plain'])
    assert.deepEqual(s.getQueuedFollowUps(), [{ id: 'h', text: 'plain' }])
  })

  it('the flush claims the seed and writes the text attach returns; the flush claim is offered back once the call returns', async () => {
    const log = []
    const s = busyWith({ continuationSeed: seedOptions(log) })
    const realSend = s.sendMessage.bind(s)
    s.sendMessage = (...a) => { log.push('send'); return realSend(...a) }
    s.completeTurn()
    await tick()
    assert.deepEqual(log, ['release', 'attach', 'send', 'release-flush'])
    assert.equal(s.sent.at(-1).prompt, 'seeded+plain')
  })

  it('an async send: the flush claim is offered back when its promise settles, not before', async () => {
    const log = []
    const s = busyWith({ continuationSeed: seedOptions(log) })
    let settle
    s.sendMessage = () => { log.push('send'); return new Promise((resolve) => { settle = resolve }) }
    s.completeTurn()
    await tick()
    assert.deepEqual(log, ['release', 'attach', 'send'], 'held while the call runs')
    settle()
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(log, ['release', 'attach', 'send', 'release-flush'])
  })

  it('an attach refusal drops the item as refused, with the refusal reported after the dequeue, and the drain goes on', async () => {
    const log = []
    const admissions = []
    const events = []
    const refusal = { status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'continuation_seed_unpersisted' }
    const s = busyWith({
      continuationSeed: seedOptions(log, { attach: () => ({ admission: refusal }) }),
      onInputAdmission: (a) => { admissions.push(a); events.push('admission') },
    })
    s.sendMessage('next', undefined, { clientMessageId: 'n' })
    s.on('message_dequeued', (e) => events.push(`dequeued:${e.clientMessageId}:${e.reason}:${e.notSentReason || ''}`))
    s.completeTurn()
    await tick()
    await tick()
    assert.deepEqual(events.slice(0, 2), ['dequeued:h:cancelled:refused', 'admission'])
    assert.deepEqual(s.errors.map((e) => e.code), ['continuation_seed_unpersisted'], 'explained once, as a session error')
    assert.deepEqual(admissions.at(-1), refusal)
    assert.deepEqual(s.sent.map((x) => x.prompt), ['running', 'next'], 'not written; the next item flushes')
  })

  it('a run of seed refusals is explained once; a new input starts a new run', async () => {
    const refusal = { status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'continuation_seed_unpersisted', message: 'disk' }
    const refuse = () => ({ admission: refusal })
    const s = busyWith({ continuationSeed: seedOptions([], { attach: refuse }) })
    s.sendMessage('b', undefined, { clientMessageId: 'b', continuationSeed: seedOptions([], { attach: refuse }) })
    s.sendMessage('c', undefined, { clientMessageId: 'c', continuationSeed: seedOptions([], { attach: refuse }) })
    s.completeTurn()
    for (let i = 0; i < 6; i++) await tick()
    assert.equal(s._outgoingQueue.length, 0, 'all three refused')
    assert.equal(s.errors.length, 1, 'one explanation for the run')
    s._isBusy = true
    s.sendMessage('d', undefined, { clientMessageId: 'd', continuationSeed: seedOptions([], { attach: refuse }) })
    s.completeTurn()
    for (let i = 0; i < 3; i++) await tick()
    assert.equal(s.errors.length, 2, 'a later input refused the same way is explained again')
  })

  it('an attach that throws refuses the send rather than writing without the seed', async () => {
    const admissions = []
    const s = busyWith({
      continuationSeed: seedOptions([], { attach: () => { throw new Error('boom') } }),
      onInputAdmission: (a) => admissions.push(a),
    })
    s.completeTurn()
    await tick()
    assert.equal(admissions.at(-1)?.status, 'rejected')
    assert.deepEqual(s.sent.map((x) => x.prompt), ['running'])
  })

  it('an item refused before the attach (admitAtFlush) never claims the seed', async () => {
    const log = []
    const s = busyWith({ continuationSeed: seedOptions(log), admitAtFlush: () => false })
    s.completeTurn()
    await tick()
    assert.deepEqual(log, ['release'], 'no attach')
  })

  it('an item put back at the front after its flush returns the claim and is held as plain text again', () => {
    const log = []
    const s = new FakeSession()
    s._requeueDequeuedFirst({ prompt: 'seeded+plain', sendOptions: { clientMessageId: 'p', continuationSeed: seedOptions(log) } })
    assert.deepEqual(log, ['release'])
    assert.equal(s._outgoingQueue[0].prompt, 'plain')
  })

  it('#10105: the re-queue frame carries position front through the normalizer; a plain enqueue does not', () => {
    const s = new FakeSession()
    s.sendMessage('a')
    s.sendMessage('c', undefined, { clientMessageId: 'c' })
    const frames = []
    s.on('message_queued', (d) => frames.push(d))
    s._requeueDequeuedFirst({ prompt: 'B', sendOptions: { clientMessageId: 'b' } })
    s.sendMessage('d', undefined, { clientMessageId: 'd' })
    assert.deepEqual(s._outgoingQueue.map((x) => x.prompt), ['B', 'c', 'd'])
    assert.equal(frames[0].position, 'front')
    assert.equal(frames[1].position, undefined)
    const wire = (d) => new EventNormalizer().normalize('message_queued', d, { sessionId: 's1' }).messages[0].msg
    assert.equal(wire(frames[0]).position, 'front')
    assert.equal('position' in wire(frames[1]), false)
  })

  it('a send that throws synchronously at the flush returns the claim', async () => {
    const log = []
    const s = busyWith({ continuationSeed: seedOptions(log) })
    s.sendMessage = () => { throw new Error('write failed') }
    // Run the deferred dispatch by hand so its throw is caught here, not by the process.
    const deferred = []
    const realNextTick = process.nextTick
    process.nextTick = (fn) => { deferred.push(fn) }
    try {
      s.completeTurn()
    } finally {
      process.nextTick = realNextTick
    }
    assert.equal(deferred.length, 1)
    await assert.doesNotReject(deferred[0](), 'deferred dispatch observes the provider failure')
    assert.deepEqual(log, ['release', 'attach', 'release-flush'])
    assert.deepEqual(s.getQueuedFollowUps(), [], 'a throwing dispatch must retire its recovery entry (#10160)')
    assert.equal(s.getOutgoingQueueSnapshot().recentlyDequeued.at(-1).reason, 'cancelled')
  })
})
