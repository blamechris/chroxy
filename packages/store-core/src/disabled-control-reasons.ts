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
import type { PermissionMode } from './handlers/permission'
import { canonicalProviderTag } from './models-by-provider'
import type { PermissionModesByProvider } from './permission-modes-by-provider'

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

export interface ConnectionBillingInput {
  entitlement: { route: string }
  provenance: { source: string }
}

/**
 * #9747: who pays for a session on the selected connection, or null when the
 * provider's own billing line is right. An explicit API connection bills its key
 * whatever login the host has, so the provider's line would name the wrong
 * account.
 */
export function connectionBillingText(connection: ConnectionBillingInput | null | undefined): string | null {
  if (connection?.provenance.source !== 'configured' || connection.entitlement.route !== 'api') return null
  return 'Billed per token to this API key, not to a subscription'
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
  /**
   * Display name of the provider the modes belong to. Null when the caller does
   * not know it (the header before a session's provider is listed): the
   * sentences then say "this provider".
   */
  providerLabel: string | null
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

/**
 * The option label for a mode the provider cannot honour: "Plan (not available
 * for Claude Code)". Built here so the New Session modal and the session
 * header word the same gap the same way. Without a provider name the daemon's
 * own "(unavailable)" wording stays, which is still true.
 */
export function unsupportedPermissionModeLabel(label: string, providerLabel?: string | null): string {
  const plain = plainModeLabel(label)
  const provider = providerLabel?.trim()
  return provider ? `${plain} (not available for ${provider})` : `${plain} (unavailable)`
}

/** The provider capabilities that decide which permission modes it can honour. */
export interface PermissionModeCapabilities {
  permissionFloor?: boolean
  autoPermissionMode?: boolean
  /** Missing counts as capable; only an explicit `false` withholds Plan. */
  planMode?: boolean
}

type PermissionModeEnforcement = NonNullable<PermissionMode['enforcement']>

/**
 * Whether a provider can honour `mode`, from its own capabilities. Auto needs
 * `autoPermissionMode`; Plan needs `planMode` (claude-tui and others report
 * `false`). Anything not declared false is supported.
 */
export function permissionModeSupport(
  mode: string,
  capabilities: PermissionModeCapabilities | null | undefined,
): { supported: boolean; enforcement: PermissionModeEnforcement } {
  if (mode === 'auto' && capabilities?.autoPermissionMode === false) {
    return { supported: false, enforcement: 'unsupported' }
  }
  if (mode === 'plan' && capabilities?.planMode === false) {
    return { supported: false, enforcement: 'unsupported' }
  }
  return {
    supported: true,
    enforcement: capabilities?.permissionFloor === true ? 'chroxy' : 'unknown',
  }
}

/** The four standard modes, in display order; what a provider with no held roster offers. */
export const STANDARD_PERMISSION_MODES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'approve', label: 'Approve' },
  { id: 'acceptEdits', label: 'Accept Edits' },
  { id: 'auto', label: 'Auto' },
  { id: 'plan', label: 'Plan' },
]

export interface CreatePermissionModeOptionsInput {
  /** Every roster the client holds, keyed by provider. */
  byProvider: PermissionModesByProvider | null | undefined
  /** The provider chosen in the dialog (not the active session's). */
  provider: string | null | undefined
  /** That provider's own capabilities from the provider list; null when unknown. */
  capabilities: PermissionModeCapabilities | null | undefined
  /** The server's `allowAutoPermissionMode` gate is off. */
  autoGateOff: boolean
}

export interface CreatePermissionModeOption {
  id: string
  /** Plain label, without any "(unavailable)" suffix. */
  label: string
  /** The roster entry for the chosen provider, when the client holds one. */
  rosterEntry: PermissionMode | null
  /** Whether the chosen provider can honour the mode at all. */
  supported: boolean
  enforcement: PermissionModeEnforcement
  /** Held by the server's Auto opt-in rather than by the provider. */
  gated: boolean
  /** Can be picked and sent: supported and not gated. */
  selectable: boolean
}

