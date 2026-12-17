import { describe, it, beforeEach, afterEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'

/**
 * #8321 — a follow-up sent between a turn's `result` and the end of its query
 * generator waits in the outgoing queue and runs after that query has ended.
 *
 * Busy state ends at the prompt's `result`, but the CLI only exits once stdin
 * closes, so the per-turn generator can outlive it. Before the fix a send in
 * that window started a second `query()` while the first process was alive,
 * both resuming the same conversation.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'sdk-drain-queue-test-'))
  return join(_tmp, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => {
  if (_tmp) rmSync(_tmp, { recursive: true, force: true })
})

async function until(cond, ms = 2000) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: condition not met before the deadline')
    await new Promise((r) => setTimeout(r, 5))
  }
}

// The real timer, taken before any test replaces the global one: the polling
// below must keep running while a test drives the drain bound by hand.
const realSetTimeout = globalThis.setTimeout

const init = (sid = 'sdk-1') => ({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-x', tools: [] })
const promptResult = { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0.01, usage: {} }

/**
 * A harness whose queries are scripted per call. Each query yields `init` and
 * the result, then runs its `linger` step (the drain) and ends. `live` counts
 * generators that have started and not yet ended; `maxLive` is the overlap the
 * bug is about.
 */
function harness(session, plans) {
  const h = { calls: [], live: 0, maxLive: 0, ended: [], order: [], queries: [], queryAtCall: [] }
  session._callQuery = (args) => {
    const index = h.calls.length
    const plan = plans[index] || {}
    h.calls.push(args)
    h.queryAtCall.push(session._query)
    if (plan.onCall) plan.onCall()
    h.order.push(`start-${index}`)
    h.live++
    h.maxLive = Math.max(h.maxLive, h.live)
    let closed = false
    let wake = null
    const ctx = { isClosed: () => closed, onClose: (fn) => { wake = fn } }
    const gen = (async function* () {
      try {
        yield init()
        if (plan.hangBeforeResult) await plan.hangBeforeResult(ctx)
        yield promptResult
        if (plan.linger) await plan.linger(ctx)
        if (plan.throwAfterResult) throw plan.throwAfterResult
      } finally {
        h.live--
        h.ended.push(index)
        h.order.push(`end-${index}`)
      }
    })()
    const query = {
      [Symbol.asyncIterator]() { return gen },
      interrupt: async () => { h.interrupts = (h.interrupts || 0) + 1 },
      close: () => {
        h.closeCalls = (h.closeCalls || 0) + 1
        if (plan.closeIneffective) return
        closed = true
        if (wake) wake(true)
      },
    }
    h.queries.push(query)
    return query
  }
  return h
}

/** A linger that ends when released by the test or when the query is closed. */
function gatedLinger({ abortOnClose = false } = {}) {
  let release
  let fail
  const gate = new Promise((resolve, reject) => { release = resolve; fail = reject })
  const linger = async ({ onClose }) => {
    // close() ends the wait quietly, or the way the SDK does: an AbortError.
    onClose(() => {
      if (!abortOnClose) return release()
      const err = new Error('Query was aborted')
      err.name = 'AbortError'
      fail(err)
    })
    await gate
  }
  return { linger, release }
}

function capture(session) {
  const events = []
  for (const name of ['stream_start', 'stream_end', 'result', 'error', 'message_queued', 'message_dequeued', 'stopped']) {
    session.on(name, (d) => events.push({ name, ...d }))
  }
  return events
}

describe('SdkSession follow-up during a draining query (#8321)', () => {
  let session
  const defaults = { wait: SdkSession.DRAIN_WAIT_MS, grace: SdkSession.DRAIN_FORCE_GRACE_MS }
  beforeEach(() => {
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
  })
  afterEach(() => {
    SdkSession.DRAIN_WAIT_MS = defaults.wait
    SdkSession.DRAIN_FORCE_GRACE_MS = defaults.grace
    session.destroy()
  })

  it('queues a send made after the result and runs it only once the previous query has ended', async () => {
    const { linger, release } = gatedLinger()
    const h = harness(session, [{ linger }, {}])
    const events = capture(session)
    let busyDuringDrain = null
    session.once('result', () => {
      // The result's listeners run before the loop reaches the lingering step.
      setImmediate(() => {
        busyDuringDrain = session._isBusy
        session.sendMessage('B')
      })
    })
    const aDone = session.sendMessage('A')
    await until(() => h.calls.length === 1 && events.some((e) => e.name === 'message_queued'))
    assert.equal(busyDuringDrain, false, 'precondition: busy had cleared while the generator still drains')
    assert.equal(h.calls.length, 1, 'the follow-up did not start a second query() while the first drains')
    assert.equal(h.live, 1)
    release()
    await aDone
    await until(() => h.ended.length === 2 && !session._isBusy && session._drainingTurn === null)
    assert.equal(h.maxLive, 1, 'never two live queries at once')
    assert.deepEqual(h.order, ['start-0', 'end-0', 'start-1', 'end-1'])
    assert.equal(events.filter((e) => e.name === 'result').length, 2, 'both turns completed')
    // Echoed once: one queued bubble in, one flush out, no duplicate dispatch.
    assert.equal(events.filter((e) => e.name === 'message_queued').length, 1)
    const dequeued = events.filter((e) => e.name === 'message_dequeued')
    assert.equal(dequeued.length, 1)
    assert.equal(dequeued[0].reason, 'flush')
    assert.equal(h.calls.length, 2)
  })

  it('runs several follow-ups in order, each after the previous query ended', async () => {
    const { linger, release } = gatedLinger()
    const h = harness(session, [{ linger }, {}, {}])
    session.once('result', () => {
      setImmediate(() => {
        session.sendMessage('B')
        session.sendMessage('C')
      })
    })
    const aDone = session.sendMessage('A')
    await until(() => session._outgoingQueue.length === 2)
    assert.equal(h.calls.length, 1)
    release()
    await aDone
    await until(() => h.ended.length === 3 && !session._isBusy)
    assert.equal(h.maxLive, 1)
    assert.deepEqual(h.order, ['start-0', 'end-0', 'start-1', 'end-1', 'start-2', 'end-2'])
    const texts = []
    for (const call of h.calls.slice(1)) {
      for await (const m of call.prompt) texts.push(m.message.content[0].text)
    }
    assert.deepEqual(texts, ['B', 'C'], 'queued in arrival order, nothing dropped or duplicated')
  })

  it('still runs the queued follow-up when the draining query throws', async () => {
    const { linger, release } = gatedLinger()
    const h = harness(session, [{ linger, throwAfterResult: new Error('socket hang up') }, {}])
    const events = capture(session)
    session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
    const aDone = session.sendMessage('A')
    await until(() => session._outgoingQueue.length === 1)
    release()
    await aDone
    await until(() => h.ended.length === 2 && !session._isBusy)
    assert.deepEqual(h.order, ['start-0', 'end-0', 'start-1', 'end-1'])
    assert.equal(events.filter((e) => e.name === 'result').length, 2)
  })

  it('an interrupt during the drain cancels the queued follow-up instead of running it', async () => {
    const { linger, release } = gatedLinger()
    const h = harness(session, [{ linger }, {}])
    const events = capture(session)
    session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
    const aDone = session.sendMessage('A')
    await until(() => session._outgoingQueue.length === 1)
    await session.interrupt()
    assert.equal(session._outgoingQueue.length, 0)
    const dequeued = events.filter((e) => e.name === 'message_dequeued')
    assert.deepEqual(dequeued.map((e) => e.reason), ['interrupted'])
    release()
    await aDone
    await until(() => session._drainingTurn === null)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(h.calls.length, 1, 'the cancelled follow-up never started a query')
    // The session is usable again afterwards.
    const h2 = harness(session, [{}])
    await session.sendMessage('C')
    assert.equal(h2.calls.length, 1)
  })

  it('destroy while a follow-up is queued drops it silently and starts nothing', async () => {
    const { linger } = gatedLinger()
    const h = harness(session, [{ linger }, {}])
    const events = capture(session)
    session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
    session.sendMessage('A')
    await until(() => session._outgoingQueue.length === 1)
    session.destroy()
    assert.equal(session._drainingTurn, null, 'the drain timers are gone with the session')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(h.calls.length, 1)
    assert.equal(events.filter((e) => e.name === 'message_dequeued').length, 0)
  })

  it('a stream stall abandons the query, so the retry runs at once instead of waiting behind it', async () => {
    let releaseA
    const hang = new Promise((r) => { releaseA = r })
    const h = harness(session, [{ hangBeforeResult: () => hang }, {}])
    const events = capture(session)
    const aDone = session.sendMessage('A')
    await until(() => h.calls.length === 1)
    session._handleStreamStall(session._currentMessageId, false)
    await session.sendMessage('B')
    assert.equal(h.calls.length, 2, 'the retry started without waiting for the stalled query')
    assert.equal(events.filter((e) => e.name === 'message_queued').length, 0)
    releaseA()
    await aDone
    await until(() => !session._isBusy && h.ended.length === 2)
  })

  it('closing the draining query is not reported as a turn error (AbortError on close)', async () => {
    SdkSession.DRAIN_WAIT_MS = 20
    SdkSession.DRAIN_FORCE_GRACE_MS = 1000
    const { linger } = gatedLinger({ abortOnClose: true })
    const h = harness(session, [{ linger }, {}])
    const events = capture(session)
    session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
    const aDone = session.sendMessage('A')
    await aDone
    await until(() => h.ended.length === 2 && !session._isBusy)
    assert.equal(h.closeCalls, 1)
    assert.deepEqual(events.filter((e) => e.name === 'error').map((e) => e.message), [], 'no false error for a turn that succeeded')
    assert.equal(events.filter((e) => e.name === 'result').length, 2)
  })

  describe('when the wait starts', () => {
    it('never closes a lingering query nothing is waiting behind', async () => {
      SdkSession.DRAIN_WAIT_MS = 100
      SdkSession.DRAIN_FORCE_GRACE_MS = 20
      const { linger, release } = gatedLinger()
      const h = harness(session, [{ linger }])
      const aDone = session.sendMessage('A')
      await until(() => session._isBusy === false && session._drainingTurn !== null)
      assert.equal(session._drainingTurn.waitTimer, null, 'no clock runs with nothing queued')
      await new Promise((r) => setTimeout(r, 250))
      assert.equal(h.closeCalls, undefined, 'idle lingering query is left alone')
      assert.equal(session._drainingTurn.waitTimer, null)
      release()
      await aDone
    })

    it('starts at the busy-clear when a message was already queued mid-turn', async () => {
      SdkSession.DRAIN_WAIT_MS = 20
      SdkSession.DRAIN_FORCE_GRACE_MS = 1000
      const { linger } = gatedLinger()
      const h = harness(session, [{ linger, hangBeforeResult: () => { session.sendMessage('B') } }, {}])
      await session.sendMessage('A')
      await until(() => h.ended.length === 2 && !session._isBusy)
      assert.equal(h.closeCalls, 1)
      assert.deepEqual(h.order, ['start-0', 'end-0', 'start-1', 'end-1'])
    })

    it('starts at query creation when busy had cleared and a message already waits', async () => {
      SdkSession.DRAIN_WAIT_MS = 20
      SdkSession.DRAIN_FORCE_GRACE_MS = 1000
      const { linger: hang } = gatedLinger()
      const h = harness(session, [{
        onCall: () => { session._isBusy = false; session.enqueueOutgoingMessage({ prompt: 'B' }) },
        hangBeforeResult: hang,
      }, {}])
      session.sendMessage('A')
      await until(() => h.closeCalls === 1)
      await until(() => h.ended.length >= 1)
    })

    it('does not close the query if the waiting message is gone when the wait ends', async () => {
      SdkSession.DRAIN_WAIT_MS = 40
      SdkSession.DRAIN_FORCE_GRACE_MS = 1000
      const { linger, release } = gatedLinger()
      const h = harness(session, [{ linger }, {}])
      session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
      const aDone = session.sendMessage('A')
      await until(() => session._outgoingQueue.length === 1)
      await session.interrupt()
      await new Promise((r) => setTimeout(r, 120))
      assert.equal(h.closeCalls, undefined)
      release()
      await aDone
    })
  })

  describe('a late loop after a force release', () => {
    it('leaves the successor\'s query handle and drain alone when the old generator finally ends', async () => {
      SdkSession.DRAIN_WAIT_MS = 20
      SdkSession.DRAIN_FORCE_GRACE_MS = 20
      const a = gatedLinger()
      const b = gatedLinger()
      const h = harness(session, [{ linger: a.linger, closeIneffective: true }, { linger: b.linger }])
      session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
      const aDone = session.sendMessage('A')
      // B starts by force release and reaches its own drain (result emitted, generator lingering).
      await until(() => h.calls.length === 2 && session._isBusy === false && session._drainingTurn?.query === h.queries[1])
      assert.equal(h.queryAtCall[1], null, 'the released query handle was dropped before B started')
      assert.equal(h.ended.includes(0), false, 'precondition: A\'s generator is still alive')
      a.release()
      await aDone
      assert.equal(h.ended.includes(0), true)
      assert.equal(session._query, h.queries[1], 'A\'s late finally kept B\'s handle')
      assert.equal(session._drainingTurn?.query, h.queries[1], 'and B\'s drain')
      b.release()
      await until(() => session._drainingTurn === null && session._query === null)
    })
  })

  it('a hard timeout abandons the query, so the retry runs at once', async () => {
    let releaseA
    const hang = new Promise((r) => { releaseA = r })
    const h = harness(session, [{ hangBeforeResult: () => hang }, {}])
    const events = capture(session)
    const aDone = session.sendMessage('A')
    await until(() => h.calls.length === 1)
    session._handleHardTimeout(session._currentMessageId, false)
    await session.sendMessage('B')
    assert.equal(h.calls.length, 2)
    assert.equal(events.filter((e) => e.name === 'message_queued').length, 0)
    releaseA()
    await aDone
    await until(() => !session._isBusy && h.ended.length === 2)
  })

  it('destroy clears both drain timers, including a close already issued', async () => {
    SdkSession.DRAIN_WAIT_MS = 20
    SdkSession.DRAIN_FORCE_GRACE_MS = 40
    const { linger } = gatedLinger()
    const h = harness(session, [{ linger, closeIneffective: true }, {}])
    session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
    session.sendMessage('A')
    await until(() => session._drainingTurn?.forceTimer)
    const drain = session._drainingTurn
    session.destroy()
    assert.equal(drain.waitTimer, null)
    assert.equal(drain.forceTimer, null)
    assert.equal(session._drainingTurn, null)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(h.calls.length, 1, 'the force release did not run after destroy')
  })

  describe('a drain has an end', () => {
    it('closes a query that keeps draining, then runs the follow-up when it ends', async () => {
      SdkSession.DRAIN_WAIT_MS = 30
      SdkSession.DRAIN_FORCE_GRACE_MS = 1000
      const { linger } = gatedLinger() // only close() ends it
      const h = harness(session, [{ linger }, {}])
      session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
      const aDone = session.sendMessage('A')
      await until(() => session._outgoingQueue.length === 1)
      assert.equal(h.closeCalls, undefined, 'not closed before the wait elapses')
      await aDone
      await until(() => h.ended.length === 2 && !session._isBusy)
      assert.equal(h.closeCalls, 1)
      assert.deepEqual(h.order, ['start-0', 'end-0', 'start-1', 'end-1'])
    })

    it('releases the follow-up even when closing the query does not end it', async () => {
      SdkSession.DRAIN_WAIT_MS = 20
      SdkSession.DRAIN_FORCE_GRACE_MS = 20
      const { linger, release } = gatedLinger()
      const h = harness(session, [{ linger, closeIneffective: true }, {}])
      session.once('result', () => { setImmediate(() => session.sendMessage('B')) })
      const aDone = session.sendMessage('A')
      await until(() => h.calls.length === 2)
      assert.equal(h.closeCalls, 1, 'the stuck query was closed first')
      await until(() => h.ended.includes(1) && !session._isBusy)
      assert.equal(h.ended.includes(0), false, 'the stuck generator never ended, yet the session moved on')
      // The late end of the old loop must not disturb the session.
      release()
      await aDone
      assert.equal(session._isBusy, false)
      assert.equal(session._query, null)
      assert.equal(session._drainingTurn, null)
    })
  })
  // #8322: a superseded turn's `finally` must not flush the outgoing queue, which
  // belongs to the turn that superseded it.
  describe('a superseded turn\'s teardown (#8322)', () => {
    it('leaves a follow-up queued behind the successor alone, and the successor sends it exactly once', async () => {
      let releaseA
      let releaseB
      const hangA = new Promise((r) => { releaseA = r })
      const hangB = new Promise((r) => { releaseB = r })
      const h = harness(session, [
        { hangBeforeResult: () => hangA },
        { hangBeforeResult: () => hangB },
        {},
      ])
      const events = capture(session)
      const aDone = session.sendMessage('A')
      await until(() => h.calls.length === 1)
      // A hard timeout abandons A: B starts at once and supersedes it.
      session._handleHardTimeout(session._currentMessageId, false)
      const bDone = session.sendMessage('B')
      await until(() => h.calls.length === 2)
      await session.sendMessage('C') // B is busy: C queues behind it
      assert.equal(session._outgoingQueue.length, 1)
      assert.equal(events.filter((e) => e.name === 'message_queued').length, 1)

      // A's generator finally answers, so A's loop runs to its `finally` while
      // the queue holds C and B is still the busy turn.
      releaseA()
      await aDone
      await new Promise((r) => realSetTimeout(r, 40)) // A flushing C would show by the next tick
      assert.equal(session._isBusy, true, 'B is still the active turn')
      assert.equal(h.calls.length, 2, 'A did not start C')
      assert.equal(session._outgoingQueue.length, 1, 'C is still queued for B')
      assert.equal(events.filter((e) => e.name === 'message_dequeued').length, 0, 'nothing was reported as sent')
      assert.equal(events.filter((e) => e.name === 'message_queued').length, 1, 'and C was not put back on the queue')

      releaseB()
      await bDone
      await until(() => h.calls.length === 3 && !session._isBusy && session._drainingTurn === null)
      assert.equal(h.calls.length, 3, 'C ran once, as its own query')
      const texts = []
      for await (const m of h.calls[2].prompt) texts.push(m.message.content[0].text)
      assert.deepEqual(texts, ['C'])
      const dequeued = events.filter((e) => e.name === 'message_dequeued')
      assert.equal(dequeued.length, 1)
      assert.equal(dequeued[0].reason, 'flush')
      assert.equal(events.filter((e) => e.name === 'message_queued').length, 1)
    })
  })

  // #8322: a generator that lingers after the result with nothing queued behind
  // it. The drain bound is driven with mock timers, so the real values are used.
  describe('a lingering generator after the result (#8322)', () => {
    const spin = () => new Promise((r) => setImmediate(r))
    async function settle(cond, ms = 2000) {
      const deadline = Date.now() + ms
      while (!cond()) {
        if (Date.now() > deadline) throw new Error('settle: condition not met before the deadline')
        await new Promise((r) => realSetTimeout(r, 2))
      }
      await spin()
    }
    const idleAndDraining = (events) => () =>
      events.some((e) => e.name === 'result') && !session._isBusy && session._drainingTurn !== null

    beforeEach(() => {
      mock.timers.enable({ apis: ['setTimeout'] })
    })
    afterEach(() => {
      session.destroy()
      mock.timers.reset()
    })

    it('with nothing queued: the session is idle, the process is left alone however long it lingers, and its handle stays', async () => {
      const { linger, release } = gatedLinger()
      const h = harness(session, [{ linger }])
      const events = capture(session)
      const aDone = session.sendMessage('A')
      await settle(idleAndDraining(events))
      assert.equal(session._isBusy, false)
      assert.equal(session.isRunning, false, 'a client sees the session as idle')
      assert.equal(session._query, h.queries[0], 'the finished turn\'s handle is still set')
      assert.equal(session._drainingTurn.waitTimer, null, 'no clock runs with nothing queued')
      assert.equal(session._drainingTurn.forceTimer, null)

      mock.timers.tick(10 * (SdkSession.DRAIN_WAIT_MS + SdkSession.DRAIN_FORCE_GRACE_MS))
      await spin()
      assert.equal(h.closeCalls, undefined, 'nothing closes it: it stays until it ends on its own')
      assert.equal(session._query, h.queries[0])
      assert.equal(session._isBusy, false)
      assert.equal(h.calls.length, 1)

      release() // the process finally exits
      await aDone
      await settle(() => session._query === null && session._drainingTurn === null)
      assert.equal(events.filter((e) => e.name === 'result').length, 1)
    })

    it('a send made later is held for no longer than the drain wait, then the old query is closed and the send runs once', async () => {
      const { linger } = gatedLinger() // only close() ends it, cleanly, like the installed SDK
      const h = harness(session, [{ linger }, {}])
      const events = capture(session)
      const aDone = session.sendMessage('A')
      await settle(idleAndDraining(events))
      await session.sendMessage('B')
      assert.equal(session._outgoingQueue.length, 1)
      assert.equal(h.calls.length, 1, 'held while the old generator is alive')
      assert.notEqual(session._drainingTurn.waitTimer, null, 'the wait started with the send')

      mock.timers.tick(SdkSession.DRAIN_WAIT_MS - 1)
      await spin()
      assert.equal(h.closeCalls, undefined, 'not closed before the wait elapses')
      assert.equal(h.calls.length, 1)

      mock.timers.tick(1)
      await settle(() => h.calls.length === 2 && !session._isBusy)
      assert.equal(h.closeCalls, 1, 'the old query was closed at the bound')
      assert.deepEqual(h.order.slice(0, 3), ['start-0', 'end-0', 'start-1'], 'the follow-up started only after the old generator ended')
      await aDone

      mock.timers.tick(10 * (SdkSession.DRAIN_WAIT_MS + SdkSession.DRAIN_FORCE_GRACE_MS))
      await spin()
      assert.equal(h.calls.length, 2, 'the send ran exactly once')
      assert.equal(events.filter((e) => e.name === 'message_dequeued').length, 1)
      assert.equal(events.filter((e) => e.name === 'result').length, 2)
      assert.equal(session._query, null)
      assert.equal(session._drainingTurn, null)
    })

    it('a send made later still runs once, within the wait plus the grace, when closing the query does not end it', async () => {
      const { linger, release } = gatedLinger()
      const h = harness(session, [{ linger, closeIneffective: true }, {}])
      const events = capture(session)
      const aDone = session.sendMessage('A')
      await settle(idleAndDraining(events))
      await session.sendMessage('B')

      mock.timers.tick(SdkSession.DRAIN_WAIT_MS)
      await spin()
      assert.equal(h.closeCalls, 1, 'closed at the wait bound')
      assert.equal(h.calls.length, 1, 'but the generator did not end, so the send still waits')

      mock.timers.tick(SdkSession.DRAIN_FORCE_GRACE_MS - 1)
      await spin()
      assert.equal(h.calls.length, 1)

      mock.timers.tick(1)
      await settle(() => h.calls.length === 2 && !session._isBusy)
      assert.equal(h.ended.includes(0), false, 'the stuck generator never ended, yet the send ran')

      release() // the stuck process finally exits
      await aDone
      await settle(() => h.ended.includes(0))
      mock.timers.tick(10 * (SdkSession.DRAIN_WAIT_MS + SdkSession.DRAIN_FORCE_GRACE_MS))
      await spin()
      assert.equal(h.calls.length, 2, 'the send ran exactly once')
      assert.equal(events.filter((e) => e.name === 'message_dequeued').length, 1)
      assert.equal(events.filter((e) => e.name === 'result').length, 2)
    })

    // A follow-up that arrives once the result is already older than the whole
    // wait does not wait again: the clock is a plain variable the test moves.
    describe('a send made after the wait was already spent (#8322)', () => {
      const WAIT = () => SdkSession.DRAIN_WAIT_MS
      const GRACE = () => SdkSession.DRAIN_FORCE_GRACE_MS
      let clock
      beforeEach(() => {
        clock = 1_000_000
        session._now = () => clock
      })

      it('closes the old query at once, with no timer advance, and the follow-up starts when the generator ends', async () => {
        const { linger } = gatedLinger()
        const h = harness(session, [{ linger }, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += WAIT() + 5_000
        await session.sendMessage('B')
        assert.equal(h.closeCalls, 1, 'closed during the send itself')
        assert.equal(session._drainingTurn?.waitTimer ?? null, null, 'no wait timer was needed')
        await settle(() => h.calls.length === 2 && !session._isBusy)
        assert.deepEqual(h.order.slice(0, 3), ['start-0', 'end-0', 'start-1'])
        await aDone
        assert.equal(events.filter((e) => e.name === 'message_dequeued').length, 1)
        assert.equal(events.filter((e) => e.name === 'result').length, 2)
        assert.equal(session._drainingTurn, null)
      })

      it('still starts the follow-up after the force grace when closing does not end the generator', async () => {
        const { linger, release } = gatedLinger()
        const h = harness(session, [{ linger, closeIneffective: true }, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += WAIT()
        await session.sendMessage('B')
        assert.equal(h.closeCalls, 1)
        assert.notEqual(session._drainingTurn.forceTimer, null, 'the force timer is armed on the immediate path')
        mock.timers.tick(GRACE() - 1)
        await spin()
        assert.equal(h.calls.length, 1, 'held until the grace is over')
        mock.timers.tick(1)
        await settle(() => h.calls.length === 2 && !session._isBusy)
        assert.equal(h.ended.includes(0), false, 'the stuck generator never ended, yet the send ran')
        release()
        await aDone
        await settle(() => h.ended.includes(0))
        mock.timers.tick(10 * (WAIT() + GRACE()))
        await spin()
        assert.equal(h.calls.length, 2, 'the send ran exactly once')
        assert.equal(h.closeCalls, 1, 'the old query was closed once')
      })

      it('a result 1 ms younger than the wait keeps the full wait from the send', async () => {
        const { linger } = gatedLinger()
        const h = harness(session, [{ linger }, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += WAIT() - 1
        await session.sendMessage('B')
        assert.equal(h.closeCalls, undefined, 'not closed at the send')
        assert.notEqual(session._drainingTurn.waitTimer, null)
        mock.timers.tick(WAIT() - 1)
        await spin()
        assert.equal(h.closeCalls, undefined, 'not closed before the full wait from arming')
        mock.timers.tick(1)
        await settle(() => h.calls.length === 2 && !session._isBusy)
        assert.equal(h.closeCalls, 1)
        await aDone
      })

      it('a result exactly as old as the wait counts as spent: the boundary closes at once', async () => {
        const { linger } = gatedLinger()
        const h = harness(session, [{ linger }, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += WAIT()
        await session.sendMessage('B')
        assert.equal(h.closeCalls, 1, 'a timer armed now would fire after the whole wait, which the result already sat through')
        await settle(() => h.calls.length === 2 && !session._isBusy)
        await aDone
      })

      it('the clock starts at the first end of the turn: a later clear of the same drain does not restart it', async () => {
        const { linger } = gatedLinger()
        const h = harness(session, [{ linger }, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        const stampedAt = clock
        clock += 5_000
        session._clearMessageState() // a second clear reaches the same live drain
        clock = stampedAt + WAIT()
        await session.sendMessage('B')
        assert.equal(h.closeCalls, 1, 'age is counted from the first end, so the old query closes at once')
        await settle(() => h.calls.length === 2 && !session._isBusy)
        await aDone
      })

      it('a lingering generator with nothing queued is never closed and no timer is armed, however old the result', async () => {
        const { linger, release } = gatedLinger()
        const h = harness(session, [{ linger }])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += 100 * WAIT()
        mock.timers.tick(10 * (WAIT() + GRACE()))
        await spin()
        assert.equal(h.closeCalls, undefined)
        assert.equal(session._drainingTurn.waitTimer, null)
        assert.equal(session._drainingTurn.forceTimer, null)
        release()
        await aDone
      })

      it('a message queued while the turn was busy still waits the full wait after busy clears', async () => {
        const { linger } = gatedLinger()
        const h = harness(session, [{
          linger,
          // time passes before the result; the wait must count from the result, not from query creation
          hangBeforeResult: () => { clock += 5 * WAIT(); session.sendMessage('B') },
        }, {}])
        const aDone = session.sendMessage('A')
        await settle(() => session._drainingTurn !== null && !session._isBusy)
        assert.equal(h.closeCalls, undefined, 'not closed at busy-clear')
        assert.notEqual(session._drainingTurn.waitTimer, null)
        mock.timers.tick(WAIT() - 1)
        await spin()
        assert.equal(h.closeCalls, undefined)
        mock.timers.tick(1)
        await settle(() => h.ended.length === 2 && !session._isBusy)
        assert.equal(h.closeCalls, 1)
        await aDone
      })

      it('a message that waited while busy had already cleared before the query existed keeps the full wait', async () => {
        const { linger: hang } = gatedLinger()
        const h = harness(session, [{
          onCall: () => { session._isBusy = false; session.enqueueOutgoingMessage({ prompt: 'B' }); clock += 5 * WAIT() },
          hangBeforeResult: hang,
        }, {}])
        session.sendMessage('A')
        await settle(() => session._drainingTurn !== null && session._drainingTurn.waitTimer !== null)
        assert.equal(h.closeCalls, undefined, 'no result existed yet, so no early close')
        mock.timers.tick(WAIT())
        await settle(() => h.closeCalls === 1)
        await settle(() => h.ended.length >= 1)
      })

      it('two follow-ups behind a long-lingering generator run once each, in order', async () => {
        const { linger } = gatedLinger()
        const h = harness(session, [{ linger }, {}, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += 3 * WAIT()
        await session.sendMessage('B')
        await session.sendMessage('C')
        await settle(() => h.calls.length === 3 && !session._isBusy)
        await aDone
        assert.equal(h.closeCalls, 1, 'the old query was closed once')
        assert.deepEqual(h.order, ['start-0', 'end-0', 'start-1', 'end-1', 'start-2', 'end-2'])
        const texts = []
        for (const call of h.calls.slice(1)) {
          for await (const m of call.prompt) texts.push(m.message.content[0].text)
        }
        assert.deepEqual(texts, ['B', 'C'])
        mock.timers.tick(10 * (WAIT() + GRACE()))
        await spin()
        assert.equal(h.calls.length, 3, 'nothing ran twice')
      })

      it('an interrupt after the immediate close drops the follow-up and leaves no timer armed', async () => {
        const { linger, release } = gatedLinger()
        const h = harness(session, [{ linger, closeIneffective: true }, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += 2 * WAIT()
        await session.sendMessage('B')
        assert.equal(h.closeCalls, 1)
        await session.interrupt()
        assert.equal(session._outgoingQueue.length, 0)
        mock.timers.tick(10 * (WAIT() + GRACE()))
        await spin()
        assert.equal(h.calls.length, 1, 'the cancelled follow-up never started')
        assert.equal(session._drainingTurn?.forceTimer ?? null, null)
        release()
        await aDone
      })

      it('destroy after the immediate close starts nothing and leaves no drain or timer', async () => {
        const { linger, release } = gatedLinger()
        const h = harness(session, [{ linger, closeIneffective: true }, {}])
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        clock += 2 * WAIT()
        await session.sendMessage('B')
        assert.equal(h.closeCalls, 1)
        const drain = session._drainingTurn
        session.destroy()
        const closesAtDestroy = h.closeCalls // destroy closes the live query itself
        assert.equal(session._drainingTurn, null)
        assert.equal(drain.waitTimer, null)
        assert.equal(drain.forceTimer, null, 'the force timer was cleared')
        mock.timers.tick(10 * (WAIT() + GRACE()))
        await spin()
        assert.equal(h.calls.length, 1)
        assert.equal(h.closeCalls, closesAtDestroy, 'no timer closes anything after destroy')
        release()
        await aDone
      })

      it('a close that throws warns the same way and the force timer still releases the follow-up', async () => {
        const { linger, release } = gatedLinger()
        const h = harness(session, [{ linger }, {}])
        const warns = []
        const sink = () => {}
        const events = capture(session)
        const aDone = session.sendMessage('A')
        await settle(idleAndDraining(events))
        session._log = { warn: (m) => warns.push(String(m)), info: sink, error: sink, debug: sink }
        h.queries[0].close = () => { throw new Error('close exploded') }
        clock += WAIT()
        await session.sendMessage('B')
        assert.ok(warns.some((m) => m.includes('Query close after result failed: close exploded')), 'the close failure is warned about, as on the timer path')
        assert.equal(h.calls.length, 1)
        mock.timers.tick(GRACE() - 1)
        await spin()
        assert.equal(h.calls.length, 1)
        mock.timers.tick(1)
        await settle(() => h.calls.length === 2 && !session._isBusy)
        release()
        await aDone
      })
    })
  })
})
