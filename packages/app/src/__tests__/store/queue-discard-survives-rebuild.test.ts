/**
 * #9795 -- the "Not sent" notice a Stop leaves for a discarded follow-up survives a full
 * rebuild of the transcript (a switch to another session and back, a reload), through the
 * app's real store and real message handler, with the daemon's real frame order for a
 * rebuild: history_replay_start, the entries, history_replay_end, then
 * outgoing_queue_snapshot. The daemon marks the follow-up's history entry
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
const userRows = (text: string) => state().messages.filter((m) => m.type === 'user_input' && m.content === text);
const NOT_SENT_TWO = 'Not sent — Stop discarded 2 queued messages: “follow-up one”, “follow-up two”';
const NOT_SENT_ONE = (t: string) => `Not sent — Stop discarded 1 queued message: “${t}”`;

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('the Not sent notice survives a full rebuild, through the app store (#9795)', () => {
  it('Stop, then switch away and back: the notice is the same, once, and the follow-ups are not messages', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }, { id: 'q2', text: 'follow-up two' }] });
    stop(['q1', 'q2']);
    expect(texts()).toEqual([NOT_SENT_TWO]);
    expect(userRows('follow-up one')).toHaveLength(0);
    expect(userRows('follow-up two')).toHaveLength(0);

    rebuild([...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)], [
      { clientMessageId: 'q1', reason: 'interrupted' }, { clientMessageId: 'q2', reason: 'interrupted' },
    ]);
    expect(texts()).toEqual([NOT_SENT_TWO]);
    expect(userRows('follow-up one')).toHaveLength(0);
    expect(state().queuedMessages).toHaveLength(0);
    expect(state().messages.filter((m) => m.type === 'user_input').map((m) => m.id)).toEqual(['u-hold']);
  });

  it('a Stop from another page while this page shows another session: the notice is there after switching back', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }] });
    useConnectionStore.setState({ activeSessionId: 's2' } as never);
    stop(['q1']);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')]);
    useConnectionStore.setState({ activeSessionId: SID } as never);
    rebuild([...base(), userEntry('q1', 'follow-up one', 3)]);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')]);
    expect(userRows('follow-up one')).toHaveLength(0);
  });

  it('a page that never saw the follow-up (another page sent it) shows the notice from the replay alone', () => {
    seed({});
    rebuild([...base(), userEntry('other-1', 'follow-up one', 3), userEntry('other-2', 'follow-up two', 4)]);
    expect(texts()).toEqual([NOT_SENT_TWO]);
    expect(userRows('follow-up one')).toHaveLength(0);
    expect(state().queuedMessages).toHaveLength(0);
  });

  it('a reload (a fresh store, a restarted daemon with no record): one notice, in place, once', () => {
    seed({ fresh: true });
    rebuild([...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)]);
    expect(texts()).toEqual([NOT_SENT_TWO]);
    expect(state().messages.map((m) => m.type)).toEqual(['user_input', 'response', 'system']);
    expect(state().messages.some((m) => m.id === 'q1' || m.id === 'q2')).toBe(false);
  });

  it('two rebuilds in a row give the same transcript, with one notice', () => {
    seed({ fresh: true });
    const history = [...base(), userEntry('q1', 'follow-up one', 3), userEntry('q2', 'follow-up two', 4)];
    rebuild(history);
    const first = JSON.stringify(state().messages);
    rebuild(history);
    expect(JSON.stringify(state().messages)).toBe(first);
    expect(texts()).toEqual([NOT_SENT_TWO]);
  });

  it('an incremental replay that re-delivers a marked entry the live notice already names adds nothing', () => {
    seed({ queued: [{ id: 'q1', text: 'follow-up one' }] });
    stop(['q1']);
    const before = JSON.stringify(state().messages);
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 3 });
    send({ ...userEntry('q1', 'follow-up one', 3), sessionId: SID });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 3 });
    expect(JSON.stringify(state().messages)).toBe(before);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one')]);
  });

  it('a follow-up that was sent (no mark) is still an ordinary message, and Stops in two turns give two notices', () => {
    seed({ fresh: true });
    rebuild([
      ...base(),
      userEntry('q-ok', 'sent follow-up', 3, false), replyEntry('r-ok', 'answered', 4),
      userEntry('u2', 'second turn', 5, false),
      userEntry('q-late', 'late follow-up', 6),
    ]);
    expect(userRows('sent follow-up')).toHaveLength(1);
    expect(userRows('late follow-up')).toHaveLength(0);
    expect(texts()).toEqual([NOT_SENT_ONE('late follow-up')]);
    seed({ fresh: true });
    rebuild([
      ...base(), userEntry('q1', 'follow-up one', 3), userEntry('u2', 'second turn', 4, false), userEntry('q2', 'follow-up two', 5),
    ]);
    expect(texts()).toEqual([NOT_SENT_ONE('follow-up one'), NOT_SENT_ONE('follow-up two')]);
  });
});
