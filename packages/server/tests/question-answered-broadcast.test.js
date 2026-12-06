import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import { PermissionManager } from '../src/permission-manager.js'
import { inputHandlers } from '../src/handlers/input-handlers.js'
import { QuestionRouteMap } from '../src/question-route-map.js'
import { WsServer as _WsServer } from '../src/ws-server.js'
import { ServerPermissionResolvedSchema } from '@chroxy/protocol/schemas'
import { createMockSession, waitFor } from './test-helpers.js'
import { setLogListener } from '../src/logger.js'

/**
 * #9582 -- two clients watch one session. When one answers a question, every
 * client must learn it, or the other keeps showing the card with live buttons.
 * The server announces a delivered answer with the question variant of
 * `permission_resolved` (`toolUseId`, `reason: 'answered'`), and only a delivered
 * one: a stale, refused or duplicate answer announces nothing.
 */

const Q1 = { questions: [{ question: 'Push test?', options: [{ label: 'Yes' }, { label: 'No' }] }] }
const Q2 = { questions: [{ question: 'Second?', options: [{ label: 'A2' }, { label: 'B2' }] }] }
const silentLog = { info() {}, warn() {} }

async function within(p, ms = 2000) {
  let t
  try {
    return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`still pending after ${ms}ms`)), ms) })])
  } finally {
    clearTimeout(t)
  }
}

describe('a delivered question answer is announced to the session (#9582)', () => {
  const live = []
  afterEach(() => { for (const pm of live.splice(0)) pm.clearAll() })

  function setup() {
    const pm = new PermissionManager({ log: silentLog, timeoutMs: 3000 })
    live.push(pm)
    const map = new QuestionRouteMap()
    const ids = []
    pm.on('user_question', (d) => { ids.push(d.toolUseId); map.set(d.toolUseId, 's1') })
    pm.on('permission_resolved', (d) => { if (d.toolUseId) map.delete(d.toolUseId) })
    const sent = []
    const announced = []
    const ctx = {
      permissions: { questionSessionMap: map },
      sessions: { sessionManager: {
        getSession: () => ({ session: { respondToQuestion: (...a) => pm.respondToQuestion(...a) } }),
        recordQuestionAnswered() {},
      } },
      transport: {
        send: (_ws, frame) => sent.push(frame),
        broadcastToSession: (sid, frame) => announced.push({ sid, frame }),
      },
    }
    const client = { id: 'c1', boundSessionId: 's1', activeSessionId: 's1' }
    const answer = (c, body) => inputHandlers.user_question_response({ readyState: 1 }, c, { type: 'user_question_response', ...body }, ctx)
    return { pm, ids, sent, announced, answer, client }
  }

  it('announces the answer, keyed by toolUseId, to the question\'s session; the frame passes the wire schema', async () => {
    const { pm, ids, announced, answer, client } = setup()
    const p = pm._handleAskUserQuestion(Q1, null)
    answer(client, { toolUseId: ids[0], answer: 'Yes' })
    assert.equal((await within(p)).behavior, 'allow')
    assert.equal(announced.length, 1)
    assert.equal(announced[0].sid, 's1')
    assert.deepEqual(announced[0].frame, {
      type: 'permission_resolved', toolUseId: ids[0], decision: 'answered', reason: 'answered',
      resolvedBy: { kind: 'user' }, answer: 'Yes', sessionId: 's1',
    })
    const parsed = ServerPermissionResolvedSchema.safeParse(announced[0].frame)
    assert.ok(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues))
  })

  it('an "Other" answer announces the typed text, and a multi-question answer its map', async () => {
    const { pm, ids, announced, answer, client } = setup()
    const p1 = pm._handleAskUserQuestion(Q1, null)
    answer(client, { toolUseId: ids[0], answer: 'Other', freeformText: 'maybe later' })
    await within(p1)
    const p2 = pm._handleAskUserQuestion(Q2, null)
    answer(client, { toolUseId: ids[1], answer: 'Second?: A2', answers: { 'Second?': 'A2' } })
    await within(p2)
    assert.equal(announced[0].frame.answer, 'maybe later')
    assert.equal(announced[0].frame.answers, undefined)
    assert.deepEqual(announced[1].frame.answers, { 'Second?': 'A2' })
  })

  it('a stale answer for an already-answered toolUseId is ignored: not delivered, not announced, sender told', async () => {
    const { pm, ids, sent, announced, answer, client } = setup()
    let deliveries = 0
    const orig = pm.respondToQuestion.bind(pm)
    pm.respondToQuestion = (...a) => { deliveries++; return orig(...a) }
    const p = pm._handleAskUserQuestion(Q1, null)
    answer(client, { toolUseId: ids[0], answer: 'Yes' })
    await within(p)
    answer({ ...client, id: 'c2' }, { toolUseId: ids[0], answer: 'No' })
    assert.equal(deliveries, 1, 'the stale answer never reaches the provider')
    assert.equal(announced.length, 1, 'only the answer that landed is announced')
    assert.equal(announced[0].frame.answer, 'Yes')
    assert.deepEqual(sent.map((f) => f.code), ['QUESTION_NOT_DELIVERED'])
  })

  it('a duplicate of the answer that landed is silent and not announced again', async () => {
    const { pm, ids, sent, announced, answer, client } = setup()
    const p = pm._handleAskUserQuestion(Q1, null)
    answer(client, { toolUseId: ids[0], answer: 'Yes' })
    await within(p)
    answer(client, { toolUseId: ids[0], answer: 'Yes' })
    assert.equal(announced.length, 1)
    assert.deepEqual(sent, [])
  })

  it('an answer the provider refuses (not the pending question) is not announced', async () => {
    const { pm, ids, announced, answer, client } = setup()
    const p1 = pm._handleAskUserQuestion(Q1, null)
    const p2 = pm._handleAskUserQuestion(Q2, null) // supersedes Q1; its route is pruned
    await within(p1)
    answer(client, { toolUseId: ids[0], answer: 'Yes' })
    assert.deepEqual(announced, [])
    pm.clearAll()
    await within(p2)
  })
})