/**
 * The permission modes the New Session dialog lists for the provider chosen IN
 * the dialog (#9729). The client only ever holds the roster of the provider an
 * active session runs on (#7760), so this never reads another provider's roster:
 * it takes the chosen provider's own roster when one is held, else the standard
 * four modes. A mode the roster lacks that is standard is still listed, so Plan
 * is never silently absent. Each mode is then marked selectable from the CHOSEN
 * provider's capabilities and the server's Auto gate, never from the roster's own
 * `supported` flag (which describes whichever provider sent it).
 */
export function deriveCreatePermissionModeOptions(
  input: CreatePermissionModeOptionsInput,
): CreatePermissionModeOption[] {
  const key = canonicalProviderTag(input.provider)
  const held = key === null ? undefined : (input.byProvider ?? {})[key]
  const roster = held && held.length > 0 ? held : []
  const byId = new Map(roster.map((m) => [m.id, m] as const))
  const base: Array<{ id: string; label: string }> = STANDARD_PERMISSION_MODES.map((m) => ({
    id: m.id,
    label: byId.get(m.id)?.label ?? m.label,
  }))
  for (const m of roster) {
    if (!base.some((b) => b.id === m.id)) base.push({ id: m.id, label: m.label })
  }
  return base.map((m) => {
    const support = permissionModeSupport(m.id, input.capabilities)
    const gated = m.id === 'auto' && support.supported && input.autoGateOff
    return {
      id: m.id,
      label: plainModeLabel(m.label),
      rosterEntry: byId.get(m.id) ?? null,
      supported: support.supported,
      enforcement: support.enforcement,
      gated,
      selectable: support.supported && !gated,
    }
  })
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
  const provider = input.providerLabel?.trim() || 'this provider'
  const parts: string[] = []
  if (input.autoAdapterUnsupported) {
    parts.push(
      `Auto is unavailable for ${provider}: its adapter cannot intercept protected-path or secret-read actions before execution.`,
    )
  } else if (input.autoGateOff) {
    parts.push(AUTO_GATE_OFF_NOTE)
  }
  const others = input.otherUnsupportedLabels.map(plainModeLabel).filter(Boolean)
  if (others.length > 0) {
    parts.push(`${joinLabels(others)} ${others.length === 1 ? 'is' : 'are'} not available for ${provider}.`)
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
 * said only where the reconnect banner's Reconnect button is shown and keeps the
 * session (`retryConnection`, #5284): `server_down` always, and `disconnected`
 * when the chat is on screen and a retry has a target (#9706, see
 * `COMPOSER_DISCONNECTED_RECONNECT_REASON`). "your draft is kept" is said where
 * the dashboard retries on its own or that button is shown. The `disconnected`
 * entry here is the plain fact, for the case where no such button is on screen
 * (no session listed, so a full-screen state owns the Reconnect; or no
 * connection a retry could target); it promises nothing.
 */
export const COMPOSER_DISABLED_REASONS: Readonly<Record<ComposerDisabledPhase, string>> = {
  disconnected: 'Disconnected from the server.',
  connecting: 'Connecting — your draft is kept.',
  reconnecting: 'Reconnecting — your draft is kept.',
  server_restarting: 'Server restarting — your draft is kept.',
  server_down: 'Server appears to be down — reconnect to send. Your draft is kept.',
}

/**
 * The `disconnected` sentence when the reconnect banner is on screen: the
 * dashboard is disconnected with sessions listed and `retryConnection` has a
 * target (#9706). The button it names resumes the same connection and keeps the
 * per-session drafts, so the draft promise is true there.
 */
export const COMPOSER_DISCONNECTED_RECONNECT_REASON = 'Disconnected — reconnect to send. Your draft is kept.'

/**
 * The banner's message when the connection ended in `disconnected` with no
 * error text to show (an intentional Disconnect, a server that stopped).
 */
export const DISCONNECTED_BANNER_FALLBACK = 'Disconnected from the server.'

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

export interface ComposerDisabledReasonOptions {
  /**
   * The reconnect banner's Reconnect button is on screen in the `disconnected`
   * phase. Only that phase reads it; every other phase's sentence already
   * matches what its phase shows.
   */
  reconnectOffered?: boolean
}

/** The reason the composer is disabled in `phase`, or null when connected (or the phase is unknown). */
export function deriveComposerDisabledReason(
  phase: ConnectionPhase,
  options: ComposerDisabledReasonOptions = {},
): string | null {
  if (!isComposerDisabledPhase(phase)) return null
  if (phase === 'disconnected' && options.reconnectOffered === true) return COMPOSER_DISCONNECTED_RECONNECT_REASON
  return COMPOSER_DISABLED_REASONS[phase]
}

/** The disabled-composer placeholder for `phase`, or null when connected (or the phase is unknown). */
export function deriveComposerDisabledPlaceholder(phase: ConnectionPhase): string | null {
  return isComposerDisabledPhase(phase) ? COMPOSER_DISABLED_PLACEHOLDERS[phase] : null
}

// ---------------------------------------------------------------------------
// Chat composer: why Stop is disabled (#9708).
// ---------------------------------------------------------------------------

/**
 * One sentence per phase for the Stop button. An interrupt is never held back and
 * sent after a reconnect: a Stop that lands seconds later would end a turn the
 * person may no longer mean to end, and until it lands the turn is still running
 * on the daemon. So while the dashboard is not connected Stop is disabled, and
 * this is why, worded for Stop (the composer's own line, which the textarea and
 * Send point at, talks about the draft). It claims nothing about a button that is
 * not on screen: only `server_down` always shows the banner's Reconnect.
 */
export const STOP_DISABLED_REASONS: Readonly<Record<ComposerDisabledPhase, string>> = {
  disconnected: 'Stop cannot reach the server: disconnected. The turn may still be running.',
  connecting: 'Stop cannot reach the server yet: still connecting. The turn may still be running.',
  reconnecting: 'Stop cannot reach the server: reconnecting. The turn may still be running.',
  server_restarting: 'Stop cannot reach the server: it is restarting. The turn may still be running.',
  server_down: 'Stop cannot reach the server: it appears to be down. Reconnect first. The turn may still be running.',
}

/** The reason Stop is disabled in `phase`, or null when connected (or the phase is unknown). */
export function deriveStopDisabledReason(phase: ConnectionPhase): string | null {
  return isComposerDisabledPhase(phase) ? STOP_DISABLED_REASONS[phase] : null
}

// ---------------------------------------------------------------------------
// Check-in chip: why its button is disabled (#9689).
// ---------------------------------------------------------------------------

/**
 * One sentence per phase for the "agent has gone quiet" check-in button. A
 * check-in is a message sent on the person's behalf, so it is never held for a
 * reconnect; while the app is not connected the button is disabled and this is
 * why.
 */
export const CHECK_IN_DISABLED_REASONS: Readonly<Record<ComposerDisabledPhase, string>> = {
  disconnected: 'Check-in unavailable: disconnected from the server.',
  connecting: 'Check-in unavailable: still connecting.',
  reconnecting: 'Check-in unavailable: reconnecting.',
  server_restarting: 'Check-in unavailable: the server is restarting.',
  server_down: 'Check-in unavailable: the server appears to be down.',
}

/** The reason the check-in button is disabled in `phase`, or null when connected (or the phase is unknown). */
export function deriveCheckInDisabledReason(phase: ConnectionPhase): string | null {
  return isComposerDisabledPhase(phase) ? CHECK_IN_DISABLED_REASONS[phase] : null
}

// ---------------------------------------------------------------------------
// New Session: a provider that is not ready, and a Create that is blocked (#9689).
// ---------------------------------------------------------------------------

/** What an unready provider's note says when the server sent no hint or detail. */
export const PROVIDER_CREDENTIALS_MISSING_TEXT = 'credentials missing'

export interface UnreadyProviderInput {
  id: string
  label: string
  ready: boolean
  auth?: { hint?: string | null; detail?: string | null } | null
}

export interface UnreadyProviderNote {
  id: string
  text: string
}

/**
 * One note per provider that cannot be chosen: its label plus the daemon's
 * how-to-enable hint (else its detail, else "credentials missing", the
 * dashboard's own fallback). For a client whose provider chip is disabled and
 * so cannot show a tooltip.
 */
export function deriveUnreadyProviderNotes(
  providers: ReadonlyArray<UnreadyProviderInput> | undefined | null,
): UnreadyProviderNote[] {
  const notes: UnreadyProviderNote[] = []
  for (const provider of providers ?? []) {
    if (provider.ready) continue
    const why = truncateReason(
      provider.auth?.hint?.trim() || provider.auth?.detail?.trim() || PROVIDER_CREDENTIALS_MISSING_TEXT,
      CONNECTION_NOTE_MESSAGE_MAX,
    )
    notes.push({ id: provider.id, text: `${truncateReason(provider.label, CONNECTION_NOTE_LABEL_MAX)}: ${why}` })
  }
  return notes
}

/** The chosen connection is no longer in the provider's list (the list came back without it). */
export const CONNECTION_MISSING_REASON = 'The selected connection is no longer available. Choose another.'

export interface CreateBlockedConnectionInput {
  /** The id the form holds ('' when none). */
  connectionId: string
  /** That connection's entry in the provider's list, when it is still there. */
  selectedConnection: { readiness: { state: string; message?: string | null } } | null | undefined
}

/**
 * Why Create is disabled for the selected connection: the daemon's readiness
 * message when it is blocked or unsupported, or that it is no longer offered.
 * Null when Create is not held by the connection.
 */
export function deriveCreateBlockedByConnectionReason(input: CreateBlockedConnectionInput): string | null {
  const { connectionId, selectedConnection } = input
  if (connectionId !== '' && !selectedConnection) return CONNECTION_MISSING_REASON
  const state = selectedConnection?.readiness.state
  if (state === 'blocked' || state === 'unsupported') {
    return connectionReadinessText(state, selectedConnection?.readiness.message)
  }
  return null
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

// ---------------------------------------------------------------------------
// Session tab and sidebar row: a session whose provider has not finished starting.
// ---------------------------------------------------------------------------

/** The short visible text on a starting session's tab and sidebar row. */
export const SESSION_STARTING_TEXT = 'Starting…'

/**
 * The full sentence for a starting session: the status dot's tooltip and label,
 * and the description assistive technology reads for the tab or row.
 */
export const SESSION_STARTING_REASON = 'Session starting — not ready to open yet'

/**
 * #9747: the New Session connection after the provider list or the provider
 * changed. The connection decides who pays, so a choice is only replaced when
 * the provider changed. While the choice is not offered it is kept, and the
 * dialog blocks Create.
 */
export function resolveConnectionChoice(
  current: string,
  connections: ReadonlyArray<{ id: string }> | undefined,
  providerChanged: boolean,
): string {
  if (current && connections?.some((c) => c.id === current)) return current
  if (current && !providerChanged) return current
  return connections?.[0]?.id ?? ''
}

/**
 * #9732 / #9844: the id prefix of a "Stop was not sent" notice. A notice describes the outage it
 * was raised in, so each client removes the ones carrying this prefix when the connection comes
 * back and leaves every other notice alone.
 */
export const STOP_NOT_SENT_ID_PREFIX = 'stop-not-sent'

/** True for a "Stop was not sent" notice (found by its id prefix, never by its wording). */
export function isStopNotSentNotice(notice: { id: string }): boolean {
  return notice.id.startsWith(`${STOP_NOT_SENT_ID_PREFIX}-`)
}
