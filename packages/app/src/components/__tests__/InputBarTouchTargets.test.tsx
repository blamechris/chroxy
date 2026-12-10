/**
 * Touch-target tests for the InputBar remove buttons (#9606).
 *
 * The attachment remove and pasted-text chip remove buttons keep a compact
 * 20pt visual box, so hitSlop must bring the effective target to >= 44pt on
 * both axes (Apple HIG).
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { StyleSheet } from 'react-native';
import { InputBar } from '../InputBar';

type HitSlop = { top?: number; bottom?: number; left?: number; right?: number };

const noop = () => {};

const baseProps = {
  onChangeText: noop,
  onSend: noop,
  onInterrupt: noop,
  onKeyPress: noop,
  onClearTerminal: noop,
  enterToSend: true,
  onToggleEnterMode: noop,
  isStreaming: false,
  claudeReady: true,
  viewMode: 'chat' as const,
  hasTerminal: false,
  bottomPadding: 0,
};

function effectiveSize(node: ReactTestInstance) {
  const style = StyleSheet.flatten(node.props.style) ?? {};
  const slop = (node.props.hitSlop as HitSlop) ?? {};
  const width = Math.max(Number(style.width ?? 0), Number(style.minWidth ?? 0));
  const height = Math.max(Number(style.height ?? 0), Number(style.minHeight ?? 0));
  return {
    width: width + (slop.left ?? 0) + (slop.right ?? 0),
    height: height + (slop.top ?? 0) + (slop.bottom ?? 0),
  };
}

describe('InputBar remove buttons hit a 44pt touch target (#9606)', () => {
  let tree!: renderer.ReactTestRenderer;
  beforeEach(() => {
    act(() => {
      tree = renderer.create(
        <InputBar
          {...baseProps}
          attachments={[
            {
              id: 'att1',
              type: 'image',
              uri: 'file:///x.png',
              name: 'x.png',
              mediaType: 'image/png',
              data: null,
              size: 10,
            },
          ]}
          onRemoveAttachment={noop}
          pastedTextBlocks={[{ id: 7, content: 'pasted content' }]}
          onRemovePastedText={noop}
        />,
      );
    });
  });

  it.each([
    ['attachment remove', 'attachment-remove-att1'],
    ['pasted-text chip remove', 'pasted-text-chip-remove-7'],
  ])('%s has effective size >= 44x44', (_label, testID) => {
    const node = tree.root.findByProps({ testID });
    const { width, height } = effectiveSize(node);
    expect(width).toBeGreaterThanOrEqual(44);
    expect(height).toBeGreaterThanOrEqual(44);
  });
});
