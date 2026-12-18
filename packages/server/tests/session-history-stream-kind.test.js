import { describe, it, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { SessionMessageHistory, streamKindOf } from '../src/session-message-history.js'
import { BaseSession } from '../src/base-session.js'
import { sendHistoryEntry } from '../src/ws-history.js'
import { ServerMessageSchema } from '@chroxy/protocol'

/**
 * #8282 -- a recorded history entry says whether it was reasoning or a reply.
 *
 * The recorder stamps `kind: 'thinking'` on a reasoning stream (any provider that
 * flags `thinking: true` on stream_start), the field is persisted with the entry,
 * and a state file from before the field classifies by the message id the providers
 * give a reasoning stream. These tests drive the real SessionManager wiring, read
 * the state file the save itself wrote, and replay through sendHistoryEntry.
 *
 * Every SessionManager here uses a temp stateFilePath (#4633).
 */

let tmpDir
function tmpStateFile() {
  if (!tmpDir) tmpDir = mkdtempSync(join(tmpdir(), 'stream-kind-'))
  return join(tmpDir, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }) })

class FakeSession extends BaseSession {
  constructor(opts = {}) { super({ cwd: '/tmp', ...opts }) }
  sendMessage() {}
  destroy() {}
}

/** A manager with one session wired the production way (events reach the history through the real listeners). */
function makeManager(stateFilePath = tmpStateFile()) {
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath })
  const session = new FakeSession()
  mgr._sessions.set('s1', { session, name: 's1', cwd: '/tmp' })
  mgr._wireSessionEvents('s1', session)
  return { mgr, session, stateFilePath }
}

function streamReasoning(session, id, text, extra = {}) {
  session.emit('stream_start', { messageId: id, thinking: true })
  if (text) session.emit('stream_delta', { messageId: id, delta: text, thinking: true })
  session.emit('stream_end', { messageId: id, thinking: true, ...extra })
}
function streamReply(session, id, text) {
  session.emit('stream_start', { messageId: id })
  session.emit('stream_delta', { messageId: id, delta: text })
  session.emit('stream_end', { messageId: id })
}
const responses = (mgr) => mgr.getHistory('s1').filter((e) => e.type === 'message' && e.messageType === 'response')
const byId = (entries, id) => entries.find((e) => e.messageId === id)
const frameOf = (entry) => {
  const frames = []
  sendHistoryEntry((_ws, p) => frames.push(p), null, 's1', entry, { clientCapabilities: new Set(['history_thinking_replay_v1']) })
  return frames[0]
}

describe('the recorder stamps the kind of a stream (#8282)', () => {
  let mgr
  afterEach(() => { mgr?.destroyAll(); mgr = null })

  it('a reasoning stream records kind:thinking under an id no suffix rule would classify; a reply records no kind', () => {
    const made = makeManager()
    mgr = made.mgr
    streamReasoning(made.session, 'r-opaque-1', 'weighing options')
    streamReply(made.session, 'a-opaque-1', 'the answer')
    const entries = responses(mgr)
    const reasoning = byId(entries, 'r-opaque-1')
    const reply = byId(entries, 'a-opaque-1')
    assert.equal(reasoning.kind, 'thinking')
    assert.equal(reply.kind, undefined)
    assert.equal('kind' in reply, false, 'a reply gets no field at all')
  })

  // The shapes each provider's session class emits for its reasoning stream, from its own source:
  // sdk-session / byok-session / claude-tui (thinking-stream.js): `<turnId>-thinking-<n>`;
  // acp-session / gemini-session / jsonl-subprocess-session: `<turnId>-thinking`. Every one flags
  // `thinking: true` on stream_start, which is what the record keys on, not the id.
  const PROVIDER_SHAPES = [
    ['claude-sdk', 'turn-1-thinking-0'],
    ['claude-byok', 'turn-1-thinking-2'],
    ['claude-tui', 'turn-1-thinking-1'],
    ['acp', 'turn-1-thinking'],
    ['gemini', 'turn-1-thinking'],
    ['jsonl-subprocess (cli)', 'turn-1-thinking'],
  ]
  for (const [provider, id] of PROVIDER_SHAPES) {
    it(`${provider}: its reasoning stream shape records kind:thinking and replays with it`, () => {
      const made = makeManager()
      mgr = made.mgr
      streamReasoning(made.session, id, 'thought')
      const entry = byId(responses(mgr), id)
      assert.equal(entry.kind, 'thinking')
      assert.equal(frameOf(entry).kind, 'thinking')
    })
  }

  it('the flag alone decides: the same id without the flag is a reply', () => {
    const made = makeManager()
    mgr = made.mgr
    streamReply(made.session, 'plain-1', 'text')
    assert.equal(byId(responses(mgr), 'plain-1').kind, undefined)
    assert.equal(frameOf(byId(responses(mgr), 'plain-1')).kind, undefined)
  })
})

