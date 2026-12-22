import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { BaseSession } from '../src/base-session.js'
import { registerProvider } from '../src/providers.js'
import { SessionManager } from '../src/session-manager.js'
import { readDefaultPermissionMode } from '../src/session-permission-default.js'
import { sessionHandlers } from '../src/handlers/session-handlers.js'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { makeSessionIndexCtx, nsCtx } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const TEST_PROVIDER = 'test-session-permission-default'
class TestSession extends BaseSession {
  static get capabilities() { return { permissionModeSwitch: true, autoPermissionMode: true, planMode: true, resume: true } }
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

function fixture(t, { autoPermissionModeAllowed = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'chroxy-default-permission-'))
  const path = join(directory, 'session-defaults.json')
  const stateFilePath = join(directory, 'state.json')
  const instances = []
  const createManager = () => {
    const manager = new SessionManager({
      stateFilePath, defaultCwd: directory, providerType: TEST_PROVIDER, skipPreflight: true,
      autoPermissionModeAllowed, defaultPermissionMode: () => readDefaultPermissionMode(directory),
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
    assert.equal(await manager.archivedConversationPermissionMode(thread.toUpperCase(), TEST_PROVIDER), 'acceptEdits')
    assert.equal(await manager.archivedConversationPermissionMode(thread, 'codex'), undefined)
    assert.equal(await manager.archivedConversationPermissionMode('unseen', TEST_PROVIDER), undefined)
  })

  it('keeps a saved mode across adapters using the same Claude transcript store', async (t) => {
    const { createManager, directory } = fixture(t)
    const manager = createManager()
    const thread = 'a0000000-0000-0000-0000-000000000003'
    manager._sessionArchive.enqueue({
      id: 'c'.repeat(32), cwd: directory, sdkSessionId: thread, provider: 'claude-cli',
      permissionMode: 'acceptEdits', history: [{ type: 'message', messageType: 'user_input', content: 'Fixture' }],
    }, 'closed')
    assert.equal(await manager.archivedConversationPermissionMode(thread, 'claude-sdk'), 'acceptEdits')
    assert.equal(await manager.archivedConversationPermissionMode(thread, 'codex'), undefined)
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
})
