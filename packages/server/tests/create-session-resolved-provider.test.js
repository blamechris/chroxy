import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { EventEmitter } from 'events'
import { SessionManager } from '../src/session-manager.js'
import { ShellApprovalStore } from '../src/shell-approval-store.js'
import { sessionHandlers } from '../src/handlers/session-handlers.js'
import { checkpointHandlers } from '../src/handlers/checkpoint-handlers.js'
import { nsCtx, makeSessionIndexCtx, createSpy, createMockSession } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { NATIVE_RESUME_DRIVER } from '../src/codex-native-resume.js'
import { AgentConnectionError } from '../src/agent-connections.js'

// The shell rules on create (primary token, current token, host approval) apply
// to the provider a create will actually run. With a daemon whose default
// provider is the user shell, a create that names no provider runs the shell, so
// it is held to the same rules as one that names it.

class PlainProvider extends EventEmitter {
  constructor(opts) {
    super()
    this.cwd = opts.cwd
    this.model = opts.model || null
    this.permissionMode = opts.permissionMode || 'approve'
    this.isRunning = false
    this.resumeSessionId = null
  }
  static get capabilities() { return {} }
  start() {}
  destroy() {}
  sendMessage() {}
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
}
declareUnknownCustomization(PlainProvider)

const managers = []
function makeMgr(providerType) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'sm-resolved-provider-'))
  const mgr = new SessionManager({
    skipPreflight: true,
    maxSessions: 10,
    defaultCwd: '/tmp',
    stateFilePath: join(tmpDir, 'state.json'),
    providerType,
    userShellEnabled: true,
  })
  mgr._tmpDir = tmpDir
  managers.push(mgr)
  return mgr
}

before(async () => {
  const { registerProvider } = await import('../src/providers.js')
  registerProvider('test-resolved-plain', PlainProvider)
  // An environment create runs as docker-sdk; registered here (this test
  // process only) so the route resolves without a Docker host.
  registerProvider('docker-sdk', PlainProvider)
})

// A connection registry stand-in: `conn-shell` runs the user shell, `conn-plain`
// an ordinary provider, anything else is not configured. Records every resolve.
function stubConnections(mgr) {
  const calls = []
  mgr._agentConnectionRegistry = {
    resolve(connectionId, opts) {
      calls.push({ connectionId, ...opts })
      if (connectionId === 'conn-shell') return { definition: { runtime: 'user-shell' }, descriptor: {} }
      if (connectionId === 'conn-plain') return { definition: { runtime: 'test-resolved-plain' }, descriptor: {} }
      throw new AgentConnectionError('AGENT_CONNECTION_NOT_FOUND', `Agent connection '${connectionId}' is not configured on this host.`, connectionId)
    },
  }
  return calls
}
after(() => {
  for (const mgr of managers) {
    mgr.destroyAll()
    rmSync(mgr._tmpDir, { recursive: true, force: true })
  }
})

describe('SessionManager.classifyCreateRoute', () => {
  it('answers for the provider a create would run, including the daemon default', () => {
    const shellDefault = makeMgr('user-shell')
    assert.deepEqual(shellDefault.classifyCreateRoute({}), { userShell: true, providerType: 'user-shell' }, 'an omitted provider is the default')
    assert.equal(shellDefault.classifyCreateRoute({ provider: 'user-shell' }).userShell, true)
    assert.equal(shellDefault.classifyCreateRoute({ provider: 'test-resolved-plain' }).userShell, false)

    const plainDefault = makeMgr('test-resolved-plain')
    assert.equal(plainDefault.classifyCreateRoute({}).userShell, false)
    assert.equal(plainDefault.classifyCreateRoute({ provider: 'user-shell' }).userShell, true)
  })

  it('reports a route that cannot be resolved as an error, not as "not a shell"', () => {
    const mgr = makeMgr('test-resolved-plain')
    stubConnections(mgr)
    const unknownProvider = mgr.classifyCreateRoute({ provider: 'no-such-provider' })
    assert.ok(unknownProvider.error instanceof Error)
    assert.equal('userShell' in unknownProvider, false)
    const unknownConnection = mgr.classifyCreateRoute({ connectionId: 'conn-missing' })
    assert.equal(unknownConnection.error?.code, 'AGENT_CONNECTION_NOT_FOUND')
  })

  it('resolves a connection with the same model creation uses: the default for an omitted model, an explicit null kept', () => {
    const mgr = makeMgr('test-resolved-plain')
    mgr._defaultModel = 'model-default-x'
    const calls = stubConnections(mgr)
    assert.equal(mgr.classifyCreateRoute({ connectionId: 'conn-shell' }).userShell, true)
    assert.equal(calls.at(-1).model, 'model-default-x')
    mgr.classifyCreateRoute({ connectionId: 'conn-shell', model: null })
    assert.equal(calls.at(-1).model, null)
    mgr.classifyCreateRoute({ connectionId: 'conn-shell', model: 'model-y' })
    assert.equal(calls.at(-1).model, 'model-y')
  })

  it('an automatic connection id names its runtime', () => {
    const shellDefault = makeMgr('user-shell')
    assert.deepEqual(shellDefault.classifyCreateRoute({ connectionId: 'legacy:claude-sdk' }), { userShell: false, providerType: 'claude-sdk' })
  })
})

