import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionGitConfigArgsSync } from '../src/git-hardening.js'
import { CheckpointManager } from '../src/checkpoint-manager.js'
import { GIT, disableRepoAutoGc, rmDirRobust } from './test-helpers.js'

// os.tmpdir() reads TMPDIR on POSIX but TEMP, then TMP, on Windows.
const TEMP_VARS = ['TMPDIR', 'TEMP', 'TMP']
function pointTempDirAt(dir, env = process.env) {
  const saved = {}
  for (const k of TEMP_VARS) {
    saved[k] = env[k]
    env[k] = dir
  }
  return saved
}
function restoreTempDir(saved, env = process.env) {
  for (const k of TEMP_VARS) {
    if (saved[k] === undefined) delete env[k]
    else env[k] = saved[k]
  }
}

describe('pointTempDirAt / restoreTempDir', () => {
  it('sets all three variables and restores each, deleting those that were unset', () => {
    const env = { TMPDIR: '/a', TMP: '/c' } // TEMP unset
    const saved = pointTempDirAt('/p', env)
    assert.deepEqual(env, { TMPDIR: '/p', TEMP: '/p', TMP: '/p' })
    restoreTempDir(saved, env)
    assert.deepEqual(env, { TMPDIR: '/a', TMP: '/c' })
    assert.equal('TEMP' in env, false)
  })
})

// A checkpoint of one directory is built in a private index and captures that
// directory only: another directory's uncommitted work, and the repository's own
// index, are untouched.
describe('git snapshot for a checkpoint', () => {
  let root, repo, mgr, privateTmp, savedTemp
  const git = (...args) => execFileSync(GIT, args, { cwd: repo, stdio: 'pipe' }).toString()
  const put = (rel, text) => {
    const abs = join(repo, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, text)
  }

  before(() => {
    // The snapshot's temporary index is created under os.tmpdir(), which honours
    // TMPDIR. Point it at a directory only this file uses, so the "no temporary
    // index left behind" check cannot see another test file's concurrent
    // snapshot in the shared system temp dir (#9038).
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-snapshot-')))
    privateTmp = join(root, 'tmp')
    mkdirSync(privateTmp, { recursive: true })
    // Allocate the process-lifetime hooks directory before isolating per-snapshot temp files.
    sessionGitConfigArgsSync(root)
    savedTemp = pointTempDirAt(privateTmp)
    repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    git('init', '-b', 'main')
    disableRepoAutoGc(repo)
    git('config', 'user.email', 'test@test.com')
    git('config', 'user.name', 'Test')
    put('mine/a.txt', 'a1\n')
    put('theirs/s.txt', 's1\n')
    git('add', '.')
    git('commit', '-m', 'initial')
    // Uncommitted work in both directories; the sibling's is STAGED.
    put('mine/a.txt', 'a2\n')
    put('mine/new.txt', 'brand new\n')
    put('theirs/s.txt', 'SIBLING-STAGED\n')
    git('add', 'theirs/s.txt')
    put('theirs/untracked.txt', 'SIBLING-UNTRACKED\n')
    mgr = new CheckpointManager({ checkpointsDir: join(root, 'checkpoints') })
  })
  after(() => {
    restoreTempDir(savedTemp)
    rmDirRobust(root)
  })

  const snapshot = (cwd) => mgr._createGitSnapshot(cwd, 'cp-1')

  it('does not read or rewrite the repository index', async () => {
    const before = git('status', '--porcelain=v1')
    const tag = await snapshot(join(repo, 'mine'))
    assert.equal(tag, 'chroxy-checkpoint/cp-1')
    assert.equal(git('status', '--porcelain=v1'), before, 'staged and unstaged state are exactly as they were')
    assert.match(git('diff', '--cached', '--name-only'), /theirs\/s\.txt/, 'the sibling\'s staged change is still staged')
  })

  it('captures the directory\'s own changes, tracked and untracked', () => {
    assert.equal(git('show', 'chroxy-checkpoint/cp-1:mine/a.txt'), 'a2\n')
    assert.equal(git('show', 'chroxy-checkpoint/cp-1:mine/new.txt'), 'brand new\n')
  })

  it('does not capture a sibling directory\'s uncommitted content', () => {
    assert.equal(git('show', 'chroxy-checkpoint/cp-1:theirs/s.txt'), 's1\n', 'the sibling file is at its committed content')
    assert.throws(() => git('show', 'chroxy-checkpoint/cp-1:theirs/untracked.txt'))
  })

  it('leaves no temporary index behind', () => {
    assert.equal(realpathSync.native(tmpdir()), realpathSync.native(privateTmp), 'the snapshot resolves its temp dir to this file\'s private one')
    assert.deepEqual(readdirSync(privateTmp), [])
  })

  it('tags HEAD when nothing under the directory changed, even if a sibling has changes', async () => {
    mkdirSync(join(repo, 'clean'), { recursive: true })
    put('clean/c.txt', 'c1\n')
    git('add', 'clean/c.txt')
    git('commit', '-q', '-m', 'add clean', '--', 'clean/c.txt')
    const t = await mgr._createGitSnapshot(join(repo, 'clean'), 'cp-3')
    assert.equal(t, 'chroxy-checkpoint/cp-3')
    assert.equal(git('rev-parse', 'chroxy-checkpoint/cp-3').trim(), git('rev-parse', 'HEAD').trim())
  })
})
