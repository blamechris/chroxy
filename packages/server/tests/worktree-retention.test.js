import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { basename, join } from 'node:path'
import { it, mock } from 'node:test'
import * as project from '@chroxy/protocol/project'
import * as isolation from '../src/session-isolation.js'
import * as hardening from '../src/git-hardening.js'

// No host filesystem, Git, or actual registration/cleanup.
const inspected = []
const records = new Map()
const markerReads = []
const cleanup = []
mock.module('node:fs', { namedExports: {
  ...fs,
  lstatSync(file) {
    markerReads.push(file)
    if (records.has(file)) return {}
    throw Object.assign(new Error('absent'), { code: 'ENOENT' })
  },
  statSync: () => ({}),
  rmSync: file => cleanup.push(file),
} })
mock.module('../src/session-isolation.js', { namedExports: {
  ...isolation,
  assertHostGitAllowed: path => inspected.push(path),
} })
mock.module('../src/git.js', { namedExports: { GIT: 'unused' } })
mock.module('../src/git-hardening.js', { namedExports: {
  ...hardening,
  execFileWithGitConfigSync: (_, args) => { cleanup.push(args); assert.fail('unexpected Git invocation') },
} })
mock.module('@chroxy/protocol/project', { namedExports: {
  ...project,
  chroxyWorktreeRepoPath: () => 'repo',
} })
mock.module('../src/durable-write.js', { namedExports: {
  writeDurableFile: (path, data) => {
    records.set(path, data)
    return { durable: true }
  },
} })
const { applyPlan, markWorktreeRetained, planRepoGc, sweepOrphanChroxyWorktrees } = await import('../src/worktree-gc.js')
const { SessionManager } = await import('../src/session-manager.js')
const { reapWorktrees } = await import('../src/worktree-reaper.js')

const base = 'worktrees'
const id = 'a'.repeat(32)
const path = join(base, id)

for (const marked of [true, false]) {
  it(`checks the marker and keeps a checkout across late provider writes (marked=${marked})`, async () => {
    records.clear()
    markerReads.length = 0
    const events = []
    const entry = {
      name: 'task', worktreePath: path, worktreeRepoDir: 'repo',
      session: {
        removeAllListeners() {}, on() {},
        destroy() {
          events.push('destroy')
          if (marked) markWorktreeRetained(base, id)
          queueMicrotask(() => events.push('late write'))
        },
      },
    }
    const manager = Object.assign(Object.create(SessionManager.prototype), {
      _sessions: new Map([[id, entry]]),
      _history: { closePendingStreams: () => [] },
      _cleanupSessionMaps() { this._sessions.clear() },
      _lifecycleGitArgs: () => [],
      emit() {}, _flushPersistOrWarn() {},
    })
    assert.equal(manager.destroySession(id, { archive: false }), true)
    await Promise.resolve()
    assert.deepEqual(markerReads, [join(base, '.keep-' + id)])
    assert.deepEqual(events, ['destroy', 'late write'])
    assert.deepEqual(cleanup, [])
  })
}

function sweep({ probe = () => '', markers = [], listFails = false } = {}) {
  const removals = []
  inspected.length = 0
  const report = sweepOrphanChroxyWorktrees({
    worktreeBase: base,
    liveSessionIds: new Set(),
    deps: {
      exists: () => true,
      lstat: () => ({}),
      readdir(dir) {
        if (listFails) throw new Error('listing unavailable')
        if (dir !== base) return ['local file']
        return [{ name: id, isDirectory: () => true }, ...markers.map(name => ({ name, isDirectory: () => false }))]
      },
      git(cwd, args) {
        if (args[0] === 'worktree') removals.push([cwd, ...args])
        return probe(args)
      },
    },
  })
  return { report, removals }
}

it('keeps retained folders before any inspection, independent of history or marker contents', () => {
  markWorktreeRetained(base, id)
  assert.equal(records.size, 1)
  const [file] = records.keys()
  assert.equal(file, join(base, basename(file)))
  const { removals } = sweep({ markers: [basename(file)] })
  assert.deepEqual(inspected, [])
  assert.deepEqual(removals, [])
})

