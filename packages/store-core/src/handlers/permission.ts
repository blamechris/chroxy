/**
 * Permission handlers (audit P2-3 split).
 *
 * Permission-request lifecycle: `permission_request`, `permission_resolved`,
 * `permission_expired` (auto-handled system notice), `permission_timeout`
 * (auto-deny system notice), and `permission_rules_updated` (the
 * PermissionRule[] snapshot).
 *
 * Permission-mode controls: `permission_mode_changed`,
 * `available_permission_modes` (`handleAvailablePermissionModes` +
 * `PermissionMode`), and `confirm_permission_mode`. `handleAvailablePermissionModes`
 * + `PermissionMode` are also consumed by `handleAuthOk` in ./auth, which
 * imports them back from here (no cycle — this file never imports ./auth or
 * ./index).
 *
 * All routing + UX side effects stay at the call site; these only normalise the
 * wire payload. Re-exported from ./index (the barrel) so the public surface is
 * unchanged.
 */

import { permissionOutcomeForReason } from '@chroxy/protocol'
import type { ChatMessage, PermissionOutcomeKind } from '../types'
import { nextMessageId } from '../utils'
import { parseRawStringField, parseStringField, parseUnknownArrayField } from './_shared'

// ---------------------------------------------------------------------------
// permission_request / permission_resolved / permission_expired /
// permission_timeout / permission_rules_updated
// ---------------------------------------------------------------------------

/**
 * Permission rule shape advertised by the server in `permission_rules_updated`.
 *
 * The handler does NOT validate element shape — the cast matches the inline
 * `as PermissionRule[]` both clients used prior to the migration. Tightening
 * would be a behaviour change and is out of scope for #2661.
 */
export interface PermissionRule {
  tool: string
  decision: 'allow' | 'deny'
  pattern?: string
  /**
   * #6771: present + set to `'project'` on a DURABLE (persistent) rule — one
   * backed by the daemon's per-project rule store that survives a restart, as
   * opposed to a session-scoped rule (marker absent). Clients use it to badge
   * the rule and route its removal through the project-rule path.
   */
  persist?: 'project'
}

/**
 * Parsed payload from a `permission_request` message.
 *
 * App-only handler today (the dashboard parses inline against its own session
 * routing rules); extracted here so dashboard can adopt later. Returns the
 * verbatim wire fields with the same shallow validation the inline impls used.
 *
 * Per-field notes (behaviour-preserving):
 * - `requestId`: null when missing/non-string (caller skips the prompt).
 * - `tool` / `description`: null when missing/non-string. The app uses these
 *   to build the prompt content string `"${tool}: ${description}"` with a
 *   "Permission required" fallback at the call site.
 * - `input`: the raw message payload's `input` when it is a non-null
 *   non-array object; null otherwise (#3123). The declared
 *   `Record<string, unknown> | null` type now matches the runtime guard —
 *   arrays are rejected so the type is no longer a shallow lie.
 * - `sessionId`: explicit sessionId from the message (no active-session
 *   fallback here — pending-permission routing is platform-specific).
 * - `remainingMs`: numeric value forwarded verbatim, including 0; null for
 *   missing or non-number values. The call site converts to absolute
 *   `expiresAt = Date.now() + remainingMs` only when non-null.
 * - `floored` (#7974): the server's permission-floor verdict (#7971) -- `true`
 *   when the protected-path / secret-read floor forced this prompt to a human.
 *   `null` when the frame carried no boolean (a server older than the field), so
 *   a renderer can tell "not floored" (`false`) from "no verdict" (`null`); only
 *   `true` is ever acted on.
 *
 * Side effects (split streaming response, "Allow for Session" provider gate,
 * push session notification) all stay at the call site — they touch
 * platform-specific state.
 */
export interface PermissionRequestPayload {
  requestId: string | null
  tool: string | null
  description: string | null
  input: Record<string, unknown> | null
  sessionId: string | null
  remainingMs: number | null
  floored: boolean | null
  /** #8357: the provider's tool-use id (`null` when the frame carried none). */
  toolUseId: string | null
}

