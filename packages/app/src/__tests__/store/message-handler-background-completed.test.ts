/**
 * #10054 -- a background session that finishes a turn raises exactly one
 * "Task completed" notification.
 *
 * The wire ends a turn with stream_end, then session_activity(isBusy: false)
 * (ws-forwarding broadcasts it before the normalised result), then result,
 * then agent_idle. So neither `streamingMessageId` (cleared by stream_end) nor
 * `isIdle` (set by that session_activity) can say "in a turn" at the result.
 * The handler marks a session on any turn activity (stream, tool, message,
 * prompt or busy frame, or a busy session_list entry) and the next LIVE
 * result consumes the mark; a historical result (replayed: true or
 * historySeq) neither notifies nor consumes it.
 */
import {
  _testMessageHandler,
  setStore,
  _testResetStore,
  resetReplayFlags,
  resetAllHandlerState,
} from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { ConnectionState } from '../../store/types';
import { useNotificationStore } from '../../store/notifications';

jest.mock('../../utils/haptics', () => ({
  hapticSuccess: jest.fn(),
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticWarning: jest.fn(),
  hapticError: jest.fn(),
}));

jest.mock('../../store/persistence', () => ({
  clearPersistedSession: jest.fn(() => Promise.resolve()),
  persistSessionMessages: jest.fn(),
  persistViewMode: jest.fn(),
  persistActiveSession: jest.fn(),
  persistTerminalBuffer: jest.fn(),
  loadPersistedState: jest.fn(),
  loadSessionMessages: jest.fn(),
  clearPersistedState: jest.fn(),
  _resetForTesting: jest.fn(),
}));

const ACTIVE = 'sess-active';
const BG = 'sess-bg';

function createMockStore(initialState: Partial<ConnectionState>) {
  let state = initialState as ConnectionState;
  return {
    getState: () => state,
    setState: (updater: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) => {
      state = { ...state, ...(typeof updater === 'function' ? updater(state) : updater) };
    },
    subscribe: () => () => {},
    destroy: () => {},
  };
}

function boot() {
  const store = createMockStore({
    activeSessionId: ACTIVE,
    sessions: [
      { sessionId: ACTIVE, name: 'Active' } as any,
      { sessionId: BG, name: 'Background' } as any,
    ],
    sessionStates: {
      [ACTIVE]: createEmptySessionState(),
      [BG]: createEmptySessionState(),
    },
    sessionNotifications: [],
    serverErrors: [],
  } as Partial<ConnectionState>);
  setStore(store as any);
  _testMessageHandler.setContext(createMockConnectionContext());
  const send = (m: Record<string, unknown>) => _testMessageHandler.handle({ ...m });
  const completed = () =>
    store.getState().sessionNotifications.filter((n) => n.eventType === 'completed');
  // The store keeps one notification per (session, kind), so count dispatches
  // to the notification history too: that is what exactly-once is about.
  const addSpy = jest.spyOn(useNotificationStore.getState(), 'addSessionNotification');
  const messages = () => addSpy.mock.calls.filter(([n]) => n.eventType === 'completed').map(([n]) => n.message);
  const dispatched = () => addSpy.mock.calls.filter(([n]) => n.eventType === 'completed').length;
  return { send, completed, dispatched, messages };
}

type Send = (m: Record<string, unknown>) => void;

/** A streamed turn, in the wire order at turn start (ws-forwarding + event-normalizer). */
function turn(send: Send, sessionId: string, id = 'm1') {
  send({ type: 'session_activity', sessionId, isBusy: true, lastCost: null });
  send({ type: 'stream_start', sessionId, messageId: id });
  send({ type: 'agent_busy', sessionId });
  send({ type: 'stream_delta', sessionId, messageId: id, delta: 'hi' });
  send({ type: 'stream_end', sessionId, messageId: id });
}
/** The wire order at turn end: session_activity(false) BEFORE the result, agent_idle after. */
function end(send: Send, sessionId: string, extra = {}) {
  send({ type: 'session_activity', sessionId, isBusy: false, lastCost: 0.01 });
  send({ type: 'result', sessionId, cost: 0.01, duration: 10, usage: null, ...extra });
  send({ type: 'agent_idle', sessionId });
}
function replay(send: Send, sessionId: string, frames: () => void) {
  send({ type: 'history_replay_start', sessionId, fullHistory: true, truncated: false, latestSeq: 3 });
  frames();
  send({ type: 'history_replay_end', sessionId, latestSeq: 3 });
}

