/** Synthetic wire → shared dispatch → phone store → banner regressions (#9956). */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ServerErrorBanners } from '../../components/ServerErrorBanners';
import { _testMessageHandler, _testResetStore, resetAllHandlerState, setStore } from '../../store/message-handler';
import { useNotificationStore } from '../../store/notifications';
import type { ConnectionState, ServerError } from '../../store/types';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { BANNER_ACKS_KEY, getBannerAcks, loadBannerAcks, resetBannerAcksForTests } from '../../utils/bannerAcks';
import { groupServerErrors } from '../../utils/serverErrorGroups';

// node_modules may be shared with another worktree: exercise this checkout's dispatcher.
jest.mock('@chroxy/store-core', () => jest.requireActual('../../../../store-core/src/index'));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  initialWindowMetrics: null,
  SafeAreaInsetsContext: require('react').createContext(null),
}));

const SUMMARY_CODE = 'RESTORE_FAILURES_SUMMARY';
const REASON = 'Their history is kept. Review them under Failed restores in the dashboard\'s Control Room.';
const summary = (snapshot = 'a', count = '27 sessions') => ({
  type: 'session_restore_failed', sessionId: `restore-summary-${snapshot}`,
  errorCode: SUMMARY_CODE, name: count, errorMessage: REASON,
});
const live = (id = 'live', name = 'Live session') => ({
  type: 'session_restore_failed', sessionId: id, name,
  errorCode: 'MISSING_LOCATOR', errorMessage: 'No native locator',
});
const summaryText = (count = '27 sessions') => `Failed to restore ${count}: ${REASON}`;

let state: ConnectionState;
let tree: renderer.ReactTestRenderer | undefined;
function setState(update: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) {
  state = { ...state, ...(typeof update === 'function' ? update(state) : update) };
}
function receive(msg: Record<string, unknown>) { _testMessageHandler.handle(msg); }
function authenticate() {
  _testMessageHandler.setContext(createMockConnectionContext({ isReconnect: true }));
  receive({ type: 'auth_ok', clientId: 'phone', serverMode: 'cli', encryption: 'disabled' });
  receive({ type: 'server_mode', mode: 'cli' });
  receive({ type: 'status', connected: true });
}
function roster() { receive({ type: 'session_list', sessions: [] }); }
function groups() { return groupServerErrors(state.serverErrors, getBannerAcks().dismissed); }
function mount() {
  const render = () => <ServerErrorBanners errors={state.serverErrors} onDismissError={(id) => {
    setState({ serverErrors: state.serverErrors.filter((e) => e.id !== id) });
  }} />;
  act(() => { tree = renderer.create(render()); });
  return {
    update: () => act(() => { tree!.update(render()); }),
    texts: () => tree!.root.findAll((n) => n.type === Text && n.props.testID === 'server-error-text').map((n) => n.props.children),
    dismissText: (text: string) => act(() => {
      const banner = tree!.root.findAll((n) => n.props.testID === 'server-error-banner')
        .find((n) => n.findAll((t) => t.props.testID === 'server-error-text' && t.props.children === text).length > 0)!;
      banner.findAll((n) => n.props.testID === 'server-error-dismiss')[0].props.onPress();
    }),
  };
}
beforeEach(async () => {
  jest.useFakeTimers();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  resetAllHandlerState();
  useNotificationStore.getState().reset();
  resetBannerAcksForTests();
  await loadBannerAcks();
  state = { activeSessionId: null, sessions: [], sessionStates: {}, serverErrors: [] } as unknown as ConnectionState;
  setStore({ getState: () => state, setState, subscribe: () => () => {} } as never);
  _testMessageHandler.setContext(createMockConnectionContext());
});
afterEach(() => {
  if (tree) act(() => tree!.unmount());
  tree = undefined;
  resetAllHandlerState();
  _testResetStore();
  jest.restoreAllMocks();
});

