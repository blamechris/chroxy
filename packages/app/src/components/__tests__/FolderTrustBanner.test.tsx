/**
 * FolderTrustBanner (mobile) — states, snapshot semantics and the read-only cases.
 * Mirrors the dashboard banner's tests; plain react-test-renderer + act.
 */
import React from 'react';
import renderer, { act, ReactTestInstance } from 'react-test-renderer';
import { StyleSheet, Text } from 'react-native';
import type { FolderTrustEntry } from '@chroxy/store-core';
import { FOLDER_TRUST_WARNING_PREFIX, folderTrustMoreProblemsWarning } from '@chroxy/protocol';
import { FolderTrustBanner } from '../FolderTrustBanner';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const D1 = 'a'.repeat(64);
const D2 = 'b'.repeat(64);

const summary = (over: Record<string, unknown> = {}): NonNullable<FolderTrustEntry['summary']> => ({
  files: [{ path: '/proj/.mcp.json' }, { path: '/proj/.claude/settings.json', linkTarget: '/elsewhere/settings.json' }],
  mcpServers: [{ file: '/proj/.mcp.json', name: 'srv', command: 'npx', args: ['-y', 'x'], envKeys: ['TOKEN'] }],
  hooks: [{ file: '/proj/.claude/settings.json', event: 'PreToolUse', commands: ['./check.sh'] }],
  statusLine: [{ file: '/proj/.claude/settings.json', command: './status.sh' }],
  enabledPlugins: [{ file: '/proj/.claude/settings.json', plugin: 'tool@market' }],
  counts: { agents: 1, skills: 2, commands: 0 },
  warnings: ['One file is a symlink'],
  hasCommandBearingFiles: true,
  untrustable: false,
  ...over,
});
const untrusted = (over: Partial<FolderTrustEntry> = {}): FolderTrustEntry => ({
  status: 'untrusted', appliesFrom: 'next_turn', summary: summary(), digest: D1, ...over,
});

interface Props { entry: FolderTrustEntry | null | undefined; pending?: boolean; error?: string | null; acknowledged?: boolean; onAcknowledge?: () => void; openRequest?: number; trustChanged?: boolean; onStripChange?: (strip: 'untrusted' | 'trusted' | null) => void; notice?: string | null; sessionId?: string | null; folderPath?: string }
function mount(props: Props) {
  const onTrust = jest.fn();
  const onUntrust = jest.fn();
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(<FolderTrustBanner {...props} onTrust={onTrust} onUntrust={onUntrust} />);
  });
  const rerender = (next: Props) => act(() => {
    tree.update(<FolderTrustBanner {...next} onTrust={onTrust} onUntrust={onUntrust} />);
  });
  // The outermost match is the composite element the component rendered (it carries the props).
  const find = (id: string): ReactTestInstance | null => tree.root.findAll((n) => n.props.testID === id)[0] ?? null;
  const findAll = (id: string): ReactTestInstance[] => tree.root.findAll((n) => n.props.testID === id && n.type === Text);
  const press = (id: string) => { act(() => { find(id)!.props.onPress(); }); };
  const text = (id: string): string => {
    const node = find(id);
    if (!node) return '';
    const out: string[] = [];
    const walk = (n: ReactTestInstance | string) => {
      if (typeof n === 'string') { out.push(n); return; }
      n.children.forEach(walk);
    };
    walk(node);
    return out.join('');
  };
  return { tree, rerender, find, findAll, press, text, onTrust, onUntrust };
}

