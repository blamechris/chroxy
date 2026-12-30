import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { App } from './App'
import { createEmptySessionState, useConnectionStore } from './store/connection'
import { handleMessage, setStore } from './store/message-handler'

vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ isRecording: false, transcript: '', error: null, isAvailable: false, engine: 'none' as const, start: vi.fn(), stop: vi.fn() }),
}))
vi.mock('./components/MultiTerminalView', () => ({
  MultiTerminalView: () => <div data-testid="multi-terminal-view-mock" />,
}))

const initialState = useConnectionStore.getState()
const url = 'wss://server.example.com/ws'

beforeEach(() => {
  localStorage.clear()
  setStore(useConnectionStore as never)
  useConnectionStore.setState({ ...initialState, serverRegistry: [], connectLocal: vi.fn(), connectToServer: vi.fn() }, true)
})

afterEach(() => {
  cleanup()
  useConnectionStore.setState(initialState, true)
  localStorage.clear()
})

describe('credential invalidation recovery guidance (#9715)', () => {
  for (const withSessions of [false, true]) {
    it.each(['revoked', 'expired'])(`names existing pairing and token entry points after %s, with sessions=${withSessions}`, (reason) => {
      const entry = useConnectionStore.getState().addServer('Test server', url, 'old-token')
      const socket = { close: vi.fn(), readyState: WebSocket.CLOSED } as unknown as WebSocket
      useConnectionStore.setState({
        activeServerId: entry.id, wsUrl: url, socket, connectionPhase: 'connected',
        savedConnection: { url, token: 'old-token' },
        sessions: withSessions ? [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null }] : [],
        activeSessionId: withSessions ? 's1' : null,
        sessionStates: withSessions ? { s1: createEmptySessionState() } : {},
      })

      // Authenticated evidence through the real handler forgets this credential.
      handleMessage({ type: 'credential_invalidated', reason }, {
        socket, url, token: 'old-token', serverId: entry.id,
        authReceived: true, isReconnect: false, silent: false,
      }, true)
      expect(useConnectionStore.getState().serverRegistry[0]?.token).toBe('')
      expect(useConnectionStore.getState().savedConnection).toBeNull()
      expect(useConnectionStore.getState().connectionPhase).toBe('disconnected')

      render(<App />)
      const recovery = screen.getByTestId(withSessions ? 'reconnect-banner' : 'startup-error-screen')
      expect(recovery).toHaveTextContent('Have a code?')
      expect(recovery).toHaveTextContent('Add server')
      expect(recovery).toHaveTextContent('Auth token')
      const message = recovery.querySelector(withSessions ? '.reconnect-message' : '.startup-error-message')!
      const reconnect = within(recovery).getByRole('button', { name: withSessions ? 'Reconnect' : 'Retry' })
      expect(message.compareDocumentPosition(reconnect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

      expect(screen.getByRole('button', { name: 'Have a code?' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Add server' }))
      expect(screen.getByPlaceholderText('Auth token')).toBeInTheDocument()
    })
  }
})
