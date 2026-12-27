/**
 * #9795 -- the "Not sent" notice a Stop leaves for a discarded follow-up survives a full
 * rebuild of the transcript (a switch to another session and back, a reload), through the
 * app's real store and real message handler, with the daemon's real frame order for a
 * rebuild: history_replay_start, the entries, history_replay_end, then
 * outgoing_queue_snapshot. The discarded follow-up keeps its ordinary bubble with the whole text, marked `notSent`, beside one notice per Stop. The daemon marks the follow-up's history entry
 * (`notSentReason: 'interrupted'`), so the replay alone is enough: the snapshot is sent
 * empty here (a restarted daemon has no record).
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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { persistSessionMessages, loadSessionMessages, setPersistNamespace, _resetForTesting as resetPersistence } from '../../store/persistence';
import type { SessionState } from '../../store/types';

const SID = 's1';
type Frame = Record<string, unknown>;

/** The page that sent the follow-ups: each has its own optimistic bubble and a queued entry. */
function seed(opts: { active?: string; fresh?: boolean; queued?: Array<{ id: string; text: string }> } = {}): void {
  const queued = opts.queued ?? [];
  const holding = opts.fresh
    ? createEmptySessionState()
    : {
        ...createEmptySessionState(),
        isIdle: false,
        streamingMessageId: 'r-hold',
        messages: [
          { id: 'u-hold', type: 'user_input', content: 'hold the turn', timestamp: 1 },
          { id: 'r-hold', type: 'response', content: 'WAITING', timestamp: 2 },
          ...queued.map((q, i) => ({ id: q.id, type: 'user_input', content: q.text, timestamp: 3 + i })),
        ],
        queuedMessages: queued.map((q, i) => ({ clientMessageId: q.id, text: q.text, queuedAt: 3 + i, status: 'confirmed' })),
      };
  useConnectionStore.setState({
    activeSessionId: opts.active ?? SID,
    sessionStates: { [SID]: holding as unknown as SessionState, s2: createEmptySessionState() as unknown as SessionState },
  } as never);
}

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never);
const state = (id = SID) => useConnectionStore.getState().sessionStates[id]!;

/** What the daemon does for a Stop: per-item dequeue frames, then the stopped turn's result. */
function stop(ids: string[]): void {
  ids.forEach((id, i) => send({ type: 'message_dequeued', sessionId: SID, clientMessageId: id, queueLength: ids.length - i - 1, reason: 'interrupted' }));
  send({ type: 'result', sessionId: SID, turnOutcome: 'stopped', interrupted: true, queueLength: 0 });
}

const userEntry = (id: string, text: string, seq: number, marked = true): Frame => ({
  type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq,
  ...(marked ? { notSentReason: 'interrupted' } : {}),
});
const replyEntry = (id: string, text: string, seq: number): Frame =>
  ({ type: 'message', messageType: 'response', messageId: id, content: text, timestamp: seq, historySeq: seq });
const base = (): Frame[] => [userEntry('u-hold', 'hold the turn', 1, false), replyEntry('r-hold', 'WAITING', 2)];

/** A full rebuild in the daemon's real order. */
function rebuild(history: Frame[], recently: Array<{ clientMessageId: string; reason: string }> = []): void {
  send({ type: 'session_switched', sessionId: SID, name: 's', cwd: '/tmp' });
  send({ type: 'activity_snapshot', sessionId: SID, schemaVersion: 1, entries: [] });
  send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, truncated: false, latestSeq: history.length });
  for (const e of history) {
    send({ ...e, sessionId: SID });
    if (e.messageType === 'response') send({ type: 'result', sessionId: SID, replayed: true, timestamp: e.timestamp });
  }
  send({ type: 'history_replay_end', sessionId: SID, latestSeq: history.length });
  send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: recently });
}