it.each([false, true])('refreshes 27 → one → zero across reconnects with banners expanded=%s', (expanded) => {
  authenticate();
  roster();
  receive(summary());
  receive({ type: 'server_error', message: 'Unrelated live warning A', recoverable: true });
  receive({ type: 'server_error', message: 'Unrelated live warning B', recoverable: true });
  const warnings = state.serverErrors.filter((e) => e.category === 'general');
  const m = mount();
  if (expanded) act(() => { tree!.root.findAll((n) => n.props.testID === 'server-error-more')[0].props.onPress(); });
  expect(m.texts()).toEqual(expanded
    ? ['Unrelated live warning B', 'Unrelated live warning A', summaryText()]
    : ['Unrelated live warning B', 'Unrelated live warning A']);

  authenticate();
  // auth alone is not the roster refresh; retain notices through the handshake.
  expect(state.serverErrors.some((e) => e.errorCode === SUMMARY_CODE)).toBe(true);
  roster();
  receive(live('remaining', 'One remaining'));
  expect(state.serverErrors.some((e) => e.errorCode === SUMMARY_CODE)).toBe(false);
  expect(state.serverErrors.filter((e) => e.category === 'general')).toEqual(warnings);
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
  m.update();
  const remainingText = 'Failed to restore One remaining: No native locator';
  expect(m.texts()).toEqual(expanded
    ? [remainingText, 'Unrelated live warning B', 'Unrelated live warning A']
    : [remainingText, 'Unrelated live warning B']);
  // Also expand the full single-failure message, rather than only the notice list.
  act(() => { tree!.root.findAll((n) => n.props.testID === 'server-error-message')[0].props.onPress(); });
  expect(tree!.root.findAll((n) => n.type === Text && n.props.testID === 'server-error-text')[0].props.numberOfLines).toBeUndefined();

  const retained = [...state.serverErrors];
  authenticate();
  roster(); // Zero failures means the server sends no session_restore_failed frame.
  expect(state.serverErrors).toEqual(retained); // Individual/live notices are not snapshots.
  expect(useNotificationStore.getState().serverErrors).toEqual(retained);
  m.update();
  expect(m.texts()).not.toContain(summaryText());
});

it('clears a previous summary even when reconnect has no failures or active history replay', () => {
  authenticate();
  roster();
  receive(summary());
  const m = mount();
  authenticate();
  roster();
  expect(state.serverErrors).toEqual([]);
  expect(useNotificationStore.getState().serverErrors).toEqual([]);
  m.update();
  expect(tree!.toJSON()).toBeNull();
});

it('refreshes only the first valid roster after auth, preserving live failures and later summaries', () => {
  receive(summary());
  receive({ ...summary('legacy'), errorCode: undefined });
  receive(live());
  roster(); // A routine roster is not a reconnect boundary.
  expect(state.serverErrors.some((e) => e.errorCode === SUMMARY_CODE)).toBe(true);
  authenticate();
  receive({ type: 'session_list', sessions: null });
  receive(live('during-handshake'));
  expect(state.serverErrors.some((e) => e.errorCode === SUMMARY_CODE)).toBe(true);
  roster();
  expect(state.serverErrors.map((e) => e.sessionId)).toEqual(['restore-summary-legacy', 'live', 'during-handshake']);
  receive(summary('b', '26 sessions'));
  roster(); // Later lists (turn end/session switch) must not erase the fresh snapshot.
  receive(live('later'));
  expect(state.serverErrors.some((e) => e.sessionId === 'restore-summary-b')).toBe(true);
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
  authenticate();
  roster();
  expect(state.serverErrors.map((e) => e.sessionId)).toEqual(['restore-summary-legacy', 'live', 'during-handshake', 'later']);
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
});

it('keeps a fresh summary that arrives before the first valid roster after auth', () => {
  receive(summary('old', '27 sessions'));
  authenticate();
  receive({ type: 'session_list', sessions: null }); // rejected first roster
  receive(summary('fresh', '26 sessions'));
  roster();
  expect(state.serverErrors.filter((e) => e.errorCode === SUMMARY_CODE).map((e) => e.sessionId)).toEqual(['restore-summary-fresh']);
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
});

it('retains local summary dismissals when the same snapshot is replayed after the refresh', async () => {
  authenticate();
  roster();
  receive(summary());
  const m = mount();
  m.dismissText(summaryText());
  await Promise.resolve();
  const saved = await AsyncStorage.getItem(BANNER_ACKS_KEY);
  const dismissed = { ...getBannerAcks().dismissed };
  authenticate();
  roster();
  receive(summary());
  m.update();
  expect(m.texts()).toEqual([]);
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
  expect(getBannerAcks().dismissed).toEqual(dismissed);
  expect(await AsyncStorage.getItem(BANNER_ACKS_KEY)).toBe(saved);
  receive(summary('changed', '26 sessions'));
  m.update();
  expect(m.texts()).toEqual([summaryText('26 sessions')]);
});

it('keeps the server wording for 27 plus one live failure, without inventing 2 or 28 sessions', () => {
  receive(summary());
  receive(live());
  expect(state.serverErrors[0]).toMatchObject({ errorCode: SUMMARY_CODE, sessionId: 'restore-summary-a' });
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
  expect(groups().map((g) => g.message)).toEqual(['Failed to restore Live session: No native locator', summaryText()]);
  expect(mount().texts()).toEqual(['Failed to restore Live session: No native locator', summaryText()]);
});

