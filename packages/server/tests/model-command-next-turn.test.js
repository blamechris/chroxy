import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'
import { inputHandlers } from '../src/handlers/input-handlers.js'
import { resetModels } from '../src/models.js'
import { createSpy, createMockSession, nsCtx } from './test-helpers.js'

/**
 * #9912: `/model <id>` typed into a Claude Code (SDK) session.
 *
 * Before: the prompt went to Claude Code, which switched the model of that one
 * query's process and answered "Set model to ... for this session only"; the
 * next turn's query() was started with `options.model` = the session's pinned
 * model again, and the header never moved.
 *
 * The contract pinned here: after a `/model <id>` turn, the NEXT query's
 * `options.model` is the new id (and the header was told), or the command was
 * refused and nothing reached Claude Code. A REAL SdkSession behind the REAL
 * input handler; only `query()` is replaced.
 */

const tmp = mkdtempSync(join(tmpdir(), 'model-command-next-turn-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const stateFile = () => join(tmp, `state-${Math.random().toString(36).slice(2)}.json`)

async function until(cond, ms = 2000) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: condition not met before the deadline')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const result = { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0, usage: {} }

function sdkSession(model) {
  const session = new SdkSession({ cwd: tmp, stateFilePath: stateFile(), model })
  session._fetchSupportedModels = () => {}
  session._readEffectiveEffort = async () => {}
  const queries = []
  const prompts = []
  session._callQuery = (args) => {
    queries.push(args)
    const init = { type: 'system', subtype: 'init', session_id: 'sdk-1', model: args.options.model, tools: [] }
    const q = (async function* () { yield init; yield result })()
    q.close = () => {}
    q.interrupt = async () => {}
    return q
  }
  const send = session.sendMessage.bind(session)
  session.sendMessage = (prompt, attachments, options) => {
    prompts.push(prompt)
    return send(prompt, attachments, options)
  }
  const errors = []
  session.on('error', (e) => errors.push(e))
  return { session, queries, prompts, errors }
}

function makeCtx(entry) {
  const sessions = new Map([['s1', entry]])
  const sent = []
  const toSession = []
  const ctx = nsCtx({
    send: createSpy((_ws, msg) => { sent.push(msg) }),
    broadcast: createSpy(),
    broadcastToSession: createSpy((sid, msg) => { toSession.push({ sid, msg }) }),
    updatePrimary: createSpy(),
    getPrimary: () => undefined,
    sessionManager: {
      getSession: (id) => sessions.get(id),
      isBudgetPaused: () => false,
      recordUserInput: createSpy(),
      touchActivity: createSpy(),
      getHistoryCount: () => 0,
    },
    checkpointManager: { createCheckpoint: createSpy(async () => {}) },
  })
  return { ctx, sent, toSession }
}

const client = () => ({ id: 'client-1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1']) })
let idSeq = 0
const input = (data) => ({ data, sessionId: 's1', clientMessageId: `cmid-${++idSeq}` })
const acks = (sent) => sent.filter((m) => m.type === 'input_ack')
const modelChanged = (toSession) => toSession.filter(({ msg }) => msg.type === 'model_changed').map(({ msg }) => msg.model)

