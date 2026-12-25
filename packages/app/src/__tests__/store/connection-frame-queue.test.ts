/**
 * #9925 — the socket path of the incoming-frame queue: a burst yields to the
 * user between slices, and a socket that is closed, replaced, timed out or
 * disconnected never has its queued frames applied.
 *
 * The queue's clock is virtual (1 "ms" per frame processed) and its
 * continuations are run by hand (`runNext` = "the event loop reached the next
 * macrotask"), so no test waits on real time.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('dev-id-123')),
  setItemAsync: jest.fn(() => Promise.resolve()),
}));

import * as SecureStore from 'expo-secure-store';
import { getReplayWindowDepth, resetReplayReconcile } from '@chroxy/store-core';
import {
  useConnectionStore,
  __resetDeviceIdCacheForTests,
  __setFrameQueueTimingForTests,
  __frameQueueForTests,
} from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { resetReconnectAttempt, HANDSHAKE_TIMEOUT_MS } from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { connectBurst, sessionId, type Frame } from '../../test-utils/connect-burst-fixture';
import {
  installMockWebSocket,
  flushPromises,
  mockHealthyFetch,
  manualTiming,
  frameData,
  type FakeSocket,
  type ManualTiming,
} from '../../test-utils/mock-socket-connection';

const BUDGET = 4;
const AUTH: Frame = { type: 'auth_ok', serverMode: 'cli', protocolVersion: 1 };
const originalFetch = global.fetch;
let ws: ReturnType<typeof installMockWebSocket>;
let mt: ManualTiming;

beforeEach(() => {
  jest.useFakeTimers();
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  resetReplayReconcile({ clearCursors: true });
  (SecureStore.getItemAsync as jest.Mock).mockResolvedValue('dev-id-123');
  useConnectionStore.setState({ sessionStates: {}, sessions: [], activeSessionId: null, socket: null });
  useConnectionLifecycleStore.setState({ connectionPhase: 'disconnected', connectionError: null, connectionRetryCount: 0, wsUrl: null });
  ws = installMockWebSocket();
  mockHealthyFetch();
  mt = manualTiming(() => __frameQueueForTests.stats.framesProcessed, BUDGET);
  __setFrameQueueTimingForTests(mt.timing);
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  __setFrameQueueTimingForTests(null);
  resetReplayReconcile({ clearCursors: true });
  global.fetch = originalFetch;
  ws.restore();
  jest.useRealTimers();
});

async function open(url = 'wss://tunnel.example.com'): Promise<FakeSocket> {
  const before = ws.instances.length;
  useConnectionStore.getState().connect(url, 'tok', { silent: true });
  await flushPromises();
  const s = ws.instances[before]!;
  s.readyState = 1;
  return s;
}

const deliver = (s: FakeSocket, fs: Frame[]) => { for (const f of fs) s.onmessage!(frameData(f)); };
const messageCount = () => Object.values(useConnectionStore.getState().sessionStates)
  .reduce((n, ss) => n + ss.messages.length, 0);
const burst = () => connectBurst({ sessions: 3, entriesPerSession: 30, chunk: 5, largeResultEvery: 0 });

describe('incoming frame queue on the socket path (#9925)', () => {
  it('works a burst in slices; a tap between slices is applied at once, ahead of the backlog', async () => {
    const s = await open();
    deliver(s, [AUTH]);
    mt.runAll();
    const fs = burst();
    deliver(s, fs);
    // Only the first slice ran inside the deliveries; the rest waits.
    expect(__frameQueueForTests.pending).toBe(fs.length - BUDGET);
    expect(mt.tasks).toHaveLength(1);
    mt.runNext();
    expect(__frameQueueForTests.pending).toBe(fs.length - 2 * BUDGET);

    // The user taps another session's tab while most of the burst is queued.
    s.send.mockClear();
    useConnectionStore.getState().switchSession(sessionId(2));
    expect(useConnectionStore.getState().activeSessionId).toBe(sessionId(2));
    const sent = s.send.mock.calls.map((c) => JSON.parse(c[0] as string).type);
    expect(sent).toContain('switch_session');
    expect(__frameQueueForTests.pending).toBeGreaterThan(0);

    mt.runAll();
    expect(__frameQueueForTests.pending).toBe(0);
    expect(useConnectionStore.getState().activeSessionId).toBe(sessionId(2));
    for (let i = 0; i < 3; i++) {
      expect(useConnectionStore.getState().sessionStates[sessionId(i)]!.messages.length).toBeGreaterThan(10);
    }
  });

  it('Disconnect drops the queued backlog, arms no continuation and applies nothing after it', async () => {
    const s = await open();
    deliver(s, [AUTH]);
    mt.runAll();
    deliver(s, burst());
    mt.runNext();
    const applied = messageCount();
    expect(__frameQueueForTests.pending).toBeGreaterThan(0);

    useConnectionStore.getState().disconnect();
    expect(__frameQueueForTests.pending).toBe(0);
    expect(mt.tasks).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
    mt.runAll();
    expect(messageCount()).toBe(applied);
  });

  it('a replaced socket\'s queued frames never reach the connection that replaced it', async () => {
    const first = await open('wss://one.example.com');
    deliver(first, [AUTH]);
    mt.runAll();
    deliver(first, burst());
    expect(__frameQueueForTests.pending).toBeGreaterThan(0);

    // A fresh connect (a server switch) supersedes the first socket.
    const second = await open('wss://two.example.com');
    expect(second).not.toBe(first);
    // Released at once, not merely skipped when reached.
    expect(__frameQueueForTests.pending).toBe(0);
    const ids = [0, 1, 2].map((i) => sessionId(i));
    deliver(second, [AUTH, { type: 'session_list', sessions: ids.map((id) => ({ sessionId: id, name: id, cwd: '/w' })) }]);
    mt.runAll();
    expect(__frameQueueForTests.pending).toBe(0);
    // The first socket's replays for these same session ids were dropped.
    expect(messageCount()).toBe(0);
    expect(__frameQueueForTests.stats.framesDropped).toBeGreaterThan(10);
  });

  it('a transport drop drops the queued frames, so a queued history_replay_start cannot strand a replay window (#7456)', async () => {
    const s = await open();
    const sid = sessionId(0);
    deliver(s, [AUTH, { type: 'session_list', sessions: [{ sessionId: sid, name: sid, cwd: '/w' }] }]);
    mt.runAll();
    // A slice's worth of frames runs inline; the replay start and two entries
    // queue behind it, and the link drops before the replay's end arrives.
    const filler: Frame[] = Array.from({ length: BUDGET }, () => ({ type: 'pong' }));
    deliver(s, [
      ...filler,
      { type: 'history_replay_start', sessionId: sid, fullHistory: true, truncated: false, latestSeq: 2 },
      { type: 'message', sessionId: sid, messageType: 'user_input', content: 'q', messageId: 'u1', timestamp: 1, historySeq: 1 },
      { type: 'message', sessionId: sid, messageType: 'response', content: 'a', messageId: 'r1', timestamp: 2, historySeq: 2 },
    ]);
    expect(__frameQueueForTests.pending).toBe(3);
    s.onclose?.({ code: 1006 });
    mt.runAll();
    // Applied after the close's teardown, the start would have left the window
    // open (depth 1) with nothing left to close it, and the entries would show.
    expect(getReplayWindowDepth(sid)).toBe(0);
    expect(useConnectionStore.getState().sessionStates[sid]!.messages).toHaveLength(0);
    expect(__frameQueueForTests.pending).toBe(0);
  });

  it('an errored socket\'s queued frames are dropped', async () => {
    const s = await open();
    deliver(s, [AUTH]);
    mt.runAll();
    deliver(s, burst());
    mt.runNext();
    const applied = messageCount();
    s.onerror?.({ message: 'reset' });
    mt.runAll();
    expect(messageCount()).toBe(applied);
    expect(__frameQueueForTests.pending).toBe(0);
  });

  it('a handshake timeout drops the frames the half-open socket had queued', async () => {
    const s = await open();
    s.onopen?.();
    await flushPromises(); // auth sent, handshake timer armed
    // A first slice of pre-auth frames runs inline; a session_list queued behind it.
    const filler: Frame[] = Array.from({ length: BUDGET }, () => ({ type: 'pong' }));
    deliver(s, [...filler, { type: 'session_list', sessions: [{ sessionId: 'late', name: 'late', cwd: '/w' }] }]);
    expect(__frameQueueForTests.pending).toBe(1);
    jest.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS);
    mt.runAll();
    expect(__frameQueueForTests.pending).toBe(0);
    expect(useConnectionStore.getState().sessions).toEqual([]);
  });
});
