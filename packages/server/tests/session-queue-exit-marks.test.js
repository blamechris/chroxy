import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, promises as fsPromises } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { NOT_SENT_REASONS } from '../src/session-message-history.js'
import { BaseSession } from '../src/base-session.js'
import { notSentClientMessageIds, cancelledClientMessageIds, droppedClientMessageIds, droppedNotSentEntries, replayHistory } from '../src/ws-history.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { ServerOutgoingQueueSnapshotSchema } from '@chroxy/protocol'

/**
 * #9824 -- a follow-up that leaves the outgoing queue WITHOUT reaching the provider is
 * marked on its history entry with its own reason, and the mark is written before the
 * `message_dequeued` frame goes out (so a second page and every rebuild agree):
 *   - cancelled (or edited) by hand   -> `cancelled`: kept in the history, never replayed
 *   - its turn failed to start        -> `start_failed`: replayed marked "not sent"
 *   - its admission refused at flush  -> `refused`: replayed marked "not sent"
 * A follow-up that DID run (flushed) carries no reason at all, and a Stop is still
 * `interrupted`.
 *
 * Every SessionManager here uses a temp stateFilePath (#4633).
 */

let tmpDir
function tmpStateFile() {
  if (!tmpDir) tmpDir = mkdtempSync(join(tmpdir(), 'queue-exit-marks-'))
  return join(tmpDir, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }) })

async function cleanupManager(mgr) {
  mgr.destroyAll()
  // destroyAll cancels queued persists, but an async write may still own the temp dir.
  await mgr._persistence.whenIdle()
}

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

  destroy() {}

  completeTurn() {
    this._isBusy = false
    this.dequeueNextOutgoing()
  }
}

const tick = () => new Promise((resolve) => process.nextTick(resolve))
const turn = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

function makeBusySession(mgr, sid) {
  const session = new FakeSession()
  mgr._sessions.set(sid, { session, name: sid, cwd: '/tmp' })
  mgr._wireSessionEvents(sid, session)
  mgr.recordUserInput(sid, 'hold the turn', 'u-hold')
  session.sendMessage('hold the turn', undefined, { clientMessageId: 'u-hold' })
  return session
}

function queueFollowUp(mgr, session, sid, id, text, sendOptions = {}) {
  mgr.recordUserInput(sid, text, id)
  session.sendMessage(text, undefined, { clientMessageId: id, ...sendOptions })
}

const userEntries = (mgr, sid) => mgr.getHistory(sid).filter((e) => e.type === 'message' && e.messageType === 'user_input')
const reasonOf = (mgr, sid, id) => userEntries(mgr, sid).find((e) => e.messageId === id)?.notSentReason

describe('a follow-up that left the queue without reaching the provider is marked (#9824)', () => {
  let mgr
  beforeEach(() => { mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() }) })
  afterEach(async () => { await cleanupManager(mgr) })

  it('cancelled by hand: marked `cancelled`, before the frame goes out, and the frame is still `cancelled`', () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-cancel', 'not wanted')
    const seen = []
    mgr.on('session_event', ({ event, data }) => {
      if (event === 'message_dequeued') seen.push({ reasonAtEmit: reasonOf(mgr, 's1', data.clientMessageId), wire: data.reason })
    })
    assert.equal(session.cancelQueuedMessage('q-cancel'), true)
    assert.deepEqual(seen, [{ reasonAtEmit: 'cancelled', wire: 'cancelled' }])
    assert.equal(reasonOf(mgr, 's1', 'q-cancel'), 'cancelled')
  })

  it('its turn failed to start: every held follow-up is marked `start_failed`', () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-a', 'one')
    queueFollowUp(mgr, session, 's1', 'q-b', 'two')
    // What a provider does when the start it held sends for fails (acp `_failHeldSends`).
    assert.equal(session.clearOutgoingQueue({ reason: 'cancelled' }), 2)
    assert.equal(reasonOf(mgr, 's1', 'q-a'), 'start_failed')
    assert.equal(reasonOf(mgr, 's1', 'q-b'), 'start_failed')
  })

  it('refused when it came to be sent: marked `refused`, and nothing is sent', async () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-refused', 'refused at flush', { admitAtFlush: () => false })
    session.completeTurn()
    await tick()
    assert.equal(reasonOf(mgr, 's1', 'q-refused'), 'refused')
    assert.deepEqual(session.sent.map((s) => s.sendOptions.clientMessageId), ['u-hold'])
  })

  it('a Stop is still `interrupted`', () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-stop', 'discarded')
    assert.equal(session.clearOutgoingQueue(), 1)
    assert.equal(reasonOf(mgr, 's1', 'q-stop'), 'interrupted')
  })

  it('a follow-up that DID run carries no reason, however the queue around it was emptied', async () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-ran', 'goes out')
    queueFollowUp(mgr, session, 's1', 'q-cancel', 'cancelled')
    queueFollowUp(mgr, session, 's1', 'q-late', 'cleared after the first ran')
    assert.equal(session.cancelQueuedMessage('q-cancel'), true)
    session.completeTurn()
    await tick()
    assert.deepEqual(session.sent.map((s) => s.sendOptions.clientMessageId), ['u-hold', 'q-ran'])
    assert.equal(session.clearOutgoingQueue({ reason: 'cancelled' }), 1)
    const ran = userEntries(mgr, 's1').find((e) => e.messageId === 'q-ran')
    assert.equal('notSentReason' in ran, false, 'the follow-up the provider received has no reason')
    assert.equal(reasonOf(mgr, 's1', 'u-hold'), undefined)
    assert.equal(reasonOf(mgr, 's1', 'q-cancel'), 'cancelled')
    assert.equal(reasonOf(mgr, 's1', 'q-late'), 'start_failed')
  })

  it('a cancel that finds nothing (already flushed, unknown id) marks nothing and emits nothing', async () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-ran', 'goes out')
    session.completeTurn()
    await tick()
    let dequeues = 0
    mgr.on('session_event', ({ event }) => { if (event === 'message_dequeued') dequeues++ })
    assert.equal(session.cancelQueuedMessage('q-ran'), false)
    assert.equal(session.cancelQueuedMessage('ghost'), false)
    assert.equal(dequeues, 0)
    assert.equal(reasonOf(mgr, 's1', 'q-ran'), undefined)
  })

  it('the new reasons are known to the history, so a restore keeps them', () => {
    for (const reason of ['interrupted', 'cancelled', 'start_failed', 'refused']) {
      assert.ok(NOT_SENT_REASONS.includes(reason), reason)
    }
  })
})

