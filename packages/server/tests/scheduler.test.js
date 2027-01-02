import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'events'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'
import { ScheduledTaskStore } from '../src/scheduled-task-store.js'
import {
  SchedulerEngine,
  buildSchedulerEngine,
  resolveScheduledPermissionMode,
  scheduledProviderRefusalReason,
  listSchedulableProviders,
  SCHEDULED_PERMISSION_MODE,
  REFUSED_STATUS,
  INTERRUPTED_STATUS,
} from '../src/scheduler.js'
import { validateCwdAllowed } from '../src/handler-utils.js'
import { DEFAULT_PROVIDER } from '../src/providers.js'
import { isSchedulerEnabled } from '../src/config.js'
import { installTurnDrivenRegistry } from './helpers/turn-driven-registry.js'

/**
 * #6865 — the headless scheduler engine. Covers the enable gate (off by default:
 * nothing armed, nothing spawned), due-time firing, next-run advancement,
 * last-run recording for every outcome, the overlap + thundering-herd guards, the
 * overdue-grace skip, timer cleanup on shutdown, and the SECURITY crux: an
 * unattended run is pinned to the safest permission mode, never inherits a global
 * skip-permissions, and a permission prompt with no client connected is DENIED
 * and recorded as a visible failure.
 *
 * Every timer is injected and every session is a fake — no wall-clock waits, and
 * NO provider process is ever spawned (the #6933 leaked-handle lesson). The suite
 * must exit 0 on its own with no --test-force-exit.
 */

const silentLog = { info() {}, warn() {}, error() {}, debug() {} }
const MINUTE = 60 * 1000

/**
 * A provider the engine will agree to fire at: one whose
 * `capabilities.inProcessPermissions` is true, so the engine can actually observe
 * and answer its permission prompts. claude-tui (the daemon default until #8266) is NOT one —
 * see the 'unsupported provider' block below — so every task that is expected to
 * RUN has to name one explicitly.
 */
const SCHEDULABLE_PROVIDER = 'claude-sdk'

/** A deterministic timer seam: nothing runs until the test fires it. */
function makeTimers() {
  let seq = 0
  const pending = new Map()
  return {
    cleared: [],
    setTimer(fn, ms) {
      const id = ++seq
      pending.set(id, { fn, ms })
      return id
    },
    clearTimer(id) {
      if (pending.delete(id)) this.cleared.push(id)
    },
    get size() {
      return pending.size
    },
    /** Delay the single armed timer (the engine keeps exactly one). */
    get armedDelay() {
      const [entry] = [...pending.values()]
      return entry ? entry.ms : null
    },
    /** Fire every currently-armed timer once, awaiting async handlers. */
    async tick() {
      const batch = [...pending.entries()]
      for (const [id, entry] of batch) {
        pending.delete(id)
        await entry.fn()
      }
      // Let any promise chains the handler kicked off settle.
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
    },
  }
}

