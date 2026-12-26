/**
 * #9924 R3 (PR #9931 review) — an entry too large to replay is sent REDUCED, and
 * the reduced frame is still valid for its type.
 *
 * The first version replaced such an entry with a placeholder that kept only
 * scalar fields, which dropped the array a `user_question` frame requires
 * (`questions`): the client's question handler rejected the frame, the question
 * card disappeared, and the cursor moved past it. Every entry type the history
 * recorder writes (session-message-history.js: `message` in each of its kinds,
 * `tool_start`, `tool_result`, `result`, `permission_outcome`, `user_question`),
 * the JSONL rows Sync Full History and the transcript viewer replay
 * (`user_input` / `response` / `tool_use`), the wrapped tool-input backfill
 * frame and a type this build does not know are each reduced here, then put on
 * the wire by the REAL emitter and parsed with the protocol's own schema for the
 * frame type. Synthetic fixtures only.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ServerMessageSchema,
  ServerToolStartSchema,
  ServerToolResultSchema,
  ServerResultSchema,
  ServerPermissionOutcomeSchema,
  ServerUserQuestionSchema,
} from '@chroxy/protocol'
import {
  oversizedReplayPlaceholder, sendHistoryEntry, replayHistory, REPLAY_MAX_ENTRY_WIRE_BYTES,
  CAPABILITY_HISTORY_ERROR_REPLAY, CAPABILITY_HISTORY_THINKING_REPLAY, CAPABILITY_HISTORY_QUESTION_SUPERSEDED, CAPABILITY_HISTORY_TOOL_INPUT_BACKFILL,
} from '../src/ws-history.js'
import { estimateFrameBytes } from '../src/replay-lane.js'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { createMockSessionManager, nsCtx } from './test-helpers.js'

const HUGE = 'Z'.repeat(700 * 1024)
const ALL_CAPS = new Set([
  CAPABILITY_HISTORY_ERROR_REPLAY, CAPABILITY_HISTORY_THINKING_REPLAY, CAPABILITY_HISTORY_QUESTION_SUPERSEDED, 'permission_outcome_stopped_v1',
])
const capableClient = { id: 'c', clientCapabilities: ALL_CAPS }

/** What the REAL emitter puts on the wire for `entry`. */
function wireFrames(entry) {
  const frames = []
  sendHistoryEntry((_ws, m) => frames.push(m), {}, 'sess-1', entry, capableClient)
  return frames
}

// The same check the clients' question handler applies (store-core
// handlers/user-question.ts `handleUserQuestion`): a non-empty `questions` array
// whose first item carries its `question` text.
function clientAcceptsQuestion(frame) {
  return Array.isArray(frame.questions) && frame.questions.length > 0
    && typeof frame.questions[0] === 'object' && typeof frame.questions[0].question === 'string'
}

