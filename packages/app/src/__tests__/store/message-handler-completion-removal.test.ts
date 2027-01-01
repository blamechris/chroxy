import { Alert } from 'react-native';
import { useConnectionStore } from '../../store/connection';
import { handleMessage, resetAllHandlerState, SUBSCRIBE_SESSIONS_CHUNK_SIZE } from '../../store/message-handler';
import { useNotificationStore } from '../../store/notifications';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

jest.mock('../../utils/haptics', () => ({
  hapticSuccess: jest.fn(), hapticLight: jest.fn(), hapticMedium: jest.fn(), hapticWarning: jest.fn(),
}));
jest.mock('../../store/persistence', () => ({
  persistActiveSession: jest.fn(async () => {}),
  persistSessionList: jest.fn(),
  persistSessionMessages: jest.fn(),
  clearPersistedSession: jest.fn(async () => {}),
}));

const active = { sessionId: 'active', name: 'Active' };
const other = { sessionId: 'other', name: 'Other' };
const initial = useConnectionStore.getState();
const initialNotifications = useNotificationStore.getState();

function boot() {
  const ctx = createMockConnectionContext();
  useConnectionStore.setState({ activeSessionId: active.sessionId, socket: ctx.socket });
  const send = (frame: Record<string, unknown>) => handleMessage(frame, ctx);
  const result = (sessionId: string) => send({ type: 'result', sessionId, duration: 1, usage: null });
  // Unlike the visible stack, history does not coalesce duplicate completions.
  const completed = () => useNotificationStore.getState().activityHistory
    .filter(n => n.eventType === 'completed').map(n => n.sessionId);
  return { send, result, completed, socket: ctx.socket };
}

afterEach(() => {
  jest.restoreAllMocks();
  resetAllHandlerState();
  useConnectionStore.setState(initial, true);
  useNotificationStore.setState(initialNotifications, true);
});

describe('background completion marks follow session membership (#10062)', () => {
  it.each(['session_list', 'session_timeout'])('retires only the session removed by %s', (type) => {
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const { send, result, completed } = boot();
    const old = { sessionId: 'reused', name: 'Old', isBusy: true };
    send({ type: 'session_list', sessions: [active, old, other] });
    send({ type: 'agent_busy', sessionId: other.sessionId });
    if (type === 'session_timeout') {
      send({ type, sessionId: old.sessionId, name: old.name, idleMs: 600000 });
    } else {
      send({ type, sessions: [active, other] });
    }
    expect(useConnectionStore.getState().sessionStates[old.sessionId]).toBeUndefined();

    const replacement = { sessionId: old.sessionId, name: 'Replacement', isBusy: false };
    send({ type: 'session_list', sessions: [active, replacement, other] });
    result(replacement.sessionId);
    expect(completed()).toEqual([]);
    result(other.sessionId);
    expect(completed()).toEqual([other.sessionId]);

    send({ type: 'session_list', sessions: [active, { ...replacement, isBusy: true }, other] });
    result(replacement.sessionId);
    result(replacement.sessionId);
    expect(completed()).toEqual([other.sessionId, replacement.sessionId]);
  });

  it('keeps a live mark across subscription chunks and replay of the same session', () => {
    const { send, result, completed, socket } = boot();
    const first = Array.from({ length: SUBSCRIBE_SESSIONS_CHUNK_SIZE }, (_, i) => ({
      sessionId: 'bg-' + i, name: 'Background',
    }));
    send({ type: 'session_list', sessions: [active, ...first, { ...other, isBusy: true }] });
    const chunks = jest.mocked(socket.send).mock.calls.map(([raw]) => JSON.parse(String(raw)).sessionIds);
    expect(chunks).toEqual([first.map(s => s.sessionId), [other.sessionId]]);
    send({ type: 'subscriptions_updated', subscribedSessionIds: chunks[0] });
    send({ type: 'subscriptions_updated', subscribedSessionIds: chunks.flat() });
    send({ type: 'history_replay_start', sessionId: other.sessionId, fullHistory: true, truncated: false });
    send({ type: 'result', sessionId: other.sessionId, replayed: true, historySeq: 1 });
    send({ type: 'history_replay_end', sessionId: other.sessionId, latestSeq: 1 });
    expect(completed()).toEqual([]);
    result(other.sessionId);
    expect(completed()).toEqual([other.sessionId]);
  });
});