describe('#6865 SchedulerEngine', () => {
  let dir
  let filePath
  let clock
  let store
  let timers
  let engines
  let fakeHome
  let allowedCwd
  let enabledConfig

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-scheduler-'))
    filePath = join(dir, 'scheduled-tasks.json')
    // A hermetic fake $HOME for the cwd allowlist, the pattern validateCwdAllowed's
    // own JSDoc documents (`config.homeOverride`) — so the cwd tests exercise the
    // REAL deny-list against throwaway directories instead of the user's home.
    fakeHome = join(dir, 'home')
    allowedCwd = join(fakeHome, 'project')
    mkdirSync(allowedCwd, { recursive: true })
    clock = 1000
    store = new ScheduledTaskStore({ filePath, logger: silentLog, now: () => clock })
    timers = makeTimers()
    engines = []
    enabledConfig = { features: { scheduler: true }, homeOverride: fakeHome }
  })

  afterEach(() => {
    for (const e of engines) {
      try { e.destroy() } catch { /* ignore */ }
    }
    rmSync(dir, { recursive: true, force: true })
    delete process.env.CHROXY_ENABLE_SCHEDULER
  })

  /** Build an engine with the injected timer seam; auto-destroyed in afterEach. */
  const newEngine = (opts = {}) => {
    const engine = new SchedulerEngine({
      store,
      config: enabledConfig,
      now: () => clock,
      setTimer: (fn, ms) => timers.setTimer(fn, ms),
      clearTimer: (id) => timers.clearTimer(id),
      logger: silentLog,
      ...opts,
    })
    engines.push(engine)
    return engine
  }

  /**
   * Add a task the engine is willing to fire. The provider gate refuses any task
   * whose RESOLVED provider cannot answer permissions in-process, and the daemon
   * default is such a provider — so a task that is meant to run must name a
   * supported one. Tests of the refusal itself call `store.add` directly.
   */
  const addTask = (input = {}) => store.add({
    ...input,
    target: { provider: SCHEDULABLE_PROVIDER, ...(input.target || {}) },
  })

  // ── the enable gate ────────────────────────────────────────────────────────

  describe('enable gate (off by default)', () => {
    it('isSchedulerEnabled is false with no config and no env', () => {
      assert.equal(isSchedulerEnabled(undefined), false)
      assert.equal(isSchedulerEnabled({}), false)
      assert.equal(isSchedulerEnabled({ features: {} }), false)
      assert.equal(isSchedulerEnabled({ features: { scheduler: false } }), false)
      // Truthy-but-not-true must NOT enable (fail-closed).
      assert.equal(isSchedulerEnabled({ features: { scheduler: 'yes' } }), false)
      assert.equal(isSchedulerEnabled({ features: { scheduler: 1 } }), false)
    })

    it('is enabled by features.scheduler === true', () => {
      assert.equal(isSchedulerEnabled({ features: { scheduler: true } }), true)
    })

    it('is enabled by CHROXY_ENABLE_SCHEDULER=1 only (not other truthy values)', () => {
      process.env.CHROXY_ENABLE_SCHEDULER = '1'
      assert.equal(isSchedulerEnabled(null), true)
      process.env.CHROXY_ENABLE_SCHEDULER = 'true'
      assert.equal(isSchedulerEnabled(null), false)
      process.env.CHROXY_ENABLE_SCHEDULER = '0'
      assert.equal(isSchedulerEnabled(null), false)
    })

    it('a disabled engine arms NO timer and fires NOTHING', async () => {
      addTask({ prompt: 'do it', cadence: { kind: 'once', at: 1000 } })
      const runTask = mockRunner()
      const engine = newEngine({ config: { features: { scheduler: false } }, runTask: runTask.fn })

      assert.equal(engine.start(), false)
      assert.equal(engine.enabled, false)
      assert.equal(engine.armed, false)
      assert.equal(timers.size, 0, 'no timer may be armed while disabled')

      // Even if a tick were somehow driven, nothing fires.
      await timers.tick()
      assert.equal(runTask.calls.length, 0)
      assert.equal(store.get(store.list()[0].id).lastRun, null)
    })

    it('buildSchedulerEngine returns null (and spawns nothing) when disabled', () => {
      const sm = new FakeSessionManager()
      sm.scheduledTaskStore = store
      assert.equal(buildSchedulerEngine({ sessionManager: sm, config: null, logger: silentLog }), null)
      assert.equal(buildSchedulerEngine({ sessionManager: sm, config: { features: {} }, logger: silentLog }), null)
      assert.equal(sm.created.length, 0, 'no session may be created by a disabled scheduler')
    })

    it('an enabled engine arms a timer on start()', () => {
      const engine = newEngine()
      assert.equal(engine.start(), true)
      assert.equal(engine.armed, true)
      assert.equal(timers.size, 1)
      // start() is idempotent — it must not stack a second timer.
      engine.start()
      assert.equal(timers.size, 1)
    })
  })

  // ── firing + next-run ──────────────────────────────────────────────────────

  describe('due-time firing', () => {
    it('fires a task whose nextRun has arrived, and not one in the future', async () => {
      const due = addTask({ prompt: 'due now', cadence: { kind: 'once', at: 2000 } })
      const later = addTask({ prompt: 'much later', cadence: { kind: 'once', at: 90_000 } })
      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn })
      engine.start()

      clock = 2000
      await timers.tick()

      assert.deepEqual(runTask.calls.map((c) => c.task.id), [due.id])
      assert.equal(store.get(later.id).lastRun, null)
    })

    it('does not fire a disabled (paused) task', async () => {
      addTask({ prompt: 'paused', cadence: { kind: 'once', at: 2000 }, enabled: false })
      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn })
      engine.start()

      clock = 50_000
      await timers.tick()
      assert.equal(runTask.calls.length, 0)
    })

    it('arms the timer for the earliest nextRun, clamped to maxSleepMs', () => {
      addTask({ prompt: 'soon', cadence: { kind: 'once', at: 6000 } })
      const engine = newEngine()
      engine.start()
      // clock=1000, earliest=6000 → 5000ms away, under the 60s cap.
      assert.equal(timers.armedDelay, 5000)
    })

    it('clamps a far-future task to maxSleepMs so registry edits are noticed', () => {
      addTask({ prompt: 'next week', cadence: { kind: 'once', at: clock + 7 * 24 * 3600 * 1000 } })
      const engine = newEngine({ maxSleepMs: MINUTE })
      engine.start()
      assert.equal(timers.armedDelay, MINUTE)
    })

    it('a recurring task advances its nextRun after a run (no backfill)', async () => {
      const task = addTask({ prompt: 'every minute', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      assert.equal(task.nextRun, 61_000)

      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn })
      engine.start()

      clock = 61_000
      await timers.tick()

      const after = store.get(task.id)
      assert.equal(after.lastRun.status, 'success')
      assert.equal(after.lastRun.at, 61_000)
      assert.equal(after.nextRun, 121_000, 'advances one interval, does not backfill missed slots')
    })

    it('a one-time task fires once and marks itself done', async () => {
      const task = addTask({ prompt: 'just once', cadence: { kind: 'once', at: 2000 } })
      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn })
      engine.start()

      clock = 2000
      await timers.tick()
      assert.equal(runTask.calls.length, 1)
      assert.equal(store.get(task.id).nextRun, null, 'a fired one-time task has no next run')

      // Later ticks must not re-fire it.
      clock = 500_000
      await timers.tick()
      await timers.tick()
      assert.equal(runTask.calls.length, 1)
    })
  })

  // ── last-run recording ─────────────────────────────────────────────────────

  describe('last-run recording', () => {
    const fireWith = async (outcome) => {
      const task = addTask({ prompt: 'p', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      const engine = newEngine({ runTask: async () => outcome })
      engine.start()
      clock = 61_000
      await timers.tick()
      return store.get(task.id)
    }

    it('records success with the session id', async () => {
      const t = await fireWith({ status: 'success', sessionId: 'sess-1' })
      assert.equal(t.lastRun.status, 'success')
      assert.equal(t.lastRun.sessionId, 'sess-1')
      assert.equal(t.lastRun.at, 61_000)
    })

    it('records an error with its message', async () => {
      const t = await fireWith({ status: 'error', sessionId: 'sess-1', error: 'provider exploded' })
      assert.equal(t.lastRun.status, 'error')
      assert.equal(t.lastRun.error, 'provider exploded')
    })

    it('records a timeout', async () => {
      const t = await fireWith({ status: 'timeout', error: 'run exceeded 1000ms' })
      assert.equal(t.lastRun.status, 'timeout')
    })

    it('records a permission-denied run as a visible failure', async () => {
      const t = await fireWith({ status: 'error', sessionId: 's1', error: 'permission required for Bash but no client is connected' })
      assert.equal(t.lastRun.status, 'error')
      assert.match(t.lastRun.error, /permission required/)
    })

    it('an executor that THROWS is recorded as an error, not lost', async () => {
      const t = await fireWith(Promise.reject(new Error('boom')).catch((e) => { throw e }))
      assert.equal(t.lastRun.status, 'error')
      assert.match(t.lastRun.error, /boom/)
    })

    it('an unknown status is coerced to error (never silently "success")', async () => {
      const t = await fireWith({ status: 'weird-made-up-status' })
      assert.equal(t.lastRun.status, 'error')
    })

    it('emits run-start and run-end for each fire', async () => {
      const task = addTask({ prompt: 'p', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ runTask: async () => ({ status: 'success', sessionId: 'x' }) })
      const events = []
      engine.on('run-start', (e) => events.push(['start', e.taskId]))
      engine.on('run-end', (e) => events.push(['end', e.taskId, e.status]))
      engine.start()
      clock = 2000
      await timers.tick()
      assert.deepEqual(events, [['start', task.id], ['end', task.id, 'success']])
    })
  })

  // ── overlap + herd guards ──────────────────────────────────────────────────

  describe('overlap and thundering-herd guards', () => {
    it('never fires the same task twice concurrently', async () => {
      addTask({ prompt: 'slow', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      let release
      const gate = new Promise((r) => { release = r })
      const runTask = mockRunner(() => gate)
      const engine = newEngine({ runTask: runTask.fn })
      engine.start()

      clock = 61_000
      await timers.tick()
      assert.equal(runTask.calls.length, 1)
      assert.equal(engine.runningTaskIds.size, 1)

      // Several more ticks while the first run is still in flight.
      clock = 200_000
      await timers.tick()
      await timers.tick()
      assert.equal(runTask.calls.length, 1, 'the in-flight task must not be re-fired')

      release({ status: 'success' })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      assert.equal(engine.runningTaskIds.size, 0)
    })

    it('sheds a burst beyond maxConcurrentRuns without persisting a skip', async () => {
      const a = addTask({ prompt: 'a', cadence: { kind: 'once', at: 2000 } })
      const b = addTask({ prompt: 'b', cadence: { kind: 'once', at: 2000 } })
      const c = addTask({ prompt: 'c', cadence: { kind: 'once', at: 2000 } })
      let release
      const gate = new Promise((r) => { release = r })
      const runTask = mockRunner(() => gate)
      const engine = newEngine({ runTask: runTask.fn, maxConcurrentRuns: 1 })
      const skips = []
      engine.on('run-skip', (e) => skips.push(e.taskId))
      engine.start()

      clock = 2000
      await timers.tick()

      assert.equal(runTask.calls.length, 1, 'only one run may start under a cap of 1')
      assert.deepEqual(skips.sort(), [b.id, c.id].sort())
      // A shed task stays due — its lastRun is untouched so it fires on a later tick.
      assert.equal(store.get(b.id).lastRun, null)
      assert.equal(store.get(c.id).lastRun, null)
      assert.notEqual(store.get(b.id).nextRun, null)

      release({ status: 'success' })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      assert.equal(store.get(a.id).lastRun.status, 'success')

      // With the slot free, the shed tasks now fire.
      await timers.tick()
      assert.equal(runTask.calls.length, 2)
    })

    it('does not busy-spin while at capacity with a task still due', async () => {
      addTask({ prompt: 'a', cadence: { kind: 'once', at: 2000 } })
      addTask({ prompt: 'b', cadence: { kind: 'once', at: 2000 } })
      let release
      const gate = new Promise((r) => { release = r })
      const engine = newEngine({ runTask: async () => gate, maxConcurrentRuns: 1 })
      engine.start()

      clock = 2000
      await timers.tick()

      // `b` is still due, but no slot is free — re-arming off its (past) nextRun
      // would give a 0ms delay and spin the CPU until `a` finished.
      assert.equal(timers.armedDelay, MINUTE, 'must sleep the full cadence while at capacity')

      release({ status: 'success' })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      // A freed slot re-arms immediately for the still-due task.
      assert.equal(timers.armedDelay, 0)
    })

    it('quarantines a task whose outcome cannot be recorded instead of re-firing it', async () => {
      const task = addTask({ prompt: 'unrecordable', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      // Simulate a storage fault: the run happens but its result never persists,
      // so nextRun would never advance and the task would stay due forever.
      store.update = () => { throw new Error('disk on fire') }

      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn })
      engine.start()

      clock = 61_000
      await timers.tick()
      assert.equal(runTask.calls.length, 1)

      // Subsequent ticks must NOT re-fire the still-due task.
      await timers.tick()
      await timers.tick()
      assert.equal(runTask.calls.length, 1, 'an unrecordable task must not hot-loop')
      assert.equal(timers.armedDelay, MINUTE, 'and must not arm a 0ms spin')
      assert.ok(task.id)
    })

    it('honours a higher concurrency cap', async () => {
      addTask({ prompt: 'a', cadence: { kind: 'once', at: 2000 } })
      addTask({ prompt: 'b', cadence: { kind: 'once', at: 2000 } })
      addTask({ prompt: 'c', cadence: { kind: 'once', at: 2000 } })
      let release
      const gate = new Promise((r) => { release = r })
      const runTask = mockRunner(() => gate)
      const engine = newEngine({ runTask: runTask.fn, maxConcurrentRuns: 2 })
      engine.start()
      clock = 2000
      await timers.tick()
      assert.equal(runTask.calls.length, 2)
      release({ status: 'success' })
      await new Promise((r) => setImmediate(r))
    })
  })

  // ── overdue grace ──────────────────────────────────────────────────────────

  describe('overdue grace (daemon was down)', () => {
    it('fires a task overdue within the grace window', async () => {
      addTask({ prompt: 'slightly late', cadence: { kind: 'once', at: 2000 } })
      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn, overdueGraceMs: 60 * MINUTE })
      engine.start()
      clock = 2000 + 30 * MINUTE
      await timers.tick()
      assert.equal(runTask.calls.length, 1)
    })

    it('skips (and retires) a task staler than the grace window instead of firing', async () => {
      const task = addTask({ prompt: 'ancient', cadence: { kind: 'once', at: 2000 } })
      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn, overdueGraceMs: 60 * MINUTE })
      const skips = []
      engine.on('run-skip', (e) => skips.push(e))
      engine.start()

      clock = 2000 + 61 * MINUTE
      await timers.tick()

      assert.equal(runTask.calls.length, 0, 'a stale task must not spawn a surprise session')
      assert.equal(skips.length, 1)
      assert.match(skips[0].reason, /overdue by/)
      const after = store.get(task.id)
      assert.equal(after.lastRun.status, 'skipped')
      assert.equal(after.nextRun, null, 'the skip retires the one-time task rather than re-skipping forever')
      assert.equal(skips[0].cause, undefined, 'no seed hold: no cause (#10128)')
      assert.doesNotMatch(after.lastRun.error, /continuation_seed_pending/)
    })

    describe('seed-pending hold cause (#10128)', () => {
      const seedHeld = () => mockRunner(() => ({ status: 'skipped', busy: true, reason: 'continuation_seed_pending', error: 'seed claim open' }))

      it('names the held seed claim when a held one-shot is retired by the overdue grace', async () => {
        const task = addTask({ prompt: 'held', cadence: { kind: 'once', at: 2000 } })
        const runTask = seedHeld()
        const engine = newEngine({ runTask: runTask.fn, overdueGraceMs: 60 * MINUTE, busyRetryMs: 1000 })
        const skips = []
        engine.on('run-skip', (e) => skips.push(e))
        engine.start()
        clock = 2000
        await timers.tick()
        clock = 2000 + 2000
        await timers.tick()
        assert.equal(runTask.calls.length, 2, 'held and retried')
        assert.equal(store.get(task.id).lastRun, null, 'a hold records nothing')

        clock = 2000 + 61 * MINUTE
        await timers.tick()
        const after = store.get(task.id)
        assert.equal(after.lastRun.status, 'skipped')
        assert.equal(after.nextRun, null)
        assert.match(after.lastRun.error, /overdue by/)
        assert.match(after.lastRun.error, /held 2x by a pending continuation seed claim \(continuation_seed_pending\)/)
        assert.equal(skips[0].cause, 'continuation_seed_pending')
      })

      it('clears the tracked cause when the task later runs, so it cannot leak into a later skip', async () => {
        const task = addTask({ prompt: 'held then runs', cadence: { kind: 'once', at: 2000 } })
        let n = 0
        const runTask = mockRunner(() => (++n === 1
          ? { status: 'skipped', busy: true, reason: 'continuation_seed_pending', error: 'seed claim open' }
          : { status: 'success' }))
        const engine = newEngine({ runTask: runTask.fn, overdueGraceMs: 60 * MINUTE, busyRetryMs: 1000 })
        engine.start()
        clock = 2000
        await timers.tick()
        assert.equal(engine._seedPendingHolds.get(task.id)?.n, 1)
        clock = 4000
        await timers.tick()
        assert.equal(store.get(task.id).lastRun.status, 'success')
        assert.equal(engine._seedPendingHolds.has(task.id), false)
      })

      it('clears the tracked cause when the next attempt is refused, so a later skip does not claim it', async () => {
        const task = addTask({ prompt: 'held then refused', cadence: { kind: 'once', at: 2000 } })
        const runTask = seedHeld()
        const engine = newEngine({ runTask: runTask.fn, overdueGraceMs: 60 * MINUTE, busyRetryMs: 1000 })
        engine.start()
        clock = 2000
        await timers.tick()
        assert.equal(engine._seedPendingHolds.has(task.id), true)
        engine._recordRefusal(store.get(task.id), clock, 'refused')
        assert.equal(engine._seedPendingHolds.has(task.id), false)
      })

      it('clears the tracked cause on quarantine', async () => {
        const task = addTask({ prompt: 'held then quarantined', cadence: { kind: 'once', at: 2000 } })
        const engine = newEngine({ runTask: seedHeld().fn, overdueGraceMs: 60 * MINUTE, busyRetryMs: 1000 })
        engine.start()
        clock = 2000
        await timers.tick()
        engine._quarantine(store.get(task.id), clock, 'x')
        assert.equal(engine._seedPendingHolds.has(task.id), false)
      })

      it('discards the count when the task is rescheduled before it retires', async () => {
        const task = addTask({ prompt: 'held then edited', cadence: { kind: 'once', at: 2000 } })
        const engine = newEngine({ runTask: seedHeld().fn, overdueGraceMs: 60 * MINUTE, busyRetryMs: 1000 })
        engine.start()
        clock = 2000
        await timers.tick()
        assert.equal(engine._seedPendingHolds.get(task.id).n, 1)
        store.update(task.id, { cadence: { kind: 'once', at: 3000 } })
        clock = 3000 + 61 * MINUTE
        await timers.tick()
        const after = store.get(task.id)
        assert.match(after.lastRun.error, /overdue by/)
        assert.doesNotMatch(after.lastRun.error, /continuation_seed_pending/)
      })

      it('resets the count on a non-seed busy hold, so the message names only an unbroken seed-hold run', async () => {
        const task = addTask({ prompt: 'seed then busy', cadence: { kind: 'once', at: 2000 } })
        let n = 0
        const runTask = mockRunner(() => (++n === 2
          ? { status: 'skipped', busy: true, error: 'session busy' }
          : { status: 'skipped', busy: true, reason: 'continuation_seed_pending', error: 'seed claim open' }))
        const engine = newEngine({ runTask: runTask.fn, overdueGraceMs: 60 * MINUTE, busyRetryMs: 1000 })
        engine.start()
        clock = 2000
        await timers.tick()
        clock = 4000
        await timers.tick()
        assert.equal(engine._seedPendingHolds.has(task.id), false)
        clock = 6000
        await timers.tick()
        assert.equal(engine._seedPendingHolds.get(task.id).n, 1, 'a fresh run starts at 1')
      })

      it('drops the tracked cause when the task is removed', async () => {
        const task = addTask({ prompt: 'held then removed', cadence: { kind: 'once', at: 2000 } })
        const runTask = seedHeld()
        const engine = newEngine({ runTask: runTask.fn, overdueGraceMs: 60 * MINUTE, busyRetryMs: 1000 })
        engine.start()
        clock = 2000
        await timers.tick()
        assert.equal(engine._seedPendingHolds.has(task.id), true)
        store.remove(task.id)
        engine._releaseSessions()
        assert.equal(engine._seedPendingHolds.has(task.id), false)
      })
    })
  })

  // ── shutdown ───────────────────────────────────────────────────────────────

  describe('shutdown', () => {
    it('destroy() clears every timer and stops firing', async () => {
      addTask({ prompt: 'p', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn })
      engine.start()
      assert.equal(timers.size, 1)

      engine.destroy()
      assert.equal(timers.size, 0, 'no timer may survive destroy()')
      assert.equal(engine.armed, false)
      assert.ok(timers.cleared.length >= 1)

      clock = 61_000
      await timers.tick()
      assert.equal(runTask.calls.length, 0, 'a destroyed engine fires nothing')
    })

    it('destroy() is idempotent and start() after destroy is a no-op', () => {
      const engine = newEngine()
      engine.start()
      engine.destroy()
      engine.destroy()
      assert.equal(engine.start(), false)
      assert.equal(timers.size, 0)
    })

    it('refresh() re-arms without stacking timers', () => {
      const engine = newEngine()
      engine.start()
      engine.refresh()
      engine.refresh()
      assert.equal(timers.size, 1)
    })
  })

  // ── SECURITY: the permission floor ─────────────────────────────────────────

  describe('permission floor', () => {
    it('clamps every auto-approve mode down to the safe floor', () => {
      assert.equal(SCHEDULED_PERMISSION_MODE, 'approve')
      // The bypass mode and the partial auto-approve mode are both refused.
      assert.equal(resolveScheduledPermissionMode('auto'), 'approve')
      assert.equal(resolveScheduledPermissionMode('acceptEdits'), 'approve')
      // Absent / unknown / non-string all fall back to the floor.
      assert.equal(resolveScheduledPermissionMode(undefined), 'approve')
      assert.equal(resolveScheduledPermissionMode(null), 'approve')
      assert.equal(resolveScheduledPermissionMode('bypassPermissions'), 'approve')
      assert.equal(resolveScheduledPermissionMode('nonsense'), 'approve')
      assert.equal(resolveScheduledPermissionMode(42), 'approve')
      // 'approve' and the stricter 'plan' pass through.
      assert.equal(resolveScheduledPermissionMode('approve'), 'approve')
      assert.equal(resolveScheduledPermissionMode('plan'), 'plan')
    })

    it('creates the run with the clamped mode and an explicit skipPermissions:false', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({
        prompt: 'do the thing',
        cadence: { kind: 'once', at: 2000 },
        target: { permissionMode: 'auto', cwd: allowedCwd, provider: 'claude-sdk', model: 'sonnet' },
      })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 2000
      await timers.tick()

      assert.equal(sm.created.length, 1)
      const opts = sm.created[0].opts
      assert.equal(opts.permissionMode, 'approve', 'a task asking for auto must be clamped to approve')
      assert.equal(opts.skipPermissions, false, 'must never inherit the server-wide skip-permissions default')
      // Per-task scoping is honoured from the stored definition.
      assert.equal(opts.cwd, allowedCwd)
      assert.equal(opts.provider, 'claude-sdk')
      assert.equal(opts.model, 'sonnet')
      assert.equal(opts.metadata.scheduledTaskId, task.id)
      assert.equal(opts.nameOrigin, 'default')
      assert.equal(store.get(task.id).lastRun.status, 'success')
    })

    it('DENIES a permission prompt with no client connected and records the failure', async () => {
      const sm = new FakeSessionManager({ permissionRequest: { requestId: 'req-1', toolName: 'Bash' } })
      const task = addTask({ prompt: 'rm things', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()

      clock = 2000
      await timers.tick()

      // Answered through the same door a human clicks — and answered DENY.
      assert.deepEqual(sm.responded, [['req-1', 'deny']])
      // #9119: the daemon denied it with nobody to ask. It is never reported as a person's answer.
      assert.deepEqual(sm.respondedBy, [{ kind: 'cleared' }])
      // The turn is aborted rather than left to burn the 5-minute timeout.
      assert.equal(sm.interrupted.length, 1)
      // ...and the run is a VISIBLE failure, not a silent success.
      const after = store.get(task.id)
      assert.equal(after.lastRun.status, 'error')
      assert.match(after.lastRun.error, /permission required for Bash/)
      assert.match(after.lastRun.error, /no client is connected/)
      assert.equal(after.lastRun.sessionId, 'sess-1')
    })

    it('never answers a permission prompt for a session it does not own', async () => {
      const sm = new FakeSessionManager()
      addTask({ prompt: 'p', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 2000
      await timers.tick()

      // A prompt on somebody else's session, after our run finished.
      sm.emit('session_event', {
        sessionId: 'a-users-own-session',
        event: 'permission_request',
        data: { requestId: 'req-x', toolName: 'Bash' },
      })
      assert.deepEqual(sm.responded, [], 'the scheduler must never answer a user session')
    })

    it('reports an error (not a crash) when no sessionManager is wired', async () => {
      const task = addTask({ prompt: 'p', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: null })
      engine.start()
      clock = 2000
      await timers.tick()
      assert.equal(store.get(task.id).lastRun.status, 'error')
      assert.match(store.get(task.id).lastRun.error, /no sessionManager/)
    })
  })

  // ── session reuse ──────────────────────────────────────────────────────────

  describe('session reuse', () => {
    it('resumes the same session across runs of one task', async () => {
      const sm = new FakeSessionManager()
      addTask({ prompt: 'daily', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()

      clock = 61_000
      await timers.tick()
      clock = 121_000
      await timers.tick()

      assert.equal(sm.created.length, 1, 'a recurring task reuses its session instead of leaking one per fire')
      assert.equal(sm.sends.length, 2)
    })

    it('creates a fresh session when the previous one is gone', async () => {
      const sm = new FakeSessionManager()
      addTask({ prompt: 'daily', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()

      clock = 61_000
      await timers.tick()
      sm.sessions.clear() // the operator closed it
      clock = 121_000
      await timers.tick()

      assert.equal(sm.created.length, 2)
    })
  })

  // ── #7006: a task's session is released when the task is DELETED ───────────
  //
  // A live recurring task keeps exactly ONE session between fires. What was
  // missing was the end of that lifecycle: a task the operator DELETES used to
  // leave its session (and the provider process behind it) running until the
  // daemon exited. Only deletion ends it. Pausing and resuming a task, or a
  // one-time task retiring, keep the mapping: resume reuses the same session
  // (dropping it would strand one session per pause/resume cycle), and the
  // session still holds what the last run did.

  describe('session release (#7006)', () => {
    const recurring = { cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } }

    /**
     * Hold the first created session's turn open until `release()` — a run that
     * is genuinely IN FLIGHT while the test mutates the registry.
     */
    const holdFirstTurn = (sm) => {
      let release
      const gate = new Promise((r) => { release = r })
      const original = sm.createSession.bind(sm)
      let held = false
      sm.createSession = (opts) => {
        const id = original(opts)
        if (!held) {
          held = true
          const session = sm.sessions.get(id).session
          const send = session.sendMessage
          session.sendMessage = async (prompt) => {
            sm.sends.push({ id, prompt, permissionMode: session.permissionMode })
            await gate
            sm.emit('session_event', { sessionId: id, event: 'result', data: { cost: 0, duration: 1 } })
          }
          void send
        }
        return id
      }
      return { release: () => release() }
    }

    const settle = async () => {
      for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r))
    }

    it('destroys the cached session and drops the mapping when the task is deleted', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 61_000
      await timers.tick()
      const sessionId = sm.created[0].id
      assert.equal(engine.scheduledSessionIds.get(task.id), sessionId)

      store.remove(task.id)
      engine.refresh()

      assert.deepEqual(sm.destroyed, [sessionId], 'the deleted task\'s session is closed')
      assert.equal(sm.getSession(sessionId), null)
      assert.equal(engine.scheduledSessionIds.size, 0, 'and the mapping is gone')
    })

    it('does not destroy a session while the deleted task\'s run is still in flight, only after it settles', async () => {
      const sm = new FakeSessionManager()
      const gate = holdFirstTurn(sm)
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 61_000
      await timers.tick()
      assert.ok(engine.runningTaskIds.has(task.id), 'precondition: the run is in flight')
      const sessionId = sm.created[0].id

      store.remove(task.id)
      engine.refresh()
      assert.deepEqual(sm.destroyed, [], 'a live turn must not have its session pulled out from under it')
      assert.ok(sm.getSession(sessionId))

      gate.release()
      await settle()

      assert.equal(engine.runningTaskIds.size, 0, 'precondition: the run settled')
      assert.deepEqual(sm.destroyed, [sessionId], 'released as soon as the run settles')
      assert.equal(engine.scheduledSessionIds.size, 0)
    })

    it('keeps the mapping when a task is paused, and resume reuses the same session', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 61_000
      await timers.tick()
      const sessionId = sm.created[0].id

      store.update(task.id, { enabled: false })
      engine.refresh()
      assert.deepEqual(sm.destroyed, [])
      assert.equal(engine.scheduledSessionIds.get(task.id), sessionId, 'a paused task keeps its session')

      store.update(task.id, { enabled: true })
      clock = 200_000
      engine.refresh()
      await timers.tick()
      assert.equal(sm.created.length, 1, 'resume reuses the session instead of stranding one per pause/resume cycle')
      assert.equal(sm.sends.length, 2)
    })

    it('keeps the mapping when a one-time task retires', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'just once', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 3000
      await timers.tick()
      const sessionId = sm.created[0].id
      assert.equal(store.get(task.id).nextRun, null, 'precondition: the one-time task retired')

      assert.deepEqual(sm.destroyed, [], 'the record of what the run did is not thrown away')
      assert.equal(engine.scheduledSessionIds.get(task.id), sessionId)
    })

    it('destroys the session when a PAUSED task is deleted', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 61_000
      await timers.tick()
      const sessionId = sm.created[0].id
      store.update(task.id, { enabled: false })
      engine.refresh()

      store.remove(task.id)
      engine.refresh()

      assert.deepEqual(sm.destroyed, [sessionId])
      assert.equal(engine.scheduledSessionIds.size, 0)
    })

    it('destroys the session when a RETIRED one-time task is deleted', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'just once', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 3000
      await timers.tick()
      const sessionId = sm.created[0].id

      store.remove(task.id)
      engine.refresh()

      assert.deepEqual(sm.destroyed, [sessionId])
      assert.equal(engine.scheduledSessionIds.size, 0)
    })

    it('leaves a live recurring task\'s session alone across unrelated refreshes', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'daily', ...recurring })
      const other = addTask({ prompt: 'other', ...recurring })
      const engine = newEngine({ sessionManager: sm, maxConcurrentRuns: 2 })
      engine.start()
      clock = 61_000
      await timers.tick()
      assert.equal(sm.created.length, 2)

      store.remove(other.id)
      engine.refresh()
      engine.refresh()

      assert.equal(sm.destroyed.length, 1, 'only the deleted task\'s session goes')
      assert.equal(engine.scheduledSessionIds.size, 1)
      assert.ok(engine.scheduledSessionIds.has(task.id))
      clock = 121_000
      await timers.tick()
      assert.equal(sm.created.length, 2, 'the survivor still resumes its session')
    })

    it('a deleted task whose session the operator already closed does not try to destroy it again', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 61_000
      await timers.tick()
      sm.sessions.clear() // the operator closed it

      store.remove(task.id)
      engine.refresh()

      assert.deepEqual(sm.destroyed, [])
      assert.equal(engine.scheduledSessionIds.size, 0, 'the stale mapping is dropped')
    })

    it('a REJECTED async destroy is logged, not thrown, and the mapping is still dropped', async () => {
      const sm = new FakeSessionManager()
      const warnings = []
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm, logger: { ...silentLog, warn: (m) => warnings.push(m) } })
      engine.start()
      clock = 61_000
      await timers.tick()
      sm.lockedDestroyError = new Error('provider teardown failed')

      store.remove(task.id)
      assert.doesNotThrow(() => engine.refresh())
      await settle()

      assert.equal(engine.scheduledSessionIds.size, 0)
      assert.equal(warnings.length, 1, 'the failure is reported once')
      assert.match(warnings[0], /provider teardown failed/)
    })

    it('falls back to the sync destroySession when the manager has no destroySessionLocked', async () => {
      const sm = new FakeSessionManager()
      sm.destroySessionLocked = undefined
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 61_000
      await timers.tick()
      const sessionId = sm.created[0].id

      store.remove(task.id)
      engine.refresh()

      assert.deepEqual(sm.destroyed, [sessionId])
    })

    it('a THROWING sync destroySession neither escapes refresh() nor leaves the mapping behind', async () => {
      const sm = new FakeSessionManager()
      sm.destroySessionLocked = undefined
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 61_000
      await timers.tick()
      sm.destroySession = () => { throw new Error('provider teardown failed') }

      store.remove(task.id)
      assert.doesNotThrow(() => engine.refresh())
      assert.equal(engine.scheduledSessionIds.size, 0)
    })
  })

  // ── SECURITY C1: the engine refuses providers it cannot govern ─────────────
  //
  // The deny mechanism above rides `session_event: permission_request` +
  // `session.respondToPermission`, which exist ONLY where
  // capabilities.inProcessPermissions is true. A hook-routed provider (incl. the
  // daemon DEFAULT) instead goes through hooks/permission-hook.sh → POST
  // /permission → ws-permissions.js, which emits nothing observable and
  // auto-denies after 300s. Firing there would stall five minutes per gated tool
  // call and then record SUCCESS for a turn whose every tool call was refused.

  describe('unsupported (hook-routed) provider is REFUSED', () => {
    /** Fire one task and hand back its stored record. */
    const fireTask = async (input, smOpts = {}) => {
      const sm = new FakeSessionManager(smOpts)
      const task = store.add({ prompt: 'do it', cadence: { kind: 'once', at: 2000 }, ...input })
      const engine = newEngine({ sessionManager: sm })
      const events = []
      engine.on('run-start', (e) => events.push(['start', e.taskId]))
      engine.on('run-end', (e) => events.push(['end', e.status]))
      engine.start()
      clock = 2000
      await timers.tick()
      return { sm, task, record: store.get(task.id), events }
    }

    it('the compiled-in default is schedulable; claude-tui (the default until #8266) is not', () => {
      assert.equal(DEFAULT_PROVIDER, 'claude-sdk')
      assert.equal(scheduledProviderRefusalReason(DEFAULT_PROVIDER, undefined, null), null, 'the default provider must be schedulable')
      const schedulable = listSchedulableProviders()
      assert.ok(schedulable.includes(DEFAULT_PROVIDER))
      assert.ok(!schedulable.includes('claude-tui'), 'a hook-routed provider must stay refused')
      assert.ok(schedulable.includes(SCHEDULABLE_PROVIDER), 'the fixture provider must be schedulable')
    })

    it('refuses an explicitly hook-routed provider and creates NO session', async () => {
      const { sm, record, events } = await fireTask({ target: { provider: 'claude-tui' } })

      assert.equal(sm.created.length, 0, 'a refused task must never create a session')
      assert.equal(sm.sends.length, 0, 'and must never drive a turn')
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.notEqual(record.lastRun.status, 'success')
      assert.match(record.lastRun.error, /claude-tui/)
      assert.match(record.lastRun.error, /permission hook/)
      assert.match(record.lastRun.error, /#7003/, 'the operator needs the pointer to the widening issue')
      // Nothing started, so no run-start — only a refused run-end.
      assert.deepEqual(events, [['end', REFUSED_STATUS]])
    })

    it('passes a saved model as a replay, and names a task whose saved model went unused, once (#7855)', async () => {
      const warns = []
      const sm = new FakeSessionManager()
      const task = store.add({
        name: 'nightly',
        prompt: 'go',
        cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 },
        target: { provider: SCHEDULABLE_PROVIDER, model: 'opus-4-6' },
      })
      const engine = newEngine({ sessionManager: sm, logger: { ...silentLog, warn: (m) => warns.push(m) } })
      engine.start()
      clock = 61_000
      await timers.tick()
      assert.equal(sm.created.length, 1)
      assert.equal(sm.created[0].opts.nameOrigin, 'declared')
      assert.equal(sm.created[0].opts.name, 'nightly')
      assert.equal(sm.created[0].opts.model, 'opus-4-6')
      assert.equal(sm.created[0].opts.modelSource, 'replay', 'a persisted model is a replay, never an explicit request')
      sm.sessions.clear()
      clock = 121_000
      await timers.tick()
      const stale = warns.filter((m) => m.includes(task.id) && m.includes("'opus-4-6'"))
      assert.equal(stale.length, 1, 'logged once, not on every fire')
      assert.match(stale[0], /nightly/)
    })

    it('refuses a task with NO explicit provider when the daemon default is hook-routed', async () => {
      const { sm, record } = await fireTask({ target: { model: 'sonnet' } }, { providerType: 'claude-tui' })
      assert.equal(sm.created.length, 0)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.notEqual(record.lastRun.status, 'success')
      assert.match(record.lastRun.error, /claude-tui/)
    })

    it('the refusal names the daemon DEFAULT clause when the resolved default is hook-routed (#8279)', async () => {
      const { record } = await fireTask({}, { providerType: 'claude-tui' })
      assert.match(record.lastRun.error, /daemon DEFAULT/)
    })

    it('an explicit refused provider that is NOT the daemon default gets no DEFAULT clause (#8279)', async () => {
      const { record } = await fireTask({ target: { provider: 'gemini' } }, { providerType: 'claude-tui' })
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.match(record.lastRun.error, /gemini/)
      assert.doesNotMatch(record.lastRun.error, /daemon DEFAULT/)
    })

    it('refuses a task with no target at all when the daemon default is hook-routed', async () => {
      const { sm, record } = await fireTask({}, { providerType: 'claude-tui' })
      assert.equal(sm.created.length, 0)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
    })

    it('fires a task with no target at all on the compiled-in default (claude-sdk, #8266)', async () => {
      const { sm, record } = await fireTask({})
      assert.equal(record.lastRun.status, 'success')
      assert.equal(sm.created.length, 1)
    })

    it('refuses an unknown provider name rather than crashing', async () => {
      const { sm, record } = await fireTask({ target: { provider: 'not-a-real-provider' } })
      assert.equal(sm.created.length, 0)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.match(record.lastRun.error, /unknown provider/)
    })

    // createSession resolves the provider as `provider || this._providerType`, so a
    // task with no provider must be judged against the DAEMON's configured default,
    // not against the compiled-in one.

    it('fires a provider-less task when the MANAGER default is supported', async () => {
      const { sm, record } = await fireTask({ target: {} }, { providerType: SCHEDULABLE_PROVIDER })
      assert.equal(record.lastRun.status, 'success')
      assert.equal(sm.created.length, 1)
    })

    it('refuses a provider-less task when the MANAGER default is hook-routed', async () => {
      const { sm, record } = await fireTask({ target: {} }, { providerType: 'gemini' })
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.match(record.lastRun.error, /gemini/)
      assert.equal(sm.created.length, 0)
    })

    it('a refused recurring task advances instead of hot-looping every tick', async () => {
      const sm = new FakeSessionManager()
      const task = store.add({
        prompt: 'hourly',
        cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 },
        target: { provider: 'claude-tui' },
      })
      const engine = newEngine({ sessionManager: sm })
      engine.start()

      clock = 61_000
      await timers.tick()
      assert.equal(store.get(task.id).lastRun.status, REFUSED_STATUS)
      assert.equal(store.get(task.id).nextRun, 121_000, 'the refusal advances the schedule')
      assert.equal(timers.armedDelay, MINUTE, 'and does not arm a 0ms spin')
      assert.equal(sm.created.length, 0)
    })

    it('scheduledProviderRefusalReason: supported providers pass, everything else is named', () => {
      assert.equal(scheduledProviderRefusalReason('claude-sdk', undefined, null), null)
      assert.equal(scheduledProviderRefusalReason('claude-byok', undefined, null), null)
      for (const hookRouted of ['claude-tui', 'claude-cli', 'gemini']) {
        const reason = scheduledProviderRefusalReason(hookRouted, undefined, null)
        assert.ok(reason, `${hookRouted} must be refused`)
        assert.match(reason, new RegExp(hookRouted))
      }
      assert.match(scheduledProviderRefusalReason('', undefined, null), /no provider could be resolved/)
      assert.match(scheduledProviderRefusalReason(null, undefined, null), /no provider could be resolved/)
      assert.match(scheduledProviderRefusalReason(undefined, undefined, null), /no provider could be resolved/)
      // Reads the capability off the registry, not a hardcoded name list.
      const fake = () => ({ capabilities: { inProcessPermissions: true } })
      assert.equal(scheduledProviderRefusalReason('anything', fake, null), null)
    })

    it('scheduledProviderRefusalReason: the DEFAULT clause follows the passed daemon default, not the constant (#8279)', () => {
      assert.match(scheduledProviderRefusalReason('claude-tui', undefined, 'claude-tui'), /daemon DEFAULT/)
      // the compiled default is schedulable: no refusal, so no clause, however it is passed
      assert.equal(scheduledProviderRefusalReason(DEFAULT_PROVIDER, undefined, DEFAULT_PROVIDER), null)
      // a refused provider that is not the daemon default
      assert.doesNotMatch(scheduledProviderRefusalReason('gemini', undefined, 'claude-tui'), /daemon DEFAULT/)
      // null = no resolved default known: never claimed
      assert.doesNotMatch(scheduledProviderRefusalReason('claude-tui', undefined, null), /daemon DEFAULT/)
      // omitting the argument is a loud error, not a silently missing clause
      assert.throws(() => scheduledProviderRefusalReason('claude-tui'), TypeError)
      assert.throws(() => scheduledProviderRefusalReason('claude-tui', undefined, undefined), /scheduledProviderRefusalReason/)
    })

    it('the refusal reason fits the 500-char record cap, pointer and all', () => {
      const reason = scheduledProviderRefusalReason('claude-tui', undefined, 'claude-tui')
      assert.ok(reason.length <= 500, `refusal reason is ${reason.length} chars — it would be truncated`)
    })
  })

  // ── SECURITY C1b: `success` is never reported for a run that did not run ───

  describe('no false success', () => {
    it('a run whose tool call was denied is NOT success', async () => {
      const sm = new FakeSessionManager({ permissionRequest: { requestId: 'req-1', toolName: 'Bash' } })
      const task = addTask({ prompt: 'rm things', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 2000
      await timers.tick()

      const record = store.get(task.id)
      assert.notEqual(record.lastRun.status, 'success', 'a blocked run must never report success')
      assert.equal(record.lastRun.status, 'error')
      assert.deepEqual(sm.responded, [['req-1', 'deny']])
    })

    it('a permission prompt we could not even ANSWER still fails the run', async () => {
      // A prompt with no requestId cannot be answered. The engine used to bail out
      // of the handler before marking the run blocked, so the prompt went
      // unanswered AND the run reported success — the worst failure mode here.
      const sm = new FakeSessionManager({ permissionRequest: { toolName: 'Bash' } })
      const task = addTask({ prompt: 'rm things', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 2000
      await timers.tick()

      assert.deepEqual(sm.responded, [], 'there was no requestId to answer')
      const record = store.get(task.id)
      assert.notEqual(record.lastRun.status, 'success', 'an unanswerable prompt must not read as success')
      assert.equal(record.lastRun.status, 'error')
      assert.match(record.lastRun.error, /permission required/)
    })

    it('only the four real outcomes, `refused` and `interrupted` survive; anything else is error', async () => {
      const statuses = []
      for (const outcome of [
        { status: 'success' }, { status: 'timeout' }, { status: 'skipped' },
        { status: REFUSED_STATUS }, { status: INTERRUPTED_STATUS },
        { status: 'weird' }, {}, null,
      ]) {
        const task = addTask({ prompt: 'p', cadence: { kind: 'once', at: 2000 } })
        const engine = newEngine({ runTask: async () => outcome })
        engine.start()
        clock = 2000
        await timers.tick()
        statuses.push(store.get(task.id).lastRun.status)
        engine.destroy()
      }
      assert.deepEqual(statuses, ['success', 'timeout', 'skipped', REFUSED_STATUS, INTERRUPTED_STATUS, 'error', 'error', 'error'])
    })
  })

  // ── #7009: a denied permission frees the concurrency slot IMMEDIATELY ───────

  describe('interrupted turn settles promptly (#7009)', () => {
    it('a denied permission finishes the run at once instead of burning runTimeoutMs', async () => {
      // The real abort surface: interrupt() emits `stopped`, never a result/error.
      // Before TurnDriver treated `stopped` as terminal, driveTurn stayed pending
      // for the whole runTimeoutMs window (15 min in production), holding the
      // single concurrency slot even though the outcome was already decided.
      const sm = new FakeSessionManager({
        permissionRequest: { requestId: 'req-1', toolName: 'Bash' },
        interruptEmitsStopped: true,
      })
      const task = addTask({ prompt: 'rm things', cadence: { kind: 'once', at: 2000 } })
      // A real-timer watchdog well above the wall-clock budget asserted below.
      const engine = newEngine({ sessionManager: sm, runTimeoutMs: 5_000 })
      engine.start()

      clock = 2000
      await timers.tick()

      assert.deepEqual(sm.responded, [['req-1', 'deny']])
      assert.equal(sm.interrupted.length, 1)
      // THE liveness assertion: the outcome is already RECORDED. With `stopped`
      // ignored, driveTurn is still pending here and lastRun stays null until the
      // watchdog fires — the slot held for the whole window.
      const record = store.get(task.id)
      assert.ok(record.lastRun, 'the interrupted run must be recorded already, not left pending until runTimeoutMs')
      // (#7041: a wall-clock "settled within 2s" line stood here. `runTimeoutMs`
      // rides the FAKE clock, so it could never be what failed — `record.lastRun`
      // above is the load-bearing assertion and the only one that can go red.)
      // ...and the outcome is still the VISIBLE blocked failure. Settling faster
      // must never turn an interrupted run into a completed one.
      assert.notEqual(record.lastRun.status, 'success', 'an interrupted run must never report success')
      assert.equal(record.lastRun.status, 'error')
      assert.match(record.lastRun.error, /permission required for Bash/)
      assert.equal(record.lastRun.sessionId, 'sess-1')
    })

    it('an operator Stop on a scheduled run records `interrupted`, not a generic error (#7038)', async () => {
      // No permission prompt at all — the turn is simply interrupted (what a Stop
      // from the dashboard does). `runState.blocked` is unset here, so the outcome
      // rides entirely on TurnDriver's TURN_STOPPED rejection. If `stopped` were
      // treated as a normal completion this would read as `success`.
      //
      // #7038: it must also not read as `error`. A deliberate Stop and a provider
      // crash were recorded identically — same status, and the only difference was
      // a free-text `error` string nothing keys on — so an operator scanning the
      // registry could not tell "I stopped this" from "this blew up".
      const sm = new FakeSessionManager({ interruptEmitsStopped: true, stopAfterSend: true })
      const task = addTask({ prompt: 'long job', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm, runTimeoutMs: 5_000 })
      engine.start()

      clock = 2000
      await timers.tick()

      assert.equal(sm.interrupted.length, 1)
      const record = store.get(task.id)
      assert.ok(record.lastRun, 'the stopped run must be recorded already, not left pending until runTimeoutMs')
      // (No wall-clock bound — see the previous test; `record.lastRun` is the assertion.)
      assert.notEqual(record.lastRun.status, 'success', 'a stopped run did not do the work — never success')
      assert.equal(record.lastRun.status, INTERRUPTED_STATUS, 'a deliberate Stop gets its OWN status, not the crash bucket')
      assert.notEqual(record.lastRun.status, 'error', 'an operator Stop is not a provider failure')
      assert.match(record.lastRun.error, /interrupted/)
    })

    it('a permission-BLOCKED interrupt stays `error` — only a bare Stop is `interrupted` (#7038)', async () => {
      // The precedence that must not invert. The engine denies an unattended
      // permission prompt and THEN interrupts the turn, so the same TURN_STOPPED
      // rejection arrives on both paths. That one is a real failure: the agent
      // needed permission nobody could grant and its tool call was refused, which
      // is the worst-outcome case this engine exists to make visible. Only a Stop
      // with no permission activity at all (`runState.blocked` unset) is benign.
      //
      // If the TURN_STOPPED mapping were placed ABOVE the `runState.blocked`
      // check, every denied-permission run would quietly re-tag itself from a
      // `bad` ERROR to a `warn` INTERRUPTED — a strictly worse regression than
      // the bug #7038 fixes.
      const sm = new FakeSessionManager({
        permissionRequest: { requestId: 'req-1', toolName: 'Bash' },
        interruptEmitsStopped: true,
      })
      const task = addTask({ prompt: 'rm things', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm, runTimeoutMs: 5_000 })
      engine.start()
      clock = 2000
      await timers.tick()

      assert.deepEqual(sm.responded, [['req-1', 'deny']])
      const record = store.get(task.id)
      assert.equal(record.lastRun.status, 'error', 'a denied permission is a real failure, not a benign stop')
      assert.notEqual(record.lastRun.status, INTERRUPTED_STATUS)
      assert.match(record.lastRun.error, /permission required for Bash/)
    })

    // ── #7037: the SYMPTOM, not the proxy ────────────────────────────────────
    //
    // Both tests above assert `record.lastRun` is non-null by the time the fire
    // settles. That is a good proxy for "the concurrency slot was released", but
    // it is only a proxy: a change that settled the promise while leaving the
    // run registered in `_running` keeps both of them green and reintroduces the
    // reported bug verbatim.
    //
    // The user-visible #7009 symptom was starvation — `_running.size >=
    // _maxConcurrentRuns` shedding every other due task with `concurrency cap
    // reached (…)` for the whole `runTimeoutMs` window (15 min in production)
    // after ONE denied permission. These two tests pin that directly: the first
    // proves a second due task fires once the interrupted run settles, and the
    // second proves the counterfactual — that it genuinely starves when the slot
    // is not released, so the first test cannot pass for free.

    it('a SECOND due task fires once the interrupted run frees the slot', async () => {
      const sm = new FakeSessionManager({
        permissionRequest: { requestId: 'req-1', toolName: 'Bash' },
        interruptEmitsStopped: true,
      })
      const first = addTask({ prompt: 'first', cadence: { kind: 'once', at: 2000 } })
      const second = addTask({ prompt: 'second', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm, runTimeoutMs: 5_000, maxConcurrentRuns: 1 })
      const skips = []
      engine.on('run-skip', (e) => skips.push(e))
      engine.start()

      clock = 2000
      await timers.tick()

      // POSITIVE CONTROL. The cap really did engage on this tick, and `second`
      // really was shed by it. Without these four assertions the test would pass
      // for free in every world that never exercises slot RELEASE at all: a cap
      // that was ignored, two tasks that were not due together, or a `second`
      // that simply ran in parallel would each still leave `second.lastRun`
      // populated at the end.
      assert.deepEqual(skips.map((e) => e.taskId), [second.id], 'the second task must be shed by the cap on this tick')
      assert.match(skips[0].reason, /concurrency cap reached/)
      assert.equal(store.get(second.id).lastRun, null, 'a shed task persists nothing — it is still due')
      assert.equal(sm.created.length, 1, 'only one session may exist under a cap of 1')

      // The interrupted run settled AND gave the slot back. `armedDelay === 0`
      // is the direct read on `_running`: while a run is still registered,
      // _armNextTick skips the due-scan entirely and sleeps the full max-sleep
      // (the `does not busy-spin while at capacity` test pins that behaviour).
      assert.equal(store.get(first.id).lastRun.status, 'error')
      assert.equal(engine.runningTaskIds.size, 0, 'the interrupted run must not stay registered as in-flight')
      assert.equal(timers.armedDelay, 0, 'a freed slot must re-arm immediately for the still-due second task')

      // THE assertion #7037 asks for: the second task actually FIRES, in the
      // same evaluation window, rather than being shed again.
      await timers.tick()

      const secondRecord = store.get(second.id)
      assert.ok(secondRecord.lastRun, 'the second due task must fire once the slot frees, not starve for runTimeoutMs')
      assert.notEqual(secondRecord.lastRun.status, 'skipped', 'it must be a real run, not a persisted skip')
      assert.ok(
        !/concurrency cap/.test(secondRecord.lastRun.error || ''),
        `the second task was recorded as a cap skip instead of running: ${secondRecord.lastRun.error}`,
      )
      // ...and it drove a turn of its very own, rather than being credited with
      // the first task's session.
      assert.equal(sm.created.length, 2, 'the second task must get its own session')
      assert.deepEqual(sm.sends.map((s) => s.prompt), ['first', 'second'])
      assert.notEqual(secondRecord.lastRun.sessionId, store.get(first.id).lastRun.sessionId)
    })

    it('...and starves indefinitely while the slot is NOT released (the counterfactual)', async () => {
      // Hold the slot open and the second task is re-shed on every tick with
      // `lastRun` never written — exactly the state one denied permission left
      // the engine in before #7033, and exactly what the previous test's final
      // assertions would be reading if the slot were not released. This is what
      // makes that test's green mean something.
      const first = addTask({ prompt: 'first', cadence: { kind: 'once', at: 2000 } })
      const second = addTask({ prompt: 'second', cadence: { kind: 'once', at: 2000 } })
      let release
      const gate = new Promise((r) => { release = r })
      const runTask = mockRunner(() => gate)
      const engine = newEngine({ runTask: runTask.fn, maxConcurrentRuns: 1 })
      const skips = []
      engine.on('run-skip', (e) => skips.push(e.taskId))
      engine.start()

      clock = 2000
      await timers.tick()
      await timers.tick()
      await timers.tick()

      assert.equal(runTask.calls.length, 1, 'a held slot admits nobody else')
      assert.deepEqual([...new Set(skips)], [second.id], 'only the second task is shed')
      assert.ok(skips.length >= 2, `the second task must be re-shed on every tick while the slot is held (got ${skips.length})`)
      assert.equal(store.get(second.id).lastRun, null, 'a starved task never records a run at all')
      // ...and it is FIRST that holds it. `assert.ok(first.id)` stood here, which
      // is true of every task the store ever returns and so could not fail — the
      // same never-fires assertion this PR removed from the parity guard. Naming
      // the holder is the claim actually worth pinning: it rules out the mirror
      // world where `second` won the slot and `first` was the one shed, which
      // every other assertion above is equally happy with.
      assert.deepEqual([...engine.runningTaskIds], [first.id], 'the FIRST run is the one holding the only slot')
      assert.equal(runTask.calls[0].task.id, first.id, 'and it is the run that was actually started')

      // Release it and the starvation ends on the next tick — the same
      // transition the interrupted run must make on its own.
      release({ status: 'success' })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      assert.equal(timers.armedDelay, 0, 'the freed slot re-arms for the still-due task')
      await timers.tick()
      assert.equal(runTask.calls.length, 2, 'and the second task fires the instant the slot frees')
      assert.ok(store.get(second.id).lastRun, 'its outcome is recorded once it actually runs')
    })
  })

  // ── SECURITY C2: cwd confinement is enforced ON THIS PATH ──────────────────
  //
  // The store only trims the cwd string and createSession only statSync's it, so
  // the real allowlist (validateCwdAllowed) is handler-only. A task definition is
  // a user-writable JSON file, so without this gate a hand-edited target.cwd
  // reaches a session the dashboard would have rejected. (#7005 moves the check
  // into createSession centrally; here it is wired the way build-manager.js does.)

  describe('cwd allowlist', () => {
    /** Fire one task at `cwd` with the DEFAULT (real) validator wiring. */
    const fireWithCwd = async (cwd) => {
      const sm = new FakeSessionManager()
      const task = store.add({
        prompt: 'read secrets',
        cadence: { kind: 'once', at: 2000 },
        target: { provider: SCHEDULABLE_PROVIDER, cwd },
      })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 2000
      await timers.tick()
      return { sm, record: store.get(task.id) }
    }

    it('refuses the filesystem root', async () => {
      const { sm, record } = await fireWithCwd('/')
      assert.equal(sm.created.length, 0, 'no session may be created for a disallowed cwd')
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.notEqual(record.lastRun.status, 'success')
      assert.match(record.lastRun.error, /working directory \/ is not allowed/)
    })

    it('refuses a credential directory (~/.ssh)', async () => {
      const ssh = join(fakeHome, '.ssh')
      mkdirSync(ssh, { recursive: true })
      const { sm, record } = await fireWithCwd(ssh)
      assert.equal(sm.created.length, 0)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.match(record.lastRun.error, /credential\/config directories/)
    })

    it("refuses chroxy's own state directory (~/.chroxy)", async () => {
      const chroxy = join(fakeHome, '.chroxy')
      mkdirSync(chroxy, { recursive: true })
      const { sm, record } = await fireWithCwd(chroxy)
      assert.equal(sm.created.length, 0)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.match(record.lastRun.error, /credential\/config directories/)
    })

    it('refuses a cwd that does not exist', async () => {
      const { sm, record } = await fireWithCwd(join(fakeHome, 'nope', 'gone'))
      assert.equal(sm.created.length, 0)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
    })

    it('still fires for an allowed cwd', async () => {
      const { sm, record } = await fireWithCwd(allowedCwd)
      assert.equal(sm.created.length, 1, 'an allowed cwd must not be blocked')
      assert.equal(sm.created[0].opts.cwd, allowedCwd)
      assert.equal(record.lastRun.status, 'success')
    })

    it('consults validateCwdAllowed itself (not a private re-implementation)', async () => {
      // The spy DELEGATES to the real exported function, so this asserts both that
      // the engine consults the check and that the check it consults is the real one.
      const seen = []
      const sm = new FakeSessionManager()
      const denied = store.add({
        prompt: 'p', cadence: { kind: 'once', at: 2000 },
        target: { provider: SCHEDULABLE_PROVIDER, cwd: join(fakeHome, '.aws') },
      })
      mkdirSync(join(fakeHome, '.aws'), { recursive: true })
      const engine = newEngine({
        sessionManager: sm,
        validateCwd: (cwd) => {
          seen.push(cwd)
          return validateCwdAllowed(cwd, enabledConfig)
        },
      })
      engine.start()
      clock = 2000
      await timers.tick()

      assert.deepEqual(seen, [join(fakeHome, '.aws')], 'the engine must consult the validator with the task cwd')
      assert.equal(store.get(denied.id).lastRun.status, REFUSED_STATUS)
      assert.equal(sm.created.length, 0)
    })

    it('validates the cwd createSession would DEFAULT to when the task sets none', async () => {
      const sm = new FakeSessionManager({ providerType: SCHEDULABLE_PROVIDER, defaultCwd: '/' })
      const task = store.add({ prompt: 'p', cadence: { kind: 'once', at: 2000 }, target: {} })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 2000
      await timers.tick()

      assert.equal(sm.created.length, 0, 'a disallowed DEFAULT cwd must be caught too')
      assert.equal(store.get(task.id).lastRun.status, REFUSED_STATUS)
      assert.match(store.get(task.id).lastRun.error, /working directory \//)
    })

    it('fails CLOSED when the validator itself throws', async () => {
      const sm = new FakeSessionManager()
      const task = store.add({
        prompt: 'p', cadence: { kind: 'once', at: 2000 },
        target: { provider: SCHEDULABLE_PROVIDER, cwd: allowedCwd },
      })
      const engine = newEngine({
        sessionManager: sm,
        validateCwd: () => { throw new Error('stat exploded') },
      })
      engine.start()
      clock = 2000
      await timers.tick()

      assert.equal(sm.created.length, 0, 'a throwing validator must not fall through to allowed')
      assert.equal(store.get(task.id).lastRun.status, REFUSED_STATUS)
      assert.match(store.get(task.id).lastRun.error, /could not be validated/)
    })
  })

  // ── SECURITY C3: the clamp is re-asserted on a REUSED session ──────────────
  //
  // Scheduled sessions are deliberately kept alive and reused, and
  // set_permission_mode accepts `auto` on any session — even mid-turn. Without
  // re-asserting per fire, ONE manual flip to Auto would put every subsequent
  // unattended fire of that task into bypass, indefinitely, each recorded success.

  describe('permission mode re-clamped on session reuse', () => {
    const recurring = { cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } }

    it('re-clamps a session an operator flipped to auto, before the next fire', async () => {
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()

      clock = 61_000
      await timers.tick()
      const sessionId = sm.created[0].id
      const session = sm.getSession(sessionId).session
      assert.equal(session.permissionMode, 'approve')

      // The operator opens the kept-alive scheduled session and flips it to Auto.
      session.permissionMode = 'auto'

      clock = 121_000
      await timers.tick()

      assert.equal(sm.created.length, 1, 'the session is still reused')
      assert.equal(session.permissionMode, 'approve', 'the flip must not survive into the next fire')
      assert.deepEqual(sm.modeSets, [[sessionId, 'approve']], 're-asserted through the provider setter')
      assert.equal(sm.sends.length, 2)
      assert.equal(sm.sends[1].permissionMode, 'approve', 'the second turn ran at the clamped mode, not bypass')
      assert.equal(store.get(task.id).lastRun.status, 'success')
    })

    it('REFUSES the fire when the clamp cannot be asserted', async () => {
      // A session that rejects the switch (BaseSession refuses a non-`auto` change
      // mid-turn) must not be driven: better a visible refusal than an unattended
      // turn at an unverified permission mode.
      const sm = new FakeSessionManager()
      const task = addTask({ prompt: 'daily', ...recurring })
      const engine = newEngine({ sessionManager: sm })
      engine.start()

      clock = 61_000
      await timers.tick()
      const session = sm.getSession(sm.created[0].id).session
      assert.equal(sm.sends.length, 1)

      // Flipped to auto AND now refusing to change back.
      session.permissionMode = 'auto'
      sm._refuseModeChange = true

      clock = 121_000
      await timers.tick()

      assert.equal(sm.sends.length, 1, 'the fire must be SKIPPED, not run in bypass')
      assert.equal(session.permissionMode, 'auto', 'and the mode was genuinely not re-clampable')
      const record = store.get(task.id)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.notEqual(record.lastRun.status, 'success')
      assert.match(record.lastRun.error, /could not be re-clamped to 'approve'/)
      assert.match(record.lastRun.error, /unverified permission mode/)
    })

    it('a task pinned to plan stays on plan across reuse', async () => {
      const sm = new FakeSessionManager()
      addTask({ prompt: 'review', ...recurring, target: { provider: SCHEDULABLE_PROVIDER, permissionMode: 'plan' } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()

      clock = 61_000
      await timers.tick()
      const session = sm.getSession(sm.created[0].id).session
      assert.equal(session.permissionMode, 'plan')
      session.permissionMode = 'auto'

      clock = 121_000
      await timers.tick()
      assert.equal(session.permissionMode, 'plan', 're-clamped to the task\'s own allowed mode')
      assert.equal(sm.sends[1].permissionMode, 'plan')
    })

    it('verifies the mode on a freshly created session too', async () => {
      // A provider that ignores the createSession permissionMode option must not
      // get an unattended turn either.
      const sm = new FakeSessionManager({ refuseModeChange: true })
      const originalCreate = sm.createSession.bind(sm)
      sm.createSession = (opts) => {
        const id = originalCreate({ ...opts, permissionMode: 'auto' }) // provider ignores the clamp
        return id
      }
      const task = addTask({ prompt: 'p', cadence: { kind: 'once', at: 2000 } })
      const engine = newEngine({ sessionManager: sm })
      engine.start()
      clock = 2000
      await timers.tick()

      assert.equal(sm.sends.length, 0, 'no turn may be driven at an unverified mode')
      assert.equal(store.get(task.id).lastRun.status, REFUSED_STATUS)
    })
  })

  // ── quarantine is VISIBLE ──────────────────────────────────────────────────

  describe('quarantine visibility', () => {
    it('records the quarantine on the task, emits it, and exposes it', async () => {
      const task = addTask({ prompt: 'unrecordable', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      // The run's own outcome fails to persist (a storage blip), but the
      // quarantine write that follows succeeds.
      const realUpdate = store.update.bind(store)
      let calls = 0
      store.update = (id, patch) => {
        calls += 1
        if (calls === 1) throw new Error('disk on fire')
        return realUpdate(id, patch)
      }

      const engine = newEngine({ runTask: async () => ({ status: 'success' }) })
      const quarantines = []
      engine.on('task-quarantined', (e) => quarantines.push(e))
      engine.start()

      clock = 61_000
      await timers.tick()

      // Visible on the ENGINE...
      assert.deepEqual([...engine.quarantinedTaskIds], [task.id])
      assert.equal(quarantines.length, 1)
      assert.equal(quarantines[0].taskId, task.id)
      assert.match(quarantines[0].reason, /could not be recorded/)
      // ...and on the TASK, so a registry reader no longer sees a stale healthy run.
      const record = store.get(task.id)
      assert.equal(record.lastRun.status, REFUSED_STATUS)
      assert.match(record.lastRun.error, /quarantined until daemon restart/)
      assert.notEqual(record.lastRun.status, 'success')
    })

    it('still surfaces the quarantine when the store is entirely unwritable', async () => {
      const task = addTask({ prompt: 'unrecordable', cadence: { kind: 'interval', everyMs: MINUTE, anchor: 1000 } })
      store.update = () => { throw new Error('disk on fire') }

      const runTask = mockRunner()
      const engine = newEngine({ runTask: runTask.fn })
      const quarantines = []
      engine.on('task-quarantined', (e) => quarantines.push(e))
      engine.start()

      clock = 61_000
      await timers.tick()

      assert.equal(runTask.calls.length, 1)
      assert.deepEqual([...engine.quarantinedTaskIds], [task.id])
      assert.equal(quarantines.length, 1, 'the event is the fallback when nothing can be written')

      // ...and it does not hot-loop or re-emit.
      await timers.tick()
      await timers.tick()
      assert.equal(runTask.calls.length, 1)
      assert.equal(quarantines.length, 1)
    })
  })
})

/** Records each call; optional impl supplies the outcome. */
function mockRunner(impl) {
  const calls = []
  return {
    calls,
    fn: async (task, ctx) => {
      calls.push({ task, ctx })
      if (typeof impl === 'function') return await impl(task, ctx)
      return { status: 'success' }
    },
  }
}

/**
 * A fake SessionManager: an EventEmitter with createSession/getSession, whose
 * sessions script the turn's events. No provider, no subprocess, no PTY.
 */
class FakeSessionManager extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {object} [opts.permissionRequest] - a permission_request payload to emit mid-turn
   * @param {string} [opts.providerType] - the daemon default provider (what createSession falls back to)
   * @param {string} [opts.defaultCwd] - the cwd createSession falls back to
   * @param {boolean} [opts.refuseModeChange] - model a session that REJECTS setPermissionMode
   *   (what BaseSession does for a non-`auto` switch while a turn is in flight): the
   *   setter is a no-op and `permissionMode` keeps its old value.
   * @param {boolean} [opts.interruptEmitsStopped] - model SdkSession's REAL interrupt
   *   path (#4881/#7009): the turn is left live by sendMessage, and `interrupt()`
   *   ends it with `stopped` — never a `result` and never an `error`. The default
   *   fake instead completes every turn with a `result`, which cannot exercise the
   *   interrupted-turn settle at all.
   * @param {boolean} [opts.stopAfterSend] - model an OPERATOR Stop landing on a
   *   scheduled turn: the session interrupts itself right after the send, with no
   *   permission prompt involved.
   */
  constructor({ permissionRequest = null, providerType = undefined, defaultCwd = undefined, refuseModeChange = false, interruptEmitsStopped = false, stopAfterSend = false } = {}) {
    super()
    installTurnDrivenRegistry(this)
    this.sessions = new Map()
    this.created = []
    this.destroyed = []
    this.sends = []
    this.responded = []
    this.respondedBy = [] // #9119: who each answer claims to come from
    this.interrupted = []
    this.modeSets = []
    this.scheduledTaskStore = null
    this._permissionRequest = permissionRequest
    this._refuseModeChange = refuseModeChange
    this._interruptEmitsStopped = interruptEmitsStopped
    this._stopAfterSend = stopAfterSend
    this._seq = 0
    if (providerType !== undefined) this.providerType = providerType
    if (defaultCwd !== undefined) this.defaultCwd = defaultCwd
  }

  createSession(opts) {
    const id = `sess-${++this._seq}`
    this.created.push({ id, opts })
    const session = {
      // BaseSession exposes the live mode on the public `permissionMode` field and
      // seeds it from the ctor opt (base-session.js:313) — the fake mirrors that,
      // because the engine's re-clamp proves the mode by READING it back.
      permissionMode: opts?.permissionMode || 'approve',
      setPermissionMode: (mode) => {
        this.modeSets.push([id, mode])
        // BaseSession returns false (and changes nothing) when the switch is
        // refused; the engine must not treat the call as evidence.
        if (this._refuseModeChange) return false
        session.permissionMode = mode
        return true
      },
      respondToPermission: (requestId, decision, _edited, _reason, _scope, resolvedBy) => { this.responded.push([requestId, decision]); this.respondedBy.push(resolvedBy) },
      interrupt: async () => {
        this.interrupted.push(id)
        // The real SDK abort surface: `stopped`, with no result and no error.
        if (this._interruptEmitsStopped) {
          this.emit('session_event', { sessionId: id, event: 'stopped', data: {} })
        }
      },
      sendMessage: async (prompt) => {
        this.sends.push({ id, prompt, permissionMode: session.permissionMode })
        // TurnDriver registers its accumulator synchronously before sendMessage,
        // so emitting inline is safe.
        if (this._permissionRequest) {
          this.emit('session_event', { sessionId: id, event: 'permission_request', data: this._permissionRequest })
        }
        // Leave the turn LIVE when interrupt() is the thing that ends it — the
        // synchronous permission_request above already triggered the deny +
        // interrupt, so emitting a result here would settle a turn the engine has
        // already aborted.
        if (this._stopAfterSend) { await session.interrupt(); return }
        if (this._interruptEmitsStopped) return
        this.emit('session_event', { sessionId: id, event: 'result', data: { cost: 0, duration: 1 } })
      },
    }
    this.sessions.set(id, { session, name: opts?.name, cwd: opts?.cwd, createdAt: Date.now() })
    return id
  }

  getSession(id) {
    return this.sessions.get(id) || null
  }

  /**
   * Mirrors SessionManager.destroySessionLocked: async, and the entry is hidden
   * from getSession() immediately. `lockedDestroyError` models a failing teardown.
   */
  destroySessionLocked(id) {
    if (!this.sessions.has(id)) return Promise.resolve(false)
    this.destroyed.push(id)
    this.sessions.delete(id)
    if (this.lockedDestroyError) return Promise.reject(this.lockedDestroyError)
    return Promise.resolve(true)
  }

  /** Mirrors SessionManager.destroySession: false (no throw) for an unknown id. */
  destroySession(id) {
    if (!this.sessions.has(id)) return false
    this.destroyed.push(id)
    this.sessions.delete(id)
    return true
  }
}
