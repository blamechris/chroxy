/**
 * #9795 -- the stall chip's Retry resends the last message that was SENT. A follow-up a
 * Stop discarded (marked `notSent`) was never sent, so it is never what Retry resends.
 */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, FlatList } from 'react-native';

const mockSendInput = jest.fn();
jest.mock('../../store/connection', () => ({
  useConnectionStore: (selector: (s: { sendInput: (text: string) => void; activeSessionId: string | null }) => unknown) =>
    selector({ sendInput: (text: string) => mockSendInput(text), activeSessionId: null }),
}));

import { ChatView } from '../ChatView';
import type { ChatMessage } from '../../store/types';

beforeAll(() => {
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({ remove: () => {} } as never);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => { jest.useFakeTimers(); mockSendInput.mockClear(); });
afterEach(() => jest.useRealTimers());

const noop = () => {};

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

describe('ChatView stall Retry (#9795)', () => {
  it('resends the last SENT message, not a discarded follow-up that came after it', () => {
    const messages = [
      { id: 'u-sent', type: 'user_input', content: 'the sent message', timestamp: 1 },
      { id: 'u-held', type: 'user_input', content: 'the discarded follow-up', timestamp: 2, notSent: 'interrupted' },
      { id: 'e1', type: 'error', code: 'stream_stall', content: 'No response', timestamp: 3 },
    ] as ChatMessage[];
    const tree = renderFeed(messages);
    const retry = tree.root.findAll((n) => n.props?.testID === 'stream-stall-chip-retry' && typeof n.props.onPress === 'function');
    expect(retry.length).toBeGreaterThan(0);
    act(() => { retry[0]!.props.onPress(); });
    expect(mockSendInput).toHaveBeenCalledTimes(1);
    expect(mockSendInput).toHaveBeenCalledWith('the sent message');
    act(() => tree.unmount());
  });
});
