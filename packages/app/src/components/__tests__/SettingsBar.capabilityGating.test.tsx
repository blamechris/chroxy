/**
 * #5731 — SettingsBar gates the model + permission-mode chips on the active
 * provider's capabilities (mirrors the dashboard's dropdownFlags). A provider
 * that can't switch mid-session (e.g. claude-tui) must not render interactive
 * chips that silently do nothing on tap.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { SettingsBar } from '../SettingsBar';

function collectVisibleText(root: ReactTestInstance): string {
  return root.findAllByType(Text).map((node) => {
    const c = node.props.children;
    if (typeof c === 'string' || typeof c === 'number') return String(c);
    if (Array.isArray(c)) {
      return c.map((x) => (typeof x === 'string' || typeof x === 'number' ? String(x) : '')).join('');
    }
    return '';
  }).join(' ');
}

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    expanded: true, // chips render in the expanded section
    onToggle: () => {},
    activeModel: 'opus',
    defaultModelId: null,
    availableModels: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
    permissionMode: 'approve',
    availablePermissionModes: [{ id: 'approve', label: 'Approve' }, { id: 'plan', label: 'Plan' }],
    lastResultCost: null,
    lastResultDuration: null,
    sessionCost: null,
    cumulativeUsage: null,
    costBudget: null,
    contextOccupancy: null,
    sessionCwd: '/tmp',
    serverMode: 'cli' as const,
    isIdle: true,
    activeAgents: [],
    interventions: [],
    connectedClients: [],
    customAgents: [],
    mcpServers: [],
    setModel: () => {},
    setPermissionMode: () => {},
    ...overrides,
  };
}

function render(props: Record<string, unknown>) {
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tree = renderer.create(<SettingsBar {...(props as any)} />);
  });
  return tree;
}

describe('SettingsBar capability gating (#5731)', () => {
  it('renders interactive model chips when modelSwitch is supported (default)', () => {
    const tree = render(makeProps());
    const text = collectVisibleText(tree.root);
    expect(text).toContain('Opus');
    expect(text).toContain('Sonnet');
    expect(text).not.toContain('fixed');
  });

  it('renders a read-only model badge (no interactive chips) when modelSwitch is false', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ modelSwitchSupported: false, setModel }));
    const text = collectVisibleText(tree.root);
    // The fixed-model badge shows the active model label + "fixed".
    expect(text).toContain('Opus');
    expect(text).toContain('fixed');
    // The non-active model ('Sonnet') must NOT appear as a switchable chip.
    expect(text).not.toContain('Sonnet');
  });

  it('uses a named non-Claude producer default for the fixed badge', () => {
    const tree = render(makeProps({
      modelSwitchSupported: false,
      activeModel: null,
      defaultModelId: 'sonnet',
      provider: 'codex',
    }));
    const text = collectVisibleText(tree.root);
    // Falls back to the default model's label rather than rendering no model row.
    expect(text).toContain('Sonnet');
    expect(text).toContain('fixed');
  });

  it('hides the permission-mode chips when permissionModeSwitch is false', () => {
    const tree = render(makeProps({ permissionModeSwitchSupported: false }));
    const text = collectVisibleText(tree.root);
    // 'Plan' is only ever rendered as a permission-mode chip → absent when gated off.
    expect(text).not.toContain('Plan');
  });

  it('shows the permission-mode chips when permissionModeSwitch is supported (default)', () => {
    const tree = render(makeProps());
    const text = collectVisibleText(tree.root);
    expect(text).toContain('Approve');
    expect(text).toContain('Plan');
  });

  it('falls back to interactive (supported) when the flags are omitted', () => {
    // Older callers that don't pass the flags get the prior behaviour.
    const tree = render(makeProps({ modelSwitchSupported: undefined, permissionModeSwitchSupported: undefined }));
    const text = collectVisibleText(tree.root);
    expect(text).toContain('Sonnet');
    expect(text).toContain('Plan');
    expect(text).not.toContain('fixed');
  });
});

describe('SettingsBar target identity (#8260)', () => {
  const aliases = [
    { id: 'haiku', fullId: 'haiku', label: 'Haiku 4.5' },
    { id: 'haiku-4-5', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' },
    { id: 'haiku-4-5-20251001', fullId: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
  ];
  it('labels distinct aliases and pins, highlights exactly one, and sends the tapped selection ID', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ availableModels: aliases, activeModel: aliases[2].fullId, setModel, provider: 'claude-sdk' }));
    // #9580: the name once, with the pin as a short marker rather than a parenthetical.
    const chipText = (id: string) => collectVisibleText(tree.root.findByProps({ testID: `settings-model-${id}` }));
    expect(chipText('haiku')).toBe('Haiku 4.5 · latest');
    expect(chipText('haiku-4-5')).toBe('Haiku 4.5 · pinned');
    expect(chipText('haiku-4-5-20251001')).toBe('Haiku 4.5 · snapshot');
    expect(tree.root.findByProps({ testID: 'settings-model-haiku-4-5' }).props.accessibilityHint)
      .toBe('Model target: claude-haiku-4-5. Pinned to claude-haiku-4-5: stays on Haiku 4.5 when the haiku alias moves to a newer release.');
    const chips = tree.root.findAllByType(TouchableOpacity).filter(node => node.props.testID?.startsWith('settings-model-'));
    expect(chips.filter(node => node.props.accessibilityState.selected)).toHaveLength(1);
    act(() => chips[1].props.onPress());
    expect(setModel).toHaveBeenCalledWith('haiku-4-5');
    act(() => tree.unmount());
  });
  it('uses display fallback without highlighting the family chip', () => {
    const tree = render(makeProps({ availableModels: aliases, activeModel: 'claude-haiku-4-5-20251101', provider: 'claude-sdk' }));
    expect(collectVisibleText(tree.root)).toContain('Haiku 4.5 · snapshot');
    expect(collectVisibleText(tree.root)).not.toContain('pinned 20251101');
    const chips = tree.root.findAllByType(TouchableOpacity).filter(node => node.props.testID?.startsWith('settings-model-') && node.props.accessibilityState?.selected === true);
    expect(chips).toHaveLength(0);
    act(() => tree.unmount());
  });
});

describe('SettingsBar null active-model default (#8260)', () => {
  it.each([true, false])('shows the known default in collapsed and expanded states with modelSwitch=%s without setting a model', (modelSwitchSupported) => {
    const setModel = jest.fn();
    const props = makeProps({ activeModel: null, defaultModelId: 'haiku', availableModels: [{ id: 'haiku', fullId: 'claude-haiku-4-5', label: 'Haiku 4.5' }], modelSwitchSupported, setModel, provider: 'codex', expanded: false });
    const tree = render(props);
    expect(collectVisibleText(tree.root)).toContain('Haiku 4.5');
    expect(collectVisibleText(tree.root)).not.toContain('Default (');
    expect(tree.root.findAll(node => node.props.accessibilityHint === 'Model target: claude-haiku-4-5').length).toBeGreaterThan(0);
    act(() => tree.update(<SettingsBar {...(props as unknown as React.ComponentProps<typeof SettingsBar>)} expanded />));
    const expandedModel = tree.root.findByProps({ testID: modelSwitchSupported ? 'settings-model-haiku' : 'settings-fixed-model' });
    // #9580: the default is a marker on the switchable chip; the fixed badge names the model.
    expect(collectVisibleText(expandedModel)).toBe(modelSwitchSupported ? 'Haiku 4.5 · default' : 'Haiku 4.5 · fixed');
    expect(expandedModel.props.accessibilityHint).toBe('Model target: claude-haiku-4-5');
    expect(setModel).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });
});

it('shows and selects Chroxy Sonnet 5.5 Default alongside upstream Default and Fable (#8603)', () => {
  const setModel = jest.fn();
  const tree = render(makeProps({
    // Another model is active: tapping the active chip is a no-op (#8237).
    activeModel: 'claude-fable-5-1',
    defaultModelId: 'sonnet-5-5',
    availableModels: [
      { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      { id: 'default', fullId: 'default', label: 'Fable 5.1' },
      { id: 'fable-5-1', fullId: 'claude-fable-5-1', label: 'Fable 5.1' },
    ],
    provider: 'claude-sdk',
    setModel,
  }));
  const chip = tree.root.findByProps({ testID: 'settings-model-sonnet-5-5' });
  expect(collectVisibleText(chip)).toBe('Sonnet 5.5 · default');
  expect(chip.props.accessibilityHint).toBe('Model target: claude-sonnet-5-5');
  act(() => chip.props.onPress());
  expect(setModel).toHaveBeenCalledWith('sonnet-5-5');
  expect(tree.root.findByProps({ testID: 'settings-model-default' })).toBeDefined();
  expect(tree.root.findByProps({ testID: 'settings-model-fable-5-1' })).toBeDefined();
  act(() => tree.unmount());
});

describe('unknown current Claude model (#8603)', () => {
  const roster = [
    { id: 'sonnet-5-5', fullId: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { id: 'fable-5-1', fullId: 'claude-fable-5-1', label: 'Fable 5.1' },
    { id: 'default', fullId: 'default', label: 'Provider default' },
  ];
  it.each([true, false])('keeps collapsed/fixed unknown model neutral with switching=%s', modelSwitchSupported => {
    const setModel = jest.fn();
    const props = makeProps({ activeModel: null, defaultModelId: 'sonnet-5-5', availableModels: roster, provider: 'claude-sdk', modelSwitchSupported, expanded: false, setModel });
    const tree = render(props);
    expect(collectVisibleText(tree.root)).toContain('Provider default');
    expect(collectVisibleText(tree.root)).not.toContain('Sonnet');
    expect(tree.root.findAll(node => node.props.accessibilityHint === 'Model target: claude-sonnet-5-5')).toHaveLength(0);
    act(() => tree.update(<SettingsBar {...(props as unknown as React.ComponentProps<typeof SettingsBar>)} expanded />));
    if (modelSwitchSupported) {
      const chips = tree.root.findAllByType(TouchableOpacity).filter(node => node.props.testID?.startsWith('settings-model-'));
      expect(chips.filter(node => node.props.accessibilityState.selected)).toHaveLength(0);
      act(() => tree.root.findByProps({ testID: 'settings-model-sonnet-5-5' }).props.onPress());
      expect(setModel).toHaveBeenLastCalledWith('sonnet-5-5');
      act(() => tree.root.findByProps({ testID: 'settings-model-default' }).props.onPress());
      expect(setModel).toHaveBeenLastCalledWith('default');
      act(() => tree.update(<SettingsBar {...(props as unknown as React.ComponentProps<typeof SettingsBar>)} activeModel="claude-fable-5-1" expanded />));
      expect(tree.root.findByProps({ testID: 'settings-model-fable-5-1' }).props.accessibilityState.selected).toBe(true);
      expect(tree.root.findByProps({ testID: 'settings-model-sonnet-5-5' }).props.accessibilityState.selected).toBe(false);
    } else {
      const fixed = tree.root.findByProps({ testID: 'settings-fixed-model' });
      expect(collectVisibleText(fixed)).toBe('Provider default · fixed');
      expect(fixed.props.accessibilityHint).toBeUndefined();
      act(() => tree.update(<SettingsBar {...(props as unknown as React.ComponentProps<typeof SettingsBar>)} activeModel="claude-fable-5-1" expanded />));
      expect(collectVisibleText(tree.root.findByProps({ testID: 'settings-fixed-model' }))).toBe('Fable 5.1 · fixed');
    }
    act(() => tree.unmount());
  });
});
