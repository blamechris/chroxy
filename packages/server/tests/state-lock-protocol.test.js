import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { checkRollbackTarget } from '../src/state-lock-protocol.js'
import { Supervisor } from '../src/supervisor.js'

describe('rollback protocol floor', () => {
  let dir, cwd, supervisor, legacy, locked, changed
  const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  function commit(message) {
    git(['add', '--', 'packages/server/state-lock-protocol'])
    git(['commit', '-qm', message])
    return git(['rev-parse', 'HEAD'])
  }
  beforeEach(() => {
    cwd = process.cwd()
    dir = mkdtempSync(join(tmpdir(), 'chroxy-floor-'))
    process.chdir(dir)
    git(['init', '-q', '-b', 'main'])
    git(['config', 'user.name', 'test'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'gc.auto', '0'])
    git(['commit', '--allow-empty', '-qm', 'legacy'])
    legacy = git(['rev-parse', 'HEAD'])
    git(['tag', 'known-good-legacy'])
    mkdirSync('packages/server', { recursive: true })
    writeFileSync('packages/server/state-lock-protocol', '1\n')
    locked = commit('protocol one')
    git(['tag', 'known-good-locked'])
    writeFileSync('packages/server/state-lock-protocol', '2\n')
    changed = commit('protocol two')
    git(['checkout', '-q', locked])
    supervisor = new Supervisor({ apiToken: 'test-token', knownGoodFile: join(dir, 'known-good-ref') })
    supervisor._preflight = async () => ({ ok: true })
    supervisor._log = { error() {}, info() {} }
  })
  afterEach(() => {
    clearTimeout(supervisor?._deployAttempt?.stableTimer)
    process.chdir(cwd)
    rmSync(dir, { recursive: true, force: true })
  })
  it('allows legacy sources, and requires equal protocol values otherwise', () => {
    assert.deepEqual(checkRollbackTarget({ fromSha: legacy, toSha: locked, git }), { ok: true })
    assert.deepEqual(checkRollbackTarget({ fromSha: locked, toSha: locked, git }), { ok: true })
    for (const toSha of [legacy, changed]) {
      assert.deepEqual(checkRollbackTarget({ fromSha: locked, toSha, git }), { ok: false, reason: 'target-predates-lock' })
    }
  })
  it('finds the protocol file from a subfolder of the repository', () => {
    process.chdir('packages')
    assert.deepEqual(checkRollbackTarget({ fromSha: locked, toSha: legacy, git }), { ok: false, reason: 'target-predates-lock' })
  })
  it('refuses any failed git read, including ls-tree and show', () => {
    for (const command of ['ls-tree', 'show']) {
      assert.deepEqual(checkRollbackTarget({ fromSha: locked, toSha: legacy, git: (args) => {
        if (args[0] === command) throw new Error('cannot read')
        return git(args)
      } }), { ok: false, reason: 'cannot-tell' })
    }
  })
  it('real rollback refuses a tagged target below the floor without moving HEAD', () => {
    writeFileSync(supervisor._knownGoodFile, legacy)
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.equal(git(['rev-parse', 'HEAD']), locked)
  })
  it('real rollback permits a tagged target with the same protocol', () => {
    git(['commit', '--allow-empty', '-qm', 'later, same protocol'])
    writeFileSync(supervisor._knownGoodFile, locked)
    assert.equal(supervisor._rollbackToKnownGood(), true)
    assert.equal(git(['rev-parse', 'HEAD']), locked)
  })
  it('remembers the startup protocol after HEAD moves back', () => {
    git(['checkout', '-q', legacy])
    writeFileSync(supervisor._knownGoodFile, legacy)
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.equal(git(['rev-parse', 'HEAD']), legacy)
  })
  it('remembers the commit actually forked when HEAD changes after construction', () => {
    git(['checkout', '-q', legacy])
    supervisor = new Supervisor({ apiToken: 'test-token', knownGoodFile: join(dir, 'known-good-ref') })
    supervisor._fork = () => new EventEmitter()
    git(['checkout', '-q', locked])
    supervisor.startChild()
    git(['checkout', '-q', legacy])
    writeFileSync(supervisor._knownGoodFile, legacy)
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.equal(git(['rev-parse', 'HEAD']), legacy)
  })
  it('remembers every accepted deploy even after a later legacy deploy', async () => {
    git(['checkout', '-q', legacy])
    supervisor = new Supervisor({ apiToken: 'test-token', knownGoodFile: join(dir, 'known-good-ref') })
    supervisor._preflight = async () => ({ ok: true })
    const child = new EventEmitter()
    child.send = () => {}
    supervisor._child = child
    git(['checkout', '-q', locked])
    await supervisor.restartChild()
    child.emit('exit', 0)
    supervisor._draining = false
    git(['checkout', '-q', legacy])
    await supervisor.restartChild()
    child.emit('exit', 0)
    writeFileSync(supervisor._knownGoodFile, legacy)
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.equal(git(['rev-parse', 'HEAD']), legacy)
  })
  it('real rollback refuses when an earlier commit can no longer be read', () => {
    supervisor._rollbackHeads = new Set(['deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'])
    writeFileSync(supervisor._knownGoodFile, locked)
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.equal(git(['rev-parse', 'HEAD']), locked)
  })
  it('an unreadable startup HEAD blocks rollback before its ready retry', () => {
    const empty = join(dir, 'outside-repo')
    mkdirSync(empty)
    const oldGitDir = process.env.GIT_DIR
    process.env.GIT_DIR = join(empty, 'missing-git-dir')
    try {
      supervisor = new Supervisor({ apiToken: 'test-token', knownGoodFile: join(dir, 'known-good-ref') })
    } finally {
      if (oldGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = oldGitDir
    }
    writeFileSync(supervisor._knownGoodFile, locked)
    assert.equal(supervisor._rollbackToKnownGood(), false)
    assert.equal(git(['rev-parse', 'HEAD']), locked)
  })
})