export function handlePermissionRequest(
  msg: Record<string, unknown>,
): PermissionRequestPayload {
  const requestId = parseRawStringField(msg, 'requestId')
  const tool = parseRawStringField(msg, 'tool')
  const description = parseRawStringField(msg, 'description')
  const input = parseToolInput(msg.input)
  const sessionId = parseRawStringField(msg, 'sessionId')
  const remainingMs = typeof msg.remainingMs === 'number' ? msg.remainingMs : null
  const floored = typeof msg.floored === 'boolean' ? msg.floored : null
  const toolUseId = parseRawStringField(msg, 'toolUseId')
  return { requestId, tool, description, input, sessionId, remainingMs, floored, toolUseId }
}

/**
 * The tool input a wire frame carries, as `ChatMessage.toolInput` holds it: a
 * non-null, non-array object, else `null`. The ONE rule for it, shared by the live
 * `permission_request` and the replayed `permission_outcome` (#8503), so a record
 * rebuilt from history holds exactly what the card it replaces held.
 */
function parseToolInput(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Parsed payload from a `permission_resolved` message.
 *
 * App-only handler today (dashboard parses inline). Returns the requestId and
 * decision string verbatim — the decision is NOT validated against an enum to
 * match the prior inline `msg.decision as string` cast. The call site searches
 * all session states for the matching prompt and applies its own UX side
 * effects (clearing pending state, dismissing notification banners).
 */
export interface PermissionResolvedPayload {
  requestId: string | null
  /**
   * #8470: the resolved QUESTION's id, on the question variant (a question a newer
   * one superseded). Mutually exclusive with `requestId` on the wire.
   */
  toolUseId: string | null
  decision: string | null
  /**
   * #8374: why the server resolved the prompt (`'user'`, `'timeout'`, `'stopped'`, `'aborted'`,
   * ...), or null when the frame carried none (the hook route and other-client
   * broadcasts). Only the reasons in `PERMISSION_NO_DECISION_REASON_OUTCOMES`
   * (stopped, timeout, aborted, cleared) are acted on.
   */
  reason: string | null
  /**
   * #8517: `'session'` when the answer was "Allow for Session" (the `decision` is then
   * the plain `allow`), or null when the frame carried none: any other resolution,
   * and a daemon older than the field. Only `'session'` is acted on.
   */
  scope: string | null
  /**
   * #9582: on the ANSWERED question variant (`reason: 'answered'`), the flat answer
   * that landed (the typed text for an "Other" answer), or null.
   */
  answer: string | null
  /** #9582: the multi-question answers map on the answered question variant, or null. */
  answers: Record<string, string | string[]> | null
}

/** #9582: keep only the well-formed entries of a wire `answers` map. */
function parseAnswersField(msg: Record<string, unknown>): Record<string, string | string[]> | null {
  const raw = msg.answers
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out[k] = v as string[]
  }
  return Object.keys(out).length > 0 ? out : null
}

export function handlePermissionResolved(
  msg: Record<string, unknown>,
): PermissionResolvedPayload {
  return {
    requestId: parseRawStringField(msg, 'requestId'),
    toolUseId: parseRawStringField(msg, 'toolUseId'),
    decision: parseRawStringField(msg, 'decision'),
    reason: parseRawStringField(msg, 'reason'),
    scope: parseRawStringField(msg, 'scope'),
    answer: parseRawStringField(msg, 'answer'),
    answers: parseAnswersField(msg),
  }
}

/** The scope a `permission_resolved` carries for "Allow for Session" (#8517). */
export const PERMISSION_SESSION_SCOPE = 'session'