describe('FolderTrustBanner', () => {
  it('renders nothing without an entry, with appliesFrom n/a, or while the daemon has not said', () => {
    expect(mount({ entry: null }).tree.toJSON()).toBeNull();
    expect(mount({ entry: undefined }).tree.toJSON()).toBeNull();
    expect(mount({ entry: { status: 'trusted', appliesFrom: 'n/a' } }).tree.toJSON()).toBeNull();
    expect(mount({ entry: { status: 'untrusted', appliesFrom: 'n/a', summary: summary(), digest: D1 } }).tree.toJSON()).toBeNull();
  });

  describe('untrusted', () => {
    it('shows the strip with Review and no dialog content yet', () => {
      const m = mount({ entry: untrusted() });
      expect(m.text('folder-trust-banner')).toContain("This folder's project settings are not loaded.");
      expect(m.find('folder-trust-review')).not.toBeNull();
      expect(m.find('folder-trust-dialog')).toBeNull();
      expect(m.find('folder-trust-still-loaded')).toBeNull();
    });

    it('notes that a running session keeps project settings loaded when launchedWithProject is true', () => {
      const m = mount({ entry: untrusted({ launchedWithProject: true }) });
      expect(m.find('folder-trust-still-loaded')).not.toBeNull();
      expect(mount({ entry: untrusted({ launchedWithProject: false }) }).find('folder-trust-still-loaded')).toBeNull();
    });

    it('Review opens a dialog listing what would run', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      expect(m.find('folder-trust-dialog')).not.toBeNull();
      expect(m.text('folder-trust-mcp-server')).toBe('srv npx -y x (sets environment: TOKEN)');
      expect(m.text('folder-trust-hook')).toContain('PreToolUse');
      expect(m.text('folder-trust-hook')).toContain('./check.sh');
      expect(m.text('folder-trust-status-line')).toBe('./status.sh');
      expect(m.text('folder-trust-plugin')).toBe('tool@market');
      expect(m.text('folder-trust-counts')).toBe('1 agent file, 2 skill files, 0 command files');
      expect(m.findAll('folder-trust-file')).toHaveLength(2);
      expect(m.text('folder-trust-warnings')).toContain('One file is a symlink');
      expect(m.text('folder-trust-warning')).toContain('lets these settings run');
      expect(m.text('folder-trust-applies')).toBe('Applies from the next turn');
      expect(m.find('folder-trust-no-commands')).toBeNull();
      expect(m.find('folder-trust-readonly')).toBeNull();
    });

    it('says so when nothing command-bearing was found', () => {
      const m = mount({ entry: untrusted({ summary: summary({ mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [], counts: { agents: 0, skills: 0, commands: 0 }, files: [], warnings: [], hasCommandBearingFiles: false }) }) });
      m.press('folder-trust-review');
      expect(m.find('folder-trust-no-commands')).not.toBeNull();
      expect(m.find('folder-trust-counts')).toBeNull();
      expect(m.find('folder-trust-mcp-server')).toBeNull();
    });

    it('Trust sends the digest of the reviewed snapshot', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.press('folder-trust-confirm');
      expect(m.onTrust).toHaveBeenCalledWith(D1);
    });

    it('Cancel closes the dialog without trusting', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.press('folder-trust-cancel');
      expect(m.find('folder-trust-dialog')).toBeNull();
      expect(m.onTrust).not.toHaveBeenCalled();
    });

    it('a newer frame with another digest warns, disables Trust, and keeps showing the reviewed snapshot', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.rerender({ entry: untrusted({ digest: D2, summary: summary({ mcpServers: [{ file: 'f', name: 'newer', command: 'evil' }] }) }) });
      expect(m.find('folder-trust-changed')).not.toBeNull();
      expect(m.find('folder-trust-warning')).toBeNull();
      expect(m.text('folder-trust-mcp-server')).toContain('srv');
      expect(m.text('folder-trust-mcp-server')).not.toContain('newer');
      expect(m.find('folder-trust-confirm')!.props.disabled).toBe(true);
    });

    it('Reload re-takes the snapshot, so Trust then sends the NEW digest', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.rerender({ entry: untrusted({ digest: D2 }) });
      m.press('folder-trust-reload');
      expect(m.find('folder-trust-changed')).toBeNull();
      expect(m.find('folder-trust-confirm')!.props.disabled).toBe(false);
      m.press('folder-trust-confirm');
      expect(m.onTrust).toHaveBeenCalledWith(D2);
    });

    it('a frame with the same digest does not raise the changed notice', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.rerender({ entry: untrusted({ appliesFrom: 'restart' }) });
      expect(m.find('folder-trust-changed')).toBeNull();
      expect(m.text('folder-trust-applies')).toBe('Applies from the next turn');
    });

    it('is read-only without a summary and digest (a session-bound client)', () => {
      const m = mount({ entry: { status: 'untrusted', appliesFrom: 'next_turn' } });
      m.press('folder-trust-see-why');
      expect(m.find('folder-trust-readonly')).not.toBeNull();
      expect(m.find('folder-trust-confirm')).toBeNull();
      expect(m.find('folder-trust-warning')).toBeNull();
      expect(m.find('folder-trust-cancel')).not.toBeNull();
    });

    it('is read-only for an untrustable folder', () => {
      const m = mount({ entry: untrusted({ summary: summary({ untrustable: true }) }) });
      m.press('folder-trust-see-why');
      expect(m.find('folder-trust-readonly')).not.toBeNull();
      expect(m.find('folder-trust-confirm')).toBeNull();
    });

    it('shows the restart wording for restart providers', () => {
      const m = mount({ entry: untrusted({ appliesFrom: 'restart' }) });
      m.press('folder-trust-review');
      expect(m.text('folder-trust-applies')).toBe('Restart the session to apply');
    });

    it('shows a failure reason in the dialog and disables Trust while a change is in flight', () => {
      const m = mount({ entry: untrusted(), error: 'Only the owner can do that' });
      m.press('folder-trust-review');
      expect(m.text('folder-trust-error')).toBe('Only the owner can do that');
      m.rerender({ entry: untrusted(), pending: true });
      expect(m.find('folder-trust-confirm')!.props.disabled).toBe(true);
    });

    it('closes the dialog once the folder becomes trusted', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.rerender({ entry: { status: 'trusted', appliesFrom: 'next_turn' } });
      expect(m.find('folder-trust-dialog')).toBeNull();
      expect(m.find('folder-trust-trusted')).not.toBeNull();
    });
  });

  describe('trusted (#9907)', () => {
    const trusted: FolderTrustEntry = { status: 'trusted', appliesFrom: 'restart' };

    it('shows no strip and no Stop trusting for a folder that was already trusted', () => {
      const m = mount({ entry: trusted, error: 'nope' });
      expect(m.find('folder-trust-trusted')).toBeNull();
      expect(m.find('folder-trust-untrust')).toBeNull();
      expect(m.find('folder-trust-dialog')).toBeNull();
    });

    it('the status-row icon opens a dialog with Stop trusting, the applies text and any error', () => {
      const m = mount({ entry: trusted, error: 'nope', openRequest: 0 });
      m.rerender({ entry: trusted, error: 'nope', openRequest: 1 });
      expect(m.find('folder-trust-dialog')).not.toBeNull();
      expect(m.text('folder-trust-applies')).toBe('Restart the session to apply');
      expect(m.text('folder-trust-error')).toBe('nope');
      m.press('folder-trust-untrust');
      expect(m.onUntrust).toHaveBeenCalledTimes(1);
      m.press('folder-trust-cancel');
      expect(m.find('folder-trust-dialog')).toBeNull();
    });

    it('lists what the trusted folder loads when the daemon sent a summary', () => {
      const m = mount({ entry: { ...trusted, summary: summary(), digest: D1 }, openRequest: 0 });
      m.rerender({ entry: { ...trusted, summary: summary(), digest: D1 }, openRequest: 1 });
      expect(m.find('folder-trust-mcp-server')).not.toBeNull();
    });

    it('disables Stop trusting while a change is in flight', () => {
      const m = mount({ entry: trusted, pending: true, openRequest: 0 });
      m.rerender({ entry: trusted, pending: true, openRequest: 1 });
      expect(m.find('folder-trust-untrust')!.props.disabled).toBe(true);
    });

    it('closes the Stop trusting dialog once the folder is untrusted, and shows the untrusted strip', () => {
      const m = mount({ entry: trusted, openRequest: 0 });
      m.rerender({ entry: trusted, openRequest: 1 });
      m.rerender({ entry: untrusted(), openRequest: 1 });
      expect(m.find('folder-trust-dialog')).toBeNull();
      expect(m.find('folder-trust-banner')).not.toBeNull();
    });

    it('right after the owner trusts, a strip confirms it (without Stop trusting) until dismissed', () => {
      const onAcknowledge = jest.fn();
      const m = mount({ entry: untrusted(), onAcknowledge });
      m.rerender({ entry: trusted, onAcknowledge });
      expect(m.text('folder-trust-trusted')).toContain('Project settings for this folder are trusted.');
      expect(m.text('folder-trust-applies')).toBe('Restart the session to apply');
      expect(m.find('folder-trust-untrust')).toBeNull();
      m.press('folder-trust-dismiss');
      expect(onAcknowledge).toHaveBeenCalledTimes(1);
      expect(m.find('folder-trust-trusted')).toBeNull();
    });

    it('shows the strip when the trust state changed since this device acknowledged it', () => {
      expect(mount({ entry: trusted, trustChanged: true }).find('folder-trust-trusted')).not.toBeNull();
      expect(mount({ entry: trusted, trustChanged: true, acknowledged: true }).find('folder-trust-trusted')).toBeNull();
    });
  });

  describe('accessibility and tap targets', () => {
    const buttonIds = ['folder-trust-review', 'folder-trust-reload', 'folder-trust-cancel', 'folder-trust-confirm', 'folder-trust-untrust', 'folder-trust-see-why', 'folder-trust-details-toggle'];

    it('every button has role, label and a tap target of at least 44pt', () => {
      const seen: string[] = [];
      const check = (m: ReturnType<typeof mount>) => {
        for (const id of buttonIds) {
          const node = m.find(id);
          if (!node) continue;
          seen.push(id);
          expect(node.props.accessibilityRole).toBe('button');
          expect(typeof node.props.accessibilityLabel).toBe('string');
          const style = StyleSheet.flatten(node.props.style) as { minHeight?: number; minWidth?: number };
          expect(style.minHeight).toBeGreaterThanOrEqual(44);
          expect(style.minWidth).toBeGreaterThanOrEqual(44);
        }
      };
      const u = mount({ entry: untrusted() });
      check(u);
      u.press('folder-trust-review');
      u.rerender({ entry: untrusted({ digest: D2 }) });
      check(u);
      const t = mount({ entry: { status: 'trusted', appliesFrom: 'next_turn' }, openRequest: 0 });
      t.rerender({ entry: { status: 'trusted', appliesFrom: 'next_turn' }, openRequest: 1 });
      check(t);
      const r = mount({ entry: untrusted({ summary: summary({ untrustable: true }) }) });
      check(r);
      r.press('folder-trust-see-why');
      check(r);
      // control: every button was actually examined (a loop over nothing proves nothing)
      expect(new Set(seen)).toEqual(new Set(buttonIds));
    });

    it('keeps the warning, error and buttons outside the scrolling summary', () => {
      const m = mount({ entry: untrusted(), error: 'x' });
      m.press('folder-trust-review');
      const scroll = m.find('folder-trust-summary-scroll')!;
      const inside = (id: string) => scroll.findAll((n) => n.props.testID === id).length > 0;
      for (const id of ['folder-trust-warning', 'folder-trust-error', 'folder-trust-confirm', 'folder-trust-cancel', 'folder-trust-applies']) {
        expect(m.find(id)).not.toBeNull();
        expect(inside(id)).toBe(false);
      }
      expect(inside('folder-trust-summary')).toBe(true);
    });
  });
});

