/**
 * Sidebar component tests (#1102)
 */
import type React from 'react'
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest'
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react'
import * as fs from 'fs'
import * as path from 'path'
import { Sidebar, type SidebarProps, type RepoNode } from './Sidebar'
import { overlayLiveUsage } from '../store/live-usage'
import type { ConnectedClient } from '../store/types'
import type { ConversationSummary, CumulativeUsage, SessionInfo } from '@chroxy/store-core'
import { getProviderInfo } from '@chroxy/store-core'
import { DEFAULT_PROVIDER } from '@chroxy/protocol'
import { FALLBACK_TREE_FLOOR } from './useSidebarTreeFlow'

// #7793 — mutable so tests can arm live `sessionStates[id].cumulativeUsage`
// values (the session_usage-patched slice) independently of the `sessions`
// prop (the session_list snapshot). Empty by default so every existing test
// in this file (which never sets it) sees the pre-#7793 behavior of no live
// overlay.
let mockSessionStates: Record<string, unknown> = {}

// Mock the connection store (used by ServerPicker inside Sidebar)
vi.mock('../store/connection', () => ({
  useConnectionStore: (selector: (s: Record<string, unknown>) => unknown) => {
    const store = {
      serverRegistry: [],
      activeServerId: null,
      connectionPhase: 'disconnected',
      addServer: vi.fn(),
      removeServer: vi.fn(),
      switchServer: vi.fn(),
      sessionStates: mockSessionStates,
      sessions: makeRepos()[0]!.activeSessions,
    }
    return selector(store)
  },
}))

afterEach(() => {
  cleanup()
  mockSessionStates = {}
})

const noop = vi.fn()

function makeClients(n: number): ConnectedClient[] {
  return Array.from({ length: n }, (_, i) => ({
    clientId: `c${i}`,
    deviceName: `Device ${i}`,
    deviceType: 'desktop' as const,
    platform: 'macos',
    isSelf: i === 0,
  }))
}

function makeRepos(overrides?: Partial<RepoNode>[]): RepoNode[] {
  const defaults: RepoNode[] = [
    {
      path: '/home/user/projects/api',
      name: 'api',
      source: 'auto',
      exists: true,
      activeSessions: [
        { sessionId: 's1', name: 'Backend', isBusy: true },
        { sessionId: 's2', name: 'Tests', isBusy: false },
      ],
      resumableSessions: [
        { conversationId: 'c1', preview: 'Fix auth bug', modifiedAt: '2026-03-01' },
      ],
    },
    {
      path: '/home/user/projects/web',
      name: 'web',
      source: 'manual',
      exists: true,
      activeSessions: [],
      resumableSessions: [],
    },
  ]
  if (!overrides) return defaults
  return defaults.map((r, i) => ({ ...r, ...overrides[i] }))
}

function renderSidebar(props: Partial<SidebarProps> = {}) {
  const defaultProps: SidebarProps = {
    repos: makeRepos(),
    activeSessionId: 's1',
    isOpen: true,
    width: 240,
    filter: '',
    serverStatus: 'connected',
    tunnelUrl: null,
    connectedClients: [],
    activePrimaryClientId: null,
    onFilterChange: noop,
    onSessionClick: noop,
    onResumeSession: noop,
    onNewSession: noop,
    onToggle: noop,
    onContextMenu: noop,
  }
  return render(<Sidebar {...defaultProps} {...props} />)
}