describe('the kind persists, restores and survives truncation (#8282)', () => {
  const managers = []
  afterEach(() => { for (const m of managers.splice(0)) m.destroyAll() })

  it('the state file the save wrote holds the kind, and a restart restores it', () => {
    const made = makeManager()
    managers.push(made.mgr)
    streamReasoning(made.session, 'r-opaque-1', 'weighing options', { thinkingDurationMs: 900 })
    streamReply(made.session, 'a-opaque-1', 'the answer')
    made.mgr.destroyAll() // the shutdown save

    const written = JSON.parse(readFileSync(made.stateFilePath, 'utf8'))
    const saved = written.sessions[0].history.filter((e) => e.messageType === 'response')
    assert.deepEqual(saved.map((e) => [e.messageId, e.kind]), [['r-opaque-1', 'thinking'], ['a-opaque-1', undefined]])

    const restored = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: made.stateFilePath })
    managers.push(restored)
    const sid = restored.restoreState()
    const back = restored.getHistory(sid).filter((e) => e.messageType === 'response')
    assert.equal(byId(back, 'r-opaque-1').kind, 'thinking')
    assert.equal(byId(back, 'r-opaque-1').thinkingDurationMs, 900)
    assert.equal('kind' in byId(back, 'a-opaque-1'), false)
  })

  it('an oversized reasoning entry keeps its kind through the per-entry truncation of the save', () => {
    const made = makeManager()
    managers.push(made.mgr)
    streamReasoning(made.session, 'r-opaque-big', 'x'.repeat(120 * 1024))
    made.mgr.destroyAll()
    const written = JSON.parse(readFileSync(made.stateFilePath, 'utf8'))
    const saved = byId(written.sessions[0].history, 'r-opaque-big')
    assert.ok(saved.content.length < 120 * 1024, 'the save really did cut the text (the truncation path ran)')
    assert.equal(saved.kind, 'thinking')
  })
})

describe('a state file from before the field (#8282)', () => {
  const managers = []
  afterEach(() => { for (const m of managers.splice(0)) m.destroyAll() })

  function restoreFrom(history) {
    // Build a real state file with the manager, then rewrite the history inside it with the old shape.
    const made = makeManager()
    managers.push(made.mgr)
    made.mgr.destroyAll()
    const written = JSON.parse(readFileSync(made.stateFilePath, 'utf8'))
    written.sessions[0].history = history
    const file = tmpStateFile()
    writeFileSync(file, JSON.stringify(written))
    const restored = new SessionManager({ skipPreflight: true, maxSessions: 5, defaultCwd: '/tmp', stateFilePath: file })
    managers.push(restored)
    const sid = restored.restoreState()
    return { restored, sid }
  }
  const resp = (messageId, content, extra = {}) => ({ type: 'message', messageType: 'response', content, messageId, timestamp: 1, ...extra })

  it('classifies -thinking-<n> and -thinking entries as reasoning and replies as replies; nothing is dropped', () => {
    const { restored, sid } = restoreFrom([
      { type: 'message', messageType: 'user_input', content: 'q', timestamp: 1 },
      resp('t1-thinking-0', 'sdk reasoning'),
      resp('t1-thinking', 'acp reasoning'),
      resp('t1', 'the reply'),
      resp('t1-thinking-x', 'not a reasoning id'),
    ])
    const back = restored.getHistory(sid)
    assert.equal(back.length, 5)
    const kinds = Object.fromEntries(back.filter((e) => e.messageType === 'response').map((e) => [e.messageId, streamKindOf(e)]))
    assert.deepEqual(kinds, { 't1-thinking-0': 'thinking', 't1-thinking': 'thinking', 't1': undefined, 't1-thinking-x': undefined })
    assert.equal(byId(back, 't1-thinking-0').kind, 'thinking', 'classified at restore, so the next save carries the field')
    assert.equal(frameOf(byId(back, 't1')).kind, undefined)
  })

  it('an unknown or damaged kind keeps the entry and reads as a reply; it never reaches the wire', () => {
    const long = 'k'.repeat(64)
    const { restored, sid } = restoreFrom([
      resp('u1', 'later-version kind', { kind: 'summary' }),
      resp('u2', 'over-long kind', { kind: long }),
      resp('u3', 'not a string', { kind: 7 }),
      resp('u4-thinking-0', 'unknown kind, reasoning id', { kind: 'summary' }),
    ])
    const back = restored.getHistory(sid)
    assert.deepEqual(back.map((e) => e.content), ['later-version kind', 'over-long kind', 'not a string', 'unknown kind, reasoning id'])
    for (const id of ['u1', 'u2', 'u3']) {
      assert.equal(streamKindOf(byId(back, id)), undefined, `${id} is a reply`)
      const frame = frameOf(byId(back, id))
      assert.equal('kind' in frame, false, `${id} sends no kind`)
      assert.equal(ServerMessageSchema.safeParse(frame).success, true, `${id} still validates`)
    }
    assert.equal(byId(back, 'u4-thinking-0').kind, 'thinking')
  })
})

describe('the replayed frame validates against the protocol schema (#8282)', () => {
  it('a reasoning entry replays as a frame the schema accepts and keeps kind', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'r-opaque-1', thinking: true })
    h.recordHistory('s1', 'stream_delta', { messageId: 'r-opaque-1', delta: 'x', thinking: true })
    h.recordHistory('s1', 'stream_end', { messageId: 'r-opaque-1', thinking: true })
    const frame = frameOf(h.getHistory('s1')[0])
    const parsed = ServerMessageSchema.safeParse(frame)
    assert.equal(parsed.success, true)
    assert.equal(parsed.data.kind, 'thinking')
  })
})
