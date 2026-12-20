import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, withRetainedPermissionOutcomes } from '../src/session-manager.js'
import { SessionMessageHistory } from '../src/session-message-history.js'
import { BaseSession } from '../src/base-session.js'
import { replayHistory, notSentClientMessageIds } from '../src/ws-history.js'
import { historyWireEntry } from '../src/history-page.js'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { createMockSessionManager, nsCtx } from './test-helpers.js'
import { ServerMessageSchema, ServerOutgoingQueueSnapshotSchema } from '@chroxy/protocol'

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

  it('marks an interrupted follow-up with `interrupted`; a flushed one is left as it was and a cancelled one has its own reason (#9824)', async () => {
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
    assert.equal(reasonOf(mgr, 's1', 'q-cancel'), 'cancelled', 'a follow-up cancelled by hand never reached the provider (#9824)')
    assert.equal(reasonOf(mgr, 's1', 'u-hold'), undefined)
    // The record of a flushed follow-up is a plain user message: no mark of any kind.
    const flushed = userEntries(mgr, 's1').find((e) => e.messageId === 'q-flush')
    assert.deepEqual(Object.keys(flushed).sort(), ['_seq', 'content', 'messageId', 'messageType', 'timestamp', 'tool', 'options', 'type'].sort())
  })

  it('a clear that is not a Stop (reason cancelled: a start that failed) marks the follow-up start_failed (#9824)', () => {
    const session = makeBusySession(mgr, 's1')
    queueFollowUp(mgr, session, 's1', 'q-1', 'one')
    assert.equal(session.clearOutgoingQueue({ reason: 'cancelled' }), 1)
    assert.equal(reasonOf(mgr, 's1', 'q-1'), 'start_failed')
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

  it('Sync Full History keeps an entry carrying any reason (a restored "unknown", a later version\'s value), and still not an unmarked one', () => {
    const transcript = [{ type: 'user_input', content: 'hold the turn', timestamp: 1 }]
    const entry = (id, ts, extra = {}) => ({ type: 'message', messageType: 'user_input', content: id, timestamp: ts, messageId: id, ...extra })
    const ring = [
      entry('restored-unknown', 2, { notSentReason: 'unknown' }),
      entry('later-version', 3, { notSentReason: 'some-later-reason' }),
      entry('plain', 4),
    ]
    const merged = withRetainedPermissionOutcomes(transcript, ring, false)
    assert.deepEqual(merged.map((e) => e.content), ['hold the turn', 'restored-unknown', 'later-version'])
    assert.deepEqual(merged.slice(1).map((e) => e.notSentReason), ['unknown', 'some-later-reason'])
  })

  it('the frame satisfies the wire schema with the mark KEPT, and so does one without it; a 33-character reason is refused', async () => {
    stopped()
    const sent = await replay({})
    for (const id of ['q-stop', 'u-hold']) {
      const { sessionId: _s, ...frame } = frameFor(sent, id)
      const parsed = ServerMessageSchema.safeParse(frame)
      assert.equal(parsed.success, true, id)
      // A stripping schema also parses a frame it silently strips the field from.
      assert.equal(parsed.data.notSentReason, id === 'q-stop' ? 'interrupted' : undefined, id)
    }
    const { sessionId: _s, ...marked } = frameFor(sent, 'q-stop')
    assert.equal(ServerMessageSchema.safeParse({ ...marked, notSentReason: 'x'.repeat(32) }).success, true)
    assert.equal(ServerMessageSchema.safeParse({ ...marked, notSentReason: 'x'.repeat(33) }).success, false)
  })

  describe('a client whose cursor is past the marked entry still learns it (#9795)', () => {
    const snapshotOf = (sent) => sent.find((m) => m.type === 'outgoing_queue_snapshot')

    it('the snapshot names the marked id from the history, with the in-memory record gone or rolled over', async () => {
      stopped()
      const session = mgr.getSession('s1').session
      const cursor = frameFor(await replay({}), 'q-stop').historySeq
      // (a) the record still names it: both lists carry it.
      let sent = await replay({}, cursor)
      assert.equal(frameFor(sent, 'q-stop'), undefined, 'the cursor is past the entry: the replay does not bring it')
      assert.deepEqual(snapshotOf(sent).notSentClientMessageIds, ['q-stop'])
      // (b) after 50 later dequeues the record has rolled over; (c) a restart empties it.
      session._recentDequeues = Array.from({ length: 50 }, (_, i) => ({ clientMessageId: `later-${i}`, reason: 'flush' }))
      sent = await replay({}, cursor)
      assert.equal(snapshotOf(sent).recentlyDequeued.some((d) => d.clientMessageId === 'q-stop'), false)
      assert.deepEqual(snapshotOf(sent).notSentClientMessageIds, ['q-stop'])
      session._recentDequeues = []
      sent = await replay({}, cursor)
      assert.deepEqual(snapshotOf(sent).recentlyDequeued, [])
      assert.deepEqual(snapshotOf(sent).notSentClientMessageIds, ['q-stop'])
      const parsed = ServerOutgoingQueueSnapshotSchema.safeParse(snapshotOf(sent))
      assert.equal(parsed.success, true)
      assert.deepEqual(parsed.data.notSentClientMessageIds, ['q-stop'])
    })

    it('a session with nothing marked sends no such field', async () => {
      const session = makeBusySession(mgr, 's1')
      queueFollowUp(mgr, session, 's1', 'q-1', 'still queued')
      const sent = await replay({})
      assert.equal('notSentClientMessageIds' in snapshotOf(sent), false)
    })

    it('after a restart the ids come from the restored history; at most 100, valid ids only, newest kept', () => {
      const entry = (id) => ({ type: 'message', messageType: 'user_input', content: id, messageId: id, notSentReason: 'interrupted' })
      const many = Array.from({ length: 120 }, (_, i) => entry(`m-${i}`))
      const ids = notSentClientMessageIds([...many, entry(''), entry('y'.repeat(129)), entry('m-119'), { ...entry('other'), notSentReason: 'something' }, { type: 'message', messageType: 'response', messageId: 'r', notSentReason: 'interrupted' }])
      assert.equal(ids.length, 100)
      // Any truthy reason names its id ('other' carries one this build does not know); the oldest drop off.
      assert.equal(ids[0], 'm-21')
      assert.equal(ids[98], 'm-119')
      assert.equal(ids[99], 'other')
      assert.deepEqual(notSentClientMessageIds(undefined), [])
      const bigFrame = { type: 'outgoing_queue_snapshot', sessionId: 's', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], notSentClientMessageIds: ids }
      assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse(bigFrame).success, true)
      assert.equal(ServerOutgoingQueueSnapshotSchema.safeParse({ ...bigFrame, notSentClientMessageIds: [...ids, 'm-x'] }).success, false)
    })
  })

  it('the writer refuses any reason but a known one, and a restored unknown or over-long value becomes "unknown" with the entry kept (a falsy one is removed)', () => {
    const h = new SessionMessageHistory()
    h.recordUserInput('s1', 'a', undefined, 'id-a')
    assert.equal(h.markUserInputNotSent('s1', 'id-a', 'weird'), false)
    assert.equal(h.markUserInputNotSent('s1', 'id-a', 'x'.repeat(33)), false)
    assert.equal(h.getHistory('s1')[0].notSentReason, undefined)
    assert.equal(h.markUserInputNotSent('s1', 'id-a', 'interrupted'), true)
    const restored = new SessionMessageHistory()
    const base = { type: 'message', messageType: 'user_input', timestamp: 1 }
    restored.setHistory('r1', [
      { ...base, content: 'long', messageId: 'l', notSentReason: 'x'.repeat(40) },
      { ...base, content: 'unknown', messageId: 'u', notSentReason: 'something' },
      { ...base, content: 'known', messageId: 'k', notSentReason: 'interrupted' },
      { ...base, content: 'plain', messageId: 'p' },
      { ...base, content: 'number', messageId: 'n', notSentReason: 7 },
      { ...base, content: 'object', messageId: 'o', notSentReason: { a: 1 } },
      { ...base, content: 'empty', messageId: 'e', notSentReason: '' },
      { ...base, content: 'null', messageId: 'z', notSentReason: null },
    ])
    assert.deepEqual(restored.getHistory('r1').map((e) => [e.messageId, e.content, e.notSentReason]), [
      ['l', 'long', 'unknown'], ['u', 'unknown', 'unknown'], ['k', 'known', 'interrupted'], ['p', 'plain', undefined],
      ['n', 'number', 'unknown'], ['o', 'object', 'unknown'], ['e', 'empty', undefined], ['z', 'null', undefined],
    ])
    assert.equal(restored.getHistory('r1').some((e) => ['e', 'z', 'p'].includes(e.messageId) && 'notSentReason' in e), false)
    // The wire still holds: 'unknown' is a short string.
    assert.equal(ServerMessageSchema.safeParse({ type: 'message', messageType: 'user_input', content: 'x', timestamp: 1, notSentReason: 'unknown' }).success, true)
    // The ids the snapshot names include a restored unknown mark.
    assert.deepEqual(notSentClientMessageIds(restored.getHistory('r1')), ['l', 'u', 'k', 'n', 'o'])
  })

  it('logs once per restore how many marks were normalised and the longest length, never the value', () => {
    const lines = []
    const original = console.warn
    const secret = 'zz-not-for-the-log-zz'
    console.warn = (...args) => { lines.push(args.map(String).join(' ')) }
    try {
      const restored = new SessionMessageHistory()
      const base = { type: 'message', messageType: 'user_input', timestamp: 1 }
      restored.setHistory('r2', [
        { ...base, content: 'a', messageId: 'a', notSentReason: secret },
        { ...base, content: 'b', messageId: 'b', notSentReason: 3 },
        { ...base, content: 'c', messageId: 'c', notSentReason: 'interrupted' },
      ])
    } finally {
      console.warn = original
    }
    const joined = lines.join('\n')
    assert.equal(joined.includes(secret), false, 'the value is never logged')
    assert.equal(/2 history entries/.test(joined), true, 'the count is logged')
    assert.equal(new RegExp(`longest reason ${secret.length} characters`).test(joined), true, 'the length is logged')
  })
})