function makeWs() {
  const messages = []
  return { readyState: 1, send: (raw) => messages.push(JSON.parse(raw)), _messages: messages }
}

function client(overrides = {}) {
  return { id: 'client-x', authenticated: true, isPrimaryToken: true, deviceInfo: { deviceName: 'Mac' }, subscribedSessionIds: new Set(), boundSessionId: null, authToken: 'tok', ...overrides }
}

function createCtx(mgr, { requireApproval = false, store = new ShellApprovalStore(), tokenManager, environmentManager } = {}) {
  const createSession = createSpy(() => 'sess-1')
  const flat = {
    ...makeSessionIndexCtx(),
    send: createSpy((w, m) => { if (w && typeof w.send === 'function' && w.readyState === 1) w.send(JSON.stringify(m)) }),
    broadcastSessionList: createSpy(),
    sendSessionInfo: createSpy(),
    reseedActiveAgents: createSpy(),
    resendPendingQuestions: createSpy(),
    sendOutgoingQueueSnapshot: createSpy(),
    config: { userShell: { enabled: true, requireApproval } },
    shellApprovalStore: store,
    sessionManager: {
      listSessions: () => [],
      getSession: () => ({ name: 'S', cwd: '/tmp', session: { resumeSessionId: null } }),
      createSession,
      getSessionPreset: () => null,
      firstSessionId: null,
      classifyCreateRoute: (opts) => mgr.classifyCreateRoute(opts),
    },
  }
  if (tokenManager) flat.tokenManager = tokenManager
  if (environmentManager) flat.environmentManager = environmentManager
  const ctx = nsCtx(flat)
  return { ctx, createSession }
}

