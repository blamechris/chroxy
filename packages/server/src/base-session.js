/**
 * BaseSession — shared state and behavior for all session providers.
 *
 * Extracts the common state machine (busy/ready flags, message counter,
 * agent tracking) and shared method patterns (setModel guard,
 * setPermissionMode validation, _clearMessageState) so CliSession,
 * SdkSession, and GeminiSession don't duplicate them.
 */
import { runInputLane, cancelInputPreparations } from './input-lane.js'
import { EventEmitter } from 'events'
import { stillAuthorized } from './connection-authority.js'
import { randomBytes } from 'crypto'
import { SERVER_ASSIGNED_ID_PREFIX, isServerAssignedMessageId } from './server-assigned-message-id.js'
import { resolveModelId } from './models.js'
import { modelCommandMismatch, modelSwitchUnsupportedMessage } from './model-command.js'
import {
  formatSkillsForPrompt,
  SKILLS_PROMPT_HEADER,
} from './skills-loader.js'
import { SkillsManager } from './skills-manager.js'
import { BackgroundShellTracker } from './background-shell-tracker.js'
import { parseBackgroundTasksSnapshot } from './background-task-snapshot.js'
import { deriveBusyReason } from './session-busy-state.js'
import { isOperatorTimeoutInRange } from './duration.js'
import { createLogger } from './logger.js'
import { ActivityRegistry } from './activity-registry.js'
import { ALLOWED_PERMISSION_MODE_IDS } from './handler-utils.js'
import { assertProviderPermissionModeSupported, getProviderPermissionModeSupport } from './permission-mode-support.js'
import { AGENT_DESCRIPTION_MAX } from './claude-stream-parser.js'
import { sanitizeToolInput } from './redaction.js'
import { isTurnTerminationReason, describeTurnTermination } from '@chroxy/protocol'
import { isTurnOutcome } from './turn-outcome.js'
import { PROJECT_INSTRUCTION_BUDGET_BYTES } from './provider-customization.js'

const log = createLogger('base-session')
// A provider can put a flushed item back in the queue. Its next dispatch must
// observe the original admission callback rather than nesting attempt observers.
// Providers must pass sendOptions through (or spread them) so this key survives a re-queue.
const DEQUEUED_SEND_OPTIONS = Symbol('dequeuedSendOptions')

/**
 * #7397: how long a tracked background agent or shell must stay missing from
 * Claude Code's `background_tasks_changed` list, without being named again and
 * without its own stop event, before it is ended from the list. A list that
 * arrives late, or names a task under a type we did not expect, must not end
 * live work (for claude-sdk a task that is no longer tracked is not live work
 * at the prompt's result, so the query can be closed under it).
 */
export const BACKGROUND_SNAPSHOT_GRACE_MS = 30 * 1000

/**
 * #7397: the grace timer is a TICK: it is armed for at most this long at a
 * time, and every tick (and every well-formed task list) checks how late the
 * timer it replaces fired. Fired more than this late, the process did not run
 * for that long (the machine slept, the process was stopped, the event loop
 * was blocked), so whatever the stream delivered in the meantime has not been
 * read yet: nothing is ended and every mark's wait starts again. This does not
 * depend on whether the platform clock counts time asleep: on macOS it does.
 *
 * With a tick and a slack of 5 s, a pause of more than 10 s anywhere in the
 * wait is always seen. A shorter pause can go unseen and then shortens the wait
 * by at most its own length, so an entry ends with at least 20 s of awake time.
 * Unseen stalls are NOT added up: each tick can hide a stall of up to 10 s, so
 * a process stalled for seconds at every tick can end an entry with far less
 * than 30 s of running time. Known limit; what is guaranteed when an entry is
 * ended is that the process ran within the last 10 s and that no list read in
 * the last 30 s named the entry.
 */
export const BACKGROUND_SNAPSHOT_LATE_SLACK_MS = 5 * 1000

// #8252: the text of a synthesized `tool_result` for a tool whose turn ended
// with no result and no termination reason (see `_sweepUnresolvedToolStarts`).
// A termination reason gets its own `describeTurnTermination(reason).summary`;
// this is the protocol's neutral wording for "no reason known", so the two cannot
// drift and neither claims the tool did not run.
export const UNFINISHED_TOOL_RESULT_TEXT = describeTurnTermination().summary

// #3805: opt-in Chroxy context paragraph. Prepended to `_buildSystemPrompt()`
// output when `chroxyContextHint` is true so the model knows it's running
// inside Chroxy's remote-terminal front-end and can adjust its output for
// mobile clients (narrower code blocks, no wide ASCII diagrams). Kept short
// (~50 words) to minimise token overhead on every turn.
export const CHROXY_CONTEXT_HINT_TEXT =
  'You are running inside Chroxy, a remote-control front-end that bridges this session to a mobile phone over a Cloudflare tunnel. ' +
  'The user may be on a small screen. Prefer concise, copyable answers; keep code blocks narrow (<80 cols); ' +
  'avoid ASCII diagrams and wide tables; chunk long output so it scrolls smoothly on mobile.'

// #9808: for a provider whose background subagents and background shells are
// stopped when the turn ends (`static backgroundWorkEndsWithTurn === true`),
// one short paragraph telling the model so up front. Nothing resumes the
// session after such a turn except, at most once, the daemon's own follow-up.
export const BACKGROUND_WORK_ENDS_WITH_TURN_TEXT =
  'In this session, background subagents and background shells are stopped when your turn ends. ' +
  'Run such work in the foreground and wait for it inside the turn instead of starting it in the background.'

// #4660: per-session user-authored preamble, prepended to `_buildSystemPrompt()`
// output every turn so the user can pre-load context once instead of retyping
// it in every message. Cap at 4000 chars so a hand-edited state file or a
// malicious client can't bloat the system prompt without bound — comfortably
// fits a dense paragraph or two of style/stack notes while keeping the per-
// turn token overhead predictable.
export const SESSION_PREAMBLE_MAX_LENGTH = 4000

// #8743: the events that mean the provider is doing something, stamped by the
// emit() override below and read as `providerActivityAgeMs` by the idle-only
// auto-deploy (daemon-idle-state.js). It is the conversation stream a working
// turn produces, so it is independent of the turn bookkeeping that `isBusy`
// reads: in trial run B2-cy-codex that bookkeeping said the turn was over while
// codex kept emitting for 17 minutes, and the deploy restarted the daemon under
// it. Events that are not evidence of work are in NOT_PROVIDER_ACTIVITY_EVENTS
// below, because one that recurs would hold every deploy off.
// tests/daemon-idle.test.js and tests/provider-custom-events-overlap.test.js put
// every forwarded session event (proxied, built-in transient, and each
// provider's `customEvents`) in exactly one of the two lists, and check that
// every name here is emitted somewhere.
export const PROVIDER_ACTIVITY_EVENTS = Object.freeze([
  'stream_start', 'stream_delta', 'stream_end', 'message',
  'tool_start', 'tool_input_delta', 'tool_result', 'result', 'stopped',
  'user_question', 'multi_question_intervention', 'background_tasks_changed',
  'agent_spawned', 'agent_event', 'agent_completed',
  'plan_started', 'plan_ready',
])
const PROVIDER_ACTIVITY_EVENT_SET = new Set(PROVIDER_ACTIVITY_EVENTS)

// #8743: forwarded session events that do NOT stamp provider activity.
export const NOT_PROVIDER_ACTIVITY_EVENTS = Object.freeze([
  // a boot or respawn handshake, and often the daemon's own failure, repeatable
  // in a crash/respawn loop
  'ready', 'error',
  // a prompt waiting on a human: the idle verdict counts it as pending already
  'permission_request', 'permission_resolved', 'permission_expired',
  // the user's input queue, not the provider (queued input is a restart blocker)
  'message_queued', 'message_dequeued',
  // derived from the tool and shell events, and recomputed on sweeps
  'activity_delta', 'activity_snapshot', 'background_work_changed', 'busy_cleared',
  // configuration, environment and daemon housekeeping
  'mcp_servers', 'skill_changed', 'skill_trust_request', 'skill_trust_granted',
  'inactivity_warning', 'stdin_dropped_totals', 'setup_log', 'respawn_exhausted',
  // #8700: a session's thinking level changed or was reported — a model switch,
  // a setting, or Claude Code's report at the start of a turn the turn's own
  // stream already stamps
  'thinking_level_changed', 'provider_runtime_info_changed',
])

// #9241: classifying a session event as "assistant output" for the stop-before-reply
// marker. A turn the user Stops before ANY output gets a replayable marker; a Stop
// after output stays quiet (#8461). The classification is FAIL-SAFE: only the names
// in TURN_QUIET_EVENTS are known not to be output, so a new or unclassified event
// counts as output, which suppresses the marker -- today's behaviour -- rather than
// minting a wrong "stopped before a reply" over a turn that had begun. The two lists
// below must between them cover every forwarded session event
// (PROVIDER_ACTIVITY_EVENTS + NOT_PROVIDER_ACTIVITY_EVENTS) and name nothing that is
// not emitted; tests/stop-before-reply-roster.test.js checks both directions.
// Conditional on payload: `stream_delta` (empty text) and `message` (system type or
// empty content) are quiet; see `eventCountsAsTurnOutput`.
export const TURN_QUIET_EVENTS = Object.freeze([
  // `stream_start` opens an EMPTY slot (claude-tui emits it at turn start, #4010);
  // its `stream_end` closes it
  'stream_start', 'stream_end',
  // turn bookkeeping
  'turn_state', 'result', 'stopped', 'ready', 'busy_cleared', 'declaration_turn',
  'sdk_billing_identity', 'provider_restarting',
  // #10059: the spend of a stalled turn whose provider result arrived late; accounting only
  'late_turn_cost',
  'tool_input_recorded', 'models_updated',
  // permission and queue bookkeeping (a prompt still open at Stop counts through
  // getPendingPermissionCount, and `permission_request` itself is output)
  'permission_resolved', 'permission_expired', 'message_queued', 'message_dequeued', 'follow_up_settled',
  // derived or recomputed state
  'activity_delta', 'activity_snapshot', 'background_work_changed', 'background_tasks_changed',
  // configuration, environment and daemon housekeeping
  'mcp_servers', 'skill_changed', 'skill_trust_request', 'skill_trust_granted',
  'inactivity_warning', 'stdin_dropped_totals', 'setup_log', 'respawn_exhausted',
  'thinking_level_changed', 'provider_runtime_info_changed',
  // claude-tui's raw PTY mirror (prompt echo, redraws, a resize) is the SCREEN, not the
  // reply: see ClaudeTuiSession's hook drain for the signal that is (#9241)
  'terminal_output', 'terminal_resize',
  // the embedded user shell is not the model
  'shell_spawned', 'shell_exited',
])
const TURN_QUIET_EVENT_SET = new Set(TURN_QUIET_EVENTS)

// #9241: events that ARE output, declared so the roster test forces a decision for
// each new event. Not read at runtime: everything outside TURN_QUIET_EVENTS counts.
export const TURN_OUTPUT_EVENTS = Object.freeze([
  'stream_delta', 'message', 'tool_start', 'tool_input_delta', 'tool_result',
  'user_question', 'multi_question_intervention', 'permission_request', 'error',
  'agent_spawned', 'agent_event', 'agent_completed', 'plan_started', 'plan_ready',
  'assistant_response',
])

/**
 * #9241: does this session event show the model began answering? Fail-safe (see
 * TURN_QUIET_EVENTS): unknown names and unrecognised payload shapes count.
 *
 * @param {string} event
 * @param {*} data
 * @returns {boolean}
 */
export function eventCountsAsTurnOutput(event, data) {
  if (TURN_QUIET_EVENT_SET.has(event)) return false
  if (event === 'stream_delta') return !(typeof data?.delta === 'string' && data.delta === '')
  if (event === 'message') {
    if (data?.type === 'system') return false
    return !(typeof data?.content === 'string' && data.content === '')
  }
  return true
}

// #5936 (epic #5935): explicit overflow cap for the shared outgoing-message
// queue (`_outgoingQueue`). Replaces the SDK's hard-coded mid-turn cap of 3
// (#5711) with one bounded, surfaced limit shared by SDK + CLI. A send-while-
// busy message past this cap is discarded with a visible `error` event
// (`code: 'queue_full'`) — never a silent drop. Generous enough for a realistic
// burst of owner follow-ups while still bounding memory if a client wedges.
export const OUTGOING_QUEUE_MAX = 10

// #9734: how many recent dequeue outcomes a session remembers for a subscribing
// client (oldest dropped first). Bounded like the queue itself.
export const RECENT_DEQUEUES_MAX = 50
/** The longest `clientMessageId` the `outgoing_queue_snapshot` schema accepts (protocol: `.max(128)`). */
export const SNAPSHOT_ID_MAX = 128

/**
 * #8281: handoff-blocker codes that are reported but advisory. A caller decides
 * whether they block; every other code is hard.
 */
export const SOFT_HANDOFF_BLOCKER_CODES = Object.freeze(new Set(['background_shells']))

/**
 * Report the provider's input-admission boundary without waiting for the turn.
 * Async sendMessage implementations call this before their first await when
 * possible, or later when an async transport handshake proves admission.
 */
/** #9242: the admission shape for a send refused by its own predicate after provider preparation. */
export const NOT_ADMITTED_ADMISSION = Object.freeze({
  status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
  reason: 'not_admitted', message: 'The input was no longer admitted after preparation; it was not dispatched.',
})

export function reportInputAdmission(sendOptions, admission) {
  const callback = sendOptions?.onInputAdmission
  if (typeof callback === 'function') callback(admission)
  return admission
}

/**
 * #8038 (extracted from #8030's `_refuseTurnBeforeDispatch`): the shared
 * admission shape for an input the binary gate refused before anything was
 * dispatched — a per-turn provider's turn (SdkSession, JsonlSubprocessSession)
 * OR a persistent provider's spawn/respawn (CliSession, ClaudeTuiSession).
 * Exported so both refusal paths report the identical wire shape instead of a
 * hand-rolled second literal drifting from this one.
 *
 * `_refuseTurnBeforeDispatch` below is the ORIGINAL caller and its wire shape
 * must stay byte-identical — this is a pure extraction, not a behavior change.
 *
 * @param {Error & { code?: string }} [err]
 * @returns {{status: string, delivery: string, retrySafe: boolean, reason: string, message: string}}
 */
export function spawnRefusalAdmission(err) {
  return {
    status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
    reason: err?.code || 'turn_refused',
    message: 'The provider refused this turn before it was dispatched; see the session error for the cause.',
  }
}

// #3884 / #3749 / #3899: default SOFT inactivity warning (ms). Activity-based
// — every provider event (SDK iterator message, CLI stdout JSONL line)
// resets the timer; the window only bounds *silent stretches*, not wall-
// clock turn duration. Was 5 min → 20 min (#3749) → 30 min (#3884).
//
// Pre-#3899 this was the kill timer (when it fired, the session was
// force-cleared). Post-#3899 it fires the `inactivity_warning` event
// instead — the session stays alive and the client surfaces a check-in
// affordance. The kill path now lives behind `_hardTimeoutMs` below.
//
// Operators can override per server via config.resultTimeoutMs or
// CHROXY_RESULT_TIMEOUT_MS.
export const DEFAULT_RESULT_TIMEOUT_MS = 30 * 60 * 1000

// #3899: HARD-cap timeout (ms). When silence continues for this long
// past `sendMessage` (with no activity to reset it AND no user check-in
// after the soft warning), the session is force-cleared, pending
// permissions are auto-denied, and an error is emitted — the pre-#3899
// behaviour, preserved as the absolute backstop for genuinely stuck
// sessions (dead SDK iterator, host suspended, network hang the OS
// hasn't surfaced yet).
//
// Default 2h: wide enough to cover marathons users actually run
// (/batch-merge over 20+ PRs, multi-hour /tackle-issues sessions);
// tight enough to bound runaway sessions before they accumulate
// real cost / memory.
//
// Operators can override per server via config.hardTimeoutMs or
// CHROXY_HARD_TIMEOUT_MS.
export const DEFAULT_HARD_TIMEOUT_MS = 2 * 60 * 60 * 1000

// #4467: stream-stall recovery timeout (ms). Resets on ANY stream event from
// the child (stdout line, stream_delta, tool_start, etc.). When no event has
// arrived for this long while busy, emit a recoverable error (code:
// `stream_stall`) and clear busy state so the user can retry. Distinct from
// the soft inactivity warning — the warning is passive (just a chip); this
// is active recovery.
//
// Default 5 minutes: a stalled HTTPS connection to the Anthropic API
// (half-open TCP, mobile NAT idle, Cloudflare timeout) typically would have
// recovered by then if it was going to; longer-than-5min legitimate gaps
// between events are rare (interactive tools poll faster than that).
//
// Operators with workloads that have long compile-then-edit gaps can raise
// via config.streamStallTimeoutMs or CHROXY_STREAM_STALL_TIMEOUT_MS, or set
// to 0 to disable.
export const DEFAULT_STREAM_STALL_TIMEOUT_MS = 5 * 60 * 1000

// #5376: the background-shell sweep/quiesce machinery moved to
// background-shell-tracker.js. Re-exported here so existing importers
// (session-timeout-manager, tests) keep their import path. See that module for
// the #5177 / #5247 / #5265 rationale on each window.
export {
  BACKGROUND_SHELL_SWEEP_MS,
  BACKGROUND_SHELL_QUIESCE_MS,
  BACKGROUND_SHELL_HARD_QUIESCE_MS,
} from './background-shell-tracker.js'

// #5367: canonical list of the opts BaseSession's constructor accepts, in the
// exact order they appear in the destructure below. Single source of truth for
// `buildBaseSessionOpts()` — the picker each subclass uses to forward opts down
// without hand-maintaining a parallel destructure (the "middle-layer trap" that
// re-shipped three times: #3224 / #3231 / #4790). The CI lint
// (lint-session-opt-forwarding.mjs) ASSERTS this array equals the set parsed
// from the constructor destructure, so the two can never drift apart.
export const BASE_SESSION_OPT_KEYS = [
  'cwd',
  'model',
  'permissionMode',
  'skillsDir',
  'repoSkillsDir',
  'maxSkillBytes',
  'maxTotalSkillBytes',
  'provider',
  'activeManualSkills',
  'providerSkillAllowlist',
  'trustStore',
  'trustMismatchMode',
  'promptEvaluator',
  'promptEvaluatorSkipPattern',
  'chroxyContextHint',
  'sessionPreamble',
  'projectInstructions',
  'resultTimeoutMs',
  'hardTimeoutMs',
  'streamStallTimeoutMs',
  'backgroundShellHardQuiesceMs',
  'permissionRuleStore',
  // #8035: see the ctor param doc below — closes the middle-layer trap for
  // JsonlSubprocessSession's picker subclasses (Gemini/Codex-exec).
  'spawnPreflight',
]

// #5367: pick the BaseSession opts out of a subclass's full opts bag and merge
// per-subclass `overrides` on top (overrides win — e.g. provider/model
// defaults). Uses `if (k in fullOpts)` rather than `??` so an explicitly-passed
// falsy value (notably `backgroundShellHardQuiesceMs: 0`, which disables
// hard-reaping) is preserved, and absent keys are omitted entirely (so
// BaseSession's own `|| default` fallbacks still apply).
export function buildBaseSessionOpts(fullOpts = {}, overrides = {}) {
  const out = {}
  for (const k of BASE_SESSION_OPT_KEYS) {
    if (k in fullOpts) out[k] = fullOpts[k]
  }
  return { ...out, ...overrides }
}

// #3639: validate a constructor-supplied promptEvaluatorSkipPattern. Only
// real regex sources survive — anything else (non-string, malformed
// regex, empty string) falls back to null. Pulled out of the constructor
// body because the same shape is consulted by `setPromptEvaluatorSkipPattern`
// at runtime, but the runtime path needs to distinguish "rejected" from
// "no-op clear" — the constructor only needs the final stored value.
function _coerceSkipPatternOpt(source) {
  if (typeof source !== 'string' || source.length === 0) return null
  try {
    // eslint-disable-next-line no-new -- constructed only to validate the pattern: the constructor throws on a malformed one
    new RegExp(source, 'i')
    return source
  } catch {
    return null
  }
}

// #4660: validate a constructor-supplied sessionPreamble. Only strings are
// accepted; anything else (undefined, null, number, object) yields the
// empty-string default so _buildSystemPrompt() stays byte-identical to
// pre-#4660. Trim whitespace + cap to SESSION_PREAMBLE_MAX_LENGTH so a
// hand-edited state file can't smuggle in unbounded text past the wire-
// level cap enforced by ws-schemas. Empty-after-trim falls back to '' so
// the OFF semantics (no injection) line up with `chroxyContextHint: false`.
function _coerceSessionPreambleOpt(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length === 0) return ''
  if (trimmed.length > SESSION_PREAMBLE_MAX_LENGTH) {
    return trimmed.slice(0, SESSION_PREAMBLE_MAX_LENGTH)
  }
  return trimmed
}

/**
 * #7095 — normalise `result.duration` to a whole, non-negative number of milliseconds.
 *
 * Applied on BaseSession's `emit()` override, the one method every `result` passes
 * through (see the override's own note: a prior review missed 3 of 8 direct-emit
 * sites). That placement is what makes this cover BOTH consumers — the live wire path
 * in `event-normalizer.js` and the persisted `session-message-history.js` replay path,
 * which read the same emitted object.
 *
 * Needed because four producers hand through values nothing guarantees:
 *   - cli-session.js `data.duration_ms`            (Claude CLI stream-json)
 *   - sdk-session.js `msg.duration_ms`             (Agent SDK)
 *   - codex-app-server-session.js `turn?.durationMs`
 *   - byok-session.js `Date.now() - turnStartedAt` (NEGATIVE on a backwards clock jump)
 *
 * #7083 closed only the CONFIG route into this field (`sdk-session.js`'s stall-timeout
 * fallback); the three third-party routes stayed open. Without this, adding
 * `.int().nonnegative()` to `ServerResultSchema` would make a real provider frame
 * wire-illegal — the exact trade #7093 deliberately refused to make blind.
 *
 * `Math.round`, not `Math.trunc`: this is a MEASURED elapsed time, so the nearest whole
 * ms is the faithful value. (#7083 chose truncation for CONFIG values, where the risk
 * was rounding an out-of-range value UP into legality — a different problem.)
 *
 * `null` and absent pass through untouched — the field is nullable on the wire.
 * Non-finite and past-2^53 values become `null`: both are unrepresentable, and `null`
 * ("unknown") is honest where a clamped number would be a precise-looking lie.
 *
 * @param {unknown} payload
 * @returns {unknown} the payload, or a copy with `duration` normalised
 */
function normalizeResultDuration(payload) {
  if (!payload || typeof payload !== 'object') return payload
  const { duration } = payload
  if (typeof duration !== 'number' || !Number.isFinite(duration)) {
    // Non-finite: emit null rather than passing through. JSON.stringify turns
    // Infinity/NaN into `null` on the wire and on disk ANYWAY, so passing them
    // through does not preserve a visible failure — it just leaves the in-process
    // object disagreeing with what every consumer actually receives. Doing it here
    // makes the two agree.
    if (typeof duration === 'number') return { ...payload, duration: null }
    return payload
  }
  if (duration < 0) return { ...payload, duration: 0 }
  const rounded = Math.round(duration)
  // Math.round preserves Number.isInteger but NOT Number.isSafeInteger, and Zod's
  // `.int()` enforces the SAFE-integer range. Rounding can even manufacture the
  // problem: 9007199254740991.5 rounds UP to 2^53, which is an integer and is
  // wire-illegal. A duration past 2^53 ms is ~285,000 years, i.e. garbage from a
  // broken clock or a provider bug — so null ("unknown", the field is nullable) is
  // the honest answer. Clamping to MAX_SAFE_INTEGER would render a precise-looking
  // 285,000-year turn, which is the #7081 lesson: an absent value beats a false one.
  if (!Number.isSafeInteger(rounded)) return { ...payload, duration: null }
  if (rounded === duration) return payload
  return { ...payload, duration: rounded }
}

export class BaseSession extends EventEmitter {
  /** Binary version observed by this live runtime, or `unknown`. */
  get providerBinaryVersion() {
    return 'unknown'
  }

  /**
   * Whether the RUNNING process was launched with project settings loaded (claude-cli
   * and claude-tui set this at each launch). `undefined` for a provider that does not
   * record it.
   * @returns {boolean|undefined}
   */
  get launchedWithProject() { return this._launchedWithProject }

  /** Runtime-negotiated capability states; static UI capabilities are separate. */
  get providerRuntimeCapabilities() {
    return {}
  }

  /** Provider-owned restart locator; generic persistence never reconstructs it. */
  get nativeResumeState() { return null }

  get providerInstructionProjection() {
    return this._projectInstructionProjection
  }

  /**
   * Custom event names emitted by this provider class that should be proxied
   * by SessionManager in addition to the built-in PROXIED_EVENTS list.
   *
   * Override in a subclass and return an array of event name strings.
   * Each name will be forwarded as a transient session_event (not recorded
   * in history and not replayed on reconnect).
   *
   * @returns {string[]}
   */
  static get customEvents() {
    return []
  }

