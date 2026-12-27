/**
 * #9955 -- cancelling a follow-up the daemon never acknowledged (still 'pending') must not
 * leave its Queued badge stuck. Real store, real `sendInput` and `sendCancelQueued`, real
 * message handler. The daemon answers a cancel for an id it does not hold with its
 * `outgoing_queue_snapshot`; that snapshot clears the cancelled entry, while a pending entry
 * nobody cancelled (still in flight) is left to the send path.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { useConnectionStore, _testQueueInternals } from './connection'
import { _testMessageHandler, clearDeltaBuffers, clearPermissionSplits, resetReplayFlags } from './message-handler'
import { createEmptySessionState } from './utils'
import type { SessionState } from './types'

const SID = 's1'

function boot() {
  clearDeltaBuffers()
  clearPermissionSplits()
  resetReplayFlags()
  const socket = { send: vi.fn(), readyState: 1 } as unknown as WebSocket
  useConnectionStore.setState({
    socket,
    activeSessionId: SID,
    connectionPhase: 'connected',
    sessions: [{
      sessionId: SID, name: SID, cwd: '/tmp', provider: 'claude-sdk', type: 'cli', hasTerminal: false,
      model: null, permissionMode: null, isBusy: false, createdAt: 1,
    }],
    sessionStates: {
      [SID]: {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r-hold',
        messages: [
          { id: 'u-hold', type: 'user_input', content: 'hold the turn', timestamp: 1 },
          { id: 'r-hold', type: 'response', content: 'WAITING', timestamp: 2 },
        ],
      } as SessionState,
    },
  } as never)
  _testMessageHandler.setContext({ url: 'ws://x', token: 't', isReconnect: false, silent: false, socket } as never)
  return socket as unknown as { send: ReturnType<typeof vi.fn> }
}

const send = (f: Record<string, unknown>) => _testMessageHandler.handle({ ...f } as never)
const session = () => useConnectionStore.getState().sessionStates[SID]!
const queued = () => (session().queuedMessages ?? []).map((q) => [q.clientMessageId, q.status])
const snapshot = (ids: string[]) =>
  send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: ids, queueLength: ids.length, recentlyDequeued: [] })

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('cancelling a queued follow-up that was never acknowledged (#9955)', () => {
  it('the snapshot the daemon answers with clears the cancelled pending entry', () => {
    const socket = boot()
    useConnectionStore.getState().sendInput('never acked')
    const id = session().queuedMessages![0]!.clientMessageId as string
    expect(queued()).toEqual([[id, 'pending']])

    expect(useConnectionStore.getState().sendCancelQueued(id)).toBeTruthy()
    expect(socket.send.mock.calls.some(([raw]) => JSON.parse(raw as string).type === 'cancel_queued')).toBe(true)
    expect(queued()).toEqual([[id, 'pending']]) // the answer settles it, not the click

    snapshot([]) // the daemon holds nothing
    expect(queued()).toEqual([])
  })

  it('a pending entry nobody cancelled survives a snapshot that does not list it (still in flight)', () => {
    boot()
    useConnectionStore.getState().sendInput('first')
    useConnectionStore.getState().sendInput('second')
    const [a, b] = session().queuedMessages!.map((q) => q.clientMessageId as string)
    useConnectionStore.getState().sendCancelQueued(a!)
    snapshot([])
    expect(queued()).toEqual([[b, 'pending']])
  })
})

describe('cancelling a follow-up still in the offline buffer (#9955)', () => {
  /** Offline send while busy, then the socket comes back without `claude_ready` (a busy session omits it). */
  function offlineSendThenReconnect(text: string) {
    const frames: Array<Record<string, unknown>> = []
    const offline = { send: vi.fn(), readyState: 3 } as unknown as WebSocket
    useConnectionStore.setState({ socket: offline } as never)
    _testQueueInternals.clear()
    useConnectionStore.getState().sendInput(text)
    const id = session().queuedMessages![0]!.clientMessageId as string
    expect(_testQueueInternals.getQueue()).toHaveLength(1)
    const live = { send: vi.fn((raw: string) => { frames.push(JSON.parse(raw)) }), readyState: 1 } as unknown as WebSocket
    useConnectionStore.setState({ socket: live } as never)
    return { id, frames }
  }
  const inputsFor = (frames: Array<Record<string, unknown>>, id: string) =>
    frames.filter((f) => f.type === 'input' && f.clientMessageId === id)

  it('removes the buffered input, the entry and the bubble, and a later claude_ready sends nothing for it', () => {
    boot()
    const { id, frames } = offlineSendThenReconnect('typed offline')
    useConnectionStore.getState().sendCancelQueued(id)
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
    expect(frames.some((f) => f.type === 'cancel_queued')).toBe(false) // local: the daemon never saw it
    expect(queued()).toEqual([])
    expect(session().messages.some((m) => m.id === id)).toBe(false)
    expect(session().inputDeliveries?.[id]?.status).toBe('cancelled')

    snapshot([]) // the daemon holds nothing
    send({ type: 'claude_ready', sessionId: SID })
    expect(inputsFor(frames, id)).toEqual([])
    expect(queued()).toEqual([])
  })

  it('a drain skips a buffered input whose delivery is cancelled (defence in depth)', () => {
    boot()
    const { id, frames } = offlineSendThenReconnect('typed offline')
    useConnectionStore.setState((st) => ({
      sessionStates: { ...st.sessionStates, [SID]: { ...st.sessionStates[SID]!, inputDeliveries: { ...st.sessionStates[SID]!.inputDeliveries, [id]: { ...st.sessionStates[SID]!.inputDeliveries![id]!, status: 'cancelled' } } } },
    }) as never)
    send({ type: 'claude_ready', sessionId: SID })
    expect(inputsFor(frames, id)).toEqual([])
  })

  it('still sends an uncancelled buffered input on claude_ready', () => {
    boot()
    const { id, frames } = offlineSendThenReconnect('typed offline')
    send({ type: 'claude_ready', sessionId: SID })
    expect(inputsFor(frames, id)).toHaveLength(1)
  })
})