beforeEach(() => {
  jest.clearAllMocks();
});
afterEach(() => {
  jest.restoreAllMocks();
  resetReplayFlags();
  // The live-turn marks live on the module-level handler context; a fresh one
  // per test keeps one test's marks from satisfying the next.
  resetAllHandlerState();
  _testResetStore();
});

describe('background session completion notification (#10054)', () => {
  it('raises exactly one "Task completed" for a streamed background turn', () => {
    const { send, completed, dispatched } = boot();
    turn(send, BG);
    end(send, BG);
    expect(completed()).toHaveLength(1);
    expect(completed()[0]).toMatchObject({ sessionId: BG, message: 'Task completed' });
    expect(dispatched()).toBe(1);
  });

  it('raises one for a tool-only turn with no response stream', () => {
    const { send, dispatched } = boot();
    send({ type: 'tool_start', sessionId: BG, messageId: 't1', toolUseId: 'tu1', tool: 'Bash', input: {} });
    send({ type: 'tool_result', sessionId: BG, toolUseId: 'tu1', result: 'ok' });
    end(send, BG);
    expect(dispatched()).toBe(1);
  });

  it('raises one for a non-streamed reply', () => {
    const { send, dispatched } = boot();
    send({ type: 'message', sessionId: BG, messageType: 'response', content: 'done', messageId: 'r1' });
    end(send, BG);
    expect(dispatched()).toBe(1);
  });

  it('raises one for a turn joined mid-way (its stream_start came before this connection)', () => {
    const { send, dispatched } = boot();
    send({ type: 'stream_delta', sessionId: BG, messageId: 'm1', delta: 'rest of the reply' });
    send({ type: 'stream_end', sessionId: BG, messageId: 'm1' });
    end(send, BG);
    expect(dispatched()).toBe(1);
  });

  it('a historical result replayed mid-turn does not take the live turn\'s notification', () => {
    const { send, dispatched } = boot();
    send({ type: 'stream_start', sessionId: BG, messageId: 'm2' });
    replay(send, BG, () => {
      send({ type: 'stream_start', sessionId: BG, messageId: 'm1' });
      send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null, replayed: true, historySeq: 2 });
    });
    expect(dispatched()).toBe(0);
    // Straight to the live result: nothing after the replay re-marks the turn.
    send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null });
    expect(dispatched()).toBe(1);
  });

  it('a live result that lands inside a replay of its own session still notifies', () => {
    const { send, dispatched } = boot();
    send({ type: 'stream_start', sessionId: BG, messageId: 'm2' });
    replay(send, BG, () => {
      send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null });
    });
    expect(dispatched()).toBe(1);
  });

  it('a historical result from a daemon without the replayed flag is told by historySeq', () => {
    const { send, dispatched } = boot();
    send({ type: 'stream_start', sessionId: BG, messageId: 'm2' });
    replay(send, BG, () => {
      send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null, historySeq: 2 });
    });
    expect(dispatched()).toBe(0);
  });

  it('raises one for a tool-only turn that starts and ends inside a replay of its session', () => {
    const { send, dispatched } = boot();
    send({ type: 'session_list', sessions: [
      { sessionId: ACTIVE, name: 'Active', isBusy: false },
      { sessionId: BG, name: 'Background', isBusy: false },
    ] });
    replay(send, BG, () => {
      send({ type: 'tool_start', sessionId: BG, messageId: 't9', toolUseId: 'tu9', tool: 'Bash', input: {} });
      send({ type: 'tool_result', sessionId: BG, toolUseId: 'tu9', result: 'ok' });
      send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null });
    });
    expect(dispatched()).toBe(1);
  });

  it('raises one for a turn the phone joined with only the session list saying it was busy', () => {
    const { send, dispatched } = boot();
    send({ type: 'session_list', sessions: [
      { sessionId: ACTIVE, name: 'Active', isBusy: false },
      { sessionId: BG, name: 'Background', isBusy: true },
    ] });
    replay(send, BG, () => {
      send({ type: 'tool_start', sessionId: BG, messageId: 't1', toolUseId: 'tu1', tool: 'Bash', input: {} });
    });
    send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null });
    expect(dispatched()).toBe(1);
  });

  it('raises none for the active session', () => {
    const { send, dispatched } = boot();
    turn(send, ACTIVE);
    end(send, ACTIVE);
    expect(dispatched()).toBe(0);
  });

  it('raises none for a replayed turn', () => {
    const { send, dispatched } = boot();
    replay(send, BG, () => {
      turn(send, BG);
      send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null, replayed: true });
      send({ type: 'agent_idle', sessionId: BG });
    });
    expect(dispatched()).toBe(0);
  });

  it('raises none for a result with no live activity before it', () => {
    const { send, dispatched } = boot();
    end(send, BG);
    expect(dispatched()).toBe(0);
  });

  it('raises none for a background turn stopped before any reply', () => {
    const { send, dispatched } = boot();
    send({ type: 'session_activity', sessionId: BG, isBusy: true, lastCost: null });
    end(send, BG, { turnOutcome: 'stopped_before_output' });
    expect(dispatched()).toBe(0);
  });

  it('raises one for a stalled SDK turn whose racing provider result arrives after the synthetic one', () => {
    const { send, dispatched } = boot();
    turn(send, BG);
    // _handleStreamStall: stream_end (already sent by turn()), synthetic result, error.
    end(send, BG);
    send({ type: 'error', sessionId: BG, code: 'stream_stall', message: 'Stream stalled' });
    // The provider's own result loses the race to the interrupt: stream_end, result.
    send({ type: 'stream_end', sessionId: BG, messageId: 'm1' });
    end(send, BG);
    expect(dispatched()).toBe(1);
  });

  it('raises one when a replay chunk lands between the stalled turn\'s two results', () => {
    const { send, dispatched } = boot();
    // Reconnect while BG is busy: the session list marks it, then its replay starts.
    send({ type: 'session_list', sessions: [
      { sessionId: ACTIVE, name: 'Active', isBusy: false },
      { sessionId: BG, name: 'Background', isBusy: true },
    ] });
    send({ type: 'history_replay_start', sessionId: BG, fullHistory: true, truncated: false, latestSeq: 3 });
    // Between chunks, _handleStreamStall's synthetic live result consumes the mark.
    end(send, BG);
    send({ type: 'error', sessionId: BG, code: 'stream_stall', message: 'Stream stalled' });
    // The replay resumes with historical activity, stamped with historySeq.
    send({ type: 'tool_start', sessionId: BG, messageId: 't1', toolUseId: 'tu1', tool: 'Bash', input: {}, historySeq: 1 });
    send({ type: 'message', sessionId: BG, messageType: 'response', content: 'old', messageId: 'r0', historySeq: 2 });
    send({ type: 'history_replay_end', sessionId: BG, latestSeq: 3 });
    // The racing provider's own result for the same turn.
    send({ type: 'stream_end', sessionId: BG, messageId: 'm1' });
    end(send, BG);
    expect(dispatched()).toBe(1);
  });

  it('raises one per turn: a second result after the turn ended raises none', () => {
    const { send, dispatched } = boot();
    turn(send, BG);
    end(send, BG);
    end(send, BG);
    expect(dispatched()).toBe(1);
  });
});

