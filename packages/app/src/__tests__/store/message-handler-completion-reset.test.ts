import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { handleMessage, resetAllHandlerState } from '../../store/message-handler';
import { useMultiClientStore } from '../../store/multi-client';
import { useNotificationStore } from '../../store/notifications';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

// Only exercise the phone's in-memory roster and notices. The socket is a
// stub and Jest supplies the in-memory activity-history store.
jest.mock('../../notifications', () => ({ registerForPushNotifications: jest.fn(async () => null) }));
jest.mock('../../utils/haptics', () => ({
  hapticLight: jest.fn(), hapticMedium: jest.fn(), hapticSuccess: jest.fn(), hapticWarning: jest.fn(),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => {}),
}));
jest.mock('../../store/cached-state-owner', () => ({
  discardCachedStateStorage: jest.fn(),
  cachedStateBelongsToOtherIdentity: () => false,
  recordCachedStateOwner: jest.fn(),
}));
jest.mock('../../store/persistence', () => ({
  removeRejectedCredentialIf: jest.fn(async () => {}),
  persistActiveSession: jest.fn(async () => {}),
  persistSessionList: jest.fn(),
  persistSessionMessages: jest.fn(),
  clearPersistedSession: jest.fn(async () => {}),
}));

const initial = useConnectionStore.getState();
const lifecycle = useConnectionLifecycleStore.getState();
const clients = useMultiClientStore.getState();
const notifications = useNotificationStore.getState();
const active = { sessionId: 'active', name: 'Active' };
const reused = 'background';
const banners = () => useConnectionStore.getState().sessionNotifications;
// History counts every dispatch, even when two completions share one banner.
const completed = () => useNotificationStore.getState().activityHistory
  .filter(n => n.eventType === 'completed').map(n => n.sessionName);

function phone(isReconnect = false) {
  const ctx = createMockConnectionContext({ isReconnect, silent: true });
  const send = (frame: Record<string, unknown>) => handleMessage(frame, ctx);
  const roster = (name: string, isBusy: boolean) => {
    useConnectionStore.setState({ activeSessionId: active.sessionId, socket: ctx.socket });
    send({ type: 'session_list', sessions: [active, { sessionId: reused, name, isBusy }] });
  };
  const result = () => send({ type: 'result', sessionId: reused, duration: 1, usage: null });
  const initialize = () => send({ type: 'auth_ok', clientId: 'phone', serverMode: 'cli' });
  return { send, roster, result, initialize };
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => {
  resetAllHandlerState();
  useConnectionStore.setState(initial, true);
  useConnectionLifecycleStore.setState(lifecycle, true);
  useMultiClientStore.setState(clients, true);
  useNotificationStore.setState(notifications, true);
});

describe('background completions across full roster resets (#10390)', () => {
  it.each(['discard', 'fresh connection'])('retires the old mark on %s without erasing history', (reset) => {
    const old = phone();
    old.roster('Old session', true);
    old.result();
    useConnectionStore.getState().dismissSessionNotification(banners()[0]!.id);
    old.send({ type: 'agent_busy', sessionId: reused });
    const next = phone();
    if (reset === 'discard') useConnectionStore.getState().discardCachedState();
    else next.initialize();
    expect(useConnectionStore.getState().sessionStates).toEqual({});
    expect(useConnectionStore.getState().sessions).toEqual([]);

    next.roster('New session', false);
    next.result();
    expect(banners()).toEqual([]);
    expect(completed()).toEqual(['Old session']);
    next.send({ type: 'agent_busy', sessionId: reused });
    next.result();
    next.result();
    expect(banners()).toMatchObject([{ sessionName: 'New session', message: 'Task completed' }]);
    expect(completed()).toEqual(['Old session', 'New session']);
  });

  it('retains a real turn across same-server reconnect, subscription and history replay', () => {
    phone().roster('Ongoing', true);
    const next = phone(true);
    next.initialize();
    expect(useConnectionStore.getState().sessionStates[reused]).toBeDefined();
    next.roster('Ongoing', false);
    next.send({ type: 'subscriptions_updated', subscribedSessionIds: [reused] });
    next.send({ type: 'history_replay_start', sessionId: reused, fullHistory: true, truncated: false });
    next.send({ type: 'result', sessionId: reused, replayed: true, historySeq: 1 });
    next.send({ type: 'history_replay_end', sessionId: reused, latestSeq: 1 });
    expect(completed()).toEqual([]);
    next.result();
    next.result();
    expect(completed()).toEqual(['Ongoing']);
  });
});