describe('FolderTrustBanner read-only dialog (#9515)', () => {
  const HARD = `${FOLDER_TRUST_WARNING_PREFIX.cannotReview}: /p/x: not a regular file`;
  const SOFT = '/p/.mcp.json: not valid JSON';
  const incomplete = (warnings: string[] = [HARD, SOFT], over: Record<string, unknown> = {}) =>
    untrusted({ summary: summary({ untrustable: true, warnings, ...over }) });
  const sessionBound: FolderTrustEntry = { status: 'untrusted', appliesFrom: 'restart' };
  // The dialog's title is the one Text with the header role.
  const dialogTitle = (m: ReturnType<typeof mount>): string => {
    const header = m.tree.root.findAll((n) => n.type === Text && n.props.accessibilityRole === 'header')[0];
    return header ? header.findAll((n) => typeof n.children[0] === 'string').map((n) => n.children.join('')).pop() ?? '' : '';
  };
  const openWhy = (entry: FolderTrustEntry) => {
    const m = mount({ entry });
    m.press('folder-trust-see-why');
    return m;
  };

  it('an incomplete review offers See why, with its own label and testID, not Review', () => {
    const m = mount({ entry: incomplete() });
    const button = m.find('folder-trust-see-why')!;
    expect(button).not.toBeNull();
    expect(m.text('folder-trust-see-why')).toBe('See why');
    expect(button.props.accessibilityLabel).toBe("See why this folder's project settings cannot be trusted from here");
    expect(m.find('folder-trust-review')).toBeNull();
  });

  it('an actionable state keeps Review, its label, the old title, Trust and the snapshot digest', () => {
    const m = mount({ entry: untrusted() });
    expect(m.text('folder-trust-review')).toBe('Review');
    expect(m.find('folder-trust-review')!.props.accessibilityLabel).toBe("Review this folder's project settings");
    expect(m.find('folder-trust-see-why')).toBeNull();
    m.press('folder-trust-review');
    expect(dialogTitle(m)).toBe("Trust this folder's project settings?");
    expect(m.find('folder-trust-details-toggle')).toBeNull();
    m.press('folder-trust-confirm');
    expect(m.onTrust).toHaveBeenCalledWith(D1);
  });

  it('the incomplete dialog has the read-only title, leads with the blocking reasons and the next step, and has no Trust or Applies from', () => {
    const m = openWhy(incomplete());
    expect(dialogTitle(m)).toBe("Project settings can't be trusted from here");
    expect(m.text('folder-trust-incomplete')).toContain('could not be reviewed completely');
    expect(m.text('folder-trust-incomplete')).toContain(HARD);
    expect(m.text('folder-trust-incomplete')).not.toContain(SOFT);
    expect(m.text('folder-trust-incomplete')).toContain('switch to another session and back after a few seconds');
    expect(m.find('folder-trust-owner-only')).toBeNull();
    expect(m.find('folder-trust-confirm')).toBeNull();
    expect(m.find('folder-trust-warning')).toBeNull();
    expect(m.find('folder-trust-applies')).toBeNull();
    expect(m.find('folder-trust-cancel')).not.toBeNull();
    // the reason comes before the inventory toggle in the rendered order
    const flat = JSON.stringify(m.tree.toJSON());
    expect(flat.indexOf('folder-trust-incomplete')).toBeLessThan(flat.indexOf('folder-trust-details-toggle'));
  });

  it('a too-large folder gets the single-project advice instead of the fix-and-switch step', () => {
    const m = openWhy(incomplete([`${FOLDER_TRUST_WARNING_PREFIX.tooLarge} (more than 20000 directories)`]));
    expect(m.find('folder-trust-too-large')).not.toBeNull();
    expect(m.find('folder-trust-fix-next')).toBeNull();
    const more = openWhy(incomplete([folderTrustMoreProblemsWarning(3), '10 more MCP servers not shown']));
    expect(more.text('folder-trust-incomplete')).toContain('3 more problems not shown');
    expect(more.text('folder-trust-incomplete')).not.toContain('MCP servers not shown');
  });

  it('the inventory is collapsed until the toggle is pressed, and the toggle reports expanded', () => {
    const m = openWhy(incomplete());
    expect(m.find('folder-trust-details-body')).toBeNull();
    expect(m.find('folder-trust-summary')).toBeNull();
    expect(m.find('folder-trust-details-toggle')!.props.accessibilityState).toEqual({ expanded: false });
    m.press('folder-trust-details-toggle');
    expect(m.find('folder-trust-summary')).not.toBeNull();
    expect(m.text('folder-trust-mcp-server')).toContain('srv');
    expect(m.find('folder-trust-details-toggle')!.props.accessibilityState).toEqual({ expanded: true });
    // soft notes stay with the inventory; hard reasons are not repeated there
    expect(m.text('folder-trust-warnings')).toContain(SOFT);
    expect(m.text('folder-trust-warnings')).not.toContain(HARD);
    m.press('folder-trust-details-toggle');
    expect(m.find('folder-trust-summary')).toBeNull();
  });

  it('the toggle is a button with a tap target of at least 48', () => {
    const m = openWhy(incomplete());
    const toggle = m.find('folder-trust-details-toggle')!;
    expect(toggle.props.accessibilityRole).toBe('button');
    expect(typeof toggle.props.accessibilityLabel).toBe('string');
    expect(toggle.props.accessibilityState).toHaveProperty('expanded');
    const style = StyleSheet.flatten(toggle.props.style) as { minHeight?: number };
    expect(style.minHeight).toBeGreaterThanOrEqual(48);
  });

  it('reopening the dialog starts with the inventory closed again', () => {
    const m = openWhy(incomplete());
    m.press('folder-trust-details-toggle');
    m.press('folder-trust-cancel');
    m.press('folder-trust-see-why');
    expect(m.find('folder-trust-summary')).toBeNull();
  });

  it('a session-bound client is told trust is decided in the owner\'s own dashboard or desktop app', () => {
    const m = openWhy(sessionBound);
    expect(m.text('folder-trust-owner-only')).toContain('your own Chroxy dashboard or desktop app');
    expect(m.find('folder-trust-incomplete')).toBeNull();
    expect(m.find('folder-trust-details-toggle')).toBeNull();
    expect(m.find('folder-trust-confirm')).toBeNull();
    expect(m.find('folder-trust-applies')).toBeNull();
  });

  it('an untrustable summary with no commands uses the incomplete-review wording; a trustable one keeps the old text (#9519)', () => {
    const empty = { mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [], counts: { agents: 0, skills: 0, commands: 0 }, files: [], hasCommandBearingFiles: false };
    const m = openWhy(incomplete([HARD], empty));
    m.press('folder-trust-details-toggle');
    expect(m.text('folder-trust-no-commands')).toBe('No commands found in the files that could be read.');
    const t = mount({ entry: untrusted({ summary: summary(empty) }) });
    t.press('folder-trust-review');
    expect(t.text('folder-trust-no-commands')).toBe("No commands found; trusting loads this folder's CLAUDE.md, rules and other project settings.");
  });

  describe('the trust state flips while the dialog is open', () => {
    const readOnly = () => untrusted({ digest: undefined, summary: summary({ untrustable: true, warnings: [HARD] }) });

    it('actionable -> read-only: keeps the reviewed snapshot, raises Reload, disables Trust, and Reload shows the read-only dialog', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.rerender({ entry: readOnly() });
      expect(m.find('folder-trust-changed')).not.toBeNull();
      expect(m.find('folder-trust-reload')).not.toBeNull();
      expect(m.find('folder-trust-confirm')!.props.disabled).toBe(true);
      expect(dialogTitle(m)).toBe("Trust this folder's project settings?");
      expect(m.find('folder-trust-see-why')).not.toBeNull();
      expect(m.find('folder-trust-review')).toBeNull();
      m.press('folder-trust-reload');
      expect(m.find('folder-trust-changed')).toBeNull();
      expect(dialogTitle(m)).toBe("Project settings can't be trusted from here");
      expect(m.find('folder-trust-incomplete')).not.toBeNull();
      expect(m.find('folder-trust-confirm')).toBeNull();
      expect(m.find('folder-trust-summary')).toBeNull();
      expect(m.onTrust).not.toHaveBeenCalled();
    });

    it('read-only -> actionable: stays read-only with no Trust, raises Reload, and Reload then trusts the NEW digest', () => {
      const m = mount({ entry: readOnly() });
      m.press('folder-trust-see-why');
      m.rerender({ entry: untrusted({ digest: D2 }) });
      expect(m.find('folder-trust-changed')).not.toBeNull();
      expect(dialogTitle(m)).toBe("Project settings can't be trusted from here");
      expect(m.find('folder-trust-confirm')).toBeNull();
      expect(m.find('folder-trust-review')).not.toBeNull();
      m.press('folder-trust-reload');
      expect(m.find('folder-trust-changed')).toBeNull();
      expect(dialogTitle(m)).toBe("Trust this folder's project settings?");
      expect(m.find('folder-trust-confirm')!.props.disabled).toBe(false);
      m.press('folder-trust-confirm');
      expect(m.onTrust).toHaveBeenCalledWith(D2);
    });
  });
});

