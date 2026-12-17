/**
 * #9740 -- the create dialog's failure is the `session_error` that echoes the id
 * of the create this client sent, and nothing else. The notice list
 * (`serverErrors`) also holds client-side warnings, server warnings and earlier
 * errors; none of those say why a create failed. Through the real store, its own
 * `createSession` / `addServerError` actions and the real message handler.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

async function setup() {
  const { useConnectionStore } = await import('./connection')
  const { _testMessageHandler } = await import('./message-handler')
  const send = vi.fn()
  const socket = { send, readyState: WebSocket.OPEN } as unknown as WebSocket
  _testMessageHandler.setContext({
    url: 'ws://localhost:3000', token: 't', isReconnect: false, silent: false, socket,
  })
  useConnectionStore.setState({
    socket,
    serverErrors: [],
    createSessionRequestId: null,
    createSessionFailure: null,
  })
  const state = () => useConnectionStore.getState()
  /** Send a create and return the correlation id it carried on the wire. */
  const create = () => {
    send.mockClear()
    expect(state().createSession({ name: 'demo' })).toBe(true)
    return JSON.parse(send.mock.calls[0]![0] as string).requestId as string
  }
  return { handle: _testMessageHandler.handle, state, create }
}

afterEach(async () => {
  const { useConnectionStore } = await import('./connection')
  const { _testMessageHandler } = await import('./message-handler')
  _testMessageHandler.clearContext()
  useConnectionStore.setState({
    socket: null,
    serverErrors: [],
    createSessionRequestId: null,
    createSessionFailure: null,
  })
})

describe('create dialog failure source (#9740)', () => {
  it('sends a correlation id the server accepts', async () => {
    const { create } = await setup()
    const id = create()
    expect(typeof id).toBe('string')
    expect(/^[A-Za-z0-9_-]{1,128}$/.test(id)).toBe(true)
  })

  it('a server error that echoes the create id is the create failure, and still toasts', async () => {
    const { handle, state, create } = await setup()
    const id = create()
    handle({ type: 'session_error', message: 'Working directory not allowed', requestId: id })
    expect(state().createSessionFailure).toEqual({ requestId: id, message: 'Working directory not allowed' })
    expect(state().serverErrors.map((e) => e.message)).toEqual(['Working directory not allowed'])
  })

  it('a client-side warning raised mid-create is not the create failure', async () => {
    const { state, create } = await setup()
    create()
    state().addServerError('Could not send Stop: connection is not open', undefined, 'warning')
    expect(state().createSessionFailure).toBeNull()
    expect(state().serverErrors).toHaveLength(1)
  })

  it('a server warning or info notice mid-create is not the create failure', async () => {
    const { handle, state, create } = await setup()
    create()
    handle({ type: 'server_error', category: 'general', message: 'Tunnel is slow', recoverable: true })
    state().addInfoNotification('Update available')
    expect(state().createSessionFailure).toBeNull()
  })

  it('an error for some other request mid-create is not the create failure', async () => {
    const { handle, state, create } = await setup()
    create()
    handle({ type: 'session_error', message: 'Other request refused', requestId: 'someone-else' })
    handle({ type: 'session_error', message: 'No id at all' })
    expect(state().createSessionFailure).toBeNull()
    expect(state().serverErrors).toHaveLength(2)
  })

  it('an error already in the list before the create is sent is not taken, and a new create forgets the old failure', async () => {
    const { handle, state, create } = await setup()
    state().addServerError('Stale failure from before')
    const first = create()
    expect(state().createSessionFailure).toBeNull()
    handle({ type: 'session_error', message: 'First create refused', requestId: first })
    expect(state().createSessionFailure?.message).toBe('First create refused')
    const second = create()
    expect(second).not.toBe(first)
    expect(state().createSessionFailure).toBeNull()
    // The first create's late echo can no longer be mistaken for the second's.
    handle({ type: 'session_error', message: 'Late reply for the first', requestId: first })
    expect(state().createSessionFailure).toBeNull()
  })
})
