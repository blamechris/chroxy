import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { BaseSession, buildBaseSessionOpts } from '../src/base-session.js'
import { registerProvider } from '../src/providers.js'
import { SessionManager } from '../src/session-manager.js'
import { readDefaultPermissionMode } from '../src/session-permission-default.js'
import { sessionHandlers } from '../src/handlers/session-handlers.js'
import { checkpointHandlers } from '../src/handlers/checkpoint-handlers.js'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { makeSessionIndexCtx, nsCtx } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const TEST_PROVIDER = 'test-session-permission-default'
class TestSession extends BaseSession {
  static get capabilities() { return { permissionModeSwitch: true, autoPermissionMode: true, planMode: true, resume: true } }
  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts))
    this.resumeSessionId = opts.resumeSessionId || null
  }
  start() {}
  destroy() {
    this._destroyPendingBackgroundShells()
    this.removeAllListeners()
  }
  sendMessage() {}
  interrupt() {}
}
declareUnknownCustomization(TestSession)
registerProvider(TEST_PROVIDER, TestSession)

function fixture(t, { autoPermissionModeAllowed = true, sessionArchive } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'chroxy-default-permission-'))
  const path = join(directory, 'session-defaults.json')
  const stateFilePath = join(directory, 'state.json')
  const instances = []
  const createManager = () => {
    const manager = new SessionManager({
      stateFilePath, defaultCwd: directory, providerType: TEST_PROVIDER, skipPreflight: true,
      autoPermissionModeAllowed, defaultPermissionMode: () => readDefaultPermissionMode(directory),
      sessionArchive,
    })
    instances.push(manager)
    return manager
  }
  t.after(() => {
    for (const manager of instances) manager.destroyAll()
    rmSync(directory, { recursive: true, force: true })
  })
  const save = defaultPermissionMode => writeFileSync(path, JSON.stringify({ defaultPermissionMode }), { mode: 0o600 })
  return { directory, path, stateFilePath, save, createManager }
}

function transport(manager) {
  const frames = []
  const client = { id: 'owner', isPrimaryToken: true, activeSessionId: null, subscribedSessionIds: new Set() }
  const ws = Object.assign(new EventEmitter(), { readyState: 1 })
  const observers = {
    send: (_ws, msg) => frames.push(msg),
    sendSessionInfo() {}, replayHistory() {}, broadcastSessionList() {}, broadcastToSession() {}, broadcast() {},
  }
  const ctx = nsCtx({ ...makeSessionIndexCtx(), ...observers, sessionManager: manager })
  return { client, ws, ctx, frames }
}

