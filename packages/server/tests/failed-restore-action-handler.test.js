import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ClientMessageSchema, FailedRestoreActionSchema, ServerFailedRestoreActionResultSchema } from '@chroxy/protocol'
import { SessionManager } from '../src/session-manager.js'
import { WsServer } from '../src/ws-server.js'
import { failedRestoreHandlers } from '../src/handlers/failed-restore-handlers.js'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { BOUND_DENIED_MESSAGE_TYPES } from '../src/bound-client-policy.js'
import { PRINCIPAL_DENIED_MESSAGE_TYPES, PRINCIPAL_ALLOWED_MESSAGE_TYPES } from '../src/principal-policy.js'
import { principalClient, hostClient, recordingCtx } from './principal-test-helpers.js'

/**
 * #9927 — `failed_restore_action` (acknowledge / discard a parked failed restore).
 *
 * AUTHORITY: the UNBOUND bar of `retry_failed_restore` / `delete_archived_session`.
 * The primary token and an unbound pairing client (a linked phone) may act; a
 * session-bound client and an agent principal may not, and each is refused both
 * by dispatch and by the handler on its own, before anything is looked up.
 */

const handle = failedRestoreHandlers.failed_restore_action
const PAIRED_PHONE = { id: 'phone-1', authenticated: true, isPrimaryToken: false, boundSessionId: null }
const BOUND = { id: 'bound-1', authenticated: true, isPrimaryToken: false, boundSessionId: 'a'.repeat(32) }

function stubCtx() {
  const sent = []
  const calls = []
  const sessionManager = {
    acknowledgeFailedRestores: (target) => { calls.push(['acknowledge', target]); return { ok: true, count: 2 } },
    discardFailedRestores: (target) => { calls.push(['discard', target]); return { ok: true, count: 1, kept: 0 } },
  }
  return { ctx: { transport: { send: (_ws, m) => sent.push(m) }, sessions: { sessionManager } }, sent, calls }
}

