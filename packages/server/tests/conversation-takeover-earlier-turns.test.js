import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { replayHistory } from '../src/ws-history.js'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { projectSlug, MAX_MESSAGES } from '../src/jsonl-reader.js'
import { ReadLimitError } from '../src/utils/read-limiter.js'
import { nsCtx, makeSessionIndexCtx } from './test-helpers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

/**
 * #9541 — a taken-over Claude conversation opens with its earlier turns, as history.
 *
 * Real SessionManager, the real replay (`replayHistory`), the real transcript reader
 * on a synthetic transcript in a temp projects dir. The only stub is the provider:
 * a class that records what it is sent, so "not sent to the agent" is observable.
 *
 * Every SessionManager here has a temp stateFilePath (CLAUDE.md #4633).
 */

const PROVIDER = 'claude-test-9541'
const CONV = '9541c0de-0000-4000-8000-000000009541'
const DECLARATION = 'All done.\n[chroxy-status] running: seeded declaration'

const sentToAgent = []
class RecordingProvider extends EventEmitter {
  constructor(opts) {
    super()
    this.cwd = opts.cwd
    this.model = opts.model || null
    this.permissionMode = opts.permissionMode || 'approve'
    this.isRunning = false
    this.resumeSessionId = opts.resumeSessionId || null
    this._messageCounter = 0
  }
  static get capabilities() { return { resume: true } }
  async start() {}
  destroy() {}
  interrupt() {}
  sendMessage(...args) { sentToAgent.push(args) }
  setModel() {}
  setPermissionMode() {}
}
declareUnknownCustomization(RecordingProvider)
registerProvider(PROVIDER, RecordingProvider)

let root
let projectsDir
let cwd
let seq = 0
const managers = []

before(() => {
  root = mkdtempSync(join(tmpdir(), 'takeover-9541-'))
  projectsDir = join(root, 'projects')
  cwd = join(root, 'work')
  mkdirSync(cwd, { recursive: true })
  cwd = realpathSync(cwd)
})
after(() => rmSync(root, { recursive: true, force: true }))
afterEach(() => {
  sentToAgent.length = 0
  while (managers.length) { try { managers.pop().destroyAll() } catch { /* ignore */ } }
})

const turns = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
/** Let a chunked replay finish: wait for its end frame, up to a wall-clock bound. */
async function replayDone(sent, ms = 5000) {
  const deadline = Date.now() + ms
  while (!sent.some((m) => m.type === 'history_replay_end') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
}

/** A synthetic Claude transcript: `pairs` user/assistant exchanges, the first assistant reply carrying a tool call. */
function writeTranscript(conversationId, pairs, { lastReply } = {}) {
  const dir = join(projectsDir, projectSlug(cwd))
  mkdirSync(dir, { recursive: true })
  const lines = []
  for (let i = 1; i <= pairs; i++) {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
    lines.push(JSON.stringify({ type: 'user', uuid: `u${i}`, timestamp: ts, message: { content: [{ type: 'text', text: `question ${i}` }] } }))
    const blocks = [{ type: 'text', text: i === pairs && lastReply ? lastReply : `answer ${i}` }]
    if (i === 1) blocks.push({ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } })
    lines.push(JSON.stringify({ type: 'assistant', uuid: `a${i}`, timestamp: ts, message: { content: blocks } }))
  }
  writeFileSync(join(dir, `${conversationId}.jsonl`), lines.join('\n') + '\n')
}

function makeEnv({ managerOpts = {}, ctxOverrides = {} } = {}) {
  const manager = new SessionManager({
    skipPreflight: true, maxSessions: 5, defaultCwd: cwd,
    stateFilePath: join(root, `state-${++seq}.json`),
    ...managerOpts,
  })
  managers.push(manager)
  const sent = []
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.bufferedAmount = 0
  ws.send = () => {}
  const client = { id: 'c1', activeSessionId: null, subscribedSessionIds: new Set() }
  const index = makeSessionIndexCtx()
  index.clientManager.clients.set(ws, client)
  const send = (_ws, msg) => { sent.push(msg) }
  const ctx = nsCtx({
    send,
    broadcast: () => {},
    broadcastToSession: () => {},
    broadcastSessionList: () => {},
    ...index,
    sendSessionInfo: (_ws, sid) => { sent.push({ type: '__session_info', sessionId: sid }) },
    replayHistory: (target, sid) => replayHistory({ sessionManager: manager, send, clients: index.clientManager.clients }, target, sid, { forceFull: true }),
    sessionManager: manager,
    config: { homeOverride: root },
    transcriptSources: [{ provider: 'claude', projectsDir }],
    findLiveClaudeHolder: () => ({ state: 'free' }),
    ...ctxOverrides,
  })
  return { manager, ctx, sent, ws, client }
}

const resume = (env, extra = {}) => conversationHandlers.resume_conversation(
  env.ws, env.client, { type: 'resume_conversation', conversationId: CONV, cwd, provider: PROVIDER, ...extra }, env.ctx,
)

