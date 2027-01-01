/**
 * MessageBubble queued-follow-up edit/cancel controls — #6628
 *
 * A follow-up sent mid-turn sits in the server's outgoing queue with a "Queued"
 * badge under its user bubble. Before it flushes the user must be able to:
 *   - cancel it (existing #5938 affordance), and
 *   - edit it — reopen its text in the composer and cancel the queued entry.
 *
 * This suite asserts the queued row renders both controls with role + label and
 * that tapping Edit fires `onEditQueued(id, text)` while Cancel fires
 * `onCancelQueued(id)`. The cancel-and-reopen wiring lives in SessionScreen; the
 * bubble's job is just to surface the two intents with the right payloads.
 */
import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { MessageBubble } from '../chat/MessageBubble';
import type { ChatMessage } from '../../store/types';

function makeQueuedUserMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'uin-1',
    type: 'user_input',
    content: 'follow-up text',
    timestamp: Date.now(),
    ...overrides,
  } as ChatMessage;
}

function render(
  message: ChatMessage,
  handlers: {
    onEditQueued?: jest.Mock;
    onCancelQueued?: jest.Mock;
  } = {},
) {
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <MessageBubble
        message={message}
        queued
        onCancelQueued={handlers.onCancelQueued}
        onEditQueued={handlers.onEditQueued}
        isSelected={false}
        isSelecting={false}
        onLongPress={() => {}}
        onPress={() => {}}
        onOpenDetail={() => {}}
        onSelectOption={() => {}}
      />,
    );
  });
  return tree;
}

describe('MessageBubble queued edit/cancel (#6628)', () => {
  it('renders an Edit control with role + label that fires onEditQueued(id, text)', () => {
    const onEditQueued = jest.fn();
    const tree = render(makeQueuedUserMessage(), { onEditQueued });
    const edit = tree.root.findByProps({ testID: 'msg-queued-edit-uin-1' });
    expect(edit.props.accessibilityRole).toBe('button');
    expect(edit.props.accessibilityLabel).toBe('Edit queued message');
    act(() => { edit.props.onPress(); });
    expect(onEditQueued).toHaveBeenCalledTimes(1);
    expect(onEditQueued).toHaveBeenCalledWith('uin-1', 'follow-up text');
  });

  it('still fires onCancelQueued(id) from the Cancel control alongside Edit', () => {
    const onCancelQueued = jest.fn();
    const tree = render(makeQueuedUserMessage(), { onCancelQueued, onEditQueued: jest.fn() });
    const cancel = tree.root.findByProps({ testID: 'msg-queued-cancel-uin-1' });
    act(() => { cancel.props.onPress(); });
    expect(onCancelQueued).toHaveBeenCalledTimes(1);
    expect(onCancelQueued).toHaveBeenCalledWith('uin-1');
  });

  // Refs #6907 — Edit is withheld (files, or unknown origin) while Cancel stays.
  it('withholds Edit with a short explanation when editQueuedUnavailable, and keeps Cancel', () => {
    const onCancelQueued = jest.fn();
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <MessageBubble
          message={makeQueuedUserMessage()}
          queued
          onCancelQueued={onCancelQueued}
          editQueuedUnavailable
          isSelected={false}
          isSelecting={false}
          onLongPress={() => {}}
          onPress={() => {}}
          onOpenDetail={() => {}}
          onSelectOption={() => {}}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: 'msg-queued-edit-uin-1' })).toHaveLength(0);
    expect(JSON.stringify(tree.toJSON())).toContain('Edit unavailable. Cancel to resend.');
    act(() => { tree.root.findByProps({ testID: 'msg-queued-cancel-uin-1' }).props.onPress(); });
    expect(onCancelQueued).toHaveBeenCalledWith('uin-1');
  });

  it('omits the Edit control when no onEditQueued handler is supplied', () => {
    const tree = render(makeQueuedUserMessage(), { onCancelQueued: jest.fn() });
    expect(tree.root.findAllByProps({ testID: 'msg-queued-edit-uin-1' })).toHaveLength(0);
    // The cancel control (and the queued badge) still render.
    expect(tree.root.findAllByProps({ testID: 'msg-queued-cancel-uin-1' }).length).toBeGreaterThanOrEqual(1);
  });
});

