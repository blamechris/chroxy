/**
 * #9069 — when Stop discards queued follow-ups the dashboard says so: ONE
 * "Not sent" system notice naming every discarded message. Real store, real
 * `sendInterrupt`, real `handleMessage` (the shared store-core dispatch).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ChatMessage } from '@chroxy/store-core'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage } from './message-handler'
import type { SessionState } from './types'

const LONG = 'refactor the authentication module so that it no longer reads the environment directly'

function seed(queued: Array<{ id: string; text: string }>, extra: Partial<SessionState> = {}) {
  useConnectionStore.setState({
    socket: { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket,
    activeSessionId: 's1',
    sessionStates: {
      s1: {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r1',
        messages: [
          { id: 'r1', type: 'response', content: 'working', timestamp: 1 },
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 2 + i }) as ChatMessage),
        ],
        queuedMessages: queued.map((q, i) => ({
          clientMessageId: q.id, text: q.text, queuedAt: 2 + i, status: 'confirmed' as const,
        })),
        ...extra,
      } as SessionState,
    },
  } as never)
}

const dequeue = (id: string | undefined, reason: string, queueLength = 0) =>
  handleMessage({ type: 'message_dequeued', sessionId: 's1', clientMessageId: id, queueLength, reason }, { url: 'wss://t' } as never)

const notices = () =>
  useConnectionStore.getState().sessionStates.s1!.messages.filter((m) => m.id.startsWith('queue-discarded-'))

afterEach(() => {
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never)
})

describe('Stop discarding queued follow-ups (#9069)', () => {
  it('this client pressed Stop: two interrupted dequeues give exactly one notice naming both', () => {
    seed([{ id: 'q1', text: LONG }, { id: 'q2', text: 'and then add\n  tests' }])
    useConnectionStore.getState().sendInterrupt(undefined, { confirmed: true })
    // #9795: the press itself changes nothing; the daemon says what became of each follow-up.
    expect(useConnectionStore.getState().sessionStates.s1!.queuedMessages).toHaveLength(2)
    expect(notices()).toHaveLength(0)

    dequeue('q1', 'interrupted', 1)
    dequeue('q2', 'interrupted', 0)

    const n = notices()
    expect(n).toHaveLength(1)
    expect(n[0]!.type).toBe('system')
    expect(n[0]!.content).toBe(
      'Not sent — Stop discarded 2 queued messages: “refactor the authentication module so that it no longer rea…”, “and then add tests”',
    )
    expect(n[0]!.content).not.toContain('\n')
    expect(useConnectionStore.getState().sessionStates.s1!.queuedMessages).toHaveLength(0)
  })

  it('another client pressed Stop: dequeues for entries still shown give one notice', () => {
    seed([{ id: 'q1', text: 'first' }, { id: 'q2', text: 'second' }])
    dequeue('q1', 'interrupted', 1)
    dequeue('q2', 'interrupted', 0)
    const n = notices()
    expect(n).toHaveLength(1)
    expect(n[0]!.content).toBe('Not sent — Stop discarded 2 queued messages: “first”, “second”')
  })

  it('a single item reads in the singular', () => {
    seed([{ id: 'q1', text: 'only' }])
    dequeue('q1', 'interrupted')
    expect(notices()[0]!.content).toBe('Not sent — Stop discarded 1 queued message: “only”')
  })

  it('a repeated frame for the same id does not add a row', () => {
    seed([{ id: 'q1', text: 'only' }])
    dequeue('q1', 'interrupted')
    dequeue('q1', 'interrupted')
    expect(notices()[0]!.content).toContain('discarded 1 queued message:')
  })

  it('controls: cancelled and flush dequeues produce no notice', () => {
    seed([{ id: 'q1', text: 'a' }, { id: 'q2', text: 'b' }])
    dequeue('q1', 'cancelled', 1)
    dequeue('q2', 'flush', 0)
    expect(notices()).toHaveLength(0)
  })

  it('control: Stop with an empty queue produces no notice', () => {
    seed([])
    useConnectionStore.getState().sendInterrupt(undefined, { confirmed: true })
    expect(notices()).toHaveLength(0)
    expect(useConnectionStore.getState().sessionStates.s1!.interruptedQueued ?? []).toEqual([])
  })
})

const sess = () => useConnectionStore.getState().sessionStates.s1!
const bubbles = () => sess().messages.filter((m) => m.type === 'user_input')

describe('the page that presses Stop behaves exactly like a page that is watching (#9795)', () => {
  const press = () => useConnectionStore.getState().sendInterrupt(undefined, { confirmed: true })
  const snapshot = (extra: Record<string, unknown>) =>
    handleMessage({
      type: 'outgoing_queue_snapshot', sessionId: 's1', queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], ...extra,
    }, { url: 'wss://t' } as never)

  it('after the press and before any frame the follow-ups are still queued and unmarked', () => {
    seed([{ id: 'q1', text: LONG }, { id: 'q2', text: 'second' }])
    const before = sess()
    expect(press()).toBe('sent')
    expect(sess().messages).toBe(before.messages)
    expect(sess().queuedMessages).toBe(before.queuedMessages)
    expect(sess().queuedMessages).toHaveLength(2)
    expect(bubbles().every((m) => m.notSent === undefined)).toBe(true)
    expect(notices()).toHaveLength(0)
  })

  it('interrupted for both marks both, keeps the whole text, empties the strip and adds one notice', () => {
    seed([{ id: 'q1', text: LONG }, { id: 'q2', text: 'second' }])
    press()
    dequeue('q1', 'interrupted', 1)
    dequeue('q2', 'interrupted', 0)
    expect(bubbles().map((m) => [m.id, m.content === (m.id === 'q1' ? LONG : 'second'), m.notSent])).toEqual([
      ['q1', true, 'interrupted'], ['q2', true, 'interrupted'],
    ])
    expect(sess().queuedMessages).toHaveLength(0)
    expect(notices()).toHaveLength(1)
  })

  it('flush for one and interrupted for the other: one ordinary bubble, one marked, a notice naming only the marked one', () => {
    seed([{ id: 'q1', text: 'went through' }, { id: 'q2', text: 'was discarded' }])
    press()
    dequeue('q1', 'flush', 1)
    dequeue('q2', 'interrupted', 0)
    const byId = new Map(bubbles().map((m) => [m.id, m]))
    expect('notSent' in byId.get('q1')!).toBe(false)
    expect(byId.get('q2')!.notSent).toBe('interrupted')
    expect(notices()).toHaveLength(1)
    expect(notices()[0]!.discardedFollowUps?.map((d) => d.id)).toEqual(['q2'])
  })

  it('no frame at all, then a snapshot that reports interrupted: both marked, one notice, queue empty', () => {
    seed([{ id: 'q1', text: 'first' }, { id: 'q2', text: 'second' }])
    press()
    snapshot({ recentlyDequeued: [{ clientMessageId: 'q1', reason: 'interrupted' }, { clientMessageId: 'q2', reason: 'interrupted' }] })
    expect(bubbles().map((m) => m.notSent)).toEqual(['interrupted', 'interrupted'])
    expect(notices()).toHaveLength(1)
    expect(sess().queuedMessages).toHaveLength(0)
  })

  it('no frame at all, then a snapshot that reports flush: ordinary bubbles, no notice, queue empty', () => {
    seed([{ id: 'q1', text: 'first' }])
    press()
    snapshot({ recentlyDequeued: [{ clientMessageId: 'q1', reason: 'flush' }] })
    expect(bubbles().map((m) => 'notSent' in m)).toEqual([false])
    expect(notices()).toHaveLength(0)
    expect(sess().queuedMessages).toHaveLength(0)
  })

  it('still held as queued, the snapshot does not list it, the departure record does not name it, notSentClientMessageIds does: marked, not queued, one notice', () => {
    seed([{ id: 'q1', text: 'first' }])
    snapshot({ notSentClientMessageIds: ['q1'] })
    expect(bubbles().map((m) => m.notSent)).toEqual(['interrupted'])
    expect(sess().queuedMessages).toHaveLength(0)
    expect(notices()).toHaveLength(1)
    expect(notices()[0]!.discardedFollowUps?.map((d) => d.id)).toEqual(['q1'])
  })

  it('a snapshot never marks a bubble the daemon did not name', () => {
    seed([{ id: 'q1', text: 'first' }, { id: 'q2', text: 'second' }])
    snapshot({ notSentClientMessageIds: ['q1'] })
    expect(bubbles().map((m) => [m.id, m.notSent])).toEqual([['q1', 'interrupted'], ['q2', undefined]])
  })

  it('an interrupt that never reached the socket changes nothing', () => {
    seed([{ id: 'q1', text: 'first' }])
    const closing = { readyState: WebSocket.OPEN, send: vi.fn(() => { throw new Error('closing') }) }
    useConnectionStore.setState({ socket: closing as unknown as WebSocket } as never)
    const before = sess()
    expect(press()).not.toBe('sent')
    expect(sess().messages).toBe(before.messages)
    expect(sess().queuedMessages).toBe(before.queuedMessages)
    expect(bubbles()[0]!.notSent).toBeUndefined()
  })

  it('an interrupted discard cancels that follow-up\'s delivery record; a flush leaves it alone', () => {
    const rec = (id: string) => ({
      clientMessageId: id, sessionId: 's1', status: 'queued' as const, delivery: 'queued' as const,
      retrySafe: false, pendingContextItemIds: [], updatedAt: 1,
    })
    seed([{ id: 'q1', text: 'a' }, { id: 'q2', text: 'b' }], { inputDeliveries: { q1: rec('q1'), q2: rec('q2') } })
    press()
    dequeue('q1', 'interrupted', 1)
    dequeue('q2', 'flush', 0)
    const d = sess().inputDeliveries!
    expect(d.q1!.status).toBe('cancelled')
    expect(d.q2!.status).toBe('queued')
  })

  it('a flush for a bubble that was never marked changes nothing', () => {
    seed([{ id: 'q1', text: 'first' }])
    const before = sess().messages
    dequeue('q1', 'flush', 0)
    expect(sess().messages).toBe(before)
  })
})
