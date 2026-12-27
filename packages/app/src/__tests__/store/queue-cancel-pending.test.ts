/**
 * #9955 — cancelling a follow-up the daemon never acknowledged (still 'pending') must not
 * leave its Queued badge stuck. Real store, real `addUserMessage` + `sendInput` (the
 * queued send path) and `sendCancelQueued`, real message handler. The daemon answers a
 * cancel for an id it does not hold with its `outgoing_queue_snapshot`; that snapshot clears
 * the cancelled entry, while a pending entry nobody cancelled (still in flight) is left alone.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../utils/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticWarning: jest.fn(),
  hapticSuccess: jest.fn(),
}));

import { useConnectionStore, _testQueueInternals } from '../../store/connection';
import { _testMessageHandler } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { SessionState } from '../../store/types';

const sent: string[] = [];
function seedBusy(): void {
  useConnectionStore.setState({
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk' }],
    sessionStates: { s1: { ...createEmptySessionState(), isIdle: false, streamingMessageId: 'r-hold' } as unknown as SessionState },
  } as never);
}

beforeEach(() => {
  sent.length = 0;
  _testMessageHandler.setContext(createMockConnectionContext());
  useConnectionStore.setState({
    socket: { readyState: 1, send: (raw: string) => { sent.push(raw); } },
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk' }],
    sessionStates: {
      s1: { ...createEmptySessionState(), isIdle: false, streamingMessageId: 'r-hold' } as unknown as SessionState,
    },
  } as never);
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

const queued = () => (useConnectionStore.getState().sessionStates.s1!.queuedMessages ?? []).map((q) => [q.clientMessageId, q.status]);
const snapshot = (ids: string[]) =>
  _testMessageHandler.handle({
    type: 'outgoing_queue_snapshot', sessionId: 's1', queuedClientMessageIds: ids, queueLength: ids.length, recentlyDequeued: [],
  } as never);

/** The composer's queued send: the optimistic bubble and Queued entry, then the wire send. */
function sendFollowUp(text: string, id: string): void {
  useConnectionStore.getState().addUserMessage(text, undefined, { clientMessageId: id, queued: true });
  expect(useConnectionStore.getState().sendInput(text, undefined, { clientMessageId: id })).toBe('sent');
}

describe('cancelling a queued follow-up that was never acknowledged (#9955)', () => {
  it('the snapshot the daemon answers with clears the cancelled pending entry', () => {
    sendFollowUp('never acked', 'q1');
    expect(queued()).toEqual([['q1', 'pending']]);

    expect(useConnectionStore.getState().sendCancelQueued('q1')).toBeTruthy();
    expect(sent.some((raw) => JSON.parse(raw).type === 'cancel_queued')).toBe(true);
    expect(queued()).toEqual([['q1', 'pending']]); // the answer settles it, not the tap

    snapshot([]); // the daemon holds nothing
    expect(queued()).toEqual([]);
  });

  it('a pending entry nobody cancelled survives a snapshot that does not list it (still in flight)', () => {
    sendFollowUp('first', 'q1');
    sendFollowUp('second', 'q2');
    useConnectionStore.getState().sendCancelQueued('q1');
    snapshot([]);
    expect(queued()).toEqual([['q2', 'pending']]);
  });
});

describe('cancelling a follow-up still in the offline buffer (#9955)', () => {
  /** Offline send while busy, then the socket comes back without `claude_ready` (a busy session omits it). */
  function offlineSendThenReconnect(text: string) {
    const frames: Array<Record<string, unknown>> = []
    const offline = { send: jest.fn(), readyState: 3 }
    useConnectionStore.setState({ socket: offline } as never)
    _testQueueInternals.clear()
    useConnectionStore.getState().addUserMessage(text, undefined, { clientMessageId: 'off1', queued: true })
    useConnectionStore.getState().sendInput(text, undefined, { clientMessageId: 'off1' })
    const id = 'off1'
    expect(_testQueueInternals.getQueue()).toHaveLength(1)
    const live = { send: jest.fn((raw: string) => { frames.push(JSON.parse(raw)) }), readyState: 1 }
    useConnectionStore.setState({ socket: live } as never)
    return { id, frames }
  }
  const inputsFor = (frames: Array<Record<string, unknown>>, id: string) =>
    frames.filter((f) => f.type === 'input' && f.clientMessageId === id)

  it('removes the buffered input, the entry and the bubble, and a later claude_ready sends nothing for it', () => {
    seedBusy()
    const { id, frames } = offlineSendThenReconnect('typed offline')
    useConnectionStore.getState().sendCancelQueued(id)
    expect(_testQueueInternals.getQueue()).toHaveLength(0)
    expect(frames.some((f) => f.type === 'cancel_queued')).toBe(false) // local: the daemon never saw it
    expect(queued()).toEqual([])
    expect(useConnectionStore.getState().sessionStates.s1!.messages.some((m: { id: string }) => m.id === id)).toBe(false)
    expect(useConnectionStore.getState().sessionStates.s1!.inputDeliveries?.[id]?.status).toBe('cancelled')

    snapshot([]) // the daemon holds nothing
    _testMessageHandler.handle({ type: 'claude_ready', sessionId: 's1' } as never)
    expect(inputsFor(frames, id)).toEqual([])
    expect(queued()).toEqual([])
  })

  it('a drain skips a buffered input whose delivery is cancelled (defence in depth)', () => {
    seedBusy()
    const { id, frames } = offlineSendThenReconnect('typed offline')
    useConnectionStore.setState(((st: any) => ({
      sessionStates: { ...st.sessionStates, ['s1']: { ...st.sessionStates['s1']!, inputDeliveries: { ...st.sessionStates['s1']!.inputDeliveries, [id]: { ...st.sessionStates['s1']!.inputDeliveries![id]!, status: 'cancelled' } } } },
    })) as never)
    _testMessageHandler.handle({ type: 'claude_ready', sessionId: 's1' } as never)
    expect(inputsFor(frames, id)).toEqual([])
  })

  it('still sends an uncancelled buffered input on claude_ready', () => {
    seedBusy()
    const { id, frames } = offlineSendThenReconnect('typed offline')
    _testMessageHandler.handle({ type: 'claude_ready', sessionId: 's1' } as never)
    expect(inputsFor(frames, id)).toHaveLength(1)
  })
})
