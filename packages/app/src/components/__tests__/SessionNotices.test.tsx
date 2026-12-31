/**
 * SessionChromeNotices (#9906) — the phone's one-line notices bar over the chrome region.
 *
 * The harness declares items the way SessionScreen does: the server errors come from
 * the real useServerErrorGroups + ServerErrorBanners (so dismissing them updates the
 * bar), the rest are stand-in rows. SessionScreen's own declaration and wiring are
 * pinned by SessionScreenChromeScroll.test.ts. Synthetic fixtures only.
 */
import React, { useState } from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { StyleSheet, Text, View } from 'react-native';
import type { ServerError } from '../../store/types';
import { loadBannerAcks, resetBannerAcksForTests } from '../../utils/bannerAcks';
import type { ChromeItemSpec } from '../../utils/sessionChromeNotices';
import { NOTICES_BAR_HEIGHT } from '../../utils/sessionChromeLayout';
import { ServerErrorBanners, useServerErrorGroups } from '../ServerErrorBanners';
import { SessionChromeNotices } from '../SessionNotices';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  initialWindowMetrics: null,
  SafeAreaInsetsContext: require('react').createContext(null),
}));

let n = 0;
function err(message: string, over: Partial<ServerError> = {}): ServerError {
  n += 1;
  return { id: `e${n}`, category: 'general', message, recoverable: true, timestamp: n, ...over };
}
const restoreFailures = (count: number) =>
  Array.from({ length: count }, (_, i) => err(`Failed to restore S${i}: no locator`, { category: 'session', sessionId: `sess-${i}`, errorCode: 'MISSING_LOCATOR' }));

interface HarnessProps {
  errors: ServerError[];
  sessionId?: string;
  overviewOpen?: boolean;
  compact?: boolean;
  settings?: boolean;
  busy?: number;
  extra?: ChromeItemSpec[];
  /** The settings item's foldedBadge (the non-default permission mode). */
  mode?: string | null;
}

function Harness({ errors: initial, sessionId = 'a', overviewOpen = false, compact = true, settings = true, busy = 2, extra = [], mode = null }: HarnessProps) {
  const [errors, setErrors] = useState(initial);
  const groups = useServerErrorGroups(errors);
  const specs: ChromeItemSpec[] = [
    { id: 'settings', kind: 'control', severity: 'status', label: 'Session settings', when: settings, foldedBadge: mode, render: () => <Text testID="stub-settings">settings</Text> },
    ...extra,
    {
      id: 'server-errors',
      kind: 'notice',
      severity: groups.some((g) => !g.recoverable) ? 'error' : 'warning',
      label: groups[0]?.message ?? '',
      rows: groups.length,
      when: groups.length > 0,
      render: () => <ServerErrorBanners errors={errors} onDismissError={(id) => setErrors((e) => e.filter((x) => x.id !== id))} />,
    },
    {
      id: 'background-progress',
      kind: 'notice',
      severity: 'info',
      label: `${busy} sessions working`,
      rows: busy,
      when: busy > 0,
      render: () => <Text testID="stub-busy">busy</Text>,
    },
  ];
  return (
    <SessionChromeNotices
      specs={specs}
      compact={compact}
      overviewOpen={overviewOpen}
      sessionId={sessionId}
      renderRegion={(items, { barHeight }) => <View testID="session-chrome-scroll" accessibilityHint={`bar ${barHeight}`}>{items}</View>}
    />
  );
}

const mounted: renderer.ReactTestRenderer[] = [];
beforeEach(async () => {
  resetBannerAcksForTests();
  await loadBannerAcks(true);
});
afterEach(() => { act(() => mounted.splice(0).forEach((t) => t.unmount())); });

function mount(props: HarnessProps) {
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(<Harness {...props} />); });
  mounted.push(tree);
  const find = (id: string): ReactTestInstance | null => tree.root.findAll((node) => node.props.testID === id)[0] ?? null;
  const text = (id: string): string => {
    const node = find(id);
    if (!node) return '';
    const out: string[] = [];
    const walk = (x: ReactTestInstance | string) => { if (typeof x === 'string') out.push(x); else x.children.forEach(walk); };
    walk(node);
    return out.join('');
  };
  const press = (id: string) => { act(() => { find(id)!.props.onPress(); }); };
  const folded = () => {
    const items = find('session-chrome-items')!;
    const style = StyleSheet.flatten(items.props.style) ?? {};
    return style.height === 0 && items.props.accessibilityElementsHidden === true && items.props.importantForAccessibility === 'no-hide-descendants';
  };
  const update = (next: HarnessProps) => act(() => { tree.update(<Harness {...next} />); });
  return { tree, find, text, press, folded, update };
}

