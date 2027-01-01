/**
 * Declared session status presentation (#8706).
 *
 * An agent can declare its own status (running, blocked, done...). The dots,
 * tabs and header show that claim as a RING next to the observed busy fill,
 * with its age. Pure display logic: nothing here changes a session or sends a
 * message. `summary` / `next` are untrusted agent text — callers render them
 * as text only; `boundText` caps their length.
 *
 * Staleness is judged ONLY for a session that is not observed working: the
 * dashboard receives live events for just some sessions and cannot tell which,
 * so inside a working turn it makes no staleness or last-event claim (detecting
 * a stalled turn is the daemon's job, #8709).
 */
import type { DeclaredStatus } from '@chroxy/protocol'
import { utf16Prefix } from '@chroxy/store-core'

/**
 * A declared `running` on a session that is not working is shown amber and
 * "stale" once both its last known event and its declaration are at least this
 * old (a new declaration counts as a sign of life). Display-only default; the daemon-side reconciliation threshold
 * lives in #8709 and should be kept in step with it. The ages compare the
 * browser clock with times issued by the daemon, so a daemon clock behind the
 * browser by N minutes makes an idle session read stale N minutes early.
 */
export const DECLARED_RUNNING_STALE_MS = 10 * 60 * 1000

/** Longest agent text rendered in a tooltip or strip (schema caps at 280). */
export const DECLARED_TEXT_MAX_CHARS = 280

export type DeclaredRing = 'running' | 'idle' | 'done' | 'blocked' | 'stalled' | 'stale' | 'unknown' | 'background-stopped'

export interface DeclaredStatusView {
  /** Ring variant, used as `data-declared-ring` and the CSS modifier. */
  ring: DeclaredRing
  /** Capitalised state, e.g. RUNNING. */
  label: string
  stale: boolean
  /** Full tooltip / aria-label text. */
  tooltip: string
  summary: string
  next: string | null
  declaredAgo: string
  /** null when no event time can be vouched for. */
  lastEventAgo: string | null
}

/** Collapse whitespace/control characters and cap the length. */
export function boundText(text: string, max: number = DECLARED_TEXT_MAX_CHARS): string {
  // Control characters and Unicode bidirectional controls (LRM/RLM, embeddings
  // and overrides, isolates) become spaces so agent text cannot reorder what
  // surrounds it.
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${utf16Prefix(flat, max - 1)}…` : flat
}

export function formatAge(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} d ago`
}

/**
 * What the dashboard knows about a session's recent events.
 * - `serverAt`: `lastActivityAt` from the last session list. Sound for an idle
 *   session (the daemon sends a list at turn end); behind during a live turn.
 * - `clientAt`: the last event THIS client saw for the session
 *   (`lastClientActivityAt`). Sound for an idle session for the same reason.
 * - `working`: the session is observed working (busy, streaming, not idle or
 *   active agents). While true no staleness and no last-event age is claimed.
 */
export interface DeclaredActivity {
  serverAt?: number | null
  clientAt?: number | null
  working?: boolean
  /**
   * #9808: the session's last turn ended with background work stopped and no
   * turn has started since. A declared `running` is then not work in progress.
   */
  backgroundStopped?: boolean
}

/**
 * The declared status to show for a session. A `session_status` push patches
 * only the per-session state; a `session_list` writes both that and the list
 * row. So the row can lag a push, and the per-session state can lag a newer row
 * if an older message arrives late: show the one with the later `updatedAt`, or
 * whichever exists. Both times come from the daemon's clock, so a daemon clock
 * stepped backwards across a restart can leave the older status showing until
 * the next list. The daemon only ever sets a status (never clears it), so
 * absence is "none yet".
 */
export function pickDeclaredStatus(
  row: DeclaredStatus | null | undefined,
  live: DeclaredStatus | null | undefined,
): DeclaredStatus | undefined {
  if (row && live) return live.updatedAt > row.updatedAt ? live : row
  return row ?? live ?? undefined
}

const isTs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0

/**
 * The later of the list's and this client's event times, or null while the
 * session is working (the client cannot vouch for events inside a live turn)
 * or when neither is known.
 */
export function lastKnownEventAt(activity: DeclaredActivity): number | null {
  if (activity.working) return null
  const times = [activity.serverAt, activity.clientAt].filter(isTs)
  return times.length ? Math.max(...times) : null
}

/**
 * Stale = declared running, session NOT observed working, and the LATER of the
 * last known event and the declaration time at least DECLARED_RUNNING_STALE_MS
 * old, inclusive. A declaration moves neither activity clock, so it is counted
 * here explicitly. A working session is never stale.
 */
export function isDeclaredRunningStale(
  status: Pick<DeclaredStatus, 'state' | 'updatedAt'>,
  activity: DeclaredActivity,
  now: number,
): boolean {
  if (status.state !== 'running' || activity.working) return false
  const since = Math.max(lastKnownEventAt(activity) ?? 0, status.updatedAt)
  return now - since >= DECLARED_RUNNING_STALE_MS
}

export function describeDeclaredStatus(
  status: DeclaredStatus | null | undefined,
  activity: DeclaredActivity,
  now: number,
): DeclaredStatusView | null {
  if (!status) return null
  const lastEventAt = lastKnownEventAt(activity)
  const stale = isDeclaredRunningStale(status, activity, now)
  // #9808: declared `running`, nothing working, and the daemon stopped the
  // session's background work with its last turn: say that instead of RUNNING.
  const bgStopped = status.state === 'running' && !activity.working && activity.backgroundStopped === true
  const ring: DeclaredRing = bgStopped ? 'background-stopped' : stale ? 'stale' : status.state
  const label = bgStopped ? 'BACKGROUND WORK STOPPED' : status.state.toUpperCase()
  const summary = boundText(status.summary)
  const next = status.next ? boundText(status.next) : null
  const declaredAgo = formatAge(now - status.updatedAt)
  const lastEventAgo = lastEventAt !== null ? formatAge(now - lastEventAt) : null
  const parts = [bgStopped ? `${label} with the turn (declared RUNNING)` : stale ? `${label} (stale)` : label]
  if (summary) parts.push(`"${summary}"`)
  parts.push(`declared ${declaredAgo}`)
  if (lastEventAgo) parts.push(`last event ${lastEventAgo}`)
  return { ring, label, stale, tooltip: parts.join(' · '), summary, next, declaredAgo, lastEventAgo }
}