describe('#9927 failed_restore_action authority', () => {
  for (const [label, client] of [['the primary token', hostClient()], ['an unbound pairing client', PAIRED_PHONE]]) {
    it(`${label} may acknowledge and discard`, async () => {
      const { ctx, sent, calls } = stubCtx()
      await handle({}, client, { type: 'failed_restore_action', action: 'acknowledge', all: true }, ctx)
      await handle({}, client, { type: 'failed_restore_action', action: 'discard', sessionId: 'b'.repeat(32) }, ctx)
      assert.deepEqual(calls, [['acknowledge', { all: true }], ['discard', { sessionId: 'b'.repeat(32) }]])
      assert.deepEqual(sent.map((m) => ServerFailedRestoreActionResultSchema.parse(m)), [
        { type: 'failed_restore_action_result', action: 'acknowledge', ok: true, count: 2 },
        { type: 'failed_restore_action_result', action: 'discard', sessionId: 'b'.repeat(32), ok: true, count: 1, kept: 0 },
      ])
    })
  }

  it('a session-bound client is refused by the handler before anything is looked up', async () => {
    const { ctx, sent, touched } = recordingCtx()
    await handle({}, BOUND, { type: 'failed_restore_action', action: 'discard', all: true }, ctx)
    assert.deepEqual(touched, [], 'no session manager, service or runtime read')
    assert.equal(sent.length, 1)
    const reply = ServerFailedRestoreActionResultSchema.parse(sent[0])
    assert.equal(reply.ok, false)
    assert.equal(reply.refused, true)
    assert.equal(reply.code, 'FAILED_RESTORE_ACTION_FORBIDDEN_BOUND_CLIENT')
  })

  it('an agent principal is refused by the handler on its own (dispatch bypassed)', async () => {
    const { ctx, sent, touched } = recordingCtx()
    await handle({}, principalClient(), { type: 'failed_restore_action', action: 'discard', all: true }, ctx)
    assert.deepEqual(touched, [])
    assert.equal(sent[0].code, 'FAILED_RESTORE_ACTION_FORBIDDEN_BOUND_CLIENT')
  })

  it('an agent principal is refused at dispatch, before the handler', async () => {
    assert.equal(Object.hasOwn(PRINCIPAL_ALLOWED_MESSAGE_TYPES, 'failed_restore_action'), false)
    assert.equal(typeof PRINCIPAL_DENIED_MESSAGE_TYPES.failed_restore_action, 'string')
    const { ctx, sent, touched } = recordingCtx()
    await handleSessionMessage({}, principalClient(), { type: 'failed_restore_action', action: 'discard', all: true }, ctx)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].code, 'scope_denied')
    assert.deepEqual(touched, [])
  })

  it('a session-bound client is refused at dispatch, before the handler', async () => {
    assert.equal(typeof BOUND_DENIED_MESSAGE_TYPES.failed_restore_action, 'string')
    const { ctx, sent, calls } = stubCtx()
    await handleSessionMessage({}, BOUND, { type: 'failed_restore_action', action: 'discard', all: true }, ctx)
    assert.equal(sent.length, 1)
    assert.notEqual(sent[0].type, 'failed_restore_action_result', 'the dispatch refusal, not the handler')
    assert.deepEqual(calls, [], 'nothing acknowledged or discarded')
  })

  it('an invalid request gets one schema-valid refusal and acts on nothing', async () => {
    for (const msg of [
      { type: 'failed_restore_action', all: true },
      { type: 'failed_restore_action', action: 'delete', all: true },
      { type: 'failed_restore_action', action: 'discard' },
      { type: 'failed_restore_action', action: 'discard', all: true, sessionId: 'c'.repeat(32) },
      { type: 'failed_restore_action', action: 'acknowledge', all: false },
    ]) {
      const { ctx, sent, calls } = stubCtx()
      await handle({}, PAIRED_PHONE, msg, ctx)
      assert.deepEqual(calls, [], JSON.stringify(msg))
      assert.equal(sent.length, 1)
      assert.equal(ServerFailedRestoreActionResultSchema.parse(sent[0]).code, 'FAILED_RESTORE_ACTION_INVALID')
    }
  })

  it('an over-long sessionId is rejected, not truncated into a different id, and not echoed', async () => {
    const { ctx, sent, calls } = stubCtx()
    await handle({}, PAIRED_PHONE, { type: 'failed_restore_action', action: 'discard', sessionId: 'a'.repeat(257) }, ctx)
    assert.deepEqual(calls, [])
    const reply = ServerFailedRestoreActionResultSchema.parse(sent[0])
    assert.equal(reply.code, 'FAILED_RESTORE_ACTION_INVALID')
    assert.equal('sessionId' in reply, false)
    // Control: the longest accepted id reaches the manager unchanged.
    await handle({}, PAIRED_PHONE, { type: 'failed_restore_action', action: 'discard', sessionId: 'a'.repeat(256) }, ctx)
    assert.deepEqual(calls, [['discard', { sessionId: 'a'.repeat(256) }]])
  })
})

describe('#9927 failed_restore_action schema', () => {
  it('accepts exactly one of sessionId or all: true', () => {
    assert.equal(FailedRestoreActionSchema.safeParse({ type: 'failed_restore_action', action: 'acknowledge', all: true }).success, true)
    assert.equal(ClientMessageSchema.safeParse({ type: 'failed_restore_action', action: 'discard', sessionId: 'd'.repeat(32) }).success, true)
    assert.equal(FailedRestoreActionSchema.safeParse({ type: 'failed_restore_action', action: 'discard' }).success, false)
    assert.equal(FailedRestoreActionSchema.safeParse({ type: 'failed_restore_action', action: 'discard', sessionId: 'x', all: true }).success, false)
    assert.equal(FailedRestoreActionSchema.safeParse({ type: 'failed_restore_action', action: 'retry', all: true }).success, false)
  })
})

