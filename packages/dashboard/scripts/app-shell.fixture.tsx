import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { App } from '../src/App'
import { useConnectionStore, createEmptySessionState } from '../src/store/connection'
import { handleMessage, setLastConnectedUrl } from '../src/store/message-handler'
import type { SessionInfo, SessionState } from '../src/store/types'

// #9707 / #9708: mount the REAL <App /> (the shell, the reconnect banner, the header, the chat
// pane and the composer) on the real store with a seeded session, in the connection phase the page
// names (`?phase=<phase>`), so a layout test measures what the dashboard really lays out when the
// connection is lost with a turn running, instead of a stand-in grid (header-collapse.fixture.tsx
// has no chat pane and no composer, which is why the composer being pushed below the window was
// not seen there).
//
// `?turn=0` seeds an idle session. `?tauri=1` makes the page look like the desktop app, which adds
// the banner's Start Server button. The page carries the `chroxy-config` meta the daemon injects for
// `--no-auth`, so the store has a local retry target and the Disconnected banner is offered; the
// store's connect functions are replaced with no-ops, so nothing dials out.
//
// Nothing here reaches a daemon: the store is never connected and the test blocks any request or
// WebSocket that leaves its own origin.
const params = new URLSearchParams(window.location.search)
const PHASE = params.get('phase') ?? 'connected'
const RUNNING = params.get('turn') !== '0'
if (params.get('tauri') === '1') (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}

// `?view=chat|files|terminal` selects the active view (files turns the opt-in IDE surface on, terminal gives the
// session the PTY-backed provider); `?ci=1` gives the header's CI chip a "CI unavailable" snapshot with a reason;
// `?recovery=1` lets the page offer a kept draft: a message is sent through a stand-in sendInput, and
// `window.__rejectLast()` marks it rejected, which (with a new draft in the composer) puts the Restore draft row up.
// `?codex=1` seeds an idle Codex session on an Auto-enabled server and exposes the in-memory wire.
const VIEW = params.get('view') ?? 'chat'
const CI = params.get('ci') === '1'
const RECOVERY = params.get('recovery') === '1'
const CODEX = params.get('codex') === '1'
// `?refused=1` (#9844) seeds an idle conversation with a message the daemon dispatched and one it refused
// (its `input_ack`, through the real message handler). `?stopnotice=1` presses Stop while not connected, so the
// "Stop was not sent" notice is up; `window.__reconnect()` brings the connection back.
const REFUSED = params.get('refused') === '1'
const STOP_NOTICE = params.get('stopnotice') === '1'

const productionConnection = useConnectionStore.getState()
const noop = () => {}
let lastSentId: string | null = null
const sendInput = (_text: string, _files?: unknown, options?: { clientMessageId?: string }) => {
  lastSentId = options?.clientMessageId ?? null
  return 'sent'
}
const msg = (id: string, type: string, content: string) => ({ id, type, content, timestamp: 1 })

useConnectionStore.setState({
  connect: noop,
  connectLocal: noop,
  connectToServer: noop,
  retryConnection: noop,
  connectionPhase: PHASE,
  socket: null,
  viewMode: VIEW,
  ...(VIEW === 'files' ? { serverCapabilities: { ide: true } } : {}),
  ...(RECOVERY ? { sendInput } : {}),
  ...(CI ? { sessionPrStatus: { s1: { type: 'session_pr_status', sessionId: 's1', pr: null, checks: null, merge: null, reason: 'gh is not installed or not signed in on the server', generatedAt: '2026-10-01T00:00:00.000Z' } } } : {}),
  activeSessionId: 's1',
  sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp/work', type: 'cli', provider: VIEW === 'terminal' ? 'claude-tui' : 'claude-sdk', hasTerminal: VIEW === 'terminal', model: null, permissionMode: null, isBusy: RUNNING, createdAt: 1, conversationId: null }],
  sessionStates: {
    s1: {
      ...createEmptySessionState(),
      isIdle: !RUNNING,
      streamingMessageId: RUNNING ? 'r1' : null,
      messages: [msg('u1', 'user_input', 'Please look into the failing build'), msg('r1', 'response', 'Looking at the build now.'), ...(RUNNING ? [msg('q1', 'user_input', 'then fix it')] : [])],
      queuedMessages: RUNNING ? [{ clientMessageId: 'q1', text: 'then fix it', queuedAt: 1, status: 'confirmed' }] : [],
    } as unknown as SessionState,
  },
  restartEtaMs: PHASE === 'server_restarting' ? 600000 : null,
  restartingSince: PHASE === 'server_restarting' ? Date.now() : null,
  shutdownReason: PHASE === 'server_restarting' ? 'restart' : null,
  reconnectRetryAt: PHASE === 'reconnecting' ? Date.now() + 8000 : null,
  connectionRetryCount: PHASE === 'reconnecting' ? 2 : 0,
  connectionError: PHASE === 'disconnected' ? 'The connection was closed by the server before the handshake finished, and the dashboard could not tell why.' : null,
} as never)

