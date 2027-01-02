/**
 * #9906 — the session screen's chrome items (everything between the view-mode row and
 * the chat that is not a control the owner just opened) as ONE declared list.
 *
 * SessionScreen declares each item once, with the condition that shows it, a severity
 * and a short label, and renders the region FROM that list. On a phone the list is
 * also what the one-line notices bar counts and names, so the bar can never disagree
 * with what expanding it shows.
 *
 * Severity, most urgent first:
 *   - error:   an unrecoverable fault (session crashed, server down, an unrecoverable
 *              server error);
 *   - action:  the owner has to act (an untrusted folder, another session asking for
 *              permission, a session about to time out, lost stdin, another device
 *              driving this session);
 *   - warning: degraded but recovering, or stopped (reconnecting, recoverable errors,
 *              cost, a stopped session, an unencrypted LAN connection);
 *   - info:    background state (other sessions working, a trusted-folder confirmation);
 *   - status:  a control row that is always there (settings summary, preview).
 * Controls are not notices: they never call up the bar on their own, and the bar's
 * count and named item come from notices only.
 */
import type { ReactNode } from 'react';

export type ChromeSeverity = 'error' | 'action' | 'warning' | 'info' | 'status';

const SEVERITY_RANK: Record<ChromeSeverity, number> = { error: 0, action: 1, warning: 2, info: 3, status: 4 };

export interface ChromeItemSpec {
  /** Stable id, also the React key. */
  id: string;
  kind: 'notice' | 'control';
  severity: ChromeSeverity;
  /** A few words for the notices bar, e.g. "5 sessions could not be restored". */
  label: string;
  /** How many notices (rows) this item stands for; default 1. */
  rows?: number;
  /** Whether the item shows. The region renders the item only when this is true... */
  when: boolean;
  /**
   * ...unless the element must stay mounted while it shows nothing (it owns a dialog
   * that another control opens). It then renders, and gates its own content on the
   * same state that sets `when`.
   */
  keepMounted?: boolean;
  /**
   * A few characters the bar keeps in view while this item is folded away (the settings
   * bar's permission mode when it is not the default), or null.
   */
  foldedBadge?: string | null;
  render: () => ReactNode;
}

export interface ChromeItem extends ChromeItemSpec {
  rows: number;
}

/** The items that show, in declared order, with `rows` resolved. */
export function shownChromeItems(specs: readonly ChromeItemSpec[]): ChromeItem[] {
  return specs
    .filter((s) => s.when)
    .map((s) => ({ ...s, rows: Math.max(1, Math.floor(s.rows ?? 1)) }));
}

/** The items the region mounts: the shown ones and the keep-mounted ones. */
export function mountedChromeItems(specs: readonly ChromeItemSpec[]): ChromeItemSpec[] {
  return specs.filter((s) => s.when || s.keepMounted);
}

