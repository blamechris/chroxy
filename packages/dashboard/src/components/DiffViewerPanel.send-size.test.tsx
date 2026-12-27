import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { INPUT_DATA_MAX_CHARS } from '@chroxy/protocol'
import { DiffViewerPanel } from './DiffViewerPanel'
import { EvaluatorClarifyPrompt } from './EvaluatorPrompts'
import { ContainerLostBanner } from './ContainerLostBanner'
import { createEmptySessionState, useConnectionStore } from '../store/connection'
import type { DiffResult } from '../store/connection'
import { _testQueueInternals } from '../store/message-handler'

const send = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  send.mockClear()
  _testQueueInternals.clear()
  useConnectionStore.setState({
    socket: { readyState: WebSocket.OPEN, send } as unknown as WebSocket,
    connectionPhase: 'connected',
    activeSessionId: 'size-test',
    sessions: [{ sessionId: 'size-test', name: 'Size test', provider: 'claude-sdk', cwd: '/tmp', type: 'cli', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null }],
    sessionStates: { 'size-test': createEmptySessionState() },
    serverErrors: [],
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('shared dashboard send size check (#9841)', () => {
  it('refuses an oversized diff comment before sending, preserving the comment with one reason', () => {
    let callback: ((result: DiffResult) => void) | null = null
    vi.spyOn(useConnectionStore.getState(), 'setDiffCallback').mockImplementation(cb => { callback = cb })
    vi.spyOn(useConnectionStore.getState(), 'requestDiff').mockImplementation(() => {})
    render(<DiffViewerPanel />)
    act(() => callback!({ files: [{
      path: 'example.ts', status: 'modified', additions: 1, deletions: 0,
      hunks: [{ header: '@@ -0,0 +1 @@', lines: [{ type: 'addition', content: 'hello' }] }],
    }], error: null }))
    fireEvent.click(screen.getByTestId('diff-line-comment-btn'))
    fireEvent.change(screen.getByTestId('diff-comment-input'), { target: { value: 'x'.repeat(INPUT_DATA_MAX_CHARS) } })
    fireEvent.click(screen.getByTestId('diff-comment-save'))
    fireEvent.click(screen.getByTestId('diff-submit-comments-btn'))

    expect(send.mock.calls.length).toBe(0)
    expect(screen.getByTestId('diff-submit-comments-btn')).toBeInTheDocument()
    expect(screen.queryByTestId('diff-toolbar-sent')).toBeNull()
    const state = useConnectionStore.getState()
    expect(state.serverErrors).toHaveLength(1)
    expect(state.serverErrors[0]!.message).toMatch(/^This message is too long to send \(.* characters with everything attached; the limit is 100,000\). Shorten it or remove an attachment\.$/)
    expect(state.sessionStates['size-test']!.messages).toHaveLength(0)
    expect(state.sessionStates['size-test']!.inputDeliveries).toEqual({})
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
  })

  it.each(['click', 'Enter'])('keeps a refused evaluator answer editable and sends the correction once via %s', (submitVia) => {
    const submit = vi.fn((answer: string) => useConnectionStore.getState().sendInput(answer) !== false)
    render(<EvaluatorClarifyPrompt
      evaluatorIteration={1}
      originalDraft="fix it"
      clarification="Which file?"
      reasoning=""
      onSubmit={submit}
    />)
    const input = screen.getByTestId('evaluator-clarify-input')
    const button = screen.getByTestId('evaluator-clarify-send')
    const oversized = 'x'.repeat(INPUT_DATA_MAX_CHARS + 1)
    fireEvent.change(input, { target: { value: oversized } })
    if (submitVia === 'click') fireEvent.click(button)
    else fireEvent.keyDown(input, { key: 'Enter' })

    expect(submit).toHaveLastReturnedWith(false)
    expect(input).toHaveValue(oversized)
    expect(send).not.toHaveBeenCalled()
    expect(useConnectionStore.getState().serverErrors).toHaveLength(1)
    expect(useConnectionStore.getState().sessionStates['size-test']!.messages).toHaveLength(0)
    expect(_testQueueInternals.getQueue()).toHaveLength(0)

    fireEvent.change(input, { target: { value: 'src/example.ts' } })
    if (submitVia === 'click') fireEvent.click(button)
    else fireEvent.keyDown(input, { key: 'Enter' })
    // Both event paths share the latch, even before the next evaluator iteration arrives.
    fireEvent.click(button)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit).toHaveLastReturnedWith(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(send.mock.calls[0]![0])).toMatchObject({ type: 'input', data: 'src/example.ts' })
    expect(useConnectionStore.getState().sessionStates['size-test']!.messages.filter(message => message.type === 'user_input')).toHaveLength(1)
  })

  it('refuses an oversized container retry before sending or creating another user message', () => {
    const original = { id: 'original', type: 'user_input' as const, content: 'x'.repeat(INPUT_DATA_MAX_CHARS + 1), timestamp: 1 }
    useConnectionStore.setState({
      sessionStates: { 'size-test': { ...createEmptySessionState(), messages: [original] } },
    })
    render(<ContainerLostBanner
      onRetry={() => useConnectionStore.getState().sendInput(original.content)}
      onDismiss={() => {}}
    />)
    fireEvent.click(screen.getByTestId('container-lost-banner-retry'))

    expect(send).not.toHaveBeenCalled()
    expect(useConnectionStore.getState().serverErrors).toHaveLength(1)
    expect(useConnectionStore.getState().sessionStates['size-test']!.messages).toEqual([original])
    expect(useConnectionStore.getState().sessionStates['size-test']!.inputDeliveries).toEqual({})
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
  })

  it('refuses oversized offline input before queueing or optimistic updates', () => {
    useConnectionStore.setState({ socket: null })
    expect(useConnectionStore.getState().sendInput('x'.repeat(INPUT_DATA_MAX_CHARS + 1))).toBe(false)
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
    expect(useConnectionStore.getState().sessionStates['size-test']!.messages).toHaveLength(0)
    expect(useConnectionStore.getState().serverErrors).toHaveLength(1)
  })

  it('still sends input exactly at the cap', () => {
    expect(useConnectionStore.getState().sendInput('x'.repeat(INPUT_DATA_MAX_CHARS))).toBe('sent')
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(send.mock.calls[0]![0]).data).toHaveLength(INPUT_DATA_MAX_CHARS)
    expect(useConnectionStore.getState().serverErrors).toHaveLength(0)
  })
})
