import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { rememberSessionGitBoundary, assertHostGitAllowed, listIsolatedRoots } from '../src/session-isolation.js'
import { scanFolderSettings, trustFolder, isFolderTrusted, invalidateFolderTrustCache } from '../src/folder-trust.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { folderTrustHandlers } from '../src/handlers/folder-trust-handlers.js'

describe('registry failures during session teardown and folder trust', () => {
  let root, cwd, worktreePath, lockPath, savedConfig, messages, listener, managers

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-round9-')))
    savedConfig = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = join(root, 'config')
    cwd = join(root, 'repo')
    worktreePath = join(root, 'worktree')
    lockPath = join(process.env.CHROXY_CONFIG_DIR, 'isolated-git-roots.json.lock')
    mkdirSync(cwd)
    mkdirSync(worktreePath)
    writeFileSync(join(worktreePath, 'keep.txt'), 'session work')
    messages = []
    listener = entry => messages.push(entry)
    addLogListener(listener)
    managers = []
    invalidateFolderTrustCache()
  })

  afterEach(async () => {
    for (const manager of managers) {
      manager.destroyAll()
      await manager.whenArchiveIdle()
    }
    removeLogListener(listener)
    invalidateFolderTrustCache()
    if (savedConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedConfig
    rmSync(root, { recursive: true, force: true })
  })

  function staleLock() {
    mkdirSync(process.env.CHROXY_CONFIG_DIR, { recursive: true })
    const body = JSON.stringify({ pid: 2147483647, timestamp: Date.now() - 60000 })
    writeFileSync(lockPath, body)
    return body
  }

  function isolatedSession(sessionId = 's1') {
    const manager = new SessionManager({ skipPreflight: true, stateFilePath: join(root, 'state.json'), sessionTimeout: '1m' })
    managers.push(manager)
    const session = new EventEmitter()
    session.isRunning = false
    session.destroy = () => {}
    const entry = { session, name: 'Isolated', cwd, worktreePath, worktreeRepoDir: cwd, sandbox: true }
    manager._rememberGitBoundary(entry)
    manager._sessions.set(sessionId, entry)
    return manager
  }

  function trackHostCommands(t) {
    const calls = []
    const real = childProcess.execFileSync
    t.mock.method(childProcess, 'execFileSync', (...args) => {
      // Owner-only ACL stamping on Windows looks up the user SID; it is not a git command.
      if (process.platform === 'win32' && /(?:^|[\\/])(?:whoami|icacls)(?:\.exe)?$/i.test(String(args[0]))) return real(...args)
      calls.push(args)
      throw new Error('Unexpected host command')
    })
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })
    return calls
  }

  function assertKeptAndWarned(body) {
    assert.equal(readFileSync(join(worktreePath, 'keep.txt'), 'utf8'), 'session work')
    assert.equal(readFileSync(lockPath, 'utf8'), body)
    assert.throws(() => assertHostGitAllowed(worktreePath), /unavailable for isolated sessions/)
    assert.ok(messages.some(entry => entry.level === 'warn' && entry.message.includes('lock timed out') && entry.message.includes(lockPath)))
  }

  it('finishes destroy and flushes state while keeping an isolated worktree when its registry is locked', t => {
    const manager = isolatedSession()
    const destroyed = []
    manager.on('session_destroyed', event => destroyed.push(event))
    const commands = trackHostCommands(t)
    const body = staleLock()

    assert.doesNotThrow(() => assert.equal(manager.destroySession('s1', { archive: false }), true))
    assert.deepEqual(destroyed, [{ sessionId: 's1' }])
    assert.equal(manager.getSession('s1'), null)
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).sessions, [])
    assert.deepEqual(commands, [])
    assertKeptAndWarned(body)
  })

  it('finishes an idle timeout from the interval callback when the isolation registry is locked', t => {
    // Automatic close writes a retention marker under the configured worktrees base.
    const sessionId = 'a'.repeat(32)
    mkdirSync(join(process.env.CHROXY_CONFIG_DIR, 'worktrees'), { recursive: true })
    const manager = isolatedSession(sessionId)
    const destroyed = []
    const timedOut = []
    manager.on('session_destroyed', event => destroyed.push(event))
    manager.on('session_timeout', event => timedOut.push(event.sessionId))
    const commands = trackHostCommands(t)
    const body = staleLock()
    t.mock.timers.enable({ apis: ['setInterval'] })
    manager._timeoutManager._lastActivity.set(sessionId, Date.now() - 60000)
    manager._timeoutManager.start()

    assert.doesNotThrow(() => t.mock.timers.tick(15000))
    assert.deepEqual(timedOut, [sessionId])
    assert.deepEqual(destroyed, [{ sessionId }])
    assert.equal(manager.getSession(sessionId), null)
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).sessions, [])
    assert.deepEqual(commands, [])
    assertKeptAndWarned(body)
  })

  it('returns a release warning with the lock path while keeping folder trust saved', async () => {
    mkdirSync(join(cwd, '.claude'))
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }))
    rememberSessionGitBoundary({ cwd, sandbox: true })
    const registered = listIsolatedRoots()
    const body = staleLock()
    const result = await trustFolder(cwd, scanFolderSettings(cwd).digest)

    assert.equal(result.ok, true)
    assert.equal(result.status, 'trusted')
    assert.equal(isFolderTrusted(cwd), true)
    assert.equal(typeof result.warning, 'string')
    assert.ok(result.warning.includes('isolation release failed'))
    assert.ok(result.warning.includes('lock timed out'))
    assert.ok(result.warning.includes(lockPath))
    assert.ok(result.warning.includes('chroxy isolation'))
    assert.ok(result.warning.includes('CLI process'))
    assert.equal(readFileSync(lockPath, 'utf8'), body)
    assert.deepEqual(listIsolatedRoots(), registered)
    assert.throws(() => assertHostGitAllowed(cwd), /unavailable for isolated sessions/)
  })

  it('includes the release warning in the successful folder trust reply', async () => {
    rememberSessionGitBoundary({ cwd, sandbox: true })
    staleLock()
    const replies = []
    const ctx = {
      sessions: { sessionManager: { getSession: () => ({ cwd }), listSessions: () => [] } },
      transport: { send: (_ws, message) => replies.push(message) },
    }
    await folderTrustHandlers.trust_folder({}, { id: 'c1', isPrimaryToken: true }, {
      sessionId: 's1', requestId: 'r1', digest: scanFolderSettings(cwd).digest,
    }, ctx)

    assert.equal(replies.length, 1)
    const [reply] = replies
    assert.equal(reply.type, 'folder_trust_result')
    assert.equal(reply.sessionId, 's1')
    assert.equal(reply.requestId, 'r1')
    assert.equal(reply.ok, true)
    assert.equal(reply.status, 'trusted')
    assert.equal(typeof reply.warning, 'string')
    assert.ok(reply.warning.includes('isolation release failed'))
    assert.ok(reply.warning.includes(lockPath))
  })
})