// #9715: drive the authenticated notice through the real handler, with or without
// a chat left on screen. The retry uses an in-memory failing transport.
if (params.get('invalidated') === '1') {
  const url = 'wss://server.example.com/ws'
  // Use the real retry/connect path with an in-memory transport that rejects auth.
  // No health probe or WebSocket leaves the fixture.
  const retryTokens: string[] = []
  ;(window as unknown as Record<string, unknown>).__credentialRetryTokens = retryTokens
  const originalFetch = window.fetch.bind(window)
  window.fetch = (input, init) => String(input).startsWith('https://server.example.com/')
    ? Promise.resolve(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
    : originalFetch(input, init)
  class FailedRetrySocket {
    static OPEN = 1
    static CLOSED = 3
    readyState = 1
    onopen: (() => void) | null = null
    onmessage: ((event: { data: string }) => void) | null = null
    onclose = null
    onerror = null
    constructor() { queueMicrotask(() => this.onopen?.()) }
    send(data: string) {
      const frame = JSON.parse(data)
      if (frame.type !== 'auth') return
      retryTokens.push(frame.token)
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'auth_fail', reason: 'invalid_token' }) }))
    }
    close() { this.readyState = 3 }
  }
  window.WebSocket = FailedRetrySocket as unknown as typeof WebSocket
  setLastConnectedUrl(url)
  useConnectionStore.setState({
    connect: productionConnection.connect,
    retryConnection: () => {
      useConnectionStore.setState({ connectToServer: productionConnection.connectToServer })
      productionConnection.retryConnection()
    },
  })
  const entry = useConnectionStore.getState().addServer('Test server', url, 'old-token')
  const socket = { close: noop, readyState: WebSocket.CLOSED } as unknown as WebSocket
  useConnectionStore.setState({
    activeServerId: entry.id, wsUrl: url, socket,
    savedConnection: { url, token: 'old-token' },
    ...(params.get('sessions') === '0' ? { sessions: [], sessionStates: {}, activeSessionId: null } : {}),
  })
  handleMessage({ type: 'credential_invalidated', reason: 'revoked' }, {
    socket, url, token: 'old-token', serverId: entry.id,
    authReceived: true, isReconnect: false, silent: false,
  }, true)
}