// Every stored entry type, each made oversized in the field that grows in practice.
const CASES = [
  {
    name: 'message: response (with splits)',
    schema: ServerMessageSchema,
    entry: { type: 'message', messageType: 'response', content: HUGE, messageId: 'm-1', splits: [{ at: 10, toolUseId: 't-1' }], _seq: 11, timestamp: 1 },
    check: (f) => { assert.match(f.content, /^\[Not replayed/); assert.equal(f.splits, undefined, 'splits pointed into the old text') },
  },
  {
    name: 'message: response, reasoning',
    schema: ServerMessageSchema,
    entry: { type: 'message', messageType: 'response', kind: 'thinking', content: HUGE, messageId: 'm-2', thinkingDurationMs: 1200, _seq: 12, timestamp: 1 },
    check: (f) => { assert.equal(f.kind, 'thinking'); assert.equal(f.thinkingDurationMs, 1200) },
  },
  {
    name: 'message: user_input',
    schema: ServerMessageSchema,
    entry: { type: 'message', messageType: 'user_input', content: HUGE, messageId: 'u-1', _seq: 13, timestamp: 1 },
    check: (f) => { assert.equal(f.messageId, 'u-1'); assert.match(f.content, /^\[Not replayed/) },
  },
  {
    name: 'message: error with captured output',
    schema: ServerMessageSchema,
    entry: { type: 'message', messageType: 'error', code: 'post_create_command_failed', content: HUGE, stdout: 'o'.repeat(8000), stderr: 'e'.repeat(8000), _seq: 14, timestamp: 1 },
    check: (f) => { assert.equal(f.code, 'post_create_command_failed'); assert.ok(f.stdout.length <= 8192) },
  },
  {
    name: 'message: system compact boundary',
    schema: ServerMessageSchema,
    entry: { type: 'message', messageType: 'system', subtype: 'compact_boundary', content: HUGE, compactMetadata: { trigger: 'auto', preTokens: 10, postTokens: 4, durationMs: 900 }, _seq: 15, timestamp: 1 },
    check: (f) => { assert.equal(f.subtype, 'compact_boundary'); assert.deepEqual(f.compactMetadata, { trigger: 'auto', preTokens: 10, postTokens: 4, durationMs: 900 }) },
  },
  {
    name: 'tool_start',
    schema: ServerToolStartSchema,
    entry: { type: 'tool_start', messageId: 'toolu_1', toolUseId: 'toolu_1', tool: 'Write', input: { file_path: '/tmp/a', content: HUGE }, serverName: 'fs', _seq: 16, timestamp: 1 },
    check: (f) => { assert.equal(f.tool, 'Write'); assert.equal(f.input.file_path, '/tmp/a'); assert.ok(f.input.content.length < 10_000) },
  },
  {
    name: 'tool_result',
    schema: ServerToolResultSchema,
    entry: { type: 'tool_result', toolUseId: 'toolu_1', result: HUGE, truncated: false, isError: true, terminatedReason: 'stopped', _seq: 17, timestamp: 1 },
    check: (f) => { assert.match(f.result, /^\[Not replayed/); assert.equal(f.truncated, true); assert.equal(f.isError, true); assert.equal(f.terminatedReason, 'stopped') },
  },
  {
    name: 'result',
    schema: ServerResultSchema,
    entry: { type: 'result', cost: 0.5, duration: 1000, usage: { input_tokens: 1, note: HUGE }, turnOutcome: 'truncated', _seq: 18, timestamp: 1 },
    check: (f) => { assert.equal(f.turnOutcome, 'truncated'); assert.equal(f.usage.input_tokens, 1); assert.equal(f.replayed, true) },
  },
  {
    name: 'permission_outcome',
    schema: ServerPermissionOutcomeSchema,
    entry: { type: 'permission_outcome', requestId: 'req-1', tool: 'Bash', description: 'run it', outcome: 'allowed', decision: 'allowSession', input: { command: HUGE }, toolUseId: 'toolu_2', _seq: 19, timestamp: 1 },
    check: (f) => { assert.equal(f.requestId, 'req-1'); assert.equal(f.outcome, 'allowed'); assert.equal(f.decision, 'allowSession'); assert.equal(typeof f.input.command, 'string') },
  },
  {
    name: 'user_question',
    schema: ServerUserQuestionSchema,
    entry: {
      type: 'user_question',
      toolUseId: 'ask-1',
      questions: [{ question: `Pick one: ${HUGE}`, header: 'Pick', multiSelect: false, options: [{ label: 'A', description: HUGE }, { label: 'B', description: 'b' }] }],
      _seq: 20,
      timestamp: 1,
    },
    check: (f) => {
      assert.ok(clientAcceptsQuestion(f), 'the question handler still accepts it')
      assert.equal(f.questions[0].options.length, 2, 'every option kept')
      assert.equal(f.questions[0].options[0].label, 'A')
      assert.ok(f.questions[0].question.startsWith('Pick one: '))
    },
  },
]

describe('#9924 R3 — every replayable entry type, reduced, is valid for its type', () => {
  for (const { name, schema, entry, check } of CASES) {
    it(name, () => {
      const bytes = estimateFrameBytes(entry)
      assert.ok(bytes > REPLAY_MAX_ENTRY_WIRE_BYTES, 'the fixture is oversized')
      const reduced = oversizedReplayPlaceholder(entry, bytes, 'sess-1')
      assert.ok(estimateFrameBytes(reduced) <= REPLAY_MAX_ENTRY_WIRE_BYTES, 'the reduction fits under the limit')
      assert.notEqual(reduced, entry)
      assert.ok(entry.content === undefined || entry.content === HUGE || entry.content.length > 0, 'the stored entry is untouched')
      const [frame] = wireFrames(reduced)
      assert.equal(frame.type, entry.type)
      assert.equal(frame.historySeq, entry._seq, 'the seq survives, so the cursor still moves past it')
      const parsed = schema.safeParse(frame)
      assert.ok(parsed.success, `schema rejects the reduced ${name}: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`)
      check(frame)
    })
  }

  it('a type this build does not know keeps its structure, strings cut', () => {
    const entry = { type: 'future_kind', items: [{ text: HUGE }, { text: 'ok' }], flag: true, _seq: 30 }
    const reduced = oversizedReplayPlaceholder(entry, estimateFrameBytes(entry))
    assert.equal(reduced.type, 'future_kind')
    assert.equal(reduced.items.length, 2)
    assert.equal(reduced.items[1].text, 'ok')
    assert.ok(reduced.items[0].text.length < 10_000)
    assert.equal(reduced.flag, true)
  })

  it('a question that is still too big after every reduction is sent whole-structured, never dropped or replaced', () => {
    // Thousands of options: shortening each string cannot bring it under the limit.
    const options = Array.from({ length: 12_000 }, (_, i) => ({ label: `option ${i}`, description: 'd'.repeat(60) }))
    const entry = { type: 'user_question', toolUseId: 'ask-2', questions: [{ question: 'Which?', options }], _seq: 31, timestamp: 1 }
    const reduced = oversizedReplayPlaceholder(entry, estimateFrameBytes(entry))
    assert.equal(reduced.questions[0].options.length, 12_000)
    assert.ok(clientAcceptsQuestion(wireFrames(reduced)[0]))
  })

  it('an oversized tool-input backfill frame (R8: sized as the frame it is, not its wrapper) is skipped, the replay goes on', () => {
    const history = [
      { type: 'tool_start', messageId: 'toolu_b', toolUseId: 'toolu_b', tool: 'Write', input: null, _seq: 41, timestamp: 1 },
      { type: 'message', messageType: 'response', content: 'after', messageId: 'm-42', _seq: 42, timestamp: 2 },
    ]
    const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'W', cwd: '/tmp/fixture' }])
    manager.getSession('sess-1').session.getOutgoingQueueSnapshot = () => ({ queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [] })
    manager.getHistory = () => history
    manager.getLatestHistorySeq = () => 42
    manager.getOldestHistorySeq = () => 41
    manager.isHistoryTruncated = () => false
    manager.getToolInputBackfills = () => [{ messageId: 'toolu_b', toolUseId: 'toolu_b', input: { content: HUGE } }]
    const frames = []
    const ws = { readyState: 1, bufferedAmount: 0 }
    const client = { id: 'c', activeSessionId: 'sess-1', historyCursors: { 'sess-1': 40 }, clientCapabilities: new Set([CAPABILITY_HISTORY_TOOL_INPUT_BACKFILL]) }
    replayHistory({ sessionManager: manager, clients: new Map([[ws, client]]), send: (_w, m) => frames.push(m), permissions: { resendPendingPermissions() {} } }, ws, 'sess-1')
    assert.equal(frames.find((f) => f.type === 'history_replay_start').fullHistory, false, 'a delta, which is when backfills ride')
    assert.equal(frames.filter((f) => f.type === 'tool_input_backfill').length, 0, 'the oversized backfill is not sent')
    assert.deepEqual(frames.filter((f) => typeof f.historySeq === 'number').map((f) => f.historySeq), [41, 42], 'the entries still are')
    assert.ok(frames.some((f) => f.type === 'history_replay_end' && f.latestSeq === 42 && !f.incomplete))
  })
})

