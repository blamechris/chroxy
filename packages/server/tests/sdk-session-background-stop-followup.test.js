import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'
import { BaseSession, CHROXY_CONTEXT_HINT_TEXT, BACKGROUND_WORK_ENDS_WITH_TURN_TEXT } from '../src/base-session.js'
import { SessionManager } from '../src/session-manager.js'
import { MAX_WAKE_TEXT_CHARS } from '../src/session-wake.js'
import { buildBackgroundStopFollowupText, BACKGROUND_STOP_FOLLOWUP_ID_PREFIX } from '../src/background-stop-followup.js'
import { validateConfig } from '../src/config.js'

/**
 * #9808 — a claude-sdk turn that ends with background subagents or shells still
 * running stops them (documented behaviour) and is followed by ONE daemon-authored
 * turn telling the model so. These tests drive the real SdkSession against a fake
 * query (never a real `claude`), and the real SessionManager for the seam.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'sdk-bg-followup-test-'))
  return join(_tmp, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => {
  if (_tmp) rmSync(_tmp, { recursive: true, force: true })
})

function createSession(opts = {}) {
  const session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), ...opts })
  session._fetchSupportedModels = () => {}
  // The stop notice is an `error` event; an unobserved one would throw.
  session.on('error', () => {})
  return session
}

function consumeInput(iterable, state) {
  state.items = []
  state.inputEnded = false
  state.inputDone = (async () => {
    for await (const item of iterable) state.items.push(item)
    state.inputEnded = true
  })()
}

function fakeQuery(script, state) {
  let closed = false
  let rejectParked = null
  const gen = (async function* () {
    for (const step of script) {
      if (typeof step === 'function') { await step(); continue }
      if (step && typeof step.__delayMs === 'number') { await new Promise((r) => setTimeout(r, step.__delayMs)); continue }
      if (step && step.__parkUntilClosed) {
        if (closed) return
        try {
          await new Promise((_, reject) => {
            rejectParked = reject
            setTimeout(() => {
              state.parkTimedOut = true
              reject(new Error('fake query: the session never closed the query'))
            }, 300)
          })
        } catch (e) {
          if (e && e.__eof) return
          throw e
        }
        continue
      }
      yield step
    }
  })()
  return {
    [Symbol.asyncIterator]() { return gen },
    interrupt: async () => {},
    stopTask: async (taskId) => { state.stopCalls = [...(state.stopCalls || []), taskId] },
    close: () => {
      closed = true
      if (rejectParked) rejectParked({ __eof: true })
    },
  }
}

/** Every query() call takes the next script (the last one repeats). Records each turn's input. */
function wireTurns(session, scripts, state) {
  state.turns = []
  session._callQuery = (args) => {
    const turn = { items: [] }
    state.turns.push(turn)
    const st = {}
    consumeInput(args.prompt, st)
    turn.state = st
    const script = scripts[Math.min(state.turns.length - 1, scripts.length - 1)]
    return fakeQuery(script, st)
  }
}
const sentTexts = (state) => state.turns.map((t) => t.state.items[0]?.message?.content?.[0]?.text)

async function until(cond, ms = 2000, what = 'condition') {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`until: ${what} not met before the deadline`)
    await new Promise((r) => setTimeout(r, 5))
  }
}
const tick = () => new Promise((resolve) => process.nextTick(resolve))

const init = (sid = 'sdk-1') => ({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-x', tools: [] })
const promptResult = (numTurns = 2) => ({ type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5000, num_turns: numTurns, total_cost_usd: 0.01, usage: {} })
const toolUseStart = (id, name) => ({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } } })
const assistantToolUse = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const assistantText = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const toolResult = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })

const subagentTurn = (description = 'count lines') => [
  init(),
  toolUseStart('tu-agent', 'Agent'),
  assistantToolUse('tu-agent', 'Agent', { description, prompt: 'count', run_in_background: true, subagent_type: 'Explore' }),
  { type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'tu-agent', task_type: 'local_agent', is_backgrounded: true, description },
  toolResult('tu-agent', 'Async agent launched successfully.'),
  assistantText('started'),
  promptResult(2),
  { __parkUntilClosed: true },
]
const shellTurn = (command = 'sleep 600') => [
  init(),
  toolUseStart('tu-sh', 'Bash'),
  assistantToolUse('tu-sh', 'Bash', { command, run_in_background: true }),
  { type: 'system', subtype: 'task_started', task_id: 'sh-1', tool_use_id: 'tu-sh', task_type: 'local_bash', is_backgrounded: true, description: command },
  toolResult('tu-sh', 'Command running in background with ID: sh-1'),
  assistantText('started'),
  promptResult(2),
  { __parkUntilClosed: true },
]
const plainTurn = () => [init(), assistantText('done'), promptResult(1)]

