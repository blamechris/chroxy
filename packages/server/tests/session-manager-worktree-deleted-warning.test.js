/**
 * #8857 — a live session whose chroxy-created worktree directory was deleted says so
 * on the next turn edge, once per deletion, and only for a loss chroxy did not cause.
 *
 * Real temp git repos and a stub provider: nothing under the real ~/.chroxy is touched.
 */
import { describe, it, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'
import { EventEmitter } from 'events'
import { SessionManager } from '../src/session-manager.js'
import { GIT } from '../src/git.js'
import { disableRepoAutoGc, rmDirRobust } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

before(async () => {
  const { registerProvider } = await import('../src/providers.js')
  class StubSession extends EventEmitter {
    constructor({ cwd, model, permissionMode }) {
      super()
      this.cwd = cwd
      this.model = model || 'stub'
      this.permissionMode = permissionMode || 'approve'
      this.isRunning = false
      this.resumeSessionId = null
    }
    static get capabilities() {
      return {
        permissions: false, inProcessPermissions: false, modelSwitch: false,
        permissionModeSwitch: false, planMode: false, resume: false, terminal: false, thinkingLevel: false,
      }
    }
    start() {}
    destroy() {}
    sendMessage() {}
    interrupt() {}
    setModel(m) { this.model = m }
    setPermissionMode(m) { this.permissionMode = m }
  }
  declareUnknownCustomization(StubSession)
  registerProvider('stub-worktree-gone', StubSession)
})

function makeGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'chroxy-wt-gone-'))
  execFileSync(GIT, ['init', '--initial-branch=main', dir], { stdio: 'pipe' })
  disableRepoAutoGc(dir)
  execFileSync(GIT, ['-C', dir, 'config', 'user.email', 'test@chroxy.test'], { stdio: 'pipe' })
  execFileSync(GIT, ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'pipe' })
  execFileSync(GIT, ['-C', dir, 'commit', '--allow-empty', '-m', 'init'], { stdio: 'pipe' })
  return dir
}

describe('deleted session worktree warning (#8857)', () => {
  let repo
  let mgr
  let warnings
  let pending

  beforeEach(() => {
    repo = makeGitRepo()
    mgr = new SessionManager({
      skipPreflight: true,
      maxSessions: 5,
      stateFilePath: join(repo, 'session-state.json'),
      providerType: 'stub-worktree-gone',
      defaultCwd: repo,
      sweepOrphanWorktrees: false,
    })
    mgr._worktreeBase = join(repo, 'worktrees')
    warnings = []
    pending = []
    mgr.on('session_event', ({ sessionId, event, data }) => {
      if (event === 'message' && data?.type === 'system' && /worktree directory no longer exists/.test(data.content)) {
        warnings.push({ sessionId, content: data.content })
      }
    })
    // Track every existence check so a test can wait for exactly the checks it caused.
    const real = mgr._worktreeDirExists.bind(mgr)
    mgr._worktreeDirExists = (dir) => {
      const p = real(dir)
      pending.push(p.catch(() => {}))
      return p
    }
  })

  afterEach(() => {
    try { mgr.destroyAll() } catch { /* ignore */ }
    rmDirRobust(repo)
  })

  /** One turn edge, then wait for the check it started to finish. */
  async function turnEdge(sessionId, active = true) {
    mgr.getSession(sessionId).session.emit('turn_state', { active })
    await Promise.all(pending.splice(0))
    await new Promise((r) => setImmediate(r))
  }

  function deleteDir(dir) {
    rmSync(dir, { recursive: true, force: true })
  }

  it('warns once, naming the path, when the directory is gone at the next turn start', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const dir = mgr.getSession(id).worktreePath
    await turnEdge(id)
    assert.equal(warnings.length, 0, 'no warning while the directory exists')

    deleteDir(dir)
    await turnEdge(id)
    assert.equal(warnings.length, 1, 'one warning')
    assert.equal(warnings[0].sessionId, id)
    assert.ok(warnings[0].content.includes(dir), 'names the missing path')
    assert.ok(/next restore will recreate a fresh checkout/.test(warnings[0].content), 'says what a restore does')
    assert.ok(/uncommitted work/.test(warnings[0].content), 'says uncommitted work is lost')
  })

  it('also warns at the end of a turn', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    deleteDir(mgr.getSession(id).worktreePath)
    await turnEdge(id, false)
    assert.equal(warnings.length, 1)
  })

  it('does not warn again on later turns while the directory stays missing', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    deleteDir(mgr.getSession(id).worktreePath)
    await turnEdge(id)
    await turnEdge(id, false)
    await turnEdge(id)
    assert.equal(warnings.length, 1)
  })

  it('warns again when the directory comes back and is deleted again', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const dir = mgr.getSession(id).worktreePath
    deleteDir(dir)
    await turnEdge(id)
    assert.equal(warnings.length, 1)

    mkdirSync(dir, { recursive: true })
    await turnEdge(id)
    assert.equal(warnings.length, 1, 'no warning while it is back')

    deleteDir(dir)
    await turnEdge(id)
    assert.equal(warnings.length, 2, 'a second deletion warns again')
  })

  it('never warns for a session that is not in a worktree', async () => {
    const id = mgr.createSession({ cwd: repo })
    assert.equal(mgr.getSession(id).worktreePath, null)
    await turnEdge(id)
    await turnEdge(id, false)
    assert.equal(warnings.length, 0)
    assert.equal(pending.length, 0)
  })

  it('never warns for a chroxy-initiated destroy of a worktree session', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const entry = mgr.getSession(id)
    const dir = entry.worktreePath
    // A turn edge fires, the check is in flight, then chroxy destroys the session
    // (which removes the worktree) before the check resolves.
    // The check is held open and answers "missing", as it would after the removal.
    let release
    const gate = new Promise((r) => { release = r })
    mgr._worktreeDirExists = (d) => {
      const p = gate.then(() => false)
      pending.push(p)
      return p
    }
    entry.session.emit('turn_state', { active: false })
    mgr.destroySession(id)
    assert.ok(!existsSync(dir), 'chroxy removed the worktree')
    release()
    await Promise.all(pending.splice(0))
    await new Promise((r) => setImmediate(r))
    assert.equal(warnings.length, 0, 'a destroy in flight is not a loss')

    // And a late edge after the destroy does nothing either.
    entry.session.emit('turn_state', { active: true })
    await Promise.all(pending.splice(0))
    assert.equal(warnings.length, 0)
    assert.ok(dir)
  })

  it('a failure of the check other than "does not exist" is not a deletion and the turn still runs', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    mgr._worktreeDirExists = async () => {
      const err = new Error('EACCES: permission denied')
      err.code = 'EACCES'
      throw err
    }
    let threw = null
    try {
      mgr.getSession(id).session.emit('turn_state', { active: true })
    } catch (err) {
      threw = err
    }
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.equal(threw, null, 'the turn edge does not throw')
    assert.equal(warnings.length, 0)
  })
})
