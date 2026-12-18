import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, withRetainedPermissionOutcomes } from '../src/session-manager.js'
import { SessionMessageHistory } from '../src/session-message-history.js'
import { BaseSession } from '../src/base-session.js'
import { replayHistory } from '../src/ws-history.js'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { createMockSessionManager, nsCtx } from './test-helpers.js'
import { ServerMessageSchema } from '@chroxy/protocol'

/**
 * #9795 -- a follow-up a Stop discarded from the queue was recorded as a user
 * message when it was admitted. The history entry is marked `notSentReason:
 * 'interrupted'`, and the mark travels with the entry on every replay and into the
 * persisted state, so a rebuild can show it as "Not sent" instead of as a message
 * that was sent and never answered.
 *
 * Every SessionManager here uses a temp stateFilePath (#4633).
 */

let tmpDir
function tmpStateFile() {
  if (!tmpDir) tmpDir = mkdtempSync(join(tmpdir(), 'not-sent-mark-'))
  return join(tmpDir, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }) })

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

/** A session under a real manager, wired the production way, held busy by one running turn. */
function makeBusySession(mgr, sid) {
  const session = new FakeSession()
  mgr._sessions.set(sid, { session, name: sid, cwd: '/tmp' })
  mgr._wireSessionEvents(sid, session)
  mgr.recordUserInput(sid, 'hold the turn', 'u-hold')
  session.sendMessage('hold the turn', undefined, { clientMessageId: 'u-hold' })
  return session
}

/** What the input handler does for a send-while-busy: record the user message, then queue it. */
function queueFollowUp(mgr, session, sid, id, text) {
  mgr.recordUserInput(sid, text, id)
  session.sendMessage(text, undefined, { clientMessageId: id })
}

const userEntries = (mgr, sid) => mgr.getHistory(sid).filter((e) => e.type === 'message' && e.messageType === 'user_input')
const reasonOf = (mgr, sid, id) => userEntries(mgr, sid).find((e) => e.messageId === id)?.notSentReason

describe('a Stop marks the follow-ups it discarded in the history (#9795)', () => {
  let mgr
  beforeEach(() => { mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() }) })
  afterEach(() => { mgr.destroyAll() })

  it('marks an interrupted follow-up and nothing else; a flushed and a cancelled one are left as they were', async () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-flush', 'goes out')
    queueFollowUp(mgr, session, 's1', 'q-cancel', 'cancelled by the person')
    queueFollowUp(mgr, session, 's1', 'q-stop-1', 'discarded one')
    queueFollowUp(mgr, session, 's1', 'q-stop-2', 'discarded two')
    assert.equal(session.cancelQueuedMessage('q-cancel'), true)
    session.completeTurn() // the turn ends: the head of the queue is flushed
    await tick()
    assert.deepEqual(session.sent.map((s) => s.sendOptions.clientMessageId), ['u-hold', 'q-flush'])
    assert.equal(session.clearOutgoingQueue(), 2) // the Stop

    assert.equal(reasonOf(mgr, 's1', 'q-stop-1'), 'interrupted')
    assert.equal(reasonOf(mgr, 's1', 'q-stop-2'), 'interrupted')
    assert.equal(reasonOf(mgr, 's1', 'q-flush'), undefined, 'a flushed follow-up was sent')
    assert.equal(reasonOf(mgr, 's1', 'q-cancel'), undefined, 'a cancelled follow-up is recorded as it always was')
    assert.equal(reasonOf(mgr, 's1', 'u-hold'), undefined)
    // The record of a cancelled follow-up is a plain user message: no mark of any kind.
    const cancelled = userEntries(mgr, 's1').find((e) => e.messageId === 'q-cancel')
    assert.deepEqual(Object.keys(cancelled).sort(), ['_seq', 'content', 'messageId', 'messageType', 'timestamp', 'tool', 'options', 'type'].sort())
  })

  it('a clear that is not a Stop (reason cancelled) marks nothing', () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-1', 'one')
    assert.equal(session.clearOutgoingQueue({ reason: 'cancelled' }), 1)
    assert.equal(reasonOf(mgr, 's1', 'q-1'), undefined)
  })

  it('a message with no entry in the history (never recorded) is a quiet no-op', () => {
    const session = makeBusySession(mgr, 's1')
    session.sendMessage('never recorded', undefined, { clientMessageId: 'q-ghost' })
    assert.doesNotThrow(() => session.clearOutgoingQueue())
    assert.equal(reasonOf(mgr, 's1', 'q-ghost'), undefined)
  })

  it('marks the newest entry with the id, and a repeat is idempotent', () => {
    const h = new SessionMessageHistory()
    h.recordUserInput('s1', 'a', undefined, 'same')
    h.recordUserInput('s1', 'b', undefined, 'same')
    assert.equal(h.markUserInputNotSent('s1', 'same', 'interrupted'), true)
    assert.equal(h.markUserInputNotSent('s1', 'same', 'interrupted'), false)
    const [first, second] = h.getHistory('s1')
    assert.equal(first.notSentReason, undefined)
    assert.equal(second.notSentReason, 'interrupted')
    assert.equal(h.markUserInputNotSent('s1', '', 'interrupted'), false)
    assert.equal(h.markUserInputNotSent('s1', 'same', ''), false)
    assert.equal(h.markUserInputNotSent('nope', 'same', 'interrupted'), false)
  })
})

