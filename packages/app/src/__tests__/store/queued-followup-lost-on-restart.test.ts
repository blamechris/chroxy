/**
 * #9802 — a follow-up still queued when the daemon restarted. The restarted daemon has
 * marked its history entry "not sent" (reason `start_failed`) and names it in the queue
 * snapshot's dropped lists; its record of how follow-ups left the queue is empty. Through
 * the app's real store and message handler, in the daemon's real frame order: the page that
 * held the bubble, a page that never saw it, and a follow-up that ran before the restart.
 * The dashboard has the same cases in its own test.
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

function seed(queued: Array<{ id: string; text: string }> = []): void {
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
        queuedMessages: queued.map((q, i) => ({ clientMessageId: q.id, text: q.text, queuedAt: 3 + i, status: 'confirmed' })),
      } as unknown as SessionState,
    },
  } as never);
}

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never);
const state = () => useConnectionStore.getState().sessionStates[SID]!;
const notices = () => state().messages.filter((m) => m.id.startsWith('queue-discarded-')).map((n) => n.content);
const rows = (text: string) => state().messages.filter((m) => m.type === 'user_input' && m.content === text);

const entry = (id: string, text: string, seq: number, notSentReason?: string): Frame =>
  ({ type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq, sessionId: SID, ...(notSentReason ? { notSentReason } : {}) });
const base = (): Frame[] => [
  { type: 'message', messageType: 'user_input', messageId: 'u-hold', content: 'hold the turn', timestamp: 1, historySeq: 1, sessionId: SID },
  { type: 'message', messageType: 'response', messageId: 'r-hold', content: 'WAITING', timestamp: 2, historySeq: 2, sessionId: SID },
];

/** The frames a restarted daemon sends on reconnect: the replay, then the snapshot (record empty). */
function reconnectAfterRestart(history: Frame[], fullHistory: boolean, dropped: string[], reason = 'start_failed'): void {
  send({ type: 'session_switched', sessionId: SID, name: 's', cwd: '/tmp' });
  send({ type: 'activity_snapshot', sessionId: SID, schemaVersion: 1, entries: [] });
  send({ type: 'history_replay_start', sessionId: SID, fullHistory, truncated: false, latestSeq: history.length });
  for (const e of history) send(e);
  send({ type: 'history_replay_end', sessionId: SID, latestSeq: history.length });
  send({
    type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
    ...(dropped.length ? { droppedClientMessageIds: dropped, droppedNotSent: dropped.map((id) => ({ clientMessageId: id, reason })) } : {}),
  });
}

const NOT_SENT = (t: string) => `Not sent \u2014 the session could not send 1 queued message: \u201c${t}\u201d`;

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('a follow-up still queued when the daemon restarted (#9802), app', () => {
  for (const fullHistory of [false, true]) {
    const mode = fullHistory ? 'full rebuild' : 'incremental replay';

    it(`(${mode}) the page that held it: no Queued badge, the bubble marked, ONE notice with its text, not repeated by a second reconnect`, () => {
      seed([{ id: 'q1', text: 'lost across restart' }]);
      const history = [...base(), entry('q1', 'lost across restart', 3, 'start_failed')];
      reconnectAfterRestart(history, fullHistory, ['q1']);
      expect(state().queuedMessages).toHaveLength(0);
      expect(rows('lost across restart')).toHaveLength(1);
      expect(rows('lost across restart')[0]!.notSent).toBe('start_failed');
      expect(notices()).toEqual([NOT_SENT('lost across restart')]);
      reconnectAfterRestart(history, fullHistory, ['q1']);
      expect(notices()).toEqual([NOT_SENT('lost across restart')]);
      expect(rows('lost across restart')).toHaveLength(1);
    });
  }

  it('a page that never saw it (a fresh load) is told from the replay alone: the marked bubble and one notice', () => {
    seed();
    reconnectAfterRestart([...base(), entry('q1', 'sent from another device', 3, 'start_failed')], true, ['q1']);
    expect(rows('sent from another device')[0]!.notSent).toBe('start_failed');
    expect(notices()).toEqual([NOT_SENT('sent from another device')]);
  });

  it('a follow-up that ran before the restart is never "Not sent": no mark, no notice, no badge', () => {
    seed([{ id: 'q1', text: 'it ran' }]);
    reconnectAfterRestart([...base(), entry('q1', 'it ran', 3), { type: 'message', messageType: 'response', messageId: 'r2', content: 'done', timestamp: 4, historySeq: 4, sessionId: SID }], false, []);
    expect(state().queuedMessages).toHaveLength(0);
    expect(rows('it ran')[0]!.notSent).toBeUndefined();
    expect(notices()).toHaveLength(0);
  });
});

// #10063 — the restart's own reason: the daemon marks it `daemon_restarted`, and the notice says so.
const RESTARTED = (t: string) => `Not sent \u2014 the daemon restarted before 1 queued message could be sent: \u201c${t}\u201d`;

describe('a follow-up still queued when the daemon restarted names the restart (#10063), app', () => {
  for (const fullHistory of [false, true]) {
    const mode = fullHistory ? 'full rebuild' : 'incremental replay';

    it(`(${mode}) the bubble is marked daemon_restarted with ONE notice saying the daemon restarted, not repeated`, () => {
      seed([{ id: 'q1', text: 'lost across restart' }]);
      const history = [...base(), entry('q1', 'lost across restart', 3, 'daemon_restarted')];
      reconnectAfterRestart(history, fullHistory, ['q1'], 'daemon_restarted');
      expect(state().queuedMessages).toHaveLength(0);
      expect(rows('lost across restart')[0]!.notSent).toBe('daemon_restarted');
      expect(notices()).toEqual([RESTARTED('lost across restart')]);
      reconnectAfterRestart(history, fullHistory, ['q1'], 'daemon_restarted');
      expect(notices()).toEqual([RESTARTED('lost across restart')]);
    });
  }

  it('a client meeting a reason it does not know still marks the bubble not sent and throws nothing', () => {
    seed();
    reconnectAfterRestart([...base(), entry('q1', 'from the future', 3, 'some_future_reason')], true, ['q1'], 'some_future_reason');
    expect(rows('from the future')[0]!.notSent).toBeDefined();
  });
});
