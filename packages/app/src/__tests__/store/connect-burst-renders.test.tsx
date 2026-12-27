/**
 * #9925 — re-renders during a connect burst.
 *
 * The frame queue (frame-queue.ts) runs the burst in ~10 ms slices with one
 * store notification each, and React renders after every slice. A component
 * that subscribes to the whole `sessionStates` map renders after EVERY slice,
 * because every replayed entry of any session replaces that map. On a phone
 * that render runs on the JS thread after the slice, outside the slice budget,
 * so taps wait for the slice plus the renders.
 *
 * Mounted against the real store, fed the real socket path:
 * - the tab strip (`SessionPicker`);
 * - `useBackgroundBusySessions`, which `SessionScreen` calls, so every render
 *   it causes is a render of the whole session screen.
 * Neither renders anything that a replayed background entry changes (health,
 * live turn state, background shells, live permission prompts, activity), so
 * neither should render once per slice. Counted with React's Profiler and a
 * render counter; each slice runs inside `act()`, standing in for the render
 * React does after the slice.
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

import React, { Profiler } from 'react';
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { resetReplayReconcile } from '@chroxy/store-core';
import * as SecureStore from 'expo-secure-store';
import {
  useConnectionStore,
  __resetDeviceIdCacheForTests,
  __setFrameQueueTimingForTests,
  __frameQueueForTests,
} from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { resetReconnectAttempt } from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { SessionPicker } from '../../components/SessionPicker';
import { useBackgroundBusySessions } from '../../components/BackgroundSessionProgress';
import { connectBurst, sessionId } from '../../test-utils/connect-burst-fixture';
import {
  installMockWebSocket,
  flushPromises,
  mockHealthyFetch,
  manualTiming,
  frameData,
  type FakeSocket,
} from '../../test-utils/mock-socket-connection';

const SESSIONS = 12;
const ENTRIES = 300;
const BUDGET = 10;
const PENDING = [1, 5, 9];

// A clock fake timers cannot replace (captured before any test installs them).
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
  useConnectionStore.setState({ sessionStates: {}, sessions: [], activeSessionId: null, socket: null, sessionNotifications: [] });
  useConnectionLifecycleStore.setState({ connectionPhase: 'disconnected', connectionError: null, connectionRetryCount: 0, wsUrl: null });
  ws = installMockWebSocket();
});

afterEach(() => {
  act(() => { useConnectionStore.getState().disconnect(); });
  __setFrameQueueTimingForTests(null);
  resetReplayReconcile({ clearCursors: true });
  global.fetch = originalFetch;
  ws.restore();
  jest.useRealTimers();
});

describe('#9925 connect burst: what re-renders per slice', () => {
  jest.setTimeout(120_000);

  it('neither the tab strip nor the session screen\'s background-progress hook renders once per slice', async () => {
    // Virtual clock: 1 "ms" per frame, so every slice is BUDGET frames.
    const mt = manualTiming(() => __frameQueueForTests.stats.framesProcessed, BUDGET);
    __setFrameQueueTimingForTests(mt.timing);
    mockHealthyFetch();
    useConnectionStore.getState().connect('wss://tunnel.example.com', 'tok', { silent: true });
    await flushPromises();
    const socket: FakeSocket = ws.instances[ws.instances.length - 1]!;
    socket.readyState = 1;
    socket.onmessage!(frameData({ type: 'auth_ok', serverMode: 'cli', protocolVersion: 1 }));
    mt.runAll();

    let pickerCommits = 0;
    let hookRenders = 0;
    let lastBusy: unknown = null;
    function ScreenProbe() {
      lastBusy = useBackgroundBusySessions();
      hookRenders++;
      return null;
    }
    let tree: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <>
          <Profiler id="picker" onRender={() => { pickerCommits++; }}>
            <SessionPicker onCreatePress={() => {}} />
          </Profiler>
          <ScreenProbe />
        </>,
      );
    });
    const pickerBefore = pickerCommits;
    const hookBefore = hookRenders;

    // As a daemon replays: no historical `permission_request` (each one would
    // push a background notification, which the strip does show).
    const frames = connectBurst({ sessions: SESSIONS, entriesPerSession: ENTRIES, pendingPermissionSessions: PENDING, historicalPermissionRequests: false });
    const wire = frames.map(frameData);
    const t0 = wallMs();
    act(() => {
      for (const e of wire) socket.onmessage!(e);
    });
    let slices = 1;
    for (;;) {
      let ran = false;
      act(() => { ran = mt.runNext(); });
      if (!ran) break;
      slices++;
    }
    // Report-only: frames plus renders, on this runner's V8 (a phone is slower).
    const burstMs = Math.round(wallMs() - t0);
    expect(__frameQueueForTests.pending).toBe(0);
    const pickerRenders = pickerCommits - pickerBefore;
    const screenRenders = hookRenders - hookBefore;
    // eslint-disable-next-line no-console
    console.log(`[#9925 renders] ${JSON.stringify({ frames: frames.length, slices, pickerRenders, screenRenders, burstMs })}`);

    // The burst really changed sessionStates on most slices.
    expect(slices).toBeGreaterThan(frames.length / BUDGET - 2);

    // Still correct: every pending-permission session shows its dot.
    const dots = tree!.root.findAll((n) => typeof n.type === 'string' && n.props.accessibilityLabel?.includes?.('waiting for your permission'));
    const dotSessions = new Set(dots.map((n) => n.props.accessibilityLabel as string));
    expect(dotSessions.size).toBe(PENDING.length);
    for (const i of PENDING) {
      expect([...dotSessions].some((l) => l.includes(`Session ${i},`))).toBe(true);
    }
    expect(Array.isArray(lastBusy)).toBe(true);
    expect(useConnectionStore.getState().sessionStates[sessionId(0)]).toBeDefined();

    // A handful of renders for the changes they do show (the session list, the
    // live prompts, a turn state), not one per slice.
    expect(pickerRenders).toBeLessThanOrEqual(20);
    expect(screenRenders).toBeLessThanOrEqual(20);
    act(() => { tree!.unmount(); });
  });
});
