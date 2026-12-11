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
// Check-in chip: disabled whenever the client is not connected.
// ---------------------------------------------------------------------------

export const CHECK_IN_DISCONNECTED_REASON = 'Disconnected — reconnect to check in.'
export const CHECK_IN_RECONNECTING_REASON = 'Reconnecting — check in once connected.'

/**
 * The reason the check-in chip's button is disabled, or null while connected.
 * `connecting`, `reconnecting` and `server_restarting` resolve by themselves;
 * `disconnected` and `server_down` need the user to reconnect.
 */
export function deriveCheckInReason(phase: ConnectionPhase): string | null {
  switch (phase) {
    case 'connected':
      return null
    case 'connecting':
    case 'reconnecting':
    case 'server_restarting':
      return CHECK_IN_RECONNECTING_REASON
    default:
      return CHECK_IN_DISCONNECTED_REASON
  }
}

/** The chip's visible label: the elapsed silence, then the reason when disabled. */
export function checkInChipLabel(elapsed: string, reason: string | null): string {
  const base = `Agent quiet for ${elapsed}`
  return reason ? `${base}. ${reason}` : base
}

// ---------------------------------------------------------------------------
// Create Session: connections that cannot be picked.
// ---------------------------------------------------------------------------

/** Longest label / readiness message shown in a blocked-connection note. */
export const CONNECTION_NOTE_LABEL_MAX = 60
export const CONNECTION_NOTE_MESSAGE_MAX = 160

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
 * label plus the daemon's readiness message. A disabled <option> cannot be
 * selected, so the selected-connection line never gets to show these.
 * `readiness.message` is a daemon-written sentence (nullable, schema-capped at
 * 512 characters); it is shortened here and a null/empty one gets a plain
 * fallback by state.
 */
export function deriveBlockedConnectionNotes(
  connections: ReadonlyArray<BlockedConnectionInput> | undefined | null,
): BlockedConnectionNote[] {
  const notes: BlockedConnectionNote[] = []
  for (const connection of connections ?? []) {
    const state = connection.readiness.state
    if (state !== 'blocked' && state !== 'unsupported') continue
    const message = truncateReason(connection.readiness.message ?? '', CONNECTION_NOTE_MESSAGE_MAX)
      || (state === 'blocked' ? 'Not ready.' : 'Not supported on this host.')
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
  const others = input.otherUnsupportedLabels.filter(Boolean)
  if (others.length > 0) {
    parts.push(`${joinLabels(others)} ${others.length === 1 ? 'is' : 'are'} not available for ${input.providerLabel}.`)
  }
  return parts.length > 0 ? parts.join(' ') : null
}