  /**
   * #5984 (epic #5982): is this session class the claude-tui PTY mirror — the
   * ONLY session type that is a legitimate target for server-initiated
   * PTY-write paths (the mailbox live-interrupt wakeup) and the Control Room's
   * `isTui` flag? Defaults to false; ClaudeTuiSession overrides to true.
   *
   * This replaces the previous `typeof session.writeTerminalInput === 'function'`
   * duck-typing at those sites. The user-shell session (#5983) will ALSO expose
   * `writeTerminalInput` (to receive `terminal_input`), so duck-typing would
   * mis-detect it as claude-tui and let the weaker ingest-secret holder inject
   * an executed line into a root shell (swarm-audit finding C2). A positive
   * class discriminator fails safe: anything not explicitly claude-tui — incl.
   * a future user-shell — is excluded by construction.
   *
   * @returns {boolean}
   */
  static get isClaudeTui() {
    return false
  }

  /**
   * #5985b (epic #5982): is this session class the general-purpose user shell
   * (spawns the operator's `$SHELL` — arbitrary code execution on the dev
   * machine)? Defaults to false; UserShellSession (#5983) overrides to true.
   *
   * The WS create + terminal_* (input / resize / subscribe) gates use this to
   * require the PRIMARY token class for a shell — a much stricter bar than the
   * session-scoped viewer/primary-claim checks that suffice for the claude-tui
   * mirror (swarm-audit findings C1/C4). Read off the instance via
   * `session.constructor?.isUserShell`. False by construction for every existing
   * session type, so these gates are inert until the provider lands (#5983).
   *
   * @returns {boolean}
   */
  static get isUserShell() {
    return false
  }

  constructor({
    cwd,
    model,
    permissionMode,
    skillsDir,
    repoSkillsDir,
    maxSkillBytes,
    maxTotalSkillBytes,
    provider,
    activeManualSkills,
    providerSkillAllowlist,
    trustStore,
    trustMismatchMode,
    promptEvaluator,
    promptEvaluatorSkipPattern,
    // #3805: opt-in flag — when true, _buildSystemPrompt prepends a
    // short paragraph telling the model it's running inside Chroxy so
    // it can adjust output for mobile clients (narrower code blocks,
    // no wide ASCII diagrams). Default false — existing users see no
    // observable change.
    chroxyContextHint,
    // #4660: user-authored preamble prepended to `_buildSystemPrompt()`
    // output every turn. String, trimmed + capped to
    // SESSION_PREAMBLE_MAX_LENGTH on construction. Empty string (or any
    // non-string input) is the byte-identical-to-pre-#4660 default.
    sessionPreamble,
    // #7835: separately bounded required project policy. This does not share
    // the 4k user-preamble or runtime-skill pruning budgets.
    projectInstructions,
    // #3749 / #3884 / #3899: configurable SOFT-warning timeout (the
    // inactivity safety net). Subclasses arm this timer; when it fires
    // they emit an `inactivity_warning` event so the client can render
    // a check-in affordance ("Status update?"). The session stays alive
    // — pre-#3899 this kill behavior moved to `hardTimeoutMs` below.
    // Default 30 min — wide enough to cover long agent loops (batch
    // ops, big refactors) before the user is prompted. Override via
    // ~/.chroxy/config.json#resultTimeoutMs or CHROXY_RESULT_TIMEOUT_MS.
    resultTimeoutMs,
    // #3899: configurable HARD-cap timeout (the kill-the-session
    // backstop). Subclasses arm this in parallel with the soft timer;
    // when it fires they force-clear busy state, auto-deny pending
    // permissions, and emit an error — the pre-#3899 behavior, kept as
    // the absolute safety valve for genuinely stuck sessions. Default
    // 2h. Override via ~/.chroxy/config.json#hardTimeoutMs or
    // CHROXY_HARD_TIMEOUT_MS.
    hardTimeoutMs,
    // #4467: stream-stall recovery timeout. See DEFAULT_STREAM_STALL_TIMEOUT_MS.
    streamStallTimeoutMs,
    // #5288: HARD-quiesce window (ms) for background shells. A finished-but-
    // never-polled shell is reaped after this much continuous output silence
    // so it stops pinning the session "running". Defaults to
    // BACKGROUND_SHELL_HARD_QUIESCE_MS (4h); 0 disables hard-reaping (revert
    // to #5247 advisory-only). Forwarded from config via SessionManager.
    backgroundShellHardQuiesceMs,
    // #6771 — the daemon-wide durable PermissionRuleStore (persistent per-project
    // "always allow / deny"). A runtime handle (not serialized), forwarded from
    // SessionManager; the in-process permission providers (SDK / BYOK / codex)
    // hand it to their PermissionManager so an `allowAlways` decision persists a
    // project-scoped rule and new sessions in the same cwd seed from it.
    permissionRuleStore,
    // #8035: per-spawn binary re-verification gate. SessionManager wires this
    // to `_verifyPinnedSpawn` (re-runs the full binary gate against the EXACT
    // path create-time preflight verified) whenever preflight ran and the
    // provider isn't containerised. Lives on BaseSession — not read directly
    // by a subclass's opts bag — so every picker subclass built via
    // `buildBaseSessionOpts` (GeminiSession, CodexSession, …) inherits it for
    // free; reading `opts.spawnPreflight` in a middle layer instead would hit
    // the trap documented in [[feedback_jsonl_subprocess_middle_layer]] and
    // `BASE_SESSION_OPT_KEYS` above is what the opt-forwarding lint checks.
    // null when absent — callers fall back to a plain
    // `this.constructor.resolvedBinary` read via `_gatedSpawnBinary` below,
    // same as pre-#8030/#8035 (a direct constructor call that bypasses
    // SessionManager, or a test).
    spawnPreflight,
  } = {}) {
    super()
    this.cwd = cwd || process.cwd()
    // #6771 — durable per-project permission rule store (see the opt doc above).
    // Read by the in-process permission providers when they build their
    // PermissionManager; null on providers/tests that don't wire it.
    this._permissionRuleStore = permissionRuleStore || null
    // #8035 — see the ctor param doc above. Stored here (not in SdkSession, not
    // read ad hoc off `opts` in JsonlSubprocessSession) so both the per-turn SDK
    // exec and the per-turn subprocess spawn (Gemini/Codex-exec) share one
    // source of truth via `_gatedSpawnBinary` below.
    this._spawnPreflight = typeof spawnPreflight === 'function' ? spawnPreflight : null
    // #8038 — latched by `_refuseSpawn` when a (re)spawn attempt's binary gate
    // (CliSession._spawnPersistentProcess, ClaudeTuiSession._spawnPty /
    // _respawnPty) throws instead of returning a verified path. null means
    // "no refusal outstanding" — the normal state, and the state after a
    // revival succeeds. See `_refuseSpawn`'s doc for the full contract.
    this._spawnRefusal = null
    this.model = model || null
    // Actual model the underlying CLI/SDK reports at init time. May differ
    // from `this.model` (the user's requested override) when no override
    // was set — e.g. user sent create_session with no `model`, the CLI
    // booted with whatever `~/.claude/settings.json` had configured. Used
    // for display only; spawn/respawn still uses `this.model` so a null
    // override keeps following the upstream default after CLI updates.
    // Set by subclasses in their init handlers (#3687).
    this.bootedModel = null
    this.permissionMode = permissionMode || 'approve'
    assertProviderPermissionModeSupported(this.constructor, this.permissionMode)
    // #3185: per-session toggle for the auto-evaluator chain (parent epic
    // #3068). Default `false` — the existing manual `evaluate_draft` flow
    // (PR #3089) is unaffected by this flag. Coerced to a strict boolean
    // here so JSON.stringify produces `true`/`false` (not `1`/`null`) on
    // the auth_ok / session_list wires.
    this.promptEvaluator = !!promptEvaluator
    // #3639: per-session regex source string used by `shouldSkipEvaluatorAsync`
    // to extend the default continuation/ack skip list. Mirrors the
    // server-wide `config.promptEvaluatorSkipPattern` from #3187 but is
    // evaluated FIRST in input-handlers.js so a per-session override
    // beats the global default. Stored as the source string (not a
    // RegExp) — the prompt-evaluator module owns compilation + caching.
    // Validated here as a real regex source on construction; malformed
    // values fall back to null so a hand-edited state file can't crash
    // session creation. The runtime setter (setPromptEvaluatorSkipPattern)
    // does the same validation but reports the rejection so the operator
    // sees a session_error in the dashboard instead of a silent default.
    this.promptEvaluatorSkipPattern = _coerceSkipPatternOpt(promptEvaluatorSkipPattern)
    // #3805: per-session Chroxy context hint flag. Coerced to a strict
    // boolean so `undefined` (omitted by clients on older protocol
    // versions) yields the safe `false` default and JSON.stringify
    // produces `true`/`false` (not `1`/`null`) on the wire.
    this.chroxyContextHint = !!chroxyContextHint
    // #4660: per-session preamble. String-typed: anything else (undefined,
    // null, number, object) falls back to the empty-string default so the
    // _buildSystemPrompt() output stays byte-identical to pre-#4660. Trim
    // + cap so a hand-edited state file or a malformed restore can't
    // smuggle in unbounded text. The runtime setter (setSessionPreamble)
    // does the same coercion and reports rejection on type mismatch.
    this.sessionPreamble = _coerceSessionPreambleOpt(sessionPreamble)
    this.projectInstructions = typeof projectInstructions === 'string' ? projectInstructions : ''
    const projectInstructionBytes = Buffer.byteLength(this.projectInstructions, 'utf8')
    if (projectInstructionBytes > PROJECT_INSTRUCTION_BUDGET_BYTES) {
      throw new Error(`projectInstructions exceeds ${PROJECT_INSTRUCTION_BUDGET_BYTES} UTF-8 bytes`)
    }
    this._projectInstructionProjection = {
      status: this.projectInstructions ? 'delivered' : 'unknown',
      enforcement: 'instructional',
      compilerVersion: '1',
      budgetBytes: this.projectInstructions ? PROJECT_INSTRUCTION_BUDGET_BYTES : 0,
      totalBytes: projectInstructionBytes,
      sources: [], rules: [], includedRequiredRuleIds: [],
    }

    this._busyFlag = false
    this._processReady = false
    // #8743: when the provider last produced output, on the monotonic
    // `_providerActivityClock()`. null until it first does. See noteProviderActivity.
    this._providerActivityAtMs = null
    // #7382: outstanding hook-routed permission prompts, by requestId. Hoisted
    // from CliSession, where it was written for #2831 and stayed provider-local
    // through #7375/#7379 — so claude-tui, then DEFAULT_PROVIDER, which routes
    // its prompts through the SAME permission-hook.sh into the SAME daemon map,
    // silently had none of it. `ws-permissions` guards its calls with
    // `typeof ownerSession.notifyPermissionPending === 'function'`, so the
    // missing methods were not an error — they were a skip, which is the
    // success-and-not-checking shape in docs/false-safety-guards.md.
    //
    // Lives here so a THIRD hook-routed provider inherits it rather than
    // re-implementing it. A derived-roster test (hook-routed-permission-
    // bookkeeping.test.js) fails if any `*-session.js` that mints a
    // `_hookSecret` lacks the API.
    this._pendingPermissionIds = new Set()
    // #5375: user-initiated stop vs crash. Set by interrupt() (markIntentionalStop),
    // captured-and-cleared by the provider's close/error handler
    // (_consumeIntentionalStop) so a clean stop is not reported as an error.
    // Hoisted here from the three providers (#4602/#4881) — see _consumeIntentionalStop
    // and _clearIntentionalStop below. The capture and the safety-net clear are kept
    // as SEPARATE helpers on purpose: SDK relies on a catch-block consume plus a
    // `finally` safety-net clear (the interrupt-races-result case), and collapsing
    // them would reopen that race.
    this._intentionalStop = false
    // #7376: a Stop was requested while THIS turn was running. Unlike
    // `_intentionalStop` (consumed by the child-close / query-catch handler, and
    // not armed at all when the provider acknowledges the interrupt with a
    // normal `result`), this one lives exactly as long as the turn: set by
    // `_noteTurnStopRequested`, read by the orphan sweep, and reset by
    // `_clearMessageState`. It is what lets a Stop that COMPLETES normally still
    // tag the tools it cut off as `user_stop`.
    this._stopRequestedThisTurn = false
    // #8461: per Stop REQUEST (reset by `markIntentionalStop`, not per turn): a
    // `stopped` event has gone out for it, and the one `emit('result')` sent in
    // place of the Stopped chip, which a later `stopped` for the same Stop (the
    // CLI child's exit, a late abort rejection) must not repeat.
    this._stoppedSinceStopRequest = false
    this._stopAckedByResult = false
    // #9241: per TURN (reset on the busy false->true edge, NOT in `_clearMessageState`,
    // which claude-cli runs BEFORE its terminal `result`/`stopped`): a Stop came in
    // through the `interrupt` message (`markStopRequested`; `_stopRequestedThisTurn`
    // also covers the scheduler and orchestration, which never arm this), the model
    // produced output (set by the emit() override and `_noteTurnOutput`), the marker
    // went out (`_stopMarkerEmitted`), or the turn's terminal event settled the
    // question (`_stopMarkerMinted`).
    this._stopMarkerArmed = false
    this._turnOutputSeen = false
    this._stopMarkerMinted = false
    this._stopMarkerEmitted = false
    this._turnResultEmitted = false // #10076: any terminal `result` went out this turn
    // #4307/#5177/#5247/#5265: pending background-shell tracking + the reaping
    // sweep live in BackgroundShellTracker (#5376). BaseSession composes one and
    // delegates the public surface (trackBackgroundShell / clearBackgroundShell /
    // getPendingBackgroundShells / _destroyPendingBackgroundShells) plus the
    // test-facing tunables (`_backgroundShell*` get/set shims below) to it;
    // `isRunning` consults its pending count. Events flow from the session via the
    // injected emit. #5288: `backgroundShellHardQuiesceMs` is config-driven; the
    // tracker honours an explicit 0 (disable). See background-shell-tracker.js for
    // the transient-by-design (#4417) and quiescence-window (#4417/#5247/#5265)
    // rationale.
    this._backgroundShellTracker = new BackgroundShellTracker({
      emit: (event, payload) => this.emit(event, payload),
      hardQuiesceMs: backgroundShellHardQuiesceMs,
    })
    // #4307: ephemeral map of recent `Bash` tool_uses dispatched with
    // `run_in_background: true`, keyed by toolUseId. Used to recover the
    // command string when the matching tool_result lands carrying the
    // shellId — the command string is informational (surfaced in the
    // dashboard "waiting on …" chip). Cleared on `_clearMessageState`
    // because once a turn ends, any tool_use blocks that did not see a
    // result this turn are stranded; the agent's next turn re-emits a
    // fresh `tool_use` if it cares to wait again.
    this._pendingBackgroundCommands = new Map()
    // #4628: in-flight tool_start tracking. Each entry is the toolUseId
    // of a tool_start the session has emitted but for which no matching
    // tool_result has fired yet. On `result` (turn end), `_emitResult`
    // sweeps any remaining entries and emits synthetic tool_results so
    // the dashboard's activeTools chip clears. Without this, claude TUI
    // sessions that drop a PostToolUse hook (rare but observed — one
    // Bash out of 35 per the #4628 forensic) leave the chip ticking
    // forever AND persist the orphan to session-state.json. Companion
    // path: SessionMessageHistory.sweepUnresolvedToolStarts (#4617/#4619)
    // catches stragglers at restore-time as a backstop.
    //
    // #7346: entries may also carry a finalized `input` field, set via
    // `_recordToolInput` once the provider knows the tool's full input
    // (CliSession: parsed `content_block_stop` buffer; SdkSession: the
    // full assistant-message `block.input`, no buffering needed). Both
    // `content_block_start`'s `tool_start` and the Anthropic wire
    // protocol's `content_block_start` for a tool_use carry `input: null`
    // — the finalized value only exists once the block closes — so this
    // is the one place both providers can stash it for `tool-result.js`'s
    // `emitToolResults` to read back (`_getTrackedToolInput`) and attach
    // to the matching `tool_result`, which lets the client (and
    // persisted history, via session-message-history.js) backfill the
    // `tool_start` entry that was `input: null` when first emitted.
    // BYOK never calls `_trackToolStart`, so this map stays empty there
    // and `_getTrackedToolInput` always returns `undefined` — BYOK's
    // `tool_result` is unaffected.
    this._inFlightToolStarts = new Map()
    // #5160: per-session activity registry (Control Room). A thin unifying
    // layer that maps the signals BaseSession already emits (tool_start /
    // tool_result / agent_spawned / agent_completed / background_work_changed
    // / permission_request / user_question / permission_resolved) into the
    // `ActivityEntry` wire shape and re-emits `activity_delta` /
    // `activity_snapshot` for the WS layer. NOT a parallel tracker — it
    // listens to this session's own events (wired in _setupActivityRegistry)
    // so it can never drift from the canonical signal source.
    this._activity = new ActivityRegistry({
      sessionId: '',
      emit: (event, payload) => this.emit(event, payload),
    })
    this._setupActivityRegistry()
    // #6832: `mcp_servers` is a transient event (sdk/cli parse it off the live
    // stream-json `system/init`; claude-tui re-derives the CONFIGURED list on
    // warmup/respawn — see claude-tui-session.js `_emitConfiguredMcpServers`,
    // #6820/#6831) — forwarded to currently-connected clients but never
    // recorded in history. A client that subscribes to an already-warmed
    // session (dashboard reconnect, second client joining a shared session)
    // never received the list until the NEXT emission. Cache the last payload
    // here — self-listening on the session's own emit, so every provider that
    // emits `mcp_servers` through `this.emit(...)` feeds this for free, same
    // as `_setupActivityRegistry` above — and expose it via
    // `getMcpServersSnapshot()` so `ws-history.sendSessionInfo`'s snapshot-on-
    // subscribe can replay it, mirroring the `activity_snapshot` /
    // `permission_rules_updated` late-join pattern. Cleared on full teardown
    // (see `removeAllListeners` below).
    this._lastMcpServers = null
    this.on('mcp_servers', (data) => { this._lastMcpServers = data })
    this._messageCounter = 0
    // Boot-unique prefix mixed into every emitted messageId (#3700).
    // The dashboard caches up to 100 messages per session in localStorage
    // keyed by server-assigned messageId. Pre-fix, every server boot
    // restarted the counter from 0, so a fresh `msg-1` collided with the
    // dashboard's cached `msg-1` from the previous boot's session — the
    // dashboard's resolveStreamId silently REUSED the old response and
    // appended new deltas to it, leaving the bottom of the chat empty.
    // A 3-byte (6 hex char) random prefix per boot guarantees IDs from
    // different server processes can never share a string namespace, even
    // if the counter happens to land on the same value. 16⁶ ≈ 16.7M
    // values — collision across realistic restart counts is astronomical.
    this._messageIdPrefix = randomBytes(3).toString('hex')
    this._currentMessageId = null
    this._destroying = false
    // #5936 (epic #5935): server-authoritative outgoing-message queue. Holds a
    // follow-up message the OWNER sent while the session was still mid-turn
    // (busy) and flushes it FIFO on the turn-complete `result` event — the
    // single canonical "no more response is coming" signal (where `_isBusy`
    // clears via `_clearMessageState`). Replaces the SDK's ad-hoc `_pendingInput`
    // (cap 3) and the CLI's mid-turn reject, giving both providers one
    // consistent queue → flush-on-complete behaviour. Each entry is
    // `{ prompt, attachments, sendOptions }`; `sendOptions.clientMessageId`
    // (when supplied) lets clients reconcile their optimistic queued bubble.
    // Cross-device arbitration is enforced ABOVE this layer (input-handlers'
    // input_conflict gate) — by the time a send reaches the queue it is the
    // owner's own follow-up, never a way around primary-client arbitration.
    this._outgoingQueue = []
    // #9734: how queued follow-ups LEFT the queue, newest last, so a client that
    // missed the live `message_dequeued` frames can learn their outcome on
    // subscribe (see getOutgoingQueueSnapshot). In memory only, like the queue.
    this._recentDequeues = []
    // #9734: the ids of the queued entries that carry one, in queue order. An
    // index kept beside `_outgoingQueue` (appended at enqueue, removed by
    // `_emitMessageDequeued`, emptied with the queue) so the snapshot never has
    // to read the queue itself: the queue is only touched by its checked drains.
    this._queuedClientMessageIds = []
    // #9802 / #10160: recovery text by id, retained through a flush until the
    // provider reports dispatch or admission. The live queue index can drop it sooner.
    this._queuedFollowUpText = new Map()
    // #8281: prompts `dequeueNextOutgoing()` has shifted off the queue whose
    // deferred send (process.nextTick) has not begun yet. A counter, not a
    // boolean, so two shifts landing before the tick cannot clear each other.
    this._dequeuesInFlight = 0
    // Items still waiting for their next-tick callback, with the Stop generation
    // at their shift. A terminal exit can settle them before destroy removes listeners.
    this._deferredDequeues = new Map()
    // #10098: true only while the deferred dispatch of a dequeued item runs its (synchronous)
    // admission in `sendMessage`, so that send is not mistaken for new input queued behind it.
    this._dispatchingDequeued = false
    // #10104: bumped by each Stop (`clearOutgoingQueue` with reason `interrupted`). A dequeued
    // item reads it when it is shifted and again at its deferred dispatch: a different value
    // means a Stop landed in between, so the item is cancelled with the rest of the queue
    // instead of being announced as flushed and sent.
    this._queueStopGen = 0
    this._inputStopGen = 0
    // Count every Stop before a provider can return early for an idle session.
    const interrupt = this.interrupt
    if (typeof interrupt === 'function') this.interrupt = (...args) => {
      this._inputStopGen++
      cancelInputPreparations(this)
      return interrupt.apply(this, args)
    }
    this._activeAgents = new Map()
    // #7397: toolUseId -> the provider's `task_id` for the same task, recorded
    // from `task_started` (which carries both). `_activeAgents` is keyed by
    // `tool_use_id`, the id space of the tool call, whereas Claude Code's
    // `background_tasks_changed` list names tasks by `task_id`; this map is the
    // only bridge between the two. Kept beside `_activeAgents`, never on its
    // records: those are spread onto the wire (`agent_spawned` replay).
    this._agentTaskIds = new Map()
    // #7397: `agent:<toolUseId>` / `shell:<shellId>` -> when a well-formed list
    // first omitted it. One per-session timer (unref'd) serves the earliest.
    this._snapshotMissingSince = new Map()
    this._snapshotTimer = null
    // #7397: when the armed timer is due, on the clock below; null when no
    // timer is armed. A timer that fires far past it means the daemon did not
    // run (see BACKGROUND_SNAPSHOT_LATE_SLACK_MS).
    this._snapshotTimerDueAt = null
    // #7397: the clock the grace period is measured on: a monotonic clock that
    // a change to the system clock cannot move. It does NOT, on every platform,
    // exclude time the machine spent asleep (on macOS it counts it); that is
    // handled by the late-timer check in `_sweepSnapshotMissing`. A field so
    // tests advance it by hand together with their mocked timers.
    this._monotonicNowMs = () => performance.now()
    this._resultTimeout = null
    // #3899: parallel hard-cap setTimeout handle. Armed alongside
    // `_resultTimeout` on every activity reset, cleared in lockstep.
    // Fires `_handleHardTimeout` when silence reaches `_hardTimeoutMs`
    // even if the user never engages with the soft check-in prompt.
    this._hardTimeout = null
    // #4467: stream-stall recovery timer. See _streamStallTimeoutMs and
    // CliSession._handleStreamStall for the active-recovery path.
    this._streamStallTimeout = null
    // #3749 / #3884 / #3899: effective SOFT-warning timeout in ms.
    // Defaults to 30 minutes; overrides come from
    // SessionManager(resultTimeoutMs:…) which itself reads
    // ~/.chroxy/config.json#resultTimeoutMs or
    // CHROXY_RESULT_TIMEOUT_MS.
    //
    // #4509: `isOperatorTimeoutInRange` mirrors the ceiling check #4503
    // added to `ws-history.js sendPostAuthInfo`. BaseSession is the final
    // destination — it arms the actual setTimeout against this value — so
    // even when an over-ceiling number sneaks past SessionManager (e.g. a
    // provider that hand-builds providerOpts) we still clamp it here so the
    // inactivity-warning path can't effectively never fire.
    this._resultTimeoutMs =
      isOperatorTimeoutInRange(resultTimeoutMs, { name: 'resultTimeoutMs', log })
        ? resultTimeoutMs
        : DEFAULT_RESULT_TIMEOUT_MS
    // #3899: effective HARD-cap timeout in ms. Defaults to 2 hours.
    // Overrides via SessionManager(hardTimeoutMs:…) ← config.hardTimeoutMs
    // / CHROXY_HARD_TIMEOUT_MS. Operators wanting tight kill-on-stuck
    // semantics can drop this; the soft warning fires first regardless.
    this._hardTimeoutMs =
      isOperatorTimeoutInRange(hardTimeoutMs, { name: 'hardTimeoutMs', log })
        ? hardTimeoutMs
        : DEFAULT_HARD_TIMEOUT_MS
    // #4467: stream-stall recovery timer. 0 disables the active recovery
    // path (the soft warning + hard cap still apply). Non-finite, negative,
    // or above the 24h ceiling falls back to the default.
    this._streamStallTimeoutMs =
      isOperatorTimeoutInRange(streamStallTimeoutMs, { allowZero: true, name: 'streamStallTimeoutMs', log })
        ? streamStallTimeoutMs
        : DEFAULT_STREAM_STALL_TIMEOUT_MS

    // Provider id (registry key from providers.js — `claude-sdk`, `codex`,
    // etc.). Stored so frontmatter `providers:` filtering (#3198) and
    // injection-mode defaulting (#3200) can run at construction. Optional
    // — tests and ad-hoc instantiations may omit it; the loader treats
    // null provider as "no provider scoping" (skills with a `providers:`
    // list are filtered OUT, skills without one still apply).
    this._provider = provider || null

    // #2957/#3199/#3204/#3248: the shared-skills system — the manual-activation
    // set, the immutable load-time inputs (dirs, byte caps, provider allowlist),
    // the trust store, the parse cache, and the loader-built caches — lives in
    // SkillsManager (#5376). BaseSession composes one and exposes compat getters
    // (`_skills`, `_skillsDir`, `_activeManualSkills`, `_trustStore`,
    // `_providerSkillAllowlist`, …) so existing consumers, the prompt builders,
    // and the #5367 opt sentinel keep their surface; activateSkill /
    // deactivateSkill / _loadSkills delegate to it. `_provider` (above) is kept
    // on the session for non-skills use and also passed through here.
    this._skillsManager = new SkillsManager({
      cwd: this.cwd,
      provider,
      activeManualSkills,
      skillsDir,
      repoSkillsDir,
      maxSkillBytes,
      maxTotalSkillBytes,
      providerSkillAllowlist,
      trustStore,
      trustMismatchMode,
      emit: (...args) => this.emit(...args),
    })

    // Skills are scanned at construction. #3209 adds a runtime reload path for
    // manual activation toggles. The construction load deliberately RETURNS its
    // mismatch / community-trust events so they re-emit on `process.nextTick`:
    // SessionManager wires event listeners AFTER the constructor returns, so a
    // synchronous emit here would land on an empty listener set.
    const { trustEvents: pendingTrustEvents, communityTrustEvents: pendingCommunityTrustEvents } = this._skillsManager.loadSkills({ collectTrustEvents: true })
    if (pendingTrustEvents.length > 0 || pendingCommunityTrustEvents.length > 0) {
      process.nextTick(() => {
        for (const ev of pendingTrustEvents) {
          this.emit('skill_changed', ev)
        }
        for (const ev of pendingCommunityTrustEvents) {
          this.emit('skill_trust_request', ev)
        }
      })
    }
  }

