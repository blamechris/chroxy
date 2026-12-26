/**
 * #9925 — batching and slicing change WHEN frames are applied, never WHAT the
 * store ends up holding.
 *
 * Each case runs the same frames through two paths, with a full reset of the
 * store, the handler and the store-core replay state before each run:
 *
 * - batched: frames go through `socket.onmessage` → the frame queue, with a tiny
 *   slice budget and continuations run at seeded random points between
 *   deliveries, so slices, batches and lifecycle events land everywhere.
 * - reference: the per-message path from before #9925 — every frame the batched
 *   run processed is handed to `handleMessage` directly, one at a time, with
 *   the same lifecycle events (disconnect, transport drop, reconnect, a user
 *   sending a message) at the same points in the frame order.
 *
 * The final state (every store field, plus history cursors and replay windows)
 * must be deep-equal. The reference runs twice and the two runs must agree:
 * that is the control proving the reset between runs leaves nothing behind
 * that could make two runs agree, or disagree, by accident.
 *
 * Frames the batched run DROPPED (queued on a socket the user disconnected) are
 * left out of the reference, and a positive control proves that case really
 * dropped some: the property is "the batched state equals the per-message state
 * of exactly the frames that were applied, in order". A socket that CLOSES has
 * its queued frames applied before the close teardown, so that case must drop
 * none.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve('dev-id-123')),
  setItemAsync: jest.fn(() => Promise.resolve()),
}));

import { getHistoryCursor, getReplayWindowDepth, resetReplayReconcile } from '@chroxy/store-core';
import {
  useConnectionStore,
  __resetDeviceIdCacheForTests,
  __setFrameQueueTimingForTests,
  __frameQueueForTests,
} from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import { handleMessage, resetAllHandlerState, resetReconnectAttempt } from '../../store/message-handler';
import { clearAllCallbacks } from '../../store/imperative-callbacks';
import { connectBurst, sessionEntries, sessionId, type Frame } from '../../test-utils/connect-burst-fixture';
import {
  installMockWebSocket,
  flushPromises,
  mockHealthyFetch,
  manualTiming,
  frameData,
  type FakeSocket,
} from '../../test-utils/mock-socket-connection';

type Step =
  | { kind: 'frame'; f: Frame }
  | { kind: 'disconnect' }
  | { kind: 'close' }
  | { kind: 'reconnect' }
  | { kind: 'send'; text: string };

function resetAll(): void {
  // An explicit disconnect is the app's own hard reset (sockets, timers, queue,
  // replay baseline and cursors); the rest returns every module to its start.
  useConnectionStore.getState().disconnect();
  __setFrameQueueTimingForTests(null);
  resetAllHandlerState();
  resetReplayReconcile({ clearCursors: true });
  resetReconnectAttempt();
  __resetDeviceIdCacheForTests();
  clearAllCallbacks();
  jest.clearAllTimers();
  useConnectionStore.setState(useConnectionStore.getInitialState(), true);
  useConnectionLifecycleStore.setState(useConnectionLifecycleStore.getInitialState(), true);
  jest.restoreAllMocks();
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const T0 = new Date('2026-12-24T12:00:00Z');
const AUTH: Frame = { type: 'auth_ok', serverMode: 'cli', protocolVersion: 1 };
let ws: ReturnType<typeof installMockWebSocket>;
const originalFetch = global.fetch;

beforeEach(() => {
  jest.useFakeTimers();
  ws = installMockWebSocket();
});
afterEach(() => {
  resetAll();
  global.fetch = originalFetch;
  ws.restore();
  jest.useRealTimers();
});

async function start(mt?: ReturnType<typeof manualTiming>): Promise<FakeSocket> {
  resetAll();
  if (mt) __setFrameQueueTimingForTests(mt.timing);
  jest.setSystemTime(T0);
  jest.spyOn(Math, 'random').mockImplementation(prng(4242));
  mockHealthyFetch();
  useConnectionStore.getState().connect('wss://tunnel.example.com', 'tok', { silent: true });
  await flushPromises();
  const s = ws.instances[ws.instances.length - 1]!;
  s.readyState = 1;
  return s;
}

/** Lifecycle steps, identical in both runs. Returns the (possibly new) live socket. */
async function perform(step: Exclude<Step, { kind: 'frame' }>, socket: FakeSocket): Promise<FakeSocket> {
  switch (step.kind) {
    case 'disconnect':
      useConnectionStore.getState().disconnect();
      return socket;
    case 'close':
      socket.onclose?.({ code: 1006 });
      return socket;
    case 'reconnect': {
      const before = ws.instances.length;
      for (let i = 0; i < 20 && ws.instances.length === before; i++) {
        jest.advanceTimersByTime(1_000);
        await flushPromises();
      }
      const s = ws.instances[ws.instances.length - 1]!;
      expect(ws.instances.length).toBeGreaterThan(before);
      s.readyState = 1;
      return s;
    }
    case 'send':
      useConnectionStore.getState().sendInput(step.text, undefined, { clientMessageId: `cm-${step.text}` });
      return socket;
  }
}

