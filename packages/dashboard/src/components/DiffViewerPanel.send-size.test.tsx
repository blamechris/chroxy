import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { INPUT_DATA_MAX_CHARS } from '@chroxy/protocol'
import { DiffViewerPanel } from './DiffViewerPanel'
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
