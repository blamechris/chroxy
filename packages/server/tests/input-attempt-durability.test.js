import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { BaseSession, reportInputAdmission } from '../src/base-session.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { sendOutgoingQueueSnapshot } from '../src/ws-history.js'
import { nsCtx } from './test-helpers.js'
import { allocateInputAttempt } from '../src/input-attempt-sequence.js'

class AttemptSession extends BaseSession {
  static get capabilities() { return {} }
  start() { this._processReady = true }
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
  destroy() {}
  sendMessage(_text, _attachments, options) {
    this.lastOptions = options
    reportInputAdmission(options, this.outcome ?? { status: 'accepted', delivery: 'dispatch_started' })
  }
}
declareUnknownCustomization(AttemptSession)
registerProvider('attempt-durability', AttemptSession)

async function withSession(run) {
  const dir = mkdtempSync(join(tmpdir(), 'input-attempt-durable-'))
  const managers = []
  const makeManager = () => {
    const manager = new SessionManager({ skipPreflight: true, stateFilePath: join(dir, 'state.json') })
    managers.push(manager)
    return manager
  }
  const manager = makeManager()
  const sid = manager.createSession({ cwd: dir, provider: 'attempt-durability' })
  const connect = (mgr) => {
    const frames = []
    const primary = new Map()
    const ctx = nsCtx({ sessionManager: mgr, send: (_ws, frame) => frames.push(frame), broadcast() {}, broadcastToSession() {},
      getPrimary: (id) => primary.get(id), updatePrimary: (id, client) => primary.set(id, client),
      checkpointManager: {}, clients: new Map(), pendingPermissions: new Map(),
      permissionSessionMap: new Map(), questionSessionMap: new Map() })
    const client = { id: 'c1', activeSessionId: sid, clientCapabilities: new Set(['input_context_v1', 'queued_outcome_v1']) }
    return { frames, ctx, client, session: mgr._sessions.get(sid).session,
      send: (id = 'retry', extra = {}) => handleSessionMessage({}, client, { type: 'input', data: 'hello', clientMessageId: id, ...extra }, ctx) }
  }
  try { await run({ manager, makeManager, connect, sid }) } finally {
    for (const mgr of managers) { await mgr._persistence.whenIdle(); mgr.destroyAll() }
    rmSync(dir, { recursive: true, force: true })
  }
}

it('persists the admission sequence across restart after every row for the refused id is evicted', async () => {
  await withSession(async ({ manager, makeManager, connect, sid }) => {
    const first = connect(manager)
    first.session.outcome = { status: 'queued', delivery: 'queued' }
    await first.send('b1')
    reportInputAdmission(first.session.lastOptions, { status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'refused' })
    const refused = first.frames.filter((f) => f.type === 'input_ack').at(-1)
    assert.ok(Number.isSafeInteger(refused.attempt), 'refusal has an attempt')
    manager._history.setHistory(sid, [])
    const saved = manager.serializeState()
    assert.ok(saved.sessions[0].inputAttemptSeq >= refused.attempt, 'counter persists independently of history')
    manager.destroyAll()
    const restarted = makeManager()
    assert.equal(restarted.restoreState(), sid)
    const second = connect(restarted)
    await second.send('b1')
    const accepted = second.frames.find((f) => f.type === 'input_ack')
    assert.equal(accepted.status, 'accepted')
    assert.ok(accepted.attempt > refused.attempt, 'resend never reuses the refused attempt')
    const frames = JSON.parse(JSON.stringify({ refused: first.frames, accepted: second.frames }, (key, value) =>
      key === 'sessionId' ? 's1' : ['acceptedAt', 'retentionExpiresAt', 'timestamp'].includes(key) ? 1 : value))
    const path = new URL('./fixtures/retry-attempt-restarted.json', import.meta.url)
    if (process.env.UPDATE_RETRY_FIXTURES === '1') writeFileSync(path, JSON.stringify(frames, null, 2) + '\n')
    assert.deepEqual(frames, JSON.parse(readFileSync(path, 'utf8')), 'restart frames consumed by both client stores')

  })
})

for (const outcome of [
  { status: 'uncertain', delivery: 'unknown' },
  { status: 'rejected', delivery: 'not_dispatched', retrySafe: true },
]) it(`stamps and commits direct ${outcome.status} admissions`, async () => {
  await withSession(async ({ manager, connect, sid }) => {
    const connection = connect(manager)
    connection.session.outcome = outcome
    await connection.send()
    const ack = connection.frames.find((f) => f.type === 'input_ack')
    assert.ok(ack.attempt > 0, 'non-positive admission is versioned')
    assert.equal(manager.serializeState().sessions[0].inputAttemptSeq, ack.attempt)
    assert.equal(manager._sessions.get(sid).session._inputAttempts, undefined, 'no unbounded per-id map')
  })
})

