/**
 * WelcomeScreen component tests (#1106)
 *
 * Shows when no sessions are active. Provides quick-start actions:
 * new session, recent sessions resume, keyboard shortcut hints.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react'
import { WelcomeScreen, type WelcomeScreenProps } from './WelcomeScreen'

const ORIGINAL_NAVIGATOR = globalThis.navigator

afterEach(() => {
  cleanup()
  Object.defineProperty(globalThis, 'navigator', {
    value: ORIGINAL_NAVIGATOR,
    configurable: true,
    writable: true,
  })
  vi.restoreAllMocks()
})

function setUserAgent(ua: string) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: ua },
    configurable: true,
    writable: true,
  })
}

const noop = () => {}

function renderWelcome(props: Partial<WelcomeScreenProps> = {}) {
  const defaultProps: WelcomeScreenProps = {
    onNewSession: noop,
    recentSessions: [],
    onResumeSession: noop,
  }
  return render(<WelcomeScreen {...defaultProps} {...props} />)
}

describe('WelcomeScreen', () => {
  it('renders the logo and tagline', () => {
    renderWelcome()
    expect(screen.getByTestId('welcome-screen')).toBeInTheDocument()
    expect(screen.getByText('Chroxy')).toBeInTheDocument()
    expect(screen.getByText(/CLI Agent IDE/i)).toBeInTheDocument()
  })

  it('renders new session card', () => {
    renderWelcome()
    const btn = screen.getByTestId('welcome-new-session')
    expect(btn).toBeInTheDocument()
    expect(btn.textContent).toMatch(/New Session/i)
  })

  it('fires onNewSession when new session card is clicked', () => {
    const onNewSession = vi.fn()
    renderWelcome({ onNewSession })
    fireEvent.click(screen.getByTestId('welcome-new-session'))
    expect(onNewSession).toHaveBeenCalledOnce()
  })

  it('shows Cmd+K shortcut hint on Mac', () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')
    renderWelcome()
    expect(screen.getByText(/Cmd\+K/)).toBeInTheDocument()
  })

  it('shows Ctrl+K shortcut hint on non-Mac', () => {
    setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')
    renderWelcome()
    expect(screen.getByText(/Ctrl\+K/)).toBeInTheDocument()
  })

  it('renders nothing when no recent sessions', () => {
    renderWelcome({ recentSessions: [] })
    expect(screen.queryByTestId('welcome-recent-list')).not.toBeInTheDocument()
  })

  it('renders recent sessions list', () => {
    const recent = [
      { conversationId: 'c1', preview: 'Fix auth bug', cwd: '/projects/api', updatedAt: Date.now() - 3600000 },
      { conversationId: 'c2', preview: 'Add tests', cwd: '/projects/web', updatedAt: Date.now() - 7200000 },
    ]
    renderWelcome({ recentSessions: recent })
    const list = screen.getByTestId('welcome-recent-list')
    expect(list).toBeInTheDocument()
    expect(screen.getByText('Fix auth bug')).toBeInTheDocument()
    expect(screen.getByText('Add tests')).toBeInTheDocument()
  })

  it('fires onResumeSession with conversationId when recent session clicked', () => {
    const onResumeSession = vi.fn()
    const recent = [
      { conversationId: 'c1', preview: 'Fix auth bug', cwd: '/projects/api', updatedAt: Date.now() },
    ]
    renderWelcome({ recentSessions: recent, onResumeSession })
    fireEvent.click(screen.getByText('Fix auth bug'))
    expect(onResumeSession).toHaveBeenCalledWith('c1', '/projects/api', null)
  })

  it('shows relative timestamps for recent sessions', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-02T12:00:00Z'))
    const recent = [
      { conversationId: 'c1', preview: 'Recent task', cwd: '/home', updatedAt: new Date('2026-03-02T11:59:00Z').getTime() },
    ]
    renderWelcome({ recentSessions: recent })
    expect(screen.getByText(/1 min/i)).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('truncates long cwd paths', () => {
    const recent = [
      { conversationId: 'c1', preview: 'Task', cwd: '/home/user/very/deep/nested/project/directory', updatedAt: Date.now() },
    ]
    renderWelcome({ recentSessions: recent })
    // Should show abbreviated path, not the full thing
    const cwdEl = screen.getByTestId('welcome-recent-cwd-c1')
    expect(cwdEl.textContent!.length).toBeLessThan('/home/user/very/deep/nested/project/directory'.length)
  })

  it('limits recent sessions to 5', () => {
    const recent = Array.from({ length: 8 }, (_, i) => ({
      conversationId: `c${i}`,
      preview: `Task ${i}`,
      cwd: `/projects/p${i}`,
      updatedAt: Date.now() - i * 3600000,
    }))
    renderWelcome({ recentSessions: recent })
    const items = screen.getAllByTestId(/^welcome-recent-item-/)
    expect(items).toHaveLength(5)
  })

  it('applies className to container', () => {
    renderWelcome({ className: 'custom-welcome' })
    expect(screen.getByTestId('welcome-screen')).toHaveClass('custom-welcome')
  })

  // #9527: a conversation another app still has open says where, because the
  // server refuses to take it over until it is closed there.
  it('shows where a recent conversation is still open, and nothing for the rest', () => {
    renderWelcome({
      recentSessions: [
        { conversationId: 'held', preview: 'Held', cwd: '/a/b', updatedAt: Date.now(), inUseLabel: 'Open in Claude app' },
        { conversationId: 'free', preview: 'Free', cwd: '/a/b', updatedAt: Date.now(), inUseLabel: null },
      ],
    })
    expect(screen.getByTestId('welcome-recent-in-use-held')).toHaveTextContent('Open in Claude app')
    expect(screen.queryByTestId('welcome-recent-in-use-free')).toBeNull()
  })

  // #7828: a free row whose provider cannot be resumed is view-only, with a cue.
  it('a recent conversation whose provider cannot resume opens the viewer with it and shows a cue', () => {
    const onResumeSession = vi.fn()
    const onViewConversation = vi.fn()
    renderWelcome({
      onResumeSession,
      onViewConversation,
      recentSessions: [
        { conversationId: 'gm', preview: 'Gemini chat', cwd: '/a/b', updatedAt: Date.now(), inUseLabel: null, provider: 'gemini' },
        { conversationId: 'cl', preview: 'Claude chat', cwd: '/a/b', updatedAt: Date.now(), inUseLabel: null, provider: 'claude' },
      ],
    })
    const btn = within(screen.getByTestId('welcome-recent-item-gm')).getByRole('button')
    expect(screen.getByTestId('welcome-recent-view-only-gm')).toHaveTextContent('View only')
    expect(btn).toHaveTextContent('View only')
    expect(screen.queryByTestId('welcome-recent-view-only-cl')).toBeNull()
    fireEvent.click(btn)
    expect(onViewConversation).toHaveBeenCalledWith('gm', '/a/b', 'gemini')
    expect(onResumeSession).not.toHaveBeenCalled()
  })

  it('two rows with one id and different providers render without a duplicate-key warning', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderWelcome({
      recentSessions: [
        { conversationId: 'dup', preview: 'A', cwd: '/a', updatedAt: 2, provider: 'claude' },
        { conversationId: 'dup', preview: 'B', cwd: '/a', updatedAt: 1, provider: 'codex' },
      ],
    })
    const warned = spy.mock.calls.some(c => String(c[0]).includes('same key'))
    spy.mockRestore()
    expect(warned).toBe(false)
  })

  // #9649: a held conversation is viewed read-only; resuming it is always refused.
  it('clicking a held recent conversation opens the viewer and does not resume', () => {
    const onResumeSession = vi.fn()
    const onViewConversation = vi.fn()
    renderWelcome({
      onResumeSession,
      onViewConversation,
      recentSessions: [
        { conversationId: 'held', preview: 'Held', cwd: '/a/b', updatedAt: Date.now(), inUseLabel: 'Open in Claude app', provider: 'codex' },
        { conversationId: 'free', preview: 'Free', cwd: '/a/b', updatedAt: Date.now(), inUseLabel: null },
      ],
    })
    fireEvent.click(within(screen.getByTestId('welcome-recent-item-held')).getByRole('button'))
    expect(onViewConversation).toHaveBeenCalledWith('held', '/a/b', 'codex')
    expect(onResumeSession).not.toHaveBeenCalled()

    // CONTROL: a free row still resumes, so the silence above is the routing.
    fireEvent.click(within(screen.getByTestId('welcome-recent-item-free')).getByRole('button'))
    expect(onResumeSession).toHaveBeenCalledWith('free', '/a/b', null)
    expect(onViewConversation).toHaveBeenCalledTimes(1)
  })
})