describe('create_session applies the shell rules to the resolved provider', () => {
  it('refuses a paired device that names no provider when the default is the user shell', () => {
    const { ctx, createSession } = createCtx(makeMgr('user-shell'))
    const ws = makeWs()
    sessionHandlers.create_session(ws, client({ isPrimaryToken: false }), {}, ctx)
    assert.equal(createSession.callCount, 0, 'nothing is created')
    const err = ws._messages.find((m) => m.type === 'session_error')
    assert.equal(err?.code, 'PRIMARY_TOKEN_REQUIRED')
  })

  it('refuses a superseded token that names no provider when the default is the user shell', () => {
    const tokenManager = { isCurrentToken: () => false }
    const { ctx, createSession } = createCtx(makeMgr('user-shell'), { tokenManager })
    const ws = makeWs()
    sessionHandlers.create_session(ws, client(), {}, ctx)
    assert.equal(createSession.callCount, 0)
    assert.equal(ws._messages.find((m) => m.type === 'session_error')?.code, 'CURRENT_TOKEN_REQUIRED')
  })

  it('holds a primary create that names no provider for host approval when approval is required', () => {
    const store = new ShellApprovalStore()
    const { ctx, createSession } = createCtx(makeMgr('user-shell'), { requireApproval: true, store })
    const ws = makeWs()
    sessionHandlers.create_session(ws, client(), {}, ctx)
    assert.equal(createSession.callCount, 0, 'held, not created')
    assert.equal(store.size, 1)
    assert.ok(ws._messages.some((m) => m.type === 'shell_pending_approval'))
  })

  it('CONTROL: a paired device that names an ordinary provider is still created on a shell-default daemon', () => {
    const { ctx, createSession } = createCtx(makeMgr('user-shell'))
    sessionHandlers.create_session(makeWs(), client({ isPrimaryToken: false }), { provider: 'test-resolved-plain' }, ctx)
    assert.equal(createSession.callCount, 1)
  })

  it('CONTROL: a paired device that names no provider is created when the default is an ordinary provider', () => {
    const { ctx, createSession } = createCtx(makeMgr('test-resolved-plain'))
    sessionHandlers.create_session(makeWs(), client({ isPrimaryToken: false }), {}, ctx)
    assert.equal(createSession.callCount, 1)
  })

  it('classifies the final create options: a shell provider replaced by an environment is not admitted as a shell', () => {
    const environmentManager = { getContainerInfo: () => ({ containerId: 'c1', containerUser: 'u', containerCliPath: '/x' }) }
    const store = new ShellApprovalStore()
    const { ctx, createSession } = createCtx(makeMgr('test-resolved-plain'), { requireApproval: true, store, environmentManager })
    sessionHandlers.create_session(makeWs(), client({ isPrimaryToken: false }), { provider: 'user-shell', environmentId: 'env-1' }, ctx)
    assert.equal(createSession.callCount, 1, 'created as the environment session')
    assert.equal(createSession.calls[0][0].provider, 'docker-sdk')
    assert.equal(store.size, 0, 'no shell approval is held')
  })

  it('applies the shell rules to a configured connection whose runtime is the user shell', () => {
    const mgr = makeMgr('test-resolved-plain')
    stubConnections(mgr)
    const { ctx, createSession } = createCtx(mgr)
    const ws = makeWs()
    sessionHandlers.create_session(ws, client({ isPrimaryToken: false }), { connectionId: 'conn-shell' }, ctx)
    assert.equal(createSession.callCount, 0)
    assert.equal(ws._messages.find((m) => m.type === 'session_error')?.code, 'PRIMARY_TOKEN_REQUIRED')
  })

  it('CONTROL: an automatic connection to an ordinary runtime is created for a paired device on a shell-default daemon', () => {
    const { ctx, createSession } = createCtx(makeMgr('user-shell'))
    sessionHandlers.create_session(makeWs(), client({ isPrimaryToken: false }), { connectionId: 'legacy:claude-sdk' }, ctx)
    assert.equal(createSession.callCount, 1)
  })

  it('refuses a route that cannot be resolved before holding an approval or creating anything', () => {
    const mgr = makeMgr('user-shell')
    stubConnections(mgr)
    const store = new ShellApprovalStore()
    const { ctx, createSession } = createCtx(mgr, { requireApproval: true, store })
    const ws = makeWs()
    sessionHandlers.create_session(ws, client(), { connectionId: 'conn-missing' }, ctx)
    assert.equal(createSession.callCount, 0)
    assert.equal(store.size, 0)
    assert.equal(ws._messages.find((m) => m.type === 'session_error')?.code, 'AGENT_CONNECTION_NOT_FOUND')
  })
})

