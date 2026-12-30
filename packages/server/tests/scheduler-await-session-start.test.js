import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { SessionManager } from '../src/session-manager.js'
import { ScheduledTaskStore } from '../src/scheduled-task-store.js'
import { SchedulerEngine } from '../src/scheduler.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

/**
 * #9245 — a scheduled fire into a session whose provider start() is still in
 * flight must wait for the start to settle (bounded) before driving its first
 * turn, and must not drive the turn at all when the start failed or never settled.
 *
 * REAL SessionManager (temp stateFilePath, #4633) + the real engine; the provider
 * mimics ByokSession: sendMessage rejects 'Session not ready' until start() ran.
 */

const silentLog = { info() {}, warn() {}, error() {}, debug() {} }

class SlowStartProvider extends EventEmitter {
  // Per-test knobs.
  static mode = 'delay' // 'delay' | 'reject' | 'hang' | 'sync'
  static delayMs = 40
  static turnMs = 0
  static sends = []
  constructor(opts) {
    super()
    this.cwd = opts.cwd
    this.model = opts.model || null
    this.permissionMode = opts.permissionMode || 'approve'
    this.isRunning = false
    this.resumeSessionId = null
    this._ready = false
  }
  static get capabilities() { return { inProcessPermissions: true } }
  start() {
    const mode = SlowStartProvider.mode
    if (mode === 'sync') { this._ready = true; return undefined }
    if (mode === 'hang') return new Promise(() => {})
    if (mode === 'reject') {
      return new Promise((_, reject) => setTimeout(() => reject(new Error('stub start refused')), SlowStartProvider.delayMs))
    }
    return new Promise((resolve) => setTimeout(() => { this._ready = true; resolve() }, SlowStartProvider.delayMs))
  }
  async sendMessage(prompt) {
    SlowStartProvider.sends.push(prompt)
    if (!this._ready) throw new Error('Session not ready')
    if (SlowStartProvider.turnMs > 0) await new Promise((r) => setTimeout(r, SlowStartProvider.turnMs))
    this.emit('result', { cost: 0, duration: 1 })
  }
  respondToPermission() {}
  respondToQuestion() {}
  destroy() {}
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
}
declareUnknownCustomization(SlowStartProvider)
registerProvider('test-slow-start-9245', SlowStartProvider)

