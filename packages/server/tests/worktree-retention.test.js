import assert from 'node:assert/strict'
import { basename, join } from 'node:path'
import { it, mock } from 'node:test'

// No host filesystem, Git, or actual registration/cleanup.
const inspected = []
const records = new Map()
mock.module('../src/session-isolation.js', { namedExports: {
  assertHostGitAllowed: path => inspected.push(path),
} })
mock.module('../src/git.js', { namedExports: { GIT: 'unused' } })
mock.module('../src/git-hardening.js', { namedExports: {
  execFileWithGitConfigSync: () => assert.fail('unexpected Git invocation'),
} })
mock.module('@chroxy/protocol/project', { namedExports: {
  chroxyWorktreeRepoPath: () => 'repo',
} })
mock.module('../src/durable-write.js', { namedExports: {
  writeDurableFile: (path, data) => {
    records.set(path, data)
    return { durable: true }
  },
} })
const { markWorktreeRetained, sweepOrphanChroxyWorktrees } = await import('../src/worktree-gc.js')

const base = 'worktrees'
const id = 'a'.repeat(32)
const path = join(base, id)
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

it('still removes a verified clean orphan without force when only another folder is marked', () => {
  const markers = []
  markWorktreeRetained(base, 'b'.repeat(32), file => {
    markers.push(basename(file))
    return { durable: true }
  })
  const { report, removals } = sweep({ markers })
  assert.deepEqual(removals, [['repo', 'worktree', 'remove', path]])
  assert.deepEqual(report.removed, [path])
})