describe('#9927 failed_restore_action end to end', () => {
  let dir = null
  let sm = null
  afterEach(() => {
    try { sm?.destroyAll() } catch { /* ignore */ }
    if (dir) { rmSync(dir, { recursive: true, force: true }); dir = null }
  })

  it('a linked phone discards an unrecoverable failure; its transcript is in the archive', async () => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-9927-handler-'))
    const statePath = join(dir, 'state.json')
    const id = 'e'.repeat(32)
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      sessions: [{
        id, name: 'Codex', provider: 'codex', cwd: '/tmp/fixture-9927', lastActivityAt: Date.now() - 25 * 60 * 60 * 1000,
        history: [{ type: 'message', messageType: 'user_input', content: 'fixture' }],
        failedRestore: { code: 'CODEX_NATIVE_LOCATOR_MISSING', message: 'no native locator', failureId: '1'.repeat(32) },
      }],
    }))
    sm = new SessionManager({ stateFilePath: statePath, skipPreflight: true })
    sm.restoreState()
    const sent = []
    const ctx = { transport: { send: (_ws, m) => sent.push(m) }, sessions: { sessionManager: sm } }
    await handleSessionMessage({}, PAIRED_PHONE, { type: 'failed_restore_action', action: 'discard', all: true }, ctx)
    assert.deepEqual(sent, [{ type: 'failed_restore_action_result', action: 'discard', ok: true, count: 1, kept: 0, remaining: 0 }])
    assert.doesNotThrow(() => ServerFailedRestoreActionResultSchema.parse(sent[0]))
    assert.deepEqual(sm.getFailedRestores(), [])
    const [row] = sm.listArchivedSessions().sessions
    assert.equal(row.sessionId, id)
    const page = await sm.getArchivedSessionHistory(row.archiveId)
    assert.equal(page.entries[0].content, 'fixture')
  })
})


describe('#9956 failed restore sibling refresh', () => {
  it('#10314 keeps two observers in sync after a zero-removal busy refusal and a successful retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-10314-roster-'))
    const sm = new SessionManager({ stateFilePath: join(dir, 'state.json'), skipPreflight: true })
    try {
      const id = 'a'.repeat(32)
      const saved = { id, name: 'Parked', provider: 'codex', cwd: dir,
        history: [{ type: 'message', messageType: 'user_input', content: 'preserved' }] }
      sm._failedRestores.set(id, { saved, failureId: id, error: new Error('fixture'), automaticArchiveReason: 'archive_full' })
      const origin = { readyState: 1 }
      const sibling = { readyState: 1 }
      const client = hostClient()
      const observers = new Map([origin, sibling].map(ws => [ws, { restores: sm.getFailedRestores(), messages: [] }]))
      const ctx = { sessions: { sessionManager: sm }, transport: {
        clients: new Map([[origin, client], [sibling, client]]),
        send: (ws, message) => {
          const observer = observers.get(ws)
          observer.messages.push(message)
          if (message.type === 'failed_restores_list') observer.restores = message.restores
          // The requesting dashboard refreshes its roster on an action result.
          if (message.type === 'failed_restore_action_result') observer.restores = sm.getFailedRestores()
        },
      } }
      for (const observer of observers.values()) assert.equal(observer.restores[0].automaticArchiveReason, 'archive_full')
      assert.equal(sm._sessionArchive.enqueue(saved).status, 'queued')
      const discard = { type: 'failed_restore_action', action: 'discard', sessionId: id }
      await handle(origin, client, discard, ctx)
      const refused = observers.get(origin).messages.find(m => m.type === 'failed_restore_action_result')
      assert.equal(refused.ok, false)
      assert.equal(refused.reason, 'archive_busy')
      assert.equal(refused.count, 0)
      const expected = sm.getFailedRestores()
      assert.equal(expected.length, 1, 'busy archive keeps the source row')
      assert.equal(expected[0].automaticArchiveReason, undefined, 'new evidence clears the automatic reason')
      assert.deepEqual(observers.get(origin).restores, expected, 'requesting dashboard refreshes after refusal')
      assert.deepEqual(observers.get(sibling).restores, expected, 'second dashboard clears its stale archive-full note')

      await sm._sessionArchive.whenIdle()
      await handle(origin, client, discard, ctx)
      const retried = observers.get(origin).messages.findLast(m => m.type === 'failed_restore_action_result')
      assert.equal(retried.ok, true)
      assert.equal(retried.count, 1)
      assert.deepEqual(sm.getFailedRestores(), [])
      for (const observer of observers.values()) assert.deepEqual(observer.restores, [], 'both dashboards remove the archived row')
    } finally {
      await sm._sessionArchive.whenIdle()
      sm.destroyAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const action of ['acknowledge', 'discard']) {
    it(`${action} refreshes every unbound connected client and clears the last failure report`, async () => {
      const { ctx } = stubCtx()
      const origin = { readyState: 1 }
      const sibling = { readyState: 1 }
      const bound = { readyState: 1 }
      const principal = { readyState: 1 }
      const unauth = { readyState: 1 }
      const closed = { readyState: 3 }
      const capable = { authenticated: true, clientCapabilities: new Set(['startup_restore_report_v1']) }
      ctx.transport.clients = new Map([[origin, capable], [sibling, capable], [bound, { ...capable, boundSessionId: 'bound' }], [principal, principalClient()], [unauth, { authenticated: false }], [closed, capable]])
      const received = new Map([...ctx.transport.clients.keys()].map(ws => [ws, []]))
      ctx.transport.send = (ws, msg) => received.get(ws).push(msg)
      let acted = false
      const report = { id: '1'.repeat(32), archivedInactive: 0, failedRestore: 1, unavailableDirectory: 0 }
      const sm = ctx.sessions.sessionManager
      sm.getStartupRestoreReport = () => acted ? undefined : report
      sm.getFailedRestores = () => action === 'discard' ? [] : [{ sessionId: 'parked', acknowledged: true }]
      sm.listSessions = () => []
      sm[action === 'discard' ? 'discardFailedRestores' : 'acknowledgeFailedRestores'] = () => { acted = true; return { ok: true, count: 1 } }
      await handle(origin, hostClient(), { type: 'failed_restore_action', action, all: true }, ctx)
      assert.deepEqual(received.get(sibling).map(m => m.type), ['failed_restores_list', 'session_list'])
      assert.deepEqual(received.get(sibling)[0].restores, sm.getFailedRestores())
      assert.equal(received.get(sibling)[1].startupRestoreReport.failedRestore, 0)
      assert.equal(received.get(origin).length, 3, 'caller also gets server truth after its result')
      for (const ws of [bound, principal, unauth, closed]) assert.equal(received.get(ws).length, 0)
    })
  }
})