describe('MessageBubble "Not sent" label (#9795)', () => {
  function renderMarked(message: ChatMessage, queued: boolean) {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <MessageBubble
          message={message}
          queued={queued}
          onCancelQueued={jest.fn()}
          onEditQueued={jest.fn()}
          isSelected={false}
          isSelecting={false}
          onLongPress={() => {}}
          onPress={() => {}}
          onOpenDetail={() => {}}
          onSelectOption={() => {}}
        />,
      );
    });
    return tree;
  }
  const textOf = (tree: renderer.ReactTestRenderer): string => JSON.stringify(tree.toJSON());

  it('shows "Not sent" with the whole text, and neither Edit nor Cancel nor the Queued row, even if queued', () => {
    const long = 'z'.repeat(300);
    const tree = renderMarked(makeQueuedUserMessage({ content: long, notSent: 'interrupted' }), true);
    expect(tree.root.findAllByProps({ testID: 'msg-not-sent-uin-1' }).length).toBeGreaterThanOrEqual(1);
    expect(textOf(tree).includes('Not sent')).toBe(true);
    expect(textOf(tree).includes(long)).toBe(true);
    expect(tree.root.findAllByProps({ testID: 'msg-queued-uin-1' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'msg-queued-edit-uin-1' })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: 'msg-queued-cancel-uin-1' })).toHaveLength(0);
  });

  it('#10088: a not-sent bubble offers Edit, which hands its text to onRestoreNotSent; an unmarked one has none', () => {
    const onRestoreNotSent = jest.fn();
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <MessageBubble
          message={makeQueuedUserMessage({ content: 'put me back', notSent: 'refused' })}
          onRestoreNotSent={onRestoreNotSent}
          isSelected={false}
          isSelecting={false}
          onLongPress={() => {}}
          onPress={() => {}}
          onOpenDetail={() => {}}
          onSelectOption={() => {}}
        />,
      );
    });
    act(() => { tree.root.findByProps({ testID: 'msg-not-sent-restore-uin-1' }).props.onPress(); });
    expect(onRestoreNotSent).toHaveBeenCalledWith('uin-1', 'put me back');
    const plain = renderMarked(makeQueuedUserMessage(), false);
    expect(plain.root.findAllByProps({ testID: 'msg-not-sent-restore-uin-1' })).toHaveLength(0);
  });

  it('an unmarked bubble has no "Not sent", and a queued one still shows Queued', () => {
    const plain = renderMarked(makeQueuedUserMessage(), false);
    expect(plain.root.findAllByProps({ testID: 'msg-not-sent-uin-1' })).toHaveLength(0);
    expect(textOf(plain).includes('Not sent')).toBe(false);
    const queued = renderMarked(makeQueuedUserMessage(), true);
    expect(textOf(queued).includes('Queued')).toBe(true);
    expect(textOf(queued).includes('Not sent')).toBe(false);
  });
});


describe('uncertain delivery note (#10324)', () => {
  it('shows accessible plain text without retry controls and removes it when resolved', () => {
    let tree!: renderer.ReactTestRenderer;
    const bubble = (uncertain: boolean) => <MessageBubble message={makeQueuedUserMessage()} deliveryUncertain={uncertain} isSelected={false} isSelecting={false} onLongPress={() => {}} onPress={() => {}} onOpenDetail={() => {}} onSelectOption={() => {}} />;
    act(() => { tree = renderer.create(bubble(true)); });
    const note = tree.root.findByProps({ testID: 'msg-delivery-uncertain-uin-1' });
    expect(note.props.accessibilityLabel).toBe('May not have been delivered. Check for a reply before sending it again.');
    expect(JSON.stringify(tree.toJSON())).toContain('May not have been delivered. Check for a reply before sending it again.');
    expect(tree.root.findAllByProps({ testID: 'msg-not-sent-restore-uin-1' })).toHaveLength(0);
    act(() => { tree.update(bubble(false)); });
    expect(tree.root.findAllByProps({ testID: 'msg-delivery-uncertain-uin-1' })).toHaveLength(0);
  });
});