it('rejects unconfirmed retention and skips an unreadable directory listing', () => {
  assert.throws(() => markWorktreeRetained(base, id, () => ({ durable: false })), /unconfirmed/i)
  assert.throws(() => markWorktreeRetained(base, id, () => { throw new Error('write failed') }), /write failed/)
  const { report, removals } = sweep({ listFails: true })
  assert.equal(report.skippedError.length, 1)
  assert.deepEqual(removals, [])
})

for (const [label, probe] of [
  ['ignored file', args => args.includes('--untracked-files=all') ? '!! .local' : ''],
  ['untracked file', args => args.includes('--untracked-files=all') ? '?? scratch' : ''],
  ['hidden tracked file', args => args.includes('-v') ? 'S local\0' : ''],
  ['populated submodule', args => args.includes('-s') ? '160000 abc 0\tsub\0' : ''],
  ['detached commit', args => args[0] === 'rev-list' ? 'abc' : ''],
  ['uncertain reachability', args => {
    if (args[0] === 'rev-list') throw new Error('unknown')
    return ''
  }],
]) {
  it(`skips an unmarked orphan with an apparently clean status but ${label}`, () => {
    const { report, removals } = sweep({ probe })
    assert.deepEqual(removals, [])
    assert.equal(report.skippedDirty[0]?.path, path)
  })
}

it('does not infer writer exit from a clean orphan missing from the live roster', () => {
  const markers = []
  markWorktreeRetained(base, 'b'.repeat(32), file => {
    markers.push(basename(file))
    return { durable: true }
  })
  const { report, removals } = sweep({ markers })
  assert.deepEqual(removals, [])
  assert.deepEqual(report.skippedError, [{ path, error: 'writer-exit-unconfirmed' }])
})

// Exercise the same plan/apply pair as the periodic reaper. Every system
// dependency, including the PID probe and the lock fallback, stays in memory.
function fixture() {
  const state = { lock: 'agent (pid 42)', pidError: 'ESRCH', marker: false, writes: [], probe: () => '' }
  const deps = {
    exists: () => !state.gone,
    readLockReason: () => state.lock,
    readdir: () => ['local'],
    lstat(file) {
      if (file === path && !state.gone) return { isDirectory: () => true }
      if (file === path) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      assert.equal(file, join(base, '.keep-' + id))
      if (state.marker === true) return {}
      throw Object.assign(new Error('marker probe'), { code: state.marker || 'ENOENT' })
    },
    kill(pid, signal) {
      assert.equal(pid, 42)
      assert.equal(signal, 0)
      if (state.pidError) throw Object.assign(new Error('pid probe'), { code: state.pidError })
    },
    git(cwd, args) {
      if (args[0] !== 'worktree') return state.probe(args)
      if (args[1] === 'list') {
        const lock = state.lock ? `locked ${state.lock}\n` : ''
        return `worktree repo\n\nworktree ${path}\nHEAD abc\ndetached\n${lock}`
      }
      state.writes.push(args)
      if (args[1] === 'unlock') state.onUnlock?.()
      return ''
    },
  }
  return { state, plan: () => planRepoGc('repo', deps), apply: plan => applyPlan('repo', plan, deps), deps }
}

for (const [label, change] of [
  ['retention marker', s => { s.marker = true }],
  ['unreadable marker', s => { s.marker = 'EIO' }],
  ['uncertain PID', s => { s.pidError = 'EIO' }],
  ['unreadable status', s => {
    s.probe = args => {
      if (args.includes('--untracked-files=all')) throw new Error('unavailable')
      return ''
    }
  }],
  ['ignored file', s => { s.probe = args => args.includes('--untracked-files=all') ? '!! local' : '' }],
  ['hidden index', s => { s.probe = args => args.includes('-v') ? 'S local\0' : '' }],
  ['populated submodule', s => { s.probe = args => args.includes('-s') ? '160000 abc 0\tsub\0' : '' }],
  ['detached-only commit', s => { s.probe = args => args[0] === 'rev-list' ? 'abc' : '' }],
]) {
  it(`keeps a worktree with ${label} at planning and after a clean plan`, () => {
    const { state, plan, apply } = fixture()
    const earlier = plan()
    assert.equal(earlier.items[0].action, 'remove')
    change(state)
    assert.equal(plan().items[0].action, 'skip')
    assert.equal(apply(earlier)[0].ok, false)
    assert.deepEqual(state.writes, [])
  })
}