describe('#9924 R3 — Sync Full History and the transcript viewer replay reduced JSONL rows as valid message frames', () => {
  function build(entries) {
    const sends = []
    const { manager } = createMockSessionManager([{ id: 'sess-1', name: 'Work', cwd: '/repo' }])
    manager.getFullHistoryAsync = async () => ({ entries, source: 'jsonl', truncated: false })
    const ctx = nsCtx({
      send: (_t, msg) => sends.push(msg),
      sessionManager: manager,
      reseedActiveAgents() {},
      resendPendingQuestions() {},
      resendPendingPermissions() {},
      sendOutgoingQueueSnapshot() {},
    })
    return { ctx, sends }
  }

  for (const type of ['user_input', 'response', 'tool_use']) {
    it(`JSONL ${type}`, async () => {
      const { ctx, sends } = build([{ type, content: HUGE, tool: type === 'tool_use' ? 'Read' : undefined, timestamp: 5 }])
      await conversationHandlers.request_full_history({ readyState: 1, bufferedAmount: 0 }, { id: 'c1', activeSessionId: 'sess-1' }, { type: 'request_full_history' }, ctx)
      const frame = sends.find((m) => m.type === 'message')
      assert.ok(frame, 'the row is replayed')
      assert.equal(frame.messageType, type)
      assert.match(frame.content, /^\[Not replayed/)
      const parsed = ServerMessageSchema.safeParse(frame)
      assert.ok(parsed.success, JSON.stringify(parsed.error?.issues))
      assert.ok(sends.some((m) => m.type === 'history_replay_end'))
    })
  }
})
