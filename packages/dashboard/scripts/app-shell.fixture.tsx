import { createRoot } from 'react-dom/client'
import '../src/theme/theme.css'
import '../src/theme/global.css'
import '../src/theme/components.css'
import { App } from '../src/App'
import { useConnectionStore, createEmptySessionState } from '../src/store/connection'
import type { SessionState } from '../src/store/types'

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

const noop = () => {}
const msg = (id: string, type: string, content: string) => ({ id, type, content, timestamp: 1 })

useConnectionStore.setState({
  connect: noop,
  connectLocal: noop,
  connectToServer: noop,
  retryConnection: noop,
  connectionPhase: PHASE,
  socket: null,
  activeSessionId: 's1',
  sessions: [{ sessionId: 's1', name: 'Test', cwd: '/tmp/work', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: RUNNING, createdAt: 1, conversationId: null }],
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

createRoot(document.getElementById('root')!).render(<App />)