describe('the mark is applied before the event is announced, and persisted by the Stop itself (#9795)', () => {
  it('a session_event listener that reads the history at message_dequeued(interrupted) already finds the mark', () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    try {
      const session = makeBusySession(mgr, 's1')
      queueFollowUp(mgr, session, 's1', 'q-stop', 'discarded')
      queueFollowUp(mgr, session, 's1', 'q-flush', 'goes out')
      const seen = []
      mgr.on('session_event', ({ sessionId, event, data }) => {
        if (event === 'message_dequeued') seen.push([data.reason, data.clientMessageId, reasonOf(mgr, sessionId, data.clientMessageId)])
      })
      session.clearOutgoingQueue()
      assert.deepEqual(seen.map((r) => [r[0], r[2]]), [['interrupted', 'interrupted'], ['interrupted', 'interrupted']])
    } finally {
      mgr.destroyAll()
    }
  })

  it('the state file already holds the mark after the Stop, before any shutdown writes it', async () => {
    const stateFile = tmpStateFile()
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: stateFile, persistDebounceMs: 20 })
    try {
      const session = makeBusySession(mgr, 's1')
      queueFollowUp(mgr, session, 's1', 'q-stop', 'discarded follow-up')
      // Let every write the admission scheduled finish, so only the Stop's own persist can add the mark.
      await new Promise((r) => setTimeout(r, 250))
      session.clearOutgoingQueue()
      const marked = () => {
        try {
          const written = JSON.parse(readFileSync(stateFile, 'utf8'))
          return written.sessions[0].history.find((e) => e.messageId === 'q-stop')?.notSentReason
        } catch { return undefined }
      }
      for (let i = 0; i < 40 && marked() !== 'interrupted'; i++) await new Promise((r) => setTimeout(r, 25))
      assert.equal(marked(), 'interrupted')
    } finally {
      mgr.destroyAll()
    }
  })
})

describe('the archived and failed-restore history page carries the mark (#9795)', () => {
  it('historyWireEntry keeps notSentReason on a user entry, and the page reply schema lets it through', async () => {
    const h = new SessionMessageHistory()
    h.recordUserInput('s1', 'discarded', undefined, 'q1')
    h.markUserInputNotSent('s1', 'q1', 'interrupted')
    const wire = historyWireEntry(h.getHistory('s1')[0], h)
    assert.equal(wire.notSentReason, 'interrupted')
    const { ServerFailedRestoreHistorySchema } = await import('@chroxy/protocol')
    const parsed = ServerFailedRestoreHistorySchema.parse({ type: 'failed_restore_history', sessionId: 's1', ok: true, entries: [wire] })
    assert.equal(parsed.entries[0].notSentReason, 'interrupted')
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
