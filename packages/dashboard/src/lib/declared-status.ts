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
  /** null when the session's last daemon event time is unknown. */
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

export function isDeclaredRunningStale(
  status: Pick<DeclaredStatus, 'state' | 'updatedAt'>,
  lastActivityAt: number | null | undefined,
  now: number,
): boolean {
  if (status.state !== 'running') return false
  const since = typeof lastActivityAt === 'number' && Number.isFinite(lastActivityAt)
    ? lastActivityAt
    : status.updatedAt
  return now - since >= DECLARED_RUNNING_STALE_MS
}

export function describeDeclaredStatus(
  status: DeclaredStatus | null | undefined,
  lastActivityAt: number | null | undefined,
  now: number,
): DeclaredStatusView | null {
  if (!status) return null
  const stale = isDeclaredRunningStale(status, lastActivityAt, now)
  const ring: DeclaredRing = stale ? 'stale' : status.state
  const label = status.state.toUpperCase()
  const summary = boundText(status.summary)
  const next = status.next ? boundText(status.next) : null
  const declaredAgo = formatAge(now - status.updatedAt)
  const lastEventAgo = typeof lastActivityAt === 'number' && Number.isFinite(lastActivityAt)
    ? formatAge(now - lastActivityAt)
    : null
  const parts = [stale ? `${label} (stale)` : label]
  if (summary) parts.push(`"${summary}"`)
  parts.push(`declared ${declaredAgo}`)
  if (lastEventAgo) parts.push(`last event ${lastEventAgo}`)
  return { ring, label, stale, tooltip: parts.join(' · '), summary, next, declaredAgo, lastEventAgo }
}
