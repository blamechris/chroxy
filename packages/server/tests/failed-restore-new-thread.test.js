import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { failedRestoreHandlers } from '../src/handlers/failed-restore-handlers.js'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { ClientMessageSchema, ServerFailedRestoreNewThreadResultSchema } from '@chroxy/protocol'
import { recordingCtx, principalClient } from './principal-test-helpers.js'

class Provider extends EventEmitter {
  static constructed = []
  static get capabilities() { return {} }
  constructor(opts) {
    super()
    Provider.constructed.push(opts)
    this.cwd = opts.cwd
    this.model = opts.model
    this.permissionMode = opts.permissionMode || 'approve'
  }
  start() {}
  destroy() {}
  sendMessage() {}
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
}
class SlowProvider extends Provider {
  start() { return new Promise((resolve, reject) => { this.finish = resolve; this.fail = reject }) }
}
class ShellProvider extends Provider { static isUserShell = true }
declareUnknownCustomization(Provider, SlowProvider, ShellProvider)
registerProvider('test-failed-new-thread', Provider)
registerProvider('test-failed-new-thread-slow', SlowProvider)
registerProvider('test-failed-new-thread-shell', ShellProvider)

const ID = 'a'.repeat(32)
let dir, sm
function setup(over = {}) {
  dir = mkdtempSync(join(tmpdir(), 'chroxy-failed-new-'))
  sm = new SessionManager({ stateFilePath: join(dir, 'state.json'), skipPreflight: true, maxSessions: 10, providerType: 'test-failed-new-thread' })
  const saved = {
    id: ID, name: 'Old work', provider: 'test-failed-new-thread', model: 'kept-model', cwd: dir,
    permissionMode: 'auto', codexSandbox: 'danger-full-access', sdkSessionId: 'old-conversation',
    nativeResume: { threadId: 'old-thread' },
    history: [
      { type: 'message', messageType: 'user_input', content: 'old question' },
      { type: 'message', messageType: 'response', content: 'old answer' },
    ], ...over,
  }
  sm._registerFailedRestore(saved, Object.assign(new Error('no locator'), { code: 'CODEX_NATIVE_LOCATOR_MISSING' }))
  return { sessionId: ID, failureId: sm._failedRestores.get(ID).failureId }
}
afterEach(() => {
  sm?.destroyAll()
  if (dir) rmSync(dir, { recursive: true, force: true })
  sm = null; dir = null; Provider.constructed = []
})

