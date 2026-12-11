/**
 * Declared session status presentation (#8706).
 *
 * An agent can declare its own status (running, blocked, done...). The dots,
 * tabs and header show that claim as a RING next to the observed busy fill,
 * with its age. Pure display logic: nothing here changes a session or sends a
 * message. `summary` / `next` are untrusted agent text — callers render them
 * as text only; `boundText` caps their length.
 */
import type { DeclaredStatus } from '@chroxy/protocol'

/**
 * A declared `running` with no daemon event for this long is shown amber and
 * "stale". Display-only default; the daemon-side reconciliation threshold
 * lives in #8709 and should be kept in step with it.
 */
export const DECLARED_RUNNING_STALE_MS = 10 * 60 * 1000

/** Longest agent text rendered in a tooltip or strip (schema caps at 280). */
export const DECLARED_TEXT_MAX_CHARS = 280

export type DeclaredRing = 'running' | 'idle' | 'done' | 'blocked' | 'stalled' | 'stale' | 'unknown'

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
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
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
 * - `serverAt`: `lastActivityAt` from the last session list (only as fresh as
 *   that list; the daemon does not push it per event).
 * - `clientAt`: the last event THIS client saw for the session
 *   (`lastClientActivityAt`), null until it has seen one.
 * - `working`: the session is observed working (busy, streaming, not idle or
 *   active agents).
 */
export interface DeclaredActivity {
  serverAt?: number | null
  clientAt?: number | null
  working?: boolean
}

const isTs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0

/**
 * The time of the last event we can vouch for: the larger of the server's and
 * this client's. A working session this client has seen no event for has no
 * vouched time (the server's list time may be many minutes behind a live turn),
 * so it returns null rather than a possibly false age.
 */
export function lastKnownEventAt(activity: DeclaredActivity): number | null {
  const times = [activity.serverAt, activity.clientAt].filter(isTs)
  if (activity.working && !isTs(activity.clientAt)) return null
  return times.length ? Math.max(...times) : null
}

/**
 * Stale = declared running, not vouched fresh. A working session with no
 * client-observed event is never stale (we cannot tell); otherwise the freshest
 * known event, or the declaration time when none is known, must be at least
 * DECLARED_RUNNING_STALE_MS old.
 */
export function isDeclaredRunningStale(
  status: Pick<DeclaredStatus, 'state' | 'updatedAt'>,
  activity: DeclaredActivity,
  now: number,
): boolean {
  if (status.state !== 'running') return false
  if (activity.working && !isTs(activity.clientAt)) return false
  const since = lastKnownEventAt(activity) ?? status.updatedAt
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
  const ring: DeclaredRing = stale ? 'stale' : status.state
  const label = status.state.toUpperCase()
  const summary = boundText(status.summary)
  const next = status.next ? boundText(status.next) : null
  const declaredAgo = formatAge(now - status.updatedAt)
  const lastEventAgo = lastEventAt !== null ? formatAge(now - lastEventAt) : null
  const parts = [stale ? `${label} (stale)` : label]
  if (summary) parts.push(`"${summary}"`)
  parts.push(`declared ${declaredAgo}`)
  if (lastEventAgo) parts.push(`last event ${lastEventAgo}`)
  return { ring, label, stale, tooltip: parts.join(' · '), summary, next, declaredAgo, lastEventAgo }
}