describe('Sidebar', () => {
  it('Needs you identifies the active session without repeating question text or turning crashes into retries', () => {
    mockSessionStates = {
      s1: { messages: [{ type: 'prompt', toolUseId: 'q', content: 'Sample question' }], isPlanPending: true },
      s2: { health: 'crashed' },
    }
    const onSessionClick = vi.fn()
    renderSidebar({ onSessionClick })
    const list = within(screen.getByRole('navigation', { name: 'Needs you' }))
    expect(list.getByRole('button', { name: 'Open Backend, Question' })).toHaveAttribute('aria-current', 'true')
    expect(list.queryByText(/Plan approval/)).toBeNull()
    expect(list.queryByText(/Sample question/)).toBeNull()
    fireEvent.click(list.getByRole('button', { name: 'Open Tests, Crashed' }))
    expect(onSessionClick).toHaveBeenCalledExactlyOnceWith('s2')
  })

  it('Needs you opens the selected session without touching the tree order or answering, and expires without a frame', () => {
    vi.useFakeTimers()
    try {
      const onSessionClick = vi.fn()
      const prompt = { id: 'p', type: 'prompt', requestId: 'request', expiresAt: Date.now() + 500 }
      mockSessionStates = { s2: { messages: [prompt, prompt] } }
      renderSidebar({ onSessionClick })
      const list = within(screen.getByRole('navigation', { name: 'Needs you' }))
      expect(list.getAllByRole('button')).toHaveLength(1)
      fireEvent.click(list.getByRole('button', { name: 'Open Tests, Permission' }))
      expect(onSessionClick).toHaveBeenCalledExactlyOnceWith('s2')
      expect(prompt).not.toHaveProperty('answered')
      expect(screen.getByTestId('session-item-s1')).toHaveAttribute('aria-selected', 'true')
      act(() => vi.advanceTimersByTime(500))
      expect(screen.queryByRole('navigation', { name: 'Needs you' })).toBeNull()
      expect(screen.getAllByTestId(/^session-item-/).map(n => n.dataset.testid)).toEqual(['session-item-s1', 'session-item-s2'])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])('#9651: search uses the full conversation history even for a hit outside the visible rows (inUse=%s)', (inUse) => {
    const onResumeSession = vi.fn()
    const onViewConversation = vi.fn()
    const conversation: ConversationSummary = {
      conversationId: 'search-only', project: '/old/project', projectName: 'old', cwd: '/old/project',
      modifiedAt: '2026-12-01', modifiedAtMs: 1, sizeBytes: 1, preview: 'Older conversation',
      provider: 'claude', inUse, inUseBy: 'cli',
    }
    renderSidebar({
      conversationHistory: [conversation],
      searchResults: [{ ...conversation, snippet: 'Matching text', matchCount: 1 }],
      searchQuery: 'Matching', searchConversations: vi.fn(), clearSearchResults: vi.fn(),
      onResumeSession, onViewConversation,
    })
    fireEvent.click(screen.getByRole('option'))
    expect(inUse ? onViewConversation : onResumeSession).toHaveBeenCalledExactlyOnceWith('search-only', '/old/project', ...(inUse ? ['claude'] : []))
    expect(inUse ? onResumeSession : onViewConversation).not.toHaveBeenCalled()
  })

  it('renders repo names', () => {
    renderSidebar()
    expect(screen.getByText('api')).toBeInTheDocument()
    expect(screen.getByText('web')).toBeInTheDocument()
  })

  it('shows active sessions under repo', () => {
    renderSidebar()
    expect(screen.getByText('Backend')).toBeInTheDocument()
    expect(screen.getByText('Tests')).toBeInTheDocument()
  })

  it('marks busy sessions with indicator', () => {
    renderSidebar()
    const busyItem = screen.getByTestId('session-item-s1')
    expect(busyItem.querySelector('.sidebar-session-dot.status-working')).toBeInTheDocument()
  })

  it('marks active session with highlight', () => {
    renderSidebar()
    const activeItem = screen.getByTestId('session-item-s1')
    expect(activeItem).toHaveClass('active')
  })

  it('shows resumable sessions', () => {
    renderSidebar()
    expect(screen.getByText('Fix auth bug')).toBeInTheDocument()
  })

  it('calls onSessionClick when active session clicked', () => {
    const onSessionClick = vi.fn()
    renderSidebar({ onSessionClick })
    fireEvent.click(screen.getByTestId('session-item-s2'))
    expect(onSessionClick).toHaveBeenCalledWith('s2')
  })

  // #8867: the Archived section sits below the project tree, outside it.
  it('renders the Archived section after the project tree when open, and not when collapsed', () => {
    const { container, unmount } = renderSidebar()
    const tree = container.querySelector('.sidebar-tree') as HTMLElement
    const toggle = screen.getByTestId('sidebar-archived-toggle')
    expect(tree.contains(toggle)).toBe(false)
    expect(Boolean(tree.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    unmount()
    renderSidebar({ isOpen: false })
    expect(screen.queryByTestId('sidebar-archived-toggle')).toBeNull()
  })

  // #8872: a session whose provider start has not settled is listed but not
  // openable — a restore whose start rejects is re-parked, and opening it in
  // the meantime landed on "Session not found".
  describe('starting session (#8872)', () => {
    function renderWithStarting(onSessionClick: (id: string) => void) {
      const repos = makeRepos([{
        activeSessions: [
          { sessionId: 's1', name: 'Backend', isBusy: false },
          { sessionId: 's2', name: 'Restoring', isBusy: false, starting: true },
        ],
      }])
      return renderSidebar({ repos, onSessionClick })
    }

    it('renders the row as disabled with a starting dot', () => {
      renderWithStarting(vi.fn())
      const row = screen.getByTestId('session-item-s2')
      expect(row).toHaveAttribute('aria-disabled', 'true')
      expect(row).toHaveClass('starting')
      expect(row.querySelector('.sidebar-session-dot.status-starting')).toBeInTheDocument()
      // CONTROL: an ordinary row carries none of it.
      expect(screen.getByTestId('session-item-s1')).not.toHaveAttribute('aria-disabled')
    })

    // #8222: the row says it is starting, in words, and is described by the full sentence.
    it('says Starting…, its name carries the sentence once with no duplicate description, and all of it goes when the start settles', () => {
      const startingRepos = makeRepos([{
        activeSessions: [
          { sessionId: 's1', name: 'Backend', isBusy: false },
          { sessionId: 's2', name: 'Restoring', isBusy: false, starting: true },
        ],
      }])
      const { rerender } = renderSidebar({ repos: startingRepos })
      const row = screen.getByTestId('session-item-s2')
      expect(screen.getByTestId('sidebar-starting-s2')).toHaveTextContent('Starting…')
      // The sentence reaches assistive technology once: in the name (the status dot's
      // label, read from the row's content), not also in the description.
      const sentence = 'Session starting — not ready to open yet'
      expect(row).toHaveAccessibleName(new RegExp(sentence))
      expect(row).toHaveAccessibleName(expect.not.stringMatching(new RegExp(`${sentence}[\\s\\S]*${sentence}`)))
      expect(row).not.toHaveAccessibleDescription(expect.stringContaining(sentence))
      expect(row).toHaveAccessibleName(expect.not.stringContaining('Starting…'))
      expect(row.querySelector('.sidebar-session-dot')).toHaveAttribute('aria-label', 'Session starting — not ready to open yet')
      // CONTROL: an ordinary row has none of it.
      expect(screen.queryByTestId('sidebar-starting-s1')).toBeNull()
      expect(screen.getByTestId('session-item-s1')).toHaveAccessibleName(expect.not.stringContaining(sentence))

      const settled = makeRepos([{
        activeSessions: [
          { sessionId: 's1', name: 'Backend', isBusy: false },
          { sessionId: 's2', name: 'Restoring', isBusy: false },
        ],
      }])
      rerender(<Sidebar {...({ repos: settled, activeSessionId: 's1', isOpen: true, width: 240, filter: '', serverStatus: 'connected', tunnelUrl: null, connectedClients: [], activePrimaryClientId: null, onFilterChange: noop, onSessionClick: noop, onResumeSession: noop, onNewSession: noop, onToggle: noop, onContextMenu: noop } as SidebarProps)} />)
      expect(screen.queryByTestId('sidebar-starting-s2')).toBeNull()
      expect(screen.getByTestId('session-item-s2')).toHaveAccessibleName(expect.not.stringContaining(sentence))
    })

    it('does not open on click or Enter, while an ordinary row still does', () => {
      const onSessionClick = vi.fn()
      renderWithStarting(onSessionClick)
      const row = screen.getByTestId('session-item-s2')
      fireEvent.click(row)
      row.focus()
      fireEvent.keyDown(screen.getByRole('tree'), { key: 'Enter' })
      expect(onSessionClick).not.toHaveBeenCalled()

      // CONTROL: the same handler fires for the openable row, so the silence
      // above is the gate and not a dead handler.
      fireEvent.click(screen.getByTestId('session-item-s1'))
      expect(onSessionClick).toHaveBeenCalledWith('s1')
    })
  })

  it('calls onResumeSession when resumable session clicked', () => {
    const onResumeSession = vi.fn()
    renderSidebar({ onResumeSession })
    fireEvent.click(screen.getByTestId('resumable-item-c1'))
    expect(onResumeSession).toHaveBeenCalledWith('c1', undefined, null)
  })

  it('#9546: a Codex resumable row shows its provider and in-use label and views with the provider and cwd (#9649: a held row is not resumed)', () => {
    const onResumeSession = vi.fn()
    const onViewConversation = vi.fn()
    const repos = makeRepos([{ resumableSessions: [{
      conversationId: 'cx1', preview: 'Port parser', modifiedAt: '2026-12-05', cwd: '/home/user/projects/api',
      provider: 'codex', inUseLabel: 'Open in Codex',
    }, {
      conversationId: 'cx2', preview: 'Free thread', modifiedAt: '2026-12-05', cwd: '/home/user/projects/api',
      provider: 'codex', inUseLabel: null,
    }] }])
    renderSidebar({ repos, onResumeSession, onViewConversation })
    expect(screen.getByTestId('resumable-provider-cx1')).toHaveTextContent('Codex')
    expect(screen.getByTestId('resumable-in-use-cx1')).toHaveTextContent('Open in Codex')
    fireEvent.click(screen.getByTestId('resumable-item-cx1'))
    expect(onViewConversation).toHaveBeenCalledWith('cx1', '/home/user/projects/api', 'codex')
    expect(onResumeSession).not.toHaveBeenCalled()
    // A free Codex thread still resumes as Codex.
    fireEvent.click(screen.getByTestId('resumable-item-cx2'))
    expect(onResumeSession).toHaveBeenCalledWith('cx2', '/home/user/projects/api', 'codex')
  })

  it('#7828: a free row whose provider cannot be resumed opens the viewer with its provider and never resumes', () => {
    const onResumeSession = vi.fn()
    const onViewConversation = vi.fn()
    const repos = makeRepos([{ resumableSessions: [{
      conversationId: 'gm1', preview: 'Gemini chat', modifiedAt: '2026-12-05', cwd: '/home/user/projects/api',
      provider: 'gemini', inUseLabel: null,
    }] }])
    renderSidebar({ repos, onResumeSession, onViewConversation })
    fireEvent.click(screen.getByTestId('resumable-item-gm1'))
    expect(onViewConversation).toHaveBeenCalledWith('gm1', '/home/user/projects/api', 'gemini')
    expect(onResumeSession).not.toHaveBeenCalled()
    const dot = screen.getByTestId('resumable-item-gm1').querySelector('.sidebar-resumable-dot')
    expect(dot).toHaveAttribute('title', 'Opens read-only')
    expect(screen.getByTestId('resumable-view-only-gm1')).toHaveTextContent('View only')
  })

  describe('#7828: one id listed under two providers', () => {
    const SAME = { conversationId: 'dup1', modifiedAt: '2026-12-05', cwd: '/home/user/projects/api' }
    const dupRepos = () => makeRepos([{ resumableSessions: [
      { ...SAME, preview: 'Claude copy', provider: 'claude' },
      { ...SAME, preview: 'Codex copy', provider: 'codex' },
    ] }])

    it('both rows render with no duplicate-key warning', () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      renderSidebar({ repos: dupRepos() })
      const warned = spy.mock.calls.some(c => String(c[0]).includes('same key'))
      spy.mockRestore()
      expect(warned).toBe(false)
      expect(screen.getAllByTestId('resumable-item-dup1')).toHaveLength(2)
    })

    it('right-click and the keyboard path each name the row they came from', () => {
      const onContextMenu = vi.fn()
      renderSidebar({ repos: dupRepos(), onContextMenu })
      const [first, second] = screen.getAllByTestId('resumable-item-dup1')
      fireEvent.contextMenu(first!)
      fireEvent.contextMenu(second!)
      fireEvent.keyDown(second!, { key: 'ContextMenu' })
      const targets = onContextMenu.mock.calls.map(c => c[0])
      expect(targets).toEqual([
        { type: 'resumable', conversationId: 'dup1', provider: 'claude' },
        { type: 'resumable', conversationId: 'dup1', provider: 'codex' },
        { type: 'resumable', conversationId: 'dup1', provider: 'codex' },
      ])
    })
  })

  describe('#9649: a resumable row another app holds', () => {
    function renderHeld() {
      const onResumeSession = vi.fn()
      const onViewConversation = vi.fn()
      const repos = makeRepos([{ resumableSessions: [
        { conversationId: 'held1', preview: 'Held', modifiedAt: '2026-12-05', cwd: '/home/user/projects/api', provider: 'codex', inUseLabel: 'Open in Claude app' },
        { conversationId: 'free1', preview: 'Free', modifiedAt: '2026-12-05', cwd: '/home/user/projects/api', provider: null, inUseLabel: null },
      ] }])
      renderSidebar({ repos, onResumeSession, onViewConversation })
      return { onResumeSession, onViewConversation }
    }

    it('click opens the viewer and never resumes; a free row still resumes', () => {
      const { onResumeSession, onViewConversation } = renderHeld()
      fireEvent.click(screen.getByTestId('resumable-item-held1'))
      expect(onViewConversation).toHaveBeenCalledWith('held1', '/home/user/projects/api', 'codex')
      expect(onResumeSession).not.toHaveBeenCalled()

      fireEvent.click(screen.getByTestId('resumable-item-free1'))
      expect(onResumeSession).toHaveBeenCalledWith('free1', '/home/user/projects/api', null)
      expect(onViewConversation).toHaveBeenCalledTimes(1)
    })

    it('Enter on the focused row opens the viewer and never resumes; Enter on a free row resumes', () => {
      const { onResumeSession, onViewConversation } = renderHeld()
      screen.getByTestId('resumable-item-held1').focus()
      fireEvent.keyDown(screen.getByRole('tree'), { key: 'Enter' })
      expect(onViewConversation).toHaveBeenCalledWith('held1', '/home/user/projects/api', 'codex')
      expect(onResumeSession).not.toHaveBeenCalled()

      screen.getByTestId('resumable-item-free1').focus()
      fireEvent.keyDown(screen.getByRole('tree'), { key: 'Enter' })
      expect(onResumeSession).toHaveBeenCalledWith('free1', '/home/user/projects/api', null)
    })
  })

  it('#5200: shows a Control Room launcher in the panel slot that calls onOpenControlRoom', () => {
    const onOpenControlRoom = vi.fn()
    renderSidebar({ onOpenControlRoom })
    const launcher = screen.getByTestId('sidebar-panel-slot-launcher-control-room')
    expect(launcher).toBeInTheDocument()
    fireEvent.click(launcher)
    expect(onOpenControlRoom).toHaveBeenCalledTimes(1)
  })

  it('#5200: no Control Room launcher when onOpenControlRoom is not provided', () => {
    renderSidebar()
    expect(screen.queryByTestId('sidebar-panel-slot-launcher-control-room')).toBeNull()
  })

  it('calls onNewSession when new session button clicked', () => {
    const onNewSession = vi.fn()
    renderSidebar({ onNewSession })
    fireEvent.click(screen.getByTestId('sidebar-new-session-/home/user/projects/api'))
    expect(onNewSession).toHaveBeenCalledWith('/home/user/projects/api')
  })

  it('renders filter input', () => {
    renderSidebar({ filter: 'api' })
    const input = screen.getByPlaceholderText('Filter...')
    expect(input).toHaveValue('api')
  })

  // #8385 — a filled filter box must not turn the stale-bundle auto-reload into the
  // persistent banner; a real form input beside it still does.
  it('a filled filter box does not count as unsaved work', async () => {
    const { hasUnsavedWork } = await import('../utils/unsaved-work')
    renderSidebar({ filter: 'api' })
    expect(screen.getByPlaceholderText('Filter...')).toHaveValue('api')
    expect(hasUnsavedWork()).toBe(false)
    const real = document.createElement('input')
    real.type = 'text'
    real.value = 'half-filled'
    document.body.appendChild(real)
    try {
      expect(hasUnsavedWork()).toBe(true)
    } finally {
      real.remove()
    }
  })

  it('calls onFilterChange on input', () => {
    const onFilterChange = vi.fn()
    renderSidebar({ onFilterChange })
    const input = screen.getByPlaceholderText('Filter...')
    fireEvent.change(input, { target: { value: 'web' } })
    expect(onFilterChange).toHaveBeenCalledWith('web')
  })

  it('hides repos that do not match filter', () => {
    renderSidebar({ filter: 'web' })
    expect(screen.queryByText('api')).not.toBeInTheDocument()
    expect(screen.getByText('web')).toBeInTheDocument()
  })

  it('filters sessions within a matching repo', () => {
    renderSidebar({ filter: 'Backend' })
    // api repo should show (has matching session)
    expect(screen.getByText('api')).toBeInTheDocument()
    // Backend matches, Tests does not
    expect(screen.getByText('Backend')).toBeInTheDocument()
    expect(screen.queryByText('Tests')).not.toBeInTheDocument()
  })

  it('shows server status in footer', () => {
    renderSidebar({ serverStatus: 'connected' })
    expect(screen.getByTestId('sidebar-footer')).toHaveTextContent('Running')
  })

  it('shows tunnel URL in footer when available', () => {
    renderSidebar({ tunnelUrl: 'https://my-tunnel.trycloudflare.com' })
    expect(screen.getByTestId('sidebar-footer')).toHaveTextContent('my-tunnel.trycloudflare.com')
  })

  it('shows the shared-session viewer count in the footer', () => {
    renderSidebar({ connectedClients: makeClients(3) })
    // ≥2 devices → interactive chip showing the device count.
    expect(screen.getByTestId('sidebar-footer')).toHaveTextContent('3')
    expect(screen.getByTestId('viewers-indicator')).toBeInTheDocument()
  })

  // #5183 — the Running indicator is surfaced on the left projects/explorer
  // header (in addition to the footer), reusing the serverStatus signal.
  it('shows Running indicator on the projects header when connected', () => {
    renderSidebar({ serverStatus: 'connected' })
    const header = screen.getByTestId('sidebar-projects-header')
    expect(header).toHaveTextContent('Running')
    const dot = screen.getByTestId('sidebar-projects-status-dot')
    expect(dot).toHaveClass('connected')
  })

  it('shows Reconnecting on the projects header when reconnecting', () => {
    renderSidebar({ serverStatus: 'reconnecting' })
    const header = screen.getByTestId('sidebar-projects-header')
    expect(header).toHaveTextContent('Reconnecting')
    expect(screen.getByTestId('sidebar-projects-status-dot')).toHaveClass('reconnecting')
  })

  it('shows Stopped on the projects header when disconnected', () => {
    renderSidebar({ serverStatus: 'disconnected' })
    const header = screen.getByTestId('sidebar-projects-header')
    expect(header).toHaveTextContent('Stopped')
    expect(header).not.toHaveTextContent('Running')
    expect(screen.getByTestId('sidebar-projects-status-dot')).toHaveClass('disconnected')
  })

  it('renders collapsed state when isOpen is false', () => {
    renderSidebar({ isOpen: false })
    const sidebar = screen.getByTestId('sidebar')
    expect(sidebar).toHaveClass('collapsed')
  })

  it('calls onToggle when toggle button clicked', () => {
    const onToggle = vi.fn()
    renderSidebar({ onToggle })
    fireEvent.click(screen.getByTestId('sidebar-toggle'))
    expect(onToggle).toHaveBeenCalled()
  })

  it('collapses repo when header clicked', () => {
    renderSidebar()
    // Click the api repo header to collapse
    fireEvent.click(screen.getByTestId('repo-header-/home/user/projects/api'))
    // Sessions should be hidden
    expect(screen.queryByText('Backend')).not.toBeInTheDocument()
  })

  it('expands collapsed repo when header clicked again', () => {
    renderSidebar()
    const header = screen.getByTestId('repo-header-/home/user/projects/api')
    // Collapse
    fireEvent.click(header)
    expect(screen.queryByText('Backend')).not.toBeInTheDocument()
    // Expand
    fireEvent.click(header)
    expect(screen.getByText('Backend')).toBeInTheDocument()
  })

  it('fires onContextMenu on repo header right-click', () => {
    const onContextMenu = vi.fn()
    renderSidebar({ onContextMenu })
    const header = screen.getByTestId('repo-header-/home/user/projects/api')
    fireEvent.contextMenu(header)
    expect(onContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'repo' }),
      expect.anything(),
    )
  })

  it('fires onContextMenu on session right-click', () => {
    const onContextMenu = vi.fn()
    renderSidebar({ onContextMenu })
    fireEvent.contextMenu(screen.getByTestId('session-item-s1'))
    expect(onContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session' }),
      expect.anything(),
    )
  })

  // ARIA tree roles (#1375)
  it('has role="tree" on the tree container', () => {
    renderSidebar()
    expect(screen.getByRole('tree')).toBeInTheDocument()
  })

  it('has role="treeitem" on repo headers', () => {
    renderSidebar()
    const treeitems = screen.getAllByRole('treeitem')
    expect(treeitems.length).toBeGreaterThanOrEqual(2) // at least 2 repos
  })

  it('sets aria-expanded on repo treeitems', () => {
    renderSidebar()
    const apiRepo = screen.getByTestId('repo-header-/home/user/projects/api').closest('[role="treeitem"]')
    expect(apiRepo).toHaveAttribute('aria-expanded', 'true')
    // Collapse it
    fireEvent.click(screen.getByTestId('repo-header-/home/user/projects/api'))
    expect(apiRepo).toHaveAttribute('aria-expanded', 'false')
  })

  it('sets aria-selected on active session treeitem', () => {
    renderSidebar({ activeSessionId: 's1' })
    const sessionItem = screen.getByTestId('session-item-s1')
    expect(sessionItem).toHaveAttribute('aria-selected', 'true')
    const otherItem = screen.getByTestId('session-item-s2')
    expect(otherItem).toHaveAttribute('aria-selected', 'false')
  })

  it('sets aria-selected=false on resumable session treeitems', () => {
    renderSidebar()
    const resumableItem = screen.getByTestId('resumable-item-c1')
    expect(resumableItem).toHaveAttribute('aria-selected', 'false')
  })

  it('has role="group" on session children container', () => {
    renderSidebar()
    const groups = screen.getByRole('tree').querySelectorAll('[role="group"]')
    expect(groups.length).toBeGreaterThanOrEqual(1)
  })

  it('auto-expands collapsed repos when filter matches children (#1376)', () => {
    const { rerender } = renderSidebar()
    // Collapse the api repo
    fireEvent.click(screen.getByTestId('repo-header-/home/user/projects/api'))
    expect(screen.queryByText('Backend')).not.toBeInTheDocument()

    // Set a filter matching a child session — should auto-expand
    const props: SidebarProps = {
      repos: makeRepos(),
      activeSessionId: 's1',
      isOpen: true,
      width: 240,
      filter: 'Backend',
      serverStatus: 'connected',
      tunnelUrl: null,
      connectedClients: [],
      activePrimaryClientId: null,
      onFilterChange: noop,
      onSessionClick: noop,
      onResumeSession: noop,
      onNewSession: noop,
      onToggle: noop,
      onContextMenu: noop,
    }
    rerender(<Sidebar {...props} />)
    expect(screen.getByText('Backend')).toBeInTheDocument()

    // Clear filter — collapsed state should be restored
    rerender(<Sidebar {...props} filter="" />)
    expect(screen.queryByText('Backend')).not.toBeInTheDocument()
  })

  it('hides the viewer indicator when server is disconnected', () => {
    renderSidebar({ serverStatus: 'disconnected', connectedClients: makeClients(2) })
    expect(screen.queryByTestId('viewers-indicator')).not.toBeInTheDocument()
    expect(screen.queryByTestId('viewers-indicator-solo')).not.toBeInTheDocument()
  })

  it('shows the solo client count when only one device is connected', () => {
    renderSidebar({ serverStatus: 'connected', connectedClients: makeClients(1) })
    expect(screen.getByTestId('viewers-indicator-solo')).toHaveTextContent('1 client')
  })

  it('shows Stopped label when server is disconnected', () => {
    renderSidebar({ serverStatus: 'disconnected' })
    expect(screen.getByTestId('sidebar-footer')).toHaveTextContent('Stopped')
  })

  it('shows Running label when server is connected', () => {
    renderSidebar({ serverStatus: 'connected' })
    expect(screen.getByTestId('sidebar-footer')).toHaveTextContent('Running')
  })

  // #4372: a11y — focus the right-clicked sidebar row before opening the
  // SessionContextMenu so unmount focus-restoration lands back on the row
  // (a right-click does not move focus by default).
  describe('right-click focus on sidebar rows (#4372)', () => {
    it('renders session rows with tabIndex (focusable)', () => {
      renderSidebar()
      // The active session row owns tabIndex=0; others sit at -1 (roving
      // tabindex). What matters for #4372 is that the row is *focusable*
      // (tabIndex is set, not absent), so the App handler's .focus() call
      // can actually move focus to it.
      const row = screen.getByTestId('session-item-s1')
      expect(row).toHaveAttribute('tabindex')
      expect(Number(row.getAttribute('tabindex'))).toBeGreaterThanOrEqual(-1)
    })

    it('renders repo header rows with tabIndex (focusable)', () => {
      renderSidebar()
      const repoTreeitem = screen
        .getByTestId('repo-header-/home/user/projects/api')
        .closest('[role="treeitem"]')
      expect(repoTreeitem).not.toBeNull()
      expect(repoTreeitem).toHaveAttribute('tabindex')
    })

    it('renders resumable rows with tabIndex (focusable)', () => {
      renderSidebar()
      const row = screen.getByTestId('resumable-item-c1')
      expect(row).toHaveAttribute('tabindex')
    })

    it('passes the right-clicked row as event.currentTarget to onContextMenu', () => {
      // The App-level handler will call event.currentTarget.focus() before
      // opening the menu. We assert that the event handed to onContextMenu
      // has the *row* (the element bound to the listener) as currentTarget,
      // not some descendant — otherwise focusing currentTarget would target
      // an unfocusable child. NB: React pools the event after the handler
      // returns, so we must read currentTarget synchronously inside the
      // listener.
      let observed: EventTarget | null = null
      const onContextMenu = vi.fn((_target, event: React.MouseEvent) => {
        observed = event.currentTarget
      })
      renderSidebar({ onContextMenu })
      const row = screen.getByTestId('session-item-s1')
      fireEvent.contextMenu(row)
      expect(onContextMenu).toHaveBeenCalledTimes(1)
      expect(observed).toBe(row)
    })

    it('focuses the row when the App-style handler runs on right-click', () => {
      // Simulates the App-side handler (`event.currentTarget.focus()`) and
      // verifies it actually moves document.activeElement to the row. This
      // is the regression guard for #4372: if the row drops tabIndex, this
      // .focus() call becomes a no-op.
      const onContextMenu = vi.fn((_target, event: React.MouseEvent) => {
        if (event.currentTarget instanceof HTMLElement) {
          event.currentTarget.focus()
        }
      })
      renderSidebar({ onContextMenu })
      const row = screen.getByTestId('session-item-s1')
      // Sanity: row is not focused before the right-click.
      expect(document.activeElement).not.toBe(row)
      fireEvent.contextMenu(row)
      expect(document.activeElement).toBe(row)
    })

    // Repo headers are the case the original PR missed: the onContextMenu
    // listener used to be bound to the inner `.sidebar-repo-header` div
    // (no tabIndex, no role) — so event.currentTarget.focus() was a no-op
    // and document.activeElement stayed on <body>. The fix moves the
    // listener up to the outer `.sidebar-repo` treeitem wrapper, which
    // owns the roving tabIndex. This test asserts:
    //   (a) onContextMenu receives the outer treeitem as currentTarget
    //       even when the right-click originates on the inner header,
    //   (b) the App-style `currentTarget.focus()` actually lands focus
    //       on the outer treeitem.
    it('focuses the outer treeitem when the user right-clicks a repo header', () => {
      const observed: { currentTarget: EventTarget | null } = { currentTarget: null }
      const onContextMenu = vi.fn((_target, event: React.MouseEvent) => {
        observed.currentTarget = event.currentTarget
        if (event.currentTarget instanceof HTMLElement) {
          event.currentTarget.focus()
        }
      })
      renderSidebar({ onContextMenu })
      const header = screen.getByTestId('repo-header-/home/user/projects/api')
      const treeitem = header.closest('[role="treeitem"]') as HTMLElement | null
      expect(treeitem).not.toBeNull()
      // Sanity: nothing focused yet.
      expect(document.activeElement).not.toBe(treeitem)
      // Right-click on the inner header — bubbles to the outer treeitem,
      // which is where the listener now lives. currentTarget should be the
      // outer treeitem (not the header), and focus() should land there.
      fireEvent.contextMenu(header)
      expect(onContextMenu).toHaveBeenCalledTimes(1)
      expect(observed.currentTarget).toBe(treeitem)
      expect(document.activeElement).toBe(treeitem)
    })
  })

  // #4392: a11y — invoke the sidebar context menu via keyboard. PR #4369
  // added keyboard nav WITHIN the open menu, #4372 added focus restoration
  // on close. The missing third leg: arrow-key users navigating the
  // sidebar can't OPEN the menu without a mouse. ContextMenu key + Shift+F10
  // (the two platform-standard shortcuts) bound on each treeitem row fix
  // this.
  describe('keyboard invocation of context menu (#4392)', () => {
    // Helper — stub getBoundingClientRect so the synthesized position is
    // deterministic. jsdom returns all-zero rects by default, which is fine
    // for asserting "non-zero / right-edge math is applied" but we want a
    // concrete check that the math used the rect we set.
    function stubRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
      ;(el as HTMLElement).getBoundingClientRect = () => ({
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        x: rect.left,
        y: rect.top,
        toJSON: () => ({}),
      })
    }

    it('opens the menu when ContextMenu key is pressed on a session row', () => {
      const onContextMenu = vi.fn()
      renderSidebar({ onContextMenu })
      const row = screen.getByTestId('session-item-s1')
      stubRect(row, { left: 10, top: 40, width: 200, height: 24 })
      fireEvent.keyDown(row, { key: 'ContextMenu' })
      expect(onContextMenu).toHaveBeenCalledTimes(1)
      expect(onContextMenu).toHaveBeenCalledWith(
        { type: 'session', sessionId: 's1' },
        expect.objectContaining({
          // right-edge center: x = rect.right - 10, y = rect.top + height/2
          clientX: 200,
          clientY: 52,
        }),
      )
    })

    it('opens the menu when Shift+F10 is pressed on the outer repo treeitem', () => {
      const onContextMenu = vi.fn()
      renderSidebar({ onContextMenu })
      const treeitem = screen
        .getByTestId('repo-header-/home/user/projects/api')
        .closest('[role="treeitem"]') as HTMLElement
      stubRect(treeitem, { left: 0, top: 0, width: 240, height: 30 })
      fireEvent.keyDown(treeitem, { key: 'F10', shiftKey: true })
      expect(onContextMenu).toHaveBeenCalledTimes(1)
      expect(onContextMenu).toHaveBeenCalledWith(
        { type: 'repo', path: '/home/user/projects/api' },
        expect.objectContaining({
          clientX: 230,
          clientY: 15,
        }),
      )
    })

    it('opens the menu when Shift+F10 is pressed on a resumable row', () => {
      const onContextMenu = vi.fn()
      renderSidebar({ onContextMenu })
      const row = screen.getByTestId('resumable-item-c1')
      stubRect(row, { left: 0, top: 100, width: 240, height: 24 })
      fireEvent.keyDown(row, { key: 'F10', shiftKey: true })
      expect(onContextMenu).toHaveBeenCalledTimes(1)
      expect(onContextMenu).toHaveBeenCalledWith(
        { type: 'resumable', conversationId: 'c1', provider: null },
        expect.objectContaining({
          clientX: 230,
          clientY: 112,
        }),
      )
    })

    it('does not open the menu on plain F10 (without Shift)', () => {
      const onContextMenu = vi.fn()
      renderSidebar({ onContextMenu })
      const row = screen.getByTestId('session-item-s1')
      fireEvent.keyDown(row, { key: 'F10' })
      expect(onContextMenu).not.toHaveBeenCalled()
    })

    it('does not also fire the tree-level React keydown handler (handleTreeKeyDown)', () => {
      // The row handler calls stopPropagation() so handleTreeKeyDown
      // (bound on the .sidebar-tree wrapper) does not also process the
      // event. We assert this behavior end-to-end by pressing one of the
      // keys handleTreeKeyDown DOES handle — `Enter` — first as a control
      // (no row handler interception → onSessionClick fires via the tree
      // handler's `focused.click()`), then by establishing the keyboard
      // shortcut path. The contract we encode here: pressing ContextMenu
      // on a focused row invokes onContextMenu exactly once and does not
      // trigger onSessionClick (which would happen if Enter leaked).
      const onContextMenu = vi.fn()
      const onSessionClick = vi.fn()
      renderSidebar({ onContextMenu, onSessionClick })
      const row = screen.getByTestId('session-item-s1') as HTMLElement
      row.focus()
      fireEvent.keyDown(row, { key: 'ContextMenu' })
      expect(onContextMenu).toHaveBeenCalledTimes(1)
      // The tree handler does not handle ContextMenu today, so this is
      // belt-and-suspenders, but: if a future change adds ContextMenu to
      // the tree switch and forgets stopPropagation, this fails.
      expect(onSessionClick).not.toHaveBeenCalled()
    })
  })

  describe('stdin forwarding disabled badge (#3567)', () => {
    it('renders the badge on rows whose session has the latched flag', () => {
      const repos: RepoNode[] = [
        {
          path: '/repo',
          name: 'repo',
          source: 'auto',
          exists: true,
          activeSessions: [
            { sessionId: 'broken', name: 'BrokenSession', isBusy: false, stdinForwardingDisabled: true },
            { sessionId: 'healthy', name: 'HealthySession', isBusy: false },
          ],
          resumableSessions: [],
        },
      ]
      renderSidebar({ repos, activeSessionId: 'broken' })
      const badge = screen.getByTestId('sidebar-stdin-disabled-broken')
      expect(badge).toBeInTheDocument()
      // role="img" + aria-label is the dashboard convention for icon-only
      // badges so screen readers reliably announce the state.
      expect(badge).toHaveAttribute('role', 'img')
      expect(badge).toHaveAttribute('aria-label', 'This session can no longer receive messages')
      expect(badge).toHaveAttribute('title', expect.stringContaining('Start a new session'))
      expect(screen.queryByTestId('sidebar-stdin-disabled-healthy')).not.toBeInTheDocument()
    })

    it('omits the badge when the flag is undefined or false', () => {
      const repos: RepoNode[] = [
        {
          path: '/repo',
          name: 'repo',
          source: 'auto',
          exists: true,
          activeSessions: [
            { sessionId: 's1', name: 'Plain', isBusy: false },
            { sessionId: 's2', name: 'NotBroken', isBusy: false, stdinForwardingDisabled: false },
          ],
          resumableSessions: [],
        },
      ]
      renderSidebar({ repos, activeSessionId: 's1' })
      expect(screen.queryByTestId('sidebar-stdin-disabled-s1')).not.toBeInTheDocument()
      expect(screen.queryByTestId('sidebar-stdin-disabled-s2')).not.toBeInTheDocument()
    })
  })

  // #7334 — the sidebar used to suppress the provider badge for the DEFAULT
  // provider (`session.provider !== DEFAULT_PROVIDER`), so a claude-tui
  // session sat with nothing beside it while a claude-cli session next to it
  // showed `CLI` — ambiguous in a mixed-provider setup. The tab (SessionBar)
  // never suppressed this way. Fixed by (a) dropping the DEFAULT_PROVIDER
  // gate so every session with a known provider shows a badge, and (b)
  // routing the label through the same `getProviderInfo` helper SessionBar
  // uses (via `shortenProvider`), so the two surfaces cannot drift apart.
  describe('provider badge (#7334)', () => {
    function repoWithProvider(provider: string | undefined): RepoNode[] {
      return [
        {
          path: '/repo',
          name: 'repo',
          source: 'auto',
          exists: true,
          activeSessions: [{ sessionId: 's1', name: 'Session', isBusy: false, provider }],
          resumableSessions: [],
        },
      ]
    }

    it('shows the badge for a session on the DEFAULT provider (RED on the old suppression)', () => {
      renderSidebar({ repos: repoWithProvider(DEFAULT_PROVIDER), activeSessionId: 's1' })
      const badge = screen.getByTestId('session-item-s1').querySelector('.sidebar-provider-badge')
      expect(badge).toBeInTheDocument()
      expect(badge).toHaveTextContent(getProviderInfo(DEFAULT_PROVIDER).short)
    })

    it('still shows the badge for a non-default provider', () => {
      renderSidebar({ repos: repoWithProvider('claude-cli'), activeSessionId: 's1' })
      const badge = screen.getByTestId('session-item-s1').querySelector('.sidebar-provider-badge')
      expect(badge).toBeInTheDocument()
      expect(badge).toHaveTextContent('CLI')
    })

    it.each(['claude-cli', 'claude-sdk', 'claude-tui', 'docker-byok', 'codex', 'gemini'])(
      'label for %s matches getProviderInfo(...).short — the same derivation SessionBar uses',
      provider => {
        renderSidebar({ repos: repoWithProvider(provider), activeSessionId: 's1' })
        const badge = screen.getByTestId('session-item-s1').querySelector('.sidebar-provider-badge')
        expect(badge).toHaveTextContent(getProviderInfo(provider).short)
      },
    )

    it('renders no badge when the session has no provider', () => {
      renderSidebar({ repos: repoWithProvider(undefined), activeSessionId: 's1' })
      const badge = screen.getByTestId('session-item-s1').querySelector('.sidebar-provider-badge')
      expect(badge).not.toBeInTheDocument()
    })

    it('falls back sensibly for an unknown provider — no empty badge, no "undefined" text', () => {
      renderSidebar({ repos: repoWithProvider('some-unheard-of-provider'), activeSessionId: 's1' })
      const badge = screen.getByTestId('session-item-s1').querySelector('.sidebar-provider-badge')
      expect(badge).toBeInTheDocument()
      expect(badge?.textContent).toBeTruthy()
      expect(badge?.textContent).not.toMatch(/undefined/i)
      expect(badge).toHaveTextContent(getProviderInfo('some-unheard-of-provider').short)
    })
  })
})