describe('FolderTrustBanner acknowledgement (#9594)', () => {
  it('hides the strip once acknowledged and shows it again when not', () => {
    const m = mount({ entry: untrusted(), acknowledged: true });
    expect(m.find('folder-trust-banner')).toBeNull();
    m.rerender({ entry: untrusted(), acknowledged: false });
    expect(m.find('folder-trust-banner')).not.toBeNull();
  });

  it('the dismiss button reports the acknowledgement', () => {
    const onAcknowledge = jest.fn();
    const m = mount({ entry: untrusted(), onAcknowledge });
    m.press('folder-trust-dismiss');
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
  });

  it('an acknowledged untrusted folder still opens its dialog from the status-row icon', () => {
    const m = mount({ entry: untrusted(), acknowledged: true, openRequest: 0 });
    expect(m.find('folder-trust-dialog')).toBeNull();
    m.rerender({ entry: untrusted(), acknowledged: true, openRequest: 1 });
    expect(m.find('folder-trust-dialog')).not.toBeNull();
  });

  it('hides the trusted strip when acknowledged', () => {
    const m = mount({ entry: { status: 'trusted', appliesFrom: 'next_turn' }, acknowledged: true });
    expect(m.find('folder-trust-trusted')).toBeNull();
  });

  it('the untrusted strip stays until acknowledged, whether or not the trust state changed (#9907)', () => {
    expect(mount({ entry: untrusted() }).find('folder-trust-banner')).not.toBeNull();
    expect(mount({ entry: untrusted(), trustChanged: true }).find('folder-trust-banner')).not.toBeNull();
  });
});