describe('start a new thread from a failed restore', () => {
  for (const includeTranscript of [undefined, false, true]) {
    it(`transcript opt-in ${includeTranscript}; predecessor and archive stay unchanged`, async () => {
      const target = setup()
      const before = { ...sm._failedRestores.get(ID), saved: structuredClone(sm._failedRestores.get(ID).saved) }
      const r = await sm.startNewThreadFromFailedRestore({ ...target, includeTranscript })
      assert.equal(r.ok, true, r.message)
      assert.notEqual(r.sessionId, ID)
      assert.equal(r.sourceSessionId, ID)
      const first = sm._history.getHistory(r.sessionId)[0]
      assert.equal(first.messageType, 'system')
      assert.ok(first.content.includes('failed restore "Old work"'))
      if (includeTranscript) {
        assert.equal(r.seed.messagesIncluded, 2)
        assert.ok(r.seed.bytes <= 32 * 1024)
        assert.ok(first.content.includes('2 of 2 messages'))
        assert.ok(first.content.includes('first message'))
        const claim = (await sm.claimContinuationSeed(r.sessionId))
        assert.ok(claim.item.content.text.includes('old question'))
        await sm.settleContinuationSeed(r.sessionId, claim.token, true)
        assert.equal((await sm.claimContinuationSeed(r.sessionId)), null)
      } else {
        assert.equal(r.seed, undefined)
        assert.equal(sm._continuationSeeds.has(r.sessionId), false)
        assert.equal((await sm.claimContinuationSeed(r.sessionId)), null)
        assert.ok(first.content.includes('Started fresh'))
        assert.ok(first.content.includes('carries no earlier conversation'))
      }
      assert.deepEqual(sm._failedRestores.get(ID), before, 'the parked record must not change')
      const row = sm.getFailedRestores().find(row => row.sessionId === ID)
      assert.equal(row.failureId, target.failureId)
      assert.equal(row.acknowledged, false)
      assert.equal(row.worktreeBacked, false)
      assert.equal(sm.listArchivedSessions().sessions.length, 0, 'nothing auto-archived')
      const onDisk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      assert.ok(onDisk.sessions.some(row => row.id === ID), 'predecessor remains durable')
      const opts = Provider.constructed[0]
      assert.equal(opts.cwd, dir)
      assert.equal(opts.model, 'kept-model')
      assert.equal(opts.permissionMode, 'approve')
      assert.equal(opts.codexSandbox, undefined)
      assert.equal(opts.nativeResume, undefined)
      assert.equal(opts.resumeSessionId ?? null, null)
      assert.equal(sm._sessions.get(r.sessionId).worktreePath ?? null, null)
    })
  }
  for (const withBinding of [true, false]) {
    for (const nested of [false, true]) {
      it(`refuses worktree-backed cwd ${nested ? 'inside' : 'at root'}, binding ${withBinding}`, async () => {
        const target = setup()
        const worktreeBase = join(dir, 'worktrees')
        const worktreePath = join(worktreeBase, ID)
        const cwd = nested ? join(worktreePath, 'src') : worktreePath
        mkdirSync(cwd, { recursive: true })
        sm._worktreeBase = worktreeBase
        const parked = sm._failedRestores.get(ID)
        parked.saved.cwd = cwd
        if (withBinding) parked.saved.worktreePath = worktreePath
        const before = { ...parked, saved: structuredClone(parked.saved) }
        assert.equal(sm.getFailedRestores()[0].worktreeBacked, true)
        sm._archiveCommonRefusal = () => { throw new Error('worktree refusal must precede provider/cwd checks') }
        sm._startSuccessorThread = () => { throw new Error('must not start a successor') }
        const result = await sm.startNewThreadFromFailedRestore({ ...target, includeTranscript: true })
        assert.equal(result.ok, false)
        assert.equal(result.code, 'FAILED_RESTORE_NEW_THREAD_WORKTREE')
        assert.equal(result.message, 'This session ran in its own worktree, which the failed entry still owns. Retry it, or archive it and start a new session in the main folder.')
        assert.equal(Provider.constructed.length, 0)
        assert.equal(sm._sessions.size, 0)
        assert.equal(sm._failedRestoreNewThreads.size, 0)
        assert.deepEqual(sm._failedRestores.get(ID), before)
      })
    }
  }
  it('refuses an explicit worktree binding even when cwd is outside the managed root', async () => {
    const target = setup({ worktreePath: '/old/worktree' })
    assert.equal(sm.getFailedRestores()[0].worktreeBacked, true)
    assert.equal((await sm.startNewThreadFromFailedRestore(target)).code, 'FAILED_RESTORE_NEW_THREAD_WORKTREE')
    assert.equal(sm._sessions.size, 0)
  })
  it('preserves a saved provider-default model even when the daemon has a configured model', async () => {
    const target = setup({ model: null })
    sm._defaultModel = 'daemon-configured-model'
    const result = await sm.startNewThreadFromFailedRestore(target)
    assert.equal(result.ok, true, result.message)
    assert.equal(Provider.constructed[0].model, null, 'null explicitly selects the provider default')
  })
  it('keeps the existing archive default-model behavior unchanged', async () => {
    setup({ model: null })
    sm._defaultModel = 'daemon-configured-model'
    const saved = sm._failedRestores.get(ID).saved
    const started = sm._startSuccessorThread(saved, { origin: 'archive', includeTranscript: true, settleTimeoutMs: 30_000 })
    assert.equal((await started.settled).ok, true)
    assert.equal(Provider.constructed[0].model, 'daemon-configured-model')
  })
  it('stale failure id or unusable saved record is not found', async () => {
    const target = setup()
    assert.equal((await sm.startNewThreadFromFailedRestore({ ...target, failureId: 'stale' })).code, 'FAILED_RESTORE_NOT_FOUND')
    sm._failedRestores.get(ID).saved = null
    assert.equal((await sm.startNewThreadFromFailedRestore(target)).code, 'FAILED_RESTORE_NOT_FOUND')
    assert.equal(Provider.constructed.length, 0)
  })
  for (const [over, code] of [
    [{ cwd: '/nonexistent/chroxy-new-thread-test' }, 'ARCHIVE_RESTORE_CWD_MISSING'],
    [{ provider: 'not-registered-new-thread' }, 'ARCHIVE_RESTORE_PROVIDER_UNAVAILABLE'],
    [{ provider: 'test-failed-new-thread-shell' }, 'ARCHIVE_RESTORE_FORBIDDEN_USER_SHELL'],
    [{ environmentId: 'missing-env' }, 'ENVIRONMENT_UNAVAILABLE'],
  ]) {
    it(`refuses ${code} before creating`, async () => {
      const target = setup(over)
      assert.equal((await sm.startNewThreadFromFailedRestore(target)).code, code)
      assert.equal(Provider.constructed.length, 0)
      assert.equal(sm._failedRestores.size, 1)
    })
  }
  it('checks connection authority before creating', async () => {
    const target = setup()
    await assert.rejects(sm.startNewThreadFromFailedRestore(target, { isAuthorized: () => false }), { code: 'CONNECTION_AUTHORITY_REVOKED' })
    assert.equal(Provider.constructed.length, 0)
  })
  it('double submit is busy during settlement and after a wait times out', async () => {
    const target = setup({ provider: 'test-failed-new-thread-slow' })
    const first = sm.startNewThreadFromFailedRestore(target, { settleTimeoutMs: 5 })
    const stale = await sm.startNewThreadFromFailedRestore({ ...target, failureId: 'stale' })
    assert.equal(stale.code, 'FAILED_RESTORE_NOT_FOUND', 'stale targets stay not found during settlement')
    const duplicate = await sm.startNewThreadFromFailedRestore(target)
    assert.equal(duplicate.code, 'FAILED_RESTORE_NEW_THREAD_BUSY')
    // Keep the event loop alive while the production settle timer is unref'd.
    const keepAlive = setInterval(() => {}, 100)
    let r
    try { r = await first } finally { clearInterval(keepAlive) }
    assert.equal(r.ok, true)
    assert.equal((await sm.startNewThreadFromFailedRestore(target)).code, 'FAILED_RESTORE_NEW_THREAD_BUSY')
    assert.equal(Provider.constructed.length, 1)
    sm._sessions.get(r.sessionId).session.finish()
    await sm.awaitSessionStart(r.sessionId, null)
    const next = sm.startNewThreadFromFailedRestore(target)
    await new Promise(setImmediate)
    const newest = [...sm._sessions.values()].at(-1)
    newest.session.finish()
    assert.equal((await next).ok, true, 'a later deliberate start is allowed')
  })
  for (const action of ['acknowledge', 'discard']) {
    it(`${action} during pending start leaves the successor running and clears busy`, async () => {
      const target = setup({ provider: 'test-failed-new-thread-slow' })
      const pending = sm.startNewThreadFromFailedRestore(target)
      await new Promise(setImmediate)
      const [newId, entry] = [...sm._sessions.entries()][0]
      assert.equal(sm._locks.isLocked(ID), false, 'release the entry lock before start settles')
      assert.equal(sm._failedRestoreNewThreads.get(ID), newId)
      assert.equal((await sm.startNewThreadFromFailedRestore(target)).code, 'FAILED_RESTORE_NEW_THREAD_BUSY')
      const result = action === 'acknowledge'
        ? (await sm.acknowledgeFailedRestores({ sessionId: ID }))
        : (await sm.discardFailedRestores({ sessionId: ID }))
      assert.equal(result.ok, true, result.message)
      assert.equal(result.count, 1)
      assert.equal(sm._sessions.get(newId), entry)
      assert.equal(entry._starting, true)
      entry.session.finish()
      assert.equal((await pending).ok, true)
      assert.equal(sm._sessions.get(newId), entry, 'successor remains live')
      assert.equal(sm._failedRestoreNewThreads.has(ID), false, 'no stuck busy marker')
      assert.equal(sm._failedRestores.has(ID), action === 'acknowledge')
    })
  }
  it('reports asynchronous start failure and keeps the predecessor intact', async () => {
    const target = setup({ provider: 'test-failed-new-thread-slow' })
    const before = { ...sm._failedRestores.get(ID), saved: structuredClone(sm._failedRestores.get(ID).saved) }
    const pending = sm.startNewThreadFromFailedRestore(target)
    await new Promise(setImmediate)
    const [newId, live] = [...sm._sessions.entries()][0]
    live.session.fail(Object.assign(new Error('start broke'), { code: 'TEST_START_FAILED' }))
    assert.equal((await pending).code, 'TEST_START_FAILED')
    assert.deepEqual(sm._failedRestores.get(ID), before)
    assert.equal(sm._sessions.has(newId), false)
    assert.equal(sm._sessions.size, 0, 'the failed successor must be removed')
  })
})

