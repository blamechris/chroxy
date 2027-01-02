import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { Writable, Readable } from 'node:stream'
import { SdkSession } from '../src/sdk-session.js'
import { CliSession } from '../src/cli-session.js'
import { SessionManager } from '../src/session-manager.js'
import { inputHandlers, handleTypedModelCommand } from '../src/handlers/input-handlers.js'
import { resetModels, resolveModelId } from '../src/models.js'
import { MODEL_COMMAND_USE_PICKER, parseModelCommand, modelCommandMismatch } from '../src/model-command.js'
import { QuestionRouteMap } from '../src/question-route-map.js'
import { resendPendingQuestions } from '../src/ws-history.js'
import { createSpy, createMockSession, nsCtx } from './test-helpers.js'
import { principalClient } from './principal-test-helpers.js'

/**
 * #9912: `/model <id>` typed into a Claude Code (SDK / CLI) session.
 *
 * Before: the prompt went to Claude Code, which switched the model of that one
 * query's process and answered "Set model to ... for this session only"; the
 * next turn's query() was started with `options.model` = the session's pinned
 * model again, and the header never moved.
 *
 * The contract pinned here: a typed `/model <id>` is applied to the session
 * (stored model, `model_changed`, an accepted ack) and NOTHING reaches the
 * provider, so it is never a model turn; the NEXT query's `options.model` is the
 * new id. Or it is refused before anything changes. A REAL SdkSession behind the
 * REAL input handler; only `query()` is replaced.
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
  const setModel = session.setModel.bind(session)
  const setModelCalls = []
  session.setModel = (m) => { setModelCalls.push(m); return setModel(m) }
  const errors = []
  session.on('error', (e) => errors.push(e))
  return { session, queries, prompts, errors, setModelCalls }
}

function makeCtx(entry, smOver = {}) {
  const sessions = new Map([['s1', entry]])
  const sent = []
  const toSession = []
  const peers = []
  const recorded = []
  const notices = []
  const checkpoints = []
  const ctx = nsCtx({
    send: createSpy((_ws, msg) => { sent.push(msg) }),
    broadcast: createSpy((msg) => { peers.push(msg) }),
    // The user_input echo is session-scoped (#10392); tests read it from `peers`.
    broadcastToSession: createSpy((sid, msg) => { if (msg.type === 'user_input') peers.push(msg); else toSession.push({ sid, msg }) }),
    updatePrimary: createSpy(),
    getPrimary: () => undefined,
    sessionManager: {
      getSession: (id) => sessions.get(id),
      isBudgetPaused: () => false,
      recordUserInput: createSpy((sid, text, messageId, options) => { recorded.push({ sid, text, messageId, options }) }),
      touchActivity: createSpy(),
      getHistoryCount: () => 0,
      recordSessionNotice: createSpy((sid, content) => { notices.push(content); return true }),
      ...smOver,
    },
    checkpointManager: { createCheckpoint: createSpy(async (cp) => { checkpoints.push(cp) }) },
  })
  return { ctx, sent, toSession, peers, recorded, notices, checkpoints }
}

const client = () => ({ id: 'client-1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1']) })
let idSeq = 0
const input = (data, over = {}) => ({ data, sessionId: 's1', clientMessageId: `cmid-${++idSeq}`, ...over })
const acks = (sent) => sent.filter((m) => m.type === 'input_ack')
const modelChanged = (toSession) => toSession.filter(({ msg }) => msg.type === 'model_changed').map(({ msg }) => msg.model)

describe('#9912 /model in a Claude Code (SDK) session: applied to the session, never a model turn', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  for (const typed of ['claude-opus-5-6', 'opus-5-6']) {
    it(`/model ${typed}: stored and announced, nothing sent; the next turn queries claude-opus-5-6`, async () => {
      const { session, queries, prompts } = sdkSession('claude-sonnet-5-5')
      // A session with a resume id would get a pre-turn checkpoint for a real turn.
      session._sdkSessionId = 'resume-1'
      const { ctx, sent, toSession, peers, recorded, notices, checkpoints } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })

      const msg = input(`/model ${typed}`)
      await inputHandlers.input({}, client(), msg, ctx)
      assert.equal(session.model, 'claude-opus-5-6', 'the session stores the model')
      assert.deepEqual(modelChanged(toSession), ['opus-5-6'], 'the header was told, once')
      assert.deepEqual(prompts, [], 'nothing reached the provider')
      assert.equal(queries.length, 0, 'no query ran: not a model turn')
      assert.equal(checkpoints.length, 0, 'no pre-turn checkpoint for a command that runs no turn')
      const [ack] = acks(sent)
      assert.deepEqual(
        { status: ack.status, delivery: ack.delivery, retrySafe: ack.retrySafe, reason: ack.reason },
        { status: 'accepted', delivery: 'not_dispatched', retrySafe: false, reason: 'model_command_applied' },
      )
      assert.ok(/claude-opus-5-6/.test(ack.message), ack.message)
      // History and every other client get what was typed, under one id.
      assert.deepEqual(recorded.map((r) => r.text), [`/model ${typed}`])
      // A setting, not a prompt: recorded without naming the session after it.
      assert.deepEqual(recorded[0].options, { autoLabel: false, attempt: 1 })
      const echo = peers.find((m) => m.type === 'user_input')
      assert.equal(echo?.text, `/model ${typed}`)
      assert.equal(echo?.messageId, recorded[0].messageId)
      assert.equal(recorded[0].messageId, msg.clientMessageId)
      assert.equal(notices.length, 1)
      assert.ok(/Model set to claude-opus-5-6/.test(notices[0]), notices[0])
      assert.equal(sent.filter((m) => m.type === 'session_error').length, 0)

      await inputHandlers.input({}, client(), input('hello'), ctx)
      await until(() => queries.length === 1 && !session.isRunning)
      assert.equal(checkpoints.length, 1, 'control: a real turn on the same session does get its checkpoint')
      assert.equal(queries[0].options.model, 'claude-opus-5-6', 'the NEXT query runs the new model')
      assert.equal(prompts.at(-1), 'hello')
      session.destroy()
    })
  }

  it('the session\'s own model: accepted, nothing changes and nothing is announced as a change', async () => {
    const { session, prompts } = sdkSession('claude-opus-5-6')
    const { ctx, sent, toSession, notices } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
    assert.deepEqual(prompts, [])
    assert.deepEqual(modelChanged(toSession), [])
    assert.equal(acks(sent)[0].status, 'accepted')
    assert.ok(/already uses claude-opus-5-6/.test(notices[0]), notices[0])
    session.destroy()
  })

  it('an alias of the session\'s own model: the handler says "already uses", and it is never forwarded to the backstop', async () => {
    const alias = 'opus-5-6'
    assert.equal(resolveModelId(alias), 'claude-opus-5-6', 'precondition: chroxy maps the alias to the session model')
    const { session, prompts, queries, errors } = sdkSession('claude-opus-5-6')
    const { ctx, sent, toSession, notices } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input(`/model ${alias}`), ctx)
    assert.deepEqual(prompts, [], 'not forwarded: the backstop would refuse an alias')
    assert.equal(queries.length, 0)
    assert.equal(errors.length, 0)
    assert.deepEqual(modelChanged(toSession), [])
    assert.equal(acks(sent)[0].status, 'accepted')
    assert.ok(/already uses claude-opus-5-6/.test(notices[0]), notices[0])
    session.destroy()
  })

  it('a retransmit of an applied /model is a duplicate, not uncertain, and applies nothing twice', async () => {
    const { session, setModelCalls } = sdkSession('claude-sonnet-5-5')
    const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    const msg = input('/model claude-opus-5-6')
    await inputHandlers.input({}, client(), msg, ctx)
    await inputHandlers.input({}, client(), { ...msg }, ctx)
    assert.deepEqual(acks(sent).map((a) => a.status), ['accepted', 'duplicate'])
    assert.equal(setModelCalls.length, 1)
    assert.deepEqual(modelChanged(toSession), ['opus-5-6'])
    session.destroy()
  })

  it('model_changed goes out right after setModel, before history, activity, primary and the echo', async () => {
    const { session } = sdkSession('claude-sonnet-5-5')
    const order = []
    const { ctx } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp }, {
      recordUserInput: () => { order.push('recordUserInput') },
      touchActivity: () => { order.push('touchActivity') },
    })
    const setModel = session.setModel
    session.setModel = (m) => { order.push('setModel'); return setModel(m) }
    ctx.transport.broadcastToSession = (_sid, msg) => { order.push(msg.type) }
    ctx.transport.updatePrimary = () => { order.push('updatePrimary') }
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
    assert.deepEqual(order, ['setModel', 'model_changed', 'recordUserInput', 'touchActivity', 'updatePrimary', 'user_input'])
    session.destroy()
  })

  it('a throw while recording leaves the header told: the model changed and model_changed went out', () => {
    const { session } = sdkSession('claude-sonnet-5-5')
    const { ctx, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp }, {
      recordUserInput: () => { throw new Error('history write failed') },
    })
    assert.throws(() => handleTypedModelCommand({}, client(), { clientMessageId: 'c-throw' }, ctx, {
      entry: { session, provider: 'claude-sdk' }, sessionId: 's1', text: '/model claude-opus-5-6',
      inputRecord: null, attachmentCount: 0, contextCount: 0,
    }), /history write failed/)
    assert.equal(session.model, 'claude-opus-5-6')
    assert.deepEqual(modelChanged(toSession), ['opus-5-6'])
    session.destroy()
  })

  it('an id the session cannot use is refused with a reason; nothing changes and the next turn keeps the model', async () => {
    const { session, queries, prompts } = sdkSession('claude-sonnet-5-5')
    const { ctx, sent, toSession, recorded } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })

    await inputHandlers.input({}, client(), input('/model claude-opus-9-9'), ctx)
    assert.equal(prompts.length, 0, 'nothing reached the provider')
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(modelChanged(toSession), [])
    assert.deepEqual(recorded, [], 'a refused command is not history')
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
    const { session, prompts, setModelCalls } = sdkSession('claude-sonnet-5-5')
    const { ctx, sent } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })

    await inputHandlers.input({}, client(), input('/model --dangerously-skip-permissions'), ctx)
    assert.equal(prompts.length, 0)
    assert.deepEqual(setModelCalls, [])
    assert.equal(acks(sent)[0].reason, 'model_command_invalid')
    assert.ok(sent.some((m) => m.type === 'session_error' && /exactly one model id/.test(m.message)))
    session.destroy()
  })

  it('with an attachment or selected context: refused, nothing changed and nothing dropped silently', async () => {
    for (const extra of [
      { attachments: [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: 'a.png' }] },
      { context: { version: 1, items: [{
        id: 'c1', kind: 'text', lifetime: 'one_turn', mediaType: 'text/plain', sizeBytes: 18,
        provenance: { source: 'clipboard' }, content: { type: 'text', text: 'some selected text' },
      }] } },
    ]) {
      const { session, prompts, setModelCalls } = sdkSession('claude-sonnet-5-5')
      const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
      await inputHandlers.input({}, client(), input('/model claude-opus-5-6', extra), ctx)
      const [ack] = acks(sent)
      assert.equal(ack?.reason, 'model_command_with_attachments', JSON.stringify(sent))
      assert.equal(ack.status, 'rejected')
      assert.equal(ack.retrySafe, true)
      assert.deepEqual(setModelCalls, [])
      assert.equal(session.model, 'claude-sonnet-5-5')
      assert.deepEqual(modelChanged(toSession), [])
      assert.deepEqual(prompts, [])
      assert.ok(sent.some((m) => m.type === 'session_error' && /on its own/.test(m.message)))
      session.destroy()
    }
  })

  it('while another input\'s continuation-seed claim is open: refused, and nothing changes', async () => {
    const { session, prompts, setModelCalls } = sdkSession('claude-sonnet-5-5')
    const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp }, {
      continuationSeedClaimPending: () => true,
    })
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
    assert.equal(acks(sent)[0].reason, 'continuation_seed_pending')
    assert.equal(acks(sent)[0].retrySafe, true)
    assert.deepEqual(setModelCalls, [])
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(modelChanged(toSession), [])
    assert.deepEqual(prompts, [])
    session.destroy()
  })

  // Each state in which a turn is running or already lined up: a model change now
  // would apply to messages queued under the model the header showed.
  const pendingStates = [
    ['a turn is running', (s) => { s._isBusy = true }, (s) => { s._isBusy = false }],
    ['a finished turn is still draining', (s) => { s._drainingTurn = { busyClearedAt: 1 } }, (s) => { s._drainingTurn = null }],
    ['a follow-up waits in the outgoing queue', (s) => { s._outgoingQueue.push({ prompt: 'queued', sendOptions: {} }) }, (s) => { s._outgoingQueue.length = 0 }],
    ['a dequeued follow-up has not started yet', (s) => { s._dequeuesInFlight = 1 }, (s) => { s._dequeuesInFlight = 0 }],
  ]
  for (const [label, enter, leave] of pendingStates) {
    it(`${label}: refused model_command_busy, nothing changes`, async () => {
      const { session, prompts, setModelCalls } = sdkSession('claude-sonnet-5-5')
      const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
      enter(session)
      assert.equal(session.hasTurnWorkPending(), true, 'the session reports the pending work')
      await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
      leave(session)
      assert.equal(acks(sent)[0]?.reason, 'model_command_busy', JSON.stringify(sent))
      assert.deepEqual(setModelCalls, [], 'setModel never ran')
      assert.equal(session.model, 'claude-sonnet-5-5')
      assert.deepEqual(modelChanged(toSession), [])
      assert.deepEqual(prompts, [])
      assert.equal(session.hasTurnWorkPending(), false, 'control: idle again')
      session.destroy()
    })
  }

  for (const provider of [undefined, 'no-such-provider']) {
    it(`entry provider ${provider === undefined ? 'missing' : 'unresolvable'}: the session class decides, so it is applied, not sent`, async () => {
      const { session, prompts } = sdkSession('claude-sonnet-5-5')
      const { ctx, sent } = makeCtx({ session, provider, name: 'S', cwd: tmp })
      await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
      assert.deepEqual(prompts, [])
      assert.equal(session.model, 'claude-opus-5-6')
      assert.equal(acks(sent)[0].status, 'accepted')
      session.destroy()
    })
  }

  it('a /model that reaches the SDK session by another route is refused there, and the next turn keeps the session model', async () => {
    const { session, queries, errors } = sdkSession('claude-sonnet-5-5')
    const admissions = []
    await session.sendMessage('/model claude-opus-5-6', [], { onInputAdmission: (a) => admissions.push(a) })
    assert.equal(queries.length, 0, 'Claude Code never saw it')
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.equal(errors.at(-1)?.code, 'model_command_refused')
    assert.equal(errors.at(-1)?.message, MODEL_COMMAND_USE_PICKER)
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

describe('#9912 an agent principal cannot change a model with a typed /model', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  it('the real input handler refuses a principal before the /model step: model unchanged, no model_changed', async () => {
    const { session, prompts, setModelCalls } = sdkSession('claude-sonnet-5-5')
    const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    const principal = principalClient({ activeSessionId: 's1', subscribedSessionIds: new Set(['s1']) })
    await inputHandlers.input({}, principal, input('/model claude-opus-5-6'), ctx)
    assert.deepEqual(setModelCalls, [])
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(modelChanged(toSession), [])
    assert.deepEqual(prompts, [])
    assert.ok(sent.some((m) => m.code === 'scope_denied'), JSON.stringify(sent))
    session.destroy()
  })

  it('the /model step refuses a principal on its own, before setModel', () => {
    const { session, setModelCalls } = sdkSession('claude-sonnet-5-5')
    const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    const principal = principalClient({ activeSessionId: 's1', subscribedSessionIds: new Set(['s1']) })
    const handled = handleTypedModelCommand({}, principal, { clientMessageId: 'c1' }, ctx, {
      entry: { session, provider: 'claude-sdk' }, sessionId: 's1', text: '/model claude-opus-5-6',
      inputRecord: null, attachmentCount: 0, contextCount: 0,
    })
    assert.equal(handled, true)
    assert.deepEqual(setModelCalls, [])
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(modelChanged(toSession), [])
    assert.ok(sent.some((m) => m.type === 'session_error' && /cannot change the session's model/.test(m.message)))
    // Positive control: the same call for a host client applies it.
    assert.equal(handleTypedModelCommand({}, client(), { clientMessageId: 'c2' }, ctx, {
      entry: { session, provider: 'claude-sdk' }, sessionId: 's1', text: '/model claude-opus-5-6',
      inputRecord: null, attachmentCount: 0, contextCount: 0,
    }), true)
    assert.equal(session.model, 'claude-opus-5-6')
    session.destroy()
  })
})

// The CLI provider keeps one process; setModel respawns it with the new model
// (`_onModelChanged` -> `_killAndRespawn('model_switch')`), so it needs no
// forwarded `/model` either.
const cliSessions = []
afterEach(() => {
  for (const s of cliSessions) {
    s._child = null
    try { const r = s.destroy(); if (r && typeof r.catch === 'function') r.catch(() => {}) } catch {}
  }
  cliSessions.length = 0
})

function cliSession(model) {
  const session = new CliSession({ cwd: tmp, model })
  cliSessions.push(session)
  const respawns = []
  session._killAndRespawn = (reason) => { respawns.push({ reason, model: session.model }) }
  const writes = []
  const child = new EventEmitter()
  child.stdin = new Writable({ write(chunk, _enc, cb) { writes.push(String(chunk)); cb() } })
  child.stdout = new Readable({ read() {} })
  child.stderr = new Readable({ read() {} })
  child.pid = 1
  child.kill = () => true
  session._child = child
  session._processReady = true
  const errors = []
  session.on('error', (e) => errors.push(e))
  return { session, respawns, writes, errors }
}

describe('#9912 /model in a Claude Code (CLI) session', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  it('applied by respawning the process on the new model; nothing is written to it', async () => {
    const { session, respawns, writes } = cliSession('claude-sonnet-5-5')
    const { ctx, sent, toSession } = makeCtx({ session, provider: 'claude-cli', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
    assert.equal(session.model, 'claude-opus-5-6')
    assert.deepEqual(respawns, [{ reason: 'model_switch', model: 'claude-opus-5-6' }])
    assert.deepEqual(writes, [], 'no stdin write: not a model turn')
    assert.equal(session.outgoingQueueLength, 0)
    assert.deepEqual(modelChanged(toSession), ['opus-5-6'])
    assert.equal(acks(sent)[0].status, 'accepted')
  })

  it('a prompt queued while the child is not ready counts as pending: refused, nothing changes', async () => {
    const { session, respawns } = cliSession('claude-sonnet-5-5')
    session.enqueueOutgoingMessage({ prompt: 'parked', attachments: undefined, sendOptions: {} })
    const { ctx, sent } = makeCtx({ session, provider: 'claude-cli', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6'), ctx)
    assert.equal(acks(sent)[0].reason, 'model_command_busy')
    assert.equal(session.model, 'claude-sonnet-5-5')
    assert.deepEqual(respawns, [])
    session.clearOutgoingQueue({ emit: false })
  })

  for (const busy of [false, true]) {
    it(`a /model naming another model that reaches sendMessage by another route is refused${busy ? ' (even mid-turn, before queueing)' : ''}`, async () => {
      const { session, writes, errors } = cliSession('claude-sonnet-5-5')
      session._isBusy = busy
      const admissions = []
      await session.sendMessage('/model claude-opus-5-6', [], { onInputAdmission: (a) => admissions.push(a) })
      session._isBusy = false
      assert.deepEqual(writes, [])
      assert.equal(session.outgoingQueueLength, 0, 'not queued')
      assert.equal(session.model, 'claude-sonnet-5-5')
      assert.equal(errors.at(-1)?.code, 'model_command_refused')
      assert.ok(!/type \/model/.test(errors.at(-1)?.message), 'never tells the person to type the command again')
      assert.deepEqual(
        { status: admissions.at(-1)?.status, delivery: admissions.at(-1)?.delivery, retrySafe: admissions.at(-1)?.retrySafe, reason: admissions.at(-1)?.reason },
        { status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason: 'model_command_refused' },
      )
    })
  }

  it('control: an ordinary prompt and a /model naming the session\'s own model are written', async () => {
    const { session, writes } = cliSession('claude-sonnet-5-5')
    await session.sendMessage('hello', [], {})
    assert.equal(writes.length, 1)
    session._isBusy = false
    await session.sendMessage('/model claude-sonnet-5-5', [], {})
    assert.equal(writes.length, 2)
    session._isBusy = false
  })
})

// A stub transform that strips a leading filler word, the way voice cleanup does.
const stripFiller = { hasTransforms: true, apply: (m) => m.replace(/^um\s+/, '') }

describe('#9912 the backstop checks the text Claude Code will receive, after transforms', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  it('SDK: "um /model <other>" becomes "/model <other>" after transforms and is refused; no query', async () => {
    const { session, queries, errors } = sdkSession('claude-sonnet-5-5')
    session._transformPipeline = stripFiller
    const admissions = []
    await session.sendMessage('um /model claude-opus-5-6', [], { onInputAdmission: (a) => admissions.push(a) })
    assert.equal(queries.length, 0, 'Claude Code never saw it')
    assert.equal(errors.at(-1)?.code, 'model_command_refused')
    assert.equal(admissions.at(-1)?.reason, 'model_command_refused')
    assert.equal(session.isRunning, false)
    // Control: an ordinary prompt still runs, transformed.
    await session.sendMessage('um hello', [], {})
    await until(() => queries.length === 1 && !session.isRunning)
    session.destroy()
  })

  for (const busy of [false, true]) {
    it(`CLI: "um /model <other>" is refused after transforms${busy ? ' (mid-turn, before queueing)' : ''}; nothing written`, async () => {
      const { session, writes, errors } = cliSession('claude-sonnet-5-5')
      session._transformPipeline = stripFiller
      session._isBusy = busy
      await session.sendMessage('um /model claude-opus-5-6', [], {})
      session._isBusy = false
      assert.deepEqual(writes, [])
      assert.equal(session.outgoingQueueLength, 0, 'not queued')
      assert.equal(errors.at(-1)?.code, 'model_command_refused')
    })
  }

  it('CLI: the real voice cleanup turns "um /model opus" into "/model opus." and it is refused', async () => {
    const { MessageTransformPipeline } = await import('../src/message-transform.js')
    const { session, writes, errors } = cliSession('claude-sonnet-5-5')
    session._transformPipeline = new MessageTransformPipeline(['voiceCleanup'])
    await session.sendMessage('um /model opus', [], { isVoice: true })
    assert.deepEqual(writes, [])
    assert.equal(errors.at(-1)?.code, 'model_command_refused')
  })

  it('CLI control: "um hello" is written as the transformed "hello"', async () => {
    const { session, writes } = cliSession('claude-sonnet-5-5')
    session._transformPipeline = stripFiller
    await session.sendMessage('um hello', [], {})
    assert.equal(writes.length, 1)
    assert.equal(JSON.parse(writes[0]).message.content[0].text, 'hello')
    session._isBusy = false
  })

  it('CLI: a queued "um /model <other>" is refused when it leaves the queue, and the prompt behind it is written', async () => {
    const { session, writes, errors } = cliSession('claude-sonnet-5-5')
    session._isBusy = true
    // Queued while no transform applied, so only the check at dequeue can see it.
    session._transformPipeline = { hasTransforms: false, apply: (m) => m }
    await session.sendMessage('um /model claude-opus-5-6', [], {})
    await session.sendMessage('next', [], {})
    assert.equal(session.outgoingQueueLength, 2)
    session._transformPipeline = stripFiller
    session._isBusy = false
    session.dequeueNextOutgoing()
    await until(() => writes.length === 1)
    assert.equal(JSON.parse(writes[0]).message.content[0].text, 'next')
    assert.equal(errors.at(-1)?.code, 'model_command_refused')
  })
})

describe('#9912 the claude-cli question answer route gets the same backstop', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  function asking(model = 'claude-sonnet-5-5') {
    const out = cliSession(model)
    out.session._waitingForAnswer = true
    out.session._pendingQuestion = { toolUseId: 'q1', questions: [{ question: 'Which?', options: [] }] }
    return out
  }

  it('an Other answer "/model <other>" is refused: nothing written, the question stays pending, false is returned', () => {
    const { session, writes, errors } = asking()
    const delivered = session.respondToQuestion('Other', undefined, 'q1', { freeformText: '/model claude-haiku-4-5' })
    assert.equal(delivered, false)
    assert.deepEqual(writes, [])
    assert.equal(session._waitingForAnswer, true)
    assert.deepEqual(session.getPendingQuestions().map((q) => q.toolUseId), ['q1'])
    assert.equal(errors.at(-1)?.code, 'model_command_refused')
  })

  it('a plain answer "/model <other>" is refused the same way', () => {
    const { session, writes } = asking()
    assert.equal(session.respondToQuestion('/model claude-haiku-4-5', undefined, 'q1'), false)
    assert.deepEqual(writes, [])
    assert.equal(session.getPendingQuestions().length, 1)
  })

  it('a normal answer is still written and ends the question', () => {
    const { session, writes, errors } = asking()
    assert.notEqual(session.respondToQuestion('Yes', undefined, 'q1'), false)
    assert.equal(writes.length, 1)
    assert.equal(JSON.parse(writes[0]).message.content[0].text, 'Yes')
    assert.equal(session._waitingForAnswer, false)
    assert.deepEqual(session.getPendingQuestions(), [])
    assert.equal(errors.length, 0)
  })

  it('"/model <the session\'s exact id>" is written; an alias of it is refused (Claude Code resolves aliases itself)', () => {
    const { session, writes } = asking('claude-sonnet-5-5')
    assert.equal(session.respondToQuestion('/model sonnet-5-5', undefined, 'q1'), false)
    assert.deepEqual(writes, [])
    assert.notEqual(session.respondToQuestion('/model claude-sonnet-5-5', undefined, 'q1'), false)
    assert.equal(writes.length, 1)
  })

  // The handler's ctx, with `resendPendingQuestions` wired to the real ws-history
  // implementation (as ws-server does), recording every frame sent to whom.
  function handlerCtx(session, routes) {
    const questionSessionMap = new QuestionRouteMap()
    for (const id of routes) questionSessionMap.set(id, 's1')
    const sent = []
    const broadcasts = []
    const marked = []
    const sessionManager = { getSession: () => ({ session }), recordQuestionAnswered: (_s, id) => marked.push(id) }
    const send = (ws, frame) => sent.push({ ws, frame })
    const ctx = {
      permissions: { questionSessionMap },
      sessions: { sessionManager },
      transport: {
        send,
        broadcastToSession: (sid, frame) => broadcasts.push({ sid, frame }),
        resendPendingQuestions: (ws, sid) => resendPendingQuestions({ sessionManager, send }, ws, sid),
      },
    }
    return { ctx, questionSessionMap, sent, broadcasts, marked }
  }
  const c = { id: 'c1', boundSessionId: 's1', activeSessionId: 's1' }

  it('through the handler: the refused answer is reported not delivered, its route is kept, and a corrected answer lands', () => {
    const { session, writes } = asking()
    const { ctx, questionSessionMap, sent, broadcasts, marked } = handlerCtx(session, ['q1'])
    const ws = { readyState: 1 }
    inputHandlers.user_question_response(ws, c, { type: 'user_question_response', toolUseId: 'q1', answer: 'Other', freeformText: '/model claude-haiku-4-5' }, ctx)
    assert.deepEqual(writes, [])
    // The sender is told, then its card (which the notice ends) is revived by a
    // live re-send of the question it can still answer.
    assert.deepEqual(sent.map(({ frame }) => frame.type), ['error', 'user_question'])
    assert.ok(sent.every((s) => s.ws === ws), 'both go to the answering client only')
    const [notice, resent] = sent.map((s) => s.frame)
    assert.equal(notice.code, 'QUESTION_NOT_DELIVERED')
    assert.equal(notice.toolUseId, 'q1')
    assert.match(notice.message, /\/model command cannot be sent as an answer/)
    assert.match(notice.message, /still waiting/)
    assert.deepEqual(resent, { type: 'user_question', sessionId: 's1', toolUseId: 'q1', questions: [{ question: 'Which?', options: [] }] })
    assert.deepEqual(broadcasts, [], 'no other client is told anything: the question never stopped waiting for them')
    assert.deepEqual(marked, [], 'not recorded as answered')
    assert.equal(questionSessionMap.get('q1'), 's1', 'route kept for the question that is still waiting')

    sent.length = 0
    inputHandlers.user_question_response(ws, c, { type: 'user_question_response', toolUseId: 'q1', answer: 'Yes' }, ctx)
    assert.equal(writes.length, 1)
    assert.equal(JSON.parse(writes[0]).message.content[0].text, 'Yes')
    assert.deepEqual(marked, ['q1'])
    assert.deepEqual(sent.filter(({ frame }) => frame.type === 'user_question'), [], 'a delivered answer re-sends nothing')
  })

  it('through the handler: a refused answer for a question no longer waiting (another is) drops its route and is not re-sent', () => {
    const { session, writes } = asking()
    // q1 is still routed, but the child now waits on q2.
    session._pendingQuestion = { toolUseId: 'q2', questions: [{ question: 'Then?', options: [] }] }
    const { ctx, questionSessionMap, sent, broadcasts, marked } = handlerCtx(session, ['q1', 'q2'])
    const ws = { readyState: 1 }
    inputHandlers.user_question_response(ws, c, { type: 'user_question_response', toolUseId: 'q1', answer: '/model claude-haiku-4-5' }, ctx)
    assert.deepEqual(writes, [])
    assert.equal(questionSessionMap.has('q1'), false, 'the route of a question that is not waiting is not restored')
    assert.equal(questionSessionMap.get('q2'), 's1', 'the waiting question keeps its route')
    assert.deepEqual(sent.map(({ frame }) => frame.type), ['error'], 'no question is re-sent')
    assert.equal(sent[0].frame.code, 'QUESTION_NOT_DELIVERED')
    assert.equal(sent[0].frame.toolUseId, 'q1')
    assert.match(sent[0].frame.message, /no longer waiting/)
    assert.deepEqual(broadcasts, [])
    assert.deepEqual(marked, [])
  })
})

describe('#9912 /model refusals and pass-through in the input handler', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  it('a session without hasTurnWorkPending still refuses when setModel reports busy', async () => {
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

  it('a prompt whose first line is a bare /model is sent as typed, not refused as a malformed command', async () => {
    for (const text of ['/model\n\nExplain what this command does', '/model\r\nExplain what this command does']) {
      const session = createMockSession()
      const { ctx, sent } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
      await inputHandlers.input({}, client(), input(text), ctx)
      assert.equal(session.setModel.callCount, 0)
      assert.equal(session.sendMessage.callCount, 1, JSON.stringify(text))
      assert.equal(session.sendMessage.lastCall[0], text)
      assert.equal(acks(sent).filter((a) => a.reason === 'model_command_invalid').length, 0)
    }
  })

  it('a first line /model <id> with more text after it is refused as invalid, telling the person to send it on its own', async () => {
    const session = createMockSession()
    const { ctx, sent } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
    await inputHandlers.input({}, client(), input('/model claude-opus-5-6\r\nand explain the difference'), ctx)
    assert.equal(session.setModel.callCount, 0)
    assert.equal(session.sendMessage.callCount, 0, 'never reaches Claude Code')
    const [ack] = acks(sent)
    assert.equal(ack.reason, 'model_command_invalid')
    assert.match(ack.message, /on its own/)
  })
})

/**
 * #9912 review: the provider backstop refusing a DEQUEUED item. A `/model` naming
 * the session's model may wait in a queue behind a turn; the picker can then move
 * the session's model, so at flush it names another model and is refused. The
 * refusal held the drain slot: the ordinary prompt queued behind it must still be
 * delivered, and the refused item must be reported as not sent, never as flushed.
 */