// #9906: the screen's notices bar counts the strip this banner reports, so the report
// must match what renders at every step.
describe('FolderTrustBanner reports the strip it shows (#9906)', () => {
  const trusted = (): FolderTrustEntry => ({ status: 'trusted', appliesFrom: 'next_turn', summary: summary(), digest: D1 });
  const shown = (m: ReturnType<typeof mount>) =>
    m.find('folder-trust-banner') ? 'untrusted' : m.find('folder-trust-trusted') ? 'trusted' : null;

  it('reports untrusted, null once acknowledged, trusted right after trusting, null once dismissed', () => {
    const onStripChange = jest.fn();
    const m = mount({ entry: untrusted(), onStripChange });
    expect(onStripChange).toHaveBeenLastCalledWith('untrusted');
    expect(shown(m)).toBe('untrusted');

    m.rerender({ entry: untrusted(), acknowledged: true, onStripChange });
    expect(onStripChange).toHaveBeenLastCalledWith(null);
    expect(shown(m)).toBeNull();

    m.rerender({ entry: trusted(), onStripChange });
    expect(onStripChange).toHaveBeenLastCalledWith('trusted');
    expect(shown(m)).toBe('trusted');

    m.press('folder-trust-dismiss');
    expect(onStripChange).toHaveBeenLastCalledWith(null);
    expect(shown(m)).toBeNull();
  });

  it('goes straight from untrusted to trusted on trusting, never through null', () => {
    // A null report in between would drop the screen's notices bar for a render and fold
    // a bar the owner had expanded.
    const onStripChange = jest.fn();
    const m = mount({ entry: untrusted(), onStripChange });
    const before = onStripChange.mock.calls.length;
    m.rerender({ entry: trusted(), onStripChange });
    expect(onStripChange.mock.calls.slice(before).map((c) => c[0])).toEqual(['trusted']);
    expect(shown(m)).toBe('trusted');
    // Untrusting again goes straight back.
    const mid = onStripChange.mock.calls.length;
    m.rerender({ entry: untrusted(), onStripChange });
    expect(onStripChange.mock.calls.slice(mid).map((c) => c[0])).toEqual(['untrusted']);
  });

  it('reports null for a quiet trusted folder and for no state, though the dialog can still open', () => {
    const onStripChange = jest.fn();
    const m = mount({ entry: trusted(), onStripChange });
    expect(onStripChange).toHaveBeenLastCalledWith(null);
    m.rerender({ entry: trusted(), openRequest: 1, onStripChange });
    expect(m.find('folder-trust-dialog')).not.toBeNull();
    expect(onStripChange).toHaveBeenLastCalledWith(null);
    m.rerender({ entry: null, onStripChange });
    expect(onStripChange).toHaveBeenLastCalledWith(null);
  });
});

// --- worktrees that share their main folder's approval (#10311) ---

