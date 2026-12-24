/**
 * #9919 — on a phone the expanded status bar filled the whole chat area and
 * could not be closed: about 25 greyed-out model chips, a red "15199ms Tunnel"
 * latency badge and "2 devices", right after switching session tabs.
 *
 * Pinned here at phone size (360 x 780 dp):
 *   - the summary row stays an enabled toggle, its arrow is a real target of
 *     its own, and it closes the bar with high latency and refused models;
 *   - the expanded content is height-capped and scrolls inside the cap, with
 *     the toggle outside the scroll so it is never scrolled away;
 *   - the expanded state (owned by the parent and shared by every session tab)
 *     collapses when the active session changes, and does not survive the bar
 *     being unmounted (a terminal session in between) into another tab.
 */
import React, { useState } from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { ScrollView, StyleSheet, TouchableOpacity } from 'react-native';

let mockDimensions = { width: 360, height: 780 };
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => mockDimensions,
}));

import { SettingsBar, settingsBarExpandedMaxHeight } from '../SettingsBar';
import { useConnectionStore } from '../../store/connection';

const MODEL_COUNT = 25;
const models = Array.from({ length: MODEL_COUNT }, (_, i) => ({
  id: `model-${i}`,
  label: `Model ${i}`,
  fullId: `provider/model-${i}`,
}));

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    expanded: false,
    onToggle: () => {},
    activeModel: 'model-0',
    defaultModelId: null,
    availableModels: models,
    // The owner saw every model greyed out.
    rejectedModelIds: models.slice(1).map((m) => m.id),
    permissionMode: 'approve',
    availablePermissionModes: [
      { id: 'approve', label: 'Approve' },
      { id: 'acceptEdits', label: 'Accept edits' },
      { id: 'plan', label: 'Plan' },
    ],
    lastResultCost: null,
    lastResultDuration: null,
    sessionCost: null,
    cumulativeUsage: { inputTokens: 1000, outputTokens: 200, cacheCreationTokens: 0, cacheReadTokens: 0, costUsd: 0.42, turnsBilled: 3 },
    costBudget: null,
    contextOccupancy: null,
    sessionCwd: '/tmp',
    activeSession: { cwd: '/tmp/project' },
    isIdle: true,
    activeAgents: [],
    interventions: [],
    connectedClients: [
      { clientId: 'phone', deviceName: 'Phone', deviceType: 'phone', platform: 'android', isSelf: true },
      { clientId: 'mac', deviceName: 'Mac', deviceType: 'desktop', platform: 'macos', isSelf: false },
    ],
    customAgents: [],
    mcpServers: [],
    setModel: () => {},
    setPermissionMode: () => {},
    provider: 'claude-sdk',
    latencyMs: 15199,
    connectionQuality: 'poor',
    activePath: 'tunnel',
    ...overrides,
  };
}

// Mirrors SessionScreen: the parent owns `expanded` and flips it on toggle.
function Harness({ props, show = true }: { props: Record<string, unknown>; show?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (!show) return null;
  return (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    <SettingsBar {...(props as any)} expanded={expanded} onToggle={() => setExpanded((p) => !p)} />
  );
}

function render(element: React.ReactElement) {
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(element); });
  return tree;
}

function toggle(tree: renderer.ReactTestRenderer): ReactTestInstance {
  return tree.root.find((n) => n.props.testID === 'settings-bar-toggle' && typeof n.props.onPress === 'function');
}

function expandedScroll(tree: renderer.ReactTestRenderer): ReactTestInstance | undefined {
  return tree.root.findAll((n) => n.type === ScrollView && n.props.testID === 'settings-bar-expanded-scroll')[0];
}

