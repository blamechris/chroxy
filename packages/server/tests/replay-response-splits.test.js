import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { SessionMessageHistory, MAX_REPLY_SPLITS, MAX_SPLIT_TOOL_ID_LENGTH, MAX_SPLIT_BOUNDARIES } from '../src/session-message-history.js'
import { replayHistory, CAPABILITY_HISTORY_INFLIGHT_REPLY } from '../src/ws-history.js'
import { historyWireEntry, HISTORY_FIELD_CHARS } from '../src/history-page.js'

/**
 * #9024 -- a reply is ONE history entry, recorded at stream_end, after the tool rows of
 * its turn. The entry carries `splits`: where each tool call fell in the text, so a
 * reload lays the reply out around the cards again. The entry itself (its id, its seq,
 * its place in the ring buffer) is exactly what it was.
 *
 * Every SessionManager here uses a temp stateFilePath (#4633).
 */

let tmpDir
function tmpStateFile() {
  if (!tmpDir) tmpDir = mkdtempSync(join(tmpdir(), 'replay-splits-'))
  return join(tmpDir, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }) })

const TOOL = (id) => ({ messageId: id, toolUseId: id, tool: 'Read', input: null })
const RESULT = (id) => ({ toolUseId: id, result: 'ok', truncated: false })
const kinds = (h) => h.getHistory('s1').map((e) => (e.type === 'message' ? e.messageType : e.type))
const reply = (h) => h.getHistory('s1').find((e) => e.messageType === 'response' && e.kind !== 'thinking')

function turn(h, steps) {
  h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
  for (const step of steps) {
    if (typeof step === 'string') h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: step })
    else { h.recordHistory('s1', 'tool_start', TOOL(step.tool)); h.recordHistory('s1', 'tool_result', RESULT(step.tool)) }
  }
}

