import { it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { SessionLockManager } from '../src/session-lock.js'
import { SessionMessageHistory } from '../src/session-message-history.js'

// Avoid even the import-time lookup of the Git executable.
mock.module('../src/git.js', { namedExports: { GIT: 'unused' } })
const { SessionManager } = await import('../src/session-manager.js')
const { SchedulerEngine } = await import('../src/scheduler.js')

// Use the real close callbacks and lock, but no provider, storage, Git or timers.
function fixture() {
  const sm = Object.create(SessionManager.prototype)
  EventEmitter.call(sm)
  const session = new EventEmitter()
  const entry = { session, name: 'Example', worktreePath: 'synthetic-folder', worktreeRepoDir: 'synthetic-repo' }
  const removals = []
  const notices = []
  const archived = []
  const outcomes = []
  session.destroy = () => { outcomes.push('ended') }
  Object.assign(sm, {
    _sessions: new Map([['first', entry]]),
    _sessionLastActivityAt: new Map(),
    _locks: new SessionLockManager(),
    _timeoutManager: new EventEmitter(),
    _history: new SessionMessageHistory(),
    _rememberConversationMode() {},
    _rememberGitBoundary() {},
    _schedulePersist() {},
    _queueLiveEntryForArchive: (id, live, reason) => archived.push({ id, reason, history: [...sm._history.getHistory(id)] }),
    _cleanupSessionMaps: id => sm._sessions.delete(id),
    _flushPersistOrWarn() {},
    _markWorktreeRetained: id => outcomes.push(`marked ${id}`),
    _removeWorktree: path => removals.push(path),
    unsavedWorktreeWork: () => ({ has: false, kinds: [], samples: {} }),
  })
  sm._wireIdleTimeout()
  sm.on('session_event', e => { if (e.event === 'message') notices.push(e) })
  sm.on('session_destroyed', ({ sessionId }) => outcomes.push(sessionId))
  return { sm, session, entry, removals, notices, archived, outcomes }
}

for (const reason of ['idle_timeout', 'respawn_exhausted']) {
  it(`${reason} ends the session but never cleans up a worktree changed by teardown`, () => {
    const { sm, session, entry, removals, archived, outcomes, notices } = fixture()
    const alerts = []
    sm.on('session_timeout', data => { alerts.push(data); outcomes.push('timeout') })
    sm.on('session_event', e => { if (e.event === 'message') outcomes.push('notice') })
    sm._wireSessionEvents('first', session)
    session.destroy = () => {
      outcomes.push('ended')
      entry.worktreePath = 'replacement-folder'
      return Promise.resolve()
    }
    if (reason === 'idle_timeout') sm._timeoutManager.emit('timeout', { sessionId: 'first', idleMs: 60000 })
    else session.emit('respawn_exhausted', { reason: 'gave up' })
    assert.deepEqual(outcomes, ['marked first', 'notice', ...(reason === 'idle_timeout' ? ['timeout'] : []), 'ended', 'first'])
    assert.deepEqual(removals, [])
    assert.deepEqual(alerts, reason === 'idle_timeout' ? [{ sessionId: 'first', name: 'Example', idleMs: 60000 }] : [])
    assert.equal(archived.length, 1)
    assert.equal(archived[0].reason, reason)
    assert.deepEqual(notices.map(n => n.sessionId), ['first'])
    assert.match(notices[0].data.content, /synthetic-folder/)
    assert.deepEqual(archived[0].history.map(m => m.content), [notices[0].data.content])
  })

  it(`${reason} keeps the session visible if the marker cannot be confirmed`, () => {
    const { sm, session, entry, outcomes, notices, archived, removals } = fixture()
    sm._wireSessionEvents('first', session)
    sm._markWorktreeRetained = () => { throw new Error('unconfirmed') }
    sm.on('session_timeout', () => outcomes.push('timeout'))
    const end = () => reason === 'idle_timeout'
      ? sm._timeoutManager.emit('timeout', { sessionId: 'first', idleMs: 60000 })
      : session.emit('respawn_exhausted', { reason: 'gave up' })
    end()
    end()
    assert.equal(sm.getSession('first'), entry)
    assert.deepEqual([outcomes, archived, removals], [[], [], []])
    assert.equal(notices.length, 1)
    assert.match(notices[0].data.content, /kept open.*could not confirm/i)
    sm._markWorktreeRetained = () => outcomes.push('marked')
    end()
    assert.deepEqual(outcomes, ['marked', ...(reason === 'idle_timeout' ? ['timeout'] : []), 'ended', 'first'])
    assert.deepEqual(removals, [])
  })
}

it('keeps an isolated worktree even if boundary registration fails and the provider clears isolation', async () => {
  const { sm, session, entry, removals, outcomes } = fixture()
  entry.sandbox = true
  const boundaries = []
  sm._rememberGitBoundary = live => {
    boundaries.push(live.worktreePath)
    throw new Error('synthetic registration failure')
  }
  session.destroy = async () => {
    entry.sandbox = false
    await Promise.resolve()
    outcomes.push('late write')
  }
  sm._timeoutManager.emit('timeout', { sessionId: 'first', idleMs: 60000 })
  await Promise.resolve()
  assert.deepEqual(outcomes, ['marked first', 'first', 'late write'])
  assert.deepEqual(boundaries, ['synthetic-folder'])
  assert.deepEqual(removals, [])
})

it('ends a session without a worktree without a retention notice', () => {
  const { sm, entry, notices, outcomes } = fixture()
  entry.worktreePath = null
  sm._timeoutManager.emit('timeout', { sessionId: 'first', idleMs: 60000 })
  assert.deepEqual(outcomes, ['ended', 'first'])
  assert.deepEqual(notices, [])
})

it('a previous provider exhausting its restarts does not end its replacement', () => {
  const { sm, session, entry, notices, outcomes, removals } = fixture()
  sm._wireSessionEvents('first', session)
  entry.session = new EventEmitter()
  entry.session.destroy = () => outcomes.push('replacement ended')
  session.emit('respawn_exhausted', { reason: 'gave up' })
  assert.equal(sm.getSession('first'), entry)
  assert.deepEqual(outcomes, [])
  assert.deepEqual(removals, [])
  assert.deepEqual(notices, [])
})

function removeTask(sm, entry, beforeRemoval) {
  entry.metadata = { scheduledTaskId: 'daily' }
  let task = { id: 'daily', name: 'Morning' }
  const engine = new SchedulerEngine({
    sessionManager: sm,
    config: { features: { scheduler: true } },
    store: { list: () => task ? [task] : [], get: () => task },
    setTimer: () => 1, clearTimer() {},
  })
  engine.start()
  assert.equal(engine.scheduledSessionIds.get('daily'), 'first')
  beforeRemoval?.()
  task = null
  engine.refresh()
  assert.equal(engine.scheduledSessionIds.size, 0)
}

it('closes an ordinary scheduled session without a worktree or marker', async () => {
  const { sm, entry, outcomes, notices, removals } = fixture()
  entry.worktreePath = null
  removeTask(sm, entry)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(outcomes, ['ended', 'first'])
  assert.deepEqual([notices, removals], [[], []])
})

it('does not close or mark a session the user took over before task deletion', async () => {
  const { sm, entry, outcomes, notices, removals } = fixture()
  removeTask(sm, entry, () => assert.equal(sm.releaseScheduledOwnership('first', 'daily'), true))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sm.getSession('first'), entry)
  assert.deepEqual([outcomes, notices, removals], [[], [], []])
})

