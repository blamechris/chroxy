/**
 * Unit tests for agent-control/events.js — the bounded, per-session event
 * retention + normalization layer.
 */
import { describe, it } from 'node:test'
import { recordTimerArms } from '../test-helpers.js'
import assert from 'node:assert/strict'
import {
  SessionEventLog,
  StreamAccumulator,
  classifyBroadcast,
  MAX_EVENT_BYTES,
  MAX_STREAM_CHARS,
  MAX_ACTIVE_STREAMS,
  MAX_RETENTION,
  MAX_GET_LIMIT,
  MAX_FIELD_CHARS,
} from '../../src/agent-control/events.js'

describe('StreamAccumulator', () => {
  it('caps the number of open streams and evicts the oldest one', () => {
    const a = new StreamAccumulator()
    for (let i = 0; i <= MAX_ACTIVE_STREAMS; i++) a.onStart('s', { messageId: String(i) })
    assert.equal(a._streams.size, MAX_ACTIVE_STREAMS)
    assert.equal(a.onEnd({ sessionId: 's', messageId: '0' }), null)
    assert.ok(a.onEnd({ sessionId: 's', messageId: String(MAX_ACTIVE_STREAMS) }))
  })
  it('bounds accumulated text while a stream is still open (before stream_end)', () => {
    const a = new StreamAccumulator()
    a.onStart('s', { messageId: 'm' })
    for (let i = 0; i < 100; i++) a.onDelta({ sessionId: 's', messageId: 'm', delta: 'x'.repeat(20_000) })
    const result = a.onEnd({ sessionId: 's', messageId: 'm' })
    assert.ok(result.text.length <= MAX_STREAM_CHARS, 'stream accumulation must remain bounded before end')
    assert.equal(result.truncated, true)
  })

  it('keeps sibling sessions with the same messageId separate (no cross-session text mixing)', () => {
    const a = new StreamAccumulator()
    a.onStart('a', { sessionId: 'a', messageId: 'shared' })
    a.onStart('b', { sessionId: 'b', messageId: 'shared' })
    a.onDelta({ sessionId: 'a', messageId: 'shared', delta: 'alpha' })
    a.onDelta({ sessionId: 'b', messageId: 'shared', delta: 'beta' })
    const resultA = a.onEnd({ sessionId: 'a', messageId: 'shared' })
    assert.equal(resultA.sessionId, 'a')
    assert.equal(resultA.text, 'alpha')
    const resultB = a.onEnd({ sessionId: 'b', messageId: 'shared' })
    assert.equal(resultB.sessionId, 'b')
    assert.equal(resultB.text, 'beta')
  })

  it('onEnd for an unknown stream returns null rather than throwing', () => {
    const a = new StreamAccumulator()
    assert.equal(a.onEnd({ sessionId: 's', messageId: 'never-started' }), null)
  })
})

describe('event structural bounds', () => {
  it('caps retained events and each read independently', () => {
    const log = new SessionEventLog({ retention: MAX_RETENTION + 100 })
    for (let i = 0; i < MAX_RETENTION + 100; i++) log.push('s', 'agent_busy', {})
    assert.equal(log._bySession.get('s').buf.length, MAX_RETENTION)
    const result = log.read('s', { limit: MAX_GET_LIMIT + 100 })
    assert.equal(result.events.length, MAX_GET_LIMIT)
    assert.equal(result.truncated, true)
  })

  it('caps field length, arrays, object width, and recursion before retention', () => {
    const a = new StreamAccumulator()
    const wide = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [String(i), 'safe']))
    let deep = { tail: 'unbounded subtree' }
    for (let i = 0; i < 10; i++) deep = { nested: deep }
    const [event] = classifyBroadcast({ type: 'message', sessionId: 's', content: 'x'.repeat(10000), array: Array(300).fill('safe'), wide, deep }, a)
    assert.ok(event.data.content.length < MAX_FIELD_CHARS + 100)
    assert.equal(event.data.array.length, 200)
    assert.equal(Object.keys(event.data.wide).length, 201)
    assert.ok(!JSON.stringify(event.data.deep).includes('unbounded subtree'))
    assert.ok(JSON.stringify(event.data.deep).includes('max depth exceeded'))
  })
})

