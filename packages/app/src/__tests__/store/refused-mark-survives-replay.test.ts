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