describe('recording where tool calls interrupted a reply (#9024)', () => {
  it('text, tool, text: ONE response entry, at the end as before, carrying one split', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Let me read it. ', { tool: 'tu1' }, 'It is one line.'])
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.deepEqual(kinds(h), ['tool_start', 'tool_result', 'response'], 'same entries, same order as before')
    const entry = reply(h)
    assert.equal(entry.messageId, 'm1')
    assert.equal(entry.content, 'Let me read it. It is one line.')
    assert.deepEqual(entry.splits, [{ at: 'Let me read it. '.length, toolUseId: 'tu1' }])
    const seqs = h.getHistory('s1').map((e) => e._seq)
    assert.ok(seqs.every((n, i) => i === 0 || n > seqs[i - 1]), 'seqs strictly increase')
  })

  it('a turn with no tool has no splits field', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Hello.'])
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal('splits' in reply(h), false)
  })

  it('no text before the tool: no split', () => {
    const h = new SessionMessageHistory()
    turn(h, [{ tool: 'tu1' }, 'Done.'])
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal('splits' in reply(h), false)
  })

  it('several tools in a row keep the first only', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Reading both. ', { tool: 'tu1' }, { tool: 'tu2' }, 'Both read.'])
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.deepEqual(reply(h).splits, [{ at: 'Reading both. '.length, toolUseId: 'tu1' }])
  })

  it('text, tool, text, tool, text: two splits with rising offsets', () => {
    const h = new SessionMessageHistory()
    turn(h, ['AA', { tool: 'tu1' }, 'BBB', { tool: 'tu2' }, 'C'])
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.deepEqual(reply(h).splits, [{ at: 2, toolUseId: 'tu1' }, { at: 5, toolUseId: 'tu2' }])
  })

  it('a tool after the last text still records its split (the text ends at the card)', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Running it.', { tool: 'tu1' }])
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.deepEqual(reply(h).splits, [{ at: 'Running it.'.length, toolUseId: 'tu1' }])
  })

  it('a reasoning stream is untouched: no splits, same entry', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 't1-thinking-0', thinking: true })
    h.recordHistory('s1', 'stream_delta', { messageId: 't1-thinking-0', delta: 'hmm' })
    h.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h.recordHistory('s1', 'stream_end', { messageId: 't1-thinking-0', thinking: true })
    const thought = h.getHistory('s1').find((e) => e.kind === 'thinking')
    assert.equal(thought.content, 'hmm')
    assert.equal('splits' in thought, false)
  })

  it('a reasoning stream open beside a reply does not take the reply\'s splits', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'm1-thinking-0', thinking: true })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1-thinking-0', delta: 'plan' })
    h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'Go. ' })
    h.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h.recordHistory('s1', 'stream_end', { messageId: 'm1-thinking-0', thinking: true })
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal('splits' in h.getHistory('s1').find((e) => e.kind === 'thinking'), false)
    assert.deepEqual(reply(h).splits, [{ at: 4, toolUseId: 'tu1' }])
  })

  it('is bounded: at most MAX_REPLY_SPLITS, and an unusable tool id splits nothing', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    for (let i = 0; i < MAX_REPLY_SPLITS + 10; i++) {
      h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x' })
      h.recordHistory('s1', 'tool_start', TOOL(`tu${i}`))
    }
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'y' })
    h.recordHistory('s1', 'tool_start', TOOL('t'.repeat(MAX_SPLIT_TOOL_ID_LENGTH + 1)))
    h.recordHistory('s1', 'tool_start', { messageId: 'x', toolUseId: undefined, tool: 'Read', input: null })
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal(reply(h).splits.length, MAX_REPLY_SPLITS)
  })

  it('forgets its bookkeeping with the stream', () => {
    const h = new SessionMessageHistory()
    turn(h, ['a', { tool: 'tu1' }])
    assert.equal(h._streamSplits.size, 1)
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal(h._streamSplits.size, 0)
    turn(h, ['a', { tool: 'tu2' }])
    h.closePendingStreams('s1')
    assert.equal(h._streamSplits.size, 0)
    turn(h, ['a', { tool: 'tu3' }])
    h.cleanupSession('s1')
    assert.equal(h._streamSplits.size, 0)
  })

  it('a >50 KB reply keeps only the splits that lie inside the clipped text, through a persist/restore round trip', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x'.repeat(10) })
    h.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'y'.repeat(55 * 1024) })
    h.recordHistory('s1', 'tool_start', TOOL('tu2'))
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'z' })
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal(reply(h).splits.length, 2)
    const persisted = JSON.parse(JSON.stringify(h.getHistory('s1').map((e) => h.truncateEntry(e))))
    const restored = new SessionMessageHistory()
    restored.setHistory('s1', persisted)
    const entry = reply(restored)
    assert.ok(entry.content.endsWith('[truncated]'))
    assert.deepEqual(entry.splits, [{ at: 10, toolUseId: 'tu1' }], 'the split into the clipped-away text is gone')
    // and with none left the field is absent, not an empty list
    const h2 = new SessionMessageHistory()
    h2.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h2.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'y'.repeat(55 * 1024) })
    h2.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h2.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal('splits' in h2.truncateEntry(reply(h2)), false)
    // B2-2: a split AT the clip point would leave the marker alone as a tail below the card
    const h3 = new SessionMessageHistory()
    h3.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h3.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'y'.repeat(50 * 1024) })
    h3.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h3.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'tail text' })
    h3.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.deepEqual(reply(h3).splits, [{ at: 50 * 1024, toolUseId: 'tu1' }])
    assert.equal('splits' in h3.truncateEntry(reply(h3)), false, 'a split exactly at the clip is dropped')
  })

  it('a history page clips a long reply and its split points together', () => {
    // escape-heavy text (a JSON quote is two bytes) so the ~40 KB reply is over the page's entry budget
    const q = (n) => '"'.repeat(n)
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(10) })
    h.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(29990) })
    h.recordHistory('s1', 'tool_start', TOOL('tu2'))
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(10000) })
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.deepEqual(reply(h).splits.map((sp) => sp.at), [10, 30000])
    const wire = historyWireEntry(reply(h), h)
    assert.ok(wire.content.endsWith('[truncated]'), 'the page clipped the reply')
    assert.equal(wire.content.length, HISTORY_FIELD_CHARS + '[truncated]'.length)
    assert.deepEqual(wire.splits, [{ at: 10, toolUseId: 'tu1' }], 'the split past the clip is gone')
    // none left: no field
    const g = new SessionMessageHistory()
    g.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    g.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(30000) })
    g.recordHistory('s1', 'tool_start', TOOL('tu1'))
    g.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(10000) })
    g.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    const gw = historyWireEntry(reply(g), g)
    assert.ok(gw.content.endsWith('[truncated]'))
    assert.equal('splits' in gw, false)
  })

  it('a split never falls between the two halves of a surrogate pair', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'ab\ud83d' }) // high half only so far
    h.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: '\ude00 done' })
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.deepEqual(reply(h).splits, [{ at: 2, toolUseId: 'tu1' }])
    const h2 = new SessionMessageHistory()
    h2.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h2.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: '\ud83d' })
    h2.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h2.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    assert.equal('splits' in reply(h2), false, 'a split at 0 is no split')
  })

  it('the entry keeps its splits through a state-file round trip', () => {
    const h = new SessionMessageHistory()
    turn(h, ['AA', { tool: 'tu1' }, 'BB'])
    h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
    const persisted = JSON.parse(JSON.stringify(h.getHistory('s1').map((e) => h.truncateEntry(e))))
    const restored = new SessionMessageHistory()
    restored.setHistory('s1', persisted)
    assert.deepEqual(reply(restored).splits, [{ at: 2, toolUseId: 'tu1' }])
  })
})