  /**
   * #8035 — the one spawn-path helper every per-turn provider (SdkSession,
   * JsonlSubprocessSession's Gemini/Codex-exec subclasses) uses instead of
   * reading `this.constructor.resolvedBinary` directly. With a gate wired
   * (`_spawnPreflight`, set from SessionManager's `spawnPreflight` opt — see
   * the ctor doc above), it re-runs the full binary-provenance gate against
   * the exact path create-time preflight verified and returns THAT path,
   * pinned regardless of what `resolvedBinary` would resolve to right now.
   * Without a gate (no SessionManager, a direct constructor call, most
   * tests), it falls back to the plain static read — the pre-#8030 behavior.
   *
   * A non-string or empty result would leave the caller launching an
   * unverified binary (e.g. the SDK falling back to its own bundled claude),
   * so that case throws instead of returning — `PROVIDER_BINARY_UNVERIFIED`,
   * with `binaryLabel` in the message so the two callers keep their own
   * wording (SdkSession passes 'claude'; JsonlSubprocessSession passes
   * `Klass.providerName`). Any error the gate itself throws (
   * `PROVIDER_BINARY_PROVENANCE`, `PROVIDER_BINARY_QUARANTINED`,
   * `PROVIDER_BINARY_NOT_FOUND`, …) propagates unchanged — this method adds
   * exactly one new failure mode, it doesn't wrap existing ones.
   *
   * @param {string} binaryLabel — human name for the empty-path error text
   * @returns {string} the verified path to spawn
   * @throws {Error} PROVIDER_BINARY_UNVERIFIED, or whatever the gate throws
   */
  _gatedSpawnBinary(binaryLabel) {
    const path = this._spawnPreflight ? this._spawnPreflight() : this.constructor.resolvedBinary
    if (typeof path !== 'string' || path.length === 0) {
      const err = new Error(`No verified ${binaryLabel} binary path is available for this turn.`)
      err.code = 'PROVIDER_BINARY_UNVERIFIED'
      throw err
    }
    return path
  }

  /**
   * #8035 — the shared refusal path for a turn the binary gate stopped
   * BEFORE dispatch (paired with `_gatedSpawnBinary` above). Hoisted out of
   * SdkSession (#8030) so JsonlSubprocessSession's per-turn spawn gets the
   * same wire shape rather than a hand-rolled second copy.
   *
   * Deliberately does NOT run any error-text rewriter: a provenance message
   * embeds a hex hash prefix (e.g. "...a4291b0c...") that can match a
   * rate-limit ("429") or auth ("401") pattern in a text-classification table
   * and get silently rewritten into a wrong, misleading message instead of
   * the real cause (see SdkSession's #8030 comment on `_enrichErrorMessage`).
   *
   * @param {Error & { code?: string }} err
   * @param {object} sendOptions — this turn's sendMessage options (for the admission callback)
   * @param {{ error: Function }} logger — the caller's logger (`this._log || log`)
   */
  _refuseTurnBeforeDispatch(err, sendOptions, logger) {
    logger.error(`Turn refused before dispatch: ${err.message}`)
    // An uncoded throw (e.g. from a subclass's augment hook) is not a
    // binary-verification failure, so it gets a neutral code.
    this.emit('error', { code: err.code || 'TURN_REFUSED', message: err.message })
    // #8038: extracted to spawnRefusalAdmission() so CliSession/ClaudeTuiSession's
    // spawn-refusal-on-send path reports the identical wire shape — see that
    // function's doc. Byte-identical to the pre-#8038 inline literal.
    reportInputAdmission(sendOptions, spawnRefusalAdmission(err))
  }

  /**
   * #8038 — the shared refusal path for a (re)SPAWN the binary gate stopped,
   * as opposed to `_refuseTurnBeforeDispatch` above (which refuses a single
   * TURN on a provider that spawns fresh per turn). CliSession's
   * `_spawnPersistentProcess` and ClaudeTuiSession's `_respawnPty` call this
   * when `_gatedSpawnBinary` (or, for the TUI native route, the equivalent
   * `_connectionRuntimePreflight` re-check) throws instead of returning a
   * verified path — nothing was spawned, so there is no child/PTY error to
   * report through the normal exit-handling path. #8044: the TUI native
   * route's `claude auth status` verdict (logged out, a non-first-party route,
   * unreadable status) is refused the same way, also before any spawn.
   * #8057 is the one post-spawn case: the native endpoint-marker verdict
   * arrives after the PTY launched, so `_spawnPty` kills and drops that PTY
   * first and the refusal then follows these same semantics — no live child
   * remains, and no exit-handling path reports it either.
   *
   * Latches `this._spawnRefusal = err` so:
   *  - the provider's own respawn machinery can tell "the gate refused this
   *    attempt" apart from "the child/PTY actually died" and skip scheduling
   *    a backoff timer for a spawn that was never going to happen anyway
   *    (which would otherwise burn the bounded respawn budget into a
   *    misleading `respawn_exhausted` / "failed to stay alive");
   *  - the next `sendMessage` re-runs the gate once (CliSession via
   *    `_restartAfterStop`, ClaudeTuiSession via `_respawnPty`) and, if it
   *    refuses again, rejects THAT input with `spawnRefusalAdmission` instead
   *    of queuing it behind a child that will never start.
   *
   * Emits the SAME coded `error` shape `_refuseTurnBeforeDispatch` does
   * (`code: err.code || …, message: err.message`) with NO error-text
   * rewriter — see that method's doc for why (a provenance message embeds a
   * hex hash that can spuriously match a 429/401 text-classification
   * pattern and get rewritten into a wrong, misleading message).
   *
   * @param {Error & { code?: string }} err
   * @param {{ error: Function }} logger — the caller's logger (`this._log || log`)
   */
  _refuseSpawn(err, logger) {
    this._spawnRefusal = err
    logger.error(`Spawn refused: ${err.message}`)
    this.emit('error', { code: err?.code || 'SPAWN_REFUSED', message: err.message })
  }

  /**
   * #5376: delegate to SkillsManager. Kept as a session method because
   * settings-handlers.js calls `session._loadSkills()` to rebuild after a
   * trust grant. Returns the pending trust / community-trust events for the
   * caller to emit (the construction path emits them on `process.nextTick`).
   *
   * @param {{ collectTrustEvents?: boolean }} [opts]
   * @returns {{ trustEvents: Array<object>, communityTrustEvents: Array<object> }}
   * @private
   */
  _loadSkills(opts = {}) {
    return this._skillsManager.loadSkills(opts)
  }

  /**
   * Whether a runtime skill toggle takes effect on the wire for this provider
   * (#3209 / #3246 / #9826). There is ONE source: the class's advertised
   * `capabilities.skillToggle`. The dashboard gates its checkboxes on that
   * capability and the WS handler gates the toggle on this method, so deriving
   * one from the other means the panel can never offer a toggle the daemon
   * refuses (BYOK advertised `true` while this method said `false`).
   *
   * A provider advertises `skillToggle: true` only if it rebuilds its prompt
   * from `_buildSystemPrompt()` on every turn (the Claude SDK and the BYOK
   * family). Subprocess providers (CliSession, CodexSession, GeminiSession)
   * embed the skills text into the persistent subprocess at start (claude
   * `--append-system-prompt`) or onto the first user message (Codex / Gemini's
   * `_skillsPrepended` flag); mutating in-memory state mid-session does NOT
   * reach the running model, so they leave it unset and the handler refuses
   * with `SKILL_TOGGLE_UNSUPPORTED`.
   *
   * @returns {boolean}
   */
  supportsRuntimeSkillToggle() {
    return this.constructor?.capabilities?.skillToggle === true
  }

  /**
   * Activate a manual skill at runtime (#3209). The skill must
   * actually exist on disk AND declare `activation: manual` —
   * arbitrary strings, typos, and `activation: auto` skill names
   * are rejected (return `false`). Without the existence check, a
   * stale entry would sit in `_activeManualSkills` forever, the
   * loader would silently drop it on every `_loadSkills()` call,
   * and the dashboard checkbox would falsely report success.
   *
   * Returns `true` when the active set actually changed (caller can
   * broadcast `skill_activated` and re-emit). `false` when already
   * active, when the name doesn't correspond to a real manual
   * skill, or when the input shape is invalid.
   *
   * @param {string} skillName
   * @returns {boolean}
   */
  activateSkill(skillName) {
    return this._skillsManager.activateSkill(skillName)
  }

  /**
   * Deactivate a manual skill at runtime (#3209). Returns true when the active
   * set actually changed; false otherwise. #5376: delegates to SkillsManager.
   *
   * @param {string} skillName
   * @returns {boolean}
   */
  deactivateSkill(skillName) {
    return this._skillsManager.deactivateSkill(skillName)
  }

  /**
   * #8259: the model is mid-turn. Every provider assigns `_isBusy = true` when it
   * dispatches a turn to its backend (including a queued follow-up when the queue
   * flushes) and BaseSession clears it at every turn end, so this accessor is the
   * ONE place a turn starting or ending is observable. A change emits
   * `turn_state` `{ active }` (internal: not in the proxied event list) so the
   * SessionManager can announce dispatch busy and persist "a turn was in flight"
   * and, after a daemon restart, tell a turn that was cut off from one that merely has no `result`
   * in its history.
   */
  get _isBusy() {
    return this._busyFlag === true
  }

  set _isBusy(value) {
    const next = !!value
    if (this._busyFlag === next) return
    this._busyFlag = next
    if (next) {
      // #9241: a new turn starts with a clean slate for the stop-before-reply marker.
      this._stopMarkerArmed = false
      this._turnOutputSeen = false
      this._stopMarkerMinted = false
      this._stopMarkerEmitted = false
      this._turnResultEmitted = false
    }
    this.emit('turn_state', { active: next })
  }

  /**
   * #4307: a session is "running" — i.e. NOT idle, NOT subject to
   * `SessionTimeoutManager` reaping — when EITHER:
   *   - `_isBusy` is true (the model is mid-turn), OR
   *   - the pending-background-shells map is non-empty (the agent
   *     dispatched a `run_in_background` Bash and is waiting on it).
   *
   * The second clause is the #4307 fix: previously a session that
   * kicked off a long-running background shell and returned looked
   * indistinguishable from a finished session — `_isBusy` had cleared
   * at turn-end. Now it stays "running" until the agent acknowledges
   * the shell (via a `BashOutput` call) or the session is destroyed.
   *
   * #5247: the map size counts shells the mtime sweep has marked
   * `quiesced` too. The sweep is ADVISORY — it clears the dashboard
   * banner (see `getPendingBackgroundShells`) but must NOT flip liveness,
   * because mtime quiescence can't tell "finished" from "idle but alive"
   * (a dev server that logs once then waits for connections). Letting it
   * flip `isRunning` reaped live processes and let `SessionTimeoutManager`
   * time the session out as idle — re-opening #4307. Liveness authority is
   * therefore BashOutput / destroy only, exactly as #4307 intended; the
   * sweep just affects what the banner shows.
   */
  get isRunning() {
    if (this._isBusy) return true
    return this._backgroundShellTracker.size > 0
  }

  /**
   * #8302: the model is mid-turn. The first half of `isRunning`, exposed alone
   * so a publisher can tell "working" from "held busy by a background shell".
   * @returns {boolean}
   */
  get turnActive() {
    return !!this._isBusy
  }

  /**
   * #8302: how many background shells the tracker holds. The tracker's `size`,
   * which counts shells the advisory mtime sweep has hidden from
   * `getPendingBackgroundShells()` (they still hold `isRunning` true).
   * @returns {number}
   */
  get backgroundShellCount() {
    return this._backgroundShellTracker.size
  }

  /**
   * #8281: a prompt has left `_outgoingQueue` (see `dequeueNextOutgoing`) but its
   * deferred send has not begun. For that one tick the session is not busy AND
   * the queue is empty, yet a turn is about to start.
   * @returns {boolean}
   */
  get hasDequeueInFlight() {
    return this._dequeuesInFlight > 0 || this._inputLane?.preparing === true
  }

  get hasPreparingInput() {
    return this._inputLane?.preparing === true || this._inputLane?.pending.length > 0
  }

  /** Inputs accepted but not yet handed to `sendMessage`, a dequeued item excepted. */
  get preparingInputCount() {
    const lane = this._inputLane
    return (lane?.pending.length ?? 0) + (lane?.preparing && this._dequeuesInFlight === 0 ? 1 : 0)
  }

  _resumeInputDrain() {
    if (this._destroying || this._hasTurnInFlight() || this.hasDequeueInFlight) return
    if (typeof this._drainQueueOnReady === 'function') this._drainQueueOnReady()
    else if (typeof this._maybeDequeue === 'function') this._maybeDequeue()
    else this._continueDrainAfterRefusal()
  }

  /**
   * #10098: new input must wait behind a dequeued item whose deferred send has not begun.
   * Live at the moment of the send, never cached. `own` is true for that item's own dispatch
   * (see `_takeDequeueDispatch`), which is the send everything else is waiting for.
   * @returns {boolean}
   */
  _mustWaitForDequeue(own = false) {
    return (this._dequeuesInFlight > 0 || this._inputLane?.preparing === true || (this._inputLane?.active === true && this._outgoingQueue.length > 0)) && !own
  }

  /**
   * #10098: called FIRST in a queueing provider's `sendMessage`. Returns whether this call is the
   * deferred dispatch of a shifted item, and consumes the mark so that a send nested inside it
   * (a synchronous listener) is judged as ordinary input, not as the item itself.
   * @returns {boolean}
   */
  _takeDequeueDispatch() {
    const own = this._dispatchingDequeued
    this._dispatchingDequeued = false
    return own
  }

  /**
   * #9912: a turn is running, or one is already lined up to run: a prompt waits
   * in the outgoing queue or a provider's own queue (`_extraQueuedPromptCount`),
   * or has left the queue with its send not yet begun (`hasDequeueInFlight`).
   * A model change made now would apply to work the person queued under the
   * model the header showed, so a typed `/model` is refused while this holds.
   * A provider whose turn outlives `_isBusy` adds that state in an override.
   * @returns {boolean}
   */
  hasTurnWorkPending() {
    return this._hasTurnInFlight() ||
      this._outgoingQueue.length > 0 ||
      this.hasDequeueInFlight ||
      this._extraQueuedPromptCount() > 0
  }

  /**
   * #9912: the provider-side backstop for a provider that runs Claude Code
   * (`static nativeModelCommand`). Claude Code runs a `/model <id>` prompt as a
   * switch of its own process only, so the reply would name a model the session
   * does not run. The input handler applies a typed `/model` itself and sends
   * nothing; a `/model <id>` that still reaches `sendMessage` (another route) or
   * CliSession's question answer and is not exactly the session's model id is
   * refused here, before any queueing or dispatch. Returns true when it refused
   * (the caller returns).
   *
   * A queued item is checked again when it leaves the queue (`dequeueNextOutgoing`):
   * the session's model can change while it waits, and a refusal inside
   * `sendMessage` would end that drain with the prompts behind it never sent.
   *
   * Both the prompt as given and the text `sendMessage` will actually write
   * (after the message transforms, `_transformPrompt`) are checked: a transform
   * can turn `"um /model opus"` into `"/model opus."`. Every check site runs the
   * same transform, so a queued item refused after transforms is refused when it
   * leaves its queue, not inside `sendMessage` where it would end the drain.
   * `exactText` is for a route that writes the text untransformed (an answer to
   * a question): only that text is checked. `transformed` passes the transformed
   * text a caller already computed (`sendMessage`), so it is not computed twice.
   * @param {unknown} prompt
   * @param {object} [sendOptions]
   * @param {{ exactText?: boolean, transformed?: unknown }} [opts]
   * @returns {boolean}
   */
  _refuseMismatchedModelCommand(prompt, sendOptions, opts = {}) {
    if (this.constructor.nativeModelCommand !== true) return false
    let refusal = modelCommandMismatch(prompt, this.model)
    if (!refusal && opts.exactText !== true) {
      const finalText = Object.hasOwn(opts, 'transformed') ? opts.transformed : this._transformPrompt(prompt, sendOptions)
      refusal = modelCommandMismatch(finalText, this.model)
    }
    if (!refusal) return false
    // #9958: a provider that cannot switch models says so, not "use the model list".
    if (this.constructor.capabilities?.modelSwitch === false && this.constructor.modelCommandProviderId) {
      refusal = modelSwitchUnsupportedMessage(this.constructor.modelCommandProviderId)
    }
    ;(this._log || log).warn('Refusing a /model prompt that names a model other than the session\'s')
    this.emit('error', { code: 'model_command_refused', message: refusal, recoverable: true })
    // A queued item's admission was already reported (`queued`). The input handler treats `queued` as provisional: a later report from this re-dispatch (rejected, accepted) is the final outcome.
    reportInputAdmission(sendOptions, {
      status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
      reason: 'model_command_refused', message: refusal,
    })
    return true
  }

  /**
   * The prompt as a provider with a message-transform pipeline
   * (`this._transformPipeline`, set by SdkSession and CliSession) will write it,
   * before any once-per-session skills prefix. The transforms are pure, so the
   * backstop (`_refuseMismatchedModelCommand`) and `sendMessage` get the same text.
   * @param {unknown} prompt
   * @param {object} [sendOptions]
   * @returns {unknown}
   */
  _transformPrompt(prompt, sendOptions) {
    if (!this._transformPipeline?.hasTransforms || typeof prompt !== 'string') return prompt
    return this._transformPipeline.apply(prompt, {
      cwd: this.cwd,
      model: this.model,
      isVoiceInput: !!sendOptions?.isVoice,
      platform: process.platform,
    })
  }

  /**
   * #8281: is a turn in flight from the point of view of a handoff? Defaults to
   * `turnActive`. A provider whose turn exists before `_isBusy` is set (or
   * before its backend id is known) overrides this rather than the base class
   * learning provider internals.
   * @returns {boolean}
   */
  _hasTurnInFlight() {
    return this.turnActive
  }

  /**
   * #8281: ids of every permission prompt waiting on a human for this session,
   * deduped across the same sources `getPendingPermissionCount()` counts:
   * the hook-routed ids (`_pendingPermissionIds`, CLI / TUI, registered by
   * ws-permissions through `notifyPermissionPending`), the in-process map
   * installed as `_pendingPermissions` when it is a Map, and the
   * PermissionManager's own ids. EMPTY when none of them holds anything.
   * @returns {string[]}
   */
  getPendingPermissionIds() {
    const ids = new Set(this._pendingPermissionIds)
    if (this._pendingPermissions instanceof Map) {
      for (const id of this._pendingPermissions.keys()) ids.add(id)
    }
    for (const id of this._permissions?.getPendingPermissionIds?.() ?? []) ids.add(id)
    return Array.from(ids)
  }

  /**
   * #8281: prompts accepted by the provider that wait in a queue other than
   * `_outgoingQueue` (or have left one with the send deferred). Default 0; a
   * provider with a second queue overrides it. Counted as `queued_prompts`.
   * @returns {number}
   */
  _extraQueuedPromptCount() {
    return 0
  }

  /**
   * #8281: why a handoff must not start from this session right now. An empty
   * array means nothing in THIS session can still act. Each entry is
   * `{ code, detail? }`; codes:
   *
   *   - `turn_active`        a turn is in flight (`_hasTurnInFlight`)
   *   - `queued_prompts`     prompts wait in the outgoing queue, or one has left
   *                          it and its send has not begun (`hasDequeueInFlight`), or
   *                          an input is being prepared (`preparingInputCount`)
   *   - `pending_permission` an approval is waiting (`getPendingPermissionIds`)
   *   - `pending_question`   an AskUserQuestion is waiting (`getPendingQuestions`)
   *   - `active_agents`      subagents are running (`getActiveAgents`)
   *   - `not_ready`          the provider process is not ready
   *   - `destroying`         the session is being torn down
   *   - `background_shells`  SOFT: tracked background shells exist; the entry's
   *                          detail carries `soft: true` (see
   *                          `SOFT_HANDOFF_BLOCKER_CODES`). It is reported, and the
   *                          caller decides whether it blocks.
   *
   * Does NOT see what lives outside the session: the prompt evaluator and
   * scheduler/orchestration ownership. `SessionManager.
   * getHandoffBlockers` adds those. `isRunning` is unchanged and unrelated.
   *
   * @returns {{ code: string, detail?: object }[]}
   */
  getHandoffBlockers() {
    const blockers = []
    if (this._destroying) blockers.push({ code: 'destroying' })
    if (!this._processReady) blockers.push({ code: 'not_ready' })
    if (this._hasTurnInFlight()) blockers.push({ code: 'turn_active' })
    const queued = this._outgoingQueue.length + this._dequeuesInFlight + this.preparingInputCount + this._extraQueuedPromptCount()
    if (queued > 0) blockers.push({ code: 'queued_prompts', detail: { count: queued } })
    const permissionIds = this.getPendingPermissionIds()
    if (permissionIds.length > 0) {
      blockers.push({ code: 'pending_permission', detail: { requestIds: permissionIds } })
    }
    const questions = this.getPendingQuestions()
    if (questions.length > 0) {
      blockers.push({ code: 'pending_question', detail: { count: questions.length } })
    }
    const agents = this._activeAgents.size
    if (agents > 0) blockers.push({ code: 'active_agents', detail: { count: agents } })
    const shells = this.backgroundShellCount
    if (shells > 0) blockers.push({ code: 'background_shells', detail: { count: shells, soft: true } })
    return blockers
  }

  /**
   * #8302: why `isRunning` is true — `'turn'`, `'background-shells'` (idle model,
   * tracked shells only), or `null` when the session is not busy. Derived from
   * `isRunning` itself so a subclass that overrides it (the user shell's PTY
   * liveness) keeps `busyReason === null <=> !isRunning`.
   * @returns {'turn'|'background-shells'|null}
   */
  get busyReason() {
    return deriveBusyReason(this.isRunning, this.turnActive, this.backgroundShellCount)
  }

  /**
   * #4307: read-only snapshot of pending background shells.
   * #5376: delegates to BackgroundShellTracker.
   */
  getPendingBackgroundShells() {
    return this._backgroundShellTracker.getPendingBackgroundShells()
  }

  /**
   * #4307: record a new pending background shell. Idempotent on shellId.
   * #5376: delegates to BackgroundShellTracker. Called by SdkSession /
   * ClaudeTuiSession as a session method.
   *
   * @param {{ shellId: string, command?: string, outputPath?: string }} opts
   * @returns {boolean} true if a new entry was added
   */
  trackBackgroundShell(opts = {}) {
    return this._backgroundShellTracker.trackBackgroundShell(opts)
  }

  /**
   * #4307: clear a pending background shell by id. Returns true when an entry
   * actually existed. #5376: delegates to BackgroundShellTracker.
   *
   * @param {string} shellId
   * @returns {boolean}
   */
  clearBackgroundShell(shellId) {
    this._snapshotMissingSince.delete(`shell:${shellId}`)
    return this._backgroundShellTracker.clearBackgroundShell(shellId)
  }

  /**
   * #7397: ids of every tracked background shell (quiesced ones included).
   *
   * @returns {string[]}
   */
  getTrackedBackgroundShellIds() {
    return this._backgroundShellTracker.getTrackedBackgroundShellIds()
  }