describe('SessionChromeNotices (#9906)', () => {
  it('folds the fixture into one bar that counts the notices and names the top one', () => {
    const m = mount({ errors: restoreFailures(5) });
    expect(m.find('session-notices-bar')).not.toBeNull();
    expect(m.text('session-notices-bar-text')).toBe('3 notices · 5 sessions could not be restored');
    expect(m.folded()).toBe(true);
    // Folded items stay mounted, inside the region.
    expect(m.find('restore-failure-summary')).not.toBeNull();
    expect(m.find('session-notices-expand')).not.toBeNull();
    const bar = m.find('session-notices-bar')!;
    expect(bar.props.accessibilityRole).toBe('button');
    expect(bar.props.accessibilityLabel).toBe('3 notices · 5 sessions could not be restored. Collapsed');
    expect(bar.props.accessibilityState).toEqual({ expanded: false });
  });

  it('is 36pt high and reaches a 44pt target upward only', () => {
    const m = mount({ errors: restoreFailures(5) });
    const bar = m.find('session-notices-bar')!;
    const style = StyleSheet.flatten(typeof bar.props.style === 'function' ? bar.props.style({ pressed: false }) : bar.props.style);
    expect(style.height).toBe(NOTICES_BAR_HEIGHT);
    expect(bar.props.hitSlop).toEqual({ top: 8 });
    expect(NOTICES_BAR_HEIGHT + bar.props.hitSlop.top).toBeGreaterThanOrEqual(44);
  });

  it('tells the region how much the bar takes, so bar + region keep the chrome cap', () => {
    const m = mount({ errors: restoreFailures(5) });
    expect(m.find('session-chrome-scroll')!.props.accessibilityHint).toBe(`bar ${NOTICES_BAR_HEIGHT}`);
    const inline = mount({ errors: restoreFailures(5), busy: 0 });
    expect(inline.find('session-chrome-scroll')!.props.accessibilityHint).toBe('bar 0');
  });

  it('spells out an unrecoverable error on the bar', () => {
    const m = mount({ errors: [...restoreFailures(5), err('Daemon lost its state file', { recoverable: false })] });
    expect(m.text('session-notices-bar-text')).toBe('4 notices · Error: Daemon lost its state file');
    expect(m.find('session-notices-bar')!.props.accessibilityLabel).toContain('Error: Daemon lost its state file');
  });

  it('names an untrusted folder as an action, and says so when an error is named instead', () => {
    const untrusted: ChromeItemSpec = { id: 'folder-trust', kind: 'notice', severity: 'action', label: 'Project settings not loaded', when: true, render: () => <Text>strip</Text> };
    const m = mount({ errors: restoreFailures(5), extra: [untrusted] });
    expect(m.text('session-notices-bar-text')).toBe('4 notices · Action needed: Project settings not loaded');
    // The harness keeps its errors in state, so a different set is a fresh mount.
    const m2 = mount({ errors: [err('Daemon lost its state file', { recoverable: false })], extra: [untrusted] });
    expect(m2.text('session-notices-bar-text')).toBe('4 notices · Error: Daemon lost its state file · action needed');
  });

  it('expands on tap and folds again from the same bar', () => {
    const m = mount({ errors: restoreFailures(5) });
    m.press('session-notices-bar');
    expect(m.folded()).toBe(false);
    expect(m.find('session-notices-collapse')).not.toBeNull();
    expect(m.find('session-notices-expand')).toBeNull();
    expect(m.find('session-notices-bar')!.props.accessibilityState).toEqual({ expanded: true });
    expect(m.find('session-notices-bar')!.props.accessibilityLabel).toMatch(/Expanded$/);
    m.press('session-notices-bar');
    expect(m.folded()).toBe(true);
    expect(m.find('session-notices-expand')).not.toBeNull();
  });

  it('folds again on a session switch, and stays folded on the way back', () => {
    const m = mount({ errors: restoreFailures(5), sessionId: 'a' });
    m.press('session-notices-bar');
    expect(m.folded()).toBe(false);
    m.update({ errors: restoreFailures(5), sessionId: 'b' });
    expect(m.folded()).toBe(true);
    m.update({ errors: restoreFailures(5), sessionId: 'a' });
    expect(m.folded()).toBe(true);
  });

  it('renders a single notice inline, with no bar, even beside a control row', () => {
    const m = mount({ errors: restoreFailures(5), settings: true, busy: 0 });
    expect(m.find('session-notices-bar')).toBeNull();
    expect(m.folded()).toBe(false);
    expect(m.find('restore-failure-summary')).not.toBeNull();
    expect(m.find('stub-settings')).not.toBeNull();
  });

  it('drops the bar once dismissing leaves one row, and the count follows each dismissal', () => {
    // Two server-error groups and nothing else: two rows, so a bar.
    const m = mount({ errors: [...restoreFailures(3), err('Push token rejected')], settings: false, busy: 0 });
    expect(m.text('session-notices-bar-text')).toBe('2 notices · Push token rejected');
    m.press('session-notices-bar');
    // Dismiss the named group: one row is left, which renders inline.
    const dismiss = m.tree.root.findAll((x) => x.props.testID === 'server-error-dismiss')[0];
    act(() => { dismiss.props.onPress(); });
    expect(m.find('session-notices-bar')).toBeNull();
    expect(m.folded()).toBe(false);
    expect(m.find('restore-failure-summary')).not.toBeNull();
  });

  it('updates the bar when a dismissal changes the named item', () => {
    const m = mount({ errors: restoreFailures(5) });
    m.press('session-notices-bar');
    m.press('restore-failure-dismiss-all');
    expect(m.text('session-notices-bar-text')).toBe('2 notices · 2 sessions working');
  });

  it('folds an expanded bar when the session overview opens, and it stays folded when it closes', () => {
    const m = mount({ errors: restoreFailures(5) });
    m.press('session-notices-bar');
    expect(m.folded()).toBe(false);
    m.update({ errors: restoreFailures(5), overviewOpen: true });
    expect(m.folded()).toBe(true);
    m.update({ errors: restoreFailures(5), overviewOpen: false });
    expect(m.folded()).toBe(true);
    expect(m.find('session-notices-bar')!.props.accessibilityLabel).toMatch(/Collapsed$/);
  });

  it('folds an expansion made with the overview open once the overview closes', () => {
    const m = mount({ errors: restoreFailures(5), overviewOpen: true });
    m.press('session-notices-bar');
    expect(m.folded()).toBe(false);
    m.update({ errors: restoreFailures(5), overviewOpen: false });
    expect(m.folded()).toBe(true);
  });

  it('forgets the expansion when the bar goes away: a later second notice brings it back folded', () => {
    const m = mount({ errors: restoreFailures(5), busy: 2 });
    m.press('session-notices-bar');
    expect(m.folded()).toBe(false);
    // One notice left (the restore summary): no bar, the item inline.
    m.update({ errors: restoreFailures(5), busy: 0 });
    expect(m.find('session-notices-bar')).toBeNull();
    // A second notice again: the bar is back, folded.
    m.update({ errors: restoreFailures(5), busy: 1 });
    expect(m.find('session-notices-bar')).not.toBeNull();
    expect(m.folded()).toBe(true);
    expect(m.find('session-notices-bar')!.props.accessibilityState).toEqual({ expanded: false });
  });

  it('forgets the expansion when every notice goes', () => {
    const m = mount({ errors: [], busy: 2 });
    m.press('session-notices-bar');
    expect(m.folded()).toBe(false);
    m.update({ errors: [], busy: 0 });
    expect(m.find('session-notices-bar')).toBeNull();
    m.update({ errors: [], busy: 2 });
    expect(m.folded()).toBe(true);
  });

  it('folds controls alone only while the overview is open', () => {
    const m = mount({ errors: [], busy: 0, extra: [{ id: 'pr-preview', kind: 'control', severity: 'status', label: 'Preview', when: true, render: () => <Text>preview</Text> }] });
    expect(m.find('session-notices-bar')).toBeNull();
    m.update({ errors: [], busy: 0, overviewOpen: true, extra: [{ id: 'pr-preview', kind: 'control', severity: 'status', label: 'Preview', when: true, render: () => <Text>preview</Text> }] });
    expect(m.text('session-notices-bar-text')).toBe('Session settings · Preview');
    expect(m.folded()).toBe(true);
  });

  it('keeps the wide layout unchanged: no bar, everything inline', () => {
    const m = mount({ errors: restoreFailures(5), compact: false });
    expect(m.find('session-notices-bar')).toBeNull();
    expect(m.folded()).toBe(false);
    m.update({ errors: restoreFailures(5), compact: false, overviewOpen: true });
    expect(m.find('session-notices-bar')).toBeNull();
  });

  it('mounts a keep-mounted item that is not shown, without counting it', () => {
    const dialogOwner: ChromeItemSpec = { id: 'folder-trust', kind: 'notice', severity: 'action', label: 'Project settings not loaded', when: false, keepMounted: true, render: () => <Text testID="stub-dialog-owner">owner</Text> };
    const m = mount({ errors: restoreFailures(5), extra: [dialogOwner] });
    expect(m.find('stub-dialog-owner')).not.toBeNull();
    expect(m.text('session-notices-bar-text')).toBe('3 notices · 5 sessions could not be restored');
  });
});