describe('#9912 a queued /model refused at flush does not strand the queue behind it', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  const dequeuedEvents = (session) => {
    const out = []
    session.on('message_dequeued', (e) => out.push(e))
    return out
  }

  it('SDK: the next queued prompt runs on the new model; the /model item is cancelled/refused, not flushed', async () => {
    const { session, queries, errors } = sdkSession('claude-sonnet-5-5')
    const dequeued = dequeuedEvents(session)
    session._isBusy = true // a turn is running
    await session.sendMessage('/model claude-sonnet-5-5', [], { clientMessageId: 'q-model' })
    await session.sendMessage('hello', [], { clientMessageId: 'q-hello' })
    assert.equal(session.outgoingQueueLength, 2, 'precondition: both queued')
    session.model = 'claude-opus-5-6' // the picker moved the model while they waited
    session._isBusy = false
    session.dequeueNextOutgoing() // the turn's end drains one item
    await until(() => queries.length === 1 && !session.isRunning)
    assert.equal(queries[0].options.model, 'claude-opus-5-6')
    assert.deepEqual(
      dequeued.map(({ clientMessageId, reason, notSentReason }) => ({ clientMessageId, reason, notSentReason })),
      [
        { clientMessageId: 'q-model', reason: 'cancelled', notSentReason: 'refused' },
        { clientMessageId: 'q-hello', reason: 'flush', notSentReason: undefined },
      ],
    )
    assert.equal(errors.filter((e) => e.code === 'model_command_refused').length, 1)
    assert.equal(session.outgoingQueueLength, 0)
    session.destroy()
  })

  it('CLI: the next queued prompt is written; the /model item is cancelled/refused, not flushed', async () => {
    const { session, writes, errors } = cliSession('claude-sonnet-5-5')
    const dequeued = dequeuedEvents(session)
    session._isBusy = true
    await session.sendMessage('/model claude-sonnet-5-5', [], { clientMessageId: 'q-model' })
    await session.sendMessage('hello', [], { clientMessageId: 'q-hello' })
    assert.equal(session.outgoingQueueLength, 2, 'precondition: both queued')
    session.model = 'claude-opus-5-6'
    session._isBusy = false
    session.dequeueNextOutgoing()
    await until(() => writes.length === 1)
    assert.match(writes[0], /hello/)
    assert.ok(!/\/model/.test(writes[0]), 'the /model item was never written')
    assert.deepEqual(
      dequeued.map(({ clientMessageId, reason, notSentReason }) => ({ clientMessageId, reason, notSentReason })),
      [
        { clientMessageId: 'q-model', reason: 'cancelled', notSentReason: 'refused' },
        { clientMessageId: 'q-hello', reason: 'flush', notSentReason: undefined },
      ],
    )
    assert.equal(errors.filter((e) => e.code === 'model_command_refused').length, 1)
    session._isBusy = false
  })

  it('CLI not-ready input: a queued /model refused after a model change does not strand the prompt behind it', async () => {
    const { session, writes, errors } = cliSession('claude-opus-5-6')
    session.enqueueOutgoingMessage({ prompt: '/model claude-sonnet-5-5', attachments: undefined, sendOptions: {} })
    session.enqueueOutgoingMessage({ prompt: 'hello', attachments: undefined, sendOptions: {} })
    session._drainQueueOnReady()
    await until(() => writes.length === 1)
    assert.match(writes[0], /hello/)
    assert.equal(session.outgoingQueueLength, 0)
    assert.equal(errors.filter((e) => e.code === 'model_command_refused').length, 1)
    session._isBusy = false
  })
})

