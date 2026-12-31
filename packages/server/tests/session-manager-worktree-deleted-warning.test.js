/**
 * #8857 — a live session whose chroxy-created worktree directory was deleted says so
 * on the next turn edge, once per deletion, and only for a loss chroxy did not cause.
 *
 * Real temp git repos and a stub provider: nothing under the real ~/.chroxy is touched.
 */
import { describe, it, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'
import { EventEmitter } from 'events'
import { SessionManager } from '../src/session-manager.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { GIT } from '../src/git.js'
import { disableRepoAutoGc, rmDirRobust } from './test-helpers.js'
import { buildMessageWire } from '../src/message-wire.js'
import { sendHistoryEntry } from '../src/ws-history.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

let restoreFailure = null

before(async () => {
  const { registerProvider } = await import('../src/providers.js')
  class StubSession extends EventEmitter {
    constructor({ cwd, model, permissionMode }) {
      super()
      if (restoreFailure === 'constructor') throw new Error('simulated constructor failure')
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
    start() {
      if (restoreFailure === 'sync start') throw new Error('simulated sync start failure')
      if (restoreFailure === 'async start') return Promise.reject(new Error('simulated async start failure'))
    }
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
  let checkCalls
  let messageEvents

  beforeEach(() => {
    restoreFailure = null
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
    checkCalls = 0
    messageEvents = []
    mgr.on('session_event', ({ sessionId, event, data }) => {
      if (event === 'message') messageEvents.push(sessionId)
      if (event === 'message' && data?.type === 'system' && data.subtype === 'missing_workspace') {
        warnings.push({ sessionId, content: data.content })
      }
    })
    // Track every existence check so a test can wait for exactly the checks it caused.
    const real = mgr._worktreeDirExists.bind(mgr)
    mgr._worktreeDirExists = (dir) => {
      checkCalls++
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

  it('#9791 carries the missing-workspace marker live and to a reconnecting client', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    mgr._worktreeDirExists = async () => false
    let live
    mgr.on('session_event', ({ event, data }) => {
      if (event === 'message') live = buildMessageWire(data)
    })
    await turnEdge(id)
    const entry = mgr.getHistory(id).at(-1)
    const frames = []
    sendHistoryEntry((_ws, frame) => frames.push(frame), null, id, entry, { clientCapabilities: new Set() })
    assert.equal(frames[0].subtype, 'missing_workspace', 'reconnect must preserve the warning marker')
    assert.equal(live.subtype, 'missing_workspace', 'live frame must carry the same marker')
    assert.equal(frames[0].messageType, 'system', 'older clients can still show a system message')
  })

  it('#9791 records a marked notice for each disappearance, not for each turn', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const outcomes = [false, false, true, false, false]
    mgr._worktreeDirExists = async () => outcomes.shift()
    for (let i = 0; i < 5; i++) await turnEdge(id)
    const notices = mgr.getHistory(id).filter((m) => m.subtype === 'missing_workspace')
    assert.equal(notices.length, 2, 'two disappearances produce two marked notices')
    assert.ok(notices.every((m) => m.content === "This session's workspace is missing. Changes saved only there may be lost. Check your commits and backups before continuing."))
  })

  it('#9791 restore records a notice before the next turn, once across restarts', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const dir = mgr.getSession(id).worktreePath
    mgr.serializeState()
    mgr.destroyAll()
    deleteDir(dir)
    const restore = () => {
      mgr = new SessionManager({ skipPreflight: true, maxSessions: 5,
        stateFilePath: join(repo, 'session-state.json'), providerType: 'stub-worktree-gone',
        defaultCwd: repo, sweepOrphanWorktrees: false })
      mgr._worktreeBase = join(repo, 'worktrees')
      mgr.restoreState()
    }
    restore()
    assert.ok(existsSync(join(dir, '.git')), 'restore recreated the checkout')
    assert.equal(mgr.getHistory(id).filter((m) => m.subtype === 'missing_workspace').length, 1,
      'must warn without waiting for a turn')
    mgr.serializeState()
    mgr.destroyAll()
    restore()
    assert.equal(mgr.getHistory(id).filter((m) => m.subtype === 'missing_workspace').length, 1,
      'another restart with the checkout present adds nothing')
  })

  for (const failure of ['constructor', 'sync start', 'async start']) {
    for (const restart of [false, true]) {
      for (const liveNotice of [false, true]) {
        it(`#9791 retryFailedRestore keeps one notice after ${failure}${restart ? ' and restart' : ''}${liveNotice ? ' with a prior live notice' : ''}`, async () => {
          const id = mgr.createSession({ cwd: repo, worktree: true })
          const dir = mgr.getSession(id).worktreePath
          if (liveNotice) {
            deleteDir(dir)
            await turnEdge(id)
          }
          mgr.destroyAll()
          if (!liveNotice) deleteDir(dir)

          let delivered = 0
          const restore = async () => {
            mgr = new SessionManager({ skipPreflight: true, maxSessions: 5,
              stateFilePath: join(repo, 'session-state.json'), providerType: 'stub-worktree-gone',
              defaultCwd: repo, sweepOrphanWorktrees: false })
            mgr._worktreeBase = join(repo, 'worktrees')
            mgr.on('session_event', ({ event, data }) => {
              if (event === 'message' && data?.subtype === 'missing_workspace') delivered++
            })
            mgr.restoreState()
            await mgr.getSession(id)?._startSettled
          }
          const notices = (history) => history.filter((m) => m.subtype === 'missing_workspace')
          const checkParked = () => {
            assert.equal(mgr.getSession(id), null, 'failed provider is not live')
            const parked = mgr._failedRestores.get(id).saved
            const alreadyRecorded = liveNotice || failure === 'async start'
            assert.equal(notices(parked.history || []).length, alreadyRecorded ? 1 : 0,
              'async failure preserves the recorded history; sync failure preserves the original')
            mgr.serializeState()
          }

          restoreFailure = failure
          await restore()
          assert.ok(existsSync(join(dir, '.git')), 'failed restore left the recreated checkout')
          checkParked()
          if (restart) {
            mgr.destroyAll()
            await restore()
            checkParked()
          }
          assert.equal((await mgr.retryFailedRestore(id)).ok, false, 'another failed retry remains parked')
          checkParked()
          restoreFailure = null
          assert.equal((await mgr.retryFailedRestore(id)).ok, true)
          assert.equal(notices(mgr.getHistory(id)).length, 1, 'successful retry retains exactly one notice')
          assert.equal(delivered, liveNotice ? 0 : 1, 'the notice is delivered live exactly once unless already shown')
          assert.equal(mgr._failedRestores.has(id), false)
          const saved = mgr.serializeState().sessions.find((s) => s.id === id)
          assert.equal(saved.worktreeLossNoticeOwed, undefined, 'recording clears the notice debt')
          mgr.destroyAll()
          await restore()
          assert.equal(notices(mgr.getHistory(id)).length, 1, 'successful restore after restart adds no duplicate')
        })
      }
    }
  }

  for (const liveNotice of [false, true]) {
    it(`#10313 keeps one notice when follow-up reconciliation throws${liveNotice ? ' with a prior live notice' : ''}`, async () => {
      const id = mgr.createSession({ cwd: repo, worktree: true })
      const dir = mgr.getSession(id).worktreePath
      const notices = (history) => history.filter((m) => m.subtype === 'missing_workspace')
      const followUp = { id: 'unsent-10313', text: 'still waiting to be sent' }
      mgr.recordUserInput(id, followUp.text, followUp.id)
      mgr.getSession(id).session.getQueuedFollowUps = () => [followUp]
      if (liveNotice) {
        deleteDir(dir)
        await turnEdge(id)
      }
      const liveNoticeId = notices(mgr.getHistory(id))[0]?.messageId
      mgr.destroyAll()
      if (!liveNotice) deleteDir(dir)

      mgr = new SessionManager({ skipPreflight: true, maxSessions: 5,
        stateFilePath: join(repo, 'session-state.json'), providerType: 'stub-worktree-gone',
        defaultCwd: repo, sweepOrphanWorktrees: false })
      mgr._worktreeBase = join(repo, 'worktrees')
      const realMark = mgr._history.markRestoredFollowUpNotSent.bind(mgr._history)
      let injected = false
      let noticesBeforeFailure
      mgr._history.markRestoredFollowUpNotSent = (...args) => {
        if (!injected) {
          injected = true
          noticesBeforeFailure = notices(mgr.getHistory(id)).length
          throw new Error('simulated follow-up reconciliation failure')
        }
        return realMark(...args)
      }

      mgr.restoreState()
      assert.equal(injected, true, 'the reconciliation failure really fired')
      assert.equal(noticesBeforeFailure, 1, 'the notice was seeded before reconciliation failed')
      assert.ok(existsSync(join(dir, '.git')), 'restore recreated the one missing checkout')
      assert.equal(mgr.getSession(id), null, 'the half-seeded session was torn down')
      const parked = mgr._failedRestores.get(id).saved
      assert.deepEqual(parked.pendingFollowUps, [followUp], 'the unsent follow-up remains parked')

      assert.equal((await mgr.retryFailedRestore(id)).ok, true)
      const history = mgr.getHistory(id)
      assert.equal(notices(history).length, 1, 'successful retry retains exactly one warning')
      if (liveNotice) assert.equal(notices(history)[0].messageId, liveNoticeId, 'the already announced notice is reused')
      const unsent = history.filter((m) => m.messageId === followUp.id)
      assert.equal(unsent.length, 1, 'successful retry retains exactly one follow-up')
      assert.equal(unsent[0].notSentReason, 'daemon_restarted', 'the follow-up was not sent')
      assert.equal(mgr._failedRestores.has(id), false)
      const saved = mgr.serializeState().sessions.find((s) => s.id === id)
      assert.equal('worktreeLossNoticeOwed' in saved, false, 'successful seeding clears the notice debt')
      assert.equal(saved.worktreeLossWarned, false, 'the recreated checkout is rearmed')
      assert.equal('pendingFollowUps' in saved, false, 'the recovered follow-up is no longer queued')
    })
  }

  it('#10323 sends the missing-workspace live notice once across a retried restore', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const dir = mgr.getSession(id).worktreePath
    const notices = (history) => history.filter((m) => m.subtype === 'missing_workspace')
    const followUp = { id: 'unsent-10323', text: 'still waiting to be sent' }
    mgr.recordUserInput(id, followUp.text, followUp.id)
    mgr.getSession(id).session.getQueuedFollowUps = () => [followUp]
    mgr.destroyAll()
    deleteDir(dir)

    mgr = new SessionManager({ skipPreflight: true, maxSessions: 5,
      stateFilePath: join(repo, 'session-state.json'), providerType: 'stub-worktree-gone',
      defaultCwd: repo, sweepOrphanWorktrees: false })
    mgr._worktreeBase = join(repo, 'worktrees')
    const realMark = mgr._history.markRestoredFollowUpNotSent.bind(mgr._history)
    let injected = false
    mgr._history.markRestoredFollowUpNotSent = (...args) => {
      if (!injected) {
        injected = true
        throw new Error('simulated follow-up reconciliation failure')
      }
      return realMark(...args)
    }
    const liveIds = []
    mgr.on('session_event', ({ event, data }) => {
      if (event === 'message' && data?.subtype === 'missing_workspace') liveIds.push(data.messageId)
    })

    mgr.restoreState()
    assert.equal(injected, true, 'the reconciliation failure really fired')
    assert.equal((await mgr.retryFailedRestore(id)).ok, true)
    const history = notices(mgr.getHistory(id))
    assert.equal(history.length, 1, 'history keeps one notice')
    assert.equal(new Set(liveIds).size, 1, `one distinct live notice id across both attempts, saw ${liveIds.length}`)
    assert.equal(liveIds.length, 1, 'the notice is emitted live once')
    assert.equal(liveIds[0], history[0].messageId, 'live and history agree on the id')
  })

  for (const failure of ['constructor', 'sync start']) {
    for (const restart of [false, true]) {
      it(`#9791 rearms a parked snapshot after ${failure} for a second disappearance${restart ? ' across restart' : ''}`, async () => {
        const id = mgr.createSession({ cwd: repo, worktree: true })
        const dir = mgr.getSession(id).worktreePath
        deleteDir(dir)
        await turnEdge(id)
        const notices = (history) => history.filter((m) => m.subtype === 'missing_workspace')
        assert.equal(notices(mgr.getHistory(id)).length, 1, 'the first disappearance was announced live')
        mgr.destroyAll()

        const restore = () => {
          mgr = new SessionManager({ skipPreflight: true, maxSessions: 5,
            stateFilePath: join(repo, 'session-state.json'), providerType: 'stub-worktree-gone',
            defaultCwd: repo, sweepOrphanWorktrees: false })
          mgr._worktreeBase = join(repo, 'worktrees')
          mgr.restoreState()
        }
        restoreFailure = failure
        restore()
        assert.equal(mgr.getSession(id), null, 'the provider failure parked the session')
        assert.ok(existsSync(join(dir, '.git')), 'recreation succeeded before the provider failed')
        const parked = mgr._failedRestores.get(id).saved
        assert.equal(notices(parked.history).length, 1, 'the failed restore preserves the live notice')
        mgr.serializeState()

        // A new loss while parked must be announced even without a live turn in between.
        deleteDir(dir)
        let delivered = 0
        if (restart) {
          mgr.destroyAll()
          restore()
          assert.equal(mgr.getSession(id), null, 'the restarted daemon still parks the failing provider')
          assert.ok(existsSync(join(dir, '.git')), 'boot recreated the second missing checkout')
        }
        mgr.on('session_event', ({ event, data }) => {
          if (event === 'message' && data?.subtype === 'missing_workspace') delivered++
        })
        restoreFailure = null
        assert.equal((await mgr.retryFailedRestore(id)).ok, true)
        const history = notices(mgr.getHistory(id))
        assert.equal(history.length, 2, 'each disappearance gets its own notice')
        assert.notEqual(history[0].messageId, history[1].messageId)
        assert.equal(delivered, 1, 'retry delivers only the second disappearance notice')
        const saved = mgr.serializeState().sessions.find((s) => s.id === id)
        assert.equal(saved.worktreeLossWarned, false, 'the recreated checkout is rearmed')
        assert.equal(saved.worktreeLossNoticeOwed, undefined, 'recording clears the notice debt')
        mgr.destroyAll()
        restore()
        assert.equal(notices(mgr.getHistory(id)).length, 2, 'another restart adds no duplicate')
      })
    }
  }

  it('#9791 does not repeat a live notice on restore, then warns for a new disappearance', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const dir = mgr.getSession(id).worktreePath
    deleteDir(dir)
    await turnEdge(id)
    mgr.destroyAll()
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 5,
      stateFilePath: join(repo, 'session-state.json'), providerType: 'stub-worktree-gone',
      defaultCwd: repo, sweepOrphanWorktrees: false })
    mgr._worktreeBase = join(repo, 'worktrees')
    mgr.restoreState()
    const notices = () => mgr.getHistory(id).filter((m) => m.subtype === 'missing_workspace')
    assert.equal(notices().length, 1, 'restore does not repeat the already recorded live notice')
    assert.ok(existsSync(join(dir, '.git')))
    // No turn while the recreated directory exists: restore itself must rearm.
    deleteDir(dir)
    mgr._worktreeDirExists = async () => false
    await turnEdge(id)
    await turnEdge(id, false)
    assert.equal(notices().length, 2, 'a second disappearance gets exactly one fresh notice')
    assert.notEqual(notices()[0].messageId, notices()[1].messageId)
  })

  it('warns once, describing possible loss, when the directory is gone at the next turn start', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const dir = mgr.getSession(id).worktreePath
    await turnEdge(id)
    assert.equal(warnings.length, 0, 'no warning while the directory exists')

    const logLines = []
    const listener = (e) => { if (e.level === 'warn' && e.message.includes(dir)) logLines.push(e.message) }
    addLogListener(listener)
    try {
      deleteDir(dir)
      await turnEdge(id)
      await turnEdge(id, false)
    } finally {
      removeLogListener(listener)
    }
    assert.equal(logLines.length, 1, 'the missing directory is logged once')
    assert.equal(warnings.length, 1, 'one warning')
    assert.equal(warnings[0].sessionId, id)
    assert.equal(warnings[0].content, "This session's workspace is missing. Changes saved only there may be lost. Check your commits and backups before continuing.")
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

  it('never checks or warns for a session that is not in a worktree', async () => {
    const id = mgr.createSession({ cwd: repo })
    assert.equal(mgr.getSession(id).worktreePath, null)
    const before = mgr.getHistoryCount(id)
    await turnEdge(id)
    await turnEdge(id, false)
    assert.equal(checkCalls, 0, 'no existence check is started')
    assert.equal(warnings.length, 0)
    assert.equal(messageEvents.filter((sid) => sid === id).length, 0, 'no message event for the session')
    assert.equal(mgr.getHistoryCount(id), before, 'nothing added to its history')
  })

  it('does not check a session that is already being destroyed or whose provider session was replaced', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const entry = mgr.getSession(id)
    deleteDir(entry.worktreePath)
    const original = entry.session
    entry.session = {}
    original.emit('turn_state', { active: true })
    assert.equal(checkCalls, 0, 'a stale provider session starts no check')
    entry.session = original
    entry._destroying = true
    original.emit('turn_state', { active: true })
    assert.equal(checkCalls, 0, 'a session being destroyed starts no check')
    entry._destroying = false
    assert.equal(warnings.length, 0)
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
    mgr._worktreeDirExists = () => {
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

    assert.ok(dir)
  })

  it('an error other than "does not exist" (ENOTDIR) is not a deletion',
    { skip: process.platform === 'win32' && 'Windows reports a path through a regular file as "does not exist", so no non-ENOENT error can be produced this way there' },
    async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    const base = join(repo, 'worktrees')
    // Replace the base directory with a regular file: stat of <base>/<id> gives ENOTDIR.
    rmSync(base, { recursive: true, force: true })
    writeFileSync(base, 'not a directory')
    await turnEdge(id)
    assert.equal(checkCalls, 1, 'the real check ran')
    assert.equal(warnings.length, 0, 'ENOTDIR is not a deletion')
    await turnEdge(id, false)
    assert.equal(warnings.length, 0)
    })

  it('"does not exist" one level up (the parent directory removed) is a deletion', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    rmSync(join(repo, 'worktrees'), { recursive: true, force: true })
    await turnEdge(id)
    assert.equal(warnings.length, 1)
  })

  it('a failure while recording the notice leaves the loss unannounced, so the next turn edge warns', async () => {
    const id = mgr.createSession({ cwd: repo, worktree: true })
    deleteDir(mgr.getSession(id).worktreePath)
    const realRecord = mgr._recordHistory.bind(mgr)
    let failNext = true
    mgr._recordHistory = (...args) => {
      if (failNext) {
        failNext = false
        throw new Error('record failed')
      }
      return realRecord(...args)
    }
    await turnEdge(id)
    assert.equal(warnings.length, 0, 'the first attempt announced nothing')
    await turnEdge(id, false)
    assert.equal(warnings.length, 1, 'the next edge announces it')
    await turnEdge(id)
    assert.equal(warnings.length, 1, 'and only once')
  })
  it('a session_event listener that throws does not make the notice repeat', async () => {
    const warnLines = []
    const logListener = (e) => { if (e.level === 'warn' && e.message.includes('listener threw')) warnLines.push(e.message) }
    addLogListener(logListener)
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const id = mgr.createSession({ cwd: repo, worktree: true })
      deleteDir(mgr.getSession(id).worktreePath)
      const noticeCount = () => mgr.getHistory(id).filter((e) => typeof e.content === 'string' && e.subtype === 'missing_workspace').length
      mgr.on('session_event', ({ event, data }) => {
        if (event === 'message' && data?.type === 'system' && data.subtype === 'missing_workspace') throw new Error('listener failed')
      })
      await turnEdge(id)
      await turnEdge(id, false)
      await turnEdge(id)
      await turnEdge(id, false)
      assert.equal(noticeCount(), 1, 'exactly one history entry')
      assert.equal(warnLines.length, 1, 'the throw was logged at warn once')
      await new Promise((r) => setImmediate(r))
      assert.equal(unhandled.length, 0, 'no unhandled rejection')
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
      removeLogListener(logListener)
    }
  })
})