const notices = (id = SID) => state(id).messages.filter((m) => m.id.startsWith('queue-discarded-'));
const texts = () => notices().map((n) => n.content);
const bubble = (id: string) => state().messages.filter((m) => m.type === 'user_input' && m.id === id);
/** Exactly one bubble for the follow-up, with the WHOLE text and the mark. */
const expectMarkedBubble = (id: string, text: string): void => {
  const rows = bubble(id);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.content === text).toBe(true);
  expect(rows[0]!.notSent).toBe('interrupted');
};
const LONG = `${'a long follow-up the person typed '.repeat(8)}END`;
const PREVIEW_LONG = `${Array.from(LONG.replace(/\s+/g, ' ').trim()).slice(0, 59).join('').trimEnd()}\u2026`;
const NOT_SENT_TWO = 'Not sent \u2014 Stop discarded 2 queued messages: \u201cfollow-up one\u201d, \u201cfollow-up two\u201d';
const NOT_SENT_ONE = (t: string) => `Not sent \u2014 Stop discarded 1 queued message: \u201c${t}\u201d`;

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('a discarded follow-up keeps its bubble, marked, and its notice survives a full rebuild, through the app store (#9795)', () => {
  it('Stop, then switch away and back: one marked bubble each with the whole text, one notice', () => {
    expect(LONG.length > 200).toBe(true);
    seed({ queued: [{ id: 'q1', text: LONG }, { id: 'q2', text: 'follow-up two' }] });
    stop(['q1', 'q2']);
    const both = `Not sent \u2014 Stop discarded 2 queued messages: \u201c${PREVIEW_LONG}\u201d, \u201cfollow-up two\u201d`;
    expect(texts()).toEqual([both]);
    expectMarkedBubble('q1', LONG);
    expectMarkedBubble('q2', 'follow-up two');

    rebuild([...base(), userEntry('q1', LONG, 3), userEntry('q2', 'follow-up two', 4)], [
      { clientMessageId: 'q1', reason: 'interrupted' }, { clientMessageId: 'q2', reason: 'interrupted' },
    ]);
    expect(texts()).toEqual([both]);
    expectMarkedBubble('q1', LONG);
    expectMarkedBubble('q2', 'follow-up two');
    expect(state().queuedMessages).toHaveLength(0);
    const ids = state().messages.map((m) => m.id);
    expect(ids.indexOf(notices()[0]!.id)).toBe(ids.indexOf('q2') + 1);
  });

  it('a Stop from another page while this page shows another session: the bubble is marked and the notice is there after switching back', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }] });
    useConnectionStore.setState({ activeSessionId: 's2' } as never);
    stop(['q1']);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')]);
    expectMarkedBubble('q1', 'follow-up one');
    useConnectionStore.setState({ activeSessionId: SID } as never);
    rebuild([...base(), userEntry('q1', 'follow-up one', 3)]);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')]);
    expectMarkedBubble('q1', 'follow-up one');
  });

  it('a page that never saw the follow-up rebuilds the marked bubbles and the notice from the replay alone', () => {
    seed({});
    rebuild([...base(), userEntry('other-1', 'follow-up one', 3), userEntry('other-2', 'follow-up two', 4)]);
    expect(texts()).toEqual([NOT_SENT_TWO]);
    expectMarkedBubble('other-1', 'follow-up one');
    expectMarkedBubble('other-2', 'follow-up two');
    expect(state().queuedMessages).toHaveLength(0);
  });

  it('a reload (a fresh store, a restarted daemon with no record): marked bubbles in place, one notice after them', () => {
    seed({ fresh: true });
    rebuild([...base(), userEntry('q1', LONG, 3), userEntry('q2', 'follow-up two', 4)]);
    expect(state().messages.map((m) => m.type)).toEqual(['user_input', 'response', 'user_input', 'user_input', 'system']);
    expectMarkedBubble('q1', LONG);
    expectMarkedBubble('q2', 'follow-up two');
    expect(notices()).toHaveLength(1);
  });

  it('two rebuilds in a row give the same transcript, with one notice and one bubble each', () => {
    seed({ fresh: true });
    const history = [...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)];
    rebuild(history);
    const first = JSON.stringify(state().messages);
    rebuild(history);
    expect(JSON.stringify(state().messages)).toBe(first);
    expect(texts()).toEqual([NOT_SENT_TWO]);
    expectMarkedBubble('q1', 'follow-up one');
  });

  it('the live notice followed by a rebuild: still one notice and one marked bubble each', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }, { id: 'q2', text: 'follow-up two' }] });
    stop(['q1', 'q2']);
    rebuild([...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)]);
    expect(texts()).toEqual([NOT_SENT_TWO]);
    expectMarkedBubble('q1', 'follow-up one');
    expectMarkedBubble('q2', 'follow-up two');
  });

  it('a replay followed by the queue snapshot (the daemon still has the record): nothing doubles', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }] });
    rebuild([...base(), userEntry('q1', 'follow-up one', 3)], [{ clientMessageId: 'q1', reason: 'interrupted' }]);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')]);
    expectMarkedBubble('q1', 'follow-up one');
    expect(state().queuedMessages).toHaveLength(0);
  });

  it('an incremental replay that re-delivers a marked entry the page already shows changes nothing', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }] });
    stop(['q1']);
    const before = JSON.stringify(state().messages);
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 });
    send({ ...userEntry('q1', 'follow-up one', 3), sessionId: SID });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 });
    expect(JSON.stringify(state().messages)).toBe(before);
  });

  it('a held bubble without the mark gets it from the replay (a Stop this page missed)', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }] });
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 });
    send({ ...userEntry('q1', 'follow-up one', 3), sessionId: SID });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 });
    expectMarkedBubble('q1', 'follow-up one');
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')]);
  });

  it('a follow-up that was sent or cancelled has no mark; Stops in two turns give two notices', () => {
    seed({ fresh: true });
    rebuild([
      ...base(),
      userEntry('q-ok', 'sent follow-up', 3, false), replyEntry('r-ok', 'answered', 4),
      userEntry('u2', 'second turn', 5, false),
      userEntry('q-late', 'late follow-up', 6),
    ]);
    expect('notSent' in bubble('q-ok')[0]!).toBe(false);
    expectMarkedBubble('q-late', 'late follow-up');
    expect(texts()).toEqual([NOT_SENT_ONE('late follow-up')]);
    seed({ fresh: true });
    rebuild([
      ...base(), userEntry('q1', 'follow-up one', 3), userEntry('u2', 'second turn', 4, false), userEntry('q2', 'follow-up two', 5),
    ]);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one'), NOT_SENT_ONE('follow-up two')]);
  });

  it('a flush leaves the bubble unmarked; a cancel removes it, with no Stop notice (#9824)', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }, { id: 'q2', text: 'follow-up two' }] });
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: 'q1', queueLength: 1, reason: 'flush' });
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: 'q2', queueLength: 0, reason: 'cancelled' });
    expect(bubble('q1')[0]!.notSent).toBeUndefined();
    expect(bubble('q2')).toHaveLength(0);
    expect(notices()).toHaveLength(0);
  });
});

