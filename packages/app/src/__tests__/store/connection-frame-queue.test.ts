/**
 * #9925 — the socket path of the incoming-frame queue: a burst yields to the
 * user between slices; a socket that is replaced, timed out or disconnected
 * never has its queued frames applied; and a socket that CLOSES (or errors) has
 * every frame it delivered applied, in order, before the close teardown, as
 * when frames were processed inside `onmessage`.
 *
 * The queue's clock is virtual (1 "ms" per frame processed) and its
 * continuations are run by hand (`runNext` = "the event loop reached the next
 * macrotask"), so no test waits on real time.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('dev-id-123')),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

import { Alert } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { getReplayWindowDepth, isRetrySafeNotDispatched, resetReplayReconcile } from '@chroxy/store-core';
import {
  useConnectionStore,
  __resetDeviceIdCacheForTests,
  __setFrameQueueTimingForTests,
  __frameQueueForTests,
} from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import {
  resetReconnectAttempt,
  enqueueMessage,
  clearMessageQueue,
  HEARTBEAT_INTERVAL_MS,
  HANDSHAKE_TIMEOUT_MS,
  setEncryptionState,
  getEncryptionState,
  setLastConnectedUrl,
} from '../../store/message-handler';
import * as messageHandler from '../../store/message-handler';
import { createKeyPair, deriveSharedKey, encrypt, DIRECTION_SERVER } from '../../utils/crypto';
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
  setEncryptionState(null);
  useConnectionStore.getState().disconnect();
  setLastConnectedUrl(null);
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

/** On a device the socket is already CLOSED when `onclose` / `onerror` run. */
const closed = (s: FakeSocket): FakeSocket => { s.readyState = 3; return s; };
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

  it('a transport drop applies the queued frames before its teardown, which still releases a queued history_replay_start (#7456)', async () => {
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
    // Applied before the teardown (the entries show), and the teardown that
    // followed released the window the start opened: nothing left it open.
    expect(useConnectionStore.getState().sessionStates[sid]!.messages.map((m) => m.content)).toEqual(['q', 'a']);
    expect(getReplayWindowDepth(sid)).toBe(0);
    expect(__frameQueueForTests.pending).toBe(0);
    mt.runAll();
    expect(getReplayWindowDepth(sid)).toBe(0);
    // A frame the closed socket delivers late is ignored.
    deliver(s, [{ type: 'history_replay_start', sessionId: sid, fullHistory: true, truncated: false, latestSeq: 3 }]);
    mt.runAll();
    expect(getReplayWindowDepth(sid)).toBe(0);
  });

  it('an errored socket\'s queued frames are applied before its teardown', async () => {
    const s = await open();
    deliver(s, [AUTH]);
    mt.runAll();
    const fs = burst();
    deliver(s, fs);
    mt.runNext();
    expect(__frameQueueForTests.pending).toBeGreaterThan(0);
    s.onerror?.({ message: 'reset' });
    // The backlog is applied in slices; the teardown follows the last one.
    mt.runAll();
    expect(__frameQueueForTests.pending).toBe(0);
    for (let i = 0; i < 3; i++) {
      expect(useConnectionStore.getState().sessionStates[sessionId(i)]!.messages.length).toBeGreaterThan(10);
    }
    const applied = messageCount();
    // The close that pairs with the error has nothing left to apply.
    s.onclose?.({ code: 1006 });
    mt.runAll();
    expect(messageCount()).toBe(applied);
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

describe('a closing socket\'s queued control frames are applied, not dropped (#9925)', () => {
  const SAVED = { url: 'wss://tunnel.example.com', token: 'tok' };
  const filler = (): Frame[] => Array.from({ length: BUDGET }, () => ({ type: 'pong' }));
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(Math, 'random').mockReturnValue(0);
    alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    useConnectionStore.setState({ serverErrors: [], shutdownReason: null, restartEtaMs: null, restartingSince: null });
    useConnectionLifecycleStore.setState({ userDisconnected: false, rejectedCredentialToken: null, savedConnection: null });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Connect and authenticate; one slice of `pong`s then the frames under test queue behind it. */
  async function authed(): Promise<FakeSocket> {
    const s = await open(SAVED.url);
    s.onopen?.();
    await flushPromises();
    deliver(s, [AUTH]);
    mt.runAll();
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('connected');
    return s;
  }

  it('an encrypted credential_invalidated queued behind a burst still forgets the credential when the 4401 close arrives', async () => {
    useConnectionLifecycleStore.setState({ savedConnection: SAVED });
    const s = await authed();
    const clientKp = createKeyPair();
    const serverKp = createKeyPair();
    setEncryptionState({ sharedKey: deriveSharedKey(serverKp.publicKey, clientKp.secretKey), sendNonce: 0, recvNonce: 0 });
    const serverShared = deriveSharedKey(clientKp.publicKey, serverKp.secretKey);
    const sealed = (f: Frame, n: number) => ({ data: JSON.stringify(encrypt(JSON.stringify(f), serverShared, n, DIRECTION_SERVER)) });
    const frames: Frame[] = [...filler(), { type: 'credential_invalidated', reason: 'revoked' }];
    frames.forEach((f, n) => s.onmessage!(sealed(f, n)));
    expect(__frameQueueForTests.pending).toBe(1);
    const dialed = ws.instances.length;

    closed(s).onclose?.({ code: 4401 });
    await jest.advanceTimersByTimeAsync(120_000);
    await flushPromises();
    const lifecycle = useConnectionLifecycleStore.getState();
    // Dropped, the bare 4401 would only stop reconnecting and keep the record.
    expect(lifecycle.savedConnection).toBeNull();
    expect(lifecycle.connectionPhase).toBe('disconnected');
    expect(lifecycle.connectionError).toMatch(/pair it again/i);
    expect(ws.instances.length).toBe(dialed);
    expect(useConnectionStore.getState().socket).toBeNull();
  });

  it('a rejected input_ack queued behind a burst marks the delivery refused so the composer offers the text back', async () => {
    const s = await authed();
    const sid = sessionId(0);
    deliver(s, [{ type: 'session_list', sessions: [{ sessionId: sid, name: sid, cwd: '/w' }] }]);
    mt.runAll();
    useConnectionStore.setState((st) => ({
      activeSessionId: sid,
      sessionStates: {
        ...st.sessionStates,
        [sid]: {
          ...st.sessionStates[sid]!,
          messages: [{ id: 'u1', type: 'user_input', content: 'hello there', timestamp: 1 }],
          inputDeliveries: {
            u1: { clientMessageId: 'u1', sessionId: sid, status: 'uncertain', delivery: 'unknown', retrySafe: false, pendingContextItemIds: [], updatedAt: 1 },
          },
        },
      },
    }));
    deliver(s, [...filler(), {
      type: 'input_ack', sessionId: sid, clientMessageId: 'u1', status: 'rejected', delivery: 'not_dispatched', retrySafe: true, dedupScope: 'process',
    }]);
    expect(__frameQueueForTests.pending).toBe(1);

    closed(s).onclose?.({ code: 1006 });
    const ss = useConnectionStore.getState().sessionStates[sid]!;
    expect(ss.inputDeliveries?.u1?.status).toBe('rejected');
    expect(isRetrySafeNotDispatched(ss.inputDeliveries?.u1)).toBe(true);
    expect(ss.messages.find((m) => m.id === 'u1')).toBeUndefined();
  });

  it('a server_shutdown queued behind a burst records its reason before the close', async () => {
    const s = await authed();
    deliver(s, [...filler(), { type: 'server_shutdown', reason: 'restart', restartEtaMs: 5_000 }]);
    expect(__frameQueueForTests.pending).toBe(1);
    closed(s).onclose?.({ code: 1001 });
    expect(useConnectionStore.getState().shutdownReason).toBe('restart');
    expect(useConnectionStore.getState().restartEtaMs).toBe(5_000);
  });

  it('an error notice queued behind a burst is still shown', async () => {
    const s = await authed();
    deliver(s, [...filler(), { type: 'error', code: 'SESSION_FAILED', message: 'the session could not start' }]);
    expect(__frameQueueForTests.pending).toBe(1);
    closed(s).onclose?.({ code: 1006 });
    expect(alertSpy.mock.calls.some((c) => String(c[1] ?? '').includes('the session could not start'))).toBe(true);
  });

  it('an auth_fail queued behind pre-auth frames stops reconnecting when the socket then errors', async () => {
    useConnectionLifecycleStore.setState({ savedConnection: SAVED });
    const s = await open(SAVED.url);
    s.onopen?.();
    await flushPromises();
    deliver(s, [...filler(), { type: 'auth_fail', reason: 'invalid_token' }]);
    expect(__frameQueueForTests.pending).toBe(1);
    const dialed = ws.instances.length;

    closed(s).onerror?.({ message: 'closed' });
    closed(s).onclose?.({ code: 1008 });
    await jest.advanceTimersByTimeAsync(120_000);
    await flushPromises();
    // Dropped, the error would arm the reconnect ladder and dial again.
    expect(ws.instances.length).toBe(dialed);
    const l = useConnectionLifecycleStore.getState();
    expect(l.rejectedCredentialToken).toBe('tok');
    expect(l.connectionError).toMatch(/no longer paired/i);
  });

  it('keeps arrival order across the drain', async () => {
    const s = await authed();
    deliver(s, [
      ...filler(),
      { type: 'server_error', message: 'e1' },
      { type: 'server_error', message: 'e2' },
      { type: 'server_error', message: 'e3' },
    ]);
    expect(__frameQueueForTests.pending).toBe(3);
    closed(s).onclose?.({ code: 1006 });
    expect(useConnectionStore.getState().serverErrors.map((e) => e.message)).toEqual(['e1', 'e2', 'e3']);
  });

  it('a drained frame that throws does not stop the frames behind it or the teardown', async () => {
    const s = await authed();
    deliver(s, [
      ...filler(),
      { type: 'error', code: 'X', message: 'first' },
      { type: 'server_error', message: 'second' },
    ]);
    expect(__frameQueueForTests.pending).toBe(2);
    // The first queued frame's handler throws (its Alert does).
    alertSpy.mockImplementationOnce(() => { throw new Error('handler boom'); });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => closed(s).onclose?.({ code: 1006 })).not.toThrow();
    expect(alertSpy).toHaveBeenCalled();
    expect(err.mock.calls.some((c) => c.some((a) => a instanceof Error && a.message === 'handler boom'))).toBe(true);
    expect(useConnectionStore.getState().serverErrors.map((e) => e.message)).toEqual(['second']);
    // The teardown ran: the socket is gone and the drop is being recovered.
    expect(useConnectionStore.getState().socket).toBeNull();
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('reconnecting');
  });

  it('a drained frame that disconnects stops the drain without recursion; the rest are dropped', async () => {
    const s = await authed();
    deliver(s, [
      ...filler(),
      { type: 'error', code: 'X', message: 'first' },
      { type: 'server_error', message: 'second' },
    ]);
    expect(__frameQueueForTests.pending).toBe(2);
    // The user taps Disconnect from inside the first frame's handling (its Alert).
    let disconnects = 0;
    alertSpy.mockImplementation(() => {
      disconnects++;
      useConnectionStore.getState().disconnect();
    });
    closed(s).onclose?.({ code: 1006 });
    expect(disconnects).toBe(1);
    expect(useConnectionStore.getState().serverErrors).toEqual([]);
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('disconnected');
    expect(__frameQueueForTests.pending).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(ws.instances).toHaveLength(1);
  });
  it('a store listener that throws on the drain\'s flush does not skip the close teardown', async () => {
    const s = await authed();
    deliver(s, [
      ...filler(),
      { type: 'history_replay_start', sessionId: sessionId(0), fullHistory: true, truncated: false, latestSeq: 2 },
      { type: 'server_error', message: 'boom' },
    ]);
    expect(__frameQueueForTests.pending).toBe(2);
    const dialed = ws.instances.length;
    let armed = true;
    const unsubscribe = useConnectionStore.subscribe(() => {
      if (armed) { armed = false; throw new Error('listener boom'); }
    });
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => closed(s).onclose?.({ code: 1006 })).not.toThrow();
    } finally {
      unsubscribe();
    }
    expect(armed).toBe(false);
    expect(err.mock.calls.some((c) => c.some((a) => a instanceof Error && a.message === 'listener boom'))).toBe(true);
    // The teardown ran.
    expect(useConnectionStore.getState().socket).toBeNull();
    expect(getReplayWindowDepth(sessionId(0))).toBe(0);
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('reconnecting');
    s.send.mockClear();
    await jest.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(s.send.mock.calls.some((c) => String(c[0]).includes('"ping"'))).toBe(false);
    await jest.advanceTimersByTimeAsync(120_000);
    await flushPromises();
    expect(ws.instances.length).toBeGreaterThan(dialed);
  });

  it('a drained claude_ready at close leaves the offline input queue intact for the next connection', async () => {
    const s = await authed();
    clearMessageQueue();
    expect(enqueueMessage('input', { type: 'input', data: 'typed offline' })).toBe('queued');
    expect(useConnectionStore.getState().queuedMessageCount).toBe(1);
    deliver(s, [...filler(), { type: 'claude_ready' }]);
    expect(__frameQueueForTests.pending).toBe(1);
    s.send.mockClear();
    closed(s).onclose?.({ code: 1006 });
    // Nothing was sent on the closed socket, and nothing was lost.
    expect(s.send).not.toHaveBeenCalled();
    expect(useConnectionStore.getState().queuedMessageCount).toBe(1);
    clearMessageQueue();
  });

  it('a stale socket\'s close applies none of its queued frames and leaves the new connection\'s state alone', async () => {
    const s1 = await authed();
    const staleClose = s1.onclose!;
    const staleError = s1.onerror!;
    deliver(s1, [...filler(), { type: 'server_error', message: 'stale' }]);
    expect(__frameQueueForTests.pending).toBe(1);

    // A new connect replaces the socket; the old one's backlog goes with it.
    const s2 = await open('wss://other.example.com');
    expect(s2).not.toBe(s1);
    // The NEW connection's receive state, which the stale close must not touch.
    setEncryptionState({ sharedKey: new Uint8Array(32), sendNonce: 3, recvNonce: 7 });
    const before = { ...getEncryptionState()! };
    const phase = useConnectionLifecycleStore.getState().connectionPhase;
    s1.readyState = 3;
    staleClose({ code: 1006 });
    staleError({ message: 'late' });
    expect(useConnectionStore.getState().serverErrors).toEqual([]);
    expect(getEncryptionState()).toEqual(before);
    expect(getEncryptionState()?.recvNonce).toBe(7);
    expect(useConnectionLifecycleStore.getState().connectionPhase).toBe(phase);
    expect(__frameQueueForTests.pending).toBe(0);
  });

  describe('a close in the middle of a burst does not apply the backlog as one block (#9925)', () => {
    const N = 40;
    const errs = (): Frame[] => Array.from({ length: N }, (_, i) => ({ type: 'server_error', message: `e${i}` }));
    // `serverErrors` is capped, so count the frames the queue processed.
    let base = 0;
    const applied = () => __frameQueueForTests.stats.framesProcessed - base;

    it('applies the backlog in slices, then runs the teardown after the last frame', async () => {
      const s = await authed();
      deliver(s, [...filler(), ...errs()]);
      base = __frameQueueForTests.stats.framesProcessed;
      expect(__frameQueueForTests.pending).toBe(N);
      const dialed = ws.instances.length;

      closed(s).onclose?.({ code: 1006 });
      // One slice's worth ran inside the close, not all 40 frames.
      expect(applied()).toBeGreaterThan(0);
      expect(applied()).toBeLessThanOrEqual(BUDGET);
      expect(mt.tasks.length).toBeGreaterThan(0);
      // The teardown waits for the last frame: still connected, no retry armed.
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('connected');
      expect(useConnectionStore.getState().socket).not.toBeNull();

      // A tap between slices is handled at once, ahead of the remaining backlog.
      s.send.mockClear();
      const appliedBeforeTap = applied();
      useConnectionStore.getState().switchSession(sessionId(1));
      // The tap took effect (the store's active session changed) while no further backlog
      // frame had run: the next slice is still waiting on its continuation.
      expect(useConnectionStore.getState().activeSessionId).toBe(sessionId(1));
      expect(applied()).toBe(appliedBeforeTap);
      expect(applied()).toBeLessThan(N);
      expect(mt.tasks.length).toBeGreaterThan(0);

      mt.runAll();
      expect(applied()).toBe(N);
      // In arrival order: the (capped) list ends with the last frames sent.
      const msgs = useConnectionStore.getState().serverErrors.map((e) => e.message);
      expect(msgs[msgs.length - 1]).toBe(`e${N - 1}`);
      expect(msgs).toEqual([...msgs].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
      expect(useConnectionStore.getState().socket).toBeNull();
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('reconnecting');
      await jest.advanceTimersByTimeAsync(120_000);
      await flushPromises();
      expect(ws.instances.length).toBeGreaterThan(dialed);
    });

    it('an error followed by its close waits for the backlog once and arms one retry', async () => {
      const s = await authed();
      deliver(s, [...filler(), ...errs()]);
      base = __frameQueueForTests.stats.framesProcessed;
      const dialed = ws.instances.length;
      closed(s).onerror?.({ message: 'closed' });
      closed(s).onclose?.({ code: 1006 });
      expect(applied()).toBeLessThan(N);
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('connected');
      mt.runAll();
      expect(applied()).toBe(N);
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('reconnecting');
      await jest.advanceTimersByTimeAsync(120_000);
      await flushPromises();
      expect(ws.instances.length).toBe(dialed + 1);
    });

    it('a replacing connect() between slices drops the old drain: its teardown never runs and the new socket is untouched', async () => {
      // `stopHeartbeat` is the first thing a close teardown does, before its stale
      // guard, so a teardown that ran for the retired socket shows as an extra call
      // while connect() replaces it. Baseline: the same replacement with no drain.
      const stop = jest.spyOn(messageHandler, 'stopHeartbeat');
      await authed();
      const c0 = stop.mock.calls.length;
      const s = await open(SAVED.url);
      const baseline = stop.mock.calls.length - c0;
      expect(baseline).toBe(0);
      s.onopen?.();
      await flushPromises();
      deliver(s, [AUTH]);
      mt.runAll();
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('connected');
      deliver(s, [...filler(), ...errs()]);
      base = __frameQueueForTests.stats.framesProcessed;
      closed(s).onclose?.({ code: 1006 });
      const done = applied();
      expect(done).toBeGreaterThan(0);
      expect(done).toBeLessThan(N);
      expect(mt.tasks.length).toBeGreaterThan(0);
      const dialed = ws.instances.length;

      // The user (or an auto-dial) replaces the connection while the old socket's
      // backlog waits for its next slice.
      const c1 = stop.mock.calls.length;
      const s2 = await open(SAVED.url);
      expect(stop.mock.calls.length - c1).toBe(baseline);
      expect(ws.instances.length).toBe(dialed + 1);
      s2.onopen?.();
      await flushPromises();
      deliver(s2, [AUTH]);
      mt.runNext(); // (a continuation armed by the new socket's own frames, if any)
      const phase = useConnectionLifecycleStore.getState().connectionPhase;
      expect(phase).toBe('connected');
      const liveSocket = useConnectionStore.getState().socket;
      expect(liveSocket).not.toBeNull();
      const errorsBefore = useConnectionStore.getState().serverErrors.length;

      // Whatever is left of the old drain runs out: nothing of it is applied and no
      // teardown follows.
      mt.runAll();
      expect(applied()).toBeLessThan(N);
      expect(useConnectionStore.getState().serverErrors).toHaveLength(errorsBefore);
      expect(useConnectionStore.getState().socket).toBe(liveSocket);
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('connected');
      expect(__frameQueueForTests.pending).toBe(0);
      // The old teardown's first act is `stopHeartbeat()`, which would silence the
      // NEW socket's heartbeat: it must still be pinging.
      s2.send.mockClear();
      await jest.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
      expect(s2.send.mock.calls.some((c) => String(c[0]).includes('"ping"'))).toBe(true);
      // No retry/reconnect path: neither the old teardown's nor a second one.
      await jest.advanceTimersByTimeAsync(120_000);
      await flushPromises();
      expect(ws.instances).toHaveLength(dialed + 1);
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('connected');
      expect(useConnectionStore.getState().socket).toBe(liveSocket);
    });

    it('Disconnect between slices drops the rest and the teardown never runs', async () => {
      const s = await authed();
      deliver(s, [...filler(), ...errs()]);
      base = __frameQueueForTests.stats.framesProcessed;
      closed(s).onclose?.({ code: 1006 });
      const done = applied();
      expect(done).toBeLessThan(N);
      useConnectionStore.getState().disconnect();
      expect(mt.tasks).toHaveLength(0);
      mt.runAll();
      expect(applied()).toBe(done);
      expect(useConnectionLifecycleStore.getState().connectionPhase).toBe('disconnected');
      await jest.advanceTimersByTimeAsync(120_000);
      expect(ws.instances).toHaveLength(1);
    });
  });

  describe('fail-closed crypto paths drop the rest of the socket\'s queue', () => {
    function encrypted(): { sealed: (f: Frame, n: number) => { data: string } } {
      const clientKp = createKeyPair();
      const serverKp = createKeyPair();
      setEncryptionState({ sharedKey: deriveSharedKey(serverKp.publicKey, clientKp.secretKey), sendNonce: 0, recvNonce: 0 });
      const serverShared = deriveSharedKey(clientKp.publicKey, serverKp.secretKey);
      return { sealed: (f, n) => ({ data: JSON.stringify(encrypt(JSON.stringify(f), serverShared, n, DIRECTION_SERVER)) }) };
    }

    it('a frame that fails to decrypt closes the socket once; the queued frames behind it are not tried', async () => {
      const s = await authed();
      const { sealed } = encrypted();
      filler().forEach((f, n) => s.onmessage!(sealed(f, n)));
      // Nonce 4 is skipped: this envelope does not decrypt, and every later one
      // (sealed for nonces 5..7) would fail the same way at recvNonce 4.
      s.onmessage!(sealed({ type: 'server_error', message: 'bad' }, 99));
      for (let n = 5; n <= 7; n++) s.onmessage!(sealed({ type: 'server_error', message: `e${n}` }, n));
      expect(__frameQueueForTests.pending).toBe(4);
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      mt.runAll();
      expect(s.close).toHaveBeenCalledTimes(1);
      expect(__frameQueueForTests.pending).toBe(0);
      expect(useConnectionStore.getState().serverErrors).toEqual([]);
      expect(err).toHaveBeenCalledTimes(1);
    });

    it('a malformed encrypted envelope retires the owner and closes the socket exactly once', async () => {
      const s = await authed();
      encrypted();
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      // Not a string `d` / numeric `n`: rejected before any decrypt.
      s.onmessage!({ data: JSON.stringify({ type: 'encrypted', d: 5, n: 'x' }) });
      deliver(s, [1, 2].map((i) => ({ type: 'server_error', message: `behind${i}` })));
      mt.runAll();
      expect(s.close).toHaveBeenCalledTimes(1);
      expect(__frameQueueForTests.pending).toBe(0);
      expect(useConnectionStore.getState().serverErrors).toEqual([]);
      expect(err).toHaveBeenCalled();
    });

    it('a rejected plaintext frame closes the socket once; the queued frames behind it are not tried', async () => {
      const s = await authed();
      const { sealed } = encrypted();
      filler().forEach((f, n) => s.onmessage!(sealed(f, n)));
      deliver(s, [1, 2, 3].map((i) => ({ type: 'server_error', message: `plain${i}` })));
      expect(__frameQueueForTests.pending).toBe(3);
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      mt.runAll();
      expect(s.close).toHaveBeenCalledTimes(1);
      expect(__frameQueueForTests.pending).toBe(0);
      expect(useConnectionStore.getState().serverErrors).toEqual([]);
      expect(err).toHaveBeenCalledTimes(1);
    });
  });
});
