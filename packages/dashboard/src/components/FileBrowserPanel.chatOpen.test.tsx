import { StrictMode } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, act, cleanup } from '@testing-library/react'
import { FileBrowserPanel, _resetActedPendingOpen } from './FileBrowserPanel'
import { useConnectionStore } from '../store/connection'
import { handleMessage } from '../store/message-handler'
import { createEmptyConnectionReadings, createEmptySessionState } from '../store/utils'

let sent: Record<string, unknown>[]
const get = () => useConnectionStore.getState()
const reads = () => sent.filter(f => f.type === 'read_file')
const latestRead = () => reads()[reads().length - 1]!
const ctx = { url: 'wss://test', token: 'test', socket: null, isReconnect: false, silent: false }
function answer(requestId: unknown, content = 'hello from the single read') {
  act(() => handleMessage({ type: 'file_content', requestId, path: '/w/a.ts', content, language: 'typescript', size: content.length, truncated: false, error: null }, ctx as never))
}
function open() {
  act(() => get().openFileFromChat('/w/a.ts', 1, 'a.ts'))
  answer(latestRead().requestId)
}

beforeEach(() => {
  _resetActedPendingOpen()
  sent = []
  useConnectionStore.setState({
    ...createEmptyConnectionReadings(),
    connectionPhase: 'connected',
    socket: { readyState: WebSocket.OPEN, send: (d: string) => sent.push(JSON.parse(d)), close: vi.fn() } as unknown as WebSocket,
    activeSessionId: 's1', sessionStates: { s1: createEmptySessionState() },
    serverErrors: [],
  })
})
afterEach(() => {
  cleanup()
  useConnectionStore.setState({ socket: null })
})

describe('chat open hands its content to the Files viewer (#9749)', () => {
  it('uses one read when the Files view mounts after the reply', () => {
    open()
    render(<FileBrowserPanel />)
    expect(document.body.textContent).toContain('hello from the single read')
    expect(reads()).toHaveLength(1)
    expect(screen.queryByText('Loading file...')).toBeNull()
  })

  it('uses one read through StrictMode mount effect replay', () => {
    open()
    render(<StrictMode><FileBrowserPanel /></StrictMode>)
    expect(document.body.textContent).toContain('hello from the single read')
    expect(reads()).toHaveLength(1)
  })

  it('uses one read when the Files view is already mounted', () => {
    render(<FileBrowserPanel />)
    open()
    expect(document.body.textContent).toContain('hello from the single read')
    expect(reads()).toHaveLength(1)
  })

  it('drops a stale viewer reply after handing off a newer read of the same file', () => {
    render(<FileBrowserPanel />)
    act(() => get().openFileInBrowser('/w/a.ts'))
    const staleId = latestRead().requestId
    open()
    expect(reads()).toHaveLength(2) // one manual open and one chat open
    answer(staleId, 'stale contents')
    expect(document.body.textContent).toContain('hello from the single read')
    expect(document.body.textContent).not.toContain('stale contents')
  })

  it('reads afresh after switching away from the handoff session and back', () => {
    open()
    render(<FileBrowserPanel />)
    expect(reads()).toHaveLength(1)
    act(() => useConnectionStore.setState({ activeSessionId: 's2', sessionStates: {
      ...get().sessionStates, s2: createEmptySessionState(),
    } }))
    act(() => useConnectionStore.setState({ activeSessionId: 's1' }))
    expect(reads()).toHaveLength(2)
    answer(latestRead().requestId, 'fresh after session switch')
    expect(document.body.textContent).toContain('fresh after session switch')
  })

  it('reads afresh on a later return to Files rather than replaying the handoff', () => {
    open()
    const view = render(<FileBrowserPanel />)
    expect(reads()).toHaveLength(1)
    view.unmount()
    render(<FileBrowserPanel />)
    expect(reads()).toHaveLength(2)
    answer(latestRead().requestId, 'updated content')
    expect(document.body.textContent).toContain('updated content')
  })
})