describe('background completion notification wording follows the outcome (#10061)', () => {
  it.each([
    ['completed', 'Task completed'],
    ['stopped', 'Task stopped'],
    ['interrupted', 'Task interrupted'],
    ['refused', 'Request refused'],
    ['truncated', 'Response cut off'],
  ])('turnOutcome %s says "%s", once', (turnOutcome, text) => {
    const { send, dispatched, messages } = boot();
    turn(send, BG);
    end(send, BG, { turnOutcome });
    expect(messages()).toEqual([text]);
    expect(dispatched()).toBe(1);
  });

  it('the SDK stall\'s synthetic result (interrupted: true, no turnOutcome) says "Task interrupted"', () => {
    const { send, dispatched, messages } = boot();
    turn(send, BG);
    end(send, BG, { interrupted: true });
    send({ type: 'error', sessionId: BG, code: 'stream_stall', message: 'Stream stalled' });
    expect(messages()).toEqual(['Task interrupted']);
    expect(dispatched()).toBe(1);
  });

  it('a requested Stop as the server sends it (endedByStop, interrupted, no outcome) says "Task stopped"', () => {
    const { send, dispatched, messages } = boot();
    turn(send, BG);
    end(send, BG, { interrupted: true, endedByStop: true });
    expect(messages()).toEqual(['Task stopped']);
    expect(dispatched()).toBe(1);
  });

  it('an explicit outcome wins over the interrupted flag', () => {
    const { send, messages } = boot();
    turn(send, BG);
    end(send, BG, { turnOutcome: 'refused', interrupted: true });
    expect(messages()).toEqual(['Request refused']);
  });

  it('an unknown future outcome falls back to "Task completed"', () => {
    const { send, messages } = boot();
    turn(send, BG);
    end(send, BG, { turnOutcome: 'paused_for_review' });
    expect(messages()).toEqual(['Task completed']);
  });

  it('stopped_before_output still raises nothing, even with the interrupted flag', () => {
    const { send, dispatched } = boot();
    turn(send, BG);
    end(send, BG, { turnOutcome: 'stopped_before_output', interrupted: true });
    expect(dispatched()).toBe(0);
  });

  it('a replayed result of any outcome neither notifies nor consumes the live turn\'s mark', () => {
    const { send, dispatched, messages } = boot();
    send({ type: 'stream_start', sessionId: BG, messageId: 'm2' });
    replay(send, BG, () => {
      send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null, replayed: true, turnOutcome: 'refused' });
    });
    expect(dispatched()).toBe(0);
    send({ type: 'result', sessionId: BG, cost: 0.01, duration: 10, usage: null, turnOutcome: 'truncated' });
    expect(messages()).toEqual(['Response cut off']);
  });
});

