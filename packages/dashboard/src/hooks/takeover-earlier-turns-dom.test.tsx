/**
 * #9541 -- a taken-over conversation opens with its earlier turns, not "Nothing here yet".
 *
 * The frames below are what the server's replay sends for a Claude takeover: a
 * leading note, the earlier turns as ring entries, a trailing note (see
 * packages/server/tests/conversation-takeover-earlier-turns.test.js, which pins the
 * server side of the same shape). They go through the dashboard's REAL message
 * handler and the real chat pipeline (buildChatViewMessages -> ChatView), and the
 * assertions are on the rendered DOM.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, renderHook, cleanup } from '@testing-library/react'
import { buildChatViewMessages, EARLIER_HISTORY_NOTE_TESTID, type ChatMessage } from '@chroxy/store-core'
import { useMessageRenderer, type UseMessageRendererArgs } from './useMessageRenderer'
import { ChatView, type ChatViewMessage } from '../components/ChatView'
import { useConnectionStore } from '../store/connection'
import { _testMessageHandler, clearDeltaBuffers, resetReplayFlags } from '../store/message-handler'
import { createEmptySessionState } from '../store/utils'
import { ActivityIndicator, findInFlightToolUse } from '../components/ActivityIndicator'

const SID = 's-takeover'
const LEAD = 'Earlier in this conversation (before it was taken over here). The oldest turns were left out.'
const TRAIL = 'Taken over in Chroxy. New turns follow.'

const note = (content: string, historySeq: number, timestamp: number) => ({
  type: 'message', messageType: 'system', subtype: 'earlier_history', content, timestamp, historySeq,
})
const turn = (messageType: string, content: string, historySeq: number, extra: Record<string, unknown> = {}) => ({
  type: 'message', messageType, content, timestamp: 100 + historySeq, historySeq, ...extra,
})

/** An earlier tool call as the server seeds it: a start, then its result, for the same toolUseId. */
const toolCall = (toolUseId: string, tool: string, input: unknown, seq: number) => [
  { type: 'tool_start', messageId: toolUseId, toolUseId, tool, input, timestamp: 100 + seq, historySeq: seq },
  { type: 'tool_result', toolUseId, result: 'The result of this earlier call is not shown here.', truncated: false, timestamp: 100 + seq, historySeq: seq + 1 },
]

function reset() {
  clearDeltaBuffers()
  resetReplayFlags()
  useConnectionStore.setState({
    activeSessionId: SID,
    sessionStates: { [SID]: createEmptySessionState() },
    socket: null,
    serverErrors: [],
  })
  _testMessageHandler.setContext({
    url: 'ws://x', token: 't', isReconnect: false, silent: false,
    socket: { send: () => {}, readyState: 1 } as unknown as WebSocket,
  })
}

function replay(frames: Array<Record<string, unknown>>, truncated = false) {
  reset()
  const latestSeq = frames.reduce((max, f) => Math.max(max, typeof f.historySeq === 'number' ? f.historySeq : 0), 0)
  const send = (f: Record<string, unknown>) => _testMessageHandler.handle({ sessionId: SID, ...f })
  send({ type: 'history_replay_start', fullHistory: true, truncated, latestSeq })
  for (const f of frames) send(f)
  send({ type: 'history_replay_end', latestSeq })
  vi.runAllTimers()
  return useConnectionStore.getState().sessionStates[SID]!.messages
}

function dom(storeMessages: ChatMessage[]): string {
  const built = buildChatViewMessages(storeMessages, null)
  const args = {
    storeMsgMap: built.storeMsgMap,
    chatToolGroupPayloads: built.chatToolGroupPayloads,
    permissionExpiredSummaries: new Map(),
    chatTailMessageId: built.chatTailMessageId,
    sendPermissionResponse: vi.fn(),
    sendUserQuestionResponse: vi.fn(),
    markPromptAnswered: vi.fn(),
    storeMessages,
    sendInput: vi.fn(),
    streamStallTimeoutMs: null,
    allowMultiQuestionForm: false,
    activeSessionProvider: null,
    activeSessionCaps: null,
    setViewMode: vi.fn(),
    stalledPromptIds: built.stalledPromptIds,
    gatedQuestionIds: new Set<string>(),
    sessions: [],
  } as unknown as UseMessageRendererArgs
  const { result } = renderHook(() => useMessageRenderer(args))
  const { container } = render(
    <ChatView messages={built.chatMessages as ChatViewMessage[]} isStreaming={false} renderMessage={result.current} />,
  )
  const html = container.innerHTML
  cleanup()
  return html.replace(/\s+/g, ' ')
}

