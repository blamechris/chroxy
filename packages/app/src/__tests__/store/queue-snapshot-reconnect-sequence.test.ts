/**
 * #9734 — the whole frame sequence a real reconnect delivers, through the app's
 * real store and real message handler, in the daemon's real order: session_list,
 * session_switched, activity_snapshot, the replay (start, entries including the
 * follow-up's own user message, end), THEN the outgoing_queue_snapshot. The end
 * state is asserted after the last frame; a full rebuild swaps the message list at
 * `history_replay_end`, which is what used to discard the notice.
 */
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../utils/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticWarning: jest.fn(),
  hapticSuccess: jest.fn(),
}));

import { useConnectionStore } from '../../store/connection';
import { _testMessageHandler } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { SessionState } from '../../store/types';

const SID = 's1';
type Frame = Record<string, unknown>;
type Q = { id: string; text: string; status: 'pending' | 'confirmed' };

function seed(queued: Q[]): void {
  useConnectionStore.setState({
    activeSessionId: SID,
    sessionStates: {
      [SID]: {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r-hold',
        messages: [
          { id: 'u-hold', type: 'user_input', content: 'hold the turn', timestamp: 1 },
          { id: 'r-hold', type: 'response', content: 'WAITING', timestamp: 2 },
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 3 + i })),
        ],
        queuedMessages: queued.map((q, i) => ({ clientMessageId: q.id, text: q.text, queuedAt: 3 + i, status: q.status })),
      } as unknown as SessionState,
    },
  } as never);
}

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never);
const state = () => useConnectionStore.getState().sessionStates[SID]!;
const notices = () => state().messages.filter((m) => m.id.startsWith('queue-discarded-'));
const userRows = (text: string) => state().messages.filter((m) => m.type === 'user_input' && m.content === text);

const entry = (id: string, text: string, seq: number): Frame =>
  ({ type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq, sessionId: SID });
const baseHistory = (): Frame[] => [
  { type: 'message', messageType: 'user_input', messageId: 'u-hold', content: 'hold the turn', timestamp: 1, historySeq: 1, sessionId: SID },
  { type: 'message', messageType: 'response', messageId: 'r-hold', content: 'WAITING', timestamp: 2, historySeq: 2, sessionId: SID },
];

function reconnect(opts: {
  history: Frame[];
  snapshot: { queued: string[]; recently: Array<{ clientMessageId: string; reason: string }>; complete?: boolean };
  fullHistory: boolean;
  snapshotFirst?: boolean;
  noReplay?: boolean;
}): void {
  const snap = {
    type: 'outgoing_queue_snapshot', sessionId: SID,
    queuedClientMessageIds: opts.snapshot.queued, queueLength: opts.snapshot.queued.length,
    recentlyDequeued: opts.snapshot.recently,
    ...(opts.snapshot.complete === undefined ? {} : { recentlyDequeuedComplete: opts.snapshot.complete }),
  };
  send({ type: 'session_switched', sessionId: SID, name: 's', cwd: '/tmp' });
  send({ type: 'activity_snapshot', sessionId: SID, schemaVersion: 1, entries: [] });
  if (opts.snapshotFirst) send(snap);
  if (!opts.noReplay) {
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: opts.fullHistory, truncated: false, latestSeq: opts.history.length });
    for (const e of opts.history) send(e);
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: opts.history.length });
  }
  if (!opts.snapshotFirst) send(snap);
}

