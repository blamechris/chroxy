/**
 * #9925 — acceptance benchmark: a 12-session x 1,000-entry connect burst fed
 * through the REAL socket path (`socket.onmessage` → frame queue → decrypt/parse
 * → `handleMessage` → the real Zustand store and its real subscribers).
 *
 * What it measures, and why those numbers:
 * - store writes: real state changes (`stateChanges`) and subscriber rounds
 *   (`notifications`). Every round ran every mounted selector and the
 *   persistence subscriber; before #9925 there was one per write.
 * - picker scans: a subscriber that does what SessionPicker's
 *   `pendingPermissionCounts` memo does (walk every message of every session
 *   whenever `sessionStates` changes). It stands in for the components without
 *   rendering them, so the quadratic cost shows up here.
 * - input latency: the frames are delivered back to back, as React Native hands
 *   over a backlog of socket events, and a touch queued behind them waits until
 *   the last `onmessage` returns ("delivery"), then for at most one slice at a
 *   time ("slowest continuation").
 *
 * What it asserts is STRUCTURE, not speed: with a virtual clock that charges
 * 1 ms per processed frame, every slice stops at the budget, there is one
 * subscriber round per slice, and the store-write count is bounded by the slice
 * count. The one wall-clock bound (`GENEROUS_STEP_MS`) is two orders of
 * magnitude above what a slice costs; see the comment on it.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('dev-id-123')),
  setItemAsync: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../store/persistence', () => ({
  ...jest.requireActual('../../store/persistence'),
  persistSessionMessages: jest.fn(),
  persistSessionList: jest.fn(),
  persistActiveSession: jest.fn(() => Promise.resolve()),
}));

import { countLivePermissionPrompts, resetReplayReconcile } from '@chroxy/store-core';
import * as SecureStore from 'expo-secure-store';
import {
  useConnectionStore,
  __resetDeviceIdCacheForTests,
  __setFrameQueueTimingForTests,
  __frameQueueForTests,
  connectionNotifyBatcher,
} from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { resetReconnectAttempt } from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { persistSessionMessages } from '../../store/persistence';
import { connectBurst, burstBytes, sessionId, type Frame } from '../../test-utils/connect-burst-fixture';
import {
  installMockWebSocket,
  flushPromises,
  mockHealthyFetch,
  manualTiming,
  frameData,
  type FakeSocket,
} from '../../test-utils/mock-socket-connection';

const SESSIONS = 12;
const ENTRIES = 1_000;
const BUDGET_MS = 10;
const PENDING = [1, 5, 9];
// The wall-clock bound on any one synchronous step (an `onmessage` call or a
// queue continuation). A slice is ~10 ms of work plus the one frame that
// crossed the budget plus one subscriber round: tens of ms even on a loaded CI
// runner. 2 s cannot be reached by a working queue unless the runner stalls the
// process for seconds; what it catches is the regression that matters, the
// burst being processed in one synchronous run again (many seconds).
const GENEROUS_STEP_MS = 2_000;

// A clock fake timers cannot replace: captured at load, before any test
// installs them (modern fake timers fake `process.hrtime` and `performance`).
const realHrtime = process.hrtime.bigint;
const wallMs = (): number => Number(realHrtime()) / 1e6;

const originalFetch = global.fetch;
let ws: ReturnType<typeof installMockWebSocket>;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-12-24T12:00:00Z'));
  clearAllCallbacks();
  __resetDeviceIdCacheForTests();
  resetReconnectAttempt();
  resetReplayReconcile({ clearCursors: true });
  (SecureStore.getItemAsync as jest.Mock).mockResolvedValue('dev-id-123');
  (persistSessionMessages as jest.Mock).mockClear();
  useConnectionStore.setState({ sessionStates: {}, sessions: [], activeSessionId: null, socket: null });
  useConnectionLifecycleStore.setState({ connectionPhase: 'disconnected', connectionError: null, connectionRetryCount: 0, wsUrl: null });
  ws = installMockWebSocket();
});

afterEach(() => {
  useConnectionStore.getState().disconnect();
  __setFrameQueueTimingForTests(null);
  resetReplayReconcile({ clearCursors: true });
  global.fetch = originalFetch;
  ws.restore();
  jest.useRealTimers();
});

async function connectAndAuth(): Promise<FakeSocket> {
  mockHealthyFetch();
  useConnectionStore.getState().connect('wss://tunnel.example.com', 'tok', { silent: true });
  await flushPromises();
  const socket = ws.instances[ws.instances.length - 1]!;
  socket.readyState = 1;
  socket.onmessage!(frameData({ type: 'auth_ok', serverMode: 'cli', protocolVersion: 1 }));
  return socket;
}

interface Metrics {
  frames: number;
  bytes: number;
  stateChanges: number;
  notifications: number;
  pickerScans: number;
  pickerChecks: number;
  persistCalls: number;
  deliveryMs: number;
  slowestOnMessageMs: number;
  continuations: number;
  slowestContinuationMs: number;
  maxFramesPerContinuation: number;
  totalMs: number;
}

/** Subscribe the stand-ins and counters; returns a reader and an unsubscribe. */
function instrument() {
  const counts = { notifications: 0, pickerScans: 0, pickerChecks: 0 };
  let lastStates: unknown = null;
  const unsubCount = useConnectionStore.subscribe(() => { counts.notifications++; });
  const unsubPicker = useConnectionStore.subscribe((s) => {
    if (s.sessionStates === lastStates) return;
    lastStates = s.sessionStates;
    counts.pickerScans++;
    const now = Date.now();
    for (const id in s.sessionStates) {
      const m = s.sessionStates[id]!.messages;
      counts.pickerChecks += m.length;
      countLivePermissionPrompts(m, now);
    }
  });
  return { counts, unsubscribe: () => { unsubCount(); unsubPicker(); } };
}

