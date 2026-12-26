import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const store: Record<string, string> = {}
const localStorageMock = {
  getItem: (k: string) => store[k] ?? null,
  setItem: (k: string, v: string) => { store[k] = v },
  removeItem: (k: string) => { delete store[k] },
  clear: () => { for (const k of Object.keys(store)) delete store[k] },
  get length() { return Object.keys(store).length },
  key: (i: number) => Object.keys(store)[i] ?? null,
}
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })
vi.mock('../utils/auth', () => ({ getAuthToken: () => null }))

class MockWebSocket {
  static OPEN = 1
  static instances: MockWebSocket[] = []
  url: string
  readyState = 1
  sent: string[] = []
  closed = 0
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e?: unknown) => void) | null = null
  onerror: ((e?: unknown) => void) | null = null
  constructor(url: string) { this.url = url; MockWebSocket.instances.push(this) }
  send(d: string) { this.sent.push(d) }
  close() { this.closed += 1; this.readyState = 3 }
}
;(globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket
;(globalThis as unknown as { fetch: unknown }).fetch = vi.fn(async () => ({
  ok: true,
  status: 200,
  json: async () => ({ status: 'ok' }),
}))

const { useConnectionStore } = await import('./connection')
const messageHandler = await import('./message-handler')
const { setEncryptionState, getEncryptionState } = messageHandler
const { createKeyPair, deriveSharedKey, encrypt, DIRECTION_SERVER } = await import('./crypto')

/** Open a connection and walk it through health check + WS construction. */
async function openConnected(): Promise<MockWebSocket> {
  const before = MockWebSocket.instances.length
  useConnectionStore.getState().connect('wss://tunnel.example.com/ws', 'tok')
  await vi.advanceTimersByTimeAsync(0)
  const ws = MockWebSocket.instances[before]!
  ws.readyState = 1
  ws.onopen?.()
  await vi.advanceTimersByTimeAsync(0)
  if (!ws.onmessage) throw new Error('mock socket onmessage was not wired')
  return ws
}

/** Install encryption state shared with a peer server key. */
function establishEncryption(): { serverShared: Uint8Array } {
  const clientKp = createKeyPair()
  const serverKp = createKeyPair()
  const clientShared = deriveSharedKey(serverKp.publicKey, clientKp.secretKey)
  const serverShared = deriveSharedKey(clientKp.publicKey, serverKp.secretKey)
  setEncryptionState({ sharedKey: clientShared, sendNonce: 0, recvNonce: 0 })
  return { serverShared }
}

beforeEach(() => {
  vi.useFakeTimers()
  MockWebSocket.instances = []
  for (const k of Object.keys(store)) delete store[k]
  useConnectionStore.setState({
    serverRegistry: [],
    activeServerId: null,
    connectionPhase: 'disconnected',
    wsUrl: null,
    userDisconnected: false,
    serverErrors: [],
  })
})

afterEach(() => {
  setEncryptionState(null)
  useConnectionStore.getState().disconnect()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const malformedFrames = ['null', '[]', '42', '"str"', '{}', '{"type":5}']

describe('malformed socket frames (#9943)', () => {
  describe.each(['plaintext', 'plaintext after encryption', 'decrypted'])('%s', (mode) => {
    it.each(malformedFrames)('drops %s silently and handles the next valid frame', async (raw) => {
      const socket = await openConnected()
      const peer = mode === 'plaintext' ? null : establishEncryption()
      const state = useConnectionStore.getState()
      const dispatch = vi.spyOn(messageHandler, 'handleMessage')
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const envelope = (body: string, nonce: number) => JSON.stringify(
        encrypt(body, peer!.serverShared, nonce, DIRECTION_SERVER),
      )
      const invalid = mode === 'decrypted' ? envelope(raw, 0) : raw
      expect(() => socket.onmessage!({ data: invalid })).not.toThrow()
      expect(useConnectionStore.getState()).toBe(state)
      expect(socket.closed).toBe(0)
      expect(dispatch).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()

      const valid = JSON.stringify({ type: 'server_error', message: 'following valid frame' })
      const nonce = mode === 'decrypted' ? 1 : 0
      socket.onmessage!({ data: peer ? envelope(valid, nonce) : valid })
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(useConnectionStore.getState().serverErrors.map((e) => e.message)).toEqual(['following valid frame'])
      if (peer) expect(getEncryptionState()?.recvNonce).toBe(nonce + 1)
    })
  })
})
