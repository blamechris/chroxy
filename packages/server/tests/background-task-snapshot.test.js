import { describe, it, after, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliSession } from '../src/cli-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { BACKGROUND_SNAPSHOT_GRACE_MS, BACKGROUND_SNAPSHOT_LATE_SLACK_MS } from '../src/base-session.js'
import { parseBackgroundTasksSnapshot } from '../src/background-task-snapshot.js'

/**
 * #7397 -- Claude Code's full-list `background_tasks_changed` system event ends
 * tracked background agents and shells it no longer names, on both claude-cli
 * and claude-sdk. All stream lines below are synthetic, built from the shape
 *
 *   { type: 'system', subtype: 'background_tasks_changed',
 *     tasks: [{ task_id, task_type, description }] }
 *
 * This is NOT chroxy's own claude-tui `background_tasks_changed` session event.
 */

const AGENT_TOOL = 'toolu_agent_1'
const AGENT_TASK = 'a960d63aeb85307cc'
const SHELL_TASK = 'b0xkho5w0'
const FG_TOOL = 'toolu_fg_1'
const FG_TASK = 'fg00000001'

const list = (tasks) => ({ type: 'system', subtype: 'background_tasks_changed', tasks })
const agentEntry = (id = AGENT_TASK) => ({ task_id: id, task_type: 'local_agent', description: 'Probe sleep test' })
const shellEntry = (id = SHELL_TASK) => ({ task_id: id, task_type: 'local_bash', description: 'Sleep 45 seconds in background' })
const agentStarted = (toolUseId, taskId, background = true) => ({
  type: 'system',
  subtype: 'task_started',
  task_id: taskId,
  tool_use_id: toolUseId,
  task_type: 'local_agent',
  description: 'Probe sleep test',
  ...(background ? { is_backgrounded: true } : {}),
})

describe('parseBackgroundTasksSnapshot (#7397)', () => {
  it('collects every task_id whatever its task_type', () => {
    const snap = parseBackgroundTasksSnapshot(list([
      agentEntry('a1'), shellEntry('s1'), { task_id: 'w1', task_type: 'local_workflow' },
    ]))
    assert.deepEqual([...snap.taskIds].sort(), ['a1', 's1', 'w1'])
  })

  it('accepts a null or absent parent_tool_use_id and rejects a set one', () => {
    assert.ok(parseBackgroundTasksSnapshot({ ...list([]), parent_tool_use_id: null }))
    assert.ok(parseBackgroundTasksSnapshot(list([])))
    assert.equal(parseBackgroundTasksSnapshot({ ...list([]), parent_tool_use_id: 'toolu_sub' }), null)
  })

  it('treats an empty list as well formed', () => {
    const snap = parseBackgroundTasksSnapshot(list([]))
    assert.equal(snap.taskIds.size, 0)
  })

  for (const [name, data] of [
    ['null', null],
    ['no tasks', { type: 'system', subtype: 'background_tasks_changed' }],
    ['tasks not an array', { tasks: { task_id: 'a', task_type: 'local_agent' } }],
    ['entry not an object', { tasks: ['a1'] }],
    ['entry without task_id', { tasks: [{ task_type: 'local_agent' }] }],
    ['entry with empty task_id', { tasks: [{ task_id: '', task_type: 'local_agent' }] }],
    ['entry with numeric task_id', { tasks: [{ task_id: 7, task_type: 'local_agent' }] }],
    ['entry without task_type', { tasks: [agentEntry('a1'), { task_id: 's1' }] }],
  ]) {
    it(`rejects the whole list: ${name}`, () => {
      assert.equal(parseBackgroundTasksSnapshot(data), null)
    })
  }
})

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'bg-snapshot-test-'))
  return join(_tmp, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => {
  if (_tmp) rmSync(_tmp, { recursive: true, force: true })
})

const GRACE = BACKGROUND_SNAPSHOT_GRACE_MS

function trackedState(session) {
  return {
    agents: [...session._activeAgents.keys()].sort(),
    shells: session.getTrackedBackgroundShellIds().sort(),
  }
}

/**
 * A scenario is an array of steps run against one session:
 *   - a message object         : delivered on the provider's stream
 *   - { advance: ms }          : time passes (mock clock)
 *   - { observe: 'label' }     : record tracked state and the events so far
 *   - { run: (session, clock) => void } : do something directly, at that point
 *     in the stream (claude-sdk's background work is gone once its turn has
 *     ended, so anything that needs tracked work must happen inside the turn)
 *
 * claude-cli feeds `_handleEvent` and mocks setTimeout AND Date, so the real
 * per-session timer fires on `advance`. claude-sdk runs the steps inside one
 * fake-query turn; it mocks Date only (the turn has its own timers, which must
 * stay real) and `advance` then runs the sweep the timer would have run.
 */