/** The replayed chat, as a client would lay it out: the frames between history_replay_start and _end. */
function replayedChat(sent) {
  const start = sent.findIndex((m) => m.type === 'history_replay_start')
  const end = sent.findIndex((m) => m.type === 'history_replay_end')
  assert.ok(start >= 0 && end > start, `the takeover must be followed by a history replay: ${JSON.stringify(sent.map((m) => m.message || m.type)).slice(0, 300)}`)
  return sent.slice(start + 1, end).filter((m) => m.type === 'message')
}
const textsOf = (chat) => chat.map((m) => `${m.messageType}:${m.content}`)

describe('taking over a Claude conversation shows its earlier turns (#9541)', () => {
  it('session_switched, then a replay: leading note, the earlier turns in order, trailing note', async () => {
    writeTranscript(CONV, 3)
    const env = makeEnv()
    await resume(env)
    await turns()
    const types = env.sent.map((m) => m.type)
    assert.ok(types.indexOf('session_switched') >= 0, `precondition: the takeover succeeded: ${JSON.stringify(env.sent.map((m) => m.message || m.type))}`)
    assert.ok(types.indexOf('session_switched') < types.indexOf('history_replay_start'), 'the replay follows the switch')
    const chat = replayedChat(env.sent)
    assert.equal(chat.length, 2 + 6 + 1, 'two notes around three exchanges plus the one tool call')
    assert.equal(chat[0].messageType, 'system')
    assert.ok(/^Earlier in this conversation \(before it was taken over here\)\.$/.test(chat[0].content), chat[0].content)
    assert.deepEqual(textsOf(chat).slice(1, -1), [
      'user_input:question 1',
      'response:answer 1',
      'tool_use:{"command":"echo hi"}',
      'user_input:question 2',
      'response:answer 2',
      'user_input:question 3',
      'response:answer 3',
    ])
    assert.equal(chat[3].tool, 'Bash', 'a tool call keeps its tool name')
    assert.equal(chat[0].subtype, 'earlier_history', 'the notes are tagged so a client keeps them in the chat flow')
    assert.equal(chat[chat.length - 1].subtype, 'earlier_history')
    assert.equal(chat[1].subtype, undefined, 'the turns are not')
    const last = chat[chat.length - 1]
    assert.equal(last.messageType, 'system')
    assert.equal(last.content, 'Taken over in Chroxy. New turns follow.')
    const stamps = chat.map((m) => m.timestamp)
    assert.deepEqual([...stamps].sort((a, b) => a - b), stamps, 'the notes sit at the ends of the timeline')
    assert.equal(env.sent.find((m) => m.type === 'history_replay_start').truncated, false)
  })

  it('a transcript over the cap: the note says the oldest turns were left out, the newest are kept', async () => {
    writeTranscript(CONV, 400) // 800 messages + 1 tool call, over the reader's 500
    const env = makeEnv()
    await resume(env)
    await replayDone(env.sent)
    const chat = replayedChat(env.sent)
    assert.ok(/oldest turns were left out/.test(chat[0].content), chat[0].content)
    const texts = textsOf(chat)
    assert.equal(texts[texts.length - 2], 'response:answer 400', 'the newest turn is the last one shown')
    assert.ok(!texts.includes('user_input:question 1'), 'the oldest turn is the one left out')
    assert.equal(chat.length, MAX_MESSAGES + 2)
    assert.equal(env.sent.find((m) => m.type === 'history_replay_start').truncated, true, 'the existing truncated signal is raised')
  })

  it('a ring too small for the whole seed keeps the newest turns that fit and says so', async () => {
    writeTranscript(CONV, 60)
    const env = makeEnv({ managerOpts: { maxMessages: 100 } }) // room 50, two notes: 48 turns fit
    await resume(env)
    await turns()
    const chat = replayedChat(env.sent)
    assert.equal(chat.length, 48 + 2)
    assert.ok(/oldest turns were left out/.test(chat[0].content), chat[0].content)
    assert.equal(textsOf(chat)[chat.length - 2], 'response:answer 60')
    assert.ok(env.manager.getHistory([...env.manager._sessions.keys()][0]).length <= 100 - 50, 'room is left for new turns')
  })

  it('a missing transcript still creates the session, and the note says the turns could not be loaded', async () => {
    const env = makeEnv() // no transcript written for this conversation id
    await resume(env, { conversationId: '9541c0de-0000-4000-8000-0000000000ff' })
    await turns()
    assert.ok(env.sent.some((m) => m.type === 'session_switched'), 'the takeover proceeds')
    const chat = replayedChat(env.sent)
    assert.ok(/could not be loaded/.test(chat[0].content), chat[0].content)
    assert.ok(!chat[0].content.includes(root), 'no path in the note')
    assert.equal(chat[chat.length - 1].content, 'Taken over in Chroxy. New turns follow.')
    assert.equal(chat.filter((m) => m.messageType !== 'system').length, 0)
  })

  it('a refused read (too many in flight) still creates the session, with a short category and no raw error text', async () => {
    writeTranscript(CONV, 2)
    const env = makeEnv()
    const realRead = env.manager.readEarlierTurns.bind(env.manager)
    env.manager.readEarlierTurns = (a) => realRead({ ...a, read: async () => { throw new ReadLimitError('queue', `secret detail ${root}`) } })
    await resume(env)
    await turns()
    assert.ok(env.sent.some((m) => m.type === 'session_switched'))
    const chat = replayedChat(env.sent)
    assert.ok(/could not be loaded/.test(chat[0].content) && /too many transcript reads/.test(chat[0].content), chat[0].content)
    assert.ok(!/secret detail/.test(chat[0].content) && !chat[0].content.includes(root), 'raw error text and paths stay out')
  })

  it('a refused takeover reads nothing', async () => {
    writeTranscript(CONV, 2)
    const env = makeEnv({ ctxOverrides: { findLiveClaudeHolder: () => ({ state: 'held', pid: 1, host: 'claude-desktop' }) } })
    let reads = 0
    const real = env.manager.readEarlierTurns.bind(env.manager)
    env.manager.readEarlierTurns = (...a) => { reads++; return real(...a) }
    await resume(env)
    assert.equal(env.sent[0].code, 'CONVERSATION_IN_USE')
    assert.equal(reads, 0, 'the holder check refuses before any transcript is read')
    assert.equal(env.manager._sessions.size, 0)
  })

  it('reads before the late re-check, so nothing is awaited between that re-check and createSession', async () => {
    writeTranscript(CONV, 2)
    const env = makeEnv()
    const log = []
    const realOwner = env.manager.findConversationOwner.bind(env.manager)
    env.manager.findConversationOwner = (id) => { log.push('owner'); return realOwner(id) }
    const realRead = env.manager.readEarlierTurns.bind(env.manager)
    env.manager.readEarlierTurns = async (...a) => { log.push('read'); return realRead(...a) }
    const realCreate = env.manager.createSession.bind(env.manager)
    env.manager.createSession = (...a) => { log.push('create'); return realCreate(...a) }
    await resume(env)
    assert.deepEqual(log, ['owner', 'read', 'owner', 'create'], 'holder check, read, late re-check, create')
  })

  it('seeding is history only: nothing on the live path, nothing to the agent, no activity or declared status', async () => {
    writeTranscript(CONV, 3, { lastReply: DECLARATION })
    const env = makeEnv()
    const live = []
    env.manager.on('session_event', (e) => live.push(e))
    await resume(env)
    await turns()
    assert.deepEqual(live, [], 'no session_event: no notification, busy/idle, permission or question state')
    assert.deepEqual(sentToAgent, [], 'the agent already has these turns natively; nothing is sent to it')
    const sid = [...env.manager._sessions.keys()][0]
    // Activity: creating the session registers its own; seeding must add none.
    let touched = 0
    const realTouch = env.manager.touchActivity.bind(env.manager)
    env.manager.touchActivity = (...a) => { touched++; return realTouch(...a) }
    env.manager.seedEarlierHistory(sid, { entries: [{ type: 'response', content: 'more', timestamp: 1 }] })
    assert.equal(touched, 0, 'seeding is no activity signal')
    assert.deepEqual(live, [], 'and still nothing on the live path')
    const sess = env.manager._sessions.get(sid)
    assert.equal(sess._pendingDeclaredStatus, undefined, 'a seeded reply is not a candidate declared status')
    env.manager._recordHistory(sid, 'result', { type: 'result', timestamp: Date.now() })
    assert.equal(sess.declaredStatus, undefined, 'the next live result does not adopt a status declared in an earlier turn')
    // Positive control: the same text through the live path IS a candidate.
    env.manager._recordHistory(sid, 'message', { type: 'response', content: DECLARATION, timestamp: Date.now() })
    assert.ok(sess._pendingDeclaredStatus, 'control: the fixture really is a declaration, and the live path does take it')
  })

  it('a second replay, and a state save then restore, still show the seeded turns', async () => {
    writeTranscript(CONV, 3)
    const env = makeEnv()
    await resume(env)
    await turns()
    const sid = [...env.manager._sessions.keys()][0]
    const first = textsOf(replayedChat(env.sent))
    // A reconnect / another client subscribing: a fresh full replay.
    const again = []
    replayHistory({ sessionManager: env.manager, send: (_w, m) => again.push(m), clients: new Map() }, env.ws, sid, { forceFull: true })
    await turns()
    assert.deepEqual(textsOf(replayedChat(again)), first, 'a later replay carries the same turns')
    // Daemon restart: persist, then a new manager restores the same state file.
    env.manager._flushPersistOrWarn(sid, null, { durable: true })
    const restored = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: cwd, stateFilePath: env.manager._stateFilePath })
    managers.push(restored)
    restored.restoreState?.()
    const restoredId = restored.listSessions().map((s) => s.sessionId)[0]
    assert.ok(restoredId, 'precondition: the session came back')
    const afterRestart = []
    replayHistory({ sessionManager: restored, send: (_w, m) => afterRestart.push(m), clients: new Map() }, env.ws, restoredId, { forceFull: true })
    await turns()
    assert.deepEqual(textsOf(replayedChat(afterRestart)), first, 'the seed survives a daemon restart')
  })
})