describe('SessionEventLog waiter cleanup', () => {
  it('timed-out polls remove their own waiter callbacks (no leak across repeated polls)', async () => {
    const log = new SessionEventLog()
    for (let i = 0; i < 5; i++) await log.waitAndRead('s', { waitMs: 1 })
    assert.equal(log._waiters.get('s')?.size || 0, 0)
  })

  it('a push wakes a waiting poll immediately rather than waiting out its timer', async (t) => {
    const log = new SessionEventLog()
    // #7041: not an elapsed-time bound. The poll arms its 5s wait timer; woken by
    // the push it must return with that timer still unfired.
    const arms = recordTimerArms(t)
    const pending = log.waitAndRead('s', { waitMs: 5000 })
    log.push('s', 'agent_busy', {})
    const result = await pending
    const wait = arms.filter((a) => a.ms === 5000)
    assert.equal(wait.length, 1, 'the poll armed its 5s wait timer')
    assert.equal(wait[0].fired, false, 'push must wake the waiter before the 5s timer fires')
    assert.equal(result.events.length, 1)
  })
})

describe('SessionEventLog cursor gap taxonomy', () => {
  it('a cursor minted by a DIFFERENT process/instance reports connection_reset, not a false "caught up"', () => {
    const a = new SessionEventLog()
    a.reset()
    a.push('s', 'agent_busy', {})
    const { cursor } = a.read('s')

    const b = new SessionEventLog()
    b.reset()
    b.push('s', 'agent_idle', {})
    const result = b.read('s', { cursor })
    assert.equal(result.gap, true)
    assert.equal(result.gapReason, 'connection_reset')
  })

  it('a cursor minted for a DIFFERENT session reports wrong_session', () => {
    const log = new SessionEventLog()
    log.reset()
    log.push('session-a', 'agent_busy', {})
    const { cursor } = log.read('session-a')
    log.push('session-b', 'agent_idle', {})
    const result = log.read('session-b', { cursor })
    assert.equal(result.gap, true)
    assert.equal(result.gapReason, 'wrong_session')
  })

  it('a cursor naming a seq beyond anything ever recorded reports future_cursor, not a silent empty read', () => {
    const log = new SessionEventLog()
    log.reset()
    log.push('s', 'agent_busy', {})
    const { cursor: realCursor } = log.read('s')
    // Tamper with the encoded seq to point beyond the real head.
    const decoded = JSON.parse(Buffer.from(realCursor, 'base64url').toString('utf8'))
    const tamperedCursor = Buffer.from(JSON.stringify({ ...decoded, q: decoded.q + 1000 }), 'utf8').toString('base64url')
    const result = log.read('s', { cursor: tamperedCursor })
    assert.equal(result.gap, true)
    assert.equal(result.gapReason, 'future_cursor')
  })

  it('a cursor naming a point already evicted from the retained window reports retention_exceeded', () => {
    const log = new SessionEventLog({ retention: 3 })
    log.reset()
    log.push('s', 'agent_busy', {}) // seq 1 — will be evicted
    const { cursor: staleCursor } = log.read('s', { limit: 1 }) // cursor = seq 1
    for (let i = 0; i < 5; i++) log.push('s', 'agent_busy', {}) // evicts seq 1
    const result = log.read('s', { cursor: staleCursor })
    assert.equal(result.gap, true)
    assert.equal(result.gapReason, 'retention_exceeded')
  })

  it('a malformed cursor string reports invalid_cursor', () => {
    const log = new SessionEventLog()
    log.push('s', 'agent_busy', {})
    const result = log.read('s', { cursor: 'not-a-real-cursor' })
    assert.equal(result.gap, true)
    assert.equal(result.gapReason, 'invalid_cursor')
  })

  it('a valid, current cursor does NOT report a gap (negative case for every gap path above)', () => {
    const log = new SessionEventLog()
    log.reset()
    log.push('s', 'agent_busy', {})
    const { cursor } = log.read('s')
    log.push('s', 'agent_idle', {})
    const result = log.read('s', { cursor })
    assert.equal(result.gap, false)
    assert.equal(result.gapReason, null)
    assert.equal(result.events.length, 1)
    assert.equal(result.events[0].type, 'agent_idle')
  })

  it('no cursor at all (first read) is NOT a gap — starts from the oldest retained event', () => {
    const log = new SessionEventLog()
    log.push('s', 'agent_busy', {})
    log.push('s', 'agent_idle', {})
    const result = log.read('s')
    assert.equal(result.gap, false)
    assert.equal(result.events.length, 2)
  })
})

