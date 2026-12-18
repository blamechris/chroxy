/**
 * #8461 -- the session card previews the reply, not the "Reply cut off" chip that
 * follows it. Rendered through the real SessionOverview (store mocked), so a card
 * that stops using `lastPreviewMessage` turns this red.
 */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';

type StoreState = Record<string, unknown>;
let mockState: StoreState = {};
jest.mock('../../store/connection', () => ({
  useConnectionStore: (selector: (s: StoreState) => unknown) => selector(mockState),
}));

import { SessionOverview } from '../SessionOverview';
import type { ChatMessage } from '../../store/types';

const msg = (over: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'type'>): ChatMessage =>
  ({ content: '', timestamp: 1, ...over }) as ChatMessage;

function renderOverview(messages: ChatMessage[]): string[] {
  mockState = {
    sessions: [{ sessionId: 's1', name: 'Work', isBusy: false, createdAt: 1, model: null }],
    activeSessionId: 's1',
    sessionStates: { s1: { messages, health: 'healthy', isIdle: true, activeAgents: [], isPlanPending: false } },
    sessionNotifications: [],
    switchSession: () => {},
    destroySession: () => {},
    renameSession: () => {},
    totalCost: null,
    costBudget: null,
  };
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(<SessionOverview onClose={() => {}} />);
  });
  const texts = tree.root.findAllByType(Text).map((t) => [t.props.children].flat().join(''));
  act(() => tree.unmount());
  return texts;
}

describe('SessionOverview card preview and turn-outcome chips (#8461)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const reply = msg({ id: 'r1', type: 'response', content: 'half an answer' });
  const chip = msg({ id: 'o1', type: 'system', content: 'Reply cut off', turnOutcome: 'truncated' } as Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'type'>);

  it('previews the reply when the last message is a chip', () => {
    const texts = renderOverview([reply, chip]);
    expect(texts.some((t) => t.includes('half an answer'))).toBe(true);
    expect(texts.some((t) => t.includes('Reply cut off'))).toBe(false);
  });

  it('control: previews an ordinary last message as before', () => {
    const texts = renderOverview([reply]);
    expect(texts.some((t) => t.includes('half an answer'))).toBe(true);
  });

  it('previews the last earlier turn, not the "Taken over" note that follows it (#9541)', () => {
    const lead = msg({ id: 'n1', type: 'system', content: 'Earlier in this conversation (before it was taken over here).', earlierHistory: true } as Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'type'>);
    const trail = msg({ id: 'n2', type: 'system', content: 'Taken over in Chroxy. New turns follow.', earlierHistory: true } as Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'type'>);
    const texts = renderOverview([lead, reply, trail]);
    expect(texts.some((t) => t.includes('half an answer'))).toBe(true);
    expect(texts.some((t) => t.includes('Taken over in Chroxy'))).toBe(false);
  });
});

describe('SessionOverview card preview of a discarded follow-up (#9795)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('says the last user message was not sent; an ordinary one reads as before', () => {
    const discarded = msg({ id: 'q1', type: 'user_input', content: 'the follow-up', notSent: 'interrupted' } as Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'type'>);
    const texts = renderOverview([discarded]);
    expect(texts.some((t) => t.includes('You (not sent): the follow-up'))).toBe(true);
    const plain = renderOverview([msg({ id: 'u1', type: 'user_input', content: 'the question' })]);
    expect(plain.some((t) => t.includes('You: the question'))).toBe(true);
    expect(plain.some((t) => t.includes('not sent'))).toBe(false);
  });
});