describe('background-stop follow-up (#9808)', () => {
  let session
  let state
  let requests
  beforeEach(() => {
    session = createSession()
    state = {}
    requests = []
    session.setBackgroundStopFollowupHandler((r) => requests.push(r))
  })
  afterEach(() => { session.destroy() })

  describe('what is asked for', () => {
    it('a turn that ends with a live background subagent asks for one follow-up that names it', async () => {
      wireTurns(session, [subagentTurn('count lines')], state)
      await session.sendMessage('start a count')
      assert.equal(requests.length, 0, 'not on the finishing turn\'s own stack')
      await tick()
      assert.equal(requests.length, 1)
      const [r] = requests
      assert.ok(r.text.includes('subagent "count lines"'), 'names the kind and the description')
      assert.ok(/run it in the foreground now/.test(r.text), 'says what to do')
      assert.ok(r.messageId.startsWith(BACKGROUND_STOP_FOLLOWUP_ID_PREFIX))
      assert.equal(r.stillWanted(), true)
    })

    it('a turn that ends with a live background shell asks for one that names the shell', async () => {
      wireTurns(session, [shellTurn('sleep 600')], state)
      await session.sendMessage('start a shell')
      await tick()
      assert.equal(requests.length, 1)
      assert.ok(requests[0].text.includes('shell "sleep 600"'))
    })

    it('asks for nothing when no background work was stopped', async () => {
      wireTurns(session, [plainTurn()], state)
      await session.sendMessage('hello')
      await tick()
      assert.equal(requests.length, 0)
    })

    it('asks for nothing when no handler is set (switch off, or no manager)', async () => {
      session.setBackgroundStopFollowupHandler(null)
      wireTurns(session, [subagentTurn()], state)
      await session.sendMessage('start a count')
      await tick()
      assert.equal(requests.length, 0)
    })
  })

  describe('bounds', () => {
    it('at most one in a row: the turn the follow-up started asks for none, and any other input returns the allowance', async () => {
      wireTurns(session, [subagentTurn()], state)
      await session.sendMessage('start a count')
      await tick()
      assert.equal(requests.length, 1)
      // The follow-up is dispatched the way the manager does: as a turn carrying the minted id.
      await session.sendMessage(requests[0].text, [], { clientMessageId: requests[0].messageId })
      await tick()
      assert.equal(requests.length, 1, 'the follow-up\'s own turn stopped work again, and asked for nothing')
      // A person's turn returns the allowance.
      await session.sendMessage('try again')
      await tick()
      assert.equal(requests.length, 2)
    })

    it('a minted id is spent by the turn it starts: reusing it does not suppress a later turn', async () => {
      wireTurns(session, [subagentTurn()], state)
      await session.sendMessage('start a count')
      await tick()
      const { text, messageId } = requests[0]
      await session.sendMessage(text, [], { clientMessageId: messageId })
      await session.sendMessage(text, [], { clientMessageId: messageId })
      await tick()
      assert.equal(requests.length, 2, 'the second use of the id is an ordinary turn')
    })

    it('asks for nothing when the person stopped the turn', async () => {
      // The shape of a Stop: interrupt() arms the flag and the SDK's generator throws an abort.
      const script = shellTurn().slice(0, -2)
      script.push(() => {
        session._intentionalStop = true
        const err = new Error('Query was aborted')
        err.name = 'AbortError'
        throw err
      })
      wireTurns(session, [script], state)
      await session.sendMessage('start a count')
      await tick()
      assert.equal(requests.length, 0)
    })

    it('asks for nothing when the session is destroyed before the follow-up is sent', async () => {
      wireTurns(session, [subagentTurn()], state)
      await session.sendMessage('start a count')
      session.destroy()
      await tick()
      assert.equal(requests.length, 0)
    })

    it('asks for nothing when a newer turn has already started, and a queued one is withdrawn', async () => {
      wireTurns(session, [subagentTurn(), [init(), { __delayMs: 60 }, assistantText('typed'), promptResult(1)]], state)
      await session.sendMessage('start a count')
      const second = session.sendMessage('typed in the same moment')
      await tick()
      assert.equal(requests.length, 0, 'the person\'s turn owns the session')
      await second
      assert.equal(sentTexts(state)[1], 'typed in the same moment')
    })

    it('does not cut in front of a message the person queued behind the turn', async () => {
      const script = subagentTurn()
      script.splice(1, 0, () => { session.sendMessage('queued while busy') })
      wireTurns(session, [script, plainTurn()], state)
      await session.sendMessage('start a count')
      await until(() => state.turns.length === 2 && !session.isRunning, 2000, 'the queued message\'s turn to end')
      await tick()
      assert.equal(requests.length, 0)
      assert.deepEqual(sentTexts(state), ['start a count', 'queued while busy'])
    })

    it('says an unconfirmed stop as unconfirmed', () => {
      const text = buildBackgroundStopFollowupText([{ kind: 'shell', description: 'tail -f log', stopped: false }])
      assert.ok(text.includes('shell "tail -f log" (stop not confirmed)'))
    })
  })

  describe('the line', () => {
    it('is one line, capped, names at most three and counts the rest, and always ends with the instruction', () => {
      const items = Array.from({ length: 9 }, (_, i) => ({ kind: i % 2 ? 'shell' : 'subagent', description: `${'x'.repeat(200)}${i}`, stopped: i !== 3 }))
      const text = buildBackgroundStopFollowupText(items)
      assert.ok(text.length > 0 && text.length < MAX_WAKE_TEXT_CHARS, `fits the wake cap, got ${text.length}`)
      assert.ok(!/[\n\r]/.test(text))
      assert.ok(text.includes('and 6 more'))
      assert.ok(text.endsWith('wait for it inside the turn.'))
    })

    it('redacts a credential in a shell command and drops control characters and quotes', () => {
      const secret = ['sk', 'ant', 'api03', 'A'.repeat(40)].join('-')
      const text = buildBackgroundStopFollowupText([{ kind: 'shell', description: `curl -H "x: ${secret}"\nsleep 1`, stopped: true }])
      assert.ok(!text.includes(secret))
      assert.ok(!text.includes('\n'), 'one line')
      assert.ok(text.includes('curl'), 'the readable prefix is kept')
    })

    it('is empty for nothing stopped', () => {
      assert.equal(buildBackgroundStopFollowupText([]), '')
    })
  })

  describe('the system prompt', () => {
    it('tells a claude-sdk session that background work ends with the turn', () => {
      const prompt = session._buildSystemPrompt()
      assert.ok(prompt.includes(BACKGROUND_WORK_ENDS_WITH_TURN_TEXT))
    })

    it('puts it after the context hint and leaves another provider\'s prompt byte-identical', () => {
      const other = new BaseSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), sessionPreamble: 'P', chroxyContextHint: true })
      assert.equal(other._buildSystemPrompt(), `P\n\n${CHROXY_CONTEXT_HINT_TEXT}`)
      const bare = new BaseSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
      assert.equal(bare._buildSystemPrompt(), '')
      const sdk = createSession({ sessionPreamble: 'P', chroxyContextHint: true })
      assert.equal(sdk._buildSystemPrompt(), `P\n\n${CHROXY_CONTEXT_HINT_TEXT}\n\n${BACKGROUND_WORK_ENDS_WITH_TURN_TEXT}`)
      sdk.destroy()
    })

    it('is declared on the class with strict === true, not on instances', () => {
      assert.equal(SdkSession.backgroundWorkEndsWithTurn, true)
      assert.equal(BaseSession.backgroundWorkEndsWithTurn, false)
      class Sneaky extends BaseSession { static get backgroundWorkEndsWithTurn() { return 'yes' } }
      const s = new Sneaky({ cwd: '/tmp', stateFilePath: tmpStateFile() })
      assert.equal(s._buildSystemPrompt(), '')
    })
  })

  describe('the config switch', () => {
    it('sessionCi.wakeOnBackgroundStop is a known boolean key', () => {
      const ok = validateConfig({ sessionCi: { wakeOnBackgroundStop: false } })
      assert.ok(!ok.warnings.some((w) => w.includes('wakeOnBackgroundStop')))
      const bad = validateConfig({ sessionCi: { wakeOnBackgroundStop: 'no' } })
      assert.ok(bad.warnings.some((w) => w.includes('sessionCi.wakeOnBackgroundStop') && w.includes('boolean')))
    })
  })
})