describe('SessionChromeNotices: the permission mode while the settings bar is folded (#9906)', () => {
  it('shows a non-default mode on the folded bar, after the summary, and reads it', () => {
    const m = mount({ errors: restoreFailures(5), mode: 'Auto' });
    expect(m.text('session-notices-mode-badge')).toBe('Auto');
    expect(m.text('session-notices-bar-text')).toBe('3 notices · 5 sessions could not be restored');
    expect(m.find('session-notices-bar')!.props.accessibilityLabel)
      .toBe('3 notices · 5 sessions could not be restored. Permission mode: Auto. Collapsed');
  });

  it('truncates the summary, never the mode', () => {
    const m = mount({ errors: restoreFailures(5), mode: 'Accept Edits' });
    const summaryText = m.find('session-notices-bar-text')!;
    expect(summaryText.props.numberOfLines).toBe(1);
    expect(StyleSheet.flatten(summaryText.props.style).flexShrink).toBe(1);
    expect(StyleSheet.flatten(m.find('session-notices-mode-badge')!.props.style).flexShrink).toBe(0);
    // The badge follows the summary in the row.
    const bar = m.find('session-notices-bar')!;
    const ids = ['session-notices-bar-text', 'session-notices-mode-badge'];
    const order = [...new Set(bar.findAll((n) => ids.includes(n.props.testID)).map((n) => n.props.testID))];
    expect(order).toEqual(ids);
  });

  it('caps a long server-supplied mode label so it cannot squeeze the summary or push the chevron out', () => {
    const m = mount({ errors: restoreFailures(5), mode: 'A very long permission mode label supplied by the server' });
    const badgeStyle = StyleSheet.flatten(m.find('session-notices-mode-badge')!.props.style);
    expect(badgeStyle.maxWidth).toBe('45%');
    const label = m.find('session-notices-mode-badge')!.findAll((n) => n.props.numberOfLines === 1)[0];
    expect(label.props.numberOfLines).toBe(1);
    expect(label.props.ellipsizeMode).toBe('tail');
    // Whether the chevron stays on screen is layout; unit tests cannot verify it.
  });

  it('drops the badge while expanded (the settings bar shows the mode itself)', () => {
    const m = mount({ errors: restoreFailures(5), mode: 'Auto' });
    m.press('session-notices-bar');
    expect(m.find('session-notices-mode-badge')).toBeNull();
    expect(m.find('session-notices-bar')!.props.accessibilityLabel).toBe('3 notices · 5 sessions could not be restored. Expanded');
  });

  it('shows no badge for the default mode, and none when the settings bar is not there', () => {
    expect(mount({ errors: restoreFailures(5), mode: null }).find('session-notices-mode-badge')).toBeNull();
    expect(mount({ errors: restoreFailures(5), mode: 'Auto', settings: false }).find('session-notices-mode-badge')).toBeNull();
  });
});