describe('SessionEventLog total event byte budget', () => {
  it('is measured in UTF-8 bytes, not UTF-16 code units (multi-byte-safe)', () => {
    const log = new SessionEventLog()
    log.push('s', 'message', { content: '\u{1F600}'.repeat(1900), other: '\u{1F600}'.repeat(1900) })
    const event = log.read('s').events[0]
    assert.ok(Buffer.byteLength(JSON.stringify(event.data), 'utf8') <= MAX_EVENT_BYTES, 'Unicode payload must obey the advertised byte cap')
  })

  it('preserves a reviewable prefix of large assistant output rather than collapsing to empty metadata', () => {
    const a = new StreamAccumulator()
    classifyBroadcast({ type: 'stream_start', sessionId: 's', messageId: 'm' }, a)
    classifyBroadcast({ type: 'stream_delta', sessionId: 's', messageId: 'm', delta: 'reviewable output '.repeat(6000) }, a)
    const [event] = classifyBroadcast({ type: 'stream_end', sessionId: 's', messageId: 'm' }, a)
    const log = new SessionEventLog()
    log.push(event.sessionId, event.type, event.data)
    const retained = log.read('s').events[0]
    assert.ok((retained.data.text || '').startsWith('reviewable output'), 'bounded output should preserve a useful prefix')
    assert.equal(retained.data.truncated, true)
  })

  for (const [label, fields, expectedKind] of [
    ['recorded reasoning', { messageType: 'response', messageId: 'opaque-1', kind: 'thinking' }, 'thinking'],
    ['legacy numbered reasoning', { messageType: 'response', messageId: 'turn-thinking-0' }, 'thinking'],
    ['legacy unnumbered reasoning', { messageType: 'response', messageId: 'turn-thinking' }, 'thinking'],
    ['thinking message', { messageType: 'thinking', messageId: 'opaque-2' }, undefined],
    ['reasoning message', { messageType: 'reasoning', messageId: 'opaque-3' }, undefined],
    ['ordinary reply', { messageType: 'response', messageId: 'reply-1' }, undefined],
  ]) {
    it(`preserves ${label} labels through classification, oversized retention, and read`, () => {
      const content = '思'.repeat(4000)
      const [event] = classifyBroadcast({
        type: 'message', sessionId: 's', content, replay: true, ...fields,
      }, new StreamAccumulator(), { includeThinking: true })
      assert.ok(Buffer.byteLength(JSON.stringify(event.data), 'utf8') > MAX_EVENT_BYTES, 'fixture must trigger retention truncation')

      const log = new SessionEventLog()
      log.push(event.sessionId, event.type, event.data)
      const { events } = log.read('s')
      assert.equal(events.length, 1)
      const [retained] = events
      assert.equal(retained.type, 'message')
      assert.equal(retained.data.truncated, true)
      assert.ok(retained.data.content.length > 0 && retained.data.content.length < content.length)
      assert.ok(content.startsWith(retained.data.content), 'retention must keep a useful content prefix')
      assert.ok(Buffer.byteLength(JSON.stringify(retained.data), 'utf8') <= MAX_EVENT_BYTES)
      assert.equal(retained.data.kind, expectedKind)
      assert.equal(retained.data.messageType, fields.messageType)
      assert.equal(retained.data.messageId, fields.messageId)
      assert.equal(retained.data.replay, undefined, 'unrelated metadata must still be discarded')
    })
  }

  it('identity-only truncation (no usable text field) still obeys the total byte cap', () => {
    const log = new SessionEventLog()
    log.push('s', 'permission_request', { requestId: 'x'.repeat(16_000), tool: 'y'.repeat(16_000) })
    const event = log.read('s').events[0]
    assert.ok(Buffer.byteLength(JSON.stringify(event.data), 'utf8') <= MAX_EVENT_BYTES)
    assert.ok(event.data.requestId?.startsWith('xxx'), 'bounded identity metadata must remain useful')
    assert.ok(Buffer.byteLength(event.data.requestId, 'utf8') < 600, 'identity fields have their own cap')
  })
})

