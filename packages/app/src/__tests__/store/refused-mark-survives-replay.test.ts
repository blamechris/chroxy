/**
 * #9972 -- a message the daemon refused (input_ack rejected / not_dispatched, not retry-safe) reads
 * "Not sent" (#9844). A reconnect's history replay, or a full rebuild of the transcript, must not
 * make it read as delivered again. Real store, real message handler, the daemon's real frame order
 * for a replay: history_replay_start, the entries, history_replay_end.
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

import { canRestoreNotSent } from '@chroxy/store-core';

const SID = 's1';
type Frame = Record<string, unknown>;

const send = (f: Frame) => _testMessageHandler.handle({ ...f } as never);
const state = () => useConnectionStore.getState().sessionStates[SID]!;
const rows = (id: string) => state().messages.filter((m) => m.type === 'user_input' && m.id === id);

function seed(): void {
  useConnectionStore.setState({
    activeSessionId: SID,
    sessionStates: {
      [SID]: {
        ...createEmptySessionState(),
        messages: [
          { id: 'u1', type: 'user_input', content: 'first', timestamp: 1 },
          { id: 'r1', type: 'response', content: 'done', timestamp: 2 },
          { id: 'bad', type: 'user_input', content: 'the refused one', timestamp: 3 },
        ],
      } as unknown as SessionState,
    },
  } as never);
}

const refuse = (id: string, extra: Frame = {}) =>
  send({
    type: 'input_ack', sessionId: SID, clientMessageId: id, status: 'rejected', delivery: 'not_dispatched',
    retrySafe: false, dedupScope: 'process', reason: 'budget_paused', ...extra,
  });

const entry = (messageType: string, id: string, text: string, seq: number): Frame => ({
  type: 'message', sessionId: SID, messageType, messageId: id, content: text, timestamp: seq, historySeq: seq,
});

function replay(history: Frame[], fullHistory: boolean): void {
  send({ type: 'history_replay_start', sessionId: SID, fullHistory, truncated: false, latestSeq: history.length });
  for (const e of history) {
    send(e);
    if (e.messageType === 'response') send({ type: 'result', sessionId: SID, replayed: true, timestamp: e.timestamp });
  }
  send({ type: 'history_replay_end', sessionId: SID, latestSeq: history.length });
}

const accepted = (): Frame[] => [entry('user_input', 'u1', 'first', 1), entry('response', 'r1', 'done', 2)];

beforeEach(() => {
  _testMessageHandler.setContext(createMockConnectionContext());
});

afterEach(() => {
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, activeSessionId: null } as never);
});

describe('a refused message keeps its "Not sent" mark through a replay (#9972)', () => {
  it('baseline: the refusal marks the bubble', () => {
    seed();
    refuse('bad');
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });

  it('a delta replay after a reconnect leaves the marked bubble in place', () => {
    seed();
    refuse('bad');
    replay([], false);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });

  it('a full rebuild whose history does not hold the refused message keeps it, marked, with its whole text', () => {
    seed();
    refuse('bad');
    replay(accepted(), true);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.content).toBe('the refused one');
    expect(rows('bad')[0]!.notSent).toBe('refused');
    // the replayed history is still the authority for everything else
    expect(state().messages.map((m) => m.id).slice(0, 2)).toEqual(['u1', 'r1']);
  });

  it('a full rebuild whose history replays the refused message as an ordinary entry marks it again', () => {
    seed();
    refuse('bad');
    replay([...accepted(), entry('user_input', 'bad', 'the refused one', 3)], true);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });

  it('a delta replay that delivers the refused message as an ordinary entry marks it', () => {
    seed();
    refuse('bad');
    replay([entry('user_input', 'bad', 'the refused one', 3)], false);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });

  it('a page that kept the delivery record but lost the bubble (replayed entry arrives first) marks the new bubble', () => {
    seed();
    refuse('bad');
    useConnectionStore.setState((st) => ({
      sessionStates: { ...st.sessionStates, [SID]: { ...st.sessionStates[SID]!, messages: [] } },
    }) as never);
    replay([...accepted(), entry('user_input', 'bad', 'the refused one', 3)], true);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });

  it('a message that was dispatched normally is not marked by a replay', () => {
    seed();
    send({
      type: 'input_ack', sessionId: SID, clientMessageId: 'bad', status: 'accepted', delivery: 'dispatch_started',
      retrySafe: false, dedupScope: 'process', acceptedAt: 5,
    });
    replay([...accepted(), entry('user_input', 'bad', 'the refused one', 3)], true);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
  });

  it('a retry-safe refusal removed the bubble: a rebuild does not bring it back', () => {
    seed();
    refuse('bad', { retrySafe: true });
    expect(rows('bad')).toHaveLength(0);
    replay(accepted(), true);
    expect(rows('bad')).toHaveLength(0);
  });

  it('after a reload (the bubble comes back from storage marked, the delivery record is gone) a rebuild keeps it marked', () => {
    seed();
    refuse('bad');
    const persisted = state().messages;
    useConnectionStore.setState({
      sessionStates: { [SID]: { ...createEmptySessionState(), messages: persisted } as unknown as SessionState },
    } as never);
    expect(state().inputDeliveries ?? {}).toEqual({});
    replay(accepted(), true);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.content).toBe('the refused one');
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });
});

describe('post-queue refusals reach every live view (#10092)', () => {
  const queued = (id: string) => send({
    type: 'message_queued', sessionId: SID, clientMessageId: id, text: 'the refused one', queueLength: 1,
  });
  const ackQueued = (id: string) => send({
    type: 'input_ack', sessionId: SID, clientMessageId: id, status: 'queued', delivery: 'queued',
    retrySafe: false, dedupScope: 'process',
  });
  const dequeue = (id: string, reason = 'flush', notSentReason?: string) => send({
    type: 'message_dequeued', sessionId: SID, clientMessageId: id, queueLength: 0, reason,
    ...(notSentReason ? { notSentReason } : {}),
  });

  it('peer P sees sender S\'s queued input marked not sent without an ack or replay', () => {
    seed();
    queued('peer');
    send({ type: 'user_input', sessionId: SID, clientId: 'sender-S', messageId: 'peer', text: 'peer text', timestamp: 4 });
    expect(rows('peer')).toHaveLength(1);
    dequeue('peer');
    expect(rows('peer')[0]!.notSent).toBeUndefined();
    dequeue('peer', 'cancelled', 'refused');
    expect(rows('peer')[0]).toMatchObject({ content: 'peer text', notSent: 'refused' });
    expect(state().inputDeliveries?.peer).toBeUndefined();
    expect(state().queuedMessages).toEqual([]);
  });

  it.each([true, false])('sender gets the live mark before a rejection ack (retrySafe=%s), preserving Edit eligibility', (retrySafe) => {
    seed();
    queued('bad'); // Real order: queue broadcast, then queued acknowledgement.
    ackQueued('bad');
    dequeue('bad');
    expect(rows('bad')[0]!.notSent).toBeUndefined();
    dequeue('bad', 'cancelled', 'refused');
    expect(rows('bad')[0]!.notSent).toBe('refused'); // No ack or replay needed.
    refuse('bad', { afterQueued: true, retrySafe, reason: retrySafe ? 'not_admitted' : 'connection_not_authorized' });
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBe('refused');
    expect(canRestoreNotSent(state().inputDeliveries?.bad)).toBe(retrySafe);
    dequeue('bad', 'cancelled', 'refused');
    expect(rows('bad')).toHaveLength(1);
  });

  it('sender reconnected while queued gets the mark from the broadcast when its final ack goes to the dead socket', () => {
    seed();
    queued('bad');
    ackQueued('bad');
    // A new connection retains its transcript but has no delivery record from the old socket.
    useConnectionStore.setState((st) => ({
      sessionStates: { ...st.sessionStates, [SID]: { ...st.sessionStates[SID]!, inputDeliveries: {} } },
    }) as never);
    dequeue('bad');
    expect(rows('bad')[0]!.notSent).toBeUndefined();
    dequeue('bad', 'cancelled', 'refused');
    expect(rows('bad')[0]).toMatchObject({ content: 'the refused one', notSent: 'refused' });
    expect(state().queuedMessages).toEqual([]);
    expect(state().inputDeliveries ?? {}).toEqual({});
    expect(canRestoreNotSent(state().inputDeliveries?.bad)).toBe(false);
  });

  it('routes the not-sent broadcast to its session even when the user is viewing another session', () => {
    seed();
    useConnectionStore.setState({ activeSessionId: 'other' } as never);
    dequeue('bad', 'cancelled', 'refused');
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });
});


describe('refused carry-over ordering and replay authority (#10004)', () => {
  it.each([
    { name: 'middle bubble', before: ['u1', 'bad', 'r1'], history: ['u1', 'r1'], expected: ['u1', 'bad', 'r1'] },
    { name: 'several bubbles on one anchor', before: ['u1', 'bad', 'gone', 'bad2', 'r1'], history: ['u1', 'r1'], expected: ['u1', 'bad', 'bad2', 'r1'] },
    { name: 'no earlier survivor', before: ['gone', 'bad', 'bad2', 'r1'], history: ['new', 'r1'], expected: ['new', 'bad', 'bad2', 'r1'] },
    { name: 'nothing survives', before: ['gone', 'bad', 'bad2'], history: ['new'], expected: ['new', 'bad', 'bad2'] },
    { name: 'empty history', before: ['gone', 'bad'], history: [], expected: ['bad'] },
  ])('a full rebuild orders $name by surviving ids', ({ before, history, expected }) => {
    seed();
    useConnectionStore.setState((st) => ({
      sessionStates: { ...st.sessionStates, [SID]: { ...st.sessionStates[SID]!, messages: before.map((id) => ({
        id, type: id === 'r1' ? 'response' as const : 'user_input' as const, content: id, timestamp: 1,
      })) } },
    }) as never);
    for (const id of before.filter((id) => id.startsWith('bad'))) refuse(id);
    const frames = history.map((id, i) => entry(id === 'r1' ? 'response' : 'user_input', id, id, i + 1));
    replay(frames, true);
    expect(state().messages.map((m) => m.id)).toEqual(expected);
    for (const id of before.filter((id) => id.startsWith('bad'))) expect(rows(id)[0]!.notSent).toBe('refused');
    replay(frames, true);
    expect(state().messages.map((m) => m.id)).toEqual(expected);
  });

  it('keeps client refusal evidence on an unmarked row rejected after it was queued', () => {
    seed();
    send({ type: 'input_ack', sessionId: SID, clientMessageId: 'bad', status: 'queued', delivery: 'queued', retrySafe: false, dedupScope: 'process' });
    refuse('bad', { afterQueued: true, reason: 'connection_not_authorized' });
    replay([...accepted(), entry('user_input', 'bad', 'the refused one', 3)], true);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });

  it.each([true, false])('daemon marks win over a client refusal (fullHistory=%s)', (fullHistory) => {
    for (const notSentReason of ['interrupted', 'refused', 'cancelled', 'start_failed', 'daemon_restarted', 'future_drop_reason']) {
      seed();
      refuse('bad');
      replay([...accepted(), { ...entry('user_input', 'bad', 'the refused one', 3), notSentReason }], fullHistory);
      expect(rows('bad')).toHaveLength(1);
      expect(rows('bad')[0]!.notSent).toBe(notSentReason);
    }
  });
});

import acceptedRetryFrames from '../../../../server/tests/fixtures/retry-attempt-accepted.json';
import refusedRetryFrames from '../../../../server/tests/fixtures/retry-attempt-refused.json';
import restartedRetryFrames from '../../../../server/tests/fixtures/retry-attempt-restarted.json';


describe('retry attempts from server-produced frames (#10152)', () => {
  const start = () => {
    seed();
    useConnectionStore.setState((st) => ({ sessionStates: {
      ...st.sessionStates, [SID]: { ...st.sessionStates[SID]!, messages: [
        { id: 'b1', type: 'user_input', content: 'second', timestamp: 1 },
      ] },
    } }) as never);
  };
  const live = (frames: Frame[]) => frames.forEach(send);
  const mark = () => rows('b1')[0]?.notSent;
  const legacy = (f: Frame): Frame => {
    const { attempt, supersededByAttempt, attempts, ...rest } = f;
    return rest;
  };

  it('a resend after restart and history eviction clears Not sent from the actual server ack', () => {
    start();
    live(restartedRetryFrames.refused);
    expect(mark()).toBe('refused');
    live(restartedRetryFrames.accepted);
    expect(mark()).toBeUndefined();
    expect(rows('b1')).toHaveLength(1);
  });
  it('a peer learns the admitted resend from the live echo without a sender ack', () => {
    start();
    live(acceptedRetryFrames.queued.peer);
    live(acceptedRetryFrames.refused.peer);
    expect(mark()).toBe('refused');
    live(acceptedRetryFrames.resent.peer);
    expect(mark()).toBeUndefined();
    expect(rows('b1')).toHaveLength(1);
  });
  it('a newer queued snapshot supersedes an older refusal without an ack or history', () => {
    start();
    live(refusedRetryFrames.queued.live);
    live(refusedRetryFrames.refused.live);
    send(refusedRetryFrames.resendQueued.snapshot);
    expect(mark()).toBeUndefined();
    live(refusedRetryFrames.refused.live);
    expect(mark()).toBeUndefined();
  });
  it('legacy explicit daemon state wins over an identified positive delivery record', () => {
    start();
    live(acceptedRetryFrames.resent.live);
    replay(acceptedRetryFrames.refused.seqLessHistory.map(legacy), true);
    expect(mark()).toBe('refused');
    live(acceptedRetryFrames.resent.live);
    expect(mark()).toBe('refused');
  });
  for (const full of [true, false]) {
    for (const [name, fixture, expected] of [
      ['accepted', acceptedRetryFrames, undefined], ['refused again', refusedRetryFrames, 'refused'],
    ] as const) {
      it(`${name}: live acks, replay and snapshot agree (full=${full})`, () => {
        start();
        live(fixture.queued.live);
        live(fixture.refused.live);
        expect(mark()).toBe('refused');
        live(fixture.resent.live);
        expect(mark()).toBe(expected);
        replay(fixture.resent.history, full);
        expect(rows('b1')).toHaveLength(1);
        expect(mark()).toBe(expected);
        send(fixture.resent.snapshot);
        expect(mark()).toBe(expected);
      });
      it(`${name}: history alone settles a missed resend ack (full=${full})`, () => {
        start();
        live(fixture.queued.live);
        live(fixture.refused.live);
        replay(fixture.resent.history, full);
        send(fixture.resent.snapshot);
        expect(rows('b1')).toHaveLength(1);
        expect(mark()).toBe(expected);
      });
    }
    it(`a missed rejection ack cannot be replaced by the older queued ack (full=${full})`, () => {
      start();
      live(acceptedRetryFrames.queued.live);
      replay(acceptedRetryFrames.refused.history, full);
      live(acceptedRetryFrames.queued.live.filter((f) => f.type === 'input_ack'));
      expect(mark()).toBe('refused');
    });
    it(`a newer live refusal survives older replay and snapshot (full=${full})`, () => {
      start();
      live(refusedRetryFrames.queued.live);
      live(refusedRetryFrames.refused.live);
      live(refusedRetryFrames.resent.live);
      replay(acceptedRetryFrames.queued.history, full);
      send(acceptedRetryFrames.queued.snapshot);
      expect(mark()).toBe('refused');
    });
    it(`an older refusal and snapshot cannot re-mark an accepted resend (full=${full})`, () => {
      start();
      live(acceptedRetryFrames.queued.live);
      live(acceptedRetryFrames.refused.live);
      live(acceptedRetryFrames.resent.live);
      replay(acceptedRetryFrames.refused.history, full);
      send(acceptedRetryFrames.refused.snapshot);
      live(acceptedRetryFrames.refused.live);
      expect(mark()).toBeUndefined();
    });
    it(`identified seq-less history uses attempts without inferring from row order (full=${full})`, () => {
      start();
      live(acceptedRetryFrames.queued.live);
      live(acceptedRetryFrames.refused.live);
      const old = acceptedRetryFrames.queued.seqLessHistory;
      replay([...old, ...old], full);
      expect(mark()).toBe('refused');
      replay([...acceptedRetryFrames.resent.seqLessHistory].reverse(), full);
      expect(mark()).toBeUndefined();
    });
    it(`seq-less duplicate history keeps a live refusal (full=${full})`, () => {
      start();
      live(acceptedRetryFrames.queued.live);
      live(acceptedRetryFrames.refused.live);
      const old = acceptedRetryFrames.queued.seqLessHistory.map(legacy);
      replay([...old, ...old], full);
      expect(mark()).toBe('refused');
    });
    it(`old-daemon unmarked history and acks retain the refusal (full=${full})`, () => {
      start();
      live(acceptedRetryFrames.queued.live.map(legacy));
      live(acceptedRetryFrames.refused.live.map(legacy));
      live(acceptedRetryFrames.resent.live.map(legacy));
      replay(acceptedRetryFrames.queued.seqLessHistory.map(legacy), full);
      expect(mark()).toBe('refused');
    });
  }
});


describe('exact delivery evidence after reconnect (#10354)', () => {
  const uncertain = (reason = 'turn_start_uncertain') => send({ type: 'input_ack', sessionId: SID, clientMessageId: 'bad', attempt: 1, status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason });
  for (const fullHistory of [false, true]) {
    for (const mark of [{ historySeq: 5 }, { replayed: true }]) {
      it(`reconnect resolves only the matching result (${JSON.stringify(mark)}, full=${fullHistory})`, () => {
        seed();
        uncertain();
        send({ type: 'input_ack', sessionId: SID, clientMessageId: 'newer', status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process' });
        send({ type: 'history_replay_start', sessionId: SID, fullHistory, truncated: false });
        for (const clientMessageId of [undefined, 'peer']) {
          send({ type: 'result', sessionId: SID, messageId: 'reply', clientMessageId, ...mark });
          expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
        }
        send({ type: 'result', sessionId: SID, messageId: 'reply', clientMessageId: 'bad', attempt: 1, ...mark });
        send({ type: 'history_replay_end', sessionId: SID, latestSeq: 5 });
        expect(state().inputDeliveries!.bad.uncertainResolved).toBe(true);
        uncertain();
        send({ type: 'agent_idle', sessionId: SID, replayed: true });
        expect(state().inputDeliveries!.bad.uncertainResolved).toBe(true);
        expect(state().inputDeliveries!.bad.retrySafe).toBe(false);
        expect(state().inputDeliveries!.newer.uncertainResolved).toBeUndefined();
      });
    }
  }
  it('a replayed result cannot resolve a later dispatch of the same id', () => {
    seed();
    send({ type: 'input_ack', sessionId: SID, clientMessageId: 'bad', attempt: 2, status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process' });
    for (const attempt of [1, undefined]) {
      send({ type: 'result', sessionId: SID, clientMessageId: 'bad', attempt, replayed: true });
      expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
    }
    send({ type: 'result', sessionId: SID, clientMessageId: 'bad', attempt: 2, replayed: true });
    expect(state().inputDeliveries!.bad.uncertainResolved).toBe(true);
  });
  it('an older item rendered after a provisional send cannot resolve that send on its next delta', () => {
    seed();
    uncertain('admission_pending');
    send({ type: 'stream_start', sessionId: SID, messageId: 'old-continuation' });
    send({ type: 'stream_delta', sessionId: SID, messageId: 'old-continuation', delta: 'old reply' });
    expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
    uncertain();
    expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
  });
  for (const fullHistory of [false, true]) {
    it(`replayed continuation cannot resolve a queued send (full=${fullHistory})`, () => {
      seed();
      uncertain();
      replay([...accepted(), entry('user_input', 'bad', 'queued input', 3), entry('response', 'old-continuation', 'old reply', 4)], fullHistory);
      expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
      send({ type: 'session_activity', sessionId: SID, isBusy: false });
      expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
      expect(state().inputDeliveries!.bad.retrySafe).toBe(false);
    });
  }
  it('idle snapshots after replay cannot prove a native turn ended', () => {
    seed();
    uncertain();
    replay([entry('response', 'reply', 'reply', 4)], false);
    expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
    const sessions = [{ sessionId: SID, name: 'Test', cwd: '/tmp', type: 'cli', provider: 'codex', hasTerminal: false, model: null, permissionMode: null, isBusy: false, createdAt: 1, conversationId: null }];
    send({ type: 'session_list', sessions, replayed: true });
    expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
    send({ type: 'session_list', sessions });
    expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
    send({ type: 'session_activity', sessionId: SID, isBusy: true });
    send({ type: 'stream_start', sessionId: SID, messageId: 'untracked-native-turn' });
    send({ type: 'agent_idle', sessionId: SID });
    expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
    send({ type: 'result', sessionId: SID, clientMessageId: 'peer', cost: null, duration: 1 });
    expect(state().inputDeliveries!.bad.uncertainResolved).toBeUndefined();
    send({ type: 'result', sessionId: SID, clientMessageId: 'bad', cost: null, duration: 1 });
    expect(state().inputDeliveries!.bad.uncertainResolved).toBe(true);
  });
});
