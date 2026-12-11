/**
 * Why a control is greyed out, in words (#8222).
 *
 * A `title` on a disabled control does not show in most browsers and never on
 * touch, so each control below gets its reason as visible text. The wording and
 * the conditions that produce it live here, once, so the dashboard renders them
 * and the mobile app can reuse them (the same split as `worktree-switch.ts`,
 * #8213 / #8214). Every function is pure: it returns the reason, or `null`
 * when the control is enabled and nothing needs saying.
 */
import type { ConnectionPhase } from './types/connection'

/** Cut `text` to at most `max` characters, ending in an ellipsis when cut. */
export function truncateReason(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

// ---------------------------------------------------------------------------
// Create Session: connections that cannot be picked.
// ---------------------------------------------------------------------------

/** Longest label / readiness message shown in a blocked-connection note. */
export const CONNECTION_NOTE_LABEL_MAX = 60
export const CONNECTION_NOTE_MESSAGE_MAX = 160

/**
 * The daemon's readiness message for a connection, shortened; a null/empty one
 * gets a plain fallback by state. Shared by the blocked-connection notes and the
 * selected connection's route line, so the two never word the same gap twice.
 */
export function connectionReadinessText(state: string, message: string | null | undefined): string {
  const text = truncateReason(message ?? '', CONNECTION_NOTE_MESSAGE_MAX)
  if (text) return text
  if (state === 'blocked') return 'Not ready.'
  if (state === 'unsupported') return 'Not supported on this host.'
  return ''
}

export interface BlockedConnectionInput {
  id: string
  label: string
  readiness: { state: string; message?: string | null }
}

export interface BlockedConnectionNote {
  id: string
  text: string
}

/**
 * One note per connection whose readiness is `blocked` or `unsupported`: its
 * label plus the daemon's readiness message, except the SELECTED one (its
 * message is already on screen). A disabled <option> cannot be
 * selected, so the selected-connection line never gets to show these.
 * `readiness.message` is a daemon-written sentence (nullable, schema-capped at
 * 512 characters); it is shortened here and a null/empty one gets a plain
 * fallback by state.
 */
export function deriveBlockedConnectionNotes(
  connections: ReadonlyArray<BlockedConnectionInput> | undefined | null,
  selectedId?: string | null,
): BlockedConnectionNote[] {
  const notes: BlockedConnectionNote[] = []
  for (const connection of connections ?? []) {
    // The selected connection's message already shows in the route line and
    // the fix hint; a third copy would only repeat it.
    if (connection.id === selectedId) continue
    const state = connection.readiness.state
    if (state !== 'blocked' && state !== 'unsupported') continue
    const message = connectionReadinessText(state, connection.readiness.message)
    const label = truncateReason(connection.label, CONNECTION_NOTE_LABEL_MAX)
    notes.push({ id: connection.id, text: `${label}: ${message}` })
  }
  return notes
}

// ---------------------------------------------------------------------------
// Create Session: permission modes that cannot be picked.
// ---------------------------------------------------------------------------

export const AUTO_GATE_OFF_NOTE =
  'Auto is disabled on this server: allowAutoPermissionMode is not enabled, so no session can switch to Auto. Set allowAutoPermissionMode: true in the server config file on the dev machine (Settings → Security in the desktop app), then restart the daemon.'

export interface PermissionModeNoteInput {
  /** Display name of the provider chosen for the new session. */
  providerLabel: string
  /** The provider's adapter has no Auto mode. Wins over the server gate. */
  autoAdapterUnsupported: boolean
  /** The server's `allowAutoPermissionMode` opt-in is off. */
  autoGateOff: boolean
  /** Labels of the OTHER modes (not Auto) this provider cannot honour. */
  otherUnsupportedLabels: ReadonlyArray<string>
}

/** The daemon appends " (unavailable)" to a mode label it cannot honour; the sentence wants the plain name. */
export function plainModeLabel(label: string): string {
  return label.replace(/\s*\(unavailable\)\s*$/i, '').trim()
}

function joinLabels(labels: ReadonlyArray<string>): string {
  if (labels.length <= 1) return labels.join('')
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
}

/**
 * The note shown under the permission-mode select: why Auto is unavailable
 * (kept word for word from #8619), then which other modes are not available
 * for this provider. Null when every mode can be picked.
 */
export function derivePermissionModeNote(input: PermissionModeNoteInput): string | null {
  const parts: string[] = []
  if (input.autoAdapterUnsupported) {
    parts.push(
      `Auto is unavailable for ${input.providerLabel}: its adapter cannot intercept protected-path or secret-read actions before execution.`,
    )
  } else if (input.autoGateOff) {
    parts.push(AUTO_GATE_OFF_NOTE)
  }
  const others = input.otherUnsupportedLabels.map(plainModeLabel).filter(Boolean)
  if (others.length > 0) {
    parts.push(`${joinLabels(others)} ${others.length === 1 ? 'is' : 'are'} not available for ${input.providerLabel}.`)
  }
  return parts.length > 0 ? parts.join(' ') : null
}

// ---------------------------------------------------------------------------
// Chat composer: why it is disabled (the dashboard is not connected).
// ---------------------------------------------------------------------------

/**
 * The connection phases the composer can be disabled in: every phase but
 * `connected`. Derived from `ConnectionPhase`, so a phase added there makes the
 * two tables below a type error until it gets its sentence and placeholder,
 * instead of a disabled composer with a blank line.
 */
export type ComposerDisabledPhase = Exclude<ConnectionPhase, 'connected'>

/**
 * One sentence per phase, in the voice of "Session initializing — your draft is
 * kept." Each sentence claims only what is on screen. "reconnect to send" is
 * said only for `server_down`, where the reconnect banner's Retry is shown and
 * keeps the session (`retryConnection`, #5284). "your draft is kept" is said
 * where the dashboard retries on its own or that Retry is shown. `disconnected`
 * with sessions listed shows no Reconnect control, and the one control that
 * reconnects from there drops the draft, so that sentence states the fact and
 * promises nothing.
 */
export const COMPOSER_DISABLED_REASONS: Readonly<Record<ComposerDisabledPhase, string>> = {
  disconnected: 'Disconnected from the server.',
  connecting: 'Connecting — your draft is kept.',
  reconnecting: 'Reconnecting — your draft is kept.',
  server_restarting: 'Server restarting — your draft is kept.',
  server_down: 'Server appears to be down — reconnect to send. Your draft is kept.',
}

/** The textarea placeholder per disabled phase: names the state, promises nothing. */
export const COMPOSER_DISABLED_PLACEHOLDERS: Readonly<Record<ComposerDisabledPhase, string>> = {
  disconnected: 'Disconnected',
  connecting: 'Connecting...',
  reconnecting: 'Reconnecting...',
  server_restarting: 'Server restarting...',
  server_down: 'Server appears to be down',
}

function isComposerDisabledPhase(phase: ConnectionPhase): phase is ComposerDisabledPhase {
  return Object.prototype.hasOwnProperty.call(COMPOSER_DISABLED_REASONS, phase)
}

/** The reason the composer is disabled in `phase`, or null when connected (or the phase is unknown). */
export function deriveComposerDisabledReason(phase: ConnectionPhase): string | null {
  return isComposerDisabledPhase(phase) ? COMPOSER_DISABLED_REASONS[phase] : null
}

/** The disabled-composer placeholder for `phase`, or null when connected (or the phase is unknown). */
export function deriveComposerDisabledPlaceholder(phase: ConnectionPhase): string | null {
  return isComposerDisabledPhase(phase) ? COMPOSER_DISABLED_PLACEHOLDERS[phase] : null
}

// ---------------------------------------------------------------------------
// Chat composer: why "Restore draft" is disabled.
// ---------------------------------------------------------------------------

export const RESTORE_DRAFT_NEEDS_SESSION_REASON = 'Open a session first.'
export const RESTORE_DRAFT_SWITCH_REASON = 'Switch to the original session to restore this draft.'
export const RESTORE_DRAFT_COMPOSER_BUSY_REASON = 'Clear the composer first.'

export interface RestoreDraftInput {
  /** A session is active in the dashboard. */
  hasActiveSession: boolean
  /** The session the draft was typed in is still open. */
  originalExists: boolean
  /** The active session is that original session. */
  originalIsActive: boolean
  /** The composer already holds text or attachments, which a restore would overwrite. */
  composerHasContent: boolean
}

/**
 * The first cause that disables Restore draft, as one sentence; null when the
 * button is enabled. The order is the order of what the user can act on: with
 * no active session nothing else matters; with the original open elsewhere,
 * clearing the composer would not help (the text there belongs to the other
 * session), so switching comes before clearing.
 */
export function deriveRestoreDraftReason(input: RestoreDraftInput): string | null {
  if (!input.hasActiveSession) return RESTORE_DRAFT_NEEDS_SESSION_REASON
  if (input.originalExists && !input.originalIsActive) return RESTORE_DRAFT_SWITCH_REASON
  if (input.composerHasContent) return RESTORE_DRAFT_COMPOSER_BUSY_REASON
  return null
}
