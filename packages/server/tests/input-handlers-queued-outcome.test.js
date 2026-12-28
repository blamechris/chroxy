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
import { NOT_ADMITTED_ADMISSION } from '../src/base-session.js'
import { createMockSession, nsCtx } from './test-helpers.js'

const WS = {}
const tmp = mkdtempSync(join(tmpdir(), 'input-queued-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const QUEUED = { status: 'queued', delivery: 'queued' }

describe('queued input final outcome (#10088)', () => {
  let session, ctx, client, sent, optsById
  beforeEach(() => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(tmp, `state-${Math.random().toString(36).slice(2)}.json`) })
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
    client = { id: 'c1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1']) }
  })

  const send = (data, clientMessageId) => handleSessionMessage(WS, client, { type: 'input', data, clientMessageId }, ctx)
  const acks = (id) => sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === id)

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
  })

  it('queued then dispatched: a final accepted ack, never a rejection', async () => {
    await send('B', 'b1')
    const cb = optsById.get('b1').onInputAdmission
    cb(QUEUED)
    cb({ status: 'accepted', delivery: 'dispatch_started' })
    cb(NOT_ADMITTED_ADMISSION)
    assert.deepEqual(acks('b1').map((a) => `${a.status}/${a.delivery}`), ['queued/queued', 'accepted/dispatch_started'])
  })

  it('a rejected send is released so the same id can be sent again', async () => {
    await send('B', 'b1')
    const cb = optsById.get('b1').onInputAdmission
    cb(NOT_ADMITTED_ADMISSION)
    await send('B', 'b1')
    assert.notEqual(acks('b1').at(-1).status, 'duplicate')
  })
})
