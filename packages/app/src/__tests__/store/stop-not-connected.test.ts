/**
 * #9732 — Stop while the app is not connected, through the real connection store.
 *
 * An interrupt is delivered now or not at all (the dashboard's rule since #9708). Not connected,
 * Stop removes no queued follow-up, queues nothing for later and says why; a send that fails on a
 * socket that has just closed says that Stop was not sent; after a reconnect Stop works again and
 * nothing from before it is sent late.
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

import { STOP_DISABLED_REASONS } from '@chroxy/store-core';
import { useConnectionStore, _testQueueInternals } from '../../store/connection';
import { useNotificationStore } from '../../store/notifications';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import type { SessionState } from '../../store/types';

interface FakeSocket {
  readyState: number;
  send: jest.Mock;
}

const OPEN = 1;
const CLOSED = 3;

function seedSession(overrides: Partial<SessionState> = {}, phase = 'disconnected'): void {
  const base = {
    messages: [],
    queuedMessages: [],
    streamingMessageId: null,
    claudeReady: true,
  } as unknown as SessionState;
  useConnectionStore.setState({
    activeSessionId: 'sess-1',
    sessions: [{ sessionId: 'sess-1', name: 'sess-1', provider: 'claude-sdk' }],
    sessionStates: { 'sess-1': { ...base, ...overrides } },
    sessionNotifications: [],
    serverErrors: [],
    socket: null,
  } as never);
  useConnectionLifecycleStore.setState({ connectionPhase: phase } as never);
  useNotificationStore.setState({ serverErrors: [] } as never);
  _testQueueInternals.clear();
}

const active = () => useConnectionStore.getState().sessionStates['sess-1'];
const notices = () => useConnectionStore.getState().serverErrors.map((e) => e.message);

const RUNNING = {
  streamingMessageId: 'live-1',
  messages: [
    { id: 'live-1', type: 'response', content: '...', timestamp: 1 },
    { id: 'q-1', type: 'user_input', content: 'first follow-up', timestamp: 2 },
    { id: 'q-2', type: 'user_input', content: 'second follow-up', timestamp: 3 },
  ],
  queuedMessages: [
    { clientMessageId: 'q-1', text: 'first follow-up', queuedAt: 2, status: 'confirmed' },
    { clientMessageId: 'q-2', text: 'second follow-up', queuedAt: 3, status: 'pending' },
  ],
} as unknown as Partial<SessionState>;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('#9732 — Stop while the app is not connected', () => {
  it.each(Object.keys(STOP_DISABLED_REASONS))('%s: removes no follow-up, queues no interrupt, says the Stop sentence for the phase', (phase) => {
    seedSession(RUNNING, phase);

    const result = useConnectionStore.getState().sendInterrupt();

    expect(result).toBe(false);
    expect(_testQueueInternals.getQueue()).toHaveLength(0);
    expect(active().queuedMessages.map((q) => q.clientMessageId)).toEqual(['q-1', 'q-2']);
    expect(active().messages.filter((m) => m.type === 'user_input').map((m) => m.content))
      .toEqual(['first follow-up', 'second follow-up']);
    expect(active().messages.some((m) => m.notSent)).toBe(false);
    expect(active().messages.some((m) => m.type === 'system')).toBe(false);
    expect(notices()).toEqual([STOP_DISABLED_REASONS[phase as keyof typeof STOP_DISABLED_REASONS]]);
  });

  it('with no turn running it stays silent, and still queues nothing', () => {
    seedSession({}, 'disconnected');
    expect(useConnectionStore.getState().sendInterrupt()).toBe(false);
    expect(_testQueueInternals.getQueue()).toHaveLength(0);
    expect(notices()).toEqual([]);
  });

  it('a socket that is present but not open is treated as not connected', () => {
    seedSession(RUNNING, 'reconnecting');
    const socket: FakeSocket = { readyState: CLOSED, send: jest.fn() };
    useConnectionStore.setState({ socket } as never);

    expect(useConnectionStore.getState().sendInterrupt()).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
    expect(_testQueueInternals.getQueue()).toHaveLength(0);
  });
});

describe('#9732 — a send that fails on a socket that has just closed', () => {
  it('leaves the queue as it was and says Stop was not sent', () => {
    seedSession(RUNNING, 'connected');
    const socket: FakeSocket = {
      readyState: OPEN,
      send: jest.fn(() => { throw new Error('InvalidStateError: socket is closing'); }),
    };
    useConnectionStore.setState({ socket } as never);

    expect(useConnectionStore.getState().sendInterrupt()).toBe(false);

    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(_testQueueInternals.getQueue()).toHaveLength(0);
    expect(active().queuedMessages.map((q) => q.clientMessageId)).toEqual(['q-1', 'q-2']);
    expect(notices()).toEqual(['Stop was not sent. The turn may still be running.']);
    // A second press does not stack the same notice.
    useConnectionStore.getState().sendInterrupt();
    expect(notices()).toHaveLength(1);
  });
});

describe('#9732 — after a reconnect', () => {
  it('Stop works again and the press made while disconnected is not sent late', () => {
    seedSession(RUNNING, 'disconnected');
    useConnectionStore.getState().sendInterrupt();

    // The reconnect drains the offline queue onto the new socket: nothing from before it goes out.
    const reopened: FakeSocket = { readyState: OPEN, send: jest.fn() };
    _testQueueInternals.drain(reopened as unknown as WebSocket);
    expect(reopened.send).not.toHaveBeenCalled();

    useConnectionStore.setState({ socket: reopened } as never);
    useConnectionLifecycleStore.setState({ connectionPhase: 'connected' } as never);
    expect(useConnectionStore.getState().sendInterrupt()).toBe('sent');
    expect(reopened.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(reopened.send.mock.calls[0][0])).toEqual({ type: 'interrupt', sessionId: 'sess-1' });
  });
});

describe('#9732 — the Stop notice does not outlive the outage', () => {
  it('is removed when the connection comes back; other notices are left alone', () => {
    seedSession(RUNNING, 'reconnecting');
    useConnectionStore.getState().sendInterrupt();
    const other = { id: 'server-error-other', category: 'general', message: 'something else', recoverable: true, timestamp: 1 };
    useConnectionStore.setState((st) => ({ serverErrors: [...st.serverErrors, other] }) as never);
    useNotificationStore.getState().addServerError(other as never);
    expect(notices()).toEqual([STOP_DISABLED_REASONS.reconnecting, 'something else']);
    expect(useNotificationStore.getState().serverErrors).toHaveLength(2);

    useConnectionLifecycleStore.setState({ connectionPhase: 'connected' } as never);

    expect(notices()).toEqual(['something else']);
    expect(useNotificationStore.getState().serverErrors.map((e) => e.id)).toEqual(['server-error-other']);
  });
});