const ONE = (t: string) => `Not sent — Stop discarded 1 queued message: “${t}”`;

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('a real reconnect after the daemon dropped queued follow-ups, through the app store (#9734)', () => {
  for (const fullHistory of [false, true]) {
    const mode = fullHistory ? 'full rebuild' : 'incremental replay';

    it(`F1 (${mode}): no badge, ONE notice, the follow-up's text readable once`, () => {
      seed([{ id: 'q1', text: 'follow-up Q2', status: 'confirmed' }]);
      reconnect({
        fullHistory,
        // MUTATION: `snapshotFirst: true` here must turn the full-rebuild case red.
        history: [...baseHistory(), entry('q1', 'follow-up Q2', 3)],
        snapshot: { queued: [], recently: [{ clientMessageId: 'q1', reason: 'interrupted' }], complete: true },
      });
      expect(state().queuedMessages).toHaveLength(0);
      expect(notices().map((n) => n.content)).toEqual([ONE('follow-up Q2')]);
      expect(userRows('follow-up Q2')).toHaveLength(1);
    });

    it(`F2 (${mode}): sent while cut off, acknowledgement swallowed (pending): no badge, no notice, once`, () => {
      seed([{ id: 'q1', text: 'fu-q4', status: 'pending' }]);
      reconnect({
        fullHistory,
        history: [...baseHistory(), entry('q1', 'fu-q4', 3)],
        snapshot: { queued: [], recently: [{ clientMessageId: 'q1', reason: 'flush' }], complete: true },
      });
      expect(state().queuedMessages).toHaveLength(0);
      expect(notices()).toHaveLength(0);
      expect(userRows('fu-q4')).toHaveLength(1);
    });

    it(`F3 (${mode}): two discarded by one Stop, the second still pending: no badge, ONE notice naming both`, () => {
      seed([
        { id: 'q1', text: 'fu-one6', status: 'confirmed' },
        { id: 'q2', text: 'fu-two6', status: 'pending' },
      ]);
      reconnect({
        fullHistory,
        history: [...baseHistory(), entry('q1', 'fu-one6', 3), entry('q2', 'fu-two6', 4)],
        snapshot: { queued: [], recently: [{ clientMessageId: 'q1', reason: 'interrupted' }, { clientMessageId: 'q2', reason: 'interrupted' }], complete: true },
      });
      expect(state().queuedMessages).toHaveLength(0);
      expect(notices().map((n) => n.content)).toEqual(['Not sent — Stop discarded 2 queued messages: “fu-one6”, “fu-two6”']);
    });
  }

  it('an empty history sends no replay frames and the snapshot still applies', () => {
    seed([{ id: 'q1', text: 'follow-up Q2', status: 'confirmed' }]);
    reconnect({
      fullHistory: false, noReplay: true, history: [],
      snapshot: { queued: [], recently: [{ clientMessageId: 'q1', reason: 'interrupted' }], complete: true },
    });
    expect(state().queuedMessages).toHaveLength(0);
    expect(notices().map((n) => n.content)).toEqual([ONE('follow-up Q2')]);
  });

  it('a snapshot inside an open replay window is ignored; after the last end the next one applies; a repeat changes nothing', () => {
    seed([{ id: 'q1', text: 'follow-up Q2', status: 'confirmed' }]);
    const snap = {
      type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0,
      recentlyDequeued: [{ clientMessageId: 'q1', reason: 'interrupted' }], recentlyDequeuedComplete: true,
    };
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 });
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 });
    send(snap);
    expect(state().queuedMessages).toHaveLength(1);
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 });
    send(snap);
    expect(state().queuedMessages).toHaveLength(1);
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 });
    send(snap);
    expect(state().queuedMessages).toHaveLength(0);
    const before = JSON.stringify({ q: state().queuedMessages, m: state().messages });
    send(snap);
    expect(JSON.stringify({ q: state().queuedMessages, m: state().messages })).toBe(before);
    expect(notices()).toHaveLength(1);
  });

  it.each([
    ['complete', true, 1],
    ['not complete', false, 0],
    ['absent', undefined, 0],
  ] as const)('N1: no listing and no record, record list %s: %s notice(s)', (_n, complete, count) => {
    seed([{ id: 'q1', text: 'follow-up Q2', status: 'confirmed' }]);
    reconnect({
      fullHistory: false,
      history: [...baseHistory(), entry('q1', 'follow-up Q2', 3)],
      snapshot: { queued: [], recently: [], complete },
    });
    expect(state().queuedMessages).toHaveLength(0);
    expect(notices()).toHaveLength(count);
  });

  it('N2: a pending entry the daemon lists becomes confirmed, and a later live interrupt gives the notice', () => {
    seed([{ id: 'q1', text: 'follow-up Q2', status: 'pending' }]);
    reconnect({
      fullHistory: false,
      history: [...baseHistory(), entry('q1', 'follow-up Q2', 3)],
      snapshot: { queued: ['q1'], recently: [], complete: true },
    });
    expect(state().queuedMessages.map((q) => q.status)).toEqual(['confirmed']);
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: 'q1', queueLength: 0, reason: 'interrupted' });
    expect(state().queuedMessages).toHaveLength(0);
    expect(notices().map((n) => n.content)).toEqual([ONE('follow-up Q2')]);
  });
});
