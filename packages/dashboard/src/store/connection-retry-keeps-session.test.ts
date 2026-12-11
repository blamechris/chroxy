/**
 * #9706 — a Retry resumes the connection it was made on: the session list, the
 * active session and every session's state are still there afterwards, and the
 * target is the one the Reconnect control was offered for.
 *
 * Runs the REAL `retryConnection` and the REAL `connect` against a mock WebSocket
 * and a mock health probe, one case per branch: the registry server, the local
 * same-origin daemon and an admitted direct dial. (The per-session composer draft
 * lives in App component state, not here: App.test.tsx pins that it survives.)
 *
 * "Same page" is http://localhost:3000 in jsdom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const lsStore: Record<string, string> = {}
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (k: string) => lsStore[k] ?? null,
    setItem: (k: string, v: string) => { lsStore[k] = v },
    removeItem: (k: string) => { delete lsStore[k] },
    clear: () => { for (const k of Object.keys(lsStore)) delete lsStore[k] },
    get length() { return Object.keys(lsStore).length },
    key: (i: number) => Object.keys(lsStore)[i] ?? null,
  },
  writable: true,
})

// The same-origin page token; null makes the local branch unavailable.
let pageToken: string | null = 'page-token'
vi.mock('../utils/auth', () => ({ getAuthToken: () => pageToken }))

class MockWebSocket {
  static OPEN = 1
  static instances: MockWebSocket[] = []
  url: string
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((e: unknown) => void) | null = null
  onclose: ((e?: unknown) => void) | null = null
  onerror: ((e?: unknown) => void) | null = null
  constructor(url: string) { this.url = url; MockWebSocket.instances.push(this) }
  send() {}
  close() { this.readyState = 3 }
}
;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket
;(globalThis as unknown as { fetch: unknown }).fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok' }) }))

const { useConnectionStore, selectHasRetryTarget } = await import('./connection')
const { getConnectionContext } = await import('./message-handler')

const OWN = `ws://${window.location.host}/ws`
const REMOTE = 'wss://other-host.example.com/ws'

const hasTarget = () => selectHasRetryTarget(useConnectionStore.getState())

const session = (id: string) => ({ sessionId: id, name: id, cwd: '/tmp', type: 'cli', provider: 'claude-sdk', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null })
const sessionState = (text: string) => ({
  messages: [{ id: 'm1', type: 'user_input', content: text, timestamp: 1 }],
  activeAgents: [], isIdle: true, inputDeliveries: {},
})

async function dialAndDrop(url: string) {
  useConnectionStore.getState().connect(url, 'tok')
  await vi.advanceTimersByTimeAsync(0)
  const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]!
  ws.onopen?.()
  await vi.advanceTimersByTimeAsync(0)
}

/** The chat the user was in when the connection ended in `disconnected`. */
function seedChat() {
  const sessions = [session('s1'), session('s2')]
  const sessionStates = { s1: sessionState('first'), s2: sessionState('second') }
  useConnectionStore.setState({
    sessions: sessions as never,
    activeSessionId: 's2',
    sessionStates: sessionStates as never,
    connectionPhase: 'disconnected',
    connectionError: 'Server restart timed out',
  })
  return { sessions, sessionStates }
}

function expectChatKept(seed: ReturnType<typeof seedChat>) {
  const s = useConnectionStore.getState()
  expect(s.sessions).toBe(seed.sessions)
  expect(s.activeSessionId).toBe('s2')
  expect(s.sessionStates.s1!.messages.map(m => m.content)).toEqual(['first'])
  expect(s.sessionStates.s2!.messages.map(m => m.content)).toEqual(['second'])
}