const cliDriver = {
  name: 'claude-cli',
  async run(opts, steps) {
    try {
      return await cliDriver.runUnguarded(opts, steps)
    } catch (err) {
      mock.timers.reset()
      throw err
    }
  },
  async runUnguarded({ agent = true, shell = true, fg = false, onSession }, steps) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const session = new CliSession({ cwd: '/tmp' })
    const clock = installClock(session)
    onSession?.(session)
    const events = []
    for (const n of ['agent_completed', 'background_work_changed', 'error']) {
      session.on(n, (d) => events.push({ name: n, ...d }))
    }
    if (agent) session._handleEvent(agentStarted(AGENT_TOOL, AGENT_TASK))
    if (fg) session._handleEvent(agentStarted(FG_TOOL, FG_TASK, false))
    // CliSession itself never tracks shells; the tracker is BaseSession's, so
    // a tracked shell is registered through its public method.
    if (shell) session.trackBackgroundShell({ shellId: SHELL_TASK, command: 'sleep 45' })
    events.length = 0
    const obs = {}
    for (const step of steps) {
      if (step.advance !== undefined) clock.advance(step.advance)
      else if (step.run) step.run(session, clock)
      else if (step.observe) obs[step.observe] = { state: trackedState(session), events: events.slice() }
      else session._handleEvent(step)
    }
    obs.final = { state: trackedState(session), events: events.slice() }
    return { session, obs, clock, cleanup: () => { session.removeAllListeners(); mock.timers.reset() } }
  },
}

const sdkDriver = {
  name: 'claude-sdk',
  async run(opts, steps) {
    try {
      return await sdkDriver.runUnguarded(opts, steps)
    } catch (err) {
      mock.timers.reset()
      throw err
    }
  },
  async runUnguarded({ agent = true, shell = true, fg = false, onSession }, steps) {
    mock.timers.enable({ apis: ['Date'] })
    const session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
    const clock = installClock(session, true)
    onSession?.(session)
    const events = []
    for (const n of ['agent_completed', 'background_work_changed', 'error']) {
      session.on(n, (d) => events.push({ name: n, ...d }))
    }
    const toolUse = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
    const toolResult = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
    const pre = [{ type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [] }]
    if (agent) pre.push(agentStarted(AGENT_TOOL, AGENT_TASK))
    if (fg) pre.push(agentStarted(FG_TOOL, FG_TASK, false))
    if (shell) {
      pre.push(toolUse('tu-sh', 'Bash', { command: 'sleep 45', run_in_background: true }))
      pre.push({ type: 'system', subtype: 'task_started', task_id: SHELL_TASK, tool_use_id: 'tu-sh', task_type: 'local_bash', is_backgrounded: true, description: 'sleep 45' })
      pre.push(toolResult('tu-sh', `Command running in background with ID: ${SHELL_TASK}`))
    }
    const obs = {}
    const script = [
      ...pre,
      () => { events.length = 0 },
      ...steps.map((step) => {
        if (step.advance !== undefined) return () => clock.advance(step.advance)
        if (step.run) return () => step.run(session, clock)
        if (step.observe) return () => { obs[step.observe] = { state: trackedState(session), events: events.slice() } }
        return step
      }),
      () => { obs.final = { state: trackedState(session), events: events.slice() } },
      { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0, usage: {} },
    ]
    session._callQuery = () => {
      const gen = (async function* () {
        for (const step of script) {
          if (typeof step === 'function') { step(); continue }
          yield step
        }
      })()
      return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, stopTask: async () => {}, close: () => {} }
    }
    await session.sendMessage('go')
    return { session, obs, clock, cleanup: () => { session.destroy(); mock.timers.reset() } }
  },
}

/**
 * The grace period runs on the session's injectable monotonic clock; the
 * tests move it by hand together with the mocked timers (and the mocked wall
 * clock, which `mock.timers.tick` moves). Only `jumpWall` moves the wall clock
 * alone, the way a machine's sleep does.
 */
function installClock(session, emulateTimer = false) {
  const clock = {
    t: 1000,
    // Time passing while the process RUNS: moves in 1 s steps so a tick fires
    // when it is due, as a running event loop would fire it. claude-sdk's turn
    // owns its own timers, so there the due tick is run by hand (same sweep).
    advance(ms) {
      for (let left = ms; left > 0; left -= 1000) {
        const step = Math.min(1000, left)
        clock.t += step
        mock.timers.tick(step)
        if (emulateTimer) clock.fireDue()
      }
    },
    fireDue() {
      const due = session._snapshotTimerDueAt
      if (due !== null && clock.t >= due) {
        clearTimeout(session._snapshotTimer)
        session._snapshotTimer = null
        session._sweepSnapshotMissing()
      }
    },
    // Time passing while the process did NOT run (the machine slept): both
    // clocks move at once and a due tick fires only afterwards, late.
    jump(ms) { clock.t += ms; mock.timers.tick(ms) },
    // The monotonic clock moves and NO timer runs: a task list can be read
    // before the overdue tick's callback.
    skip(ms) { clock.t += ms },
    jumpWall(ms) { mock.timers.setTime(Date.now() + ms) },
  }
  session._monotonicNowMs = () => clock.t
  return clock
}

/** Capture the session's own log lines. */
function captureLog(session) {
  const lines = []
  const sink = (m) => lines.push(String(m))
  session._log = { info: sink, warn: sink, error: sink, debug: () => {} }
  return lines
}

const SLACK = BACKGROUND_SNAPSHOT_LATE_SLACK_MS
const completedIds = (o) => o.events.filter((e) => e.name === 'agent_completed').map((e) => e.toolUseId)
const BOTH = { agents: [AGENT_TOOL], shells: [SHELL_TASK] }
const NONE = { agents: [], shells: [] }

