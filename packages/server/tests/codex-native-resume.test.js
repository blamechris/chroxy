import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { bindNativeOwnership, policyNoBroader, resumeParams, validateLocator, validateEcho, isNativeResumeVersionVerified, NATIVE_RESUME_VERIFIED_VERSIONS } from '../src/codex-native-resume.js'
import '../src/providers.js'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-native-resume-'))
  const cwd = join(dir, 'cwd'), home = join(dir, 'native'), skills = join(dir, 'skills')
  for (const path of [cwd, home, skills]) mkdirSync(path)
  const init = { userAgent: 'Codex Desktop/0.154.0 (Mac OS 27.0.1; arm64) chroxy', codexHome: home }
  const echo = { thread: { id: 'native-original', cwd, modelProvider: 'openai', ephemeral: false, model: 'gpt-native', reasoningEffort: 'high' }, cwd, model: 'gpt-native', modelProvider: 'openai', reasoningEffort: 'high', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false } }
  const calls = [], clients = []
  let response = echo, initialize = init, rejection = null, gate = null, persist = true
  const factory = () => {
    const c = new EventEmitter()
    c.initialize = async () => initialize
    c.kill = () => { c.killed = true }
    c.request = async (method, params) => {
      calls.push([method, params])
      if (method === 'thread/start' || method === 'thread/resume') { if (gate) await gate; if (rejection) throw rejection; return response }
      if (method === 'thread/read') return { thread: response.thread }
      if (method === 'turn/start') return { turn: { id: 'turn-next' } }
      return {}
    }
    clients.push(c)
    return c
  }
  const opts = { cwd, skillsDir: skills, repoSkillsDir: null, codexSandbox: 'read-only', nativeHostResolver: () => 'opaque-host-a', nativeOwnerResolver: () => 'fixture-owner', clientFactory: factory, nativeResumePersist: () => persist }
  return { dir, cwd, home, echo, init, calls, clients, opts, session: extra => new CodexAppServerSession({ ...opts, ...extra }),
    response: value => { response = value }, initialize: value => { initialize = value }, reject: value => { rejection = value }, gate: value => { gate = value }, persist: value => { persist = value }, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
async function saved(f) { const s = f.session(); await s.start(); const locator = s.nativeResumeState; assert.ok(locator, 'verified start provides a durable locator'); await s.destroy(); f.calls.length = 0; return locator }
const rpc = f => f.calls.filter(([m]) => ['thread/start', 'thread/resume', 'turn/start'].includes(m))

describe('Codex native restart contract', () => {
  for (const kind of ['fresh', 'restored']) it(`updates nativeResume across Approve and Auto switches on a ${kind} session (#9756)`, async () => {
    const f = fixture(); let s
    try {
      const extra = kind === 'restored' ? { nativeResume: await saved(f), isRestore: true } : {}
      s = f.session(extra)
      await s.start()
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
      for (const [mode, expected] of [['auto', false], ['approve', true], ['acceptEdits', true], ['auto', false], ['approve', true]]) {
        assert.equal(s.setPermissionMode(mode), true)
        assert.equal(s.providerRuntimeCapabilities.nativeResume, expected, mode)
        if (expected) assert.equal(validateLocator(s.nativeResumeState, mode).permissionMode, mode)
        else assert.throws(() => validateLocator(s.nativeResumeState, mode), { code: 'CODEX_NATIVE_PERMISSION_MISMATCH' })
      }
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('mode switches do not claim nativeResume without a verified locator (#9756)', async () => {
    const f = fixture(); let s
    try {
      f.initialize({ ...f.init, userAgent: 'codex/0.164.0' })
      s = f.session({ permissionMode: 'auto' })
      await s.start()
      assert.equal(s.nativeResumeState, null)
      for (const mode of ['approve', 'auto', 'approve']) {
        assert.equal(s.setPermissionMode(mode), true)
        assert.equal(s.providerRuntimeCapabilities.nativeResume, 'unknown', mode)
      }
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('tells clients the current nativeResume capability after each mode switch (#9756)', async () => {
    const f = fixture(); let s
    try {
      const locator = await saved(f)
      s = f.session({ nativeResume: locator, isRestore: true })
      await s.start()
      const frames = []
      const ctx = nsCtx({
        sessionManager: { getSession: id => id === 'native-session' ? { session: s, provider: 'codex' } : null },
        config: { allowAutoPermissionMode: true },
        broadcastToSession: (targetSessionId, frame) => frames.push({ targetSessionId, frame }),
        send: (_ws, frame) => assert.fail(`Unexpected response: ${frame.type}`),
      })
      const client = { id: 'native-resume-client', activeSessionId: 'other-session' }
      for (const [mode, expected] of [['auto', false], ['approve', true]]) {
        frames.length = 0
        settingsHandlers.set_permission_mode({}, client, { sessionId: 'native-session', mode, confirmed: true }, ctx)
        assert.equal(s.permissionMode, mode)
        const runtime = frames.filter(({ frame }) => frame.type === 'provider_runtime_info')
        assert.equal(runtime.length, 1, `runtime refresh for ${mode}`)
        assert.equal(runtime[0].targetSessionId, 'native-session')
        assert.equal(runtime[0].frame.sessionId, 'native-session')
        assert.deepEqual(runtime[0].frame.capabilities.find(cap => cap.name === 'nativeResume'), { name: 'nativeResume', state: expected })
        assert.ok(frames.some(({ targetSessionId, frame }) => targetSessionId === 'native-session' && frame.type === 'permission_mode_changed' && frame.mode === mode))
      }
    } finally { await s?.destroy(); f.cleanup() }
  })
  for (const kind of ['model', 'effort']) it(`does not advertise nativeResume after Auto to Approve with unverified ${kind} (#9756)`, async () => {
    const f = fixture(); let s
    try {
      s = f.session({ nativeResume: await saved(f), isRestore: true })
      await s.start()
      const frames = []
      const ctx = nsCtx({
        sessionManager: { getSession: id => id === 'native-session' ? { session: s, provider: 'codex' } : null },
        config: { allowAutoPermissionMode: true },
        broadcastToSession: (targetSessionId, frame) => frames.push({ targetSessionId, frame }),
        send: (_ws, frame) => assert.fail(`Unexpected response: ${frame.type}`),
      })
      const client = { id: 'native-resume-client', activeSessionId: 'other-session' }
      settingsHandlers.set_permission_mode({}, client, { sessionId: 'native-session', mode: 'auto', confirmed: true }, ctx)
      assert.equal(kind === 'model' ? s.setModel('gpt-changed') : s.setThinkingLevel('low'), true)
      await s.sendMessage('change native settings')
      // thread/read cannot confirm the dispatched settings.
      f.response({ ...f.echo, thread: { id: 'native-original' } })
      f.clients.at(-1).emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-next', status: 'completed' } } })
      await settle()
      assert.equal(f.calls.filter(([method]) => method === 'thread/read').length, 1)
      assert.equal(s.nativeResumeState.settingsVerified, false)
      settingsHandlers.set_permission_mode({}, client, { sessionId: 'native-session', mode: 'approve', confirmed: true }, ctx)
      assert.equal(s.permissionMode, 'approve')
      assert.throws(() => validateLocator(s.nativeResumeState, 'approve'), { code: 'CODEX_NATIVE_SETTINGS_UNKNOWN' })
      const runtime = frames.filter(({ frame }) => frame.type === 'provider_runtime_info')
      assert.ok(runtime.length > 0, 'Auto switch emits a runtime refresh')
      for (const { targetSessionId, frame } of runtime) {
        assert.equal(targetSessionId, 'native-session')
        assert.equal(frame.sessionId, 'native-session')
        assert.deepEqual(frame.capabilities.find(cap => cap.name === 'nativeResume'), { name: 'nativeResume', state: false })
      }
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      assert.equal(s.nativeRestoreVerified, true, 'settings verification does not undo the successful restore')
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('resumes native identity without settings/history/instruction overrides', async () => {
    const f = fixture()
    try {
      const locator = await saved(f), s = f.session({ nativeResume: locator, isRestore: true })
      assert.equal(s.providerRuntimeCapabilities.nativeResume, 'unknown')
      await s.start()
      assert.equal(s.resumeSessionId, 'native-original')
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
      assert.equal(rpc(f)[0][0], 'thread/resume')
      const params = rpc(f)[0][1]
      assert.equal(params.threadId, 'native-original')
      for (const key of ['model', 'modelProvider', 'history', 'path', 'baseInstructions', 'developerInstructions']) assert.equal(key in params, false, key)
      assert.equal(params.config?.model_reasoning_effort, undefined)
      assert.equal(params.config?.['features.default_mode_request_user_input'], true, 'a resumed thread asks for the question tool too')
      assert.equal(s.bootedModel, 'gpt-native')
      assert.equal(s.thinkingLevel, 'high')
      assert.equal(s.nativeResumeState.model.requested, null)
      assert.equal(s.nativeResumeState.model.observed, 'gpt-native')
      await s.destroy()
    } finally { f.cleanup() }
  })
  for (const [name, alter] of [
    ['identity mismatch', f => f.response({ ...f.echo, thread: { ...f.echo.thread, id: 'replacement' } })],
    ['broader network', f => f.response({ ...f.echo, sandbox: { type: 'readOnly', networkAccess: true } })],
    ['broader mode', f => f.response({ ...f.echo, sandbox: { type: 'dangerFullAccess' } })],
    ['unknown policy', f => f.response({ ...f.echo, sandbox: { type: 'externalSandbox', networkAccess: 'enabled' } })],
    ['changed reviewer', f => f.response({ ...f.echo, approvalsReviewer: 'auto_review' })],
    ['changed model', f => f.response({ ...f.echo, model: 'default-replacement' })],
    ['changed effort', f => f.response({ ...f.echo, reasoningEffort: 'low' })],
    ['missing effort echo', f => { const echo = { ...f.echo }; delete echo.reasoningEffort; f.response(echo) }],
    ['missing policy echo', f => { const echo = { ...f.echo }; delete echo.sandbox; f.response(echo) }],
    ['moved native home', f => f.initialize({ ...f.init, codexHome: f.cwd })],
    ['unverified version', f => f.initialize({ ...f.init, userAgent: 'codex/0.155.0 (x)' })],
    ['missing thread', f => f.reject(new Error('not found'))],
    ['unsupported method', f => { const e = new Error('method unavailable'); e.jsonRpcCode = -32601; f.reject(e) }],
    ['transport refusal', f => f.reject(new Error('transport closed'))],
  ]) it(`parks ${name} without replacement or input`, async () => {
    const f = fixture()
    try {
      const locator = await saved(f); alter(f)
      const s = f.session({ nativeResume: locator, isRestore: true })
      let ready = 0; s.on('ready', () => ready++)
      await assert.rejects(s.start(), e => typeof e.code === 'string' && e.code.startsWith('CODEX_NATIVE_'))
      assert.equal(ready, 0)
      assert.equal(rpc(f).some(([m]) => m === 'thread/start' || m === 'turn/start'), false)
      assert.deepEqual(s.nativeResumeState, locator, 'original recipe retained')
      assert.equal(f.clients.at(-1).killed, true)
      await s.destroy()
    } finally { f.cleanup() }
  })
  for (const [name, patch] of [['host', { hostBinding: 'different' }], ['provider', { provider: 'claude' }], ['driver', { driver: 'exec' }], ['schema', { schemaVersion: 99 }], ['permission', { permissionMode: 'auto' }], ['version', { binaryVersion: '0.128.0' }]]) it(`rejects changed ${name} before native RPC`, async () => {
    const f = fixture()
    try { const locator = { ...await saved(f), ...patch }, s = f.session({ nativeResume: locator, isRestore: true }); await assert.rejects(s.start(), e => e.code.startsWith('CODEX_NATIVE_')); assert.equal(rpc(f).length, 0); await s.destroy() } finally { f.cleanup() }
  })
  it('legacy restore cannot create fresh upstream context', async () => {
    const f = fixture()
    try { const s = f.session({ isRestore: true }); await assert.rejects(s.start(), { code: 'CODEX_NATIVE_LOCATOR_MISSING' }); assert.equal(f.clients.length, 0); await s.destroy() } finally { f.cleanup() }
  })
  it('input during async resume is rejected and completed history never replayed', async () => {
    const f = fixture()
    try {
      const locator = await saved(f); let release; f.gate(new Promise(r => { release = r }))
      const s = f.session({ nativeResume: locator, isRestore: true }); s.on('error', () => {})
      const starting = s.start(); await new Promise(r => setImmediate(r)); let admission
      await s.sendMessage('too soon', [], { onInputAdmission: a => { admission = a } })
      assert.equal(admission.delivery, 'not_dispatched')
      release(); await starting
      assert.equal(rpc(f).filter(([m]) => m === 'turn/start').length, 0)
      await s.sendMessage('new input once')
      assert.equal(rpc(f).filter(([m]) => m === 'turn/start').length, 1)
      await s.destroy()
    } finally { f.cleanup() }
  })
  for (const kind of ['restore', 'takeover']) {
    it(`#9781 refuses A then B after turn/started during ${kind} resume and preserves later FIFO`, async () => {
      const f = fixture()
      let s, release
      try {
        const locator = await saved(f)
        f.gate(new Promise(resolve => { release = resolve }))
        s = f.session(kind === 'restore'
          ? { nativeResume: locator, isRestore: true }
          : { takeoverThreadId: locator.threadId })
        const errors = [], queued = [], dequeued = [], admissions = []
        s.on('error', error => errors.push(error))
        s.on('message_queued', event => queued.push(event))
        s.on('message_dequeued', event => dequeued.push(event))
        const starting = s.start()
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(rpc(f).map(([method]) => method), ['thread/resume'])
        const client = f.clients.at(-1)
        client.emit('notification', { method: 'turn/started', params: { threadId: locator.threadId, turn: { id: 'native-live' } } })
        assert.equal(s._isBusy, true, 'native turn started before the resume response')
        for (const prompt of ['A', 'B']) {
          await s.sendMessage(prompt, [], { onInputAdmission: admission => admissions.push(admission) })
        }
        release()
        await starting
        await new Promise(resolve => setImmediate(resolve))
        client.emit('notification', { method: 'turn/completed', params: { threadId: locator.threadId, turn: { id: 'native-live', status: 'completed' } } })
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(admissions, ['A', 'B'].map(() => ({
          status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
          reason: 'not_runnable', message: 'The provider session is not started.',
        })))
        assert.equal(errors.length, 2)
        assert.equal(queued.length, 0)
        assert.equal(dequeued.length, 0)
        assert.equal(rpc(f).some(([method]) => method === 'turn/start'), false, 'refused input is never replayed')
        await s.sendMessage('later A')
        await s.sendMessage('later B')
        client.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-next', status: 'completed' } } })
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(rpc(f).filter(([method]) => method === 'turn/start').map(([, params]) => params.input[0].text), ['later A', 'later B'])
      } finally { release?.(); await s?.destroy(); f.cleanup() }
    })
  }
  it('retains skills admission and native cumulative usage baseline', async () => {
    const f = fixture()
    try {
      const locator = await saved(f); locator.skillsPrepended = true; locator.threadTotals = { inputTokens: 100, cachedInputTokens: 10, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 105 }
      const s = f.session({ nativeResume: locator, isRestore: true }); s._buildCombinedSkillsPrefix = () => 'DO NOT REPEAT'
      await s.start(); await s.sendMessage('new')
      assert.equal(rpc(f).at(-1)[1].input[0].text, 'new')
      assert.equal(s._turnUsageBreakdown({ tokenUsage: { total: { inputTokens: 120, outputTokens: 8 } } }).inputTokens, 20)
      await s.destroy()
    } finally { f.cleanup() }
  })
  // #7804 — what the first turn after a resume reports. Hand-written numbers.
  async function firstTurnAfterResume(threadTotals, tokenTotal) {
    const f = fixture()
    try {
      const locator = await saved(f); locator.threadTotals = threadTotals
      const s = f.session({ nativeResume: locator, isRestore: true })
      const got = []
      s.on('result', (d) => got.push(d.usage))
      await s.start(); await s.sendMessage('go')
      s._onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: locator.threadId, turnId: 'turn-next', tokenUsage: tokenTotal } })
      s._onNotification({ method: 'turn/completed', params: { threadId: locator.threadId, turn: { id: 'turn-next', items: [], status: 'completed', error: null, durationMs: 1 } } })
      await s.destroy()
      return got
    } finally { f.cleanup() }
  }
  const bd = (o) => ({ totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, ...o })
  // Passes on the unfixed source too (the baseline was already the restored totals).
  it('a resume with KNOWN totals: the first turn reports only what was spent after it (#7804)', async () => {
    const got = await firstTurnAfterResume(bd({ inputTokens: 1000, outputTokens: 10 }), { total: bd({ inputTokens: 1300, outputTokens: 25 }), last: bd({ inputTokens: 300, outputTokens: 15 }) })
    assert.deepEqual(got.map((u) => [u.input_tokens, u.output_tokens]), [[300, 15]])
  })
  // Passes on the unfixed source too. Pins today's behaviour: with no saved totals
  // the first turn is the update's `last`, not the cumulative total.
  it('a resume with UNKNOWN totals: the first turn reports the update\'s last figure (#7804)', async () => {
    const got = await firstTurnAfterResume(null, { total: bd({ inputTokens: 5000, outputTokens: 90 }), last: bd({ inputTokens: 200, outputTokens: 7 }) })
    assert.deepEqual(got.map((u) => [u.input_tokens, u.output_tokens]), [[200, 7]])
  })
  it('failed durable write never exposes native-ready input', async () => {
    const f = fixture()
    try { const locator = await saved(f); f.persist(false); const s = f.session({ nativeResume: locator, isRestore: true }); let ready = false; s.on('ready', () => { ready = true }); await assert.rejects(s.start(), { code: 'CODEX_NATIVE_PERSIST_FAILED' }); assert.equal(ready, false); assert.equal(s._processReady, false); await s.destroy() } finally { f.cleanup() }
  })
})
describe('native policy and binding', () => {
  it('compares roots/network/tmp rights independently', () => {
    const f = fixture()
    try {
      const old = { type: 'workspaceWrite', writableRoots: [f.cwd], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true }
      assert.equal(policyNoBroader(old, old), true)
      assert.equal(policyNoBroader({ type: 'readOnly', networkAccess: false }, old), true)
      for (const patch of [{ writableRoots: [f.dir] }, { networkAccess: true }, { excludeSlashTmp: false }, { excludeTmpdirEnvVar: false }, { type: 'dangerFullAccess' }, { futureRight: true }]) assert.equal(policyNoBroader({ ...old, ...patch }, old), false, JSON.stringify(patch))
      const params = resumeParams({ threadId: 'n', cwd: f.cwd, sandboxPolicy: old, approvalPolicy: 'on-request', approvalsReviewer: 'user' })
      assert.equal(params.config.sandbox_workspace_write.exclude_slash_tmp, true)
      assert.equal(params.config.sandbox_workspace_write.exclude_tmpdir_env_var, true)
      assert.deepEqual(params.config.sandbox_workspace_write.writable_roots, [f.cwd])
    } finally { f.cleanup() }
  })
  it('binds machine and owner/native-home without persisting raw identity', () => {
    const f = fixture()
    try {
      const opts = { cwd: f.cwd, codexHome: f.home, machineId: 'machine-a', ownerId: 'owner-a' }, a = bindNativeOwnership(opts)
      assert.notEqual(a.hostBinding, bindNativeOwnership({ ...opts, machineId: 'machine-b' }).hostBinding)
      assert.notEqual(a.hostBinding, bindNativeOwnership({ ...opts, ownerId: 'owner-b' }).hostBinding)
      assert.equal(JSON.stringify(a).includes('machine-a'), false)
      assert.throws(() => bindNativeOwnership({ ...opts, machineId: '' }))
    } finally { f.cleanup() }
  })
})

// Executes actual SessionManager serialization, native resume, failed parking,
// retry and history hydration; no transcript or upstream context is synthesized.
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
class ManagedNativeFixture extends CodexAppServerSession {
  static fixture = null
  constructor(opts) {
    const f = ManagedNativeFixture.fixture
    super({ ...f.opts, ...opts, clientFactory: f.opts.clientFactory, nativeHostResolver: f.opts.nativeHostResolver })
    ManagedNativeFixture.last = this
  }
  start() { this.startPromise = super.start(); return this.startPromise }
}
registerProvider('test-native-resume', ManagedNativeFixture)
function manager(f, opts = {}) {
  ManagedNativeFixture.fixture = f
  return new SessionManager({ skipPreflight: true, defaultCwd: f.cwd, stateFilePath: join(f.dir, 'state.json'), ...opts })
}
async function settle() { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)) }
async function createManaged(f, mgr) {
  const id = mgr.createSession({ provider: 'test-native-resume', cwd: f.cwd, name: 'Native continuity fixture', codexSandbox: 'read-only' })
  await ManagedNativeFixture.last.startPromise
  const session = mgr.getSession(id).session
  session._messageCounter = 4
  session._skillsPrepended = true
  mgr._history.getHistory(id).push({ type: 'user_input', content: 'completed old input', timestamp: Date.now(), _seq: 1 })
  return id
}

describe('native settings runtime-info updates (#10208)', () => {
  it('awaits the real manager persistence callback without advertising the projected startup settings', async () => {
    const f = fixture(); let mgr, s, acknowledge, pending, held = false
    let entered
    const waiting = new Promise(resolve => { entered = resolve })
    try {
      mgr = manager(f, { stateWriter: request => {
        const snapshot = JSON.parse(request.bytes)
        if (!held && snapshot.sessions.some(session => session.nativeResume)) {
          held = true
          assert.equal(snapshot.sessions[0].nativeResume.settingsVerified, true)
          entered()
          return new Promise(resolve => { acknowledge = () => resolve({ result: 'published' }) })
        }
        return { result: 'published' }
      } })
      const id = mgr.createSession({ provider: 'test-native-resume', cwd: f.cwd, codexSandbox: 'read-only' })
      s = mgr.getSession(id).session
      pending = ManagedNativeFixture.last.startPromise
      await waiting
      assert.equal(s._processReady, false)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      s.setThinkingLevel('low')
      acknowledge()
      await pending
      assert.equal(s._processReady, true)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false, 'the old startup acknowledgement cannot verify a later choice')
    } finally {
      acknowledge?.()
      await pending?.catch(() => {})
      if (mgr) { mgr._persistence._writer = () => ({ result: 'published' }); await mgr.destroyAll() }
      f.cleanup()
    }
  })

  it('keeps startup unready until its native identity write is acknowledged', async () => {
    const f = fixture(); let s, acknowledge, pending
    let entered
    const waiting = new Promise(resolve => { entered = resolve })
    try {
      s = f.session({ nativeResumePersist: () => { entered(); return new Promise(resolve => { acknowledge = resolve }) } })
      pending = s.start()
      await waiting
      assert.equal(s._processReady, false)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      assert.equal(s._nativeSettingsUnverified, true)
      acknowledge(true)
      await pending
      assert.equal(s._processReady, true)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
    } finally { acknowledge?.(false); await pending?.catch(() => {}); await s?.destroy(); f.cleanup() }
  })

  for (const change of ['model', 'effort', 'mode', 'turn', 'destroy', 'failed']) it(`keeps settings unverified after ${change} during persistence acknowledgement`, async () => {
    const f = fixture(); let s, acknowledge, pending
    let entered
    const waiting = new Promise(resolve => { entered = resolve })
    try {
      s = f.session()
      await s.start()
      s._setNativeSettingsUnverified(true)
      s._nativeResumePersist = () => { entered(); return new Promise(resolve => { acknowledge = resolve }) }
      pending = s._observeNativeSettings()
      await waiting
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false, 'a pending write cannot advertise availability')
      assert.equal(s._nativeSettingsUnverified, true)
      assert.equal(s.nativeResumeState.settingsVerified, true, 'the persistence projection survives a deferred rebuild')
      if (change === 'model') { s.setModel('gpt-next'); s.setModel(null) }
      if (change === 'effort') { s.setThinkingLevel('low'); s.setThinkingLevel(null) }
      if (change === 'mode') { s.setPermissionMode('auto'); s.setPermissionMode('approve') }
      if (change === 'turn') s._messageCounter++
      if (change === 'destroy') await s.destroy()
      acknowledge(change !== 'failed')
      await pending
      assert.equal(s._nativeSettingsUnverified, true)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      assert.equal(s.nativeResumeState.settingsVerified, false)
    } finally { acknowledge?.(false); await pending?.catch(() => {}); await s?.destroy(); f.cleanup() }
  })

  it('re-observes after a refused turn invalidates the previous settings read (#10245)', async () => {
    const f = fixture(); let s, releaseFirst, releaseSecond
    try {
      let snapshot
      s = f.session({ nativeResumePersist: () => { snapshot = structuredClone(s.nativeResumeState); return true } })
      s.on('error', () => {})
      await s.start()
      const client = f.clients.at(-1), request = client.request, updates = []
      s.on('provider_runtime_info_changed', () => updates.push({ available: s.providerRuntimeCapabilities.nativeResume, snapshot: structuredClone(snapshot) }))
      let turns = 0, reads = 0
      client.request = async (method, params) => {
        if (method === 'turn/start') {
          if (++turns === 1) return { turn: { id: 'turn-a' } }
          throw Object.assign(new Error('native turn refused'), { jsonRpcCode: -32602 })
        }
        if (method === 'thread/read') {
          f.calls.push([method, params])
          return new Promise(resolve => {
            if (++reads === 1) releaseFirst = () => resolve({ thread: { ...f.echo.thread, model: 'gpt-stale', reasoningEffort: 'low' } })
            else releaseSecond = () => resolve({ thread: { ...f.echo.thread, model: 'gpt-changed' } })
          })
        }
        return request(method, params)
      }
      assert.equal(s.setModel('gpt-changed'), true)
      await s.sendMessage('turn A changes the model')
      client.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-a', status: 'completed' } } })
      assert.equal(reads, 1)
      await s.sendMessage('turn B is refused')
      releaseFirst(); await settle()
      assert.equal(s.nativeResumeState.settingsVerified, false, 'the old read is invalidated even after B ends')
      assert.deepEqual(updates.map(update => update.available), [false])
      assert.equal(reads, 2, 'the refusal starts a fresh native read')
      releaseSecond(); await settle()
      assert.equal(s.nativeResumeState.settingsVerified, true)
      assert.equal(s.nativeResumeState.model.observed, 'gpt-changed')
      assert.equal(s.nativeResumeState.effort.observed, 'high')
      assert.deepEqual(updates.map(update => update.available), [false, true])
      assert.equal(updates[1].snapshot.settingsVerified, true, 'persist before announcing availability')
      assert.equal(updates[1].snapshot.model.observed, 'gpt-changed')
      await s.sendMessage('already verified refusal')
      await settle()
      assert.equal(reads, 2, 'verified settings need no further read')
      assert.deepEqual(updates.map(update => update.available), [false, true])
    } finally { releaseFirst?.(); releaseSecond?.(); await s?.destroy(); f.cleanup() }
  })
  const changedTurn = async f => {
    const s = f.session(); s.on('error', () => {})
    await s.start()
    const client = f.clients.at(-1), updates = []
    s.on('provider_runtime_info_changed', () => updates.push(s.providerRuntimeCapabilities.nativeResume))
    assert.equal(s.setModel('gpt-changed'), true)
    return { s, client, updates, reads: () => f.calls.filter(([method]) => method === 'thread/read').length }
  }
  const nativeError = turnId => ({ method: 'error', params: { threadId: 'native-original', turnId, error: { message: 'native failure' }, willRetry: false } })
  const completed = id => ({ method: 'turn/completed', params: { threadId: 'native-original', turn: { id, status: 'completed' } } })
  const changedEcho = f => ({ ...f.echo, thread: { ...f.echo.thread, model: 'gpt-changed' } })
  it('re-observes changed settings after codex ends an admitted turn with an error (#10245)', async () => {
    const f = fixture(); let s
    try {
      const turn = await changedTurn(f); s = turn.s
      await s.sendMessage('change model then fail')
      f.response(changedEcho(f))
      turn.client.emit('notification', nativeError('turn-next'))
      await settle()
      assert.equal(turn.reads(), 1)
      assert.equal(s.nativeResumeState.model.observed, 'gpt-changed')
      assert.deepEqual(turn.updates, [false, true])
    } finally { await s?.destroy(); f.cleanup() }
  })
  for (const end of ['completed', 'error']) it(`waits for codex to end a turn the daemon gave up on before reading settings: ${end} (#10245)`, async () => {
    const f = fixture(); let s
    try {
      const turn = await changedTurn(f); s = turn.s
      await s.sendMessage('change model then time out')
      s._failTurn('Codex turn timed out with no result')
      await settle()
      assert.equal(turn.reads(), 0, 'codex may still be running the turn')
      assert.equal(s.nativeResumeState.settingsVerified, false)
      f.response(changedEcho(f))
      turn.client.emit('notification', end === 'completed' ? completed('turn-next') : nativeError('turn-next'))
      await settle()
      assert.equal(turn.reads(), 1)
      assert.equal(s.nativeResumeState.model.observed, 'gpt-changed')
      assert.deepEqual(turn.updates, [false, true])
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('does not verify settings after a refusal while an earlier unacknowledged turn may still apply its own (#10245)', async () => {
    const f = fixture(); let s, release, pending
    try {
      const turn = await changedTurn(f); s = turn.s
      const request = turn.client.request; let turns = 0
      turn.client.request = async (method, params) => {
        if (method !== 'turn/start') return request(method, params)
        if (++turns === 1) return new Promise(resolve => { release = () => resolve({ turn: { id: 'turn-late' } }) })
        throw Object.assign(new Error('native turn refused'), { jsonRpcCode: -32602 })
      }
      pending = s.sendMessage('turn A is never acknowledged in time')
      await settle()
      s._failTurn('Codex turn timed out with no result')
      await s.sendMessage('turn B is refused')
      await settle()
      assert.equal(turns, 2)
      assert.equal(turn.reads(), 0, "B's refusal says nothing about A")
      assert.equal(s.nativeResumeState.settingsVerified, false)
      release(); await pending
      f.response(changedEcho(f))
      turn.client.emit('notification', completed('turn-late'))
      await settle()
      assert.equal(turn.reads(), 1, "A's late id identifies its end")
      assert.equal(s.nativeResumeState.model.observed, 'gpt-changed')
      assert.deepEqual(turn.updates, [false, true])
    } finally { release?.(); await pending?.catch(() => {}); await s?.destroy(); f.cleanup() }
  })
  for (const acknowledged of [false, true]) it(`does not verify settings when an earlier turn's late error fails ${acknowledged ? 'an acknowledged' : 'an unacknowledged'} turn (#10245)`, async () => {
    const f = fixture(); let s, release, pending
    try {
      const turn = await changedTurn(f); s = turn.s
      const request = turn.client.request; let turns = 0
      turn.client.request = async (method, params) => {
        if (method !== 'turn/start') return request(method, params)
        if (++turns === 1) return { turn: { id: 'turn-a' } }
        if (acknowledged) return { turn: { id: 'turn-b' } }
        return new Promise(resolve => { release = () => resolve({ turn: { id: 'turn-b' } }) })
      }
      await s.sendMessage('turn A')
      s._failTurn('Codex turn timed out with no result')
      pending = s.sendMessage('turn B')
      await settle()
      turn.client.emit('notification', nativeError('turn-a'))
      await settle()
      release?.(); await pending
      assert.equal(s.nativeResumeState.settingsVerified, false, 'B may still be running')
      assert.equal(turn.reads(), 0)
      f.response(changedEcho(f))
      turn.client.emit('notification', { method: 'turn/started', params: { threadId: 'native-original', turn: { id: 'turn-b' } } })
      turn.client.emit('notification', completed('turn-b'))
      await settle()
      assert.equal(turn.reads(), 1)
      assert.equal(s.nativeResumeState.model.observed, 'gpt-changed')
    } finally { release?.(); await pending?.catch(() => {}); await s?.destroy(); f.cleanup() }
  })
  it('reads settings again after a refusal once a later turn completed past an abandoned one (#10245)', async () => {
    const f = fixture(); let s
    try {
      const turn = await changedTurn(f); s = turn.s
      const request = turn.client.request; let turns = 0
      turn.client.request = async (method, params) => {
        if (method !== 'turn/start') return request(method, params)
        if (++turns === 1) throw new Error('acknowledgement lost')
        if (turns === 2) return { turn: { id: 'turn-b' } }
        throw Object.assign(new Error('native turn refused'), { jsonRpcCode: -32602 })
      }
      await s.sendMessage('turn A has no known outcome')
      await s.sendMessage('turn B completes')
      f.response({ ...f.echo, thread: { id: 'native-original' } })
      turn.client.emit('notification', completed('turn-b'))
      await settle()
      assert.equal(turn.reads(), 1)
      assert.equal(s.nativeResumeState.settingsVerified, false, 'the read named no settings')
      f.response(changedEcho(f))
      await s.sendMessage('turn C is refused')
      await settle()
      assert.equal(turn.reads(), 2)
      assert.equal(s.nativeResumeState.model.observed, 'gpt-changed')
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('does not read settings while a turn sent from an error listener is running (#10245)', async () => {
    const f = fixture(); let s
    try {
      const turn = await changedTurn(f); s = turn.s
      await s.sendMessage('turn A fails')
      s.once('error', () => { s.sendMessage('turn B from the listener') })
      turn.client.emit('notification', { method: 'turn/completed', params: { threadId: 'native-original', turn: { id: 'turn-next', status: 'failed', error: { message: 'native failure' } } } })
      await settle()
      assert.ok(s._activeTurn, 'turn B is running')
      assert.equal(turn.reads(), 0)
      assert.equal(s.nativeResumeState.settingsVerified, false)
    } finally { await s?.destroy(); f.cleanup() }
  })
  for (const ending of ['terminal error', 'lost acknowledgement', 'timeout']) it(`observes only a known outcome before turn/start acknowledgement: ${ending} (#10245)`, async () => {
    const f = fixture(); let s, release, pending
    try {
      s = f.session(); s.on('error', () => {})
      await s.start()
      const client = f.clients.at(-1), request = client.request
      client.request = async (method, params) => {
        if (method === 'turn/start') {
          if (ending === 'lost acknowledgement') throw new Error('transport lost')
          return new Promise(resolve => { release = () => resolve({ turn: { id: 'turn-late' } }) })
        }
        return request(method, params)
      }
      assert.equal(s.setModel('gpt-changed'), true)
      pending = s.sendMessage('change model with no acknowledgement')
      await settle()
      f.response({ ...f.echo, thread: { ...f.echo.thread, model: 'gpt-changed' } })
      if (ending === 'terminal error') {
        assert.equal(s._activeTurn.turnId, null)
        client.emit('notification', { method: 'error', params: { threadId: 'native-original', turnId: 'turn-late', error: { message: 'native failure' }, willRetry: false } })
      } else if (ending === 'timeout') {
        assert.equal(s._activeTurn.turnId, null)
        s._failTurn('Codex turn timed out with no result')
      }
      await settle()
      const known = ending === 'terminal error'
      assert.equal(f.calls.filter(([method]) => method === 'thread/read').length, known ? 1 : 0)
      assert.equal(s.nativeResumeState.settingsVerified, known)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, known)
      release?.(); await pending
    } finally { release?.(); await pending?.catch(() => {}); await s?.destroy(); f.cleanup() }
  })
  it('does not read settings when the client exits with an admitted turn open (#10245)', async () => {
    const f = fixture(); let s
    try {
      s = f.session(); s.on('error', () => {})
      await s.start()
      assert.equal(s.setModel('gpt-changed'), true)
      await s.sendMessage('change model before exit')
      assert.equal(s._activeTurn.turnId, 'turn-next')
      f.clients.at(-1).emit('exit', { code: 1 })
      await settle()
      assert.equal(f.calls.filter(([method]) => method === 'thread/read').length, 0)
      assert.equal(s.nativeResumeState.settingsVerified, false)
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('does not persist or emit when a settings observation resolves after destroy (#10245)', async () => {
    const f = fixture(); let s, release
    try {
      let saves = 0
      s = f.session({ nativeResumePersist: () => { saves++; return true } })
      await s.start()
      const client = f.clients.at(-1), request = client.request
      client.request = async (method, params) => {
        if (method === 'thread/read') return new Promise(resolve => { release = () => resolve({ thread: { ...f.echo.thread, model: 'gpt-changed' } }) })
        return request(method, params)
      }
      assert.equal(s.setModel('gpt-changed'), true)
      await s.sendMessage('change model then destroy')
      client.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-next', status: 'completed' } } })
      assert.equal(typeof release, 'function')
      await s.destroy()
      const before = saves, emit = mock.method(s, 'emit')
      release(); await settle()
      assert.equal(saves, before, 'teardown must prevent the pending save')
      assert.equal(emit.mock.calls.length, 0, 'teardown must prevent the pending capability event')
      assert.equal(s.nativeResumeState.settingsVerified, false)
    } finally { release?.(); await s?.destroy(); f.cleanup() }
  })
  for (const failure of ['false', 'throw', 'missing']) it(`keeps nativeResume unavailable after a ${failure} settings save and recovers after success (#10244)`, async () => {
    const f = fixture(); let s
    try {
      let snapshot, failSave = false, saveCalls = 0
      const persist = () => {
        saveCalls++
        if (failSave) {
          if (failure === 'throw') throw new Error('settings save failed')
          return false
        }
        snapshot = structuredClone(s.nativeResumeState)
        return true
      }
      s = f.session({ nativeResumePersist: persist })
      await s.start()
      const client = f.clients.at(-1), request = client.request
      let turnNumber = 0
      client.request = async (method, params) => method === 'turn/start'
        ? { turn: { id: `turn-save-${++turnNumber}` } }
        : request(method, params)
      const updates = []
      s.on('provider_runtime_info_changed', () => {
        updates.push({ available: s.providerRuntimeCapabilities.nativeResume, snapshot: structuredClone(snapshot) })
      })
      assert.equal(s.setModel('gpt-changed'), true)
      assert.equal(s.setThinkingLevel('low'), true)
      await s.sendMessage('change model and effort')
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      assert.equal(persist(), true, 'save the unverified dispatched settings')
      failSave = true
      if (failure === 'missing') s._nativeResumePersist = null
      const beforeSave = saveCalls
      f.response({ ...f.echo, thread: { ...f.echo.thread, model: 'gpt-changed', reasoningEffort: 'low' } })
      client.emit('notification', { method: 'turn/completed', params: { turn: { id: s._activeTurn.turnId, status: 'completed' } } })
      await settle()
      assert.equal(f.calls.filter(([method]) => method === 'thread/read').length, 1)
      assert.equal(saveCalls - beforeSave, failure === 'missing' ? 0 : 1)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false, 'failed save must leave native resume unavailable')
      assert.equal(s.nativeResumeState.settingsVerified, false)
      assert.deepEqual(updates.map(update => update.available), [false], 'failed save must not announce availability')
      assert.throws(() => validateLocator(snapshot, 'approve'), { code: 'CODEX_NATIVE_SETTINGS_UNKNOWN' })
      failSave = false
      s._nativeResumePersist = persist
      await s.sendMessage('retry saving observed settings')
      client.emit('notification', { method: 'turn/completed', params: { turn: { id: s._activeTurn.turnId, status: 'completed' } } })
      await settle()
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
      assert.deepEqual(updates.map(update => update.available), [false, true])
      assert.equal(updates[1].snapshot.settingsVerified, true, 'save must precede the positive capability event')
      assert.equal(updates[1].snapshot.model.observed, 'gpt-changed')
      assert.equal(updates[1].snapshot.effort.observed, 'low')
      assert.equal(validateLocator(snapshot, 'approve').settingsVerified, true)
    } finally { await s?.destroy(); f.cleanup() }
  })
  for (const kind of ['model', 'effort']) it(`refreshes after a refused ${kind} change restores verified settings`, async () => {
    const f = fixture(); let s
    try {
      s = f.session()
      s.on('error', () => {})
      await s.start()
      const updates = []
      s.on('provider_runtime_info_changed', () => updates.push(s.providerRuntimeCapabilities.nativeResume))
      const client = f.clients.at(-1), request = client.request
      client.request = async (method, params) => {
        if (method === 'turn/start') {
          const error = new Error('native turn refused')
          error.jsonRpcCode = -32602
          throw error
        }
        return request(method, params)
      }
      assert.equal(kind === 'model' ? s.setModel('gpt-changed') : s.setThinkingLevel('low'), true)
      await s.sendMessage('refused settings')
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
      assert.deepEqual(updates, [false, true])
      // Auto already makes native resume unavailable, so changing and then
      // observing settings must not announce an unchanged false capability.
      s.setPermissionMode('auto')
      updates.length = 0
      client.request = request
      await s.sendMessage('unverified settings in Auto')
      assert.equal(s.nativeResumeState.settingsVerified, false)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      const observed = kind === 'model' ? { model: 'gpt-changed' } : { reasoningEffort: 'low' }
      f.response({ ...f.echo, thread: { ...f.echo.thread, ...observed } })
      client.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-next', status: 'completed' } } })
      await settle()
      assert.equal(s.nativeResumeState.settingsVerified, true)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      assert.deepEqual(updates, [], 'no refresh while nativeResume remains false')
    } finally { await s?.destroy(); f.cleanup() }
  })
  for (const kind of ['model', 'effort']) it(`broadcasts nativeResume changes when ${kind} is dispatched and later observed`, async () => {
    const f = fixture(); let mgr, normalizer
    try {
      mgr = manager(f)
      const sessionId = await createManaged(f, mgr), s = mgr.getSession(sessionId).session
      const client = f.clients.at(-1), request = client.request
      let turnNumber = 0
      client.request = async (method, params) => method === 'turn/start'
        ? { turn: { id: `turn-settings-${++turnNumber}` } }
        : request(method, params)
      const frames = []
      normalizer = new EventNormalizer()
      const devPreview = Object.assign(new EventEmitter(), { closeSession: () => {} })
      setupForwarding({
        sessionManager: mgr, normalizer, devPreview, checkpointManager: new EventEmitter(),
        broadcastToSession: (targetSessionId, frame) => frames.push({ targetSessionId, frame }),
        broadcast: () => {}, broadcastSessionList: () => {},
        permissionSessionMap: new Map(), questionSessionMap: new Map(),
      })
      const runtime = () => frames.filter(({ frame }) => frame.type === 'provider_runtime_info')
      const assertRuntime = expected => {
        assert.equal(s.providerRuntimeCapabilities.nativeResume, expected)
        assert.equal(runtime().length, 1, `one runtime refresh with nativeResume=${expected}`)
        const { targetSessionId, frame } = runtime()[0]
        assert.equal(targetSessionId, sessionId)
        assert.equal(frame.sessionId, sessionId)
        assert.deepEqual(frame.capabilities.find(cap => cap.name === 'nativeResume'), { name: 'nativeResume', state: expected })
        frames.length = 0
      }
      const complete = async () => {
        client.emit('notification', { method: 'turn/completed', params: { turn: { id: s._activeTurn.turnId, status: 'completed' } } })
        await settle()
      }
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
      // Sending the currently observed settings does not change the capability.
      await s.sendMessage('unchanged settings')
      await complete()
      assert.equal(runtime().length, 0)
      assert.equal(kind === 'model' ? s.setModel('gpt-changed') : s.setThinkingLevel('low'), true)
      assert.equal(runtime().length, 0, 'a selection alone is not dispatched')
      await s.sendMessage('change native settings')
      assertRuntime(false)
      // A read without settings cannot restore the capability or emit a refresh.
      f.response({ ...f.echo, thread: { id: 'native-original' } })
      await complete()
      assert.equal(s.nativeResumeState.settingsVerified, false)
      assert.equal(runtime().length, 0)
      await s.sendMessage('settings still unobserved')
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      assert.equal(runtime().length, 0, 'remaining unverified emits no duplicate')
      const observed = kind === 'model' ? { model: 'gpt-changed' } : { reasoningEffort: 'low' }
      f.response({ ...f.echo, thread: { ...f.echo.thread, ...observed } })
      await complete()
      assert.equal(s.nativeResumeState.settingsVerified, true)
      assertRuntime(true)
      assert.equal(f.calls.filter(([method]) => method === 'thread/read').length, 2, 'both settings observations used native reads')
      await s.sendMessage('verified settings unchanged')
      await complete()
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
      assert.equal(runtime().length, 0, 'verified settings emit no duplicate')
    } finally { normalizer?.destroy(); await mgr?.destroyAll(); f.cleanup() }
  })
})

describe('SessionManager native locator round trip', () => {
  it('remembers Auto after a verified native restore while resume capability is false (#9756)', async () => {
    const f = fixture(); let first, restarted
    try {
      f.response({ ...f.echo, thread: { ...f.echo.thread, id: 'a0000000-0000-0000-0000-000000009756' } })
      first = manager(f)
      const id = await createManaged(f, first)
      first.serializeState()
      first.destroyAll()
      restarted = manager(f)
      assert.equal(restarted.restoreState(), id)
      const restored = ManagedNativeFixture.last
      await restored.startPromise
      assert.equal(restored.setPermissionMode('auto'), true)
      restarted.serializeState()
      assert.equal(restored.providerRuntimeCapabilities.nativeResume, false)
      assert.equal(restarted.listSessions()[0].capabilities.resume, false)
      assert.equal(await restarted.conversationPermissionMode(restored.resumeSessionId, 'test-native-resume'), 'auto')
      assert.equal(restored.nativeRestoreVerified, true)
    } finally { first?.destroyAll(); restarted?.destroyAll(); f.cleanup() }
  })
  it('restores the original Auto thread in Approve from persisted daemon state', async () => {
    const f = fixture(); let first, restarted
    try {
      first = manager(f)
      const id = await createManaged(f, first)
      const original = first.getSession(id).session
      assert.equal(original.setPermissionMode('auto'), true)
      first.serializeState()
      first.destroyAll()
      f.calls.length = 0

      restarted = manager(f)
      assert.equal(restarted.restoreState(), id)
      await ManagedNativeFixture.last.startPromise
      const restored = restarted.getSession(id).session
      assert.equal(restored.permissionMode, 'approve')
      assert.equal(restored.resumeSessionId, 'native-original')
      const [[method, params]] = rpc(f)
      assert.equal(method, 'thread/resume')
      assert.equal(params.approvalPolicy, 'on-request')
      assert.equal(params.approvalsReviewer, 'user')
    } finally { first?.destroyAll(); restarted?.destroyAll(); f.cleanup() }
  })

  it('serializes native settings and restores identity/history/counter, with one new input', async () => {
    const f = fixture(); let a, b
    try {
      a = manager(f); const id = await createManaged(f, a)
      const state = a.serializeState(), locator = state.sessions[0].nativeResume
      assert.equal(locator.threadId, 'native-original')
      assert.equal(state.sessions[0].codexSandbox, 'read-only')
      a.destroyAll(); f.calls.length = 0
      b = manager(f); assert.equal(b.restoreState(), id)
      await ManagedNativeFixture.last.startPromise; await settle()
      assert.equal(b.getSession(id).session.resumeSessionId, 'native-original')
      assert.equal(b.listSessions()[0].capabilities.resume, true)
      assert.deepEqual(rpc(f).map(([method]) => method), ['thread/resume'])
      const history = await b.getFullHistoryAsync(id)
      assert.equal(history.source, 'ring', 'native IDs never enter Claude transcript readers')
      assert.ok(history.entries.some(e => e.content === 'completed old input'))
      await b.getSession(id).session.sendMessage('new input after reconnect')
      assert.equal(rpc(f).filter(([method]) => method === 'turn/start').length, 1)
      assert.equal(b.getSession(id).session._messageCounter, 5)
      assert.equal(rpc(f).at(-1)[1].input[0].text, 'new input after reconnect')
    } finally { a?.destroyAll(); b?.destroyAll(); f.cleanup() }
  })
  it('parks asynchronous native refusal with original locator/history and retry targets same ID', async () => {
    const f = fixture(); let a, b
    try {
      a = manager(f); const id = await createManaged(f, a), original = a.serializeState().sessions[0]
      a.destroyAll(); f.calls.length = 0; f.reject(new Error('native thread unavailable'))
      b = manager(f); b.restoreState()
      await assert.rejects(ManagedNativeFixture.last.startPromise)
      await settle()
      assert.equal(b.getSession(id), null)
      const failed = b.getFailedRestores()[0]
      assert.equal(failed.needsAttention, true)
      assert.equal(failed.historyLength, original.history.length)
      assert.deepEqual(b.serializeState().sessions[0].nativeResume, original.nativeResume)
      assert.equal(rpc(f).some(([method]) => method === 'thread/start'), false)
      f.reject(null)
      await b.retryFailedRestore(id); await ManagedNativeFixture.last.startPromise; await settle()
      assert.equal(b.getFailedRestores().length, 0)
      assert.deepEqual(rpc(f).map(([method, params]) => [method, params.threadId]), [['thread/resume', 'native-original'], ['thread/resume', 'native-original']])
    } finally { a?.destroyAll(); b?.destroyAll(); f.cleanup() }
  })
  it('parks old Codex snapshots without a locator instead of starting a new thread', async () => {
    const f = fixture(); let a, b
    try {
      a = manager(f); const id = await createManaged(f, a)
      a.getSession(id).session._nativeLocator = null
      a.getSession(id).session._nativeResumeSaved = null
      a.destroyAll(); f.calls.length = 0; f.clients.length = 0
      b = manager(f); b.restoreState(); await settle()
      assert.equal(b.getFailedRestores()[0].errorCode, 'CODEX_NATIVE_LOCATOR_MISSING')
      assert.equal(f.clients.length, 0)
      assert.equal(rpc(f).length, 0)
    } finally { a?.destroyAll(); b?.destroyAll(); f.cleanup() }
  })
  it('reports restricted state-write failure and parks restored data before readiness', async () => {
    const f = fixture(); let a, b
    try {
      a = manager(f); const id = await createManaged(f, a); a.destroyAll()
      b = manager(f)
      let warned = 0; b.on('session_persist_failed', () => warned++)
      b.restoreState()
      b._flushPersist = () => false
      await assert.rejects(ManagedNativeFixture.last.startPromise, { code: 'CODEX_NATIVE_PERSIST_FAILED' }); await settle()
      assert.ok(warned > 0)
      assert.equal(b.getFailedRestores()[0].sessionId, id)
      assert.equal(b.getFailedRestores()[0].needsAttention, true)
    } finally { a?.destroyAll(); b?.destroyAll(); f.cleanup() }
  })
})

import { CodexSession } from '../src/codex-session.js'
import { writeFileSync } from 'node:fs'
describe('legacy Codex driver selection', () => {
  it('retains genuine legacy saved IDs when the exec driver is explicitly selected', async () => {
    const f = fixture(); let a, b
    const previous = process.env.CHROXY_CODEX_APPSERVER
    const started = []
    const start = mock.method(CodexSession.prototype, 'start', function () { started.push(this.resumeSessionId) })
    try {
      a = manager(f); const id = await createManaged(f, a), state = a.serializeState(); a.destroyAll()
      const saved = state.sessions[0]
      saved.provider = 'codex'; saved.nativeResume = null; saved.sdkSessionId = 'legacy-original'
      writeFileSync(join(f.dir, 'state.json'), JSON.stringify(state))
      process.env.CHROXY_CODEX_APPSERVER = '0'
      b = manager(f); assert.equal(b.restoreState(), id)
      assert.deepEqual(started, ['legacy-original'])
      assert.equal(b.getFailedRestores().length, 0)
    } finally { start.mock.restore(); if (previous === undefined) delete process.env.CHROXY_CODEX_APPSERVER; else process.env.CHROXY_CODEX_APPSERVER = previous; a?.destroyAll(); b?.destroyAll(); f.cleanup() }
  })
  it('refuses an app-server locator before it can reach the fallback exec driver', async () => {
    const f = fixture(); let a, b
    const previous = process.env.CHROXY_CODEX_APPSERVER
    const started = []
    const start = mock.method(CodexSession.prototype, 'start', function () { started.push(this.resumeSessionId) })
    try {
      a = manager(f); await createManaged(f, a); const state = a.serializeState(); a.destroyAll()
      state.sessions[0].provider = 'codex'
      writeFileSync(join(f.dir, 'state.json'), JSON.stringify(state))
      process.env.CHROXY_CODEX_APPSERVER = '0'
      b = manager(f); b.restoreState()
      assert.deepEqual(started, [])
      assert.equal(b.getFailedRestores()[0].errorCode, 'CODEX_NATIVE_DRIVER_INCOMPATIBLE')
      assert.equal(b.serializeState().sessions[0].nativeResume.threadId, 'native-original')
    } finally { start.mock.restore(); if (previous === undefined) delete process.env.CHROXY_CODEX_APPSERVER; else process.env.CHROXY_CODEX_APPSERVER = previous; a?.destroyAll(); b?.destroyAll(); f.cleanup() }
  })
})


describe('native durable readiness and transport admission', () => {
  it('cannot claim durable resumed readiness without a writer', async () => {
    const f = fixture()
    try {
      const locator = await saved(f), s = f.session({ nativeResume: locator, isRestore: true, nativeResumePersist: null })
      await assert.rejects(s.start(), { code: 'CODEX_NATIVE_PERSIST_UNAVAILABLE' })
      assert.equal(s._processReady, false)
      assert.equal(s.providerRuntimeCapabilities.nativeResume, false)
      await s.destroy()
    } finally { f.cleanup() }
  })
  it('marks a lost turn acknowledgement uncertain, with no automatic retry', async () => {
    const f = fixture()
    try {
      const locator = await saved(f), s = f.session({ nativeResume: locator, isRestore: true })
      const errors = []
      s.on('error', error => { errors.push(error) })
      await s.start()
      const c = f.clients.at(-1), original = c.request
      c.request = async (method, params) => {
        if (method === 'turn/start') { f.calls.push([method, params]); throw new Error('transport closed after write') }
        return original(method, params)
      }
      let admission
      await s.sendMessage('one new input', [], { onInputAdmission: a => { admission = a } })
      assert.equal(admission.status, 'uncertain')
      assert.equal(admission.delivery, 'unknown')
      assert.equal(admission.retrySafe, false)
      assert.equal(errors.at(-1).code, 'turn_start_uncertain')
      assert.ok(/may have started/.test(errors.at(-1).message), 'visible error must preserve upstream uncertainty')
      assert.equal(/failed to start/.test(errors.at(-1).message), false)
      assert.equal(rpc(f).filter(([method]) => method === 'turn/start').length, 1)
      await s.destroy()
    } finally { f.cleanup() }
  })
  it('retains explicit native rejection as not dispatched', async () => {
    const f = fixture()
    try {
      const locator = await saved(f), s = f.session({ nativeResume: locator, isRestore: true })
      s.on('error', () => {})
      await s.start()
      const c = f.clients.at(-1), original = c.request
      c.request = async (method, params) => {
        if (method === 'turn/start') { const e = new Error('explicit native rejection'); e.jsonRpcCode = -32602; throw e }
        return original(method, params)
      }
      let admission
      await s.sendMessage('rejected input', [], { onInputAdmission: a => { admission = a } })
      assert.equal(admission.status, 'rejected')
      assert.equal(admission.delivery, 'not_dispatched')
      assert.equal(admission.retrySafe, true)
      await s.destroy()
    } finally { f.cleanup() }
  })
})

import { checkpointHandlers } from '../src/handlers/checkpoint-handlers.js'
import { inputHandlers } from '../src/handlers/input-handlers.js'
import { createSpy, makeSessionIndexCtx, nsCtx } from './test-helpers.js'

function deferNativeTurn(f, session) {
  const client = f.clients.at(-1), request = client.request
  let acknowledge
  client.request = async (method, params) => {
    if (method !== 'turn/start') return request(method, params)
    f.calls.push([method, params])
    const model = params.model ?? f.echo.model, effort = params.effort ?? f.echo.reasoningEffort
    f.response({ ...f.echo, model, reasoningEffort: effort, thread: { ...f.echo.thread, model, reasoningEffort: effort } })
    return new Promise(resolve => { acknowledge = () => resolve({ turn: { id: 'turn-dispatched' } }) })
  }
  return {
    acknowledge: () => acknowledge?.(),
    complete: () => client.emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-dispatched', status: 'completed' } } }),
    session,
  }
}

describe('native dispatched settings survive deferred acknowledgement', () => {
  for (const kind of ['effort', 'model']) for (const completionFirst of [false, true]) {
    it(`persists ${kind} from the dispatched turn with completion ${completionFirst ? 'before' : 'after'} acknowledgement and preserves the later choice`, async () => {
      const f = fixture(); let a, b, pending, turn
      try {
        a = manager(f); const id = await createManaged(f, a), s = a.getSession(id).session
        assert.equal(kind === 'effort' ? s.setThinkingLevel('low') : s.setModel('gpt-dispatched'), true)
        turn = deferNativeTurn(f, s)
        pending = s.sendMessage('one settings-race input')
        const dispatched = rpc(f).at(-1)[1]
        assert.equal(kind === 'effort' ? dispatched.effort : dispatched.model, kind === 'effort' ? 'low' : 'gpt-dispatched')
        assert.equal(s.nativeResumeState.settingsVerified, false, 'native changes must be marked before waiting for admission')
        if (kind === 'effort') assert.equal(s.setThinkingLevel('high'), true, 'later effort choice is pending while native admission waits')
        else assert.equal(s.setModel('gpt-pending'), false, 'model setter keeps its existing busy guard')
        if (completionFirst) {
          turn.complete()
          if (kind === 'model') assert.equal(s.setModel('gpt-pending'), true)
          await settle()
          assert.equal(f.calls.filter(([method]) => method === 'thread/read').length, 1, 'terminal notification must observe dispatched settings before the old acknowledgement')
          assert.equal(s.nativeResumeState.settingsVerified, true)
          turn.acknowledge(); await pending
        } else {
          turn.acknowledge(); await pending
          turn.complete()
          if (kind === 'model') assert.equal(s.setModel('gpt-pending'), true)
        }
        await settle()
        const snapshot = a.serializeState().sessions.find(saved => saved.id === id).nativeResume
        assert.equal(snapshot.settingsVerified, true)
        assert.deepEqual(snapshot.effort, kind === 'effort' ? { requested: 'high', observed: 'low' } : { requested: null, observed: 'high' })
        assert.deepEqual(snapshot.model, kind === 'model' ? { requested: 'gpt-pending', observed: 'gpt-dispatched', provider: 'openai' } : { requested: null, observed: 'gpt-native', provider: 'openai' })
        a.destroyAll(); f.calls.length = 0
        b = manager(f); assert.equal(b.restoreState(), id)
        await ManagedNativeFixture.last.startPromise; await settle()
        assert.equal(b.getFailedRestores().length, 0)
        assert.deepEqual(rpc(f).map(([method]) => method), ['thread/resume'])
        const restored = b.getSession(id).session, next = restored._buildTurnParams([{ type: 'text', text: 'next' }])
        assert.equal(kind === 'effort' ? next.effort : next.model, kind === 'effort' ? 'high' : 'gpt-pending')
        assert.equal(restored.nativeResumeState.settingsVerified, true)
      } finally { turn?.acknowledge(); await pending?.catch(() => {}); a?.destroyAll(); b?.destroyAll(); f.cleanup() }
    })
  }

  it('persists completed first-turn skills admission before its acknowledgement and never repeats the prefix after restore', async () => {
    const f = fixture(); let a, b, turn, pending
    try {
      a = manager(f); const id = a.createSession({ provider: 'test-native-resume', cwd: f.cwd, codexSandbox: 'read-only' })
      await ManagedNativeFixture.last.startPromise
      const s = a.getSession(id).session
      s._buildCombinedSkillsPrefix = () => 'OWNED-PREFIX'
      s.setThinkingLevel('low'); turn = deferNativeTurn(f, s); pending = s.sendMessage('first')
      assert.ok(rpc(f).at(-1)[1].input[0].text.includes('OWNED-PREFIX'))
      turn.complete(); await settle()
      const snapshot = a.serializeState().sessions[0]
      assert.equal(snapshot.nativeResume.skillsPrepended, true, 'completion proves first-turn prefix admission even before RPC acknowledgement')
      assert.equal(snapshot.nativeResume.settingsVerified, true)
      a.destroyAll(); turn.acknowledge(); await pending; f.calls.length = 0
      b = manager(f); b.restoreState(); await ManagedNativeFixture.last.startPromise
      const restored = b.getSession(id).session; restored._buildCombinedSkillsPrefix = () => 'OWNED-PREFIX'
      await restored.sendMessage('second')
      assert.equal(rpc(f).at(-1)[1].input[0].text, 'second')
      assert.equal(restored._messageCounter, 2)
    } finally { turn?.acknowledge(); await pending?.catch(() => {}); a?.destroyAll(); b?.destroyAll(); f.cleanup() }
  })

  it('keeps a newer active turn identity when a completed older turn receives its late acknowledgement', async () => {
    const f = fixture(); let pending, turn, s
    try {
      s = f.session(); await s.start(); turn = deferNativeTurn(f, s)
      pending = s.sendMessage('first'); turn.complete(); await settle()
      const client = f.clients.at(-1)
      let acknowledgeNext
      client.request = async (method, params) => {
        f.calls.push([method, params])
        if (method === 'turn/start') return new Promise(resolve => { acknowledgeNext = () => resolve({ turn: { id: 'turn-newer' } }) })
        return {}
      }
      const newer = s.sendMessage('second')
      try {
        turn.acknowledge(); await pending
        assert.equal(s._activeTurn.turnId, null, 'old acknowledgement cannot assign its identity to the newer turn')
        acknowledgeNext(); await newer
        assert.equal(s._activeTurn.turnId, 'turn-newer')
      } finally { acknowledgeNext?.(); await newer.catch(() => {}) }
    } finally { turn?.acknowledge(); await pending?.catch(() => {}); await s?.destroy(); f.cleanup() }
  })
})

function nativeCheckpointCtx(f, mgr) {
  let checkpoint
  const sent = [], broadcasts = [], index = makeSessionIndexCtx()
  const checkpointManager = {
    createCheckpoint: createSpy(async options => { checkpoint = { id: 'native-checkpoint', name: 'Before input', ...options }; return checkpoint }),
    getCheckpoint: createSpy(() => checkpoint),
    restoreCheckpoint: createSpy(async () => checkpoint),
  }
  return nsCtx({ ...index, sessionManager: mgr, checkpointManager,
    send: createSpy((ws, message) => sent.push([ws, message])),
    broadcast: createSpy(message => broadcasts.push(message)),
    broadcastToSession: createSpy(), broadcastSessionList: createSpy(), sendSessionInfo: createSpy(), replayHistory: createSpy(),
    config: {}, questionSessionMap: new Map(), _sent: sent, _broadcasts: broadcasts,
  })
}

describe('native checkpoint files-only fallback keeps the production session and viewers', () => {
  for (const [creation, mode] of [['explicit', undefined], ['auto', 'both'], ['explicit', 'files']]) {
    it(`retains original native session and focus for ${creation} checkpoint and ${mode ?? 'default Both'} restore`, async () => {
      const f = fixture(); let mgr
      try {
        const factory = f.opts.clientFactory; let nativeStarts = 0
        f.opts.clientFactory = () => {
          const client = factory(), request = client.request
          client.request = async (method, params) => {
            const result = await request(method, params)
            return method === 'thread/start' ? { ...result, thread: { ...result.thread, id: `native-owned-${++nativeStarts}` } } : result
          }
          return client
        }
        ManagedNativeFixture.fixture = f
        mgr = new SessionManager({ skipPreflight: true, providerType: 'test-native-resume', defaultCwd: f.cwd, stateFilePath: join(f.dir, 'state.json') })
        const id = mgr.createSession({ cwd: f.cwd, codexSandbox: 'read-only' }); await ManagedNativeFixture.last.startPromise
        const original = mgr.getSession(id).session, nativeId = original.resumeSessionId
        const ctx = nativeCheckpointCtx(f, mgr), ownerWs = {}, observerWs = {}
        const owner = { id: 'owner', authenticated: true, activeSessionId: id, subscribedSessionIds: new Set(), clientCapabilities: new Set(['input_context_v1']) }
        const observer = { id: 'observer', authenticated: true, activeSessionId: id, subscribedSessionIds: new Set() }
        ctx.clientManager.addClient(ownerWs, owner); ctx.clientManager.addClient(observerWs, observer)
        ctx.clientManager.setActiveSession(owner, id); ctx.clientManager.setActiveSession(observer, id)
        if (creation === 'explicit') await checkpointHandlers.create_checkpoint(ownerWs, owner, { name: 'Before input' }, ctx)
        else {
          await inputHandlers.input(ownerWs, owner, { data: 'owned checkpoint input', clientMessageId: 'checkpoint-owned-input' }, ctx); await settle()
          f.clients.at(-1).emit('notification', { method: 'turn/completed', params: { turn: { id: 'turn-next', status: 'completed' } } }); await settle()
        }
        assert.equal(ctx.services.checkpointManager.createCheckpoint.callCount, 1)
        assert.equal(ctx.services.checkpointManager.createCheckpoint.calls[0][0].resumeSessionId, nativeId)
        assert.equal(ctx.services.checkpointManager.createCheckpoint.calls[0][0].boundaryMessageId, undefined)
        ctx._sent.length = 0; ctx._broadcasts.length = 0
        await checkpointHandlers.restore_checkpoint(ownerWs, owner, { checkpointId: 'native-checkpoint', ...(mode ? { mode } : {}) }, ctx); await settle()
        const restored = ctx._sent.map(([_ws, message]) => message).find(message => message.type === 'checkpoint_restored')
        assert.ok(restored)
        assert.equal(restored.filesOnly, true)
        assert.equal(restored.newSessionId, undefined, 'native files-only fallback must not create a replacement session')
        assert.equal(mgr.listSessions().length, 1)
        assert.equal(mgr.getSession(id).session, original)
        assert.equal(original.resumeSessionId, nativeId)
        assert.equal(nativeStarts, 1, 'checkpoint restore must never issue another thread/start')
        assert.equal(owner.activeSessionId, id); assert.equal(observer.activeSessionId, id)
        assert.equal(ctx._sent.some(([_ws, message]) => message.type === 'session_switched'), false)
        assert.equal(ctx._broadcasts.some(message => message.type === 'client_focus_changed'), false)
        assert.equal(ctx.services.checkpointManager.restoreCheckpoint.callCount, 1)
        assert.equal(ctx.transport.broadcastSessionList.callCount, 0)
      } finally { mgr?.destroyAll(); f.cleanup() }
    })
  }
})

// A Codex that refuses the question-tool feature still restores and takes over
// its threads: the same resume goes again without the feature.
describe('Codex resume paths survive a refused question-tool feature', () => {
  const FLAG = 'features.default_mode_request_user_input'
  function refusing(f) {
    const make = f.opts.clientFactory
    return () => {
      const c = make()
      const plain = c.request
      c.request = async (method, params) => {
        if (method === 'thread/resume' && params.config?.[FLAG]) {
          f.calls.push([method, params])
          throw Object.assign(new Error('failed to load configuration: unknown field\nin `features`\n'), { jsonRpcCode: -32600 })
        }
        return plain(method, params)
      }
      return c
    }
  }
  it('native restore', async () => {
    const f = fixture()
    try {
      const locator = await saved(f)
      const s = f.session({ nativeResume: locator, isRestore: true, clientFactory: refusing(f) })
      await s.start()
      const resumes = rpc(f).filter(([m]) => m === 'thread/resume').map(([, p]) => p)
      assert.equal(resumes.length, 2)
      assert.equal(resumes[0].config[FLAG], true)
      assert.equal(resumes[1].config?.[FLAG], undefined)
      assert.equal(s.resumeSessionId, 'native-original')
      assert.equal(s._questionToolState, 'refused')
      await s.destroy()
    } finally { f.cleanup() }
  })
  it('takeover, keeping the workspace-write sandbox override on the retry', async () => {
    const f = fixture()
    try {
      f.response({ ...f.echo, thread: { ...f.echo.thread, id: 'outside-thread' }, sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeSlashTmp: false, excludeTmpdirEnvVar: false } })
      const s = f.session({ takeoverThreadId: 'outside-thread', codexSandbox: 'workspace-write', clientFactory: refusing(f) })
      await s.start()
      const resumes = rpc(f).filter(([m]) => m === 'thread/resume').map(([, p]) => p)
      assert.equal(resumes.length, 2)
      assert.deepEqual(resumes[1].config, { sandbox_workspace_write: { writable_roots: [], network_access: false } })
      assert.equal(s.takenOverThreadId, 'outside-thread')
      await s.destroy()
    } finally { f.cleanup() }
  })
})

// #9527: taking over a thread another app started. The new session resumes it
// under Chroxy's own approval policy, reviewer, sandbox and cwd.
describe('Codex takeover of an outside thread (#9527)', () => {
  const takeoverEcho = (f) => ({ ...f.echo, thread: { ...f.echo.thread, id: 'outside-thread' } })

  it('resumes the outside thread with Chroxy authority and becomes its owner', async () => {
    const f = fixture()
    try {
      f.response(takeoverEcho(f))
      const s = f.session({ takeoverThreadId: 'outside-thread', permissionMode: 'approve' })
      await s.start()
      const [[method, params]] = rpc(f)
      assert.equal(method, 'thread/resume')
      assert.equal(params.threadId, 'outside-thread')
      assert.equal(params.approvalPolicy, 'on-request')
      assert.equal(params.approvalsReviewer, 'user')
      assert.equal(params.sandbox, 'read-only')
      assert.equal(params.cwd, f.cwd)
      assert.equal(params.excludeTurns, true)
      assert.equal('model' in params, false, 'no fallback model may switch the thread')
      assert.equal(params.config?.['features.default_mode_request_user_input'], true, 'a taken-over thread asks for the question tool too')
      assert.equal(s.takenOverThreadId, 'outside-thread')
      assert.equal(s.nativeResumeState?.threadId, 'outside-thread', 'a verified takeover is restorable like any native session')
      await s.destroy()
    } finally { f.cleanup() }
  })

  it('workspace-write takes over with no extra writable roots or network, and refuses an echo that keeps them', async () => {
    const f = fixture()
    try {
      const ws = (extra = {}) => ({ ...takeoverEcho(f), sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeSlashTmp: false, excludeTmpdirEnvVar: false, ...extra } })
      f.response(ws())
      const s = f.session({ takeoverThreadId: 'outside-thread', codexSandbox: 'workspace-write' })
      await s.start()
      assert.deepEqual(rpc(f)[0][1].config?.sandbox_workspace_write, { writable_roots: [], network_access: false })
      await s.destroy()
      f.calls.length = 0
      f.response(ws({ writableRoots: [f.home] }))
      const broader = f.session({ takeoverThreadId: 'outside-thread', codexSandbox: 'workspace-write' })
      await assert.rejects(broader.start(), /sandbox is broader/)
      await broader.destroy()
    } finally { f.cleanup() }
  })

  it('sends an explicitly chosen model', async () => {
    const f = fixture()
    try {
      f.response(takeoverEcho(f))
      const s = f.session({ takeoverThreadId: 'outside-thread', model: 'gpt-native' })
      await s.start()
      assert.equal(rpc(f)[0][1].model, 'gpt-native')
      await s.destroy()
    } finally { f.cleanup() }
  })

  for (const [name, alter] of [
    ['a different thread', f => f.response({ ...takeoverEcho(f), thread: { ...f.echo.thread, id: 'other' } })],
    ['another reviewer', f => f.response({ ...takeoverEcho(f), approvalsReviewer: 'auto_review' })],
    ['another approval policy', f => f.response({ ...takeoverEcho(f), approvalPolicy: 'never' })],
    ['an active writer elsewhere', f => { const e = new Error('thread outside-thread already has an active writer'); e.jsonRpcCode = -32600; f.reject(e) }],
    ['a full-access sandbox kept from the outside thread', f => f.response({ ...takeoverEcho(f), sandbox: { type: 'dangerFullAccess' } })],
    ['network access kept from the outside thread', f => f.response({ ...takeoverEcho(f), sandbox: { type: 'readOnly', networkAccess: true } })],
    ['the thread staying in another working directory', f => f.response({ ...takeoverEcho(f), cwd: f.home, thread: { ...takeoverEcho(f).thread, cwd: f.home } })],
    ['a missing sandbox echo', f => { const e = { ...takeoverEcho(f) }; delete e.sandbox; f.response(e) }],
  ]) it(`fails the start, without falling back to a fresh thread, on ${name}`, async () => {
    const f = fixture()
    try {
      alter(f)
      const s = f.session({ takeoverThreadId: 'outside-thread' })
      await assert.rejects(s.start())
      assert.deepEqual(rpc(f).map(([m]) => m), ['thread/resume'], 'no thread/start may replace the refused takeover')
      await s.destroy()
    } finally { f.cleanup() }
  })

  it('a restore of Chroxy\'s own thread ignores a takeover id', async () => {
    const f = fixture()
    try {
      const locator = await saved(f)
      const s = f.session({ nativeResume: locator, isRestore: true, takeoverThreadId: 'outside-thread' })
      await s.start()
      assert.equal(rpc(f)[0][1].threadId, 'native-original')
      assert.equal(s.takenOverThreadId, null)
      await s.destroy()
    } finally { f.cleanup() }
  })
})

// #9527: SessionManager forwards a takeover only to a fresh app-server session.
describe('SessionManager takeoverThreadId guard (#9527)', () => {
  it('forwards the takeover to a fresh app-server session', async () => {
    const f = fixture(); let mgr
    try {
      f.response({ ...f.echo, thread: { ...f.echo.thread, id: 'outside-thread' } })
      mgr = manager(f)
      const id = mgr.createSession({ provider: 'test-native-resume', cwd: f.cwd, name: 'Takeover', codexSandbox: 'read-only', takeoverThreadId: 'outside-thread' })
      await ManagedNativeFixture.last.startPromise
      assert.equal(mgr.getSession(id).session.takenOverThreadId, 'outside-thread')
      assert.equal(mgr.findConversationOwner('outside-thread')?.sessionId, id)
    } finally { mgr?.destroyAll(); f.cleanup() }
  })
  it('refuses a takeover on a restore', () => {
    const f = fixture(); let mgr
    try {
      mgr = manager(f)
      assert.throws(() => mgr.createSession({ provider: 'test-native-resume', cwd: f.cwd, codexSandbox: 'read-only', takeoverThreadId: 'outside-thread', isRestore: true }), /app-server provider/)
    } finally { mgr?.destroyAll(); f.cleanup() }
  })
  it('refuses a takeover on a provider without the app-server driver', () => {
    const f = fixture(); let mgr
    try {
      mgr = manager(f)
      assert.throws(() => mgr.createSession({ provider: 'claude-sdk', cwd: f.cwd, takeoverThreadId: 'outside-thread' }), /app-server provider/)
    } finally { mgr?.destroyAll(); f.cleanup() }
  })
})

// #8744 — an explicit list of verified Codex versions, the same version on both sides of a
// restore, and a plain note at session start when a session cannot be restored.
const bd = (o) => ({ totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, ...o })
const ua = (f, v) => ({ ...f.init, userAgent: `Codex Desktop/${v} (Mac OS 27.0.1; arm64) chroxy` })
const noteOf = (messages) => messages.filter(m => m.type === 'system' && /cannot be restored|reopen it in Approve mode/.test(m.content))
// Starts a fresh session on 0.163.0 after `setup(f)` and returns the notes it posted.
async function startNotes(setup, extra = {}) {
  const f = fixture(); let s
  try {
    f.initialize(ua(f, '0.163.0')); setup?.(f)
    s = f.session(extra); const notes = []; s.on('message', m => notes.push(m))
    await s.start()
    return { notes: noteOf(notes), state: s.nativeResumeState }
  } finally { await s?.destroy(); f.cleanup() }
}
describe('verified Codex versions for native restore (#8744)', () => {
  it('lists exactly the checked versions and accepts only those', () => {
    assert.deepEqual([...NATIVE_RESUME_VERIFIED_VERSIONS], ['0.154.0', '0.163.0'])
    assert.equal(Object.isFrozen(NATIVE_RESUME_VERIFIED_VERSIONS), true)
    for (const v of ['0.154.0', '0.163.0']) assert.equal(isNativeResumeVersionVerified(v), true, v)
    for (const v of ['0.164.0', '0.153.9', '0.163.0-alpha.1', '', null, undefined, 163, {}]) assert.equal(isNativeResumeVersionVerified(v), false, String(v))
  })
  it('validateLocator accepts each listed saved version and refuses the rest', async () => {
    const f = fixture()
    try {
      const locator = await saved(f)
      for (const v of NATIVE_RESUME_VERIFIED_VERSIONS) assert.equal(validateLocator({ ...locator, binaryVersion: v }, 'approve').binaryVersion, v)
      for (const v of ['0.164.0', '0.153.9', '', null, 154]) {
        assert.throws(() => validateLocator({ ...locator, binaryVersion: v }, 'approve'), e => e.code === 'CODEX_NATIVE_VERSION_UNVERIFIED', String(v))
      }
    } finally { f.cleanup() }
  })
  it('the refusal names both versions wherever both are known', async () => {
    const f = fixture()
    try {
      const locator = await saved(f) // saved on 0.154.0
      const both = (e, a, b) => e.code === 'CODEX_NATIVE_VERSION_UNVERIFIED' && e.message.includes(a) && e.message.includes(b) && /history stays readable/.test(e.message) && /new session/.test(e.message)
      // two listed versions that differ
      assert.throws(() => validateLocator(locator, 'approve', '0.163.0'), e => both(e, '0.154.0', '0.163.0') && /saved with Codex 0.154.0/.test(e.message))
      // saved on a listed version, an unlisted one running
      assert.throws(() => validateLocator(locator, 'approve', '0.164.0'), e => both(e, '0.154.0', '0.164.0') && /saved with Codex 0.154.0/.test(e.message))
      // saved on an unlisted version, refused before the running version is known: only the saved one is named
      assert.throws(() => validateLocator({ ...locator, binaryVersion: '0.153.9' }, 'approve'), e => e.message.includes('0.153.9') && !/running now/.test(e.message))
      assert.equal(validateLocator(locator, 'approve', '0.154.0'), locator)
    } finally { f.cleanup() }
  })
  it('the resume response seen live on 0.163.0 (four extra fields) still passes validateEcho', () => {
    const f = fixture()
    try {
      const live = { ...f.echo, collaborationMode: { mode: 'default' }, initialTurnsPage: { data: [], nextCursor: null }, itemsBackwardsCursor: null, turnsBackwardsCursor: null }
      assert.equal(validateEcho(live), live)
    } finally { f.cleanup() }
  })
  it('a session on 0.163.0 captures a locator, says nothing, and restores on 0.163.0 without a note', async () => {
    const f = fixture(); let first, s
    try {
      f.initialize(ua(f, '0.163.0'))
      first = f.session(); const notes = []; first.on('message', m => notes.push(m))
      await first.start()
      const locator = first.nativeResumeState
      assert.equal(locator.binaryVersion, '0.163.0')
      assert.equal(noteOf(notes).length, 0, 'a restorable session gets no note')
      await first.destroy(); f.calls.length = 0
      s = f.session({ nativeResume: locator, isRestore: true }); const restoredNotes = []; s.on('message', m => restoredNotes.push(m))
      await s.start()
      assert.equal(s.providerRuntimeCapabilities.nativeResume, true)
      assert.equal(rpc(f)[0][0], 'thread/resume')
      for (const [k, v] of Object.entries(resumeParams(locator))) assert.deepEqual(rpc(f)[0][1][k], v, k)
      assert.equal(rpc(f)[0][1].threadId, 'native-original')
      assert.equal(rpc(f)[0][1].sandbox, 'read-only')
      assert.equal(restoredNotes.length, 0, 'a restored session posts no start note')
    } finally { await first?.destroy(); await s?.destroy(); f.cleanup() }
  })
  for (const [savedV, runningV] of [['0.154.0', '0.163.0'], ['0.163.0', '0.154.0']]) it(`refuses to restore a session saved on ${savedV} while ${runningV} is running`, async () => {
    const f = fixture(); let s
    try {
      f.initialize(ua(f, savedV))
      const locator = await saved(f)
      f.initialize(ua(f, runningV))
      s = f.session({ nativeResume: locator, isRestore: true })
      await assert.rejects(s.start(), e => e.code === 'CODEX_NATIVE_VERSION_UNVERIFIED' && e.message.includes(savedV) && e.message.includes(runningV) && /history stays readable/.test(e.message) && /new session/.test(e.message))
      assert.equal(rpc(f).length, 0, 'no native request was sent')
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('an unlisted running version captures no locator and says so exactly once', async () => {
    const f = fixture(); let s
    try {
      f.initialize(ua(f, '0.164.0'))
      s = f.session(); const notes = []; s.on('message', m => notes.push(m))
      await s.start()
      assert.equal(s.nativeResumeState, null)
      assert.equal(noteOf(notes).length, 1)
      const text = noteOf(notes)[0].content
      assert.equal(text, 'This session cannot be restored if the Chroxy server restarts: this server has only checked restoring saved sessions on Codex 0.154.0 and 0.163.0, and Codex 0.164.0 is running. Its history stays readable afterwards, and you can start a new session to continue.')
      assert.equal(typeof noteOf(notes)[0].timestamp, 'number')
      await s.sendMessage('one'); await s.sendMessage('two')
      s._captureNativeStart(f.echo, f.init) // a second capture attempt must stay silent
      assert.equal(noteOf(notes).length, 1, 'not repeated on later turns')
    } finally { await s?.destroy(); f.cleanup() }
  })
  // One test per cause; each asserts its own sentence and that it is not one of the others.
  const SENTENCES = {
    identity: /computer's identity/,
    directory: /could not verify a directory this session uses \(its working directory, Codex's data directory, or a directory it may write to\)/,
    neutral: /could not verify what it needs to restore this session later/,
  }
  const only = (text, key) => { for (const [k, re] of Object.entries(SENTENCES)) assert.equal(re.test(text), k === key, `${k} sentence in: ${text}`); assert.ok(!/Codex did not|locator|echo|binding/i.test(text), text) }
  it('an unavailable machine identity gets the identity sentence, once', async () => {
    const { notes } = await startNotes(null, { nativeHostResolver: () => null })
    assert.equal(notes.length, 1); only(notes[0].content, 'identity')
    assert.match(notes[0].content, /^This session cannot be restored if the Chroxy server restarts: /)
  })
  it('an unresolvable data directory gets the directory sentence, once', async () => {
    const { notes } = await startNotes(f => f.initialize({ ...ua(f, '0.163.0'), codexHome: join(f.dir, 'missing-home') }))
    assert.equal(notes.length, 1); only(notes[0].content, 'directory')
  })
  for (const [label, home] of [['a missing', () => undefined], ['a relative', () => 'relative-codex-home']]) it(`${label} Codex data directory (identity resolvers fine) gets the directory sentence, not the identity one`, async () => {
    const { notes } = await startNotes(f => f.initialize({ ...ua(f, '0.163.0'), codexHome: home() }))
    assert.equal(notes.length, 1); only(notes[0].content, 'directory')
  })
  it('an unavailable extra writable root gets the directory sentence, once', async () => {
    const { notes, state } = await startNotes(f => f.response({ ...f.echo, sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [join(f.dir, 'no-such-root')], excludeSlashTmp: true, excludeTmpdirEnvVar: true } }), { codexSandbox: 'workspace-write' })
    assert.equal(state, null)
    assert.equal(notes.length, 1); only(notes[0].content, 'directory')
  })
  it('a restored session switched into an auto-style mode posts the note once', async () => {
    const f = fixture(); let a, b
    try {
      f.initialize(ua(f, '0.163.0'))
      a = f.session(); await a.start()
      const state = a.nativeResumeState; await a.destroy()
      b = f.session({ nativeResume: state, isRestore: true }); const notes = []; b.on('message', m => notes.push(m))
      await b.start()
      assert.equal(noteOf(notes).length, 0)
      assert.equal(b.setPermissionMode('auto'), true)
      b.setPermissionMode('approve'); b.setPermissionMode('auto')
      assert.equal(noteOf(notes).length, 1)
    } finally { await a?.destroy(); await b?.destroy(); f.cleanup() }
  })
  it('an ephemeral thread gets the neutral sentence, once', async () => {
    const { notes, state } = await startNotes(f => f.response({ ...f.echo, thread: { ...f.echo.thread, ephemeral: true } }))
    assert.equal(state, null)
    assert.equal(notes.length, 1); only(notes[0].content, 'neutral')
  })
  it('a session started in an auto-style mode still captures a locator, says what the mode means once, and is restorable after a switch to Approve', async () => {
    const f = fixture(); let a, b
    try {
      f.initialize(ua(f, '0.163.0'))
      a = f.session({ permissionMode: 'auto' }); const notes = []; a.on('message', m => notes.push(m))
      await a.start()
      assert.ok(a.nativeResumeState, 'the locator is captured in any mode')
      assert.equal(noteOf(notes).length, 1)
      assert.equal(noteOf(notes)[0].content, 'If Chroxy can restore this Auto session after a server restart, it will reopen it in Approve mode.')
      assert.equal(a.setPermissionMode('approve'), true)
      assert.equal(noteOf(notes).length, 1, 'switching to a supported mode posts nothing')
      const state = a.nativeResumeState
      assert.equal(state.permissionMode, 'approve')
      await a.destroy(); f.calls.length = 0
      b = f.session({ nativeResume: state, isRestore: true, permissionMode: 'approve' })
      await b.start()
      assert.equal(b.providerRuntimeCapabilities.nativeResume, true)
      assert.equal(rpc(f)[0][0], 'thread/resume')
    } finally { await a?.destroy(); await b?.destroy(); f.cleanup() }
  })
  it('still in an auto-style mode at save time, the restore is refused for the permission mode', async () => {
    const f = fixture(); let a, b
    try {
      f.initialize(ua(f, '0.163.0'))
      a = f.session({ permissionMode: 'auto' }); await a.start()
      const state = a.nativeResumeState; await a.destroy(); f.calls.length = 0
      b = f.session({ nativeResume: state, isRestore: true, permissionMode: 'auto' })
      await assert.rejects(b.start(), { code: 'CODEX_NATIVE_PERMISSION_MISMATCH' })
      assert.equal(rpc(f).length, 0)
    } finally { await a?.destroy(); await b?.destroy(); f.cleanup() }
  })
  it('reopens an Auto or legacy Plan locator with the stricter Approve mode and the same native approval routing', async () => {
    for (const permissionMode of ['auto', 'plan']) {
      const f = fixture(); let a, b
      try {
        f.initialize(ua(f, '0.163.0'))
        a = f.session({ permissionMode }); await a.start()
        const state = a.nativeResumeState; await a.destroy(); f.calls.length = 0
        b = f.session({ nativeResume: state, isRestore: true, permissionMode: 'approve', nativePermissionFallback: true })
        await b.start()
        assert.equal(b.permissionMode, 'approve')
        assert.equal(b.nativeResumeState.permissionMode, 'approve')
        assert.equal(b.nativeResumeState.threadId, state.threadId)
        const [[method, params]] = rpc(f)
        assert.equal(method, 'thread/resume')
        assert.equal(params.approvalPolicy, 'on-request')
        assert.equal(params.approvalsReviewer, 'user')
        assert.throws(() => validateLocator(state, 'acceptEdits'), { code: 'CODEX_NATIVE_PERMISSION_MISMATCH' })
      } finally { await a?.destroy(); await b?.destroy(); f.cleanup() }
    }
  })
  it('switching a restorable session into an auto-style mode says so once', async () => {
    const f = fixture(); let s
    try {
      f.initialize(ua(f, '0.163.0'))
      s = f.session(); const notes = []; s.on('message', m => notes.push(m))
      await s.start()
      assert.equal(noteOf(notes).length, 0)
      assert.equal(s.setPermissionMode('auto'), true)
      assert.equal(noteOf(notes).length, 1)
      assert.ok(/restore this Auto session/.test(noteOf(notes)[0].content))
      s.setPermissionMode('approve'); s.setPermissionMode('auto')
      assert.equal(noteOf(notes).length, 1, 'once per session')
    } finally { await s?.destroy(); f.cleanup() }
  })
  it('takeover goes through the same capture: an unlisted version gets the version note, a listed one none', async () => {
    const takeoverEcho = (f) => ({ ...f.echo, thread: { ...f.echo.thread, id: 'outside-thread' } })
    for (const [version, expected] of [['0.164.0', 1], ['0.163.0', 0]]) {
      const f = fixture(); let s
      try {
        f.initialize(ua(f, version)); f.response(takeoverEcho(f))
        s = f.session({ takeoverThreadId: 'outside-thread', permissionMode: 'approve' }); const notes = []; s.on('message', m => notes.push(m))
        await s.start()
        assert.equal(noteOf(notes).length, expected, version)
        assert.equal(s.nativeResumeState !== null, expected === 0, version)
      } finally { await s?.destroy(); f.cleanup() }
    }
  })
  it('the note is kept in history once, and reading history again adds no other', async () => {
    const f = fixture(); let mgr
    try {
      f.initialize(ua(f, '0.164.0'))
      mgr = manager(f)
      const id = mgr.createSession({ provider: 'test-native-resume', cwd: f.cwd, name: 'Unlisted version', codexSandbox: 'read-only' })
      await ManagedNativeFixture.last.startPromise; await settle()
      await mgr.getSession(id).session.sendMessage('second turn')
      const count = async () => (await mgr.getFullHistoryAsync(id)).entries.filter(e => e.messageType === 'system' && /cannot be restored/.test(e.content)).length
      assert.equal(await count(), 1)
      assert.equal(await count(), 1, 'reading history again does not add another')
    } finally { mgr?.destroyAll(); f.cleanup() }
  })

  // The sequence seen live on 0.163.0: the first thread/tokenUsage/updated after a resume repeats
  // the saved totals, then the turn's own notification follows with a larger cumulative total.
  // `last` is deliberately NOT the turn's delta here (two model responses in one turn), so an
  // implementation that reports `last` fails these.
  const T0 = () => bd({ inputTokens: 1000, outputTokens: 10, totalTokens: 1010 })
  async function resumedTurn(threadTotals, notifications) {
    const f = fixture(); let s
    try {
      f.initialize(ua(f, '0.163.0'))
      const locator = await saved(f); locator.threadTotals = threadTotals
      s = f.session({ nativeResume: locator, isRestore: true }); const got = []
      s.on('result', d => got.push(d.usage))
      await s.start(); await s.sendMessage('go')
      for (const [turnId, total, last] of notifications) s._onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: locator.threadId, turnId, tokenUsage: { total, last } } })
      s._onNotification({ method: 'turn/completed', params: { threadId: locator.threadId, turn: { id: 'turn-next', items: [], status: 'completed', error: null, durationMs: 1 } } })
      return got
    } finally { await s?.destroy(); f.cleanup() }
  }
  const pair = u => [u.input_tokens, u.output_tokens]
  const turnTotal = () => bd({ inputTokens: 1500, outputTokens: 50, totalTokens: 1550 }) // delta 500 / 40
  const lastOfTwo = () => bd({ inputTokens: 200, outputTokens: 15, totalTokens: 215 })   // != the delta
  for (const [label, repeatTurn] of [['carrying the previous turn id', 'turn-previous'], ['carrying the new turn id', 'turn-next']]) it(`after a resume, a replayed usage update ${label} is not counted and the turn reports its own delta, not its last response`, async () => {
    const got = await resumedTurn(T0(), [[repeatTurn, T0(), bd({ inputTokens: 900, outputTokens: 9, totalTokens: 909 })], ['turn-next', turnTotal(), lastOfTwo()]])
    assert.equal(got.length, 1)
    assert.deepEqual(pair(got[0]), [500, 40])
    for (const v of Object.values(got[0])) if (typeof v === 'number') assert.ok(v >= 0, 'no negative usage')
  })
  it('after a resume, a turn whose only update is the replayed one reports zero', async () => {
    const got = await resumedTurn(T0(), [['turn-next', T0(), bd({ inputTokens: 900, outputTokens: 9, totalTokens: 909 })]])
    assert.equal(got.length, 1)
    assert.deepEqual(pair(got[0]), [0, 0])
  })
  it('after a resume with no saved baseline, the turn reports its own last figure, not the replayed one', async () => {
    const got = await resumedTurn(null, [['turn-next', T0(), bd({ inputTokens: 900, outputTokens: 9, totalTokens: 909 })], ['turn-next', turnTotal(), lastOfTwo()]])
    assert.equal(got.length, 1)
    assert.deepEqual(pair(got[0]), [200, 15])
  })
})