if (RECOVERY) {
  ;(window as unknown as Record<string, unknown>).__rejectLast = () => {
    if (!lastSentId) throw new Error('no message was sent')
    const delivery = { clientMessageId: lastSentId, sessionId: 's1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, pendingContextItemIds: [], updatedAt: 1 }
    const state = useConnectionStore.getState()
    useConnectionStore.setState({ sessionStates: { ...state.sessionStates, s1: { ...state.sessionStates.s1, inputDeliveries: { [lastSentId]: delivery } } } } as never)
  }
}

if (CODEX) {
  const provider = 'codex'
  const model = 'gpt-5-codex'
  const defaultModel = 'gpt-5.1-codex'
  const session: SessionInfo = {
    sessionId: 's1', name: 'Existing Codex', cwd: '/tmp/work', type: 'cli', provider,
    hasTerminal: false, model, permissionMode: 'approve', isBusy: false, createdAt: 1, conversationId: null,
    codexSandbox: 'workspace-write',
  }
  const sent: Array<Record<string, unknown>> = []
  // Keep the real store's send and receive paths with an in-memory transport.
  const socket = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(JSON.parse(data)) } as unknown as WebSocket
  const receive = (frame: Record<string, unknown>) => handleMessage(frame, {
    socket, url: window.location.origin, token: '', isReconnect: false, silent: false,
  })
  useConnectionStore.setState({
    socket,
    serverCapabilities: { autoPermissionMode: true },
    availableProviders: [{
      name: provider,
      capabilities: {
        permissions: true, inProcessPermissions: true, autoPermissionMode: true,
        nativeSandbox: true, modelSwitch: true, permissionModeSwitch: true,
        planMode: false, resume: false, terminal: false,
      },
    }],
    sessions: [session],
  })
  receive({
    type: 'available_models', provider, defaultModel,
    models: [
      { id: model, fullId: model, label: 'GPT-5 Codex' },
      { id: defaultModel, fullId: defaultModel, label: 'GPT-5.1 Codex with a long enterprise model label' },
    ],
  })
  receive({
    type: 'available_permission_modes', provider,
    modes: [
      { id: 'approve', label: 'Approve' },
      { id: 'acceptEdits', label: 'Accept Edits' },
      { id: 'auto', label: 'Auto' },
      { id: 'plan', label: 'Plan', supported: false },
    ],
  })
  receive({ type: 'model_changed', sessionId: session.sessionId, model })
  receive({ type: 'permission_mode_changed', sessionId: session.sessionId, mode: session.permissionMode })
  Object.assign(window, { __codexSmoke: { sent, receive, session, defaultModel } })
}

// #10324: a withheld turn/start reply becomes final uncertainty; ordinary sends and Stop do not.
if (params.get('uncertain') === '1') {
  const state = useConnectionStore.getState()
  useConnectionStore.setState({ sessionStates: { ...state.sessionStates, s1: {
    ...state.sessionStates.s1,
    messages: [msg('u1', 'user_input', 'Please check the build'), msg('u2', 'user_input', 'Still waiting'), msg('u3', 'user_input', 'Stopped before confirmation')],
    streamingMessageId: 'pending', pendingClientMessageId: 'u1', queuedMessages: [], isIdle: false,
  } } } as never)
  const receive = (frame: Record<string, unknown>) => handleMessage(frame, {
    socket: null as unknown as WebSocket, url: window.location.origin, token: '', isReconnect: false, silent: false,
  })
  for (const [clientMessageId, reason] of [['u1', 'turn_start_uncertain'], ['u2', 'admission_pending'], ['u3', 'stopped_before_ack']]) {
    receive({ type: 'input_ack', sessionId: 's1', clientMessageId, status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason })
  }
  ;(window as unknown as Record<string, unknown>).__completeUncertain = () => {
    receive({ type: 'result', sessionId: 's1', clientMessageId: 'u1', cost: null, duration: 15000, usage: {} })
    receive({ type: 'agent_idle', sessionId: 's1' })
  }
}

if (REFUSED) {
  const state = useConnectionStore.getState()
  useConnectionStore.setState({
    sessionStates: {
      ...state.sessionStates,
      s1: {
        ...state.sessionStates.s1,
        messages: [msg('u1', 'user_input', 'Please look into the failing build'), msg('r1', 'response', 'Looking at the build now.'), msg('u2', 'user_input', 'Rename the config key and redeploy')],
        queuedMessages: [],
      },
    },
  } as never)
  const ctx = { socket: null, url: window.location.origin, token: '', isReconnect: false, silent: false } as never
  const ack = (id: string, status: string, delivery: string, extra: Record<string, unknown> = {}) => handleMessage({
    type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery, retrySafe: false, dedupScope: 'process', acceptedAt: 5, ...extra,
  }, ctx)
  ack('u1', 'accepted', 'dispatch_started')
  ack('u2', 'rejected', 'not_dispatched', { reason: 'connection_not_authorized' })
}

if (STOP_NOTICE) {
  useConnectionStore.getState().sendInterrupt()
  ;(window as unknown as Record<string, unknown>).__reconnect = () => {
    useConnectionStore.setState({ connectionPhase: 'connected', socket: { readyState: WebSocket.OPEN, send: noop } as unknown as WebSocket } as never)
  }
}

createRoot(document.getElementById('root')!).render(<App />)