it('stamps pre-admission cross-device conflict acknowledgements', async () => {
  await withSession(async ({ manager, connect }) => {
    const connection = connect(manager)
    connection.session._isBusy = true
    Object.defineProperty(connection.session, 'isRunning', { value: true })
    connection.ctx.transport.getPrimary = () => 'other-device'
    await connection.send()
    assert.ok(connection.frames.find((f) => f.type === 'input_ack').attempt > 0)
  })
})

it('keeps each dequeue attempt after history eviction without assigning a newer attempt to it', async () => {
  await withSession(async ({ manager, connect, sid }) => {
    const { session } = connect(manager)
    session._emitMessageDequeued({ clientMessageId: 'retry', attempt: 1, reason: 'cancelled', queueLength: 0 })
    manager.recordUserInput(sid, 'hello', 'retry', { attempt: 2 })
    manager._history.setHistory(sid, [])
    const frames = []
    sendOutgoingQueueSnapshot({ sessionManager: manager, send: (_ws, f) => frames.push(f) }, {}, sid)
    assert.equal(frames[0].recentlyDequeued[0].attempt, 1)
    assert.equal(frames[0].attempts?.retry, undefined, 'history map must not re-version dequeue records')
  })
})

it('restores legacy history counters and stamps re-added dropped follow-ups', async () => {
  await withSession(async ({ manager, makeManager, sid }) => {
    manager.recordUserInput(sid, 'legacy', 'legacy')
    const saved = manager.serializeState()
    delete saved.sessions[0].inputAttemptSeq
    saved.sessions[0].history.push({ type: 'message', messageType: 'user_input', messageId: 'old', content: 'old', attempt: 4, supersededByAttempt: 8 })
    saved.sessions[0].pendingFollowUps = [{ id: 'evicted', text: 'follow-up' }]
    const restarted = makeManager()
    restarted._attemptRestoreOne(saved.sessions[0], true)
    const row = restarted.getHistory(sid).find((r) => r.messageId === 'evicted')
    assert.ok(row.attempt > 8, 'restored dropped follow-up has an attempt above all history evidence')
    assert.ok(restarted.serializeState().sessions[0].inputAttemptSeq >= row.attempt)
  })
})

it('sanitizes invalid restored attempt fields', async () => {
  await withSession(async ({ manager, sid }) => {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2', null]) {
      manager._history.setHistory(sid, [{ type: 'message', messageType: 'user_input', messageId: 'bad', attempt: value, supersededByAttempt: value }])
      const [row] = manager.getHistory(sid)
      assert.equal(row.attempt, undefined)
      assert.equal(row.supersededByAttempt, undefined)
    }
  })
})

it('supersedes only not-sent history rows', async () => {
  await withSession(async ({ manager, sid }) => {
    manager.recordUserInput(sid, 'delivered', 'retry', { attempt: 1 })
    manager.recordUserInput(sid, 'delivered again', 'retry', { attempt: 2 })
    assert.equal(manager.getHistory(sid).find((r) => r.attempt === 1).supersededByAttempt, undefined)
  })
})


it('warns and continues input when its attempt reservation cannot be persisted', async (t) => {
  await withSession(async ({ manager, connect }) => {
    const connection = connect(manager)
    const warnings = []
    t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
    manager._flushPersistOrWarn = () => false
    await connection.send()
    assert.ok(connection.session.lastOptions, 'input still dispatched')
    assert.equal(connection.frames.find((f) => f.type === 'input_ack').status, 'accepted')
    assert.ok(warnings.some((line) => /attempt.*persist/i.test(line)), 'failed reservation is warned')
  })
})


it('seeds a legacy attempt-less user row above attempt one', async () => {
  await withSession(async ({ manager, makeManager, connect, sid }) => {
    manager.recordUserInput(sid, 'legacy', 'legacy')
    const saved = manager.serializeState().sessions[0]
    delete saved.inputAttemptSeq
    const restarted = makeManager()
    restarted._attemptRestoreOne(saved, true)
    const connection = connect(restarted)
    await connection.send('legacy')
    assert.equal(connection.frames.find((f) => f.type === 'input_ack').attempt, 2)
  })
})

for (const status of ['uncertain', 'rejected']) it(`a ${status} resend commits a newer attempt than the refused queued send`, async () => {
  await withSession(async ({ manager, connect }) => {
    const connection = connect(manager)
    connection.session.outcome = { status: 'queued', delivery: 'queued' }
    await connection.send()
    reportInputAdmission(connection.session.lastOptions, { status: 'rejected', delivery: 'not_dispatched', retrySafe: true })
    const refused = connection.frames.filter((f) => f.type === 'input_ack').at(-1)
    connection.session.outcome = { status, delivery: status === 'uncertain' ? 'unknown' : 'not_dispatched', retrySafe: false }
    await connection.send()
    const resend = connection.frames.filter((f) => f.type === 'input_ack').at(-1)
    assert.equal(resend.status, status)
    assert.ok(resend.attempt > refused.attempt)
    assert.equal(resend.afterQueued, undefined)
  })
})

