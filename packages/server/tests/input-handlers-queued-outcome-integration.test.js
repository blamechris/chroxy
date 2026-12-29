/**
 * #10095 — #10088's queued-outcome tests drive `onInputAdmission` by hand. This one goes through a
 * real BaseSession: the input handler sends while a turn runs, the session enqueues it
 * (`enqueueOutgoingMessage`), the turn ends and `dequeueNextOutgoing` flushes it into
 * `sendMessage`, which refuses it after preparation with NOT_ADMITTED. Asserted: the acks the client
 * gets and the history mark.
 */
import { describe, it, mock, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { SessionManager } from '../src/session-manager.js'
import { BaseSession, NOT_ADMITTED_ADMISSION, reportInputAdmission } from '../src/base-session.js'
import { sendHistoryEntry } from '../src/ws-history.js'
import { nsCtx } from './test-helpers.js'

const tmp = mkdtempSync(join(tmpdir(), 'input-queued-int-'))
after(() => rmSync(tmp, { recursive: true, force: true }))

/** A provider shaped like the real ones: busy means enqueue; otherwise a post-preparation admission check. */
class RefusingSession extends BaseSession {
  constructor() {
    super({ cwd: '/tmp' })
    this.dispatched = []
    this.refuseAfterPreparation = false
  }

  sendMessage(prompt, attachments, sendOptions) {
    if (this._isBusy) {
      this.enqueueOutgoingMessage({ prompt, attachments, sendOptions })
      reportInputAdmission(sendOptions, { status: 'queued', delivery: 'queued' })
      return
    }
    if (this.refuseAfterPreparation) {
      reportInputAdmission(sendOptions, NOT_ADMITTED_ADMISSION)
      return
    }
    this._isBusy = true
    this.dispatched.push(prompt)
    reportInputAdmission(sendOptions, { status: 'accepted', delivery: 'dispatch_started' })
  }

  destroy() {}

  endTurn() {
    this._isBusy = false
    this.dequeueNextOutgoing()
  }
}

const nextTick = () => new Promise((resolve) => process.nextTick(resolve))

describe('a queued send turned away at flush, through a real BaseSession (#10095)', () => {
  let mgr, session, ctx, client, sent
  beforeEach(() => {
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(tmp, `state-${Math.random().toString(36).slice(2)}.json`) })
    session = new RefusingSession()
    mgr._sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
    mgr._wireSessionEvents('s1', session)
    sent = []
    const primary = new Map()
    ctx = nsCtx({
      sessionManager: {
        getSession: (id) => mgr.getSession(id),
        isBudgetPaused: () => false,
        recordUserInput: (...a) => mgr.recordUserInput(...a),
        markUserInputNotSent: (...a) => mgr.markUserInputNotSent(...a),
        recordUserIntent: (id) => mgr.recordUserIntent(id),
        touchActivity: (id) => mgr.touchActivity(id),
        getHistoryCount: () => 0,
        listSessions: () => [],
      },
      send: mock.fn((ws, m) => { sent.push(m) }),
      broadcast: mock.fn(),
      broadcastToSession: mock.fn(),
      updatePrimary: mock.fn((sid, cid) => { primary.set(sid, cid) }),
      getPrimary: mock.fn((sid) => primary.get(sid)),
      checkpointManager: { createCheckpoint: mock.fn(() => Promise.resolve()) },
      permissionSessionMap: new Map(),
      questionSessionMap: new Map(),
      pendingPermissions: new Map(),
      clients: new Map(),
    })
    client = { id: 'c1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1', 'queued_outcome_v1']) }
  })
  afterEach(async () => {
    await mgr._persistence.whenIdle()
    mgr.destroyAll()
    await mgr._persistence.whenIdle()
  })

  const send = (data, clientMessageId) => handleSessionMessage({}, client, { type: 'input', data, clientMessageId }, ctx)
  const acks = (id) => sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === id)
  const entry = (id) => mgr._history.getHistory('s1').find((e) => e.messageType === 'user_input' && e.messageId === id)

  async function queueThenRefuse(id = 'b1') {
    await send('first', 'a1') // runs: the session is now busy
    await send('second', id) // queued behind it
    assert.equal(session._outgoingQueue.length, 1)
    assert.deepEqual(acks(id).map((a) => a.status), ['queued'])
    session.refuseAfterPreparation = true
    session.endTurn() // dequeueNextOutgoing -> sendMessage -> NOT_ADMITTED
    await nextTick()
  }

  it('a capable client gets queued then one final afterQueued rejection, and the history entry is marked not sent', async () => {
    await queueThenRefuse()
    const all = acks('b1')
    assert.deepEqual(all.map((a) => a.status), ['queued', 'rejected'])
    assert.equal(all[1].delivery, 'not_dispatched')
    assert.equal(all[1].retrySafe, true)
    assert.equal(all[1].reason, 'not_admitted')
    assert.equal(all[1].afterQueued, true)
    assert.deepEqual(session.dispatched, ['first'])
    assert.equal(entry('b1').notSentReason, 'refused')
    assert.equal(entry('a1').notSentReason, undefined)
  })

  it('a client without queued_outcome_v1 gets queued as its last word, yet the history entry is still marked', async () => {
    client.clientCapabilities = new Set(['input_context_v1'])
    await queueThenRefuse()
    assert.deepEqual(acks('b1').map((a) => a.status), ['queued'])
    assert.equal(entry('b1').notSentReason, 'refused')
  })

  it('the refused id is released: sending it again is not answered as a duplicate', async () => {
    await queueThenRefuse()
    session.refuseAfterPreparation = false
    await send('second', 'b1')
    assert.notEqual(acks('b1').at(-1).status, 'duplicate')
  })

  // Captured by input-handlers + ws-history, consumed by both clients' real handlers.
  // UPDATE_REFUSED_RESEND_HISTORY=1 regenerates the fixtures with this sandboxed test.
  for (const outcome of ['accepted', 'refusedAgain']) {
    it(`captures real replay history for a refused id resent as ${outcome}`, async () => {
      const clock = mock.method(Date, 'now', () => 1000)
      try {
        await queueThenRefuse('bad')
        if (outcome === 'accepted') {
          session.refuseAfterPreparation = false
          await send('second', 'bad')
        } else {
          session._isBusy = true
          await send('second', 'bad')
          session.endTurn()
          await nextTick()
        }
        const history = []
        for (const row of mgr._history.getHistory('s1')) {
          sendHistoryEntry((ws, frame) => history.push(frame), {}, 's1', row, client)
        }
        const bad = history.filter((row) => row.messageId === 'bad')
        assert.equal(bad.length, 2, 'both attempts stay in daemon history')
        assert.deepEqual(bad.map((row) => row.notSentReason), ['refused', outcome === 'accepted' ? undefined : 'refused'])
        assert.ok(bad[1].historySeq > bad[0].historySeq)
        const acknowledgements = acks('bad')
        assert.equal(acknowledgements[1].retrySafe, true)
        assert.equal(acknowledgements[1].afterQueued, true)
        assert.equal(acknowledgements.at(-1).status, outcome === 'accepted' ? 'accepted' : 'rejected')
        assert.equal(acknowledgements.at(-1).delivery, outcome === 'accepted' ? 'dispatch_started' : 'not_dispatched')
        const captured = JSON.parse(JSON.stringify({ history, acknowledgements }))
        const fixturePath = new URL(`./fixtures/refused-resend-${outcome}.json`, import.meta.url)
        if (process.env.UPDATE_REFUSED_RESEND_HISTORY === '1') writeFileSync(fixturePath, JSON.stringify(captured, null, 2) + '\n')
        assert.deepEqual(captured, JSON.parse(readFileSync(fixturePath, 'utf8')))
      } finally {
        clock.mock.restore()
      }
    })
  }
})