/**
 * #8517: the token a resolved prompt is stamped with. The wire `decision` of an
 * "Allow for Session" answer is a plain `allow`, so the echo of a client's own answer
 * used to overwrite the `allowSession` it had just set, and the record then grouped
 * with one-time allows and read "Allowed".
 *
 *   - an `allow` with `scope: 'session'` is `allowSession`;
 *   - an `allow` with no scope (a daemon older than the field) keeps a more specific
 *     allow this client already recorded for the prompt (`allowSession`,
 *     `allowAlways`) instead of downgrading it. Polarity is what the echo decides,
 *     scope is only ever narrowed from what this client knew;
 *   - anything else is the decision, exactly as before.
 */
function resolvedAnswer(current: string | undefined, resolved: PermissionResolvedPayload): string | undefined {
  const decision = resolved.decision
  if (decision === 'allow') {
    if (resolved.scope === PERMISSION_SESSION_SCOPE) return 'allowSession'
    if (current === 'allowSession' || current === 'allowAlways') return current
  }
  return decision ?? undefined
}

/**
 * #8374: the `permission_resolved` reason for a prompt the user cancelled with
 * Stop. The server resolves such a prompt as `decision: 'deny'` (the SDK's
 * canUseTool needs a verdict), so the decision alone cannot tell it from a user
 * Deny -- this is the only discriminator.
 */
export const PERMISSION_STOPPED_REASON = 'stopped'

// PERMISSION_ABORTED_REASON and PERMISSION_TIMEOUT_REASON (below) are no longer read by this
// handler (#8952: it reads PERMISSION_NO_DECISION_REASON_OUTCOMES). ABORTED stays a public export
// of @chroxy/store-core (re-exported from src/index.ts); TIMEOUT is exported from this file only,
// not from the package, and nothing reads it. Neither is read anywhere else in this repo.
/**
 * #8374: the `permission_resolved` reason for every OTHER abort of the turn's
 * controller -- a dead provider process, a stalled stream's watchdog, a
 * teardown. Not a Stop and not a user's refusal: nobody decided, so it carries
 * the meaning history gives it (`session-manager.js` journals it `expired`).
 */
export const PERMISSION_ABORTED_REASON = 'aborted'

/**
 * #8937: the `permission_resolved` reason for a prompt whose per-request timer
 * (5 minutes) ran out. The in-process providers (claude-sdk, BYOK, codex
 * app-server) resolve it as a deny so the SDK gets a verdict, and say so ONLY
 * here -- they never raise `permission_expired`. Nobody refused it, so it is the
 * `expired` record history journals it as (`permissionOutcomeForEvent`), and the
 * one the #7365 end-of-turn summary counts.
 */
export const PERMISSION_TIMEOUT_REASON = 'timeout'

/**
 * #8470: the `permission_resolved` reason for a QUESTION a newer question
 * replaced. Unlike the two above it is acted on only on the question variant
 * (`toolUseId`, no `requestId`).
 */
export const QUESTION_SUPERSEDED_REASON = 'superseded'

/**
 * #9582: the `permission_resolved` reason for a QUESTION someone answered. The
 * server broadcasts it to every client watching the session once an answer lands,
 * so a client that did not answer marks its card answered too. Acted on only on
 * the question variant (`toolUseId`, no `requestId`).
 */
export const QUESTION_ANSWERED_REASON = 'answered'

/**
 * Apply a `permission_resolved` frame to the prompt message it resolves. The one
 * place both clients' handlers do it, so the two cannot disagree about what a
 * Stop-cancelled prompt looks like.
 *
 *   - Stop (`reason: 'stopped'`): no decision was made, so `answered` is cleared
 *     and the message becomes a `stopped` record -- the same shape a replayed
 *     `permission_outcome: stopped` produces (see `reconcileHeldPermissionCard`),
 *     so a session switch changes nothing about it. A countdown still running is
 *     closed; one that already ended keeps its time. The renderers read
 *     `permissionOutcome` ahead of `answered`, so the card says "stopped".
 *   - Any other abort (`reason: 'aborted'`): nobody decided either, so the same
 *     no-decision shape, as an `expired` record -- what history journals for it,
 *     so the live card and its replay agree. Before this it was stamped as an
 *     answered deny and read "Denied" live but "expired" after a switch.
 *   - A timer that ran out (`reason: 'timeout'`, #8937): the same `expired` record.
 *   - A prompt the turn ended with still open (`reason: 'cleared'`, #8952): the same
 *     `expired` record. Every reason above lives in ONE table,
 *     `PERMISSION_NO_DECISION_REASON_OUTCOMES` in `@chroxy/protocol`, which the
 *     server journal reads too.
 *   - anything else: the decision is the answer, exactly as before -- except that an
 *     `allow` never overwrites the `allowSession` / `allowAlways` this client already
 *     recorded, and one carrying `scope: 'session'` is `allowSession` (#8517).
 *
 * Returns a new message; the caller owns finding it.
 */
