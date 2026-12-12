/**
 * `requestAgentDetail` / `agent_detail` store contract (#6777).
 *
 *  - an open socket gets `get_agent_detail` with name, source, the active session
 *    and a fresh nonce, and the request is recorded as loading;
 *  - a closed socket sends nothing, records nothing and answers false;
 *  - a reply applies only to the pending request (nonce, name, source, session);
 *  - an error reply marks the request failed with the server's reason;
 *  - a malformed reply is dropped;
 *  - a session change clears the request (so a reply for the old one lands nowhere).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useConnectionStore } from './connection'
import { handleMessage, setStore } from './message-handler'
import { createEmptySessionPanels } from './utils'

interface Sent { type: string; [k: string]: unknown }
let sent: Sent[]

function mockSocket(readyState: number = WebSocket.OPEN): WebSocket {
  return {
    send: vi.fn((raw: string) => { sent.push(JSON.parse(raw) as Sent) }),
    close: vi.fn(),
    readyState,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as WebSocket
}

const ctx = () => ({ url: 'wss://t', token: 'tok', socket: useConnectionStore.getState().socket, isReconnect: false, silent: false }) as never

beforeEach(() => {
  sent = []
  useConnectionStore.setState({ socket: mockSocket(), activeSessionId: 's1', agentDetail: null })
  setStore(useConnectionStore)
})

describe('requestAgentDetail (#6777)', () => {
  it('sends the request and records it as loading', () => {
    expect(useConnectionStore.getState().requestAgentDetail('reviewer', 'project')).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'get_agent_detail', name: 'reviewer', source: 'project', sessionId: 's1' })
    const s = useConnectionStore.getState().agentDetail!
    expect(s).toMatchObject({ name: 'reviewer', source: 'project', sessionId: 's1', status: 'loading', requestId: sent[0]!.requestId })
  })

  it('uses a new nonce for each request', () => {
    useConnectionStore.getState().requestAgentDetail('a', 'project')
    useConnectionStore.getState().requestAgentDetail('a', 'project')
    expect(sent[0]!.requestId).not.toBe(sent[1]!.requestId)
  })

  it('sends nothing and records nothing when the socket is closed', () => {
    useConnectionStore.setState({ socket: mockSocket(WebSocket.CLOSED) })
    expect(useConnectionStore.getState().requestAgentDetail('a', 'user')).toBe(false)
    expect(sent).toHaveLength(0)
    expect(useConnectionStore.getState().agentDetail).toBeNull()
  })

  it('sends no sessionId when none is active', () => {
    useConnectionStore.setState({ activeSessionId: null })
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    expect('sessionId' in sent[0]!).toBe(false)
  })
})

describe('agent_detail reply (#6777)', () => {
  const good = (req: Sent, over: Record<string, unknown> = {}) => ({
    type: 'agent_detail', name: req.name, source: req.source, requestId: req.requestId, sessionId: 's1',
    description: 'd', body: 'b', truncated: false, ...over,
  })

  it('applies a matching reply, leaving tools and model absent when the server sent none', () => {
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    handleMessage(good(sent[0]!), ctx())
    const s = useConnectionStore.getState().agentDetail!
    expect(s.status).toBe('loaded')
    expect(s.detail).toEqual({ description: 'd', body: 'b', truncated: false })
    expect('tools' in s.detail!).toBe(false)
    expect('model' in s.detail!).toBe(false)
  })

  it('drops a reply whose nonce, name, source or session is not the pending request\'s', () => {
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    const req = sent[0]!
    for (const over of [{ requestId: 'x' }, { requestId: undefined }, { name: 'b' }, { source: 'project' }, { sessionId: 's2' }]) {
      handleMessage(good(req, over), ctx())
      expect(useConnectionStore.getState().agentDetail!.status).toBe('loading')
    }
  })

  it('drops a reply while the active session is no longer the one asked about', () => {
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    useConnectionStore.setState({ activeSessionId: 's2' })
    handleMessage(good(sent[0]!), ctx())
    expect(useConnectionStore.getState().agentDetail!.status).toBe('loading')
  })

  it('drops a reply when nothing is pending, and a second reply to an answered request', () => {
    handleMessage(good({ type: 'get_agent_detail', name: 'a', source: 'user', requestId: 'r' }), ctx())
    expect(useConnectionStore.getState().agentDetail).toBeNull()
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    handleMessage(good(sent[0]!, { body: 'first' }), ctx())
    handleMessage(good(sent[0]!, { body: 'second' }), ctx())
    expect(useConnectionStore.getState().agentDetail!.detail!.body).toBe('first')
  })

  it('marks the request failed with the server\'s reason', () => {
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    handleMessage({ type: 'agent_detail', name: 'a', source: 'user', requestId: sent[0]!.requestId, error: 'unreadable' }, ctx())
    expect(useConnectionStore.getState().agentDetail).toMatchObject({ status: 'failed', error: 'unreadable' })
  })

  it('drops a malformed reply (over the cap, wrong type) and keeps waiting', () => {
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    handleMessage(good(sent[0]!, { body: 'x'.repeat(40 * 1024) }), ctx())
    handleMessage(good(sent[0]!, { tools: 'Read' }), ctx())
    expect(useConnectionStore.getState().agentDetail!.status).toBe('loading')
  })
})

describe('agentDetail and the session panels (#6777)', () => {
  it('is cleared by the per-session panel reset, and clearAgentDetail clears it', () => {
    expect(createEmptySessionPanels().agentDetail).toBeNull()
    useConnectionStore.getState().requestAgentDetail('a', 'user')
    useConnectionStore.getState().clearAgentDetail()
    expect(useConnectionStore.getState().agentDetail).toBeNull()
  })
})
