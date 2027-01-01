import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, FlatList } from 'react-native';

const mockSendInput = jest.fn();
jest.mock('../../store/connection', () => ({
  useConnectionStore: (selector: (s: { sendInput: (text: string) => void; activeSessionId: string | null }) => unknown) =>
    selector({ sendInput: (text: string) => mockSendInput(text), activeSessionId: null }),
}));

import { ChatView } from '../ChatView';
import { handleMessageQueued, type QueuedSessionMessage } from '@chroxy/store-core';
import type { ChatMessage } from '../../store/types';

beforeAll(() => {
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({ remove: () => {} } as never);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => { jest.useFakeTimers(); mockSendInput.mockClear(); });
afterEach(() => jest.useRealTimers());

const noop = () => {};

function renderFeed(messages: ChatMessage[], restorable: string[], queue?: QueuedSessionMessage[], overrides: Partial<React.ComponentProps<typeof ChatView>> = {}) {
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
        queuedIds={new Set(queue ? queue.map((entry) => entry.clientMessageId!) : ['srv-wake', 'uin-1'])}
        queuedMessages={queue ?? [
          { clientMessageId: 'srv-wake', text: 'internal nudge', queuedAt: 2, status: 'confirmed', origin: 'daemon' },
          { clientMessageId: 'uin-1', text: 'mine', queuedAt: 1, status: 'confirmed', origin: 'user' },
        ]}
        onCancelQueued={onCancelQueued}
        onEditQueued={noop}
        queuedEditableIds={new Set(['uin-1'])}
        {...overrides}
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


it('numbers only rendered queue rows without a not-sent mark', () => {
  const queue = ['missing', 'dropped', 'a', 'b'].map((id) => ({ clientMessageId: id, text: id, queuedAt: 1, status: 'confirmed' as const }));
  const { tree } = renderFeed([
    { id: 'dropped', type: 'user_input', content: 'not sent', timestamp: 1, notSent: 'daemon_restarted' },
    { id: 'a', type: 'user_input', content: 'A', timestamp: 2 },
    { id: 'b', type: 'user_input', content: 'B', timestamp: 3 },
  ], [], queue);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-a' })[0]!.props.children).toEqual(['#', 1]);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-b' })[0]!.props.children).toEqual(['#', 2]);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-dropped' })).toHaveLength(0);
});

it('numbers daemon A then user B after the live enqueue race', () => {
  let queue: QueuedSessionMessage[] = [{ clientMessageId: 'b', text: 'B', queuedAt: 1, status: 'pending' }];
  for (const [clientMessageId, text, queueLength] of [['srv-a', 'A', 1], ['b', 'B', 2]] as const) {
    queue = handleMessageQueued({ clientMessageId, text, queueLength }, 's')!.applyTo(queue).queuedMessages;
  }
  const { tree } = renderFeed([{ id: 'b', type: 'user_input', content: 'B', timestamp: 1 }], [], queue);
  const bubbles = tree.root.findAllByType(require('../chat/MessageBubble').MessageBubble);
  expect(bubbles.map((bubble) => bubble.props.message.id)).toEqual(['srv-a', 'b']);
  expect(bubbles.map((bubble) => bubble.props.queuePosition)).toEqual([1, 2]);
});

it('counts activity-group entries as well as single rows when numbering the confirmed queue', () => {
  let queue: QueuedSessionMessage[] = [];
  for (const id of ['tool', 'b']) queue = handleMessageQueued({ clientMessageId: id, text: id }, 's')!.applyTo(queue).queuedMessages;
  const { tree } = renderFeed([
    { id: 'tool', type: 'tool_use', tool: 'Read', content: '', timestamp: 1 },
    { id: 'b', type: 'user_input', content: 'b', timestamp: 2 },
  ], [], queue);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-b' })[0]?.props.children).toEqual(['#', 2]);
});

it('falls back to transcript order only when no authoritative queue is supplied', () => {
  const { tree } = renderFeed([
    { id: 'a', type: 'user_input', content: 'a', timestamp: 1 },
    { id: 'b', type: 'user_input', content: 'b', timestamp: 2 },
  ], [], [], { queuedMessages: undefined, queuedIds: new Set(['b', 'a']) });
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-a' })[0]?.props.children).toEqual(['#', 1]);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-b' })[0]?.props.children).toEqual(['#', 2]);
});

it('keeps a lone visible authoritative entry unnumbered despite a larger queuedIds set', () => {
  const { tree } = renderFeed([
    { id: 'a', type: 'user_input', content: 'a', timestamp: 1 },
    { id: 'b', type: 'user_input', content: 'b', timestamp: 2 },
  ], [], [{ clientMessageId: 'b', text: 'b', queuedAt: 2, status: 'confirmed' }], { queuedIds: new Set(['a', 'b']) });
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-a' })).toHaveLength(0);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-position-b' })).toHaveLength(0);
});

it('withholds Edit from a queued message not known to be text-only, such as a peer or replayed one, and keeps Cancel (Refs #6907)', () => {
  const { tree, onCancelQueued } = renderFeed([
    { id: 'peer-1', type: 'user_input', content: 'sent elsewhere', timestamp: 1 },
  ] as ChatMessage[], [], [{ clientMessageId: 'peer-1', text: 'sent elsewhere', queuedAt: 1, status: 'confirmed', origin: 'user' }], { queuedEditableIds: new Set() });
  expect(tree.root.findAllByProps({ testID: 'msg-queued-edit-peer-1' })).toHaveLength(0);
  expect(tree.root.findAllByProps({ testID: 'msg-queued-edit-unavailable-peer-1' }).length).toBeGreaterThan(0);
  act(() => tree.root.findAllByProps({ testID: 'msg-queued-cancel-peer-1' })[0]!.props.onPress());
  expect(onCancelQueued).toHaveBeenCalledWith('peer-1');
});