describe('host default permissions', () => {
  it('uses Approve when no setting exists, applies live choices to both providers, and preserves per-session overrides', (t) => {
    const { save, createManager } = fixture(t)
    const manager = createManager()
    for (const provider of ['claude-sdk', 'codex']) {
      assert.equal(manager._resolveCreateSessionPlan({ provider }).resolvedPermissionMode, 'approve')
    }
    save('auto')
    for (const provider of ['claude-sdk', 'codex']) {
      assert.equal(manager._resolveCreateSessionPlan({ provider }).resolvedPermissionMode, 'auto')
      assert.equal(manager._resolveCreateSessionPlan({ provider, permissionMode: 'approve' }).resolvedPermissionMode, 'approve')
    }
    assert.equal(manager._resolveCreateSessionPlan({ provider: 'gemini' }).resolvedPermissionMode, 'approve')
    save('plan')
    assert.equal(manager._resolveCreateSessionPlan({ provider: 'claude-sdk' }).resolvedPermissionMode, 'plan')
    assert.equal(manager._resolveCreateSessionPlan({ provider: 'codex' }).resolvedPermissionMode, 'approve')
  })

  it('applies a setting through the actual create_session entry point without allowing scoped clients or payloads to replace it', (t) => {
    const { save, createManager, path } = fixture(t)
    const manager = createManager()
    const { client, ws, ctx, frames } = transport(manager)
    save('auto')
    const original = readFileSync(path)
    sessionHandlers.create_session(ws, client, { defaultPermissionMode: 'plan' }, ctx)
    assert.equal(frames.find(frame => frame.type === 'session_error')?.message, undefined)
    assert.equal(manager.getSession(client.activeSessionId).session.permissionMode, 'auto')
    const paired = { ...client, id: 'paired', isPrimaryToken: false, subscribedSessionIds: new Set(), activeSessionId: null }
    sessionHandlers.create_session(ws, paired, {}, ctx)
    assert.equal(manager.getSession(paired.activeSessionId).session.permissionMode, 'approve')
    const bound = { ...paired, id: 'bound', boundSessionId: paired.activeSessionId }
    sessionHandlers.create_session(ws, bound, {}, ctx)
    assert.equal(manager.listSessions().length, 2)
    assert.deepEqual(readFileSync(path), original)
  })

  it('keeps Approve when the daemon Auto opt-in is off', (t) => {
    const { save, createManager } = fixture(t, { autoPermissionModeAllowed: false })
    save('auto')
    const manager = createManager()
    const id = manager.createSession({})
    assert.equal(manager.getSession(id).session.permissionMode, 'approve')
  })

  it('persists a header change immediately and restores it while older records inherit the current setting', (t) => {
    const { save, createManager, stateFilePath, directory } = fixture(t)
    const manager = createManager()
    const sessionId = manager.createSession({})
    const { client, ws, ctx } = transport(manager)
    client.activeSessionId = sessionId
    settingsHandlers.set_permission_mode(ws, client, { mode: 'acceptEdits' }, ctx)
    const saved = JSON.parse(readFileSync(stateFilePath))
    assert.equal(saved.sessions[0].permissionMode, 'acceptEdits')
    assert.equal(readDefaultPermissionMode(directory), 'approve')
    const legacy = { ...saved.sessions[0], name: 'Legacy', id: 'b'.repeat(32) }
    delete legacy.permissionMode
    saved.sessions.push(legacy)
    writeFileSync(stateFilePath, JSON.stringify(saved))
    save('plan')
    const restarted = createManager()
    restarted.restoreState()
    assert.equal(restarted.getSession(sessionId).session.permissionMode, 'acceptEdits')
    assert.equal(restarted.getSession(legacy.id).session.permissionMode, 'plan')
  })

  it('uses the most recently archived mode on the original provider conversation', async (t) => {
    const { createManager } = fixture(t)
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000002'
    const id = manager.createSession({ resumeSessionId: thread, permissionMode: 'plan' })
    manager.seedEarlierHistory(id, { entries: [{ type: 'user_input', content: 'Fixture conversation' }] })
    const { session } = manager.getSession(id)
    session.resumeSessionId = thread
    session.setPermissionMode('acceptEdits')
    assert.equal(manager.destroySession(id), true)
    assert.equal(await manager.conversationPermissionMode(thread.toUpperCase(), TEST_PROVIDER), 'acceptEdits')
    assert.equal(await manager.conversationPermissionMode(thread, 'codex'), undefined)
    assert.equal(await manager.conversationPermissionMode('unseen', TEST_PROVIDER), undefined)
  })

  it('keeps a saved mode across adapters using the same Claude transcript store', async (t) => {
    const { createManager, directory } = fixture(t)
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000003'
    manager._sessionArchive.enqueue({
      id: 'c'.repeat(32), cwd: directory, sdkSessionId: thread, provider: 'claude-cli',
      permissionMode: 'acceptEdits', history: [{ type: 'message', messageType: 'user_input', content: 'Fixture' }],
    }, 'closed')
    assert.equal(await manager.conversationPermissionMode(thread, 'claude-sdk'), 'acceptEdits')
    assert.equal(await manager.conversationPermissionMode(thread, 'codex'), undefined)
  })

  it('keeps the closed conversation mode across daemon restart with transcript archiving disabled', async (t) => {
    const { save, createManager } = fixture(t, { sessionArchive: { enabled: false } })
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000004'
    const id = manager.createSession({ permissionMode: 'approve' })
    manager.getSession(id).session.resumeSessionId = thread
    assert.equal(manager.destroySession(id), true)
    assert.equal(manager.listArchivedSessions().sessions.length, 0)
    manager.destroyAll()
    save('auto')
    const restarted = createManager()
    const permissionMode = await restarted.conversationPermissionMode(thread, TEST_PROVIDER)
    assert.equal(permissionMode, 'approve')
    const newId = restarted.createSession({ resumeSessionId: thread, permissionMode, restorePermissionMode: true })
    assert.equal(restarted.getSession(newId).session.permissionMode, 'approve')
  })

  it('uses Approve for a damaged record and inherits the default only when the record is absent', async (t) => {
    const { save, createManager, directory } = fixture(t, { sessionArchive: { enabled: false } })
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000005'
    const absent = 'a0000000-0000-0000-0000-000000000006'
    const id = manager.createSession({ permissionMode: 'approve' })
    manager.getSession(id).session.resumeSessionId = thread
    manager.destroySession(id)
    writeFileSync(join(directory, 'conversation-permissions', `${TEST_PROVIDER}-${thread}.mode`), 'too long and invalid'.repeat(64))
    save('auto')
    const damagedMode = await manager.conversationPermissionMode(thread, TEST_PROVIDER)
    const missingMode = await manager.conversationPermissionMode(absent, TEST_PROVIDER)
    assert.equal(damagedMode, 'approve')
    assert.equal(missingMode, undefined)
    assert.equal(manager.getSession(manager.createSession({ permissionMode: damagedMode })).session.permissionMode, 'approve')
    assert.equal(manager.getSession(manager.createSession({ permissionMode: missingMode })).session.permissionMode, 'auto')
  })

  it('keeps the chosen Auto after a paired reopen falls back, until an explicit session choice replaces it', async (t) => {
    const { createManager } = fixture(t, { sessionArchive: { enabled: false } })
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000007'
    const start = (options) => {
      const id = manager.createSession(options)
      manager.getSession(id).session.resumeSessionId = thread
      return id
    }
    manager.destroySession(start({ permissionMode: 'auto' }))
    const reopen = () => start({
      permissionMode: 'auto', resumeSessionId: thread, restorePermissionMode: true, allowAuto: false,
    })
    const pairedId = reopen()
    assert.equal(manager.getSession(pairedId).session.permissionMode, 'approve')
    manager.destroySession(pairedId)
    assert.equal(await manager.conversationPermissionMode(thread, TEST_PROVIDER), 'auto')

    const { client, ws, ctx } = transport(manager)
    client.activeSessionId = reopen()
    settingsHandlers.set_permission_mode(ws, client, { mode: 'approve' }, ctx)
    manager.destroySession(client.activeSessionId)
    assert.equal(await manager.conversationPermissionMode(thread, TEST_PROVIDER), 'approve')
  })

  it('preserves a paired session’s effective Approve at boot alongside its conversation’s originally saved Auto', async (t) => {
    const { createManager, stateFilePath } = fixture(t, { sessionArchive: { enabled: false } })
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000009'
    const id = manager.createSession({ resumeSessionId: thread, permissionMode: 'auto', restorePermissionMode: true, allowAuto: false })
    assert.equal(manager.getSession(id).session.permissionMode, 'approve')
    manager.destroyAll()
    const stored = JSON.parse(readFileSync(stateFilePath)).sessions[0]
    assert.equal(stored.permissionMode, 'approve')
    assert.equal(stored.preferredPermissionMode, 'auto')

    const restarted = createManager()
    assert.equal(restarted.restoreState(), id)
    assert.equal(restarted.getSession(id).session.permissionMode, 'approve')
    restarted.destroySession(id)
    assert.equal(await restarted.conversationPermissionMode(thread, TEST_PROVIDER), 'auto')
  })

  it('recovers the saved Auto preference on explicit owner archive reopen and keeps Approve on paired reopen', async (t) => {
    const { createManager } = fixture(t)
    const manager = createManager()
    manager._claudeTranscriptExists = () => true
    for (const [allowAuto, suffix, expected] of [[true, 'c', 'auto'], [false, 'd', 'approve']]) {
      const thread = `a0000000-0000-0000-0000-00000000000${suffix}`
      const id = manager.createSession({ resumeSessionId: thread, permissionMode: 'auto', restorePermissionMode: true, allowAuto: false })
      manager.seedEarlierHistory(id, { entries: [{ type: 'user_input', content: 'Fixture conversation' }] })
      assert.equal(manager.getSession(id).session.permissionMode, 'approve')
      manager.destroySession(id)
      await manager.whenArchiveIdle()
      const row = manager.listArchivedSessions().sessions.find(item => item.sessionId === id)
      assert.ok(row)
      const result = await manager.restoreArchivedSession(row.archiveId, 'native', { allowAuto })
      assert.equal(result.ok, true, result.message)
      assert.equal(manager.getSession(result.sessionId).session.permissionMode, expected)
    }
  })

  it('shares one conversation mode between Codex and its app-server alias', async (t) => {
    const { createManager } = fixture(t, { sessionArchive: { enabled: false } })
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000008'
    const id = manager.createSession({ permissionMode: 'acceptEdits' })
    const entry = manager.getSession(id)
    entry.session.resumeSessionId = thread
    entry.provider = 'codex-appserver'
    manager.destroySession(id)
    assert.equal(await manager.conversationPermissionMode(thread, 'codex'), 'acceptEdits')
    assert.equal(await manager.conversationPermissionMode(thread, 'codex-appserver'), 'acceptEdits')
  })

  it('lets the local no-auth development client inherit Auto while withholding it from paired clients', (t) => {
    const { save, createManager } = fixture(t)
    const manager = createManager()
    const { client, ws, ctx } = transport(manager)
    ctx.services.config = { noAuth: true }
    client.isPrimaryToken = false
    client.loopbackAtUpgrade = true
    save('auto')
    sessionHandlers.create_session(ws, client, {}, ctx)
    assert.equal(manager.getSession(client.activeSessionId).session.permissionMode, 'auto')
    client.pairingCredential = 'fixture-pairing'
    sessionHandlers.create_session(ws, client, {}, ctx)
    assert.equal(manager.getSession(client.activeSessionId).session.permissionMode, 'approve')
  })

  it('limits a legacy failed-restore retry through the real paired-client handler', async (t) => {
    const { save, createManager, directory, stateFilePath } = fixture(t)
    const sessionId = 'a'.repeat(32)
    const cwd = join(directory, 'unavailable-at-boot')
    writeFileSync(stateFilePath, JSON.stringify({ version: 1, timestamp: Date.now(), sessions: [{
      id: sessionId, name: 'Legacy', cwd, provider: TEST_PROVIDER,
    }] }))
    save('auto')
    const manager = createManager()
    manager.restoreState()
    assert.equal(manager.getFailedRestores()[0].sessionId, sessionId)
    mkdirSync(cwd)
    const { client, ws, ctx, frames } = transport(manager)
    client.isPrimaryToken = false
    await sessionHandlers.retry_failed_restore(ws, client, { sessionId }, ctx)
    assert.equal(frames.find(frame => frame.type === 'retry_failed_restore_result')?.ok, true)
    assert.equal(manager.getSession(sessionId).session.permissionMode, 'approve')
  })

  it('keeps the source mode when a checkpoint rewind creates the next session', async (t) => {
    const { save, createManager, directory } = fixture(t)
    const manager = createManager()
    const id = manager.createSession({ permissionMode: 'approve' })
    save('auto')
    const { client, ws, ctx, frames } = transport(manager)
    client.activeSessionId = id
    const checkpoint = { id: 'fixture-checkpoint', cwd: directory, name: 'Fixture', resumeSessionId: 'fixture-thread' }
    ctx.services.checkpointManager = {
      getCheckpoint: () => checkpoint,
      restoreCheckpoint: async () => checkpoint,
    }
    await checkpointHandlers.restore_checkpoint(ws, client, { checkpointId: checkpoint.id }, ctx)
    const rewound = frames.find(frame => frame.type === 'checkpoint_restored')
    assert.ok(rewound?.newSessionId)
    assert.equal(manager.getSession(rewound.newSessionId).session.permissionMode, 'approve')
  })

  it('preserves effective and saved permissions on a files-only checkpoint rewind of the same conversation', async (t) => {
    const { createManager, directory } = fixture(t, { sessionArchive: { enabled: false } })
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-00000000000a'
    const id = manager.createSession({ resumeSessionId: thread, permissionMode: 'auto', restorePermissionMode: true, allowAuto: false })
    const { client, ws, ctx, frames } = transport(manager)
    client.activeSessionId = id
    const checkpoint = { id: 'fixture-checkpoint', cwd: directory, name: 'Fixture', resumeSessionId: thread }
    ctx.services.checkpointManager = {
      getCheckpoint: () => checkpoint,
      restoreCheckpoint: async () => checkpoint,
    }
    await checkpointHandlers.restore_checkpoint(ws, client, { checkpointId: checkpoint.id, mode: 'both' }, ctx)
    const rewound = frames.find(frame => frame.type === 'checkpoint_restored')
    assert.ok(rewound?.filesOnly)
    assert.equal(manager.getSession(rewound.newSessionId).session.permissionMode, 'approve')
    manager.destroySession(rewound.newSessionId)
    assert.equal(await manager.conversationPermissionMode(thread, TEST_PROVIDER), 'auto')
  })

  it('ignores damaged, oversized and unknown preferences', (t) => {
    const { directory, path, save } = fixture(t)
    for (const value of [null, {}, 'never', ['auto']]) {
      save(value)
      assert.equal(readDefaultPermissionMode(directory), 'approve')
    }
    for (const bytes of ['{', ' '.repeat(1024) + '{"defaultPermissionMode":"auto"}']) {
      writeFileSync(path, bytes)
      assert.equal(readDefaultPermissionMode(directory), 'approve')
    }
  })

  it('ignores writable or linked local preference files', { skip: !process.getuid }, (t) => {
    const { directory, path, save } = fixture(t)
    save('auto')
    chmodSync(path, 0o662)
    assert.equal(readDefaultPermissionMode(directory), 'approve')
    rmSync(path)
    const other = join(directory, 'other.json')
    writeFileSync(other, '{"defaultPermissionMode":"auto"}', { mode: 0o600 })
    symlinkSync(other, path)
    assert.equal(readDefaultPermissionMode(directory), 'approve')
  })

  it('uses Approve for an apparent absence in an untrusted conversation directory', { skip: !process.getuid }, async (t) => {
    const { directory, save, createManager } = fixture(t)
    const records = join(directory, 'conversation-permissions')
    mkdirSync(records)
    chmodSync(records, 0o777)
    save('auto')
    const manager = createManager()
    assert.equal(await manager.conversationPermissionMode('a0000000-0000-0000-0000-00000000000b', TEST_PROVIDER), 'approve')
  })
})