describe('a taken-over conversation renders its earlier turns (dashboard, #9541)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  const frames = [
    note(LEAD, 1, 50),
    turn('user_input', 'EARLIER-QUESTION', 2),
    turn('response', 'EARLIER-ANSWER', 3),
    ...toolCall('toolu_1', 'Bash', { command: 'echo hi' }, 4),
    note(TRAIL, 6, 500),
  ]

  it('shows both notes and the turns, in order, instead of the empty chat', () => {
    const messages = replay(frames, true)
    const html = dom(messages)
    expect(html).not.toContain('Nothing here yet')
    expect(html.match(new RegExp(`data-testid="${EARLIER_HISTORY_NOTE_TESTID}"`, 'g'))).toHaveLength(2)
    const at = (s: string) => html.indexOf(s)
    expect(at(LEAD)).toBeGreaterThan(-1)
    expect(at(LEAD)).toBeLessThan(at('EARLIER-QUESTION'))
    expect(at('EARLIER-QUESTION')).toBeLessThan(at('EARLIER-ANSWER'))
    expect(at('EARLIER-ANSWER')).toBeLessThan(at(TRAIL))
  })

  it('the failed-read case: the one note is shown, not an empty chat', () => {
    const html = dom(replay([
      note('Earlier turns of this conversation could not be loaded here (its transcript file was not found). The agent still has the whole conversation.', 1, 50),
      note(TRAIL, 2, 60),
    ]))
    expect(html).not.toContain('Nothing here yet')
    expect(html).toContain('could not be loaded here')
  })

  it('replaying them creates no permission or question state, no alert, and leaves the session idle', () => {
    const messages = replay(frames)
    expect(messages.map((m) => m.type).sort()).toEqual(['response', 'system', 'system', 'tool_use', 'user_input'])
    expect(messages.some((m) => m.type === 'prompt')).toBe(false)
    const state = useConnectionStore.getState()
    expect(state.serverErrors).toEqual([])
    expect(state.sessionStates[SID]!.isIdle).toBe(true)
    expect(state.sessionStates[SID]!.streamingMessageId).toBeNull()
  })

  it('the notes stay off the System tab (and its unread count)', async () => {
    const { isSystemTabMessage } = await import('@chroxy/store-core')
    const messages = replay(frames)
    expect(messages.filter(isSystemTabMessage)).toEqual([])
  })

  it('control: a bare system row (no subtype) is still the System tab\'s, not the chat\'s', () => {
    const html = dom(replay([
      { type: 'message', messageType: 'system', content: 'a plain system event', timestamp: 1, historySeq: 1 },
      turn('user_input', 'EARLIER-QUESTION', 2),
    ]))
    expect(html).not.toContain('a plain system event')
    expect(html).toContain('EARLIER-QUESTION')
  })

  it('earlier tool calls read as finished: nothing in flight, no "Running", no pending marker', () => {
    const messages = replay([
      note(LEAD, 1, 50),
      turn('user_input', 'EARLIER-QUESTION', 2),
      ...toolCall('toolu_1', 'Bash', { command: 'echo hi' }, 3),
      ...toolCall('toolu_2', 'Read', { file_path: '/a' }, 5),
      note(TRAIL, 7, 500),
    ])
    const tools = messages.filter((m) => m.type === 'tool_use')
    expect(tools.map((m) => m.tool)).toEqual(['Bash', 'Read'])
    expect(tools.every((m) => m.toolResult !== undefined)).toBe(true)
    expect(findInFlightToolUse(messages)).toBeNull()
    expect(useConnectionStore.getState().sessionStates[SID]!.activeTools ?? []).toHaveLength(0)
    // The owner's first live turn makes the session busy: the indicator must not name an old call.
    useConnectionStore.setState((st) => ({
      sessionStates: { ...st.sessionStates, [SID]: { ...st.sessionStates[SID]!, isIdle: false } },
    }))
    const { container } = render(<ActivityIndicator />)
    expect(container.textContent ?? '').not.toMatch(/Running/)
    cleanup()
    const html = dom(messages)
    expect(html).not.toMatch(/tool-bubble-pulse/)
    expect(html).not.toMatch(/no result yet|input not received yet/)
  })
})