  /**
   * #7397: `{ shellId, startedAt }` of every tracked shell.
   *
   * @returns {Array<{ shellId: string, startedAt: number }>}
   */
  getTrackedBackgroundShells() {
    return this._backgroundShellTracker.getTrackedBackgroundShells()
  }

  /**
   * #5936: current depth of the outgoing-message queue. Read-only snapshot for
   * tests + any caller that wants to reflect queued state without reaching into
   * `_outgoingQueue` directly.
   *
   * @returns {number}
   */
  get outgoingQueueLength() {
    return this._outgoingQueue.length
  }

  /**
   * Every held item needs an identity, including direct provider sends with no client id.
   * Keep supplied ids and callbacks intact; copy idless options so assigning the queue id
   * does not change the caller's history/ack correlation. The server namespace plus 128
   * random bits stays distinct from client-generated ids and fits the wire's 128-char cap.
   */
  _outgoingQueueOptions(sendOptions) {
    if (typeof sendOptions?.clientMessageId === 'string' && sendOptions.clientMessageId.length > 0) return sendOptions
    return { ...sendOptions, clientMessageId: `${SERVER_ASSIGNED_ID_PREFIX}${randomBytes(16).toString('hex')}` }
  }

  /**
   * #5936: accept a send-while-busy follow-up into the shared outgoing queue.
   * Called by a provider's `sendMessage` when `_isBusy` (the model is mid-turn)
   * INSTEAD of dropping the message (old SDK) or rejecting with an error (old
   * CLI). The message is held and flushed FIFO on the next `result` via
   * `dequeueNextOutgoing()`.
   *
   * Overflow is surfaced, never silent: past `OUTGOING_QUEUE_MAX` the message is
   * discarded with an `error` event (`code: 'queue_full'`) so the client can
   * tell the user, rather than the queue growing unbounded.
   *
   * Emits `message_queued` (transient; mirrored to clients via the normalizer)
   * on success so both clients can render the queued bubble.
   *
   * #10103: a send carrying a continuation seed (`sendOptions.continuationSeed`) is
   * queued as the user's own text; see `_queuedPrompt`.
   *
   * @param {{ prompt: any, attachments?: any, sendOptions?: object }} item
   * @returns {boolean} true if the message was queued, false on overflow.
   */
  enqueueOutgoingMessage({ prompt: given, attachments, sendOptions } = {}) {
    if (this._outgoingQueue.length >= OUTGOING_QUEUE_MAX) {
      this.emit('error', {
        code: 'queue_full',
        message: `Outgoing message queue full (max ${OUTGOING_QUEUE_MAX}) — message discarded`,
        recoverable: true,
      })
      return false
    }
    const opts = this._outgoingQueueOptions(sendOptions)
    const prompt = this._queuedPrompt(given, opts)
    this._seedRefusalNoticed = false // a new input: a refusal at its flush is explained again
    this._outgoingQueue.push({ prompt, attachments, sendOptions: opts })
    if (typeof opts.clientMessageId === 'string' && opts.clientMessageId.length > 0) {
      this._queuedClientMessageIds.push(opts.clientMessageId)
      this._queuedFollowUpText.set(opts.clientMessageId, typeof prompt === 'string' ? prompt : '')
    }
    this.emit('message_queued', {
      clientMessageId: typeof opts.clientMessageId === 'string' ? opts.clientMessageId : undefined,
      ...(opts.attempt ? { attempt: opts.attempt } : {}),
      origin: isServerAssignedMessageId(opts.clientMessageId) ? 'daemon' : 'user',
      text: typeof prompt === 'string' ? prompt : '',
      queueLength: this._outgoingQueue.length + this._dequeuesInFlight,
    })
    ;(this._log || log).info(`Queued follow-up message (${this._outgoingQueue.length} pending)`)
    return true
  }

  /**
   * #10103 (#8866): the archived transcript a continued session owes the model goes with the
   * input that is WRITTEN first, not the one that arrived first. The input handler claims the
   * seed and builds the dispatch text for a send it hopes to write now, and passes
   * `sendOptions.continuationSeed`:
   *   - `plainPrompt`: the same input without the seed;
   *   - `release()`: return the claim it holds, if any, to pending;
   *   - `attach()`: claim the seed now (if one is still owed) and return
   *     `{ prompt, release? }`, the text to write and a release for the claim this attach took,
   *     or `{ admission }`, a refusal (the claim could not be recorded durably).
   * A queued item therefore holds only the user's text (what is persisted and shown for it),
   * holds no claim while it waits, and claims the seed at its flush (`_dispatchPrompt`).
   * @param {any} prompt
   * @param {{ continuationSeed?: { plainPrompt: any, release: () => void } }} sendOptions
   * @returns {any} the prompt to hold in the queue
   */
  _queuedPrompt(prompt, sendOptions) {
    const seed = sendOptions?.continuationSeed
    if (!seed) return prompt
    try {
      Promise.resolve(seed.release()).catch((err) => {
        ;(this._log || log).warn(`Continuation seed release failed: ${err?.message || err}`)
      })
    } catch (err) {
      ;(this._log || log).warn(`Continuation seed release threw: ${err?.message || err}`)
    }
    return seed.plainPrompt
  }

  /**
   * #10103: the text a flushed item is written with: its queued text, or that text with
   * the continuation seed if it is the first input to be written (`_queuedPrompt`).
   * @param {{ prompt: any, sendOptions?: { continuationSeed?: { attach: () => object } } }} item
   * @returns {{ prompt: any, release?: () => void } | { admission: object }}
   */
  _dispatchPrompt(item) {
    const seed = item.sendOptions?.continuationSeed
    if (!seed) return { prompt: item.prompt }
    const refusal = () => ({ admission: {
      status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
      reason: 'continuation_seed_unavailable', message: 'The archived transcript could not be attached, so nothing was sent. Try again.',
    } })
    const attached = (out) => {
      if (out && typeof out === 'object' && 'prompt' in out) return out
      if (out?.admission) return { admission: out.admission }
      return refusal()
    }
    const failed = (err) => {
      ;(this._log || log).warn(`Continuation seed attach threw; refusing the send: ${err?.message || err}`)
      return refusal()
    }
    try {
      const out = seed.attach()
      return out && typeof out.then === 'function' ? Promise.resolve(out).then(attached, failed) : attached(out)
    } catch (err) { return failed(err) }
  }

  /**
   * #10103: a queued input refused at its flush because the continuation seed could not be
   * claimed safely (the state file could not be written) is otherwise only "Not sent". Say
   * why, as a session error, once per run of such refusals: each queued item behind it is
   * refused the same way, and one explanation covers them all. A send that is written, or a
   * new input entering the queue, starts a new run.
   * @param {{ reason?: string, message?: string }} admission
   */
  _noticeSeedRefusal(admission) {
    if (this._seedRefusalNoticed) return
    this._seedRefusalNoticed = true
    this.emit('error', {
      code: typeof admission?.reason === 'string' ? admission.reason : 'continuation_seed_unavailable',
      message: typeof admission?.message === 'string' ? admission.message : 'The archived transcript could not be attached, so nothing was sent.',
      recoverable: true,
    })
  }

  /**
   * #9734: the single place a follow-up's exit from the queue is announced. The
   * live `message_dequeued` event and the record a later subscriber reads are
   * written from the same values, so they cannot disagree. Entries without a
   * `clientMessageId` cannot be matched by a client and are not recorded.
   *
   * `notSentReason` (#9824) tells clients and the session manager
   * which reason to mark on the follow-up when the message left the
   * queue WITHOUT reaching the provider and the wire `reason` alone does not say why.
   * Set it only for such a message; a follow-up that is flushed carries none.
   *
   * @param {{ clientMessageId?: string, queueLength: number, reason: string, notSentReason?: string }} payload
   */
  _emitMessageDequeued(payload) {
    const { clientMessageId, reason } = payload
    const origin = isServerAssignedMessageId(clientMessageId) ? 'daemon' : 'user'
    if (typeof clientMessageId === 'string' && clientMessageId.length > 0) {
      const at = this._queuedClientMessageIds.indexOf(clientMessageId)
      if (at !== -1) this._queuedClientMessageIds.splice(at, 1)
      // A flush can still be awaiting provider preflight. Only a cancellation or
      // the provider's dispatch/admission below may retire its restart-recovery text.
      if (reason !== 'flush' && !this._queuedClientMessageIds.includes(clientMessageId)) this._queuedFollowUpText.delete(clientMessageId)
      this._recentDequeues.push({ clientMessageId, reason, origin, ...(payload.attempt ? { attempt: payload.attempt } : {}) })
      if (this._recentDequeues.length > RECENT_DEQUEUES_MAX) {
        this._recentDequeues.splice(0, this._recentDequeues.length - RECENT_DEQUEUES_MAX)
      }
    }
    this.emit('message_dequeued', { ...payload, origin })
  }

  /**
   * #9734: what the outgoing queue holds now and how recent entries left it, for
   * the `outgoing_queue_snapshot` a client is sent after a replay.
   *
   * An id the schema would refuse (empty, or longer than SNAPSHOT_ID_MAX; the
   * orchestration turn driver builds ids of its own with no cap) is left out of
   * both lists, so the frame always satisfies its own schema. No client holds
   * such an id: it could not have been echoed to one.
   *
   * An id absent from both lists is NOT known to have never run: after a restart
   * or once the record has rolled over the daemon simply has no memory of it.
   *
   * @returns {{ queuedClientMessageIds: string[], queueLength: number, recentlyDequeued: Array<{ clientMessageId: string, reason: string }> }}
   */
  getOutgoingQueueSnapshot() {
    const fits = (id) => typeof id === 'string' && id.length >= 1 && id.length <= SNAPSHOT_ID_MAX
    // #10108: `queueLength` counts the queue only, not an item shifted and in flight: the snapshot
    // is reconciled by id (`queuedClientMessageIds`, which still lists that item), never by count.
    return {
      queuedClientMessageIds: this._queuedClientMessageIds.filter(fits),
      daemonClientMessageIds: [...new Set([...this._queuedClientMessageIds.filter(isServerAssignedMessageId), ...this._recentDequeues.filter((d) => d.origin === 'daemon').map((d) => d.clientMessageId)])].filter(fits),
      queueLength: this._outgoingQueue.length,
      recentlyDequeued: this._recentDequeues.filter((d) => fits(d.clientMessageId)).map((d) => ({ ...d })),
    }
  }

  /**
   * #9802: the follow-ups waiting for dispatch that a client could match (those
   * carrying a `clientMessageId`), oldest first, as `{ id, text }`. The session manager
   * writes them with the session state so a restart can report them as not sent; the
   * queue itself is never persisted or replayed.
   *
   * #10063: an entry shifted off the queue for dispatch (`dequeueNextOutgoing`) is still
   * listed until its deferred send runs on the next tick, on purpose. The send is skipped
   * when the session is being destroyed (`_destroying`), so a close, a destroy or a crash in
   * that tick means the prompt never reaches the provider, and listing it keeps it reported as
   * not sent. #10160: the flush is only a live queue transition: an async provider may
   * still be verifying its folder. Retain the recovery text until the provider reports
   * dispatch written, dispatch_started or uncertainty (unsafe to invite a resend).
   * That callback triggers a persist without the entry. A crash before that write lands can still
   * report a prompt that ran (the known stale-write window).
   *
   * @returns {Array<{ id: string, text: string }>}
   */
  getQueuedFollowUps() {
    const queued = new Set(this._queuedClientMessageIds)
    const inFlight = [...this._queuedFollowUpText.keys()].filter((id) => !queued.has(id))
    return [...inFlight, ...queued]
      .filter((id) => this._queuedFollowUpText.has(id))
      .map((id) => ({ id, text: this._queuedFollowUpText.get(id) }))
  }

  /**
   * #5936: flush the head of the outgoing queue. Called on the turn-complete
   * `result` path (`_clearMessageState` for CLI, the post-turn `finally` for
   * SDK). Shifts exactly ONE item and re-dispatches it via `sendMessage` on a
   * `process.nextTick` — that send re-sets `_isBusy`, so the NEXT `result`
   * drains the following item, preserving FIFO order one-turn-at-a-time without
   * re-entrancy (synchronous `result` listeners finish first).
   *
   * Emits `message_dequeued` with `reason: 'flush'` so clients transition the
   * bubble from queued → sent.
   *
   * #10104: a Stop that lands after the shift and before the deferred dispatch
   * cancels the item like the rest of the queue: `message_dequeued` with
   * `reason: 'interrupted'`, and nothing is sent.
   *
   * @returns {object|null} the dequeued item, or null when nothing to flush.
   */
  dequeueNextOutgoing() {
    if (this._destroying || this._outgoingQueue.length === 0) return null
    const item = this._outgoingQueue.shift()
    item.sendOptions = item.sendOptions?.[DEQUEUED_SEND_OPTIONS] ?? item.sendOptions
    // #8281: the item is off the queue but not yet sent; see `hasDequeueInFlight`.
    this._dequeuesInFlight++
    // #10104: a Stop between here and the dispatch below changes this; see `_queueStopGen`.
    const stopGen = this._queueStopGen
    const inputStopGen = this._inputStopGen
    this._deferredDequeues.set(item, stopGen)
    const clientMessageId = typeof item.sendOptions?.clientMessageId === 'string'
      ? item.sendOptions.clientMessageId
      : undefined
    // The event and the re-dispatch are deferred to the next tick together, so message_dequeued(flush) — which a
    // client reads as "this queued message is being sent" — only fires when we
    // are ACTUALLY about to send (a destroy() landing in this window suppresses
    // both). Deferring also guarantees the event lands AFTER the turn's
    // synchronous `result` broadcast on every turn-end path (the natural-result
    // path emits `result` then drains; the abnormal paths drain via
    // _emitInterruptedTurnResult then emit `result`), so a client never sees the
    // dequeue ahead of the result that triggered it.
    const dispatch = async (releaseLane) => {
      // A terminal clear may already have settled this item and released its count.
      if (!this._deferredDequeues.has(item)) return
      // #8281: the deferred send begins here. #10098: the window stays open through the
      // `message_dequeued` event below (a synchronous listener sending input must queue behind
      // this item) and closes exactly once, on every exit: destroyed, refused, thrown, sent.
      let released = false
      const release = () => {
        if (released) return
        released = true
        if (this._deferredDequeues.delete(item)) this._dequeuesInFlight = Math.max(0, this._dequeuesInFlight - 1)
      }
      // #10104: a Stop landed after the shift. The item was still queued as far as the Stop's
      // caller and every client could tell, so it is cancelled with the queue: the same
      // `interrupted` dequeue the Stop gave the items still queued, and no send. Input that
      // arrived after the Stop waited behind this item; it is drained now, as the refusal
      // branch does, so it is not stranded on an idle session.
      const stoppedSinceShift = () => stopGen !== this._queueStopGen || inputStopGen !== this._inputStopGen
      // #10108: `remaining` counts every other item still waiting, queued or shifted, but not
      // this one (still counted in `_dequeuesInFlight` until `release()`). Nothing prevents two
      // dequeues overlapping, so this is `- 1`, which equals the queue length when they do not.
      const cancelByStop = () => {
        const remaining = this._outgoingQueue.length + this._dequeuesInFlight - 1
        this._emitMessageDequeued({ clientMessageId, ...(item.sendOptions?.attempt ? { attempt: item.sendOptions.attempt } : {}), queueLength: remaining, reason: 'interrupted' })
        ;(this._log || log).info(`Cancelled dequeued follow-up before its send: Stop (${remaining} remaining)`)
        release()
        this._continueDrainAfterRefusal()
      }
      try {
        if (this._destroying) return
        if (stoppedSinceShift()) {
          cancelByStop()
          return
        }
        // #8301: an item that carries `sendOptions.admitAtFlush` is re-checked HERE,
        // at the moment it would be dispatched — after the preceding turn's
        // `result` has been broadcast and processed on every turn-end path. Its
        // admission at enqueue time can be stale by then (the result can trip the
        // cost-budget pause). The predicate is a LOCAL callback: it is never put on
        // the wire (`message_queued` carries only id/text/length) and the queue is
        // not persisted. Typed input does not set it, so its behaviour is unchanged.
        // A refusal — or a throwing predicate, which fails safe — cancels just this
        // item and goes on to consider the next, so the queue keeps draining.
        // #9912: so is a `/model` naming a model the session no longer runs (the
        // model changed while it waited); refused here, not in `sendMessage`, so it
        // is reported as not sent and the drain goes on.
        // #10088: the refusal's rejection ack must follow `message_dequeued`, never precede it: a client
        // still holding the confirmed queue entry reads a rejection naming a held id as a refusal of a
        // re-used id and ignores it. So the refusal is captured here and reported after the dequeue.
        // #10098: the queue length is read immediately before each event below, after every
        // synchronous admission and model check: input that arrived in the window (even from
        // inside an `admitAtFlush` callback) is queued by then, and a stale count would make
        // clients drop it.
        let deferredAdmission = null
        const probe = { ...item.sendOptions, onInputAdmission: (admission) => { deferredAdmission = admission } }
        let refused = this._refuseMismatchedModelCommand(item.prompt, probe) || !this._admitQueuedItem(item)
        // #10104: the admission callback can run code that presses Stop; the Stop wins, and its
        // cancellation carries no rejection ack, like the queued items the Stop cancelled.
        if (stoppedSinceShift()) {
          cancelByStop()
          return
        }
        // #10092: the provider can still refuse after the flush (for example after
        // async preparation). Every live subscriber needs the same not-sent verdict
        // as history, including a peer or a sender whose original socket is gone.
        // Announce it BEFORE forwarding admission to the sender's ack callback (#10088).
        // A re-queue transfers responsibility to its next flush; accepted/uncertain
        // outcomes settle this attempt, so a stray later rejection cannot undo them.
        let outcomeReported = false
        const retireRecovery = () => {
          if (!this._queuedClientMessageIds.includes(clientMessageId) && this._queuedFollowUpText.delete(clientMessageId)) {
            this.emit('follow_up_settled')
          }
        }
        const dispatchOptions = {
          ...item.sendOptions,
          [DEQUEUED_SEND_OPTIONS]: item.sendOptions,
          // Providers whose RPC acknowledgement can lag behind a completed turn
          // retire restart recovery at the transport boundary, without admission.
          onDispatchWritten: retireRecovery,
          onInputAdmission: (admission) => {
            try {
              if (!outcomeReported) {
                const rejected = admission?.status === 'rejected' && admission.delivery === 'not_dispatched'
                const started = admission?.status === 'accepted' && admission.delivery === 'dispatch_started'
                const admitted = started ||
                  (admission?.status === 'queued' && admission.delivery === 'queued')
                const uncertain = admission?.status === 'uncertain' && admission.delivery === 'unknown'
                if (rejected || admitted || uncertain) outcomeReported = true
                // #10160: dispatch/admission, rather than the flush, ends recovery.
                // A re-queue keeps its text for the next attempt; an uncertain
                // dispatch is also unsafe to offer for resend on restore.
                if (started || uncertain) retireRecovery()
                // The queue identity survives dispatch, so this second frame marks the same
                // item not sent without removing any other held follow-up.
                if (rejected && clientMessageId) this._emitMessageDequeued({
                  clientMessageId,
                  ...(item.sendOptions?.attempt ? { attempt: item.sendOptions.attempt } : {}),
                  // #10108: while this item's own window is still open, it is not counted.
                  queueLength: this._outgoingQueue.length + this._dequeuesInFlight - (released ? 0 : 1),
                  reason: 'cancelled',
                  notSentReason: 'refused',
                })
              }
            } finally {
              reportInputAdmission(item.sendOptions, admission)
            }
          },
        }
        const settleUnreported = () => {
          if (outcomeReported) return
          // A provider can put the item back at the front without reporting another
          // queued admission (CLI child loss). Its next dispatch owns recovery now.
          if (this._queuedClientMessageIds.includes(clientMessageId)) {
            outcomeReported = true
            return
          }
          if (this._destroying || stoppedSinceShift()) {
            outcomeReported = true
            // Stop during preparation deliberately sent nothing. Retire recovery
            // without a not-sent dequeue that would offer the stopped input again.
            if (this._queuedFollowUpText.delete(clientMessageId)) this.emit('follow_up_settled')
            return
          }
          // A call ending before admission has no provider-owned outcome. Use the
          // same rejection/dequeue path as an explicit pre-dispatch refusal.
          reportInputAdmission(dispatchOptions, NOT_ADMITTED_ADMISSION)
        }
        let prompt = item.prompt
        let releaseSeedClaim = null
        let seedDispatchStarted = null
        let refusalReported = false
        let sendCalled = false
        let sent
        try {
          // #10103: admitted; the continuation seed, if one is still owed, is claimed now and
          // goes with this item. A seed that cannot be claimed safely refuses the item and
          // stays pending for the next input.
          let seedRefusal = null
          if (!refused) {
            const pendingDispatch = this._dispatchPrompt(item)
            const dispatch = pendingDispatch && typeof pendingDispatch.then === 'function' ? await pendingDispatch : pendingDispatch
            if ('admission' in dispatch) {
              refused = true
              deferredAdmission = dispatch.admission
              seedRefusal = dispatch.admission
            } else {
              prompt = dispatch.prompt
              releaseSeedClaim = dispatch.release || null
              seedDispatchStarted = dispatch.started || null
              // Recheck admission after an asynchronous attachment, while still reserved.
              if (pendingDispatch && typeof pendingDispatch.then === 'function') refused = !this._admitQueuedItem(item) || dispatch.isCurrent?.() === false
              if (refused) deferredAdmission = NOT_ADMITTED_ADMISSION
            }
          }
          if (!this._deferredDequeues.has(item) || this._destroying) {
            if (releaseSeedClaim) await releaseSeedClaim()
            return
          }
          if (stoppedSinceShift()) {
            if (releaseSeedClaim) await releaseSeedClaim()
            cancelByStop()
            return
          }
          if (refused) {
            if (releaseSeedClaim) await releaseSeedClaim()
            if (!this._deferredDequeues.has(item) || this._destroying) return
            if (stoppedSinceShift()) {
              cancelByStop()
              return
            }
            const remaining = this._outgoingQueue.length + this._dequeuesInFlight - 1 // #10108: see cancelByStop
            this._emitMessageDequeued({ clientMessageId, ...(item.sendOptions?.attempt ? { attempt: item.sendOptions.attempt } : {}), queueLength: remaining, reason: 'cancelled', notSentReason: 'refused' })
            refusalReported = true
            if (deferredAdmission) reportInputAdmission(item.sendOptions, deferredAdmission)
            if (seedRefusal) this._noticeSeedRefusal(seedRefusal)
            ;(this._log || log).warn(`Dropped queued follow-up at flush: admission refused (${remaining} remaining)`)
            release()
            this._continueDrainAfterRefusal()
            return
          }
          const remaining = this._outgoingQueue.length + this._dequeuesInFlight - 1 // #10108: see cancelByStop
          this._emitMessageDequeued({ clientMessageId, ...(item.sendOptions?.attempt ? { attempt: item.sendOptions.attempt } : {}), queueLength: remaining, reason: 'flush' })
          ;(this._log || log).info(`Dequeuing follow-up message (${remaining} remaining)`)
          if (releaseSeedClaim && (this._destroying || stoppedSinceShift() || !this._deferredDequeues.has(item))) {
            if (releaseSeedClaim) await releaseSeedClaim()
            settleUnreported()
            release()
            this._continueDrainAfterRefusal()
            return
          }
          // The send begins now: this item's own dispatch bypasses the window check, input
          // that arrived meanwhile waits behind it.
          release()
          this._seedRefusalNoticed = false
          this._dispatchingDequeued = true
          sendCalled = true
          seedDispatchStarted?.()
          if (this._inputLane) this._inputLane.preparing = false
          sent = this.sendMessage(prompt, item.attachments, dispatchOptions)
          if (sent && typeof sent.then === 'function') sent.then(() => {}, () => {})
          releaseLane(!!item.sendOptions?.continuationSeed)
        } catch (err) {
          this._dispatchingDequeued = false // input sent by an outcome listener is not this dispatch
          // Only a provider whose sendMessage is synchronous throws from the call itself (every
          // queueing provider's is async and rejects instead; see below): return the claim.
          if (sendCalled) {
            try { settleUnreported() } finally { releaseSeedClaim?.() }
            throw err
          }
          // #10093: a throw between the claim and the send (a `message_dequeued` listener, for
          // example) sent nothing. Return the claim, report the item as not admitted, and keep
          // draining: a rethrow here would be an uncaught exception inside process.nextTick.
          // A refused item's `message_dequeued` is already recorded when a listener throws: only its
          // refusal is still owed to the sender, never a second dequeue.
          try {
            if (!refused) settleUnreported()
            else if (deferredAdmission && !refusalReported) reportInputAdmission(item.sendOptions, deferredAdmission)
          }
          catch (settleError) { (this._log || log).warn(`Queued follow-up settlement failed: ${settleError?.message || settleError}`) }
          finally { releaseSeedClaim?.() }
          ;(this._log || log).warn(`Queued follow-up failed before its send: ${err?.message || err}`)
          release()
          this._continueDrainAfterRefusal()
          return
        } finally {
          this._dispatchingDequeued = false
        }
        // #10103 / #10160: every async exit settles recovery and returns any unused
        // seed claim, even if preparation ended without an admission callback.
        // Observe rejection too: this deferred send has no caller to catch it.
        const settle = () => {
          try { settleUnreported() } finally { releaseSeedClaim?.() }
        }
        if (sent && typeof sent.then === 'function') {
          sent.then(settle, (err) => {
            settle()
            ;(this._log || log).warn(`Queued follow-up send failed: ${err?.message || err}`)
          })
        } else releaseSeedClaim?.()
      } catch (err) {
        ;(this._log || log).warn(`Queued follow-up dispatch failed: ${err?.message || err}`)
      } finally {
        release()
      }
    }
    process.nextTick(() => runInputLane(this, dispatch).catch(err => {
      ;(this._log || log).warn(`Queued input failed: ${err?.message || err}`)
    }))
    return item
  }

