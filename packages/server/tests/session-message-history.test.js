import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { SessionMessageHistory } from '../src/session-message-history.js'
import { resolveReplayPlan, sendHistoryEntry } from '../src/ws-history.js'

describe('SessionMessageHistory', () => {
  let history

  beforeEach(() => {
    history = new SessionMessageHistory({ maxHistory: 10 })
  })

  describe('markRestoredFollowUpNotSent (#10145)', () => {
    const serverId = 'srv-0123456789abcdef0123456789abcdef'

    it('does not re-add a missing server-assigned message', () => {
      assert.equal(history.markRestoredFollowUpNotSent('s1', serverId, 'internal wake', 'daemon_restarted'), false)
      assert.deepEqual(history.getHistory('s1'), [])
    })

    // Pins the general rule; wakes do not record user_input today.
    it('still marks an existing server-assigned message', () => {
      history.recordUserInput('s1', 'existing message', undefined, serverId)
      assert.equal(history.markRestoredFollowUpNotSent('s1', serverId, 'internal wake', 'daemon_restarted'), true)
      const entries = history.getHistory('s1')
      assert.equal(entries.length, 1)
      assert.equal(entries[0].content, 'existing message')
      assert.equal(entries[0].notSentReason, 'daemon_restarted')
    })

    it('still re-adds a missing client message from persisted text', () => {
      assert.equal(history.markRestoredFollowUpNotSent('s1', 'client-1', 'typed follow-up', 'daemon_restarted'), true)
      const entries = history.getHistory('s1')
      assert.equal(entries.length, 1)
      assert.equal(entries[0].messageId, 'client-1')
      assert.equal(entries[0].content, 'typed follow-up')
      assert.equal(entries[0].notSentReason, 'daemon_restarted')
    })
  })

  describe('constructor', () => {
    it('defaults maxMessages to 1000', () => {
      const h = new SessionMessageHistory()
      assert.equal(h.maxMessages, 1000)
      assert.equal(h.maxHistory, 1000)
    })

    it('accepts custom maxMessages option', () => {
      const h = new SessionMessageHistory({ maxMessages: 50 })
      assert.equal(h.maxMessages, 50)
    })

    it('accepts custom maxHistory option (legacy alias)', () => {
      assert.equal(history.maxHistory, 10)
    })

    it('maxMessages takes precedence over maxHistory when both provided', () => {
      const h = new SessionMessageHistory({ maxMessages: 200, maxHistory: 100 })
      assert.equal(h.maxMessages, 200)
    })
  })

  // #6431 — an over-size stream delta is dropped from history but still reached
  // the client, so recordHistory signals the drop (once per stream) and the
  // SessionManager turns that into a client-visible error instead of a silent
  // desync. maxPendingStreamSize is injectable so the test needs no 100MB alloc.
  describe('stream truncation signalling (#6431)', () => {
    it('returns truncated:true once, then false, when deltas exceed the size cap', () => {
      const h = new SessionMessageHistory({ maxPendingStreamSize: 50 })
      h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
      const r1 = h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x'.repeat(100) })
      assert.equal(r1.persistNeeded, false)
      assert.equal(r1.truncated, true, 'first over-size delta signals truncation')
      const r2 = h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x'.repeat(100) })
      assert.equal(r2.truncated, false, 'subsequent over-size deltas dedupe (no re-signal)')
    })

    it('does not signal truncation for a normal-size stream', () => {
      const h = new SessionMessageHistory({ maxPendingStreamSize: 50 })
      h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
      const r = h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'small' })
      assert.ok(!r.truncated)
    })

    it('releases the once-per-stream guard on stream_end (a fresh stream re-signals)', () => {
      const h = new SessionMessageHistory({ maxPendingStreamSize: 50 })
      h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
      h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x'.repeat(100) })
      h.recordHistory('s1', 'stream_end', { messageId: 'm1' })
      h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
      const r = h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x'.repeat(100) })
      assert.equal(r.truncated, true, 'guard released on stream_end → re-signals')
    })

    it('cleanupSession releases lingering truncation guards (no leak)', () => {
      const h = new SessionMessageHistory({ maxPendingStreamSize: 50 })
      h.recordHistory('s1', 'stream_start', { messageId: 'm1' })
      h.recordHistory('s1', 'stream_delta', { messageId: 'm1', delta: 'x'.repeat(100) })
      assert.equal(h._truncatedStreams.size, 1)
      h.cleanupSession('s1')
      assert.equal(h._truncatedStreams.size, 0, 'cleanupSession releases the guard')
    })
  })

  describe('getHistory / getHistoryCount', () => {
    it('returns empty array for unknown session', () => {
      assert.deepStrictEqual(history.getHistory('unknown'), [])
      assert.equal(history.getHistoryCount('unknown'), 0)
    })

    it('returns recorded messages', () => {
      history.recordHistory('s1', 'message', {
        type: 'user_input',
        content: 'hello',
        timestamp: 1,
      })
      assert.equal(history.getHistoryCount('s1'), 1)
      assert.equal(history.getHistory('s1')[0].content, 'hello')
    })
  })

  describe('ring buffer max size enforcement', () => {
    it('trims history when exceeding maxHistory', () => {
      for (let i = 0; i < 15; i++) {
        history.recordHistory('s1', 'message', {
          type: 'user_input',
          content: `msg-${i}`,
          timestamp: i,
        })
      }
      assert.equal(history.getHistoryCount('s1'), 10)
      // First 5 should have been evicted
      assert.equal(history.getHistory('s1')[0].content, 'msg-5')
      assert.equal(history.getHistory('s1')[9].content, 'msg-14')
    })

    it('marks session as truncated after overflow', () => {
      assert.equal(history.isHistoryTruncated('s1'), false)
      for (let i = 0; i < 11; i++) {
        history.recordHistory('s1', 'message', {
          type: 'user_input',
          content: `msg-${i}`,
          timestamp: i,
        })
      }
      assert.equal(history.isHistoryTruncated('s1'), true)
    })

    it('returns false for unknown session truncation', () => {
      assert.equal(history.isHistoryTruncated('nonexistent'), false)
    })

    it('evicts oldest message when maxMessages is exceeded', () => {
      const h = new SessionMessageHistory({ maxMessages: 3 })
      h.recordHistory('s1', 'message', { type: 'user_input', content: 'a', timestamp: 1 })
      h.recordHistory('s1', 'message', { type: 'user_input', content: 'b', timestamp: 2 })
      h.recordHistory('s1', 'message', { type: 'user_input', content: 'c', timestamp: 3 })
      h.recordHistory('s1', 'message', { type: 'user_input', content: 'd', timestamp: 4 }) // evicts 'a'

      const msgs = h.getHistory('s1')
      assert.equal(msgs.length, 3)
      assert.equal(msgs[0].content, 'b') // oldest remaining
      assert.equal(msgs[2].content, 'd')
    })

    it('uses default maxMessages of 1000', () => {
      const h = new SessionMessageHistory()
      for (let i = 0; i < 1001; i++) {
        h.recordHistory('s1', 'message', { type: 'user_input', content: `msg-${i}`, timestamp: i })
      }
      assert.equal(h.getHistoryCount('s1'), 1000)
      assert.equal(h.getHistory('s1')[0].content, 'msg-1') // msg-0 evicted
    })

    it('does not evict when below the limit', () => {
      const h = new SessionMessageHistory({ maxMessages: 100 })
      h.recordHistory('s1', 'message', { type: 'user_input', content: 'first', timestamp: 1 })
      h.recordHistory('s1', 'message', { type: 'user_input', content: 'second', timestamp: 2 })
      assert.equal(h.getHistoryCount('s1'), 2)
    })
  })

  describe('stream delta accumulation', () => {
    it('accumulates stream deltas into a complete message on stream_end', () => {
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-1' })
      history.recordHistory('s1', 'stream_delta', { messageId: 'msg-1', delta: 'Hello ' })
      history.recordHistory('s1', 'stream_delta', { messageId: 'msg-1', delta: 'world' })
      const result = history.recordHistory('s1', 'stream_end', { messageId: 'msg-1' })

      assert.equal(result.persistNeeded, true)
      assert.equal(history.getHistoryCount('s1'), 1)
      const entry = history.getHistory('s1')[0]
      assert.equal(entry.type, 'message')
      assert.equal(entry.messageType, 'response')
      assert.equal(entry.content, 'Hello world')
    })

    it('handles stream_end with no prior deltas', () => {
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-1' })
      history.recordHistory('s1', 'stream_end', { messageId: 'msg-1' })

      // Empty content means nothing is pushed to history
      assert.equal(history.getHistoryCount('s1'), 0)
    })

    it('ignores stream_delta for unknown messageId', () => {
      history.recordHistory('s1', 'stream_delta', { messageId: 'unknown', delta: 'data' })
      assert.equal(history.pendingStreams.size, 0)
    })

    it('enforces 100MB size limit on pending streams', () => {
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-1' })

      // Write a large chunk just under the limit
      const bigDelta = 'x'.repeat(100 * 1024 * 1024 - 10)
      history.recordHistory('s1', 'stream_delta', { messageId: 'msg-1', delta: bigDelta })

      // This should be rejected (would exceed limit)
      history.recordHistory('s1', 'stream_delta', { messageId: 'msg-1', delta: 'x'.repeat(20) })

      // The pending stream should still have the original content (not the overflow)
      const key = 's1:msg-1'
      assert.equal(history.pendingStreams.get(key).length, bigDelta.length)
    })
  })

  describe('recordUserInput', () => {
    it('records user input in history', () => {
      history.recordUserInput('s1', 'hello world')
      assert.equal(history.getHistoryCount('s1'), 1)
      const entry = history.getHistory('s1')[0]
      assert.equal(entry.messageType, 'user_input')
      assert.equal(entry.content, 'hello world')
    })

    it('records user input without session entry (no auto-label)', () => {
      history.recordUserInput('s1', 'test message')
      assert.equal(history.getHistoryCount('s1'), 1)
    })

    it('stores messageId when provided and omits it when absent (issue #2902)', () => {
      history.recordUserInput('s1', 'with id', undefined, 'uin-abc123')
      history.recordUserInput('s1', 'without id')
      const entries = history.getHistory('s1')
      assert.equal(entries[0].messageId, 'uin-abc123',
        `expected stable messageId preserved for id-based dedup on reconnect`)
      assert.equal(entries[1].messageId, undefined,
        `expected no messageId when caller did not supply one`)
    })

    it('ignores empty or non-string messageId values', () => {
      history.recordUserInput('s1', 'empty string', undefined, '')
      history.recordUserInput('s1', 'not-a-string', undefined, 123)
      const entries = history.getHistory('s1')
      assert.equal(entries[0].messageId, undefined)
      assert.equal(entries[1].messageId, undefined)
    })
  })

  describe('auto-labeling', () => {
    it('emits auto_label for first user input on default-named session', () => {
      const entry = { name: 'Session 1', _autoLabeled: false }
      const events = []
      history.on('auto_label', (data) => events.push(data))

      history.recordUserInput('s1', 'Fix the login bug', entry)

      assert.equal(events.length, 1)
      assert.equal(events[0].sessionId, 's1')
      assert.equal(events[0].label, 'Fix the login bug')
      assert.equal(entry.name, 'Fix the login bug')
      assert.equal(entry._autoLabeled, true)
    })

    it('truncates long labels at word boundary', () => {
      const entry = { name: 'Session 1', _autoLabeled: false }
      const events = []
      history.on('auto_label', (data) => events.push(data))

      const longText = 'This is a very long message that exceeds the forty character limit for labels'
      history.recordUserInput('s1', longText, entry)

      assert.equal(events.length, 1)
      assert.ok(events[0].label.length <= 43) // 40 + '...'
      assert.ok(events[0].label.endsWith('...'))
    })

    it('does not auto-label already-labeled sessions', () => {
      const entry = { name: 'Session 1', _autoLabeled: true }
      const events = []
      history.on('auto_label', (data) => events.push(data))

      history.recordUserInput('s1', 'some text', entry)
      assert.equal(events.length, 0)
    })

    it('does not auto-label custom-named sessions', () => {
      const entry = { name: 'My Custom Session', _autoLabeled: false }
      const events = []
      history.on('auto_label', (data) => events.push(data))

      history.recordUserInput('s1', 'some text', entry)
      assert.equal(events.length, 0)
    })

    it('does not auto-label on empty text', () => {
      const entry = { name: 'Session 1', _autoLabeled: false }
      const events = []
      history.on('auto_label', (data) => events.push(data))

      history.recordUserInput('s1', '   ', entry)
      assert.equal(events.length, 0)
      assert.equal(entry._autoLabeled, false)
    })

    it('skips attachment-only markers', () => {
      const entry = { name: 'Session 1', _autoLabeled: false }
      const events = []
      history.on('auto_label', (data) => events.push(data))

      history.recordUserInput('s1', '[2 file(s) attached]', entry)
      assert.equal(events.length, 0)
      assert.equal(entry._autoLabeled, false)
    })

    it('auto-labels "New Session" names', () => {
      const entry = { name: 'New Session', _autoLabeled: false }
      const events = []
      history.on('auto_label', (data) => events.push(data))

      history.recordUserInput('s1', 'Deploy to prod', entry)
      assert.equal(events.length, 1)
      assert.equal(events[0].label, 'Deploy to prod')
    })
  })

  describe('event types', () => {
    it('records tool_start events', () => {
      history.recordHistory('s1', 'tool_start', {
        messageId: 'msg-1',
        toolUseId: 'tu-1',
        tool: 'read_file',
        input: '/path/to/file',
      })
      const entry = history.getHistory('s1')[0]
      assert.equal(entry.type, 'tool_start')
      assert.equal(entry.tool, 'read_file')
    })

    it('persists isError and terminatedReason so a replay keeps the failed / terminated state (#7376)', () => {
      history.recordHistory('s1', 'tool_start', { messageId: 'm', toolUseId: 'tu-t', tool: 'Bash', input: null })
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-t',
        result: 'cut off',
        truncated: false,
        isError: true,
        terminatedReason: 'permission_mode_switch',
      })
      const entry = history.getHistory('s1').find((e) => e.type === 'tool_result')
      assert.equal(entry.isError, true)
      assert.equal(entry.terminatedReason, 'permission_mode_switch')
    })

    it('POSITIVE CONTROL: an ordinary successful tool_result stores neither marker (#7376)', () => {
      history.recordHistory('s1', 'tool_result', { toolUseId: 'tu-ok', result: 'fine', truncated: false, isError: false })
      const entry = history.getHistory('s1').find((e) => e.type === 'tool_result')
      assert.equal('isError' in entry, false)
      assert.equal('terminatedReason' in entry, false)
    })
    it('records tool_result events', () => {
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-1',
        result: 'file content',
        truncated: false,
      })
      const entry = history.getHistory('s1')[0]
      assert.equal(entry.type, 'tool_result')
      assert.equal(entry.result, 'file content')
    })

    it('records result events and signals persist needed', () => {
      const result = history.recordHistory('s1', 'result', {
        cost: 0.05,
        duration: 1234,
        usage: { input: 100, output: 50 },
      })
      assert.equal(result.persistNeeded, true)
      const entry = history.getHistory('s1')[0]
      assert.equal(entry.type, 'result')
      assert.equal(entry.cost, 0.05)
    })

    it('records user_question events', () => {
      history.recordHistory('s1', 'user_question', {
        toolUseId: 'tu-1',
        questions: ['Continue?'],
      })
      const entry = history.getHistory('s1')[0]
      assert.equal(entry.type, 'user_question')
    })
  })

  // #7346 — the persisted/rehydration half of the fix. tool_start is
  // write-once (`_pushHistory` only ever appends), so a `tool_start` that
  // fired with `input: null` (both cli-session.js and sdk-session.js emit
  // null there — the wire protocol never carries the real value that
  // early) stayed null forever, and a session-switch replay faithfully
  // rebuilt from that null. This backfills the matching `tool_start` entry
  // when `tool_result` arrives carrying the finalized input (attached by
  // tool-result.js's emitToolResults via base-session.js's
  // _getTrackedToolInput).
  describe('tool_result backfills the matching tool_start entry input (#7346)', () => {
    it('sets input on the matching tool_start entry when tool_result carries one', () => {
      history.recordHistory('s1', 'tool_start', {
        messageId: 'm1', toolUseId: 'tu-1', tool: 'Bash', input: null,
      })
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-1', result: 'ok', truncated: false, input: { command: 'ls -la' },
      })

      const [toolStart, toolResult] = history.getHistory('s1')
      assert.equal(toolStart.type, 'tool_start')
      assert.deepEqual(toolStart.input, { command: 'ls -la' })
      // The tool_result entry itself is unchanged — only tool_start is
      // the backfill target (the wire event's own shape already carries
      // it separately for the live merge; history doesn't need it twice).
      assert.equal(toolResult.type, 'tool_result')
    })

    // #8251 — the client half. The replay frame for a backfilled claude-sdk
    // tool_start carries the input, while the replayed tool_result never does;
    // store-core must therefore take the INPUT from the tool_start frame.
    it('re-sends the backfilled input on the replayed tool_start frame, not on the replayed tool_result (#8251)', () => {
      history.recordHistory('s1', 'tool_start', { messageId: 'm1', toolUseId: 'tu-1', tool: 'Read', input: null })
      history.recordHistory('s1', 'tool_result', { toolUseId: 'tu-1', result: 'ok', truncated: false, input: { file_path: 'README.md' } })

      const sent = []
      for (const entry of history.getHistory('s1')) {
        sendHistoryEntry((_ws, payload) => sent.push(payload), null, 's1', entry, null)
      }
      const start = sent.find((f) => f.type === 'tool_start')
      const result = sent.find((f) => f.type === 'tool_result')
      assert.deepEqual(start.input, { file_path: 'README.md' })
      assert.equal(result.input, undefined)
    })

    it('is a no-op when tool_result carries no input field (BYOK today: unchanged behavior)', () => {
      history.recordHistory('s1', 'tool_start', {
        messageId: 'm1', toolUseId: 'tu-1', tool: 'Bash', input: null,
      })
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-1', result: 'ok', truncated: false,
      })

      const toolStart = history.getHistory('s1')[0]
      assert.equal(toolStart.input, null, 'tool_start keeps its original null input')
    })

    it('does not touch an unrelated tool_start with a different toolUseId', () => {
      history.recordHistory('s1', 'tool_start', {
        messageId: 'm1', toolUseId: 'tu-other', tool: 'Read', input: null,
      })
      history.recordHistory('s1', 'tool_start', {
        messageId: 'm2', toolUseId: 'tu-1', tool: 'Bash', input: null,
      })
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-1', result: 'ok', truncated: false, input: { command: 'ls' },
      })

      const [first, second] = history.getHistory('s1')
      assert.equal(first.toolUseId, 'tu-other')
      assert.equal(first.input, null, 'unrelated entry left alone')
      assert.deepEqual(second.input, { command: 'ls' })
    })

    it('backfills the MOST RECENT matching tool_start when the same toolUseId appears twice (defensive)', () => {
      history.recordHistory('s1', 'tool_start', {
        messageId: 'm1', toolUseId: 'tu-dup', tool: 'Bash', input: null,
      })
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-dup', result: 'first', truncated: false,
      })
      history.recordHistory('s1', 'tool_start', {
        messageId: 'm2', toolUseId: 'tu-dup', tool: 'Bash', input: null,
      })
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-dup', result: 'second', truncated: false, input: { command: 'ls' },
      })

      const entries = history.getHistory('s1')
      const toolStarts = entries.filter(e => e.type === 'tool_start')
      assert.equal(toolStarts.length, 2)
      assert.equal(toolStarts[0].input, null, 'the earlier tool_start is untouched')
      assert.deepEqual(toolStarts[1].input, { command: 'ls' }, 'the later (matching) one is backfilled')
    })

    it('does not crash when no tool_start entry exists at all (ring buffer already evicted it)', () => {
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-gone', result: 'ok', truncated: false, input: { command: 'ls' },
      })
      const entry = history.getHistory('s1')[0]
      assert.equal(entry.type, 'tool_result')
    })

    it('backfills a legally falsy input (null) — presence in the tool_result payload is what gates the write, not truthiness', () => {
      history.recordHistory('s1', 'tool_start', {
        messageId: 'm1', toolUseId: 'tu-1', tool: 'SomeTool', input: null,
      })
      history.recordHistory('s1', 'tool_result', {
        toolUseId: 'tu-1', result: 'ok', truncated: false, input: {},
      })
      const toolStart = history.getHistory('s1')[0]
      assert.deepEqual(toolStart.input, {})
    })
  })

  describe('truncateEntry', () => {
    it('does not truncate entries under 50KB', () => {
      const entry = { type: 'message', content: 'short', input: 'also short' }
      const result = history.truncateEntry(entry)
      assert.equal(result.content, 'short')
      assert.equal(result.input, 'also short')
    })

    it('truncates content over 50KB', () => {
      const longContent = 'x'.repeat(100 * 1024)
      const entry = { type: 'message', content: longContent }
      const result = history.truncateEntry(entry)
      assert.ok(result.content.length < 60 * 1024)
      assert.ok(result.content.endsWith('[truncated]'))
      // Original should be unchanged (shallow clone)
      assert.equal(entry.content.length, 100 * 1024)
    })

    it('truncates input over 50KB', () => {
      const longInput = 'y'.repeat(100 * 1024)
      const entry = { type: 'tool_start', input: longInput }
      const result = history.truncateEntry(entry)
      assert.ok(result.input.endsWith('[truncated]'))
      assert.equal(entry.input.length, 100 * 1024)
    })

    // #8136 (review on #7346) — Critical: before this fix, the checks
    // above were gated on `typeof === 'string'`, so an OBJECT-shaped
    // `tool_start.input` (the shape #7346's backfill produces —
    // `_captureFinalizedToolInput` / `_handleToolUseBlock` now attach a
    // parsed object, e.g. `{ file_path, content }` for `Write`) never
    // hit either branch and persisted to `session-state.json` uncapped.
    describe('object-shaped input (#8136)', () => {
      it('caps a 120KB Write-shaped object input, measured by serialized size', () => {
        const entry = {
          type: 'tool_start',
          toolUseId: 'tu-1',
          tool: 'Write',
          input: { file_path: '/tmp/big.txt', content: 'x'.repeat(120 * 1024) },
        }
        const result = history.truncateEntry(entry)
        assert.equal(result.input._truncated, true)
        assert.ok(typeof result.input.summary === 'string')
        assert.ok(result.input.summary.endsWith('... [truncated]'))
        assert.ok(JSON.stringify(result).length < 60 * 1024, 'must be capped near the 50KB budget, not the raw ~123KB')
        // Original entry is unchanged (shallow clone contract, same as
        // the string branches above).
        assert.equal(entry.input.content.length, 120 * 1024)
      })

      it('does not touch a small object-shaped input', () => {
        const entry = {
          type: 'tool_start',
          toolUseId: 'tu-1',
          tool: 'Write',
          input: { file_path: '/tmp/small.txt', content: 'hello' },
        }
        const result = history.truncateEntry(entry)
        assert.deepEqual(result.input, { file_path: '/tmp/small.txt', content: 'hello' })
      })

      it('leaves a null input (genuinely no input) untouched', () => {
        const entry = { type: 'tool_start', toolUseId: 'tu-1', tool: 'Bash', input: null }
        const result = history.truncateEntry(entry)
        assert.equal(result.input, null)
      })

      it('falls back to a safe marker for an unserializable (cyclic) input rather than throwing', () => {
        const cyclic = { file_path: '/tmp/x' }
        cyclic.self = cyclic
        const entry = { type: 'tool_start', toolUseId: 'tu-1', tool: 'SomeTool', input: cyclic }
        const result = history.truncateEntry(entry)
        assert.equal(result.input._truncated, true)
        assert.equal(result.input.summary, '[unserializable]')
      })
    })
  })

  describe('setHistory', () => {
    it('sets pre-existing history for a session', () => {
      const existing = [{ type: 'message', content: 'restored' }]
      history.setHistory('s1', existing)
      assert.equal(history.getHistoryCount('s1'), 1)
      assert.equal(history.getHistory('s1')[0].content, 'restored')
    })
  })

  describe('cleanupSession', () => {
    it('removes all state for a session', () => {
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'hello', timestamp: 1 })
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-1' })
      history.recordHistory('s1', 'stream_delta', { messageId: 'msg-1', delta: 'partial' })

      // Also add an entry for another session to verify isolation
      history.recordHistory('s2', 'message', { type: 'user_input', content: 'other', timestamp: 2 })

      history.cleanupSession('s1')

      assert.equal(history.getHistoryCount('s1'), 0)
      assert.equal(history.isHistoryTruncated('s1'), false)
      assert.equal(history.pendingStreams.has('s1:msg-1'), false)
      // s2 should be unaffected
      assert.equal(history.getHistoryCount('s2'), 1)
    })
  })

  describe('closePendingStreams', () => {
    it('returns closed messageIds and removes them from the map', () => {
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-a' })
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-b' })
      history.recordHistory('s1', 'stream_delta', { messageId: 'msg-a', delta: 'partial' })

      const closed = history.closePendingStreams('s1')

      assert.equal(closed.length, 2)
      assert.ok(closed.includes('msg-a'))
      assert.ok(closed.includes('msg-b'))
      assert.equal(history.pendingStreams.size, 0)
    })

    it('does not affect streams from other sessions', () => {
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-1' })
      history.recordHistory('s2', 'stream_start', { messageId: 'msg-2' })

      const closed = history.closePendingStreams('s1')

      assert.equal(closed.length, 1)
      assert.equal(closed[0], 'msg-1')
      assert.equal(history.pendingStreams.has('s1:msg-1'), false)
      assert.equal(history.pendingStreams.has('s2:msg-2'), true)
    })

    it('returns empty array when session has no pending streams', () => {
      const closed = history.closePendingStreams('nonexistent')
      assert.deepStrictEqual(closed, [])
    })
  })

  describe('clear', () => {
    it('clears all state', () => {
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'hello', timestamp: 1 })
      history.recordHistory('s2', 'message', { type: 'user_input', content: 'world', timestamp: 2 })
      history.recordHistory('s1', 'stream_start', { messageId: 'msg-1' })

      history.clear()

      assert.equal(history.getHistoryCount('s1'), 0)
      assert.equal(history.getHistoryCount('s2'), 0)
      assert.equal(history.pendingStreams.size, 0)
    })
  })

  // #4617 — session restore must not zombify the dashboard's activeTools pill.
  // When a session was wedged on a tool at shutdown, the persisted history has
  // a tool_start without a matching tool_result. The sweep synthesises the
  // missing tool_result so history replay → handleToolResult → applyToActiveTools
  // clears the entry on reconnect.
  describe('sweepUnresolvedToolStarts (static)', () => {
    it('injects a synthetic tool_result for an unresolved tool_start', () => {
      const input = [
        { type: 'tool_start', toolUseId: 'A', tool: 'AskUserQuestion', timestamp: 1000 },
        { type: 'tool_start', toolUseId: 'B', tool: 'Bash', timestamp: 2000 },
        { type: 'tool_result', toolUseId: 'B', result: 'ok', timestamp: 2500 },
      ]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)

      assert.equal(out.length, 4, 'one synthetic result spliced after the orphan tool_start')
      assert.equal(out[0].type, 'tool_start')
      assert.equal(out[0].toolUseId, 'A')
      assert.equal(out[1].type, 'tool_result')
      assert.equal(out[1].toolUseId, 'A')
      assert.equal(out[1].synthetic, true)
      assert.equal(out[1].interrupted, true)
      assert.equal(out[1].isError, true)
      assert.equal(out[1].reason, 'session_restored')
      // The matched B pair must remain untouched and in order.
      assert.equal(out[2].type, 'tool_start')
      assert.equal(out[2].toolUseId, 'B')
      assert.equal(out[3].type, 'tool_result')
      assert.equal(out[3].toolUseId, 'B')
      assert.notEqual(out[3].synthetic, true)
    })

    it('is a no-op when every tool_start already has a matching tool_result', () => {
      const input = [
        { type: 'tool_start', toolUseId: 'A', tool: 'Read', timestamp: 1000 },
        { type: 'tool_result', toolUseId: 'A', result: 'ok', timestamp: 1100 },
        { type: 'tool_start', toolUseId: 'B', tool: 'Bash', timestamp: 2000 },
        { type: 'tool_result', toolUseId: 'B', result: 'ok', timestamp: 2100 },
      ]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)
      assert.equal(out.length, input.length, 'no synthetic entries when all pairs are matched')
      for (let i = 0; i < input.length; i++) {
        assert.deepStrictEqual(out[i], input[i])
      }
    })

    it('flags synthetic results with synthetic + interrupted + isError', () => {
      const input = [{ type: 'tool_start', toolUseId: 'X', tool: 'AskUserQuestion', timestamp: 5000 }]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)
      assert.equal(out.length, 2)
      const synthetic = out[1]
      assert.equal(synthetic.type, 'tool_result')
      assert.equal(synthetic.toolUseId, 'X')
      assert.equal(synthetic.synthetic, true)
      assert.equal(synthetic.interrupted, true)
      assert.equal(synthetic.isError, true)
      assert.equal(synthetic.reason, 'session_restored')
      // #7376: the restore-time sweep is a distinct, outcome-unknown termination.
      assert.equal(synthetic.terminatedReason, 'daemon_restart')
      assert.equal(typeof synthetic.result, 'string')
      assert.ok(synthetic.result.length > 0)
    })

    it('keeps the synthetic timestamp strictly greater than the tool_start timestamp', () => {
      const input = [{ type: 'tool_start', toolUseId: 'X', tool: 'Read', timestamp: 1700000000000 }]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)
      assert.equal(out[1].timestamp, 1700000000001)
      assert.ok(out[1].timestamp > out[0].timestamp, 'timestamp monotonicity preserved')
    })

    it('does not mutate the input array', () => {
      const input = [
        { type: 'tool_start', toolUseId: 'A', tool: 'Bash', timestamp: 1000 },
      ]
      const originalLength = input.length
      const copy = JSON.parse(JSON.stringify(input))
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)
      // Belt-and-braces: assert array identity differs AND length/contents are
      // unchanged. The deep-equal alone would miss a regression where
      // someone refactors to `history.splice(...)` and the splice happens to
      // leave the test fixture's values identical by accident.
      assert.notStrictEqual(out, input, 'sweep must return a new array, not the input')
      assert.equal(input.length, originalLength, 'input length unchanged')
      assert.deepStrictEqual(input, copy, 'input array left intact for crash-safe re-restore')
    })

    it('handles empty / non-array input gracefully', () => {
      assert.deepStrictEqual(SessionMessageHistory.sweepUnresolvedToolStarts([]), [])
      assert.equal(SessionMessageHistory.sweepUnresolvedToolStarts(null), null)
      assert.equal(SessionMessageHistory.sweepUnresolvedToolStarts(undefined), undefined)
    })

    it('falls back to Date.now() when tool_start has no usable timestamp', () => {
      // A pre-shutdown bug or older state file could persist a tool_start
      // without a timestamp. The sweep must still produce a synthetic result;
      // base on Date.now() so order is at least "recent" rather than negative.
      const before = Date.now()
      const out = SessionMessageHistory.sweepUnresolvedToolStarts([
        { type: 'tool_start', toolUseId: 'A', tool: 'Read' },
      ])
      const after = Date.now()
      assert.equal(out.length, 2)
      assert.ok(out[1].timestamp >= before + 1)
      assert.ok(out[1].timestamp <= after + 1)
    })

    it('only emits one synthetic result per toolUseId even if duplicate tool_starts appear', () => {
      // Defence-in-depth: a malformed/concatenated history with two
      // tool_starts sharing a toolUseId would otherwise produce two
      // synthetics that both target the same activeTools entry.
      const input = [
        { type: 'tool_start', toolUseId: 'A', tool: 'Read', timestamp: 1000 },
        { type: 'tool_start', toolUseId: 'A', tool: 'Read', timestamp: 2000 },
      ]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)
      const synthetics = out.filter(e => e.type === 'tool_result' && e.synthetic === true)
      assert.equal(synthetics.length, 1)
    })
  })

  // #8336 — a question cut off by a restart must not replay as an ordinary one.
  describe('sweepUnresolvedToolStarts marks the question it cut off (#8336)', () => {
    it('stamps interrupted on the user_question of a swept AskUserQuestion, on a copy', () => {
      const question = { type: 'user_question', toolUseId: 'Q', questions: [{ question: 'Which shape?' }], timestamp: 1500 }
      const input = [
        { type: 'tool_start', toolUseId: 'Q', tool: 'AskUserQuestion', timestamp: 1000 },
        question,
      ]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)

      // The marked question stays in place AND is appended once more at the tail
      // (see the cursor test below for why).
      assert.deepEqual(out.map(e => e.type), ['tool_start', 'tool_result', 'user_question', 'user_question'])
      for (const i of [2, 3]) {
        assert.equal(out[i].interrupted, true)
        assert.equal(out[i].toolUseId, 'Q')
        assert.deepEqual(out[i].questions, question.questions)
        assert.notStrictEqual(out[i], question)
      }
      assert.notStrictEqual(out[2], out[3], 'the tail entry is its own object, so it gets its own _seq')
      assert.equal(question.interrupted, undefined, 'the caller\'s entry is copied, never mutated')
    })

    it('leaves an ANSWERED question alone (its tool_result exists)', () => {
      const input = [
        { type: 'tool_start', toolUseId: 'Q', tool: 'AskUserQuestion', timestamp: 1000 },
        { type: 'user_question', toolUseId: 'Q', questions: [{ question: 'Which shape?' }], timestamp: 1500 },
        { type: 'tool_result', toolUseId: 'Q', result: 'Round', timestamp: 1800 },
      ]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)
      assert.equal(out.length, 3)
      assert.equal(out[1].interrupted, undefined)
      assert.strictEqual(out[1], input[1], 'untouched entries pass through by reference')
    })

    it('does not mark a question whose own tool is not the one swept', () => {
      const input = [
        { type: 'tool_start', toolUseId: 'Bash1', tool: 'Bash', timestamp: 1000 },
        { type: 'user_question', toolUseId: 'Q', questions: [{ question: 'Which shape?' }], timestamp: 1500 },
        { type: 'tool_start', toolUseId: 'Q', tool: 'AskUserQuestion', timestamp: 1400 },
        { type: 'tool_result', toolUseId: 'Q', result: 'Round', timestamp: 1800 },
      ]
      const out = SessionMessageHistory.sweepUnresolvedToolStarts(input)
      assert.equal(out.find(e => e.type === 'user_question').interrupted, undefined)
    })

    // The sequence the daemon really sends: the client connected earlier and
    // holds the question LIVE, its cursor is the end of the first replay, then
    // the daemon restarts. The cursor is honoured (delta replay), so the replay
    // re-delivers the tool_start, the synthetic result and the question.
    it('replays the cut-off question over the wire with interrupted: true after a restart', () => {
      const sid = 's1'
      const before = new SessionMessageHistory({ maxHistory: 50 })
      before.recordHistory(sid, 'message', { type: 'message', content: 'hi', timestamp: 1 })
      before.recordHistory(sid, 'result', { cost: 0, duration: 1, usage: null })
      const cursor = before.getLatestSeq(sid)
      before.recordHistory(sid, 'tool_start', { messageId: 'm1', toolUseId: 'Q', tool: 'AskUserQuestion', input: null })
      before.recordHistory(sid, 'user_question', { toolUseId: 'Q', questions: [{ question: 'Which shape?', options: [{ label: 'Round' }] }] })

      // Persist and restore exactly as the state file does (session-manager.js).
      const persisted = JSON.parse(JSON.stringify(before.getHistory(sid).map(e => before.truncateEntry(e))))
      const after = new SessionMessageHistory({ maxHistory: 50 })
      after.setHistory(sid, SessionMessageHistory.sweepUnresolvedToolStarts(persisted))

      const restored = after.getHistory(sid)
      const plan = resolveReplayPlan(
        { getLatestHistorySeq: (id) => after.getLatestSeq(id), getOldestHistorySeq: (id) => after.getOldestSeq(id) },
        restored, sid, cursor, after.getLatestSeq(sid),
      )
      assert.equal(plan.fullHistory, false, 'the restart does not invalidate the cursor, so this is a delta replay')

      const frames = []
      for (const entry of restored.slice(plan.startOffset)) {
        sendHistoryEntry((_ws, payload) => frames.push(payload), null, sid, entry, null)
      }
      assert.deepEqual(frames.map(f => f.type), ['tool_start', 'tool_result', 'user_question', 'user_question'])
      const q = frames[2]
      assert.equal(q.interrupted, true)
      assert.equal(q.toolUseId, 'Q')
      assert.equal(typeof q.historySeq, 'number')
      assert.equal(frames[1].interrupted, true, 'the tool row already said so')
    })

    // Codex round 1 on #8360: marking the question in place is not enough on
    // its own. The restore renumbers history from 1 and the sweep inserts a
    // synthetic result BEFORE later entries, so a client whose cursor is already
    // past the question's new position is sent only what lies beyond it.
    describe('a delta cursor that is already past the question', () => {
      const sid = 's1'
      function restoreWithCursor(cursorChoice) {
        const before = new SessionMessageHistory({ maxHistory: 50 })
        before.recordHistory(sid, 'tool_start', { messageId: 'm1', toolUseId: 'Q', tool: 'AskUserQuestion', input: null })
        before.recordHistory(sid, 'user_question', { toolUseId: 'Q', questions: [{ question: 'Which shape?', options: [{ label: 'Round' }] }] })
        before.recordHistory(sid, 'tool_start', { messageId: 'm2', toolUseId: 'B', tool: 'Bash', input: null })
        before.recordHistory(sid, 'tool_result', { toolUseId: 'B', result: 'ok' })
        const cursor = cursorChoice(before)
        const persisted = JSON.parse(JSON.stringify(before.getHistory(sid).map(e => before.truncateEntry(e))))
        const after = new SessionMessageHistory({ maxHistory: 50 })
        after.setHistory(sid, SessionMessageHistory.sweepUnresolvedToolStarts(persisted))
        const restored = after.getHistory(sid)
        const plan = resolveReplayPlan(
          { getLatestHistorySeq: (id) => after.getLatestSeq(id), getOldestHistorySeq: (id) => after.getOldestSeq(id) },
          restored, sid, cursor, after.getLatestSeq(sid),
        )
        const frames = []
        for (const entry of restored.slice(plan.startOffset)) {
          sendHistoryEntry((_ws, payload) => frames.push(payload), null, sid, entry, null)
        }
        return { plan, frames, cursor }
      }

      it('still hears that the question was cut off (cursor at the end of the first run)', () => {
        const { plan, frames, cursor } = restoreWithCursor((h) => h.getLatestSeq(sid))
        assert.equal(cursor, 4)
        assert.equal(plan.fullHistory, false, 'the cursor is honoured, so this is a delta replay')
        const questions = frames.filter(f => f.type === 'user_question')
        assert.equal(questions.length, 1, 'the question is re-delivered even though its own position is behind the cursor')
        assert.equal(questions[0].interrupted, true)
        assert.equal(questions[0].toolUseId, 'Q')
        assert.ok(questions[0].historySeq > cursor, 'delivered past the cursor')
      })

      it('still hears it when the cursor sits between the question and the end', () => {
        const { plan, frames } = restoreWithCursor(() => 2)
        assert.equal(plan.fullHistory, false)
        assert.equal(frames.filter(f => f.type === 'user_question' && f.interrupted === true).length >= 1, true)
      })

      it('a cursor BEFORE the question gets the in-place entry and the tail copy, both marked', () => {
        const { frames } = restoreWithCursor(() => 0)
        const questions = frames.filter(f => f.type === 'user_question')
        assert.equal(questions.length, 2)
        assert.deepEqual(questions.map(q => q.interrupted), [true, true])
        assert.deepEqual(questions[0].questions, questions[1].questions, 'the client collapses them on identity')
      })

      it('a second restart does not stack more copies', () => {
        const first = new SessionMessageHistory({ maxHistory: 50 })
        first.recordHistory(sid, 'tool_start', { messageId: 'm1', toolUseId: 'Q', tool: 'AskUserQuestion', input: null })
        first.recordHistory(sid, 'user_question', { toolUseId: 'Q', questions: [{ question: 'Which shape?' }] })
        const once = SessionMessageHistory.sweepUnresolvedToolStarts(first.getHistory(sid).map(e => first.truncateEntry(e)))
        const twice = SessionMessageHistory.sweepUnresolvedToolStarts(once)
        assert.equal(twice.length, once.length)
      })
    })

    it('a pending question replayed without a restart carries no interrupted flag', () => {
      const sid = 's1'
      const h = new SessionMessageHistory({ maxHistory: 50 })
      h.recordHistory(sid, 'tool_start', { messageId: 'm1', toolUseId: 'Q', tool: 'AskUserQuestion', input: null })
      h.recordHistory(sid, 'user_question', { toolUseId: 'Q', questions: [{ question: 'Which shape?' }] })
      const frames = []
      for (const entry of h.getHistory(sid)) {
        sendHistoryEntry((_ws, payload) => frames.push(payload), null, sid, entry, null)
      }
      assert.equal(frames.find(f => f.type === 'user_question').interrupted, undefined)
    })
  })

  // #5555.3 — monotonic per-session history seq used by lastSeq delta replay.
  describe('history seq (#5555.3)', () => {
    it('stamps a strictly increasing 1-based _seq on each pushed entry', () => {
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'a', timestamp: 1 })
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'b', timestamp: 2 })
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'c', timestamp: 3 })
      const seqs = history.getHistory('s1').map(e => e._seq)
      assert.deepStrictEqual(seqs, [1, 2, 3])
    })

    it('keeps seq climbing past a ring-buffer front-trim (gap detection input)', () => {
      const h = new SessionMessageHistory({ maxMessages: 3 })
      for (let i = 0; i < 5; i++) {
        h.recordHistory('s1', 'message', { type: 'user_input', content: `m${i}`, timestamp: i })
      }
      // Buffer holds the last 3 entries; their seqs are 3,4,5 (1 and 2 trimmed).
      assert.deepStrictEqual(h.getHistory('s1').map(e => e._seq), [3, 4, 5])
      assert.equal(h.getOldestSeq('s1'), 3)
      assert.equal(h.getLatestSeq('s1'), 5)
    })

    it('seq is per-session (counters do not bleed across sessions)', () => {
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'a', timestamp: 1 })
      history.recordHistory('s2', 'message', { type: 'user_input', content: 'x', timestamp: 1 })
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'b', timestamp: 2 })
      assert.deepStrictEqual(history.getHistory('s1').map(e => e._seq), [1, 2])
      assert.deepStrictEqual(history.getHistory('s2').map(e => e._seq), [1])
    })

    it('getOldestSeq/getLatestSeq on an empty session', () => {
      assert.equal(history.getOldestSeq('nope'), null)
      assert.equal(history.getLatestSeq('nope'), 0)
    })

    it('setHistory re-stamps restored entries 1..N and advances the counter', () => {
      history.setHistory('s1', [
        { type: 'message', content: 'a' },
        { type: 'message', content: 'b' },
      ])
      assert.deepStrictEqual(history.getHistory('s1').map(e => e._seq), [1, 2])
      // Next recorded entry continues the sequence.
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'c', timestamp: 1 })
      assert.equal(history.getHistory('s1')[2]._seq, 3)
    })

    // #8336 -- sequence continuity across a restart.
    it('setHistory continues numbering from firstSeq and leaves the counter past the end', () => {
      history.setHistory('s1', [{ type: 'message', content: 'a' }, { type: 'message', content: 'b' }], { firstSeq: 7 })
      assert.deepStrictEqual(history.getHistory('s1').map(e => e._seq), [7, 8])
      assert.equal(history.getLastIssuedSeq('s1'), 8)
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'c', timestamp: 1 })
      assert.equal(history.getLatestSeq('s1'), 9)
    })

    it('setHistory ignores a firstSeq that is not a positive integer', () => {
      for (const firstSeq of [0, -3, 1.5, NaN, '9', null, Infinity]) {
        history.setHistory('s1', [{ type: 'message', content: 'a' }], { firstSeq })
        assert.deepStrictEqual(history.getHistory('s1').map(e => e._seq), [1], `firstSeq ${String(firstSeq)}`)
      }
    })

    it('getLastIssuedSeq is 0 for an unknown session and survives a whole-buffer trim', () => {
      assert.equal(history.getLastIssuedSeq('nope'), 0)
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'a', timestamp: 1 })
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'b', timestamp: 2 })
      assert.equal(history.getLastIssuedSeq('s1'), 2)
    })

    it('setHistory trims to the cap, oldest first, keeps numbering, and flags truncation', () => {
      const h = new SessionMessageHistory({ maxMessages: 3 })
      const entries = [1, 2, 3, 4, 5].map(i => ({ type: 'message', content: `m${i}` }))
      h.setHistory('s1', entries, { firstSeq: 10 })
      assert.deepStrictEqual(h.getHistory('s1').map(e => e.content), ['m3', 'm4', 'm5'])
      assert.deepStrictEqual(h.getHistory('s1').map(e => e._seq), [12, 13, 14])
      assert.equal(h.getLastIssuedSeq('s1'), 14)
      assert.equal(h.isHistoryTruncated('s1'), true)
      h.setHistory('s2', entries.slice(0, 2).map(e => ({ ...e })))
      assert.equal(h.isHistoryTruncated('s2'), false, 'within the cap: not truncated')
    })

    it('truncateEntry strips _seq so it never reaches the persisted state file', () => {
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'a', timestamp: 1 })
      const entry = history.getHistory('s1')[0]
      assert.equal(entry._seq, 1)
      const serialized = history.truncateEntry(entry)
      assert.equal(serialized._seq, undefined)
      // original entry retains its seq (truncateEntry clones)
      assert.equal(entry._seq, 1)
    })

    it('cleanupSession resets the seq counter for that session', () => {
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'a', timestamp: 1 })
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'b', timestamp: 2 })
      history.cleanupSession('s1')
      history.recordHistory('s1', 'message', { type: 'user_input', content: 'c', timestamp: 3 })
      assert.equal(history.getHistory('s1')[0]._seq, 1)
    })
  })
  // #8259 — recordInterruptedTurn closes a turn the daemon went down under.
  describe('recordInterruptedTurn (#8259)', () => {
    it('appends an interrupted result that replays as a literal result frame', () => {
      const h = new SessionMessageHistory({ maxHistory: 50 })
      h.setHistory('s1', [{ type: 'message', messageType: 'user_input', content: 'q', timestamp: 100 }])
      const entry = h.recordInterruptedTurn('s1', 5000)
      assert.equal(entry.turnOutcome, 'interrupted')
      const frames = []
      for (const e of h.getHistory('s1')) sendHistoryEntry((_ws, p) => frames.push(p), null, 's1', e, null)
      const result = frames.find((f) => f.type === 'result')
      assert.equal(result.turnOutcome, 'interrupted')
      assert.equal(result.timestamp, 5000)
    })

    it('clamps the timestamp to one past the newest entry (clock behind the persisted history)', () => {
      const h = new SessionMessageHistory({ maxHistory: 50 })
      h.setHistory('s1', [{ type: 'message', messageType: 'user_input', content: 'q', timestamp: 9000 }])
      assert.equal(h.recordInterruptedTurn('s1', 10).timestamp, 9001)
    })

    it('numbers the marker past any cursor the previous process could have issued (crash window)', () => {
      const h = new SessionMessageHistory({ maxHistory: 50 })
      // the state file said historyLastSeq 20, but a client had already applied seq 25
      h.setHistory('s1', [{ type: 'message', messageType: 'user_input', content: 'q', timestamp: 1 }], { firstSeq: 20 })
      h.recordInterruptedTurn('s1', 5000)
      const history = h.getHistory('s1')
      const plan = resolveReplayPlan(
        { getLatestHistorySeq: (id) => h.getLatestSeq(id), getOldestHistorySeq: (id) => h.getOldestSeq(id) },
        history, 's1', 25, h.getLatestSeq('s1'),
      )
      assert.equal(plan.fullHistory, false, 'the cursor is still honoured')
      const sent = history.slice(plan.startOffset)
      assert.deepEqual(sent.map((e) => e.turnOutcome), ['interrupted'], 'the client at seq 25 still receives the marker')
    })
  })
})
