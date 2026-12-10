/**
 * Touch-target tests for the InputBar remove buttons (#9606).
 *
 * The attachment and pasted-text chip remove buttons must be real >= 44pt
 * pressable boxes (Apple HIG), not small boxes relying on hitSlop, and must not
 * sit under an overflow:hidden ancestor that clamps touches.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { ScrollView, StyleSheet } from 'react-native';
import { InputBar } from '../InputBar';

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

function flat(node: ReactTestInstance) {
  return (StyleSheet.flatten(node.props.style) ?? {}) as Record<string, unknown>;
}

/** The pressable's own box. hitSlop is deliberately NOT counted: it is not
 * reliably hit-testable outside a parent's bounds (esp. Android) and is
 * clipped by overflow: 'hidden' ancestors. */
function ownSize(node: ReactTestInstance) {
  const st = flat(node);
  return {
    width: Math.max(Number(st.width ?? 0), Number(st.minWidth ?? 0)),
    height: Math.max(Number(st.height ?? 0), Number(st.minHeight ?? 0)),
  };
}

/** Ancestors from the node up to (not including) the strip ScrollView. */
function ancestorsUpToStrip(node: ReactTestInstance) {
  const out: ReactTestInstance[] = [];
  let cur = node.parent;
  while (cur && cur.type !== ScrollView) {
    out.push(cur);
    cur = cur.parent;
  }
  expect(cur).not.toBeNull(); // reached the strip
  return out;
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

  const cases = [
    ['attachment remove', 'attachment-remove-att1'],
    ['pasted-text chip remove', 'pasted-text-chip-remove-7'],
  ] as const;

  it.each(cases)('%s has its own box >= 44x44 (no hitSlop)', (_label, testID) => {
    const node = tree.root.findByProps({ testID });
    const { width, height } = ownSize(node);
    expect(width).toBeGreaterThanOrEqual(44);
    expect(height).toBeGreaterThanOrEqual(44);
    expect(node.props.hitSlop).toBeUndefined();
  });

  it.each(cases)('%s has no overflow:hidden ancestor before the strip', (_label, testID) => {
    const node = tree.root.findByProps({ testID });
    for (const anc of ancestorsUpToStrip(node)) {
      expect(flat(anc).overflow).not.toBe('hidden');
    }
  });

  it('pasted-text chip is at least as tall as its remove button', () => {
    const node = tree.root.findByProps({ testID: 'pasted-text-chip-remove-7' });
    const chip = tree.root.findByProps({ testID: 'pasted-text-chip-7' });
    expect(ownSize(chip).height).toBeGreaterThanOrEqual(ownSize(node).height);
  });
});
