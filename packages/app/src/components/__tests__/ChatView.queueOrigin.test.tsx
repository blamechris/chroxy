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

function renderFeed(messages: ChatMessage[], restorable: string[]) {
  const ref = React.createRef<FlatList>();
  const onCancelQueued = jest.fn();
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
        onRestoreNotSent={noop}
        restorableNotSentIds={new Set(restorable)}
        queuedIds={new Set(['srv-wake', 'uin-1'])}
        queuedMessages={[
          { clientMessageId: 'srv-wake', text: 'internal nudge', queuedAt: 2, status: 'confirmed', origin: 'daemon' },
          { clientMessageId: 'uin-1', text: 'mine', queuedAt: 1, status: 'confirmed', origin: 'user' },
        ]}
        onCancelQueued={onCancelQueued}
        onEditQueued={noop}
      />,
    );
  });
  return { tree, onCancelQueued };
}


it('renders daemon wakes as system items with Cancel only and user sends with both controls (#10147)', () => {
  const { tree, onCancelQueued: onCancel } = renderFeed([
    { id: 'uin-1', type: 'user_input', content: 'mine', timestamp: 1 },
    { id: 'srv-wake', type: 'user_input', content: 'old nudge', timestamp: 2 },
  ] as ChatMessage[], []);
  expect(tree.root.findAll((node) => node.props.children === 'Daemon wake').length).toBeGreaterThan(0);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-edit-srv-wake' })).toHaveLength(0);
  const cancel = tree.root.findAllByProps({ testID: 'msg-queued-cancel-srv-wake' })[0]!;
  act(() => cancel.props.onPress());
  expect(onCancel).toHaveBeenCalledWith('srv-wake');
  expect(tree.root.findAllByProps({ testID: 'msg-queued-edit-uin-1' }).length).toBeGreaterThan(0);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-cancel-uin-1' }).length).toBeGreaterThan(0);
  const bubbles = tree.root.findAllByType(require('../chat/MessageBubble').MessageBubble);
  expect(bubbles.find((bubble) => bubble.props.message.id === 'srv-wake')!.props.message.type).toBe('system');
});

it('numbers and renders a mixed queue in authoritative order, including front requeue', () => {
  const { tree } = renderFeed([{ id: 'uin-1', type: 'user_input', content: 'mine', timestamp: 1 }], []);
  const bubbles = () => tree.root.findAllByType(require('../chat/MessageBubble').MessageBubble).filter((bubble) => ['srv-wake', 'uin-1'].includes(bubble.props.message.id));
  expect(bubbles().map((bubble) => bubble.props.message.id)).toEqual(['srv-wake', 'uin-1']);
  expect(bubbles().map((bubble) => bubble.props.queuePosition)).toEqual([1, 2]);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-srv-wake' })[0]!.props.children).toEqual(['#', 1]);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-cancel-srv-wake' })[0]!.props.accessibilityLabel).toBe('Cancel daemon wake');
  const viewProps = tree.root.findByType(ChatView).props as React.ComponentProps<typeof ChatView>;
  act(() => { tree.update(<ChatView {...viewProps} queuedMessages={[...viewProps.queuedMessages!].reverse()} />); });
  expect(bubbles().map((bubble) => bubble.props.message.id)).toEqual(['uin-1', 'srv-wake']);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-srv-wake' })[0]!.props.children).toEqual(['#', 2]);
  expect(bubbles().map((bubble) => bubble.props.queuePosition)).toEqual([1, 2]);
});