const handle = failedRestoreHandlers.failed_restore_new_thread
const msg = { type: 'failed_restore_new_thread', sessionId: ID, failureId: 'failure', requestId: 'req-1' }
function handlerCtx() {
  const sent = [], calls = [], order = []
  let authorized = true
  return { sent, calls, order, revoke: () => { authorized = false }, ctx: {
    services: { config: {} },
    transport: { send: (_ws, m) => { sent.push(m); order.push('reply') }, broadcastSessionList: () => order.push('list'), isConnectionAuthorized: () => authorized },
    sessions: { sessionManager: { startNewThreadFromFailedRestore: async (...args) => { calls.push(args); return { ok: true, sessionId: 'new', sourceSessionId: ID } } } },
  } }
}
describe('failed_restore_new_thread handler and protocol', () => {
  for (const client of [{ authenticated: true, boundSessionId: ID }, principalClient()]) {
    it('refuses bound clients before validation or lookup', async () => {
      const { ctx, sent, touched } = recordingCtx()
      await handle({}, client, {}, ctx)
      assert.deepEqual(touched, [])
      assert.equal(ServerFailedRestoreNewThreadResultSchema.parse(sent[0]).refused, true)
      const dispatch = recordingCtx()
      await handleSessionMessage({}, client, msg, dispatch.ctx)
      assert.ok(dispatch.touched.every(path => path === 'sessions.sessionManager'), 'dispatch may read the manager but must not call it')
      assert.equal(dispatch.sent.length, 1)
    })
  }
  for (const over of [{ sessionId: '' }, { sessionId: 3 }, { sessionId: 'a'.repeat(257) }, { failureId: '' }, { failureId: null }, { failureId: 'f'.repeat(257) }, { includeTranscript: 'true' }, { includeTranscript: 1 }, { requestId: '' }, { requestId: 3 }, { requestId: 'r'.repeat(201) }]) {
    it(`rejects invalid input ${JSON.stringify(over).slice(0, 65)}`, async () => {
      const fixture = handlerCtx()
      assert.equal(ClientMessageSchema.safeParse({ ...msg, ...over }).success, false)
      await handle({}, {}, { ...msg, ...over }, fixture.ctx)
      assert.equal(fixture.calls.length, 0)
      assert.equal(ServerFailedRestoreNewThreadResultSchema.parse(fixture.sent[0]).code, 'FAILED_RESTORE_NEW_THREAD_INVALID')
    })
  }
  it('replies with a refusal message without broadcasting a session creation', async () => {
    const fixture = handlerCtx()
    fixture.ctx.sessions.sessionManager.startNewThreadFromFailedRestore = async () => ({ ok: false, code: 'FAILED_RESTORE_NOT_FOUND', message: 'That failure is no longer parked.' })
    await handle({}, {}, msg, fixture.ctx)
    assert.deepEqual(fixture.order, ['reply'])
    assert.deepEqual(ServerFailedRestoreNewThreadResultSchema.parse(fixture.sent[0]), {
      type: 'failed_restore_new_thread_result', requestId: msg.requestId, sourceSessionId: ID,
      ok: false, code: 'FAILED_RESTORE_NOT_FOUND', message: 'That failure is no longer parked.',
    })
  })
  for (const includeTranscript of [undefined, false, true]) {
    it(`valid request ${includeTranscript} creates, broadcasts then replies with correlation`, async () => {
      const fixture = handlerCtx()
      const request = { ...msg, includeTranscript }
      assert.equal(ClientMessageSchema.safeParse(request).success, true)
      await handle({}, { isPrimaryToken: true }, request, fixture.ctx)
      assert.equal(fixture.calls[0][0].includeTranscript, includeTranscript ?? false)
      assert.equal(fixture.calls[0][1].allowAuto, true)
      assert.equal(fixture.calls[0][1].isAuthorized(), true)
      fixture.revoke()
      assert.equal(fixture.calls[0][1].isAuthorized(), false)
      assert.deepEqual(fixture.order, ['list', 'reply'])
      assert.equal(ServerFailedRestoreNewThreadResultSchema.parse(fixture.sent[0]).requestId, msg.requestId)
    })
  }
})