// #7793 — the Tokens panel must read the live `sessionStates[id].cumulativeUsage`
// (patched by every `session_usage` event), not just the `session_list`
// snapshot carried in the `sessions` prop. On codex the busy→idle
// `session_list` broadcast races ahead of usage accounting, so the snapshot
// still shows zero for the turn that just completed.
function makeSessionInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: 's1',
    name: 's1',
    cwd: '/tmp',
    type: 'cli',
    hasTerminal: false,
    model: null,
    permissionMode: null,
    isBusy: false,
    createdAt: 0,
    conversationId: null,
    provider: 'codex',
    cumulativeUsage: undefined,
    ...overrides,
  }
}

const ZERO_USAGE: CumulativeUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  costUsd: 0,
  turnsBilled: 0,
}

const LIVE_USAGE: CumulativeUsage = {
  inputTokens: 15153,
  outputTokens: 17,
  cacheReadTokens: 1408,
  cacheCreationTokens: 0,
  costUsd: 0,
  turnsBilled: 1,
}

describe('overlayLiveUsage (pure) (#7793)', () => {
  it('prefers the live value over the snapshot value when a live entry exists', () => {
    const sessions = [makeSessionInfo({ sessionId: 's1', cumulativeUsage: ZERO_USAGE })]
    const out = overlayLiveUsage(sessions, { s1: LIVE_USAGE })
    expect(out[0]!.cumulativeUsage).toEqual(LIVE_USAGE)
  })

  it('falls back to the snapshot value when there is no live entry for that session', () => {
    const sessions = [makeSessionInfo({ sessionId: 's1', cumulativeUsage: ZERO_USAGE })]
    const out = overlayLiveUsage(sessions, {})
    expect(out[0]!.cumulativeUsage).toEqual(ZERO_USAGE)
  })

  it('falls back to the snapshot value when the live entry is null/undefined', () => {
    const sessions = [makeSessionInfo({ sessionId: 's1', cumulativeUsage: ZERO_USAGE })]
    const out = overlayLiveUsage(sessions, { s1: null, s2: undefined })
    expect(out[0]!.cumulativeUsage).toEqual(ZERO_USAGE)
  })

  it('leaves sessions with no live counterpart untouched by identity', () => {
    const sessions = [makeSessionInfo({ sessionId: 's1', cumulativeUsage: ZERO_USAGE })]
    const out = overlayLiveUsage(sessions, { other: LIVE_USAGE })
    expect(out[0]).toBe(sessions[0])
  })
})