describe('recording where each later delta arrived, for the sentence rule a replay re-checks (#9370)', () => {
  const end = (h) => h.recordHistory('s1', 'stream_end', { messageId: 'm1' })

  it('notes the text length every delta after the call arrived at, strictly increasing, on that split', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Let me', { tool: 'tu1' }, ' fin', 'ish.', ' Next.'])
    end(h)
    // ' fin' arrives AT the split (the split's own point); 'ish.' at 10, ' Next.' at 14. The text ends at 20: no delta follows it.
    assert.deepEqual(reply(h).splits, [{ at: 6, toolUseId: 'tu1', boundaries: [10, 14] }])
    assert.equal(reply(h).content.length, 20)
  })

  it('records the text length only, never the rule: the same numbers whatever the text says', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Let me', { tool: 'tu1' }, ' keep', ' going', ' on'])
    end(h)
    assert.deepEqual(reply(h).splits, [{ at: 6, toolUseId: 'tu1', boundaries: [11, 17] }])
  })

  it('a later call takes over: its deltas go on ITS split, the earlier list stops before it', () => {
    const h = new SessionMessageHistory()
    turn(h, ['One', { tool: 'tu1' }, ' two', ' three', { tool: 'tu2' }, ' four', ' five'])
    end(h)
    assert.deepEqual(reply(h).splits, [
      { at: 3, toolUseId: 'tu1', boundaries: [7] },
      { at: 13, toolUseId: 'tu2', boundaries: [18] },
    ])
  })

  it('a call straight after another (no text between) keeps listing on the first split', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Let me', { tool: 'tu1' }, { tool: 'tu2' }, ' finish.', ' Next.'])
    end(h)
    assert.deepEqual(reply(h).splits, [{ at: 6, toolUseId: 'tu1', boundaries: [14] }])
  })

  it('no delta after the call, or only the one that arrives at it: no boundaries field', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Let me', { tool: 'tu1' }, ' finish.'])
    end(h)
    assert.equal('boundaries' in reply(h).splits[0], false)
  })

  it('a reply with no call, and empty deltas, record none', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Hello.', ' world.', '', ' again.'])
    end(h)
    assert.equal('splits' in reply(h), false)
    const g = new SessionMessageHistory()
    turn(g, ['Let me', { tool: 'tu1' }, ' ok', '', '', ' go.'])
    end(g)
    assert.deepEqual(reply(g).splits, [{ at: 6, toolUseId: 'tu1', boundaries: [9] }])
  })

  it('is bounded: the first MAX_SPLIT_BOUNDARIES are kept, the rest are not listed', () => {
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'ab' })
    h.recordHistory('s1', 'tool_start', TOOL('tu1'))
    const count = MAX_SPLIT_BOUNDARIES + 25
    for (let i = 0; i < count + 1; i++) h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x' })
    end(h)
    const { boundaries } = reply(h).splits[0]
    assert.equal(boundaries.length, MAX_SPLIT_BOUNDARIES)
    assert.equal(boundaries[0], 3, 'the first delta arrives at the split itself; the second at 3')
    assert.equal(boundaries.at(-1), 2 + MAX_SPLIT_BOUNDARIES, 'the bound keeps the FIRST ones, in order')
  })

  it('never between the two halves of a surrogate pair', () => {
    const h = new SessionMessageHistory()
    turn(h, ['ab', { tool: 'tu1' }, ' cd\ud83d', '\ude00 ef', ' gh'])
    end(h)
    // arrivals at 2 (the split), at 6 (just after the high half: skipped), and at 10
    assert.deepEqual(reply(h).splits, [{ at: 2, toolUseId: 'tu1', boundaries: [10] }])
  })

  it('the open-stream snapshot carries a copy, so far', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Let me', { tool: 'tu1' }, ' fin', 'ish.'])
    const [only] = h.getPendingResponseStreams('s1')
    assert.deepEqual(only.splits, [{ at: 6, toolUseId: 'tu1', boundaries: [10] }])
    only.splits[0].boundaries.push(999)
    assert.deepEqual(h.getPendingResponseStreams('s1')[0].splits[0].boundaries, [10], 'a caller cannot change what the entry will record')
  })

  it('survives a state-file round trip, and a clip keeps only the boundaries inside the kept text', () => {
    const h = new SessionMessageHistory()
    turn(h, ['Let me', { tool: 'tu1' }, ' fin', 'ish.', ' Next.'])
    end(h)
    const persisted = JSON.parse(JSON.stringify(h.getHistory('s1').map((e) => h.truncateEntry(e))))
    const restored = new SessionMessageHistory()
    restored.setHistory('s1', persisted)
    assert.deepEqual(reply(restored).splits, [{ at: 6, toolUseId: 'tu1', boundaries: [10, 14] }])

    const big = new SessionMessageHistory()
    big.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    big.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'ab' })
    big.recordHistory('s1', 'tool_start', TOOL('tu1'))
    big.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'c' })
    big.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'd'.repeat(55 * 1024) })
    big.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'e' })
    end(big)
    assert.deepEqual(reply(big).splits[0].boundaries, [3, 3 + 55 * 1024])
    assert.deepEqual(big.truncateEntry(reply(big)).splits, [{ at: 2, toolUseId: 'tu1', boundaries: [3] }])
  })

  it('a history page clips the boundaries with the text', () => {
    const q = (n) => '"'.repeat(n)
    const h = new SessionMessageHistory()
    h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(10) })
    h.recordHistory('s1', 'tool_start', TOOL('tu1'))
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(5) })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(39990) })
    h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: q(10) })
    end(h)
    assert.deepEqual(reply(h).splits[0].boundaries, [15, 40005])
    const wire = historyWireEntry(reply(h), h)
    assert.ok(wire.content.endsWith('[truncated]'))
    assert.deepEqual(wire.splits, [{ at: 10, toolUseId: 'tu1', boundaries: [15] }])
  })
})