/** Deliver every frame back to back, then run continuations until the queue is empty. */
function feed(socket: FakeSocket, frames: Frame[], runNext: () => boolean): Omit<Metrics, 'stateChanges' | 'notifications' | 'pickerScans' | 'pickerChecks' | 'persistCalls'> {
  const wire = frames.map(frameData); // serialised up front: the server's cost, not the app's
  const t0 = wallMs();
  let slowestOnMessageMs = 0;
  for (const event of wire) {
    const a = wallMs();
    socket.onmessage!(event);
    slowestOnMessageMs = Math.max(slowestOnMessageMs, wallMs() - a);
  }
  const deliveryMs = wallMs() - t0;
  let continuations = 0;
  let slowestContinuationMs = 0;
  let maxFramesPerContinuation = 0;
  for (;;) {
    const before = __frameQueueForTests.stats.framesProcessed;
    const a = wallMs();
    if (!runNext()) break;
    continuations++;
    slowestContinuationMs = Math.max(slowestContinuationMs, wallMs() - a);
    maxFramesPerContinuation = Math.max(maxFramesPerContinuation, __frameQueueForTests.stats.framesProcessed - before);
  }
  return {
    frames: frames.length,
    bytes: burstBytes(frames),
    deliveryMs,
    slowestOnMessageMs,
    continuations,
    slowestContinuationMs,
    maxFramesPerContinuation,
    totalMs: wallMs() - t0,
  };
}

async function runBurst(clock: 'virtual' | 'wall'): Promise<{ m: Metrics; frames: Frame[] }> {
  const frames = connectBurst({ sessions: SESSIONS, entriesPerSession: ENTRIES, pendingPermissionSessions: PENDING });
  const now = clock === 'virtual'
    ? () => __frameQueueForTests.stats.framesProcessed // 1 "ms" per frame processed
    : wallMs;
  const mt = manualTiming(now, BUDGET_MS);
  __setFrameQueueTimingForTests(mt.timing);
  const socket = await connectAndAuth();
  mt.runAll(); // close the auth_ok slice, as the event loop would before the burst
  const { counts, unsubscribe } = instrument();
  const statsBefore = { ...connectionNotifyBatcher.stats };
  const fed = feed(socket, frames, () => mt.runNext());
  unsubscribe();
  const m: Metrics = {
    ...fed,
    stateChanges: connectionNotifyBatcher.stats.stateChanges - statsBefore.stateChanges,
    notifications: counts.notifications,
    pickerScans: counts.pickerScans,
    pickerChecks: counts.pickerChecks,
    persistCalls: (persistSessionMessages as jest.Mock).mock.calls.length,
  };
  // eslint-disable-next-line no-console
  console.log(`[#9925 benchmark, ${clock} clock] ${JSON.stringify(m)}`);
  return { m, frames };
}

function expectFullyApplied(): void {
  expect(__frameQueueForTests.pending).toBe(0);
  const states = useConnectionStore.getState().sessionStates;
  for (let i = 0; i < SESSIONS; i++) {
    const ss = states[sessionId(i)];
    expect(ss).toBeDefined();
    // Every replayed entry that renders as a row landed (more than half of a
    // turn's entries are rows; the exact count is pinned by the equivalence suite).
    expect(ss!.messages.length).toBeGreaterThan(ENTRIES / 2);
    const live = countLivePermissionPrompts(ss!.messages, Date.now());
    expect(live).toBe(PENDING.includes(i) ? 1 : 0);
  }
}

describe('#9925 connect burst: 12 sessions x 1,000 entries through the real socket path', () => {
  // ~12,000 frames through the real handler, twice: seconds, not milliseconds.
  jest.setTimeout(300_000);

  it('works in budget-sized slices with one subscriber round each (virtual clock: 1 ms per frame)', async () => {
    const { m, frames } = await runBurst('virtual');
    expectFullyApplied();
    const n = frames.length;
    const slicesNeeded = Math.ceil(n / BUDGET_MS);
    // The first slice runs inside the first `onmessage` calls (one round per
    // call, BUDGET_MS of them); every later slice is one continuation.
    expect(m.maxFramesPerContinuation).toBeLessThanOrEqual(BUDGET_MS);
    expect(m.continuations).toBeGreaterThanOrEqual(slicesNeeded - 1);
    expect(m.continuations).toBeLessThanOrEqual(slicesNeeded + 2);
    // One subscriber round per slice at most; before #9925 there was one per
    // write, about 2.5 per frame (~31,000 for this burst).
    expect(m.notifications).toBeLessThanOrEqual(m.continuations + BUDGET_MS + 1);
    expect(m.pickerScans).toBeLessThanOrEqual(m.notifications);
    // The persistence subscriber schedules at most one write per changed
    // session per round.
    expect(m.persistCalls).toBeLessThanOrEqual(m.notifications * SESSIONS);
    // The batch defers rounds, not writes: the state still changes per write.
    expect(m.stateChanges).toBeGreaterThan(m.notifications * 5);
  });

  it('keeps every synchronous step bounded on the wall clock', async () => {
    const { m } = await runBurst('wall');
    expectFullyApplied();
    expect(m.continuations).toBeGreaterThan(10);
    expect(m.deliveryMs).toBeLessThan(GENEROUS_STEP_MS);
    expect(m.slowestOnMessageMs).toBeLessThan(GENEROUS_STEP_MS);
    expect(m.slowestContinuationMs).toBeLessThan(GENEROUS_STEP_MS);
  });
});