describe('the mark is replayed on every replay path (#9795)', () => {
  let mgr
  beforeEach(() => { mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() }) })
  afterEach(() => { mgr.destroyAll() })

  function stopped() {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-stop', 'discarded follow-up')
    session.clearOutgoingQueue()
  }

  async function replay(opts, cursor) {
    const sent = []
    const ws = { readyState: 1, send() {}, close() {} }
    const ctx = {
      sessionManager: mgr,
      clients: new Map([[ws, { id: 'c1', activeSessionId: 's1', ...(cursor === undefined ? {} : { historyCursors: { s1: cursor } }) }]]),
      send: (_ws, payload) => sent.push(payload),
      permissions: null,
    }
    replayHistory(ctx, ws, 's1', opts)
    await turn()
    return sent
  }

  const frameFor = (sent, id) => sent.find((m) => m.type === 'message' && m.messageId === id)

  it('connect (no cursor): the follow-up arrives marked, an ordinary one does not', async () => {
    stopped()
    const sent = await replay({})
    const frame = frameFor(sent, 'q-stop')
    assert.equal(frame.notSentReason, 'interrupted')
    assert.equal(frame.messageType, 'user_input')
    assert.equal(frame.content, 'discarded follow-up')
    assert.equal(typeof frame.historySeq, 'number')
    assert.equal('notSentReason' in frameFor(sent, 'u-hold'), false)
  })

  it('session switch (forceFull, however far the cursor lags): the follow-up arrives marked', async () => {
    stopped()
    const sent = await replay({ forceFull: true }, 99)
    assert.equal(sent[0].type, 'history_replay_start')
    assert.equal(sent[0].fullHistory, true)
    assert.equal(frameFor(sent, 'q-stop').notSentReason, 'interrupted')
  })

  it('a cursor behind the entry (an incremental replay) delivers it marked', async () => {
    stopped()
    const before = frameFor(await replay({}), 'u-hold').historySeq
    const sent = await replay({}, before)
    assert.equal(sent[0].fullHistory, false)
    assert.equal(frameFor(sent, 'q-stop').notSentReason, 'interrupted')
    assert.equal(frameFor(sent, 'u-hold'), undefined, 'the cursor holds the ordinary entry back')
  })

  it('Sync Full History from the ring buffer: the follow-up arrives marked', async () => {
    stopped()
    const sent = []
    const { manager } = createMockSessionManager([{ id: 's1', name: 's1', cwd: '/tmp' }])
    manager.getFullHistoryAsync = async (sid) => mgr.getFullHistoryAsync(sid)
    const ws = { readyState: 1, bufferedAmount: 0 }
    const ctx = nsCtx({
      send: (_t, m) => sent.push(m),
      sessionManager: manager,
      reseedActiveAgents: () => {},
      resendPendingQuestions: () => {},
      resendPendingPermissions: () => {},
      sendOutgoingQueueSnapshot: () => {},
    })
    await conversationHandlers.request_full_history(ws, { id: 'c1', activeSessionId: 's1' }, { type: 'request_full_history' }, ctx)
    await turn()
    assert.equal(frameFor(sent, 'q-stop').notSentReason, 'interrupted')
  })

  it('Sync Full History from the provider transcript: the daemon-written mark is kept, in order, with no ring seq', () => {
    stopped()
    const transcript = [
      { type: 'user_input', content: 'hold the turn', timestamp: 1 },
      { type: 'response', content: 'WAITING', timestamp: 2 },
    ]
    const ring = mgr.getHistory('s1').map((e) => ({ ...e, timestamp: e.messageId === 'q-stop' ? 1.5 : e.timestamp }))
    const merged = withRetainedPermissionOutcomes(transcript, ring, false)
    assert.deepEqual(merged.map((e) => e.content), ['hold the turn', 'discarded follow-up', 'WAITING'])
    const kept = merged[1]
    assert.equal(kept.notSentReason, 'interrupted')
    assert.equal(kept.messageId, 'q-stop')
    assert.equal('_seq' in kept, false, 'a ring seq would advertise a cursor the client never received')
    // Nothing marked, nothing added (the same slice comes back).
    assert.equal(withRetainedPermissionOutcomes(transcript, [{ type: 'message', messageType: 'user_input', content: 'x', timestamp: 3, messageId: 'x' }], false), transcript)
  })

  it('the frame satisfies the wire schema, and so does one without the mark', async () => {
    stopped()
    const sent = await replay({})
    for (const id of ['q-stop', 'u-hold']) {
      const { sessionId: _s, ...frame } = frameFor(sent, id)
      assert.equal(ServerMessageSchema.safeParse(frame).success, true, id)
    }
  })
})