export function applyPermissionResolved(
  m: ChatMessage,
  resolved: PermissionResolvedPayload,
  now: number,
): ChatMessage {
  // #8952: the SAME table the server journals from, so a live card and its replay agree.
  const noDecision = permissionOutcomeForReason(resolved.reason)
  if (noDecision) {
    return {
      ...m,
      permissionOutcome: noDecision,
      answered: undefined,
      answeredAt: undefined,
      options: undefined,
      ...(m.expiresAt !== undefined ? { expiresAt: Math.min(m.expiresAt, now) } : {}),
    }
  }
  return { ...m, answered: resolvedAnswer(m.answered, resolved), answeredAt: now, options: undefined }
}

/**
 * #7509 F5 -- the ONE merge rule for re-delivering a prompt the client already
 * holds: a re-sent `permission_request` (keyed on `requestId`) and a
 * re-delivered `user_question` (keyed on `toolUseId`) both land here.
 *
 * The held copy is the base, so every field it carries that the incoming copy
 * does not name survives -- the next field added to a prompt ChatMessage is kept
 * on BOTH paths instead of on whichever one spelled it out. `incoming` overlays
 * the fields the re-delivery refreshes (an explicit `undefined` clears). The
 * bubble's identity -- `id`, `timestamp` -- always stays the held one, so it
 * neither moves nor re-ages.
 *
 * `answered` is decided by the RE-DELIVERY, never inherited: it is `incoming.answered`
 * (absent counts as cleared -- a re-delivery proves the prompt is pending again, and
 * a replay-end placeholder must not ride along). A caller that holds a real decision
 * token passes `keepAnswered` to carry it across instead.
 *
 * Returns a new message; the caller owns finding it.
 */
export function reviveHeldPrompt(
  held: ChatMessage,
  incoming: Partial<ChatMessage>,
  options: { keepAnswered?: boolean } = {},
): ChatMessage {
  return {
    ...held,
    ...incoming,
    id: held.id,
    timestamp: held.timestamp,
    answered: options.keepAnswered ? held.answered : incoming.answered,
    // #9582: the confirmation belongs to the answer it confirms; it never outlives it.
    answerConfirmed: options.keepAnswered ? held.answerConfirmed : incoming.answerConfirmed,
    // #9072: "a permission is on its way" belongs to the arrival it came with. A
    // re-delivery that omits it proves nothing is on its way now (the permission
    // may have resolved while the client was away), so a stale mark never survives.
    awaitingPermission: incoming.awaitingPermission,
  }
}

/**
 * Parsed payload from a `permission_outcome` message (#8348): the server's
 * durable record of how a permission prompt ended, delivered inside a history
 * replay (the live `permission_*` frames are transient and are not replayed).
 *
 * `requestId` is the key a held live card is matched on; a payload without one is
 * malformed and parses to `null` (the caller drops it), as does an unknown
 * `outcome` — a card must never be built from a value no renderer knows how to
 * label. `tool` / `description` are what the client was shown when the prompt
 * was raised, defaulted to `''` when absent. `input` (#8503) is the tool input it
 * was shown with, parsed by the same rule as a live `permission_request`'s, or
 * `null` for an entry journaled before the field existed. `decision` (#8503) is
 * which allow the user chose on an `allowed` outcome (`allow` / `allowSession` /
 * `allowAlways`), `null` for any other outcome, an unknown token, or an entry
 * journaled before the field; it keeps a record of `allowAlways` (a persistent
 * rule) from being read back as a one-time allow.
 */