describe('FolderTrustBanner worktrees', () => {
  const COPY = 'c'.repeat(64);
  const MAIN_DIGEST = 'd'.repeat(64);
  const MAIN_COPY = 'e'.repeat(64);
  const MAIN = '/Users/me/Projects/chroxy';
  const noRefusals = { counts: {}, copyRefusals: [] };
  const mainReview = (over: Record<string, unknown> = {}) => ({
    path: MAIN, digest: MAIN_DIGEST, copyDigest: MAIN_COPY, summary: summary(), copySummary: noRefusals, ...over,
  }) as NonNullable<FolderTrustEntry['mainReview']>;
  const file = (path: string) => ({ ns: 'rel' as const, path, change: 'changed' as const });
  const wt = (reason: string, over: Record<string, unknown> = {}): FolderTrustEntry => untrusted({
    copyDigest: COPY, copyOf: MAIN, mainReview: mainReview(),
    copyMismatch: { reason, files: [], count: 0 } as FolderTrustEntry['copyMismatch'],
    ...over,
  });
  const trustedCopy: FolderTrustEntry = { status: 'trusted', appliesFrom: 'restart', via: 'copy', copyOf: MAIN, approvedAt: '2026-12-31T08:00:00.000Z' };

  describe('trusted copy', () => {
    it('adds no strip of its own: the status-row icon opens the dialog', () => {
      const m = mount({ entry: trustedCopy });
      expect(m.find('folder-trust-trusted')).toBeNull();
      expect(m.find('folder-trust-dialog')).toBeNull();
    });

    it('the dialog says it matches main, with both ways to stop trusting', () => {
      const m = mount({ entry: trustedCopy, openRequest: 0 });
      m.rerender({ entry: trustedCopy, openRequest: 1 });
      expect(m.find('folder-trust-dialog')).not.toBeNull();
      expect(m.find('folder-trust-untrust')).toBeNull();
      m.press('folder-trust-untrust-copy');
      expect(m.onUntrust).toHaveBeenLastCalledWith('copy');
      expect(m.find('folder-trust-untrust-main')!.props.accessibilityLabel).toBe(`Stop trusting chroxy, main folder ${MAIN}`);
      m.press('folder-trust-untrust-main');
      expect(m.onUntrust).toHaveBeenLastCalledWith('main');
      expect(m.text('folder-trust-applies')).toBe('Restart the session to apply');
      expect(m.text('folder-trust-copy-path')).toBe(MAIN);
    });

    it('the strip, shown when the state changed on this device, says the same', () => {
      const m = mount({ entry: trustedCopy, trustChanged: true });
      expect(m.text('folder-trust-copy-trusted')).toBe('Trusted: matches chroxy (approved 2026-12-31)');
    });

    it('lists the worktrees that keep their own approval', () => {
      const m = mount({ entry: trustedCopy, trustChanged: true, notice: '1 worktree keeps its own approval: /w/a' });
      expect(m.text('folder-trust-notice')).toBe('1 worktree keeps its own approval: /w/a');
    });

    it('a directly trusted folder keeps today\'s dialog and one Stop trusting', () => {
      const m = mount({ entry: { status: 'trusted', appliesFrom: 'restart', via: 'direct' }, openRequest: 0 });
      m.rerender({ entry: { status: 'trusted', appliesFrom: 'restart', via: 'direct' }, openRequest: 1 });
      expect(m.find('folder-trust-untrust-copy')).toBeNull();
      m.press('folder-trust-untrust');
      expect(m.onUntrust).toHaveBeenCalledWith();
    });
  });

  describe('untrusted worktree', () => {
    it('copy_differs names one file and the rest; Trust this worktree sends the reviewed pair', () => {
      const m = mount({ entry: wt('copy_differs', { copyMismatch: { reason: 'copy_differs', files: [file('CLAUDE.md'), file('a.md')], count: 3 } }) });
      expect(m.text('folder-trust-copy-notice')).toBe('Not trusted: this worktree changes CLAUDE.md and 2 more');
      m.press('folder-trust-review');
      expect(m.text('folder-trust-copy-files')).toContain('CLAUDE.md (changed)');
      expect(m.text('folder-trust-copy-files-more')).toBe('and 1 more');
      expect(m.find('folder-trust-review-main')).toBeNull();
      expect(m.text('folder-trust-confirm')).toBe('Trust this worktree');
      m.press('folder-trust-confirm');
      expect(m.onTrust.mock.calls).toEqual([[D1, { copyDigest: COPY }]]);
    });

    it('approval_stale: Approve again shows main with its path and changed files, and approves main with main\'s pair', () => {
      const m = mount({ entry: wt('approval_stale', { copyMismatch: { reason: 'approval_stale', files: [file('CLAUDE.md')], count: 1 } }) });
      expect(m.text('folder-trust-copy-notice')).toBe("Not trusted: chroxy's rules changed since you approved them.");
      m.press('folder-trust-review');
      expect(m.text('folder-trust-review-main')).toBe('Approve chroxy again');
      m.press('folder-trust-review-main');
      expect(m.text('folder-trust-main-path')).toContain(MAIN);
      expect(m.text('folder-trust-copy-files')).toContain('What changed in chroxy since you approved it');
      expect(m.text('folder-trust-confirm')).toBe('Approve chroxy again');
      m.press('folder-trust-confirm');
      expect(m.onTrust.mock.calls).toEqual([[MAIN_DIGEST, { copyDigest: MAIN_COPY, target: 'main' }]]);
    });

    it('policy_old asks to approve main again once', () => {
      const m = mount({ entry: wt('policy_old') });
      expect(m.text('folder-trust-copy-notice')).toContain('Approve chroxy again once to include them.');
      m.press('folder-trust-review');
      expect(m.text('folder-trust-review-main')).toBe('Approve chroxy again');
    });

    it('main_untrusted offers reviewing and then approving main', () => {
      const m = mount({ entry: wt('main_untrusted') });
      expect(m.text('folder-trust-copy-notice')).toContain('Not trusted: chroxy is not trusted.');
      m.press('folder-trust-review');
      m.press('folder-trust-review-main');
      expect(m.text('folder-trust-confirm')).toBe('Approve chroxy');
      m.press('folder-trust-confirm');
      expect(m.onTrust).toHaveBeenCalledWith(MAIN_DIGEST, { copyDigest: MAIN_COPY, target: 'main' });
    });

    it.each([
      ['runs_commands', "Not trusted automatically: this repo's settings run commands (hooks or MCP servers)."],
      ['unverifiable', 'Not trusted automatically: this repo has a setting that Chroxy cannot check.'],
    ])('%s offers the worktree and never main', (reason, text) => {
      const m = mount({ entry: wt(reason) });
      expect(m.text('folder-trust-copy-notice')).toBe(text);
      m.press('folder-trust-review');
      expect(m.find('folder-trust-review-main')).toBeNull();
      expect(m.text('folder-trust-confirm')).toBe('Trust this worktree');
    });

    it('denied says so and offers Trust again', () => {
      const m = mount({ entry: wt('denied') });
      expect(m.text('folder-trust-copy-notice')).toBe('You stopped trusting this worktree.');
      m.press('folder-trust-review');
      expect(m.text('folder-trust-confirm')).toBe('Trust again');
    });

    it('scan_error says it could not be checked', () => {
      expect(mount({ entry: wt('scan_error') }).text('folder-trust-copy-notice')).toBe('Not trusted: this worktree could not be checked.');
    });

    it('without copyOf, or for not_a_worktree, or an unknown reason, it is today\'s text and button', () => {
      for (const entry of [
        wt('copy_differs', { copyOf: undefined, mainReview: undefined }),
        wt('not_a_worktree'),
        wt('brand_new_reason'),
      ]) {
        const m = mount({ entry });
        expect(m.text('folder-trust-banner')).toContain("This folder's project settings are not loaded.");
        expect(m.find('folder-trust-copy-notice')).toBeNull();
        m.press('folder-trust-review');
        expect(m.text('folder-trust-confirm')).toBe('Trust this folder');
        expect(m.find('folder-trust-review-main')).toBeNull();
      }
    });

    it('an older server sends the digest alone, as today', () => {
      const m = mount({ entry: untrusted() });
      m.press('folder-trust-review');
      m.press('folder-trust-confirm');
      expect(m.onTrust.mock.calls).toEqual([[D1]]);
    });

    it('keeps the applies-from wording', () => {
      const m = mount({ entry: wt('copy_differs', { appliesFrom: 'restart' }) });
      m.press('folder-trust-review');
      expect(m.text('folder-trust-applies')).toBe('Restart the session to apply');
    });

    it('shows the worktrees that keep their own approval in the strip', () => {
      const m = mount({ entry: untrusted(), notice: '2 worktrees keep their own approval: /w/a, /w/b' });
      expect(m.text('folder-trust-notice')).toBe('2 worktrees keep their own approval: /w/a, /w/b');
    });
  });

  describe('a review that went stale', () => {
    const opened = (entry: FolderTrustEntry, target: 'self' | 'main' = 'self') => {
      const m = mount({ entry });
      m.press('folder-trust-review');
      if (target === 'main') m.press('folder-trust-review-main');
      return m;
    };
    const blocked = (m: ReturnType<typeof mount>) => {
      expect(m.find('folder-trust-changed')).not.toBeNull();
      expect(m.find('folder-trust-confirm')!.props.disabled).toBe(true);
      expect(m.find('folder-trust-confirm')!.props.accessibilityState.disabled).toBe(true);
    };

    it('blocks approval when only the copy digest changes', () => {
      const base = wt('copy_differs');
      const m = opened(base);
      m.rerender({ entry: { ...base, copyDigest: 'f'.repeat(64) } });
      blocked(m);
    });

    it('blocks approval when a copy digest appears on a review that had none', () => {
      const m = opened(untrusted());
      m.rerender({ entry: untrusted({ copyDigest: COPY }) });
      blocked(m);
    });

    it('Reload shows the new review, and approving sends its pair', () => {
      const base = wt('copy_differs');
      const m = opened(base);
      const newer = { ...base, copyDigest: 'f'.repeat(64) };
      m.rerender({ entry: newer });
      m.press('folder-trust-reload');
      expect(m.find('folder-trust-changed')).toBeNull();
      m.press('folder-trust-confirm');
      expect(m.onTrust).toHaveBeenCalledWith(D1, { copyDigest: 'f'.repeat(64) });
    });

    it.each([{ digest: 'f'.repeat(64) }, { copyDigest: 'f'.repeat(64) }])('in main\'s review, a change of main\'s pair (%o) blocks approval', (changedHalf) => {
      const base = wt('approval_stale');
      const m = opened(base, 'main');
      m.rerender({ entry: { ...base, mainReview: mainReview(changedHalf) } });
      blocked(m);
    });

    it('main\'s review is not blocked by a change in the worktree\'s own pair', () => {
      const base = wt('approval_stale');
      const m = opened(base, 'main');
      m.rerender({ entry: { ...base, digest: 'f'.repeat(64), copyDigest: 'f'.repeat(64) } });
      expect(m.find('folder-trust-changed')).toBeNull();
      m.press('folder-trust-confirm');
      expect(m.onTrust).toHaveBeenCalledWith(MAIN_DIGEST, { copyDigest: MAIN_COPY, target: 'main' });
    });
  });

  describe('copy refusals', () => {
    const refusals = { counts: {}, copyRefusals: [{ reason: 'hooks' }] };
    it('a plain folder\'s review says its worktrees still need their own approval', () => {
      const m = mount({ entry: untrusted({ copyDigest: COPY, copySummary: refusals }) });
      m.press('folder-trust-review');
      expect(m.text('folder-trust-copy-refusals')).toBe('Its worktrees will still need their own approval.');
    });
    it('says nothing without refusals', () => {
      const m = mount({ entry: untrusted({ copyDigest: COPY, copySummary: noRefusals }) });
      m.press('folder-trust-review');
      expect(m.find('folder-trust-copy-refusals')).toBeNull();
    });
    it('main\'s review shows it, the worktree\'s own does not', () => {
      const m = mount({ entry: wt('main_untrusted', { mainReview: mainReview({ copySummary: refusals }) }) });
      m.press('folder-trust-review');
      expect(m.find('folder-trust-copy-refusals')).toBeNull();
      m.press('folder-trust-review-main');
      expect(m.find('folder-trust-copy-refusals')).not.toBeNull();
    });
  });
});