describe('classifyBroadcast allowlist', () => {
  it('never forwards raw PTY mirror types (terminal_output / terminal_size)', () => {
    const a = new StreamAccumulator()
    assert.deepEqual(classifyBroadcast({ type: 'terminal_output', sessionId: 's', data: 'raw bytes' }, a), [])
    assert.deepEqual(classifyBroadcast({ type: 'terminal_size', sessionId: 's', cols: 80, rows: 24 }, a), [])
  })

  it('drops a thinking/reasoning message by default, forwards it when includeThinking is set', () => {
    const a = new StreamAccumulator()
    const msg = { type: 'message', sessionId: 's', messageType: 'thinking', content: 'internal reasoning' }
    assert.deepEqual(classifyBroadcast(msg, a), [])
    const forwarded = classifyBroadcast(msg, a, { includeThinking: true })
    assert.equal(forwarded.length, 1)
    assert.equal(forwarded[0].type, 'message')

    const reasoningMsg = { type: 'message', sessionId: 's', messageType: 'reasoning', content: 'internal reasoning' }
    assert.deepEqual(classifyBroadcast(reasoningMsg, a), [])
  })

  for (const [label, fields] of [
    ['recorded kind', { messageId: 'opaque-1', kind: 'thinking' }],
    ['legacy numbered id', { messageId: 'turn-thinking-0' }],
    ['legacy unnumbered id', { messageId: 'turn-thinking' }],
  ]) {
    const msg = { type: 'message', sessionId: 's', messageType: 'response', content: 'reasoning fixture', replay: true, ...fields }

    it(`omits replayed reasoning by ${label} by default`, () => {
      assert.deepEqual(classifyBroadcast(msg, new StreamAccumulator()), [])
    })

    it(`marks replayed reasoning by ${label} when explicitly included`, () => {
      const events = classifyBroadcast(msg, new StreamAccumulator(), { includeThinking: true })
      assert.equal(events.length, 1)
      assert.equal(events[0].type, 'message')
      assert.equal(events[0].data.kind, 'thinking')
      assert.equal(events[0].data.content, 'reasoning fixture')
      assert.equal(events[0].data.messageId, msg.messageId)
      assert.equal(msg.kind, fields.kind, 'classification must not mutate the frame')
    })
  }

  it('keeps replies and non-response messages even with reasoning-like metadata', () => {
    for (const fields of [
      { messageType: 'response', messageId: 'reply-1' },
      { messageType: 'response', messageId: 'reply-2', kind: 'future-kind' },
      { messageType: 'response', messageId: 'turn-thinking-not-a-suffix' },
      { messageType: 'user_input', messageId: 'turn-thinking-0', kind: 'thinking' },
    ]) {
      const msg = { type: 'message', sessionId: 's', content: 'kept', ...fields }
      assert.deepEqual(classifyBroadcast(msg, new StreamAccumulator()), [
        { sessionId: 's', type: 'message', data: { content: 'kept', ...fields } },
      ])
    }
  })

  it('forwards ordinary message/tool_result/permission_request/result broadcasts', () => {
    const a = new StreamAccumulator()
    for (const msg of [
      { type: 'message', sessionId: 's', messageType: 'assistant', content: 'hi' },
      { type: 'tool_result', sessionId: 's', toolUseId: 't1', result: 'ok' },
      { type: 'permission_request', sessionId: 's', requestId: 'r1', tool: 'Bash' },
      { type: 'result', sessionId: 's', cost: 0.01 },
    ]) {
      const events = classifyBroadcast(msg, a)
      assert.equal(events.length, 1, `expected ${msg.type} to be forwarded`)
      assert.equal(events[0].type, msg.type)
    }
  })

  it('drops a broadcast type not on the allowlist', () => {
    const a = new StreamAccumulator()
    assert.deepEqual(classifyBroadcast({ type: 'some_future_broadcast_type', sessionId: 's' }, a), [])
  })

  it('ignores a malformed (non-object, or no type) message rather than throwing', () => {
    const a = new StreamAccumulator()
    assert.deepEqual(classifyBroadcast(null, a), [])
    assert.deepEqual(classifyBroadcast('a string', a), [])
    assert.deepEqual(classifyBroadcast({ sessionId: 's' }, a), [])
  })
})

