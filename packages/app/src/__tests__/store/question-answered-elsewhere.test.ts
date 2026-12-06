/**
 * #9582 -- a question answered on ANOTHER client.
 *
 * Two clients watch one session. Another device answers; the server broadcasts
 * `permission_resolved { toolUseId, decision: 'answered', reason: 'answered', answer }`
 * to every viewer. This device never sent anything, so its card was still waiting
 * with live buttons. It must read answered, with the other device's answer.
 */
import { Alert } from 'react-native';
import { _testMessageHandler, setStore } from '../../store/message-handler';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';
import { createEmptySessionState } from '../../store/utils';
import type { ConnectionState } from '../../store/types';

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

const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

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

const card = (over: Record<string, unknown> = {}) => ({
  id: 'q1', type: 'prompt', content: 'Push test?', toolUseId: 'ask-1', timestamp: 1,
  options: [{ label: 'Yes', value: 'Yes' }, { label: 'No', value: 'No' }], ...over,
});

const answeredFrame = (over: Record<string, unknown> = {}) => ({
  type: 'permission_resolved', toolUseId: 'ask-1', decision: 'answered', reason: 'answered',
  resolvedBy: { kind: 'user' }, answer: 'Yes', sessionId: 's1', ...over,
});

describe('a question answered on another client (#9582)', () => {
  let store: ReturnType<typeof createMockStore>;
  const messages = () => (store.getState().sessionStates.s1.messages as any[]);
  const seed = (msgs: any[]) => {
    store = createMockStore({
      activeSessionId: 's1',
      sessions: [{ sessionId: 's1', name: 'S1' } as any],
      sessionStates: { s1: { ...createEmptySessionState(), messages: msgs } },
      sessionNotifications: [],
    });
    setStore(store as any);
    _testMessageHandler.setContext(createMockConnectionContext());
  };

  beforeEach(() => {
    alertSpy.mockClear();
    seed([card(), card({ id: 'q2', toolUseId: 'ask-2', content: 'Other question?' })]);
  });

  it('the waiting card reads answered with the other device\'s answer; other cards are untouched', () => {
    _testMessageHandler.handle(answeredFrame());
    expect(messages()[0].answered).toBe('Yes');
    expect(messages()[0].answerConfirmed).toBe(true);
    expect(messages()[1].answered).toBeUndefined();
  });

  it('a multi-question answer keeps the structured map the summary chip reads', () => {
    _testMessageHandler.handle(answeredFrame({ answers: { 'Push test?': 'Yes', 'Which?': ['A', 'B'] } }));
    expect(messages()[0].answered).toBe('Push test?: Yes | Which?: A, B');
    expect(messages()[0].answeredAnswers).toEqual({ 'Push test?': 'Yes', 'Which?': ['A', 'B'] });
  });

  it('the echo to the answering device changes nothing it shows', () => {
    seed([card({ answered: 'Yes', answeredAt: 5 })]);
    _testMessageHandler.handle(answeredFrame());
    expect(messages()[0].answered).toBe('Yes');
    expect(messages()[0].answeredAt).toBe(5);
  });

  it('a later QUESTION_NOT_DELIVERED for this device\'s losing answer does not retract the answer that landed', () => {
    seed([card({ answered: 'No', answeredAt: 5 })]);
    _testMessageHandler.handle(answeredFrame());
    _testMessageHandler.handle({ type: 'error', requestId: null, code: 'QUESTION_NOT_DELIVERED', message: 'Your answer was not delivered', toolUseId: 'ask-1', sessionId: 's1', fatal: false });
    expect(messages()[0].answered).toBe('Yes');
    expect(alertSpy).not.toHaveBeenCalled();
  });
});
