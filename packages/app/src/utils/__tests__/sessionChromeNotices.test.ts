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

  it('bounds a long server-supplied mode text in the screen-reader label', () => {
    const s = summarizeChromeItems(shownChromeItems(fixture()));
    const label = noticesAccessibilityLabel(s, false, ['x'.repeat(200)]);
    expect(label).toBe(`3 notices · 5 sessions could not be restored. Permission mode: ${'x'.repeat(39)}…. Collapsed`);
    expect(noticesAccessibilityLabel(s, false, ['Auto'])).toContain('Permission mode: Auto. Collapsed');
  });

  it('cuts the mode text on code points and keeps the label on one line', () => {
    const s = summarizeChromeItems(shownChromeItems(fixture()));
    // The emoji straddles the cut (UTF-16 units 38-39).
    const label = noticesAccessibilityLabel(s, false, [`${'x'.repeat(38)}😀${'y'.repeat(20)}`]);
    expect(label).toBe(`3 notices · 5 sessions could not be restored. Permission mode: ${'x'.repeat(38)}😀…. Collapsed`);
    expect(label).toBe(Array.from(label).join(''));
    expect(label).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(label).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(label.endsWith('. Collapsed')).toBe(true);
    const multi = noticesAccessibilityLabel(s, true, ['Auto\n  accept\r\nedits']);
    expect(multi).not.toMatch(/[\r\n]/);
    expect(multi).toContain('Permission mode: Auto accept edits. Expanded');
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

import {
  buildChromeItems,
  foldedBadges,
  reconnectNoticeLabel,
  sessionChromeItemFacts,
  type ChromeFactsInput,
  type ChromeItemId,
  type ChromeItemPart,
} from '../sessionChromeNotices';

/**
 * #9906 — SessionScreen's real declarations: the facts come from sessionChromeItemFacts
 * with plain inputs, and only the listed ids show (the screen's `when`). So the ranking
 * below is the one the bar shows, not a stand-in list's.
 */
const quiet: ChromeFactsInput = {
  permissionModeBadge: null,
  folderTrustStrip: null,
  connectionPhase: 'connected',
  reconnectText: 'Reconnecting...',
  queuedMessageCount: 0,
  containerReattachError: false,
  serverErrorGroups: [],
  notificationsNotice: null,
  backgroundBusySessions: [],
  timeoutSessionName: null,
  devPreviewCount: 0,
  webTaskCount: 0,
};

const part = (when: boolean): ChromeItemPart => ({ when, render: () => null });

function screenSummary(input: Partial<ChromeFactsInput>, showing: ChromeItemId[]) {
  const facts = sessionChromeItemFacts({ ...quiet, ...input });
  const parts = Object.fromEntries(
    facts.map((f) => [f.id, part(showing.includes(f.id))]),
  ) as Record<ChromeItemId, ChromeItemPart>;
  return summarizeChromeItems(shownChromeItems(buildChromeItems(facts, parts)));
}

describe('sessionChromeItemFacts: what the bar names on the real declarations', () => {
  it('untrusted folder + LAN: names the folder as an action', () => {
    const s = screenSummary({ folderTrustStrip: 'untrusted' }, ['folder-trust', 'lan-warning']);
    expect(s.text).toBe('2 notices · Action needed: Project settings not loaded');
    expect(noticesTone(s)).toBe('action');
  });

  it('stopped + LAN: names the stopped session, not the LAN warning', () => {
    const s = screenSummary({}, ['stopped', 'lan-warning']);
    expect(s.top?.id).toBe('stopped');
    expect(s.text).toBe('2 notices · Session stopped');
    // At least a warning, whichever order the two are listed in.
    expect(['error', 'action', 'warning']).toContain(s.top?.severity);
  });

  it('explains the message problem in the collapsed bar and its spoken label', () => {
    const s = screenSummary({}, ['stdin-disabled', 'lan-warning']);
    expect(s.text).toBe('2 notices · Action needed: Session can’t receive messages');
    expect(noticesAccessibilityLabel(s, false)).toBe(`${s.text}. Collapsed`);
  });

  it('observer + LAN: another device driving needs action (it has a take-over)', () => {
    const s = screenSummary({}, ['observer', 'lan-warning']);
    expect(s.text).toBe('2 notices · Action needed: Another device is driving');
    expect(noticesTone(s)).toBe('action');
  });

  it('reconnecting with 3 queued: the label carries the unsent count', () => {
    const s = screenSummary(
      { connectionPhase: 'reconnecting', reconnectText: 'Reconnecting (attempt 2)...', queuedMessageCount: 3 },
      ['reconnect', 'background-progress'],
    );
    expect(s.top?.id).toBe('reconnect');
    expect(s.top?.label).toBe('Reconnecting (attempt 2)... (3 unsent queued)');
    expect(reconnectNoticeLabel('Reconnecting...', 0)).toBe('Reconnecting...');
    expect(reconnectNoticeLabel('Reconnecting...', 1)).toBe('Reconnecting... (1 unsent queued)');
  });

  it('unrecoverable error + untrusted folder: names the error and still says action is needed', () => {
    const s = screenSummary(
      { folderTrustStrip: 'untrusted', serverErrorGroups: [{ message: 'Daemon lost its state file', recoverable: false }] },
      ['folder-trust', 'server-errors'],
    );
    expect(s.text).toBe('2 notices · Error: Daemon lost its state file · action needed');
    expect(noticesTone(s)).toBe('error');
  });

  it('server down is an error; plain reconnecting is a warning', () => {
    expect(screenSummary({ connectionPhase: 'server_down', reconnectText: 'Server appears to be down' }, ['reconnect', 'lan-warning']).text)
      .toBe('2 notices · Error: Server appears to be down');
    expect(screenSummary({ connectionPhase: 'reconnecting' }, ['reconnect', 'lan-warning']).top?.severity).toBe('warning');
  });

  it('keeps the folder-trust strip before the error, notification and reconnect banners, controls as controls', () => {
    const ids = sessionChromeItemFacts(quiet).map((f) => f.id);
    const at = (id: ChromeItemId) => ids.indexOf(id);
    for (const later of ['server-errors', 'session-notifications', 'reconnect'] as const) {
      expect(at('folder-trust')).toBeLessThan(at(later));
    }
    expect(new Set(ids).size).toBe(ids.length);
    const controls = sessionChromeItemFacts(quiet).filter((f) => f.kind === 'control').map((f) => f.id);
    expect(controls).toEqual(['settings', 'pr-preview']);
  });

  it('declares every ChromeItemId, in render order', () => {
    expect(sessionChromeItemFacts(quiet).map((f) => f.id)).toEqual([
      'settings',
      'folder-trust',
      'cached-session',
      'reconnect',
      'crashed',
      'container-lost',
      'stopped',
      'server-errors',
      'lan-warning',
      'session-notifications',
      'background-progress',
      'stdin-disabled',
      'observer',
      'cost-threshold',
      'session-timeout',
      'pr-preview',
      'web-tasks',
    ] satisfies ChromeItemId[]);
  });

  it('names the restore summary (most sessions) over a newer repeated warning, and an unrecoverable group over both', () => {
    const push = { message: 'Push token rejected by the relay', recoverable: true, count: 2 };
    const restore = { message: '5 sessions could not be restored', recoverable: true, count: 5 };
    expect(screenSummary({ serverErrorGroups: [push, restore] }, ['server-errors']).text).toBe('2 notices · 5 sessions could not be restored');
    // Equal weight: the newest (first) group.
    expect(screenSummary({ serverErrorGroups: [push, { ...restore, count: 2 }] }, ['server-errors']).top?.label).toBe(push.message);
    const fatal = { message: 'Daemon lost its state file', recoverable: false, count: 1 };
    expect(screenSummary({ serverErrorGroups: [push, restore, fatal] }, ['server-errors']).text).toBe('3 notices · Error: Daemon lost its state file');
  });

  it('carries the non-default permission mode on the settings item only', () => {
    const facts = sessionChromeItemFacts({ ...quiet, permissionModeBadge: 'Auto' });
    expect(facts.filter((f) => f.foldedBadge).map((f) => [f.id, f.foldedBadge])).toEqual([['settings', 'Auto']]);
  });
});

describe('foldedBadges / the label with a badge', () => {
  it('shows badges of shown items only while folded, and reads them before the state', () => {
    const items = shownChromeItems([
      spec({ id: 'settings', kind: 'control', severity: 'status', foldedBadge: 'Auto' }),
      spec({ id: 'hidden', when: false, foldedBadge: 'Plan' }),
      spec({ id: 'a', severity: 'warning', label: 'A' }),
      spec({ id: 'b', severity: 'warning', label: 'B' }),
    ]);
    expect(foldedBadges(items, true)).toEqual(['Auto']);
    expect(foldedBadges(items, false)).toEqual([]);
    const s = summarizeChromeItems(items);
    expect(noticesAccessibilityLabel(s, false, ['Auto'])).toBe('2 notices · A. Permission mode: Auto. Collapsed');
    expect(noticesAccessibilityLabel(s, false, [])).toBe('2 notices · A. Collapsed');
  });
});