it('leaves an already dirty scheduled worktree open without starting a close', () => {
  const { sm, entry, notices, outcomes, removals } = fixture()
  sm.unsavedWorktreeWork = () => ({ has: true, kinds: ['unreachable-commits'], samples: {} })
  removeTask(sm, entry)
  assert.equal(sm.getSession('first'), entry)
  assert.equal(entry.metadata, null)
  assert.equal(notices.length, 1)
  assert.match(notices[0].data.content, /commits no branch/)
  assert.deepEqual(outcomes, [])
  assert.deepEqual(removals, [])
})

it('keeps a scheduled worktree if the manager cannot check under a lock', () => {
  const { sm, entry, notices, outcomes, removals } = fixture()
  sm.destroySessionLocked = undefined
  removeTask(sm, entry)
  assert.equal(sm.getSession('first'), entry)
  assert.equal(entry.metadata, null)
  assert.equal(notices.length, 1)
  assert.deepEqual(outcomes, [])
  assert.deepEqual(removals, [])
})

it('releases the scheduled session and explains an unconfirmed marker without claiming a close', async () => {
  const { sm, entry, outcomes, notices, archived, removals } = fixture()
  sm._markWorktreeRetained = () => {
    outcomes.push(sm._locks.isLocked('first') ? 'locked' : 'unlocked')
    throw new Error('unconfirmed')
  }
  removeTask(sm, entry)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sm.getSession('first'), entry)
  assert.equal(entry.metadata, null)
  assert.deepEqual(outcomes, ['locked'])
  assert.deepEqual([archived, removals], [[], []])
  assert.equal(notices.length, 1)
  assert.match(notices[0].data.content, /kept open.*could not confirm/i)
})

for (const kind of ['modified', 'unreadable', null]) {
  it(`deleting a scheduled task rechecks under the lock (${kind || 'clean'})`, async () => {
    const { sm, entry, session, outcomes, notices, removals } = fixture()
    session.destroy = () => {
      outcomes.push('ended')
      entry.worktreePath = 'changed'
      queueMicrotask(() => outcomes.push('late write'))
    }
    const release = await sm._locks.acquire('first')
    let changed = false
    const checks = []
    sm.unsavedWorktreeWork = () => {
      checks.push([changed, sm._locks.isLocked('first')])
      return { has: changed && Boolean(kind), kinds: changed && kind ? [kind] : [], samples: {} }
    }
    removeTask(sm, entry)
    assert.equal(sm.getSession('first'), null, 'destroy is queued behind the held lock')
    changed = true
    release()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(checks.slice(0, 2), [[false, true], [true, true]], 'the second check precedes lock release')
    if (kind) {
      assert.equal(sm.getSession('first'), entry)
      assert.equal(entry.metadata, null)
      assert.deepEqual(outcomes, [])
      assert.deepEqual(removals, [])
      assert.equal(notices.length, 1)
      assert.match(notices[0].data.content, /Morning.*kept open/)
      assert.match(notices[0].data.content, kind === 'modified' ? /uncommitted changes/ : /could not be read/)
    } else {
      assert.deepEqual(outcomes, ['marked first', 'ended', 'first', 'late write'])
      assert.deepEqual(removals, [])
      assert.deepEqual(notices, [])
    }
  })
}