  /**
   * #10098: an item `dequeueNextOutgoing` shifted found no child at its tick. It was admitted
   * and is older than everything still queued, so it goes back to the FRONT, with the same
   * bookkeeping as an enqueue (id index, follow-up text) and exactly one `message_queued`
   * (it already emitted `message_dequeued`, so a client shows it as waiting again). Not
   * subject to the cap: refusing it would lose an admitted send.
   * #10103: a seed its flush claimed is returned; the item is held as the user's text again.
   */
  _requeueDequeuedFirst({ prompt: given, attachments, sendOptions }) {
    const opts = this._outgoingQueueOptions(sendOptions)
    const prompt = this._queuedPrompt(given, opts)
    this._outgoingQueue.unshift({ prompt, attachments, sendOptions: opts })
    if (typeof opts.clientMessageId === 'string' && opts.clientMessageId.length > 0) {
      this._queuedClientMessageIds.unshift(opts.clientMessageId)
      this._queuedFollowUpText.set(opts.clientMessageId, typeof prompt === 'string' ? prompt : '')
    }
    this.emit('message_queued', {
      clientMessageId: typeof opts.clientMessageId === 'string' ? opts.clientMessageId : undefined,
      ...(opts.attempt ? { attempt: opts.attempt } : {}),
      origin: isServerAssignedMessageId(opts.clientMessageId) ? 'daemon' : 'user',
      text: typeof prompt === 'string' ? prompt : '',
      queueLength: this._outgoingQueue.length + this._dequeuesInFlight,
      // #10105: tell clients this item sits at the FRONT (not the back) of the queue.
      position: 'front',
    })
  }

  /**
   * #8301: the refused item held this turn's drain slot, so keep draining. The
   * default continues with the next outgoing item. A provider with a second
   * queue behind `_outgoingQueue` would override this to fall through to it,
   * exactly as its own turn-end drain would have (none does since #10103, which
   * moved CliSession's startup input into `_outgoingQueue`).
   */
  _continueDrainAfterRefusal() {
    if (this._outgoingQueue.length && !this._destroying) this.dequeueNextOutgoing()
  }

  /**
   * #8301: evaluate a queued item's optional flush-time admission predicate.
   * No predicate means admitted (every typed input). A predicate that returns
   * anything but `true`, or throws, means NOT admitted.
   *
   * @param {{ sendOptions?: { admitAtFlush?: () => boolean } }} item
   * @returns {boolean}
   */
  _admitQueuedItem(item) {
    // The connection that queued this follow-up may have ended while it waited:
    // a revoked or expired credential must not get its queued input dispatched.
    if (!stillAuthorized(item?.sendOptions?.isAuthorized)) return false
    return this._admitPreparedSend(item?.sendOptions)
  }

  /**
   * #9242: re-ask a send's admission predicate (`sendOptions.admitAtFlush`) at a
   * provider's POST-PREPARATION point — after any await between `sendMessage` entry
   * and the irreversible step (history mutation, query/stream dispatch). The flush
   * check covers a send that was queued; this covers one that was never queued but
   * waited inside the provider (project-settings scan, MCP prompt expansion). No
   * predicate means admitted, so every caller that passes none is unchanged. Anything
   * but `true`, or a throw, is a refusal; the CALLER must then release busy, report
   * the refusal and continue the queue. (TurnDriver's predicate wrapper ends its own
   * turn NOT_ADMITTED on a refusal.)
   *
   * @param {{ admitAtFlush?: () => boolean }} [sendOptions]
   * @returns {boolean}
   */
  _admitPreparedSend(sendOptions) {
    const predicate = sendOptions?.admitAtFlush
    if (typeof predicate !== 'function') return true
    try {
      return predicate() === true
    } catch (err) {
      ;(this._log || log).warn(`Send admission check threw; refusing the send: ${err?.message || err}`)
      return false
    }
  }

  /**
   * #8301: why a DAEMON-authored turn (the CI wake) must not be handed to this
   * session right now, or `null` when it may. The provider's half of the one
   * refusal seam `SessionManager.daemonTurnRefusal` asks — before dispatch and
   * again when a queued wake is about to flush.
   *
   * This is a stricter question than "can the user type here": a typed input
   * may legitimately revive a stopped session or surface an error, but a
   * daemon wake that does so is a side effect nobody asked for. A provider
   * overrides it for the states in which `sendMessage` would do that (respawn,
   * discard the queue, report a user-visible error). The default is `null`: a
   * provider that has no such state is always willing.
   *
   * @returns {string|null} a short reason, or null
   */
  daemonTurnRefusal() {
    return null
  }

  /**
   * #5936: drop every queued outgoing message. Called by `interrupt()` so a
   * deliberate Stop cancels the owner's pending follow-ups rather than letting
   * them auto-fire after the turn the user just halted — the canonical interrupt
   * policy for the queue (cancel, not flush; see issue #5936). Emits one
   * `message_dequeued` per cleared item with `reason: 'interrupted'` so clients
   * remove each queued bubble. `emit` defaults true; destroy() passes false to
   * tear the queue down silently (no listeners care once the session is gone).
   *
   * `reason` (default `'interrupted'`) is what each `message_dequeued` carries; a
   * caller that cancels the queue for another cause (a start that failed while
   * sends were held, #9735) passes `'cancelled'`. #9824: such a clear marks each
   * follow-up's history entry `start_failed` (it never reached the provider); a Stop
   * is marked `interrupted` by the session manager from the wire reason.
   *
   * #10104: a Stop (`emit` with reason `interrupted`, what every provider's
   * `interrupt()` calls) also cancels an item `dequeueNextOutgoing` has shifted
   * whose deferred dispatch has not begun: it is announced `interrupted` at that
   * dispatch, in place of the flush, and is not sent (see `_queueStopGen`). Such
   * an item's id stays in the follow-up index until then, as it does for a flush
   * (#10063), and each `queueLength` reported here still counts it, so a client
   * that holds it as queued does not drop it before its own event arrives.
   *
   * `includeDeferred` lets a provider with a terminal exit settle shifted items
   * synchronously too, before destroy can suppress their next-tick callbacks.
   * Other callers retain their existing deferred-dispatch / Stop behavior.
   *
   * @param {{ emit?: boolean, reason?: string, includeDeferred?: boolean }} [opts]
   * @returns {number} how many messages were cleared (including shifted items
   *   only when `includeDeferred` is true).
   */
  clearOutgoingQueue({ emit = true, reason = 'interrupted', includeDeferred = false } = {}) {
    if (emit && reason === 'interrupted') this._queueStopGen++
    // Teardown also owns flushed entries still awaiting provider preparation,
    // including when there is no live queue left to clear.
    if (!emit) this._queuedFollowUpText.clear()
    const deferred = includeDeferred ? new Map(this._deferredDequeues) : null
    if (includeDeferred) {
      this._deferredDequeues.clear()
      this._dequeuesInFlight -= deferred.size
    }
    const cleared = [...(deferred?.keys() ?? []), ...this._outgoingQueue.splice(0)]
    if (cleared.length === 0) return 0
    if (!emit) {
      this._queuedClientMessageIds.length = 0
    } else {
      // #10104: drop only the cleared entries from the id index, before any event, so a listener
      // reads a consistent index; a shifted item's id leaves it with its own event.
      for (let i = cleared.length - 1; i >= 0; i--) {
        const id = cleared[i].sendOptions?.clientMessageId
        if (typeof id !== 'string' || id.length === 0) continue
        const at = this._queuedClientMessageIds.lastIndexOf(id)
        if (at !== -1) this._queuedClientMessageIds.splice(at, 1)
        if (!this._queuedClientMessageIds.includes(id)) this._queuedFollowUpText.delete(id)
      }
      // Report a DESCENDING queueLength as each item is removed (cleared.length
      // - 1, - 2, … 0) so the field keeps its documented "count remaining AFTER
      // this item left" meaning — matching dequeueNextOutgoing. The array is
      // already spliced empty, so derive the count from the index rather than
      // reading `_outgoingQueue.length` (which would report 0 for every item).
      // #10104: plus the shifted items still to be announced: a client holds them as queued
      // until their own `interrupted` event, and a count below what it holds would make it trim
      // them early. An item already announced as flushed whose window is still open (a Stop
      // from inside its own `message_dequeued` listener) is counted too: a count above the
      // client's never trims, so that is harmless.
      const shifted = reason === 'interrupted' || includeDeferred ? this._dequeuesInFlight : 0
      cleared.forEach((item, i) => {
        // A Stop already owns a shifted item's outcome, even when a terminal
        // exit settles it before its deferred callback can observe that Stop.
        const itemReason = deferred?.has(item) && deferred.get(item) !== this._queueStopGen ? 'interrupted' : reason
        const clientMessageId = typeof item.sendOptions?.clientMessageId === 'string'
          ? item.sendOptions.clientMessageId
          : undefined
        this._emitMessageDequeued({
          clientMessageId,
          ...(item.sendOptions?.attempt ? { attempt: item.sendOptions.attempt } : {}),
          queueLength: shifted + cleared.length - i - 1,
          reason: itemReason,
          ...(itemReason === 'cancelled' ? { notSentReason: 'start_failed' } : {}),
        })
      })
      ;(this._log || log).info(`Cleared ${cleared.length} queued follow-up message(s) (${reason})`)
    }
    return cleared.length
  }

  /**
   * #5943: cancel ONE queued outgoing message by its `clientMessageId`, leaving
   * the rest of the queue intact. Called by the `cancel_queued` handler so the
   * owner can drop a single send-while-busy follow-up they no longer want,
   * WITHOUT the whole-queue cancellation an `interrupt` performs. Emits
   * `message_dequeued` with `reason: 'cancelled'` (the per-item analogue of
   * `clearOutgoingQueue`'s `'interrupted'`) so every client removes just that
   * queued bubble. `queueLength` carries the count remaining AFTER removal,
   * matching the documented meaning on the other dequeue paths.
   *
   * A no-op (returns false, no event) when the id is missing, empty, or matches
   * nothing — an entry queued without a `clientMessageId` cannot be targeted
   * (only the owner's optimistic copy carries one), and a stale/duplicate cancel
   * for an already-flushed item must not emit a spurious dequeue.
   *
   * Authority is enforced upstream, NOT here: the `cancel_queued` handler
   * resolves the caller to THIS session via the standard binding gate before
   * calling in, and the queue is per-session, so reaching this method already
   * means the caller owns the session. Keep that the ownership boundary if the
   * queue is ever refactored to a cross-session structure.
   *
   * @param {string} clientMessageId
   * @returns {boolean} true if an entry was found and removed.
   */
  cancelQueuedMessage(clientMessageId) {
    if (this._destroying || typeof clientMessageId !== 'string' || clientMessageId.length === 0) {
      return false
    }
    const idx = this._outgoingQueue.findIndex(
      (item) => item.sendOptions?.clientMessageId === clientMessageId,
    )
    if (idx === -1) return false
    const [item] = this._outgoingQueue.splice(idx, 1)
    // #10108: an item shifted for dispatch is still waiting to client eyes; count it.
    const remaining = this._outgoingQueue.length + this._dequeuesInFlight
    this._emitMessageDequeued({ clientMessageId, ...(item.sendOptions?.attempt ? { attempt: item.sendOptions.attempt } : {}), queueLength: remaining, reason: 'cancelled', notSentReason: 'cancelled' })
    ;(this._log || log).info(`Cancelled queued follow-up message ${clientMessageId} (${remaining} remaining)`)
    return true
  }

  /**
   * #5160: wire the activity registry to this session's own lifecycle
   * events. The registry is a pure consumer — it only maps already-emitted
   * signals into `ActivityEntry` records, so listening here keeps it a thin
   * unifying layer rather than a parallel tracker. Listeners are attached on
   * the session itself (an EventEmitter) so every provider that routes
   * through these canonical events feeds the registry for free.
   *
   * @private
   */
  _setupActivityRegistry() {
    this.on('tool_start', (d) => this._activity.onToolStart(d))
    this.on('tool_result', (d) => this._activity.onToolResult(d))
    this.on('agent_spawned', (d) => this._activity.onAgentSpawned(d))
    this.on('agent_completed', (d) => this._activity.onAgentCompleted(d))
    this.on('agent_event', (d) => this._activity.onAgentEvent(d))
    this.on('background_work_changed', (d) => this._activity.onBackgroundWorkChanged(d))
    this.on('permission_request', (d) => this._activity.onPermissionRequest(d))
    this.on('user_question', (d) => this._activity.onUserQuestion(d))
    this.on('permission_resolved', (d) => this._activity.onPermissionResolved(d))
    this.on('permission_expired', (d) => this._activity.onPermissionExpired(d))
  }

  /**
   * #5160: clear the activity registry before any listener teardown. Every
   * provider's `destroy()` routes through `removeAllListeners()` (directly,
   * or via super.destroy() chaining — cli/jsonl/gemini/codex call it; sdk/tui
   * also clear the registry explicitly via `_destroyPendingBackgroundShells`).
   * Overriding here is the single chokepoint that guarantees a destroyed
   * session emits `ended` deltas for any still-open node (so live subscribers
   * see the tree drain) and leaves no stale entries — without having to touch
   * each subclass's bespoke destroy(). Clearing BEFORE super removes the
   * listeners means the `activity_delta` emits still reach the wired
   * forwarder. Idempotent: a second call (or a session that already cleared
   * via `_destroyPendingBackgroundShells`) sees an empty registry and no-ops.
   */
  removeAllListeners(eventName) {
    // Only the full teardown variant (no event name) clears the registry —
    // a targeted removeAllListeners('foo') must not drain the activity tree.
    // Note: `super.removeAllListeners(undefined)` is NOT equivalent to the
    // no-arg call — EventEmitter treats `undefined` as the event named
    // `undefined` and removes nothing. So branch on arity and forward each
    // shape with the right argument count.
    if (eventName === undefined) {
      if (this._destroying) this._queuedFollowUpText.clear()
      this._activity.clear()
      // #6832: clear the cached mcp_servers snapshot on full teardown too —
      // a destroyed session must not replay a stale server list to a client
      // that later subscribes to a NEW session that happens to reuse the id
      // (or to any lingering reference to this now-dead session object).
      this._lastMcpServers = null
      // #5177: stop the background-shell sweep on full teardown too. Most
      // providers (cli/jsonl/gemini/codex) destroy via removeAllListeners()
      // and never call _destroyPendingBackgroundShells, so this is the
      // chokepoint that guarantees no provider leaks the recurring timer.
      this._stopBackgroundShellSweep()
      // #7340: drop EVERY tracked subagent, foreground and backgrounded alike.
      // Before #7340 the turn-end sweep guaranteed this map was empty by the
      // time a session was torn down; agents that outlive their turn break that
      // guarantee, so the same chokepoint that stops the shell sweep clears
      // them. A destroy landing MID-TURN also has foreground agents tracked,
      // which is why this is an unconditional clear and not a filtered one --
      // the `backgroundConfirmed` predicate belongs to the turn-end sweep, where the
      // question is "did this outlive its turn", not to teardown, where there
      // is no next turn for anything to outlive. No `agent_completed` emit: the
      // session is being destroyed, its clients drop its state wholesale, and
      // the listeners come off on the next line anyway.
      this._activeAgents.clear()
      this._agentTaskIds.clear()
      this._clearSnapshotMarks()
      const removed = super.removeAllListeners()
      // A turn aborted by this teardown can still emit 'error' after the
      // listeners are gone; with none attached that throws ERR_UNHANDLED_ERROR.
      // SessionManager.destroySession adds a no-op listener, but the provider's
      // own destroy() ends here and would drop it. Re-add it for a session that
      // is being destroyed.
      if (this._destroying) super.on('error', () => {})
      return removed
    }
    return super.removeAllListeners(eventName)
  }

  /**
   * #5160: keep the activity registry's session id in sync. Subclasses that
   * learn their canonical session id late (SDK sessions, on `init`) call this
   * so emitted `activity_*` messages carry the right id.
   * @param {string} sessionId
   */
  setActivitySessionId(sessionId) {
    this._activity.setSessionId(sessionId)
  }

  /** Project durable session intent into the existing activity tree. */
  setDeclaredStatusActivity(status) {
    this._activity.onDeclaredStatus(status)
  }

  getDecisionActivityState() {
    return this._activity.getDecisionState()
  }

  restoreDeclaredStatusActivity(status, state) {
    this._activity.restoreDecisionState(status, state)
  }

  /** Full current tree for fresh subscribers and resync. */
  getActivitySnapshot() {
    return this._activity.getSnapshotMessage()
  }

  /**
   * #7340: the subagents this session is currently tracking, as the wire
   * fields of an `agent_spawned` message.
   *
   * Serves the same purpose `getActivitySnapshot()` does for the Control Room
   * tree, for the surface that has no tree: `agent_spawned` / `agent_completed`
   * are transient (`builtinTransient` in SessionManager) and are NOT replayed
   * from history, so both clients WIPE `activeAgents` at `history_replay_start`
   * and nothing put it back. That was harmless while no agent outlived its
   * turn; once one does, a 2s cellular drop or a tab switch returned the
   * session to `idle` with subagents still running -- #7340's exact symptom,
   * reached a different way.
   *
   * Re-emitting the live set AFTER the replay makes the wipe a snapshot
   * REPLACE rather than a loss: the wipe clears whatever the client held
   * (including a completion it missed while offline, which is why the wipe is
   * kept rather than carved out the way #4466 did for `activeTools`), and this
   * re-asserts what is actually running. Both clients dedupe `agent_spawned`
   * by `toolUseId`, so re-emitting to a client that never lost the entry is a
   * no-op.
   *
   * Projected to the three fields `event-normalizer` puts on the wire -- the
   * record's `background` / `backgroundConfirmed` are server-side bookkeeping
   * and must not start leaking to clients through this path.
   *
   * @returns {{ toolUseId: string, description: string, startedAt: number }[]}
   */
  getActiveAgents() {
    // Keyed by the MAP KEY, not `agent.toolUseId` -- the same invariant
    // `_completeAgents` states. A record whose field drifted from its key would
    // otherwise be re-announced under one id and completed under another, and
    // the client's dedupe and its filter would key on different ids, leaving a
    // badge entry nothing can clear.
    return Array.from(this._activeAgents, ([toolUseId, { description, startedAt }]) => ({
      toolUseId,
      description,
      startedAt,
    }))
  }

  /**
   * #7457: the AskUserQuestion prompts this session's turn is still BLOCKED on.
   *
   * Read by `ws-history.resendPendingQuestions`, which re-sends each one as a
   * LIVE `user_question` frame after every replay's `history_replay_end`. Until
   * then the only path a pending question had to a reconnecting client was the
   * history replay itself -- and `history_replay_end`'s sweep stamps every
   * replay-delivered prompt `answered: '(resolved)'`, so an ordinary reconnect
   * destroyed the answer path for a question the agent was still waiting on.
   *
   * Deliberately a READ-THROUGH to whatever store the provider already uses to
   * hold the blocked resolver -- `PermissionManager._pendingUserAnswer` for the
   * in-process providers, `_pendingUserAnswers` for claude-tui,
   * `_pendingQuestion` for cli-session. A mirrored copy would need a lifecycle
   * of its own, and a leaked mirror entry re-delivers a dead question to every
   * client that ever connects again; a read-through cannot leak, because the
   * record IS the thing blocking the turn.
   *
   * The default is EMPTY, not "unsupported": a provider with no question
   * surface has nothing pending, and `resendPendingQuestions` calls this
   * unguarded -- a feature-detect that can never fail only converts a future
   * regression into a silent no-op (docs/false-safety-guards.md).
   *
   * @returns {{ toolUseId: string, questions: object[] }[]}
   */
  getPendingQuestions() {
    return []
  }

  /**
   * #6832: last-known `mcp_servers` payload, wrapped as the wire message
   * shape (`{ type: 'mcp_servers', servers }`). Served to a fresh subscriber
   * (snapshot-on-subscribe, via `ws-history.sendSessionInfo`) so a client
   * that joins an already-warmed session sees the current list without
   * waiting on the next emission — mirroring `getActivitySnapshot()` above.
   * Returns `null` when this session has never emitted `mcp_servers` (no
   * snapshot to replay; nothing to send).
   * @returns {{type: 'mcp_servers', servers: object[]} | null}
   */
  getMcpServersSnapshot() {
    if (!this._lastMcpServers) return null
    return { type: 'mcp_servers', servers: this._lastMcpServers.servers }
  }

  /**
   * #5269 (Control Room Phase 2a): cancel a single in-flight activity node by
   * its `activityId` (an `activity_snapshot`/`activity_delta` entry id).
   *
   * Default (base) behavior: not supported. Only providers that expose a
   * per-task control surface override this — today that is the Agent-SDK path
   * (`SdkSession`, which maps an `agent` node to the SDK's `query.stopTask`).
   * Background shells and individual tool calls are NOT individually
   * cancellable (chroxy does not own the OS process; see activity-registry.js),
   * and CLI/TUI providers have no per-subagent control surface — they fall
   * through to this default. Whole-turn interruption stays on the existing
   * `interrupt()` path, unchanged.
   *
   * @param {string} _activityId
   * @returns {Promise<{ ok: boolean, reason?: string, error?: string }>}
   */
  async cancelActivity(_activityId) {
    return { ok: false, reason: 'not-supported' }
  }

  /**
   * #5376: the following are thin delegators to BackgroundShellTracker. They
   * stay on BaseSession because `background-shells.test.js` drives them as
   * session methods (and `removeAllListeners` stops the sweep via
   * `_stopBackgroundShellSweep`). The sweep / quiescence logic and the
   * test-injected tunables (`_backgroundShell*` get/set shims below) live on the
   * tracker — see background-shell-tracker.js for the #5177/#5247/#5265 rationale.
   * @private
   */
  _emitBackgroundWorkChanged() {
    return this._backgroundShellTracker._emitBackgroundWorkChanged()
  }

  /** @private #5376: delegates to BackgroundShellTracker. */
  _ensureBackgroundShellSweep() {
    return this._backgroundShellTracker._ensureBackgroundShellSweep()
  }

  /** @private #5376: delegates to BackgroundShellTracker. */
  _stopBackgroundShellSweep() {
    return this._backgroundShellTracker._stopBackgroundShellSweep()
  }

  /** @private #5376: delegates to BackgroundShellTracker. */
  _sweepQuiescedBackgroundShells() {
    return this._backgroundShellTracker._sweepQuiescedBackgroundShells()
  }

  /** @private #5376: delegates to BackgroundShellTracker. */
  _isBackgroundShellHardQuiesced(entry) {
    return this._backgroundShellTracker._isBackgroundShellHardQuiesced(entry)
  }

  /** @private #5376: delegates to BackgroundShellTracker. */
  _isBackgroundShellQuiesced(entry) {
    return this._backgroundShellTracker._isBackgroundShellQuiesced(entry)
  }

  /**
   * #7611: forget every pending background shell WITHOUT tearing the session
   * down — for a provider that has just killed the process tree the shells
   * lived in and is about to start a fresh one. Unlike
   * `_destroyPendingBackgroundShells` it leaves the activity registry and the
   * intra-turn command map alone (the session carries on, and those belong to
   * the turn machinery), and it emits `background_work_changed` so the banner
   * drops the dead shells. delegates to BackgroundShellTracker.clearAll().
   *
   * @returns {number} how many pending shells were forgotten
   * @private
   */
  _clearPendingBackgroundShells() {
    return this._backgroundShellTracker.clearAll()
  }

  /**
   * #4307: clear the pending map on session destroy. Pulled into a
   * helper so subclasses can call it from their own `destroy()` after
   * the existing teardown — keeping the map alive past destroy would
   * leak memory and confuse late session-list snapshots.
   *
   * @private
   */
  _destroyPendingBackgroundShells() {
    // #5376: the tracker stops its sweep and clears the pending map (#5177 — so
    // no tick fires against a half-torn-down session). The session-level
    // companions are torn down here:
    this._backgroundShellTracker.destroy()
    this._clearSnapshotMarks()
    this._pendingBackgroundCommands.clear()
    // #5160: tear down the activity registry alongside the other transient
    // per-session work maps. Ends every remaining node (the session is gone,
    // so nothing is still in flight) and empties the registry — no leak, and
    // a late session-list snapshot can't surface a destroyed session's tree.
    this._activity.clear()
  }