export interface NoticesSummary {
  /** Notices only (controls excluded), each item counted by its rows. */
  noticeCount: number;
  /** Every row the region would show, controls included. */
  totalRows: number;
  /** The most urgent notice (first declared on a tie), or null when there are none. */
  top: ChromeItem | null;
  hasError: boolean;
  hasAction: boolean;
  /** The bar's visible text. */
  text: string;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function summarizeChromeItems(items: readonly ChromeItem[]): NoticesSummary {
  const notices = items.filter((i) => i.kind === 'notice');
  const noticeCount = notices.reduce((n, i) => n + i.rows, 0);
  const totalRows = items.reduce((n, i) => n + i.rows, 0);
  let top: ChromeItem | null = null;
  for (const item of notices) {
    if (!top || SEVERITY_RANK[item.severity] < SEVERITY_RANK[top.severity]) top = item;
  }
  const hasError = notices.some((i) => i.severity === 'error');
  const hasAction = notices.some((i) => i.severity === 'action');

  let text: string;
  if (!top) {
    // Only controls (the overview is open): name them.
    text = items.map((i) => i.label).join(' · ');
  } else {
    // Severity is spelled out, not only coloured: "Error:" / "Action needed:" lead the
    // named item, and an action that is not the named item is still announced.
    const prefix = top.severity === 'error' ? 'Error: ' : top.severity === 'action' ? 'Action needed: ' : '';
    const parts = [plural(noticeCount, 'notice', 'notices'), `${prefix}${top.label}`];
    if (hasAction && top.severity !== 'action') parts.push('action needed');
    text = parts.join(' · ');
  }
  return { noticeCount, totalRows, top, hasError, hasAction, text };
}

/** The bar's severity tone: the worst of the notices, or neutral. */
export function noticesTone(summary: NoticesSummary): 'error' | 'action' | 'neutral' {
  if (summary.hasError) return 'error';
  if (summary.hasAction) return 'action';
  return 'neutral';
}

/**
 * The badges the bar shows while the items are folded: each shown item's `foldedBadge`,
 * in declared order. Empty while expanded (the items say it themselves then).
 */
export function foldedBadges(items: readonly ChromeItem[], folded: boolean): string[] {
  if (!folded) return [];
  return items.map((i) => i.foldedBadge).filter((b): b is string => !!b);
}

/**
 * The bar's screen-reader label. It always ends in "Collapsed" or "Expanded": the
 * Maestro setup flow (setup/expand-session-notices.yaml) matches the bar by its id and
 * that ending, because iOS flattens the bar's children into it.
 */
/** The mode text is server-supplied: bound it so the spoken label stays short. */
export const MAX_MODE_LABEL_CHARS = 40;

function boundedModeText(text: string): string {
  // Collapse whitespace (incl. newlines) so the label stays one line, and cut on code
  // points so an emoji straddling the cut is never split into a lone surrogate.
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > MAX_MODE_LABEL_CHARS ? `${chars.slice(0, MAX_MODE_LABEL_CHARS - 1).join('')}…` : chars.join('');
}

export function noticesAccessibilityLabel(summary: NoticesSummary, expanded: boolean, badges: readonly string[] = []): string {
  const mode = badges.length > 0 ? `. Permission mode: ${boundedModeText(badges.join(', '))}` : '';
  return `${summary.text}${mode}. ${expanded ? 'Expanded' : 'Collapsed'}`;
}

/**
 * Whether the chrome uses the notices bar: on a phone only, when there is more than one
 * notice row to show. Controls never trigger it (they are always there, and folding
 * them alone would hide the settings for nothing), but they fold with the notices once
 * the bar is up. While the session overview is open anything taking more than one row
 * folds, controls included, so the panel keeps the room.
 */
export function shouldUseNoticesBar({
  compact,
  summary,
  overviewOpen,
}: {
  compact: boolean;
  summary: Pick<NoticesSummary, 'noticeCount' | 'totalRows'>;
  overviewOpen: boolean;
}): boolean {
  if (!compact) return false;
  if (summary.noticeCount > 1) return true;
  return overviewOpen && summary.totalRows > 1;
}

/**
 * #9906 — the pure part of SessionScreen's chrome item declarations: which items exist,
 * in render order, with each one's kind, severity, bar label and row count, derived from
 * plain inputs. SessionScreen adds `when` / `keepMounted` / `render` per id (the parts
 * that read the store and render components), so the ranking the bar shows is tested
 * here with real inputs rather than only by source shape.
 */
export type ChromeItemId =
  | 'settings'
  | 'folder-trust'
  | 'cached-session'
  | 'reconnect'
  | 'crashed'
  | 'container-lost'
  | 'stopped'
  | 'server-errors'
  | 'lan-warning'
  | 'session-notifications'
  | 'background-progress'
  | 'stdin-disabled'
  | 'observer'
  | 'cost-threshold'
  | 'session-timeout'
  | 'pr-preview'
  | 'web-tasks';

export type ChromeItemFacts = Pick<ChromeItemSpec, 'kind' | 'severity' | 'label' | 'rows' | 'foldedBadge'> & { id: ChromeItemId };

/** The screen's own parts of an item: whether it shows, and how it renders. */
export type ChromeItemPart = Pick<ChromeItemSpec, 'when' | 'keepMounted' | 'render'>;

export interface ChromeFactsInput {
  /** The non-default permission mode's label (nonDefaultPermissionModeLabel), or null. */
  permissionModeBadge: string | null;
  /** The strip FolderTrustBanner reports for this session. */
  folderTrustStrip: 'untrusted' | 'trusted' | null;
  connectionPhase: string;
  /** The reconnect banner's own text ("Reconnecting (attempt 2)...", "Server appears to be down"). */
  reconnectText: string;
  /** Unsent messages held while reconnecting. */
  queuedMessageCount: number;
  containerReattachError: boolean;
  /** `count` is how many errors/sessions the group stands for (default 1). */
  serverErrorGroups: readonly { message: string; recoverable: boolean; count?: number }[];
  notificationsNotice: { severity: 'action' | 'warning' | 'info'; label: string; rows: number } | null;
  backgroundBusySessions: readonly { name: string; label: string; state: string }[];
  /** The session that will time out, or null. */
  timeoutSessionName: string | null;
  devPreviewCount: number;
  webTaskCount: number;
}

export function reconnectNoticeLabel(reconnectText: string, queuedMessageCount: number): string {
  return queuedMessageCount > 0 ? `${reconnectText} (${queuedMessageCount} unsent queued)` : reconnectText;
}

/**
 * The server-error group the bar names. Order: unrecoverable first, then the highest
 * count (the restore summary over a repeated push warning), then the newest (groups
 * arrive newest first). This intentionally differs from the expanded banners' order.
 */
export function namedServerErrorGroup<G extends { recoverable: boolean; count?: number }>(groups: readonly G[]): G | undefined {
  let best: G | undefined;
  for (const g of groups) {
    if (
      !best ||
      (best.recoverable && !g.recoverable) ||
      (best.recoverable === g.recoverable && (g.count ?? 1) > (best.count ?? 1))
    ) best = g;
  }
  return best;
}

/** The chrome items in render order; on a severity tie the bar names the earlier one. */
export function sessionChromeItemFacts(input: ChromeFactsInput): ChromeItemFacts[] {
  const busy = input.backgroundBusySessions;
  const waiting = busy.find((b) => b.state === 'waiting');
  const errors = input.serverErrorGroups;
  return [
    { id: 'settings', kind: 'control', severity: 'status', label: 'Session settings', foldedBadge: input.permissionModeBadge },
    // FIRST among the notices, so an actionable untrusted-folder strip is never pushed
    // out of view of the capped region by error or reconnect banners.
    {
      id: 'folder-trust',
      kind: 'notice',
      severity: input.folderTrustStrip === 'untrusted' ? 'action' : 'info',
      label: input.folderTrustStrip === 'untrusted' ? 'Project settings not loaded' : 'Project settings trusted',
    },
    { id: 'cached-session', kind: 'notice', severity: 'warning', label: 'Viewing cached history' },
    {
      id: 'reconnect',
      kind: 'notice',
      severity: input.connectionPhase === 'server_down' ? 'error' : 'warning',
      label: reconnectNoticeLabel(input.reconnectText, input.queuedMessageCount),
    },
    { id: 'crashed', kind: 'notice', severity: 'error', label: 'Session crashed' },
    { id: 'container-lost', kind: 'notice', severity: input.containerReattachError ? 'error' : 'warning', label: 'Container stopped' },
    // A stopped session cannot take input until it is started again: at least a warning,
    // and declared before the LAN warning so it is the one the bar names.
    { id: 'stopped', kind: 'notice', severity: 'warning', label: 'Session stopped' },
    {
      id: 'server-errors',
      kind: 'notice',
      severity: errors.some((g) => !g.recoverable) ? 'error' : 'warning',
      label: namedServerErrorGroup(errors)?.message ?? '',
      rows: errors.length,
    },
    { id: 'lan-warning', kind: 'notice', severity: 'warning', label: 'Unencrypted LAN connection' },
    {
      id: 'session-notifications',
      kind: 'notice',
      severity: input.notificationsNotice?.severity ?? 'info',
      label: input.notificationsNotice?.label ?? '',
      rows: input.notificationsNotice?.rows,
    },
    {
      // A session waiting for approval needs the owner.
      id: 'background-progress',
      kind: 'notice',
      severity: waiting ? 'action' : 'info',
      label: waiting
        ? `${waiting.name}: ${waiting.label}`
        : busy.length === 1
          ? `${busy[0].name}: ${busy[0].label}`
          : `${busy.length} sessions working`,
      rows: busy.length,
    },
    { id: 'stdin-disabled', kind: 'notice', severity: 'action', label: 'Session can’t receive messages' },
    // Another device drives this session: this one cannot send until the owner takes over.
    { id: 'observer', kind: 'notice', severity: 'action', label: 'Another device is driving' },
    { id: 'cost-threshold', kind: 'notice', severity: 'warning', label: 'Cost threshold reached' },
    {
      id: 'session-timeout',
      kind: 'notice',
      severity: 'action',
      label: input.timeoutSessionName ? `${input.timeoutSessionName} will time out` : '',
    },
    // Always shown (the preview control is always offered): a control row, not a notice.
    { id: 'pr-preview', kind: 'control', severity: 'status', label: 'Preview', rows: 1 + input.devPreviewCount },
    {
      id: 'web-tasks',
      kind: 'notice',
      severity: 'info',
      label: `${input.webTaskCount} web ${input.webTaskCount === 1 ? 'task' : 'tasks'}`,
    },
  ];
}

/** SessionScreen's declared list: the facts, in their order, joined with the screen's parts. */
export function buildChromeItems(facts: readonly ChromeItemFacts[], parts: Record<ChromeItemId, ChromeItemPart>): ChromeItemSpec[] {
  return facts.map((f) => ({ ...f, ...parts[f.id] }));
}