export interface PermissionOutcomePayload {
  requestId: string
  tool: string
  description: string
  outcome: PermissionOutcomeKind
  input: Record<string, unknown> | null
  decision: PermissionAllowDecision | null
  /** #8357: the provider's tool-use id the prompt carried, when the entry has one. */
  toolUseId: string | null
  sessionId: string | null
  timestamp: number | null
}

/** The decision tokens an `allowed` outcome may name (the server journals no other). */
export type PermissionAllowDecision = 'allow' | 'allowSession' | 'allowAlways'
const PERMISSION_ALLOW_DECISIONS: readonly string[] = ['allow', 'allowSession', 'allowAlways']

const PERMISSION_OUTCOME_KINDS: readonly string[] = ['allowed', 'denied', 'expired', 'stopped']

export function handlePermissionOutcome(
  msg: Record<string, unknown>,
): PermissionOutcomePayload | null {
  const requestId = parseRawStringField(msg, 'requestId')
  if (!requestId) return null
  const outcome = msg.outcome
  if (typeof outcome !== 'string' || !PERMISSION_OUTCOME_KINDS.includes(outcome)) return null
  return {
    requestId,
    tool: parseRawStringField(msg, 'tool') ?? '',
    description: parseRawStringField(msg, 'description') ?? '',
    outcome: outcome as PermissionOutcomeKind,
    input: parseToolInput(msg.input),
    decision:
      outcome === 'allowed' && typeof msg.decision === 'string' && PERMISSION_ALLOW_DECISIONS.includes(msg.decision)
        ? (msg.decision as PermissionAllowDecision)
        : null,
    toolUseId: parseRawStringField(msg, 'toolUseId'),
    sessionId: parseRawStringField(msg, 'sessionId'),
    timestamp: typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : null,
  }
}

/**
 * The transcript record for a {@link PermissionOutcomePayload}: a `prompt`
 * message that is never pending (no `options`, no `expiresAt`), shaped like the
 * live card (`content` is `"<tool>: <description>"`) so the two read the same.
 * `allowed` / `denied` also stamp `answered` with the decision token, so every
 * "was this prompt answered?" check (`isPermissionRequestAnswered`) agrees with
 * a live card that was answered; `expired` and `stopped` made no decision and
 * leave it unset.
 */
export function buildPermissionOutcomeMessage(payload: PermissionOutcomePayload): ChatMessage {
  const { requestId, tool, description, outcome, input, decision, sessionId, timestamp, toolUseId } = payload
  const content = tool
    ? (description ? `${tool}: ${description}` : tool)
    : (description || 'Permission required')
  return {
    id: nextMessageId('perm'),
    type: 'prompt',
    content,
    ...(tool ? { tool } : {}),
    requestId,
    // #8503: the input the prompt was shown with, when the server journaled it, so
    // the record (and a group of them) shows what was approved exactly as the live
    // card did. Absent for an older entry, which then has no input line.
    ...(input ? { toolInput: input } : {}),
    // #8357: pairs a replayed AskUserQuestion record with its question card.
    ...(toolUseId ? { permissionToolUseId: toolUseId } : {}),
    permissionOutcome: outcome,
    ...(outcome === 'allowed' ? { answered: decision ?? 'allow' } : {}),
    ...(outcome === 'denied' ? { answered: 'deny' } : {}),
    timestamp: timestamp ?? Date.now(),
    ...(sessionId ? { originSessionId: sessionId } : {}),
  }
}

/**
 * The reassurance shown when `permission_expired` arrives for a request the
 * user ALREADY answered — the #2833 race.
 *
 * Shared because both clients must say the same thing, and they say it through
 * different channels: the dashboard raises an info toast (#2839), the app has no
 * toast mechanism by design (#4878/#4879) and appends a system line to the
 * transcript instead. Different surface, identical words — which is only
 * guaranteed if there is one string. #7380.
 */
