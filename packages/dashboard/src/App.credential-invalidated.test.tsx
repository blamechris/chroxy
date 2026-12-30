import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { App } from './App'
import { createEmptySessionState, useConnectionStore } from './store/connection'
import { handleMessage, setLastConnectedUrl, setStore } from './store/message-handler'

vi.mock('./hooks/useVoiceInput', () => ({
  useVoiceInput: () => ({ isRecording: false, transcript: '', error: null, isAvailable: false, engine: 'none' as const, start: vi.fn(), stop: vi.fn() }),
}))
vi.mock('./components/MultiTerminalView', () => ({
  MultiTerminalView: () => <div data-testid="multi-terminal-view-mock" />,
}))

const initialState = useConnectionStore.getState()
const url = 'wss://server.example.com/ws'
class RetrySocket {
  static OPEN = 1
  static CLOSED = 3
  static instances: RetrySocket[] = []
  readyState = RetrySocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose = null
  onerror = null
  send = vi.fn()
  close = vi.fn()
  constructor() { RetrySocket.instances.push(this) }
}

beforeEach(() => {
  localStorage.clear()
  RetrySocket.instances = []
  vi.stubGlobal('WebSocket', RetrySocket)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok' }) })))
  setLastConnectedUrl(url)
  setStore(useConnectionStore as never)
  useConnectionStore.setState({ ...initialState, serverRegistry: [], connectLocal: vi.fn(), connectToServer: vi.fn() }, true)
})

afterEach(() => {
  cleanup()
  useConnectionStore.getState().disconnect()
  vi.unstubAllGlobals()
  useConnectionStore.setState(initialState, true)
  localStorage.clear()
})

describe('credential invalidation recovery guidance (#9715)', () => {
  for (const withSessions of [false, true]) {
    it.each(['revoked', 'expired'])(`names existing pairing and token entry points after %s, with sessions=${withSessions}`, async (reason) => {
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

      if (!withSessions) {
        expect(within(recovery).getByRole('heading', { name: 'Saved Credential No Longer Accepted' })).toBeInTheDocument()
        expect(within(recovery).getByRole('status')).toHaveAttribute('aria-live', 'polite')
      }
      act(() => useConnectionStore.setState({ connectToServer: initialState.connectToServer }))
      fireEvent.click(reconnect)
      await waitFor(() => expect(RetrySocket.instances).toHaveLength(1))
      const retry = RetrySocket.instances[0]!
      await act(async () => {
        retry.onopen?.()
        retry.onmessage?.({ data: JSON.stringify({ type: 'auth_fail', reason: 'invalid_token' }) })
      })
      const failedRecovery = screen.getByTestId(withSessions ? 'reconnect-banner' : 'startup-error-screen')
      expect(failedRecovery).toHaveTextContent('Have a code?')
      expect(failedRecovery).toHaveTextContent('Add server')
      expect(failedRecovery).toHaveTextContent('Auth token')
      expect(useConnectionStore.getState().credentialRecoveryRequired).toBe(true)
      expect(screen.getByRole('button', { name: 'Have a code?' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Add server' }))
      expect(screen.getByPlaceholderText('Auth token')).toBeInTheDocument()
    })
  }
})

it('keeps recovery controls after the saved server row is reselected and authentication fails', async () => {
  const entry = useConnectionStore.getState().addServer('Test server', url, 'old-token')
  const socket = { close: vi.fn(), readyState: WebSocket.CLOSED } as unknown as WebSocket
  useConnectionStore.setState({
    activeServerId: entry.id, wsUrl: url, socket, connectionPhase: 'connected',
    savedConnection: { url, token: 'old-token' },
    sessions: [], sessionStates: {}, activeSessionId: null,
  })
  handleMessage({ type: 'credential_invalidated', reason: 'revoked' }, {
    socket, url, token: 'old-token', serverId: entry.id,
    authReceived: true, isReconnect: false, silent: false,
  }, true)
  render(<App />)
  // The real picker calls switchServer(), including its retarget teardown.
  fireEvent.click(screen.getByTitle('Connect to Test server'))
  await waitFor(() => expect(RetrySocket.instances).toHaveLength(1))
  const retry = RetrySocket.instances[0]!
  await act(async () => {
    retry.onopen?.()
    retry.onmessage?.({ data: JSON.stringify({ type: 'auth_fail', reason: 'invalid_token' }) })
  })
  expect(useConnectionStore.getState().connectionPhase).toBe('disconnected')
  expect(useConnectionStore.getState().credentialRecoveryRequired).toBe(true)
  expect(screen.getByRole('button', { name: 'Have a code?' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Add server' }))
  expect(screen.getByPlaceholderText('Auth token')).toBeInTheDocument()
})

it.each([false, true])('keeps recovery guidance and hides retry without a direct target, with sessions=%s', (withSessions) => {
  const socket = { close: vi.fn(), readyState: WebSocket.CLOSED } as unknown as WebSocket
  useConnectionStore.setState({
    activeServerId: null, wsUrl: url, socket, apiToken: 'old-token', connectionPhase: 'connected',
    savedConnection: { url, token: 'old-token' },
    sessions: withSessions ? [{ sessionId: 's1', name: 'Test', cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null }] : [],
    activeSessionId: withSessions ? 's1' : null, sessionStates: withSessions ? { s1: createEmptySessionState() } : {},
  })
  handleMessage({ type: 'credential_invalidated', reason: 'revoked' }, {
    socket, url, token: 'old-token', serverId: null,
    authReceived: true, isReconnect: false, silent: false,
  }, true)
  render(<App />)
  const recovery = screen.getByTestId(withSessions ? 'reconnect-banner' : 'startup-error-screen')
  expect(recovery).toHaveTextContent('Have a code?')
  expect(recovery).toHaveTextContent('Auth token')
  expect(within(recovery).queryByRole('button', { name: withSessions ? 'Reconnect' : 'Retry' })).not.toBeInTheDocument()
  expect(screen.queryByText('Disconnected — reconnect to send. Your draft is kept.')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Have a code?' })).toBeInTheDocument()
})