for (const outcome of [
  { status: 'accepted', delivery: 'dispatch_started' },
  { status: 'queued', delivery: 'queued' },
  { status: 'uncertain', delivery: 'unknown' },
]) for (const reason of ['budget_paused', 'input_conflict', 'invalid_attachment', 'invalid_context', 'duplicate', 'payload_mismatch', 'expired']) {
  it(`retains ${outcome.status} identity on retransmission: ${reason}`, async () => {
    await withSession(async ({ manager, connect }) => {
      const connection = connect(manager)
      connection.session.outcome = outcome
      await connection.send()
      const initial = connection.frames.find((f) => f.type === 'input_ack')
      const sequence = connection.session._inputAttemptSeq
      let extra = {}
      if (reason === 'budget_paused') manager.isBudgetPaused = () => true
      if (reason === 'input_conflict') {
        Object.defineProperty(connection.session, 'isRunning', { value: true })
        connection.ctx.transport.getPrimary = () => 'other-device'
      }
      if (reason === 'invalid_attachment') extra = { attachments: [{ type: 'invalid' }] }
      if (reason === 'invalid_context') extra = { context: { version: -1 } }
      if (reason === 'payload_mismatch') extra = { data: 'changed' }
      if (reason === 'expired') connection.ctx.now = () => initial.retentionExpiresAt + 1
      await connection.send('retry', extra)
      const ack = connection.frames.filter((f) => f.type === 'input_ack').at(-1)
      assert.equal(ack.reason ?? ack.status, reason === 'expired' ? 'dedup_expired'
        : reason === 'duplicate' && outcome.status === 'uncertain' ? 'delivery_uncertain' : reason)
      assert.equal(ack.attempt, initial.attempt, 'retained identity is used for every ack')
      assert.equal(connection.session._inputAttemptSeq, sequence, 'retransmission allocates nothing')
    })
  })
}

it('reserves blocks once, skips empty inputs, and restores above the unused reservation', async () => {
  await withSession(async ({ manager, makeManager, connect }) => {
    const connection = connect(manager)
    const flush = manager._flushPersistOrWarn.bind(manager)
    let writes = 0
    manager._flushPersistOrWarn = (...args) => { writes++; return flush(...args) }
    await connection.send('empty', { data: '  ' })
    assert.equal(connection.session._inputAttemptSeq, undefined)
    assert.equal(writes, 0)
    await connection.send('id-0')
    const initialWrites = writes // The history sequence also reserves on its first row.
    assert.ok(initialWrites > 0, 'first allocation persists its reservation')
    for (let i = 1; i < 64; i++) await connection.send(`id-${i}`)
    assert.equal(writes, initialWrites, 'no more synchronous flushes within the block')
    const saved = JSON.parse(readFileSync(manager._stateFilePath, 'utf8')).sessions[0]
    assert.equal(saved.inputAttemptReservedThrough, 64)
    await connection.send('next-block')
    assert.equal(writes, initialWrites + 1)
    const reserved = JSON.parse(readFileSync(manager._stateFilePath, 'utf8')).sessions[0]
    assert.equal(reserved.inputAttemptReservedThrough, 128)
    const restarted = makeManager()
    restarted._attemptRestoreOne(reserved, true)
    const second = connect(restarted)
    await second.send('after-crash')
    assert.equal(second.frames.find((f) => f.type === 'input_ack').attempt, 129)
  })
})

it('allocates restored follow-up identities only for newly marked rows', async () => {
  await withSession(async ({ manager, makeManager, sid }) => {
    const saved = manager.serializeState().sessions[0]
    saved.history = [{ type: 'message', messageType: 'user_input', messageId: 'already', content: 'old', notSentReason: 'refused', attempt: 4 }]
    saved.inputAttemptSeq = 4
    saved.pendingFollowUps = [{ id: 'already', text: 'old' }, { id: 'sys-generated', text: '' }, { id: 'empty', text: '' }, { id: 'new', text: 'follow-up' }]
    const restarted = makeManager()
    restarted._attemptRestoreOne(saved, true)
    assert.equal(restarted._sessions.get(sid).session._inputAttemptSeq, 5)
    assert.equal(restarted.getHistory(sid).find((r) => r.messageId === 'new').attempt, 5)
  })
})

it('allocations without a persistence callback do not claim a persisted reservation', () => {
  const session = {}
  assert.equal(allocateInputAttempt(session), 1)
  assert.equal(session._inputAttemptReservedThrough, undefined)
  let writes = 0
  assert.equal(allocateInputAttempt(session, [], () => writes++), 2)
  assert.equal(writes, 1)
  assert.equal(session._inputAttemptReservedThrough, 65)
})
