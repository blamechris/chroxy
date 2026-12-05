/**
 * #8915 — the model chips mark a model the backend refused for the client this
 * session launched (`providerRuntimeInfo.rejectedModels`, #8909) as
 * non-selectable, matching by `id` or `fullId`. An absent or empty list
 * changes nothing.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import { SettingsBar } from '../SettingsBar';

const MARK = "refused by this session's client";

function chipText(chip: ReactTestInstance): string {
  return chip.findAllByType(Text).map((node) => {
    const c = node.props.children;
    if (typeof c === 'string' || typeof c === 'number') return String(c);
    if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : '')).join('');
    return '';
  }).join(' ');
}

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    expanded: true,
    onToggle: () => {},
    activeModel: 'gpt-5.5',
    defaultModelId: null,
    availableModels: [
      { id: 'gpt-5.5', label: 'GPT-5.5' },
      { id: 'gpt-5.6', label: 'GPT-5.6', fullId: 'openai/gpt-5.6' },
      { id: 'gpt-5.4', label: 'GPT-5.4' },
    ],
    permissionMode: 'approve',
    availablePermissionModes: [{ id: 'approve', label: 'Approve' }],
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
    provider: 'codex',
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

function chip(tree: renderer.ReactTestRenderer, id: string): ReactTestInstance {
  return tree.root.find(
    (n) => n.type === TouchableOpacity && n.props.testID === `settings-model-${id}`,
  );
}

describe('SettingsBar refused models (#8915)', () => {
  it('tapping the already-active chip is a client-side no-op (#8237)', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ setModel, activeModel: 'gpt-5.5' }));
    act(() => { chip(tree, 'gpt-5.5').props.onPress(); });
    expect(setModel).not.toHaveBeenCalled();
    act(() => { chip(tree, 'gpt-5.4').props.onPress(); });
    expect(setModel).toHaveBeenCalledWith('gpt-5.4');
  });

  it('a refused chip (matched by id) is disabled, marked, and cannot select the model', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ setModel, rejectedModelIds: ['gpt-5.4'] }));
    const refused = chip(tree, 'gpt-5.4');
    expect(refused.props.disabled).toBe(true);
    expect(refused.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    expect(chipText(refused)).toContain(MARK);
    act(() => { refused.props.onPress(); });
    expect(setModel).not.toHaveBeenCalled();
  });

  it('a refused chip matched by fullId is disabled and marked', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ setModel, rejectedModelIds: ['openai/gpt-5.6'] }));
    const refused = chip(tree, 'gpt-5.6');
    expect(refused.props.disabled).toBe(true);
    expect(chipText(refused)).toContain(MARK);
    act(() => { refused.props.onPress(); });
    expect(setModel).not.toHaveBeenCalled();
  });

  it('other chips stay selectable and unmarked alongside a refused one', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ setModel, rejectedModelIds: ['gpt-5.4'] }));
    const ok = chip(tree, 'gpt-5.6');
    expect(ok.props.disabled).toBe(false);
    expect(chipText(ok)).not.toContain(MARK);
    act(() => { ok.props.onPress(); });
    expect(setModel).toHaveBeenCalledWith('gpt-5.6');
  });

  it('a refused ACTIVE model stays the selected chip and is still marked and disabled', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ setModel, activeModel: 'gpt-5.5', rejectedModelIds: ['gpt-5.5'] }));
    const active = chip(tree, 'gpt-5.5');
    expect(active.props.accessibilityState).toEqual({ selected: true, disabled: true });
    expect(active.props.disabled).toBe(true);
    expect(chipText(active)).toContain(MARK);
    act(() => { active.props.onPress(); });
    expect(setModel).not.toHaveBeenCalled();
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', []],
  ])('an %s list changes nothing', (_label, rejectedModelIds) => {
    const setModel = jest.fn();
    const tree = render(makeProps({ setModel, rejectedModelIds }));
    for (const id of ['gpt-5.5', 'gpt-5.6', 'gpt-5.4']) {
      const c = chip(tree, id);
      expect(c.props.disabled).toBe(false);
      expect(chipText(c)).not.toContain(MARK);
    }
    act(() => { chip(tree, 'gpt-5.4').props.onPress(); });
    expect(setModel).toHaveBeenCalledWith('gpt-5.4');
  });
});

describe('SettingsBar retained models (#9013)', () => {
  const retainedModels = [
    { id: 'opus', label: 'Opus 5.5', fullId: 'claude-opus-5-5' },
    { id: 'opus-4-1', label: 'Opus 4.1', fullId: 'claude-opus-4-1', offered: false as const },
  ];

  it('marks an offered:false chip "no longer offered" and keeps it selectable', () => {
    const setModel = jest.fn();
    const tree = render(makeProps({ setModel, provider: 'claude-sdk', activeModel: 'opus', availableModels: retainedModels }));
    const retained = chip(tree, 'opus-4-1');
    expect(chipText(retained)).toContain('no longer offered');
    expect(retained.props.disabled).toBeFalsy();
    expect(retained.props.accessibilityHint).toContain('no longer offers');
    act(() => { retained.props.onPress(); });
    expect(setModel).toHaveBeenCalledWith('opus-4-1');
  });

  it('puts no hint on a normal chip', () => {
    const tree = render(makeProps({ provider: 'claude-sdk', activeModel: 'opus', availableModels: retainedModels }));
    expect(chipText(chip(tree, 'opus'))).not.toContain('no longer offered');
  });
});