describe('thinking_level_changed: applied effort metadata is retained (#9075)', () => {
  const effort = (extra) => ({ type: 'thinking_level_changed', sessionId: 'synthetic-session', ...extra })

  it('is forwarded with the requested level and the effective string, null and absent kept distinct', () => {
    const a = new StreamAccumulator()
    const [high] = classifyBroadcast(effort({ level: 'high', effective: 'high' }), a)
    assert.deepEqual(high, { sessionId: 'synthetic-session', type: 'thinking_level_changed', data: { level: 'high', effective: 'high' } })
    const [unknown] = classifyBroadcast(effort({ level: 'high', effective: null }), a)
    assert.equal(unknown.data.effective, null)
    assert.equal(Object.hasOwn(unknown.data, 'effective'), true)
    const [absent] = classifyBroadcast(effort({ level: 'high' }), a)
    assert.equal(Object.hasOwn(absent.data, 'effective'), false)
  })

  it('an applied level that differs from the requested one, and a model change that resets it, replay in order with their cursors', () => {
    const log = new SessionEventLog({ retention: 10 })
    const a = new StreamAccumulator()
    for (const frame of [
      effort({ level: 'xhigh', effective: 'high' }),
      { type: 'model_changed', sessionId: 'synthetic-session', model: 'haiku' },
      effort({ level: 'xhigh', effective: null }),
    ]) for (const e of classifyBroadcast(frame, a)) log.push(e.sessionId, e.type, e.data)
    const read = log.read('synthetic-session', { cursor: null })
    assert.deepEqual(read.events.map((e) => e.type), ['thinking_level_changed', 'model_changed', 'thinking_level_changed'])
    assert.deepEqual(read.events[0].data, { level: 'xhigh', effective: 'high' })
    assert.equal(read.events[2].data.effective, null)
    // a reconnect (reset) is a gap, not silently resumed
    log.reset()
    assert.equal(log.read('synthetic-session', { cursor: read.cursor }).gapReason, 'connection_reset')
  })

  it('carries only level/effective: extra fields such as thinking text never pass through', () => {
    const a = new StreamAccumulator()
    const [e] = classifyBroadcast(effort({ level: 'high', effective: 'high', text: 'private', thinking: 'private', content: 'private' }), a)
    assert.deepEqual(e.data, { level: 'high', effective: 'high' })
  })

  it('thinking TEXT stays excluded: effort metadata is forwarded, reasoning is not', () => {
    const a = new StreamAccumulator()
    assert.equal(classifyBroadcast(effort({ level: 'high', effective: 'high' }), a).length, 1)
    assert.deepEqual(classifyBroadcast({ type: 'message', sessionId: 's', messageType: 'thinking', content: 'private' }, a), [])
  })
})
