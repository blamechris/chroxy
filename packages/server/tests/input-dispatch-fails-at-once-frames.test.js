/**
 * #9800 — what a client is told about a message the page showed as Queued but the daemon
 * dispatched (the turn had just failed, so nothing was busy) and whose dispatch failed at
 * once. This is the daemon half of the contract the clients rely on: the message's own
 * `input_ack` names its clientMessageId and says it was dispatched, not queued, and no
 * `message_queued` is ever sent for it.
 *
 * The REAL handlers, a REAL SessionManager (temp state file), the REAL forwarder and
 * normalizer, and a REAL AcpSession over the scripted fake agent; nothing is mocked on
 * the path under test.
 */
import { describe, it, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleSessionMessage } from '../src/ws-message-handlers.js'
import { SessionManager } from '../src/session-manager.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { createAcpSessionClass } from '../src/acp-session.js'
import { nsCtx } from './test-helpers.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(__dirname, 'fixtures', 'fake-acp-agent.js')
const SID = 's9800'
const WS = {}
const WAIT_MS = 10_000
// The daemon's error row: a `message` frame with messageType 'error' (what a reload shows too).
const isError = (f) => f.type === 'message' && f.messageType === 'error'

const scratch = mkdtempSync(join(tmpdir(), 'chroxy-9800-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const waitUntil = async (what, pred, seen = () => '') => {
  const end = Date.now() + WAIT_MS
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; saw: ${seen()}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function withHarness(body) {
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(scratch, `state-${Math.random().toString(36).slice(2)}.json`) })
  const Klass = createAcpSessionClass({
    id: `fake-acp-9800-${Date.now()}`, label: 'Fake ACP Agent', command: process.execPath, args: [FIXTURE], env: {},
  })
  const skills = mkdtempSync(join(scratch, 'skills-'))
  const session = new Klass({ cwd: scratch, skillsDir: skills, repoSkillsDir: null, resultTimeoutMs: 5000 })
  session._connectionClosedGraceMs = 60_000
  mgr._sessions.set(SID, { session, name: 'S', cwd: scratch })

  // One ordered log of every frame the sending client receives: its own direct sends, and what the
  // forwarder broadcasts for the session's events.
  const frames = []
  const sm = new EventEmitter()
  sm.getSession = () => null
  sm.listSessions = () => []
  sm.getSessionContext = () => Promise.resolve(null)
  const normalizer = new EventNormalizer()
  const devPreview = new EventEmitter()
  devPreview.handleToolResult = () => {}
  devPreview.closeSession = () => {}
  setupForwarding({
    normalizer, sessionManager: sm, cliSession: null, devPreview, checkpointManager: new EventEmitter(), pushManager: null,
    permissionSessionMap: new Map(), questionSessionMap: new Map(),
    broadcast: (msg) => frames.push(msg),
    broadcastToSession: (_sid, msg) => frames.push(msg),
  })
  for (const ev of ['stream_start', 'stream_delta', 'stream_end', 'message', 'result', 'stopped', 'error', 'message_queued', 'message_dequeued']) {
    session.on(ev, (data) => sm.emit('session_event', { sessionId: SID, event: ev, data }))
  }
  const primary = new Map()
  const ctx = nsCtx({
    sessionManager: {
      getSession: (id) => mgr.getSession(id),
      isBudgetPaused: (id) => mgr.isBudgetPaused(id),
      recordUserInput: (...a) => mgr.recordUserInput(...a),
      recordUserIntent: (id) => mgr.recordUserIntent(id),
      recordUserInterrupt: (id) => mgr.recordUserInterrupt(id),
      touchActivity: (id) => mgr.touchActivity(id),
      getHistoryCount: () => 0,
      listSessions: () => [],
    },
    send: mock.fn((_ws, msg) => { frames.push(msg) }),
    broadcast: mock.fn(),
    broadcastToSession: mock.fn(),
    updatePrimary: mock.fn((sid, cid) => { primary.set(sid, cid) }),
    claimPrimary: mock.fn((sid, cid) => { primary.set(sid, cid); return { changed: true, primaryClientId: cid } }),
    getPrimary: mock.fn((sid) => primary.get(sid)),
    isPrimary: mock.fn((sid, cid) => primary.get(sid) === cid),
    checkpointManager: { createCheckpoint: mock.fn(() => Promise.resolve()) },
    permissionSessionMap: new Map(), questionSessionMap: new Map(), pendingPermissions: new Map(), clients: new Map(),
  })
  const client = { id: 'c1', activeSessionId: SID, clientCapabilities: new Set(['input_context_v1']) }
  const input = (data, clientMessageId) => handleSessionMessage(WS, client, { type: 'input', data, clientMessageId, sessionId: SID }, ctx)
  try {
    await session.start()
    await body({ frames, input, session })
  } finally {
    await session.destroy()
    normalizer.destroy()
  }
}

describe('a message the page showed as Queued, dispatched by the daemon, whose dispatch fails at once (#9800)', {
  skip: process.platform === 'win32' ? 'a Node child cannot end its stdout pipe while it stays alive on win32' : false,
}, () => {
  it('is acknowledged as dispatched under its own clientMessageId, never as queued, and then gets the error', async () => {
    await withHarness(async ({ frames, input }) => {
      // The agent closes its connection and stays alive: the turn fails and nothing is busy.
      await input('CLOSE_STDOUT_ALIVE', 'first')
      await waitUntil('the first turn to fail', () => frames.some(isError), () => frames.map((f) => f.type).join(', '))
      const from = frames.length

      // The page believed a turn was running, so it showed this one as Queued. The daemon sees an idle session.
      await input('second message', 'second')
      await waitUntil('the failed dispatch of the second message', () => frames.slice(from).some(isError),
        () => frames.slice(from).map((f) => f.type).join(', '))

      const mine = frames.slice(from)
      const summary = mine.map((f) => `${f.type}${f.clientMessageId ? `:${f.clientMessageId}` : ''}${f.delivery ? `:${f.delivery}` : ''}${isError(f) ? `:${f.content}` : ''}`)
      assert.ok(!mine.some((f) => f.type === 'message_queued'), `no message_queued: ${summary.join(' | ')}`)
      const acks = mine.filter((f) => f.type === 'input_ack')
      assert.equal(acks.length, 1, `exactly one ack: ${summary.join(' | ')}`)
      assert.equal(acks[0].clientMessageId, 'second')
      assert.equal(acks[0].status, 'accepted')
      assert.equal(acks[0].delivery, 'dispatch_started')
      // The ack is the first thing said about it, and the failure follows.
      const ackAt = mine.findIndex((f) => f.type === 'input_ack')
      const errAt = mine.findIndex(isError)
      assert.ok(ackAt !== -1 && errAt !== -1 && ackAt < errAt, `ack before the error: ${summary.join(' | ')}`)
      assert.ok(/ACP connection closed/.test(mine[errAt].content), `the error row names the closed connection: ${summary.join(' | ')}`)
    })
  })
})
