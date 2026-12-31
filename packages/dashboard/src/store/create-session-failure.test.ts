/**
 * #9740 -- the create dialog's failure is a refusal attributed to the create it
 * sent, and nothing else. The notice list (`serverErrors`) also holds client-side
 * warnings, server warnings and earlier errors; none of those say why a create
 * failed. Through the real store, its own `createSession` / `addServerError`
 * actions and the real message handler.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

async function setup() {
  const { useConnectionStore } = await import('./connection')
  const { _testMessageHandler } = await import('./message-handler')
  const { findCreateFailure } = await import('./create-failure')
  const send = vi.fn()
  const socket = { send, readyState: WebSocket.OPEN } as unknown as WebSocket
  _testMessageHandler.setContext({
    url: 'ws://localhost:3000', token: 't', isReconnect: false, silent: false, socket,
  })
  useConnectionStore.setState({
    socket, serverErrors: [], createDialogId: null, createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [],
  })
  const state = () => useConnectionStore.getState()
  /** Send a create; return the id it carried on the wire (and the id the store returned). */
  const create = () => {
    send.mockClear()
    const returned = state().createSession({ name: 'demo' })
    const wire = JSON.parse(send.mock.calls[0]![0] as string).requestId as string
    expect(returned).toBe(wire)
    return wire
  }
  /** What the dialog's effect decides for the create `id`, from the real store state. */
  const dialogSees = (id: string) => findCreateFailure(state().createFailures, id)
  return { handle: _testMessageHandler.handle, state, create, dialogSees, send }
}

afterEach(async () => {
  const { useConnectionStore } = await import('./connection')
  const { _testMessageHandler } = await import('./message-handler')
  _testMessageHandler.clearContext()
  useConnectionStore.setState({
    socket: null, serverErrors: [], createDialogId: null, createRecentIds: [], createInFlight: [], createConfirmedSessions: {}, createFailures: [],
  })
})

const refusals: Array<[string, Record<string, unknown>, string]> = [
  ['session_error', { type: 'session_error', message: 'Working directory not allowed' }, 'Working directory not allowed'],
  // The daemon's schema rejection names the field in `message` (#9785) and keeps `details` for older clients.
  ['error (INVALID_MESSAGE)', { type: 'error', code: 'INVALID_MESSAGE', correlationId: 'c0ffee01', message: 'name: Too big: expected string to have <=200 characters', details: 'Too big: expected string to have <=200 characters' }, 'name: Too big: expected string to have <=200 characters'],
  // A daemon older than that sent only `details`; the shared parser shows it instead of its general sentence.
  ['error (INVALID_MESSAGE, no message)', { type: 'error', code: 'INVALID_MESSAGE', correlationId: 'c0ffee01', details: 'Too big: expected string to have <=200 characters' }, 'Too big: expected string to have <=200 characters'],
  ['server_error', { type: 'server_error', correlationId: 'c0ffee02', message: 'Create handler threw', recoverable: true }, 'Create handler threw'],
]

