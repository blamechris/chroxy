/**
 * `mcp_resource_content` reaches the wait registered for its request id (#6975).
 * Same mocking idiom as dispatch-memory-stack.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('./crypto', () => ({
  createKeyPair: vi.fn(() => ({ publicKey: 'mock-pub', secretKey: 'mock-sec' })),
  deriveSharedKey: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  generateConnectionSalt: vi.fn(() => 'mock-salt'),
  deriveConnectionKey: vi.fn(() => new Uint8Array(32)),
  DIRECTION_CLIENT: 0,
  DIRECTION_SERVER: 1,
}))

vi.mock('./persistence', () => ({
  clearPersistedSession: vi.fn(),
}))

import {
  handleMessage,
  setStore,
  clearDeltaBuffers,
  clearPermissionSplits,
  stopHeartbeat,
  resetReplayFlags,
} from './message-handler'
import type { ConnectionState } from './types'
import { registerMcpResourceRead, clearMcpResourceReads } from './mcp-resource-reads'

function createMockStore(initial: Partial<ConnectionState>) {
  let state = initial as ConnectionState
  return {
    getState: () => state,
    setState: (s: Partial<ConnectionState> | ((prev: ConnectionState) => Partial<ConnectionState>)) => {
      const patch = typeof s === 'function' ? s(state) : s
      state = { ...state, ...patch }
    },
  }
}

function createMockSocket(): WebSocket {
  return {
    send: vi.fn(),
    close: vi.fn(),
    readyState: WebSocket.OPEN,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as WebSocket
}


function baseState(): Partial<ConnectionState> {
  return {
    connectionPhase: 'connected',
    socket: null,
    sessions: [],
    activeSessionId: 's1',
    sessionStates: {},
    messages: [],
  }
}

function reply(over: Record<string, unknown> = {}) {
  return {
    type: 'mcp_resource_content',
    requestId: 'r1',
    server: 'stub',
    uri: 'file:///notes.md',
    sessionId: 's1',
    text: 'hello',
    error: null,
    ...over,
  }
}

describe('dashboard mcp_resource_content dispatch (#6975)', () => {
  let store: ReturnType<typeof createMockStore>
  let mockSocket: WebSocket
  const settled = vi.fn()

  const ctx = () => ({ url: 'wss://t', token: 'tok', socket: mockSocket, isReconnect: false, silent: false })

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    clearDeltaBuffers()
    clearPermissionSplits()
    clearMcpResourceReads()
    mockSocket = createMockSocket()
    store = createMockStore(baseState())
    setStore(store)
    registerMcpResourceRead('r1', 's1', settled)
  })

  afterEach(() => {
    clearMcpResourceReads()
    stopHeartbeat()
    clearDeltaBuffers()
    clearPermissionSplits()
    resetReplayFlags()
  })

  it('settles the waiting request with the text, the type and the omitted-binary count', () => {
    handleMessage(reply({ mimeType: 'text/markdown', omittedBinaryParts: 2 }), ctx() as never)
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled).toHaveBeenCalledWith({ ok: true, text: 'hello', mimeType: 'text/markdown', omittedBinaryParts: 2 })
  })

  it('settles a refusal with its reason and code', () => {
    handleMessage(reply({ text: null, error: 'This is a binary resource and cannot be attached.', code: 'binary' }), ctx() as never)
    expect(settled).toHaveBeenCalledWith({ ok: false, error: 'This is a binary resource and cannot be attached.', code: 'binary' })
  })

  it('changes no store state: the content is never put in the store', () => {
    const before = store.getState()
    handleMessage(reply(), ctx() as never)
    expect(store.getState()).toBe(before)
  })

  it('ignores a reply nobody waits for, or one for another session', () => {
    handleMessage(reply({ requestId: 'unknown' }), ctx() as never)
    handleMessage(reply({ sessionId: 's2' }), ctx() as never)
    expect(settled).not.toHaveBeenCalled()
    handleMessage(reply(), ctx() as never)
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('settles an unreadable reply as a refusal instead of leaving the composer waiting', () => {
    handleMessage({ type: 'mcp_resource_content', requestId: 'r1', server: 5 }, ctx() as never)
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled.mock.calls[0]![0]).toMatchObject({ ok: false })
  })

  it('a reply with both text and an error is a refusal with a generic sentence', () => {
    handleMessage(reply({ text: 'hello', error: 'boom' }), ctx() as never)
    expect(settled).toHaveBeenCalledTimes(1)
    const out = settled.mock.calls[0]![0]
    expect(out.ok).toBe(false)
    expect(out.error).not.toContain('hello')
  })

  it('a reply with neither text nor an error is a refusal', () => {
    handleMessage(reply({ text: null, error: null }), ctx() as never)
    expect(settled.mock.calls[0]![0]).toMatchObject({ ok: false })
  })

  it('a success that names no session is refused; a refusal that names none still settles', () => {
    handleMessage(reply({ sessionId: undefined }), ctx() as never)
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled.mock.calls[0]![0]).toMatchObject({ ok: false })
    clearMcpResourceReads()
    settled.mockClear()
    registerMcpResourceRead('r1', 's1', settled)
    handleMessage(reply({ sessionId: undefined, text: null, error: 'That session is not open.', code: 'session_not_found' }), ctx() as never)
    expect(settled).toHaveBeenCalledWith({ ok: false, error: 'That session is not open.', code: 'session_not_found' })
  })
})