for (const driver of [cliDriver, sdkDriver]) {
  describe(`${driver.name}: background_tasks_changed ends unlisted background work after a grace period (#7397)`, () => {
    let ctx
    afterEach(() => { ctx?.cleanup(); ctx = null; mock.timers.reset() })
    const run = async (opts, steps) => { ctx = await driver.run(opts, steps); return ctx.obs }

    it('an entry missing from one list is still tracked right after it, and is ended once the grace period passes', async () => {
      const o = await run({}, [
        list([]), { observe: 'after' },
        { advance: GRACE - 1 }, { observe: 'almost' },
        { advance: 1 }, { observe: 'due' },
      ])
      assert.deepEqual(o.after.state, BOTH)
      assert.deepEqual(o.after.events.filter((e) => e.name === 'agent_completed'), [])
      assert.deepEqual(o.almost.state, BOTH)
      assert.deepEqual(o.due.state, NONE)
      assert.deepEqual(completedIds(o.due), [AGENT_TOOL])
      assert.deepEqual(o.due.events.find((e) => e.name === 'agent_completed'), { name: 'agent_completed', toolUseId: AGENT_TOOL })
      const work = o.due.events.filter((e) => e.name === 'background_work_changed')
      assert.deepEqual(work[work.length - 1].pending, [], 'the shell clear emitted its own empty snapshot')
    })

    it('a later list that names it again keeps it, and the original grace period then ends nothing', async () => {
      const o = await run({}, [
        list([]), { advance: 20000 },
        list([agentEntry(), shellEntry()]), { advance: 15000 }, { observe: 'past original' },
        { advance: GRACE * 2 }, { observe: 'much later' },
      ])
      assert.deepEqual(o['past original'].state, BOTH)
      assert.deepEqual(o['much later'].state, BOTH)
      assert.deepEqual(completedIds(o.final), [])
    })

    it('its own stop event within the grace period ends it once, and nothing more happens when the timer would fire', async () => {
      const o = await run({}, [
        list([]), { advance: 10000 },
        { type: 'system', subtype: 'task_notification', task_id: AGENT_TASK, tool_use_id: AGENT_TOOL, status: 'completed' },
        { type: 'system', subtype: 'task_notification', task_id: SHELL_TASK, status: 'completed' },
        { observe: 'stopped' },
        { advance: GRACE * 2 },
      ])
      assert.deepEqual(completedIds(o.stopped), [AGENT_TOOL])
      assert.deepEqual(completedIds(o.final), [AGENT_TOOL], 'ended exactly once, not again by the grace period')
      assert.deepEqual(o.stopped.state.agents, [])
    })

    it('two entries first missing at different times are each ended at their own time', async () => {
      const o = await run({}, [
        list([shellEntry()]), { advance: 10000 },
        list([]), { advance: GRACE - 10000 }, { observe: 'agent due' },
        { advance: 10000 }, { observe: 'shell due' },
      ])
      assert.deepEqual(o['agent due'].state, { agents: [], shells: [SHELL_TASK] })
      assert.deepEqual(o['shell due'].state, NONE)
    })

    it('an id the list still names under a DIFFERENT task_type keeps its entry (naming a task is evidence it is alive)', async () => {
      const o = await run({}, [
        list([{ task_id: AGENT_TASK, task_type: 'local_bash' }, { task_id: SHELL_TASK, task_type: 'local_agent' }]),
        { advance: GRACE * 3 }, { observe: 'later' },
      ])
      assert.deepEqual(o.later.state, BOTH)
      assert.equal(ctx.session._snapshotMissingSince.size, 0)
    })

    it('an id named under a type this code has never seen keeps its entry', async () => {
      const o = await run({}, [
        list([{ task_id: AGENT_TASK, task_type: 'local_workflow' }, { task_id: SHELL_TASK, task_type: 'remote_agent' }]),
        { advance: GRACE * 3 },
      ])
      assert.deepEqual(o.final.state, BOTH)
    })

    it('a list carried by a sub-agent scope (parent_tool_use_id set) is ignored whole: nothing marked, nothing withdrawn', async () => {
      const o = await run({}, [
        { ...list([]), parent_tool_use_id: 'toolu_sub' }, { observe: 'ignored' },
        list([]), { advance: 20000 },
        { ...list([agentEntry(), shellEntry()]), parent_tool_use_id: 'toolu_sub' },
        { advance: 10000 }, { observe: 'due' },
      ])
      assert.deepEqual(o.ignored.state, BOTH)
      assert.equal(o.ignored.events.length, 0)
      assert.deepEqual(o.due.state, NONE, 'the scoped list did not withdraw the earlier mark')
    })

    it('a null parent_tool_use_id is a top-level list and is acted on', async () => {
      const o = await run({}, [{ ...list([]), parent_tool_use_id: null }, { advance: GRACE }])
      assert.deepEqual(o.final.state, NONE)
    })

    it('does not count time the machine spent asleep: the wall clock jumps ten minutes, the monotonic clock two seconds', async () => {
      const r = {}
      await run({}, [list([]), { run: (session, clock) => {
        clock.t += 2000
        clock.jumpWall(10 * 60 * 1000)
        session._sweepSnapshotMissing()
        r.state = trackedState(session)
      } }])
      assert.deepEqual(r.state, BOTH)
    })

    it('one throwing listener does not stop the other due entries, and the timer is re-armed', async () => {
      const o = await run({ onSession: (session) => { session.on('agent_completed', () => { throw new Error('listener boom') }) } }, [
        list([]), { advance: GRACE }, { observe: 'due' },
      ])
      assert.deepEqual(o.due.state, NONE, 'the shell after the agent is still ended')
      assert.equal(ctx.session._snapshotMissingSince.size, 0)
    })

    it('the sweep re-arms the timer for entries still waiting even when an end throws', async () => {
      const r = {}
      await run({ shell: false, onSession: (session) => { session.on('agent_completed', () => { throw new Error('listener boom') }) } }, [
        list([]), { advance: 10000 },
        { run: (session) => { session.trackBackgroundShell({ shellId: 'later-shell' }); session._reconcileBackgroundTasksFromSnapshot(list([])) } },
        { run: (session, clock) => {
          r.marked = session._snapshotMissingSince.size
          clock.t += GRACE - 10000
          session._snapshotTimerDueAt = null // a hand call: no tick is due
          session._sweepSnapshotMissing()
          r.agents = session._activeAgents.size
          r.shells = session.getTrackedBackgroundShellIds()
          r.timer = session._snapshotTimer !== null
        } },
      ])
      assert.equal(r.marked, 2)
      assert.equal(r.agents, 0, 'the due agent was ended even though its listener threw')
      assert.deepEqual(r.shells, ['later-shell'], 'the shell is still waiting')
      assert.equal(r.timer, true, 'and a timer is armed for it')
    })

    it('a failed end is reported: the warning names the entry and the reason, and carries no description text', async () => {
      let lines
      await run({ onSession: (session) => { session.on('agent_completed', () => { throw new Error('listener boom') }) } }, [
        { run: (session) => { lines = captureLog(session) } },
        list([]), { advance: GRACE },
      ])
      const warned = lines.filter((l) => l.includes('from Claude Code\'s background task list failed: listener boom'))
      assert.equal(warned.length, 1)
      assert.ok(warned[0].includes(`agent:${AGENT_TOOL}`), 'names the entry')
      assert.ok(!warned[0].includes('Probe sleep test'), 'no description text')
    })

    it('does not show the event as a chat message', async () => {
      const messages = []
      await run({ onSession: (session) => { session.on('message', (m) => messages.push(m)) } }, [list([agentEntry()]), list([])])
      assert.ok(!JSON.stringify(messages).includes('background_tasks_changed'), 'no chat line for the event')
    })

    it('when the last mark goes with its own stop event, a stale tick that runs late logs no restart and arms nothing', async () => {
      const r = {}
      let lines
      await run({ shell: false }, [
        { run: (session) => { lines = captureLog(session) } },
        list([]),
        { type: 'system', subtype: 'task_notification', task_id: AGENT_TASK, tool_use_id: AGENT_TOOL, status: 'completed' },
        { run: (session, clock) => {
          r.marks = session._snapshotMissingSince.size
          clock.jump(13000) // the tick due at 5 s runs 8 s late
          if (driver.name === 'claude-sdk') session._sweepSnapshotMissing()
          r.restarted = lines.filter((l) => l.includes('restarted'))
          r.timer = session._snapshotTimer
          r.due = session._snapshotTimerDueAt
        } },
      ])
      assert.equal(r.marks, 0)
      assert.deepEqual(r.restarted, [])
      assert.equal(r.timer, null)
      assert.equal(r.due, null)
    })

    it('a re-registered task id does not inherit the old task\'s mark', async () => {
      const r = {}
      await run({}, [list([shellEntry()]), { run: (session, clock) => {
        r.marked = session._snapshotMissingSince.has(`agent:${AGENT_TOOL}`)
        clock.advance(GRACE - 1000)
        session._noteAgentTaskId(AGENT_TOOL, 'a-different-task', 'local_agent')
        r.cleared = !session._snapshotMissingSince.has(`agent:${AGENT_TOOL}`)
        clock.advance(2000)
        session._sweepSnapshotMissing()
        r.stillTracked = session._activeAgents.has(AGENT_TOOL)
      } }])
      assert.equal(r.marked, true)
      assert.equal(r.cleared, true)
      assert.equal(r.stillTracked, true, 'the new task is not ended on the old time')
    })

    it('a shell removed by a path that skips the session\'s clearBackgroundShell leaves no mark that can end a later shell of the same id', async () => {
      const r = {}
      await run({ agent: false }, [list([agentEntry()]), { run: (session, clock) => {
        r.marked = session._snapshotMissingSince.has(`shell:${SHELL_TASK}`)
        session._backgroundShellTracker.clearAll()
        clock.advance(GRACE - 1000)
        session.trackBackgroundShell({ shellId: SHELL_TASK, command: 'sleep 45' })
        clock.advance(2000)
        session._sweepSnapshotMissing()
        r.shells = session.getTrackedBackgroundShellIds()
      } }])
      assert.equal(r.marked, true)
      assert.deepEqual(r.shells, [SHELL_TASK])
    })

    describe('a timer that fires late means the daemon did not run', () => {
      // claude-cli fires the real (mocked) timer on `jump`; claude-sdk's turn
      // owns its own timers, so its sweep is called by hand with the due time
      // the real timer armed.
      const afterJump = (session) => { if (driver.name === 'claude-sdk') session._sweepSnapshotMissing() }

      it('ends nothing, restarts the wait with one log line, and ends both after a full on-time wait', async () => {
        const r = {}
        let lines
        await run({}, [
          { run: (session) => { lines = captureLog(session) } },
          list([]),
          { run: (session, clock) => {
            clock.jump(10 * 60 * 1000)
            afterJump(session)
            r.state = trackedState(session)
            r.sinces = [...session._snapshotMissingSince.values()].map((m) => m.since)
            r.now = clock.t
            r.timer = session._snapshotTimer !== null
            r.restartLines = lines.filter((l) => /restarted: the daemon did not run for about \d+s/.test(l))
            clock.advance(GRACE)
            if (driver.name === 'claude-sdk') session._sweepSnapshotMissing()
            r.later = trackedState(session)
          } },
        ])
        assert.deepEqual(r.state, BOTH)
        assert.deepEqual(r.sinces, [r.now, r.now], 'both marks restarted at the time the daemon ran again')
        assert.equal(r.timer, true)
        assert.equal(r.restartLines.length, 1, 'exactly one line, seconds only')
        assert.ok(!r.restartLines[0].includes(AGENT_TOOL) && !r.restartLines[0].includes(SHELL_TASK), 'no ids')
        assert.deepEqual(r.later, NONE, 'after a full wait with the daemon running, both are ended')
      })

      it('a tick later than the slack ends nothing and restarts the wait', async () => {
        const r = {}
        await run({}, [list([]), { run: (session, clock) => {
          clock.advance(1000)
          clock.jump(12000) // the tick due at 5 s fires at 13 s: 8 s late
          afterJump(session)
          r.over = trackedState(session)
          r.since = [...session._snapshotMissingSince.values()].map((m) => m.since)
          r.now = clock.t
        } }])
        assert.deepEqual(r.over, BOTH)
        assert.deepEqual(r.since, [r.now, r.now])
      })

      it('a tick 4 s late (under the slack) does not restart, and the work still ends 30 s after its mark', async () => {
        const r = {}
        let lines
        await run({}, [{ run: (session) => { lines = captureLog(session) } }, list([]), { run: (session, clock) => {
          const markedAt = clock.t
          clock.advance(1000)
          clock.jump(8000) // the tick due at 5 s fires at 9 s: 4 s late
          afterJump(session)
          r.restarted = lines.filter((l) => l.includes('restarted: the daemon did not run')).length
          r.sinceKept = [...session._snapshotMissingSince.values()].every((m) => m.since === markedAt)
          clock.advance(markedAt + GRACE - 1000 - clock.t)
          r.before = trackedState(session)
          clock.advance(1000)
          r.at30 = trackedState(session)
        } }])
        assert.equal(r.restarted, 0)
        assert.equal(r.sinceKept, true)
        assert.deepEqual(r.before, BOTH)
        assert.deepEqual(r.at30, NONE)
      })

      it('a task list read BEFORE the overdue tick runs restarts the wait instead of ending an omitted entry', async () => {
        const r = {}
        let lines
        await run({}, [{ run: (session) => { lines = captureLog(session) } }, list([]), { run: (session, clock) => {
          clock.skip(10 * 60 * 1000) // the machine slept; the tick has not run yet
          session._reconcileBackgroundTasksFromSnapshot(list([]))
          r.state = trackedState(session)
          r.since = [...session._snapshotMissingSince.values()].map((m) => m.since)
          r.now = clock.t
          r.restarts = lines.filter((l) => /restarted: the daemon did not run for about \d+s/.test(l)).length
          r.timer = session._snapshotTimer !== null
          clock.advance(GRACE - 1000)
          r.before = trackedState(session)
          clock.advance(1000)
          r.after = trackedState(session)
        } }])
        assert.deepEqual(r.state, BOTH)
        assert.deepEqual(r.since, [r.now, r.now])
        assert.equal(r.restarts, 1)
        assert.equal(r.timer, true)
        assert.deepEqual(r.before, BOTH)
        assert.deepEqual(r.after, NONE, 'a full on-time wait after the pause ends both')
      })

      it('a task list that names both after a long pause withdraws both marks and leaves no timer', async () => {
        const r = {}
        await run({}, [list([]), { run: (session, clock) => {
          clock.skip(10 * 60 * 1000)
          session._reconcileBackgroundTasksFromSnapshot(list([agentEntry(), shellEntry()]))
          r.state = trackedState(session)
          r.marks = session._snapshotMissingSince.size
          r.timer = session._snapshotTimer
          r.due = session._snapshotTimerDueAt
        } }])
        assert.deepEqual(r.state, BOTH)
        assert.equal(r.marks, 0)
        assert.equal(r.timer, null)
        assert.equal(r.due, null)
      })

      it('a malformed list after a long pause changes nothing, the due time included', async () => {
        const r = {}
        await run({}, [list([]), { run: (session, clock) => {
          const due = session._snapshotTimerDueAt
          clock.skip(10 * 60 * 1000)
          session._reconcileBackgroundTasksFromSnapshot({ type: 'system', subtype: 'background_tasks_changed', tasks: 'none' })
          r.sameDue = session._snapshotTimerDueAt === due && due !== null
        } }])
        assert.equal(r.sameDue, true)
      })

      it('a pause that ends before the 30 s point is seen by a tick: the wait restarts and ends a full wait after the pause', async () => {
        const r = {}
        await run({}, [list([]), { run: (session, clock) => {
          clock.advance(2000)
          clock.jump(20000) // asleep from 2 s to 22 s
          afterJump(session)
          const wokeAt = clock.t
          clock.advance(GRACE - 1000)
          r.before = trackedState(session)
          clock.advance(1000)
          r.after = trackedState(session)
          r.endedAfter = clock.t - wokeAt
        } }])
        assert.deepEqual(r.before, BOTH, 'not ended at the old 30 s point, nor 29 s after waking')
        assert.deepEqual(r.after, NONE)
        assert.equal(r.endedAfter, GRACE)
      })

      it('with no pause an entry ends exactly 30 s after its mark, not before and not a tick later', async () => {
        const r = {}
        await run({ agent: false }, [list([]), { run: (session, clock) => {
          clock.advance(GRACE - 1000)
          r.before = trackedState(session)
          clock.advance(1000)
          r.at = trackedState(session)
        } }])
        assert.deepEqual(r.before.shells, [SHELL_TASK])
        assert.deepEqual(r.at.shells, [])
      })

      it('two marks made 7 s apart each end 30 s after their own mark, within one tick', async () => {
        const r = {}
        await run({ shell: false }, [list([]), { run: (session, clock) => {
          const t0 = clock.t
          clock.advance(7000)
          session.trackBackgroundShell({ shellId: SHELL_TASK, command: 'sleep 45' })
          session._reconcileBackgroundTasksFromSnapshot(list([]))
          while (session._activeAgents.has(AGENT_TOOL) && clock.t - t0 < 60000) clock.advance(1000)
          r.agentAt = clock.t - t0
          while (session.getTrackedBackgroundShellIds().length > 0 && clock.t - t0 < 60000) clock.advance(1000)
          r.shellAt = clock.t - t0
        } }])
        assert.equal(r.agentAt, 30000)
        assert.ok(r.shellAt >= 37000 && r.shellAt <= 37000 + SLACK, `shell ended at ${r.shellAt}`)
      })

      it('after the last mark is withdrawn or ended no timer is armed and the due time is null', async () => {
        const r = {}
        await run({}, [list([]), { run: (session, clock) => {
          session._reconcileBackgroundTasksFromSnapshot(list([agentEntry()]))
          r.afterOne = [session._snapshotMissingSince.size, session._snapshotTimer !== null]
          clock.advance(GRACE)
          r.timer = session._snapshotTimer
          r.due = session._snapshotTimerDueAt
          r.marks = session._snapshotMissingSince.size
        } }])
        assert.deepEqual(r.afterOne, [1, true])
        assert.equal(r.marks, 0)
        assert.equal(r.timer, null)
        assert.equal(r.due, null)
      })

      it('a list naming the entry again during the restarted wait withdraws the mark as before', async () => {
        const r = {}
        await run({}, [list([]), { run: (session, clock) => {
          clock.jump(10 * 60 * 1000)
          afterJump(session)
          r.marks = session._snapshotMissingSince.size
          session._reconcileBackgroundTasksFromSnapshot(list([agentEntry(), shellEntry()]))
          r.afterList = session._snapshotMissingSince.size
          clock.advance(GRACE * 2)
          r.later = trackedState(session)
        } }])
        assert.equal(r.marks, 2)
        assert.equal(r.afterList, 0)
        assert.deepEqual(r.later, BOTH)
      })

      it('a hand-called sweep after the timer was cleared is judged as usual, not against a stale due time', async () => {
        const r = {}
        await run({ agent: false }, [list([]), { run: (session, clock) => {
          clock.advance(1000)
          session._reconcileBackgroundTasksFromSnapshot(list([shellEntry()]))
          r.timerAfterWithdraw = session._snapshotTimer
          r.due = session._snapshotTimerDueAt
          clock.jump(10 * 60 * 1000)
          // an entry that has really been missing for a full wait, on a session with no timer due
          session._snapshotMissingSince.set(`shell:${SHELL_TASK}`, { since: clock.t - GRACE - 1000, stamp: session.getTrackedBackgroundShells()[0].startedAt })
          session._sweepSnapshotMissing()
          r.state = trackedState(session)
        } }])
        assert.equal(r.timerAfterWithdraw, null)
        assert.equal(r.due, null, 'no timer, so no due time')
        assert.deepEqual(r.state.shells, [], 'ended: with no timer due, this sweep is not "late"')
      })
    })

    it('logs one line when an entry is marked and one when a mark is withdrawn, with ids and seconds only', async () => {
      let lines
      await run({}, [{ run: (session) => { lines = captureLog(session) } }, list([]), { advance: 20000 }, list([agentEntry(), shellEntry()])])
      const marked = lines.filter((l) => l.includes('will be cleared after 30s unless the list names it again'))
      assert.equal(marked.length, 2)
      assert.ok(marked.some((l) => l.includes(AGENT_TOOL) && l.includes(AGENT_TASK)), 'agent line names the tool_use id and the task id')
      assert.ok(marked.some((l) => l.includes(SHELL_TASK)), 'shell line names the shell id')
      const withdrawn = lines.filter((l) => l.includes('mark withdrawn'))
      assert.equal(withdrawn.length, 2)
      assert.ok(withdrawn.every((l) => l.includes('after 20s missing')))
      const ours = lines.filter((l) => l.includes('background task list'))
      assert.ok(ours.every((l) => !l.includes('Probe sleep test') && !l.includes('sleep 45')), 'no description text in any of these lines')
    })

    it('logs nothing about a list that changes nothing', async () => {
      let lines
      await run({}, [{ run: (session) => { lines = captureLog(session) } }, list([agentEntry(), shellEntry()])])
      assert.deepEqual(lines.filter((l) => l.includes('background task list')), [])
    })

    it('a list naming both under their own types never ends either', async () => {
      const o = await run({}, [list([agentEntry(), shellEntry()]), { advance: GRACE * 3 }])
      assert.deepEqual(o.final.state, BOTH)
    })

    it('an empty list ends every background entry after the grace period but never a foreground agent', async () => {
      const o = await run({ fg: true }, [list([]), { advance: GRACE * 3 }])
      assert.deepEqual(o.final.state, { agents: [FG_TOOL], shells: [] })
    })

    it('a foreground agent is never ended, however long it is missing', async () => {
      const o = await run({ agent: false, shell: false, fg: true }, [list([agentEntry('someone-else')]), { advance: GRACE * 10 }])
      assert.deepEqual(o.final.state.agents, [FG_TOOL])
    })

    for (const [name, bad] of [
      ['tasks missing', { type: 'system', subtype: 'background_tasks_changed' }],
      ['tasks not an array', { type: 'system', subtype: 'background_tasks_changed', tasks: 'none' }],
      ['entry without task_id', list([{ task_type: 'local_agent' }])],
      ['entry without task_type', list([{ task_id: 'x' }])],
    ]) {
      it(`ignores a malformed list whole, marks included: ${name}`, async () => {
        const o = await run({}, [bad, { advance: GRACE * 3 }])
        assert.deepEqual(o.final.state, BOTH)
        assert.equal(ctx.session._snapshotMissingSince.size, 0)
        // A malformed list also leaves an EARLIER mark exactly as it was.
      })
    }

    it('a malformed list neither clears nor extends an earlier mark', async () => {
      const o = await run({}, [
        list([]), { advance: 20000 },
        { type: 'system', subtype: 'background_tasks_changed', tasks: 'none' },
        { advance: 10000 }, { observe: 'due' },
      ])
      assert.deepEqual(o.due.state, NONE)
    })

    it('an entry of an unknown task_type removes nothing', async () => {
      const o = await run({}, [list([agentEntry(), shellEntry(), { task_id: 'wf-1', task_type: 'local_workflow' }]), { advance: GRACE * 3 }])
      assert.deepEqual(o.final.state, BOTH)
    })

    it('an id the session does not track changes nothing and adds nothing', async () => {
      const o = await run({ agent: false, shell: false }, [list([agentEntry('nobody'), shellEntry('nothing')]), { advance: GRACE * 3 }])
      assert.deepEqual(o.final.state, NONE)
      assert.deepEqual(o.final.events.filter((e) => e.name === 'agent_completed'), [])
      assert.equal(ctx.session._snapshotMissingSince.size, 0)
    })

    for (const [label, taskType] of [['no task_type', undefined], ['another task_type', 'local_workflow']]) {
      it(`an agent whose task_started had ${label} is never ended from the list`, async () => {
        ctx = await driver.run({ agent: false, shell: false }, [])
        const { session } = ctx
        session._trackAgent({ toolUseId: 'tu-odd', description: 'odd', background: true, authoritative: true })
        session._noteAgentTaskId('tu-odd', 'odd-task', taskType)
        session._reconcileBackgroundTasksFromSnapshot(list([]))
        assert.equal(session._snapshotMissingSince.size, 0, 'never even marked')
        ctx.clock.advance(GRACE * 20)
        session._sweepSnapshotMissing()
        assert.deepEqual([...session._activeAgents.keys()], ['tu-odd'])
        assert.equal(session._snapshotMissingSince.size, 0)
      })
    }

    it("a shell's own clear removes its mark, so the grace period has nothing left to end", async () => {
      ctx = await driver.run({ agent: false, shell: false }, [])
      const { session } = ctx
      session.trackBackgroundShell({ shellId: 'late-shell' })
      session._reconcileBackgroundTasksFromSnapshot(list([]))
      assert.equal(session._snapshotMissingSince.size, 1)
      session.clearBackgroundShell('late-shell')
      assert.equal(session._snapshotMissingSince.size, 0)
      ctx.clock.advance(GRACE * 2)
      session._sweepSnapshotMissing()
      assert.deepEqual(trackedState(session), NONE)
    })

    it('destroying the session while entries are marked leaves no timer and no marks behind', async () => {
      ctx = await driver.run({ agent: false, shell: false }, [])
      const { session } = ctx
      session.trackBackgroundShell({ shellId: 'late-shell' })
      session._reconcileBackgroundTasksFromSnapshot(list([]))
      assert.equal(session._snapshotMissingSince.size, 1, 'an entry is marked')
      assert.notEqual(session._snapshotTimer, null, 'and the timer is armed')
      session.removeAllListeners()
      assert.equal(session._snapshotTimer, null)
      assert.equal(session._snapshotMissingSince.size, 0)
    })
  })
}

