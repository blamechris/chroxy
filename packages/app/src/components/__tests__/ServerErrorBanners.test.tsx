/**
 * ServerErrorBanners (#9905) — grouped restore failures, identical-text counts, the
 * two-banner cap, 48dp controls, and dismissal that acknowledges every member (#9594).
 * Synthetic fixtures only.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { StyleSheet, Text } from 'react-native';
import { COLORS } from '../../constants/colors';
import type { ServerError } from '../../store/types';
import { getBannerAcks, loadBannerAcks, resetBannerAcksForTests, restoreFailureAckKey } from '../../utils/bannerAcks';
import { ServerErrorBanners } from '../ServerErrorBanners';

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
const LOCATOR = 'has no native locator; create a new session explicitly';
function restoreErr(sessionId: string, name: string, reason = LOCATOR): ServerError {
  return err(`Failed to restore ${name}: ${reason}`, { category: 'session', sessionId, errorCode: 'MISSING_LOCATOR' });
}
/** Seven failed sessions, three of them named "Codex". */
function sevenRestoreFailures(): ServerError[] {
  return [
    restoreErr('s1', 'Codex'),
    restoreErr('s2', 'Codex'),
    restoreErr('s3', 'Codex'),
    restoreErr('s4', 'Alpha', 'missing API key'),
    restoreErr('s5', 'Beta'),
    restoreErr('s6', 'Gamma'),
    restoreErr('s7', 'Delta'),
  ];
}

const mounted: renderer.ReactTestRenderer[] = [];
beforeEach(async () => {
  resetBannerAcksForTests();
  // Finish the one-time storage read before rendering, so it cannot land outside act().
  await loadBannerAcks(true);
});
afterEach(() => { act(() => mounted.splice(0).forEach((t) => t.unmount())); });

function mount(errors: ServerError[]) {
  const onDismissError = jest.fn();
  let tree!: renderer.ReactTestRenderer;
  act(() => { tree = renderer.create(<ServerErrorBanners errors={errors} onDismissError={onDismissError} />); });
  mounted.push(tree);
  // The outermost match is the composite element the component rendered (it carries the props).
  const all = (id: string): ReactTestInstance[] => {
    const hits = tree.root.findAll((node) => node.props.testID === id);
    return hits.filter((h) => !hits.some((o) => o !== h && isAncestor(o, h)));
  };
  const one = (id: string): ReactTestInstance | null => all(id)[0] ?? null;
  const press = (id: string) => { act(() => { one(id)!.props.onPress(); }); };
  const text = (node: ReactTestInstance | null): string => {
    if (!node) return '';
    const out: string[] = [];
    const walk = (x: ReactTestInstance | string) => {
      if (typeof x === 'string') { out.push(x); return; }
      x.children.forEach(walk);
    };
    walk(node);
    return out.join('');
  };
  const update = (next: ServerError[]) => act(() => {
    tree.update(<ServerErrorBanners errors={next} onDismissError={onDismissError} />);
  });
  return { tree, all, one, press, text, update, onDismissError };
}
function isAncestor(a: ReactTestInstance, b: ReactTestInstance): boolean {
  for (let p = b.parent; p; p = p.parent) if (p === a) return true;
  return false;
}
function minSize(node: ReactTestInstance) {
  return StyleSheet.flatten(node.props.style) as { minHeight?: number; minWidth?: number };
}

