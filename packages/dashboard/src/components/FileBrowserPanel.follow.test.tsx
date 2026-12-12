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
    symbols: null,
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

import { FileBrowserPanel } from './FileBrowserPanel'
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

function agentReads(path: string, extra: Record<string, unknown> = {}) {
  act(() => {
    publishToolCall({ sessionId: 's1', toolUseId: `tu-${path}-${Math.random()}`, tool: 'Read', input: { file_path: path, ...extra } })
  })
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

  it('a file that cannot be opened puts the previous file back and shows no error', () => {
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
    expect(document.querySelector('.file-viewer-error')).toBeNull()
    expect(document.body.textContent).not.toContain('File not found')
    expect(mockRequestFileContent).toHaveBeenLastCalledWith(`${ROOT}/README.md`)
    expect(mockSessionStates.s1.selectedFilePath).toBe(`${ROOT}/README.md`)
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
    mockPendingOpen = { path: `${ROOT}/src/def.ts`, line: 9, nonce: 1 }
    rerender(<FileBrowserPanel />)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('paused')
  })

  it('a stale pending open present at mount does not pause follow', () => {
    followOn()
    mockPendingOpen = { path: `${ROOT}/src/old.ts`, nonce: 4 }
    render(<FileBrowserPanel />)
    expect(screen.getByTestId('follow-toggle').getAttribute('data-follow-state')).toBe('on')
  })
})
