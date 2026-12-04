/**
 * #8341 -- a permission_request delivered twice for a background session (the
 * connect-time unfiltered resend plus the per-session resend after the
 * subscribe_sessions replay) must leave ONE activity-history row, not two.
 * Driven through the real handleMessage and the real notification store.
 */
import { _testMessageHandler, setStore } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import { useNotificationStore } from '../../store/notifications';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ConnectionState } from '../../store/types';

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(() => Promise.resolve(null)),
    setItem: jest.fn(() => Promise.resolve()),
    removeItem: jest.fn(() => Promise.resolve()),
  },
}));

function boot() {
  let state = {
    activeSessionId: 's1',
    sessions: [
      { sessionId: 's1', name: 'Active' } as any,
      { sessionId: 's2', name: 'Background' } as any,
    ],
    sessionStates: { s1: createEmptySessionState(), s2: createEmptySessionState() },
    sessionNotifications: [],
    serverErrors: [],
  } as unknown as ConnectionState;
  const store = {
    getState: () => state,
    setState: (u: any) => { state = { ...state, ...(typeof u === 'function' ? u(state) : u) }; },
    subscribe: () => () => {},
    destroy: () => {},
  };
  setStore(store as any);
  _testMessageHandler.setContext(createMockConnectionContext());
  return store;
}

const frame = (sessionId: string, requestId: string) => ({
  type: 'permission_request', sessionId, requestId, tool: 'Bash', description: 'Run npm test',
  input: { command: 'npm test' },
});

const rows = (type = 'permission') =>
  useNotificationStore.getState().activityHistory.filter((e) => e.eventType === type);

beforeEach(() => {
  useNotificationStore.setState({ activityHistory: [], sessionNotifications: [] });
});

describe('permission_request activity history (#8341)', () => {
  it('records one row for a duplicate delivery to a background session', () => {
    const store = boot();
    _testMessageHandler.handle(frame('s2', 'req-1'));
    _testMessageHandler.handle(frame('s2', 'req-1'));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].requestId).toBe('req-1');
    expect(store.getState().sessionNotifications).toHaveLength(1);
  });

  it('still adds a row for a different request on the same session', () => {
    boot();
    _testMessageHandler.handle(frame('s2', 'req-1'));
    _testMessageHandler.handle(frame('s2', 'req-2'));
    expect(rows().map((e) => e.requestId)).toEqual(['req-1', 'req-2']);
  });

  it('dedupes after in-memory state was reset but history persisted', () => {
    boot();
    _testMessageHandler.handle(frame('s2', 'req-1'));
    boot(); // fresh connection store: prompt list gone, activity history kept
    _testMessageHandler.handle(frame('s2', 'req-1'));
    expect(rows()).toHaveLength(1);
  });

  it('records nothing for the active session', () => {
    boot();
    _testMessageHandler.handle(frame('s1', 'req-1'));
    _testMessageHandler.handle(frame('s1', 'req-1'));
    expect(rows()).toHaveLength(0);
  });

  it('keeps entries without a requestId appending as before', () => {
    boot();
    const add = useNotificationStore.getState().addSessionNotification;
    const n = (id: string) => ({ id, sessionId: 's2', sessionName: 'B', eventType: 'completed' as const, message: 'done', timestamp: Date.now() });
    add(n('a'));
    add(n('b'));
    expect(rows('completed')).toHaveLength(2);
  });

  it('keeps the first-arrival timestamp and position when redelivered later', () => {
    boot();
    const nowSpy = jest.spyOn(Date, 'now');
    const base = 1_800_000_000_000;
    nowSpy.mockReturnValue(base);
    _testMessageHandler.handle(frame('s2', 'req-1'));
    nowSpy.mockReturnValue(base + 1000);
    _testMessageHandler.handle(frame('s2', 'req-2'));
    nowSpy.mockReturnValue(base + 600_000);
    _testMessageHandler.handle(frame('s2', 'req-1'));
    nowSpy.mockRestore();
    const r = rows();
    expect(r.map((e) => e.requestId)).toEqual(['req-1', 'req-2']);
    expect(r[0].timestamp).toBe(base);
  });

  it('keys on eventType too: same requestId, different event type, two rows', () => {
    boot();
    const add = useNotificationStore.getState().addSessionNotification;
    const n = (id: string, eventType: 'permission' | 'completed') => ({
      id, sessionId: 's2', sessionName: 'B', eventType, message: 'm', timestamp: Date.now(), requestId: 'req-1',
    });
    add(n('a', 'permission'));
    add(n('b', 'completed'));
    expect(useNotificationStore.getState().activityHistory).toHaveLength(2);
  });

  it('dedupes against rows hydrated from storage and keeps old rows without requestId', async () => {
    boot();
    const now = Date.now();
    (AsyncStorage.getItem as jest.Mock).mockResolvedValueOnce(JSON.stringify([
      { id: 'old', sessionId: 's2', sessionName: 'B', eventType: 'permission', message: 'old', timestamp: now - 5000 },
      { id: 'h', sessionId: 's2', sessionName: 'B', eventType: 'permission', message: 'Bash', timestamp: now - 4000, requestId: 'req-1' },
    ]));
    await useNotificationStore.getState().loadActivityHistory();
    _testMessageHandler.handle(frame('s2', 'req-1'));
    const r = rows();
    expect(r.map((e) => e.id)).toEqual(['old', 'h']);
    expect(r[1].timestamp).toBe(now - 4000);
  });
});
