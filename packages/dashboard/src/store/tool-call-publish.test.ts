/**
 * #7314 — what the REAL dashboard message handler publishes for IDE follow mode.
 *
 * A live `tool_start` publishes its call (with the input when the provider sends
 * one); a live `tool_result` publishes the finalized input for the providers
 * whose start carries none (Claude SDK / CLI / BYOK); a replayed frame publishes
 * nothing; and with no subscriber nothing is built at all.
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
    sessionStates: { [SID]: { ...createEmptySessionState(), messages: [], activeTools: [] } },
    socket: null,
    appendTerminalData: vi.fn(),
  })
  _testMessageHandler.setContext({
    url: 'ws://x', token: 't', isReconnect: false, silent: false,
    socket: { send: () => {}, readyState: 1 } as unknown as WebSocket,
  })
  return (m: Record<string, unknown>) => _testMessageHandler.handle({ ...m })
}

describe('live tool calls published for follow mode (#7314)', () => {
  let events: ToolCallEvent[]
  let unsubscribe: () => void
  beforeEach(() => {
    events = []
    unsubscribe = subscribeToolCalls((e) => { events.push(e) })
  })
  afterEach(() => { unsubscribe(); resetReplayFlags() })

  it('publishes a live tool_start with its input (ACP / Codex / TUI shape)', () => {
    const send = boot()
    const input = { locations: [{ path: 'src/a.ts', line: 4 }] }
    send({ type: 'tool_start', sessionId: SID, messageId: 'm1', toolUseId: 'tu1', tool: 'read', input })
    expect(events).toEqual([{ sessionId: SID, toolUseId: 'tu1', tool: 'read', input }])
  })

  it('publishes a Claude-style call a second time, with its input, at tool_result', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu2', toolUseId: 'tu2', tool: 'Read', input: null })
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu2', result: 'ok', input: { file_path: '/w/a.ts' } })
    expect(events).toEqual([
      { sessionId: SID, toolUseId: 'tu2', tool: 'Read', input: null },
      { sessionId: SID, toolUseId: 'tu2', tool: 'Read', input: { file_path: '/w/a.ts' } },
    ])
  })

  it('publishes nothing for a tool_result without an input', () => {
    const send = boot()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu3', toolUseId: 'tu3', tool: 'Bash', input: null })
    events.length = 0
    send({ type: 'tool_result', sessionId: SID, toolUseId: 'tu3', result: 'ok' })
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
    send({ type: 'tool_start', sessionId: 'other', messageId: 'tu5', toolUseId: 'tu5', tool: 'Edit', input: { file_path: '/w/b.ts' } })
    expect(events.map((e) => e.sessionId)).toEqual(['other'])
  })

  it('stops publishing once unsubscribed', () => {
    const send = boot()
    unsubscribe()
    send({ type: 'tool_start', sessionId: SID, messageId: 'tu6', toolUseId: 'tu6', tool: 'Read', input: { file_path: '/w/a.ts' } })
    expect(events).toEqual([])
  })
})