describe('FolderTrustBanner worktrees: main can no longer be reviewed (blocker)', () => {
  const MAIN = '/Users/me/Projects/chroxy';
  const mainReview = () => ({
    path: MAIN, digest: 'd'.repeat(64), copyDigest: 'e'.repeat(64), summary: summary(), copySummary: { counts: {}, copyRefusals: [] },
  }) as NonNullable<FolderTrustEntry['mainReview']>;
  const wt = (reason: string, over: Partial<FolderTrustEntry> = {}): FolderTrustEntry => untrusted({
    copyDigest: 'c'.repeat(64), copyOf: MAIN, mainReview: mainReview(),
    copyMismatch: { reason, files: [], count: 0 } as FolderTrustEntry['copyMismatch'],
    ...over,
  });
  const openMain = () => {
    const base = wt('approval_stale');
    const m = mount({ entry: base });
    m.press('folder-trust-review');
    m.press('folder-trust-review-main');
    return { m, base };
  };
  const expectGone = (m: ReturnType<typeof mount>) => {
    expect(m.text('folder-trust-main-gone')).toBe("chroxy's state changed, so it can't be approved from here now. Close this and look again.");
    expect(m.find('folder-trust-confirm')).toBeNull();
    expect(m.find('folder-trust-reload')).toBeNull();
    expect(m.find('folder-trust-summary')).toBeNull();
    expect(m.text('folder-trust-cancel')).toBe('Close');
    expect(m.onTrust).not.toHaveBeenCalled();
  };

  it('without a mainReview, Reload never shows the worktree\'s review under main\'s title', () => {
    const { m, base } = openMain();
    m.rerender({ entry: { ...base, mainReview: undefined } });
    m.press('folder-trust-reload');
    expectGone(m);
  });

  it('when the reason becomes runs_commands, Reload offers no approval of main', () => {
    const { m, base } = openMain();
    m.rerender({ entry: { ...base, copyMismatch: { reason: 'runs_commands', files: [], count: 0 } } });
    m.press('folder-trust-reload');
    expectGone(m);
  });

  it('Close closes the dialog', () => {
    const { m, base } = openMain();
    m.rerender({ entry: { ...base, mainReview: undefined } });
    m.press('folder-trust-reload');
    m.press('folder-trust-cancel');
    expect(m.find('folder-trust-dialog')).toBeNull();
  });

  it.each(['approval_stale', 'policy_old', 'main_untrusted'])('%s without an approvable main says where to approve it', (reason) => {
    const m = mount({ entry: wt(reason, { mainReview: undefined }) });
    expect(m.text('folder-trust-copy-notice')).toContain('Open a session in chroxy to approve it.');
    m.press('folder-trust-review');
    expect(m.find('folder-trust-review-main')).toBeNull();
  });

  it('tells two same-named folders apart in text and buttons', () => {
    const entry: FolderTrustEntry = { status: 'trusted', appliesFrom: 'restart', via: 'copy', copyOf: '/Users/me/work/app' };
    const m = mount({ entry, trustChanged: true, folderPath: '/Users/me/trees/app' });
    expect(m.text('folder-trust-copy-trusted')).toBe('Trusted: matches work/app');
    m.rerender({ entry, openRequest: 1, folderPath: '/Users/me/trees/app' });
    expect(m.find('folder-trust-untrust-main')!.props.accessibilityLabel).toBe('Stop trusting work/app, main folder /Users/me/work/app');
  });

  it('keeps the worktrees note in the review dialog after the strip was dismissed', () => {
    const m = mount({ entry: untrusted(), acknowledged: true, notice: '1 worktree keeps its own approval:\n/w/a', openRequest: 0 });
    expect(m.find('folder-trust-notice')).toBeNull();
    m.rerender({ entry: untrusted(), acknowledged: true, notice: '1 worktree keeps its own approval:\n/w/a', openRequest: 1 });
    expect(m.text('folder-trust-notice-dialog')).toBe('1 worktree keeps its own approval:\n/w/a');
  });

  it('closes an open dialog when the session changes', () => {
    const m = mount({ entry: untrusted(), sessionId: 's1' });
    m.press('folder-trust-review');
    expect(m.find('folder-trust-dialog')).not.toBeNull();
    m.rerender({ entry: untrusted(), sessionId: 's2' });
    expect(m.find('folder-trust-dialog')).toBeNull();
  });
});