describe('the daemon snapshot names the discarded follow-ups the page still holds unmarked (#9795)', () => {
  it('cursor past the entries, record gone: the snapshot alone marks the bubbles, once, with one notice', () => {
    seed({ queued: [{ id: 'q1', text: LONG }, { id: 'q2', text: 'follow-up two' }] });
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 });
    const snap = { type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], notSentClientMessageIds: ['q1', 'q2'] };
    send(snap);
    expectMarkedBubble('q1', LONG);
    expectMarkedBubble('q2', 'follow-up two');
    expect(notices()).toHaveLength(1);
    expect(state().queuedMessages).toHaveLength(0);
    const once = JSON.stringify(state().messages);
    send(snap);
    expect(JSON.stringify(state().messages)).toBe(once);
  });

  it('no second notice when the live one already names the bubble', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }] });
    stop(['q1']);
    send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], notSentClientMessageIds: ['q1'] });
    expect(notices()).toHaveLength(1);
    expectMarkedBubble('q1', 'follow-up one');
  });
});

describe('the marked bubble survives the persisted message list (#9795)', () => {
  it('saved, reloaded from storage and rebuilt from it: still marked, still one bubble, no extra notice', async () => {
    jest.useFakeTimers();
    try {
      await AsyncStorage.clear();
      resetPersistence();
      setPersistNamespace('fixture-daemon'); // #9938 — writes go to a verified daemon's namespace
      seed({ fresh: true });
      rebuild([...base(), userEntry('q1', LONG, 3), userEntry('q2', 'follow-up two', 4)]);
      persistSessionMessages(SID, state().messages);
      await jest.advanceTimersByTimeAsync(500);
      const loaded = await loadSessionMessages(SID);
      expect(loaded.filter((m) => m.notSent === 'interrupted').map((m) => m.id)).toEqual(['q1', 'q2']);
      expect(loaded.find((m) => m.id === 'q1')!.content === LONG).toBe(true);
      seed({ fresh: true });
      useConnectionStore.setState({
        sessionStates: { [SID]: { ...createEmptySessionState(), messages: loaded } as unknown as SessionState, s2: createEmptySessionState() as unknown as SessionState },
      } as never);
      expectMarkedBubble('q1', LONG);
      expect(notices()).toHaveLength(1);
      send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 });
      send({ ...userEntry('q1', LONG, 3), sessionId: SID });
      send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 });
      expect(bubble('q1')).toHaveLength(1);
      expect(notices()).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

