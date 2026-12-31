import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useConnectionStore } from './connection'
import {
  clearPendingMcpServerOps, handleMessage, MCP_SERVER_OP_TIMEOUT_MESSAGE,
  MCP_SERVER_OP_TIMEOUT_MS, _testMcpServerOpPendingSize,
} from './message-handler'
import { createEmptySessionState } from './utils'
import mcpErrorEnvelopes from '../../../server/tests/fixtures/mcp-error-envelopes.json'

const initialState = useConnectionStore.getState()
let sent: Array<Record<string, unknown>>
let socket: WebSocket

beforeEach(() => {
  sent = []
  socket = {
    readyState: WebSocket.OPEN,
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
  } as unknown as WebSocket
  useConnectionStore.setState({
    socket,
    activeSessionId: 'session-a',
    sessions: [
      { sessionId: 'session-a', name: 'Session A' },
      { sessionId: 'session-b', name: 'Session B' },
    ] as typeof initialState.sessions,
    sessionStates: {
      'session-a': createEmptySessionState(),
      'session-b': createEmptySessionState(),
    },
    serverErrors: [],
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  clearPendingMcpServerOps()
  vi.useRealTimers()
  useConnectionStore.setState(initialState, true)
  vi.restoreAllMocks()
})

describe('MCP error notice session ownership (#10248)', () => {
  describe.each(['add', 'remove'] as const)('%s', (op) => {
    it('keeps an error for A session-scoped after its request times out while B is active', () => {
      vi.useFakeTimers()
      const callback = vi.fn()
      if (op === 'add') {
        useConnectionStore.getState().addMcpServer('filesystem', { command: 'npx' }, 'project', callback)
      } else {
        useConnectionStore.getState().removeMcpServer('filesystem', 'project', callback)
      }
      const requests = sent.filter((frame) => frame.type === `${op}_mcp_server`)
      expect(requests).toHaveLength(1)
      const request = requests[0]!
      expect(request.sessionId).toBe('session-a')
      expect(_testMcpServerOpPendingSize()).toBe(1)
      expect(useConnectionStore.getState().switchSession('session-b')).toBe(true)

      vi.advanceTimersByTime(MCP_SERVER_OP_TIMEOUT_MS)
      expect(_testMcpServerOpPendingSize()).toBe(0)
      expect(callback).toHaveBeenCalledExactlyOnceWith({
        ok: false, code: 'TIMEOUT', message: MCP_SERVER_OP_TIMEOUT_MESSAGE,
      })

      // The server regression test verifies the complete serialized envelopes.
      // Only requestId changes here to correlate with this store's request.
      const envelope = { ...mcpErrorEnvelopes[op], requestId: request.requestId }
      handleMessage(envelope, { socket, url: 'ws://localhost/ws', token: '', isReconnect: false, silent: false })
      expect(callback).toHaveBeenCalledTimes(1)
      const state = useConnectionStore.getState()
      expect(state.activeSessionId).toBe('session-b')
      expect(state.serverErrors).toHaveLength(1)
      expect(state.serverErrors[0]).toMatchObject({
        message: envelope.message, sessionId: 'session-a',
      })
    })

    it.each(['session-a', undefined])('attributes a late error to A with wire sessionId=%s', (sessionId) => {
      const callback = vi.fn()
      if (op === 'add') {
        useConnectionStore.getState().addMcpServer('filesystem', { command: 'npx' }, 'project', callback)
      } else {
        useConnectionStore.getState().removeMcpServer('filesystem', 'project', callback)
      }
      const requests = sent.filter((frame) => frame.type === `${op}_mcp_server`)
      expect(requests).toHaveLength(1)
      const request = requests[0]!
      expect(request.sessionId).toBe('session-a')

      expect(useConnectionStore.getState().switchSession('session-b')).toBe(true)
      handleMessage({
        type: 'error', requestId: request.requestId,
        ...(sessionId ? { sessionId } : {}),
        code: 'MCP_SERVER_NOT_FOUND', message: 'Session A operation failed',
      }, { socket, url: 'ws://localhost/ws', token: '', isReconnect: false, silent: false })

      expect(callback).toHaveBeenCalledExactlyOnceWith({
        ok: false, code: 'MCP_SERVER_NOT_FOUND', message: 'Session A operation failed',
      })
      const state = useConnectionStore.getState()
      expect(state.activeSessionId).toBe('session-b')
      expect(state.serverErrors).toHaveLength(1)
      // App's toast filter hides notices attributed to a different session.
      // Pin the stored attribution rather than inspecting only the sidebar.
      expect(state.serverErrors[0]).toMatchObject({
        message: 'Session A operation failed', sessionId: 'session-a',
      })
      expect(state.switchSession('session-a')).toBe(true)
      expect(useConnectionStore.getState().serverErrors).toEqual(state.serverErrors)
    })
  })

  it('preserves genuinely sessionless MCP errors as global notices', () => {
    handleMessage({
      type: 'error', code: 'MCP_CONFIG_UNSUPPORTED', message: 'Global MCP operation failed',
    }, { socket, url: 'ws://localhost/ws', token: '', isReconnect: false, silent: false })
    expect(useConnectionStore.getState().serverErrors).toHaveLength(1)
    expect(useConnectionStore.getState().serverErrors[0]).toMatchObject({ message: 'Global MCP operation failed' })
    expect(useConnectionStore.getState().serverErrors[0]).not.toHaveProperty('sessionId')
  })

  it('preserves genuinely sessionless unrelated errors as global notices', () => {
    handleMessage({
      type: 'error', code: 'OTHER_ERROR', message: 'Global unrelated operation failed',
    }, { socket, url: 'ws://localhost/ws', token: '', isReconnect: false, silent: false })
    expect(useConnectionStore.getState().serverErrors).toHaveLength(1)
    expect(useConnectionStore.getState().serverErrors[0]).not.toHaveProperty('sessionId')
  })

  it('preserves global notices for errors unrelated to MCP operations', () => {
    handleMessage({
      type: 'error', sessionId: 'session-a', requestId: 'unrelated-request',
      code: 'OTHER_ERROR', message: 'Unrelated operation failed',
    }, { socket, url: 'ws://localhost/ws', token: '', isReconnect: false, silent: false })
    expect(useConnectionStore.getState().serverErrors).toHaveLength(1)
    expect(useConnectionStore.getState().serverErrors[0]).not.toHaveProperty('sessionId')
  })
})
