/**
 * #9905 — how the session screen's server-error banners are grouped.
 *
 * After a daemon restart the app used to show one banner per restore failure, often
 * seven or more, several with the same session name. This turns the raw `serverErrors`
 * list into banner groups:
 *
 *   - coded individual restore failures still showing become ONE summary banner,
 *     "N sessions could not be restored", whose members are listed on demand;
 *   - server summary snapshots and uncoded legacy notices keep their own text,
 *     separate from that count (a legacy notice may itself be a snapshot);
 *   - any other errors with identical text collapse into one banner with a count;
 *   - groups are ordered unrecoverable first, then newest first, and only MAX_VISIBLE_ERROR_BANNERS show
 *     until the owner asks for the rest.
 *
 * Restore failures the owner dismissed on this device (#9594) are left out. Each
 * group keeps every error it stands for, so dismissing a group dismisses (and, for
 * restore failures, acknowledges) all of them.
 */
import type { ServerError } from '../store/types';
import { restoreFailureAckKey } from './bannerAcks';
import { isRestoreFailureSummary } from './restoreFailureNotices';

export const MAX_VISIBLE_ERROR_BANNERS = 2;

const RESTORE_PREFIX = 'Failed to restore ';

export interface RestoreFailureItem {
  /** The ack key: one item per session and failure text. */
  key: string;
  sessionId?: string;
  name: string;
  reason: string;
  /**
   * Set only when another failed session shows the same name: a short session id, so
   * same-named entries can be told apart.
   */
  disambiguator?: string;
}

/** How many characters of a session id tell same-named restore failures apart. */
export const RESTORE_ID_CHARS = 8;

/** Adds a short session id to every restore failure whose name another one shares. */
export function disambiguateRestoreFailures(items: readonly RestoreFailureItem[]): RestoreFailureItem[] {
  const byName = new Map<string, number>();
  for (const item of items) byName.set(item.name, (byName.get(item.name) ?? 0) + 1);
  return items.map((item, index) => {
    if ((byName.get(item.name) ?? 0) < 2) return item;
    const id = item.sessionId ? item.sessionId.slice(0, RESTORE_ID_CHARS) : `#${index + 1}`;
    return { ...item, disambiguator: id };
  });
}

export interface ErrorBannerGroup {
  /** Stable React key. */
  key: string;
  kind: 'restore-summary' | 'message';
  /** The banner text: the shared message, or the restore summary sentence. */
  message: string;
  /** How many errors (message) or sessions (restore summary) the banner stands for. */
  count: number;
  /** False when any member is not recoverable (the banner is then styled as an error). */
  recoverable: boolean;
  /** Every error this banner stands for. */
  members: ServerError[];
  /** Restore summary only: one entry per failed session, with its full reason. */
  restoreFailures: RestoreFailureItem[];
}

/** Same wording as the dashboard's startup recovery notice (#9903). */
export function restoreSummaryText(sessions: number): string {
  return `${sessions} ${sessions === 1 ? 'session' : 'sessions'} could not be restored`;
}

/** Split "Failed to restore <name>: <reason>" (the store-core wording) into its parts. */
export function parseRestoreFailure(message: string): { name: string; reason: string } {
  const rest = message.startsWith(RESTORE_PREFIX) ? message.slice(RESTORE_PREFIX.length) : message;
  const sep = rest.indexOf(': ');
  if (sep <= 0) return { name: rest, reason: '' };
  return { name: rest.slice(0, sep), reason: rest.slice(sep + 2) };
}

export function groupServerErrors(
  errors: readonly ServerError[],
  dismissed: Readonly<Record<string, true>>,
): ErrorBannerGroup[] {
  const restore: ServerError[] = [];
  const restoreItems = new Map<string, RestoreFailureItem>();
  let restoreLast = -1;
  const byMessage = new Map<string, { members: ServerError[]; last: number }>();
  const standalone = new Map<string, { members: ServerError[]; last: number }>();

  errors.forEach((err, index) => {
    const ackKey = restoreFailureAckKey(err);
    if (ackKey) {
      if (dismissed[ackKey]) return;
      // A server snapshot is already counted. An uncoded legacy notice could also
      // be a snapshot: preserve its text instead of treating it as one session.
      // Neither belongs in the count of individual, coded failures below.
      if (isRestoreFailureSummary(err) || !err.errorCode) {
        const entry = standalone.get(ackKey);
        standalone.set(ackKey, { members: [...(entry?.members ?? []), err], last: index });
        return;
      }
      restore.push(err);
      restoreLast = index;
      if (!restoreItems.has(ackKey)) {
        restoreItems.set(ackKey, { key: ackKey, sessionId: err.sessionId, ...parseRestoreFailure(err.message) });
      }
      return;
    }
    const entry = byMessage.get(err.message);
    if (entry) {
      entry.members.push(err);
      entry.last = index;
    } else {
      byMessage.set(err.message, { members: [err], last: index });
    }
  });

  const ranked: { group: ErrorBannerGroup; last: number }[] = [];
  if (restoreItems.size > 1) {
    ranked.push({
      last: restoreLast,
      group: {
        key: 'restore-summary',
        kind: 'restore-summary',
        message: restoreSummaryText(restoreItems.size),
        count: restoreItems.size,
        recoverable: restore.every((e) => e.recoverable),
        members: restore,
        restoreFailures: disambiguateRestoreFailures([...restoreItems.values()]),
      },
    });
  } else if (restore.length > 0) {
    // One failed session reads better as its own message than as "1 session could not be restored".
    byMessage.set(restore[0].message, { members: restore, last: restoreLast });
  }
  for (const [message, { members, last }] of byMessage) {
    ranked.push({
      last,
      group: {
        key: `message:${members[0].id}`,
        kind: 'message',
        message,
        count: members.length,
        recoverable: members.every((e) => e.recoverable),
        members,
        restoreFailures: [],
      },
    });
  }
  for (const [key, { members, last }] of standalone) {
    ranked.push({
      last,
      group: {
        key,
        kind: 'message',
        message: members[0].message,
        // This is one notice; no session or repeat total is inferred from it.
        count: 1,
        recoverable: members.every((e) => e.recoverable),
        members,
        restoreFailures: [],
      },
    });
  }
  // Unrecoverable groups first (so the "+N more" cap can never hide one behind newer
  // harmless notices), then newest first: the group whose latest error arrived last leads.
  return ranked
    .sort((a, b) => Number(a.group.recoverable) - Number(b.group.recoverable) || b.last - a.last)
    .map((r) => r.group);
}

/** The groups to render, and how many sit behind "+N more". */
export function visibleErrorGroups(
  groups: readonly ErrorBannerGroup[],
  showAll: boolean,
): { visible: ErrorBannerGroup[]; hidden: number } {
  if (showAll || groups.length <= MAX_VISIBLE_ERROR_BANNERS) return { visible: [...groups], hidden: 0 };
  return { visible: groups.slice(0, MAX_VISIBLE_ERROR_BANNERS), hidden: groups.length - MAX_VISIBLE_ERROR_BANNERS };
}