describe('a Stop that ends a turn with only session_stopped raises one notice (#10076)', () => {
  const stopped = (sessionId: string, extra = {}) => ({ type: 'session_stopped', sessionId, endedByStop: true, ...extra });

  it('a background turn with output, then only session_stopped: exactly one "Task stopped"', () => {
    const { send, dispatched, messages } = boot();
    turn(send, BG);
    send(stopped(BG));
    expect(messages()).toEqual(['Task stopped']);
    expect(dispatched()).toBe(1);
  });

  it('an aborted result (endedByStop) then the quiet session_stopped: exactly one', () => {
    const { send, dispatched, messages } = boot();
    turn(send, BG);
    end(send, BG, { interrupted: true, endedByStop: true });
    send(stopped(BG));
    expect(messages()).toEqual(['Task stopped']);
    expect(dispatched()).toBe(1);
  });

  it('session_stopped first, then the result: exactly one', () => {
    const { send, dispatched, messages } = boot();
    turn(send, BG);
    send(stopped(BG));
    end(send, BG, { interrupted: true, endedByStop: true });
    expect(messages()).toEqual(['Task stopped']);
    expect(dispatched()).toBe(1);
  });

  it('stopped_before_output then session_stopped: none', () => {
    const { send, dispatched } = boot();
    turn(send, BG);
    end(send, BG, { turnOutcome: 'stopped_before_output' });
    send(stopped(BG));
    expect(dispatched()).toBe(0);
  });

  it('a replayed session_stopped raises none and does not consume the live turn\'s mark', () => {
    const { send, dispatched, messages } = boot();
    send({ type: 'stream_start', sessionId: BG, messageId: 'm2' });
    replay(send, BG, () => {
      send(stopped(BG, { replayed: true }));
      send(stopped(BG, { historySeq: 2 }));
    });
    expect(dispatched()).toBe(0);
    end(send, BG);
    expect(messages()).toEqual(['Task completed']);
  });

  it('the active session\'s session_stopped raises none', () => {
    const { send, dispatched } = boot();
    turn(send, ACTIVE);
    send(stopped(ACTIVE));
    expect(dispatched()).toBe(0);
  });

  it('session_stopped with no live turn raises none', () => {
    const { send, dispatched } = boot();
    send(stopped(BG));
    expect(dispatched()).toBe(0);
  });

  it('a session_stopped with no sessionId raises none', () => {
    const { send, dispatched } = boot();
    turn(send, BG);
    send({ type: 'session_stopped' });
    expect(dispatched()).toBe(0);
  });

  it('a second session_stopped for the same Stop raises none', () => {
    const { send, dispatched } = boot();
    turn(send, BG);
    send(stopped(BG));
    send(stopped(BG));
    expect(dispatched()).toBe(1);
  });

  it('a session_stopped without endedByStop (scheduler / watchdog interrupt) says "Task interrupted", once', () => {
    const { send, dispatched, messages } = boot();
    turn(send, BG);
    send({ type: 'session_stopped', sessionId: BG });
    send({ type: 'session_stopped', sessionId: BG });
    expect(messages()).toEqual(['Task interrupted']);
    expect(dispatched()).toBe(1);
  });

  it('a session_stopped with endedByStop says "Task stopped"', () => {
    const { send, messages } = boot();
    turn(send, BG);
    send(stopped(BG));
    expect(messages()).toEqual(['Task stopped']);
  });
});
