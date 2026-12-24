/**
 * #9906 — the chrome item list behind the phone's notices bar: which items show, what
 * the bar counts and names, how severity reads without colour, and when the bar is used.
 */
import {
  mountedChromeItems,
  noticesAccessibilityLabel,
  noticesTone,
  shouldUseNoticesBar,
  shownChromeItems,
  summarizeChromeItems,
  type ChromeItemSpec,
} from '../sessionChromeNotices';

const spec = (over: Partial<ChromeItemSpec> & Pick<ChromeItemSpec, 'id'>): ChromeItemSpec => ({
  kind: 'notice',
  severity: 'info',
  label: over.id,
  when: true,
  render: () => null,
  ...over,
});

/** The issue's fixture: settings and preview controls, 5 restore failures, 2 busy background sessions. */
const fixture = (): ChromeItemSpec[] => [
  spec({ id: 'settings', kind: 'control', severity: 'status', label: 'Session settings' }),
  spec({ id: 'folder-trust', when: false, keepMounted: true, label: 'Project settings trusted' }),
  spec({ id: 'server-errors', severity: 'warning', label: '5 sessions could not be restored' }),
  spec({ id: 'background-progress', label: '2 sessions working', rows: 2 }),
  spec({ id: 'pr-preview', kind: 'control', severity: 'status', label: 'Preview' }),
];

describe('shownChromeItems / mountedChromeItems', () => {
  it('keeps the shown items in declared order and resolves rows (default 1, never below 1)', () => {
    const shown = shownChromeItems([spec({ id: 'a' }), spec({ id: 'b', when: false }), spec({ id: 'c', rows: 0 }), spec({ id: 'd', rows: 3 })]);
    expect(shown.map((i) => [i.id, i.rows])).toEqual([['a', 1], ['c', 1], ['d', 3]]);
  });

  it('mounts a hidden keep-mounted item but does not show it', () => {
    const specs = fixture();
    expect(shownChromeItems(specs).map((i) => i.id)).not.toContain('folder-trust');
    expect(mountedChromeItems(specs).map((i) => i.id)).toContain('folder-trust');
    expect(mountedChromeItems([spec({ id: 'gone', when: false })])).toEqual([]);
  });
});

describe('summarizeChromeItems', () => {
  it('counts notices by rows, leaves controls out of the count and names the most urgent notice', () => {
    const s = summarizeChromeItems(shownChromeItems(fixture()));
    expect(s.noticeCount).toBe(3);
    expect(s.totalRows).toBe(5);
    expect(s.top?.id).toBe('server-errors');
    expect(s.text).toBe('3 notices · 5 sessions could not be restored');
    expect(s.hasError || s.hasAction).toBe(false);
    expect(noticesTone(s)).toBe('neutral');
  });

  it('spells out an error, leads with it and uses the error tone', () => {
    const s = summarizeChromeItems(shownChromeItems([
      ...fixture(),
      spec({ id: 'crashed', severity: 'error', label: 'Session crashed' }),
    ]));
    expect(s.top?.id).toBe('crashed');
    expect(s.text).toBe('4 notices · Error: Session crashed');
    expect(noticesTone(s)).toBe('error');
  });

  it('names an action ahead of warnings, with "Action needed:"', () => {
    const s = summarizeChromeItems(shownChromeItems([
      ...fixture(),
      spec({ id: 'folder-trust-untrusted', severity: 'action', label: 'Project settings not loaded' }),
    ]));
    expect(s.text).toBe('4 notices · Action needed: Project settings not loaded');
    expect(noticesTone(s)).toBe('action');
  });

  it('never hides an action behind a named error: the bar says action is needed', () => {
    const s = summarizeChromeItems(shownChromeItems([
      spec({ id: 'untrusted', severity: 'action', label: 'Project settings not loaded' }),
      spec({ id: 'down', severity: 'error', label: 'Server appears to be down' }),
    ]));
    expect(s.text).toBe('2 notices · Error: Server appears to be down · action needed');
  });

  it('names the earlier item on a severity tie, and a single notice reads "1 notice"', () => {
    const s = summarizeChromeItems(shownChromeItems([spec({ id: 'first', severity: 'warning' }), spec({ id: 'second', severity: 'warning' })]));
    expect(s.top?.id).toBe('first');
    expect(summarizeChromeItems(shownChromeItems([spec({ id: 'only', label: 'Session stopped' })])).text).toBe('1 notice · Session stopped');
  });

  it('names the controls when there are no notices', () => {
    const s = summarizeChromeItems(shownChromeItems(fixture().filter((i) => i.kind === 'control')));
    expect(s.top).toBeNull();
    expect(s.noticeCount).toBe(0);
    expect(s.text).toBe('Session settings · Preview');
  });

  it('reads the count, the named item and the state to a screen reader', () => {
    const s = summarizeChromeItems(shownChromeItems(fixture()));
    expect(noticesAccessibilityLabel(s, false)).toBe('3 notices · 5 sessions could not be restored. Collapsed');
    expect(noticesAccessibilityLabel(s, true)).toBe('3 notices · 5 sessions could not be restored. Expanded');
  });
});

describe('shouldUseNoticesBar', () => {
  const summary = (noticeCount: number, totalRows: number) => ({ noticeCount, totalRows });

  it('folds on a phone when there is more than one notice row', () => {
    expect(shouldUseNoticesBar({ compact: true, summary: summary(3, 5), overviewOpen: false })).toBe(true);
    expect(shouldUseNoticesBar({ compact: true, summary: summary(2, 2), overviewOpen: false })).toBe(true);
  });

  it('keeps a single notice inline, controls or not', () => {
    expect(shouldUseNoticesBar({ compact: true, summary: summary(1, 1), overviewOpen: false })).toBe(false);
    expect(shouldUseNoticesBar({ compact: true, summary: summary(1, 3), overviewOpen: false })).toBe(false);
    expect(shouldUseNoticesBar({ compact: true, summary: summary(1, 1), overviewOpen: true })).toBe(false);
  });

  it('keeps controls inline unless the overview is open, when anything over one row folds', () => {
    expect(shouldUseNoticesBar({ compact: true, summary: summary(0, 2), overviewOpen: false })).toBe(false);
    expect(shouldUseNoticesBar({ compact: true, summary: summary(0, 2), overviewOpen: true })).toBe(true);
    expect(shouldUseNoticesBar({ compact: true, summary: summary(1, 3), overviewOpen: true })).toBe(true);
  });

  it('never folds on a wide layout', () => {
    expect(shouldUseNoticesBar({ compact: false, summary: summary(5, 9), overviewOpen: false })).toBe(false);
    expect(shouldUseNoticesBar({ compact: false, summary: summary(5, 9), overviewOpen: true })).toBe(false);
  });
});