  // ───────────────────────────────────────────────────────────────────────
  // #5376: compat accessors. The skills + background-shell state moved into
  // SkillsManager / BackgroundShellTracker, but existing consumers (the prompt
  // builders, settings-handlers, the #5367 opt sentinel) and the unchanged
  // background-shells.test.js / base-session.test.js suites read (and a couple
  // write) these as session fields. Each reads through to the collaborator's
  // identically-named field so there is a single source of truth — the
  // collaborator. Setters exist only where a test assigns: `_skillsText`
  // (base-session.test.js prompt-builder cases) and `_providerSkillAllowlist`
  // (settings-handlers.test.js allowlist override). Mutating-collection reads
  // (`_pendingBackgroundShells`, `_activeManualSkills`) return the live
  // reference, so `.set`/`.add`/`.delete` operate on the collaborator's state.
  // ───────────────────────────────────────────────────────────────────────

  // Background-shell tracker
  get _pendingBackgroundShells() { return this._backgroundShellTracker._pendingBackgroundShells }
  get _backgroundShellSweepTimer() { return this._backgroundShellTracker._backgroundShellSweepTimer }
  set _backgroundShellSweepTimer(v) { this._backgroundShellTracker._backgroundShellSweepTimer = v }
  get _backgroundShellSweepMs() { return this._backgroundShellTracker._backgroundShellSweepMs }
  set _backgroundShellSweepMs(v) { this._backgroundShellTracker._backgroundShellSweepMs = v }
  get _backgroundShellQuiesceMs() { return this._backgroundShellTracker._backgroundShellQuiesceMs }
  set _backgroundShellQuiesceMs(v) { this._backgroundShellTracker._backgroundShellQuiesceMs = v }
  get _backgroundShellQuiesceCheck() { return this._backgroundShellTracker._backgroundShellQuiesceCheck }
  set _backgroundShellQuiesceCheck(v) { this._backgroundShellTracker._backgroundShellQuiesceCheck = v }
  get _backgroundShellHardQuiesceMs() { return this._backgroundShellTracker._backgroundShellHardQuiesceMs }
  set _backgroundShellHardQuiesceMs(v) { this._backgroundShellTracker._backgroundShellHardQuiesceMs = v }
  get _backgroundShellHardQuiesceCheck() { return this._backgroundShellTracker._backgroundShellHardQuiesceCheck }
  set _backgroundShellHardQuiesceCheck(v) { this._backgroundShellTracker._backgroundShellHardQuiesceCheck = v }

  // Skills manager
  get _skills() { return this._skillsManager._skills }
  get _skillsByMode() { return this._skillsManager._skillsByMode }
  get _skillsText() { return this._skillsManager._skillsText }
  set _skillsText(v) { this._skillsManager._skillsText = v }
  get _prependSkillsText() { return this._skillsManager._prependSkillsText }
  get _activeManualSkills() { return this._skillsManager._activeManualSkills }
  get _manualSkillNames() { return this._skillsManager._manualSkillNames }
  get _skillsDir() { return this._skillsManager._skillsDir }
  get _repoSkillsDir() { return this._skillsManager._repoSkillsDir }
  get _trustStore() { return this._skillsManager._trustStore }
  get _skillsParseCache() { return this._skillsManager._skillsParseCache }
  get _maxSkillBytes() { return this._skillsManager._maxSkillBytes }
  get _maxTotalSkillBytes() { return this._skillsManager._maxTotalSkillBytes }
  get _providerSkillAllowlist() { return this._skillsManager._providerSkillAllowlist }
  set _providerSkillAllowlist(v) { this._skillsManager._providerSkillAllowlist = v }

  /** Current thinking level. Override in subclasses that support it. */
  get thinkingLevel() { return undefined }

  get isReady() {
    return this._processReady && !this._isBusy
  }

  /**
   * #5375: arm the user-initiated-stop flag. Called by each provider's
   * interrupt() so the subsequent process close/error is treated as a clean
   * stop rather than a crash.
   */
  markIntentionalStop() {
    this._intentionalStop = true
    // #8461: a new Stop request is acknowledged on its own.
    this._stoppedSinceStopRequest = false
    this._stopAckedByResult = false
  }

  /**
   * #8374/#8430: the USER pressed Stop. Record it on the session's permission
   * manager for the rest of the turn, so the abort that follows resolves the
   * prompts open now -- and any raised before the abort lands -- as `stopped`
   * rather than `aborted`. Called by the `interrupt` message handler only -- never
   * from a provider's `interrupt()`, which the scheduler and teardown also call --
   * because a turn failed by a stalled stream or a dead provider process aborts
   * the same controller and is not a Stop. A Stop pressed with no turn running and no
   * prompt open records nothing (there is nothing for it to cancel), and a session with no
   * in-process permission manager has nothing to record on.
   * Cleared by `_clearMessageState`, which every turn end reaches.
   */
  markUserStopInFlight() {
    // A turn is running, or a prompt is still open (a stalled turn's query can
    // outlive its busy flag and raise one): either way there is something for
    // this Stop to cancel. Otherwise there is nothing to label.
    if (!this._isBusy && !this._permissions?.hasPendingPrompt?.()) return
    this._permissions?.markUserStopInFlight?.()
  }

  /**
   * #9241: a Stop came in through the `interrupt` message (the dashboard, the app, or
   * an agent-control client: the marker's wording is neutral, so who pressed it does
   * not matter). Separate from `markUserStopInFlight` (permission labelling) and
   * `_noteTurnStopRequested` (anyone's `interrupt()`, including the scheduler's and
   * orchestration's, which must never leave a marker). Called by the `interrupt`
   * message handler only. A no-op when idle, so a Stop between turns cannot leak into
   * the next one; idempotent for a double Stop. A prompt still open counts as output
   * too (hook-routed ones are also latched when they are registered).
   */
  markStopRequested() {
    if (!this._isBusy) return
    this._stopMarkerArmed = true
    if (this.getPendingPermissionCount() > 0) this._turnOutputSeen = true
  }

  /**
   * #10061 / #10076: did the user's Stop end this turn? The provider confirms the
   * interrupt is why it ended (`stopRequested` on its event) AND the user asked for
   * it (`_stopMarkerArmed`, set only by `markStopRequested()` from the `interrupt`
   * message and reset by a new turn): a scheduler / orchestration interrupt or a
   * connection error is neither. Shared by the `result` and `stopped` paths.
   */
  _stopEndedByUser(payload) {
    return !!payload && typeof payload === 'object' && payload.stopRequested === true && this._stopMarkerArmed
  }

  /**
   * #9241: a provider's own evidence that the model began answering, for output that
   * does not reach `emit` as a classified event (claude-tui's structured events lag
   * its screen, see ClaudeTuiSession's hook drain).
   */
  _noteTurnOutput() {
    this._turnOutputSeen = true
  }

  /**
   * #9241: should the terminal event now being emitted for this turn carry the
   * stop-before-reply marker? True once per turn, only for a Stop that came in
   * through `interrupt` before any output, never while the session is being torn
   * down. The CALLER also needs the provider's explicit word that the turn ended
   * BECAUSE of the requested stop (`stopRequested` on its stop-path event, or its own
   * `turnOutcome: 'stopped'`): a stall watchdog, a timeout or an error after the Stop
   * ends the turn too, and is not a Stop.
   */
  _shouldMintStopBeforeReply() {
    return this._stopMarkerArmed && !this._turnOutputSeen && !this._stopMarkerMinted && !this._destroying
  }

  /**
   * #7376: record that a Stop was requested during the turn that is running
   * now. A no-op when idle, so a Stop pressed between turns cannot leak into the
   * next one. Called by the providers whose `interrupt()` can be acknowledged by
   * a NORMAL `result` (claude-cli, claude-sdk) rather than only by a child exit
   * or a thrown abort; the flag is turn-scoped and reset by `_clearMessageState`.
   */
  _noteTurnStopRequested() {
    if (this._isBusy) this._stopRequestedThisTurn = true
  }

  /**
   * #5375: capture-and-clear the user-initiated-stop flag in one step. The
   * provider's close/error handler calls this at the top to decide the
   * stopped-vs-error branch, disarming the flag so the next natural exit is
   * not misread. Returns whether the flag was armed.
   */
  _consumeIntentionalStop() {
    const was = this._intentionalStop
    this._intentionalStop = false
    return was
  }

  /**
   * #5375: plain disarm, for destroy()/finally safety-nets where we only need
   * to clear the flag without reading it. Kept separate from
   * _consumeIntentionalStop so SDK's catch-then-finally clear (the
   * interrupt-races-result race, #4881) stays a two-step sequence.
   */
  _clearIntentionalStop() {
    this._intentionalStop = false
  }

  /**
   * Change the model. Centralizes the busy/no-op guard + resolve; subclasses
   * that need a provider-specific reaction (CliSession respawn, SdkSession log)
   * override the `_onModelChanged` hook instead of the whole setter (#5374).
   * Returns true if the model actually changed.
   */
  setModel(model) {
    if (this._isBusy) {
      return false
    }
    const newModel = model ? resolveModelId(model) : null
    if (newModel === this.model) {
      return false
    }
    this.model = newModel
    this._onModelChanged(this.model)
    return true
  }

  /**
   * #5374: protected hook fired by setModel() AFTER the busy/no-op guard +
   * alias resolution (resolveModelId) and the field update, only when the model
   * actually changed. Default no-op; subclasses override with their
   * provider-specific action (and their own logging).
   */
  _onModelChanged(_model) {}

  /**
   * Change the permission mode. Centralizes validation + the busy/no-op guard;
   * subclasses override the `_onPermissionModeChanged` hook for their
   * provider-specific action (CliSession respawn, SdkSession drain, TUI sidecar
   * write) instead of the whole setter (#5374).
   * Returns true if the mode actually changed.
   */
  setPermissionMode(mode) {
    if (!ALLOWED_PERMISSION_MODE_IDS.has(mode)) {
      return false
    }
    if (!getProviderPermissionModeSupport(this.constructor, mode).supported) {
      return false
    }
    // 'auto' is the panic-button: a user mid-turn (i.e. _isBusy=true)
    // staring at a permission prompt should be able to flip to bypass and
    // have it actually take effect. The non-auto modes still defer until
    // the turn completes — flipping to 'plan' or 'acceptEdits' mid-turn
    // would change semantics partway through and is intentionally rejected.
    if (this._isBusy && mode !== 'auto') {
      return false
    }
    if (mode === this.permissionMode) {
      return false
    }
    const previousMode = this.permissionMode
    this.permissionMode = mode
    if (this._onPermissionModeChanged(mode) === false) {
      this.permissionMode = previousMode
      return false
    }
    return true
  }

  /**
   * #5374: protected hook fired by setPermissionMode() AFTER validation + the
   * field is tentatively set. Return false if a synchronous provider update
   * failed so the setter can restore the previous mode. Default no-op;
   * subclasses override with their provider-specific action (and their own
   * logging). JsonlSubprocessSession deliberately overrides the whole setter
   * to a no-op (it suppresses the field update too), so it does not use this.
   */
  _onPermissionModeChanged(_mode) {}

  /**
   * Toggle the per-session promptEvaluator flag (#3185). Returns `true`
   * when the value changes (so callers can decide whether to broadcast a
   * `prompt_evaluator_changed` event and persist state) and `false` when
   * the input is invalid OR the value is unchanged. Strict-boolean only —
   * a non-boolean input is rejected without mutating state, defending
   * against malformed WS payloads.
   *
   * Unlike `setPermissionMode`, this is safe to flip while the session is
   * busy: the flag is only read at the start of the next prompt, so a
   * mid-turn change has no in-flight side effects.
   *
   * @param {boolean} value
   * @returns {boolean}
   */
  setPromptEvaluator(value) {
    if (typeof value !== 'boolean') {
      return false
    }
    if (value === this.promptEvaluator) {
      return false
    }
    this.promptEvaluator = value
    return true
  }

  /**
   * Toggle the per-session Chroxy context hint (#3805). Mirrors the
   * `setPromptEvaluator` contract: strict-boolean validation, idempotent
   * (returns `false` on a no-op set), and safe to flip mid-turn because
   * the flag is only consulted at the start of the next prompt assembly
   * via `_buildSystemPrompt()`.
   *
   * Default is OFF — when enabled, the Chroxy context paragraph is
   * prepended to the system prompt so the model can adjust output for
   * the mobile-screen client (narrower code blocks, no wide ASCII
   * diagrams). Off by default because some users explicitly want the
   * full desktop response style.
   *
   * @param {boolean} value
   * @returns {boolean}
   */
  setChroxyContextHint(value) {
    if (typeof value !== 'boolean') {
      return false
    }
    if (value === this.chroxyContextHint) {
      return false
    }
    this.chroxyContextHint = value
    return true
  }

  /**
   * Set the per-session preamble (#4660). Accepts a string (trimmed and
   * capped to SESSION_PREAMBLE_MAX_LENGTH) or empty string (clears).
   * Returns `true` when the stored value changes, `false` for either
   * invalid input (non-string) or an idempotent no-op — same contract as
   * `setChroxyContextHint`.
   *
   * Safe to call mid-turn: the preamble is only consulted at the start
   * of the next prompt assembly via `_buildSystemPrompt()`.
   *
   * @param {string} value
   * @returns {boolean}
   */
  setSessionPreamble(value) {
    if (typeof value !== 'string') {
      return false
    }
    const next = _coerceSessionPreambleOpt(value)
    if (next === this.sessionPreamble) {
      return false
    }
    this.sessionPreamble = next
    return true
  }

  /**
   * Set the per-session promptEvaluatorSkipPattern (#3639). Accepts a
   * regex source string (validated by attempting to compile it), null,
   * or empty string (both clear the override). Returns `true` when the
   * stored value changes and `false` for either invalid input or a
   * redundant set — same idempotent contract as `setPromptEvaluator`.
   *
   * The compiled regex itself isn't stored: `shouldSkipEvaluatorAsync` owns
   * the compile cache (LRU keyed by source string) so a stale per-session
   * pattern won't pin a closure here. The validation done here is
   * defence-in-depth — `shouldSkipEvaluatorAsync` also try/catches its own
   * compile, so a session that somehow ends up with a bad source still
   * fails-open to default-only skip rules.
   *
   * Safe to call mid-turn: the pattern is read at the start of the next
   * `user_input` handler invocation only.
   *
   * @param {string|null} value
   * @returns {boolean}
   */
  setPromptEvaluatorSkipPattern(value) {
    let next
    if (value === null || value === '') {
      next = null
    } else if (typeof value === 'string') {
      try {
        // eslint-disable-next-line no-new -- constructed only to validate the pattern: the constructor throws on a malformed one
        new RegExp(value, 'i')
      } catch {
        return false
      }
      next = value
    } else {
      return false
    }
    if (next === this.promptEvaluatorSkipPattern) {
      return false
    }
    this.promptEvaluatorSkipPattern = next
    return true
  }

  /**
   * Parse a JSONL line from a subprocess stdout.
   * Returns the parsed object or null if the line is empty or invalid JSON.
   * @param {string} line
   * @returns {object|null}
   */
  _parseJsonLine(line) {
    if (!line || !line.trim()) return null
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  }

  /**
   * Shared skills system MVP (#2957).
   *
   * Returns the list of active skills discovered at construction. Providers
   * that want a summary for `list_skills` can use this; providers that want
   * the injection-ready text should use `_buildSystemPrompt()`.
   *
   * @returns {Array<{ name: string, body: string, description: string }>}
   */
  _getSkills() {
    return Array.isArray(this._skills) ? this._skills : []
  }

  /**
   * Return the set of currently-active manual-skill names (#3209).
   * The dashboard reads this to know which checkboxes to render
   * checked. Callers MUST treat the return as read-only — mutate via
   * `activateSkill()` / `deactivateSkill()` so the loader rebuild
   * fires.
   *
   * @returns {string[]}
   */
  getActiveManualSkills() {
    return Array.from(this._activeManualSkills)
  }

  /**
   * Return the raw active-manual-skills Set (#3252).
   *
   * Same data as `getActiveManualSkills()` but as the underlying Set
   * so callers can do cheap `.has(name)` membership checks without
   * rebuilding from the array form. The returned Set is the same
   * instance held by this session — callers MUST treat it as
   * read-only and mutate via `activateSkill()` / `deactivateSkill()`
   * so the loader rebuild fires.
   *
   * @returns {Set<string>}
   */
  getActiveManualSkillsRaw() {
    return this._activeManualSkills
  }

  /**
   * Return the wired SkillsTrustStore, or null when trust is disabled
   * (#3252).
   *
   * Trust is opt-in: the operator sets `trustMismatchMode` to 'warn'
   * or 'block' to record per-skill content hashes and surface
   * mismatch warnings. Without that opt-in, the field is null and
   * the dashboard renders the panel without hash / last-verified
   * columns rather than showing fake data.
   *
   * @returns {import('./skills-trust.js').SkillsTrustStore | null}
   */
  getTrustStore() {
    return this._trustStore
  }

  /**
   * Return the formatted skills text for injection into the provider's
   * system prompt (Claude SDK `systemPrompt.append`, CLI
   * `--append-system-prompt`). Returns an empty string when no skills are
   * active.
   *
   * Per-skill injection mode (#3200): this returns ONLY skills whose
   * resolved `injectionMode` is `append` / `system`. Skills that asked
   * for `prepend` are returned by `_buildPrependPrompt()` instead. On
   * Claude (which has both channels available), the system-prompt path
   * is the existing v1 default; on Codex / Gemini there is no system
   * prompt so this returns '' for any skill that explicitly asked for
   * `injection: append` — those callers should fall back through
   * `_buildPrependPrompt()`.
   *
   * @returns {string}
   */
  _buildSystemPrompt() {
    const skillsText = typeof this._skillsText === 'string' ? this._skillsText : ''
    // Order (#7835 + #4660 + #3805): verified required project policy → user
    // preamble → chroxy hint → skills text. Required policy has its own budget
    // and cannot be displaced by optional/prunable context. The user-authored
    // preamble still precedes the canned hint and runtime-skills bucket.
    //
    // When BOTH the preamble is empty AND the chroxy hint is OFF, the
    // return value is byte-identical to pre-#3805 (skillsText only) so
    // existing users see no observable behaviour change. Each layer is
    // joined by `\n\n` so the model sees clean paragraph breaks.
    const parts = []
    if (this.projectInstructions) parts.push(this.projectInstructions)
    if (this.sessionPreamble) parts.push(this.sessionPreamble)
    if (this.chroxyContextHint) parts.push(CHROXY_CONTEXT_HINT_TEXT)
    // #9808: a daemon-authored statement of fact about this provider, after the
    // optional context and before the prunable runtime-skills bucket. Strict
    // `=== true` on the CLASS, like `daemonTurnInput`: every other provider's
    // prompt stays byte-identical.
    if (this.constructor?.backgroundWorkEndsWithTurn === true) parts.push(BACKGROUND_WORK_ENDS_WITH_TURN_TEXT)
    if (skillsText) parts.push(skillsText)
    return parts.length === 0 ? '' : parts.join('\n\n')
  }

  /**
   * #9808: true for a provider that stops background subagents and background
   * shells when a turn ends and does nothing afterwards (claude-sdk: one
   * `query()` per turn). Read with strict `=== true` on the class. claude-cli
   * and claude-tui keep a long-lived process, so background work survives their
   * turns and they leave this false.
   */
  static get backgroundWorkEndsWithTurn() {
    return false
  }

  _installProjectInstructionProjection(projection) {
    if (!projection) {
      this.projectInstructions = ''
      this._projectInstructionProjection = {
        status: 'unknown', enforcement: 'instructional', compilerVersion: '1', budgetBytes: 0, totalBytes: 0,
        sources: [], rules: [], includedRequiredRuleIds: [],
      }
      return
    }
    const bytes = Buffer.byteLength(projection.text, 'utf8')
    if (bytes !== projection.totalBytes || bytes > projection.budgetBytes
      || projection.budgetBytes > PROJECT_INSTRUCTION_BUDGET_BYTES) {
      throw new Error('Invalid project-instruction projection byte metadata')
    }
    this.projectInstructions = projection.text
    this._projectInstructionProjection = {
      status: 'delivered', enforcement: 'instructional', compilerVersion: projection.compilerVersion,
      budgetBytes: projection.budgetBytes, totalBytes: projection.totalBytes,
      sources: projection.sources, rules: projection.rules,
      includedRequiredRuleIds: projection.includedRequiredRuleIds,
    }
  }

  /**
   * Return the formatted skills text for prepending to the first user
   * message (Codex, Gemini default; any provider when a skill declares
   * `injection: prepend`). Returns an empty string when no skills are
   * active for this channel.
   *
   * Subprocess providers that have no system-prompt channel should
   * concatenate `_buildSystemPrompt()` + `_buildPrependPrompt()` so a
   * Claude-targeted skill that nonetheless ended up loaded for a Codex
   * session still injects (rare — `providers:` filtering normally
   * prevents this — but defensive against typos in frontmatter).
   *
   * @returns {string}
   */
  _buildPrependPrompt() {
    return typeof this._prependSkillsText === 'string' ? this._prependSkillsText : ''
  }

  /**
   * Return a single skills payload that concatenates BOTH the prepend bucket
   * and the append/system bucket with the `# User skills` header rendered
   * exactly once at the top (#3228). Used by subprocess providers (Codex,
   * Gemini) that have no system-prompt channel and must inline every loaded
   * skill into the first user message.
   *
   * Why this exists: `_buildSystemPrompt()` and `_buildPrependPrompt()` each
   * carry their own `# User skills` header so they're complete payloads when
   * routed to their natural channel. Concatenating their string outputs
   * directly produced two headers in the final user-message prefix — caught
   * in PR #3224 review. Building from the two skill lists with a single
   * call to `formatSkillsForPrompt({ includeHeader: false })` per bucket
   * sidesteps that.
   *
   * Returns an empty string when both buckets are empty so the caller can
   * branch on truthiness without null-checking.
   *
   * @returns {string}
   */
  _buildCombinedSkillsPrefix() {
    const prependList = this._skillsByMode && Array.isArray(this._skillsByMode.prepend)
      ? this._skillsByMode.prepend
      : []
    const appendList = this._skillsByMode && Array.isArray(this._skillsByMode.append)
      ? this._skillsByMode.append
      : []

    if (prependList.length === 0 && appendList.length === 0) return ''

    const parts = []
    const prependText = formatSkillsForPrompt(prependList, { includeHeader: false })
    if (prependText) parts.push(prependText)
    const appendText = formatSkillsForPrompt(appendList, { includeHeader: false })
    if (appendText) parts.push(appendText)
    if (parts.length === 0) return ''

    return `${SKILLS_PROMPT_HEADER}${parts.join('\n\n---\n\n')}`
  }