describe('#9912 SessionManager surfaces the typed /model path reads', () => {
  const managers = []
  afterEach(() => {
    for (const m of managers) { try { m.destroyAll() } catch { /* ignore */ } }
    managers.length = 0
  })
  const newMgr = () => {
    const m = new SessionManager({ skipPreflight: true, maxSessions: 4, defaultCwd: tmp, stateFilePath: stateFile(), persistDebounceMs: 10 })
    managers.push(m)
    return m
  }

  it('continuationSeedClaimPending: true only while a claim is open and fresh; it never claims', () => {
    const sm = newMgr()
    assert.equal(sm.continuationSeedClaimPending('s1'), false, 'no seed')
    sm._continuationSeeds.set('s1', { seed: {}, claimed: false, claimedAt: 0, token: null })
    assert.equal(sm.continuationSeedClaimPending('s1'), false, 'owed but unclaimed')
    assert.equal(sm._continuationSeeds.get('s1').claimed, false, 'asking did not claim it')
    Object.assign(sm._continuationSeeds.get('s1'), { claimed: true, claimedAt: Date.now(), token: 't' })
    assert.equal(sm.continuationSeedClaimPending('s1'), true, 'claimed and unsettled')
    sm._continuationSeeds.get('s1').claimedAt = Date.now() - 24 * 60 * 60 * 1000
    assert.equal(sm.continuationSeedClaimPending('s1'), false, 'a stale claim counts as consumed elsewhere')
  })

  it('recordUserInput with autoLabel false: a first-message /model is recorded but never names the session; the real first prompt still does', () => {
    const sm = newMgr()
    const id = sm.createSession({ cwd: tmp, provider: 'claude-sdk', model: 'claude-sonnet-5-5' })
    const defaultName = sm.getSession(id).name
    assert.ok(/^(Session \d+|New Session)$/i.test(defaultName), `a default name to start from: ${defaultName}`)
    const titled = []
    sm._maybeGenerateSemanticTitle = (sid, text) => { titled.push({ sid, text }) }
    const renamed = []
    sm.on('session_updated', (e) => { if (e.sessionId === id && e.name) renamed.push(e.name) })

    sm.recordUserInput(id, '/model claude-opus-5-6', 'cmid-label-1', { autoLabel: false })
    const entry = sm.getSession(id)
    assert.equal(entry.name, defaultName, 'not named after the command')
    assert.ok(!entry._autoLabeled, 'the once-per-session label is not spent')
    assert.deepEqual(renamed, [])
    assert.deepEqual(titled, [], 'no semantic-title call on the command')
    assert.ok(sm.getHistory(id).some((m) => m.messageType === 'user_input' && m.content === '/model claude-opus-5-6' && m.messageId === 'cmid-label-1'),
      'still recorded under its id')

    // Control: the real first prompt names the session, through the same call.
    sm.recordUserInput(id, 'Refactor the tunnel retry loop', 'cmid-label-2')
    assert.equal(sm.getSession(id).name, 'Refactor the tunnel retry loop')
    assert.deepEqual(renamed, ['Refactor the tunnel retry loop'])
    assert.deepEqual(titled.map((t) => t.text), ['Refactor the tunnel retry loop'])
  })

  it('recordSessionNotice: a system message in history and live; false for an unknown session', () => {
    const sm = newMgr()
    const id = sm.createSession({ cwd: tmp, provider: 'claude-sdk', model: 'claude-sonnet-5-5' })
    const live = []
    sm.on('session_event', (e) => { if (e.sessionId === id && e.event === 'message') live.push(e.data) })
    assert.equal(sm.recordSessionNotice(id, 'Model set to claude-opus-5-6 for this session. The next turn uses it.'), true)
    const notes = sm.getHistory(id).filter((m) => m.messageType === 'system' && /Model set to claude-opus-5-6/.test(m.content))
    assert.equal(notes.length, 1)
    assert.equal(live.length, 1)
    assert.equal(live[0].type, 'system')
    assert.equal(sm.recordSessionNotice('0'.repeat(32), 'x'), false)
  })
})

