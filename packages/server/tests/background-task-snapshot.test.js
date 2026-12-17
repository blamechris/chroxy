import { describe, it, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CliSession } from '../src/cli-session.js'
import { SdkSession } from '../src/sdk-session.js'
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

/**
 * One scenario per row, run against a "driver" per session type. A driver
 * starts the tracked work, delivers a list, and reports what is still tracked
 * and which events fired.
 *
 *   agent / shell : a background agent and a background shell are tracked
 *   fg            : a FOREGROUND agent is tracked too (no `is_backgrounded`)
 *   deliver(list) : the provider's stream carries `list`
 */
function trackedState(session) {
  return {
    agents: [...session._activeAgents.keys()].sort(),
    shells: session.getTrackedBackgroundShellIds().sort(),
  }
}

// ---- claude-cli: the stream is fed through _handleEvent directly ----
const cliDriver = {
  name: 'claude-cli',
  setup({ agent = true, shell = true, fg = false } = {}) {
    const session = new CliSession({ cwd: '/tmp' })
    const events = []
    for (const n of ['agent_spawned', 'agent_completed', 'background_work_changed', 'error']) {
      session.on(n, (d) => events.push({ name: n, ...d }))
    }
    if (agent) session._handleEvent(agentStarted(AGENT_TOOL, AGENT_TASK))
    if (fg) session._handleEvent(agentStarted(FG_TOOL, FG_TASK, false))
    // CliSession itself never tracks shells; the shell tracker is BaseSession's,
    // so a tracked shell is registered through its public method.
    if (shell) session.trackBackgroundShell({ shellId: SHELL_TASK, command: 'sleep 45' })
    events.length = 0
    return {
      session,
      events,
      deliver: async (data) => { session._handleEvent(data) },
      state: () => trackedState(session),
      cleanup: () => { for (const id of session.getTrackedBackgroundShellIds()) session.clearBackgroundShell(id) },
    }
  },
}

// ---- claude-sdk: the stream is a fake query consumed by sendMessage ----
const sdkDriver = {
  name: 'claude-sdk',
  setup({ agent = true, shell = true, fg = false } = {}) {
    const session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
    const events = []
    for (const n of ['agent_spawned', 'agent_completed', 'background_work_changed', 'error']) {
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
    const obj = {
      session,
      events,
      // The state is read in the stream right after the list, BEFORE the turn's
      // own result tears background work down (which would end it anyway).
      deliver: async (data) => {
        let observed
        session._callQuery = () => {
          const script = [
            ...pre,
            () => { events.length = 0 },
            data,
            () => { observed = { state: trackedState(session), events: events.slice() } },
            { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0, usage: {} },
          ]
          const gen = (async function* () {
            for (const step of script) {
              if (typeof step === 'function') { step(); continue }
              yield step
            }
          })()
          return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => {}, stopTask: async () => {}, close: () => {} }
        }
        await session.sendMessage('go')
        obj.events = observed.events
        obj.observedState = observed.state
      },
      state: () => obj.observedState,
      cleanup: () => session.destroy(),
    }
    return obj
  },
}

for (const driver of [cliDriver, sdkDriver]) {
  describe(`${driver.name}: background_tasks_changed ends unlisted background work (#7397)`, () => {
    let ctx
    afterEach(() => { ctx?.cleanup(); ctx = null })

    async function run(opts, data) {
      ctx = driver.setup(opts)
      await ctx.deliver(data)
      return ctx
    }
    const completedIds = (c) => c.events.filter((e) => e.name === 'agent_completed').map((e) => e.toolUseId)

    it('ends a tracked background agent missing from the list, with the same event as its own stop', async () => {
      const c = await run({ shell: false }, list([shellEntry('other-shell')]))
      assert.deepEqual(c.state().agents, [])
      assert.deepEqual(completedIds(c), [AGENT_TOOL])
      assert.deepEqual(c.events.find((e) => e.name === 'agent_completed'), { name: 'agent_completed', toolUseId: AGENT_TOOL })
    })

    it('ends a tracked background shell missing from the list, with the same event as its own clear', async () => {
      const c = await run({ agent: false }, list([agentEntry('other-agent')]))
      assert.deepEqual(c.state().shells, [])
      const work = c.events.filter((e) => e.name === 'background_work_changed')
      assert.deepEqual(work[work.length - 1].pending, [], 'the last snapshot is empty, as after clearBackgroundShell')
    })

    it('ends neither when the list names both under their own types', async () => {
      const c = await run({}, list([agentEntry(), shellEntry()]))
      assert.deepEqual(c.state(), { agents: [AGENT_TOOL], shells: [SHELL_TASK] })
      assert.deepEqual(completedIds(c), [])
    })

    it('compares each tracker only with its own type: ids listed under the OTHER type do not keep an entry', async () => {
      const c = await run({}, list([
        { task_id: AGENT_TASK, task_type: 'local_bash' },
        { task_id: SHELL_TASK, task_type: 'local_agent' },
      ]))
      assert.deepEqual(c.state(), { agents: [], shells: [] })
    })

    it('an empty list ends every background entry but never a foreground agent', async () => {
      const c = await run({ fg: true }, list([]))
      assert.deepEqual(c.state(), { agents: [FG_TOOL], shells: [] })
      assert.deepEqual(completedIds(c), [AGENT_TOOL])
    })

    it('a foreground agent is never ended, even when its task_id is not listed', async () => {
      const c = await run({ agent: false, shell: false, fg: true }, list([agentEntry('someone-else')]))
      assert.deepEqual(c.state().agents, [FG_TOOL])
      assert.deepEqual(completedIds(c), [])
    })

    for (const [name, bad] of [
      ['tasks missing', { type: 'system', subtype: 'background_tasks_changed' }],
      ['tasks not an array', { type: 'system', subtype: 'background_tasks_changed', tasks: 'none' }],
      ['entry without task_id', list([{ task_type: 'local_agent' }])],
      ['entry without task_type', list([{ task_id: 'x' }])],
    ]) {
      it(`ignores a malformed list whole: ${name}`, async () => {
        const c = await run({}, bad)
        assert.deepEqual(c.state(), { agents: [AGENT_TOOL], shells: [SHELL_TASK] })
        assert.deepEqual(completedIds(c), [])
      })
    }

    it('an entry of an unknown task_type removes nothing', async () => {
      const c = await run({}, list([agentEntry(), shellEntry(), { task_id: 'wf-1', task_type: 'local_workflow' }]))
      assert.deepEqual(c.state(), { agents: [AGENT_TOOL], shells: [SHELL_TASK] })
    })

    it('an id the session does not track changes nothing and adds nothing', async () => {
      const c = await run({ agent: false, shell: false }, list([agentEntry('nobody'), shellEntry('nothing')]))
      assert.deepEqual(c.state(), { agents: [], shells: [] })
      assert.deepEqual(c.events.filter((e) => e.name === 'agent_spawned'), [])
      assert.deepEqual(completedIds(c), [])
    })
  })
}

describe('claude-sdk: an unlisted task is not reported as lost at the turn result (#7397)', () => {
  it('the roster entry goes with it, so no background_task_ended_with_turn error follows', async () => {
    const ctx = sdkDriver.setup({})
    const errors = []
    ctx.session.on('error', (e) => errors.push(e))
    await ctx.deliver(list([]))
    assert.equal(ctx.session._liveBackgroundTasks.has(AGENT_TASK), false)
    assert.equal(ctx.session._liveBackgroundTasks.has(SHELL_TASK), false)
    assert.deepEqual(errors, [])
    ctx.cleanup()
  })
})
