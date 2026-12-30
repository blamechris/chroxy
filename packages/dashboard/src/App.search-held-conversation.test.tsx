import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react'
import type { ConversationSummary } from '@chroxy/store-core'
import { App } from './App'
import { useConnectionStore, createEmptySessionState } from './store/connection'

// Keep App, Sidebar, search, the viewer and its Zustand actions real. Only
// native audio and the terminal are stubbed; the socket records outgoing frames.
vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ isRecording: false, transcript: '', error: null, isAvailable: false, engine: 'none' as const, start: vi.fn(), stop: vi.fn() }),
}))
vi.mock('./components/MultiTerminalView', () => ({
  MultiTerminalView: () => <div data-testid="multi-terminal-view-mock" />,
}))

const ID = '22222222-2222-4222-8222-222222222222'
const CWD = '/tmp/search-held-project'
const initialState = useConnectionStore.getState()
let sent: { type: string; conversationId?: string; provider?: string; cwd?: string }[]

function conversation(provider: string | null, inUse = true): ConversationSummary {
  return {
    conversationId: ID, provider, inUse, inUseBy: provider === 'codex' ? 'codex' : 'claude-desktop',
    project: null, projectName: 'search-held-project', cwd: CWD,
    modifiedAt: '2026-12-01', modifiedAtMs: 1, sizeBytes: 1, preview: `${provider ?? 'legacy'} conversation`,
  }
}

function seed(provider: string | null = 'claude') {
  const socket = {
    readyState: WebSocket.OPEN,
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
    close: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } as unknown as WebSocket
  useConnectionStore.setState({
    connectionPhase: 'connected', socket,
    activeSessionId: 's1',
    sessions: [{
      sessionId: 's1', name: 'Existing session', cwd: CWD, type: 'cli', provider: 'claude-sdk',
      hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null,
    }],
    sessionStates: { s1: createEmptySessionState() },
    conversationHistory: [conversation('codex'), conversation(provider)],
    searchQuery: 'matching',
    searchResults: [{ conversationId: ID, project: CWD, projectName: 'search-held-project', cwd: CWD, preview: 'Search hit', snippet: 'matching text', matchCount: 1 }],
  })
}

beforeEach(() => {
  sent = []
  localStorage.clear()
  useConnectionStore.setState(initialState, true)
})

afterEach(() => {
  cleanup()
  useConnectionStore.getState().closeTranscriptViewer()
  useConnectionStore.setState(initialState, true)
})

describe('held search hits retain their identity in the real viewer (#9651)', () => {
  it.each(['click', 'Enter', ' ', 'primary button', 'View transcript', 'context menu'] as const)(
    '%s opens the held Claude conversation despite a same-id Codex entry, then permits takeover after release',
    (entry) => {
      seed()
      render(<App />)
      if (entry === 'context menu') {
        const row = screen.getAllByTestId(`resumable-item-${ID}`)
          .find(el => el.textContent?.includes('claude conversation'))!
        fireEvent.contextMenu(row)
        fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'View Transcript (read-only)' }))
      } else {
        const row = screen.getByRole('option')
        if (entry === 'click') fireEvent.click(row)
        else if (entry === 'primary button') fireEvent.click(screen.getByTestId(`conversation-search-resume-${ID}`))
        else if (entry === 'View transcript') fireEvent.click(screen.getByTestId(`conversation-search-view-${ID}`))
        else fireEvent.keyDown(row, { key: entry })
      }

      // Assert the visible regression first: losing the provider leaves no
      // holder banner, recheck or takeover control on this actual App viewer.
      expect(screen.getByTestId('transcript-viewer-holder-banner')).toHaveTextContent('Read-only here until it is closed there.')
      expect(useConnectionStore.getState().transcriptViewer.provider).toBe('claude')
      expect(sent.filter(f => f.type === 'request_conversation_transcript')).toEqual([
        { type: 'request_conversation_transcript', conversationId: ID, cwd: CWD, provider: 'claude' },
      ])
      const takeOver = screen.getByTestId('transcript-viewer-take-over')
      expect(takeOver).toHaveTextContent('Take over')
      expect(takeOver).toBeDisabled()
      expect(sent.filter(f => f.type === 'resume_conversation')).toHaveLength(0)

      sent = []
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
      expect(sent.filter(f => f.type === 'list_conversations')).toHaveLength(1)
      sent = []
      fireEvent(window, new Event('focus'))
      expect(sent.filter(f => f.type === 'list_conversations')).toHaveLength(1)

      act(() => {
        // Codex stays held: only the Claude conversation has been released.
        useConnectionStore.setState({ conversationHistory: [conversation('codex'), conversation('claude', false)] })
      })
      expect(screen.queryByTestId('transcript-viewer-holder-banner')).not.toBeInTheDocument()
      expect(screen.getByTestId('transcript-viewer-holder-free')).toHaveTextContent('No longer open elsewhere.')
      expect(takeOver).toBeEnabled()
      expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument()
      sent = []
      fireEvent(window, new Event('focus'))
      expect(sent.filter(f => f.type === 'list_conversations')).toHaveLength(0)
      fireEvent.click(takeOver)
      expect(sent.filter(f => f.type === 'resume_conversation')).toEqual([
        { type: 'resume_conversation', conversationId: ID, cwd: CWD },
      ])
    },
  )

  it('retains the legacy untagged Claude holder alongside a tagged Codex conversation', () => {
    seed(null)
    render(<App />)
    fireEvent.click(screen.getByRole('option'))
    expect(useConnectionStore.getState().transcriptViewer.provider).toBeNull()
    expect(screen.getByTestId('transcript-viewer-holder-banner')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument()
    expect(screen.getByTestId('transcript-viewer-take-over')).toBeDisabled()
    expect(sent.filter(f => f.type === 'resume_conversation')).toHaveLength(0)
  })
})
