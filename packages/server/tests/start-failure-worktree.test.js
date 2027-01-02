import { it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { basename } from 'node:path'

mock.module('../src/git.js', { namedExports: { GIT: 'unused' } })
const { SessionManager } = await import('../src/session-manager.js')
const { markWorktreeRetained } = await import('../src/worktree-gc.js')

const id = 'a'.repeat(32)
const folder = `synthetic-base/${id}`

// Exercise createSession and its actual start settlement and teardown. The
// plan, provider, file operations, persistence and restore queue are inert.
function fixture({ asyncStart, worktree = true, restore = false, durable = true, succeeds = false }) {
  const sm = Object.create(SessionManager.prototype)
  EventEmitter.call(sm)
  const events = []
  const removals = []
  const failure = Object.assign(new Error('synthetic startup failure'), { code: 'PROVIDER_FAILED' })
  class Provider extends EventEmitter {
    static startDeadlineMs = null
    static resolveAuth() { return null }
    start() {
      events.push('early write')
      if (succeeds) return asyncStart ? Promise.resolve() : undefined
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
    _assertWorktreeNotReclaiming() {},
    _refreshLiveModelsAfterStart() {},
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
    _markWorktreeRetained: key => markWorktreeRetained('synthetic-base', key, path => {
      events.push(basename(path))
      return { durable }
    }),
    _removeWorktree: path => removals.push(path),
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
      assert.equal(result.ok, false)
      assert.equal(result.error, failure)
      message = events[3]
      assert.deepEqual(events, ['early write', 'created', `.keep-${id}`, message, 'teardown', 'destroyed', 'late write'])
    } else {
      assert.throws(create, err => {
        assert.equal(err, failure)
        assert.equal(err.code, 'PROVIDER_FAILED')
        message = err.message
        return true
      })
      await Promise.resolve()
      assert.deepEqual(events, ['early write', `.keep-${id}`, 'teardown', 'late write'])
    }
    assert.equal(sm.getSession(id), null)
    assert.deepEqual(removals, [])
    assert.match(message, /synthetic startup failure/)
    assert.match(message, /worktree/i)
    assert.ok(message.includes(id))
    assert.doesNotMatch(message, /synthetic-base|replacement/)
  })

  it(`reports unconfirmed retention on a ${kind} start without attempting removal`, async () => {
    const { sm, create, failure, events, removals } = fixture({ asyncStart, durable: false })
    let message
    if (asyncStart) {
      let report
      sm.once('session_create_failed', event => { report = event })
      const result = await sm.getSession(create())._startSettled
      assert.equal(result.error, failure)
      assert.equal(report.errorCode, 'PROVIDER_FAILED')
      message = report.errorMessage
      assert.deepEqual(events, ['early write', 'created', `.keep-${id}`, message, 'teardown', 'destroyed', 'late write'])
    } else {
      Object.freeze(failure)
      assert.throws(create, err => {
        assert.equal(err.cause, failure)
        assert.equal(err.code, 'PROVIDER_FAILED')
        message = err.message
        return true
      })
      await Promise.resolve()
      assert.deepEqual(events, ['early write', `.keep-${id}`, 'teardown', 'late write'])
    }
    assert.match(message, /synthetic startup failure/)
    assert.match(message, /could not confirm.*retention/i)
    assert.ok(message.includes(id))
    assert.doesNotMatch(message, /synthetic-base|replacement/)
    assert.equal(sm.getSession(id), null)
    assert.deepEqual(removals, [])
  })

  it(`does not require a marker for a successful ${asyncStart ? 'async' : 'sync'} start`, async () => {
    const { sm, create, events, removals } = fixture({ asyncStart, succeeds: true, durable: false })
    const live = sm.getSession(create())
    assert.ok(live)
    if (asyncStart) assert.deepEqual(await live._startSettled, { ok: true })
    assert.deepEqual(events, ['early write', 'created'])
    assert.deepEqual(removals, [])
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
  const { sm, create, events, removals } = fixture({ asyncStart: true })
  const replacement = { worktreePath: 'new-folder' }
  sm.once('session_create_failed', () => {
    sm.destroySession(id, { archive: false })
    sm._sessions.set(id, replacement)
  })
  const result = await sm.getSession(create())._startSettled
  assert.equal(result.ok, false)
  assert.equal(sm.getSession(id), replacement)
  assert.deepEqual(events, ['early write', 'created', `.keep-${id}`, events[3], 'teardown', 'destroyed', 'late write'])
  assert.deepEqual(removals, [])
})

it('finishes the failed worktree start even if a failure listener throws after an unconfirmed marker', async () => {
  const { sm, create, failure, events, removals } = fixture({ asyncStart: true, durable: false })
  sm.once('session_create_failed', () => {
    events.push('listener')
    throw new Error('synthetic listener error')
  })
  const result = await sm.getSession(create())._startSettled
  assert.equal(result.error, failure)
  assert.equal(sm.getSession(id), null)
  assert.match(events[3], /could not confirm.*retention/i)
  assert.deepEqual(events, ['early write', 'created', `.keep-${id}`, events[3], 'listener', 'teardown', 'destroyed', 'late write'])
  assert.deepEqual(removals, [])
})

it('records the isolated boundary before a throwing marker write and keeps the original failure', async () => {
  const { sm, create, failure, events, removals } = fixture({ asyncStart: true })
  const live = sm.getSession(create())
  live.sandbox = true
  sm._rememberGitBoundary = entry => events.push(`boundary ${entry.worktreePath}`)
  sm._markWorktreeRetained = () => {
    events.push('marker attempted')
    throw new Error('synthetic-base/marker unavailable')
  }
  const result = await live._startSettled
  assert.equal(result.error, failure)
  const message = events[4]
  assert.deepEqual(events, ['early write', 'created', `boundary ${folder}`, 'marker attempted', message, 'teardown', 'destroyed', 'late write'])
  assert.match(message, /could not confirm.*retention/i)
  assert.doesNotMatch(message, /synthetic-base|replacement/)
  assert.deepEqual(removals, [])
})

it('leaves the existing non-worktree failure path alone when its listener throws (#8876)', async () => {
  const { sm, create, failure, events, removals } = fixture({ asyncStart: true, worktree: false })
  sm.once('session_create_failed', () => { throw new Error('synthetic listener error') })
  const live = sm.getSession(create())
  assert.equal((await live._startSettled).error, failure)
  assert.equal(sm.getSession(id), live)
  assert.deepEqual(events, ['early write', 'created', failure.message])
  assert.deepEqual(removals, [])
})
