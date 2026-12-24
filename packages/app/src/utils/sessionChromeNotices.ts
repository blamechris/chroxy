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
 *              permission, a session about to time out, lost stdin);
 *   - warning: degraded but recovering (reconnecting, recoverable errors, cost);
 *   - info:    background state (other sessions working, a stopped session);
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

export function noticesAccessibilityLabel(summary: NoticesSummary, expanded: boolean): string {
  return `${summary.text}. ${expanded ? 'Expanded' : 'Collapsed'}`;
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