describe('displayed failure generation acknowledgement', () => {
  it('acknowledges only the displayed generation, even if the same session re-fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-dismiss-snapshot-'))
    const sm = new SessionManager({ stateFilePath: join(dir, 'state.json') })
    try {
      const first = 'a'.repeat(32)
      const second = 'b'.repeat(32)
      const park = (id, failureId = id) => sm._failedRestores.set(id, { saved: { id, name: id, provider: 'codex', history: [] }, failureId, replayed: true, error: new Error('fixture') })
      park(first)
      park(second)
      const targets = sm.getFailedRestores().map(({ sessionId, failureId }) => ({ sessionId, failureId }))
      assert.equal('failedRestoreIds' in sm.getStartupRestoreReport(), false)
      park(first, 'new-generation')
      const sent = []
      const msg = { type: 'failed_restore_action', action: 'acknowledge', targets, requestId: 'dismiss-snapshot' }
      assert.equal(FailedRestoreActionSchema.safeParse(msg).success, true)
      await handle({}, hostClient(), msg, { transport: { send: (_ws, m) => sent.push(m) }, sessions: { sessionManager: sm } })
      assert.equal(ServerFailedRestoreActionResultSchema.parse(sent[0]).requestId, 'dismiss-snapshot')
      assert.equal(sent[0].count, 1)
      assert.deepEqual(sm.getFailedRestores().map(r => [r.sessionId, r.acknowledged]), [[first, false], [second, true]])
    } finally {
      sm.destroyAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('caps targets at 200 in schema and handler and rejects invalid combinations', async () => {
    const target = { sessionId: 'a', failureId: 'generation' }
    const valid = { type: 'failed_restore_action', action: 'acknowledge', targets: Array(200).fill(target) }
    assert.equal(FailedRestoreActionSchema.safeParse(valid).success, true)
    const accepted = stubCtx()
    await handle({}, hostClient(), valid, accepted.ctx)
    assert.equal(accepted.calls.length, 1)
    for (const extra of [{ targets: Array(201).fill(target) }, { targets: [target], sessionId: 'b' }, { targets: [target], all: true }, { targets: [] }, { targets: [{ sessionId: 'a' }] }, { targets: [{ ...target, failureId: '' }] }, { targets: [{ ...target, sessionId: 'a'.repeat(257) }] }, { targets: 'a' }, { ids: [] }]) {
      const msg = { type: 'failed_restore_action', action: 'acknowledge', ...extra }
      assert.equal(FailedRestoreActionSchema.safeParse(msg).success, false)
      const { ctx, calls, sent } = stubCtx()
      await handle({}, hostClient(), msg, ctx)
      assert.deepEqual(calls, [])
      assert.equal(sent[0].code, 'FAILED_RESTORE_ACTION_INVALID')
    }
    const msg = { type: 'failed_restore_action', action: 'discard', targets: [target] }
    assert.equal(FailedRestoreActionSchema.safeParse(msg).success, false)
    const { ctx, calls } = stubCtx()
    await handle({}, hostClient(), msg, ctx)
    assert.deepEqual(calls, [])
  })
})

