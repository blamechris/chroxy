/**
 * #9579 — connectProvider / disconnectProvider / requestProviderConnectionStatus.
 * The API key goes on the wire and nowhere else: never into the store.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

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
vi.mock('../utils/auth', () => ({ getAuthToken: () => null }))
;(globalThis as unknown as { WebSocket: unknown }).WebSocket = { OPEN: 1 }

const { useConnectionStore } = await import('./connection')

// Assembled at run time so no key-shaped literal is committed.
const KEY = 'sk-or-v1-' + 'c3'.repeat(32)

function fakeSocket(readyState = 1, throws = false) {
  return { readyState, send: vi.fn<(data: string) => void>(() => { if (throws) throw new Error('send failed') }) }
}

function sentAt(socket: ReturnType<typeof fakeSocket>, i: number): Record<string, unknown> {
  return JSON.parse(socket.send.mock.calls[i]![0])
}

beforeEach(() => {
  useConnectionStore.setState({ socket: null, providerConnections: null } as never)
})

describe('provider connection actions (#9579)', () => {
  it('connectProvider sends the key on the wire, marks pending, and never stores the key', () => {
    const socket = fakeSocket()
    useConnectionStore.setState({ socket } as never)
    expect(useConnectionStore.getState().connectProvider('openrouter', KEY)).toBe(true)
    const sent = sentAt(socket, 0)
    expect(sent).toMatchObject({ type: 'provider_connect', provider: 'openrouter', apiKey: KEY })
    expect(typeof sent.requestId).toBe('string')
    const entry = useConnectionStore.getState().providerConnections!.openrouter!
    expect(entry.pendingAction).toBe('connect')
    expect(entry.pendingRequestId).toBe(sent.requestId)
    expect(JSON.stringify(useConnectionStore.getState().providerConnections).includes(KEY)).toBe(false)
  })

  it('disconnectProvider and status send their messages', () => {
    const socket = fakeSocket()
    useConnectionStore.setState({ socket } as never)
    expect(useConnectionStore.getState().disconnectProvider('openrouter')).toBe(true)
    expect(useConnectionStore.getState().requestProviderConnectionStatus('openrouter')).toBe(true)
    expect(sentAt(socket, 0).type).toBe('provider_disconnect')
    expect(sentAt(socket, 1).type).toBe('provider_connection_status')
    expect(useConnectionStore.getState().providerConnections?.openrouter?.pendingAction).toBe('disconnect')
  })

  it('returns false and marks nothing pending when the socket is closed', () => {
    useConnectionStore.setState({ socket: fakeSocket(3) } as never)
    expect(useConnectionStore.getState().connectProvider('openrouter', KEY)).toBe(false)
    expect(useConnectionStore.getState().providerConnections?.openrouter).toBeUndefined()
  })

  it('a send that does not go on the wire returns false and leaves nothing pending', () => {
    useConnectionStore.setState({ socket: fakeSocket(1, true) } as never)
    expect(useConnectionStore.getState().connectProvider('openrouter', KEY)).toBe(false)
    expect(useConnectionStore.getState().disconnectProvider('openrouter')).toBe(false)
    expect(useConnectionStore.getState().requestProviderConnectionStatus('openrouter')).toBe(false)
    expect(useConnectionStore.getState().providerConnections?.openrouter).toBeUndefined()
  })
})
