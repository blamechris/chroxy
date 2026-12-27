/**
 * #9825 / #9824 -- through the app's real store and real message handler, with the daemon's
 * frame order for a rebuild (history_replay_start, the entries, history_replay_end, then
 * outgoing_queue_snapshot):
 *   - a follow-up the daemon still holds is a queue entry again (the app shows the Queued
 *     badge, Cancel and Edit from `queuedMessages`, as it does live);
 *   - one cancelled (or edited) by hand disappears; one whose start failed reads "Not sent", with no Stop notice;
 *   - one that ran carries no mark.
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

function seed(opts: { fresh?: boolean; queued?: Array<{ id: string; text: string }> } = {}): void {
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
    activeSessionId: SID,
    sessionStates: { [SID]: holding as unknown as SessionState, s2: createEmptySessionState() as unknown as SessionState },
  } as never);
}

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never);
const state = () => useConnectionStore.getState().sessionStates[SID]!;

const userEntry = (id: string, text: string, seq: number, reason?: string): Frame => ({
  type: 'message', messageType: 'user_input', messageId: id, content: text, timestamp: seq, historySeq: seq,
  ...(reason ? { notSentReason: reason } : {}),
});
const replyEntry = (id: string, text: string, seq: number): Frame =>
  ({ type: 'message', messageType: 'response', messageId: id, content: text, timestamp: seq, historySeq: seq });
const base = (): Frame[] => [userEntry('u-hold', 'hold the turn', 1), replyEntry('r-hold', 'WAITING', 2)];

function rebuild(history: Frame[], snapshot: Frame = {}): void {
  send({ type: 'session_switched', sessionId: SID, name: 's', cwd: '/tmp' });
  send({ type: 'activity_snapshot', sessionId: SID, schemaVersion: 1, entries: [] });
  send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, truncated: false, latestSeq: history.length });
  for (const e of history) {
    send({ ...e, sessionId: SID });
    if (e.messageType === 'response') send({ type: 'result', sessionId: SID, replayed: true, timestamp: e.timestamp });
  }
  send({ type: 'history_replay_end', sessionId: SID, latestSeq: history.length });
  send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], ...snapshot });
}

const queueIds = () => state().queuedMessages.map((q) => q.clientMessageId);
const bubble = (id: string) => state().messages.find((m) => m.type === 'user_input' && m.id === id);
const notices = () => state().messages.filter((m) => m.id.startsWith('queue-discarded-'));

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('a follow-up the daemon still holds is a queue entry again after a rebuild, through the app store (#9825)', () => {
  it('a reload: both replayed bubbles get their entries back in queue order, with their text', () => {
    seed({ fresh: true });
    rebuild(
      [...base(), userEntry('q1', 'first follow-up', 3), userEntry('q2', 'second follow-up', 4)],
      { queuedClientMessageIds: ['q1', 'q2'], queueLength: 2 },
    );
    expect(state().queuedMessages.map((q) => [q.clientMessageId, q.text, q.status])).toEqual([
      ['q1', 'first follow-up', 'confirmed'],
      ['q2', 'second follow-up', 'confirmed'],
    ]);
  });

  it('a follow-up that ran is no entry and carries no mark', () => {
    seed({ fresh: true });
    rebuild([...base(), userEntry('ran', 'sent and answered', 3), replyEntry('r2', 'done', 4)]);
    expect(queueIds()).toEqual([]);
    expect(bubble('ran')!.notSent).toBeUndefined();
  });

  it('the restored entry is cancelled by the daemon verdict: the bubble and the entry leave', () => {
    seed({ fresh: true });
    rebuild([...base(), userEntry('q1', 'restored', 3)], { queuedClientMessageIds: ['q1'], queueLength: 1 });
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: 'q1', queueLength: 0, reason: 'cancelled' });
    expect(queueIds()).toEqual([]);
    expect(bubble('q1')).toBeUndefined();
    expect(notices()).toHaveLength(0);
  });
});

describe('a follow-up cancelled by hand disappears and one whose start failed reads Not sent, through the app store (#9824)', () => {
  it('a second page that only receives the daemon frame ends as a rebuild does: no bubble', () => {
    seed({ queued: [{ id: 'q1', text: 'changed my mind' }] });
    send({ type: 'message_dequeued', sessionId: SID, clientMessageId: 'q1', queueLength: 0, reason: 'cancelled' });
    expect(bubble('q1')).toBeUndefined();
    expect(queueIds()).toEqual([]);

    // The daemon keeps the entry in its history but does not replay it.
    rebuild([...base()], { cancelledClientMessageIds: ['q1'] });
    expect(bubble('q1')).toBeUndefined();
    expect(notices()).toHaveLength(0);
  });

  it('a page whose cursor is past the entry removes it from the snapshot ids and marks a dropped one', () => {
    seed({ queued: [{ id: 'q1', text: 'cancelled away' }, { id: 'q2', text: 'dropped away' }] });
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 });
    send({ type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], cancelledClientMessageIds: ['q1'], droppedClientMessageIds: ['q2'] });
    expect(bubble('q1')).toBeUndefined();
    expect(bubble('q2')!.notSent).toBe('start_failed');
    expect(queueIds()).toEqual([]);
    // #9793: the snapshot's dropped ids do not say why, so no notice names either one.
    expect(notices()).toHaveLength(0);
  });

  it('a snapshot naming each dropped id\'s reason: refused is marked with no notice, start_failed is marked with one notice (#9981)', () => {
    seed({ queued: [{ id: 'q1', text: 'refused away' }, { id: 'q2', text: 'never started away' }] });
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 });
    const snapshot = {
      type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [],
      droppedClientMessageIds: ['q1', 'q2'],
      droppedNotSent: [{ clientMessageId: 'q1', reason: 'refused' }, { clientMessageId: 'q2', reason: 'start_failed' }],
    };
    send(snapshot);
    expect(bubble('q1')!.notSent).toBe('refused');
    expect(bubble('q2')!.notSent).toBe('start_failed');
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 the session could not send 1 queued message: \u201cnever started away\u201d']);
    send(snapshot);
    expect(notices()).toHaveLength(1);
  });

  it('a legacy snapshot followed by a named one after a daemon upgrade: refused is corrected, start_failed gets its one notice (#9981)', () => {
    seed({ queued: [{ id: 'q1', text: 'refused away' }, { id: 'q2', text: 'never started away' }] });
    send({ type: 'history_replay_start', sessionId: SID, fullHistory: false, truncated: false, latestSeq: 4 });
    send({ type: 'history_replay_end', sessionId: SID, latestSeq: 4 });
    const base = { type: 'outgoing_queue_snapshot', sessionId: SID, queuedClientMessageIds: [], queueLength: 0, recentlyDequeued: [], droppedClientMessageIds: ['q1', 'q2'] };
    send(base);
    expect(bubble('q1')!.notSent).toBe('start_failed');
    expect(notices()).toHaveLength(0);
    const named = { ...base, droppedNotSent: [{ clientMessageId: 'q1', reason: 'refused' }, { clientMessageId: 'q2', reason: 'start_failed' }] };
    send(named);
    send(named);
    expect(bubble('q1')!.notSent).toBe('refused');
    expect(bubble('q2')!.notSent).toBe('start_failed');
    expect(notices().map((n) => n.content)).toEqual(['Not sent \u2014 the session could not send 1 queued message: \u201cnever started away\u201d']);
  });

  it('a start that failed: a rebuild shows the replayed entry marked, with no queue entry and a "could not send" notice, not a Stop one (#9793)', () => {
    seed({ fresh: true });
    rebuild([...base(), userEntry('q1', 'never started', 3, 'start_failed')]);
    expect(bubble('q1')!.notSent).toBe('start_failed');
    expect(queueIds()).toEqual([]);
    expect(notices().map((n) => n.content)).toEqual(['Not sent — the session could not send 1 queued message: “never started”']);
  });

  it('sendCancelQueued keeps the bubble and the entry until the daemon answers', () => {
    seed({ queued: [{ id: 'q1', text: 'pending cancel' }] });
    const socket = { readyState: 1, send: jest.fn() };
    useConnectionStore.setState({ socket } as never);
    expect(useConnectionStore.getState().sendCancelQueued('q1', SID)).toBe('sent');
    expect(queueIds()).toEqual(['q1']);
    expect(bubble('q1')!.notSent).toBeUndefined();
  });
});