describe('claude-cli: the grace timer is one unref\'d per-session timer (#7397)', () => {
  afterEach(() => mock.timers.reset())

  it('keeps one unref\'d timer for the session: a list re-arms it, never adds one per entry', () => {
    const session = new CliSession({ cwd: '/tmp' })
    try {
      session._handleEvent(agentStarted(AGENT_TOOL, AGENT_TASK))
      session.trackBackgroundShell({ shellId: SHELL_TASK })
      session._handleEvent(list([]))
      const first = session._snapshotTimer
      assert.notEqual(first, null)
      assert.equal(first.hasRef(), false, 'unref\'d, so it never holds the process open')
      session._handleEvent(list([]))
      const second = session._snapshotTimer
      assert.notEqual(second, first, 'the earlier handle was replaced')
      assert.equal(first.hasRef(), false)
      assert.equal(session._snapshotMissingSince.size, 2, 'two entries marked, one timer')
    } finally {
      session.removeAllListeners()
    }
  })
})

describe('claude-sdk: an entry that is only marked still counts as live work at the prompt\'s result (#7397)', () => {
  it('is stopped with the turn and reported, exactly as before the list arrived', async () => {
    const session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
    const errors = []
    const stops = []
    session.on('error', (e) => errors.push(e))
    const script = [
      { type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [] },
      agentStarted(AGENT_TOOL, AGENT_TASK),
      list([]),
      { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0, usage: {} },
    ]
    session._callQuery = () => {
      const gen = (async function* () { for (const m of script) yield m })()
      return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, stopTask: async (id) => { stops.push(id) }, close: () => {} }
    }
    try {
      await session.sendMessage('go')
      assert.deepEqual(stops, [AGENT_TASK], 'the CLI was still asked to stop the task the list had only marked')
      assert.deepEqual(errors.map((e) => e.code), ['background_task_ended_with_turn'])
      assert.equal(errors[0].taskId, AGENT_TASK)
    } finally {
      session.destroy()
    }
  })
})