describe('scheduler waits for a starting session before its first turn (#9245)', () => {
  let dir, store, sm, engine

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-9245-'))
    store = new ScheduledTaskStore({ filePath: join(dir, 'scheduled-tasks.json'), logger: silentLog })
    sm = new SessionManager({ skipPreflight: true, maxSessions: 10, defaultCwd: '/tmp', stateFilePath: join(dir, 'session-state.json') })
    SlowStartProvider.mode = 'delay'
    SlowStartProvider.delayMs = 40
    SlowStartProvider.turnMs = 0
    SlowStartProvider.sends = []
  })
  afterEach(() => {
    try { engine?.destroy() } catch { /* ignore */ }
    try { sm.destroyAll() } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  })

  const newEngine = (extra = {}) => {
    engine = new SchedulerEngine({
      sessionManager: sm,
      store,
      config: { features: { scheduler: true } },
      validateCwd: () => null, // the default cwd (/tmp) is outside $HOME; not under test
      setTimer: () => 1,
      clearTimer: () => {},
      logger: silentLog,
      ...extra,
    })
    return engine
  }
  const addTask = () => store.add({ prompt: 'first fire', cadence: { kind: 'interval', everyMs: 3600000, anchor: 1000 }, target: { provider: 'test-slow-start-9245' } })
  const fire = async (eng, task) => {
    const ended = new Promise((resolve) => eng.once('run-end', resolve))
    await eng._fire(task, Date.now())
    return ended
  }

  it('the first fire into a slow-starting provider succeeds', async () => {
    const eng = newEngine()
    const task = addTask()
    const res = await fire(eng, task)
    assert.equal(res.status, 'success', res.error)
    assert.deepEqual(SlowStartProvider.sends, ['first fire'])
  })

  it('a provider whose start() rejects fails the run naming the cause and never drives the turn', async () => {
    SlowStartProvider.mode = 'reject'
    const eng = newEngine()
    const res = await fire(eng, addTask())
    assert.equal(res.status, 'error')
    assert.ok(/did not finish starting/.test(res.error) && /stub start refused/.test(res.error), res.error)
    assert.equal(SlowStartProvider.sends.length, 0, 'turn must not be driven')
    assert.equal(eng._ownedRuns.size, 0, 'no owned run is left behind')
  })

  it('a start that never settles within the bound fails the run and never drives the turn', async () => {
    SlowStartProvider.mode = 'hang'
    const eng = newEngine({ runTimeoutMs: 60 })
    // The manager's start and wait timers are unref'd (a daemon has other handles);
    // hold the loop open so the runner does not see a hung promise as a finished loop.
    const keepAlive = setInterval(() => {}, 20)
    let res
    try { res = await fire(eng, addTask()) } finally { clearInterval(keepAlive) }
    assert.equal(res.status, 'error')
    assert.ok(/did not finish starting within 60ms/.test(res.error), res.error)
    assert.equal(SlowStartProvider.sends.length, 0, 'turn must not be driven')
    assert.equal(eng._ownedRuns.size, 0, 'no owned run is left behind')
  })

  it('a sync-start provider and a reused settled session do not block on a start wait', async () => {
    SlowStartProvider.mode = 'sync'
    // A long bound: a wait that always blocked would end as an error result below.
    const eng = newEngine({ runTimeoutMs: 30000 })
    const task = addTask()
    const first = await fire(eng, task)
    assert.equal(first.status, 'success', first.error)
    // No elapsed ceiling (#7041). A run that blocked on a start that never
    // settles would hit the 30 s bound and end as an error result, so 'success'
    // proves it did not block that way; it does not prove the run was instant.
    const second = await fire(eng, task)
    assert.equal(second.status, 'success', second.error)
    assert.equal(second.sessionId, first.sessionId, 'the session was reused')
    assert.equal(SlowStartProvider.sends.length, 2)
  })

  it('a slow-start session reused on a later fire is already settled and not delayed', async () => {
    const eng = newEngine({ runTimeoutMs: 30000 })
    const task = addTask()
    const first = await fire(eng, task)
    assert.equal(first.status, 'success', first.error)
    const second = await fire(eng, task)
    // No elapsed ceiling (#7041): a wait would surface as the 30 s bound's error.
    assert.equal(second.status, 'success', second.error)
  })

  for (const bad of [null, 0, Number.NaN, -5, 2 ** 31]) {
    it(`an invalid runTimeoutMs (${bad}) falls back to the default and does not fail an async-start fire`, async () => {
      const eng = newEngine({ runTimeoutMs: bad })
      const res = await fire(eng, addTask())
      assert.equal(res.status, 'success', res.error)
      assert.equal(eng._runTimeoutMs, 15 * 60 * 1000)
    })
  }

  it('the start wait spends the run budget: the turn gets the remainder and ends timeout', async (t) => {
    // #9890: advance Date and timers together, yielding between phases so the
    // startup promise settles and the turn arms its timer BEFORE time advances.
    // A loaded host must not choose the ordering of the result and deadline.
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
    SlowStartProvider.delayMs = 300
    SlowStartProvider.turnMs = 450
    const eng = newEngine({ runTimeoutMs: 600 })
    const outcomes = []
    eng.on('run-end', (res) => outcomes.push(res))
    const completed = fire(eng, addTask())

    t.mock.timers.tick(299)
    await new Promise(setImmediate)
    assert.deepEqual(SlowStartProvider.sends, [], 'startup has not finished')
    assert.equal(outcomes.length, 0)

    t.mock.timers.tick(1)
    await new Promise(setImmediate)
    assert.deepEqual(SlowStartProvider.sends, ['first fire'], 'turn starts after 300ms of startup')
    assert.equal(outcomes.length, 0)

    t.mock.timers.tick(299)
    await new Promise(setImmediate)
    assert.equal(outcomes.length, 0, 'turn is still running just before the overall deadline')

    // The 450ms turn would finish at t=750. It must time out at t=600,
    // after only its 300ms remainder, rather than get a fresh 600ms budget.
    t.mock.timers.tick(1)
    await new Promise(setImmediate)
    assert.equal(outcomes.length, 1, 'run must end at the overall 600ms budget')
    const res = await completed
    assert.equal(res.status, 'timeout', res.error)
    assert.ok(/run exceeded 600ms/.test(res.error), res.error)
  })

  it('a reused session still starting fails the first fire, stays mapped and alive, and succeeds once settled', async () => {
    SlowStartProvider.delayMs = 400
    const eng = newEngine({ runTimeoutMs: 150 })
    const task = addTask()
    const first = await fire(eng, task)
    assert.equal(first.status, 'error')
    assert.ok(/did not finish starting within 150ms/.test(first.error), first.error)
    assert.equal(SlowStartProvider.sends.length, 0, 'turn must not be driven')
    const id = first.sessionId
    assert.equal(eng.scheduledSessionIds.get(task.id), id, 'still mapped')
    assert.ok(sm.getSession(id), 'still alive')
    const settled = await sm.awaitSessionStart(id, 5000)
    assert.deepEqual(settled, { ok: true })
    const second = await fire(eng, task)
    assert.equal(second.status, 'success', second.error)
    assert.equal(second.sessionId, id, 'same session')
  })
})
