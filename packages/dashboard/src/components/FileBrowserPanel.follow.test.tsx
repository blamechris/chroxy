/**
 * #7314 — follow mode inside the IDE navigator: a tool call that touches a file
 * opens it (through the tree-click action) and reveals it in the tree; manual
 * navigation pauses it; a file that cannot be opened changes nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'

const mockRequestFileListing = vi.fn()
const mockRequestFileContent = vi.fn()
// Stable identities: the panel's session-reset effect depends on them.
const mockRequestGitStatus = vi.fn()
const mockRequestSymbols = vi.fn()
const mockRequestResolveSymbol = vi.fn()
const mockRequestFindReferences = vi.fn()
const mockOpenFileInBrowser = vi.fn()
const mockNoop = () => {}
let fileBrowserCallback: ((listing: any) => void) | null = null
let fileContentCallback: ((content: any) => void) | null = null
let mockIdeCapability = true
let mockSessionStates: Record<string, any> = {}
let mockActiveSessionId: string | null = 's1'
let mockPendingOpen: any = null
let mockSymbols: any = null

vi.mock('../store/connection', () => {
  const storeState = () => ({
    requestFileListing: mockRequestFileListing,
    requestFileContent: mockRequestFileContent,
    requestGitStatus: mockRequestGitStatus,
    requestSymbols: mockRequestSymbols,
    setFileBrowserCallback: (cb: any) => { fileBrowserCallback = cb },
    setFileContentCallback: (cb: any) => { fileContentCallback = cb },
    setGitStatusCallback: mockNoop,
    activeSessionId: mockActiveSessionId,
    sessionStates: mockSessionStates,
    symbols: mockSymbols,
    symbolsLoading: false,
    serverCapabilities: { ide: mockIdeCapability },
    fileBrowserPendingOpen: mockPendingOpen,
    requestResolveSymbol: mockRequestResolveSymbol,
    requestFindReferences: mockRequestFindReferences,
    openFileInBrowser: mockOpenFileInBrowser,
    symbolLocation: null,
    lastFileContentRequestId: null,
    sessions: [],
  })
  const useConnectionStore = Object.assign(
    (selector: any) => selector(storeState()),
    {
      getState: () => storeState(),
      setState: (partial: any) => { if (partial.sessionStates) mockSessionStates = partial.sessionStates },
    },
  )
  return { useConnectionStore }
})

vi.mock('../lib/syntax', () => ({
  tokenize: (line: string) => [{ text: line, type: 'plain' }],
}))

import { FileBrowserPanel, _resetActedPendingOpen } from './FileBrowserPanel'
import { useFollowModeStore } from '../store/follow-mode'
import { publishToolCall } from '../lib/tool-file-events'
import { FOLLOW_SETTLE_MS } from '../hooks/useFollowMode'

const ROOT = '/home/user/project'

function loadTree() {
  act(() => {
    fileBrowserCallback!({
      path: ROOT,
      parentPath: null,
      entries: [
        { name: 'src', isDirectory: true, size: null },
        { name: 'README.md', isDirectory: false, size: 10 },
      ],
      error: null,
    })
  })
}

function agentCalls(tool: string, path: string, extra: Record<string, unknown> = {}) {
  act(() => {
    publishToolCall({ sessionId: 's1', toolUseId: `tu-${path}-${Math.random()}`, tool, input: { file_path: path, ...extra } })
  })
}

function agentReads(path: string, extra: Record<string, unknown> = {}) {
  agentCalls('Read', path, extra)
}

function settle() {
  act(() => { vi.advanceTimersByTime(FOLLOW_SETTLE_MS) })
}

function followOn() {
  useFollowModeStore.setState({ enabled: true, paused: false })
}

const contentReplies = (path: string, body = 'l1\nl2\nl3\nl4\nl5') => ({
  path, content: body, language: 'typescript', size: body.length, truncated: false, error: null,
})

describe('FileBrowserPanel follow mode (#7314)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    localStorage.clear()
    fileBrowserCallback = null
    fileContentCallback = null
    mockIdeCapability = true
    mockSessionStates = { s1: { selectedFilePath: null } }
    mockActiveSessionId = 's1'
    mockPendingOpen = null
    mockSymbols = null
    _resetActedPendingOpen()
    useFollowModeStore.setState({ enabled: false, paused: false })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('shows the toggle only when the IDE surface is on, off by default', () => {
    mockIdeCapability = false
    const { unmount } = render(<FileBrowserPanel />)
    expect(screen.queryByTestId('follow-toggle')).toBeNull()
    unmount()
    mockIdeCapability = true
    render(<FileBrowserPanel />)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('off')
  })

  it('the toggle turns follow on and off, and remembers it', () => {
    render(<FileBrowserPanel />)
    fireEvent.click(screen.getByTestId('follow-toggle'))
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
    expect(localStorage.getItem('chroxy_persist_ide_follow')).toBe('true')
    fireEvent.click(screen.getByTestId('follow-toggle'))
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('off')
    expect(localStorage.getItem('chroxy_persist_ide_follow')).toBe('false')
  })

  it('does nothing for a tool call while off', () => {
    render(<FileBrowserPanel />)
    loadTree()
    mockRequestFileContent.mockClear()
    agentReads(`${ROOT}/src/a.ts`)
    settle()
    expect(mockRequestFileContent).not.toHaveBeenCalled()
  })

  it('opens the touched file through the tree-click action and reveals it in the tree', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    mockRequestFileContent.mockClear()
    mockRequestFileListing.mockClear()
    agentReads(`${ROOT}/src/a.ts`)
    expect(mockRequestFileContent).not.toHaveBeenCalled()
    settle()
    expect(mockRequestFileContent).toHaveBeenCalledTimes(1)
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/a.ts`)
    expect(mockRequestFileListing).toHaveBeenCalledWith(`${ROOT}/src`)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
  })

  it('a burst of files opens only the last one', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    mockRequestFileContent.mockClear()
    for (let i = 1; i <= 8; i++) {
      agentReads(`${ROOT}/src/f${i}.ts`)
      act(() => { vi.advanceTimersByTime(FOLLOW_SETTLE_MS / 4) })
    }
    settle()
    expect(mockRequestFileContent).toHaveBeenCalledTimes(1)
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/f8.ts`)
  })

  it('ignores a background session tool call', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    mockRequestFileContent.mockClear()
    act(() => {
      publishToolCall({ sessionId: 'background', toolUseId: 'bg', tool: 'Read', input: { file_path: `${ROOT}/src/bg.ts` } })
    })
    settle()
    expect(mockRequestFileContent).not.toHaveBeenCalled()
  })

  it('scrolls to the line a read carries', () => {
    const scrollSpy = vi.fn()
    const prev = (Element.prototype as any).scrollIntoView
    ;(Element.prototype as any).scrollIntoView = scrollSpy
    try {
      followOn()
      render(<FileBrowserPanel />)
      loadTree()
      agentReads(`${ROOT}/src/a.ts`, { offset: 3 })
      settle()
      act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`)) })
      act(() => { vi.advanceTimersByTime(10) })
      expect(scrollSpy).toHaveBeenCalled()
      const line3 = document.querySelector('[data-line="3"]')!
      expect(line3.classList.contains('file-viewer-line--active')).toBe(true)
    } finally {
      ;(Element.prototype as any).scrollIntoView = prev
    }
  })

  it('a file that cannot be opened puts the previous view back, without reading it again, and shows no error', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    fireEvent.click(screen.getByText('README.md'))
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/README.md`)) })
    // A click pauses follow; resume so the agent's next file is followed.
    fireEvent.click(screen.getByTestId('follow-toggle'))
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
    mockRequestFileContent.mockClear()
    agentReads(`${ROOT}/src/gone.ts`)
    settle()
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/gone.ts`)
    act(() => {
      fileContentCallback!({ path: `${ROOT}/src/gone.ts`, content: null, language: null, size: null, truncated: false, error: 'File not found' })
    })
    act(() => { vi.advanceTimersByTime(10) })
    expect(document.querySelector('.file-viewer-error')).toBeNull()
    expect(document.body.textContent).not.toContain('File not found')
    expect(mockRequestFileContent, 'the previous file is restored from what was saved').toHaveBeenCalledTimes(1)
    expect(mockSessionStates.s1.selectedFilePath).toBe(`${ROOT}/README.md`)
    expect(document.querySelector('.file-viewer-code')!.textContent).toContain('l3')
  })

  it('with nothing open, a file that cannot be opened leaves no viewer and no error', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    agentReads('/etc/hosts')
    settle()
    act(() => {
      fileContentCallback!({ path: '/etc/hosts', content: null, language: null, size: null, truncated: false, error: 'Outside the workspace' })
    })
    expect(document.querySelector('.file-browser-viewer')).toBeNull()
    expect(document.body.textContent).not.toContain('Outside the workspace')
  })

  it('a click in the tree pauses follow, and nothing moves until it is resumed', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    fireEvent.click(screen.getByText('README.md'))
    const toggle = screen.getByTestId('follow-toggle')
    expect(toggle.getAttribute('data-follow-state')).toBe('paused')
    expect(toggle.textContent).toContain('paused')
    mockRequestFileContent.mockClear()
    agentReads(`${ROOT}/src/a.ts`)
    settle()
    expect(mockRequestFileContent).not.toHaveBeenCalled()

    fireEvent.click(toggle)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
    settle()
    expect(mockRequestFileContent, 'resume does not jump back to the old call').not.toHaveBeenCalled()
    agentReads(`${ROOT}/src/b.ts`)
    settle()
    expect(mockRequestFileContent).toHaveBeenCalledTimes(1)
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/b.ts`)
  })

  it('scrolling the viewer by hand pauses follow', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    agentReads(`${ROOT}/src/a.ts`)
    settle()
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`)) })
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
    fireEvent.wheel(document.querySelector('.file-viewer-content')!)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('paused')
  })

  it('opening a file from quick-open or go-to-definition pauses follow', () => {
    followOn()
    const { rerender } = render(<FileBrowserPanel />)
    loadTree()
    mockPendingOpen = { sessionId: 's1', path: `${ROOT}/src/def.ts`, line: 9, nonce: 1 }
    rerender(<FileBrowserPanel />)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('paused')
  })

  it('a pending open the panel never acted on (quick-open from another view) opens the file and pauses follow, even at mount', () => {
    followOn()
    mockPendingOpen = { sessionId: 's1', path: `${ROOT}/src/def.ts`, line: 2, nonce: 7 }
    render(<FileBrowserPanel />)
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/def.ts`)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('paused')
  })

  it('a pending open the panel already acted on (left the Files view and came back) does not pause follow', () => {
    followOn()
    mockPendingOpen = { sessionId: 's1', path: `${ROOT}/src/def.ts`, nonce: 7 }
    const first = render(<FileBrowserPanel />)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('paused')
    first.unmount()
    useFollowModeStore.setState({ enabled: true, paused: false })
    render(<FileBrowserPanel />)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
  })

  it('a pending open already acted on is not applied again when the Files view comes back', () => {
    followOn()
    mockPendingOpen = { sessionId: 's1', path: `${ROOT}/src/a.ts`, nonce: 3 }
    const first = render(<FileBrowserPanel />)
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/a.ts`)
    loadTree()
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`)) })
    fireEvent.click(screen.getByTestId('follow-toggle')) // resume from the quick-open pause
    agentReads(`${ROOT}/src/b.ts`)
    settle()
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/b.ts`)) })
    expect(mockSessionStates.s1.selectedFilePath).toBe(`${ROOT}/src/b.ts`)
    first.unmount()
    // Back to the Files view with the SAME pending open still in the store.
    render(<FileBrowserPanel />)
    expect(mockSessionStates.s1.selectedFilePath).toBe(`${ROOT}/src/b.ts`)
    expect(document.querySelector('.file-viewer-path')!.textContent).toBe('b.ts')
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
  })

  it.each([
    ['an absolute path', `${ROOT}/src/a.ts`],
    ['a relative path', 'src/a.ts'],
    ['a ./ relative path', './src/a.ts'],
  ])('marks the tree row for %s', (_label, path) => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    mockRequestFileContent.mockClear()
    agentReads(path)
    settle()
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/a.ts`)
    act(() => {
      fileBrowserCallback!({
        path: `${ROOT}/src`, parentPath: ROOT,
        entries: [{ name: 'a.ts', isDirectory: false, size: 3 }], error: null,
      })
    })
    const row = screen.getByRole('treeitem', { name: /a\.ts/ })
    expect(row.getAttribute('aria-selected')).toBe('true')
  })

  it('an edit of the file that is already open reads it again and keeps the old text up until the reply', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    agentReads(`${ROOT}/src/a.ts`)
    settle()
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`, 'old1\nold2')) })
    mockRequestFileContent.mockClear()
    agentCalls('Edit', `${ROOT}/src/a.ts`)
    settle()
    expect(mockRequestFileContent).toHaveBeenCalledTimes(1)
    expect(mockRequestFileContent).toHaveBeenCalledWith(`${ROOT}/src/a.ts`)
    expect(document.querySelector('.file-viewer-code')!.textContent).toContain('old1')
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`, 'new1\nnew2')) })
    expect(document.querySelector('.file-viewer-code')!.textContent).toContain('new1')
    expect(document.querySelector('.file-viewer-code')!.textContent).not.toContain('old1')
  })

  it('a failed re-read after an edit changes nothing', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    agentReads(`${ROOT}/src/a.ts`)
    settle()
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`, 'old1\nold2')) })
    agentCalls('Write', `${ROOT}/src/a.ts`)
    settle()
    act(() => {
      fileContentCallback!({ path: `${ROOT}/src/a.ts`, content: null, language: null, size: null, truncated: false, error: 'File not found' })
    })
    expect(document.querySelector('.file-viewer-error')).toBeNull()
    expect(document.querySelector('.file-viewer-code')!.textContent).toContain('old1')
  })

  it('a read of the file that is already open does not read it again', () => {
    followOn()
    render(<FileBrowserPanel />)
    loadTree()
    agentReads(`${ROOT}/src/a.ts`)
    settle()
    act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`)) })
    mockRequestFileContent.mockClear()
    agentReads(`${ROOT}/src/a.ts`)
    settle()
    expect(mockRequestFileContent).not.toHaveBeenCalled()
  })

  it('keeps the line of a follow to the file that is open but still loading', () => {
    const prev = (Element.prototype as any).scrollIntoView
    ;(Element.prototype as any).scrollIntoView = vi.fn()
    try {
      followOn()
      render(<FileBrowserPanel />)
      loadTree()
      agentReads(`${ROOT}/src/a.ts`)
      settle()
      agentReads(`${ROOT}/src/a.ts`, { offset: 4 })
      settle()
      act(() => { fileContentCallback!(contentReplies(`${ROOT}/src/a.ts`)) })
      act(() => { vi.advanceTimersByTime(10) })
      expect(document.querySelector('[data-line="4"]')!.classList.contains('file-viewer-line--active')).toBe(true)
    } finally {
      ;(Element.prototype as any).scrollIntoView = prev
    }
  })

  describe('manual navigation inside the open file pauses follow', () => {
    function openFollowedFile() {
      followOn()
      render(<FileBrowserPanel />)
      loadTree()
      agentReads(`${ROOT}/README.md`)
      settle()
      act(() => { fileContentCallback!(contentReplies(`${ROOT}/README.md`)) })
      expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
    }
    const state = () => screen.getByTestId('follow-toggle').getAttribute('data-follow-state')

    it('touch', () => {
      openFollowedFile()
      fireEvent.touchMove(document.querySelector('.file-viewer-content')!)
      expect(state()).toBe('paused')
    })

    it('pointer down', () => {
      openFollowedFile()
      fireEvent.pointerDown(document.querySelector('.file-viewer-content')!)
      expect(state()).toBe('paused')
    })

    it.each(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '])('keyboard reading: %j', (key) => {
      openFollowedFile()
      fireEvent.keyDown(document.querySelector('.file-viewer-content')!, { key })
      expect(state()).toBe('paused')
    })

    it('keyboard reading: Shift+Space', () => {
      openFollowedFile()
      fireEvent.keyDown(document.querySelector('.file-viewer-content')!, { key: ' ', shiftKey: true })
      expect(state()).toBe('paused')
    })

    it('Tab, a bare modifier and Ctrl, Meta or Alt chords do not pause', () => {
      openFollowedFile()
      const viewer = document.querySelector('.file-viewer-content')!
      fireEvent.keyDown(viewer, { key: 'Tab' })
      fireEvent.keyDown(viewer, { key: 'Shift', shiftKey: true })
      fireEvent.keyDown(viewer, { key: 'Control', ctrlKey: true })
      fireEvent.keyDown(viewer, { key: 'ArrowDown', ctrlKey: true })
      fireEvent.keyDown(viewer, { key: 'Home', metaKey: true })
      fireEvent.keyDown(viewer, { key: 'End', altKey: true })
      expect(state()).toBe('on')
    })

    // #9743 — the viewer is a keyboard tab stop (WebKit does not make a scroll area focusable by
    // itself). jsdom has no engine focus rules, so this pins the attributes the engines read; the
    // real-browser Tab walk is scripts/files-layout.test.mjs.
    it('the viewer body is a named, focusable region', () => {
      openFollowedFile()
      const viewer = document.querySelector('.file-viewer-content') as HTMLElement
      expect(viewer.getAttribute('tabindex')).toBe('0')
      expect(viewer.getAttribute('role')).toBe('region')
      expect(viewer.getAttribute('aria-label')).toContain('README.md')
      expect(screen.getByRole('region', { name: /README\.md/ })).toBe(viewer)
    })

    it('focusing the viewer, or scrolling it from code, does not pause Follow', () => {
      openFollowedFile()
      const viewer = document.querySelector('.file-viewer-content') as HTMLElement
      act(() => { viewer.focus() })
      expect(document.activeElement).toBe(viewer)
      fireEvent.focus(viewer)
      fireEvent.scroll(viewer)
      expect(state()).toBe('on')
    })

    it('with Follow off a key leaves the toggle untouched', () => {
      render(<FileBrowserPanel />)
      loadTree()
      fireEvent.click(screen.getByText('README.md'))
      act(() => { fileContentCallback!(contentReplies(`${ROOT}/README.md`)) })
      fireEvent.keyDown(document.querySelector('.file-viewer-content')!, { key: 'PageDown' })
      expect(state()).toBe('off')
    })

    it('closing the file', () => {
      openFollowedFile()
      fireEvent.click(screen.getByLabelText('Close file'))
      expect(state()).toBe('paused')
    })

    it('a pick in the symbol panel', () => {
      const prev = (Element.prototype as any).scrollIntoView
      ;(Element.prototype as any).scrollIntoView = vi.fn()
      try {
        mockSymbols = { path: 'README.md', symbols: [{ name: 'foo', kind: 'function', line: 2, exported: true }] }
        openFollowedFile()
        fireEvent.click(screen.getByTestId('symbol-item-foo'))
        expect(state()).toBe('paused')
      } finally {
        ;(Element.prototype as any).scrollIntoView = prev
      }
    })
  })
})