describe('the answered-question frame is the only new toolUseId variant the schema accepts (#9582)', () => {
  const base = { type: 'permission_resolved', toolUseId: 'ask-1' }
  it('accepts superseded and answered; rejects any other toolUseId shape', () => {
    assert.ok(ServerPermissionResolvedSchema.safeParse({ ...base, decision: 'deny', reason: 'superseded' }).success)
    assert.ok(ServerPermissionResolvedSchema.safeParse({ ...base, decision: 'answered', reason: 'answered', answer: 'Yes' }).success)
    assert.ok(!ServerPermissionResolvedSchema.safeParse({ ...base, decision: 'deny', reason: 'timeout' }).success)
    assert.ok(!ServerPermissionResolvedSchema.safeParse({ ...base, decision: 'allow', reason: 'answered' }).success)
  })
  it('an answer rides only on the answered question variant', () => {
    assert.ok(!ServerPermissionResolvedSchema.safeParse({ ...base, decision: 'deny', reason: 'superseded', answer: 'x' }).success)
    assert.ok(!ServerPermissionResolvedSchema.safeParse({ type: 'permission_resolved', requestId: 'r', decision: 'allow', answer: 'x' }).success)
  })
})

// ---------------------------------------------------------------------------
// Two real WebSocket clients through WsServer
// ---------------------------------------------------------------------------

class WsServer extends _WsServer {
  constructor(opts = {}) { super({ noEncrypt: true, ...opts }) }
  start(...args) { super.start(...args); setLogListener(null) }
}

async function startServerAndGetPort(server) {
  server.start('127.0.0.1')
  await new Promise((resolve, reject) => {
    server.httpServer.once('listening', resolve)
    server.httpServer.once('error', reject)
  })
  return server.httpServer.address().port
}

async function createClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const messages = []
  ws.on('message', (data) => { try { messages.push(JSON.parse(data.toString())) } catch { /* ignore */ } })
  await within(new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) }))
  await waitFor(() => messages.find((m) => m.type === 'auth_ok'), { label: 'auth_ok' })
  return { ws, messages }
}

const send = (ws, msg) => ws.send(JSON.stringify(msg))