describe('claude-sdk: the live-task roster stays in step when a listener of an end throws (#7397)', () => {
  let ctx
  afterEach(() => { ctx?.cleanup(); ctx = null; mock.timers.reset() })

  it('an agent whose agent_completed listener throws is gone from the roster and the tracking, and the shell is still ended', async () => {
    const r = {}
    ctx = await sdkDriver.run({}, [list([]), { run: (session, clock) => {
      r.before = session._liveBackgroundTasks.has(AGENT_TASK)
      session.on('agent_completed', () => { throw new Error('listener boom') })
      clock.advance(GRACE)
      r.roster = session._liveBackgroundTasks.has(AGENT_TASK)
      r.state = trackedState(session)
    } }])
    assert.equal(r.before, true, 'the roster held the task before the sweep')
    assert.equal(r.roster, false)
    assert.deepEqual(r.state, NONE)
  })

  it('a shell whose background_work_changed listener throws is gone from the roster and the tracking, and the agent was ended', async () => {
    const r = {}
    ctx = await sdkDriver.run({}, [list([]), { run: (session, clock) => {
      session._liveBackgroundTasks.set(SHELL_TASK, { taskId: SHELL_TASK })
      session.on('background_work_changed', () => { throw new Error('listener boom') })
      clock.advance(GRACE)
      r.roster = session._liveBackgroundTasks.has(SHELL_TASK)
      r.state = trackedState(session)
    } }])
    assert.equal(r.roster, false)
    assert.deepEqual(r.state, NONE)
  })
})

describe('the default clock is monotonic: a change to the system clock cannot shorten the wait (#7397)', () => {
  afterEach(() => mock.timers.reset())

  for (const [name, make] of [
    ['claude-cli', () => new CliSession({ cwd: '/tmp' })],
    ['claude-sdk', () => new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })],
  ]) {
    it(`${name}: moving the wall clock forward ten minutes ends nothing (no test clock installed)`, () => {
      mock.timers.enable({ apis: ['setTimeout', 'Date'] })
      const session = make()
      try {
        session.trackBackgroundShell({ shellId: SHELL_TASK, command: 'sleep 45' })
        session._reconcileBackgroundTasksFromSnapshot(list([]))
        assert.equal(session._snapshotMissingSince.size, 1)
        mock.timers.setTime(Date.now() + 10 * 60 * 1000)
        session._snapshotTimerDueAt = null
        session._sweepSnapshotMissing()
        assert.deepEqual(session.getTrackedBackgroundShellIds(), [SHELL_TASK])
      } finally {
        session.removeAllListeners()
        mock.timers.reset()
      }
    })
  }
})
