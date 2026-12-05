/**
 * #9541 -- an earlier tool call of a taken-over conversation reads as FINISHED.
 *
 * The server seeds each one as a `tool_start` followed at once by a `tool_result`
 * (the shape a live call is recorded in). Driven through the app's real frame
 * handler, then the real ActivityIndicator: a seeded call left without a result
 * would leave an in-flight tool and name it ("Running Bash") the moment the
 * owner's first live turn makes the session busy.
 */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import {
  _testMessageHandler,
  setStore,
  _testResetStore,
  resetReplayFlags,
} from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import { resetReplayReconcile } from '@chroxy/store-core';
import { ActivityIndicator } from '../../components/ActivityIndicator';
import { useConnectionStore } from '../../store/connection';
import { useConnectionLifecycleStore } from '../../store/connection-lifecycle';
import type { ChatMessage, ConnectionState } from '../../store/types';

jest.mock('../../store/persistence', () => ({
  clearPersistedSession: jest.fn(() => Promise.resolve()),
  persistSessionMessages: jest.fn(() => Promise.resolve()),
  persistViewMode: jest.fn(() => Promise.resolve()),
  persistActiveSession: jest.fn(() => Promise.resolve()),
  persistTerminalBuffer: jest.fn(() => Promise.resolve()),
  loadPersistedState: jest.fn(),
  loadSessionMessages: jest.fn(),
  clearPersistedState: jest.fn(),
  _resetForTesting: jest.fn(),
}));

const SID = 's-takeover';
const RESULT = 'The result of this earlier call is not shown here.';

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

const note = (content: string, historySeq: number) =>
  ({ type: 'message', sessionId: SID, messageType: 'system', subtype: 'earlier_history', content, timestamp: 50 + historySeq, historySeq });
const call = (toolUseId: string, tool: string, input: unknown, seq: number) => [
  { type: 'tool_start', sessionId: SID, messageId: toolUseId, toolUseId, tool, input, timestamp: 100 + seq, historySeq: seq },
  { type: 'tool_result', sessionId: SID, toolUseId, result: RESULT, truncated: false, timestamp: 100 + seq, historySeq: seq + 1 },
];

function replaySeed() {
  const store = createMockStore({
    activeSessionId: SID,
    sessions: [{ sessionId: SID, name: 'S1' } as never],
    sessionStates: { [SID]: createEmptySessionState() },
    sessionNotifications: [],
    serverErrors: [],
  } as Partial<ConnectionState>);
  setStore(store as never);
  _testMessageHandler.setContext(createMockConnectionContext());
  const send = (m: Record<string, unknown>) => _testMessageHandler.handle({ ...m });
  const frames = [
    note('Earlier in this conversation (before it was taken over here).', 1),
    { type: 'message', sessionId: SID, messageType: 'user_input', content: 'EARLIER-QUESTION', timestamp: 100, historySeq: 2 },
    ...call('toolu_1', 'Bash', { command: 'echo hi' }, 3),
    ...call('toolu_2', 'Read', { file_path: '/a' }, 5),
    note('Taken over in Chroxy. New turns follow.', 7),
  ];
  send({ type: 'history_replay_start', sessionId: SID, fullHistory: true, truncated: false, latestSeq: 7 });
  for (const f of frames) send(f);
  send({ type: 'history_replay_end', sessionId: SID, latestSeq: 7 });
  return store.getState().sessionStates[SID]!;
}

beforeEach(() => {
  jest.clearAllMocks();
  resetReplayReconcile({ clearCursors: true });
});
afterEach(() => {
  resetReplayFlags();
  _testResetStore();
  _testMessageHandler.setContext(null as never);
});

describe('earlier tool calls on the mobile app (#9541)', () => {
  it('every seeded call carries its result, and none is tracked as running', () => {
    const state = replaySeed();
    const tools = state.messages.filter((m: ChatMessage) => m.type === 'tool_use');
    expect(tools.map((m: ChatMessage) => m.tool)).toEqual(['Bash', 'Read']);
    expect(tools.every((m: ChatMessage) => m.toolResult !== undefined)).toBe(true);
    expect(state.activeTools ?? []).toHaveLength(0);
  });

  it('the indicator names no old call when the session turns busy', () => {
    const seeded = replaySeed();
    useConnectionLifecycleStore.setState({ serverResultTimeoutMs: 30 * 60_000 });
    useConnectionStore.setState({
      activeSessionId: SID,
      sessionStates: {
        [SID]: { ...createEmptySessionState(), isIdle: false, lastClientActivityAt: Date.now() - 3_000, messages: seeded.messages },
      },
    });
    let tree!: renderer.ReactTestRenderer;
    act(() => { tree = renderer.create(<ActivityIndicator />); });
    const shown = tree.root.findAllByType(Text).map((n) => [n.props.children].flat().join('')).join(' ');
    expect(shown).not.toMatch(/Running/);
    act(() => { tree.unmount(); });
    useConnectionStore.setState({ activeSessionId: null, sessionStates: {} });
  });
});
