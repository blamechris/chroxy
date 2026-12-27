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
 * count. Nothing asserts on the wall clock: a loaded CI runner can stall the
 * process for seconds (one run took 6.8 s to deliver the burst while no frame
 * cost more than 2.4 ms), so the wall-clock run only reports its numbers.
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
import { resetReconnectAttempt, setEncryptionState, getEncryptionState } from '../../store/message-handler';
import { createKeyPair, deriveSharedKey, encrypt, decrypt, DIRECTION_SERVER } from '../../utils/crypto';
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

/**
 * Turn on encryption for the connection, as the key exchange does, and seal
 * `frames` the way the daemon does (one nonce per frame, in order). Returns the
 * wire events and the key, so a test can time decryption alone.
 */
function sealBurst(frames: Frame[]): { wire: Array<{ data: string }>; envelopes: Array<{ d: string; n: number }>; clientKey: Uint8Array } {
  const clientKp = createKeyPair();
  const serverKp = createKeyPair();
  const clientKey = deriveSharedKey(serverKp.publicKey, clientKp.secretKey);
  setEncryptionState({ sharedKey: clientKey, sendNonce: 0, recvNonce: 0 });
  const serverKey = deriveSharedKey(clientKp.publicKey, serverKp.secretKey);
  const envelopes = frames.map((f, n) => encrypt(JSON.stringify(f), serverKey, n, DIRECTION_SERVER) as { d: string; n: number });
  return { wire: envelopes.map((e) => ({ data: JSON.stringify({ type: 'encrypted', ...e }) })), envelopes, clientKey };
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

  it('an encrypted burst, as a daemon sends it: where the time goes (wall clock, report-only)', async () => {
    // As a daemon replays: no historical `permission_request` (it never enters
    // the history ring), every frame sealed.
    const frames = connectBurst({ sessions: SESSIONS, entriesPerSession: ENTRIES, pendingPermissionSessions: PENDING, historicalPermissionRequests: false });
    const mt = manualTiming(wallMs, BUDGET_MS);
    __setFrameQueueTimingForTests(mt.timing);
    const socket = await connectAndAuth();
    mt.runAll();
    const { wire, envelopes, clientKey } = sealBurst(frames);
    const statsBefore = { ...connectionNotifyBatcher.stats };
    const t0 = wallMs();
    for (const e of wire) socket.onmessage!(e);
    let continuations = 0;
    let slowestContinuationMs = 0;
    for (;;) {
      const a = wallMs();
      if (!mt.runNext()) break;
      continuations++;
      slowestContinuationMs = Math.max(slowestContinuationMs, wallMs() - a);
    }
    const totalMs = wallMs() - t0;
    expectFullyApplied();
    expect(getEncryptionState()!.recvNonce).toBe(frames.length);
    // The same frames decrypted alone: the part of the burst no store change can save.
    const d0 = wallMs();
    envelopes.forEach((e, n) => decrypt(e as never, clientKey, n, DIRECTION_SERVER));
    const decryptOnlyMs = wallMs() - d0;
    const m = {
      frames: frames.length,
      totalMs: Math.round(totalMs),
      decryptOnlyMs: Math.round(decryptOnlyMs),
      continuations,
      slowestContinuationMs: Math.round(slowestContinuationMs * 10) / 10,
      stateChanges: connectionNotifyBatcher.stats.stateChanges - statsBefore.stateChanges,
      notifications: connectionNotifyBatcher.stats.notifications - statsBefore.notifications,
    };
    // eslint-disable-next-line no-console
    console.log(`[#9925 benchmark, encrypted, wall clock] ${JSON.stringify(m)}`);
    expect(m.continuations).toBeGreaterThan(10);
  });

  it('Disconnect in the middle of an encrypted burst stops it at once and leaves a clean disconnected state', async () => {
    const frames = connectBurst({ sessions: SESSIONS, entriesPerSession: ENTRIES, pendingPermissionSessions: PENDING, historicalPermissionRequests: false });
    const mt = manualTiming(wallMs, BUDGET_MS);
    __setFrameQueueTimingForTests(mt.timing);
    const socket = await connectAndAuth();
    mt.runAll();
    const { wire } = sealBurst(frames);
    const base = __frameQueueForTests.stats.framesProcessed; // the queue's stats span the whole file
    for (const e of wire) socket.onmessage!(e);
    // Work through about half the burst, then the user taps Disconnect between slices.
    while (__frameQueueForTests.stats.framesProcessed - base < frames.length / 2 && mt.runNext()) { /* next slice */ }
    const processed = __frameQueueForTests.stats.framesProcessed;
    expect(processed - base).toBeGreaterThanOrEqual(frames.length / 2);
    const queued = __frameQueueForTests.pending;
    expect(queued).toBeGreaterThan(frames.length / 4);
    let notifications = 0;
    const unsub = useConnectionStore.subscribe(() => { notifications++; });
    const t0 = wallMs();
    useConnectionStore.getState().disconnect();
    const disconnectMs = wallMs() - t0;
    unsub();
    // eslint-disable-next-line no-console
    console.log(`[#9925 benchmark, Disconnect mid-burst] ${JSON.stringify({ framesApplied: processed - base, framesDropped: queued, disconnectMs: Math.round(disconnectMs * 100) / 100, notifications })}`);

    // Nothing left to run, nothing scheduled, and nothing processed afterwards.
    expect(__frameQueueForTests.pending).toBe(0);
    expect(mt.tasks).toHaveLength(0);
    mt.runAll();
    socket.onmessage?.(wire[wire.length - 1]!);
    expect(__frameQueueForTests.stats.framesProcessed).toBe(processed);
    // A clean disconnected state: no socket, no keys, the disconnected phase,
    // and a handful of store notifications, not one per dropped frame.
    expect(useConnectionStore.getState().socket).toBeNull();
    expect(getEncryptionState()).toBeNull();
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('disconnected');
    expect(notifications).toBeLessThanOrEqual(5);
    // The sessions applied so far keep what they had (no half-applied frame).
    for (const ss of Object.values(useConnectionStore.getState().sessionStates)) {
      expect(Array.isArray(ss.messages)).toBe(true);
    }
  });

  it('yields between slices on the wall clock too (timings are logged, report-only)', async () => {
    const { m } = await runBurst('wall');
    expectFullyApplied();
    // Structure only. The timings (deliveryMs, slowestOnMessageMs,
    // slowestContinuationMs, totalMs) are in the log line runBurst prints; they
    // are not asserted because they measure the runner as much as the queue.
    expect(m.continuations).toBeGreaterThan(10);
    expect(m.maxFramesPerContinuation).toBeLessThan(m.frames);
  });
});