describe('the open-stream snapshot carries the splits so far (#9023, #9024)', () => {
  it('reports the whole text so far with the splits it has', () => {
    const h = new SessionMessageHistory()
    turn(h, ['BEFORE ', { tool: 'tu1' }, 'AFTER'])
    const [only, ...rest] = h.getPendingResponseStreams('s1')
    assert.equal(rest.length, 0)
    assert.equal(only.content, 'BEFORE AFTER', 'whole text: the entry is one piece, so nothing is shown twice')
    assert.deepEqual(only.splits, [{ at: 7, toolUseId: 'tu1' }])
  })

  it('an unsplit stream reports no splits', () => {
    const h = new SessionMessageHistory()
    turn(h, ['text'])
    assert.deepEqual(h.getPendingResponseStreams('s1')[0].splits, [])
  })
})

async function replay(mgr, sessionId, clientRecord = {}, opts = {}) {
  const sent = []
  const ws = { readyState: 1, send() {}, close() {} }
  const ctx = {
    sessionManager: mgr,
    clients: new Map([[ws, { id: 'c1', activeSessionId: sessionId, clientCapabilities: new Set([CAPABILITY_HISTORY_INFLIGHT_REPLY]), ...clientRecord }]]),
    send: (_ws, payload) => sent.push(payload),
    permissions: null,
  }
  replayHistory(ctx, ws, sessionId, opts)
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r))
  return sent
}

function withManager(fn) {
  return async () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 5, stateFilePath: tmpStateFile() })
    try { await fn(mgr, 's1') } finally { mgr.destroyAll() }
  }
}

function rec(mgr, sid, steps) {
  mgr._recordHistory(sid, 'stream_start', { messageId: 'm1' })
  for (const step of steps) {
    if (typeof step === 'string') mgr._recordHistory(sid, 'stream_delta', { messageId: 'm1', delta: step })
    else if (step.end) mgr._recordHistory(sid, 'stream_end', { messageId: 'm1' })
    else { mgr._recordHistory(sid, 'tool_start', TOOL(step.tool)); mgr._recordHistory(sid, 'tool_result', RESULT(step.tool)) }
  }
}
const replies = (sent) => sent.filter((m) => m.type === 'message' && m.messageType === 'response')