describe('the snapshot keeps a Stop discard and every other exit apart (#9824)', () => {
  const entry = (id, reason) => ({ type: 'message', messageType: 'user_input', content: id, messageId: id, ...(reason ? { notSentReason: reason } : {}) })

  it('notSentClientMessageIds names Stop discards and unknown reasons; cancelled and dropped ids are apart', () => {
    const history = [
      entry('stop', 'interrupted'),
      entry('hand', 'cancelled'),
      entry('start', 'start_failed'),
      entry('refused', 'refused'),
      entry('odd', 'unknown'),
      entry('ran'),
    ]
    assert.deepEqual(notSentClientMessageIds(history), ['stop', 'odd'])
    assert.deepEqual(cancelledClientMessageIds(history), ['hand'])
    assert.deepEqual(droppedClientMessageIds(history), ['start', 'refused'])
    assert.deepEqual(droppedNotSentEntries(history), [
      { clientMessageId: 'start', reason: 'start_failed' },
      { clientMessageId: 'refused', reason: 'refused' },
    ])
    assert.deepEqual(droppedNotSentEntries(undefined), [])
    assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse({
      type: 'outgoing_queue_snapshot', sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
      droppedClientMessageIds: ['start', 'refused'], droppedNotSent: droppedNotSentEntries(history),
    }).success, true)
    assert.deepEqual(cancelledClientMessageIds(undefined), [])
  })

  it('the frame carries the new field only when there is something to name, and satisfies its schema', async () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    try {
      const session = makeBusySession(mgr, 's1')
      queueFollowUp(mgr, session, 's1', 'q-hand', 'cancelled by the person')
      queueFollowUp(mgr, session, 's1', 'q-stop', 'discarded by a Stop')
      session.cancelQueuedMessage('q-hand')
      const snapshotFor = async () => {
        const sent = []
        const ws = { readyState: 1, send() {}, close() {} }
        const ctx = {
          sessionManager: mgr,
          clients: new Map([[ws, { id: 'c1', activeSessionId: 's1' }]]),
          send: (_ws, payload) => sent.push(payload),
          permissions: null,
        }
        replayHistory(ctx, ws, 's1', {})
        await turn()
        return sent.find((m) => m.type === 'outgoing_queue_snapshot')
      }
      let snap = await snapshotFor()
      assert.deepEqual(snap.cancelledClientMessageIds, ['q-hand'])
      assert.equal('droppedClientMessageIds' in snap, false)
      assert.equal('notSentClientMessageIds' in snap, false)
      assert.deepEqual(snap.queuedClientMessageIds, ['q-stop'])
      assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse(snap).success, true)
      assert.deepEqual(ServerOutgoingQueueSnapshotSchema.safeParse(snap).data.cancelledClientMessageIds, ['q-hand'])
      session.clearOutgoingQueue()
      snap = await snapshotFor()
      assert.deepEqual(snap.notSentClientMessageIds, ['q-stop'])
      assert.deepEqual(snap.cancelledClientMessageIds, ['q-hand'])
    } finally {
      await cleanupManager(mgr)
    }
  })
})