/**
 * #9912 review: the classification must mirror what Claude Code does with the
 * same text. Its slash parser (read from the bundled CLI) trims the text, turns
 * NBSP into a space, splits on the single space character only, takes the first
 * part without `/` as the command and joins and trims the rest as the arguments.
 * Whatever it would run as `model` with arguments switches its own model for one
 * reply, so chroxy must never pass it through unless it names the session's model.
 *
 * `ccView` below is an independent statement of that parser (the oracle), not the
 * source's copy. Each row asserts the parse, the handler-side outcome (the real
 * handleTypedModelCommand) and the provider backstop, and the invariant is checked
 * directly for every row.
 */
describe('#9912 /model truth table: the handler and the backstop against Claude Code\'s own parse', () => {
  beforeEach(() => resetModels())
  afterEach(() => resetModels())

  const ccView = (text) => {
    if (typeof text !== 'string') return null
    const t = text.trim().replace(/\u00a0/g, ' ')
    if (!t.startsWith('/')) return null
    const parts = t.split(' ')
    return { command: parts[0].slice(1), args: parts.slice(1).join(' ').trim() }
  }

  // kind: 'not' (not a /model command), 'bare', 'apply' (well-formed), 'invalid', 'lines' (invalid, multi-line).
  const rows = [
    // The review's inputs that used to pass through while Claude Code switched.
    ['/model \nopus', 'lines'],
    ['/model\u00a0\nopus', 'lines'],
    ['/model \r\nclaude-opus-5-6', 'lines'],
    ['/model  opus', 'apply'],
    ['/model\u00a0 opus', 'apply'],
    ['/model \n\nExplain this', 'lines'],
    // Genuinely bare for Claude Code (no space after /model): may pass through.
    ['/model', 'bare'],
    ['/model\n\nExplain', 'bare'],
    ['/model\r\nfoo', 'bare'],
    // The rest of the table.
    ['/model opus', 'apply'],
    ['/model  opus  ', 'apply'],
    ['/model opus\n', 'apply'],
    ['/model opus\r\n', 'apply'],
    ['/model\u00a0opus', 'apply'],
    ['/model\topus', 'apply'],
    ['/model\u3000opus', 'apply'],
    [' /model opus', 'apply'],
    ['/Model opus', 'apply'],
    ['/model -x', 'invalid'],
    ['/model opus[1m]', 'apply'],
    ['/models', 'not'],
    ['/model-foo bar', 'not'],
    [`/model ${'a'.repeat(200)}`, 'invalid'],
    [`/model${'a'.repeat(200)}`, 'not'],
    ['', 'not'],
    [42, 'not'],
    // The session's own model (the mock session runs claude-sonnet-4-6).
    ['/model claude-sonnet-4-6', 'apply'],
    ['/model sonnet', 'apply'],
    ['/model \nclaude-sonnet-4-6', 'lines'],
  ]

  const kindOf = (parsed) => {
    if (!parsed) return 'not'
    if (parsed.arg === null) return 'bare'
    if (parsed.wellFormed) return 'apply'
    return parsed.extraLines ? 'lines' : 'invalid'
  }

  for (const [text, kind] of rows) {
    it(`${JSON.stringify(text)}: ${kind}`, () => {
      const parsed = parseModelCommand(text)
      assert.equal(kindOf(parsed), kind, 'parse')

      // Handler side: the real step, on a session whose provider runs Claude Code.
      const session = createMockSession()
      const sessionModel = session.model
      const { ctx, sent } = makeCtx({ session, provider: 'claude-sdk', name: 'S', cwd: tmp })
      const handled = handleTypedModelCommand({}, client(), { clientMessageId: `tt-${++idSeq}` }, ctx, {
        entry: { session, provider: 'claude-sdk' }, sessionId: 's1', text,
        inputRecord: null, attachmentCount: 0, contextCount: 0,
      })
      const errors = sent.filter((m) => m.type === 'session_error').map((m) => m.message)
      if (kind === 'not' || kind === 'bare') {
        assert.equal(handled, false, 'passed through as typed')
        assert.deepEqual(errors, [])
      } else {
        assert.equal(handled, true, 'answered here, never passed through')
        if (kind === 'invalid') assert.ok(errors.some((e) => /give exactly one model id/.test(e)), JSON.stringify(errors))
        if (kind === 'lines') assert.ok(errors.some((e) => /on its own/.test(e)), JSON.stringify(errors))
        if (kind === 'apply') assert.ok(!errors.some((e) => /give exactly one model id|on its own/.test(e)), JSON.stringify(errors))
        if (kind !== 'apply') assert.equal(session.setModel.callCount, 0, 'a refusal changes nothing')
      }

      // Backstop: refuses unless it is not a /model with an argument, or names the
      // session's full model id exactly (never an alias: Claude Code resolves those).
      const backstop = modelCommandMismatch(text, sessionModel)
      const namesSessionModel = kind === 'apply' && parsed.arg === sessionModel
      const expectedBackstop = kind === 'not' || kind === 'bare' || namesSessionModel ? null : MODEL_COMMAND_USE_PICKER
      assert.equal(backstop, expectedBackstop, 'backstop')

      // The invariant, against the oracle: Claude Code's `model` with arguments is
      // never passed through, by either layer, unless it names the session's model.
      const view = ccView(text)
      if (view && view.command === 'model' && view.args.length > 0) {
        assert.equal(handled, true, 'the handler never passes Claude Code\'s /model <args> through')
        assert.ok(backstop !== null || view.args === sessionModel,
          'the backstop passes Claude Code\'s /model <args> only when it names the session\'s model id exactly')
      }
    })
  }
})