for (const reason of ['marker', 'late write', 'detached commit']) {
  it(`restores the original lock on a ${reason} during unlock`, () => {
    const { state, plan, apply } = fixture()
    state.onUnlock = () => {
      if (reason === 'marker') state.marker = true
      if (reason === 'late write') state.probe = args => args.includes('--untracked-files=all') ? '?? late' : ''
      if (reason === 'detached commit') state.probe = args => args[0] === 'rev-list' ? 'abc' : ''
    }
    assert.equal(apply(plan())[0].ok, false)
    assert.deepEqual(state.writes, [
      ['worktree', 'unlock', path],
      ['worktree', 'lock', '--reason', state.lock, path],
    ])
  })
}

it('rejects a replaced lock even with the same PID', () => {
  const { state, plan, apply } = fixture()
  const earlier = plan()
  state.lock = 'another agent (pid 42)'
  assert.equal(apply(earlier)[0].ok, false)
  assert.deepEqual(state.writes, [])
})

it('keeps ignored work that appeared during the final index scan', () => {
  const { state, plan, apply } = fixture()
  let written = false
  state.onUnlock = () => {
    state.probe = args => {
      if (args.includes('-s')) written = true
      return written && args.includes('--untracked-files=all') ? '!! late' : ''
    }
  }
  assert.equal(apply(plan())[0].ok, false)
  assert.equal(written, true)
  assert.deepEqual(state.writes.map(op => op[1]), ['unlock', 'lock'])
})

it('never treats an old timestamp as proof the writer exited', () => {
  const { state, plan, deps } = fixture()
  state.pidError = null
  Object.assign(deps, { maxLockAgeMs: 1, now: () => 100, mtimeMs: () => 0 })
  assert.equal(plan().items[0].action, 'skip')
  assert.deepEqual(state.writes, [])
})

for (const reason of ['marker', 'detached commit']) {
  it(`does not let a different prune item discard a registration protected by a ${reason}`, () => {
    const { state, plan, apply } = fixture()
    state.lock = ''
    state.gone = true
    const earlier = plan()
    assert.equal(earlier.items[0].action, 'prune')
    if (reason === 'marker') state.marker = true
    else state.probe = args => args[0] === 'rev-list' ? 'abc' : ''
    assert.equal(plan().items[0].action, 'skip')
    const results = apply({ items: [{ path: 'other', action: 'prune', locked: false }] })
    assert.equal(results[0].ok, false)
    assert.deepEqual(state.writes, [])
  })
}

function reap(planDeps) {
  return reapWorktrees({ repos: [{ path: 'repo' }], planDeps, yieldFn: async () => {} })
}

it('periodic cleanup re-locks instead of pruning if a marker appears on unlock', async () => {
  const { state, deps } = fixture()
  state.gone = true
  const reason = state.lock
  state.onUnlock = () => { state.lock = ''; state.marker = true }
  const summary = await reap(deps)
  assert.equal(summary.reclaimed, 0)
  assert.equal(summary.failed, 1)
  assert.deepEqual(state.writes, [['worktree', 'unlock', path], ['worktree', 'lock', '--reason', reason, path]])
})

it('periodic cleanup can prune a genuinely missing registration with reachable HEAD', async () => {
  const { state, deps } = fixture()
  state.gone = true
  state.onUnlock = () => { state.lock = '' }
  const git = deps.git
  deps.git = (cwd, args) => {
    if (args[1] === 'list' && state.writes.some(op => op[1] === 'prune')) return 'worktree repo\n'
    return git(cwd, args)
  }
  const summary = await reap(deps)
  assert.equal(summary.reclaimed, 1)
  assert.deepEqual(state.writes, [['worktree', 'unlock', path], ['worktree', 'prune']])
})

it('periodic cleanup only removes a still-clean worktree with a confirmed dead writer, without force', async () => {
  const { state, deps } = fixture()
  const summary = await reap(deps)
  assert.equal(summary.reclaimed, 1)
  assert.deepEqual(state.writes, [['worktree', 'unlock', path], ['worktree', 'remove', path]])
})