describe('Sidebar — Tokens panel reads live session_usage, not just the snapshot (#7793)', () => {
  it('shows the live sessionStates total, not the stale zero session_list snapshot', () => {
    // Simulates the wire order from #7793: the `session_list` snapshot for
    // this turn still carries zero (broadcast on the busy→idle edge before
    // `_trackUsage` ran), but `session_usage` has already patched
    // `sessionStates.s1.cumulativeUsage` with the real totals.
    mockSessionStates = {
      s1: { cumulativeUsage: LIVE_USAGE, mcpServers: [] },
    }
    const sessions = [makeSessionInfo({ sessionId: 's1', provider: 'codex', cumulativeUsage: ZERO_USAGE })]
    renderSidebar({ sessions, activeSessionId: 's1' })
    expect(screen.getByTestId('sidebar-token-view-today-total')).toHaveTextContent('15.2K tokens')
  })

  // FALLBACK REGRESSION GUARD — NOT part of the red proof (#7797 review).
  // The snapshot row here already carries LIVE_USAGE, so pre-#7793 code (which
  // passed `sessions` straight through to SidebarTokenView) renders the same
  // '15.2K tokens'. Revert the whole overlay and this test still passes. It
  // exists only to catch a future change that blanks the snapshot value out
  // when the live map has no entry; the "shows the live sessionStates total"
  // test above (0 -> 15.2K) is the one that cannot pass against pre-fix code.
  it('falls back to the session_list snapshot when no live sessionStates entry exists yet', () => {
    mockSessionStates = {}
    const sessions = [makeSessionInfo({ sessionId: 's1', provider: 'codex', cumulativeUsage: LIVE_USAGE })]
    renderSidebar({ sessions, activeSessionId: 's1' })
    expect(screen.getByTestId('sidebar-token-view-today-total')).toHaveTextContent('15.2K tokens')
  })
})