it('coalesces reconnect copies and replaces a changed, overlapping summary in both stores', () => {
  receive(summary());
  receive(live());
  const first = state.serverErrors[0];
  receive(summary());
  expect(state.serverErrors).toHaveLength(2);
  expect(state.serverErrors[0]).toEqual(first);
  receive(summary('b', '26 sessions'));
  expect(state.serverErrors).toHaveLength(2);
  expect(state.serverErrors.map((e) => e.message)).toEqual(['Failed to restore Live session: No native locator', summaryText('26 sessions')]);
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
  expect(groups().map((g) => g.message)).toEqual([summaryText('26 sessions'), 'Failed to restore Live session: No native locator']);
  expect(mount().texts()).toEqual([summaryText('26 sessions'), 'Failed to restore Live session: No native locator']);
});

it('replaces a summary whose wording changed even when its synthetic ID is unchanged', () => {
  receive(summary());
  receive({ ...summary(), errorMessage: 'Updated recovery instructions.' });
  expect(state.serverErrors).toHaveLength(1);
  expect(state.serverErrors[0].message).toBe('Failed to restore 27 sessions: Updated recovery instructions.');
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
});

it('preserves uncoded legacy text and never interprets a real session title as a count', () => {
  const { errorCode: _code, ...legacy } = summary();
  receive(legacy);
  receive({ ...live('real-session', '27 sessions'), errorCode: undefined });
  receive(live());
  expect(groups().map((g) => g.message)).toEqual([
    'Failed to restore Live session: No native locator',
    'Failed to restore 27 sessions: No native locator',
    summaryText(),
  ]);
  const m = mount();
  act(() => { tree!.root.findAll((n) => n.props.testID === 'server-error-more')[0].props.onPress(); });
  expect(m.texts()).toEqual(groups().map((g) => g.message));
});

it('keeps only the latest ten notices, without deriving a total from a partial ring', () => {
  receive(summary());
  for (let i = 0; i < 12; i++) receive({ ...live(`s${i}`, `Session ${i}`), errorCode: undefined });
  expect(state.serverErrors).toHaveLength(10);
  expect(state.serverErrors.some((e) => e.sessionId === 'restore-summary-a')).toBe(false);
  receive(summary('b'));
  expect(state.serverErrors).toHaveLength(10);
  expect(groups().find((g) => g.members.some((e) => e.errorCode === SUMMARY_CODE))?.message).toBe(summaryText());
  expect(useNotificationStore.getState().serverErrors).toEqual(state.serverErrors);
  expect(mount().texts()).toContain(summaryText());
});

it('persists an explicit dismissal across reconnect and reload, but shows a changed snapshot', async () => {
  receive(summary());
  receive(live());
  const m = mount();
  m.dismissText(summaryText());
  // Await the fire-and-forget persistence, then reload the actual saved acknowledgements.
  await Promise.resolve();
  const saved = await AsyncStorage.getItem(BANNER_ACKS_KEY);
  expect(saved).not.toBeNull();
  act(() => resetBannerAcksForTests());
  await act(async () => { await loadBannerAcks(); });
  receive(summary());
  m.update();
  expect(m.texts()).toEqual(['Failed to restore Live session: No native locator']);
  receive(summary('b', '26 sessions'));
  m.update();
  expect(m.texts()).toContain(summaryText('26 sessions'));
  expect(await AsyncStorage.getItem(BANNER_ACKS_KEY)).toBe(saved);
});

it('elapsed timers never acknowledge a notice or rewrite saved history before reconnect', async () => {
  useNotificationStore.getState().addSessionNotification({
    id: 'history', sessionId: 'live', sessionName: 'Live', eventType: 'completed', message: 'Done', timestamp: Date.now(),
  });
  receive(summary());
  const m = mount();
  const errors: ServerError[] = [...state.serverErrors];
  const history = [...useNotificationStore.getState().activityHistory];
  const saved = await AsyncStorage.multiGet(await AsyncStorage.getAllKeys());
  act(() => { jest.advanceTimersByTime(60 * 60 * 1000); });
  expect(state.serverErrors).toEqual(errors);
  expect(getBannerAcks().dismissed).toEqual({});
  expect(await AsyncStorage.multiGet(await AsyncStorage.getAllKeys())).toEqual(saved);
  expect(useNotificationStore.getState().activityHistory).toEqual(history);
  receive(summary());
  m.update();
  expect(state.serverErrors).toEqual(errors);
  expect(m.texts()).toEqual([summaryText()]);
});