describe('what a replay sends (#9024)', () => {
  it('the recorded entry goes out where it always did, with its splits, to any client', withManager(async (mgr, sid) => {
    mgr._recordHistory(sid, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
    rec(mgr, sid, ['BEFORE ', { tool: 'tu1' }, 'AFTER', { end: true }])
    for (const caps of [[], [CAPABILITY_HISTORY_INFLIGHT_REPLY]]) {
      const sent = await replay(mgr, sid, { clientCapabilities: new Set(caps) }, { forceFull: true })
      const order = sent.filter((m) => m.type === 'message' || m.type === 'tool_start').map((m) => m.messageType || m.type)
      assert.deepEqual(order, ['user_input', 'tool_start', 'response'], 'no extra entry, no moved entry')
      const [r] = replies(sent)
      assert.equal(r.content, 'BEFORE AFTER')
      assert.deepEqual(r.splits, [{ at: 7, toolUseId: 'tu1' }])
    }
  }))

  it('an old client\'s delta replays across an open then closed split stream lose nothing and repeat nothing', withManager(async (mgr, sid) => {
    // An old client: has the in-flight capability, knows nothing of `splits`.
    mgr._recordHistory(sid, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
    rec(mgr, sid, ['BEFORE ', { tool: 'tu1' }])
    const mid = await replay(mgr, sid, {}, { forceFull: true })
    assert.deepEqual(replies(mid).map((m) => m.content), ['BEFORE '], 'the open stream snapshot, whole text so far')
    const cursor = mgr.getLatestHistorySeq(sid)
    mgr._recordHistory(sid, 'stream_delta', { messageId: 'm1', delta: 'AFTER' })
    mgr._recordHistory(sid, 'stream_end', { messageId: 'm1' })
    const later = await replay(mgr, sid, { historyCursors: { [sid]: cursor } })
    // The client holds m1 = 'BEFORE ' from the snapshot; the closing entry is the whole
    // reply under the same id, which its existing completion path extends.
    assert.deepEqual(replies(later).map((m) => [m.messageId, m.content]), [['m1', 'BEFORE AFTER']])
  }))

  it('a client without the in-flight capability gets the reply when the stream closes, even if its text all came before a tool', withManager(async (mgr, sid) => {
    rec(mgr, sid, ['all of it', { tool: 'tu1' }])
    const mid = await replay(mgr, sid, { clientCapabilities: new Set() }, { forceFull: true })
    assert.deepEqual(replies(mid), [])
    const cursor = mgr.getLatestHistorySeq(sid)
    mgr._recordHistory(sid, 'stream_end', { messageId: 'm1' })
    const later = await replay(mgr, sid, { clientCapabilities: new Set(), historyCursors: { [sid]: cursor } })
    assert.deepEqual(replies(later).map((m) => m.content), ['all of it'])
  }))

  it('mid-turn: the snapshot is the whole text so far with its splits, in the place the reply began (BEFORE its tool_start), and nothing else carries the text', withManager(async (mgr, sid) => {
    mgr._recordHistory(sid, 'message', { type: 'user_input', content: 'go', timestamp: 1 })
    rec(mgr, sid, ['BEFORE ', { tool: 'tu1' }, 'AFTER SO FAR'])
    for (const mode of [{ forceFull: true }, {}]) {
      const sent = await replay(mgr, sid, { historyCursors: { [sid]: 1 } }, mode)
      const frames = sent.filter((m) => m.type === 'message' || m.type === 'tool_start' || m.type === 'tool_result')
      const order = frames.map((m) => m.messageType || m.type)
      // a delta replay from cursor 1 skips the prompt; a full one starts with it
      assert.deepEqual(order, mode.forceFull ? ['user_input', 'response', 'tool_start', 'tool_result'] : ['response', 'tool_start', 'tool_result'])
      const rs = replies(sent)
      assert.equal(rs.length, 1, 'one reply entry: the text is never in two places')
      assert.equal(rs[0].content, 'BEFORE AFTER SO FAR')
      assert.equal(rs[0].historySeq, undefined)
      assert.deepEqual(rs[0].splits, [{ at: 7, toolUseId: 'tu1' }])
    }
  }))
})
