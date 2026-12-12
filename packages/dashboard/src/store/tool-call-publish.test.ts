/**
 * #7314 — what the REAL dashboard message handler publishes for IDE follow mode.
 *
 * A tool call is published ONCE, when its `tool_result` arrives and the call
 * finished without error: never at `tool_start`, never for a denied, failed or
 * stopped call, never for a replayed frame. Its input comes from the result
 * frame, else the card built at `tool_start`, else what the card accumulated
 * from `tool_input_delta` (BYOK / Anthropic-compatible sessions).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useConnectionStore } from './connection'
import {
  _testMessageHandler,
  clearDeltaBuffers,
  clearPermissionSplits,
  resetReplayFlags,
} from './message-handler'
import { createEmptySessionState } from './utils'
import { subscribeToolCalls, type ToolCallEvent } from '../lib/tool-file-events'

const SID = 's1'

function boot() {
  clearDeltaBuffers()
  clearPermissionSplits()
  resetReplayFlags()
  useConnectionStore.setState({
    activeSessionId: SID,
    sessionStates: {
      [SID]: { ...createEmptySessionState(), messages: [], activeTools: [] },
      other: { ...createEmptySessionState(), messages: [], activeTools: [] },
    },
    socket: null,
    appendTerminalData: vi.fn(),
  })
  _testMessageHandler.setContext({
    url: 'ws://x', token: 't', isReconnect: false, silent: false,
    socket: { send: () => {}, readyState: 1 } as unknown as WebSocket,
  })
  return (m: Record<string, unknown>) => _testMessageHandler.handle({ ...m })
}

describe('finished tool calls published for follow mode (#7314)', () => {
  let events: ToolCallEvent[]
  let unsubscribe: () => void
  beforeEach(() => {
    events = []
    unsubscribe = subscribeToolCalls((e) => { events.push(e) })
  })
  afterEach(() => { unsubscribe(); resetReplayFlags() })

  it('publishes nothing at tool_start, even when the start carries the input', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'm1', toolUseId: 'tu1', tool: 'read', input: { locations: [{ path: 'src/a.ts' }] } })
    expect(events).toEqual([])
  })

  it('publishes a finished call once, with the input the result frame carries (Claude SDK / CLI)', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu2', toolUseId: 'tu2', tool: 'Read', input: null })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu2', result: 'ok', input: { file_path: '/w/a.ts' } })
    expect(events).toEqual([{ sessionId: SID, toolUseId: 'tu2', tool: 'Read', input: { file_path: '/w/a.ts' } }])
  })

  it('takes the input from the card the start built when the result carries none (ACP / Codex / TUI / Gemini)', () => {
    const send = boot()
    const input = { locations: [{ path: 'src/a.ts', line: 4 }] }
    send({ type: 'tool_start', sessionId: SID, messageId: 'm7', toolUseId: 'tu7', tool: 'read', input })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu7', result: 'ok' })
    expect(events).toEqual([{ sessionId: SID, toolUseId: 'tu7', tool: 'read', input }])
  })

  it('follows a BYOK / Anthropic-compatible call: start without input, one full tool_input_delta, result without input', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu8', toolUseId: 'tu8', tool: 'Read', input: null })
    send({ type: 'tool_input_delta', sessionId: SID, toolUseId: 'tu8', partialJson: '{"file_path":"/w/src/b.ts","offset":9}' })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu8', result: 'ok', isError: false })
    expect(events).toEqual([{ sessionId: SID, toolUseId: 'tu8', tool: 'Read', input: { file_path: '/w/src/b.ts', offset: 9 } }])
  })

  it('a delta accumulation that is not complete JSON names no file', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu9', toolUseId: 'tu9', tool: 'Read', input: null })
    send({ type: 'tool_input_delta', sessionId: SID, toolUseId: 'tu9', partialJson: '{"file_pa' })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu9', result: 'ok' })
    expect(events).toEqual([])
  })

  it('publishes nothing for a call the person denied, even though its result carries the input', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu3', toolUseId: 'tu3', tool: 'Read', input: null })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu3', result: 'Denied', isError: true, input: { file_path: '/w/.env' } })
    expect(events).toEqual([])
  })

  it('publishes nothing for a call cut off by a stopped turn', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu10', toolUseId: 'tu10', tool: 'Read', input: null })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu10', result: '', terminatedReason: 'turn_ended', input: { file_path: '/w/a.ts' } })
    expect(events).toEqual([])
  })

  it('publishes nothing for a tool_result without any input', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu11', toolUseId: 'tu11', tool: 'Bash', input: null })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu11', result: 'ok' })
    expect(events).toEqual([])
  })

  it('publishes nothing for frames replayed from history', () => {
    const send = boot()
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, truncated: false, latestSeq: 2 })
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu4', toolUseId: 'tu4', tool: 'Read', input: { file_path: '/w/a.ts' }, historySeq: 1 })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu4', result: 'ok', input: { file_path: '/w/a.ts' }, historySeq: 2 })
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 2 })
    expect(events).toEqual([])
  })

  it('tags a background session call with its own session id', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: 'other', messageId: 'tu5', toolUseId: 'tu5', tool: 'Edit', input: null })
    send({ type: 'tool_result', sessionId: 'other', toolUseId: 'tu5', result: 'ok', input: { file_path: '/w/b.ts' } })
    expect(events.map((e) => e.sessionId)).toEqual(['other'])
  })

  it('stops publishing once unsubscribed', () => {
    const send = boot()
    unsubscribe()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu6', toolUseId: 'tu6', tool: 'Read', input: null })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu6', result: 'ok', input: { file_path: '/w/a.ts' } })
    expect(events).toEqual([])
  })
})