// Ids from store-core's `nextMessageId` are `{prefix}-{counter}-{ms}` off one
// module counter that nothing resets, so the same frames give different counter
// values run to run. Renumber them by first appearance: equal structures still
// compare equal, and any difference in order or count still shows.
function normaliseGeneratedIds(json: string): string {
  const seen = new Map<string, number>();
  return json.replace(/-(\d+)-(\d{13})(?=")/g, (_m, counter: string, ms: string) => {
    if (!seen.has(counter)) seen.set(counter, seen.size + 1);
    return `-#${seen.get(counter)}-${ms}`;
  });
}

function snapshot(): unknown {
  const s = useConnectionStore.getState() as unknown as Record<string, unknown>;
  const state: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (typeof v === 'function' || k === 'socket') continue;
    state[k] = v;
  }
  const ids = Object.keys(useConnectionStore.getState().sessionStates);
  const replay: Record<string, unknown> = {};
  for (const id of ids) replay[id] = { cursor: getHistoryCursor(id), window: getReplayWindowDepth(id) };
  return JSON.parse(normaliseGeneratedIds(JSON.stringify({
    state,
    replay,
    phase: useConnectionLifecycleStore.getState().connectionPhase,
  })));
}

interface BatchedResult { log: Step[]; snap: unknown; dropped: number; continuations: number; processed: number }

async function runBatched(steps: Step[], seed: number): Promise<BatchedResult> {
  const rnd = prng(seed);
  const budget = 1 + Math.floor(rnd() * 4); // 1..4 frames per slice
  const mt = manualTiming(() => __frameQueueForTests.stats.framesProcessed, budget);
  let socket = await start(mt);
  const stats = __frameQueueForTests.stats;
  const log: Step[] = [];
  let pending: Frame[] = [];
  let seen = stats.framesProcessed;
  const dropped0 = stats.framesDropped;
  let continuations = 0;
  // Move the frames processed since the last look from `pending` to the log, in order.
  const sync = () => {
    const n = stats.framesProcessed - seen;
    seen = stats.framesProcessed;
    for (const f of pending.splice(0, n)) log.push({ kind: 'frame', f });
  };
  // After a disconnect or transport drop, and until the reconnect, frames still
  // "arrive" on the dead socket (a late delivery): they must be dropped, so they
  // never enter `pending` and never reach the reference.
  let socketDead = false;
  for (const step of steps) {
    if (step.kind === 'frame') {
      if (socketDead) {
        socket.onmessage?.(frameData(step.f));
        sync();
        continue;
      }
      pending.push(step.f);
      socket.onmessage!(frameData(step.f));
      sync();
      if (rnd() < 0.35) {
        const k = 1 + Math.floor(rnd() * 3);
        for (let i = 0; i < k && mt.runNext(); i++) { continuations++; sync(); }
      }
      continue;
    }
    sync();
    if (step.kind === 'reconnect') socketDead = false;
    socket = await perform(step, socket);
    // A close drains the socket's queued frames inside `onclose`, ahead of its
    // teardown: they are logged here, before the close step, in that order.
    sync();
    if (step.kind === 'close') expect(pending).toEqual([]);
    if (step.kind === 'disconnect' || step.kind === 'close') {
      // Disconnect dropped whatever was still queued.
      pending = [];
      socketDead = true;
    }
    log.push(step);
  }
  continuations += mt.runAll();
  sync();
  expect(pending).toEqual([]);
  expect(__frameQueueForTests.pending).toBe(0);
  return { log, snap: snapshot(), dropped: stats.framesDropped - dropped0, continuations, processed: stats.framesProcessed };
}

