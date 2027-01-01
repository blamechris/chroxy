/**
 * #10088 -- Edit on a "Not sent" bubble is offered only for this client's own queued send that
 * the daemon turned away retry-safe (its id is in `restorableNotSentIds`), not for every mark.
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
import { applyInputAcknowledgement, uncertainDeliveryIds } from '@chroxy/store-core';
import type { ChatMessage } from '../../store/types';

beforeAll(() => {
  jest.spyOn(AccessibilityInfo, 'addEventListener').mockReturnValue({ remove: () => {} } as never);
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => { jest.useFakeTimers(); mockSendInput.mockClear(); });
afterEach(() => jest.useRealTimers());

const noop = () => {};

function renderFeed(messages: ChatMessage[], restorable: string[], uncertain?: ReadonlySet<string>) {
  const ref = React.createRef<FlatList>();
  const onRestoreNotSent = jest.fn();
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
        onRestoreNotSent={onRestoreNotSent}
        restorableNotSentIds={new Set(restorable)}
        uncertainDeliveryIds={uncertain}
      />,
    );
  });
  return { tree, onRestoreNotSent };
}

describe('ChatView Edit on a not-sent bubble (#10088)', () => {
  const messages = [
    { id: 'u-queued-rejected', type: 'user_input', content: 'turned away after queueing', timestamp: 1, notSent: 'refused' },
    { id: 'u-stop', type: 'user_input', content: 'discarded by a Stop', timestamp: 2, notSent: 'interrupted' },
    { id: 'u-peer', type: 'user_input', content: 'no local record', timestamp: 3, notSent: 'refused' },
  ] as unknown as ChatMessage[];

  it('offers Edit only on the bubble whose id is restorable, and hands its text back', () => {
    const { tree, onRestoreNotSent } = renderFeed(messages, ['u-queued-rejected']);
    expect(tree.root.findAllByProps({ testID: 'msg-not-sent-restore-u-queued-rejected' }).length).toBeGreaterThanOrEqual(1);
    expect(tree.root.findAllByProps({ testID: 'msg-not-sent-restore-u-stop' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'msg-not-sent-restore-u-peer' })).toHaveLength(0);
    act(() => { tree.root.findAllByProps({ testID: 'msg-not-sent-restore-u-queued-rejected' })[0]!.props.onPress(); });
    expect(onRestoreNotSent).toHaveBeenCalledWith('u-queued-rejected', 'turned away after queueing');
  });
});


describe('ChatView uncertain delivery (#10324)', () => {
  for (const reason of ['turn_start_uncertain', 'connection_lost', 'admission_pending', 'stopped_before_ack', undefined]) {
    it(`uses the shared notice predicate for ${reason}`, () => {
      const records = applyInputAcknowledgement({}, {
        type: 'input_ack', sessionId: 's1', clientMessageId: 'u',
        status: 'uncertain', delivery: 'unknown', retrySafe: false, dedupScope: 'process', reason,
      });
      const { tree } = renderFeed([{ id: 'u', type: 'user_input', content: 'Check the build', timestamp: 1 } as ChatMessage], [], uncertainDeliveryIds(records));
      const visible = tree.root.findAllByProps({ testID: 'msg-delivery-uncertain-u' }).length > 0;
      expect(visible).toBe(reason !== 'admission_pending' && reason !== 'stopped_before_ack');
      expect(tree.root.findAllByProps({ testID: 'msg-not-sent-restore-u' })).toHaveLength(0);
    });
  }
});