describe('the mark survives a daemon restart (#9795)', () => {
  it('is written to the state file and restored with the entry; an older file without it restores unchanged', () => {
    const stateFile = tmpStateFile()
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: stateFile })
    let restored
    let restoredOld
    try {
      const session = makeBusySession(mgr, 's1')
      queueFollowUp(mgr, session, 's1', 'q-stop', 'discarded follow-up')
      session.clearOutgoingQueue()
      mgr.destroyAll()

      const written = JSON.parse(readFileSync(stateFile, 'utf8'))
      const saved = written.sessions[0].history.filter((e) => e.messageType === 'user_input')
      assert.deepEqual(saved.map((e) => [e.messageId, e.notSentReason]), [['u-hold', undefined], ['q-stop', 'interrupted']])

      restored = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: stateFile })
      const sid = restored.restoreState()
      assert.equal(reasonOf(restored, sid, 'q-stop'), 'interrupted', 'the restarted daemon still says it was not sent')
      assert.equal(reasonOf(restored, sid, 'u-hold'), undefined)

      // A file written before this change has no mark: the entry restores as the ordinary message it was.
      for (const s of written.sessions) for (const e of s.history) delete e.notSentReason
      const oldFile = tmpStateFile()
      writeFileSync(oldFile, JSON.stringify(written))
      restoredOld = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: oldFile })
      const oldSid = restoredOld.restoreState()
      assert.equal(userEntries(restoredOld, oldSid).some((e) => e.messageId === 'q-stop' && e.content === 'discarded follow-up'), true)
      assert.equal(userEntries(restoredOld, oldSid).some((e) => 'notSentReason' in e), false)
    } finally {
      restoredOld?.destroyAll()
      restored?.destroyAll()
      mgr.destroyAll()
    }
  })
})