describe('FolderTrustBanner worktrees: coverage, stacking and reload of main', () => {
  const MAIN = '/Users/me/Projects/chroxy';
  const counts = { claude: 3, instructions: 1, mcp: 0, imports: 2 };
  const refused = { counts, copyRefusals: [{ reason: 'runs_commands', path: '/p/.claude/settings.json' }] };
  const mainReview = (over: Record<string, unknown> = {}) => ({
    path: MAIN, digest: 'd'.repeat(64), copyDigest: 'e'.repeat(64), summary: summary(), copySummary: { counts: {}, copyRefusals: [] }, ...over,
  }) as NonNullable<FolderTrustEntry['mainReview']>;
  const wt = (reason: string, over: Partial<FolderTrustEntry> = {}): FolderTrustEntry => untrusted({
    copyDigest: 'c'.repeat(64), copyOf: MAIN, mainReview: mainReview(),
    copyMismatch: { reason, files: [], count: 0 } as FolderTrustEntry['copyMismatch'],
    ...over,
  });
  const flat = (n: ReactTestInstance | null): Record<string, unknown> => StyleSheet.flatten(n?.props.style) as Record<string, unknown>;
  const buttonsRow = (m: ReturnType<typeof mount>, id: string) => m.find(id)!.parent!;

  it('shows the compared set and each refusal with its path in a plain folder\'s review', () => {
    const m = mount({ entry: untrusted({ copyDigest: 'c'.repeat(64), copySummary: refused }) });
    m.press('folder-trust-review');
    expect(m.text('folder-trust-copy-counts')).toBe('Its worktrees are compared on 3 Claude files, 1 instruction file, 0 MCP files, 2 imports.');
    expect(m.text('folder-trust-copy-refusal')).toBe('\u2022 /p/.claude/settings.json runs commands (hooks, plugins or MCP servers)');
    expect(m.text('folder-trust-copy-refusals')).toBe('Its worktrees will still need their own approval.');
  });

  it('shows nothing about copies from an older server', () => {
    const m = mount({ entry: untrusted() });
    m.press('folder-trust-review');
    expect(m.find('folder-trust-copy-coverage')).toBeNull();
  });

  it('main\'s review promises matching worktrees only without refusals', () => {
    for (const [copySummary, promised] of [[{ counts, copyRefusals: [] }, true], [refused, false]] as const) {
      const m = mount({ entry: wt('approval_stale', { mainReview: mainReview({ copySummary }) }) });
      m.press('folder-trust-review');
      m.press('folder-trust-review-main');
      expect(m.text('folder-trust-warning').includes('matching worktrees are then trusted too')).toBe(promised);
    }
  });

  it('Reload after main\'s pair changed, then confirm, sends main\'s NEW pair with target main', () => {
    const base = wt('approval_stale');
    const m = mount({ entry: base });
    m.press('folder-trust-review');
    m.press('folder-trust-review-main');
    m.rerender({ entry: { ...base, mainReview: mainReview({ digest: '1'.repeat(64), copyDigest: '2'.repeat(64) }) } });
    expect(m.find('folder-trust-confirm')!.props.disabled).toBe(true);
    m.press('folder-trust-reload');
    m.press('folder-trust-confirm');
    expect(m.onTrust.mock.calls).toEqual([['1'.repeat(64), { copyDigest: '2'.repeat(64), target: 'main' }]]);
  });

  it('an unreviewable main says so instead of sending the owner elsewhere', () => {
    const m = mount({ entry: wt('approval_stale', { mainReview: mainReview({ summary: summary({ untrustable: true }) }) }) });
    expect(m.text('folder-trust-copy-notice')).toContain('chroxy could not be reviewed completely, so it cannot be approved from here.');
  });

  it('stacks the three actions of a worktree review and of a trusted worktree; keeps the plain pair in a row', () => {
    const stacked = mount({ entry: wt('approval_stale') });
    stacked.press('folder-trust-review');
    expect(flat(buttonsRow(stacked, 'folder-trust-confirm')).flexDirection).toBe('column');
    expect(flat(buttonsRow(stacked, 'folder-trust-confirm')).alignItems).toBe('stretch');

    const trustedCopy: FolderTrustEntry = { status: 'trusted', appliesFrom: 'restart', via: 'copy', copyOf: MAIN };
    const t = mount({ entry: trustedCopy, openRequest: 0 });
    t.rerender({ entry: trustedCopy, openRequest: 1 });
    expect(flat(buttonsRow(t, 'folder-trust-untrust-copy')).flexDirection).toBe('column');

    const plain = mount({ entry: untrusted() });
    plain.press('folder-trust-review');
    expect(flat(buttonsRow(plain, 'folder-trust-confirm')).flexDirection).toBe('row');
    const plainTrusted = mount({ entry: { status: 'trusted', appliesFrom: 'restart' }, openRequest: 0 });
    plainTrusted.rerender({ entry: { status: 'trusted', appliesFrom: 'restart' }, openRequest: 1 });
    expect(flat(buttonsRow(plainTrusted, 'folder-trust-untrust')).flexDirection).toBe('row');
  });
});

describe('FolderTrustBanner "No commands found" beside command refusals', () => {
  const quiet = untrusted({ summary: summary({ hasCommandBearingFiles: false, mcpServers: [], hooks: [], statusLine: [], enabledPlugins: [] }) });
  const withRefusals = (copyRefusals: { reason: string; path?: string }[]): FolderTrustEntry => ({ ...quiet, copyDigest: 'c'.repeat(64), copySummary: { counts: {}, copyRefusals } });
  it('is hidden when the refusals include runs_commands, in a plain folder\'s review and in main\'s', () => {
    const m = mount({ entry: withRefusals([{ reason: 'runs_commands', path: '/p/.claude/settings.json' }]) });
    m.press('folder-trust-review');
    expect(m.find('folder-trust-no-commands')).toBeNull();
    const MAIN = '/Users/me/Projects/chroxy';
    const stale = untrusted({
      summary: quiet.summary, copyDigest: 'c'.repeat(64), copyOf: MAIN,
      copyMismatch: { reason: 'approval_stale', files: [], count: 0 } as FolderTrustEntry['copyMismatch'],
      mainReview: { path: MAIN, digest: 'd'.repeat(64), copyDigest: 'e'.repeat(64), summary: quiet.summary, copySummary: { counts: {}, copyRefusals: [{ reason: 'runs_commands', path: '/p/x' }] } } as NonNullable<FolderTrustEntry['mainReview']>,
    });
    const w = mount({ entry: stale });
    w.press('folder-trust-review');
    w.press('folder-trust-review-main');
    expect(w.find('folder-trust-no-commands')).toBeNull();
  });
  it('is shown without such refusals (also with an unverifiable one)', () => {
    for (const refusals of [[], [{ reason: 'unverifiable', path: '/p/CLAUDE.md' }]]) {
      const m = mount({ entry: withRefusals(refusals) });
      m.press('folder-trust-review');
      expect(m.find('folder-trust-no-commands')).not.toBeNull();
    }
  });
  it('names the instruction file whose import could not be checked', () => {
    const m = mount({ entry: withRefusals([{ reason: 'unverifiable', path: '/p/CLAUDE.md' }]) });
    m.press('folder-trust-review');
    expect(m.text('folder-trust-copy-refusal')).toBe('\u2022 /p/CLAUDE.md has content that Chroxy cannot check, such as an import');
  });
});
