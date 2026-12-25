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

interface Props { entry: FolderTrustEntry | null | undefined; pending?: boolean; error?: string | null; acknowledged?: boolean; onAcknowledge?: () => void; openRequest?: number; trustChanged?: boolean; onStripChange?: (strip: 'untrusted' | 'trusted' | null) => void }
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