export const PERMISSION_ALREADY_ANSWERED_NOTICE =
  'Already answered — your response was already recorded'

/**
 * Parse a `permission_expired` message into the requestId plus a system
 * ChatMessage (mirrors `handleBudgetExceeded`'s shape).
 *
 * The system message text is the same line both clients append to the
 * matching prompt today: `"(Expired — this permission was already handled or
 * timed out)"`. The handler does NOT decide whether to apply it — the call
 * site gates on `requestId` and on whether the prompt was already answered.
 *
 * #7388: that gate is now ONE predicate, `isPermissionRequestAnswered`
 * (pending-permissions.ts), which both clients call — keyed on the prompt's own
 * `answered` decision token via `isPermissionDecision`, NOT a defined-check,
 * because `history_replay_end` stamps the placeholder `'(resolved)'` on
 * replayed prompts nobody answered (#7410 narrowed that sweep to the replayed
 * session and to prompts with no `requestId`, but replayed `user_question`
 * prompts are still stamped). It previously WAS platform-specific (dashboard:
 * `resolvedPermissions`; app: `answered`, #7380), which left the suppression
 * path — the one #7375 made routine — with no cross-client contract coverage,
 * because `resolvedPermissions` is not seedable by `FixtureInitialState`.
 *
 * What the two clients still legitimately differ on is the CHANNEL for the
 * reassurance: the dashboard raises an info toast, the app appends
 * {@link PERMISSION_ALREADY_ANSWERED_NOTICE} to the transcript. That difference
 * is pinned by a `divergent` contract fixture, not left to chance.
 */
export function handlePermissionExpired(msg: Record<string, unknown>): {
  requestId: string | null
  systemMessage: ChatMessage
} {
  const requestId = parseRawStringField(msg, 'requestId')
  return {
    requestId,
    systemMessage: {
      id: nextMessageId('system'),
      type: 'system',
      content: '(Expired — this permission was already handled or timed out)',
      timestamp: Date.now(),
    },
  }
}

/**
 * Parse a `permission_timeout` message (app-only today) into the requestId,
 * the tool name, and a system ChatMessage describing the auto-deny.
 *
 * `tool` defaults to `"permission"` when missing/non-string — matches the
 * inline `typeof msg.tool === 'string' ? msg.tool : 'permission'` guard. The
 * system message follows the inline pattern
 * `"Permission for \"${tool}\" was auto-denied (timed out)"`.
 *
 * The call site uses this to:
 *   - mark matching prompts in any session as auto-denied (UI-side),
 *   - dismiss matching notification banners,
 *   - push a `ServerError` toast with the same wording.
 */
export function handlePermissionTimeout(msg: Record<string, unknown>): {
  requestId: string | null
  tool: string
  systemMessage: ChatMessage
} {
  const requestId = parseRawStringField(msg, 'requestId')
  const tool = typeof msg.tool === 'string' ? msg.tool : 'permission'
  return {
    requestId,
    tool,
    systemMessage: {
      id: nextMessageId('system'),
      type: 'system',
      content: `Permission for "${tool}" was auto-denied (timed out)`,
      timestamp: Date.now(),
    },
  }
}

/**
 * Parsed payload from a `permission_rules_updated` message.
 *
 * `rules` is the array as-sent by the server when it is an array, else an
 * empty array. Per-element shape is NOT validated — matches the inline
 * `Array.isArray(msg.rules) ? (msg.rules as PermissionRule[]) : []` cast both
 * clients used. Tightening would be a behaviour change and is out of scope.
 *
 * `sessionId` is the message's explicit sessionId or null; the call site
 * applies its own active-session fallback (the app and dashboard both default
 * to `activeSessionId` when missing).
 */
