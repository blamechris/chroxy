import resendAccepted from '../../../server/tests/fixtures/refused-resend-accepted.json'
import resendRefused from '../../../server/tests/fixtures/refused-resend-refusedAgain.json'
/**
 * #9972 -- a message the daemon refused (input_ack rejected / not_dispatched, not retry-safe) reads
 * "Not sent" (#9844). A reconnect's history replay, or a full rebuild of the transcript, must not
 * make it read as delivered again. Real store, real `handleMessage` (the shared store-core
 * dispatch), the daemon's real frame order for a replay.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { useConnectionStore, createEmptySessionState } from './connection'
import { handleMessage, beginTranscriptFetch, resetTranscriptFetchTracking } from './message-handler'
import type { SessionState } from './types'
import { canRestoreNotSent } from '@chroxy/store-core'

const ctx = { url: 'wss://t' } as never

const SID = 's1';
type Frame = Record<string, unknown>;

const send = (f: Frame) => handleMessage({ ...f } as never, ctx);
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
      } as SessionState,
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

afterEach(() => {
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
      sessionStates: { [SID]: { ...createEmptySessionState(), messages: persisted } as SessionState },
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

describe('positive acknowledgement supersedes a client refusal (#10004)', () => {
  const ack = (status = 'accepted', delivery = 'dispatch_started') => send({
    type: 'input_ack', sessionId: SID, clientMessageId: 'bad', status, delivery,
    retrySafe: false, dedupScope: 'process',
  });
  const queuedThenRefused = () => {
    ack('queued', 'queued');
    refuse('bad', { afterQueued: true, retrySafe: true });
    expect(rows('bad')[0]!.notSent).toBe('refused');
    expect(canRestoreNotSent(state().inputDeliveries?.bad)).toBe(true);
  };

  it.each([true, false])('an accepted resend stays unmarked after replay (fullHistory=%s)', (fullHistory) => {
    seed();
    queuedThenRefused();
    // The retry-safe rejection released the id, so this resend can be admitted.
    ack();
    expect(state().inputDeliveries?.bad).toMatchObject({ status: 'accepted', delivery: 'dispatch_started' });
    replay([...accepted(), entry('user_input', 'bad', 'the refused one', 3)], fullHistory);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
    expect(state().inputDeliveries?.bad).toMatchObject({ status: 'accepted', delivery: 'dispatch_started' });
  });

  it.each([
    ['accepted', 'not_dispatched'], ['queued', 'unknown'], ['duplicate', 'unknown'],
    ['rejected', 'dispatch_started'], ['rejected', 'queued'],
  ])('clears the live refusal for positive status or delivery (%s / %s)', (status, delivery) => {
    seed();
    queuedThenRefused();
    ack(status, delivery);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
    expect(state().inputDeliveries?.bad).toMatchObject({ status, delivery, retrySafe: false });
    expect(state().inputDeliveries?.bad?.rejectedAfterQueued).toBeUndefined();
    expect(state().inputDeliveries?.bad?.reason).toBeUndefined();
    expect(canRestoreNotSent(state().inputDeliveries?.bad)).toBe(false);
  });

  it.each([true, false])('a new refusal after a positive ack wins again (fullHistory=%s)', (fullHistory) => {
    seed();
    queuedThenRefused();
    ack();
    expect(rows('bad')[0]!.notSent).toBeUndefined();
    refuse('bad', { afterQueued: true, retrySafe: true });
    replay([...accepted(), entry('user_input', 'bad', 'the refused one', 3)], fullHistory);
    expect(rows('bad')[0]!.notSent).toBe('refused');
    expect(state().inputDeliveries?.bad?.status).toBe('rejected');
    expect(canRestoreNotSent(state().inputDeliveries?.bad)).toBe(true);
  });

  it.each(['interrupted', 'cancelled', 'start_failed', 'daemon_restarted', 'future_drop_reason'])(
    'a later ack preserves explicit daemon state %s', (notSentReason) => {
      seed();
      replay([...accepted(), { ...entry('user_input', 'bad', 'the refused one', 3), notSentReason }], true);
      ack();
      expect(rows('bad')[0]!.notSent).toBe(notSentReason);
    },
  );
});


describe('real daemon history: newest attempt for an id wins (#10004)', () => {
  it.each([true, false])('accepted resend stays unmarked with its retained refusal (fullHistory=%s)', (fullHistory) => {
    seed();
    for (const frame of resendAccepted.acknowledgements) send(frame);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
    replay(resendAccepted.history, fullHistory);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
  });

  it.each([true, false])('daemon history alone clears an older local refusal (fullHistory=%s)', (fullHistory) => {
    seed();
    // The original rejection is the last client evidence; the accepted resend's ack was lost.
    for (const frame of resendAccepted.acknowledgements.slice(0, -1)) send(frame);
    expect(rows('bad')[0]!.notSent).toBe('refused');
    replay(resendAccepted.history, fullHistory);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
    replay(resendAccepted.history, fullHistory);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
  });

  it.each([true, false])('daemon history alone admits the resend without any client ack (fullHistory=%s)', (fullHistory) => {
    seed();
    replay(resendAccepted.history, fullHistory);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBeUndefined();
  });

  it.each([true, false])('a resend refused again stays refused (fullHistory=%s)', (fullHistory) => {
    seed();
    for (const frame of resendRefused.acknowledgements) send(frame);
    replay(resendRefused.history, fullHistory);
    expect(rows('bad')).toHaveLength(1);
    expect(rows('bad')[0]!.notSent).toBe('refused');
  });
});


it.each([
  [resendAccepted, undefined], [resendRefused, 'refused'],
])('the transcript viewer applies newest-row state (%s)', (fixture, expected) => {
  const id = 'conv-resend';
  beginTranscriptFetch(id);
  useConnectionStore.setState({ transcriptViewer: { conversationId: id, status: 'loading', messages: [], error: null } } as never);
  send({ type: 'history_replay_start', sessionId: id });
  for (const frame of fixture.history) send({ ...frame, sessionId: id });
  send({ type: 'history_replay_end', sessionId: id });
  const messages = useConnectionStore.getState().transcriptViewer.messages.filter((m) => m.id === 'bad');
  expect(messages).toHaveLength(1);
  expect(messages[0]!.notSent).toBe(expected);
  resetTranscriptFetchTracking();
});


it('the flat dashboard replay fallback applies newest-row state', () => {
  useConnectionStore.setState({ sessionStates: {}, activeSessionId: SID, messages: [] } as never);
  replay(resendAccepted.history, false);
  const messages = useConnectionStore.getState().messages.filter((m) => m.id === 'bad');
  expect(messages).toHaveLength(1);
  expect(messages[0]!.notSent).toBeUndefined();
});


it.each([true, false])('a new live refusal after a completed resend replay wins over that old history (fullHistory=%s)', (fullHistory) => {
  seed();
  for (const frame of resendAccepted.acknowledgements) send(frame);
  replay(resendAccepted.history, fullHistory);
  refuse('bad', { afterQueued: true, retrySafe: true });
  expect(rows('bad')[0]!.notSent).toBe('refused');
  replay(resendAccepted.history, fullHistory);
  expect(rows('bad')[0]!.notSent).toBe('refused');
});
