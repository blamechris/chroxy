import { StrictMode, useEffect } from 'react'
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
    activeSessionId: 's1',
    sessions: ['s1', 's2'].map(sessionId => ({
      sessionId, name: sessionId, cwd: '/w', type: 'cli', provider: 'claude-sdk',
      hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null,
    })),
    sessionStates: { s1: createEmptySessionState(), s2: createEmptySessionState() },
    serverErrors: [],
  })
})

afterEach(() => {
  cleanup()
  useConnectionStore.setState({ socket: null })
})

describe('chat-open handoffs stay in their originating session (#10253)', () => {
  it.each([null, '/w/a.ts', '/w/b.ts'])('does not apply A\'s handoff when first mounted in B (saved file: %s)', selectedFilePath => {
    useConnectionStore.setState({ sessionStates: {
      ...get().sessionStates, s2: { ...createEmptySessionState(), selectedFilePath },
    } })
    open()
    act(() => { expect(get().switchSession('s2')).toBe(true) })
    render(<FileBrowserPanel />)

    expect(document.body.textContent).not.toContain('hello from the single read')
    expect(get().sessionStates.s2?.selectedFilePath).toBe(selectedFilePath)
    expect(reads()).toHaveLength(selectedFilePath ? 2 : 1)
    if (selectedFilePath) {
      expect(latestRead().path).toBe(selectedFilePath)
      answer(latestRead().requestId, 'B fresh contents')
      expect(document.body.textContent).toContain('B fresh contents')
    } else {
      expect(screen.queryByLabelText('Close file')).toBeNull()
    }
  })

  it('does not reuse A\'s mounted handoff for B\'s same-path selection', () => {
    useConnectionStore.setState({ sessionStates: {
      ...get().sessionStates, s2: { ...createEmptySessionState(), selectedFilePath: '/w/a.ts' },
    } })
    open()
    render(<FileBrowserPanel />)
    expect(document.body.textContent).toContain('hello from the single read')

    act(() => { expect(get().switchSession('s2')).toBe(true) })
    expect(document.body.textContent).not.toContain('hello from the single read')
    expect(reads()).toHaveLength(2)
    answer(latestRead().requestId, 'B same-path contents')
    expect(document.body.textContent).toContain('B same-path contents')
  })

  it('reads B\'s same-path file when switching after A\'s initial handoff but before mount-effect replay', () => {
    useConnectionStore.setState({ sessionStates: {
      ...get().sessionStates, s2: { ...createEmptySessionState(), selectedFilePath: '/w/a.ts' },
    } })
    open()
    const replayReads: Record<string, unknown>[][] = []
    function SwitchSessionAfterHandoff() {
      useEffect(() => {
        if (get().activeSessionId === 's1') {
          // The child's effects have acted on its initial handoff. StrictMode
          // will replay them with A's render closure but B's live store state.
          expect(reads()).toHaveLength(1)
          expect(get().switchSession('s2')).toBe(true)
        } else {
          // Observe the restore before the subsequent B render can mask a
          // skipped read. The retained initial handoff must not satisfy B.
          replayReads.push([...reads()])
        }
      }, [])
      return <FileBrowserPanel />
    }
    render(<StrictMode><SwitchSessionAfterHandoff /></StrictMode>)

    expect(replayReads).toHaveLength(1)
    expect(replayReads[0]).toHaveLength(2)
    expect(replayReads[0]![1]).toMatchObject({ path: '/w/a.ts' })
    expect(get().activeSessionId).toBe('s2')
    expect(get().sessionStates.s2?.selectedFilePath).toBe('/w/a.ts')
    expect(document.body.textContent).not.toContain('hello from the single read')
    expect(latestRead()).toMatchObject({ path: '/w/a.ts' })
    answer(latestRead().requestId, 'B fresh same-path contents')
    expect(document.body.textContent).toContain('B fresh same-path contents')
    expect(document.body.textContent).not.toContain('hello from the single read')
  })

  it('does not apply A\'s reply when a mounted viewer switches before React renders the handoff', () => {
    render(<FileBrowserPanel />)
    act(() => get().openFileFromChat('/w/a.ts', 1, 'a.ts'))
    const requestId = latestRead().requestId
    act(() => {
      handleMessage({ type: 'file_content', requestId, path: '/w/a.ts', content: 'A batched contents', language: 'typescript', size: 18, truncated: false, error: null }, ctx as never)
      expect(get().switchSession('s2')).toBe(true)
    })

    expect(document.body.textContent).not.toContain('A batched contents')
    expect(get().sessionStates.s2?.selectedFilePath).toBeNull()
    expect(screen.queryByLabelText('Close file')).toBeNull()
    expect(reads()).toHaveLength(1)
  })

  it.each([false, true])('ignores A\'s reply after switching to B (viewer mounted: %s)', mounted => {
    if (mounted) render(<FileBrowserPanel />)
    act(() => get().openFileFromChat('/w/a.ts', 1, 'a.ts'))
    const requestId = latestRead().requestId
    act(() => { expect(get().switchSession('s2')).toBe(true) })
    answer(requestId)
    if (!mounted) render(<FileBrowserPanel />)

    expect(document.body.textContent).not.toContain('hello from the single read')
    expect(get().sessionStates.s2?.selectedFilePath).toBeNull()
    expect(screen.queryByLabelText('Close file')).toBeNull()
    expect(reads()).toHaveLength(1)
    expect(get().serverErrors).toEqual([])
  })
})