export interface PermissionRulesUpdatedPayload {
  sessionId: string | null
  rules: PermissionRule[]
  /**
   * #6771: durable per-project rules ("always allow / deny"), each tagged
   * `persist:'project'` by the server. Empty array when the message omits the
   * field (older server) or carries no persistent rules. Kept SEPARATE from
   * `rules` so the session-rule round-trip (set_permission_rules) is unchanged.
   */
  persistentRules: PermissionRule[]
}

export function handlePermissionRulesUpdated(
  msg: Record<string, unknown>,
): PermissionRulesUpdatedPayload {
  const sessionId = parseRawStringField(msg, 'sessionId')
  const rules = parseUnknownArrayField(msg, 'rules') as PermissionRule[]
  const persistentRules = parseUnknownArrayField(msg, 'persistentRules') as PermissionRule[]
  return { sessionId, rules, persistentRules }
}

// ---------------------------------------------------------------------------
// permission_mode_changed
// ---------------------------------------------------------------------------

/** Extract the permission mode from a `permission_mode_changed` message. */
export function handlePermissionModeChanged(msg: Record<string, unknown>): { mode: string | null } {
  return { mode: parseStringField(msg, 'mode') }
}

// ---------------------------------------------------------------------------
// available_permission_modes
// ---------------------------------------------------------------------------

export interface PermissionMode {
  id: string
  label: string
  /**
   * #4019: optional human-readable explainer for the mode (e.g. "Auto-approve
   * every tool call without prompting"). The server's PERMISSION_MODES table
   * exports a description for every mode; we keep the field optional here so
   * older servers that pre-date the description plumbing still parse cleanly.
   */
  description?: string
  /** Whether the active provider can safely enter this mode. Missing on older servers. */
  supported?: boolean
  /** Which layer enforces the mode's stated safety properties. */
  enforcement?: 'chroxy' | 'native-sandbox' | 'unsupported' | 'unknown'
}

const PERMISSION_MODE_ENFORCEMENTS = new Set(['chroxy', 'native-sandbox', 'unsupported', 'unknown'])

/** Validate and extract permission modes from an `available_permission_modes` message. */
export function handleAvailablePermissionModes(
  msg: Record<string, unknown>,
): PermissionMode[] | null {
  if (!Array.isArray(msg.modes)) return null
  return (msg.modes as unknown[])
    .filter(
      (m): m is { id: string; label: string; description?: unknown; supported?: unknown; enforcement?: unknown } =>
        typeof m === 'object' &&
        m !== null &&
        typeof (m as { id: unknown }).id === 'string' &&
        typeof (m as { label: unknown }).label === 'string',
    )
    .map((m) => {
      const out: PermissionMode = { id: m.id, label: m.label }
      // #4019: pass through description when present + string-typed. Non-
      // strings (number, object, etc.) get dropped at the type boundary
      // rather than poisoning the typed shape downstream consumers see.
      if (typeof m.description === 'string') out.description = m.description
      if (typeof m.supported === 'boolean') out.supported = m.supported
      if (typeof m.enforcement === 'string' && PERMISSION_MODE_ENFORCEMENTS.has(m.enforcement)) {
        out.enforcement = m.enforcement as PermissionMode['enforcement']
      }
      return out
    })
}

// ---------------------------------------------------------------------------
// confirm_permission_mode
// ---------------------------------------------------------------------------

export interface PendingPermissionConfirm {
  mode: string
  warning: string
}

/**
 * Extract the mode + warning text from a `confirm_permission_mode` message.
 *
 * Returns the pending-confirmation payload when the server included a valid
 * `mode` string, or null when the message is malformed (caller should leave
 * existing pending state alone in that case — matches both clients' prior
 * inline behavior).
 */
export function handleConfirmPermissionMode(
  msg: Record<string, unknown>,
): PendingPermissionConfirm | null {
  const mode = parseRawStringField(msg, 'mode')
  if (!mode) return null
  const warning = typeof msg.warning === 'string' ? msg.warning : 'Are you sure?'
  return { mode, warning }
}