describe('restore_checkpoint does not open a shell as the rewound session', () => {
  function checkpointCtx(mgr, { session = createMockSession() } = {}) {
    const sent = []
    const sessions = new Map()
    session.resumeSessionId = 'conv-1'
    sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
    const ctx = nsCtx({
      send: createSpy((ws, msg) => { sent.push(msg) }),
      broadcast: createSpy(),
      broadcastSessionList: createSpy(),
      sendSessionInfo: createSpy(),
      replayHistory: createSpy(),
      reseedActiveAgents: createSpy(),
      sessionManager: {
        getSession: createSpy((id) => sessions.get(id)),
        createSession: createSpy(async () => 'restored-session-id'),
        getHistoryCount: createSpy(() => 5),
        listSessions: createSpy(() => []),
        classifyCreateRoute: (opts) => mgr.classifyCreateRoute(opts),
      },
      checkpointManager: {
        getCheckpoint: createSpy(() => ({ id: 'cp-1', name: 'Checkpoint 1', cwd: '/tmp', resumeSessionId: 'conv-1', boundaryMessageId: 'm-1' })),
        restoreCheckpoint: createSpy(async () => ({ id: 'cp-1', name: 'Checkpoint 1', resumeSessionId: 'conv-1', cwd: '/tmp' })),
      },
      ...makeSessionIndexCtx(),
    })
    return { ctx, sent }
  }

  it('refuses a restore that would create a shell session, before the working tree is touched', async () => {
    const { ctx, sent } = checkpointCtx(makeMgr('user-shell'))
    const c = { id: 'client-1', activeSessionId: 's1', subscribedSessionIds: new Set(), isPrimaryToken: false }
    await checkpointHandlers.restore_checkpoint({}, c, { checkpointId: 'cp-1', mode: 'both' }, ctx)
    assert.equal(ctx.services.checkpointManager.restoreCheckpoint.callCount, 0, 'the working tree is not restored')
    assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0, 'no session is created')
    assert.equal(sent[0]?.type, 'session_error')
  })

  const c = () => ({ id: 'client-1', activeSessionId: 's1', subscribedSessionIds: new Set(), isPrimaryToken: false })

  function forkCapableSession() {
    const session = createMockSession()
    session.supportsConversationFork = true
    session.forkConversation = createSpy(async () => 'forked-conv')
    return session
  }

  it('refuses a conversation-only restore that would create a shell session, before branching', async () => {
    const session = forkCapableSession()
    const { ctx, sent } = checkpointCtx(makeMgr('user-shell'), { session })
    await checkpointHandlers.restore_checkpoint({}, c(), { checkpointId: 'cp-1', mode: 'conversation' }, ctx)
    assert.equal(session.forkConversation.callCount, 0, 'the conversation is not branched')
    assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    assert.equal(sent[0]?.type, 'session_error')
  })

  it('a files-only restore is not refused on a shell-default daemon (it creates no session)', async () => {
    const { ctx, sent } = checkpointCtx(makeMgr('user-shell'))
    await checkpointHandlers.restore_checkpoint({}, c(), { checkpointId: 'cp-1', mode: 'files' }, ctx)
    assert.equal(ctx.services.checkpointManager.restoreCheckpoint.callCount, 1)
    assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    assert.equal(sent.find((m) => m.type === 'checkpoint_restored')?.filesOnly, true)
  })

  it('a native-thread session that cannot branch restores files for "both" on a shell-default daemon (no session is created)', async () => {
    class NativeThread {}
    NativeThread.nativeResumeDriver = NATIVE_RESUME_DRIVER
    const session = Object.assign(Object.create(NativeThread.prototype), createMockSession())
    const { ctx, sent } = checkpointCtx(makeMgr('user-shell'), { session })
    await checkpointHandlers.restore_checkpoint({}, c(), { checkpointId: 'cp-1', mode: 'both' }, ctx)
    assert.equal(ctx.services.checkpointManager.restoreCheckpoint.callCount, 1)
    assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    assert.equal(sent.find((m) => m.type === 'checkpoint_restored')?.filesOnly, true)
  })

  it('refuses a restore whose configured connection runs the user shell', async () => {
    const mgr = makeMgr('test-resolved-plain')
    stubConnections(mgr)
    const session = createMockSession()
    session.agentConnection = { id: 'conn-shell', provenance: { source: 'configured' } }
    const { ctx, sent } = checkpointCtx(mgr, { session })
    await checkpointHandlers.restore_checkpoint({}, c(), { checkpointId: 'cp-1', mode: 'both' }, ctx)
    assert.equal(ctx.services.checkpointManager.restoreCheckpoint.callCount, 0)
    assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    assert.equal(sent[0]?.type, 'session_error')
  })

  it('refuses a restore whose route cannot be resolved before the working tree is touched', async () => {
    const mgr = makeMgr('test-resolved-plain')
    stubConnections(mgr)
    const session = createMockSession()
    session.agentConnection = { id: 'conn-missing', provenance: { source: 'configured' } }
    const { ctx, sent } = checkpointCtx(mgr, { session })
    await checkpointHandlers.restore_checkpoint({}, c(), { checkpointId: 'cp-1', mode: 'both' }, ctx)
    assert.equal(ctx.services.checkpointManager.restoreCheckpoint.callCount, 0, 'the working tree is not restored')
    assert.equal(ctx.sessions.sessionManager.createSession.callCount, 0)
    assert.match(sent[0]?.message || '', /not configured on this host/)
  })

  it('CONTROL: restores and creates the rewound session when the default is an ordinary provider', async () => {
    const { ctx } = checkpointCtx(makeMgr('test-resolved-plain'))
    const c = { id: 'client-1', activeSessionId: 's1', subscribedSessionIds: new Set(), isPrimaryToken: false }
    await checkpointHandlers.restore_checkpoint({}, c, { checkpointId: 'cp-1', mode: 'both' }, ctx)
    assert.equal(ctx.services.checkpointManager.restoreCheckpoint.callCount, 1)
    assert.equal(ctx.sessions.sessionManager.createSession.callCount, 1)
  })
})