describe('ServerErrorBanners (#9905)', () => {
  it('7 restore failures, 3 with the same name, render as a single summary banner', () => {
    const m = mount(sevenRestoreFailures());
    expect(m.all('restore-failure-summary')).toHaveLength(1);
    expect(m.all('server-error-banner')).toHaveLength(0);
    expect(m.text(m.one('restore-failure-summary-text'))).toBe('7 sessions could not be restored');
    expect(m.one('server-error-more')).toBeNull();
  });

  it('View lists each session with its full reason, and Hide closes the list', () => {
    const m = mount(sevenRestoreFailures());
    expect(m.one('restore-failure-list')).toBeNull();
    m.press('restore-failure-view');
    const items = m.all('restore-failure-item');
    expect(items).toHaveLength(7);
    expect(items.map((i) => m.text(i))).toEqual([
      `Codex · s1${LOCATOR}`, `Codex · s2${LOCATOR}`, `Codex · s3${LOCATOR}`, 'Alphamissing API key', `Beta${LOCATOR}`, `Gamma${LOCATOR}`, `Delta${LOCATOR}`,
    ]);
    // #9906: only the colliding names carry the short session id.
    expect(m.all('restore-failure-disambiguator')).toHaveLength(3);
    // The full reason is never clipped.
    for (const r of m.tree.root.findAll((x) => x.props.testID === 'restore-failure-reason' && x.type === Text)) {
      expect(r.props.numberOfLines).toBeUndefined();
    }
    expect(m.one('restore-failure-view')!.props.accessibilityState).toEqual({ expanded: true });
    m.press('restore-failure-view');
    expect(m.one('restore-failure-list')).toBeNull();
  });

  it('Dismiss all removes and acknowledges every restore failure in the group', () => {
    const errors = sevenRestoreFailures();
    const m = mount(errors);
    m.press('restore-failure-dismiss-all');
    expect(m.onDismissError.mock.calls.map((c) => c[0])).toEqual(errors.map((e) => e.id));
    const dismissed = getBannerAcks().dismissed;
    for (const e of errors) expect(dismissed[restoreFailureAckKey(e)!]).toBe(true);
    // Delivered again on a reconnect (new ids, same sessions and text): still hidden.
    m.update(errors.map((e) => ({ ...e, id: `${e.id}-again` })));
    expect(m.tree.toJSON()).toBeNull();
  });

  it('collapses identical server errors into one banner with a count', () => {
    const errors = [err('Rate limited'), err('Rate limited'), err('Rate limited')];
    const m = mount(errors);
    expect(m.all('server-error-banner')).toHaveLength(1);
    expect(m.text(m.one('server-error-count'))).toBe('×3');
    m.press('server-error-dismiss');
    expect(m.onDismissError.mock.calls.map((c) => c[0])).toEqual(errors.map((e) => e.id));
    // Not a restore failure: nothing is acknowledged on the device.
    expect(getBannerAcks().dismissed).toEqual({});
  });

  it('shows at most two banners; the rest sit behind "+N more", which reveals them', () => {
    const m = mount([err('one'), err('two'), err('three'), ...sevenRestoreFailures(), err('four')]);
    expect(m.all('server-error-banner').length + m.all('restore-failure-summary').length).toBe(2);
    expect(m.text(m.one('server-error-more'))).toBe('+3 more');
    m.press('server-error-more');
    expect(m.all('server-error-banner').length + m.all('restore-failure-summary').length).toBe(5);
    expect(m.one('server-error-more')).toBeNull();
    m.press('server-error-fewer');
    expect(m.all('server-error-banner').length + m.all('restore-failure-summary').length).toBe(2);
  });

  it('keeps an older unrecoverable error visible behind two newer recoverable ones', () => {
    const m = mount([err('fatal', { recoverable: false }), err('minor 1'), err('minor 2')]);
    const texts = m.all('server-error-text').map((n) => m.text(n));
    expect(texts).toContain('fatal');
    expect(m.text(m.one('server-error-more'))).toBe('+1 more');
    // Nothing hidden is unrecoverable, so the control stays quiet.
    expect(m.one('server-error-more')!.props.accessibilityLabel).toBe('Show 1 more notice');
  });

  it('gives "+N more" an error cue when a hidden group is unrecoverable', () => {
    const m = mount([
      err('fatal 1', { recoverable: false }),
      err('fatal 2', { recoverable: false }),
      err('fatal 3', { recoverable: false }),
      err('minor'),
    ]);
    const more = m.one('server-error-more')!;
    expect(more.props.accessibilityLabel).toBe('Show 2 more notices, including an error that needs attention');
    const flat = StyleSheet.flatten(m.one('server-error-more-text')!.props.style);
    expect(flat.color).toBe(COLORS.accentRed);
    const quiet = mount([err('a'), err('b'), err('c')]);
    expect(StyleSheet.flatten(quiet.one('server-error-more-text')!.props.style).color).not.toBe(COLORS.accentRed);
  });

  it('clips a long message to two lines and expands it on tap', () => {
    const long = `Something failed: ${'x'.repeat(300)}`;
    const m = mount([err(long)]);
    const textNode = () => m.tree.root.findAll((x) => x.props.testID === 'server-error-text' && x.type === Text)[0];
    expect(textNode().props.numberOfLines).toBe(2);
    m.press('server-error-message');
    expect(textNode().props.numberOfLines).toBeUndefined();
    expect(m.one('server-error-message')!.props.accessibilityState).toEqual({ expanded: true });
  });

  it('every control is a labelled button of at least 44pt', () => {
    const m = mount([err('a'), err('b'), err('c'), ...sevenRestoreFailures()]);
    const ids = ['restore-failure-view', 'restore-failure-dismiss-all', 'server-error-dismiss', 'server-error-message', 'server-error-more'];
    for (const id of ids) {
      const node = m.one(id);
      expect([id, node !== null]).toEqual([id, true]);
      expect(node!.props.accessibilityRole).toBe('button');
      expect(typeof node!.props.accessibilityLabel).toBe('string');
      const s = minSize(node!);
      expect([id, (s.minHeight ?? 0) >= 44]).toEqual([id, true]);
      if (id !== 'server-error-message') expect([id, (s.minWidth ?? 0) >= 44]).toEqual([id, true]);
    }
  });

  it('renders nothing with no errors', () => {
    expect(mount([]).tree.toJSON()).toBeNull();
  });
});