describe('chat open hands its content to the Files viewer (#9749)', () => {
  it.each([false, true])('scrolls and highlights a new line when chat reopens unchanged content (StrictMode: %s, #10254)', strict => {
    vi.useFakeTimers()
    const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    const scroll = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    try {
      render(strict ? <StrictMode><FileBrowserPanel /></StrictMode> : <FileBrowserPanel />)
      const content = 'first line\nsecond line\nthird line'
      act(() => get().openFileFromChat('/w/a.ts', 1, 'a.ts:1'))
      answer(latestRead().requestId, content)
      act(() => vi.advanceTimersByTime(0))
      const firstLine = document.querySelector('[data-line="1"]')!
      expect(scroll.mock.contexts[scroll.mock.contexts.length - 1]).toBe(firstLine)
      expect(firstLine.classList.contains('file-viewer-line--active')).toBe(true)
      scroll.mockClear()

      act(() => get().openFileFromChat('/w/a.ts', 3, 'a.ts:3'))
      answer(latestRead().requestId, content)
      act(() => vi.advanceTimersByTime(0))

      expect(reads()).toHaveLength(2) // one read per chat open; no viewer re-read
      expect(scroll).toHaveBeenCalledTimes(1)
      expect(scroll).toHaveBeenLastCalledWith({ block: 'center', behavior: 'smooth' })
      const thirdLine = document.querySelector('[data-line="3"]')!
      expect(scroll.mock.contexts[scroll.mock.contexts.length - 1]).toBe(thirdLine)
      expect(thirdLine.classList.contains('file-viewer-line--active')).toBe(true)
      act(() => vi.advanceTimersByTime(1400))
      expect(thirdLine.classList.contains('file-viewer-line--active')).toBe(false)

      // A changed reply must render its new rows before the deferred scroll.
      scroll.mockClear()
      act(() => get().openFileFromChat('/w/a.ts', 4, 'a.ts:4'))
      answer(latestRead().requestId, `${content}\nfourth line`)
      act(() => vi.advanceTimersByTime(0))
      const fourthLine = document.querySelector('[data-line="4"]')!
      expect(reads()).toHaveLength(3)
      expect(scroll).toHaveBeenCalledTimes(1)
      expect(scroll.mock.contexts[scroll.mock.contexts.length - 1]).toBe(fourthLine)
      expect(fourthLine.classList.contains('file-viewer-line--active')).toBe(true)
    } finally {
      vi.useRealTimers()
      if (previousScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', previousScroll)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })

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