function createManager() {
  const manager = new EventEmitter()
  const session = createMockSession()
  session.cwd = '/tmp/a'
  const entry = { session, name: 'Session A', cwd: '/tmp/a', type: 'cli', isBusy: false }
  manager.getSession = (id) => (id === 'sess-a' ? entry : undefined)
  manager.listSessions = () => [{ sessionId: 'sess-a', name: entry.name, cwd: entry.cwd, type: entry.type, isBusy: false }]
  manager.getHistory = () => []
  manager.recordUserInput = () => {}
  manager.touchActivity = () => {}
  manager.getFullHistoryAsync = async () => []
  manager.isBudgetPaused = () => false
  manager.getSessionContext = async () => null
  Object.defineProperty(manager, 'firstSessionId', { get: () => 'sess-a' })
  return { manager, session }
}

describe('two clients: one answers, the other\'s card resolves (#9582)', () => {
  let server
  const sockets = []
  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.close()
    if (server) { server.close(); server = null }
  })

  async function twoClients(manager) {
    server = new WsServer({ port: 0, apiToken: 'test-token', sessionManager: manager, defaultSessionId: 'sess-a', authRequired: false })
    const port = await startServerAndGetPort(server)
    const a = await createClient(port)
    const b = await createClient(port)
    sockets.push(a.ws, b.ws)
    return { a, b }
  }

  it('B answers a question: A receives the answered resolution; a stale answer from A afterwards is refused', async () => {
    const { manager, session } = createManager()
    const answers = []
    session.respondToQuestion = (answer, _answers, toolUseId) => { answers.push([answer, toolUseId]) }
    const { a, b } = await twoClients(manager)
    server._registerQuestionRoute('ask-1', 'sess-a')

    send(b.ws, { type: 'user_question_response', toolUseId: 'ask-1', answer: 'Yes' })
    const seenByA = await waitFor(
      () => a.messages.find((m) => m.type === 'permission_resolved' && m.toolUseId === 'ask-1'),
      { label: 'A sees the answered resolution' },
    )
    assert.equal(seenByA.reason, 'answered')
    assert.equal(seenByA.decision, 'answered')
    assert.equal(seenByA.answer, 'Yes')
    assert.equal(seenByA.sessionId, 'sess-a')
    assert.deepEqual(seenByA.resolvedBy, { kind: 'user' })
    assert.equal(seenByA.clientId, undefined, 'no client id on the wire (#9119)')
    // The answering client gets the same echo (its card is already answered; applying it is inert).
    await waitFor(() => b.messages.find((m) => m.type === 'permission_resolved' && m.toolUseId === 'ask-1'), { label: 'B echo' })

    // A's stale card: a late click sends a DIFFERENT answer for the resolved id.
    send(a.ws, { type: 'user_question_response', toolUseId: 'ask-1', answer: 'No' })
    const refusal = await waitFor(
      () => a.messages.find((m) => m.type === 'error' && m.code === 'QUESTION_NOT_DELIVERED'),
      { label: 'A told its answer was not delivered' },
    )
    assert.equal(refusal.toolUseId, 'ask-1')
    assert.deepEqual(answers, [['Yes', 'ask-1']], 'the stale answer never reaches the session')
    assert.equal(a.messages.filter((m) => m.type === 'permission_resolved' && m.toolUseId === 'ask-1').length, 1, 'no second announcement')
    assert.equal(b.messages.some((m) => m.type === 'error' && m.code === 'QUESTION_NOT_DELIVERED'), false, 'only the late answerer is told')
  })

  it('B answers a permission prompt: A receives permission_resolved for that requestId', async () => {
    const { manager, session } = createManager()
    // The provider announces its own resolution through the session-event pipeline,
    // as PermissionManager → SdkSession → SessionManager does in production.
    session.respondToPermission = (requestId, decision) => {
      manager.emit('session_event', { sessionId: 'sess-a', event: 'permission_resolved', data: { requestId, decision, reason: 'user' } })
    }
    const { a, b } = await twoClients(manager)
    server._registerPermissionRoute('perm-1', 'sess-a')

    send(b.ws, { type: 'permission_response', requestId: 'perm-1', decision: 'allow' })
    const seenByA = await waitFor(
      () => a.messages.find((m) => m.type === 'permission_resolved' && m.requestId === 'perm-1'),
      { label: 'A sees the permission resolution' },
    )
    assert.equal(seenByA.decision, 'allow')
    assert.equal(seenByA.sessionId, 'sess-a')
  })
})