describe('failed restore request correlation (D)', () => {
  for (const rejection of ['rate_limited', 'error', 'server_error']) {
    it(`echoes requestId on an early ${rejection}`, async () => {
      const { ctx, sent } = stubCtx()
      const ws = {}
      const client = hostClient()
      const clients = new Map([[ws, { ...client, authenticated: true }]])
      ctx.sessions.sessionManager.acknowledgeFailedRestores = () => { throw new Error('fixture handler failure') }
      const server = {
        clients, _authCtx: { clients },
        _rateLimiter: { check: () => ({ allowed: rejection !== 'rate_limited', retryAfterMs: 10 }) },
        _send: (_ws, m) => sent.push(m), _sendPreviewRefusal() {},
        sessionManager: ctx.sessions.sessionManager, _handlerCtx: ctx,
      }
      const msg = { type: 'failed_restore_action', action: rejection === 'error' ? 'invalid' : 'acknowledge', all: true, requestId: 'failed-restore-correlated' }
      await WsServer.prototype._handleMessage.call(server, ws, msg)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].type, rejection)
      assert.equal(sent[0].requestId, msg.requestId)
    })
  }
})

it('a stale row on one client cannot acknowledge the failure created after another client acts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-two-client-ack-'))
  const sm = new SessionManager({ stateFilePath: join(dir, 'state.json') })
  try {
    const id = 'a'.repeat(32)
    const park = failureId => sm._failedRestores.set(id, {
      saved: { id, name: 'Parked', provider: 'codex', history: [] },
      failureId, error: new Error('fixture'),
    })
    park('first')
    const firstSocket = { readyState: 1 }
    const secondSocket = { readyState: 1 }
    const received = new Map([[firstSocket, []], [secondSocket, []]])
    const client = hostClient()
    const ctx = { sessions: { sessionManager: sm }, transport: {
      clients: new Map([[firstSocket, client], [secondSocket, client]]),
      send: (ws, message) => received.get(ws).push(message),
    } }
    const displayedTargets = sm.getFailedRestores().map(({ sessionId, failureId }) => ({ sessionId, failureId }))
    const acknowledge = { type: 'failed_restore_action', action: 'acknowledge', targets: displayedTargets }
    await handle(secondSocket, client, acknowledge, ctx)
    assert.equal(sm.getFailedRestores()[0].acknowledged, true)
    park('replacement')
    await handle(firstSocket, client, acknowledge, ctx)
    assert.equal(received.get(firstSocket).findLast(m => m.type === 'failed_restore_action_result').count, 0)
    assert.equal(sm.getFailedRestores()[0].acknowledged, false)
    assert.equal(sm.getFailedRestores()[0].failureId, 'replacement')
    assert.equal(received.get(secondSocket).findLast(m => m.type === 'failed_restores_list').restores[0].acknowledged, false)
  } finally {
    sm.destroyAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
