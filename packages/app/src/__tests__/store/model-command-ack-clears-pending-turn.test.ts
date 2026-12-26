/**
 * #9912 — the app's twin of the dashboard test: a typed `/model <id>` in a Claude Code session is
 * applied by the daemon itself and acknowledged `accepted` / `not_dispatched`; no turn runs for it.
 * The app faked a turn when it sent it (thinking row, streamingMessageId 'pending',
 * pendingClientMessageId) and its only other way out is the safety net, which waits the
 * server-advertised stream-stall window (an operator can set minutes). The acknowledgement retires
 * that turn. Real store, real message handler (the shared store-core dispatch).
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

import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { _testMessageHandler } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { SessionState } from '../../store/types';

const state = () => useConnectionStore.getState().sessionStates.s1;
const ack = (id: string, status: string, delivery: string, extra: Record<string, unknown> = {}) =>
  _testMessageHandler.handle({
    type: 'input_ack', sessionId: 's1', clientMessageId: id, status, delivery, retrySafe: false,
    dedupScope: 'process', acceptedAt: 5, ...extra,
  });

let previousStall: number | null = null;

beforeEach(() => {
  jest.useFakeTimers();
  _testMessageHandler.setContext(createMockConnectionContext());
  previousStall = useConnectionLifecycleStore.getState().streamStallTimeoutMs;
  // An operator-set stall window of ten minutes: the safety net would hold the row that long.
  useConnectionLifecycleStore.setState({ streamStallTimeoutMs: 600_000 } as never);
  useConnectionStore.setState({
    socket: { readyState: 1, send: jest.fn() },
    activeSessionId: 's1',
    sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk' }],
    sessionStates: { s1: { ...createEmptySessionState(), isIdle: true } as SessionState },
  } as never);
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  _testMessageHandler.clearContext();
  useConnectionLifecycleStore.setState({ streamStallTimeoutMs: previousStall } as never);
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

/** What the composer does for an idle send: the optimistic bubble and faked turn, then the wire send. */
function send(text: string, id: string) {
  useConnectionStore.getState().addUserMessage(text, undefined, { clientMessageId: id });
  expect(useConnectionStore.getState().sendInput(text, undefined, { clientMessageId: id })).toBe('sent');
}

describe('an applied /model retires the turn the app faked for it (#9912)', () => {
  it('clears the thinking row and pending ids at once and keeps the message', () => {
    send('/model claude-opus-4-1', 'm1');
    expect(state()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'm1' });
    expect(state().messages.map((m) => m.id)).toEqual(['m1', 'thinking']);

    _testMessageHandler.handle({ type: 'model_changed', sessionId: 's1', model: 'claude-opus-4-1' });
    ack('m1', 'accepted', 'not_dispatched', {
      reason: 'model_command_applied', message: 'Model set to claude-opus-4-1 for this session. The next turn uses it.',
    });

    expect(state()).toMatchObject({ streamingMessageId: null, pendingClientMessageId: null, isIdle: true });
    expect(state().messages.map((m) => m.id)).toEqual(['m1']);
    expect(state().messages[0]!.content).toBe('/model claude-opus-4-1');
  });

  it('a send the daemon dispatched keeps its faked turn until the stream arrives', () => {
    send('hello', 'm1');
    ack('m1', 'accepted', 'dispatch_started');
    expect(state()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'm1' });
    expect(state().messages.some((m) => m.id === 'thinking')).toBe(true);
  });
});

describe('#9912 review: the safety net acts only on its own send', () => {
  it('send A\'s timer does not clear send B\'s pending turn', () => {
    useConnectionLifecycleStore.setState({ streamStallTimeoutMs: 5000 } as never);
    send('/model claude-opus-4-1', 'mA');
    ack('mA', 'accepted', 'not_dispatched', { reason: 'model_command_applied' });
    expect(state()).toMatchObject({ streamingMessageId: null, pendingClientMessageId: null });

    jest.advanceTimersByTime(1000);
    send('hello', 'mB');
    expect(state()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'mB' });

    // A's timer (armed at t=0) fires at t=5000: B's turn is intact.
    jest.advanceTimersByTime(4000);
    expect(state()).toMatchObject({ streamingMessageId: 'pending', pendingClientMessageId: 'mB' });
    expect(state().messages.some((m) => m.id === 'thinking')).toBe(true);

    // Control: B's own timer (t=6000) still clears B.
    jest.advanceTimersByTime(1000);
    expect(state()).toMatchObject({ streamingMessageId: null, pendingClientMessageId: null });
    expect(state().messages.some((m) => m.id === 'thinking')).toBe(false);
  });
});