  /**
   * #4628: track that a tool_start event was emitted. Pair with
   * `_trackToolResult(toolUseId)` once the matching tool_result fires.
   * Idempotent on duplicate ids (overwrites tool/startedAt). Safe to
   * call before/after the actual emit — the tracking is decoupled.
   */
  _trackToolStart(toolUseId, tool) {
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) return
    this._inFlightToolStarts.set(toolUseId, {
      tool: typeof tool === 'string' && tool.length > 0 ? tool : 'unknown',
      startedAt: Date.now(),
    })
  }

  /**
   * #4628: mark a tool_start resolved (matching tool_result fired).
   * Idempotent — calling for an unknown id is a no-op.
   */
  _trackToolResult(toolUseId) {
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) return
    this._inFlightToolStarts.delete(toolUseId)
  }

  /**
   * #7346: attach the finalized tool input onto the in-flight tracking
   * entry created by `_trackToolStart`, so `_getTrackedToolInput` can
   * hand it back to `tool-result.js`'s `emitToolResults` when the
   * matching `tool_result` fires. No-op when the toolUseId isn't
   * tracked (already resolved/swept, or `_trackToolStart` was never
   * called for this provider — e.g. BYOK).
   *
   * #8135/#8136 (review on #7346): this is the ONE choke point both
   * providers' finalized-input capture flows through
   * (`cli-session.js`'s `_captureFinalizedToolInput`,
   * `sdk-session.js`'s `_handleToolUseBlock`), so it runs every input
   * through `sanitizeToolInput` (`redaction.js`, the same #6029 floor
   * `permission-manager.js`/`ws-permissions.js` already apply on the
   * permission-request path) BEFORE storing it — never the raw value.
   * That one call does double duty: it redacts secret-shaped values
   * (key-name AND value-shape passes, recursively) and caps the
   * serialized size to `MAX_INPUT_CHARS` (10KB, the existing broadcast
   * cap — falling back to a `{ _truncated, summary }` shape when the
   * whole object is oversized), so a 100KB+ `Write`/`Edit` input can
   * never reach `_getTrackedToolInput`, `tool_result`, or the persisted
   * `tool_start` history entry ungated. Every reader of this map
   * therefore gets an already-safe value for free — there is no second
   * place that needs to sanitize or cap.
   *
   * Returns the sanitized value (not just `undefined`) so a caller that
   * wants to deliver it somewhere else too (e.g. a single-shot
   * `tool_input_delta` for the in-flight view) doesn't need a redundant
   * `_getTrackedToolInput` round-trip.
   *
   * @param {string} toolUseId
   * @param {unknown} input - the finalized (fully parsed) tool input
   * @returns {unknown} the sanitized value that was stored (or `input`
   *   unchanged if `toolUseId` wasn't tracked — still sanitized, just
   *   not stored anywhere)
   */
  _recordToolInput(toolUseId, input) {
    const sanitized = sanitizeToolInput(input)
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) return sanitized
    const entry = this._inFlightToolStarts.get(toolUseId)
    if (entry) {
      entry.input = sanitized
      // #8371: tell the owner of the history ring buffer right now, not at
      // result time. The `tool_start` entry was recorded with `input: null`
      // and a replay (session switch, dashboard reload) during a still-running
      // tool would otherwise show no INPUT until the result lands. Only for a
      // TRACKED id (BYOK never tracks, so its streamed partials never reach
      // here) and only the sanitised value -- never the raw input.
      if (sanitized !== null && sanitized !== undefined) {
        this.emit('tool_input_recorded', { toolUseId, input: sanitized })
      }
    }
    return sanitized
  }

  /**
   * #7346: read back the finalized tool input recorded via
   * `_recordToolInput`, if any. Returns `undefined` when nothing was
   * recorded — either the toolUseId isn't tracked at all (BYOK never
   * calls `_trackToolStart`, so this is always `undefined` there and
   * `tool_result` stays exactly as it was) or `_recordToolInput` was
   * never called for it (parse failure / overflow discard on the CLI
   * path). Already sanitized/capped — see `_recordToolInput`.
   *
   * @param {string} toolUseId
   * @returns {unknown}
   */
  _getTrackedToolInput(toolUseId) {
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) return undefined
    return this._inFlightToolStarts.get(toolUseId)?.input
  }

  /**
   * #4628: sweep any tool_starts that never got their matching
   * tool_result and emit synthetic tool_result events for each.
   * Companion to SessionMessageHistory.sweepUnresolvedToolStarts (#4619)
   * — that one runs at restore-time on persisted history; this one runs
   * at turn-end on live in-memory tracking so the orphan never gets
   * persisted in the first place.
   *
   * The synthetic tool_result carries the same shape as a real one (the
   * dashboard's `handleToolResult.applyToActiveTools` only matches on
   * `toolUseId`). Extra fields (`synthetic`, `interrupted`, `reason`)
   * are diagnostic hints — the wire schema strips them on parse but
   * they stay grep-able on disk in the persisted history.
   *
   * #7376: when `reason` is a turn-TERMINATION reason (a permission-mode
   * switch, Stop, a crash, a watchdog — see `TURN_TERMINATION_REASONS`), the
   * tool did not fail, its turn was ended underneath it. The result then also
   * carries `terminatedReason` (the one diagnostic-adjacent field that IS on
   * the wire, `ServerToolResultSchema.terminatedReason`) and says so in its
   * text, so a client can render "cut off by the turn ending; check whether it took effect" instead of
   * the failure styling. Every other sweep reason (the natural turn end that
   * simply never saw a result) says only that the tool did not finish
   * (#8252) and carries no `terminatedReason`: those really are
   * indistinguishable from a failure.
   *
   * @param {string} reason — short identifier for the sweep cause
   * @returns {number} count of sweeps emitted
   */
  _sweepUnresolvedToolStarts(reason = 'stream_completed_without_result', exempt = null, { completion } = {}) {
    if (this._inFlightToolStarts.size === 0) return 0
    // #7376: a Stop the provider acknowledged with a NORMAL result reaches here
    // with a generic reason, because the path that ended the turn did not know a
    // Stop had been requested. The turn-scoped flag does, and the tools still
    // unresolved were cut off by it.
    //
    // ONLY on a normal completion -- the caller says so with
    // `completion: 'normal'`, and nothing else is inferred. A failure cleanup
    // (a query that threw, a child that died, a destroy) has already observed
    // its own outcome, and a Stop that lands while it is still awaiting
    // something (the SDK's container classification) must not relabel that
    // outcome as the user's doing. An explicit termination reason is never
    // overridden either.
    if (completion === 'normal' && this._stopRequestedThisTurn && !isTurnTerminationReason(reason)) {
      reason = 'user_stop'
    }
    let count = 0
    for (const [toolUseId] of [...this._inFlightToolStarts]) {
      // #7340: a confirmed-backgrounded subagent that has not reported back is
      // NOT an orphan -- it is running. Synthesising an `isError` result for it
      // would report a failure that did not happen and terminate its activity
      // node. Its `tool_start` stays in flight, to be swept by whichever turn
      // end or death path finally does complete it.
      if (exempt && exempt.has(toolUseId)) continue
      count++
      this._inFlightToolStarts.delete(toolUseId)
      const terminated = isTurnTerminationReason(reason)
      this.emit('tool_result', {
        toolUseId,
        // #8252: plain words only. The sweep reason is a slug and the fact that
        // the daemon fabricated this result is bookkeeping, so neither is in the
        // text a person reads. They stay on the in-process event as `reason` and
        // `synthetic` for listeners on the session; the wire
        // (`event-normalizer.js`) and the persisted history
        // (`session-message-history.js`) carry only `isError` and
        // `terminatedReason`, so a non-terminated sweep's slug does not leave the
        // process. The tool's name is already on the row.
        result: terminated
          ? describeTurnTermination(reason).summary
          : UNFINISHED_TOOL_RESULT_TEXT,
        truncated: false,
        synthetic: true,
        interrupted: true,
        isError: true,
        reason,
        ...(terminated ? { terminatedReason: reason } : {}),
      })
    }
    return count
  }

  /**
   * #9821 / #9848: stream one chunk of reasoning text on a turn whose thoughts
   * arrive as live chunks (ACP, Gemini stream-json). `turn` is the provider's
   * per-turn state; this reads and writes `turn.messageId`, `turn.thinkingMessageId`
   * and `turn.thinkingBlocks`. The first chunk of a block opens it with
   * `stream_start`; the turn's first block is `<messageId>-thinking`, each later
   * block `<messageId>-thinking-<n>`, so a block that resumes after a tool or reply
   * never reuses an id that history already recorded.
   *
   * @param {{ messageId: string, thinkingMessageId?: string|null, thinkingBlocks?: number }} turn
   * @param {string} text
   */
  _streamThinkingDelta(turn, text) {
    if (!turn || typeof text !== 'string' || !text) return
    if (!turn.thinkingMessageId) {
      turn.thinkingMessageId = turn.thinkingBlocks
        ? `${turn.messageId}-thinking-${turn.thinkingBlocks}`
        : `${turn.messageId}-thinking`
      this.emit('stream_start', { messageId: turn.thinkingMessageId, thinking: true })
    }
    this.emit('stream_delta', { messageId: turn.thinkingMessageId, delta: text, thinking: true })
  }

  /**
   * #9821 / #9848: end the turn's open reasoning block, if any (no-op otherwise,
   * so it is safe at every boundary and never ends a block twice). History records
   * a stream when it ends, so a provider calls this before the first tool row and
   * before reply text, and again at result / close: a rebuild then lists the
   * Thought row where the live client showed it. Known limit: a thought that
   * resumes after the reply has started is listed before the reply after a
   * rebuild, because the reply is one entry recorded when its stream ends, last.
   *
   * @param {{ thinkingMessageId?: string|null, thinkingBlocks?: number }} turn
   */
  _endThinkingBlock(turn) {
    if (!turn?.thinkingMessageId) return
    this.emit('stream_end', { messageId: turn.thinkingMessageId, thinking: true })
    turn.thinkingMessageId = null
    turn.thinkingBlocks = (turn.thinkingBlocks || 0) + 1
  }

  /**
   * #4628: emit `result` after sweeping any in-flight tool_starts. Provider
   * sessions should route through this WHEN they need the orphan sweep, so
   * orphan tool_starts get paired with a synthetic tool_result BEFORE the
   * result fires (and BEFORE state is persisted, since session-message-history
   * listens for both events). Some providers deliberately emit `this.emit(
   * 'result', ...)` directly (they don't want the sweep); the queueLength stamp
   * is applied to those too via the emit() override below.
   *
   * @param {object} payload — the result event payload ({cost, duration, usage, sessionId})
   * @param {string} [sweepReason] — optional override for the sweep reason
   * @param {{ completion?: 'normal' }} [opts] — #7376: `completion: 'normal'`
   *   says the turn ended with the provider's own `result`; see
   *   `_sweepUnresolvedToolStarts` for what that permits.
   */
  _emitResult(payload, sweepReason = 'stream_completed_without_result', opts = {}) {
    this._sweepUnresolvedToolStarts(sweepReason, null, opts)
    // queueLength is stamped centrally in the emit() override below (#6627/#6706).
    this.emit('result', payload)
  }

  /**
   * #6627 / #6706: single choke point for the turn-boundary queue-length stamp.
   *
   * Every `result` event carries the session's authoritative outgoing-queue
   * length so clients reconcile a stale "Queued" bubble on a turn boundary — a
   * dropped/late `message_dequeued` no longer leaves a stale badge until the
   * next queue event. The count is pre-flush (the imminent dequeue emits its own
   * event); `reconcileQueueLength` only trims confirmed orphans, never a live
   * entry, so it is safe to stamp on every result.
   *
   * Stamping here (rather than at each call site) is deliberate: `_emitResult`
   * is NOT the only emitter — several providers emit `result` directly (CLI /
   * exec-codex / gemini / byok / stall fallbacks) because they don't want the
   * orphan sweep, and the #6705 review missed 3 of the 8 sites. Centralizing on
   * the one method every `result` passes through makes the self-heal uniform
   * and un-forgettable for future emit sites too.
   *
   * Idempotent: a payload that already carries `queueLength` (none today, but a
   * caller could pre-stamp) is left untouched. `_outgoingQueue` is a BaseSession
   * field initialized before any subclass method can run; the `?` guard is
   * belt-and-braces and yields 0 for the should-never-happen case of a subclass
   * emitting `result` inside `super()` before the field is set.
   *
   * @param {string} event
   * @param {...any} args
   * @returns {boolean} whether the event had listeners (EventEmitter contract)
   */
  emit(event, ...args) {
    if (PROVIDER_ACTIVITY_EVENT_SET.has(event)) this.noteProviderActivity()
    if (eventCountsAsTurnOutput(event, args[0])) this._turnOutputSeen = true
    if (event === 'stopped') {
      // #8461: this Stop was already confirmed in place of the chip; not twice.
      if (this._stopAckedByResult) {
        this._stopAckedByResult = false
        return false
      }
      // #9241: a Stop that ends the turn with no `result` (SDK abort, claude-cli child
      // exit, ACP, jsonl subprocess) leaves nothing in history. When the provider says
      // this `stopped` IS the requested stop (`stopRequested`, set on its stop path
      // only: not on a watchdog, a timeout or an error that was converted to
      // `stopped`), mint the marker first, so the client idles on it and `stopped`
      // follows.
      // Read through a local alias on purpose: the features-gate scanner
      // (config-supported-keys-docs.test.js) flags `X[0].stopRequested === true` as a
      // gate shape, a false positive for this internal signal.
      const stoppedPayload = args[0]
      const explicit = !!stoppedPayload && typeof stoppedPayload === 'object' && stoppedPayload.stopRequested === true
      if (stoppedPayload && typeof stoppedPayload === 'object' && 'stopRequested' in stoppedPayload) {
        const { stopRequested: _signal, ...rest } = stoppedPayload
        args[0] = rest // internal: never on the wire
      }
      if (explicit && this._shouldMintStopBeforeReply()) this._emitStopBeforeReplyResult()
      else if (this._stopEndedByUser(stoppedPayload) && !this._turnResultEmitted && !this._destroying) {
        // #10076: the user's Stop ended the turn AFTER output and the provider sent no
        // `result` for it (an SDK AbortError, an ACP `cancelled`, a jsonl child exit):
        // answer it with one, so a background phone raises its "Task stopped" notice
        // from the result like any other turn end. Only when the provider confirmed
        // (`stopRequested`) and the user asked (`_stopMarkerArmed`); a scheduler /
        // watchdog interrupt, or a provider that ended the turn some other way, gets none.
        this._emitStopAfterOutputResult()
      }
      this._stoppedSinceStopRequest = true
    }
    let ackStop = false
    if (event === 'result') {
      let payload = args[0]
      if (payload && typeof payload === 'object' && payload.queueLength === undefined) {
        // #10108: count dequeues in flight (shifted, not yet announced) so a client does not
        // trim an item before its own message_dequeued arrives; over-counting never trims.
        payload = { ...payload, queueLength: this._outgoingQueue ? this._outgoingQueue.length + this._dequeuesInFlight : 0 }
      }
      payload = normalizeResultDuration(payload)
      // #7326: the wire carries a closed vocabulary. Anything else a provider
      // puts on `turnOutcome` is dropped here rather than left to fail the
      // client's parse of the whole `result` frame.
      if (payload && typeof payload === 'object' && payload.turnOutcome !== undefined && !isTurnOutcome(payload.turnOutcome)) {
        const { turnOutcome: _dropped, ...rest } = payload
        payload = rest
      }
      // #8461: a requested Stop (the user's, or the scheduler's / orchestration
      // watchdog's, which also call `interrupt()`) is acknowledged by
      // `session_stopped` on every provider whose `interrupt()` ends the turn with
      // a `stopped` event (ACP, Codex, Gemini, ...). claude-sdk and claude-cli can
      // instead answer it with a NORMAL `result` carrying `terminal_reason:
      // aborted_*`, which maps to `stopped`; and then the SDK's catch branch (the
      // `stopped` emit) never runs. Left alone, only those two providers would
      // show a "Stopped" chip for a Stop that was asked for. The chip is for a turn
      // that ended UNDER the caller, so it is dropped and the quiet `stopped`
      // confirmation is sent in its place (once per Stop request, see
      // `_stoppedSinceStopRequest`). An agent that cancelled on its own (ACP
      // `cancelled`) keeps its chip.
      this._stopAckedByResult = false
      // #7072: a result whose outcome is `stopped` is terminal but NOT a success,
      // and an orchestration TurnDriver hears nothing else for the turn -- the
      // `stopped` that follows it (acknowledgement below, or a provider's own) lands
      // after the driver has already settled. Mark it here, before the chip is
      // dropped for a requested Stop, so every provider that maps an abort onto a
      // result gets it. Forwarded to clients as `interrupted` by event-normalizer (#10061); `stopRequested` stays internal.
      if (payload && typeof payload === 'object' && payload.turnOutcome === 'stopped' && payload.interrupted !== true) {
        payload = { ...payload, interrupted: true }
      }
      if (payload && typeof payload === 'object' && payload.turnOutcome === 'stopped' && this._stopRequestedThisTurn) {
        const { turnOutcome: _userStop, ...rest } = payload
        payload = rest
        ackStop = !this._stoppedSinceStopRequest
        // #9241: the chip is dropped for a Stop that was asked for, but a Stop
        // before any output gets the quiet marker in its place, and ONLY when the
        // provider says by `stopRequested` that this result IS the Stop's end (a
        // BYOK upstream error that raced the abort also arrives as `stopped`).
        if (payload.stopRequested === true && this._shouldMintStopBeforeReply()) {
          payload = { ...payload, turnOutcome: 'stopped_before_output' }
        } else if (this._stopEndedByUser(payload)) {
          // #10061: no chip, but clients still word a background notice from it.
          // Only when the provider confirms (`stopRequested`) that the interrupt
          // ended the turn AND the user asked for it (`markStopRequested`, the
          // `interrupt` message): a connection error, or a scheduler/orchestration
          // interrupt, reads as an interruption.
          payload = { ...payload, endedByStop: true }
        }
      } else if (payload && typeof payload === 'object' && payload.stopRequested === true
        && payload.turnOutcome === undefined && this._shouldMintStopBeforeReply()) {
        // claude-cli's synthetic result for a Stop (child exit / 5 s safety timer): it
        // clears message state first and carries `interrupted` with no outcome, and
        // says by `stopRequested` that the Stop is why (its stall watchdogs use the
        // same shape and do not).
        payload = { ...payload, turnOutcome: 'stopped_before_output' }
      } else if (payload && typeof payload === 'object' && payload.stopRequested === true
        && payload.turnOutcome === undefined && this._stopEndedByUser(payload)) {
        // #10061: the same synthetic Stop result after output was seen. No outcome
        // (no chip), but the wire says the Stop ended it, so a client does not word
        // it like a stall (which has the same shape without `stopRequested`). Not
        // gated on `_stopRequestedThisTurn`: claude-cli's `_clearMessageState()`
        // resets it before this result is emitted, and `stopRequested` is the
        // provider's own confirmation. Who asked is `_stopMarkerArmed` (the user's
        // Stop), which only a new turn resets, so it survives that cleanup.
        payload = { ...payload, endedByStop: true }
      }
      if (payload && typeof payload === 'object' && 'stopRequested' in payload) {
        const { stopRequested: _signal, ...rest } = payload
        payload = rest // internal: never on the wire
      }
      if (payload && typeof payload === 'object' && payload.turnOutcome === 'stopped_before_output') {
        this._stopMarkerEmitted = true
      }
      // #9241: the turn's terminal `result` settles the marker, minted or not, so a
      // `stopped` that follows it never mints a second one.
      if (this._stopMarkerArmed) this._stopMarkerMinted = true
      this._turnResultEmitted = true
      // #7326: a marked outcome (anything but `completed`) becomes a chip in the
      // transcript, and the chip needs an identity that the live `result` frame
      // and the history entry replayed later AGREE on -- a `result` has no id, and
      // without one a reconnect that replays the turn the client already watched
      // would add a second chip. The timestamp is stamped ONCE, here, and both
      // the event normalizer and the history ring read it off this payload.
      if (payload && typeof payload === 'object' && isTurnOutcome(payload.turnOutcome) && payload.turnOutcome !== 'completed'
        && typeof payload.timestamp !== 'number') {
        payload = { ...payload, timestamp: Date.now() }
      }
      if (payload !== args[0]) args[0] = payload
    }
    const delivered = super.emit(event, ...args)
    if (ackStop) {
      this._stoppedSinceStopRequest = true
      this._stopAckedByResult = true
      super.emit('stopped', {})
    }
    return delivered
  }

  /**
   * #9241: emit the stop-before-reply marker as the turn's own `result`. Not billed
   * (`cost: null`), and `interrupted` as on every synthetic terminal
   * result (#7072, on the wire since #10061). Goes through emit() so it is stamped, normalised, recorded in
   * history and idles the client like any other result.
   */
  _emitStopBeforeReplyResult() {
    this.emit('result', {
      cost: null, duration: null, usage: null, sessionId: this._sessionId,
      turnOutcome: 'stopped_before_output', interrupted: true,
    })
  }

  /**
   * #10076: the result for a user Stop that ended the turn after output with no
   * `result` of its own. `stopRequested` takes the `endedByStop` branch of the
   * result path above (no chip, `interrupted`, like claude-cli's synthetic Stop
   * result). Sets `_stopMarkerEmitted` so jsonl's close handler does not follow it
   * with a fallback result of its own.
   */
  _emitStopAfterOutputResult() {
    this._stopMarkerEmitted = true
    this.emit('result', {
      cost: null, duration: null, usage: null, sessionId: this._sessionId,
      interrupted: true, stopRequested: true,
    })
  }

  /**
   * How many permission requests are waiting on a human for this session,
   * across both routes: the hook-routed ids (CLI / TUI, #2831) and the
   * in-process PermissionManager's map that `wirePermissionManager` installs
   * as `_pendingPermissions` (SDK / BYOK / Codex).
   *
   * A read-only count for callers outside the session — the idle-only
   * auto-deploy probe (#8324) — so they never reach into either private field.
   *
   * @returns {number}
   */
  getPendingPermissionCount() {
    const inProcess = this._pendingPermissions instanceof Map ? this._pendingPermissions.size : 0
    return this._pendingPermissionIds.size + inProcess
  }

  /**
   * #8743: record that the provider just produced output. The emit() override
   * calls it for every PROVIDER_ACTIVITY_EVENTS event; a provider calls it
   * directly for input that maps to no event (a Codex sub-agent's notifications,
   * or a straggler from a turn codex already ended), which is exactly the
   * activity the turn bookkeeping cannot see.
   */
  noteProviderActivity() {
    this._providerActivityAtMs = this._providerActivityClock()
  }

  /**
   * #8743: the clock `noteProviderActivity` stamps with. Monotonic, so a wall
   * clock step cannot make recent activity look old. A test replaces it on the
   * instance to move time.
   * @returns {number}
   */
  _providerActivityClock() {
    return Math.trunc(performance.now())
  }

  /**
   * #8743: how long ago the provider last produced output, in ms, or null when
   * it has not since this session object was created. The idle-only auto-deploy
   * holds off a restart while this is recent (daemon-idle-state.js).
   * @returns {number|null}
   */
  get providerActivityAgeMs() {
    if (this._providerActivityAtMs === null) return null
    return Math.max(0, this._providerActivityClock() - this._providerActivityAtMs)
  }

  /**
   * Work a daemon restart would lose that `isBusy` does not report (#8324).
   *
   * `isBusy` is "a turn is running or a background shell is tracked". A restart
   * can also cut off a background agent that outlived its turn (`_activeAgents`
   * keeps it after `_clearMessageState({ turnEndedCleanly: true })`) and input
   * the session has accepted but not yet dispatched (`_outgoingQueue`, which
   * every provider shares for mid-turn sends). Subclasses with a queue or an
   * input path of their own extend this list; they call `super` first.
   *
   * Fail-closed contract for callers: an empty array means nothing blocks a
   * restart, so an override must never return `[]` merely because it could not
   * check — throw instead.
   *
   * @returns {string[]} human-readable reasons; empty = nothing blocks a restart
   */
  getRestartBlockers() {
    const reasons = []
    const agents = this._activeAgents.size
    if (agents > 0) reasons.push(`${agents} active background agent(s)`)
    const queued = this._outgoingQueue.length
    if (queued > 0) reasons.push(`${queued} queued message(s) not yet dispatched`)
    return reasons
  }

  /**
   * A hook-routed permission request belonging to this session is outstanding.
   * Called by ws-permissions when the hook's POST /permission is parked (#2831).
   */
  notifyPermissionPending(requestId) {
    if (!requestId || this._pendingPermissionIds.has(requestId)) return
    this._pendingPermissionIds.add(requestId)
    // #9241: a prompt the model raised is output, and a hook-routed one never passes
    // through emit(): latch it here, so one answered before the Stop still counts.
    this._turnOutputSeen = true
    if (this._pendingPermissionIds.size === 1) this._onFirstPermissionPending()
  }

  /**
   * A hook-routed permission resolved (allow / deny / expired). Called by
   * ws-permissions' shared cleanup on every resolution path.
   */
  notifyPermissionResolved(requestId) {
    if (!requestId || !this._pendingPermissionIds.has(requestId)) return
    this._pendingPermissionIds.delete(requestId)
    if (this._pendingPermissionIds.size === 0) this._onLastPermissionResolved()
  }

  /**
   * Emit `permission_expired` for every prompt this session is still blocked on,
   * then drop the bookkeeping (#2831, #7375, generalised in #7382).
   *
   * A prompt outlives its turn on BOTH sides and neither says so: the client
   * card stays live until its own expiry, and the daemon's HTTP entry is not
   * released by the child dying, because killing the child does not signal the
   * hook's `curl` grandchild. Emitting here drives both — the clients retire the
   * card, and #7381's `release_permission` after-effect releases the daemon
   * entry so a reconnect cannot resurrect it.
   *
   * Call it from the provider's turn-end FUNNEL, not from hand-enumerated death
   * sites. Enumerating by hand is what missed the plain `result` path and the
   * interrupt-safety timeout in #7375.
   *
   * @param {string} message Reason forwarded on the wire (clients log it; the
   *   user-visible copy is fixed client-side). Falsy or empty is coerced to a
   *   generic reason — the wire schema declares `message: z.string()`, so an
   *   empty one would fail validation at the client.
   */
  _expirePendingPermissions(message) {
    if (this._pendingPermissionIds.size === 0) return
    // The doc below used to say `message` must be non-empty "because the wire
    // schema requires it" and then not enforce it — a comment describing a
    // stronger guarantee than the code delivers, which is the defect class this
    // whole change belongs to. ServerPermissionExpiredSchema declares
    // `message: z.string()`, so a caller passing '' or undefined would emit a
    // frame that fails validation at the client. Default rather than throw: the
    // callers are turn-teardown paths, and taking a session down over a missing
    // log string would be a worse failure than a generic one.
    const reason = typeof message === 'string' && message.length > 0
      ? message
      : 'Permission request expired (the turn it belonged to ended)'
    for (const requestId of this._pendingPermissionIds) {
      this.emit('permission_expired', { requestId, message: reason })
    }
    this._pendingPermissionIds.clear()
    this._onPendingPermissionsAbandoned()
  }

  /**
   * Timer hooks for the pending-permission lifecycle. No-ops by default: the
   * bookkeeping above is provider-agnostic, but "don't time out while the user
   * is being asked" is not — CliSession pauses its inactivity trio, while
   * ClaudeTuiSession suspends only its silence backstops (for these prompts
   * and, through its own mechanism, for a pending AskUserQuestion) and
   * deliberately keeps its hard cap armed.
   *
   * Kept as THREE hooks rather than one because the abandon path must NOT
   * re-arm: the turn it belonged to is over. Collapsing them re-creates the
   * #7375 regression where a cleared pause left the safety timers wedged.
   */
  _onFirstPermissionPending() {}
  _onLastPermissionResolved() {}
  _onPendingPermissionsAbandoned() {}

  /**
   * #7340: finalize a tracked subagent by its `tool_use_id` -- the ONE
   * implementation of "this agent is done". Drops it from `_activeAgents` and
   * balances its `agent_spawned` with a matching `agent_completed`.
   *
   * Idempotent (guarded on `has`), which is what lets an optimistic finalize
   * and the provider's natural terminal signal both call it without emitting a
   * duplicate completion.
   *
   * This matters more since backgrounded agents stopped being swept at turn
   * end: the sweep used to be a backstop that eventually cleared everything, so
   * a missed finalize was invisible. It is now the ONLY way a backgrounded
   * agent clears, and a provider that tracks a background spawn without wiring
   * a terminal signal leaves the session claiming to be working forever.
   *
   * @param {unknown} toolUseId
   * @param {{ reason?: string }} [opts]
   * @protected
   */
  _completeAgent(toolUseId, { reason } = {}) {
    if (typeof toolUseId !== 'string' || !toolUseId) return
    if (!this._activeAgents.has(toolUseId)) return
    this._activeAgents.delete(toolUseId)
    this._agentTaskIds.delete(toolUseId)
    this._snapshotMissingSince.delete(`agent:${toolUseId}`)
    // #7396: `reason` is present only when the session ENDED the agent itself
    // (a watchdog gave up waiting for the provider's signal) rather than the
    // provider reporting it finished. In-process only: the wire message is built
    // field by field in event-normalizer and carries just the id.
    this.emit('agent_completed', reason ? { toolUseId, reason } : { toolUseId })
  }

  /**
   * #7340: complete tracked subagents in bulk and report which ones survived.
   *
   * The ONE implementation of "drain the agent map", shared by the turn-end
   * sweep and by the provider-death sites that cannot reach that sweep. Emits a
   * balancing `agent_completed` for every agent it drops, so a client's badge
   * clears whichever route got here.
   *
   * `exempt` is the set of ids to spare, computed ONCE by `_clearMessageState`
   * and shared with the orphan sweep so the two cannot disagree about what is
   * still running. Default empty -- a bare call is a total drain, which is what
   * every death path wants.
   *
   * Keyed by the MAP KEY, not `agent.toolUseId`: a record whose field has
   * drifted from its key would otherwise leak and complete the wrong id.
   *
   * Every agent it completes emits `agent_completed`, which the registry turns
   * into a node termination AND a clearing of that agent's outlives-turn mark
   * -- which is what lets `ActivityRegistry.reset()` simply read the marks
   * afterwards instead of being handed a second copy of this predicate.
   *
   * @param {{ exempt?: Set<string> }} [opts]
   * @protected
   */
  _completeAgents({ exempt = null } = {}) {
    for (const toolUseId of [...this._activeAgents.keys()]) {
      if (exempt && exempt.has(toolUseId)) continue
      this._activeAgents.delete(toolUseId)
      this._agentTaskIds.delete(toolUseId)
      this._snapshotMissingSince.delete(`agent:${toolUseId}`)
      this.emit('agent_completed', { toolUseId })
    }
  }

  /**
   * #7397: remember which provider `task_id` and `task_type` a tracked agent's
   * `tool_use_id` stands for. Called from `task_started` only, the one message
   * that carries all of them for the same task. Ignored unless the agent is
   * tracked, so the map can never outlive `_activeAgents`.
   *
   * @param {unknown} toolUseId
   * @param {unknown} taskId
   * @param {unknown} taskType
   * @protected
   */
  _noteAgentTaskId(toolUseId, taskId, taskType) {
    if (typeof toolUseId !== 'string' || !toolUseId) return
    if (typeof taskId !== 'string' || !taskId) return
    if (!this._activeAgents.has(toolUseId)) return
    const type = typeof taskType === 'string' ? taskType : null
    const old = this._agentTaskIds.get(toolUseId)
    // A re-registered task id (or type) is a different task: it must not
    // inherit the old one's mark and be ended on the old time.
    if (old && (old.taskId !== taskId || old.taskType !== type)) {
      this._snapshotMissingSince.delete(`agent:${toolUseId}`)
    }
    this._agentTaskIds.set(toolUseId, { taskId, taskType: type })
  }

  /**
   * #7397: act on Claude Code's full-list `background_tasks_changed` event for
   * tracked background work it no longer names. REMOVAL ONLY: an id in the list
   * that is not tracked changes nothing, and nothing is ever added.
   *
   * MARK, WAIT, THEN END. A well-formed list that omits an entry only records
   * when it was first seen missing; a later well-formed list that names it
   * again clears that record; its own stop event ends it through the normal
   * path (and the record goes with it). Only an entry that stays missing for
   * `BACKGROUND_SNAPSHOT_GRACE_MS` is ended from the list, by
   * `_sweepSnapshotMissing`. A malformed list changes nothing, marks included.
   *
   * Each tracker is compared ONLY with the list entries of its own
   * `task_type`. An entry counts as LISTED when its id is anywhere in the list,
   * under any type (the list naming a task is evidence it is alive). A list
   * that is not well formed, or that carries a `parent_tool_use_id`, is ignored
   * whole (see `parseBackgroundTasksSnapshot`).
   *
   *   - Shells: `_pendingBackgroundShells` is keyed by the id of the
   *     "Command running in background with ID: <id>" tool_result, which IS the
   *     task's `task_id` (#8302 already clears by `task_id` on that basis), and
   *     only backgrounded shells are ever tracked.
   *   - Agents: `_activeAgents` holds foreground agents too and is keyed by
   *     `tool_use_id`. Only an entry whose own `task_started` said
   *     `task_type: 'local_agent'` and `is_backgrounded` (`backgroundConfirmed`)
   *     and whose `task_id` was recorded from that message is ever compared.
   *
   * @param {unknown} data - the system message
   * @protected
   */
  _reconcileBackgroundTasksFromSnapshot(data) {
    const snapshot = parseBackgroundTasksSnapshot(data)
    if (!snapshot) return
    const now = this._monotonicNowMs()
    // Before any mark is set or withdrawn: a list read after a pause must not
    // be judged against waits the pause has made meaningless.
    this._restartSnapshotWaitIfPaused(now)
    const out = this._log || log
    const mark = (key, label, stamp, listed) => {
      const existing = this._snapshotMissingSince.get(key)
      if (listed) {
        if (existing) {
          this._snapshotMissingSince.delete(key)
          if (existing.stamp === stamp) {
            out.info(`${label} named again by Claude Code's background task list after ${Math.round((now - existing.since) / 1000)}s missing; mark withdrawn`)
          }
        }
        return
      }
      if (existing && existing.stamp === stamp) return
      this._snapshotMissingSince.set(key, { since: now, stamp })
      out.info(`${label} missing from Claude Code's background task list; will be cleared after ${BACKGROUND_SNAPSHOT_GRACE_MS / 1000}s unless the list names it again`)
    }
    for (const [toolUseId, agent] of this._eligibleSnapshotAgents()) {
      const { taskId } = this._agentTaskIds.get(toolUseId)
      mark(`agent:${toolUseId}`, `Background agent ${toolUseId} (task ${taskId})`, agent.startedAt, snapshot.taskIds.has(taskId))
    }
    for (const { shellId, startedAt } of this.getTrackedBackgroundShells()) {
      mark(`shell:${shellId}`, `Background shell ${shellId}`, startedAt, snapshot.taskIds.has(shellId))
    }
    this._armSnapshotTimer()
  }

  /**
   * #7397: tracked agents a list may ever end: confirmed background, with the
   * task id and a `local_agent` type recorded from their own `task_started`.
   *
   * @returns {Array<[string, object]>}
   * @private
   */
  _eligibleSnapshotAgents() {
    return [...this._activeAgents].filter(([toolUseId, agent]) => {
      if (agent?.backgroundConfirmed !== true) return false
      const rec = this._agentTaskIds.get(toolUseId)
      return !!rec && rec.taskType === 'local_agent'
    })
  }

  /**
   * #7397: (re)arm the single per-session tick (at most the slack ahead) while
   * any mark is left; with none, no timer is armed and the due time is null.
   *
   * @private
   */
  _armSnapshotTimer() {
    if (this._snapshotTimer) {
      clearTimeout(this._snapshotTimer)
      this._snapshotTimer = null
    }
    this._snapshotTimerDueAt = null
    if (this._snapshotMissingSince.size === 0) return
    const earliest = Math.min(...[...this._snapshotMissingSince.values()].map((m) => m.since))
    const armedAt = this._monotonicNowMs()
    // A tick, never the whole remaining wait: see BACKGROUND_SNAPSHOT_LATE_SLACK_MS.
    const delay = Math.min(Math.max(0, earliest + BACKGROUND_SNAPSHOT_GRACE_MS - armedAt), BACKGROUND_SNAPSHOT_LATE_SLACK_MS)
    this._snapshotTimerDueAt = armedAt + delay
    this._snapshotTimer = setTimeout(() => {
      this._snapshotTimer = null
      this._sweepSnapshotMissing()
    }, delay)
    if (typeof this._snapshotTimer.unref === 'function') this._snapshotTimer.unref()
  }

  /**
   * #7397: the ONE lateness decision, used by the sweep and by the task-list
   * path. Reads and clears the armed tick's due time; if that tick is overdue by
   * more than the slack the daemon did not run, so every mark's wait starts
   * again (`since = now`) and one line says so. Returns whether it restarted.
   *
   * @param {number} now - the monotonic clock's reading
   * @returns {boolean}
   * @private
   */
  _restartSnapshotWaitIfPaused(now) {
    const dueAt = this._snapshotTimerDueAt
    this._snapshotTimerDueAt = null
    // Nothing is waiting (the last mark went with its own stop event): there is
    // no wait to restart, so say nothing.
    if (this._snapshotMissingSince.size === 0) return false
    const lateMs = dueAt === null ? 0 : now - dueAt
    if (lateMs <= BACKGROUND_SNAPSHOT_LATE_SLACK_MS) return false
    ;(this._log || log).info(`Waiting on Claude Code's background task list restarted: the daemon did not run for about ${Math.round(lateMs / 1000)}s, so nothing was cleared and the ${BACKGROUND_SNAPSHOT_GRACE_MS / 1000}s wait starts again`)
    for (const mark of this._snapshotMissingSince.values()) mark.since = now
    return true
  }

  /**
   * #7397: end every marked entry that has stayed missing for the grace
   * period and is still tracked; drop marks of entries that are not.
   *
   * @private
   */
  _sweepSnapshotMissing() {
    try {
      const now = this._monotonicNowMs()
      const out = this._log || log
      // A tick that fires long after it was due means the daemon did not run,
      // so nothing the stream delivered meanwhile has been read: the helper
      // gives every mark a fresh full wait (so nothing below is old enough to
      // end) and says so once. A sweep with no tick due (a hand call) has no
      // due time and is judged as usual. The task-list path runs the same
      // helper before it applies a list.
      this._restartSnapshotWaitIfPaused(now)
      for (const [key, mark] of [...this._snapshotMissingSince]) {
        const kind = key.slice(0, key.indexOf(':'))
        const id = key.slice(key.indexOf(':') + 1)
        // Each entry is judged and ended on its own: a throwing listener of the
        // events one entry's end emits must not skip the entries after it.
        try {
          const rec = kind === 'agent' ? this._agentTaskIds.get(id) : null
          const agent = kind === 'agent' ? this._activeAgents.get(id) : null
          const shell = kind === 'shell' ? this.getTrackedBackgroundShells().find((x) => x.shellId === id) : null
          const tracked = kind === 'agent'
            ? !!rec && rec.taskType === 'local_agent' && agent?.backgroundConfirmed === true && agent.startedAt === mark.stamp
            : !!shell && shell.startedAt === mark.stamp
          if (!tracked) { this._snapshotMissingSince.delete(key); continue }
          if (now - mark.since < BACKGROUND_SNAPSHOT_GRACE_MS) continue
          this._snapshotMissingSince.delete(key)
          const secs = Math.round((now - mark.since) / 1000)
          if (kind === 'agent') {
            out.info(`Background agent ${id} (task ${rec.taskId}) cleared: missing from Claude Code's background task list for ${secs}s (not by its own task_notification)`)
            this._endAgentFromSnapshot(id, rec.taskId)
          } else {
            out.info(`Background shell ${id} cleared: missing from Claude Code's background task list for ${secs}s (not by its own task_notification)`)
            // The roster hook runs even when a listener of the clear throws, so
            // the roster and the base tracking cannot disagree.
            try {
              this.clearBackgroundShell(id)
            } finally {
              this._onTaskEndedFromSnapshot(id)
            }
          }
        } catch (err) {
          ;(this._log || log).warn(`Clearing ${key} from Claude Code's background task list failed: ${err?.message || err}`)
        }
      }
    } finally {
      this._armSnapshotTimer()
    }
  }

  /**
   * #7397: drop every mark and the timer (teardown).
   *
   * @protected
   */
  _clearSnapshotMarks() {
    this._snapshotMissingSince.clear()
    this._snapshotTimerDueAt = null
    if (this._snapshotTimer) {
      clearTimeout(this._snapshotTimer)
      this._snapshotTimer = null
    }
  }

  /**
   * #7397: end one agent the snapshot no longer lists. Overridable so a
   * provider can run the rest of its own `task_notification` path.
   *
   * @param {string} toolUseId
   * @param {string} taskId
   * @protected
   */
  _endAgentFromSnapshot(toolUseId, taskId) {
    try {
      this._completeAgent(toolUseId)
    } finally {
      this._onTaskEndedFromSnapshot(taskId)
    }
  }

  /**
   * #7397: hook for provider-held per-task state keyed by `task_id`.
   *
   * @param {string} _taskId
   * @protected
   */
  _onTaskEndedFromSnapshot(_taskId) {}

  /**
   * #7340: record a spawned subagent and announce it. Shared by every provider
   * that reads the Agent/Task tool off a Claude Code stream, so the record
   * shape (notably `backgroundConfirmed`, which decides whether the turn-end
   * sweep may complete it) cannot drift between them.
   *
   * Re-registering an already-tracked id UPGRADES the record rather than
   * replacing it, and re-emits nothing. That is the `task_started` case: the
   * tool_use block arrives first and carries `run_in_background`, then
   * `task_started` arrives with `is_backgrounded`. Whichever order they land
   * in, exactly one `agent_spawned` is emitted.
   *
   * TWO fields, because the two producers do not carry the same authority and
   * collapsing them is what would strand an agent:
   *
   *   - `background` -- best-known value. The tool input's `run_in_background`
   *     is the model's REQUEST; `task_started`'s `is_backgrounded` is what the
   *     provider actually did. (`is_backgrounded` is ABSENT on a foreground
   *     spawn, not `false`, so every producer compares with a strict `=== true`
   *     -- that derivation is what the parser tests pin.)
   *   - `backgroundConfirmed` -- set ONLY from `task_started` (`authoritative:
   *     true`). This, not `background`, is what exempts an agent from the
   *     turn-end sweep, and the reason is a liveness one rather than a
   *     correctness one: `task_notification` is the ONLY signal that clears a
   *     backgrounded agent, and a provider build that emits no task lifecycle
   *     messages at all emits neither. `task_started` having arrived is
   *     therefore the evidence that a terminal signal CAN arrive. Exempting on
   *     the model's unconfirmed request would pin such a session as "working"
   *     until the provider dies -- which #7340 names as the worse failure.
   *     (`cancelActivity` already feature-detects those builds the same way.)
   *
   * The upgrade is asymmetric for the same reason. A non-authoritative signal
   * may only raise `background` (`false` never overwrites `true`), because the
   * two producers can land in either order and the tool input carries no news
   * when it disagrees. An authoritative one OVERWRITES in both directions --
   * `task_started` is the provider's own account and must be able to correct
   * the model's request DOWNWARD, or an agent the model asked to background
   * and the provider ran in the foreground is exempted from the sweep it needs.
   *
   * @param {{ toolUseId: string, description?: string, background?: boolean, authoritative?: boolean, startedAt?: number }} info
   * @protected
   */
  _trackAgent({ toolUseId, description = 'Background task', background = false, authoritative = false, startedAt = Date.now() } = {}) {
    if (typeof toolUseId !== 'string' || !toolUseId) return
    const existing = this._activeAgents.get(toolUseId)
    if (existing) {
      if (authoritative === true) {
        existing.background = background === true
        existing.backgroundConfirmed = background === true
        // #7340: the registry is TOLD, never left to re-derive. This is the
        // upgrade path -- `task_started` landing after the tool_use block --
        // and it emits no event, so without this call the activity node would
        // never learn that it outlives its turn.
        this._activity.setAgentOutlivesTurn(toolUseId, existing.backgroundConfirmed)
      } else if (background === true) {
        existing.background = true
      }
      return
    }
    // Clamp HERE, not in each caller. `task_started`'s `description` is
    // provider-supplied and reaches the wire verbatim via `agent_spawned`;
    // only the tool-input path was clamped before, so the second producer
    // #7340 added would have shipped an unbounded field (the wire schema
    // declares `description: z.string().optional()` with no max, so nothing
    // downstream would have caught it either).
    const agentInfo = {
      toolUseId,
      description: String(description).slice(0, AGENT_DESCRIPTION_MAX),
      startedAt,
      background: background === true,
      backgroundConfirmed: authoritative === true && background === true,
    }
    this._activeAgents.set(toolUseId, agentInfo)
    this.emit('agent_spawned', agentInfo)
    // #7340: after the spawn, so the node exists to be marked. The other
    // arrival order (`task_started` first) is handled by the upgrade above.
    if (agentInfo.backgroundConfirmed) this._activity.setAgentOutlivesTurn(toolUseId, true)
  }

  /**
   * #7340 / #7396: the subagents that outlive a turn end -- `null` (nothing
   * survives, a total drain) unless the provider itself reported the turn over.
   *
   * The ONE implementation of the survival predicate, shared by
   * `_clearMessageState` and by providers whose turn end does not run through it
   * (claude-tui's Stop-hook path). A second copy of "backgroundConfirmed and the
   * turn ended cleanly" is how two providers come to disagree about what
   * "survives" means. Opt-IN for the same reason `_clearMessageState`'s
   * `turnEndedCleanly` is: a caller that forgets to pass it gets the sweep.
   *
   * @param {boolean} turnEndedCleanly
   * @returns {Set<string> | null}
   * @protected
   */
  _survivingAgentIds(turnEndedCleanly) {
    if (turnEndedCleanly !== true) return null
    return new Set(
      [...this._activeAgents]
        .filter(([, agent]) => agent?.backgroundConfirmed === true)
        .map(([toolUseId]) => toolUseId),
    )
  }

  /**
   * Clear per-message state at the end of a turn.
   *
   * @param {{ turnEndedCleanly?: boolean }} [opts]
   *   `turnEndedCleanly` says the PROVIDER IS STILL ALIVE and reported the turn
   *   over itself -- the stream-json `result` message, and nothing else. It is
   *   the only thing that permits a confirmed-backgrounded subagent to survive
   *   the sweep below (#7340).
   *
   *   It is opt-IN, and that direction is the whole safety argument. Fourteen
   *   call sites reach this method and all but two are a provider that DIED --
   *   Stop/SIGINT, a child crash, `_killAndRespawn`, the SDK hard timeout,
   *   stream-stall recovery, `interrupt()`, `destroy()`, a failed stdin write.
   *   `task_notification` can never arrive on any of them, so an agent exempted
   *   there is stranded and the session claims to be working for the rest of
   *   the daemon's life. Defaulting to the sweep means a call site nobody
   *   updated -- including a death path added years from now -- inherits the
   *   RECOVERABLE failure (a badge cleared early) rather than the unrecoverable
   *   one. #7340 names stuck-busy as the worse of the two, and it is.
   *
   *   Subclasses that override this MUST forward the opts to `super`. One that
   *   drops them fails safe (it sweeps), which is why the forwarding is a
   *   correctness nicety here rather than a hazard.
   *
   * @param {{ turnEndedCleanly?: boolean, terminatedReason?: string, completion?: 'normal' }} [opts]
   *   `completion: 'normal'` (#7376) says the turn ended with the provider's own
   *   `result`. Only then may a Stop requested during the turn tag the tools it
   *   left unresolved as `user_stop`: every other caller is a failure or teardown
   *   path that has already observed its own outcome, and keeps it.
   *
   *   `terminatedReason` (#7376) is WHY the turn is being ended underneath
   *   whatever tool is still in flight -- a `TURN_TERMINATION_REASONS` value
   *   (`permission_mode_switch`, `user_stop`, `process_exit`, ...). It becomes
   *   the orphan sweep's reason, so the synthetic `tool_result` of each such
   *   tool says "the turn was terminated" rather than looking like a failed
   *   command. The CALLER supplies it, never this method: it is shared by every
   *   death path (and Stop, where the user already knows why), so inferring it
   *   here would mislabel. Omitted on the paths that have no considered cause --
   *   those keep the generic `message_state_cleared` sweep.
   */
  _clearMessageState({ turnEndedCleanly = false, terminatedReason, completion } = {}) {
    // #7382 (review): expire HERE, so inheriting the bookkeeping also inherits
    // the BEHAVIOUR. Hoisting the API alone bought a new provider the methods
    // and none of the wiring — and the roster guard, which only checked that
    // the methods existed, passed for a provider that never called them. A
    // check that passes for everything is #7273's shape.
    //
    // Idempotent (no-op on an empty set), so providers that already expired at
    // an earlier point in their teardown are unaffected.
    this._expirePendingPermissions('Permission request expired (the turn it belonged to ended before it was answered)')
    // #8430: a user Stop belongs to the turn it was pressed on. Every turn end,
    // abort and failure included, reaches here, so the next turn starts clear.
    this._permissions?.clearUserStopInFlight?.()
    this._isBusy = false
    this._currentMessageId = null

    // #4307: clear the ephemeral tool_use→command lookup. NOT the
    // pending-shells map — those entries survive turn-end intentionally
    // (the whole point of #4307: a session waiting on background work
    // is distinct from an idle session). The commands map is only used
    // to recover the command text for the next tool_result of the SAME
    // turn — once the turn ends, any unmatched entries are stranded
    // and a fresh tool_use would re-populate.
    this._pendingBackgroundCommands.clear()
    // #4628: sweep any orphan tool_starts that didn't get their
    // matching tool_result this turn. Most providers route through
    // _emitResult which sweeps before broadcasting result; this is the
    // belt-and-braces for paths that call _clearMessageState directly
    // (e.g. SDK stream-stall recovery clears state BEFORE emitting the
    // synthetic result). Sweeping here ensures the orphan is paired
    // with a synthetic tool_result rather than silently dropped — so
    // the dashboard's activeTools clears whether result fires next or
    // never fires at all.
    // #7340: the ids that will outlive this turn, computed ONCE and shared by
    // all three sweeps below so they cannot disagree. Empty on every
    // provider-death path, which is what makes those a total drain.
    //
    // Computed BEFORE the orphan sweep, and that ordering is load-bearing: the
    // sweep fabricates a `tool_result` with `isError: true` for every
    // unresolved `tool_start`, and a backgrounded subagent that has not
    // reported back yet looks exactly like an orphan. Sweeping it told the
    // client the subagent had failed -- while it was running fine -- and ended
    // its activity node on the way past.
    const survivingAgents = this._survivingAgentIds(turnEndedCleanly)

    this._sweepUnresolvedToolStarts(
      isTurnTerminationReason(terminatedReason) ? terminatedReason : 'message_state_cleared',
      survivingAgents,
      { completion },
    )
    // #7376: the turn is over; a Stop requested during it must not tag the next.
    this._stopRequestedThisTurn = false

    // #7340: complete the tracked subagents this turn end owns, and no more.
    // A confirmed-backgrounded subagent deliberately outlives its turn, so
    // completing it here would report finished work that is still running --
    // which is the bug #7340 was filed for. It survives ONLY when the provider
    // itself said the turn ended (see `turnEndedCleanly` above); on every death
    // path the sweep stays total, because the signal that would clear it later
    // can no longer arrive.
    this._completeAgents({ exempt: survivingAgents })

    // #5160: turn-end reconciliation for the activity registry. Ends any
    // tool/agent/blocked node still marked running/blocked (orphans the
    // model abandoned at turn end), mirroring _sweepUnresolvedToolStarts.
    // Runs AFTER the agent_completed fan-out above so those completions
    // terminate their nodes first; reset() is the belt-and-braces sweep for
    // anything the canonical signals didn't clear. Shell nodes survive
    // turn-end (#4307) and clear via background_work_changed.
    //
    // #7340: an agent that survived the sweep must survive `reset()` too, or
    // the two surfaces disagree -- AgentMonitorPanel says running while the
    // Control Room tree says done, and `cancelActivity` answers `not-found`
    // for the entire time the subagent runs. #4307 set this precedent one
    // branch above for shells, for the same reason.
    //
    // No argument: the registry reads its own outlives-turn marks, and
    // `_completeAgents` above has just cleared the mark of every agent it
    // completed (via `agent_completed`). So the set it spares is exactly the
    // set that survived here -- by construction rather than by a second copy
    // of the predicate.
    this._activity.reset()

    if (this._resultTimeout) {
      clearTimeout(this._resultTimeout)
      this._resultTimeout = null
    }
    // #3899: clear the hard-cap timer too. A successful turn end (or
    // explicit cancellation) means there's nothing to backstop anymore;
    // leaving the hard timer armed would fire `_handleHardTimeout` on
    // a session that's already idle, which is harmless but noisy.
    if (this._hardTimeout) {
      clearTimeout(this._hardTimeout)
      this._hardTimeout = null
    }
    // #4467: clear the stream-stall recovery timer too.
    if (this._streamStallTimeout) {
      clearTimeout(this._streamStallTimeout)
      this._streamStallTimeout = null
    }
  }
}