async function runReference(log: Step[]): Promise<unknown> {
  let socket = await start();
  for (const step of log) {
    if (step.kind === 'frame') handleMessage(JSON.parse(JSON.stringify(step.f)));
    else socket = await perform(step, socket);
  }
  return snapshot();
}

/** The first path where two JSON values differ, short enough to read; null if equal. */
function firstDifference(a: unknown, b: unknown, path = '$'): string | null {
  if (Object.is(a, b)) return null;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) {
    return `${path}: ${JSON.stringify(a)?.slice(0, 200)} !== ${JSON.stringify(b)?.slice(0, 200)}`;
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (Array.isArray(a) && ka.length !== kb.length) return `${path}.length: ${ka.length} !== ${kb.length}`;
  for (const k of new Set([...ka, ...kb])) {
    const d = firstDifference((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

const frames = (fs: Frame[]): Step[] => fs.map((f) => ({ kind: 'frame', f }));
const SEEDS = [1, 2, 3];

async function expectEquivalent(steps: Step[], opts: { expectDrops?: boolean; expectNoDrops?: boolean } = {}): Promise<void> {
  let drops = 0;
  for (const seed of SEEDS) {
    const b = await runBatched(steps, seed);
    // The run really was sliced, so the comparison is not of two identical paths.
    expect(b.continuations).toBeGreaterThan(3);
    drops += b.dropped;
    const ref = await runReference(b.log);
    const again = await runReference(b.log);
    // Control: two reference runs agree, so the reset between runs is complete.
    expect(firstDifference(again, ref)).toBeNull();
    expect(firstDifference(b.snap, ref)).toBeNull();
  }
  if (opts.expectDrops) expect(drops).toBeGreaterThan(0);
  if (opts.expectNoDrops) expect(drops).toBe(0);
}

/** Splice `extra` frames into `base` at evenly spread positions after index `from`. */
function interleave(base: Step[], extra: Step[], from = 1): Step[] {
  const out = base.slice(0, from);
  const rest = base.slice(from);
  const every = Math.max(1, Math.floor(rest.length / (extra.length + 1)));
  let e = 0;
  rest.forEach((s, i) => {
    out.push(s);
    if ((i + 1) % every === 0 && e < extra.length) out.push(extra[e++]!);
  });
  while (e < extra.length) out.push(extra[e++]!);
  return out;
}

const small = { sessions: 3, entriesPerSession: 40, chunk: 7, largeResultEvery: 5, largeResultBytes: 2_000 };

describe('replay batching is state-equivalent to the per-message path (#9925)', () => {
  jest.setTimeout(120_000);

  it('interleaved full replays with a pending permission prompt', async () => {
    await expectEquivalent(frames([AUTH, ...connectBurst({ ...small, pendingPermissionSessions: [1] })]));
  });

  it('live frames for a session without a replay, interleaved into the others\' replays', async () => {
    const burst = frames([AUTH, ...connectBurst({ ...small, sessions: 2, pendingPermissionSessions: [0] })]);
    // Session 2 exists (a second session_list adds it) and streams live meanwhile.
    const live = 'sess-live';
    const list: Step = { kind: 'frame', f: { type: 'session_list', sessions: [0, 1].map((i) => ({ sessionId: sessionId(i), name: `Session ${i}`, cwd: '/w' })).concat([{ sessionId: live, name: 'Live', cwd: '/w' }]) } };
    const liveFrames = frames([
      { type: 'user_input', sessionId: live, clientId: 'other', messageId: 'lu1', text: 'live question', timestamp: 5 },
      { type: 'stream_start', sessionId: live, messageId: 'lr1' },
      { type: 'stream_delta', sessionId: live, messageId: 'lr1', delta: 'live ' },
      { type: 'tool_start', sessionId: live, messageId: 'lt1', toolUseId: 'lt1', tool: 'Bash', input: { command: 'ls' } },
      { type: 'permission_request', sessionId: live, requestId: 'live-perm', tool: 'Bash', description: 'ls', input: { command: 'ls' }, remainingMs: 300_000 },
      { type: 'tool_result', sessionId: live, toolUseId: 'lt1', result: 'a b c', truncated: false },
      { type: 'stream_delta', sessionId: live, messageId: 'lr1', delta: 'answer' },
      { type: 'stream_end', sessionId: live, messageId: 'lr1' },
    ]);
    await expectEquivalent(interleave(burst, [list, ...liveFrames], 3));
  });

  it('a replay that never gets its end frame', async () => {
    await expectEquivalent(frames([AUTH, ...connectBurst({ ...small, noEndFor: [0, 2] })]));
  });

  it('cursor (delta) replays, alone and over an earlier full replay of the same entries', async () => {
    await expectEquivalent(frames([AUTH, ...connectBurst({ ...small, deltaFor: [0, 1, 2] })]));
    const full = connectBurst({ ...small });
    const delta = connectBurst({ ...small, deltaFor: [0, 1, 2] }).slice(1); // no second session_list
    await expectEquivalent(frames([AUTH, ...full, ...delta]));
  });

  it('a second replay of the same sessions starting before the first ends', async () => {
    const first = connectBurst({ ...small });
    const second = connectBurst({ ...small }).slice(1);
    await expectEquivalent(interleave(frames([AUTH, ...first]), frames(second), 12));
  });

  it('the user disconnects while a burst is queued: the backlog is dropped, nothing after it is applied', async () => {
    const burst = frames([AUTH, ...connectBurst({ ...small })]);
    const at = Math.floor(burst.length / 2);
    const steps: Step[] = [...burst.slice(0, at), { kind: 'disconnect' }, ...burst.slice(at)];
    // Frames delivered after Disconnect come from a retired socket and are dropped too.
    await expectEquivalent(steps, { expectDrops: true });
  });

  it('the transport drops mid-burst, then reconnects and replays again: the queued frames apply before the close, none reach the new connection', async () => {
    const burst = frames([AUTH, ...connectBurst({ ...small, pendingPermissionSessions: [2] })]);
    const at = Math.floor(burst.length * 0.6);
    const again = frames([AUTH, ...connectBurst({ ...small, pendingPermissionSessions: [2] }).slice(1)]);
    const steps: Step[] = [...burst.slice(0, at), { kind: 'close' }, { kind: 'reconnect' }, ...again];
    // Every frame the dropped socket delivered was applied (drained at the
    // close, ahead of its teardown), exactly as the per-message path applies it.
    await expectEquivalent(steps, { expectNoDrops: true });
  });

  it('the user sends a message while the burst is queued', async () => {
    const burst = frames([AUTH, ...connectBurst({ ...small })]);
    const at = Math.floor(burst.length / 3);
    const steps: Step[] = [...burst.slice(0, at), { kind: 'send', text: 'typed-during-burst' }, ...burst.slice(at)];
    await expectEquivalent(steps);
  });

  it('replays of different lengths per session (one entry, many entries)', async () => {
    const ids = [0, 1];
    const steps: Step[] = frames([
      AUTH,
      { type: 'session_list', sessions: ids.map((i) => ({ sessionId: sessionId(i), name: `S${i}`, cwd: '/w' })) },
      { type: 'history_replay_start', sessionId: sessionId(0), fullHistory: true, truncated: false, latestSeq: 1 },
      { type: 'history_replay_start', sessionId: sessionId(1), fullHistory: true, truncated: false, latestSeq: 60 },
      ...sessionEntries(sessionId(0), 1, small),
      { type: 'history_replay_end', sessionId: sessionId(0), latestSeq: 1 },
      ...sessionEntries(sessionId(1), 60, small),
      { type: 'history_replay_end', sessionId: sessionId(1), latestSeq: 60 },
    ]);
    await expectEquivalent(steps);
  });
});
