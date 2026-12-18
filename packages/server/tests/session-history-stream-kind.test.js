import { describe, it, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { SessionMessageHistory, streamKindOf } from '../src/session-message-history.js'
import { BaseSession } from '../src/base-session.js'
import { sendHistoryEntry } from '../src/ws-history.js'
import { historyWireEntry, HISTORY_FIELD_CHARS } from '../src/history-page.js'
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

  it('the flag alone decides: the SAME opaque id is reasoning with the flag and a reply without it', () => {
    const flagged = makeManager()
    streamReasoning(flagged.session, 'same-opaque-1', 'flagged')
    const reasoningEntry = byId(responses(flagged.mgr), 'same-opaque-1')
    flagged.mgr.destroyAll()
    const plain = makeManager()
    mgr = plain.mgr
    streamReply(plain.session, 'same-opaque-1', 'unflagged')
    const replyEntry = byId(responses(mgr), 'same-opaque-1')
    assert.equal(reasoningEntry.kind, 'thinking')
    assert.equal(replyEntry.kind, undefined)
    assert.equal(frameOf(replyEntry).kind, undefined)
  })

  it('a stream_start flag alone is enough: stream_delta and stream_end carry no flag', () => {
    const made = makeManager()
    mgr = made.mgr
    made.session.emit('stream_start', { messageId: 'start-only-1', thinking: true })
    made.session.emit('stream_delta', { messageId: 'start-only-1', delta: 'thought' })
    made.session.emit('stream_end', { messageId: 'start-only-1' })
    assert.equal(byId(responses(mgr), 'start-only-1').kind, 'thinking')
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
    return { restored, sid, file }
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

  it('a kind of valid shape (1 to 32 characters) is kept as stored, known or not; the wire never carries an unknown one', () => {
    const edge = 'k'.repeat(32)
    const { restored, sid } = restoreFrom([
      resp('u1', 'later-version kind', { kind: 'later-kind' }),
      resp('u2', 'edge-length kind', { kind: edge }),
      resp('u3-thinking-0', 'unknown kind, reasoning id', { kind: 'later-kind' }),
    ])
    const back = restored.getHistory(sid)
    assert.deepEqual(back.map((e) => e.content), ['later-version kind', 'edge-length kind', 'unknown kind, reasoning id'])
    assert.equal(byId(back, 'u1').kind, 'later-kind')
    assert.equal(byId(back, 'u2').kind, edge)
    // Not overwritten whatever its id. The classifier reads the stored value only when it is 'thinking',
    // then the id: u1 and u2 are replies, u3-thinking-0 is reasoning by its id.
    assert.equal(byId(back, 'u3-thinking-0').kind, 'later-kind')
    for (const id of ['u1', 'u2', 'u3-thinking-0']) {
      assert.equal(streamKindOf(byId(back, id)), id === 'u3-thinking-0' ? 'thinking' : undefined)
    }
    for (const id of ['u1', 'u2']) {
      const frame = frameOf(byId(back, id))
      assert.equal('kind' in frame, false, `${id} sends no kind`)
      assert.equal(ServerMessageSchema.safeParse(frame).success, true)
    }
  })

  it('a later version\'s kind survives a restore and the next save (downgrade round trip), replay and page send none', () => {
    const { restored, sid, file } = restoreFrom([resp('u1', 'later-version kind', { kind: 'later-kind' })])
    const entry = byId(restored.getHistory(sid), 'u1')
    restored.destroyAll() // the save
    const saved = JSON.parse(readFileSync(file, 'utf8')).sessions[0].history
    assert.equal(byId(saved, 'u1').kind, 'later-kind')
    const page = historyWireEntry(entry, restored._history)
    assert.equal('kind' in page, false)
    assert.equal(ServerMessageSchema.safeParse({ ...page }).success, true)
    assert.equal('kind' in frameOf(entry), false)
  })

  it('a kind that can never be valid is removed and the entry kept; with a reasoning id it then reads as reasoning', () => {
    const { restored, sid } = restoreFrom([
      resp('i1', 'non-string', { kind: 7 }),
      resp('i2', 'empty', { kind: '' }),
      resp('i3', 'too long', { kind: 'k'.repeat(33) }),
      resp('i4-thinking-0', 'invalid kind, reasoning id', { kind: 'k'.repeat(33) }),
    ])
    const back = restored.getHistory(sid)
    assert.equal(back.length, 4, 'nothing is dropped')
    for (const id of ['i1', 'i2', 'i3']) {
      assert.equal('kind' in byId(back, id), false, `${id} has no kind`)
      assert.equal(streamKindOf(byId(back, id)), undefined)
      assert.equal(ServerMessageSchema.safeParse(frameOf(byId(back, id))).success, true)
    }
    assert.equal(byId(back, 'i4-thinking-0').kind, 'thinking')
  })
})

describe('the history page sends the classifier\'s kind, never the stored one (#8282)', () => {
  const h = new SessionMessageHistory()
  const resp = (messageId, extra = {}) => ({ type: 'message', messageType: 'response', content: 'text', messageId, timestamp: 1, ...extra })
  const page = (entry) => historyWireEntry(entry, h)

  it('old-shape reasoning ids (-thinking-<n>, -thinking) go out as thinking; a reply has no kind key', () => {
    assert.equal(page(resp('t-thinking-3')).kind, 'thinking')
    assert.equal(page(resp('t-thinking')).kind, 'thinking')
    assert.equal('kind' in page(resp('t')), false)
  })

  it('an unknown, over-long or non-string stored kind never reaches the page, and the frame validates', () => {
    for (const kind of ['later-kind', 'k'.repeat(64), 7, '']) {
      const wire = page(resp('t', { kind }))
      assert.equal('kind' in wire, false, `kind ${String(kind).slice(0, 8)} stays off`)
      assert.equal(ServerMessageSchema.safeParse(wire).success, true)
    }
    assert.equal(page(resp('t-thinking-0', { kind: 'k'.repeat(64) })).kind, 'thinking')
  })

  it('an oversized entry that is shortened keeps the classifier\'s kind', () => {
    const wire = page(resp('t-thinking-0', { content: 'x'.repeat(200 * 1024), kind: 'later-kind' }))
    assert.equal(wire.kind, 'thinking')
  })

  it('an entry that reaches the page\'s OWN shortening (still over the bound after truncateEntry) keeps the kind', () => {
    // 50 KiB of quote characters: truncateEntry leaves 50 KiB, but each one serializes as two bytes (~100 KB),
    // so it is over HISTORY_ENTRY_BYTES; the page shortens the text to HISTORY_FIELD_CHARS (~32 KB serialized).
    const content = '"'.repeat(50 * 1024)
    const wire = page(resp('t-thinking-0', { content, kind: 'later-kind' }))
    assert.ok(wire.content.endsWith('[truncated]') && wire.content.length < content.length, 'the page shortened it itself')
    assert.ok(wire.content.length <= HISTORY_FIELD_CHARS + 16)
    assert.equal(wire._truncated, undefined, 'not the last-resort shape')
    assert.equal(wire.kind, 'thinking')
    const reply = page(resp('t', { content, kind: 'later-kind' }))
    assert.ok(reply.content.endsWith('[truncated]'))
    assert.equal('kind' in reply, false)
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