describe('the snapshot names each dropped follow-up\'s reason (#9981)', () => {
  it('a real refused and a real start_failed travel with their own reasons beside the legacy id list', async () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    try {
      const session = makeBusySession(mgr, 's1')
      queueFollowUp(mgr, session, 's1', 'q-refused', 'refused at flush', { admitAtFlush: () => false })
      session.completeTurn()
      await tick()
      const hold = makeBusySession(mgr, 's2')
      queueFollowUp(mgr, hold, 's2', 'q-start', 'start failed')
      hold.clearOutgoingQueue({ reason: 'cancelled' })
      const snapFor = async (sid) => {
        const sent = []
        const ws = { readyState: 1, send() {}, close() {} }
        replayHistory({ sessionManager: mgr, clients: new Map([[ws, { id: 'c1', activeSessionId: sid }]]), send: (_w, p) => sent.push(p), permissions: null }, ws, sid, {})
        await turn()
        return sent.find((m) => m.type === 'outgoing_queue_snapshot')
      }
      const refused = await snapFor('s1')
      assert.deepEqual(refused.droppedClientMessageIds, ['q-refused'])
      assert.deepEqual(refused.droppedNotSent, [{ clientMessageId: 'q-refused', reason: 'refused', origin: 'user' }])
      assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse(refused).success, true)
      const started = await snapFor('s2')
      assert.deepEqual(started.droppedNotSent, [{ clientMessageId: 'q-start', reason: 'start_failed', origin: 'user' }])
      assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse(started).success, true)
    } finally {
      await cleanupManager(mgr)
    }
  })
})

describe('a replay never brings back a follow-up the person cancelled by hand (#9824)', () => {
  let mgr
  beforeEach(() => { mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() }) })
  afterEach(async () => { await cleanupManager(mgr) })

  async function replay(cursor) {
    const sent = []
    const ws = { readyState: 1, send() {}, close() {} }
    const ctx = {
      sessionManager: mgr,
      clients: new Map([[ws, { id: 'c1', activeSessionId: 's1', ...(cursor === undefined ? {} : { historyCursors: { s1: cursor } }) }]]),
      send: (_ws, payload) => sent.push(payload),
      permissions: null,
    }
    replayHistory(ctx, ws, 's1', {})
    await turn()
    return sent
  }
  const userFrames = (sent) => sent.filter((m) => m.type === 'message' && m.messageType === 'user_input').map((m) => [m.messageId, m.notSentReason])

  it('the hand-cancelled entry is not replayed (full replay and incremental), the dropped ones are, marked; the history keeps all of them', async () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-hand', 'cancelled by the person')
    session.cancelQueuedMessage('q-hand')
    queueFollowUp(mgr, session, 's1', 'q-start', 'start failed')
    queueFollowUp(mgr, session, 's1', 'q-refused', 'refused', { admitAtFlush: () => false })
    session.clearOutgoingQueue({ reason: 'cancelled' }) // q-start and q-refused: the start failed
    assert.deepEqual(userFrames(await replay()), [['u-hold', undefined], ['q-start', 'start_failed'], ['q-refused', 'start_failed']])
    assert.deepEqual(userFrames(await replay(0)), [['u-hold', undefined], ['q-start', 'start_failed'], ['q-refused', 'start_failed']])
    assert.equal(userEntries(mgr, 's1').find((e) => e.messageId === 'q-hand').notSentReason, 'cancelled', 'the saved history still holds the entry')
  })

  it('the dequeued frame says whether the daemon dropped it: only start_failed and refused carry a reason', () => {
    const frameFor = (data) => new EventNormalizer().normalize('message_dequeued', data, { sessionId: 's1' }).messages[0].msg
    assert.equal('notSentReason' in frameFor({ clientMessageId: 'a', queueLength: 0, reason: 'cancelled', notSentReason: 'cancelled' }), false)
    assert.equal(frameFor({ clientMessageId: 'a', queueLength: 0, reason: 'cancelled', notSentReason: 'start_failed' }).notSentReason, 'start_failed')
    assert.equal(frameFor({ clientMessageId: 'a', queueLength: 0, reason: 'cancelled', notSentReason: 'refused' }).notSentReason, 'refused')
    assert.equal('notSentReason' in frameFor({ clientMessageId: 'a', queueLength: 0, reason: 'flush', notSentReason: 'start_failed' }), false)
    assert.equal('notSentReason' in frameFor({ clientMessageId: 'a', queueLength: 0, reason: 'interrupted' }), false)
  })
})

describe('test cleanup (#10216)', () => {
  it('waits for a pending async state write before allowing the temp directory to be removed', async () => {
    const mgr = new SessionManager({ skipPreflight: true, stateFilePath: tmpStateFile() })
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    mgr._persistence._asyncWriteOptions = { _fs: {
      ...fsPromises,
      async writeFile(...args) {
        started.resolve()
        await gate.promise
        return fsPromises.writeFile(...args)
      },
    } }
    let cleanedUp = false
    let cleanup
    try {
      const session = makeBusySession(mgr, 's1')
      queueFollowUp(mgr, session, 's1', 'q-held', 'holds an async state write')
      await started.promise
      assert.ok(mgr._persistence._inFlight, 'the queue change started a real async persist')
      cleanup = cleanupManager(mgr).then(() => { cleanedUp = true })
      await tick()
      assert.equal(cleanedUp, false, 'cleanup must not finish while the state write is held')
      gate.resolve()
      await cleanup
      assert.equal(mgr._persistence._inFlight, null, 'no write can race temp directory removal')
    } finally {
      gate.resolve()
      await cleanup
      await mgr._persistence.whenIdle()
      mgr.destroyAll()
    }
  })
})