describe('background-stop follow-up through the session manager (#9808)', () => {
  let mgr
  let session
  let state
  let wire
  const history = () => mgr.getHistory('s1').filter((e) => e.messageType === 'user_input')
  function setup(managerOpts = {}) {
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: tmpStateFile(), ...managerOpts })
    session = createSession()
    mgr._sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
    mgr._wireSessionEvents('s1', session)
    state = {}
    wire = []
    mgr.on('session_event', (e) => { if (e.event === 'user_input') wire.push(e) })
  }
  afterEach(() => { session?.destroy(); mgr?.destroyAll?.() })

  it('a subagent stopped with the turn reaches the model as the next turn\'s input exactly once, recorded as the daemon\'s', async () => {
    setup()
    wireTurns(session, [subagentTurn('count lines')], state)
    await session.sendMessage('start a count')
    await until(() => state.turns.length === 2 && !session.isRunning, 2000, 'the follow-up turn to end')
    await tick()
    const texts = sentTexts(state)
    assert.equal(texts.length, 2, 'one follow-up turn, and no third from the follow-up\'s own stop')
    assert.equal(texts[0], 'start a count')
    assert.ok(texts[1].includes('subagent "count lines"'))
    assert.equal(history().length, 1)
    assert.equal(history()[0].source, 'daemon')
    assert.equal(history()[0].content, texts[1])
    assert.equal(wire.length, 1)
    assert.equal(wire[0].data.source, 'daemon')
    assert.equal(wire[0].data.text, texts[1])
    assert.equal(wire[0].data.messageId.startsWith(BACKGROUND_STOP_FOLLOWUP_ID_PREFIX), true)
  })

  it('a shell stopped with the turn reaches the model the same way', async () => {
    setup()
    wireTurns(session, [shellTurn('npm run watch')], state)
    await session.sendMessage('start a watcher')
    await until(() => state.turns.length === 2 && !session.isRunning, 2000, 'the follow-up turn to end')
    assert.ok(sentTexts(state)[1].includes('shell "npm run watch"'))
  })

  it('a message the person types while the follow-up runs is queued behind it, neither lost nor sent twice', async () => {
    setup()
    wireTurns(session, [subagentTurn(), [init(), { __delayMs: 40 }, assistantText('ok'), promptResult(1)], plainTurn()], state)
    await session.sendMessage('start a count')
    await until(() => state.turns.length === 2, 2000, 'the follow-up turn to start')
    session.sendMessage('typed meanwhile')
    await until(() => state.turns.length === 3 && !session.isRunning, 2000, 'the typed message\'s turn to end')
    const texts = sentTexts(state)
    assert.equal(texts.filter((t) => t === 'typed meanwhile').length, 1)
    assert.equal(texts.filter((t) => t && t.includes('subagent')).length, 1)
    assert.ok(texts.indexOf('typed meanwhile') > texts.findIndex((t) => t && t.includes('subagent')))
  })

  it('is refused like any daemon turn: nothing is sent while the budget is paused', async () => {
    setup()
    mgr.daemonTurnRefusal = () => 'budget-paused'
    wireTurns(session, [subagentTurn()], state)
    await session.sendMessage('start a count')
    await tick()
    await tick()
    assert.equal(state.turns.length, 1)
    assert.equal(history().length, 0)
  })

  it('is refused after the person pressed Stop', async () => {
    setup()
    mgr._userStopped.add('s1')
    wireTurns(session, [subagentTurn()], state)
    await session.sendMessage('start a count')
    await tick()
    assert.equal(state.turns.length, 1)
    assert.equal(wire.length, 0)
  })

  it('the session list row carries the mark after such a turn and loses it when the next turn starts', async () => {
    setup({ backgroundStopFollowup: false })
    const row = () => mgr.listSessions().find((r) => r.sessionId === 's1')
    wireTurns(session, [subagentTurn(), [init(), { __delayMs: 30 }, assistantText('ok'), promptResult(1)]], state)
    assert.equal('backgroundStopped' in row(), false, 'a fresh session is not marked')
    await session.sendMessage('start a count')
    assert.equal(row().backgroundStopped, true)
    const next = session.sendMessage('go on')
    assert.equal('backgroundStopped' in row(), false, 'cleared the moment the next turn starts')
    await next
    assert.equal('backgroundStopped' in row(), false)
  })

  it('the mark is set before the turn\'s result, so the list built at the turn\'s end already carries it', async () => {
    setup({ backgroundStopFollowup: false })
    const seen = []
    session.on('result', () => seen.push(mgr.listSessions().find((r) => r.sessionId === 's1').backgroundStopped))
    wireTurns(session, [subagentTurn()], state)
    await session.sendMessage('start a count')
    assert.deepEqual(seen, [true])
  })

  it('sends nothing when the switch is off', async () => {
    setup({ backgroundStopFollowup: false })
    wireTurns(session, [subagentTurn()], state)
    await session.sendMessage('start a count')
    await tick()
    await tick()
    assert.equal(state.turns.length, 1)
    assert.equal(history().length, 0)
  })
})
