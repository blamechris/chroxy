/**
 * #9541 -- the mobile Chat feed shows the notes around a taken-over conversation's
 * earlier turns, instead of an empty chat.
 *
 * Rendered through the real ChatView (the shared buildChatViewMessages pipeline +
 * the app's own row branch) and the real store-core frame handler, so removing the
 * pipeline's pass-through for the note rows or ChatView's branch for them turns
 * this red.
 */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, FlatList, Text } from 'react-native';
import { handleMessage } from '@chroxy/store-core';

jest.mock('../../store/connection', () => ({
  useConnectionStore: (selector: (s: { sendInput: () => void; activeSessionId: string | null }) => unknown) =>
    selector({ sendInput: () => {}, activeSessionId: null }),
}));

import { ChatView } from '../ChatView';
import { selectChatMessages } from '../../screens/selectChatMessages';
import { isHiddenInCompactMode } from '@chroxy/store-core';
import type { ChatMessage } from '../../store/types';
import type { ConnectionState } from '../../store/types';
import type { DisplayGroup } from '@chroxy/store-core';
import { _testMessageHandler, resetAllHandlerState, setStore } from '../../store/message-handler';
import { createEmptySessionState } from '../../store/utils';
import { createMockConnectionContext } from '../../test-utils/mock-connection-context';

beforeAll(() => {
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({ remove: () => {} } as never);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const noop = () => {};
const reply = (id: string, content: string): ChatMessage =>
  ({ id, type: 'response', content, timestamp: 1000 }) as ChatMessage;

function renderFeed(messages: ChatMessage[]) {
  const ref = React.createRef<FlatList>();
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <ChatView
        messages={messages}
        scrollViewRef={ref as unknown as React.RefObject<FlatList<unknown> | null>}
        claudeReady
        onSelectOption={noop}
        isCliMode={false}
        selectedIds={new Set<string>()}
        isSelecting={false}
        isSelectingRef={{ current: false } as React.MutableRefObject<boolean>}
        onToggleSelection={noop}
        streamingMessageId={null}
        isPlanPending={false}
        planAllowedPrompts={[]}
        onApprovePlan={noop}
        onFocusInput={noop}
      />,
    );
  });
  return tree;
}


const notes = (tree: renderer.ReactTestRenderer) =>
  tree.root.findAll((n) => n.props?.testID === 'earlier-history-note' && typeof n.type === 'string');
const texts = (tree: renderer.ReactTestRenderer) =>
  tree.root.findAll((n) => n.type === Text).map((n) => n.props.children).flat();

// What the server replays for a takeover, through the real frame handler.
function fromFrame(id: string, frame: Record<string, unknown>): ChatMessage {
  const out = handleMessage({ timestamp: 1, ...frame }, 'sess-active', true, []);
  if (!out.shouldDispatch) throw new Error('frame not dispatched');
  return { ...out.chatMessage, id } as ChatMessage;
}

describe('ChatView earlier-history notes (#9541)', () => {
  it('shows both notes around the earlier turns, in order', () => {
    const lead = fromFrame('n1', { messageType: 'system', subtype: 'earlier_history', content: 'Earlier in this conversation (before it was taken over here).' });
    const trail = fromFrame('n2', { messageType: 'system', subtype: 'earlier_history', content: 'Taken over in Chroxy. New turns follow.' });
    const tree = renderFeed(selectChatMessages([lead, reply('r1', 'EARLIER-ANSWER'), trail], { chatFilterCompact: false, isHiddenInCompactMode }));
    expect(notes(tree)).toHaveLength(2);
    const shown = texts(tree);
    expect(shown.indexOf('Earlier in this conversation (before it was taken over here).')).toBeLessThan(shown.indexOf('EARLIER-ANSWER'));
    expect(shown.indexOf('EARLIER-ANSWER')).toBeLessThan(shown.indexOf('Taken over in Chroxy. New turns follow.'));
    act(() => tree.unmount());
  });

  it('control: an ordinary system row is not in the feed', () => {
    const plain = fromFrame('p1', { messageType: 'system', content: 'Connected' });
    const tree = renderFeed(selectChatMessages([plain, reply('r1', 'hello')], { chatFilterCompact: false, isHiddenInCompactMode }));
    expect(notes(tree)).toHaveLength(0);
    expect(texts(tree)).not.toContain('Connected');
    act(() => tree.unmount());
  });
});