/**
 * #8886 — on a short window the sidebar's overflow:hidden clipped the server
 * list and footer out of reach. jsdom does no layout, so pin the layout through
 * the REAL components.css cascade (as SidebarArchivedSection.test.tsx does):
 * one scroll column holds every section between the pinned filter and the
 * pinned footer. The live check at 1280x800 and 1280x640 is the geometry proof.
 */
describe('Sidebar — short window: one scroll column, footer pinned (#8886)', () => {
  let style: HTMLStyleElement
  beforeAll(() => {
    style = document.createElement('style')
    style.textContent = fs.readFileSync(path.resolve(__dirname, '../theme/components.css'), 'utf-8')
    document.head.appendChild(style)
  })
  afterAll(() => style.remove())

  function px(value: string): number {
    const m = /^(-?[\d.]+)px$/.exec((value ?? '').trim())
    return m ? Number.parseFloat(m[1]!) : Number.NaN
  }

  it('every section from the Projects header to the server list is inside the scroll column', () => {
    const { container } = renderSidebar()
    const scroll = screen.getByTestId('sidebar-scroll')
    const sections = ['[data-testid="sidebar-projects-header"]', '.sidebar-tree', '[data-testid="sidebar-archived"]', '.sidebar-panel-slot', '.server-picker']
    // Enumerate the roster so a section that fails to render cannot pass vacuously.
    const found = sections.map((sel) => container.querySelector(sel))
    expect(found.map((el, i) => (el ? sections[i] : `missing ${sections[i]}`))).toEqual(sections)
    expect(found.every((el) => scroll.contains(el))).toBe(true)
  })

  it('the filter and footer are pinned outside the scroll column', () => {
    const { container } = renderSidebar()
    const scroll = screen.getByTestId('sidebar-scroll')
    const sidebar = screen.getByTestId('sidebar')
    const footer = screen.getByTestId('sidebar-footer')
    expect(scroll.contains(footer)).toBe(false)
    expect(scroll.contains(container.querySelector('.sidebar-filter'))).toBe(false)
    expect(footer.parentElement === sidebar && scroll.parentElement === sidebar).toBe(true)
    expect(getComputedStyle(footer).flexShrink).toBe('0')
  })

  it('the column scrolls and may shrink below its content; the tree keeps its floor', () => {
    const { container } = renderSidebar()
    const cs = getComputedStyle(screen.getByTestId('sidebar-scroll'))
    expect(cs.overflowY).toBe('auto')
    expect(px(cs.minHeight)).toBe(0)
    expect(cs.display).toBe('flex')
    expect(cs.flexDirection).toBe('column')
    const tree = container.querySelector('.sidebar-tree') as HTMLElement
    expect(px(getComputedStyle(tree).minHeight) >= FALLBACK_TREE_FLOOR).toBe(true)
  })

  // #9571 — the hook's jsdom fallback and the stylesheet floor are one number.
  it('the tree floor in the stylesheet equals the hook fallback and holds a header plus 4 rows', () => {
    const { container } = renderSidebar()
    const tree = container.querySelector('.sidebar-tree') as HTMLElement
    expect(px(getComputedStyle(tree).minHeight)).toBe(FALLBACK_TREE_FLOOR)
    // header 30 + 4 rows of 44 + 8 bottom padding
    expect(FALLBACK_TREE_FLOOR >= 30 + 4 * 44 + 8).toBe(true)
  })

  // #8888 — when the column overflows, the tree flows with it instead of being
  // a floor-height scroller nested inside it. The class is toggled by useSidebarTreeFlow
  // (see its test); here the stylesheet must make that class mean "content
  // height, no own scroller" while the default stays boxed.
  it('the tree is boxed by default and the flow modifier gives it content height with no own scroller', () => {
    const { container } = renderSidebar()
    const tree = container.querySelector('.sidebar-tree') as HTMLElement
    const boxed = getComputedStyle(tree)
    expect(boxed.overflowY).toBe('auto')
    expect(boxed.flex).toBe('1 1 0%')
    tree.classList.add('sidebar-tree--flow')
    const flowing = getComputedStyle(tree)
    expect(flowing.overflowY).toBe('visible')
    expect(flowing.flexGrow).toBe('1')
    expect(flowing.flexShrink).toBe('0')
    expect(flowing.flexBasis).toBe('auto')
    expect(px(flowing.minHeight) >= FALLBACK_TREE_FLOOR).toBe(true)
  })

  it('the sidebar itself still clips, so the column is the only thing that scrolls', () => {
    renderSidebar()
    // jsdom does not expand the `overflow` shorthand into overflow-y.
    expect(getComputedStyle(screen.getByTestId('sidebar')).overflow).toBe('hidden')
  })
})

