import { it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { SessionManager } from '../src/session-manager.js'

const id = 'a'.repeat(32)
const folder = `synthetic-base/${id}`

// Exercise createSession and its actual start settlement and teardown. The
// plan, provider, file operations, persistence and restore queue are inert.
function fixture({ asyncStart, worktree = true, restore = false }) {
  const sm = Object.create(SessionManager.prototype)
  EventEmitter.call(sm)
  const events = []
  const removals = []
  const failure = Object.assign(new Error('synthetic startup failure'), { code: 'START_FAILED' })
  class Provider extends EventEmitter {
    static startDeadlineMs = null
    static resolveAuth() { return null }
    start() {
      events.push('early write')
      if (asyncStart) return Promise.reject(failure)
      throw failure
    }
    async destroy() {
      events.push('teardown')
      if (worktree) sm._sessions.get(id).worktreePath = 'replacement'
      await Promise.resolve()
      events.push('late write')
    }
  }
  Object.assign(sm, {
    _sessions: new Map(),
    _resolveCreateSessionPlan: () => ({
      sessionId: id, sessionName: 'Example', resolvedProvider: 'synthetic', ProviderClass: Provider,
      resolvedCwd: worktree ? folder : 'synthetic-repo',
      worktreePath: worktree ? folder : null, worktreeRepoDir: worktree ? 'synthetic-repo' : null,
    }),
    _timeoutManager: { touchActivity() {} },
    _history: { closePendingStreams: () => [] },
    _rememberGitBoundary() {},
    _wireSessionEvents() {},
    _cleanupSessionMaps: key => sm._sessions.delete(key),
    _flushPersistOrWarn() {},
    _flushPersist() {},
    _removeWorktreeFiles: (path, repo, key, force) => removals.push({ path, force }),
    _serializeSessionEntry: (key, entry) => ({ worktreePath: entry.worktreePath }),
    _registerFailedRestore: saved => events.push(saved.worktreePath),
    _emitFailedRestore: () => events.push('parked'),
    _queueLiveEntryForArchive: () => events.push('archived'),
  })
  sm.on('session_created', () => events.push('created'))
  sm.on('session_create_failed', event => events.push(event.errorMessage))
  sm.on('session_destroyed', () => events.push('destroyed'))
  const create = () => sm.createSession({
    worktree: worktree && !restore, isRestore: restore, restoreWorktreePath: restore ? folder : undefined,
  })
  return { sm, create, failure, events, removals }
}

for (const asyncStart of [false, true]) {
  const kind = asyncStart ? 'rejected' : 'throwing'
  it(`keeps the worktree on a ${kind} fresh start and identifies the folder without its host path`, async () => {
    const { sm, create, failure, events, removals } = fixture({ asyncStart })
    let message
    if (asyncStart) {
      const result = await sm.getSession(create())._startSettled
      assert.deepEqual(result, { ok: false, error: failure })
      message = events[2]
      assert.deepEqual(events, ['early write', 'created', message, 'teardown', 'destroyed', 'late write'])
    } else {
      assert.throws(create, err => {
        assert.equal(err.code, failure.code)
        assert.equal(err.cause, failure)
        message = err.message
        return true
      })
      await Promise.resolve()
      assert.deepEqual(events, ['early write', 'teardown', 'late write'])
    }
    assert.equal(sm.getSession(id), null)
    assert.deepEqual(removals, [])
    assert.match(message, /synthetic startup failure/)
    assert.match(message, /worktree/i)
    assert.ok(message.includes(id))
    assert.doesNotMatch(message, /synthetic-base|replacement/)
  })

  it(`preserves the existing ${kind} start failure without a worktree`, async () => {
    const { sm, create, failure, events, removals } = fixture({ asyncStart, worktree: false })
    if (asyncStart) {
      await sm.getSession(create())._startSettled
      assert.deepEqual(events, ['early write', 'created', failure.message, 'teardown', 'destroyed', 'late write'])
    } else {
      assert.throws(create, err => err === failure)
    }
    assert.equal(sm.getSession(id), null)
    assert.deepEqual(removals, [])
  })

  it(`keeps the existing restore binding on a ${kind} start`, async () => {
    const { sm, create, failure, events, removals } = fixture({ asyncStart, restore: true })
    if (asyncStart) {
      await sm.getSession(create())._startSettled
      assert.deepEqual(events, ['early write', 'created', 'teardown', folder, 'parked', 'late write'])
    } else {
      assert.throws(create, err => err === failure)
    }
    assert.equal(sm.getSession(id), null)
    assert.deepEqual(removals, [])
  })
}

it('protects the failing entry during notification without closing a replacement under the same id', async () => {
  const { sm, create, removals } = fixture({ asyncStart: true })
  const replacement = { worktreePath: 'new-folder' }
  sm.once('session_create_failed', () => {
    sm.destroySession(id, { archive: false })
    sm._sessions.set(id, replacement)
  })
  const result = await sm.getSession(create())._startSettled
  assert.equal(result.ok, false)
  assert.equal(sm.getSession(id), replacement)
  assert.deepEqual(removals, [])
})