function isExpanded(tree: renderer.ReactTestRenderer): boolean {
  return tree.root.findAll((n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('settings-model-')).length > 0;
}

function press(tree: renderer.ReactTestRenderer) {
  act(() => { toggle(tree).props.onPress(); });
}

beforeEach(() => {
  mockDimensions = { width: 360, height: 780 };
  act(() => { useConnectionStore.setState({ activeSessionId: 'session-a' }); });
});

afterEach(() => {
  act(() => { useConnectionStore.setState({ activeSessionId: null }); });
});

describe('SettingsBar closes and stays inside its cap (#9919)', () => {
  // The first two cases also passed before the fix: they rule out a disabled
  // toggle or a re-render reset under slow-tunnel conditions, and keep it so.
  it('closes from the summary row with 15s tunnel latency and greyed-out models', () => {
    const tree = render(<Harness props={makeProps()} />);
    press(tree);
    expect(isExpanded(tree)).toBe(true);
    expect(toggle(tree).props.disabled).toBeFalsy();
    press(tree);
    expect(isExpanded(tree)).toBe(false);
  });

  it('keeps the expanded state across latency re-renders, then closes', () => {
    const tree = render(<Harness props={makeProps()} />);
    press(tree);
    for (const latencyMs of [15199, 16020, 14870, 15999]) {
      act(() => tree.update(<Harness props={makeProps({ latencyMs })} />));
      expect(isExpanded(tree)).toBe(true);
    }
    press(tree);
    expect(isExpanded(tree)).toBe(false);
  });

  it('keeps the arrow in its own non-shrinking slot after the badges', () => {
    const tree = render(<Harness props={makeProps()} />);
    press(tree);
    const row = toggle(tree);
    const chevron = row.find((n) => n.props.testID === 'settings-bar-chevron' && typeof n.type === 'string');
    const style = StyleSheet.flatten(chevron.props.style);
    expect(style.minWidth).toBeGreaterThanOrEqual(32);
    expect(style.flexShrink).toBe(0);
    // The arrow sits outside the shrinkable badge group (so the cost badge's
    // hitSlop cannot take its taps and the badges cannot push it off the row).
    const badges = row.find((n) => n.props.testID === 'settings-bar-summary-content' && typeof n.type === 'string');
    expect(badges.findAll((n) => n.props.testID === 'settings-bar-chevron')).toHaveLength(0);
    expect(badges.findAll((n) => n.props.testID === 'session-cost-badge').length).toBeGreaterThan(0);
  });

  it('caps the expanded content at phone height and scrolls the chips inside it', () => {
    const tree = render(<Harness props={makeProps()} />);
    press(tree);
    const scroll = expandedScroll(tree);
    expect(scroll).toBeDefined();
    const cap = StyleSheet.flatten(scroll!.props.style).maxHeight as number;
    expect(cap).toBe(settingsBarExpandedMaxHeight(780));
    // Summary row (44dp) plus the cap leaves most of a 780dp phone for chat.
    expect(cap + 44).toBeLessThanOrEqual(780 * 0.3);
    expect(scroll!.props.nestedScrollEnabled).toBe(true);
    const chips = scroll!.findAll((n) => n.type === TouchableOpacity
      && typeof n.props.testID === 'string' && n.props.testID.startsWith('settings-model-'));
    expect(chips).toHaveLength(MODEL_COUNT);
    // The toggle is outside the scroll, so scrolling the chips never hides it.
    expect(scroll!.findAll((n) => n.props.testID === 'settings-bar-toggle')).toHaveLength(0);
  });

  it('collapses when the active session tab changes', () => {
    const tree = render(<Harness props={makeProps()} />);
    press(tree);
    expect(isExpanded(tree)).toBe(true);
    act(() => { useConnectionStore.setState({ activeSessionId: 'session-b' }); });
    expect(isExpanded(tree)).toBe(false);
    // ...and still opens and closes normally on the new tab.
    press(tree);
    expect(isExpanded(tree)).toBe(true);
    press(tree);
    expect(isExpanded(tree)).toBe(false);
  });

  it('does not carry an expanded state across an unmount into another tab', () => {
    const tree = render(<Harness props={makeProps()} />);
    press(tree);
    act(() => tree.update(<Harness props={makeProps()} show={false} />));
    act(() => { useConnectionStore.setState({ activeSessionId: 'session-b' }); });
    act(() => tree.update(<Harness props={makeProps()} show />));
    expect(isExpanded(tree)).toBe(false);
  });
});

describe('settingsBarExpandedMaxHeight', () => {
  it('is a fifth of the window, with a floor and a ceiling', () => {
    expect(settingsBarExpandedMaxHeight(780)).toBe(156);
    expect(settingsBarExpandedMaxHeight(640)).toBe(128);
    expect(settingsBarExpandedMaxHeight(300)).toBe(96);
    expect(settingsBarExpandedMaxHeight(4000)).toBe(360);
    expect(settingsBarExpandedMaxHeight(Number.NaN)).toBe(96);
  });
});
