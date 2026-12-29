/**
 * #10088 — a send acknowledged `queued` still owes the client one final outcome.
 * Turned away after it left the queue, it is rejected (retry-safe) for the same
 * clientMessageId, once; a queued send that runs gets no rejection.
 */
import { describe, it, mock, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { SessionManager } from '../src/session-manager.js'
import { BaseSession, NOT_ADMITTED_ADMISSION, reportInputAdmission } from '../src/base-session.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { createMockSession, nsCtx } from './test-helpers.js'

const WS = {}
const tmp = mkdtempSync(join(tmpdir(), 'input-queued-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const QUEUED = { status: 'queued', delivery: 'queued' }

describe('queued input final outcome (#10088)', () => {
  let mgr, session, ctx, client, sent, optsById
  beforeEach(() => {
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(tmp, `state-${Math.random().toString(36).slice(2)}.json`) })
    session = createMockSession()
    optsById = new Map()
    session.sendMessage = (text, attachments, opts) => { optsById.set(opts.clientMessageId, opts); opts.onInputAdmission(QUEUED) }
    mgr._sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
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

  const send = (data, clientMessageId) => handleSessionMessage(WS, client, { type: 'input', data, clientMessageId }, ctx)
  const acks = (id) => sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === id)

  it('re-mints server-assigned ids without dedup or ack correlation and preserves client ids', async () => {
    session.sendMessage = (text, attachments, opts) => {
      optsById.set(opts.clientMessageId, opts)
      reportInputAdmission(opts, QUEUED)
    }
    await send('external input', 'srv-external')
    const [id] = optsById.keys()
    assert.ok(/^uin-/.test(id), 'external server id is replaced before provider dispatch')
    assert.equal(acks('srv-external').length, 0, 'reserved ids are not well-formed for ack correlation')
    await send('external input', 'srv-external')
    assert.equal(optsById.size, 2, 'reserved ids are not well-formed for dedup reservation')
    await send('normal input', 'client-normal')
    assert.ok(optsById.has('client-normal'))
    assert.equal(acks('client-normal').at(-1).status, 'queued')
  })

  for (const retrySafe of [true, false]) {
    it(`broadcasts one session-scoped not-sent verdict before the post-flush rejection (retrySafe=${retrySafe})`, async () => {
      class QueuingSession extends BaseSession {
        sendMessage(prompt, attachments, options) {
          if (!this._takeDequeueDispatch()) {
            this.enqueueOutgoingMessage({ prompt, attachments, sendOptions: options })
            reportInputAdmission(options, QUEUED)
          } else {
            // Model async provider preparation that refuses AFTER the flush.
            this.finishAdmission = (admission) => reportInputAdmission(options, admission)
          }
        }
      }
      session = new QueuingSession({ cwd: '/tmp' })
      mgr._sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
      mgr._wireSessionEvents('s1', session)
      const normalizer = new EventNormalizer()
      mgr.on('session_event', ({ sessionId, event, data }) => {
        for (const { msg } of normalizer.normalize(event, data, { sessionId })?.messages ?? []) sent.push(msg)
      })
      await send('B text', 'b1')
      session.dequeueNextOutgoing()
      await new Promise((resolve) => setImmediate(resolve))
      const rejection = {
        status: 'rejected', delivery: 'not_dispatched', retrySafe,
        reason: retrySafe ? 'not_admitted' : 'connection_not_authorized',
      }
      session.finishAdmission(rejection)
      session.finishAdmission(rejection)
      const verdicts = sent.filter((m) => m.type === 'message_dequeued' && m.notSentReason)
      assert.deepEqual(verdicts, [{
        type: 'message_dequeued', sessionId: 's1', clientMessageId: 'b1', origin: 'user',
        queueLength: 0, reason: 'cancelled', notSentReason: 'refused', attempt: 1,
      }])
      assert.deepEqual(sent.filter((m) => ['message_queued', 'message_dequeued', 'input_ack'].includes(m.type))
        .map((m) => `${m.type}:${m.status ?? m.reason}`), [
        'message_queued:undefined', 'input_ack:queued', 'message_dequeued:flush',
        'message_dequeued:cancelled', 'input_ack:rejected',
      ])
      assert.equal(acks('b1')[1].retrySafe, retrySafe)
      assert.equal(acks('b1')[1].afterQueued, true)
      assert.equal(mgr._history.getHistory('s1').find((e) => e.messageId === 'b1').notSentReason, 'refused')
    })
  }

  it('queued, flushed, then not admitted: one final retry-safe rejection', async () => {
    await send('B', 'b1')
    assert.deepEqual(acks('b1').map((a) => a.status), ['queued'])
    optsById.get('b1').onInputAdmission(NOT_ADMITTED_ADMISSION)
    optsById.get('b1').onInputAdmission(NOT_ADMITTED_ADMISSION)
    const all = acks('b1')
    assert.deepEqual(all.map((a) => a.status), ['queued', 'rejected'])
    assert.equal(all[1].delivery, 'not_dispatched')
    assert.equal(all[1].retrySafe, true)
    assert.equal(all[1].reason, 'not_admitted')
    assert.equal(all[0].afterQueued, undefined)
    assert.equal(all[1].afterQueued, true)
  })

  it('queued then dispatched: a final accepted ack, never a rejection', async () => {
    await send('B', 'b1')
    const cb = optsById.get('b1').onInputAdmission
    cb(QUEUED)
    cb({ status: 'accepted', delivery: 'dispatch_started' })
    cb(NOT_ADMITTED_ADMISSION)
    assert.deepEqual(acks('b1').map((a) => `${a.status}/${a.delivery}`), ['queued/queued', 'accepted/dispatch_started'])
    assert.equal(acks('b1')[1].afterQueued, true)
  })

  it('a rejected send is released so the same id can be sent again', async () => {
    await send('B', 'b1')
    const cb = optsById.get('b1').onInputAdmission
    cb(NOT_ADMITTED_ADMISSION)
    await send('B', 'b1')
    assert.notEqual(acks('b1').at(-1).status, 'duplicate')
  })

  it('a client without queued_outcome_v1 gets queued as the final ack: nothing follows it', async () => {
    client.clientCapabilities = new Set(['input_context_v1'])
    await send('B', 'b1')
    optsById.get('b1').onInputAdmission(NOT_ADMITTED_ADMISSION)
    assert.deepEqual(acks('b1').map((a) => a.status), ['queued'])
    await send('C', 'c1')
    optsById.get('c1').onInputAdmission({ status: 'accepted', delivery: 'dispatch_started' })
    assert.deepEqual(acks('c1').map((a) => a.status), ['queued'])
  })

  it('a rejection after queued marks the recorded user message not sent, for any client', async () => {
    for (const caps of [['input_context_v1', 'queued_outcome_v1'], ['input_context_v1']]) {
      client.clientCapabilities = new Set(caps)
      const id = `m-${caps.length}`
      await send('B text', id)
      const find = () => mgr._history.getHistory('s1').find((e) => e.messageType === 'user_input' && e.messageId === id)
      assert.ok(find(), 'recorded at queued')
      assert.equal(find().notSentReason, undefined)
      optsById.get(id).onInputAdmission(NOT_ADMITTED_ADMISSION)
      assert.equal(find().notSentReason, 'refused')
    }
  })

  it('a queued send that ran is not marked not sent', async () => {
    await send('B text', 'b1')
    optsById.get('b1').onInputAdmission({ status: 'accepted', delivery: 'dispatch_started' })
    optsById.get('b1').onInputAdmission(NOT_ADMITTED_ADMISSION)
    const entry = mgr._history.getHistory('s1').find((e) => e.messageId === 'b1')
    assert.equal(entry.notSentReason, undefined)
  })

  it('a post-queue uncertain is the final ack for a capable client, and ignored for one without the capability', async () => {
    const UNCERTAIN = { status: 'uncertain', delivery: 'unknown', reason: 'provider_admission_uncertain' }
    await send('B', 'b1')
    optsById.get('b1').onInputAdmission(UNCERTAIN)
    optsById.get('b1').onInputAdmission(NOT_ADMITTED_ADMISSION)
    const all = acks('b1')
    assert.deepEqual(all.map((a) => a.status), ['queued', 'uncertain'])
    assert.equal(all[1].retrySafe, false)
    assert.equal(all[1].afterQueued, true)
    assert.equal(mgr._history.getHistory('s1').find((e) => e.messageId === 'b1').notSentReason, undefined)
    client.clientCapabilities = new Set(['input_context_v1'])
    await send('C', 'c1')
    optsById.get('c1').onInputAdmission(UNCERTAIN)
    assert.deepEqual(acks('c1').map((a) => a.status), ['queued'])
  })

  // #10095: both clients end the wait at a post-queue `uncertain`, so a `rejected` after it marks
  // nothing and releases nothing, and the id stays reserved. (The reverse order is the existing
  // rejected-then-nothing case: a rejection is final and releases the id.)
  it('a rejection after a post-queue uncertain marks no history and releases no id, with or without the capability', async () => {
    const UNCERTAIN = { status: 'uncertain', delivery: 'unknown', reason: 'provider_admission_uncertain' }
    for (const caps of [['input_context_v1', 'queued_outcome_v1'], ['input_context_v1']]) {
      client.clientCapabilities = new Set(caps)
      const id = `u-${caps.length}`
      await send('B text', id)
      optsById.get(id).onInputAdmission(UNCERTAIN)
      optsById.get(id).onInputAdmission(NOT_ADMITTED_ADMISSION)
      const entry = mgr._history.getHistory('s1').find((e) => e.messageType === 'user_input' && e.messageId === id)
      assert.ok(entry)
      assert.equal(entry.notSentReason, undefined, `${caps.length} caps: not marked`)
      await send('B text', id)
      // a re-sent id is answered from its retained record (`uncertain` or `duplicate`), never admitted afresh
      assert.ok(['duplicate', 'uncertain'].includes(acks(id).at(-1).status), `${caps.length} caps: id still reserved, got ${acks(id).at(-1).status}`)
    }
  })

  it('a rejection first, then an uncertain: the rejection stands for both clients (history marked, id released)', async () => {
    const UNCERTAIN = { status: 'uncertain', delivery: 'unknown', reason: 'provider_admission_uncertain' }
    for (const caps of [['input_context_v1', 'queued_outcome_v1'], ['input_context_v1']]) {
      client.clientCapabilities = new Set(caps)
      const id = `r-${caps.length}`
      await send('B text', id)
      optsById.get(id).onInputAdmission(NOT_ADMITTED_ADMISSION)
      optsById.get(id).onInputAdmission(UNCERTAIN)
      const entry = mgr._history.getHistory('s1').find((e) => e.messageType === 'user_input' && e.messageId === id)
      assert.equal(entry.notSentReason, 'refused')
      await send('B text', id)
      assert.notEqual(acks(id).at(-1).status, 'duplicate')
    }
  })

  it('marking a queued send not sent is persisted', async () => {
    const persisted = mock.method(mgr, '_schedulePersist')
    await send('B', 'b1')
    optsById.get('b1').onInputAdmission(NOT_ADMITTED_ADMISSION)
    assert.ok(persisted.mock.callCount() >= 1)
  })
})