describe('#9912 /model in a Claude Code (SDK) session: the next turn runs the model the header shows', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  for (const typed of ['claude-opus-5-6', 'opus-5-6']) {
    it(`/model ${typed}: applied to the session; the /model turn and the next turn both query claude-opus-5-6`, async () => {
      const { session, queries, prompts } = sdkSession('claude-sonnet-5-5')
      const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })

      await inputHandlers.input({}, client(), input(`/model ${typed}`), ctx)
      await until(() => queries.length === 1 && !session.isRunning)
      assert.equal(session.model, 'claude-opus-5-6', 'the session stores the model')
      assert.deepEqual(modelChanged(toSession), ['opus-5-6'], 'the header was told, once')
      assert.equal(prompts[0], '/model claude-opus-5-6', 'Claude Code is told the id the session now runs')
      assert.equal(queries[0].options.model, 'claude-opus-5-6')

      await inputHandlers.input({}, client(), input('hello'), ctx)
      await until(() => queries.length === 2 && !session.isRunning)
      assert.equal(queries[1].options.model, 'claude-opus-5-6', 'the NEXT query runs the new model')
      assert.ok(acks(sent).every((a) => a.status === 'accepted'), JSON.stringify(acks(sent)))
      session.destroy()
    })
  }

  it('an id the session cannot use is refused with a reason; nothing is sent and the next turn keeps the model the header shows', async () => {
    const { session, queries, prompts } = sdkSession('claude-sonnet-5-5')
    const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })

    await inputHandlers.input({}, client(), input('/model claude-opus-9-9'), ctx)
    assert.equal(prompts.length, 0, 'nothing reached the provider')
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(modelChanged(toSession), [])
    const error = sent.find((m) => m.type === 'session_error')
    assert.ok(error && /claude-opus-9-9/.test(error.message) && /model list/.test(error.message), JSON.stringify(error))
    const [ack] = acks(sent)
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.retrySafe, true)
    assert.equal(ack.reason, 'model_command_refused')

    await inputHandlers.input({}, client(), input('hello'), ctx)
    await until(() => queries.length === 1 && !session.isRunning)
    assert.equal(queries[0].options.model, 'claude-sonnet-5-5')
    session.destroy()
  })

  it('an argument that is not one model id is refused before any lookup or setModel', async () => {
    const { session, prompts } = sdkSession('claude-sonnet-5-5')
    const setModel = session.setModel.bind(session)
    const setModelCalls = []
    session.setModel = (m) => { setModelCalls.push(m); return setModel(m) }
    const { ctx, sent } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })

    await inputHandlers.input({}, client(), input('/model --dangerously-skip-permissions'), ctx)
    assert.equal(prompts.length, 0)
    assert.deepEqual(setModelCalls, [])
    assert.equal(acks(sent)[0].reason, 'model_command_invalid')
    assert.ok(sent.some((m) => m.type === 'session_error' && /exactly one model id/.test(m.message)))
    session.destroy()
  })

  it('a /model that reaches the SDK session by another route is refused there, and the next turn keeps the session model', async () => {
    const { session, queries, errors } = sdkSession('claude-sonnet-5-5')
    const admissions = []
    await session.sendMessage('/model claude-opus-5-6', [], { onInputAdmission: (a) => admissions.push(a) })
    assert.equal(queries.length, 0, 'Claude Code never saw it')
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.equal(errors.at(-1)?.code, 'model_command_refused')
    assert.deepEqual(
      { status: admissions.at(-1)?.status, delivery: admissions.at(-1)?.delivery, retrySafe: admissions.at(-1)?.retrySafe },
      { status: 'rejected', delivery: 'not_dispatched', retrySafe: true },
    )
    assert.equal(session.isRunning, false, 'no turn was left open')

    await session.sendMessage('hello', [], {})
    await until(() => queries.length === 1 && !session.isRunning)
    assert.equal(queries[0].options.model, 'claude-sonnet-5-5')
    session.destroy()
  })
})

describe('#9912 /model refusals and pass-through in the input handler', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  it('mid-turn: refused (not queued), so later queued messages cannot run on a model the header never showed', async () => {
    const session = createMockSession()
    session._isBusy = true
    const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
    assert.equal(session.sendMessage.callCount, 0)
    assert.equal(session.model, 'claude-sonnet-4-6')
    assert.deepEqual(modelChanged(toSession), [])
    assert.equal(acks(sent)[0].reason, 'model_command_busy')
  })

  it('a provider without Claude Code\'s /model (BYOK) gets the text as typed', async () => {
    const session = createMockSession()
    const { ctx } = makeCtx({ session, provider: 'claude-byok', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
    assert.equal(session.setModel.callCount, 0)
    assert.equal(session.sendMessage.callCount, 1)
    assert.equal(session.sendMessage.lastCall[0], '/model claude-opus-5-6')
  })

  it('a bare /model (report the current model) is sent as typed', async () => {
    const session = createMockSession()
    const { ctx } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input('/model'), ctx)
    assert.equal(session.setModel.callCount, 0)
    assert.equal(session.sendMessage.lastCall[0], '/model')
  })
})