describe('create dialog failure source (#9740)', () => {
  it('#10239 records nothing when an OPEN socket throws, then tracks a successful retry', async () => {
    const { state, send, create } = await setup()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const before = {
        createRecentIds: state().createRecentIds,
        createInFlight: state().createInFlight,
        createConfirmedSessions: state().createConfirmedSessions,
        createFailures: state().createFailures,
      }
      send.mockImplementationOnce(() => { throw new Error('socket is closing') })
      expect(state().createSession({ name: 'demo' })).toBeNull()
      expect(state()).toMatchObject(before)
      expect(state().createInFlight).toEqual([])
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/createSession:.*create request not sent/))
      const id = create()
      expect(state().createRecentIds).toEqual([id])
      expect(state().createInFlight).toEqual([id])
    } finally { warn.mockRestore() }
  })

  it('sends a correlation id the server accepts', async () => {
    const { create } = await setup()
    expect(/^[A-Za-z0-9_-]{1,128}$/.test(create())).toBe(true)
  })

  it('a server error that echoes the create id is the create failure, and still toasts', async () => {
    const { handle, state, create, dialogSees } = await setup()
    const id = create()
    handle({ type: 'session_error', message: 'Working directory not allowed', requestId: id })
    expect(dialogSees(id)).toBe('Working directory not allowed')
    expect(state().serverErrors.map((e) => e.message)).toEqual(['Working directory not allowed'])
    expect(state().createInFlight).toEqual([])
  })

  describe.each(refusals)('an id-less %s frame', (_name, frame, text) => {
    it('during a create is that create\'s failure', async () => {
      const { handle, state, create, dialogSees } = await setup()
      const id = create()
      handle(frame)
      expect(dialogSees(id)).toBe(text)
      expect(state().serverErrors).toHaveLength(1)
      expect(state().createInFlight).toEqual([])
    })

    it('with no create in flight is not a create failure', async () => {
      const { handle, state } = await setup()
      handle(frame)
      expect(state().createFailures).toEqual([])
    })

    it('that arrived before the create was sent is not its failure', async () => {
      const { handle, create, dialogSees } = await setup()
      handle(frame)
      const id = create()
      expect(dialogSees(id)).toBeNull()
    })

    it('that names a request id which is not one of ours is not a create failure', async () => {
      const { handle, state, create, dialogSees } = await setup()
      const id = create()
      handle({ ...frame, requestId: 'someone-elses-request' })
      expect(dialogSees(id)).toBeNull()
      // Nothing is recorded for it, and our create is still unanswered.
      expect(state().createFailures).toEqual([])
      expect(state().createInFlight).toEqual([id])
    })

    it('that names a session is not a create failure', async () => {
      const { handle, create, dialogSees } = await setup()
      const id = create()
      handle({ ...frame, sessionId: 's1' })
      expect(dialogSees(id)).toBeNull()
    })
  })

  it('a create with a 201-character name stops the spinner and the dialog shows the reason (#9785)', async () => {
    const { handle, state, dialogSees } = await setup()
    state().createSession({ name: 'n'.repeat(201) })
    const id = state().createInFlight[0]!
    expect(state().createInFlight).toEqual([id])
    handle({ type: 'error', code: 'INVALID_MESSAGE', correlationId: 'c0ffee03', message: 'name: Too big: expected string to have <=200 characters', details: 'Too big: expected string to have <=200 characters' })
    expect(state().createInFlight).toEqual([])
    expect(dialogSees(id)).toBe('name: Too big: expected string to have <=200 characters')
  })

  it('a warning-severity frame is not a create failure', async () => {
    const { handle, create, dialogSees } = await setup()
    const id = create()
    handle({ type: 'error', code: 'MAX_TOOL_ROUNDS_REACHED', message: 'Tool round limit reached', fatal: false })
    expect(dialogSees(id)).toBeNull()
  })

  it('a client-side notice raised mid-create is not the create failure', async () => {
    const { state, create, dialogSees } = await setup()
    const id = create()
    state().addServerError('Could not send Stop: connection is not open', undefined, 'warning')
    state().addServerError('Client side error, no severity')
    state().addInfoNotification('Update available')
    expect(dialogSees(id)).toBeNull()
    expect(state().createInFlight).toEqual([id])
  })

  it('the echo on success ends "in flight": a later id-less error is not a failure', async () => {
    const { handle, state, create, dialogSees } = await setup()
    const id = create()
    handle({ type: 'session_switched', sessionId: 's1', name: 'demo', cwd: '/tmp', requestId: id })
    expect(state().createInFlight).toEqual([])
    handle({ type: 'session_error', message: 'Unrelated daemon-wide error' })
    expect(dialogSees(id)).toBeNull()
  })

  it('#10238 records the session returned by each create echo and ignores unrelated switches', async () => {
    const { handle, state, create } = await setup()
    const dialog = create()
    const other = create()
    handle({ type: 'session_switched', sessionId: 'selected-elsewhere' })
    handle({ type: 'session_switched', sessionId: 'unknown', requestId: 'unknown-create' })
    expect(state().createInFlight).toEqual([dialog, other])
    handle({ type: 'session_switched', sessionId: 'other-session', requestId: other })
    expect(state().createConfirmedSessions).toEqual({ [other]: 'other-session' })
    expect(state().createInFlight).toEqual([dialog])
    handle({ type: 'session_switched', sessionId: 'dialog-session', requestId: dialog })
    expect(state().createConfirmedSessions).toEqual({ [other]: 'other-session', [dialog]: 'dialog-session' })
    expect(state().createInFlight).toEqual([])
  })

  it('bounds tracking to eight other creates plus one dialog pin, then releases it', async () => {
    const { handle, state, create } = await setup()
    const dialog = create()
    state().setDialogCreateId(dialog)
    const others = Array.from({ length: 32 }, () => create())
    expect(state().createRecentIds).toEqual([dialog, ...others.slice(-8)])
    expect(state().createInFlight).toEqual([dialog, ...others.slice(-8)])
    handle({ type: 'session_switched', sessionId: 'dialog-session', requestId: dialog })
    // Keep a batched confirmation until React consumes it, even across more sends.
    for (let i = 0; i < 8; i++) create()
    expect(state().createConfirmedSessions[dialog]).toBe('dialog-session')
    state().setDialogCreateId(null)
    create()
    expect(state().createRecentIds).toHaveLength(8)
    expect(state().createRecentIds).not.toContain(dialog)
    expect(state().createConfirmedSessions).toEqual({})
  })

  it('retains the pinned dialog refusal until shown, despite eight other refusals', async () => {
    const { handle, state, create, dialogSees } = await setup()
    const dialog = create()
    state().setDialogCreateId(dialog)
    for (let i = 0; i < 8; i++) create()
    handle({ type: 'session_error', requestId: dialog, message: 'Dialog refused' })
    for (let i = 0; i < 8; i++) {
      const other = create()
      handle({ type: 'session_error', requestId: other, message: 'Other refused' })
    }
    expect(dialogSees(dialog)).toBe('Dialog refused')
    expect(state().createFailures).toHaveLength(9)
    state().setDialogCreateId(null)
    create()
    expect(dialogSees(dialog)).toBeNull()
  })

  it('records the echoed confirmation even after an id-less error (#9787)', async () => {
    const { handle, state, create } = await setup()
    const id = create()
    handle({ type: 'server_error', message: 'Daemon-wide error', recoverable: true })
    expect(state().createInFlight).toEqual([])
    handle({ type: 'session_switched', sessionId: 'created', requestId: 'unrelated' })
    expect(state().createConfirmedSessions).not.toHaveProperty(id)
    handle({ type: 'session_switched', sessionId: 'created', requestId: id })
    expect(state().createConfirmedSessions).toEqual({ [id]: 'created' })
    for (let i = 0; i < 8; i++) create()
    expect(state().createConfirmedSessions).toEqual({})
    const next = create()
    handle({ type: 'session_switched', sessionId: 'next', requestId: next })
    expect(state().createConfirmedSessions).toEqual({ [next]: 'next' })
    state().disconnect()
    expect(state().createConfirmedSessions).toEqual({})
  })

  it('disconnect clears the tracking', async () => {
    const { state, create } = await setup()
    state().setDialogCreateId(create())
    state().disconnect()
    expect(state().createDialogId).toBeNull()
    expect(state().createInFlight).toEqual([])
    expect(state().createRecentIds).toEqual([])
    expect(state().createFailures).toEqual([])
  })

  it.each(['forgetSession', '_resetSessionMemory'] as const)('%s clears populated create tracking', async (reset) => {
    const { handle, state, create } = await setup()
    const refused = create()
    handle({ type: 'session_error', requestId: refused, message: 'Refused' })
    const unanswered = create()
    expect(state().createRecentIds).toEqual([refused, unanswered])
    expect(state().createInFlight).toEqual([unanswered])
    expect(state().createFailures).toEqual([{ ids: [refused], message: 'Refused' }])

    state()[reset]()
    expect(state().createRecentIds).toEqual([])
    expect(state().createInFlight).toEqual([])
    expect(state().createFailures).toEqual([])
  })

  it('two creates in flight: each echoed refusal is recorded with its own id, and the dialog keeps its own', async () => {
    const { handle, create, dialogSees } = await setup()
    const dialog = create()
    const other = create() // e.g. the Shell button, sent after the dialog's create
    handle({ type: 'session_error', message: 'Dialog create refused', requestId: dialog })
    handle({ type: 'session_error', message: 'Other create refused', requestId: other })
    expect(dialogSees(dialog)).toBe('Dialog create refused')
    expect(dialogSees(other)).toBe('Other create refused')
  })

  it('a failure the dialog has not yet shown survives another caller sending a create', async () => {
    const { handle, create, dialogSees } = await setup()
    const dialog = create()
    handle({ type: 'session_error', message: 'Dialog create refused', requestId: dialog })
    create()
    expect(dialogSees(dialog)).toBe('Dialog create refused')
  })

  it('a failure from one create is never shown for another', async () => {
    const { handle, create, dialogSees } = await setup()
    const first = create()
    handle({ type: 'session_error', message: 'First refused', requestId: first })
    const second = create()
    expect(dialogSees(second)).toBeNull()
    handle({ type: 'session_error', message: 'Late reply for the first', requestId: first })
    expect(dialogSees(second)).toBeNull()
  })

  it('a refusal about a create that has aged out of the recent window is dropped when another create is sent', async () => {
    const { handle, state, create } = await setup()
    const first = create()
    handle({ type: 'session_error', message: 'First refused', requestId: first })
    expect(state().createFailures).toHaveLength(1)
    for (let i = 0; i < 8; i++) create()
    expect(state().createFailures).toEqual([])
    expect(state().createRecentIds).toHaveLength(8)
    expect(state().createInFlight).toHaveLength(8)
  })
})
