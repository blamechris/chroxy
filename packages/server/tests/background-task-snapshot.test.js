import { describe, it, after, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliSession } from '../src/cli-session.js'
import { SdkSession } from '../src/sdk-session.js'
import { BACKGROUND_SNAPSHOT_GRACE_MS } from '../src/base-session.js'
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
  it('collects ids per task_type and ignores other types', () => {
    const snap = parseBackgroundTasksSnapshot(list([
      agentEntry('a1'), shellEntry('s1'), { task_id: 'w1', task_type: 'local_workflow' },
    ]))
    assert.deepEqual([...snap.agentTaskIds], ['a1'])
    assert.deepEqual([...snap.shellTaskIds], ['s1'])
  })

  it('treats an empty list as well formed', () => {
    const snap = parseBackgroundTasksSnapshot(list([]))
    assert.equal(snap.agentTaskIds.size + snap.shellTaskIds.size, 0)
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
 *
 * claude-cli feeds `_handleEvent` and mocks setTimeout AND Date, so the real
 * per-session timer fires on `advance`. claude-sdk runs the steps inside one
 * fake-query turn; it mocks Date only (the turn has its own timers, which must
 * stay real) and `advance` then runs the sweep the timer would have run.
 */
const cliDriver = {
  name: 'claude-cli',
  async run({ agent = true, shell = true, fg = false }, steps) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const session = new CliSession({ cwd: '/tmp' })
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
      if (step.advance !== undefined) mock.timers.tick(step.advance)
      else if (step.observe) obs[step.observe] = { state: trackedState(session), events: events.slice() }
      else session._handleEvent(step)
    }
    obs.final = { state: trackedState(session), events: events.slice() }
    return { session, obs, cleanup: () => { session.removeAllListeners(); mock.timers.reset() } }
  },
}

const sdkDriver = {
  name: 'claude-sdk',
  async run({ agent = true, shell = true, fg = false }, steps) {
    mock.timers.enable({ apis: ['Date'] })
    const session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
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
        if (step.advance !== undefined) return () => { mock.timers.tick(step.advance); session._sweepSnapshotMissing() }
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
    return { session, obs, cleanup: () => { session.destroy(); mock.timers.reset() } }
  },
}

const completedIds = (o) => o.events.filter((e) => e.name === 'agent_completed').map((e) => e.toolUseId)
const BOTH = { agents: [AGENT_TOOL], shells: [SHELL_TASK] }
const NONE = { agents: [], shells: [] }

for (const driver of [cliDriver, sdkDriver]) {
  describe(`${driver.name}: background_tasks_changed ends unlisted background work after a grace period (#7397)`, () => {
    let ctx
    afterEach(() => { ctx?.cleanup(); ctx = null })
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

    it('ids listed under the OTHER type do not keep an entry (each tracker is compared with its own type)', async () => {
      const o = await run({}, [
        list([{ task_id: AGENT_TASK, task_type: 'local_bash' }, { task_id: SHELL_TASK, task_type: 'local_agent' }]),
        { advance: GRACE }, { observe: 'due' },
      ])
      assert.deepEqual(o.due.state, NONE)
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
        mock.timers.tick(GRACE * 20)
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
      mock.timers.tick(GRACE * 2)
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

  it('arms one timer for the earliest mark and unrefs it', async () => {
    const real = globalThis.setTimeout
    let created = 0
    let unrefd = 0
    globalThis.setTimeout = (fn, ms, ...rest) => {
      created++
      const t = real(fn, ms, ...rest)
      const u = t.unref.bind(t)
      t.unref = () => { unrefd++; return u() }
      return t
    }
    let session
    try {
      session = new CliSession({ cwd: '/tmp' })
      session._handleEvent(agentStarted(AGENT_TOOL, AGENT_TASK))
      session.trackBackgroundShell({ shellId: SHELL_TASK })
      const before = created
      session._handleEvent(list([]))
      session._handleEvent(list([]))
      assert.equal(created - before, 2, 'a list re-arms the single timer; it never adds one per entry')
      assert.ok(unrefd >= 2)
    } finally {
      globalThis.setTimeout = real
      session?.removeAllListeners()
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
