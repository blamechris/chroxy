jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(() => Promise.resolve(null)), setItemAsync: jest.fn(() => Promise.resolve()), deleteItemAsync: jest.fn(() => Promise.resolve()),
}));
import { beginInputDelivery, isDeliveryUncertain, uncertainDeliveryIds } from '@chroxy/store-core';
import { useConnectionStore } from '../../store/connection';
import { _testMessageHandler } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';

const roster = { type: 'session_list', sessions: [{ sessionId: 's1', name: 's1', provider: 'claude-sdk', cwd: '/tmp', isBusy: false }] };

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  _testMessageHandler.clearContext();
  useConnectionStore.setState({ socket: null, sessionStates: {}, sessions: [], activeSessionId: null } as never);
});

for (const supported of [true, false]) it(`recovers acknowledgements only when advertised: ${supported}`, () => {
  jest.useFakeTimers();
  const ctx = createMockConnectionContext({ isReconnect: true });
  _testMessageHandler.setContext(ctx);
  useConnectionStore.setState({ socket: ctx.socket, activeSessionId: 's1', sessions: roster.sessions,
    sessionStates: { s1: { ...createEmptySessionState(), inputDeliveries: beginInputDelivery({}, 'm1', undefined, 1, 's1') } },
  } as never);
  _testMessageHandler.handle({ type: 'auth_ok', serverMode: 'cli', clientId: 'test', capabilities: supported ? { inputStatusQuery: true } : {} });
  _testMessageHandler.handle(roster);
  _testMessageHandler.handle(roster);
  const queries = (ctx.socket.send as jest.Mock).mock.calls.map(([frame]) => JSON.parse(String(frame))).filter(frame => frame.type === 'input_status_query');
  expect(queries).toEqual(supported ? [{ type: 'input_status_query', sessionId: 's1', requests: [{ clientMessageId: 'm1' }] }] : []);
  if (supported) {
    _testMessageHandler.handle({ type: 'input_ack', sessionId: 's1', clientMessageId: 'm1', status: 'accepted', delivery: 'dispatch_started', retrySafe: false, dedupScope: 'process' });
    expect(useConnectionStore.getState().sessionStates.s1.inputDeliveries.m1.status).toBe('accepted');
  }
});

function recoveryHarness(pending = true) {
  jest.useFakeTimers();
  const socket = { readyState: 1, send: jest.fn(), close: jest.fn() } as unknown as WebSocket;
  const ctx = createMockConnectionContext({ socket, isReconnect: true });
  _testMessageHandler.setContext(ctx);
  const send = (frame: Record<string, unknown>) => _testMessageHandler.handle(frame);
  useConnectionStore.setState({ socket, activeSessionId: 's1', sessions: roster.sessions,
    sessionStates: { s1: { ...createEmptySessionState(),
      inputDeliveries: pending ? beginInputDelivery({}, 'm1', undefined, 1, 's1') : {},
      messages: pending ? [{ id: 'm1', type: 'user_input', content: 'hello', timestamp: 1 }] : [],
    } },
  } as never);
  send({ type: 'auth_ok', serverMode: 'cli', clientId: 'test', capabilities: { inputStatusQuery: true } });
  send(roster);
  return { socket, send };
}

it('does not query a reconnect with no pending delivery records', () => {
  const { socket, send } = recoveryHarness(false);
  send({ type: 'history_replay_start', sessionId: 's1', fullHistory: true, latestSeq: 0 });
  send({ type: 'history_replay_end', sessionId: 's1', latestSeq: 0 });
  const frames = (socket.send as jest.Mock).mock.calls.map(([frame]) => JSON.parse(String(frame)));
  expect(frames.filter(frame => frame.type === 'input_status_query')).toEqual([]);
});

for (const timing of ['before', 'during', 'after']) for (const status of ['accepted', 'rejected', 'uncertain']) {
  it(`keeps recovered ${status} state with ack ${timing} a full history replay`, () => {
    const { send } = recoveryHarness();
    const initial = useConnectionStore.getState().sessionStates.s1!.inputDeliveries.m1;
    expect(initial?.reason).toBe('admission_pending');
    expect(isDeliveryUncertain(initial)).toBe(false);
    const ack = { type: 'input_ack', sessionId: 's1', clientMessageId: 'm1', status,
      delivery: status === 'accepted' ? 'dispatch_started' : status === 'uncertain' ? 'unknown' : 'not_dispatched', retrySafe: false,
      dedupScope: 'process', attempt: 1, reason: status === 'rejected' ? 'budget_paused' : status === 'uncertain' ? 'turn_start_uncertain' : undefined };
    if (timing === 'before') send(ack);
    send({ type: 'history_replay_start', sessionId: 's1', fullHistory: true, latestSeq: 1 });
    send({ type: 'message', sessionId: 's1', messageType: 'user_input', messageId: 'm1', content: 'hello', timestamp: 1, historySeq: 1 });
    if (timing === 'during') send(ack);
    send({ type: 'history_replay_end', sessionId: 's1', latestSeq: 1 });
    if (timing === 'after') send(ack);
    const state = useConnectionStore.getState().sessionStates.s1!;
    expect(state.inputDeliveries.m1!.status).toBe(status);
    expect(isDeliveryUncertain(state.inputDeliveries.m1)).toBe(status === 'uncertain');
    expect(uncertainDeliveryIds(state.inputDeliveries).has('m1')).toBe(status === 'uncertain');
    const rows = state.messages.filter(row => row.type === 'user_input' && row.id === 'm1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.notSent).toBe(status === 'rejected' ? 'refused' : undefined);
  });
}