beforeEach(() => {
  vi.useFakeTimers()
  MockWebSocket.instances = []
  pageToken = 'page-token'
  vi.spyOn(Math, 'random').mockReturnValue(0)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  useConnectionStore.setState({
    serverRegistry: [], activeServerId: null, connectionPhase: 'disconnected',
    wsUrl: null, userDisconnected: false, connectionError: null,
    sessions: [], activeSessionId: null, sessionStates: {},
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('retryConnection keeps the chat on every branch (#9706)', () => {
  it('local same-origin: dials the page daemon with the page token, session state untouched', async () => {
    await dialAndDrop(OWN)
    const seed = seedChat()
    useConnectionStore.setState({ wsUrl: OWN })
    const before = MockWebSocket.instances.length
    expect(hasTarget()).toBe(true)

    useConnectionStore.getState().retryConnection()
    await vi.advanceTimersByTimeAsync(0)

    expect(MockWebSocket.instances.length).toBe(before + 1)
    expect(MockWebSocket.instances[before]!.url).toBe(OWN)
    expect(getConnectionContext()?.token).toBe('page-token')
    expect(['connecting', 'reconnecting']).toContain(useConnectionStore.getState().connectionPhase)
    expectChatKept(seed)
  })

  it('direct dial: re-dials the admitted endpoint with its saved credential, session state untouched', async () => {
    pageToken = null // no same-origin fallback: only the admitted dial can be the target
    await dialAndDrop(REMOTE)
    const ctx = getConnectionContext()!
    ctx.savedConnection = { url: REMOTE, token: 'saved-credential' }
    ctx.token = 'saved-credential'
    const seed = seedChat()
    useConnectionStore.setState({ wsUrl: REMOTE })
    const before = MockWebSocket.instances.length
    expect(hasTarget()).toBe(true)

    useConnectionStore.getState().retryConnection()
    await vi.advanceTimersByTimeAsync(0)

    expect(MockWebSocket.instances.length).toBe(before + 1)
    expect(MockWebSocket.instances[before]!.url).toBe(REMOTE)
    expect(getConnectionContext()?.token).toBe('saved-credential')
    expectChatKept(seed)
  })

  it('registry server: dials the active entry, session state untouched', async () => {
    const entry = useConnectionStore.getState().addServer('Dev', REMOTE, 'tok')
    useConnectionStore.setState({ activeServerId: entry.id })
    await dialAndDrop(REMOTE)
    const seed = seedChat()
    useConnectionStore.setState({ wsUrl: REMOTE })
    const before = MockWebSocket.instances.length
    expect(hasTarget()).toBe(true)

    useConnectionStore.getState().retryConnection()
    await vi.advanceTimersByTimeAsync(0)

    expect(MockWebSocket.instances.length).toBe(before + 1)
    expect(MockWebSocket.instances[before]!.url).toBe(REMOTE)
    expect(useConnectionStore.getState().activeServerId).toBe(entry.id)
    expectChatKept(seed)
  })
})

describe('selectHasRetryTarget says where retryConnection can go (#9706)', () => {
  it('follows the registry and the active server through the real store', () => {
    pageToken = null
    const entry = useConnectionStore.getState().addServer('Dev', REMOTE, 'tok')
    const seen: boolean[] = []
    const unsub = useConnectionStore.subscribe((s) => { seen.push(selectHasRetryTarget(s)) })
    useConnectionStore.setState({ activeServerId: entry.id })
    useConnectionStore.setState({ serverRegistry: [] })
    unsub()
    expect(seen).toEqual([true, false])
  })

  it('is false with no active server, no admitted dial and no page token', () => {
    pageToken = null
    expect(hasTarget()).toBe(false)
  })

  it('is true with only the page token', () => {
    expect(hasTarget()).toBe(true)
  })

  it('is false for an active server id that is no longer in the registry, even with a page token (never falls back to local)', () => {
    useConnectionStore.setState({ serverRegistry: [], activeServerId: 'srv_gone' })
    expect(hasTarget()).toBe(false)
  })

  it('is true for an active server that is in the registry', () => {
    const entry = useConnectionStore.getState().addServer('Dev', REMOTE, 'tok')
    pageToken = null
    useConnectionStore.setState({ activeServerId: entry.id })
    expect(hasTarget()).toBe(true)
  })
})