describe('Sidebar declared-status ring (#8706)', () => {
  const T0 = 1_800_000_000_000
  const MIN = 60_000
  const decl = (state: string, over: Record<string, unknown> = {}) =>
    ({ state, summary: 'the summary', updatedAt: T0 - 12 * MIN, source: 'api', ...over }) as never

  function dotFor(id: string, declaredStatus: unknown, lastActivityAt: number | undefined = T0 - 3 * MIN, clientActivityAt: number | null = lastActivityAt ?? null, busy = true) {
    renderSidebar({
      repos: makeRepos([{
        activeSessions: [{ sessionId: id, name: 'S', isBusy: busy, declaredStatus: declaredStatus as never, lastActivityAt, clientActivityAt }],
      }]),
    })
    return screen.getByTestId(`session-item-${id}`).querySelector('.sidebar-session-dot') as HTMLElement
  }

  beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(T0) })
  afterAll(() => { vi.useRealTimers() })

  const states: Array<[string, string]> = [
    ['running', 'running'], ['idle', 'idle'], ['done', 'done'],
    ['blocked', 'blocked'], ['stalled', 'stalled'], ['unknown', 'unknown'],
  ]
  for (const [state, ring] of states) {
    it(`draws the ${ring} ring for declared ${state}, keeping the observed fill`, () => {
      const dot = dotFor('d1', decl(state))
      expect(dot.getAttribute('data-declared-ring')).toBe(ring)
      expect(dot.classList.contains('status-working') || dot.className.includes('status-')).toBe(true)
      expect(dot.getAttribute('aria-label')!.includes(`${state.toUpperCase()} · "the summary" · declared 12 min ago`)).toBe(true)
      expect(dot.getAttribute('title')).toBe(dot.getAttribute('aria-label'))
      expect(dot.hasAttribute('role')).toBe(false)
    })
  }

  it('has no ring when nothing is declared (the hollow case)', () => {
    const dot = dotFor('d2', undefined)
    expect(dot.hasAttribute('data-declared-ring')).toBe(false)
    expect(dot.classList.contains('has-declared-ring')).toBe(false)
  })

  it('shows amber stale for a quiet declared running', () => {
    const dot = dotFor('d3', decl('running'), T0 - 11 * MIN, T0 - 11 * MIN, false)
    expect(dot.getAttribute('data-declared-ring')).toBe('stale')
    expect(dot.getAttribute('aria-label')!.includes('RUNNING (stale)')).toBe(true)
  })

  it('says background work was stopped with the turn, in place of the running mark (#9808)', () => {
    renderSidebar({
      repos: makeRepos([{
        activeSessions: [{ sessionId: 'bg1', name: 'S', isBusy: false, declaredStatus: decl('running'), lastActivityAt: T0 - MIN, clientActivityAt: T0 - MIN, backgroundStopped: true }],
      }]),
    })
    const dot = screen.getByTestId('session-item-bg1').querySelector('.sidebar-session-dot') as HTMLElement
    expect(dot.getAttribute('data-declared-ring')).toBe('background-stopped')
    expect(dot.getAttribute('aria-label')!.includes('BACKGROUND WORK STOPPED with the turn (declared RUNNING)')).toBe(true)
  })

  it('a working row with old times stays running: no stale ring, no last-event age', () => {
    const dot = dotFor('d4', decl('running'), T0 - 15 * MIN, T0 - 11 * MIN)
    expect(dot.getAttribute('data-declared-ring')).toBe('running')
    expect(dot.getAttribute('aria-label')!.includes('(stale)')).toBe(false)
    expect(dot.getAttribute('aria-label')!.includes('last event')).toBe(false)
  })
})
