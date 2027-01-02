import { cancelInputPreparations } from './input-lane.js'
import { inputAttemptSequence, allocateInputAttempt } from './input-attempt-sequence.js'
import { isServerAssignedMessageId } from './server-assigned-message-id.js'
import { sessionRunsIsolated, rememberSessionGitBoundary, assertHostGitAllowed } from './session-isolation.js'
import { sessionGitConfigArgsSync, assertSessionGitConfig, execFileWithGitConfigSync as execFileSync } from './git-hardening.js'
import { EventEmitter } from 'events'
import { normalizeSessionLimit, formatSessionCount } from './session-limit.js'
import { assertAuthorized } from './connection-authority.js'
import { DeclaredStatusInputSchema, DeclaredStatusSchema, isExplicitNoDecision } from '@chroxy/protocol'
import { extractDeclaredStatus } from './declared-status.js'
import { randomBytes } from 'crypto'
import { statSync, mkdirSync, realpathSync, readdirSync } from 'fs'
import { stat as statAsync } from 'fs/promises'
import { join, resolve, dirname, basename, isAbsolute } from 'path'
import { USER_SHELL_PROVIDER, permissionOutcomeForReason } from '@chroxy/protocol'
import { getProvider, getProviderAuthInfo, DEFAULT_PROVIDER, transcriptProviderOf } from './providers.js'
import { OUTGOING_QUEUE_MAX } from './base-session.js'
import { isClaudeProvider, CLAUDE_NEW_SESSION_DEFAULT_MODEL } from './models.js'
import { classifyClaudeModelRequest } from './claude-model-request.js'
import { billingClassForProvider, BILLING_CLASSES } from './billing-class.js'
import { cleanLabel, keySourceContradictsBillingClass } from './claude-login-kind.js'
import { MonthlyProgrammaticBudgetManager } from './billing-budget.js'
import { runProviderPreflight, buildBinaryProvenanceOptions, ProviderBinaryNotFoundError, ProviderBinaryQuarantinedError, ProviderBinaryProvenanceError, ProviderBinaryUnsupportedError, ProviderBinaryVersionError, ProviderCredentialMissingError } from './utils/preflight.js'
import { GIT } from './git.js'
import { isGitRepoSync } from './utils/git-repo.js'
import { hasWorktreeRetentionMarker, markWorktreeRetained, sweepOrphanChroxyWorktrees, worktreeUnsavedWorkReport, describeUnsavedWork, sanitizeNoticeText } from './worktree-gc.js'
import { hasPersistedTranscript, readConversationHistoryWithMetaAsync } from './jsonl-reader.js'
import { resolveTranscriptSource } from './transcript-sources.js'
import { sanitizeToolInput } from './redaction.js'
import { NATIVE_RESUME_DRIVER, nativeRestoreError } from './codex-native-resume.js'
import { buildContinuationSeed, coerceContinuationSeed, continuationSeedItem, sanitizeSeedText } from './archive-continuation.js'
import { readSessionContext } from './session-context.js'
import { parseDuration, isOperatorTimeoutInRange } from './duration.js'
import { SessionLockManager } from './session-lock.js'
import { CostBudgetManager } from './cost-budget-manager.js'
import { SessionStatePersistence } from './session-state-persistence.js'
import { SessionTimeoutManager, formatIdleDuration } from './session-timeout-manager.js'
import { ContainerLivenessMonitor } from './container-liveness-monitor.js'
import { SessionMessageHistory, NOT_SENT_DAEMON_RESTARTED } from './session-message-history.js'
import { generateSessionTitle, DEFAULT_SEMANTIC_TITLE_MODEL, DEFAULT_SEMANTIC_TITLE_TIMEOUT_MS } from './session-title.js'
// NB: the default one-shot title runner (defaultRunOneShot) lives in
// summarize-session.js, which statically imports the Agent SDK. It is loaded
// LAZILY (dynamic import inside _generateSemanticTitle) so the core
// SessionManager module — imported by nearly every test — never pulls the SDK
// into its graph unless the semantic-title feature actually fires a model call.
import { SkillsUsageRecorder } from './skills-usage.js'
import { resolveSessionPreset, foldPreamble } from './session-preset.js'
import { SessionPresetTrustStore } from './session-preset-trust.js'
import { BinaryProvenanceLedger } from './binary-provenance-trust.js'
import { PermissionRuleStore } from './permission-rule-store.js'
import { permissionDecisionToken } from './permission-scope.js'
import { ScheduledTaskStore, defaultScheduledTasksPath, isScheduledTaskIdShape } from './scheduled-task-store.js'
import { createLogger } from './logger.js'
import { ExternalSessionRegistry, EXTERNAL_SESSION_TTL_MS } from './external-session-registry.js'
import { worktreeContains, worktreeOverlaps } from './worktree-reclaim.js'

/** Cap on remembered conversation ids of destroyed managed sessions (#9529). */
export const RETIRED_CONVERSATION_ID_MAX = 1000
import { metrics } from './metrics.js'
import { auditShellDestroy } from './shell-audit.js'
import { recordShell, forgetShell, reapOrphanShells } from './user-shell-registry.js'
import { getErrorMessage } from './utils/error-message.js'
import { ALLOWED_PERMISSION_MODE_IDS, claudeConfigDirCwdDenial, isPlanModeUnsupported } from './handler-utils.js'
import { assertProviderPermissionModeSupported, UnsupportedPermissionModeError } from './permission-mode-support.js'
import { toWireCount } from './utils/wire-counters.js'
import { assertSafeArgvValue } from './utils/argv-safety.js'
import { configPath } from './config-dir.js'
import { ConversationPermissionModes } from './session-permission-default.js'
import { createSessionNameAllocator, isAllocatorNameForCwd } from './session-name-allocator.js'
import { canonicalProjectForCwd, chroxyWorktreeTopDir } from '@chroxy/protocol/project'
import {
  forwardPerSessionSettingsToProviderOpts,
  serializePerSessionSettings,
  restorePerSessionSettings,
} from './per-session-settings.js'
import { AgentConnectionRegistry, automaticConnectionRuntime, createLegacyAgentConnection } from './agent-connections.js'
import { forgetSurveyKey } from './handlers/survey-throttle.js'
import { busyStateOf } from './session-busy-state.js'
import { pageHistory } from './history-page.js'
import { SessionArchive } from './session-archive.js'
import { savedHasHistory } from './session-archive-limits.js'
import { usesStoredClaudeApiKey } from './utils/claude-api-key-route.js'
import { stopClaudeModelRefresh, resumeClaudeModelRefresh } from './claude-model-refresh.js'
import { wakeSession } from './session-wake.js'

// #9014: the largest `tool_input_delta` payload folded into history. Emitters send
// the sanitised input, already capped near 10KB (`sanitizeToolInput`); anything
// bigger is not one of those frames and is left out of the ring buffer.
const MAX_TOOL_INPUT_DELTA_CHARS = 16 * 1024

function permissionTranscriptSource(provider) {
  return provider === 'codex-appserver' ? 'codex' : transcriptProviderOf(provider)
}

function permissionModeToSave(entry) {
  const { permissionMode } = entry.session
  const fallback = entry.permissionModeFallback
  return fallback && fallback.effective === permissionMode ? fallback.saved : permissionMode
}

/**
 * Parse a `tool_input_delta`'s `partialJson` when it is one whole JSON object.
 * Returns `undefined` for anything else (a partial chunk, a non-object, an
 * oversized or non-string payload) so the caller skips it.
 */
function parseWholeToolInput(partialJson) {
  if (typeof partialJson !== 'string' || partialJson.length === 0 || partialJson.length > MAX_TOOL_INPUT_DELTA_CHARS) return undefined
  try {
    const parsed = JSON.parse(partialJson)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Session events that `_wireSessionEvents` forwards to clients AND records to
 * history (one listener per name). A provider's static `customEvents` must not
 * repeat any of them: the transient listener it would add forwards each frame a
 * second time (#8574). Exported so the overlap guard derives its expectation
 * from this one list rather than copying it.
 */
export const PROXIED_SESSION_EVENTS = Object.freeze(['ready', 'stream_start', 'stream_delta', 'stream_end', 'message', 'tool_start', 'tool_result', 'result', 'error', 'user_question', 'background_tasks_changed'])

/** #9802 / #10160: recovery covers a dispatch batch still in preflight plus a full outgoing queue. */
const PENDING_FOLLOW_UPS_MAX = OUTGOING_QUEUE_MAX * 2
const PENDING_FOLLOW_UP_ID_MAX = 128
const PENDING_FOLLOW_UP_TEXT_MAX = 4000
// #10063: a text over the cap is cut and ends with this marker (the whole result stays within
// the cap, so bounding it again on read changes nothing), so a re-added entry does not read as
// the full message.
const PENDING_FOLLOW_UP_TRUNCATION_MARKER = '\n[... message truncated]'

/**
 * #9802: the `{ id, text }` follow-ups of a session's outgoing queue, bounded for the state
 * file. Applied on write and again on read (the file is untrusted): anything that is not an
 * array of objects with a 1 to 128 character string id and a string text is dropped, an id
 * is kept once, the text is cut to a length with a visible marker, and the list is capped. An empty
 * text is kept (a prompt with no text, such as an attachment only): the entry is still marked
 * not sent, but it is never re-added as a blank bubble (see {@link SessionMessageHistory#markRestoredFollowUpNotSent}).
 * @param {unknown} raw
 * @returns {Array<{ id: string, text: string }>}
 */
function boundedPendingFollowUps(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (out.length >= PENDING_FOLLOW_UPS_MAX) break
    if (!item || typeof item !== 'object') continue
    const { id, text } = item
    if (typeof id !== 'string' || id.length < 1 || id.length > PENDING_FOLLOW_UP_ID_MAX || seen.has(id)) continue
    if (typeof text !== 'string') continue
    seen.add(id)
    out.push({
      id,
      text: text.length > PENDING_FOLLOW_UP_TEXT_MAX
        ? text.slice(0, PENDING_FOLLOW_UP_TEXT_MAX - PENDING_FOLLOW_UP_TRUNCATION_MARKER.length) + PENDING_FOLLOW_UP_TRUNCATION_MARKER
        : text,
    })
  }
  return out
}

/**
 * #9802: a saved payload that is archived without being restored (a stale session, a
 * discarded or expired failed restore) never reaches the live restore that reports its
 * pending follow-ups, and its history would read them as sent (and a continuation would
 * hand their text to the provider). Returns the payload with each marked not sent
 * (re-adding one trimmed from the history) and the field removed. Pure: `saved` is not
 * changed, so a failed archive keeps the original for the retry. Returns `saved` itself
 * when it holds none.
 * #10063: `reason` is `daemon_restarted` for a payload read from the state file (the daemon
 * stopped with the follow-up queued); a session closed live passes `start_failed`.
 * @param {object} saved
 * @param {string} [reason]
 * @returns {object}
 */
function withPendingFollowUpsMarked(saved, reason = NOT_SENT_DAEMON_RESTARTED) {
  const pending = boundedPendingFollowUps(saved?.pendingFollowUps)
  if (pending.length === 0) return saved
  const history = Array.isArray(saved.history) ? saved.history.map((e) => (e && typeof e === 'object' ? { ...e } : e)) : []
  const counter = { _inputAttemptSeq: inputAttemptSequence(saved.inputAttemptSeq, history) }
  for (const { id, text } of pending) {
    const attempt = allocateInputAttempt(counter)
    if (SessionMessageHistory.markHeldFollowUp(history, id, reason, attempt) !== 'missing') continue
    // Server-assigned queue entries without history were internal wakes, not user input.
    if (isServerAssignedMessageId(id)) continue
    // #10063: no text to show (a prompt with no text): nothing to re-add, never a blank bubble.
    if (text.length === 0) continue
    history.push({ type: 'message', messageType: 'user_input', content: text, timestamp: Date.now(), messageId: id, notSentReason: reason, attempt })
  }
  const { pendingFollowUps: _consumed, ...rest } = saved
  return { ...rest, history, inputAttemptSeq: counter._inputAttemptSeq }
}

/**
 * Session events `_wireSessionEvents` forwards to clients as transient frames
 * (not recorded, not replayed), beside each provider's own `customEvents`.
 * Exported so the #8743 provider-activity classification can be checked against
 * this list instead of a copy of it.
 */
export const BUILTIN_TRANSIENT_SESSION_EVENTS = Object.freeze(['permission_request', 'permission_resolved', 'permission_expired', 'agent_spawned', 'agent_completed', 'agent_event', 'plan_started', 'plan_ready', 'mcp_servers', 'skill_changed', 'skill_trust_request', 'skill_trust_granted', 'inactivity_warning', 'background_work_changed', 'stopped', 'activity_delta', 'activity_snapshot', 'message_queued', 'message_dequeued', 'busy_cleared', 'thinking_level_changed'])

function ownsDeclarationEvent(entry, data) {
  if (entry?.session?.constructor?.declarationTurnOwnership !== true) return true
  return typeof entry._declarationTurnId === 'string' && data?.declarationTurnId === entry._declarationTurnId
}

function sessionHasCanonicalResponses(session) {
  return session?.constructor?.canonicalAssistantResponses === true
}

const log = createLogger('session-manager')
// These providers forward Claude's conversation-running total_cost_usd.
// BYOK and other providers already report per-turn costs, including credits.
const RUNNING_COST_PROVIDERS = new Set(['claude-sdk', 'claude-cli', 'docker-sdk', 'docker-cli', 'docker'])

// Restore and Take over share the same price boundary. Old snapshots held
// raw totals in history. A newer explicit null means the price was cleared.
function savedCostBaseline(saved, provider) {
  let cost = saved.lastReportedCost
  if (!Object.hasOwn(saved, 'lastReportedCost') && RUNNING_COST_PROVIDERS.has(provider) && Array.isArray(saved.history)) {
    // A rejection ends the old conversation even if a new locator was saved.
    // Never infer a provider total from lifetime spend or newer delta history.
    for (let i = saved.history.length - 1; i >= 0; i--) {
      const event = saved.history[i]
      if (event?.code === 'resume_unknown' || event?.attemptedResumeId) break
      if (event?.type === 'result' && Number.isFinite(event.cost)) {
        cost = event.cost
        break
      }
    }
  }
  if (!Number.isFinite(cost)) return null
  return { cost, conversationId: saved.lastReportedCostSessionId || saved.sdkSessionId || null }
}

function savedBillingRecord(first) {
  if (!first || typeof first !== 'object') return null
  return {
    source: cleanLabel(first.source),
    billingClass: Object.values(BILLING_CLASSES).includes(first.billingClass) ? first.billingClass : null,
    monthlyAmbiguous: first.monthlyAmbiguous === true,
  }
}

function collectConversationAccounting(accounting, saved) {
  const { conversationId } = accounting
  const baseline = savedCostBaseline(saved, saved.provider)
  if (typeof baseline?.conversationId === 'string' && baseline.conversationId.toLowerCase() === conversationId) {
    accounting.cost ??= baseline.cost
  }
  const records = saved.billingByConversation
  const key = records && Object.keys(records).find(id => id.toLowerCase() === conversationId)
  if (!key) return
  // A retained exclusion survives even if the matching price is elsewhere.
  const billing = savedBillingRecord(records[key])
  if (!accounting.billing || billing?.monthlyAmbiguous) accounting.billing = billing
}

/**
 * The state file a SessionManager falls back to when no `stateFilePath` is
 * injected — i.e. what the running daemon uses (server-cli.js passes none).
 *
 * Exported so the schedule CLI's drift guard can assert that its registry and
 * the daemon's resolve to the same place without constructing a SessionManager
 * (tests/schedule-cli.test.js). A `const` here would be frozen at import; see
 * config-dir.js for why that is the whole of #7052.
 */
export function defaultStateFile() {
  return configPath('session-state.json')
}
// #9541: what a taken-over conversation's seeded history may weigh. The ring keeps
// this many slots free for the session's own new turns (half of a small ring); a
// reply or prompt longer than EARLIER_TURN_TEXT_MAX is cut with a marker, and a tool
// call's input goes through sanitizeToolInput (its own 10 KB cap, as a live one does).
// A tool call costs two ring slots (start and result). Together they bound the
// persisted seed well under the 50 KB per entry the state file's own cap would allow.
// The `subtype` the two notes carry (message-wire.js forwards it; store-core's `isEarlierHistoryNote` reads it).
const EARLIER_HISTORY_SUBTYPE = 'earlier_history'
const EARLIER_TURNS_NEW_TURN_ROOM = 250
const EARLIER_TURN_TEXT_MAX = 16 * 1024
// The result text every seeded tool call carries: the transcript slice keeps the call, not what it returned.
const EARLIER_TOOL_RESULT_TEXT = 'The result of this earlier call is not shown here.'
function clipEarlierText(text) {
  return text.length > EARLIER_TURN_TEXT_MAX ? `${text.slice(0, EARLIER_TURN_TEXT_MAX)}[truncated]` : text
}
/**
 * The one Claude transcript read: resolved inside the provider store with
 * real-path containment and the file's identity, then admitted through the
 * shared limiter with the opened descriptor checked. Shared by the full-history
 * replay and the takeover seed, so both report the same caps from one place.
 *
 * Throws `ReadLimitError` (too many reads in flight) as is, and any resolve
 * refusal as an Error carrying the resolver's `code` as `transcriptCode`.
 *
 * @param {object} p
 * @param {string} p.conversationId
 * @param {string|null} [p.cwd]
 * @param {Array<{provider: string, projectsDir: string}>} [p.sources] - the provider-tagged roots
 * @param {{ clientKey?: string, restricted?: boolean, signal?: AbortSignal }} [p.readOpts]
 * @returns {Promise<{ messages: Array<object>, truncated: boolean }>}
 */
async function readClaudeTranscriptSlice({ conversationId, cwd, sources, readOpts = {} }) {
  const src = resolveTranscriptSource({ provider: 'claude', conversationId, cwd, ...(sources ? { sources } : {}) })
  if (!src.ok) throw Object.assign(new Error(src.reason), { transcriptCode: src.code })
  return readConversationHistoryWithMetaAsync(src.path, undefined, {
    expectedIdentity: src.identity,
    clientKey: readOpts.clientKey,
    restricted: readOpts.restricted,
    signal: readOpts.signal,
  })
}

// #5982 — grace before auto-removing an exited user-shell session, so a live
// viewer sees the "[shell exited]" marker before the session vanishes.
const AUTO_REMOVE_ON_EXIT_DELAY_MS = 1500

// #8348 -- how many permission prompts SessionManager remembers (tool and
// description, by requestId) while they are open, so the outcome can be recorded
// when they end. A prompt leaves the registry the moment its outcome is recorded;
// the cap only bounds prompts that never end (a session that dies with one open).
const MAX_TRACKED_PERMISSION_REQUESTS = 256

/**
 * Zero-initialized cumulative usage record (#4072). Lives on the session
 * entry; increments on every priced `result` event. Field names are
 * camelCase here even though the SDK delivers snake_case usage — the
 * client-facing API (`session_usage` event, `listSessions()` snapshot)
 * uses camelCase to match chroxy's protocol convention.
 */
function makeZeroCumulativeUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    turnsBilled: 0,
  }
}

/**
 * Base error class for session management operations.
 */
export class SessionError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'SessionError'
    this.code = code
  }
}

export { normalizeSessionLimit, formatSessionCount }

/**
 * Thrown when maximum session limit is reached.
 */
export class SessionLimitError extends SessionError {
  constructor(maxSessions) {
    super(`Maximum sessions (${maxSessions}) reached`, 'SESSION_LIMIT_REACHED')
    this.name = 'SessionLimitError'
    this.maxSessions = maxSessions
  }
}

/**
 * Thrown when session directory validation fails.
 */
export class SessionDirectoryError extends SessionError {
  constructor(message, path) {
    super(message, 'INVALID_DIRECTORY')
    this.name = 'SessionDirectoryError'
    this.path = path
  }
}

/**
 * #5985 (epic #5982): thrown when a `user-shell` session is requested but the
 * server has not opted in (`userShell.enabled !== true`). Secure-by-default —
 * a user shell is arbitrary code execution on the dev machine, so it is off
 * until an explicit local config edit enables it.
 */
export class UserShellDisabledError extends SessionError {
  constructor() {
    super(
      'User-shell sessions are disabled on this server. To enable, set userShell.enabled:true in the server config file (requires local filesystem access). Default is disabled for security.',
      'USER_SHELL_DISABLED'
    )
    this.name = 'UserShellDisabledError'
  }
}

/**
 * Thrown when worktree creation fails (e.g. non-git directory).
 */
export class WorktreeError extends SessionError {
  constructor(message) {
    super(message, 'WORKTREE_ERROR')
    this.name = 'WorktreeError'
  }
}

/**
 * Thrown when an initial session model is not valid for the selected provider.
 */
export class ProviderModelNotSupportedError extends SessionError {
  constructor({ provider, model, supported }) {
    const suffix = Array.isArray(supported) && supported.length > 0
      ? ` Supported models: ${supported.join(', ')}.`
      : ''
    super(`Model '${model}' is not supported by provider '${provider}'.${suffix}`, 'MODEL_NOT_SUPPORTED_BY_PROVIDER')
    this.name = 'ProviderModelNotSupportedError'
    this.provider = provider
    this.model = model
    this.supported = supported || []
  }
}

// Keep the original provider error (including its type and code) when writable.
function startFailureWithWorktree(err, hint) {
  const message = `${err?.message || String(err)}\n${hint}`
  if (err instanceof Error) {
    try {
      err.message = message
      if (err.message === message) return err
    } catch { /* Read-only error: preserve the cause instead. */ }
  }
  const failure = new Error(message, { cause: err })
  if (err?.code != null) failure.code = err.code
  return failure
}

/**
 * Default base directory for session worktrees.
 * @type {string}
 */
function defaultWorktreeBase() {
  return configPath('worktrees')
}

/**
 * Manages the lifecycle of multiple CLI sessions.
 *
 * Events emitted:
 *   session_event     { sessionId, event, data }   — proxied from each session
 *     Events: ready, stream_start, stream_delta, stream_end, message, tool_start, result, error
 *   session_created   { sessionId, name, cwd }
 *   session_destroyed { sessionId }
 *   session_updated   { sessionId, name }
 *   session_warning   { sessionId, name, reason, message, remainingMs } — session nearing idle timeout
 *   session_timeout   { sessionId, name, idleMs } — session destroyed due to idle timeout
 *   session_restore_failed { sessionId, name, provider, cwd, model, permissionMode, errorCode, errorMessage, originalHistoryPreserved, historyLength }
 *     — emitted when a session in the persisted state file fails to restore (e.g. missing env var).
 *       History on disk is preserved so the user can retry after fixing the underlying issue.
 *   session_create_failed { sessionId, name, provider, cwd, model, errorCode, errorMessage } — #5731 T6:
 *     a FRESH session whose async provider start() rejected (e.g. claude-tui's PTY failed to spawn).
 *     The session is fully destroyed (no history to preserve); this carries the reason so the
 *     forwarder can surface a `session_error` toast before the `session_destroyed` lands.
 *   session_persist_failed { sessionId, name } — #5701: a synchronous flush of a
 *     session-list mutation (create/rename/destroy) failed to write to disk
 *     (disk full / locked file / read-only home), so the change may be lost on
 *     restart. Observable signal; a client-facing surface is a follow-up.
 */

// Re-export formatIdleDuration from SessionTimeoutManager for backward compatibility
export { formatIdleDuration }

// Re-export preflight errors so call sites that catch createSession() failures
// can detect/branch on PROVIDER_BINARY_NOT_FOUND / PROVIDER_BINARY_QUARANTINED /
// PROVIDER_BINARY_PROVENANCE / PROVIDER_BINARY_UNSUPPORTED / PROVIDER_BINARY_VERSION /
// PROVIDER_CREDENTIAL_MISSING without taking a separate dependency on utils/preflight.js.
export { ProviderBinaryNotFoundError, ProviderBinaryQuarantinedError, ProviderBinaryProvenanceError, ProviderBinaryUnsupportedError, ProviderBinaryVersionError, ProviderCredentialMissingError }
export { UnsupportedPermissionModeError }

/**
 * @typedef {Object} SessionManagerConfig
 *
 * Server identity
 * @property {number}  [port]                    - Server port (used in push notification metadata)
 * @property {string}  [apiToken]                - API token for authentication
 *
 * Session defaults
 * @property {number|null} [maxSessions=null]    - Maximum concurrent sessions; omitted/null/0 = no limit
 * @property {string}  [defaultCwd]              - Default working directory (falls back to process.cwd())
 * @property {string}  [defaultModel]            - Default Claude model identifier
 * @property {string|function} [defaultPermissionMode='approve'] - Mode or host preference reader
 * @property {boolean} [autoPermissionModeAllowed=true] - Daemon's Auto opt-in, supplied at startup
 * @property {boolean} [defaultSkipPermissions=false] - Default for `skipPermissions` on
 *                                                       createSession() — used to seed the
 *                                                       auto-created Default session at boot
 *                                                       when the server was launched with
 *                                                       `chroxy start --dangerously-skip-permissions`
 *                                                       (#4209). TUI-only at the spawn site;
 *                                                       other providers ignore it harmlessly.
 * @property {string}  [providerType='claude-sdk'] - Provider type from providers.js registry
 *
 * Session behavior
 * @property {string}  [sessionTimeout]          - Idle timeout duration string (e.g. '30m', '2h'), parsed by parseDuration()
 * @property {number}  [maxToolInput]            - Max characters for tool input display
 * @property {Array}   [transforms=[]]           - Message transform functions
 * @property {object}  [sandbox]                 - SDK sandbox settings for lightweight isolation
 * @property {number}  [costBudget]              - Per-session cost budget in dollars (e.g. 5.00).
 *                                                  Applied independently to each session; not a shared/global pool.
 *
 * State persistence
 * @property {string}  [stateFilePath]           - Path to session state JSON file (default: ~/.chroxy/session-state.json)
 * @property {number}  [stateTtlMs]              - Max age of persisted state before discard (default: 24 hours)
 * @property {number}  [persistDebounceMs=2000]  - Debounce interval for state file writes
 * @property {number}  [persistMaxWaitMs=10000]  - Max time a continuous stream of appends may postpone a state write (#8954)
 *
 * Message history
 * @property {number}  [maxMessages=1000]        - Max history messages per session (alias: maxHistory)
 * @property {number}  [maxHistory]              - Legacy alias for maxMessages
 */

// #6944 / #6952 review: process-lifetime dedup for the general unknown-ctor-opt
// warning below — keyed by the unrecognized option name so a given typo warns
// at most once no matter how many SessionManager instances get constructed.
// Module-level (not per-instance) is intentional: the warning is a one-time
// "you have a bug" signal, not per-instance telemetry.
const warnedUnknownCtorOptKeys = new Set()

/**
 * #2954 — how long a failed-restore entry is kept so the operator can act on it
 * (and how long its history is preserved on disk). ONE definition: both
 * `_pruneStaleFailedRestores` and the #7627 stale-entry sweep in `restoreState`
 * bound against this, and a second copy is exactly how the 24h session filter
 * came to silently override it.
 */
const FAILED_RESTORE_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
// #8858 — cap on the error message persisted in a parked entry's `failedRestore` marker
const FAILED_RESTORE_MARKER_MAX_MESSAGE = 500
/**
 * #9927 — restore failure codes no Retry can ever fix, so "discard all" may drop
 * them in bulk. A Codex session parked without a native locator (#8860) is the one
 * known case: the fail-closed resume refuses it on every attempt.
 */
const UNRECOVERABLE_RESTORE_CODES = new Set(['CODEX_NATIVE_LOCATOR_MISSING'])
/**
 * #9927 — how many parked entries one `discard all: true` archives. Each archive
 * is a synchronous gzip plus an fsync'd write on the event loop, so a large
 * backlog is worked through over repeated calls (the result's `remaining`).
 */
const DISCARD_ALL_BATCH = 25
// Besides the count cap, a bulk discard stops STARTING archive work once this
// long has passed in the call (each archive is a synchronous gzip + write), so
// one call cannot stall the event loop for the whole batch. At least one entry
// is always attempted; the rest are reported in `remaining`.
const DISCARD_ALL_BUDGET_MS = 250
/**
 * #8861 — how long `retryFailedRestore` waits for the provider's async start()
 * to settle before it reports `ok: true` anyway. Long enough for a Codex
 * thread/resume refusal or a claude-tui PTY death (seconds), short enough that a
 * provider which never settles cannot leave the operator's Retry button spinning.
 */
const RETRY_RESTORE_SETTLE_TIMEOUT_MS = 30 * 1000
// #8866: how long an unsettled claim on a new-thread seed excludes a second input.
const CONTINUATION_CLAIM_TTL_MS = 2 * 60 * 1000
/**
 * #8876 — how long a provider's async start() may stay unsettled before
 * `createSession` treats it as failed. Without a bound, a start() that never
 * settles leaves the session listed `starting` forever.
 *
 * Measured 2026-10-31: claude-tui's whole start (createSession -> warmup done)
 * over 96 real daemon starts was median 1.1 s, p90 15.1 s, max 15.5 s — its
 * warmup wait is itself capped at `SPAWN_WARMUP_MAX_MS` (15 s) and then
 * proceeds. Codex app-server cold start was 0.2-0.9 s over 3 runs; it has no
 * internal startup timeout, which is the wedge this covers. 60 s is ~4x the
 * slowest healthy start observed. The measured starts were mostly one at a
 * time; a boot restore starts every session at once, but claude-tui's start is
 * bounded by its own caps (auth probe 5 s, hook-dir fs ops 2 s each, warmup
 * 15 s), so a loaded boot still fits well inside the deadline.
 *
 * A provider class may override via `static get startDeadlineMs()` (a positive
 * number, or `null` for no deadline). Interaction: `retryFailedRestore` reports
 * `pending` after its own 30 s settle wait (`RETRY_RESTORE_SETTLE_TIMEOUT_MS`),
 * and a deadline failure then arrives as `session_restore_failed` like any
 * other rejection.
 */
export const PROVIDER_START_DEADLINE_MS = 60 * 1000

/**
 * #8876 — resolve the start deadline for a provider instance. `undefined` ->
 * the default; `null` -> no deadline; a finite number > 0 -> that value;
 * anything else -> the default.
 */
function providerStartDeadlineMs(session) {
  const declared = session?.constructor?.startDeadlineMs
  if (declared === undefined) return PROVIDER_START_DEADLINE_MS
  if (declared === null) return null
  if (typeof declared === 'number' && Number.isFinite(declared) && declared > 0) return declared
  return PROVIDER_START_DEADLINE_MS
}
/**
 * #8348: the history outcome for a session's `permission_resolved` /
 * `permission_expired` event, or null when it is not a permission prompt's end
 * (an AskUserQuestion's resolution carries a `toolUseId`, not a `requestId`).
 *
 * `permission_resolved` also fires for prompts that ended with NO decision: the
 * in-process providers resolve a timed-out, stopped or cleared prompt as a deny
 * and say so only in `reason`. Those are `expired` (the tool call was dropped),
 * not `denied` (nobody refused it) -- the distinction #8256 asks the clients for.
 * A prompt the user cancelled with Stop (`reason: 'stopped'`) is `stopped`, not
 * `expired`: nothing timed out, the person ended the turn (#8374). `aborted` is
 * every OTHER abort of the turn's controller (a stalled stream, a dead provider
 * process, a teardown) and stays `expired`.
 *
 * One system-made deny is recorded as `denied`, not `expired`: switching a session
 * to auto mode while an MCP trust prompt is open resolves that prompt with
 * `reason: 'auto_mode_mcp_trust_bypass'` and `decision: 'deny'`. The daemon
 * refused the server spawn on purpose (trust is never granted by a bypass), so
 * that is a refusal rather than a prompt that simply ran out.
 *
 * @param {'permission_resolved'|'permission_expired'} event
 * @param {object} data
 * @returns {'allowed'|'denied'|'expired'|'stopped'|null}
 */
function permissionOutcomeForEvent(event, data) {
  if (!data || typeof data.requestId !== 'string' || !data.requestId) return null
  if (event === 'permission_expired') return 'expired'
  // #8952: one table (`PERMISSION_NO_DECISION_REASON_OUTCOMES`) shared with the clients.
  const noDecision = permissionOutcomeForReason(data.reason)
  if (noDecision) return noDecision
  return data.decision === 'deny' ? 'denied' : 'allowed'
}

/**
 * #8348: the description the transcript keeps for a permission prompt.
 *
 * In order:
 *   1. an AskUserQuestion prompt names the question that was asked;
 *   2. `recordDescription`, the identifying field of the RAW input (command,
 *      file_path, ...) that the producer read before the input was shortened for
 *      broadcast and already redacted. A large input is broadcast as a truncation
 *      wrapper that has lost those fields, so only the producer can supply it;
 *   3. the SANITIZED input, serialized: values under sensitive keys are masked in
 *      it. The truncation wrapper is never serialized: it carries nothing worth
 *      showing;
 *   4. the producer's description, only when there is no input at all.
 *
 * @param {string|undefined} tool
 * @param {string|undefined} description
 * @param {object|undefined} input the sanitized tool input
 * @param {string|undefined} recordDescription
 * @returns {string}
 */
function describePermissionForOutcome(tool, description, input, recordDescription) {
  if (tool === 'AskUserQuestion') {
    const first = Array.isArray(input?.questions) ? input.questions[0] : null
    const question = first && typeof first.question === 'string' ? first.question.trim() : ''
    if (question) return question
  }
  if (typeof recordDescription === 'string' && recordDescription.length > 0) return recordDescription
  const fallback = typeof description === 'string' ? description : ''
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fallback
  if (input._truncated === true) return ''
  const named = input.description || input.command || input.file_path || input.pattern || input.query
  const source = named
    || (Object.keys(input).length > 0 ? JSON.stringify(input) : fallback)
  return String(source)
}

/**
 * #8348: fold the daemon's saved permission outcomes into a provider-transcript
 * (JSONL) rebuild.
 *
 * A permission outcome is recorded only by the daemon, so it exists in the ring
 * buffer and the state file and never in the provider's own transcript. "Sync
 * Full History" replaces the client's transcript with the JSONL slice; without
 * this the outcome records a session switch just showed would be erased by it.
 *
 * Ordered by timestamp into the slice (an outcome lands after any entry with the
 * same or an earlier time), one per requestId, and, when the slice is the
 * truncated tail of a longer transcript, only those no older than its first
 * entry: an outcome for a call outside the window would sit at the top with
 * nothing around it.
 *
 * The copies carry NO `_seq`. The full-history handler derives the reconnect
 * cursor from the entries it sends, and a ring seq on an entry of a JSONL slice
 * would advertise a cursor the client never received, stranding it on the lossy
 * rebuild (#7484). Returns the input slice itself when there is nothing to add.
 *
 * #9795: a follow-up a Stop discarded (a user message marked `notSentReason`) is kept
 * the same way: the provider never received it, so its transcript has no row for it.
 *
 * @param {Array} transcript the JSONL entries
 * @param {Array} ring the session's ring-buffer history
 * @param {boolean} truncated whether the slice is a truncated tail
 * @returns {Array}
 */
export function withRetainedPermissionOutcomes(transcript, ring, truncated) {
  const seen = new Set()
  let outcomes = []
  for (const entry of ring) {
    // #8259: an interrupted turn's marker is daemon-written too (the provider's own
    // transcript never saw the turn end), so it is retained the same way. #9241: so
    // is the marker for a turn the user stopped before any reply.
    // #9795: a follow-up a Stop discarded is a daemon-written outcome too: the provider
    // never received it, so its transcript has no trace of it.
    if (entry && entry.type === 'message' && entry.messageType === 'user_input'
      && typeof entry.notSentReason === 'string' && entry.notSentReason.length > 0) {
      // #9824: a follow-up the person cancelled or edited by hand is not an outcome to keep.
      if (entry.notSentReason === 'cancelled') continue
      const notSentKey = `not-sent:${entry.messageId ?? entry.timestamp}`
      if (!seen.has(notSentKey)) {
        seen.add(notSentKey)
        const { _seq: _notSentSeq, ...notSentCopy } = entry
        outcomes.push(notSentCopy)
      }
      continue
    }
    const markerOutcome = !!entry && entry.type === 'result'
      && (entry.turnOutcome === 'interrupted' || entry.turnOutcome === 'stopped_before_output')
      ? entry.turnOutcome
      : null
    if (!entry || (entry.type !== 'permission_outcome' && !markerOutcome)) continue
    // A marker's identity is (outcome, timestamp), the same pair the clients dedupe on. Two
    // markers of one outcome stamped in the SAME millisecond collapse to one; a session runs
    // one turn at a time, so that needs two turns to end inside a millisecond.
    const key = markerOutcome ? `${markerOutcome}:${entry.timestamp}` : entry.requestId
    if (seen.has(key)) continue
    seen.add(key)
    const { _seq: _ringSeq, ...copy } = entry
    outcomes.push(copy)
  }
  if (outcomes.length === 0) return transcript
  const first = transcript[0]?.timestamp
  if (truncated && typeof first === 'number') {
    outcomes = outcomes.filter((o) => typeof o.timestamp === 'number' && o.timestamp >= first)
  }
  const merged = []
  let next = 0
  for (const entry of transcript) {
    while (next < outcomes.length && outcomes[next].timestamp < entry.timestamp) merged.push(outcomes[next++])
    merged.push(entry)
  }
  while (next < outcomes.length) merged.push(outcomes[next++])
  return merged
}

export class SessionManager extends EventEmitter {
  /**
   * @param {SessionManagerConfig} opts
   */
  constructor(opts = {}) {
    super()

    // #6952 review: destructure the raw `opts` object here (instead of in the
    // parameter list) so `opts` itself stays addressable below — needed to
    // tell "providerType explicitly passed" apart from "providerType defaulted"
    // (see providerTypeIsExplicit) without a parallel hand-maintained key list.
    // `let` (not `const`): parameter destructuring made every one of these an
    // independently mutable local binding, and `providerType` in particular is
    // reassigned below when the `provider` alias resolves onto it — a `const`
    // destructure would throw "Assignment to constant variable" at that point.
    let {
    // Server identity
    port,
    apiToken,

    // Session defaults
    maxSessions = null,
    defaultCwd,
    defaultModel,
    defaultPermissionMode,
    autoPermissionModeAllowed = true,
    // #4209: opt-in default for skipPermissions on the auto-created Default
    // session and for any createSession() call that omits the field. Plumbed
    // through from `chroxy start --dangerously-skip-permissions` so the
    // TUI session boots already in unmediated mode without requiring the
    // dashboard checkbox round-trip.
    defaultSkipPermissions = false,
    // #5985 (epic #5982): gate for the embedded user-shell terminal. When false
    // (default — secure-by-default), createSession rejects a `user-shell`
    // provider with UserShellDisabledError. Wired from `isUserShellEnabled(config)`
    // in server-cli. Enforced HERE (not in the WS handler) so it covers every
    // spawn path — WS create, restoreState, and any internal caller — per the
    // #5985 swarm-audit C3 finding.
    userShellEnabled = false,
    // Server-only opt-in, forwarded independently of per-session settings.
    allowDevcontainerCompose = false,
    allowDevcontainerBuild = false,
    // #9808: when true (default), a session whose turn ended with background work
    // stopped (`setBackgroundStopFollowupHandler`) gets ONE daemon-authored turn
    // saying so. Wired from `sessionCi.wakeOnBackgroundStop` in server-cli.
    backgroundStopFollowup = true,
    // #6378: provider names that opt OUT of static model-allowlist validation
    // at create time (config.providers.allowAnyModel) — an unlisted-but-API-
    // valid model id passes through verbatim instead of throwing
    // ProviderModelNotSupportedError, so a new model needs no release. A Set of
    // strings; wired from `getAllowAnyModelProviders(config)` in server-cli.
    // Default empty → OFF (strict validation, the secure default).
    allowAnyModelProviders = new Set(),
    // #6276 test seam: inject {isAlive, commOf, kill} for the boot-time
    // orphan-shell reaper so the reap+audit path is exercisable without
    // signalling a real process. Undefined in production → the reaper uses its
    // own defaults (process.kill / ps).
    userShellReapSeams = undefined,
    // Shadowed in production (server-cli.js always passes providerType
    // explicitly), but kept on the single source of truth so the fallback
    // can't silently diverge from the server's default (#5819).
    providerType = DEFAULT_PROVIDER,
    agentConnections = [],
    agentConnectionDeps = {},

    // Session behavior
    sessionTimeout,
    maxToolInput,
    transforms,
    sandbox,
    costBudget,
    // #4075: per-session "you've spent $X" soft warning. Distinct from
    // `costBudget` (which hard-blocks at the cap). Fires once per session
    // per crossing; subscription-billed providers never trigger it
    // because their cumulativeUsage.costUsd stays at 0.
    // Default: 5.00 (USD). Set to 0 to DISABLE. Omitting the field, or
    // passing null/undefined/NaN/Infinity/negative, falls back to the
    // 5.00 default (see _normalizeCostThreshold).
    costThresholdUsd,
    // #5665: the `billing` config block (creditTier / monthlyCreditBudgetUsd /
    // budgetWarningPercent) driving the monthly programmatic-credit meter.
    billing,
    maxSkillBytes,
    maxTotalSkillBytes,
    providerSkillAllowlist,
    trustMismatchMode,
    resultTimeoutMs,
    // #3899: HARD-cap inactivity timeout (ms). Forwarded to providers via
    // providerOpts. null = use BaseSession's DEFAULT_HARD_TIMEOUT_MS (2h).
    hardTimeoutMs,
    // #4467: stream-stall recovery timeout (ms). Forwarded via providerOpts.
    // null = use BaseSession's DEFAULT_STREAM_STALL_TIMEOUT_MS (5min).
    streamStallTimeoutMs,
    // #5288: background-shell HARD-quiesce window (ms). Forwarded via
    // providerOpts. null = use BaseSession's BACKGROUND_SHELL_HARD_QUIESCE_MS
    // (4h); 0 disables hard-reaping (advisory-only, #5247 behaviour).
    backgroundShellHardQuiesceMs,
    // #4601: per-provider override map for streamStallTimeoutMs. Keys are
    // provider ids (e.g. 'codex', 'gemini'); values are stall windows in
    // ms (or 0 to disable for that provider). When a session is created
    // for a provider listed here, that entry wins over the global
    // `streamStallTimeoutMs`; otherwise the global value (or BaseSession
    // default) applies. Each entry is validated with the same allowZero
    // + MAX_SANE_DURATION_MS ceiling as `streamStallTimeoutMs` — bogus
    // entries are dropped (with a warn) and the call falls through to
    // the global value, so a single mis-typed entry can't silently
    // produce a >24h timer.
    providerStreamStallTimeoutMs,
    // #4482: per-MCP-call timeout (ms). Forwarded via providerOpts to
    // byok-session, which threads it into MCPFleet.callTool. null = use
    // byok-mcp-client's DEFAULT_TOOL_CALL_TIMEOUT_MS (30s).
    mcpToolCallTimeoutMs,
    // #4456: wall-clock cap on MCPFleet.start() (ms). Forwarded via
    // providerOpts to byok-session, which threads it into the MCPFleet
    // constructor. null = use byok-mcp-fleet's DEFAULT_FLEET_START_CAP_MS
    // (1500ms). Bounds the worst-case session-start latency on a broken
    // MCP config — see byok-mcp-fleet.MCPFleet.start() for the trade-off.
    mcpStartCapMs,

    // Naming of sessions created without a name: 'project' ("<project> <n>", kept in a
    // durable store beside the state file) or 'legacy' ("Session <n>"). The manager's own
    // default is 'legacy' so every direct caller and test keeps today's names; the daemon
    // passes resolveSessionNaming(config) (default 'project'). `sessionNameAllocator` is an
    // injection point for tests.
    sessionNaming = 'legacy',
    sessionNameAllocator,

    // State persistence
    stateFilePath,
    stateTtlMs,
    persistDebounceMs = 2000,
    persistMaxWaitMs = 10_000,
    stateWriter,

    // Provider-neutral session archive: the chroxy-held history of a session
    // that leaves the live set (closed, idle-timed-out, stale at boot, or a
    // dismissed/expired failed restore) is kept in a compressed record so it
    // stays readable. `sessionArchive` is the daemon config block
    // (`{ enabled?, maxEntries?, maxAgeDays?, maxMegabytes? }`); the directory
    // sits next to the session-state file, so a test's temp stateFilePath keeps
    // it out of the real ~/.chroxy. Tests may inject `sessionArchiveStore`.
    sessionArchive,
    sessionArchiveStore,
    // Interval (ms) of the background archive retention sweep. Default 6h; a
    // test seam, not a config key. Non-positive / non-finite disables it.
    sessionArchivePruneIntervalMs = 6 * 60 * 60 * 1000,

    // #5554: per-skill usage recorder. Records which skills activate in each
    // session, powering the Control Room Skills tab's "previously used" surface.
    // Tests pass their own (temp-pathed) recorder; production wires a default
    // whose file sits next to the session-state file (so a temp stateFilePath
    // keeps the usage log out of the real ~/.chroxy too).
    skillsUsageRecorder,

    // #5553: trust ledger for repo-local session presets
    // (.chroxy/session.json). Tests pass their own temp-pathed store; production
    // wires a default whose file sits next to the session-state file so a temp
    // stateFilePath also redirects the ledger out of the real ~/.chroxy.
    presetTrustStore,
    // #5553: config path for the daemon-side preset override map. Tests point
    // this at a temp config.json; production uses the default ~/.chroxy/config.json.
    presetConfigPath,

    // #6858: opt-in provenance verification for spawned provider binaries.
    // `binaryProvenanceMode` ('off'|'warn'|'block') drives the SHA-256 pin
    // ledger; `binarySignatureGate` toggles the macOS `spctl` gate. Both wired
    // from `resolveBinaryProvenanceMode` / `isBinarySignatureGateEnabled` in
    // server-cli. Off by default → the gate is skipped and preflight behaviour is
    // identical to #6708. Tests pass their own temp-pathed `binaryProvenanceLedger`
    // (like presetTrustStore) so a temp stateFilePath keeps the ledger out of the
    // real ~/.chroxy.
    binaryProvenanceMode = 'off',
    binarySignatureGate = false,
    binaryProvenanceLedger,
    // #6771: durable per-project permission rule store (persistent "always
    // allow / deny"). Tests pass their own temp-pathed store; production wires a
    // default whose file (permission-rules.json) sits next to the session-state
    // file so a temp stateFilePath keeps it out of the real ~/.chroxy.
    permissionRuleStore,

    // #6862: durable scheduled-task registry (standing schedules that run on a
    // future/recurring cadence — SEPARATE from live session state and from the
    // intra-session ScheduleWakeup). Tests pass their own temp-pathed store;
    // production wires a default whose file (scheduled-tasks.json) sits next to
    // the session-state file so a temp stateFilePath keeps it out of the real
    // ~/.chroxy. No firing here — the engine is a sibling slice (#6865).
    scheduledTaskStore,

    // Message history
    maxMessages,
    maxHistory,

    // #6764: opt-in semantic session titles. When enabled, the first user turn's
    // auto-label is upgraded from a raw truncation to a short model-generated
    // title via a cheap one-shot (Haiku) call, fired at most once per session and
    // fully async (never blocks the turn). Wired from `isSemanticTitlesEnabled` /
    // `resolveSemanticTitleModel` in server-cli. `titleRunOneShot` is a test seam
    // that injects the model runner; production falls through to the SDK one-shot.
    semanticTitlesEnabled = false,
    semanticTitleModel = null,
    // #6764: hard timeout (ms) for the fire-and-forget one-shot title call. The
    // call MUST be abortable — a stalled provider stream otherwise leaves the
    // detached promise pending forever, retaining `this`, the first message, and
    // the sessionId (an unbounded per-session leak) and never tearing the one-shot
    // subprocess down. `_generateSemanticTitle` turns this into an
    // `AbortSignal.timeout(...)`; null → the DEFAULT_SEMANTIC_TITLE_TIMEOUT_MS.
    semanticTitleTimeoutMs = null,
    titleRunOneShot = null,
    // #8030: test seam. Overrides the provider class `verifyOneShotExecutable()`
    // re-verifies against (production default: `getProvider('claude-sdk')`) so
    // tests can point the one-shot binary gate at a fixture class instead of
    // spawning the real `claude` resolution.
    oneShotProviderClass = null,

    // #5859 (audit P1-7): opt-in boot-time sweep of orphaned chroxy session
    // worktrees (dirs under the worktree base whose session id is no longer
    // live). Off by default — server-cli enables it from config.worktreeGc.autoReap,
    // mirroring the agent-worktree reaper's opt-in. Always clean-tree-guarded.
    sweepOrphanWorktrees = false,

    // #7552: the EnvironmentManager, so a session created with an
    // `environmentId` is TAGGED onto that environment for its whole life and
    // untagged the moment it leaves `_sessions`. Null whenever container
    // environments are off (server-cli only constructs one when the feature is
    // enabled), and every use below is `?.`-guarded. The coupling is the one
    // `EnvironmentManager`'s own class doc already describes ("SessionManager
    // uses EnvironmentManager … when creating sessions with an environmentId").
    environmentManager = null,

    // #7601: proactive container-liveness poll. `containerInspect` is a
    // docker-agnostic `(containerId) => Promise<'running'|'gone'|'unknown'>`
    // seam (server-cli wires it to a DockerBackend via inspectContainerLiveness;
    // tests inject a fake). Null → the poll is not constructed, so a deployment
    // that never wired it simply never polls. `containerLivenessIntervalMs`
    // overrides the 30s default (tests drive it with fake timers).
    containerInspect = null,
    containerLivenessIntervalMs = undefined,

    // Test-only: skip preflight checks (binary + credential). Production must
    // leave this false so missing providers surface cleanly at createSession.
    skipPreflight = false,

    // #6944: object-rest captures every option key NOT destructured above.
    // The destructure itself is the single source of truth for "known" keys —
    // no parallel allow-list to drift. Anything landing here is a misnamed or
    // unrecognized ctor option; the guard below surfaces it instead of letting
    // it be silently swallowed (which is how `provider` — the createSession()
    // opt, not the ctor's `providerType` — fell through to a claude-tui PTY
    // spawn and hung CI, #6933).
    ...unknownCtorOpts
    } = opts

    // #6944: surface misnamed / unknown constructor options. Never throws — a
    // production caller must not crash on a friendly alias — but it refuses to
    // silently ignore a key.
    const unknownOptKeys = Object.keys(unknownCtorOpts)
    if (unknownOptKeys.length > 0) {
      // Targeted alias: `provider` is the classic typo for `providerType` (the
      // former is the createSession() option, the latter the ctor's). When only
      // `provider` was supplied as a usable string, map it onto `providerType`
      // so the caller gets the provider they intended rather than a silent
      // DEFAULT_PROVIDER spawn. If `providerType` was ALSO set
      // explicitly, or `provider` is not a usable string (undefined/null/''),
      // keep the resolved `providerType` and just warn that `provider` is
      // ignored — never overwrite a good default with a bad alias value.
      if (Object.prototype.hasOwnProperty.call(unknownCtorOpts, 'provider')) {
        const providerAlias = unknownCtorOpts.provider
        // #6952 review: explicitness must come from the ORIGINAL `opts` object,
        // not from comparing the (already-defaulted) `providerType` binding to
        // DEFAULT_PROVIDER. A caller passing BOTH `provider` and an explicit
        // `providerType` that happens to equal DEFAULT_PROVIDER (e.g.
        // `providerType: 'claude-tui'`) is indistinguishable from omitting
        // providerType entirely under the old check — the alias would
        // incorrectly win. `'providerType' in opts` reflects what the caller
        // actually passed, independent of its value.
        const providerTypeIsExplicit = Object.prototype.hasOwnProperty.call(opts, 'providerType')
        if (!providerTypeIsExplicit && typeof providerAlias === 'string' && providerAlias.length > 0) {
          log.warn(`SessionManager: 'provider' is not a constructor option — did you mean 'providerType'? Treating provider=${JSON.stringify(providerAlias)} as providerType (createSession() uses 'provider'; the constructor uses 'providerType').`)
          providerType = providerAlias
        } else {
          const reason = providerTypeIsExplicit
            ? `providerType=${JSON.stringify(providerType)} is already set`
            : `provider=${JSON.stringify(providerAlias)} is not a usable provider id`
          log.warn(`SessionManager: ignoring constructor option 'provider' (use 'providerType') — ${reason}.`)
        }
      }
      // The rest of the class: warn on any other unrecognized key. #6952 review:
      // this used to be gated on `process.env.NODE_ENV === 'test'`, but nothing
      // in the harness/CI ever sets NODE_ENV=test, so the safety net never fired
      // outside of someone manually exporting it — the whole-key-class catch
      // (e.g. `persistenceDebounceMs` typo'd for `persistDebounceMs`) was dead.
      // Always-on is safe for production: SessionManager's sole prod caller
      // (server-cli.js) constructs it from a fixed set of destructured keys, so
      // `unknownCtorOpts` is empty there and this never fires. The module-level
      // dedup Set bounds repeat warnings to once per distinct key for the life
      // of the process, so it can't spam a long-lived daemon log even if some
      // future caller does pass an unknown key repeatedly (e.g. in a loop).
      // CHROXY_DEBUG_CTOR_OPTS='1' bypasses the dedup for extra verbosity when
      // actively debugging a ctor-opt issue (every occurrence re-warns).
      const otherUnknown = unknownOptKeys.filter((k) => k !== 'provider')
      if (otherUnknown.length > 0) {
        const verbose = process.env.CHROXY_DEBUG_CTOR_OPTS === '1'
        const toWarn = verbose
          ? otherUnknown
          : otherUnknown.filter((k) => !warnedUnknownCtorOptKeys.has(k))
        if (toWarn.length > 0) {
          toWarn.forEach((k) => warnedUnknownCtorOptKeys.add(k))
          log.warn(`SessionManager: ignoring unrecognized constructor option(s): ${toWarn.join(', ')}. Check for a misnamed option.`)
        }
      }
    }

    // Server identity
    this._port = port || null
    this._apiToken = apiToken || null
    this._skipPreflight = skipPreflight
    // #8275: a new manager is a new daemon lifetime for the session-less model
    // refresh. destroyAll() latches it off for shutdown; a manager built later in
    // the same process (a test, an in-process restart) must be able to refresh.
    resumeClaudeModelRefresh()
    // Test seam: extra deps (queryFn, spawnFn, managedDir, now, ...) for that refresh.
    this._modelRefreshDeps = opts.modelRefreshDeps ?? null
    // #7552: null when container environments are disabled — every call site
    // is optional-chained rather than branched.
    this._environmentManager = environmentManager || null
    if (environmentManager) environmentManager.assertWorktreeAvailable = cwd => this._assertWorktreeNotReclaiming({ cwd, mount: true })

    // Session defaults
    // null = no limit (the default); a positive number is an opt-in cap.
    this.maxSessions = normalizeSessionLimit(maxSessions)
    this._defaultCwd = defaultCwd || process.cwd()
    this._defaultModel = defaultModel || null
    this._defaultPermissionMode = defaultPermissionMode || 'approve'
    this._autoPermissionModeAllowed = autoPermissionModeAllowed
    // #4209: coerced to a strict boolean so a non-boolean from config can't
    // partially enable the flag. Forwarded to providerOpts.skipPermissions
    // for every createSession() call that omits the field.
    this._defaultSkipPermissions = !!defaultSkipPermissions
    // #5985: strict `=== true` (not `!!`) so the fail-closed / no-coercion
    // contract holds at the SessionManager layer too — a direct caller passing
    // a truthy non-boolean (`'true'`, `1`) must NOT open the shell gate. Matches
    // isUserShellEnabled()'s strictness; production passes that helper's boolean.
    this._userShellEnabled = userShellEnabled === true
    this._allowDevcontainerCompose = allowDevcontainerCompose === true
    this._allowDevcontainerBuild = allowDevcontainerBuild === true
    this._backgroundStopFollowup = backgroundStopFollowup !== false
    // #6378: normalize to a Set so `.has()` is always safe even if a caller
    // passes undefined/null/array. Default = empty Set (strict validation).
    this._allowAnyModelProviders = allowAnyModelProviders instanceof Set
      ? allowAnyModelProviders
      : new Set(Array.isArray(allowAnyModelProviders) ? allowAnyModelProviders : [])
    this._userShellReapSeams = userShellReapSeams
    this._sweepOrphanWorktrees = !!sweepOrphanWorktrees
    this._providerType = providerType
    this._agentConnectionRegistry = new AgentConnectionRegistry({
      definitions: agentConnections,
      getProvider,
      ...agentConnectionDeps,
    })

    // Session behavior
    this._maxToolInput = maxToolInput || null
    this._transforms = transforms || []
    this._sandbox = sandbox || null
    // #3749: per-server inactivity timeout (ms) forwarded to providers
    // via providerOpts. null = use BaseSession's DEFAULT_RESULT_TIMEOUT_MS.
    //
    // #4509: the ceiling check inside `isOperatorTimeoutInRange` mirrors the
    // wire-side guard #4503 added to `ws-history.js sendPostAuthInfo`. An
    // operator typo (`CHROXY_RESULT_TIMEOUT_MS=99999999999`, extra digit)
    // would otherwise pass `Number.isFinite > 0` here and silently produce a
    // >24h internal inactivity timer; the helper instead falls back to null
    // (→ BaseSession default) and warns once.
    this._resultTimeoutMs =
      isOperatorTimeoutInRange(resultTimeoutMs, { name: 'resultTimeoutMs', log })
        ? resultTimeoutMs
        : null
    // #3899: same shape as resultTimeoutMs — null means "let BaseSession
    // use DEFAULT_HARD_TIMEOUT_MS (2h)"; a positive finite value (≤ ceiling)
    // flows through providerOpts to each session subclass.
    this._hardTimeoutMs =
      isOperatorTimeoutInRange(hardTimeoutMs, { name: 'hardTimeoutMs', log })
        ? hardTimeoutMs
        : null
    // #4467: 0 explicitly disables stream-stall recovery; null = use default;
    // positive finite value sets the recovery window. `allowZero: true` keeps
    // the explicit-disable behaviour intact while #4509's ceiling gate clamps
    // pathological over-24h values back to the default.
    this._streamStallTimeoutMs =
      isOperatorTimeoutInRange(streamStallTimeoutMs, { allowZero: true, name: 'streamStallTimeoutMs', log })
        ? streamStallTimeoutMs
        : null
    // #5288: background-shell hard-quiesce window. `allowZero: true` keeps 0 as
    // "disable hard-reaping"; null falls through to BaseSession's 4h default.
    // Same ceiling guard as the timeouts (over-24h falls back + warns).
    this._backgroundShellHardQuiesceMs =
      isOperatorTimeoutInRange(backgroundShellHardQuiesceMs, { allowZero: true, name: 'backgroundShellHardQuiesceMs', log })
        ? backgroundShellHardQuiesceMs
        : null
    // #4601: sanitise the per-provider override map at construction time —
    // each entry runs through the same `isOperatorTimeoutInRange` guard as
    // the global value (`allowZero: true` + 24h ceiling). Bad entries are
    // dropped and the warn log identifies which provider's entry was
    // ignored so an operator can correlate it back to their config.json
    // key path. Storing the SANITISED map means createSession() doesn't
    // have to re-validate on every session boot.
    this._providerStreamStallTimeoutMs = this._sanitizeProviderTimeoutMap(
      providerStreamStallTimeoutMs,
      { name: 'providerStreamStallTimeoutMs', allowZero: true },
    )
    // #4482: per-MCP-call timeout. Unlike streamStallTimeoutMs, 0 is not a
    // valid disable here — a 0-ms callTool timeout fires immediately. Only
    // positive finite values are accepted; null falls through to byok-mcp-
    // client's 30s default.
    // #4517: ceiling check via `isOperatorTimeoutInRange` (same as the three
    // sibling timeouts in #4509) — a typoed CHROXY_MCP_TOOL_CALL_TIMEOUT_MS
    // (extra digit / accidental exponent) falls back to null and warns.
    this._mcpToolCallTimeoutMs =
      isOperatorTimeoutInRange(mcpToolCallTimeoutMs, { name: 'mcpToolCallTimeoutMs', log })
        ? mcpToolCallTimeoutMs
        : null
    // #4456: same defensive shape as mcpToolCallTimeoutMs — only positive
    // finite values are forwarded; bogus values fall back to the fleet's
    // default cap. 0 is rejected (a 0 ms cap would fire before any
    // handshake could complete).
    this._mcpStartCapMs =
      Number.isFinite(mcpStartCapMs) && mcpStartCapMs > 0
        ? mcpStartCapMs
        : null
    this._costBudget = new CostBudgetManager({ budget: costBudget })
    // #4075: per-session crossing threshold. Stored as a runtime-mutable
    // field so the settings panel can update it without restarting the
    // server. Operators set this via setCostThresholdUsd() to pin the
    // soft warning point (default $5).
    this._costThresholdUsd = this._normalizeCostThreshold(costThresholdUsd, 5.00)
    // Skills size budgets (#3202). null = use loader defaults (32KB / 256KB).
    // Setting either to 0 in config disables that cap.
    this._maxSkillBytes = Number.isFinite(maxSkillBytes) ? maxSkillBytes : null
    this._maxTotalSkillBytes = Number.isFinite(maxTotalSkillBytes) ? maxTotalSkillBytes : null
    // Per-provider skill allowlist (#3207). Stored verbatim and forwarded
    // to BaseSession via providerOpts; the loader applies the gate after
    // the per-skill / per-budget filters so an out-of-allowlist skill is
    // dropped before its body reaches the prompt. `null` (or any
    // non-object) means "no allowlist configured" — keeps the legacy
    // permissive behaviour.
    this._providerSkillAllowlist = (
      providerSkillAllowlist && typeof providerSkillAllowlist === 'object' && !Array.isArray(providerSkillAllowlist)
    )
      ? providerSkillAllowlist
      : null
    // Skill content-hash trust mode (#3204). One of 'warn' / 'block' /
    // null. Null = trust check disabled (the loader skips hashing
    // entirely; behaviour identical to the pre-#3204 server). Operators
    // opt in via the `trustMismatchMode` config key. Tests that don't
    // pass this option keep the legacy no-op behaviour, so the default
    // trust file at ~/.chroxy/skills-trust.json is never touched
    // unless explicitly enabled.
    this._trustMismatchMode = (trustMismatchMode === 'warn' || trustMismatchMode === 'block')
      ? trustMismatchMode
      : null

    // State persistence (delegated to SessionStatePersistence)
    this._persistence = new SessionStatePersistence({
      stateFilePath: stateFilePath || defaultStateFile(),
      stateTtlMs,
      persistDebounceMs,
      persistMaxWaitMs,
      writer: stateWriter,
    })
    // Backward-compatible accessors for tests that reference internal state
    this._stateFilePath = this._persistence._stateFilePath
    // Project-scoped session names. The store lives beside session-state.json (the same
    // dirname rule as every sidecar below), so a test's temp stateFilePath keeps it out of
    // the real ~/.chroxy. Nothing touches the disk until the first allocation.
    this._sessionNaming = sessionNaming === 'project' ? 'project' : 'legacy'
    this._namingWarnedAt = new Map()
    this._namingClock = () => performance.now()
    this._sessionNameAllocator = sessionNameAllocator || createSessionNameAllocator({
      dir: dirname(this._stateFilePath),
      liveNames: () => this._liveSessionNames(),
      log: { warn: (m) => log.warn(m), error: (m) => log.error(m) },
    })
    // #6276: orphan-shell reaper sidecar, colocated with the state file so a
    // test's temp stateFilePath keeps it out of the real ~/.chroxy.
    this._userShellSidecarPath = join(dirname(this._stateFilePath), 'user-shells.json')
    this._conversationPermissionModes = new ConversationPermissionModes(dirname(this._stateFilePath))
    this._stateTtlMs = this._persistence._stateTtlMs
    this._persistDebounceMs = this._persistence._persistDebounceMs

    // Only the four documented config keys are read (never `dir`, `now`, ...).
    const archiveConfig = sessionArchive && typeof sessionArchive === 'object' && !Array.isArray(sessionArchive) ? sessionArchive : {}
    this._sessionArchive = sessionArchiveStore || new SessionArchive({
      dir: join(dirname(this._stateFilePath), 'archive'),
      enabled: archiveConfig.enabled,
      maxEntries: archiveConfig.maxEntries,
      maxAgeDays: archiveConfig.maxAgeDays,
      maxMegabytes: archiveConfig.maxMegabytes,
    })
    // Age retention must not depend on a new session ending or on a restart: a
    // long-lived idle daemon would otherwise serve (and keep on disk) records
    // past the retention it advertises. unref'd so it never holds the process.
    this._archivePruneTimer = null
    if (Number.isFinite(sessionArchivePruneIntervalMs) && sessionArchivePruneIntervalMs > 0) {
      this._archivePruneTimer = setInterval(() => {
        this._sessionArchive.prune?.()
        this._retryUnarchivedStale()
      }, sessionArchivePruneIntervalMs)
      if (typeof this._archivePruneTimer.unref === 'function') this._archivePruneTimer.unref()
    }

    // #5554: usage recorder. Use the caller-supplied one (tests pin a temp
    // path), else default to a file alongside the session-state file so a temp
    // stateFilePath also redirects the usage log away from the real home — the
    // sandbox guard (#4633) then never fires from a SessionManager constructed
    // with a temp stateFilePath.
    this.skillsUsageRecorder = skillsUsageRecorder
      || new SkillsUsageRecorder({ filePath: join(dirname(this._stateFilePath), 'skills-usage.json') })
    // #5665: monthly programmatic-credit budget meter. Its running-total state
    // file sits next to the session-state file (same temp-redirect reasoning as
    // skillsUsageRecorder), so a test's temp stateFilePath keeps it out of the
    // real ~/.chroxy and the sandbox guard never fires.
    this._creditBudget = new MonthlyProgrammaticBudgetManager({
      billingConfig: billing || {},
      statePath: join(dirname(this._stateFilePath), 'monthly-budget-state.json'),
    })
    // #5553: per-repo session-preset trust ledger. Same temp-redirect logic as
    // skillsUsageRecorder — the default file sits next to the session-state
    // file so a test's temp stateFilePath keeps the ledger out of the real home.
    this.presetTrustStore = presetTrustStore
      || new SessionPresetTrustStore({ filePath: join(dirname(this._stateFilePath), 'session-preset-trust.json') })
    // #6858: opt-in provider-binary provenance. The pin ledger's default file
    // sits next to the session-state file (same temp-redirect reasoning as the
    // sidecars above) so a test's temp stateFilePath keeps it out of the real
    // home. Constructing the ledger is read-only (it only writes on a first-sight
    // pin / approve), so it is always constructed; the MODE decides whether the
    // gate actually runs at createSession. Anything but 'warn'/'block' → 'off'.
    this._binaryProvenanceMode = (binaryProvenanceMode === 'warn' || binaryProvenanceMode === 'block')
      ? binaryProvenanceMode
      : 'off'
    this._binarySignatureGate = binarySignatureGate === true
    this.binaryProvenanceLedger = binaryProvenanceLedger
      || new BinaryProvenanceLedger({ filePath: join(dirname(this._stateFilePath), 'binary-trust.json') })
    // Config path the preset resolver reads the daemon override map from.
    // Defaults to undefined → resolveSessionPreset uses its own defaultConfigPath().
    this.presetConfigPath = typeof presetConfigPath === 'string' ? presetConfigPath : null
    // #6771: durable per-project permission rule store. Same temp-redirect logic
    // as the sidecars above — the default file sits next to the session-state
    // file so a test's temp stateFilePath keeps the rules out of the real home.
    // Only the DEFAULT store is loaded here (so restored + newly-created sessions
    // in a known cwd seed their persistent rules from prior grants); a
    // caller-supplied store owns its own load() lifecycle.
    if (permissionRuleStore) {
      this.permissionRuleStore = permissionRuleStore
    } else {
      this.permissionRuleStore = new PermissionRuleStore({ filePath: join(dirname(this._stateFilePath), 'permission-rules.json') })
      this.permissionRuleStore.load()
    }
    // #6862: durable scheduled-task registry. Same temp-redirect logic as the
    // sidecars above — the default file sits next to the session-state file so a
    // test's temp stateFilePath keeps schedules out of the real home. Loaded once
    // here on daemon start; a caller-supplied store owns its own load() lifecycle.
    // Nothing fires it — the store just persists tasks + computes next-run; the
    // engine slice (#6865) reads it off `sessionManager.scheduledTaskStore`.
    if (scheduledTaskStore) {
      this.scheduledTaskStore = scheduledTaskStore
    } else {
      this.scheduledTaskStore = new ScheduledTaskStore({ filePath: defaultScheduledTasksPath(this._stateFilePath) })
      this.scheduledTaskStore.load()
    }
    Object.defineProperty(this, '_persistTimer', {
      get: () => this._persistence._persistTimer,
      set: (v) => { this._persistence._persistTimer = v },
      enumerable: false,
      configurable: true,
    })

    // Message history (delegated to SessionMessageHistory)
    this._history = new SessionMessageHistory({ maxMessages: maxMessages ?? maxHistory, maxToolInput })
    // #8259: persist a seq reservation synchronously, before a seq above the previous one
    // is issued (see SessionMessageHistory#_nextSeq). Not during teardown, nor while a
    // restore is still seeding sessions (a mid-restore write would drop the sessions not
    // yet restored); the restore's own final write carries the reservation.
    this._history.setSeqReservationHandler((sessionId) => {
      if (this._destroying || this._restoringHistory || !this._sessions.has(sessionId)) return
      this._flushPersistOrWarn(sessionId)
    })
    // #8348: open permission prompts, requestId -> { sessionId, tool, description }.
    // The end-of-prompt events carry only the requestId, so what the transcript
    // should say about the prompt is kept from the moment it was raised.
    this._permissionRequests = new Map()
    // Backward-compatible accessors for tests that reference internal state
    this._maxHistory = this._history.maxHistory
    this._messageHistory = this._history._messageHistory
    this._pendingStreams = this._history.pendingStreams
    this._historyTruncated = this._history._historyTruncated

    // #6764: semantic-title feature gate + one-shot model runner. When enabled,
    // the truncation auto-label is asynchronously upgraded to a short model-
    // generated title. `_titleRunOneShot` is the injectable seam (tests stub the
    // model call); production uses the SDK one-shot shared with the #5547
    // summarizer, so no Anthropic client / API key is hardcoded here.
    this._semanticTitlesEnabled = semanticTitlesEnabled === true
    this._semanticTitleModel = typeof semanticTitleModel === 'string' && semanticTitleModel
      ? semanticTitleModel
      : DEFAULT_SEMANTIC_TITLE_MODEL
    // Hard timeout for the one-shot title call (#6764) — see the ctor opt above.
    // Positive finite ms only; anything else falls back to the default.
    this._semanticTitleTimeoutMs = typeof semanticTitleTimeoutMs === 'number'
      && Number.isFinite(semanticTitleTimeoutMs) && semanticTitleTimeoutMs > 0
      ? semanticTitleTimeoutMs
      : DEFAULT_SEMANTIC_TITLE_TIMEOUT_MS
    // null → resolve the default SDK one-shot lazily on first use (see above).
    this._titleRunOneShot = typeof titleRunOneShot === 'function' ? titleRunOneShot : null
    // #8030: test seam — see the ctor opt above. null → verifyOneShotExecutable()
    // falls back to getProvider('claude-sdk').
    this._oneShotProviderClass = oneShotProviderClass || null

    // Wire auto_label events from history to session_updated emissions. The
    // synchronous truncation label is broadcast immediately (never blocked), then
    // — when the feature is on — an async cheap-model call may upgrade it to a
    // semantic title (#6764). Firing off auto_label means the upgrade inherits the
    // once-per-session + default-name + manual-rename guards already enforced by
    // SessionMessageHistory._autoLabelSession.
    this._history.on('auto_label', ({ sessionId, label, text }) => {
      this.emit('session_updated', { sessionId, name: label })
      this._maybeGenerateSemanticTitle(sessionId, text, label)
    })

    // Internal state
    this._sessions = new Map() // sessionId -> { session, name, cwd, createdAt, agentCommId? }
    this._agentCommIds = new Map() // agentCommId -> sessionId (mailbox live-interrupt routing)
    this._mailboxEvents = [] // bounded ring buffer of recent mailbox deliveries (Control Room observability)
    this._externalSessions = new ExternalSessionRegistry() // #5969 — live external (/api/events) sessions for mission control
    this._retiredConversationIds = new Map() // conversation id of a destroyed managed session -> retiredAt (#9529); bounded, TTL'd
    this._sessionLastActivityAt = new Map() // sessionId -> last meaningful user/agent activity timestamp
    // #8301: sessions whose user pressed Stop and has not typed since — daemon turns are refused (see daemonTurnRefusal).
    this._userStopped = new Set()
    // #8326: sessionId -> daemon turns dispatched since a person last typed into it. In-memory
    // on purpose (a restart is a fresh start; see daemonTurnRefusal). Reset by recordUserIntent only.
    this._daemonWakeCount = new Map()
    // #8327: sessionId -> Set of owners (TurnDriver instances) currently occupying it. THE one
    // registry every driver reports to (see markTurnDriven); daemonTurnRefusal answers `orchestrated`.
    this._turnDriven = new Map()
    // #9301: sessions with a release announcement already scheduled (coalesces a
    // release / re-drive / release inside one tick into a single emit).
    this._releaseAnnouncing = new Set()
    // #8866: sessionId -> { seed, claimed } — the archived-transcript seed of a session
    // continued as a NEW thread, held until the first accepted user input carries it.
    this._continuationSeeds = new Map()
    this._sessionCounter = 0   // monotonically incrementing; used for auto-naming
    this._locks = new SessionLockManager()
    this._failedRestoreNewThreads = new Map()

    // Failed-restore tracking (#2954 — Guardian FM-01): sessions whose on-disk
    // state could not be re-hydrated (e.g. missing API key env var). We keep
    // the original saved payload in-memory so serializeState() can rewrite it
    // back to disk unchanged — the user's history must not be dropped just
    // because the provider happened to be misconfigured at boot.
    this._failedRestores = new Map() // sessionId -> { saved, error }
    this._startupRestoreReportId = randomBytes(16).toString('hex')
    this._archivedInactiveAtStartup = 0
    // Stale snapshots (the 24h filter's drops that would have restored fine)
    // whose ARCHIVE write failed. They are not failed restores and are never
    // restored: they are written back verbatim by serializeState() so every later
    // state write keeps them, the next boot sees them stale again and retries the
    // archive, and an entry leaves this map the moment its archive is satisfied.
    this._unarchivedStale = new Map() // key -> saved

    // Set to true by destroyAll() so any subsequent persist call is a no-op
    // — prevents a duplicate shutdown pass writing 0 sessions over the good
    // state already on disk (#3697).
    this._destroying = false

    // Session idle timeout (delegated to SessionTimeoutManager)
    const parsedTimeout = sessionTimeout ? parseDuration(sessionTimeout) : null
    if (sessionTimeout != null && parsedTimeout == null) {
      log.warn(`Invalid sessionTimeout value "${sessionTimeout}". Session timeouts are disabled.`)
    }
    this._sessionTimeoutMs = parsedTimeout
    this._timeoutManager = new SessionTimeoutManager({ sessionTimeoutMs: parsedTimeout })

    // Wire timeout manager events to SessionManager events
    this._timeoutManager.on('warning', ({ sessionId, remainingMs }) => {
      const entry = this._sessions.get(sessionId)
      if (!entry) return
      const friendly = formatIdleDuration(remainingMs)
      log.info(`Session ${sessionId} idle warning (${friendly} remaining)`)
      this.emit('session_warning', {
        sessionId,
        name: entry.name,
        reason: 'idle_timeout',
        message: `Session "${entry.name}" will be closed in ${friendly} due to inactivity`,
        remainingMs,
      })
    })

    this._wireIdleTimeout()

    // Wire isRunning check so timeout manager can skip busy sessions
    this._timeoutManager.setIsRunningFn((sessionId) => {
      const entry = this._sessions.get(sessionId)
      return entry ? entry.session.isRunning : false
    })

    // #7601: proactive container-liveness poll — surfaces CONTAINER_VANISHED on
    // an IDLE containerized session whose container was stopped externally
    // (a plain `docker stop` fires no chroxy event, so a poll is the only
    // detector). Constructed only when a `containerInspect` seam was wired
    // (production always does when environments/docker are in play); left null
    // otherwise so nothing polls. Started/stopped/destroyed alongside the
    // timeout manager.
    this._containerLivenessMonitor = containerInspect
      ? new ContainerLivenessMonitor({
        enumerate: () => this._listContainerLivenessTargets(),
        inspect: containerInspect,
        // #7602: the live re-attach hangs off the poll's recovery edge — the
        // one moment we KNOW a vanished session's container is running again.
        onRecovered: ({ sessionId }) => this._reattachEnvironmentBoundSession(sessionId),
        ...(containerLivenessIntervalMs != null ? { intervalMs: containerLivenessIntervalMs } : {}),
      })
      : null

    // Validate provider exists at construction time for fail-fast behavior
    getProvider(this._providerType)
  }

  _wireIdleTimeout() {
    this._timeoutManager.on('timeout', ({ sessionId, idleMs }) => {
      const entry = this._sessions.get(sessionId)
      if (!entry) return
      this._endAutomatically(sessionId, entry, 'idle_timeout', idleMs)
    })
  }

  _endAutomatically(sessionId, entry, archiveReason, idleMs) {
    if (entry._destroying || entry._endingAutomatically) return
    entry._endingAutomatically = true
    try {
      const retainWorktree = Boolean(entry.worktreePath)
      if (retainWorktree) {
        if (sessionRunsIsolated(entry)) {
          try { this._rememberGitBoundary(entry) } catch (err) {
            log.warn(`Could not register worktree for isolated session ${sessionId}: ${err.message}`)
          }
        }
        // A later timeout can retry the marker. Don't repeat the notice every tick.
        try { this._markWorktreeRetained(sessionId) } catch {
          if (!entry._retentionFailureNotified) {
            log.warn(`Could not confirm worktree retention for session ${sessionId}`)
            entry._retentionFailureNotified = this.recordSessionNotice(sessionId,
              'This session was kept open because Chroxy could not confirm worktree retention. Review your work before closing the session.')
          }
          return
        }
        // Record the location in the session before archiving. Keep it out of
        // the global timeout notification. Do not claim the folder still exists.
        this.recordSessionNotice(sessionId,
          `Chroxy is closing this session without removing its worktree. Check this folder on the host: ${sanitizeNoticeText(entry.worktreePath, 1024)}`)
      }
      if (archiveReason === 'idle_timeout') {
        log.info(`Session ${sessionId} timed out after ${formatIdleDuration(idleMs)} idle`)
        this.emit('session_timeout', { sessionId, name: entry.name, idleMs })
      }
      if (this._sessions.get(sessionId) !== entry) return
      this.destroySession(sessionId, { archiveReason, retainWorktree })
    } finally {
      delete entry._endingAutomatically
    }
  }

  /**
   * Remove a session from all session-scoped maps and sets (#1204), including
   * the survey-throttle record (#7450 / #8092).
   * Called by destroySession(), sync catch, and async .catch() paths.
   * @param {string} sessionId
   */
  _cleanupSessionMaps(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (entry && entry.agentCommId) {
      this._agentCommIds.delete(entry.agentCommId)
    }
    // #7552: untag the container environment. This is deliberately HERE and not
    // on the `session_destroyed` EVENT: `_handleAsyncStartFailure`'s
    // restore-rebind branch removes a session from `_sessions` and emits
    // `session_restore_failed` INSTEAD of `session_destroyed`, so an event
    // listener would miss it and strand the id — and a stranded id makes the
    // environment permanently undestroyable, the exact inverse of the bug the
    // attach fixes. Every path out of `_sessions` runs this method (the sole
    // `_sessions.delete` site); `destroyAll()` is the one exception and untags
    // in its own loop. Both are pinned per-path in
    // tests/environment-session-wiring.test.js.
    if (entry?.environmentId) this._environmentManager?.removeSession(entry.environmentId, sessionId)
    // #9529: a managed session killed without its hooks sending session_end
    // would otherwise reappear as an external idle session. Remember its
    // conversation id and drop any registry entry for it.
    this._retireConversationId(entry?.session?.resumeSessionId)
    this._sessions.delete(sessionId)
    this._sessionLastActivityAt.delete(sessionId)
    this._timeoutManager.removeSession(sessionId)
    this._history.cleanupSession(sessionId)
    this._costBudget.removeSession(sessionId)
    this._userStopped.delete(sessionId)
    this._daemonWakeCount.delete(sessionId)
    this._turnDriven.delete(sessionId)
    this._continuationSeeds.delete(sessionId)
    for (const [requestId, pending] of this._permissionRequests) {
      if (pending.sessionId === sessionId) this._permissionRequests.delete(requestId)
    }
    // #8092: prune this session's survey-throttle record(s) for the SAME
    // reason the environment untag above lives here rather than on
    // `session_destroyed` — the restore-rebind branch of
    // `_handleAsyncStartFailure()` (and the sync/async start()-failure catch
    // paths above it) runs this method without ever emitting that event, so
    // an event-based prune (this PR's first attempt, #7450) silently missed
    // them. Hooking the removal itself, here, reaches every path out of
    // `_sessions` (this method IS that sole path, `destroyAll()` excepted —
    // see its own call below) rather than only the paths that happen to fire
    // a particular event — the general lesson this repo already learned once
    // for the environment tag.
    forgetSurveyKey(this, sessionId)
    // #9118: the session is gone for good. `destroyAll()` (a daemon shutdown, which keeps
    // every session for the next start) bypasses this method, so this event is exactly "removed,
    // not shut down": the principal journal and its subscriptions are torn down on it.
    this.emit('session_removed', { sessionId })
  }

  /**
   * Register a mailbox identity (AGENT_COMM_ID) for a live session so the
   * mailbox live-interrupt route (POST /api/mailbox) can resolve agent -> session.
   * One id maps to one session: re-registering an id, or registering a new id
   * for a session, replaces the prior mapping. Returns true when the session
   * exists and was registered.
   * @param {string} sessionId
   * @param {string} agentCommId
   */
  registerAgentCommId(sessionId, agentCommId) {
    if (typeof sessionId !== 'string' || typeof agentCommId !== 'string') return false
    if (!sessionId) return false
    // Authoritative id contract (single source of truth for both the
    // POST /api/mailbox/register route and createSession's auto-register),
    // matching the route's cleanField bounds: trim, reject empty, cap length,
    // reject control chars. The trim canonicalises the stored key so an
    // untrimmed/whitespace-only id can't create a confusing/unresolvable
    // mapping. Control chars are rejected for id hygiene and parity with the
    // route — the id is only a routing key and never itself reaches the PTY
    // wakeup string (a fixed template + unread count; see mailbox-route.js).
    const id = agentCommId.trim()
    if (!id || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) return false
    const entry = this._sessions.get(sessionId)
    if (!entry) return false
    // Drop a prior holder of this id (id -> some other session).
    const priorSessionId = this._agentCommIds.get(id)
    if (priorSessionId && priorSessionId !== sessionId) {
      const priorEntry = this._sessions.get(priorSessionId)
      if (priorEntry && priorEntry.agentCommId === id) priorEntry.agentCommId = null
    }
    // Drop a prior id this session held (session -> some other id).
    if (entry.agentCommId && entry.agentCommId !== id) {
      this._agentCommIds.delete(entry.agentCommId)
    }
    entry.agentCommId = id
    this._agentCommIds.set(id, sessionId)
    return true
  }

  /**
   * Remove a mailbox identity mapping. Returns true when something was removed.
   * @param {string} agentCommId
   */
  unregisterAgentCommId(agentCommId) {
    if (typeof agentCommId !== 'string' || !agentCommId) return false
    const sessionId = this._agentCommIds.get(agentCommId)
    if (!sessionId) return false
    this._agentCommIds.delete(agentCommId)
    const entry = this._sessions.get(sessionId)
    if (entry && entry.agentCommId === agentCommId) entry.agentCommId = null
    return true
  }

  /**
   * Resolve the live session object registered for a mailbox id, or null.
   * @param {string} agentCommId
   */
  resolveSessionByAgentCommId(agentCommId) {
    if (typeof agentCommId !== 'string' || !agentCommId) return null
    const sessionId = this._agentCommIds.get(agentCommId)
    if (!sessionId) return null
    const entry = this._sessions.get(sessionId)
    return entry ? entry.session : null
  }

  /** #9301: the session id a mailbox id is registered to, or null. */
  agentCommIdSessionId(agentCommId) {
    return (typeof agentCommId === 'string' && this._agentCommIds.get(agentCommId)) || null
  }

  /**
   * #9184: is the session behind this mailbox id occupied by a TurnDriver? The
   * mailbox wake is a typed line into a live PTY; into a driven session it would
   * interleave with the driven turn exactly as a CI wake would (#8327). False for
   * an unknown id (the caller already reports `no-session` for that).
   */
  isAgentCommIdTurnDriven(agentCommId) {
    const sessionId = typeof agentCommId === 'string' ? this._agentCommIds.get(agentCommId) : undefined
    return sessionId ? this.isTurnDriven(sessionId) : false
  }

  /** Max recent mailbox delivery events retained for the Control Room snapshot. */
  static MAILBOX_EVENT_LIMIT = 50

  /**
   * Record one mailbox live-interrupt delivery attempt for the Control Room
   * "Mailbox" tab. Bounded ring buffer (oldest dropped past the limit). Pure
   * observability — never throws into the delivery path, so the caller
   * (handleMailboxPing) can fire-and-forget. Invalid input is ignored.
   * @param {{ to: string, from?: string, unreadCount?: number|null, outcome: string }} ev
   */
  recordMailboxEvent(ev) {
    if (!ev || typeof ev.to !== 'string' || typeof ev.outcome !== 'string') return
    const unreadCount =
      typeof ev.unreadCount === 'number' && Number.isInteger(ev.unreadCount) && ev.unreadCount >= 0
        ? ev.unreadCount
        : null
    this._mailboxEvents.push({
      at: Date.now(),
      to: ev.to,
      from: typeof ev.from === 'string' && ev.from ? ev.from : 'unknown',
      unreadCount,
      outcome: ev.outcome,
    })
    const overflow = this._mailboxEvents.length - SessionManager.MAILBOX_EVENT_LIMIT
    if (overflow > 0) this._mailboxEvents.splice(0, overflow)
  }

  /** Recent mailbox delivery events, newest first (a copy — safe to serialize). */
  getMailboxEvents() {
    return [...this._mailboxEvents].reverse()
  }

  /**
   * Fold one ingested external-session event (#5969) into the registry that
   * backs the Control Room mission-control read-only section. Pure
   * observability — never throws into the ingest path, so the caller
   * (handleEventIngest) can fire-and-forget. Events without a sessionId are
   * ignored by the registry.
   * @param {string} type ingest event type (session_start, user_prompt_submit, stop, subagent_start, subagent_stop, session_end, …)
   * @param {string} source the emitter source from the event envelope
   * @param {string} sessionId the external session id
   * @param {{ project?: string|null, cwd?: string|null, ts?: number, notificationType?: string }} [meta]
   */
  recordExternalSessionEvent(type, source, sessionId, meta) {
    try {
      this._externalSessions.record(type, source, sessionId, meta || {})
    } catch { /* observability only — never disturb the ingest path */ }
  }

  _retireConversationId(id, now = Date.now()) {
    if (typeof id !== 'string' || id.length === 0) return
    try { this._externalSessions.dropBySessionId(id) } catch { /* observability only */ }
    this._retiredConversationIds.delete(id) // re-insert = newest
    this._retiredConversationIds.set(id, now)
    while (this._retiredConversationIds.size > RETIRED_CONVERSATION_ID_MAX) {
      this._retiredConversationIds.delete(this._retiredConversationIds.keys().next().value)
    }
  }

  /** Live external (/api/events) sessions for mission control, newest-activity first. */
  getExternalSessions() {
    // Chroxy's own Claude/Codex children load the user-level hooks, so they
    // emit /api/events too. Drop any entry whose conversation id belongs to a
    // managed session. Filtered at READ time: the id is only learned after the
    // first event/ready, so the entry may predate it.
    const managedIds = new Set()
    for (const entry of this._sessions.values()) {
      const id = entry?.session?.resumeSessionId
      if (typeof id === 'string' && id.length > 0) managedIds.add(id)
    }
    // Plus ids of managed sessions destroyed since (entries expire with the registry TTL).
    const cutoff = Date.now() - EXTERNAL_SESSION_TTL_MS
    for (const [id, at] of this._retiredConversationIds) {
      if (at < cutoff) this._retiredConversationIds.delete(id)
      else managedIds.add(id)
    }
    const all = this._externalSessions.getSessions()
    return managedIds.size === 0 ? all : all.filter((s) => !managedIds.has(s.sessionId))
  }

  /**
   * Snapshot of the live agentCommId -> session registrations for the Control
   * Room "Mailbox" tab: which mailbox ids are addressable, the session each
   * resolves to, and whether that session is busy / claude-tui (the conditions
   * the live-interrupt route injects under). Skips ids whose session has gone.
   * @returns {Array<{agentCommId: string, sessionId: string, sessionName: string|null, isBusy: boolean, isTui: boolean}>}
   */
  listAgentCommRegistrations() {
    const out = []
    for (const [agentCommId, sessionId] of this._agentCommIds) {
      const entry = this._sessions.get(sessionId)
      if (!entry) continue
      const session = entry.session
      out.push({
        agentCommId,
        sessionId,
        sessionName: typeof entry.name === 'string' ? entry.name : null,
        isBusy: !!(session && session.isRunning),
        // #5984 (epic #5982): positive claude-tui discriminator, not
        // `typeof writeTerminalInput` duck-typing (a user-shell session will
        // also expose it). Strict `=== true` (matches the mailbox gate) so a
        // buggy override returning a truthy non-boolean isn't treated as tui.
        isTui: session?.constructor?.isClaudeTui === true,
      })
    }
    return out
  }

  // #8030 — three helpers that share the "opt-in provenance bag + re-verify a
  // binary before a spawn" logic that used to live inline at each call site:
  //
  //   - `_binaryProvenanceOptions()` builds the `{ mode, signatureGate, ledger }`
  //     bag `runProviderPreflight` expects (or null when the operator hasn't
  //     opted in). Used at create-time preflight, inside the native
  //     `connectionRuntimePreflight` closure, and by the two methods below —
  //     one place to read `this._binaryProvenanceMode` / `this._binarySignatureGate`
  //     / `this.binaryProvenanceLedger` instead of three copies drifting.
  //   - `_verifyPinnedSpawn(ProviderClass, pinnedPath)` re-runs the FULL gate
  //     against an EXACT path (no re-resolution) and fails closed — thrown
  //     errors (e.g. `ProviderBinaryProvenanceError`) propagate as-is, and a
  //     result whose `binaryPath` doesn't match `pinnedPath` is itself an
  //     error. Wired as `providerOpts.spawnPreflight` (see createSession
  //     below) so a per-turn provider can re-verify its pinned binary before
  //     every spawn, not just once at session-create. #8035: BaseSession
  //     stores this as `this._spawnPreflight` (not read by a subclass
  //     directly), so every consumer that spawns more than once per session
  //     shares it — the Agent SDK (#8030, execs a new process per turn) and
  //     JsonlSubprocessSession's Gemini / Codex-exec subclasses (spawn once
  //     per turn). #8038: claude-cli's `_spawnPersistentProcess`, claude-tui's
  //     `_spawnPty` (non-native route; the native route's own
  //     `connectionRuntimePreflight` re-check already counted) and codex
  //     app-server's `start()` now call it too — every (re)spawn of every
  //     provider that holds a `_spawnPreflight` is gated, not just the
  //     per-turn ones.
  //   - `verifyOneShotExecutable()` is the same idea for a one-shot call that
  //     has NO create-time pin to reuse (the summarizer, the semantic-title
  //     generator) — it re-resolves AND re-verifies fresh every call.

  /**
   * Build the opt-in binary-provenance config bag for `runProviderPreflight`,
   * or null when the operator hasn't turned either gate on (mode 'off' AND no
   * signature gate) — passing null makes `runProviderPreflight` skip the step
   * entirely, byte-identical to pre-#6858 behaviour.
   *
   * @returns {{ mode: string, signatureGate: boolean, ledger: object|null }|null}
   */
  _binaryProvenanceOptions() {
    // #8061: the bag-shape normalization itself lives in
    // `buildBinaryProvenanceOptions` (utils/preflight.js), shared with the
    // `chroxy resume` CLI gate — this stays a thin instance-field
    // reader so the two never drift on what counts as "off".
    return buildBinaryProvenanceOptions({
      mode: this._binaryProvenanceMode,
      signatureGate: this._binarySignatureGate,
      ledger: this.binaryProvenanceLedger,
    })
  }

  // Use the same classification for SDK init, live usage and session lists.
  // Explicit connection routes are immutable. Only legacy sessions consult
  // live provider auth, falling back to the provider's era-based class.
  _usageBillingClass(sessionId, entry, observed) {
    const usageProvider = entry.provider || this._providerType
    let billingClass = entry.agentConnection?.entitlement?.route === 'api'
      ? BILLING_CLASSES.API_KEY
      : entry.agentConnection?.entitlement?.route === 'subscription'
        ? BILLING_CLASSES.SUBSCRIPTION
        : undefined
    if (!billingClass && entry.agentConnection?.provenance?.source === 'legacy') {
      try {
        billingClass = getProviderAuthInfo(usageProvider, entry.session.constructor)?.billingClass
      } catch {
        billingClass = undefined
      }
      if (!billingClass) billingClass = billingClassForProvider(usageProvider, Date.now())
    }
    return this._billingClassFromObservedCredential(sessionId, entry, billingClass, observed)
  }

  // Retain the first source and class for each conversation. A switch
  // stays ambiguous regardless of query completion or result order.
  _noteConversationBilling(entry, conversation, source, billingClass) {
    const records = entry.billingByConversation ??= Object.create(null)
    const first = records[conversation] ??= { source: null, billingClass: null, monthlyAmbiguous: false }
    if (first.monthlyAmbiguous) return
    const sourceChanged = first.source && source && first.source !== source
    const classChanged = first.billingClass && billingClass && first.billingClass !== billingClass
    if (sourceChanged || classChanged) {
      first.monthlyAmbiguous = true
      entry.cumulativeUsage ??= makeZeroCumulativeUsage()
      entry.cumulativeUsage.costApproximate = true
    } else if ((source && !first.source) || (billingClass && !first.billingClass)) {
      // An omitted label carries no evidence of a switch.
      first.source ??= source
      first.billingClass ??= billingClass
    } else {
      return
    }
    this._schedulePersist()
  }

  /**
   * #9659: the credential a session reports using (SDK `init` `apiKeySource`)
   * beats the label derived from the host's login. A key in use under a
   * subscription or credit-pool label is returned as api-key, and the mismatch is
   * logged once per session (not on every list build).
   */
  _billingClassFromObservedCredential(sessionId, entry, billingClass, observed = entry.session?.observedApiKeySource) {
    if (!keySourceContradictsBillingClass(observed, billingClass)) return billingClass
    if (!entry._billingMismatchLogged) {
      entry._billingMismatchLogged = true
      log.warn(`Billing label mismatch for session ${sessionId}: it reported apiKeySource=${observed} (an API key) but was advertised as billingClass=${billingClass}. It bills an API account per token; clients are shown api-key.`)
    }
    return BILLING_CLASSES.API_KEY
  }

  /**
   * #8030 / #8035 — re-verify an EXACT, already-resolved binary path before a
   * spawn. Used as the `spawnPreflight` seam a per-turn provider calls before
   * every spawn — SdkSession before every `query()` (the SDK execs a NEW
   * process per turn), JsonlSubprocessSession's Gemini/Codex-exec subclasses
   * before every child spawn — since a binary verified once at session-create
   * is not automatically still the same, still-healthy binary on turn two.
   * `pinnedPath` is the path THIS session verified at create time — passing
   * it as `options.pinnedPath` to
   * `runProviderPreflight` skips re-resolution entirely (a PATH change mid-
   * session can never redirect the spawn to a different binary) while still
   * re-running existence / quarantine / shim / provenance / version checks
   * against that exact path.
   *
   * Fails CLOSED: `runProviderPreflight` throws its normal typed errors
   * (`ProviderBinaryProvenanceError`, `ProviderBinaryQuarantinedError`, …) on
   * any gate failure, which propagate here unchanged. As a belt-and-braces
   * check, a successful call whose returned `binaryPath` somehow differs from
   * `pinnedPath` (it should not — verifying a pinned path always echoes it
   * back) also throws, rather than silently spawning whatever path preflight
   * returned.
   *
   * @param {Function} ProviderClass - the SAME class used to construct the session.
   * @param {string} pinnedPath - the create-time-verified path to re-verify.
   * @returns {string} `pinnedPath`, once re-verification passes.
   * @throws {Error} with `code = 'PROVIDER_BINARY_UNVERIFIED'` on a path
   *   mismatch, or one of `runProviderPreflight`'s own typed errors otherwise.
   */
  _verifyPinnedSpawn(ProviderClass, pinnedPath) {
    let result
    try {
      result = runProviderPreflight(ProviderClass, {
        provenance: this._binaryProvenanceOptions(),
        pinnedPath,
        // #8030: a per-turn re-verification must not re-log the #8031 soft-floor
        // advisory on every single turn — see runProviderPreflight's docblock.
        warnAdvisory: false,
      })
    } catch (err) {
      // The generic not-found text ("checked PATH and …") is wrong here: only
      // the pinned path was checked, and a session stays pinned to it, so the
      // remedy is a new session rather than an install.
      if (err?.code === 'PROVIDER_BINARY_NOT_FOUND') {
        const gone = new Error(`${err.provider}: the "${err.binary}" binary this session was verified with at ${pinnedPath} is no longer there or no longer executable — start a new session to use the currently installed one.`)
        gone.code = err.code
        gone.provider = err.provider
        gone.binary = err.binary
        gone.path = pinnedPath
        throw gone
      }
      throw err
    }
    if (result.binaryPath !== pinnedPath) {
      const err = new Error(`Provider binary at "${pinnedPath}" could not be re-verified for this spawn (preflight resolved a different or no path).`)
      err.code = 'PROVIDER_BINARY_UNVERIFIED'
      throw err
    }
    return result.binaryPath
  }

  /**
   * #8275 — once a USER-CREATED session of a provider that exposes
   * `refreshLiveModels` (claude-tui) has started, refresh the Claude picker from
   * the installed claude and announce it exactly as the SDK's in-session
   * `_fetchSupportedModels` does: a `models_updated` session event, which
   * ws-forwarding turns into the per-recipient `available_models` broadcast.
   * Fire-and-forget: it never delays or fails the session, and it is a no-op for
   * every other provider. The daemon never runs it on its own (boot, client
   * connect, restore); it rides on a launch the user asked for.
   */
  _refreshLiveModelsAfterStart(sessionId, session, entry) {
    const ProviderClass = session?.constructor
    if (typeof ProviderClass?.refreshLiveModels !== 'function') return
    Promise.resolve()
      .then(() => ProviderClass.refreshLiveModels({
        bin: () => this.verifyOneShotExecutable(ProviderClass),
        ...(this._modelRefreshDeps || {}),
      }))
      .then((models) => {
        if (!Array.isArray(models) || models.length === 0) return
        if (this._sessions.get(sessionId) !== entry || entry._destroying) return
        session.emit('models_updated', { models })
      })
      .catch((err) => log.debug(`Live model refresh after session start failed: ${getErrorMessage(err, 'unknown error')}`))
  }

  /**
   * #8030 — re-resolve AND re-verify the binary a one-shot model call (the
   * `summarize_session` handler, the semantic-title generator) is about to
   * spawn. Unlike a chat turn, a one-shot has no create-time session to pin a
   * path from, so this runs the FULL gate fresh every call: existence,
   * quarantine, the direct-exec shim refusal, the opt-in provenance gate, and
   * the version floor — exactly what `createSession` runs for a chat session,
   * so a `block`-mode hash mismatch refuses a one-shot exactly as it would
   * refuse a new chat session.
   *
   * `this._oneShotProviderClass` is a test seam (constructor opt
   * `oneShotProviderClass`); production defaults to resolving
   * `getProvider('claude-sdk')` — the summarizer / semantic-title one-shots
   * always spawn the Agent SDK regardless of which provider the CALLING
   * session uses (summarize-session.js's `defaultRunOneShot` is SDK-only).
   *
   * #8036 — GENERALIZED to take an explicit `ProviderClass` so a caller that
   * needs a DIFFERENT provider's one-shot spawn gated (the codex model-catalog
   * probe, which has no session either) can reuse this same verified resolver
   * instead of a second implementation. Passing no argument (or `undefined`)
   * preserves the exact #8030 default above; the ctor-time
   * `oneShotProviderClass` seam still wins over the built-in default when no
   * explicit class is passed at the call site.
   *
   * `this._skipPreflight` (test-only; see the ctor opt) returns the UNVERIFIED
   * resolved path with no gate at all — the same meaning `skipPreflight` has
   * everywhere else in this class.
   *
   * @param {Function} [ProviderClass] - #8036: the provider class to verify a
   *   spawnable binary for. Defaults to `this._oneShotProviderClass ||
   *   getProvider('claude-sdk')`, the original #8030 behaviour.
   * @returns {string} a verified, spawnable binary path.
   * @throws {Error} with `code = 'PROVIDER_BINARY_UNVERIFIED'` when preflight
   *   resolves no usable path, or one of `runProviderPreflight`'s own typed
   *   errors (e.g. `PROVIDER_BINARY_PROVENANCE`) on a gate failure.
   */
  verifyOneShotExecutable(ProviderClass = this._oneShotProviderClass || getProvider('claude-sdk')) {
    if (this._skipPreflight) {
      // Test-only escape hatch — same unverified-path meaning as skipPreflight
      // everywhere else in this class. Production always leaves this false.
      return ProviderClass.resolvedBinary
    }
    const result = runProviderPreflight(ProviderClass, { provenance: this._binaryProvenanceOptions() })
    if (!result.binaryPath) {
      const err = new Error(`Could not verify a spawnable binary for provider "${ProviderClass.displayLabel || ProviderClass.name || 'claude-sdk'}".`)
      err.code = 'PROVIDER_BINARY_UNVERIFIED'
      throw err
    }
    return result.binaryPath
  }

  _resolveSessionPermissionMode(ProviderClass, { permissionMode, nativeResume, isRestore, restorePermissionMode, allowAuto }) {
    const nativeRestore = isRestore && ProviderClass.nativeResumeDriver === NATIVE_RESUME_DRIVER
    const savedMode = permissionMode || (nativeRestore ? nativeResume?.permissionMode : undefined)
    const inherited = savedMode == null || savedMode === ''
    const mode = inherited
      ? (typeof this._defaultPermissionMode === 'function' ? this._defaultPermissionMode() : this._defaultPermissionMode)
      : savedMode
    if (!ALLOWED_PERMISSION_MODE_IDS.has(mode)) return 'approve'
    if (mode === 'auto' && (!allowAuto || !this._autoPermissionModeAllowed || nativeRestore)) return 'approve'
    if (inherited || isRestore || restorePermissionMode) {
      if (mode === 'auto' && ProviderClass.capabilities?.autoPermissionMode !== true) return 'approve'
      if (ProviderClass.capabilities?.permissionModeSwitch === false) return 'approve'
      if (isPlanModeUnsupported(ProviderClass, mode)) return 'approve'
    }
    return mode
  }

  /**
   * The provider a create with these options runs as: an automatic-route
   * connection id names its runtime, a configured connection names its runtime,
   * else the named provider, else this daemon's default. The ONE resolution
   * shared by `_resolveCreateSessionPlan` and {@link classifyCreateRoute}, so
   * admission and creation cannot disagree about it. Throws what the connection
   * registry and `getProvider` throw.
   * @returns {{ connectionResolution: object|null, resolvedProviderType: string, ProviderClass: Function }}
   */
  _resolveCreateRoute({ provider, connectionId, restoredAgentConnection = null, model = null } = {}) {
    // #9747: a client can send the automatic route back as an explicit choice. It
    // means "no connection", including when an environment has replaced the
    // provider, so it only fills in a provider nobody named.
    const automaticRuntime = automaticConnectionRuntime(connectionId)
    if (automaticRuntime) {
      connectionId = undefined
      provider = provider || automaticRuntime
    }
    const connectionResolution = connectionId
      ? this._agentConnectionRegistry.resolve(connectionId, {
        provider,
        restoredSnapshot: restoredAgentConnection,
        model,
      })
      : null
    const resolvedProviderType = connectionResolution?.definition.runtime || provider || this._providerType
    return { connectionResolution, resolvedProviderType, ProviderClass: getProvider(resolvedProviderType) }
  }

  /**
   * The model a create runs with: only an OMITTED model (`undefined`) takes the
   * server-config default; an explicit `null` survives (see the plan below).
   */
  _defaultedCreateModel(model) {
    return model === undefined ? this._defaultModel : model
  }

  /**
   * What would `createSession` with these routing options run? Resolved exactly
   * as creation resolves it (same provider, connection id, model and restored
   * connection, an omitted provider being the daemon default), so a request gate
   * can apply the shell rules to what will actually run rather than to the
   * provider string it was sent. A route that cannot be resolved is reported as
   * such, never as "not a shell": the caller refuses before changing anything,
   * with the error creation would have thrown.
   * @param {{ provider?: string, connectionId?: string, model?: (string|null), restoredAgentConnection?: object }} options
   * @returns {{ userShell: boolean, providerType: string } | { error: Error }}
   */
  classifyCreateRoute({ provider, connectionId, model, restoredAgentConnection = null } = {}) {
    try {
      const { resolvedProviderType, ProviderClass } = this._resolveCreateRoute({
        provider, connectionId, restoredAgentConnection, model: this._defaultedCreateModel(model),
      })
      return { userShell: ProviderClass?.isUserShell === true, providerType: resolvedProviderType }
    } catch (error) {
      return { error }
    }
  }

  /**
   * Resolve the validated "create plan" for a session (#6036 — the front-half
   * SRP extraction out of {@link SessionManager#createSession}). Owns exactly
   * the preflight + isolation + provider/preset resolution responsibilities:
   *
   *   1. session-limit guard + cwd existence check (throws on failure),
   *   2. id generation (preserve-id validation #4983) + name,
   *   3. provider resolution + the #2962 preflight (binary/credential) + the
   *      user-shell fail-closed gate (#5985) + the #3403 model soft-fallback,
   *   4. worktree isolation (fresh `git worktree add` OR the #5310 restore
   *      rebind with the path-safety check),
   *   5. per-repo session-preset resolution + preamble fold (#5553).
   *
   * Returns a plain plan object; {@link SessionManager#createSession} consumes
   * it to build `providerOpts`, construct the session, register it, and start.
   * Splitting the validation from the wiring keeps them close enough to read
   * together — the "middle-layer trap" (#3224/#3231/#4790) recurs when they
   * drift apart. Behaviour is identical to the previous inline front-half: the
   * same checks run in the same order and throw the same errors.
   *
   * @param {object} args The (already-destructured) createSession options that
   *   the plan depends on.
   * @returns {{
   *   sessionId: string,
   *   sessionName: string,
   *   resolvedCwd: string,
   *   resolvedModel: (string|null),
   *   resolvedPermissionMode: string,
   *   resolvedProvider: string,
   *   ProviderClass: Function,
   *   worktreePath: (string|null),
   *   worktreeRepoDir: (string|null),
   *   worktreeOrigin: (string|null),
   *   presetDescriptor: (object|null),
   *   effectiveSessionPreamble: (string|undefined),
   * }} the validated create plan.
   */
  _resolveCreateSessionPlan({ name, cwd, model, permissionMode, nativeResume, provider, connectionId, restoredAgentConnection, worktree, restoreWorktreePath, restoreWorktreeRepoDir, restoreWorktreeOrigin, onMissingWorktreeRecreated, sessionPreamble, preserveId, resumeSessionId, isRestore = false, restorePermissionMode = false, allowAuto = true, modelSource = 'explicit', nameIdempotencyKey, successorOf } = {}) {
    if (this.maxSessions != null && this._sessions.size >= this.maxSessions) {
      log.error(`Cannot create session: limit reached ${formatSessionCount(this._sessions.size, this.maxSessions)}`)
      throw new SessionLimitError(this.maxSessions)
    }

    const baseCwd = cwd || this._defaultCwd
    // #6064/#3403: only an OMITTED model (`undefined`) falls back to the
    // server-config default. An explicit `null` is the #3403 "use the provider's
    // own default" marker and must SURVIVE. `null` is NOT a valid value on the WS
    // wire (`create_session.model` is `z.string().optional()`, so a remote client
    // sends a string or omits the field — never null); in practice it arrives via
    // restoreState (the production path: a session that soft-fell-back to the
    // provider default persists `model: null`) or an explicit internal/test
    // caller passing it deliberately. Coalescing that `null` to `_defaultModel`
    // would re-pin it to a server-config id that may itself be stale — exactly
    // the staleness #3403 avoids — so the marker must be reproduced faithfully.
    // (The prior `??` coalesced null too, contradicting this and the comment that
    // claimed null survived; #6064.)
    let resolvedModel = this._defaultedCreateModel(model)

    // Validate cwd exists. #8856: a restored worktree session's cwd IS its
    // worktree, which the agent inside it can delete (`git worktree remove`).
    // That one case is deferred to the rebind branch below, which can recreate
    // the worktree once the session id is known; it throws this same error
    // there whenever it cannot.
    let missingRestoreWorktree = false
    try {
      const stat = statSync(baseCwd)
      if (!stat.isDirectory()) {
        throw new SessionDirectoryError(`Not a directory: ${baseCwd}`, baseCwd)
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        if (restoreWorktreePath && resolve(baseCwd) === resolve(restoreWorktreePath)) {
          missingRestoreWorktree = true
        } else {
          throw new SessionDirectoryError(`Directory does not exist: ${baseCwd}`, baseCwd)
        }
      } else {
        throw err
      }
    }

    // The configured Claude config directory is not a working directory. Checked
    // here, at the one boundary every creation shares (an omitted cwd, the
    // startup default, a restored session, a checkpoint branch), so none of
    // them can reach it. A restored session that now points into it is refused
    // like any other restore failure: logged, kept parked, not silently started.
    const baseDenial = claudeConfigDirCwdDenial(baseCwd)
    if (baseDenial) throw new SessionDirectoryError(baseDenial, baseCwd)

    // #4983 — preserve persisted ID on restoreState so dashboard's
    // localStorage-cached activeSessionId still resolves after a daemon
    // restart. Validate the format strictly (32 lower-case hex chars,
    // matching the randomBytes(16).toString('hex') output below) so a
    // corrupted state file can't inject a malformed id; also guard
    // against accidental collisions with sessions that already exist in
    // this manager (defense in depth — restoreState runs at boot before
    // any other createSession call, but the param is API-exposed and
    // future callers shouldn't be able to clobber a live entry).
    const preserve =
      typeof preserveId === 'string' &&
      /^[a-f0-9]{32}$/.test(preserveId) &&
      !this._sessions.has(preserveId)
        ? preserveId
        : null
    const sessionId = preserve ?? randomBytes(16).toString('hex')
    // An explicit name always wins and consumes no number. An unnamed NEW session in
    // 'project' mode is named after its project, but only once everything that can still
    // refuse the create has run (see the end of this method); every other unnamed create
    // takes the legacy counter here, exactly as before.
    // A name of only whitespace is no name for this purpose (project mode only; the legacy
    // path keeps using whatever it was given). A restore-shaped call (isRestore, a preserved id,
    // or a restored worktree) never allocates, whatever else it says.
    const unnamed = !name || String(name).trim() === ''
    const restoreShaped = isRestore || !!preserveId || !!restoreWorktreePath
    const wantProjectName = unnamed && !successorOf && !restoreShaped && this._sessionNaming === 'project'
    // A successor of an archived session ("continue as a new thread") is named at the same last
    // step: a fresh number when its predecessor carried an allocator-style name, else
    // "<name> (continued)". Neither consumes the legacy counter.
    const wantSuccessorName = unnamed && !!successorOf && !restoreShaped
    let sessionName = (wantProjectName || wantSuccessorName) ? null : (name || `Session ${++this._sessionCounter}`)

    // Pre-flight: verify the provider's binary exists and required credential
    // env vars are set BEFORE constructing/spawning. Without this, a missing
    // binary surfaces as an opaque ENOENT after the session has already
    // appeared in the UI. Runs BEFORE worktree creation so a failed preflight
    // doesn't leave an orphan worktree behind. (#2962)
    const { connectionResolution, resolvedProviderType, ProviderClass: PreflightProviderClass } =
      this._resolveCreateRoute({ provider, connectionId, restoredAgentConnection, model: resolvedModel })
    const resolvedPermissionMode = this._resolveSessionPermissionMode(PreflightProviderClass, {
      permissionMode, nativeResume, isRestore, restorePermissionMode, allowAuto,
    })
    // Pin only an ordinary NEW Claude session with no configured/user choice.
    // Do this after connection resolution so another runtime never gets a
    // Claude model. Internal null, restored identity and resumed history retain
    // upstream policy; malformed/colliding preserve IDs still create fresh sessions.
    if (!isRestore && !resumeSessionId && !preserve && model === undefined && resolvedModel === null && isClaudeProvider(resolvedProviderType, PreflightProviderClass)) {
      resolvedModel = CLAUDE_NEW_SESSION_DEFAULT_MODEL
    }
    // #7825 — reject an adapter/mode combination before preflight, worktree
    // creation, provider construction, or turn start. This chokepoint is shared
    // by explicit create requests, configured defaults, boot restore, and retry.
    assertProviderPermissionModeSupported(PreflightProviderClass, resolvedPermissionMode, PreflightProviderClass.displayLabel || resolvedProviderType)
    // #5985 (epic #5982): fail-closed gate for the embedded user-shell terminal.
    // Enforced here (before any spawn) so it covers EVERY create path — WS
    // create_session, restoreState, and internal callers — not just the WS
    // handler (swarm-audit C3: a handler-only gate is bypassed on restore). Keyed
    // on the resolved provider CLASS (`isUserShell`), not the provider-name
    // string, so any user-shell provider is caught regardless of its registry id
    // — consistent with the serialize-skip and terminal_* gates.
    if (PreflightProviderClass?.isUserShell === true && !this._userShellEnabled) {
      throw new UserShellDisabledError()
    }
    let providerPreflight = null
    if (!this._skipPreflight) {
      // #6858: opt-in provenance gate. _binaryProvenanceOptions() returns null
      // when the operator hasn't opted in (mode 'off' AND no signature gate),
      // so runProviderPreflight skips the step entirely (unchanged behaviour).
      providerPreflight = runProviderPreflight(PreflightProviderClass, { provenance: this._binaryProvenanceOptions() })
    }
    // #6378: a provider opted into `config.providers.allowAnyModel` skips static
    // allowlist validation entirely — the model id passes through verbatim and
    // the upstream API validates it (mirrors ollama's null-allowlist behaviour),
    // so a new model the provider's API already exposes needs no release.
    const modelUnrestricted = this._allowAnyModelProviders.has(resolvedProviderType)
    if (resolvedModel && !modelUnrestricted && typeof PreflightProviderClass.getAllowedModels === 'function') {
      let providerAllowedModels = null
      try {
        const list = PreflightProviderClass.getAllowedModels()
        providerAllowedModels = Array.isArray(list) ? list : null
      } catch {
        providerAllowedModels = null
      }
      if (providerAllowedModels && providerAllowedModels.length > 0 && !providerAllowedModels.includes(resolvedModel)) {
        // Claude providers (claude-sdk, claude-cli, docker variants) share a
        // dynamic model registry fed by the Agent SDK's `supportedModels()`.
        // The dashboard caches `defaultModel` (e.g. `opus-4-6`) and ships it
        // back on every `create_session` — when the model retires (e.g.
        // opus-4-7 supersedes 4-6) the inherited id is no longer valid and
        // a hard rejection breaks otherwise-valid session creation. Soft-
        // fallback to the provider's own default (model:null, which both
        // SdkSession and CliSession treat as "use the upstream default")
        // and log a warning so operators can spot the drift in logs (#3403).
        if (isClaudeProvider(resolvedProviderType, PreflightProviderClass)) {
          // #7855: an off-roster id is NOT a stale one. A well-formed Claude id
          // the roster has not caught up with is forwarded verbatim (the CLI
          // resolves it; the running model is confirmed from the native journal).
          // Only an id that cannot be a Claude model at all is dropped, and only
          // when nobody asked for it by name (a restored snapshot or a configured
          // default, #3403). An explicit request for such an id is rejected
          // instead of silently starting another model.
          const request = classifyClaudeModelRequest(resolvedModel, providerAllowedModels)
          if (request.kind === 'native') {
            log.info(`Requested model '${resolvedModel}' is not in the current roster for provider '${resolvedProviderType}'; forwarding it verbatim to the native client`)
          } else if (typeof model === 'string' && !isRestore && modelSource !== 'replay') {
            throw new ProviderModelNotSupportedError({
              provider: resolvedProviderType,
              model: resolvedModel,
              supported: providerAllowedModels,
            })
          } else {
            log.warn(`Model '${resolvedModel}' is not a valid Claude model id for provider '${resolvedProviderType}' and was not explicitly requested; falling back to provider default. Supported: ${providerAllowedModels.slice(0, 8).join(', ')}${providerAllowedModels.length > 8 ? ', …' : ''}`)
            resolvedModel = null
          }
        } else {
          // Non-Claude providers reaching HERE published an authoritative,
          // non-empty allowlist — strict rejection still applies because
          // falling back would otherwise mask a real misconfiguration (e.g. a
          // Claude model id sent to a Gemini session).
          //
          // "Authoritative" is not the same as "static" any more. Gemini and
          // DeepSeek publish a compiled-in list; codex (#7727) publishes the
          // ids its own binary answered `model/list` with, and publishes a
          // NON-ARRAY while it has no catalog — which this gate reads as
          // unrestricted a few lines above and never reaches this branch for.
          //
          // The `length > 0` guard above is why an empty array never gets
          // here: it is skipped, i.e. unvalidated. `handleSetModel`'s copy of
          // this gate does the opposite and treats `[]` as a deny-all. The
          // two disagree, so a provider must never return `[]` to mean
          // "nothing to say" — #7727 documents that on getAllowedModels and
          // tests/codex-model-validation.test.js pins the asymmetry.
          throw new ProviderModelNotSupportedError({
            provider: resolvedProviderType,
            model: resolvedModel,
            supported: providerAllowedModels,
          })
        }
      }
    }

    // Worktree isolation — create a detached git worktree for this session
    let resolvedCwd = baseCwd
    let worktreePath = null
    let worktreeRepoDir = null
    let worktreeOrigin = null
    if (restoreWorktreePath) {
      // #5310 (WP-0.4) — restore path: REBIND to the worktree this session
      // already owns instead of creating a new one. Worktree dirs under
      // ~/.chroxy/worktrees/<id> survive a daemon restart, so recreating would
      // fail ("already exists") and — worse — without rebinding, the restored
      // entry carries worktreePath:null and reports isolation:'none'. The original repo dir
      // can't be derived from the persisted cwd (which IS the worktree), so it
      // is persisted for recovery.
      //
      // #8856: if the worktree dir was deleted out from under us (the agent
      // removed its own cwd, or `chroxy worktree gc`), it is recreated below
      // from worktreeRepoDir. Failing instead parked the session as a failed
      // restore whose Retry could never succeed, because nothing put the
      // directory back.
      //
      // #5310: bind only the deterministic per-session directory. The sibling
      // retention marker and the recovery path both rely on this invariant.
      const expectedWorktreeDir = resolve(join(this._worktreeBase || defaultWorktreeBase(), sessionId))
      if (resolve(restoreWorktreePath) === expectedWorktreeDir) {
        if (missingRestoreWorktree) {
          this._recreateMissingWorktree(expectedWorktreeDir, restoreWorktreeRepoDir, sessionId)
          onMissingWorktreeRecreated?.()
        }
        // Bind the canonical path, not the persisted spelling: they are equal
        // only lexically, and a spelling like `<base>/gone/../<id>` resolves
        // here but fails on disk, so the provider would get a dead cwd.
        worktreePath = expectedWorktreeDir
        worktreeRepoDir = restoreWorktreeRepoDir || null
        // A rebuilt worktree links to whatever repository is there now, so the saved origin no longer applies.
        worktreeOrigin = missingRestoreWorktree ? null : restoreWorktreeOrigin || null
        resolvedCwd = expectedWorktreeDir
      } else {
        if (missingRestoreWorktree) {
          // Never recreate at a path the #5310 guard rejects: fail exactly as
          // the existence check above did before #8856.
          throw new SessionDirectoryError(`Directory does not exist: ${baseCwd}`, baseCwd)
        }
        log.warn(`Restored worktreePath "${restoreWorktreePath}" for session ${sessionId} does not match the expected per-session worktree dir "${expectedWorktreeDir}" — ignoring the rebind (treating as non-worktree) so a corrupted state file can't make destroySession() delete an arbitrary path`)
      }
    } else if (worktree) {
      const worktreeDir = join(this._worktreeBase || defaultWorktreeBase(), sessionId)
      // The session's cwd becomes the worktree: judge it before anything is created.
      // (A restored worktree, rebound or recreated below, is at the path checked above.)
      const worktreeDenial = claudeConfigDirCwdDenial(worktreeDir)
      if (worktreeDenial) throw new SessionDirectoryError(worktreeDenial, worktreeDir)
      worktreeRepoDir = baseCwd
      worktreeOrigin = realpathSync.native(baseCwd)
      this._addDetachedWorktree(worktreeRepoDir, worktreeDir)

      resolvedCwd = worktreeDir
      worktreePath = worktreeDir
      log.info(`Created worktree for session ${sessionId} at ${worktreeDir}`)
    }

    const resolvedProvider = resolvedProviderType
    const ProviderClass = PreflightProviderClass

    // #5553: resolve the per-repo session preset now that the cwd is known.
    // The resolver walks up from resolvedCwd to the nearest `.chroxy/session.json`
    // (worktrees inherit the parent repo's preset via the same walk), applies
    // the daemon-override precedence, and consults the trust ledger. A repo-local
    // preset is INERT until the operator approves its content hash; a daemon
    // override is pre-trusted. Everything is wrapped so a preset resolution
    // failure can never break session creation (fail closed = no preset).
    //
    // Skip on restore: a restored session already had its (folded) preamble
    // persisted, and re-folding here would double-apply the repo preamble.
    let presetDescriptor = null
    let effectiveSessionPreamble = sessionPreamble
    if (!isRestore) {
      try {
        const resolved = resolveSessionPreset(resolvedCwd, {
          trustStore: this.presetTrustStore,
          configPath: this.presetConfigPath || undefined,
        })
        if (resolved) {
          // Fold the preamble only when the preset is ACTIVE (trusted + enabled).
          // A pending/disabled preset is still surfaced to the client for
          // disclosure + approval, but never injected.
          let folded = { value: '', capped: false }
          if (resolved.active && resolved.preamble) {
            folded = foldPreamble(resolved.preamble, sessionPreamble)
            effectiveSessionPreamble = folded.value
          }
          presetDescriptor = {
            source: resolved.source,
            active: resolved.active,
            trustState: resolved.trustState,
            enabled: resolved.enabled,
            // Only surface the seed when the preset is active — a pending preset
            // never stages text into the composer.
            seed: resolved.active ? resolved.seed : '',
            preambleLength: resolved.preambleLength,
            seedLength: resolved.seedLength,
            // `capped` reflects EITHER a read-time over-budget flag OR the fold
            // truncating the concatenated preamble — so the UI always discloses
            // a truncation.
            capped: resolved.capped || folded.capped,
            repoPath: resolved.repoPath,
            path: resolved.path,
          }
        }
      } catch (err) {
        // Leak guard: never echo preset contents in the failure path.
        log.warn(`Session preset resolution failed for session ${sessionId} (non-fatal): ${getErrorMessage(err, 'error')}`)
        presetDescriptor = null
        effectiveSessionPreamble = sessionPreamble
      }
    }

    // Project naming happens LAST: the preflight, model, worktree and preset steps above can
    // all throw, and a create that never happens must not spend a number. (A failure after
    // this point, in provider construction, still leaves a gap: numbers are never reissued.)
    let nameAllocation = null
    if (wantSuccessorName) {
      const base = typeof successorOf.name === 'string' && successorOf.name ? successorOf.name : 'Archived session'
      if (this._sessionNaming === 'project' && isAllocatorNameForCwd(base, successorOf.cwd)) {
        nameAllocation = this._allocateProjectName(resolvedCwd)
      }
      sessionName = nameAllocation ? nameAllocation.name : `${base} (continued)`
    } else if (wantProjectName) {
      // Synchronous disk work (about 15 ms; 27-57 ms with an idempotency key once the bind runs):
      // see the cost note in session-name-allocator.js.
      nameAllocation = this._allocateProjectName(resolvedCwd, nameIdempotencyKey)
      sessionName = nameAllocation ? nameAllocation.name : `Session ${++this._sessionCounter}`
    }

    return {
      sessionId,
      sessionName,
      nameAllocation,
      resolvedCwd,
      resolvedModel,
      resolvedPermissionMode,
      resolvedProvider,
      ProviderClass,
      worktreePath,
      worktreeRepoDir,
      worktreeOrigin,
      recreatedMissingWorktree: missingRestoreWorktree && worktreePath !== null,
      presetDescriptor,
      effectiveSessionPreamble,
      connectionResolution,
      // #8030: renamed from connectionVerifiedBinary — this is the create-time
      // preflight-verified path for ANY provider (connection-resolved or not),
      // not only the agent-connection case the old name implied. Still
      // forwarded to providerOpts.connectionVerifiedBinary unchanged (below)
      // for the agent-connection consumers that already read that key; ALSO
      // now drives providerOpts.spawnPreflight for every provider (see below).
      verifiedBinary: providerPreflight?.binaryPath || null,
    }
  }

  /**
   * Create a new session.
   * @param {object} [options]
   * @param {string} [options.name]
   * @param {string} [options.cwd]
   * @param {string} [options.model]
   * @param {string} [options.permissionMode]
   * @param {string} [options.resumeSessionId]
   * @param {object} [options.takeoverAccounting] Internal provider baseline and billing record for Take over.
   * @param {string} [options.provider]
   * @param {boolean} [options.worktree] - When true, creates a git worktree for isolation
   * @param {object} [options.sandbox] - SDK sandbox settings for lightweight isolation
   * @param {boolean} [options.promptEvaluator] - Per-session toggle for the auto-evaluator
   *   chain (#3185). Default false — the manual `evaluate_draft` flow remains unaffected.
   * @param {boolean} [options.chroxyContextHint] - Per-session opt-in toggle for
   *   the Chroxy context-prefix in the system prompt (#3805). Default false —
   *   when true, BaseSession._buildSystemPrompt prepends a short paragraph
   *   telling the model it's running inside Chroxy so it can adjust output
   *   for mobile clients. Persisted across reconnects.
   * @param {string} [options.sessionPreamble] - Per-session user-authored
   *   preamble prepended to the system prompt every turn (#4660). Default
   *   empty string — when set, BaseSession._buildSystemPrompt puts the
   *   preamble at the FRONT (before the optional chroxy hint and the
   *   skills text). Trimmed + capped to SESSION_PREAMBLE_MAX_LENGTH by
   *   BaseSession. Persisted across reconnects.
   * @param {string} [options.promptEvaluatorSkipPattern] - Per-session regex source
   *   string consulted by `shouldSkipEvaluatorAsync` BEFORE the server-wide
   *   `config.promptEvaluatorSkipPattern` (the global knob landed in #3187;
   *   this per-session override lands here in #3639). Pairs with the
   *   per-session promptEvaluator toggle so different sessions can use
   *   different skip heuristics (e.g. PR-review session skips 'lgtm',
   *   triage session skips 'ack'). Default null — the global pattern from
   *   #3187 still applies as the fallback.
   * @param {boolean} [options.stdinForwardingDisabled] - Internal: hydrate the SidecarProcess
   *   stdin_disabled latch (#3540) on a session being restored from disk. Only used by
   *   `restoreState()`. Truthy = the prior process latched the flag; the new SdkSession
   *   reports it via `listSessions` and `serializeState` round-trips it on the next write.
   * @param {string} [options.bootedModel] - Internal/restore-only: pre-seed
   *   `session.bootedModel` so the dashboard can show the actual model on a restored
   *   session immediately, instead of falling back to the registry default until the
   *   next CLI init event lands (#3700b). Empty / non-string ignored.
   * @param {number} [options.messageCounter] - Internal/restore-only: pre-seed
   *   `session._messageCounter` so a restored session's next sendMessage generates
   *   `msg-{N+1}` instead of restarting from `msg-1` and colliding with messages
   *   the dashboard cached from the previous process (#3700). Non-finite or
   *   negative values ignored.
   * @param {boolean} [options.conversationPersisted] - Internal/restore-only (#8418):
   *   the previous run's "claude has saved a conversation for `resumeSessionId`" bit,
   *   handed to a provider that tracks one (claude-tui) so a restart can tell a session
   *   that never completed a turn from one whose transcript has since been removed.
   *   Only `true` is forwarded; providers that do not read it ignore it.
   * @param {boolean} [options.skipPersist] - Internal: skip the sync persist flush. Used by
   *   `restoreState()`, which must seed history and budget after createSession before the
   *   state file is rewritten; otherwise each flush would overwrite the on-disk file with
   *   empty history and destroy the very data we're restoring.
   * @param {boolean} [options.skipPermissions] - #4208 / #4209: spawn the claude TUI with
   *   `--dangerously-skip-permissions` (and elide chroxy's permission hook + sidecar
   *   entirely). Forwarded to ClaudeTuiSession; other providers ignore it harmlessly via
   *   destructuring. When omitted, falls back to the SessionManager-wide
   *   `defaultSkipPermissions` (set from `chroxy start --dangerously-skip-permissions`).
   * @param {string} [options.preserveId] - Optional 32-char lower-case hex session id to
   *   reuse instead of generating a fresh `randomBytes(16).toString('hex')`. Invalid
   *   format OR a collision with an already-live entry falls back to a fresh random id
   *   so callers can safely pass any value. Primary use: `restoreState` reusing the
   *   persisted id so dashboard's localStorage-cached `activeSessionId` still resolves
   *   after a daemon restart (#4983).
   * @param {'explicit'|'replay'} [options.modelSource] - #7855: `replay` marks `model` as
   *   read back from saved state (an archive, a scheduled task) rather than asked for now.
   *   An unusable replayed id falls back to the provider default instead of failing create.
   *   Omitted means `explicit`.
   * @param {boolean} [options.isRestore] - Internal (#5316): marks a session created by
   *   `restoreState()`. When a provider's start() rejects ASYNCHRONOUSLY, the rejection
   *   handler preserves the restored history + worktree (registers a failed-restore)
   *   instead of fully destroying the session. Fresh sessions omit it and take the
   *   full-destroy path on start failure.
   * @param {object|null} [options.metadata] - #6691 (E-4): opaque per-session annotations
   *   set by an in-process caller (the orchestration engine tags its sessions with
   *   `{ orchestrationRunId, orchestrationRole }`, surfaced as optional session-list badge
   *   fields). NOT settable over the wire (the create_session handler whitelists its
   *   fields), and NOT persisted — in-memory only in v1; restart-reconcile re-establishes
   *   it (#6743). The ONE exception is `scheduledTaskId` (#8571), which is persisted as
   *   a restore HINT (see `_serializeSessionEntry`): after a restart it is held inert on
   *   the entry, never in `metadata`, until the scheduler adopts the session
   *   (`adoptScheduledTask`). Every other key is dropped across a restart.
   * @param {Function} [options.onMissingWorktreeRecreated] - Internal: mark the saved restore
   *   snapshot before provider construction/start can fail and leave the checkout behind.
   * @returns {string} sessionId
   */
  createSession({ name, nameOrigin, cwd, model, permissionMode, preferredPermissionMode, resumeSessionId, takeoverAccounting, nativeResume, takeoverThreadId, conversationPersisted, provider, connectionId, restoredAgentConnection, worktree, restoreWorktreePath, restoreWorktreeRepoDir, restoreWorktreeOrigin, onMissingWorktreeRecreated, sandbox, codexSandbox, environmentId, containerId, containerUser, containerCliPath, promptEvaluator, promptEvaluatorSkipPattern, chroxyContextHint, sessionPreamble, stdinForwardingDisabled, disabledMcpServers, bootedModel, messageCounter, skipPermissions, agentCommId, metadata = null, skipPersist = false, preserveId, isRestore = false, bootRestore = false, restorePermissionMode = false, allowAuto = true, modelSource, nameIdempotencyKey, successorOf } = {}) {
    this._assertWorktreeNotReclaiming({ cwd: cwd || this._defaultCwd, restoreWorktreePath, preserveId })
    this._assertWorktreeNotReclaiming({ cwd: environmentId ? this._environmentManager?.getHostMountCwd?.(environmentId) : null })
    // #6036 — front-half SRP extraction: preflight + isolation + provider/preset
    // resolution (incl. the limit guard, cwd check, id/name, #2962 preflight,
    // #5985 user-shell gate, #3403 model fallback, worktree create/restore, and
    // #5553 preset fold) all live in `_resolveCreateSessionPlan`. It throws the
    // same errors in the same order the inline code did; this method then
    // consumes the validated plan to build providerOpts, construct, register,
    // and start. Both halves stay in the same file so the BaseSession opt
    // forwarding stays readable next to the construction it feeds.
    const plan = this._resolveCreateSessionPlan({
      name,
      cwd,
      model,
      permissionMode,
      nativeResume,
      restorePermissionMode,
      allowAuto,
      provider,
      connectionId,
      restoredAgentConnection,
      worktree,
      restoreWorktreePath,
      restoreWorktreeRepoDir,
      restoreWorktreeOrigin,
      onMissingWorktreeRecreated,
      sessionPreamble,
      preserveId,
      resumeSessionId,
      isRestore,
      modelSource,
      nameIdempotencyKey,
      successorOf,
    })
    const {
      sessionId,
      sessionName,
      nameAllocation,
      resolvedCwd,
      resolvedModel,
      resolvedPermissionMode,
      resolvedProvider,
      ProviderClass,
      worktreePath,
      worktreeRepoDir,
      worktreeOrigin,
      presetDescriptor,
      effectiveSessionPreamble,
      connectionResolution,
      verifiedBinary,
    } = plan

    if (nativeResume && (!isRestore || ProviderClass.nativeResumeDriver !== NATIVE_RESUME_DRIVER)) {
      throw nativeRestoreError('DRIVER_INCOMPATIBLE', 'saved native state cannot be routed into another provider or driver')
    }
    // #9527: taking over an outside Codex thread needs the app-server driver,
    // and is a fresh session — never a restore of Chroxy's own saved thread.
    if (takeoverThreadId && (isRestore || nativeResume || ProviderClass.nativeResumeDriver !== NATIVE_RESUME_DRIVER)) {
      throw new Error('Taking over a Codex thread needs the Codex app-server provider')
    }
    if (isRestore && resolvedProvider === 'codex' && ProviderClass.nativeResumeDriver !== NATIVE_RESUME_DRIVER && !resumeSessionId) {
      throw nativeRestoreError('LOCATOR_MISSING', 'this saved Codex state has no native resume identity; create a new session explicitly')
    }
    const providerOpts = {
      cwd: resolvedCwd,
      model: resolvedModel,
      permissionMode: resolvedPermissionMode,
      port: this._port,
      apiToken: this._apiToken,
      resumeSessionId: resumeSessionId || null,
      ...(ProviderClass.nativeResumeDriver === NATIVE_RESUME_DRIVER ? {
        nativeResume: isRestore ? nativeResume || null : null,
        nativePermissionFallback: isRestore && resolvedPermissionMode === 'approve' &&
          (permissionMode == null || permissionMode === nativeResume?.permissionMode),
        isRestore,
        takeoverThreadId: takeoverThreadId || null,
        nativeResumePersist: () => this._flushPersistOrWarn(sessionId),
      } : {}),
      transforms: this._transforms,
      // Provider id flows into BaseSession so the skills loader can apply
      // the `providers:` filter (#3198) and pick a per-provider injection
      // default (#3200). Same string SessionManager uses to pick the
      // ProviderClass via getProvider() — the registry key.
      provider: resolvedProvider,
      // #7835: production-created API BYOK sessions compile the authored
      // project chain. Direct unit constructors remain explicit via their
      // injectable loader seam and never touch a developer's real machine root.
      loadProjectInstructions: true,
    }
    if (connectionResolution) {
      providerOpts.connectionAuthRoute = connectionResolution.definition.authRoute
      if (connectionResolution.childEnv) providerOpts.connectionChildEnv = connectionResolution.childEnv
      // #8030: renamed from connectionVerifiedBinary on the plan object, but
      // still forwarded under the SAME providerOpts key — every existing
      // consumer of `opts.connectionVerifiedBinary` is unaffected.
      if (verifiedBinary) providerOpts.connectionVerifiedBinary = verifiedBinary
      if (connectionResolution.definition.authRoute === 'native' && verifiedBinary) {
        providerOpts.connectionRuntimePreflight = () => {
          const repeated = runProviderPreflight(ProviderClass, {
            provenance: this._binaryProvenanceOptions(),
          })
          if (repeated.binaryPath !== verifiedBinary) {
            const err = new Error('The verified provider binary path changed before the explicit native route could start.')
            err.code = 'NATIVE_RUNTIME_UNVERIFIED'
            throw err
          }
          return repeated.binaryPath
        }
      }
    }
    // #8030: per-spawn re-verification, wired for EVERY provider (not just an
    // agent-connection session) whenever create-time preflight ran and gave us
    // a path — `verifiedBinary` is null when preflight was skipped
    // (this._skipPreflight, test-only) or the provider is containerised
    // (runProviderPreflight returns binaryPath:null for those; the binary
    // lives inside the container, unreachable to a host-side re-verify).
    // #8035: `spawnPreflight` is a BaseSession opt now (stored as
    // `this._spawnPreflight`, forwarded to every picker subclass via
    // `BASE_SESSION_OPT_KEYS` — see base-session.js), so SdkSession AND
    // JsonlSubprocessSession's Gemini / Codex-exec subclasses both consume it
    // per spawn (each execs a NEW process every turn, so "verified once at
    // create" doesn't cover turn two onward). #8038: claude-cli, claude-tui
    // and codex app-server's default route also call `_gatedSpawnBinary` now
    // — every (re)spawn on every route (first start, model switch,
    // permission-mode change, post-Stop revival, crash respawn, PTY respawn,
    // app-server's one-shot `start()`) re-verifies against this exact pinned
    // path. A refusal on a respawn does not burn that provider's respawn
    // budget — see `_refuseSpawn` on BaseSession.
    if (verifiedBinary) {
      providerOpts.spawnPreflight = () => this._verifyPinnedSpawn(ProviderClass, verifiedBinary)
    }
    // #6638: per-session codex sandbox mode (read-only / workspace-write /
    // danger-full-access). Codex-specific opt read directly by CodexAppServerSession;
    // ignored by other providers.
    if (codexSandbox) providerOpts.codexSandbox = codexSandbox
    if (this._maxToolInput) providerOpts.maxToolInput = this._maxToolInput
    if (this._resultTimeoutMs != null) providerOpts.resultTimeoutMs = this._resultTimeoutMs
    if (this._hardTimeoutMs != null) providerOpts.hardTimeoutMs = this._hardTimeoutMs
    // #5288: forward the operator-configured hard-quiesce window (incl. 0 =
    // disable). null = unset → BaseSession applies its 4h default.
    if (this._backgroundShellHardQuiesceMs != null) providerOpts.backgroundShellHardQuiesceMs = this._backgroundShellHardQuiesceMs
    // #4601: per-provider streamStallTimeoutMs override resolution. Lookup
    // is by RESOLVED provider id (the same key SessionManager used to fetch
    // the ProviderClass from `getProvider()` above) so a session whose
    // explicit `provider` arg differs from the server default picks up the
    // override for its actual provider rather than the default. When the
    // map has an entry for `resolvedProvider` it wins over the global value;
    // `hasOwnProperty` keeps `0` (explicit per-provider disable) honoured.
    // When the entry is absent we fall back to the global
    // `_streamStallTimeoutMs` (or omit the key entirely so BaseSession's
    // 5min default applies).
    const perProviderStall = this._providerStreamStallTimeoutMs
    if (perProviderStall && Object.prototype.hasOwnProperty.call(perProviderStall, resolvedProvider)) {
      providerOpts.streamStallTimeoutMs = perProviderStall[resolvedProvider]
    } else if (this._streamStallTimeoutMs != null) {
      providerOpts.streamStallTimeoutMs = this._streamStallTimeoutMs
    }
    if (this._mcpToolCallTimeoutMs != null) providerOpts.mcpToolCallTimeoutMs = this._mcpToolCallTimeoutMs
    if (this._mcpStartCapMs != null) providerOpts.mcpStartCapMs = this._mcpStartCapMs
    // Skills size budgets — pass through if configured. BaseSession forwards
    // these to loadActiveSkillsLayered. (#3202)
    if (this._maxSkillBytes !== null) providerOpts.maxSkillBytes = this._maxSkillBytes
    if (this._maxTotalSkillBytes !== null) providerOpts.maxTotalSkillBytes = this._maxTotalSkillBytes
    // Per-provider skill allowlist — passed through verbatim. BaseSession
    // resolves the per-provider entry against the session's `provider`
    // key when constructing the loader options. (#3207)
    if (this._providerSkillAllowlist !== null) {
      providerOpts.providerSkillAllowlist = this._providerSkillAllowlist
    }
    // Skill content-hash trust mode (#3204). Only forwarded when the
    // operator explicitly configured one of 'warn' / 'block' — leaves
    // BaseSession's no-op default in place when omitted.
    if (this._trustMismatchMode !== null) {
      providerOpts.trustMismatchMode = this._trustMismatchMode
    }
    // #4664: per-session toggle/string settings (promptEvaluator,
    // chroxyContextHint, sessionPreamble) are forwarded through the
    // registry so adding a new knob is one entry in
    // PER_SESSION_SETTINGS rather than another `if (typeof x === ...)`
    // block here. Each registry entry's `acceptFromWire` predicate
    // mirrors the original per-knob shape — non-matching values are
    // dropped so BaseSession's constructor coerce applies the default.
    forwardPerSessionSettingsToProviderOpts(providerOpts, {
      promptEvaluator,
      chroxyContextHint,
      // #5553: the repo preamble is folded into the session-level preamble
      // (repo first, capped) above. Forward the FOLDED result so the repo
      // preamble lands in `sessionPreamble` and reaches every provider via
      // BASE_SESSION_OPT_KEYS.
      sessionPreamble: effectiveSessionPreamble,
    })
    // #3639: per-session promptEvaluatorSkipPattern. Kept out of the
    // per-session-settings registry because the wire shape ('non-empty
    // string OR null/empty to clear', with pre-validation regex compile)
    // doesn't fit the boolean/string factory. Only string sources are
    // forwarded; null, empty string, or non-string values use
    // BaseSession's `null` default. Validation (regex compile) happens
    // inside BaseSession so a hand-edited state file with a malformed
    // source falls back to null without crashing session creation.
    if (typeof promptEvaluatorSkipPattern === 'string' && promptEvaluatorSkipPattern.length > 0) {
      providerOpts.promptEvaluatorSkipPattern = promptEvaluatorSkipPattern
    }
    // #3540: hydrate the persisted stdin_disabled flag onto the new
    // session so restoreState() round-trips correctly. Only forwarded
    // when explicitly true — undefined/false uses the SdkSession
    // constructor default (`false`). Forwarded blindly to providerOpts
    // (non-Sdk providers ignore the unknown key via destructuring; the
    // signal only originates from SidecarProcess paths).
    if (stdinForwardingDisabled === true) {
      providerOpts.stdinForwardingDisabled = true
    }
    // #8418: the restored "claude saved a conversation for this id" bit. Only
    // `true` is forwarded: absent / false / malformed is the pre-#8418 meaning
    // ("nothing known"), which is what a provider's own default already is.
    if (conversationPersisted === true) {
      providerOpts.conversationPersisted = true
    }
    // #6824: per-session parked (disabled) MCP server names. Byok-local opt —
    // forwarded only when it's a non-empty array of strings so non-BYOK
    // providers (which ignore the unknown key via the opt picker) never see a
    // meaningless value, and older state files (no field) restore cleanly. The
    // BYOK session filters this against its own config, so a stale name is a
    // harmless no-op.
    if (Array.isArray(disabledMcpServers) && disabledMcpServers.length > 0) {
      providerOpts.disabledMcpServers = disabledMcpServers.filter((n) => typeof n === 'string')
    }
    // #4208 / #4209: per-session skipPermissions, with the server-wide
    // default as fallback. Only forwarded when truthy so non-TUI providers
    // never see a `skipPermissions: false` key they have to destructure
    // around (kept consistent with the existing "forward only when set"
    // discipline above). Boolean coerce defensively in case a hand-edited
    // state file or future protocol drift sends a truthy non-boolean.
    const resolvedSkipPermissions = typeof skipPermissions === 'boolean'
      ? skipPermissions
      : this._defaultSkipPermissions
    if (resolvedSkipPermissions) providerOpts.skipPermissions = true
    // Sandbox: per-session overrides server-level default
    const resolvedSandbox = sandbox || this._sandbox
    if (resolvedSandbox) providerOpts.sandbox = resolvedSandbox
    // External container support (EnvironmentManager integration)
    if (containerId) providerOpts.containerId = containerId
    if (containerUser) providerOpts.containerUser = containerUser
    if (containerCliPath) providerOpts.containerCliPath = containerCliPath
    providerOpts.allowDevcontainerCompose = this._allowDevcontainerCompose
    providerOpts.allowDevcontainerBuild = this._allowDevcontainerBuild
    // #6771: hand the durable per-project permission rule store to the session so
    // its PermissionManager (SDK / BYOK / codex-app-server) can seed persistent
    // rules for this cwd and persist an `allowAlways` decision. A runtime handle,
    // forwarded via BASE_SESSION_OPT_KEYS.
    providerOpts.permissionRuleStore = this.permissionRuleStore
    const session = new ProviderClass(providerOpts)
    const agentConnection = connectionResolution
      ? {
        ...connectionResolution.descriptor,
        model: {
          requested: typeof model === 'string' && model.length > 0 ? model : null,
          resolved: null,
        },
      }
      : createLegacyAgentConnection({
        runtime: resolvedProvider,
        ProviderClass,
        model: resolvedModel,
        authInfo: getProviderAuthInfo(resolvedProvider, ProviderClass),
      })
    // This snapshot is deliberately descriptor-only. Secret material used to
    // construct a child environment stays in providerOpts and is never attached
    // to the session entry, persistence payload, events, or logs.
    session.agentConnection = agentConnection
    // Pre-seed `bootedModel` from a restored snapshot so the dashboard can
    // surface the session's actual model immediately on reconnect, without
    // waiting for the next CLI init event to repopulate it (#3700b). Only
    // accept non-empty strings so older state files (no field) round-trip
    // as `null`.
    if (typeof bootedModel === 'string' && bootedModel.length > 0) {
      session.bootedModel = bootedModel
    }
    // Pre-seed `_messageCounter` so the next sendMessage on a restored
    // session generates `msg-{N+1}` instead of restarting from `msg-1`
    // and colliding with messages the dashboard cached from the
    // previous process (#3700). Only accept finite non-negative numbers.
    if (typeof messageCounter === 'number' && Number.isFinite(messageCounter) && messageCounter >= 0) {
      session._messageCounter = messageCounter
    }

    // Derive isolation mode from actual session state, ignoring client-provided value
    // when it conflicts with reality (e.g. isolation:'container' with a non-container provider)
    let resolvedIsolation = 'none'
    if (worktreePath) resolvedIsolation = 'worktree'
    else if (ProviderClass.capabilities?.containerized) resolvedIsolation = 'container'
    else if (resolvedSandbox) resolvedIsolation = 'sandbox'

    const previousMode = isRestore || restorePermissionMode
      ? [preferredPermissionMode, permissionMode, isRestore ? nativeResume?.permissionMode : undefined]
        .find(mode => ALLOWED_PERMISSION_MODE_IDS.has(mode))
      : undefined
    const permissionModeFallback = ALLOWED_PERMISSION_MODE_IDS.has(previousMode) && previousMode !== resolvedPermissionMode
      ? { saved: previousMode, effective: resolvedPermissionMode }
      : null
    const entry = {
      session,
      name: sessionName,
      // A display title alone cannot distinguish a chosen name from a prompt preview.
      nameOrigin: nameAllocation ? 'project' : (['declared', 'explicit', 'project', 'default', 'prompt'].includes(nameOrigin) ? nameOrigin
        : (!isRestore && !name && !successorOf ? 'default' : null)),
      cwd: resolvedCwd,
      provider: resolvedProvider,
      permissionModeFallback,
      agentConnection,
      createdAt: Date.now(),
      worktreePath,
      // Original repo dir needed to recover a missing worktree.
      // #5310: set in both the create and restore-rebind branches above so it
      // survives a restart (was `worktreePath ? baseCwd : null`, which on
      // restore wrongly resolved to the worktree dir / null).
      worktreeRepoDir,
      worktreeOrigin,
      _recreatedMissingWorktree: plan.recreatedMissingWorktree,
      isolation: resolvedIsolation,
      sandbox: Boolean(resolvedSandbox),
      sandboxSettings: resolvedSandbox || null,
      environmentCwd: environmentId ? this._environmentManager?.getHostMountCwd?.(environmentId) || null : null,
      // #5316 (WP-2.2) — marks a session created by restoreState(). When a
      // provider's start() rejects ASYNCHRONOUSLY (claude-tui spawns its PTY in
      // an async start()), the .catch() below must preserve the restored history
      // + worktree binding instead of destroying them. A fresh start failure
      // drops the session but also keeps its worktree.
      _isRestore: isRestore === true,
      // Boot recovery can reject after restoreState() returns. Keep the
      // provenance on the attempt until the provider has actually started.
      _bootRestoring: bootRestore,
      // #4072: cumulative usage accumulator (tokens + cost) populated by
      // _trackUsage on every priced `result` event. Subscription-only
      // providers (e.g. claude-tui) emit `result` without `cost`, so the
      // accumulator stays at zero for them and the dashboard / app side
      // knows to skip the cost badge.
      cumulativeUsage: makeZeroCumulativeUsage(),
      // #5553: the resolved per-repo session-preset descriptor (or null). The
      // create_session handler reads this off the entry to (a) disclose the
      // preset metadata on the session_switched reply and (b) stage the seed
      // editable into the new session's composer. Not persisted — it is
      // re-resolved from disk on every fresh create, and restores skip folding.
      sessionPreset: presetDescriptor,
      // #6691 (E-4): opaque per-session annotations set by the caller (the
      // orchestration engine tags its sessions with { orchestrationRunId,
      // orchestrationRole } for the session-list badges). In-memory only in v1 —
      // not persisted; a restart-reconcile re-establishes it (E-3 part 3).
      metadata: metadata || null,
      // #7552: the container environment this session was created INTO, or null.
      // The untag side is `_cleanupSessionMaps`, the single funnel every session
      // takes out of `_sessions`.
      //
      // #7561: this and the three container fields below are now PERSISTED
      // (`_serializeSessionEntry`) and re-resolved on restore
      // (`_resolveRestoredContainerBinding`). They were in-memory only, which
      // meant a restored `docker-sdk` session came back with no containerId —
      // and `DockerSdkSession` reads that absence as "I own the container", so
      // `start()` launched a BRAND NEW default `node:22-slim` container instead
      // of re-entering the operator's configured one. Not a host escape, but an
      // escape from the containment the operator configured (image, devcontainer
      // mounts, sanitised env, resource limits), which is why the binding has to
      // round-trip.
      environmentId: (typeof environmentId === 'string' && environmentId.length > 0) ? environmentId : null,
      // The resolved container this session talks to. Recorded as PASSED (not
      // read back off the provider, whose `_containerId` is mutated at runtime
      // when it owns the container) so the persisted shape says what the session
      // was created against.
      containerId: (typeof containerId === 'string' && containerId.length > 0) ? containerId : null,
      containerUser: (typeof containerUser === 'string' && containerUser.length > 0) ? containerUser : null,
      containerCliPath: (typeof containerCliPath === 'string' && containerCliPath.length > 0) ? containerCliPath : null,
    }

    // Install provider accounting before start() can emit anything. The new
    // Chroxy session keeps its own zero usage counters and budget balance.
    if (resumeSessionId && takeoverAccounting?.conversationId === resumeSessionId && RUNNING_COST_PROVIDERS.has(resolvedProvider)) {
      const { cost, billing } = takeoverAccounting
      if (Number.isFinite(cost)) {
        entry.lastReportedCost = cost
        entry.lastReportedCostSessionId = resumeSessionId
      }
      if (billing) {
        entry.billingByConversation = Object.create(null)
        entry.billingByConversation[resumeSessionId] = billing
        if (billing.monthlyAmbiguous) entry.cumulativeUsage.costApproximate = true
      }
    }

    this._rememberGitBoundary(entry)
    this._sessions.set(sessionId, entry)
    // The session exists: tie its reserved project number to it. Best effort — a failure
    // never fails the create (the number is simply left unbound).
    if (nameAllocation?.key && nameIdempotencyKey !== undefined) this._bindProjectName(nameAllocation, nameIdempotencyKey, sessionId)
    // #7552: TAG the environment as soon as the entry is live — paired with the
    // untag in `_cleanupSessionMaps`, the single funnel every session takes out
    // of `_sessions`. Attaching here rather than after `start()` keeps the pair
    // symmetric: a start() failure (sync throw or async rejection) runs that
    // same cleanup, so the tag is removed on the failure paths too.
    if (entry.environmentId) this._environmentManager?.addSession(entry.environmentId, sessionId)
    // Mailbox (#5914 follow-up): auto-register the session's AGENT_COMM_ID so the
    // live-interrupt route resolves agent -> session WITHOUT a separate POST
    // /api/mailbox/register. registerAgentCommId is the authoritative validator
    // (drops control chars / over-length to a no-op) and must run AFTER the entry
    // is in _sessions. Cleared on removal by _cleanupSessionMaps.
    if (agentCommId) this.registerAgentCommId(sessionId, agentCommId)
    metrics.inc('sessions.created')
    // Start the idle timer without recording user/agent activity before any has occurred.
    this._timeoutManager.touchActivity(sessionId)
    this._wireSessionEvents(sessionId, session)

    // Use the original plan even if a delayed start changes the live entry.
    const freshWorktree = Boolean(worktreePath && !isRestore && !restoreWorktreePath)
    try {
      const result = session.start()
      // Guard: if start() returns a thenable, catch async rejections (#1141).
      // claude-tui's start() spawns its PTY asynchronously and (as of #5316)
      // REJECTS when the PTY fails to come up, so this is the primary failure
      // signal for that provider.
      if (result && typeof result.then === 'function') {
        // #8861: keep a SETTLE handle on the entry. `_handleAsyncStartFailure`
        // still runs on every rejection exactly as the bare `.catch` did (fresh
        // AND restored sessions); the handle only lets a caller that needs to
        // know how the start ended (retryFailedRestore) await it. It never
        // rejects, so it adds no unhandled rejection of its own — and a throw
        // inside `_handleAsyncStartFailure` is logged rather than escaping, the
        // same place it would otherwise have surfaced as an unhandled one. A
        // sync start() (sdk-session) leaves no handle.
        //
        // #8872: until the start settles the session is in `_sessions` but not
        // yet usable — and, for a restore, may still be re-parked. `listSessions`
        // reports it as `starting` so no client offers it as openable, and the
        // success branch announces the change so every client's list refreshes.
        // The rejection branch needs no announcement of its own: the restore
        // path emits `session_restore_failed` and the fresh path emits
        // `session_create_failed`, and the ws-forwarding listener for each
        // queues the refreshed `session_list` (queueStartOutcomeSessionList).
        // `session_destroyed` itself announces nothing.
        //
        // #8876: the wait is bounded. A start() that never settles (Codex
        // app-server has no startup timeout of its own) is rejected with
        // START_TIMEOUT after `providerStartDeadlineMs`, so it runs the same
        // `_handleAsyncStartFailure` path as any other rejection. A late
        // settlement of the underlying start is ignored, so it can neither
        // double-announce nor surface as an unhandled rejection.
        entry._starting = true
        const deadlineMs = providerStartDeadlineMs(session)
        const onOk = () => {
          entry._starting = false
          if (!session.defersStartupReady) entry._bootRestoring = false
          // Only for the entry that is still live: a session destroyed (or
          // re-created under the same id) before its start resolved has
          // nothing to announce.
          if (this._sessions.get(sessionId) === entry && !entry._destroying) {
            this.emit('session_start_settled', { sessionId })
            if (!isRestore) this._refreshLiveModelsAfterStart(sessionId, session, entry)
          }
          return { ok: true }
        }
        const onErr = (err) => {
          entry._starting = false
          // Only for the entry that is still live: with a deadline, a timer
          // from a session that was destroyed and re-created under the same
          // id (a failed-restore retry reuses the id) would otherwise tear
          // down the NEW entry.
          if (this._sessions.get(sessionId) === entry) {
            try {
              this._handleAsyncStartFailure(sessionId, err, freshWorktree)
            } catch (handlerErr) {
              log.error(`Async start() failure handler threw for session ${sessionId}: ${handlerErr?.stack || handlerErr}`)
            }
          }
          return { ok: false, error: err }
        }
        // The handlers run DIRECTLY off the provider's promise (one microtask
        // hop, as before the deadline existed). `done` makes the first of
        // {settlement, deadline} the only one handled. Usually a late one would
        // find its entry gone anyway, but not when the failure path threw
        // before the entry left `_sessions` (a throwing listener): without the
        // flag a late resolve would then announce a timed-out session as
        // settled.
        entry._startSettled = new Promise((resolve) => {
          let done = false
          let timer = null
          const finish = (handler) => (arg) => {
            if (done) return
            done = true
            if (timer) clearTimeout(timer)
            resolve(handler(arg))
          }
          if (deadlineMs !== null) {
            timer = setTimeout(() => finish(onErr)(Object.assign(
              new Error(`Provider did not finish starting within ${Math.round(deadlineMs / 1000)}s`),
              { code: 'START_TIMEOUT' },
            )), deadlineMs)
            timer.unref?.()
          }
          result.then(finish(onOk), finish(onErr))
        })
      } else {
        if (!session.defersStartupReady) entry._bootRestoring = false
      }
    } catch (err) {
      // Clean up phantom session on start() failure (Guardian FM-03)
      const hint = freshWorktree && this._retainFailedStartWorktree(sessionId, entry)
      // Mirror destroySession() teardown order: detach listeners before destroy
      session.removeAllListeners()
      session.on('error', () => {})
      try {
        session.destroy()
      } catch (destroyErr) {
        log.error(`Failed to destroy session ${sessionId} during start() failure cleanup: ${destroyErr?.stack || destroyErr}`)
      }
      this._cleanupSessionMaps(sessionId)
      // #10426: even a newly created worktree can contain provider writes.
      // Keep restore errors unchanged for the existing retry path (#5310).
      throw hint ? startFailureWithWorktree(err, hint) : err
    }

    log.info(`Created session ${sessionId} "${sessionName}" ${formatSessionCount(this._sessions.size, this.maxSessions)}`)
    this.emit('session_created', { sessionId, name: sessionName, cwd: resolvedCwd })

    // #5554 Phase 2: record the skills that ACTIVATED for this fresh session.
    // The narrowest reliable point — `session._skills` is the active set the
    // loader actually injected into this session's prompt (provider-scoped,
    // manual-activation-resolved), and the sessionId + repo (resolvedCwd) are
    // now known. Skip restores (re-hydrating a session is not a new use) and
    // guard everything so a usage-log failure can never break session creation.
    if (!isRestore) {
      try {
        const activeSkills = Array.isArray(session?._skills)
          ? session._skills.map(s => (s && typeof s.name === 'string' ? s.name : null)).filter(Boolean)
          : []
        if (activeSkills.length > 0) {
          this.skillsUsageRecorder?.record({ sessionId, repo: resolvedCwd, skills: activeSkills })
        }
      } catch (err) {
        log.debug(`skills-usage: failed to record activation for ${sessionId} (non-fatal): ${getErrorMessage(err, err)}`)
      }
    }
    // Flush synchronously — a new session must survive an abrupt shutdown,
    // otherwise rebuilds / crashes during the 2s debounce window lose it.
    // Exception: restoreState calls us in a loop and seeds history/budget
    // AFTER this returns; flushing here would write empty history to disk
    // and permanently discard the data being restored.
    if (!skipPersist) this._flushPersistOrWarn(sessionId)
    return sessionId
  }

  // A provider can write before rejecting or after destroy() returns. Pin the
  // decision even for a listener that calls destroySession itself (#10426).
  _retainFailedStartWorktree(sessionId, entry) {
    entry._retainWorktreeOnStartFailure = true
    if (sessionRunsIsolated(entry)) {
      try { this._rememberGitBoundary(entry) } catch (err) {
        log.warn(`Could not register worktree for isolated session ${sessionId}: ${err.message}`)
      }
    }
    // The failure may reach other subscribers. Give only the relative folder.
    const location = `folder ${sessionId} in the host's Chroxy worktrees directory`
    try {
      this._markWorktreeRetained(sessionId)
      return `Chroxy skipped worktree removal. Check ${location}.`
    } catch {
      log.warn(`Could not confirm worktree retention after startup failed for session ${sessionId}`)
      return `Chroxy skipped worktree removal but could not confirm durable retention. Back up any work in ${location}.`
    }
  }

  /**
   * Handle a provider start() that rejects ASYNCHRONOUSLY (#1141 guard path).
   * claude-tui spawns its PTY in an async start() that, as of #5316 (WP-2.2),
   * rejects when the PTY fails to come up.
   *
   * For a FRESH session, drop the failed session without archiving it,
   * but keep the worktree in case the provider wrote files (#10426).
   *
   * For a RESTORED session, destroySession() would erase the restored history
   * and drop its binding to the existing checkout. Instead snapshot the entry
   * into a failed-restore payload — which serializeState() writes back to disk,
   * preserving history + worktree binding for a future retry — tear down only
   * the live (dead) provider, and surface session_restore_failed so the client
   * shows the "needs attention" / retry affordance.
   * @param {string} sessionId
   * @param {Error} err - The rejection from start()
   * @param {boolean} freshWorktree - This start created a new worktree.
   * @private
   */
  _handleAsyncStartFailure(sessionId, err, freshWorktree) {
    const entry = this._sessions.get(sessionId)
    // Already gone — destroyed elsewhere (e.g. a concurrent destroySession or a
    // respawn_exhausted teardown) before this rejection landed. Nothing to do.
    if (!entry) return
    const message = err?.message || String(err)
    log.error(`Async start() rejected for session ${sessionId}: ${message}${err?.stack ? '\n' + err.stack : ''}`)

    if (!entry._isRestore) {
      // #5731: surface the failure while subscribers can still see the session.
      // Pin retention before listeners or teardown can change the worktree.
      const hint = freshWorktree && this._retainFailedStartWorktree(sessionId, entry)
      if (err && !err.code) {
        try { err.code = 'START_FAILED' } catch { /* The event still carries the fallback code. */ }
      }
      const notify = () => this.emit('session_create_failed', {
        sessionId,
        name: entry.name,
        provider: entry.provider || this._providerType,
        cwd: entry.cwd,
        model: entry.session?.model || null,
        errorCode: err?.code || 'START_FAILED',
        errorMessage: hint ? `${message}\n${hint}` : message,
      })
      if (!freshWorktree) {
        notify()
        if (this._sessions.get(sessionId) === entry) this.destroySession(sessionId, { archive: false })
        return
      }
      try {
        notify()
      } finally {
        if (this._sessions.get(sessionId) === entry) this.destroySession(sessionId, { archive: false, retainWorktree: true })
      }
      return
    }

    // Restore-rebind: preserve history + worktree, mark the session as a failed
    // restore so it round-trips to disk and surfaces in the needs-attention UI.
    const saved = this._serializeSessionEntry(sessionId, entry)
    // #9927: a boot retry of an already-parked entry keeps that failure's identity.
    if (entry._bootRestoring && entry._parkedFailedRestore) saved.failedRestore = entry._parkedFailedRestore
    // Detach + destroy ONLY the live provider (frees the dead PTY). This does
    // NOT remove the worktree — that's a SessionManager concern (_removeWorktree),
    // and we deliberately keep the rebound worktree intact for the retry.
    entry.session.removeAllListeners()
    entry.session.on('error', () => {}) // swallow stray error during destroy
    try {
      entry.session.destroy()
    } catch (destroyErr) {
      log.error(`Failed to destroy provider for failed restore ${sessionId}: ${destroyErr?.stack || destroyErr}`)
    }
    // Snapshot is captured above, so dropping the live history map is safe.
    this._cleanupSessionMaps(sessionId)
    // Stamp the code so the live `session_restore_failed` emit below and a
    // LATER reconnect via getFailedRestores() (which defaults a code-less error
    // to 'RESTORE_FAILED') report the SAME errorCode for this failure. claude-tui
    // rejects start() with a bare Error (no .code), so without this the same
    // failure would surface as START_FAILED to clients present at failure time
    // and RESTORE_FAILED to clients that reconnect afterwards.
    if (err && !err.code) err.code = 'START_FAILED'
    this._registerFailedRestore(saved, err, { replay: entry._bootRestoring })
    this._emitFailedRestore(sessionId, 'START_FAILED', message)
    // Persist now so the preserved history survives an abrupt shutdown before
    // the next debounced write.
    this._flushPersist()
  }

  _lifecycleGitArgs(repoDir) {
    const config = sessionGitConfigArgsSync(repoDir)
    assertSessionGitConfig(config)
    return config.args
  }

  /**
   * Create a detached git worktree of `repoDir` at `worktreeDir`.
   * Shared by worktree session creation and #8856's restore-time recreation.
   * @param {string} repoDir - The git repository to branch the worktree from
   * @param {string} worktreeDir - Absolute path of the new worktree
   * @param {{ force?: boolean, commit?: string, noHooks?: boolean }} [opts]
   *   `force` lets git reuse a path that is still registered as a worktree of
   *   `repoDir` but missing on disk (a dir deleted without `git worktree
   *   remove`); without it git refuses the add. `commit` is what to check out
   *   (default `HEAD`). `noHooks` stops git running the repository's hooks.
   * @throws {WorktreeError} when repoDir is not a git repository or the add fails
   */
  _addDetachedWorktree(repoDir, worktreeDir, { force = false, commit = 'HEAD', noHooks = false } = {}) {
    assertHostGitAllowed(repoDir)
    assertHostGitAllowed(worktreeDir)
    assertSafeArgvValue(commit, 'worktree commit')
    if (!isGitRepoSync(repoDir)) {
      throw new WorktreeError(`Not a git repository: ${repoDir}`)
    }

    mkdirSync(dirname(worktreeDir), { recursive: true })

    const addArgs = this._lifecycleGitArgs(repoDir)
    if (noHooks) addArgs.push('-c', 'core.hooksPath=/dev/null')
    addArgs.push('-C', repoDir, 'worktree', 'add')
    if (force) addArgs.push('--force')
    addArgs.push('--detach', worktreeDir, commit)
    try {
      execFileSync(GIT, addArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf-8',
      })
    } catch (err) {
      const msg = err?.stderr?.trim() || err?.message || String(err)
      throw new WorktreeError(`Failed to create worktree: ${msg}`)
    }
  }

  /**
   * #8856: recreate a restored session's chroxy-managed worktree that was
   * deleted while the daemon was down or under a live session (typically by
   * the agent inside it removing its own cwd). The caller has already checked
   * that `worktreeDir` is exactly this session's `<worktreeBase>/<id>` (#5310),
   * so this never creates a checkout anywhere else.
   *
   * What is checked out depends on how the worktree went, and nothing that
   * still references the session's commits is replaced before they are pinned:
   * - Removed with `git worktree remove`: no registration is left, so a plain
   *   (non-force) add succeeds with a fresh detached checkout of the repo's
   *   HEAD. Commits made only on the old detached HEAD were already
   *   unreferenced by that removal. A plain add cannot replace anything.
   * - Deleted without git (`rm -rf`): git still has it registered, with the
   *   HEAD it last had, so the plain add fails. That HEAD is read back, pinned
   *   under `refs/chroxy/worktree-recovery/<id>`, and only then is the stale
   *   registration replaced (`--force`) by a checkout of that commit. If the
   *   HEAD cannot be read with certainty the restore fails and nothing is
   *   replaced. If the forced add fails, the pin stays and the next attempt
   *   (Retry) checks it out; it is dropped once a checkout references it.
   *   A pin is deliberately never removed anywhere else (not on destroy or
   *   dismiss): keeping one commit reachable is the point of it.
   * Either way the original directory was missing; changes saved only there
   * may be lost. Without the recreation the session could only ever be
   * parked as a failed restore whose Retry runs this same path and fails again.
   *
   * `repoDir` comes from the state file, so it is held to an absolute path and
   * the repository's hooks are not run. Writing that file already takes the
   * daemon user's own access, and the restored `cwd` it carries is where the
   * agent then runs, so this adds no authority beyond that. Disabling hooks
   * is combined with the shared config overrides for worktree lifecycle git.
   *
   * @param {string} worktreeDir - The session's expected worktree dir (missing)
   * @param {string|undefined} repoDir - The persisted worktreeRepoDir
   * @param {string} sessionId - Used for log messages only
   * @throws {SessionDirectoryError} when the repo dir is unknown, relative,
   *   missing or not a git repository, or the worktree cannot be recreated
   *   without risking its commits — the restore then fails and is parked
   */
  _recreateMissingWorktree(worktreeDir, repoDir, sessionId) {
    const missing = (reason) => new SessionDirectoryError(
      `Directory does not exist: ${worktreeDir} (the session's worktree was deleted and cannot be recreated: ${reason})`,
      worktreeDir,
    )
    // Never let an absent or relative repoDir reach `git -C`, which would
    // resolve it against the daemon's own cwd. A missing or non-git repoDir
    // fails the rev-parse inside _addDetachedWorktree, whose error names it.
    if (typeof repoDir !== 'string' || repoDir.length === 0) {
      throw missing('no repository is recorded for it')
    }
    if (!isAbsolute(repoDir)) {
      throw missing(`its recorded repository ${repoDir} is not an absolute path`)
    }
    const recoveryRef = `refs/chroxy/worktree-recovery/${basename(worktreeDir)}`
    assertSafeArgvValue(recoveryRef, 'recovery ref')
    let commit = this._readGitCommit(repoDir, recoveryRef)
    if (commit) {
      // A pin left by an earlier attempt must not replace a registration that
      // has since moved on (the session committed again and was deleted
      // again): forcing the old commit would drop the newer one's only ref.
      const registered = this._registeredWorktreeHead(repoDir, worktreeDir)
      if (registered === undefined) {
        throw missing(`git's worktree registrations could not be read, so the commit pinned at ${recoveryRef} cannot be checked against them`)
      }
      if (registered && registered !== commit) {
        throw missing(`git still registers it at ${registered}, which differs from the commit pinned at ${recoveryRef} (${commit}); resolve that by hand`)
      }
    } else {
      try {
        this._addDetachedWorktree(repoDir, worktreeDir, { noHooks: true })
        log.warn(`Recreated the deleted worktree for session ${sessionId} at ${worktreeDir} as a fresh detached checkout of ${repoDir} HEAD; changes saved only in the original directory may be lost (#8856)`)
        return
      } catch (plainErr) {
        commit = this._registeredWorktreeHead(repoDir, worktreeDir)
        if (!commit) throw missing(plainErr?.message || String(plainErr))
      }
      assertSafeArgvValue(commit, 'worktree commit')
      const pinArgs = [...this._lifecycleGitArgs(repoDir), '-c', 'core.hooksPath=/dev/null', '-C', repoDir, 'update-ref', recoveryRef, commit]
      try {
        execFileSync(GIT, pinArgs, { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8' })
      } catch (err) {
        throw missing(`could not pin its last HEAD ${commit}: ${err?.stderr?.trim() || err?.message || err}`)
      }
    }
    try {
      this._addDetachedWorktree(repoDir, worktreeDir, { force: true, commit, noHooks: true })
    } catch (err) {
      throw missing(`${err?.message || err}; its last HEAD stays pinned at ${recoveryRef}`)
    }
    const unpinArgs = [...this._lifecycleGitArgs(repoDir), '-c', 'core.hooksPath=/dev/null', '-C', repoDir, 'update-ref', '-d', recoveryRef]
    try {
      execFileSync(GIT, unpinArgs, { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8' })
    } catch (err) {
      log.warn(`Could not drop ${recoveryRef} in ${repoDir} after recreating the worktree: ${err?.stderr?.trim() || err?.message || err}`)
    }
    log.warn(`Recreated the deleted worktree for session ${sessionId} at ${worktreeDir} as a detached checkout of its last HEAD ${commit}; changes saved only in the original directory may be lost (#8856)`)
  }

  /**
   * The commit `ref` names in `repoDir`, or null when it does not exist or
   * does not peel to a commit.
   * @param {string} repoDir
   * @param {string} ref
   * @returns {string|null}
   */
  _readGitCommit(repoDir, ref) {
    const commitRef = `${ref}^{commit}`
    assertSafeArgvValue(commitRef, 'git ref')
    try {
      const out = execFileSync(GIT, [...this._lifecycleGitArgs(repoDir), '-C', repoDir, 'rev-parse', '--verify', '--quiet', commitRef], {
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf-8',
      }).trim()
      return /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(out) ? out : null
    } catch {
      return null
    }
  }

  /**
   * The HEAD commit git still records for `worktreeDir` as a worktree of
   * `repoDir`; null when it is not registered; undefined when the
   * registrations could not be read at all. Neither falsy result may
   * authorise replacing anything. Read NUL-delimited so no path spelling can
   * split a record, and compared against the path canonicalised the way git
   * stores it: resolved through the nearest ancestor that still exists (the
   * whole worktree base may be gone, under a symlinked prefix such as macOS
   * /var), with both realpath flavours (the native one expands Windows 8.3
   * short names), and on Windows with git's forward slashes and any letter
   * case folded by resolve() and toLowerCase().
   * @param {string} repoDir
   * @param {string} worktreeDir
   * @returns {string|null|undefined}
   */
  _registeredWorktreeHead(repoDir, worktreeDir) {
    const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
    const candidates = new Set([norm(worktreeDir)])
    let dir = resolve(worktreeDir)
    const rest = []
    for (;;) {
      let found = false
      for (const real of [realpathSync, realpathSync.native]) {
        try {
          candidates.add(norm(join(real(dir), ...rest)))
          found = true
        } catch { /* try the parent */ }
      }
      if (found) break
      const parent = dirname(dir)
      if (parent === dir) break
      rest.unshift(basename(dir))
      dir = parent
    }
    let out
    try {
      out = execFileSync(GIT, [...this._lifecycleGitArgs(repoDir), '-C', repoDir, 'worktree', 'list', '--porcelain', '-z'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf-8',
      })
    } catch {
      return undefined
    }
    let path = null
    let head = null
    for (const field of `${out}\0`.split('\0')) {
      if (field === '') {
        if (path !== null && head !== null && candidates.has(norm(path))) return head
        path = null
        head = null
      } else if (field.startsWith('worktree ')) {
        path = field.slice('worktree '.length)
      } else if (/^HEAD ([0-9a-f]{40}|[0-9a-f]{64})$/.test(field)) {
        head = field.slice('HEAD '.length)
      }
    }
    return null
  }

  /**
   * Final disposition for callers without an explicit retain decision.
   * Session teardown requests shutdown but never confirms writer exit. Even a
   * strict clean check here could miss a later write. No force or rm fallback.
   */
  _removeWorktree(worktreePath, repoDir, sessionId, { entry } = {}) {
    if (sessionRunsIsolated(entry)) {
      try { rememberSessionGitBoundary({ ...entry, worktreePath }) } catch (err) {
        log.warn(`Could not register worktree for isolated session ${sessionId}: ${err.message}`)
      }
      log.info(`Kept worktree for isolated session ${sessionId}; host git cleanup is unavailable`)
      return
    }
    try {
      assertHostGitAllowed(worktreePath)
      assertHostGitAllowed(repoDir)
    } catch (err) {
      log.warn(`Kept worktree for session ${sessionId}: ${err.message}`)
      return
    }
    if (hasWorktreeRetentionMarker(worktreePath)) {
      log.info(`Kept worktree for session ${sessionId}; retention marker present or unreadable`)
      return
    }
    log.info(`Kept worktree for session ${sessionId}; writer exit unconfirmed`)
  }

  _assertWorktreeNotReclaiming({ cwd, restoreWorktreePath, preserveId, mount = false }) {
    const base = this._worktreeBase || defaultWorktreeBase()
    for (const path of [cwd, restoreWorktreePath]) {
      if (typeof path !== 'string') continue
      // Interrupted removers must never receive new session work, after restart too.
      let names
      try { names = readdirSync(base) } catch { names = [] }
      for (const name of names.filter(n => /^\.removing-[a-f0-9]{32}$/.test(n))) {
        if ((mount ? worktreeOverlaps : worktreeContains)(resolve(base, name), path, { creation: true })) {
          throw new WorktreeError(`Interrupted worktree removal at ${name} in the worktrees folder. Manual recovery required.`)
        }
      }
    }
    for (const [id, path] of this._reclaimingWorktrees || []) {
      if (id === preserveId || (mount ? worktreeOverlaps : worktreeContains)(path, cwd, { creation: true }) || worktreeContains(path, restoreWorktreePath, { creation: true })) {
        throw new WorktreeError('This worktree is being reclaimed. Try again after it finishes.')
      }
    }
  }

  worktreeInUse(id, path) {
    // Do not use getSession(): it hides closing sessions. Failed restores
    // reserve their saved folder, including a differently named session's cwd.
    if (this._sessions.has(id) || this._failedRestores.has(id)) return true
    const entries = [...this._sessions.values(), ...[...this._failedRestores.values()].map(e => e.saved),
      ...(this._externalSessions?.getSessions() || [])]
    if (this.scheduledTaskStore?.unreadableCount()) throw new Error('Scheduled tasks are unreadable. Folder kept.')
    if (this.scheduledTaskStore?.list().some(task => worktreeContains(path, task.target?.cwd))) return true
    return this._environmentManager?.usesWorktree?.(path) || entries.some(e =>
      [e?.cwd, e?.worktreePath, e?.environmentCwd, e?.session?.cwd].some(p => worktreeContains(path, p)))
  }

  async withWorktreeReclaimLock(id, action) {
    this._reclaimingWorktrees ||= new Map()
    if (this._reclaimingWorktrees.has(id)) throw new Error('Another worktree check or removal is running. Try again later.')
    // Reserve before even waiting for restore/destroy's mutex.
    this._reclaimingWorktrees.set(id, resolve(this._worktreeBase || defaultWorktreeBase(), id))
    let release
    try {
      release = await this._locks.acquire(id)
      return await action()
    } finally {
      this._reclaimingWorktrees.delete(id)
      release?.()
    }
  }

  /**
   * Get a session entry by ID.
   * Returns null if the session does not exist or is currently being destroyed.
   * @returns {{ session: object, name: string, cwd: string, createdAt: number } | null}
   */
  getSession(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return null
    return entry
  }

  /**
   * #5553: read the resolved per-repo session preset for a session entry, in
   * the shape the create_session reply discloses to clients. Returns null when
   * the session has no preset (or is unknown). Never includes the preamble
   * TEXT (it's already folded into the prompt) — only its length + the seed
   * text (operator-facing, staged editable into the composer) + trust metadata.
   *
   * @param {string} sessionId
   * @returns {null | {
   *   source: 'daemon' | 'repo',
   *   active: boolean,
   *   trustState: 'trusted' | 'pending',
   *   enabled: boolean,
   *   seed: string,
   *   preambleLength: number,
   *   seedLength: number,
   *   capped: boolean,
   *   repoPath: string | null,
   * }}
   */
  getSessionPreset(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || !entry.sessionPreset) return null
    const p = entry.sessionPreset
    return {
      source: p.source,
      active: p.active,
      trustState: p.trustState,
      enabled: p.enabled,
      seed: p.seed || '',
      preambleLength: p.preambleLength,
      seedLength: p.seedLength,
      capped: !!p.capped,
      repoPath: p.repoPath || null,
    }
  }

  /**
   * #5553: resolve the per-repo session preset for an arbitrary cwd WITHOUT
   * creating a session. Powers the create-session modal's pre-create
   * disclosure ("this repo's preset applies") and the per-repo settings drawer.
   * Surfaces full preset metadata INCLUDING the preamble + seed text so the
   * drawer can show a read-only preview. Trust-gated identically to
   * createSession. Returns null when there is no preset.
   *
   * @param {string} cwd
   * @returns {null | object}
   */
  resolveSessionPresetForCwd(cwd) {
    try {
      return resolveSessionPreset(cwd, {
        trustStore: this.presetTrustStore,
        configPath: this.presetConfigPath || undefined,
      })
    } catch (err) {
      log.warn(`resolveSessionPresetForCwd failed (non-fatal): ${getErrorMessage(err, 'error')}`)
      return null
    }
  }

  /**
   * #5553: approve the CURRENT content hash of a repo-local preset so it
   * becomes trusted (and active for future sessions). Re-resolves the preset
   * from disk to obtain the live hash (so a stale client-supplied hash can't
   * pin a different version). Returns the updated descriptor or null when the
   * cwd has no trust-gated repo-local preset (e.g. a daemon override, which is
   * pre-trusted, or no preset at all).
   *
   * @param {string} cwd
   * @returns {null | object}
   */
  approveSessionPreset(cwd) {
    const resolved = this.resolveSessionPresetForCwd(cwd)
    if (!resolved || resolved.source !== 'repo' || !resolved.path) return null
    this.presetTrustStore.approve(resolved.path, resolved.hash)
    return this.resolveSessionPresetForCwd(cwd)
  }

  /**
   * #5553: revoke trust for a repo-local preset so it goes inert (pending)
   * again. Returns the updated descriptor or null.
   *
   * @param {string} cwd
   * @returns {null | object}
   */
  revokeSessionPreset(cwd) {
    const resolved = this.resolveSessionPresetForCwd(cwd)
    if (!resolved || resolved.source !== 'repo' || !resolved.path) return null
    this.presetTrustStore.revoke(resolved.path)
    return this.resolveSessionPresetForCwd(cwd)
  }

  /**
   * The ids of the live sessions, and nothing else: no provider getter runs, so a session whose
   * state is broken cannot affect a caller that only needs to know which ids exist (#9119).
   * @returns {string[]}
   */
  listSessionIds() {
    const ids = []
    for (const [sessionId, entry] of this._sessions) if (!entry._destroying) ids.push(sessionId)
    return ids
  }

  /**
   * When this session last saw meaningful activity (what `listSessions()` reports as
   * `lastActivityAt`), read for one session without touching any other session or any provider
   * getter. `null` when no activity is recorded or the session is not there (#9120, #9724).
   * @param {string} sessionId
   * @returns {number|null}
   */
  getLastActivityAt(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry) return null
    return this._sessionLastActivityAt.get(sessionId) ?? null
  }

  /**
   * #8571: live, non-destroying sessions linked to a scheduled task, for the
   * scheduler's adoption pass. `owned` is true when `metadata.scheduledTaskId` is set
   * (the scheduler adopted it, or created it); false when the link is only a restore
   * HINT carried over from the state file, which is inert until adopted.
   * @returns {Array<{ sessionId: string, taskId: string, owned: boolean, lastActivityAt: number }>}
   */
  listScheduledTaskSessions() {
    const out = []
    for (const [sessionId, entry] of this._sessions) {
      if (entry._destroying) continue
      const owned = isScheduledTaskIdShape(entry.metadata?.scheduledTaskId)
      const taskId = owned ? entry.metadata.scheduledTaskId : entry.restoredScheduledTaskId
      if (!isScheduledTaskIdShape(taskId)) continue
      // Scheduler adoption uses creation as an idle-age baseline, even before the first activity.
      out.push({ sessionId, taskId, owned, lastActivityAt: this.getLastActivityAt(sessionId) ?? entry.createdAt ?? 0 })
    }
    return out
  }

  /**
   * #8571: the scheduler takes ownership of a session linked to `taskId` (owned, or a
   * restore hint). Sets `metadata.scheduledTaskId` (merged into any other metadata)
   * and clears the hint, which is what makes `getHandoffBlockers` report
   * `automation_owned`. The persisted value is the same before and after, so nothing
   * needs flushing. Refuses a session linked to a different task or none. Idempotent:
   * for an already-owned session it just confirms ownership. An adopted session
   * belongs to its task: deletion can close it but keeps the worktree. An archive
   * restore of a scheduled session comes back through restore, so it is re-adopted
   * the same way.
   * @param {string} sessionId
   * @param {string} taskId
   * @returns {boolean} whether the session is now owned by `taskId`
   */
  adoptScheduledTask(sessionId, taskId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying || !isScheduledTaskIdShape(taskId)) return false
    const current = entry.metadata?.scheduledTaskId
    if (current !== undefined && current !== null) return current === taskId
    if (entry.restoredScheduledTaskId !== taskId) return false
    entry.metadata = { ...(entry.metadata || {}), scheduledTaskId: taskId }
    delete entry.restoredScheduledTaskId
    return true
  }

  /**
   * #8571: a restore hint is valid only until a human uses the session. Without
   * this, a duplicate the scheduler did not pick would keep its hint, be adopted
   * later (when the chosen session is closed) and have scheduled prompts driven
   * into the user's own conversation, and be destroyed with the task. Drops the
   * unadopted hint and persists, so the next restart agrees. A no-op for an OWNED
   * (adopted) session, which belongs to its task exactly as it does within one
   * daemon run, and for a session with no hint.
   * @param {string} sessionId
   * @returns {boolean} whether a hint was released
   */
  releaseRestoreHint(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry.restoredScheduledTaskId === undefined) return false
    if (isScheduledTaskIdShape(entry.metadata?.scheduledTaskId)) return false
    delete entry.restoredScheduledTaskId
    // #9242: NOW, not on the debounce: a crash in the window would resurrect the hint.
    this._flushPersistOrWarn(sessionId)
    return true
  }

  /**
   * #9242: a person is using this session — end its scheduled-task link in BOTH forms
   * (an adopted ownership and an unadopted restore hint), each persisted at once.
   * The one entry point for every person-driven release (`recordUserIntent`, a
   * checkpoint Files restore).
   * @param {string} sessionId
   * @returns {boolean} whether any link was released
   */
  releaseScheduledTaskLink(sessionId) {
    const hint = this.releaseRestoreHint(sessionId)
    const owned = this.releaseScheduledOwnership(sessionId)
    return hint || owned
  }

  /**
   * #9242: is this live session OWNED by scheduled task `taskId`? Ownership is
   * `metadata.scheduledTaskId`; a restore hint or a session a person has taken over
   * does not count. The scheduler asks before it drives or destroys a session.
   * @param {string} sessionId
   * @param {string} taskId
   * @returns {boolean}
   */
  ownsScheduledTask(sessionId, taskId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying || !isScheduledTaskIdShape(taskId)) return false
    return entry.metadata?.scheduledTaskId === taskId
  }

  /**
   * #9242: end a scheduled task's ownership of a session, leaving an ordinary one
   * (no `automation_owned` blocker, never driven or closed by the scheduler again).
   * Called when a person uses the session (`recordUserIntent`) and when the task is
   * deleted while its session still holds work. Drops the key from `metadata`
   * (keeping any other), clears a stale hint, and persists so a restart agrees.
   * With `taskId`, only releases a session owned by that task.
   * @param {string} sessionId
   * @param {string} [taskId]
   * @returns {boolean} whether ownership was released
   */
  releaseScheduledOwnership(sessionId, taskId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return false
    const current = entry.metadata?.scheduledTaskId
    if (!isScheduledTaskIdShape(current)) return false
    if (taskId !== undefined && current !== taskId) return false
    const { scheduledTaskId: _released, ...rest } = entry.metadata
    entry.metadata = Object.keys(rest).length > 0 ? rest : null
    delete entry.restoredScheduledTaskId
    // Written NOW, not on the debounce: a crash inside the debounce window would
    // resurrect the old link as a restore hint and re-adopt a session a person is
    // using. (A failed write is logged and emitted by _flushPersistOrWarn; the
    // in-memory release stands either way.)
    this._flushPersistOrWarn(sessionId)
    return true
  }

  /**
   * #9242: would destroying this session lose work? True when it has a worktree
   * with uncommitted/untracked/ignored content or commits no ref reaches, or when
   * that cannot be determined (fail safe). A session with no worktree is `false`:
   * destroying it removes no files.
   * @param {string} sessionId
   * @returns {boolean}
   */
  hasUnsavedWorktreeWork(sessionId) {
    return this.unsavedWorktreeWork(sessionId)?.has === true
  }

  /**
   * #9286: the same question as hasUnsavedWorktreeWork, answered with WHAT was found
   * (`{ has, kinds, samples }`, see worktreeUnsavedWorkReport). `null` for a session
   * with no worktree.
   * @param {string} sessionId
   */
  unsavedWorktreeWork(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry?.worktreePath) return null
    if (sessionRunsIsolated(entry)) return { has: true, kinds: ['unreadable'], samples: {} }
    return worktreeUnsavedWorkReport(entry.worktreePath)
  }

  /**
   * #9286: tell the person why a deleted scheduled task's session was kept. A `system`
   * message in the session's own history. Deliberately stays in System (#9791):
   * it reports preserved work and needs no positional warning. Replays on reconnect
   * and survives a restart (flushed now); it is also broadcast live. It
   * only informs: nothing is removed, and closing the session stays the person's call.
   * Never throws: a failed notice must not undo the keep.
   * @param {string} sessionId
   * @param {string} taskId
   * @param {{ kinds: string[], samples: Record<string, string[]> }} report
   * @param {string} [taskName] - the deleted task's own name (not the session's, which may be renamed)
   * @returns {boolean} whether the notice was recorded
   */
  noteScheduledSessionKept(sessionId, taskId, report, taskName) {
    try {
      const entry = this._sessions.get(sessionId)
      if (!entry || entry._destroying) return false
      const what = describeUnsavedWork(report) || 'unsaved work'
      const label = typeof taskName === 'string' && taskName ? `Scheduled task "${sanitizeNoticeText(taskName, 120)}"` : 'A scheduled task'
      const data = {
        type: 'system',
        content: `${label} was deleted, but this session was kept open instead of being closed, because its worktree holds unsaved work: ${what}. ` +
          'It is an ordinary session now and nothing has been removed. Review the worktree, then close the session yourself when ready.',
        timestamp: Date.now(),
      }
      this._recordHistory(sessionId, 'message', data)
      this.emit('session_event', { sessionId, event: 'message', data })
      this._flushPersistOrWarn(sessionId)
      return true
    } catch (err) {
      log.warn(`Could not record the kept-session notice for ${sessionId}: ${err?.message || err}`)
      return false
    }
  }

  /**
   * #9912: a short daemon notice in a session's own history (a `system` message,
   * replayed on reconnect) and broadcast live, for a change the daemon made
   * without a turn (a typed `/model`). Never throws: the change it reports has
   * already happened, and a failed notice must not read as a failed change.
   * @param {string} sessionId
   * @param {string} content
   * @returns {boolean} whether the notice was recorded
   */
  recordSessionNotice(sessionId, content) {
    try {
      const entry = this._sessions.get(sessionId)
      if (!entry || entry._destroying) return false
      const data = { type: 'system', content, timestamp: Date.now() }
      this._recordHistory(sessionId, 'message', data)
      this.emit('session_event', { sessionId, event: 'message', data })
      return true
    } catch (err) {
      log.warn(`Could not record a notice for session ${sessionId}: ${err?.message || err}`)
      return false
    }
  }

  /**
   * List all sessions with summary info.
   * @returns {Array<{ sessionId, name, cwd, model, permissionMode, isBusy, busyReason, backgroundShellCount, createdAt, lastActivityAt, stdinForwardingDisabled, stdinDroppedBytes, stdinDroppedCount }>}
   */
  listSessions() {
    const list = []
    for (const [sessionId, entry] of this._sessions) {
      if (entry._destroying) continue
      const ProviderClass = entry.session.constructor
      // #3573: hydrate cumulative stdin_dropped totals on reconnect.
      // SdkSession exposes the running counters via the `stdinDroppedTotals`
      // getter (added in #3544). Other providers (CliSession, Codex, Gemini)
      // do not drop stdin at the SidecarProcess pre-dial cap, so they
      // round-trip as `0` — matching the strict-boolean pattern used by
      // `stdinForwardingDisabled` so reconnecting clients see a stable
      // numeric shape regardless of provider.
      const decisionActivity = entry.session.getDecisionActivityState?.()
      const totals = entry.session.stdinDroppedTotals
      const stdinDroppedBytes = totals && Number.isFinite(totals.bytes) ? totals.bytes : 0
      const stdinDroppedCount = totals && Number.isFinite(totals.count) ? totals.count : 0
      const resolvedProvider = entry.provider || this._providerType
      const billingClass = this._usageBillingClass(sessionId, entry)
      // Isolation labels can hide a sandbox or external container behind a
      // worktree. Only attest to a fresh, plain Docker launch. Restore normalizes
      // missing legacy binding fields to the same values as explicit defaults.
      const plainDockerRecovery = entry.session._stdinForwardingDisabled === true &&
        entry.provider === 'docker-sdk' && ProviderClass.capabilities?.containerized === true &&
        entry._isRestore === false && entry.sandbox === false && entry.sandboxSettings === null &&
        entry.environmentId === null && entry.environmentCwd === null && entry.containerId === null &&
        entry.containerUser === null && entry.containerCliPath === null
      list.push({
        sessionId,
        name: entry.name,
        cwd: entry.cwd,
        // #3687: prefer the user's explicit override (`model`) so a later
        // `setModel()` isn't masked by a stale `bootedModel` (SdkSession's
        // setModel doesn't restart, so bootedModel only refreshes on the
        // next init). Fall back to bootedModel so the session list shows
        // what's actually running when no override was set. State
        // persistence (snapshotState below) keeps using `entry.session.model`
        // only — we want to remember the user's intent (null = "follow
        // CLI default") across restarts.
        model: entry.session.model || entry.session.bootedModel || null,
        permissionMode: entry.session.permissionMode || 'approve',
        // #8872: the provider's async start() has not settled yet, so the
        // session is not openable — and a restore may still be re-parked. A
        // strict boolean so every row carries the same shape.
        starting: entry._starting === true,
        isBusy: entry.session.isRunning,
        // #9808: the last turn stopped background work and no turn has started since.
        ...(entry.session.backgroundStoppedWithTurn === true ? { backgroundStopped: true } : {}),
        ...(entry.declaredStatus ? { declaredStatus: { ...entry.declaredStatus } } : {}),
        ...(decisionActivity ? { decisionActivity } : {}),
        // #8302: WHY it is busy, beside the unchanged boolean. `isBusy` merges
        // "mid-turn" with "idle but a background shell is still tracked"; a
        // client needs to tell them apart to say "waiting on N shells" instead
        // of "Working". `backgroundShellCount` is the tracker's size (quiesced
        // shells included), so it can be > 0 while pendingBackgroundShells is [].
        ...busyStateOf(entry.session),
        createdAt: entry.createdAt,
        lastActivityAt: this.getLastActivityAt(sessionId) ?? undefined,
        conversationId: entry.session.resumeSessionId || null,
        provider: resolvedProvider,
        // #5630/#5629: era-aware billing class so the dashboard labels the
        // cost row per class (api-key → "Cost (BYOK)", programmatic-credit →
        // "Credit spend", subscription → "Included (subscription)").
        billingClass,
        agentConnection: entry.agentConnection,
        capabilities: {
          ...(ProviderClass.capabilities || {}),
          ...(ProviderClass.nativeResumeDriver === NATIVE_RESUME_DRIVER ? { resume: entry.session.providerRuntimeCapabilities?.nativeResume === true } : {}),
        },
        worktree: entry.worktreePath != null,
        repoCwd: entry.worktreeRepoDir || null,
        isolation: entry.isolation || 'none',
        // #6691 (E-4): orchestration badges — present only for engine-owned
        // sessions (architect / worker.*), absent otherwise. Optional on the wire
        // (ServerSessionListEntry), so a plain session omits them entirely.
        ...(entry.metadata?.orchestrationRunId ? { orchestrationRunId: entry.metadata.orchestrationRunId } : {}),
        ...(entry.metadata?.orchestrationRole ? { orchestrationRole: entry.metadata.orchestrationRole } : {}),
        // #6901: surface the active/resolved Codex sandbox mode for a running
        // codex session so a client can DISPLAY it (the optional half of #6689).
        // Only the codex session classes expose `getCodexSandbox()`, so this is a
        // provider-agnostic gate — non-codex sessions omit the field entirely
        // (mirrors the orchestration-badge spread above). Display-only: a mid-
        // session sandbox change needs a new session (Codex applies it once at
        // thread start — docs/design/codex-permission-model.md §5).
        ...(typeof entry.session.getCodexSandbox === 'function'
          ? { codexSandbox: entry.session.getCodexSandbox() }
          : {}),
        // #4664: per-session toggle/string settings (promptEvaluator,
        // chroxyContextHint, sessionPreamble) surface through the
        // registry so the dashboard can hydrate every knob's current
        // state without a separate round-trip. Each registry entry's
        // `coerce` doubles as the defensive cast guarding against a
        // custom provider that skipped BaseSession's field initialiser.
        ...serializePerSessionSettings(entry.session),
        // #3639: surface the per-session skip-pattern source so the
        // dashboard can show / edit the per-session override without
        // having to introspect via a separate request. `null` when
        // unset — the global config.promptEvaluatorSkipPattern still
        // applies as a fallback (see input-handlers.js). Treat empty
        // string as unset so the wire shape stays stable across the
        // setter/constructor (which normalise '' to null) and a
        // serialise -> restore round-trip. Kept out of the registry
        // because the empty-as-null shape doesn't fit the
        // boolean/string factory.
        promptEvaluatorSkipPattern:
          typeof entry.session.promptEvaluatorSkipPattern === 'string' &&
          entry.session.promptEvaluatorSkipPattern.length > 0
            ? entry.session.promptEvaluatorSkipPattern
            : null,
        // #3540: surface the latched stdin_disabled flag so reconnecting
        // clients (and clients connecting after a server restart) see
        // the disabled state without waiting for a fresh `error` event.
        // This is the canonical signal for cold restarts — the runtime
        // `error` event remains the live signal for newly-disabled
        // sessions in the same process. Strict-boolean coerce so
        // non-Sdk providers round-trip as `false`.
        stdinForwardingDisabled: !!entry.session._stdinForwardingDisabled,
        ...(plainDockerRecovery ? { plainDockerRecovery: true } : {}),
        // #3573: hydrate cumulative stdin_dropped totals on reconnect so a
        // dashboard / mobile client that joins after one or more drops
        // already happened can paint the live "X bytes lost over N drops"
        // indicator without waiting for the next drop to fire. The runtime
        // `stdin_dropped_totals` event remains the live signal; this field
        // is the authoritative seed for clients connecting late.
        stdinDroppedBytes,
        stdinDroppedCount,
        // #4072: hydrate cumulative token usage + cost so a dashboard /
        // mobile client connecting after a session has already racked up
        // turns sees the running totals immediately instead of waiting
        // for the next `session_usage` event. Overlay the entry's stored
        // values on top of the zero template so the snapshot ALWAYS has
        // every key — a custom provider or future restoreState path that
        // stores a partial object can't produce a wire shape with
        // missing fields (#4088 review). Shallow-copy on the wire so a
        // client that mutates the payload can't corrupt the canonical
        // accumulator. Subscription-only sessions never emit `cost` so
        // this stays zero — the UI uses `turnsBilled === 0` or
        // `costUsd === 0` to suppress the cost badge.
        cumulativeUsage: { ...makeZeroCumulativeUsage(), ...(entry.cumulativeUsage || {}) },
        // #4307: hydrate pending background-shell entries so a client
        // joining mid-flight (fresh tab, server reconnect, app
        // resume) sees the waiting-on-shell state without needing to
        // wait for the next `background_work_changed` event. Always
        // an array — sessions with no pending work serialize as `[]`
        // (no defensive `undefined` on the wire, mirrors how
        // `cumulativeUsage` always carries a zero block). Empty array
        // is the common path; the dashboard's renderer treats it as
        // "no waiting indicator." Defensive guard: providers that
        // skip BaseSession's field initialiser (older custom
        // providers, hypothetical) round-trip an empty array rather
        // than crashing `getPendingBackgroundShells()` on undefined.
        pendingBackgroundShells:
          typeof entry.session.getPendingBackgroundShells === 'function'
            ? entry.session.getPendingBackgroundShells()
            : [],
      })
    }
    return list
  }

  /**
   * Read git/project context for a session's working directory.
   * @param {string} [sessionId] - If omitted, uses first session
   * @returns {Promise<{ sessionId: string, gitBranch: string|null, gitDirty: number, gitAhead: number, projectName: string|null } | null>}
   */
  async getSessionContext(sessionId) {
    const entry = sessionId
      ? this._sessions.get(sessionId)
      : this._sessions.values().next().value
    if (!entry) return null
    const id = sessionId || this._sessions.keys().next().value
    const ctx = await readSessionContext(entry.cwd, entry)
    return { sessionId: id, ...ctx }
  }

  /**
   * Check if a session is currently locked for mutation.
   * @param {string} sessionId
   * @returns {boolean}
   */
  isSessionLocked(sessionId) {
    return this._locks.isLocked(sessionId)
  }

  /**
   * Acquire a mutation lock for a session. Returns a release function.
   * @param {string} sessionId
   * @returns {Promise<() => void>}
   */
  acquireSessionLock(sessionId) {
    return this._locks.acquire(sessionId)
  }

  /**
   * Rename a session with mutation lock.
   * @returns {Promise<boolean>}
   */
  async renameSessionLocked(sessionId, name, { isAuthorized } = {}) {
    const release = await this._locks.acquire(sessionId)
    try {
      assertAuthorized(isAuthorized)
      return this.renameSession(sessionId, name)
    } finally {
      release()
    }
  }

  /**
   * Undo the "going away" mark of a destroy that did not finish (refused, or
   * threw before the entry left the map), so the session is visible again and
   * can be destroyed again. Stays marked while another destroy of it is queued.
   * @param {string} sessionId
   * @param {boolean} [counted] true when this destroy bumped `_pendingDestroys`
   */
  _releaseDestroyMark(sessionId, counted = false) {
    const live = this._sessions.get(sessionId)
    if (!live) return
    if (counted) live._pendingDestroys = Math.max(0, (live._pendingDestroys || 1) - 1)
    if (!live._pendingDestroys) live._destroying = false
  }

  _markWorktreeRetained(sessionId) {
    markWorktreeRetained(this._worktreeBase || defaultWorktreeBase(), sessionId)
  }

  /**
   * Destroy a session with mutation lock.
   * Sets _destroying immediately (before lock acquisition) so concurrent
   * getSession() calls see the session as unavailable right away.
   * @param {string} sessionId
   * @param {{ archiveReason?: string, archive?: boolean, requireCleanWorktree?: boolean, retainWorktree?: boolean, retainOnClose?: boolean, onWorktreeRetained?: () => void, isAuthorized?: () => boolean }} [opts]
   * @returns {Promise<boolean>}
   */
  async destroySessionLocked(sessionId, opts) {
    const { isAuthorized, retainOnClose, retainWorktree, onWorktreeRetained, ...destroyOpts } = opts || {}
    const entry = this._sessions.get(sessionId)
    if (entry) {
      entry._destroying = true
      entry._pendingDestroys = (entry._pendingDestroys || 0) + 1
    }
    const release = await this._locks.acquire(sessionId)
    try {
      assertAuthorized(isAuthorized)
      const live = this._sessions.get(sessionId)
      if (retainOnClose && live?.worktreePath) {
        if (sessionRunsIsolated(live)) {
          try { this._rememberGitBoundary(live) } catch (err) {
            log.warn(`Could not register worktree for isolated session ${sessionId}: ${err.message}`)
          }
        } else {
          // These checks identify possible work, even in a clean sparse checkout.
          // They allow retention only. Any known change still keeps the session open.
          const report = this.unsavedWorktreeWork(sessionId)
          if (report?.has && (!report.kinds.length || !report.kinds.every(kind =>
            ['unreadable', 'hidden-index', 'submodule'].includes(kind)))) {
            throw new SessionError('The session worktree contains local work.', 'UNSAVED_WORKTREE_WORK')
          }
        }
      } else if (destroyOpts.requireCleanWorktree && this.hasUnsavedWorktreeWork(sessionId)) {
        throw new SessionError('The session worktree contains unsaved work or could not be checked.', 'UNSAVED_WORKTREE_WORK')
      }
      // Scheduled closes require the strict check above, even when retaining.
      if ((retainOnClose || retainWorktree) && live?.worktreePath) {
        // Even a clean snapshot precedes provider teardown, which does not
        // confirm writer exit. Pin the decision before anything can change.
        try { this._markWorktreeRetained(sessionId) } catch {
          throw new SessionError('Could not confirm worktree retention.', 'WORKTREE_RETENTION_FAILED')
        }
        destroyOpts.retainWorktree = true
        onWorktreeRetained?.()
      }
      return this.destroySession(sessionId, opts === undefined ? undefined : destroyOpts)
    } catch (err) {
      // #9034: a refusal or failed destroy must leave the entry visible again.
      this._releaseDestroyMark(sessionId, true)
      throw err
    } finally {
      release()
    }
  }

  /**
   * Rename a session.
   * @returns {boolean}
   */
  renameSession(sessionId, name) {
    const entry = this._sessions.get(sessionId)
    if (!entry) {
      log.error(`Cannot rename: session ${sessionId} not found`)
      return false
    }
    entry.name = name
    entry.nameOrigin = 'explicit'
    entry._autoLabeled = true // prevent auto-label from overwriting manual rename
    log.info(`Renamed session ${sessionId} to "${name}"`)
    this.emit('session_updated', { sessionId, name })
    // Flush synchronously — before this, renames were never persisted at all,
    // so a restart would show the pre-rename label.
    this._flushPersistOrWarn(sessionId, name)
    return true
  }

  /**
   * #6764 — kick off the async semantic-title upgrade for a session that was
   * just truncation-auto-labeled. Fire-and-forget: it MUST NOT block or delay the
   * first turn, so it returns immediately after guarding + scheduling the model
   * call. The once-per-session guard (`_semanticTitlePending`) is belt-and-braces
   * — `auto_label` already fires at most once per session — so a reconnect or a
   * second turn never re-triggers the call.
   *
   * @param {string} sessionId
   * @param {string} firstMessage - the untruncated first user message.
   * @param {string} fallbackLabel - the truncation label already applied.
   */
  _maybeGenerateSemanticTitle(sessionId, firstMessage, fallbackLabel) {
    if (!this._semanticTitlesEnabled) return
    const entry = this._sessions.get(sessionId)
    if (!entry) return
    if (entry._semanticTitlePending || entry._semanticTitleDone) return
    if (typeof firstMessage !== 'string' || !firstMessage.trim()) return
    entry._semanticTitlePending = true
    // Detach from the caller (the auto_label handler / the first-turn record
    // path). Errors are swallowed into a fallback inside generateSessionTitle;
    // the .catch here only guards against an unexpected throw in the apply step.
    this._generateSemanticTitle(sessionId, firstMessage, fallbackLabel).catch((err) => {
      log.warn(`Semantic title generation failed for ${sessionId}: ${getErrorMessage(err, 'unknown error')}`)
    })
  }

  /**
   * #6764 — run the one-shot title call and, only if it yields a MODEL title,
   * replace the truncation label and broadcast the update. The truncation label
   * is already applied, so a truncation result here is a no-op. A manual rename
   * that lands while the call is in flight is respected: if the session name has
   * moved away from the truncation label we set, we leave it alone.
   *
   * @param {string} sessionId
   * @param {string} firstMessage
   * @param {string} fallbackLabel
   */
  async _generateSemanticTitle(sessionId, firstMessage, fallbackLabel) {
    try {
      // #9747: decided before the first await, while the session surely exists.
      const storedApiKey = usesStoredClaudeApiKey(this._sessions.get(sessionId))
      // Default runner is the SDK one-shot shared with the #5547 summarizer; loaded
      // lazily so the SDK stays out of SessionManager's static import graph. Tests
      // inject `titleRunOneShot`, short-circuiting the import entirely.
      const baseRunner = this._titleRunOneShot
        || (await import('./summarize-session.js')).defaultRunOneShot

      // #8030: the one-shot title spawn goes through the same binary gate a
      // fresh chat session would (verifyOneShotExecutable — re-resolve AND
      // re-verify, since a title call has no create-time session to pin a
      // path from). Wrapping here (rather than changing baseRunner's own
      // signature) keeps this seam identical for both the real
      // defaultRunOneShot AND an injected `titleRunOneShot` test double —
      // both now receive `resolveExecutable` in their args.
      //
      // generateSessionTitle wraps its runOneShot call in a bare try/catch and
      // fails open to the truncation label on ANY throw (by design — a failed
      // title call must never leave a session unnamed). That means a gate
      // refusal here is otherwise SILENT: log it before rethrowing, so a
      // block-mode mismatch on the title path leaves a trace instead of
      // vanishing into the fallback.
      const runOneShot = (args) => baseRunner({
        ...args,
        storedApiKey,
        resolveExecutable: () => {
          try {
            return this.verifyOneShotExecutable()
          } catch (err) {
            log.warn(`Semantic title spawn refused by the binary gate for ${sessionId}: ${getErrorMessage(err, 'unknown error')}`)
            throw err
          }
        },
      })

      // Hard-bound the fire-and-forget call: AbortSignal.timeout fires after
      // _semanticTitleTimeoutMs, which threads to defaultRunOneShot →
      // query({ abortController }) so a stalled provider stream is torn down (not
      // just abandoned). generateSessionTitle catches the resulting abort rejection
      // and fails open to the truncation label. Without this the detached promise
      // could stay pending forever, leaking `this` + the first message (#6764).
      const signal = AbortSignal.timeout(this._semanticTitleTimeoutMs)

      const { title, source } = await generateSessionTitle({
        firstUserMessage: firstMessage,
        enabled: true,
        model: this._semanticTitleModel,
        cwd: this._sessions.get(sessionId)?.cwd,
        runOneShot,
        signal,
        fallback: fallbackLabel,
      })

      // Only a model-generated title is worth replacing the truncation with.
      if (source !== 'model' || typeof title !== 'string' || !title) return

      const current = this._sessions.get(sessionId)
      if (!current) return // session was destroyed while the call was in flight
      current._semanticTitleDone = true
      // Respect a manual rename (or any other label change) that landed mid-flight:
      // only upgrade when the name is still exactly the truncation we applied.
      if (current.nameOrigin !== 'prompt' || current.name !== fallbackLabel) return
      if (current.name === title) return // identical — nothing to broadcast

      current.name = title
      current._autoLabeled = true
      log.info(`Semantic-titled session ${sessionId} to "${title}"`)
      this.emit('session_updated', { sessionId, name: title })
      this._flushPersistOrWarn(sessionId, title)
    } finally {
      // #6886 — clear the once-per-session in-flight guard on EVERY exit path
      // (success, the truncation/no-usable-title early return above, or a
      // thrown error), not just the success branch. Previously a failed or
      // timed-out title call left `_semanticTitlePending` stuck `true` for
      // the session's lifetime — harmless today (`auto_label` fires at most
      // once per session, so nothing re-checks the flag) but a latent trap
      // for any future retry logic keyed on it. Not persisted
      // (`_serializeSessionEntry` is field-explicit) — purely in-memory hygiene.
      const current = this._sessions.get(sessionId)
      if (current) current._semanticTitlePending = false
    }
  }

  /**
   * Destroy a specific session.
   * Sets _destroying = true at the start so concurrent getSession() calls
   * treat the session as unavailable while cleanup is in progress.
   *
   * Unless `archive` is false (or the session is a user shell, which has no
   * transcript), the session's persisted-shape snapshot is written to the
   * session archive FIRST, before the teardown below drops its history, so what
   * chroxy holds stays readable after the session is gone. Archiving never
   * throws and never blocks the teardown.
   *
   * @param {string} sessionId
   * @param {{ archiveReason?: string, archive?: boolean, requireCleanWorktree?: boolean, retainWorktree?: boolean }} [opts]
   *   `archiveReason` labels the archive row (default 'closed'); `archive: false`
   *   skips archiving (a session that never started has nothing worth keeping).
   * @returns {boolean}
   */
  destroySession(sessionId, { archiveReason = 'closed', archive = true, retainWorktree = false } = {}) {
    const entry = this._sessions.get(sessionId)
    if (!entry) {
      log.error(`Cannot destroy: session ${sessionId} not found`)
      return false
    }
    // A session_create_failed listener may initiate teardown before we do.
    retainWorktree ||= entry._retainWorktreeOnStartFailure
    cancelInputPreparations(entry.session)
    if (archive !== false && entry.session?.constructor?.isUserShell !== true) {
      this._rememberConversationMode(entry)
      this._queueLiveEntryForArchive(sessionId, entry, archiveReason)
    }
    // Mark as destroying immediately — getSession() will return null from here on
    entry._destroying = true
    metrics.inc('sessions.destroyed')
    // Detach listeners BEFORE destroy to prevent orphaned events (FM-04)
    entry.session.removeAllListeners()
    // Prevent unhandled 'error' throw if session emits error during destroy
    entry.session.on('error', () => {})
    // Emit synthetic stream_end for any in-flight streams so clients see termination
    // A failure here (history, or a session_event listener) must not abort the
    // teardown and strand the entry as going away (#9034).
    try {
      const closedMessageIds = this._history.closePendingStreams(sessionId)
      for (const messageId of closedMessageIds) {
        this.emit('session_event', { sessionId, event: 'stream_end', data: { messageId } })
      }
    } catch (streamErr) {
      log.error(`Error closing pending streams for session ${sessionId} "${entry.name}": ${streamErr?.stack || streamErr}`)
    }
    try {
      entry.session.destroy()
    } catch (destroyErr) {
      log.error(`Error destroying session ${sessionId} "${entry.name}": ${destroyErr?.stack || destroyErr}`)
    }
    try {
      this._cleanupSessionMaps(sessionId)
    } catch (err) {
      // Still in the map: leave it visible and destroyable rather than invisible.
      this._releaseDestroyMark(sessionId)
      throw err
    }
    if (retainWorktree) {
      log.info(`Kept worktree for session ${sessionId}`)
    } else if (entry.worktreePath) {
      this._removeWorktree(entry.worktreePath, entry.worktreeRepoDir, sessionId, { entry })
    }
    log.info(`Destroyed session ${sessionId} "${entry.name}" ${formatSessionCount(this._sessions.size, this.maxSessions)}`)
    // #5985 audit — close the user-shell trail opened at create. Exit code is
    // the shell's natural code if it ended before this teardown, else null (the
    // destroy() above SIGTERMs a live shell asynchronously). Read off the
    // session, set in UserShellSession._onShellExit.
    if (entry.session?.constructor?.isUserShell === true) {
      auditShellDestroy({
        sessionId,
        exitCode: entry.session._exitCode ?? null,
        reason: entry.session._exitReason ?? 'destroyed',
      })
      // #6276: a clean teardown SIGTERMs the shell, so drop its orphan-reaper
      // record — otherwise the next boot would try to reap an already-dead pid.
      forgetShell(this._userShellSidecarPath, sessionId)
    }
    this.emit('session_destroyed', { sessionId })
    // Flush synchronously so the deletion survives an abrupt shutdown. The
    // entry is already out of `_sessions` by now, so pass its name explicitly.
    this._flushPersistOrWarn(sessionId, entry.name)
    return true
  }

  /**
   * Sever every live user-shell session — the #6006 token-revoke primitive.
   *
   * Iterates a SNAPSHOT of the session map (destroySession() mutates it) and
   * destroys each session whose provider CLASS is a user-shell, leaving every
   * other session untouched. Called by WsServer's `token_rotated` handler when
   * an operator REVOKES the token (the panic button), never on a scheduled
   * rotation — a periodic re-key must not kill long-running shells.
   *
   * The destroy trail is closed by destroySession()'s #5985 audit; `reason` is
   * stamped onto each still-live shell first so the trail records WHY it died
   * (e.g. 'revoked') without clobbering a shell that already exited naturally.
   *
   * @param {string} [reason='revoked'] - audit reason recorded on each shell
   * @returns {number} count of shells severed
   */
  destroyAllUserShellSessions(reason = 'revoked') {
    let severed = 0
    // Snapshot: destroySession() deletes from _sessions mid-iteration.
    for (const [sessionId, entry] of [...this._sessions]) {
      if (entry.session?.constructor?.isUserShell !== true) continue
      // Record the reason only for a still-live shell — preserve a natural
      // exit reason already set by UserShellSession._onShellExit.
      if (entry.session._exitReason == null) {
        entry.session._exitReason = reason
      }
      if (this.destroySession(sessionId)) severed++
    }
    if (severed > 0) {
      log.warn(`Severed ${severed} user-shell session(s): ${reason}`)
    }
    return severed
  }

  /**
   * Destroy all sessions (shutdown cleanup).
   *
   * Sets `_destroying` so any persist call after this point — whether from a
   * duplicate shutdown handler invocation or from a stray late-arriving event
   * — is a no-op. Without that guard, a second shutdown pass ran
   * `serializeState()` against the already-cleared `_sessions` Map and wrote
   * 0 sessions to disk, erasing the user's restored state across upgrade/quit
   * cycles (#3697).
   */
  destroyAll() {
    const final = this._final ??= Promise.withResolvers()
    // Called from inside itself (a listener, the writer): the outer call does the work.
    if (this._tearingDown) return final.promise
    this._tearingDown = true
    try {
      // Called again: the final state is already on its way, so never write it twice,
      // but finish a teardown that an earlier call left incomplete.
      if (!this._finalWriteStarted) this._beginFinalWrite(final)
      this._tearDownSessions()
    } finally {
      this._tearingDown = false
    }
    return final.promise
  }

  /** Destroy every session still mapped and release what the manager owns. */
  _tearDownSessions() {
    this._destroying = true
    for (const [sessionId, entry] of this._sessions) {
      entry.session.removeAllListeners()
      entry.session.on('error', () => {})
      try {
        entry.session.destroy()
      } catch (destroyErr) {
        log.error(`Error destroying session ${sessionId} "${entry.name}" during destroyAll(): ${destroyErr?.stack || destroyErr}`)
      }
      // Do NOT remove the worktree here. destroyAll() is a process-shutdown
      // teardown, not a user-initiated session destroy: the session was just
      // serialized as live above, and on the next start restoreState() rebinds
      // it to this exact worktree dir (#5310). Deleting it now orphaned the
      // restore — the worktree session came back pointing at a directory that
      // no longer existed, losing any uncommitted work in it.
      // #5985 audit — user-shells are non-persisted, so a live shell at
      // shutdown is torn down here (not via destroySession); close its trail.
      if (entry.session?.constructor?.isUserShell === true) {
        auditShellDestroy({
          sessionId,
          exitCode: entry.session._exitCode ?? null,
          reason: entry.session._exitReason ?? 'shutdown',
        })
      }
      // #7552: destroyAll() clears `_sessions` wholesale instead of going
      // through `_cleanupSessionMaps`, so it is the ONE path that has to untag
      // for itself. Shutdown makes this belt-and-braces — the next boot's
      // `EnvironmentManager.reconnect()` clears `env.sessions` unconditionally —
      // but leaving it out would mean the environments file is written with
      // session ids that are already dead, and "correct only because something
      // else cleans up later" is the shape that rots.
      if (entry.environmentId) this._environmentManager?.removeSession(entry.environmentId, sessionId)
      // #8092: same reasoning as the environment untag immediately above —
      // destroyAll() bypasses `_cleanupSessionMaps()` entirely, so it is the
      // one path that has to prune the survey-throttle record for itself too.
      forgetSurveyKey(this, sessionId)
      this.emit('session_destroyed', { sessionId })
    }
    this._sessions.clear()
    this._timeoutManager.destroy()
    this._containerLivenessMonitor?.destroy()
    // Finish any just-closed session still compressing, so a clean exit does not
    // lose its archive, then stop the retention sweep.
    try { this._sessionArchive.drainSync?.() } catch (err) { log.warn(`session archive drain failed (non-fatal): ${getErrorMessage(err, 'unknown error')}`) }
    if (this._archivePruneTimer) { clearInterval(this._archivePruneTimer); this._archivePruneTimer = null }
    this._history.clear()
    this._costBudget.clear()
    this._userStopped.clear()
    this._turnDriven.clear()
    // #5554: persist any pending usage records on shutdown (best-effort).
    try { this.skillsUsageRecorder?.flush() } catch { /* non-fatal */ }
  }

  /** Freeze the sessions and hand their state to the writer, once. */
  _beginFinalWrite(final) {
    const failedRestoreAction = this._failedRestoreMutation
    if (failedRestoreAction) {
      failedRestoreAction.cancelled = true
      failedRestoreAction.rollback()
    }
    for (const entry of this._sessions.values()) cancelInputPreparations(entry.session)
    this.stopSessionTimeouts()
    // #8275: the session-less Claude model refresh owns a child `claude` that no
    // session tracks. Every shutdown path ends here, so cancel it (SIGKILL, and a
    // latch against a client connecting mid-shutdown) before the process exits.
    // Fire-and-forget: destroyAll is synchronous and the kill is already sent.
    stopClaudeModelRefresh().catch(() => {})
    // #8348: a permission prompt still open at shutdown can never be answered --
    // its hook is denied and its in-process request is cleared -- and the sessions
    // are about to be serialized and torn down with their listeners removed, so
    // nothing later would journal it. Record it as expired NOW, ahead of the final
    // write below, so a client that reconnects to the restarted daemon is shown
    // the dropped call instead of finding the card silently gone (or, on a delta
    // replay, still offering a dead Allow).
    for (const requestId of [...this._permissionRequests.keys()]) {
      this.recordPermissionOutcome(requestId, 'expired')
    }
    this._persistence.cancelPersist()
    this._finalWriteStarted = true
    try {
      const state = this._buildPersistState()
      const snapshot = this._persistence.serializeState(state, { durable: true, final: true })
      final.resolve(snapshot.done.then((ack) => {
        if (ack.result !== 'published' || ack.durabilityUnconfirmed) {
          log.error(`CRITICAL: final session state write was not confirmed (${ack.error?.message || ack.durabilityUnconfirmed || ack.result})`)
        }
        return ack
      }))
    } catch (err) {
      log.error(`CRITICAL: failed to serialize session state during shutdown: ${err?.stack || err}`)
      final.resolve({ result: 'failed', error: err })
      this._persistence.destroy()
    }
  }

  /**
   * Get the first session ID (used as default).
   * @returns {string | null}
   */
  get firstSessionId() {
    for (const [id, entry] of this._sessions) {
      if (!entry._destroying) return id
    }
    return null
  }

  get defaultCwd() {
    return this._defaultCwd
  }

  /**
   * The provider id createSession falls back to when its `provider` option is
   * omitted (i.e. this daemon's configured default, DEFAULT_PROVIDER unless the
   * operator changed it). Exposed so callers that must reason about the provider a
   * session WOULD use — before creating it — resolve it the same way createSession
   * does instead of guessing. The scheduler's provider-capability gate (#6865)
   * needs exactly this: it refuses to fire an unattended run on a provider whose
   * permission prompts it cannot answer.
   * @returns {string}
   */
  get providerType() {
    return this._providerType
  }

  /**
   * Current max messages per session (from SessionMessageHistory).
   * @returns {number}
   */
  get maxMessages() {
    return this._history.maxMessages
  }

  /**
   * Serialize session state to disk for graceful restart.
   * Called during drain before the process exits.
   * @returns {object|null} The serialized state, or `null` if `destroyAll()`
   *   has already run — late callers (duplicate shutdown handler, stray
   *   session event) cannot overwrite the on-disk state (#3697).
   */
  serializeState({ durable = false } = {}) {
    const state = this._buildPersistState()
    if (state === null) return null
    return this._persistence.serializeState(state, { durable, rebuild: () => this._buildPersistState() })
  }

  /**
   * Debounced counterpart of serializeState, using the same acknowledged queue.
   * The in-process writer keeps ordinary publication synchronous.
   * @returns {Promise<{written: boolean}>|null} `null` once `destroyAll()` has run
   */
  serializeStateAsync() {
    const state = this._buildPersistState()
    if (state === null) return null
    return this._persistence.writeStateAsync(state, { rebuild: () => this._buildPersistState() })
  }

  /**
   * Build the persisted-state snapshot (synchronously), or `null` once
   * `destroyAll()` has run.
   * @private
   */
  _buildPersistState() {
    // After destroyAll() has cleared the in-memory Map, any further write
    // would persist 0 sessions and overwrite the good state already on disk.
    // Skip silently — the destroyAll() call did the final write itself
    // (#3697).
    if (this._destroying) return null
    const state = { version: 1, timestamp: Date.now(), sessions: [] }
    for (const [id, entry] of this._sessions) {
      // #5983 (epic #5982): never persist a user-shell session. Restoring one
      // would re-spawn a $SHELL on boot — bypassing the userShell.enabled gate
      // if it was since turned off (swarm-audit C3 / Skeptic finding 4) — and a
      // shell has no resumable conversation state worth keeping anyway.
      if (entry.session?.constructor?.isUserShell === true) continue
      this._rememberConversationMode(entry)
      state.sessions.push(this._serializeSessionEntry(id, entry))
    }

    // Preserve sessions that failed to restore (#2954 — Guardian FM-01).
    // Without this, the next successful write drops them from disk and the
    // user's history is permanently lost. We write them back exactly as
    // they were loaded so a retry (after the user sets the missing env var
    // and restarts) can fully re-hydrate history.
    // #8858 — stamp each with `failedRestore` metadata. The entry is
    // otherwise byte-identical to an ordinary session, so the next boot's 24h
    // staleness filter could not tell a PARKED entry from one that merely aged
    // out, and dropped it when its container binding resolved. The marker is
    // what lets `restoreState` keep it parked until Retry, Dismiss or the
    // failed-restore TTL. An older file has no marker and behaves as before.
    // `acknowledged` and `automaticArchiveReason` ride in the same marker,
    // keyed to its failureId on load. An older build ignores the extra fields
    // and drops them on its next write,
    // so a rollback only loses the notice metadata; it never fails to read the file.
    for (const [sessionId, { saved, error, failureId, acknowledged, automaticArchiveReason }] of this._failedRestores) {
      state.sessions.push({
        ...saved,
        id: sessionId,
        failedRestore: {
          ...this._failedRestoreMarker(error), failureId,
          ...(acknowledged ? { acknowledged: true } : {}),
          ...(automaticArchiveReason === 'archive_full' ? { automaticArchiveReason } : {}),
        },
      })
    }

    // Stale snapshots whose archive failed: written back verbatim (NOT stamped
    // as failed restores) so the next boot sees them stale and retries.
    for (const saved of this._unarchivedStale.values()) {
      state.sessions.push(saved)
    }

    // Persist cost tracking so budget survives restarts
    const budgetState = this._costBudget.serialize()
    state.costs = budgetState.costs
    state.budgetWarned = budgetState.budgetWarned
    state.budgetExceeded = budgetState.budgetExceeded
    state.budgetPaused = budgetState.budgetPaused

    return state
  }

  /**
   * Serialize a single live session entry to the on-disk persisted shape.
   * Extracted from serializeState() so the async start-failure path (#5316,
   * WP-2.2) can snapshot a restored session into a failed-restore payload that
   * round-trips through restoreState() identically. Keep this in lockstep with
   * the restore-side reader in restoreState().
   * @param {string} id - The session id
   * @param {object} entry - The in-memory session entry
   * @returns {object} The persisted session payload
   * @private
   */
  _serializeSessionEntry(id, entry) {
    const history = this._history.getHistory(id).map(e => this._history.truncateEntry(e))
    const decisionActivity = entry.session.getDecisionActivityState?.()
    const permissionMode = entry.session.permissionMode
    const preferredPermissionMode = permissionModeToSave(entry)
    return {
        id,
        ...(entry.declaredStatus ? { declaredStatus: { ...entry.declaredStatus } } : {}),
        ...(decisionActivity ? { decisionActivity } : {}),
        sdkSessionId: (typeof entry.session.resumeSessionId !== 'undefined' ? entry.session.resumeSessionId : null),
        conversationId: entry.session.resumeSessionId || null,
        nativeResume: entry.session.nativeResumeState || null,
        sandbox: entry.sandbox === true,
        sandboxSettings: entry.sandboxSettings || null,
        environmentCwd: entry.environmentCwd || null,
        ...(typeof entry.session.getCodexSandbox === 'function' ? { codexSandbox: entry.session.getCodexSandbox() } : {}),
        // #8418: has the provider's conversation ever been SAVED (claude-tui: a
        // turn completed, or the transcript was seen on disk)? `sdkSessionId`
        // alone cannot say: claude-tui mints and serializes its id before claude
        // has written anything, so an untouched session and one whose transcript
        // was later wiped look identical on restore. Only providers that track it
        // report a boolean; for the rest the key is omitted, and a state file
        // without it restores exactly as before (an older build reading one
        // ignores the unknown key: restore copies named fields only).
        ...(typeof entry.session.conversationPersisted === 'boolean'
          ? { conversationPersisted: entry.session.conversationPersisted }
          : {}),
        // #8571: the scheduler's task->session link is the ONE metadata key that
        // survives a restart, written as a RESTORE HINT so the engine can re-adopt
        // its session instead of minting another. Ownership (`metadata`) wins; else
        // a hint carried from the state file is written back unchanged, so a link
        // nobody adopted (scheduler disabled, store failed to load, task gone,
        // duplicate) is never lost. Orchestration keys stay in-memory (#6743).
        // Omitted unless valid; an older build reading it ignores the unknown key.
        ...(() => {
          const taskId = isScheduledTaskIdShape(entry.metadata?.scheduledTaskId)
            ? entry.metadata.scheduledTaskId
            : entry.restoredScheduledTaskId
          return isScheduledTaskIdShape(taskId) ? { scheduledTaskId: taskId } : {}
        })(),
        cwd: entry.cwd,
        model: entry.session.model,
        // Persist the model the underlying CLI actually booted with (#3700b).
        // `model` reflects an explicit user override; `bootedModel` is what
        // the provider chose when no override was set. Surfacing this on
        // restore lets the dashboard show the real model in the dropdown
        // immediately, instead of falling back to the registry default
        // until the next init event lands.
        bootedModel: entry.session.bootedModel || null,
        // Persist the per-session messageId counter so a server restart
        // doesn't restart from `msg-1` and collide with messages the
        // dashboard already has cached in localStorage from the previous
        // process — the dashboard's stream-id collision logic would
        // silently REUSE the old `msg-1` response message and append
        // the new turn's text to it, leaving the bottom of the chat
        // empty (#3700). Falsy/missing on older state files round-trips
        // as 0 which is the original constructor default.
        messageCounter: entry.session._messageCounter || 0,
        // Restore the mode that actually ran. A temporary fallback must not
        // grant more authority to that same session after a daemon restart.
        permissionMode,
        ...(preferredPermissionMode !== permissionMode ? { preferredPermissionMode } : {}),
        provider: entry.provider || null,
        // Persist the route that actually created the session. Restore compares
        // descriptor version, stable id, runtime id, and requested auth route
        // with current host config and fails closed when that identity changes.
        agentConnection: entry.agentConnection || null,
        name: entry.name,
        ...(entry.nameOrigin ? { nameOrigin: entry.nameOrigin } : {}),
        // #5310 (WP-0.4) — persist the worktree binding so a restored session
        // rebinds to its existing worktree (rather than losing it). worktreePath
        // is also the session's cwd, but worktreeRepoDir (the ORIGINAL repo,
        // needed for recovery) is NOT derivable from cwd, so both
        // must round-trip. Null for non-worktree sessions; older state files
        // (pre-#5310) restore as null → treated as a non-worktree session.
        worktreePath: entry.worktreePath || null,
        worktreeRepoDir: entry.worktreeRepoDir || null,
        worktreeOrigin: entry.worktreeOrigin || null,
        // Current disappearance only; observing the directory again resets it.
        ...(entry.worktreePath ? { worktreeLossWarned: entry._worktreeLossWarned === entry.worktreePath } : {}),
        // #7561: persist the container binding so an environment-backed session
        // rebinds to ITS container on restore instead of silently launching a
        // fresh default one (see the entry comment in createSession, and
        // `_resolveRestoredContainerBinding` for what restore does with these).
        // `environmentId` is the authority when present — the restore path
        // re-resolves the container off the LIVE EnvironmentManager, because the
        // environment may have been rebuilt while the daemon was down — and the
        // three container fields carry the binding for a session created with a
        // bare containerId and no environment. Null for every non-container
        // session; older state files (no fields) restore as null, which is the
        // pre-#7561 behaviour for exactly the sessions that had no binding.
        environmentId: entry.environmentId || null,
        containerId: entry.containerId || null,
        containerUser: entry.containerUser || null,
        containerCliPath: entry.containerCliPath || null,
        // Mailbox (#5914 follow-up): persist the registered AGENT_COMM_ID so a
        // session keeps its mailbox identity across a daemon restart (re-applied
        // via createSession on restore below). Null when the session never
        // registered one; older state files (no field) restore as null.
        agentCommId: entry.agentCommId || null,
        // Creation is not activity, but remains the baseline for unused sessions
        // (scheduler adoption and failed-restore expiry) across daemon restarts.
        createdAt: entry.createdAt,
        lastActivityAt: this.getLastActivityAt(id),
        history,
        // Last issued admission identity survives eviction of every row for an id.
        inputAttemptSeq: inputAttemptSequence(entry.session._inputAttemptSeq, history),
        inputAttemptReservedThrough: entry.session._inputAttemptReservedThrough,
        // #8866: a session continued as a NEW thread from the archive that has not
        // had its first message yet still owes the model its transcript seed; it
        // must survive a daemon restart in that window. Absent otherwise.
        // `claimed` records that the first input is IN FLIGHT: after a crash that
        // seed is dropped, not re-sent (see coerceContinuationSeed).
        ...(this._continuationSeeds.has(id)
          ? { continuationSeed: { ...this._continuationSeeds.get(id).seed, ...(this._continuationSeeds.get(id).claimed ? { claimed: true } : {}) } }
          : {}),
        // #8336: the highest history seq this run handed out. The ring buffer's
        // `_seq` stamps are server-internal and stripped from `history` above,
        // but a reconnecting client keeps its cursor across a restart; restore
        // keeps numbering past this value so that cursor still means what it did
        // (see SessionMessageHistory#setHistory). Absent on older state files.
        historyLastSeq: this._history.getLastIssuedSeq(id),
        // #8259: highest seq this run may issue; persisted BEFORE any seq under it is
        // handed out, so a restart numbers past every cursor a client could hold.
        ...(this._history.getSeqReservedThrough(id) > 0 ? { seqReservedThrough: this._history.getSeqReservedThrough(id) } : {}),
        // #8259: a turn was dispatched to the provider and has not ended. Written only
        // when true (absent otherwise), so ordinary state files are unchanged.
        ...(entry.turnInFlight === true ? { turnInFlight: true } : {}),
        // #9802 / #10160: follow-ups still waiting for provider dispatch ({ id, text }). Only the ids
        // and the text a notice needs: the queue is NOT replayed, a restore reports them as
        // not sent. Written when the queue changes (see `_persistQueueChange`); absent when
        // none is waiting, so an ordinary state file is unchanged and an older build ignores it.
        ...(() => {
          const pending = boundedPendingFollowUps(entry.session.getQueuedFollowUps?.())
          return pending.length > 0 ? { pendingFollowUps: pending } : {}
        })(),
        // #4664: persist per-session toggle/string settings via the
        // shared registry — each entry's coerce produces the same
        // strict-boolean/string-default shape the pre-refactor per-knob
        // code wrote (so an old state file round-trips identically).
        ...serializePerSessionSettings(entry.session),
        // #3639: persist the per-session skip-pattern source. Null when
        // unset — old state files (pre-#3639) restore as null (the
        // BaseSession default) so this is fully backward compatible.
        // Treat empty string as null too: the setter and restoreState
        // both normalise '' to null, so persisting '' would not
        // round-trip and would violate the non-empty-string-or-null
        // invariant.
        promptEvaluatorSkipPattern:
          typeof entry.session.promptEvaluatorSkipPattern === 'string' &&
          entry.session.promptEvaluatorSkipPattern.length > 0
            ? entry.session.promptEvaluatorSkipPattern
            : null,
        // #3540: persist the SidecarProcess `stdin_disabled` latch so a
        // server restart preserves the disabled state. Without this, a
        // client connecting after restart would not see the banner — the
        // original `error` event fired against the previous process and
        // was not replayed. Strict-boolean coerce so non-Sdk providers
        // (which never set this field) round-trip as `false`.
        stdinForwardingDisabled: !!entry.session._stdinForwardingDisabled,
        // #6824: persist the per-session parked (disabled) MCP server set so a
        // respawn skips starting those servers. Only the BYOK lane exposes the
        // getter; other providers round-trip as [] (their MCP config is owned
        // by the claude binary, not toggleable here). Older state files (no
        // field) restore as [] → nothing parked.
        disabledMcpServers:
          typeof entry.session.getDisabledMcpServers === 'function'
            ? entry.session.getDisabledMcpServers()
            : [],
        // #4089: persist cumulativeUsage so the dashboard sidebar badge
        // (#4073) and mobile session-header badge (#4074) survive a
        // server restart. Without this, the badge resets to $0 on
        // restart even though the operator's spending continues. Round-
        // trips through restoreState below as the entry's
        // `cumulativeUsage` field. Older state files (pre-#4089) restore
        // as null — restoreState seeds an all-zero block in that case.
        cumulativeUsage: entry.cumulativeUsage || null,
        // Detached entries travel without the daemon's top-level budget maps.
        sessionBudget: { cost: this.getSessionCost(id) },
        // Keep the provider baseline separate from our lifetime accumulator:
        // a fresh conversation can reset the former without resetting spend.
        lastReportedCost: Number.isFinite(entry.lastReportedCost) ? entry.lastReportedCost : null,
        lastReportedCostSessionId: entry.lastReportedCostSessionId || null,
        // An init may establish billing before a conversation has a price.
        billingByConversation: entry.billingByConversation || undefined,
        // #4124: persist the per-session threshold-notified latch so the
        // "you've spent $X" warning fires once per LOGICAL session, not
        // once per process. Without this the warning re-fires on every
        // restart even after the user has already seen and dismissed it.
        //
        // Strict-boolean check (not `!!`) so a stray truthy non-boolean
        // value (an accidentally-stored string, etc.) does not silently
        // round-trip as `true` — only an explicit `true` latches.
        // Mirrors the restore side which gates on `=== true`.
        costThresholdNotified: entry.costThresholdNotified === true,
    }
  }

  /**
   * #7561 — resolve the container binding a persisted session must come back
   * with, or REFUSE the restore.
   *
   * The security property this enforces: **a session the operator created
   * INSIDE a container must never come back running anywhere else.** Before
   * this, the binding was not persisted at all, so a restored `docker-sdk`
   * session had `containerId: null` — and `DockerSdkSession`'s constructor
   * reads that as `_containerOwned = true`, so `start()` launched a fresh
   * default `node:22-slim` container with the session's cwd bind-mounted,
   * discarding the environment's image, its devcontainer mounts
   * (`validateMounts`), its sanitised env (`sanitizeContainerEnv`) and its
   * memory/cpu limits. Silent, and strictly weaker than what the operator asked
   * for.
   *
   * The three outcomes:
   *
   *   1. Nothing persisted → `{}`. Non-container sessions and every state file
   *      written before #7561 take the unchanged path.
   *   2. `environmentId` persisted → the LIVE EnvironmentManager is the
   *      authority. `getContainerInfo()` re-resolves the container and throws
   *      when the environment is gone or not running. #7619: the re-resolved id
   *      is then COMPARED against the persisted one, and a REBUILT container is
   *      refused too — the same situation the live path refuses as
   *      `container_replaced`, since a rebuilt container carries none of the
   *      in-container `claude` install or the SDK transcript and would resume
   *      the conversation blank. Every one of those THROWS, which lands the
   *      session in the #2954 failed-restore path: history is preserved on disk
   *      and `session_restore_failed` fires. Loud beats a silent respawn.
   *
   *      Retryability differs by arm, and the rebuilt-container one is the odd
   *      one out. Gone / stopped / disabled all clear when the operator brings
   *      the environment back, and the next boot restores. A REBUILT container
   *      never does: the environment is already back and running, and its id
   *      will not match the persisted one again, so that session stays in the
   *      needs-attention list until `_pruneStaleFailedRestores` drops it after
   *      the TTL, or until the operator discards it (`discardFailedRestores`,
   *      #9927; Retry is #7625).
   *
   *      The one accepted-but-unverifiable case: a state file written before
   *      #7561 persisted no `containerId`, so there is nothing to compare. That
   *      restores (refusing would strand every session that upgraded across that
   *      boundary) but WARNS, so "cannot verify" is never silently recorded as
   *      "nothing to verify".
   *   3. Only a bare `containerId` persisted (no environment — an internal
   *      caller, never the wire) → forwarded verbatim. There is no registry to
   *      revalidate against; `DockerSdkSession._verifyContainer` is the runtime
   *      check and fails the session loudly if the container is gone. The
   *      important part is that `containerId` is non-null, so the session cannot
   *      take the `_containerOwned` spawn branch.
   *
   * Note the deliberate asymmetry with #7552's "restore must not half-tag" rule:
   * that held while the binding was NOT persisted. With it persisted, a
   * successful restore SHOULD re-tag — and does, via `createSession`'s existing
   * `addSession` call, because `environmentId` is forwarded below.
   *
   * @param {object} saved - the persisted session payload
   * @returns {{environmentId?: string, containerId?: string, containerUser?: string, containerCliPath?: string}}
   * @throws {Error & {code: 'ENVIRONMENT_UNAVAILABLE'}} when a persisted environment cannot be re-entered
   * @private
   */
  _resolveRestoredContainerBinding(saved) {
    const str = (v) => (typeof v === 'string' && v.length > 0 ? v : undefined)
    const environmentId = str(saved?.environmentId)
    const containerId = str(saved?.containerId)

    if (!environmentId) {
      if (!containerId) return {}
      return {
        containerId,
        containerUser: str(saved?.containerUser),
        containerCliPath: str(saved?.containerCliPath),
      }
    }

    const fail = (reason) => {
      const err = new Error(
        `Session was created inside container environment "${environmentId}", which cannot be re-entered: ${reason}. ` +
        `Refusing to restore it outside that environment.`,
      )
      err.code = 'ENVIRONMENT_UNAVAILABLE'
      throw err
    }

    if (!this._environmentManager || typeof this._environmentManager.getContainerInfo !== 'function') {
      // Container environments were turned off (or this daemon never had them)
      // since the session was created. Restoring would run it on the host side
      // of the boundary it was created behind.
      fail('container environments are not enabled on this server')
    }

    let info
    try {
      info = this._environmentManager.getContainerInfo(environmentId)
    } catch (err) {
      // Covers both "no such environment" and "not running (status: stopped |
      // error)" — getContainerInfo throws for each.
      fail(err?.message || String(err))
    }
    if (!info || typeof info.containerId !== 'string' || info.containerId.length === 0) {
      fail('the environment reports no container')
    }

    // #7619 — a REBUILT container is refused here exactly as the live path
    // (`_reattachEnvironmentBoundSession`, reason `container_replaced`) refuses
    // it. Both entry points see one underlying situation — the environment's
    // container was replaced while this session was bound to the old one — and
    // before this they disagreed: live surfaced a visible refusal, boot silently
    // rebound. The silent rebind is the WORSE half, because a rebuilt container
    // carries none of the in-container `claude` install or the SDK transcript,
    // so the "restored" session comes back knowing nothing — precisely the
    // blank-session outcome the live refusal exists to prevent. A restored
    // session having no in-memory turn state does not change that: what the user
    // sees is a conversation that silently lost its history either way.
    if (containerId && info.containerId !== containerId) {
      fail(
        `the environment now runs a different container (${info.containerId.slice(0, 12)}), ` +
        `not the one this session was created in (${containerId.slice(0, 12)})`,
      )
    }
    if (!containerId) {
      // Nothing was persisted to compare against. The expected cause is a state
      // file written before #7561 added the binding, but it is not the only one
      // that reaches here — an incomplete or hand-edited state file lands in the
      // same branch — so the log reports the OBSERVATION and names that cause as
      // expected rather than certain. Refusing every one of these would strand
      // sessions that merely upgraded across that boundary, so it is accepted.
      // But "cannot verify" is recorded rather than silently treated as
      // "nothing to verify", which is the defect class this guard belongs to.
      log.warn(
        `Restored session in environment "${environmentId}" has no persisted container id; ` +
        `cannot verify the environment's current container is the one it was created in ` +
        `(expected for a state file written before #7561 — otherwise the persisted state is incomplete).`,
      )
    }

    return {
      environmentId,
      containerId: info.containerId,
      containerUser: str(info.containerUser),
      containerCliPath: str(info.containerCliPath),
    }
  }

  /**
   * Restore ONE saved session: resolve its container binding, create the
   * session, then re-seed everything createSession does NOT (usage counters,
   * the auto-name counter, message history, createdAt and lastActivityAt).
   *
   * Extracted from restoreState()'s loop by #7625 so the boot path and the
   * operator-triggered retry drive the SAME recipe. Keeping two copies was the
   * alternative and it is the defect class this repo already carries a lint
   * for after three recurrences (scripts/lint-session-opt-forwarding.sh): a
   * ~100-line option-forwarding list, hand-maintained twice, drifts. The
   * extraction was a verbatim move — the block was asserted byte-identical
   * after re-indenting, not retyped.
   *
   * THROWS on a SYNCHRONOUS failure (container binding refused, preflight,
   * SessionLimitError, a sync start() rejection re-thrown by createSession).
   * The caller owns the failed-restore bookkeeping, because the two callers
   * want different things: boot collects them, retry re-parks one.
   *
   * An ASYNCHRONOUS start() rejection is NOT raised here and must not be
   * handled by the caller either — createSession wires it to
   * _handleAsyncStartFailure, which re-parks an `isRestore` session on its
   * own. That is why `isRestore: true` below is load-bearing for the retry
   * path and not merely inherited from the boot path.
   *
   * @param {object} saved A serialized entry (see _serializeSessionEntry).
   * @param {boolean} seedHistory Seed saved.history onto the ring buffer.
   *   False only for a legacy v0 state file, which carries no history.
   * @returns {string} The new session id.
   */
  _attemptRestoreOne(saved, seedHistory, { bootRestore = false, allowAuto = true } = {}) {
    this._rememberGitBoundary(saved)
    // #7561: resolve (and re-validate) the container binding FIRST, so a
    // session whose environment is gone / stopped / disabled throws into the
    // failed-restore catch below instead of being created host-side or into
    // a freshly-spawned ad-hoc container. Nothing has been constructed at
    // this point, which is what makes the refusal total.
    const containerBinding = this._resolveRestoredContainerBinding(saved)
    // skipPersist: we rewrite the state file once at the end of
    // restoreState, after history and cost budget have been reseeded.
    // Flushing per-session here would overwrite the on-disk file with
    // empty history for all not-yet-processed sessions, erasing the
    // data we're trying to restore.
    let alreadyAnnounced = false
    const sessionId = this.createSession({
      // #4983 — reuse the persisted ID so dashboard's localStorage-
      // cached activeSessionId still resolves after a daemon restart.
      // createSession validates the format (32-char lower-case hex);
      // a malformed or duplicate id falls back to randomBytes so the
      // call still succeeds. The dashboard's #4982 SESSION_NOT_FOUND
      // chip is the safety net for the malformed/missing/cross-host
      // cases that this preservation can't help with.
      preserveId: saved.id,
      name: saved.name,
      nameOrigin: saved.nameOrigin,
      cwd: saved.cwd,
      model: saved.model,
      permissionMode: saved.permissionMode,
      preferredPermissionMode: saved.preferredPermissionMode,
      allowAuto,
      resumeSessionId: saved.sdkSessionId,
      nativeResume: saved.nativeResume || null,
      codexSandbox: saved.codexSandbox || undefined,
      sandbox: saved.sandbox === true
        ? (saved.sandboxSettings && typeof saved.sandboxSettings === 'object' && !Array.isArray(saved.sandboxSettings)
            ? saved.sandboxSettings : { enabled: true })
        : undefined,
      // #8418: only a literal `true` counts; a hand-edited or older file restores
      // as "unknown", exactly as before this field existed.
      conversationPersisted: saved.conversationPersisted === true ? true : undefined,
      provider: saved.provider || undefined,
      connectionId: typeof saved.agentConnection?.id === 'string' && saved.agentConnection.provenance?.source === 'configured'
        ? saved.agentConnection.id
        : undefined,
      restoredAgentConnection: saved.agentConnection?.provenance?.source === 'configured'
        ? saved.agentConnection
        : undefined,
      // #5310 (WP-0.4) — rebind to the existing worktree (don't recreate).
      // Only string paths flow through; non-worktree sessions and older
      // state files (no field) pass undefined and take the normal path.
      restoreWorktreePath: typeof saved.worktreePath === 'string' && saved.worktreePath.length > 0
        ? saved.worktreePath
        : undefined,
      restoreWorktreeRepoDir: typeof saved.worktreeRepoDir === 'string' && saved.worktreeRepoDir.length > 0
        ? saved.worktreeRepoDir
        : undefined,
      restoreWorktreeOrigin: typeof saved.worktreeOrigin === 'string' && saved.worktreeOrigin.length > 0
        ? saved.worktreeOrigin
        : undefined,
      // Recreation ends the incident even if provider construction/start fails.
      // Rearm the parked snapshot now; suppress an already delivered notice only
      // for this attempt. Otherwise keep the debt until history can record it.
      onMissingWorktreeRecreated: () => {
        if (saved.worktreeLossWarned === true) {
          alreadyAnnounced = true
          delete saved.worktreeLossWarned
        } else {
          saved.worktreeLossNoticeOwed = true
        }
      },
      // #4664: restore per-session toggle/string settings via the
      // shared registry. Each registry entry's `acceptFromConstructor`
      // predicate drops malformed values to `undefined` so
      // createSession applies BaseSession's default — exact match for
      // the pre-refactor per-knob behaviour, and older state files
      // (without these fields) round-trip cleanly.
      ...restorePerSessionSettings(saved),
      // #3639: forward the persisted skip-pattern source. Non-string /
      // empty values are dropped (createSession ignores them) so older
      // state files restore as null. Kept out of the registry because
      // the empty-string-as-null wire shape doesn't fit the
      // boolean/string factory.
      promptEvaluatorSkipPattern: typeof saved.promptEvaluatorSkipPattern === 'string' && saved.promptEvaluatorSkipPattern.length > 0
        ? saved.promptEvaluatorSkipPattern
        : undefined,
      // #3540: forward the persisted stdin_disabled latch. Only
      // truthy values flip the flag; pre-#3540 state files (no
      // field) restore as `false`. The SdkSession constructor
      // initialises `_stdinForwardingDisabled` from this opt and
      // the existing `_attachSidecarProcessListeners` short-circuit
      // ensures no warn/error is re-emitted on restore — clients
      // observe the disabled state via session_list metadata.
      stdinForwardingDisabled: saved.stdinForwardingDisabled === true ? true : undefined,
      // #6824: forward the persisted parked MCP server set so the respawned
      // BYOK fleet skips starting them. Non-array / empty values are
      // dropped (createSession only forwards a non-empty string array), so
      // older state files restore with nothing parked.
      disabledMcpServers: Array.isArray(saved.disabledMcpServers) && saved.disabledMcpServers.length > 0
        ? saved.disabledMcpServers.filter((n) => typeof n === 'string')
        : undefined,
      // Restore the previously-booted model (#3700b) so the dashboard
      // dropdown shows the real model on reconnect, not the registry
      // fallback. createSession() ignores non-string / empty values so
      // older state files (pre-#3700b) restore cleanly as null.
      bootedModel: typeof saved.bootedModel === 'string' && saved.bootedModel.length > 0
        ? saved.bootedModel
        : undefined,
      // Restore the messageId counter so new turns don't reuse old IDs
      // and collide with dashboard-cached messages (#3700).
      messageCounter: typeof saved.messageCounter === 'number' && Number.isFinite(saved.messageCounter) && saved.messageCounter >= 0
        ? saved.messageCounter
        : undefined,
      // Mailbox (#5914 follow-up): re-register the persisted AGENT_COMM_ID so
      // a restored session is reachable by the live-interrupt route again.
      // createSession validates it (drops bad values to a no-op); older
      // state files (no field) restore with no mailbox identity.
      agentCommId: typeof saved.agentCommId === 'string' && saved.agentCommId.length > 0
        ? saved.agentCommId
        : undefined,
      // #7561: environmentId + containerId/containerUser/containerCliPath,
      // re-resolved above. Empty for a non-container session, so this spread
      // is a no-op on every path that had one before. Forwarding
      // `environmentId` is also what re-tags `env.sessions` — createSession's
      // existing `addSession` call does it, so the environment's live-session
      // set (and the #7562 destroy guard that reads it) is true again after a
      // restart.
      ...containerBinding,
      skipPersist: true,
      // #5316 (WP-2.2) — mark this as a restore so an ASYNC provider
      // start() rejection (claude-tui PTY warmup death) preserves the
      // restored history + worktree instead of destroying them.
      isRestore: true,
      bootRestore,
    })
    // #8571: a persisted scheduled-task link comes back as an inert HINT on the
    // entry, NOT as `metadata`: ownership (and the `automation_owned` handoff
    // blocker) begins only when the scheduler adopts the session
    // (`adoptScheduledTask`). Only a well-formed task id is trusted; the hint is
    // written back by `_serializeSessionEntry`, so an unadopted link survives.
    if (isScheduledTaskIdShape(saved.scheduledTaskId)) {
      const restored = this._sessions.get(sessionId)
      if (restored) restored.restoredScheduledTaskId = saved.scheduledTaskId
    }
    // #9927: a parked entry retried at boot whose provider start() then rejects
    // asynchronously is the SAME failure as the parked one (as on the synchronous
    // path below), so keep its marker for `_handleAsyncStartFailure`: the failure
    // keeps its failureId and any acknowledgement instead of announcing again on
    // every boot. Read only while `_bootRestoring` is set.
    if (bootRestore && saved.failedRestore && typeof saved.failedRestore === 'object') {
      const restored = this._sessions.get(sessionId)
      if (restored) restored._parkedFailedRestore = saved.failedRestore
    }
    try {
      // #4089 / #4124: restore the per-session running totals + the
      // threshold-notified latch onto the freshly-created entry. We do
      // this AFTER createSession so the entry exists, and BEFORE
      // history replay so a synthetic result event during replay
      // (unlikely but defensive) doesn't double-count. Validate shape:
      // missing / corrupt cumulativeUsage falls back to all-zero;
      // non-boolean costThresholdNotified falls back to false.
      //
      // Per-field clamps:
      //   - Token counts + turnsBilled are monotonic counters; corrupt
      //     state with negatives clamps to 0.
      //   - costUsd accepts negatives per #4099 (refund / credit
      //     adjustments). Only non-finite values fall back to 0.
      const restoredEntry = this._sessions.get(sessionId)
      // Older files have no creation timestamp and keep createSession's default.
      // Their persisted lastActivityAt remains the activity/expiry baseline.
      if (typeof saved.createdAt === 'number' && Number.isFinite(saved.createdAt) && saved.createdAt > 0) {
        restoredEntry.createdAt = saved.createdAt
      }
      // #7082: the restore path reads ~/.chroxy/session-state.json, so a hand-edited
      // or corrupt file can carry a fractional / past-2^53 / negative counter straight
      // into the live snapshot. Same coercion as the accumulate path above.
      if (restoredEntry) {
        restoredEntry.session._inputAttemptReservedThrough = inputAttemptSequence(saved.inputAttemptReservedThrough)
        restoredEntry.session._inputAttemptSeq = Math.max(
          restoredEntry.session._inputAttemptReservedThrough,
          inputAttemptSequence(saved.inputAttemptSeq, saved.history ?? []),
        )
        const baseline = savedCostBaseline(saved, restoredEntry.provider)
        if (baseline) {
          restoredEntry.lastReportedCost = baseline.cost
          restoredEntry.lastReportedCostSessionId = baseline.conversationId
        }
        if (saved.billingByConversation && typeof saved.billingByConversation === 'object') {
          restoredEntry.billingByConversation = Object.create(null)
          for (const [id, first] of Object.entries(saved.billingByConversation)) {
            const record = savedBillingRecord(first)
            if (record) restoredEntry.billingByConversation[id] = record
          }
        }
        const status = DeclaredStatusSchema.safeParse(saved.declaredStatus)
        restoredEntry.session.restoreDeclaredStatusActivity?.(status.success ? status.data : null, saved.decisionActivity)
        if (status.success) {
          if (isExplicitNoDecision(status.data.decision)) delete status.data.decision
          restoredEntry.declaredStatus = status.data
        }
        if (saved.cumulativeUsage && typeof saved.cumulativeUsage === 'object') {
          const u = saved.cumulativeUsage
          restoredEntry.cumulativeUsage = {
            inputTokens: toWireCount(u.inputTokens),
            outputTokens: toWireCount(u.outputTokens),
            cacheReadTokens: toWireCount(u.cacheReadTokens),
            cacheCreationTokens: toWireCount(u.cacheCreationTokens),
            // costUsd is NOT coerced: `z.number().finite()` with no `.int()`, and
            // legitimately negative for a refund / credit adjustment (#4099).
            costUsd: Number.isFinite(u.costUsd) ? u.costUsd : 0,
            turnsBilled: toWireCount(u.turnsBilled),
            ...(u.costApproximate === true ? { costApproximate: true } : {}),
          }
        }
        if (saved.costThresholdNotified === true) {
          restoredEntry.costThresholdNotified = true
        }
      }
      // Keep _sessionCounter ahead of any restored "Session N" names so the
      // first new auto-named session after restore never collides (#2338).
      this._advanceSessionCounterPast(saved.name)
      // Restore message history if present (v1+).
      // Sweep any `tool_start` that lacks a matching `tool_result` and
      // splice in a synthetic interrupted result (#4617) BEFORE seeding
      // history so the subsequent dashboard history replay never sees a
      // dangling tool_start. Without this, an unresolved tool_use from
      // before shutdown re-enters `activeTools` on replay and never gets
      // cleared — the footer shows "Running X · Nh Mm" forever.
      if (seedHistory && Array.isArray(saved.history) && saved.history.length > 0) {
        const swept = SessionMessageHistory.sweepUnresolvedToolStarts(saved.history)
        // #8336: carry the previous run's numbering across the restart. The
        // persisted entries were contiguous and ended at `historyLastSeq`, so the
        // first one had `historyLastSeq - length + 1`; a state file without the
        // field (or one that contradicts itself) restarts at 1, as before.
        const lastSeq = saved.historyLastSeq
        const firstSeq = Number.isSafeInteger(lastSeq) && lastSeq >= saved.history.length
          ? lastSeq - saved.history.length + 1
          : undefined
        this._history.setHistory(sessionId, swept, { firstSeq })
      }
      // #8259: close a turn the previous process was running when it went down. Driven
      // by the persisted in-flight flag (set when a turn is dispatched to the
      // provider, cleared when it ends), NOT by the shape of the history: a queued
      // follow-up, an evaluator-held draft, an errored turn and a cap-evicted prompt
      // all defeat any reading of the history. The flag was cleared on the live
      // entry by createSession, so the next serialize records it as handled and a
      // second restart adds nothing.
      this._restoringHistory = (this._restoringHistory || 0) + 1
      // #10323: a failed attempt is retried, so the live notice waits until seeding succeeds;
      // history records it now, and a retry then emits one live notice, not one per attempt.
      let pendingLiveNotice = null
      try {
        this._history.restoreSeqReservation(sessionId, saved.seqReservedThrough)
        // Record AFTER saved history is installed so seeding cannot erase the notice.
        // A live notice already recorded for this disappearance needs no second one.
        // Recreation ends the incident: a later disappearance must warn again.
        // No live entry (a stubbed createSession) means nothing to announce on; keep any debt.
        if (restoredEntry && (restoredEntry._recreatedMissingWorktree || saved.worktreeLossNoticeOwed === true)) {
          if (!alreadyAnnounced) pendingLiveNotice = this._noteMissingWorkspace(sessionId, restoredEntry, { deferEmit: true })
        }
        if (saved.turnInFlight === true) {
          this._history.recordInterruptedTurn(sessionId)
        }
      } finally {
        this._restoringHistory -= 1
      }
      if (typeof saved.lastActivityAt === 'number' && Number.isFinite(saved.lastActivityAt) && saved.lastActivityAt > 0) {
        this._sessionLastActivityAt.set(sessionId, saved.lastActivityAt)
      }
      // #9802 / #10160: follow-ups the previous process still held for provider dispatch were never
      // dispatched. Report each as not sent (the history mark every replay and the queue
      // snapshot carry), once: the live session has no queue, so the next write omits the
      // record and a second restart reports nothing. A state file without the field, or
      // with a malformed one, reports nothing and restores as before.
      let reportedUnsent = false
      for (const { id, text } of boundedPendingFollowUps(saved.pendingFollowUps)) {
        if (this._history.markRestoredFollowUpNotSent(sessionId, id, text, NOT_SENT_DAEMON_RESTARTED)) {
          const attempt = allocateInputAttempt(restoredEntry.session)
          SessionMessageHistory.markHeldFollowUp(this._history.getHistory(sessionId), id, NOT_SENT_DAEMON_RESTARTED, attempt)
          reportedUnsent = true
        }
      }
      if (reportedUnsent) this._schedulePersist()
      // #8866: an unconsumed new-thread seed (state file: untrusted, re-bounded).
      const continuationSeed = coerceContinuationSeed(saved.continuationSeed)
      if (continuationSeed) this._continuationSeeds.set(sessionId, { seed: continuationSeed, claimed: false, claimedAt: 0, token: null })
      // Seeding committed: a failed reconciliation tears down the live history and
      // re-parks `saved`, so keep its notice debt until every seeding step succeeds.
      if (restoredEntry && (restoredEntry._recreatedMissingWorktree || saved.worktreeLossNoticeOwed === true)) {
        delete saved.worktreeLossNoticeOwed
        delete restoredEntry._worktreeLossWarned
        delete restoredEntry._recreatedMissingWorktree
      }
      if (pendingLiveNotice) this._emitMissingWorkspace(sessionId, pendingLiveNotice)
    } catch (err) {
      // The TAIL threw, after createSession() already returned — so a live but
      // half-seeded session exists and must not be left behind.
      //
      // Tear down `sessionId`, NOT `saved.id`. createSession falls back to a
      // random id when `preserveId` is malformed or collides with a live
      // session (see its `preserve` guard), and `saved.id` comes off disk, so
      // the two genuinely can differ. An earlier version tore down the parked
      // id in the CALLER and would have missed the orphan entirely in that
      // case, leaving a live session AND a re-parked entry for the same
      // restore (Copilot, #7630 review).
      //
      // Doing it here rather than in each caller also covers the boot path,
      // whose catch re-parks without any orphan check of its own.
      this._teardownHalfSeededSession(sessionId)
      throw err
    }
    return sessionId
  }

  /**
   * Restore session state from disk after a restart.
   * Creates new sessions using saved parameters. SdkSession can resume
   * via resumeSessionId; CliSession starts fresh (process state is ephemeral).
   * @returns {string|null} The first restored session ID, or null
   */
  restoreState() {
    // #6276: reap orphaned user-shell PTYs FIRST — before the no-prior-state
    // early return below — so it runs on EVERY boot. A SIGKILL/crash skips
    // destroySession's SIGTERM, leaving a `$SHELL` reparented to init with no
    // destroy-audit entry; the daemon may have no session state to restore yet
    // still have a live orphaned shell recorded in the sidecar, so this cannot
    // hang off state restoration. Runs unconditionally (independent of the
    // userShell.enabled gate, so a shell from when the feature was enabled is
    // cleaned up after it's turned off). No-op when the sidecar is absent (the
    // clean-shutdown case). Best-effort — a reaper hiccup never affects boot.
    try {
      const { reaped, skipped } = reapOrphanShells(this._userShellSidecarPath, this._userShellReapSeams)
      for (const r of reaped) {
        auditShellDestroy({ sessionId: r.sessionId, exitCode: null, reason: 'orphan_reaper' })
      }
      if (reaped.length || skipped.length) {
        log.warn(`user-shell orphan reaper: reaped=${reaped.length} skipped=${skipped.length}`)
      }
    } catch (err) {
      log.warn(`user-shell orphan reaper failed (non-fatal): ${err?.message || err}`)
    }

    // Age out expired archive records on EVERY boot (even with archiving turned
    // off, and before the no-prior-state early return): retention must not
    // depend on a new session ending. Best-effort — never affects boot.
    try {
      this._sessionArchive.prune()
    } catch (err) {
      log.warn(`session archive prune failed (non-fatal): ${getErrorMessage(err, 'unknown error')}`)
    }

    const state = this._persistence.restoreState()
    if (!state) return null
    // Register the entire snapshot before any one restore may inspect git.
    const registrationErrors = new Map()
    for (const saved of [...(state.sessions || []), ...(state.staleSessions || [])]) {
      try { this._rememberGitBoundary(saved) } catch (err) {
        registrationErrors.set(saved, err)
        log.warn(`Could not register restored session directory: ${getErrorMessage(err, 'unknown error')}`)
      }
    }

    const hasVersion = typeof state.version === 'number'

    let firstId = null
    let anyFailure = false
    const oldToNew = new Map() // old serialized session ID → new session ID
    // #8259: no seq-reservation write while sessions are still being restored (it would
    // drop the ones not yet restored); the flush after the loop carries the reservations.
    this._restoringHistory = (this._restoringHistory || 0) + 1
    try {
    for (const saved of state.sessions) {
      try {
        if (registrationErrors.has(saved)) throw registrationErrors.get(saved)
        const sessionId = this._attemptRestoreOne(saved, hasVersion, { bootRestore: true })
        if (saved.id) oldToNew.set(saved.id, sessionId)
        if (!firstId) firstId = sessionId
        log.info(`Restored session "${saved.name}" (SDK resume: ${saved.sdkSessionId || 'none'})`)
      } catch (err) {
        // Guardian FM-01 (#2954): don't silently drop the session. Track it
        // so serializeState() rewrites it back to disk (preserving history)
        // and surface an event so clients can show a "needs attention" UI.
        anyFailure = true
        const failedId = this._registerFailedRestore(saved, err, { replay: true })
        // Advance _sessionCounter past failed "Session N" names too, so any
        // new sessions created during this boot don't collide with the name
        // still occupying disk state.
        this._advanceSessionCounterPast(saved.name)
        const parked = this._parkedMarker(saved)
        const current = this._failedRestoreMarker(err)
        const unchanged = parked && parked.code === current.code && parked.message === current.message
        const message = `Failed to restore session ${JSON.stringify(String(saved.name))} (${saved.provider || 'default'}): ${err.message}`
        if (unchanged) log.debug(message)
        else log.warn(message)
        this._emitFailedRestore(failedId)
      }
    }
    } finally {
      this._restoringHistory -= 1
    }

    // #7627 — the sessions the 24h staleness filter set aside. They are NOT
    // restored: that policy is unchanged, and a stale session that would come
    // back fine is still dropped here by simply not being touched. But a stale
    // session whose restore would REFUSE is a different thing — #2954 promises
    // its history is preserved for the operator, and deleting it unseen made
    // that promise false for anything last active more than 24h ago, which is
    // the ordinary "daemon was down overnight" case. Resolving the binding is
    // cheap and constructs nothing, so ask, and register the refusals.
    let droppedStale = 0
    for (const saved of Array.isArray(state.staleSessions) ? state.staleSessions : []) {
      // #8858 — an entry that was ALREADY parked by an earlier boot stays parked.
      // Its restore failed, usually for a reason this method cannot see (missing
      // cwd, deleted worktree, no native locator), so "the container binding
      // resolves" says nothing about whether it would restore. Re-register it
      // with its persisted error instead of letting the clause below drop it.
      // Even past the TTL, re-park it here so the later 30-day prune routes it
      // through the retained-copy check before removing the source.
      // Snapshot registration errors must also park stale sessions before they
      // can be archived, using the current error just as the fresh loop does.
      const registrationError = registrationErrors.get(saved)
      const parked = this._parkedMarker(saved)
      if (registrationError || parked) {
        anyFailure = true
        const err = registrationError || Object.assign(new Error(parked.message), { code: parked.code })
        const failedId = this._registerFailedRestore(saved, err, { replay: true })
        this._advanceSessionCounterPast(saved.name)
        const unchanged = parked && !registrationError && parked.code === err.code && parked.message === err.message
        if (unchanged) {
          log.debug(`Stale session ${JSON.stringify(String(saved.name))} stays parked as a failed restore: ${err.message}`)
        } else {
          log.warn(`Stale session ${JSON.stringify(String(saved.name))} stays parked as a failed restore: ${err.message}`)
        }
        this._emitFailedRestore(failedId)
        continue
      }
      // Bounded by the failed-restore TTL, not resurrected forever: past that
      // horizon the entry is dropped exactly as before. The worktree exemption
      // mirrors `_pruneStaleFailedRestores` deliberately — #2954 keeps a
      // worktree-backed entry at ANY age, because dropping its id exposes the
      // worktree to the orphan sweep, whose clean-tree guard cannot see
      // committed-but-unreachable `--detach` commits. Both bounds must agree or
      // one of them silently overrides the other, which is this whole issue.
      const last = (typeof saved?.lastActivityAt === 'number' && saved.lastActivityAt > 0)
        ? saved.lastActivityAt
        : (typeof saved?.createdAt === 'number' && saved.createdAt > 0 ? saved.createdAt : null)
      const pastTtl = last !== null && Number.isFinite(last) && Date.now() - last > FAILED_RESTORE_TTL_MS
      if (pastTtl && !saved?.worktreePath) {
        // Dropped for good past the failed-restore TTL: keep what chroxy held. If
        // the archive write FAILED the entry is dropped anyway (bounded, as
        // before the archive existed), loudly.
        if (this._archiveInactiveAtStartup(saved) === 'failed') {
          log.warn(`Stale session ${JSON.stringify(String(saved?.name))} is past the failed-restore TTL and could not be archived; dropping it`)
        }
        droppedStale++
        continue
      }
      try {
        this._resolveRestoredContainerBinding(saved)
        // It would have restored fine — it is merely stale. Not restored and
        // not parked, and dropped from disk on the next write — but its history
        // is archived first, so it stays readable (archive-before-flush).
        // If the archive write FAILED, the snapshot is retained (see
        // `_unarchivedStale`) so no later state write can drop the only copy.
        if (this._archiveInactiveAtStartup(saved) === 'failed') {
          this._unarchivedStale.set(this._unarchivedStaleKey(saved), saved)
          log.warn(`Stale session ${JSON.stringify(String(saved?.name))} could not be archived; keeping it in the state file and retrying`)
        }
        droppedStale++
      } catch (err) {
        anyFailure = true
        const failedId = this._registerFailedRestore(saved, err, { replay: true })
        this._advanceSessionCounterPast(saved.name)
        log.warn(`Stale session ${JSON.stringify(String(saved.name))} cannot be restored and was kept for review: ${err.message}`)
        this._emitFailedRestore(failedId)
      }
    }

    const replayedCodes = new Map()
    for (const { error, replayed } of this._failedRestores.values()) {
      if (!replayed) continue
      const code = error?.code || 'RESTORE_FAILED'
      replayedCodes.set(code, (replayedCodes.get(code) || 0) + 1)
    }
    if (replayedCodes.size > 0) {
      log.info(`Startup failed restores: ${[...replayedCodes].sort(([a], [b]) => a.localeCompare(b)).map(([code, count]) => `${code}=${count}`).join(', ')}`)
    }

    // #7627 — a boot with nothing restored AND nothing registered must return
    // here, exactly as it did when persistence returned null for an all-stale
    // file. Everything below is the tail that runs for a boot that produced
    // something, and letting it run on an empty one changed behaviour unrelated
    // to this fix: `_costBudget.restore` re-loads the cost map of sessions just
    // dropped, and an all-stale boot with no refusal is the only occasion those
    // dead entries are collected — every other boot round-trips them.
    //
    // Note what this does NOT restore: once a refusal is preserved, its frozen
    // `lastActivityAt` keeps `anyFailure` true on every later boot, so that
    // collection occasion is disabled for as long as the entry lives. Pre-existing
    // — base behaves the same for any sub-24h reboot cadence, since the collection
    // only ever happened on a boot that restored nothing at all — but the cost map
    // is not self-collecting while a needs-attention entry exists, and that is
    // worth knowing before treating this early return as a complete answer.
    //
    // One exception, for the session archive: when archiving is on and stale
    // entries were dropped, write the state now. A boot that restored nothing
    // would otherwise leave them in the state file until some later write, so
    // every such boot would archive them again, including after the user deleted
    // the archived copy or retention aged it out. The write is the same one the
    // next session mutation would make: no sessions, and a cost map without the
    // dead entries (the collection described above, done now).
    if (!firstId && !anyFailure) {
      if (droppedStale > 0 && this._sessionArchive.retentionPolicy().enabled) this._flushPersist()
      return null
    }

    // Restore cost tracking data (v1+), remapping old IDs to new IDs.
    this._costBudget.restore(state, oldToNew.size > 0 ? oldToNew : null)

    // Swarm-audit: drop failed-restore entries whose session has been inactive
    // past the TTL. A chronically-failing session (e.g. a missing env var the
    // user never fixes) otherwise re-fails + re-persists on EVERY boot, growing
    // _failedRestores + session-state.json without bound (an entry otherwise
    // leaves only on a user retry/discard, which may never come). Runs BEFORE the
    // flush (so the prune lands on disk) and before reporting orphan worktrees.
    this._pruneStaleFailedRestores()

    // Now that history and budget are reseeded, flush once so the on-disk
    // state reflects the restored state (and so any subsequent abrupt
    // shutdown preserves it). Flush if we restored any session OR had any
    // failure — otherwise the next successful save would drop failed-restore
    // entries. (serializeState() re-includes them from _failedRestores.)
    if (firstId || anyFailure) this._flushPersist()

    // #5859 (audit P1-7): now that the live session set is rebuilt, sweep
    // orphaned chroxy session worktrees — dirs under the worktree base whose
    // session id is no longer live (left by a SIGKILL / crash / dropped state
    // file; P0-3 stopped deleting them on clean shutdown, so they accrue). Opt-in
    // and report-only because a missing session cannot prove writer exit.
    if (this._sweepOrphanWorktrees) {
      try {
        // The live set MUST include FAILED-restore sessions: those are kept in
        // _failedRestores keyed by their original id (= the worktree dir
        // basename) with worktreePath preserved on disk for a later retry
        // (#2954). Treating their clean worktree as an orphan would delete the
        // very checkout #2954 preserves — and a --detach worktree's commits
        // would become unreachable. Union both so neither live nor failed-but-
        // retained sessions are ever swept.
        const liveSessionIds = new Set([...this._sessions.keys(), ...this._failedRestores.keys()])
        const report = sweepOrphanChroxyWorktrees({
          worktreeBase: this._worktreeBase || defaultWorktreeBase(),
          liveSessionIds,
        })
        if (report.removed.length || report.skippedDirty.length || report.skippedError.length) {
          log.info(`worktree orphan sweep: removed=${report.removed.length} skippedDirty=${report.skippedDirty.length} skippedError=${report.skippedError.length} (scanned ${report.scanned})`)
        }
      } catch (err) {
        log.warn(`worktree orphan sweep failed (non-fatal): ${err?.message || err}`)
      }
    }

    return firstId
  }

  /**
   * Register a failed-restore entry so its history is preserved on disk.
   * Returns the synthetic session ID used for external reporting.
   * @param {object} saved - The saved session payload from the state file
   * @param {Error} err - The error thrown during restore
   * @returns {string} sessionId
   * @private
   */
/**
   * Tear down a session that was CREATED but could not be fully re-seeded, so
   * its parked entry can be restored verbatim (#7625 review).
   *
   * The window this closes: `_attemptRestoreOne` calls createSession() and then
   * re-seeds usage counters, the name counter, history and timestamps. A
   * throw in that TAIL leaves a live-but-half-seeded session in `_sessions` —
   * with NO history, because the seed never ran, and potentially with a null
   * lastActivityAt rather than the frozen value #7627 depends on. Creation
   * starts the idle timer but does not record meaningful activity.
   *
   * The first version of the retry treated that as "keep the live session, it
   * is usable" and flushed it. Review reproduced what that costs: the preserved
   * conversation is gone, the freeze is thawed, and the loss is written to disk
   * immediately — on the one feature whose entire purpose is that a failed
   * restore loses nothing. Keeping the half-seeded session is the wrong trade.
   *
   * So: detach and destroy ONLY the live provider and drop the in-process maps,
   * exactly as `_handleAsyncStartFailure` does. The WORKTREE is deliberately
   * left intact — that is what makes the next retry able to succeed — and the
   * caller re-parks the ORIGINAL `saved`, which still holds the history and the
   * frozen timestamp.
   *
   * @param {string} sessionId
   */
  _teardownHalfSeededSession(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry) return
    try {
      entry.session?.removeAllListeners?.()
      entry.session?.on?.('error', () => {}) // swallow a stray error during destroy
      entry.session?.destroy?.()
    } catch (destroyErr) {
      log.error(`Failed to destroy provider for half-seeded restore ${sessionId}: ${destroyErr?.stack || destroyErr}`)
    }
    this._cleanupSessionMaps(sessionId)
  }

  /**
   * #8858 — the durable "this entry is parked" marker `serializeState` writes.
   * Code and message only (message capped), so the Control Room row reads the
   * same after a restart that skipped the live attempt.
   * @private
   */
  _failedRestoreMarker(err) {
    return {
      code: err?.code || 'RESTORE_FAILED',
      message: String(err?.message || err || 'restore failed').slice(0, FAILED_RESTORE_MARKER_MAX_MESSAGE),
    }
  }

  /**
   * #8858 — read the marker back from a persisted entry. Returns null for an
   * entry without a well-formed marker (an older state file, or one hand-edited
   * into nonsense) so such an entry follows the pre-existing path.
   * @private
   */
  _parkedMarker(saved) {
    const m = saved?.failedRestore
    if (!m || typeof m !== 'object') return null
    if (typeof m.code !== 'string' || m.code === '' || typeof m.message !== 'string') return null
    return { code: m.code, message: m.message.slice(0, FAILED_RESTORE_MARKER_MAX_MESSAGE) }
  }

  _rememberGitBoundary(entry) {
    let session = entry.session
    if (!session) {
      try {
        const Provider = getProvider(entry.provider || this._providerType)
        session = { constructor: Provider, getCodexSandbox: () => entry.codexSandbox }
      } catch { /* Saved flags still apply when a provider is unavailable. */ }
    }
    rememberSessionGitBoundary({ ...entry, session }, {
      environmentCwd: entry.environmentId ? this._environmentManager?.getHostMountCwd?.(entry.environmentId) : null,
    })
  }

  _registerFailedRestore(saved, err, { replay = false } = {}) {
    try { this._rememberGitBoundary(saved) } catch (registrationError) {
      log.warn(`Could not register failed restore directory: ${getErrorMessage(registrationError, 'unknown error')}`)
    }
    // Reuse the saved id when present so the client-visible identity is
    // stable across restart attempts; fall back to a random id otherwise.
    const sessionId = saved.id || randomBytes(16).toString('hex')
    const savedFailureId = saved.failedRestore?.failureId
    // A boot that reannounces a parked failure keeps its identity. All boot
    // failures are replay for the relay, even on their first observation.
    // #9927 — and only while it fails for the SAME reason: a boot retry that now
    // fails with a different code is a new failure (new id, announced again).
    const reusedFailureId = replay && typeof savedFailureId === 'string' && /^[a-f0-9]{32}$/.test(savedFailureId) &&
      (err?.code || 'RESTORE_FAILED') === saved.failedRestore?.code
    const failureId = reusedFailureId ? savedFailureId : randomBytes(16).toString('hex')
    // #9927 — an acknowledgement belongs to ONE failure. It survives a restart only
    // with the failureId it was given for; a fresh failure (new id) is announced.
    const acknowledged = reusedFailureId && saved.failedRestore?.acknowledged === true
    const automaticArchiveReason = reusedFailureId && saved.failedRestore?.automaticArchiveReason === 'archive_full'
      ? 'archive_full' : undefined
    if (replay && !this._failedRestores.has(sessionId)) {
      // A boot start can fail after the first dashboard already dismissed
      // the report. That failure must be shown as new evidence.
      this._startupRestoreReportId = randomBytes(16).toString('hex')
    }
    this._failedRestores.set(sessionId, { saved, error: err, failureId, replayed: replay, acknowledged, ...(automaticArchiveReason ? { automaticArchiveReason } : {}) })
    return sessionId
  }

  _emitFailedRestore(sessionId, fallbackCode = 'RESTORE_FAILED', fallbackMessage) {
    const { saved, error, failureId, replayed, acknowledged } = this._failedRestores.get(sessionId)
    this.emit('session_restore_failed', {
      sessionId,
      name: saved.name,
      provider: saved.provider || this._providerType,
      cwd: saved.cwd,
      model: saved.model || null,
      permissionMode: saved.permissionMode || null,
      errorCode: error?.code || fallbackCode,
      errorMessage: error?.message || fallbackMessage || String(error),
      originalHistoryPreserved: true,
      historyLength: Array.isArray(saved.history) ? saved.history.length : 0,
    }, failureId, { replayed, acknowledged: acknowledged === true, nameOrigin: saved.nameOrigin, worktreeRepoDir: saved.worktreeRepoDir })
  }

  /** 'project' or 'legacy': how this manager names a session created without a name. */
  get sessionNaming() { return this._sessionNaming }

  /** Names that currently occupy the namespace: live sessions plus parked failed restores. */
  _liveSessionNames() {
    const names = []
    for (const entry of this._sessions.values()) if (typeof entry?.name === 'string') names.push(entry.name)
    for (const { saved } of this._failedRestores.values()) if (typeof saved?.name === 'string') names.push(saved.name)
    return names
  }

  /**
   * Reserve "<project> <n>" for a session about to be created in `cwd`. Returns
   * `{ name, key, number, idempotencyKey }` or null when the caller must use the legacy name
   * (not a project, store closed or busy, any allocator problem). Never throws.
   * @private
   */
  _allocateProjectName(cwd, idempotencyKey) {
    try {
      const key = typeof idempotencyKey === 'string' && idempotencyKey.length > 0 && idempotencyKey.length <= 256 ? idempotencyKey : undefined
      const res = this._sessionNameAllocator.allocate({ cwd, ...(key !== undefined ? { idempotencyKey: key } : {}) })
      if (!res?.ok) {
        if (res?.reason && res.reason !== 'non_project') this._warnNamingUnavailable(res.reason, cwd)
        return null
      }
      return { name: res.name, key: res.key, number: res.number, idempotencyKey: key }
    } catch (err) {
      log.warn(`Project session naming failed (${err?.message || err}); using the legacy name`)
      return null
    }
  }

  /**
   * One WARN per (reason, project): a closed store would otherwise repeat the same line on
   * every create. States that stay until an operator acts (evidence_lost, inconsistent,
   * store_full, unsupported_fs) are logged once per manager and project; transient ones at
   * most once a minute (on a monotonic clock; a negative step counts as elapsed).
   * @private
   */
  _warnNamingUnavailable(reason, cwd) {
    const STICKY = new Set(['evidence_lost', 'inconsistent', 'store_full', 'unsupported_fs'])
    let scope = cwd
    try {
      scope = canonicalProjectForCwd(cwd)?.root ?? cwd
    } catch { /* fall back to the cwd */ }
    const k = `${reason}\u0000${scope}`
    const last = this._namingWarnedAt.get(k)
    const now = this._namingClock()
    if (last !== undefined && (STICKY.has(reason) || (now - last >= 0 && now - last < 60_000))) return
    this._namingWarnedAt.set(k, now)
    log.warn(`Project session naming unavailable (${reason}) for ${scope}; using the legacy name`)
  }

  /** Best-effort bind of a reserved number to the session that took it. @private */
  _bindProjectName(allocation, requestKey, sessionId) {
    try {
      if (allocation.idempotencyKey === undefined || allocation.idempotencyKey !== requestKey) return
      const res = this._sessionNameAllocator.bind(allocation.idempotencyKey, sessionId, { number: allocation.number })
      if (!res?.ok) log.warn(`Could not bind session name "${allocation.name}" to session ${sessionId} (${res?.reason || 'unknown'})`)
    } catch (err) {
      log.warn(`Could not bind session name "${allocation.name}" to session ${sessionId}: ${err?.message || err}`)
    }
  }

  /**
   * Keep `_sessionCounter` ahead of any "Session N" name still occupying disk
   * state, so the first new auto-named session after a restore cannot collide
   * (#2338). Every restore outcome must call this — a restored session, a fresh
   * failure, and a #7627 preserved stale refusal all leave a name on disk, and a
   * path that skips it makes a needs-attention entry indistinguishable from a
   * live session. It was three copies of this regex before #7627 added a fourth
   * caller; one definition now.
   * @private
   */
  _advanceSessionCounterPast(name) {
    if (!name) return
    const match = String(name).match(/^Session (\d+)$/)
    if (!match) return
    const n = parseInt(match[1], 10)
    if (n > this._sessionCounter) this._sessionCounter = n
  }

  /**
   * Drop failed-restore entries whose session has been inactive longer than the
   * TTL, so a chronically-failing session can't grow _failedRestores +
   * session-state.json without bound across boots. Conservative by design: a
   * recently-active failure is KEPT (it still surfaces in the "needs attention"
   * UI for retry), and an entry with no usable timestamp is kept rather than
   * guessed-stale. Failed-restore entries are display + retry only, so pruning a
   * long-dead one has no operational effect beyond removing the stale UI entry.
   * Worktree-backed failed-restores are NEVER pruned (guard below) so the #2954
   * worktree-preservation contract is never widened by this cleanup.
   * @param {number} [now]
   * @returns {number} count pruned
   */
  _pruneStaleFailedRestores(now = Date.now()) {
    const TTL_MS = FAILED_RESTORE_TTL_MS
    let pruned = 0
    const candidates = []
    for (const [sessionId, entry] of this._failedRestores) {
      const saved = entry?.saved
      // NEVER prune a worktree-backed failed-restore. Removing its id from the
      // live set exposes its worktree to the orphan sweep, whose clean-tree guard
      // can't see committed-but-UNREACHABLE commits on a --detach worktree (#2954)
      // and would reclaim (then GC) that work. Bounding only the worktree-less
      // entries still closes the common unbounded-growth case (config-error
      // restores) without widening the #2954 worktree-preservation contract.
      if (saved?.worktreePath) continue
      const last = (typeof saved?.lastActivityAt === 'number' && saved.lastActivityAt > 0)
        ? saved.lastActivityAt
        : (typeof saved?.createdAt === 'number' && saved.createdAt > 0 ? saved.createdAt : null)
      if (last !== null && Number.isFinite(last) && now - last > TTL_MS) {
        const archiveReady = withPendingFollowUpsMarked(saved)
        const { status: outcome, archiveId } = this._archiveParkedCopy(saved, 'failed_restore_expired', archiveReady)
        // Evidence belongs only to this attempted failure, never the rows after a capacity/busy stop.
        if (outcome === 'archive_full') entry.automaticArchiveReason = 'archive_full'
        else delete entry.automaticArchiveReason
        if (outcome !== 'retained') {
          log.warn(`Kept stale failed-restore ${JSON.stringify(String(saved?.name || sessionId))}: it could not be archived first (${outcome}; retried next boot)`)
          if (outcome === 'archive_full' || outcome === 'archive_busy') break
          continue
        }
        candidates.push({ sessionId, archiveReady, archiveId, last })
      }
    }
    // A later archive can evict an earlier one in this very prune. Only drop
    // sources whose copies survived ALL writes and retention in this operation.
    for (const { sessionId, archiveReady, archiveId, last } of candidates) {
      if (!this._hasRetainedParkedCopy(archiveReady, archiveId)) {
        log.warn(`Kept stale failed-restore ${sessionId}: no readable copy remains after archive retention`)
        continue
      }
      this._failedRestores.delete(sessionId)
      pruned++
      log.info(`Pruned stale failed-restore "${archiveReady?.name || sessionId}" (inactive since ${new Date(last).toISOString()})`)
    }
    if (pruned > 0) log.info(`Pruned ${pruned} stale failed-restore session(s) (inactive > 30d)`)
    return pruned
  }

  /**
   * Return the list of sessions that failed to restore at startup.
   * UI uses this to show a "needs attention" state with a retry affordance.
   * #9927: each row also says whether that failure was `acknowledged`, so a
   * roster can show which entries no longer announce themselves on connect.
   * @returns {Array<{ sessionId, name, provider, errorCode, errorMessage, needsAttention, historyLength, acknowledged, automaticArchiveReason?, fromStartup, worktreeBacked }>}
   */
  getFailedRestores() {
    const list = []
    for (const [sessionId, entry] of this._failedRestores) {
      list.push({
        ...this._failedRestoreRow(sessionId, entry), failureId: entry.failureId,
        acknowledged: entry.acknowledged === true, fromStartup: entry.replayed === true,
        ...(entry.automaticArchiveReason === 'archive_full' ? { automaticArchiveReason: entry.automaticArchiveReason } : {}),
      })
    }
    return list
  }

  /** A successor must not borrow a directory a parked predecessor can remove. @private */
  _failedRestoreWorktreeBacked(saved) {
    // Only the root override is read once it is set; no copy of the parent env.
    return !!saved?.worktreePath || !!chroxyWorktreeTopDir(saved?.cwd, {
      CHROXY_WORKTREES_ROOT: resolve(this._worktreeBase || defaultWorktreeBase()),
    })
  }

  /** One `getFailedRestores()` row. @private */
  _failedRestoreRow(sessionId, { saved, error }) {
    return {
      sessionId,
      name: saved.name,
      provider: saved.provider || this._providerType,
      agentConnection: saved.agentConnection || undefined,
      cwd: saved.cwd,
      worktreeBacked: this._failedRestoreWorktreeBacked(saved),
      model: saved.model || null,
      permissionMode: saved.permissionMode || null,
      errorCode: error?.code || 'RESTORE_FAILED',
      errorMessage: error?.message || String(error),
      needsAttention: true,
      historyLength: Array.isArray(saved.history) ? saved.history.length : 0,
    }
  }

  /**
   * #9927 — the parked failures a connecting client is still told about: every
   * one not acknowledged. Each row is a `getFailedRestores()` row plus the
   * entry's `failureId` (the restore summary's stable id is derived from it).
   * The recovery roster carries it too, so a
   * dismissal can target a failure generation rather than a reusable session id.
   * @returns {Array<object>}
   */
  getUnacknowledgedFailedRestores() {
    const list = []
    for (const [sessionId, entry] of this._failedRestores) {
      if (entry.acknowledged) continue
      list.push({ ...this._failedRestoreRow(sessionId, entry), failureId: entry.failureId })
    }
    return list
  }

  /**
   * #9927 — acknowledge parked failures: they stay parked (listed, retryable,
   * readable) but are no longer announced on connect or counted in the startup
   * restore report. Persisted in the entry's marker with its failureId, so it
   * survives a restart and does not cover a later failure of the same session.
   *
   * The acknowledgement is only reported once the state file holds it. When that
   * write fails the flags set by this call are rolled back and the result is
   * `ok: false, code: 'FAILED_RESTORE_PERSIST_FAILED'`, so a repeat attempts the
   * write again instead of answering "nothing to do".
   * @param {{ sessionId?: string, targets?: Array<{sessionId: string, failureId: string}>, all?: boolean }} target - one entry, a displayed set, or every one
   * @returns {{ ok: boolean, count: number, code?: string, message?: string }}
   */
  async acknowledgeFailedRestores(target = {}) {
    return this._runFailedRestoreAction(() => this._acknowledgeFailedRestores(target))
  }

  async _runFailedRestoreAction(action) {
    if (this._destroying) return { ok: false, count: 0, code: 'FAILED_RESTORE_PERSIST_FAILED', message: 'The server is shutting down; failed restores were kept.' }
    if (this._failedRestoreActionPending) {
      return { ok: false, count: 0, code: 'FAILED_RESTORE_BUSY', message: 'A failed restore action is being saved. Wait for it to finish.' }
    }
    this._failedRestoreActionPending = true
    try { return await action() } finally {
      this._failedRestoreActionPending = false
      this._failedRestoreMutation = null
    }
  }

  async _acknowledgeFailedRestores({ sessionId, targets, all = false } = {}) {
    const entries = all === true
      ? [...this._failedRestores.values()]
      : Array.isArray(targets)
        ? targets.map(target => this._failedRestores.get(target.sessionId)).filter((entry, i) => entry && entry.failureId === targets[i].failureId)
        : [this._failedRestores.get(sessionId)]
    if (entries[0] === undefined && all !== true && !Array.isArray(targets)) return this._failedRestoreNotFound(sessionId)
    const changed = []
    for (const entry of entries) {
      if (entry.acknowledged) continue
      entry.acknowledged = true
      changed.push(entry)
    }
    const mutation = { cancelled: false, rollback: () => { for (const entry of changed) entry.acknowledged = false } }
    this._failedRestoreMutation = mutation
    let writeAck
    const flushed = changed.length === 0 || await this._flushPersist({ onAcknowledgement: ack => { writeAck = ack } })
    if (!flushed || writeAck?.durabilityUnconfirmed || mutation.cancelled) {
      mutation.rollback()
      if (!mutation.cancelled && writeAck) void this._flushPersist()
      return { ok: false, count: 0, code: 'FAILED_RESTORE_PERSIST_FAILED', message: `Could not save the acknowledgement of ${changed.length} failed restore(s) (the session state file could not be written); nothing was acknowledged, try again` }
    }
    return { ok: true, count: changed.length }
  }

  /**
   * #9927 — discard parked failures: archive the preserved history first (it
   * stays readable in the session archive), then drop the entry. `all: true`
   * covers only failures no Retry can fix (UNRECOVERABLE_RESTORE_CODES), at most
   * DISCARD_ALL_BATCH archives per call and stopping new archive work after
   * DISCARD_ALL_BUDGET_MS; `remaining` says how many matching entries were not
   * attempted, so a client repeats while `ok` and `remaining > 0`.
   *
   * A bulk call does not retry an entry that an earlier discard attempt kept for
   * an archive reason (`skipped`/`failed`): it would only re-compress the same
   * history, use up the batch and starve the entries behind it. Such an entry is
   * counted in `kept` with its code and is not in `remaining`. The memory is
   * in-process only and per failure (`archiveAttempt.failureId`); a discard of
   * that single `sessionId` always retries the archive.
   *
   * An entry is KEPT (counted in `kept`, never dropped) when:
   *   - it has a preserved worktree (dropping its id would expose the worktree to
   *     the orphan sweep, the reason `_pruneStaleFailedRestores` never prunes
   *     one): FAILED_RESTORE_WORKTREE_KEPT for a single entry;
   *   - it has history and the archive confirmed no copy of it (see
   *     `_discardParked`): FAILED_RESTORE_ARCHIVE_FAILED when the write failed,
   *     FAILED_RESTORE_ARCHIVE_SKIPPED when nothing was written (archiving is
   *     turned off, or the record alone is over the archive's size cap).
   *
   * PERSISTENCE: a dropped entry's history is already in the archive, so the
   * drop stands in memory even when the state write fails. That failure is
   * reported (`ok: false`, FAILED_RESTORE_PERSIST_FAILED, `count` = entries
   * archived and dropped) and a debounced write is scheduled to retry.
   * An unconfirmed write instead restores the entries and queues the corrected
   * state behind the outstanding write. Until a confirmed retry succeeds the old state file still lists those entries, so a restart
   * may park them again; discarding again writes and verifies a fresh copy.
   * @param {{ sessionId?: string, all?: boolean }} target - one entry, or every unrecoverable one
   * @returns {{ ok: boolean, count: number, kept: number, remaining?: number, code?: string, message?: string }}
   */
  async discardFailedRestores(target = {}) {
    return this._runFailedRestoreAction(() => this._discardFailedRestores(target))
  }

  async _discardFailedRestores({ sessionId, all = false } = {}) {
    let targets
    if (all === true) {
      targets = [...this._failedRestores].filter(([, entry]) => UNRECOVERABLE_RESTORE_CODES.has(entry.error?.code))
    } else {
      if (!this._failedRestores.has(sessionId)) return { ...this._failedRestoreNotFound(sessionId), kept: 0 }
      targets = [[sessionId, this._failedRestores.get(sessionId)]]
    }
    let count = 0
    const removed = []
    let worktreeKept = 0
    let archiveFailed = 0
    let archiveSkipped = 0
    let archiveFull = 0
    let archiveTooLarge = 0
    let archiveBusy = 0
    let archiveMismatch = 0
    let attempted = 0
    let remaining = 0
    const startedAt = this._discardClock()
    const candidates = []
    for (const [index, [id, entry]] of targets.entries()) {
      // Worktree entries cost nothing to keep, so they do not use the batch.
      if (entry.saved?.worktreePath) {
        worktreeKept++
        continue
      }
      if (all === true && entry.archiveAttempt?.failureId === entry.failureId) {
        // Already tried and kept for an archive reason: not worth another gzip.
        if (entry.archiveAttempt.outcome === 'archive_copy_mismatch') archiveMismatch++
        else if (entry.archiveAttempt.outcome === 'archive_record_too_large') archiveTooLarge++
        else if (entry.archiveAttempt.outcome === 'skipped') archiveSkipped++
        else archiveFailed++
        continue
      }
      if (all === true && (attempted >= DISCARD_ALL_BATCH || (attempted >= 1 && this._discardClock() - startedAt >= DISCARD_ALL_BUDGET_MS))) {
        remaining++
        continue
      }
      attempted++
      const archiveReady = withPendingFollowUpsMarked(entry.saved)
      const { status: outcome, archiveId } = this._discardParked(id, { archiveReady, deferRemoval: true })
      if (outcome === 'discarded') candidates.push({ id, entry, archiveReady, archiveId })
      else if (outcome === 'archive_full') {
        archiveFull = targets.length - index
        break
      } else if (outcome === 'archive_busy') {
        archiveBusy = targets.length - index
        break
      } else if (outcome === 'archive_copy_mismatch') archiveMismatch++
      else if (outcome === 'archive_record_too_large') archiveTooLarge++
      else if (outcome === 'skipped') archiveSkipped++
      else archiveFailed++
    }
    // Parked writes refuse eviction. Recheck all readable, durable copies
    // after the last write before removing any of their sources.
    for (const { id, entry, archiveReady, archiveId } of candidates) {
      if (this._hasRetainedParkedCopy(archiveReady, archiveId)) {
        this._failedRestores.delete(id)
        removed.push({ id, entry })
        count++
      } else {
        entry.archiveAttempt = { failureId: entry.failureId, outcome: 'archive_copy_mismatch' }
        archiveMismatch++
      }
    }
    const kept = worktreeKept + archiveFailed + archiveSkipped + archiveFull + archiveTooLarge + archiveBusy + archiveMismatch
    const reason = archiveFull > 0 ? 'archive_full' : archiveBusy > 0 ? 'archive_busy' : archiveMismatch > 0 ? 'archive_copy_mismatch' : archiveTooLarge > 0 ? 'archive_record_too_large' : undefined
    const base = { count, kept, ...(reason ? { reason } : {}), ...(all === true ? { remaining } : {}) }
    const mutation = { cancelled: false, rollback: () => {
      for (const { id, entry } of removed) {
        if (!this._failedRestores.has(id)) this._failedRestores.set(id, entry)
      }
    } }
    this._failedRestoreMutation = mutation
    let writeAck
    const flushed = count === 0 || await this._flushPersist({ onAcknowledgement: ack => { writeAck = ack } })
    if (!flushed || writeAck?.durabilityUnconfirmed || mutation.cancelled) {
      if (writeAck?.result === 'unconfirmed' || writeAck?.result === 'failed' || writeAck?.durabilityUnconfirmed || mutation.cancelled) {
        mutation.rollback()
        if (!mutation.cancelled) void this._flushPersist()
        return { ok: false, ...base, count: 0, code: 'FAILED_RESTORE_PERSIST_FAILED', message: 'The discard could not be confirmed; failed restores were kept. Try again.' }
      }
      this._schedulePersist()
      return { ok: false, ...base, code: 'FAILED_RESTORE_PERSIST_FAILED', message: `${count} failed restore(s) were archived and removed, but the session state file could not be written: they may reappear after a restart (their history is in the session archive, so discarding them again is safe)` }
    }
    if (archiveFull > 0) {
      return { ok: false, ...base, reason: 'archive_full', code: 'FAILED_RESTORE_ARCHIVE_FULL', message: 'The archive is full; remaining failed restores were kept parked.' }
    }
    if (archiveBusy > 0 || archiveMismatch > 0) {
      return { ok: false, ...base, code: 'FAILED_RESTORE_ARCHIVE_FAILED', message: archiveBusy > 0 ? 'The archive has pending writes; failed restores were kept parked.' : 'The archive copy did not match the source history; failed restores were kept parked.' }
    }
    if (archiveFailed > 0) {
      return { ok: false, ...base, code: 'FAILED_RESTORE_ARCHIVE_FAILED', message: `${archiveFailed + archiveSkipped} failed restore(s) were kept: their history could not be archived first (the archive write failed${archiveSkipped > 0 ? ', or nothing could be written' : ''})` }
    }
    if (archiveTooLarge > 0) {
      return { ok: false, ...base, code: 'FAILED_RESTORE_ARCHIVE_SKIPPED', message: `${archiveTooLarge} failed restore(s) were kept: their complete history exceeds the archive record size limit` }
    }
    if (archiveSkipped > 0) {
      return { ok: false, ...base, code: 'FAILED_RESTORE_ARCHIVE_SKIPPED', message: `${archiveSkipped} failed restore(s) were kept: the session archive did not keep a copy of their history (archiving is off, the history exceeds the size cap, or no readable copy remains after retention)` }
    }
    if (all !== true && worktreeKept > 0) {
      return { ok: false, ...base, code: 'FAILED_RESTORE_WORKTREE_KEPT', message: 'This failed restore has a preserved worktree, so it is kept; acknowledge it to stop the notice' }
    }
    return { ok: true, ...base }
  }

  /**
   * Archive one parked entry's history and drop it from `_failedRestores`: the
   * ONE implementation of dropping a parked entry on request. Does NOT persist;
   * the caller flushes once.
   *
   * The archive-ready history includes pending user follow-ups. A tombstone,
   * queued write, missing record or copy evicted by retention never permits a
   * drop. Bulk callers defer removal and recheck after their final write.
   * @private
   * @returns {{ status: string, archiveId?: string }}
   */
  _discardParked(sessionId, { archiveReady = withPendingFollowUpsMarked(this._failedRestores.get(sessionId)?.saved), deferRemoval = false } = {}) {
    const entry = this._failedRestores.get(sessionId)
    const { status: outcome, archiveId } = this._archiveParkedCopy(entry?.saved, 'failed_restore_dismissed', archiveReady)
    // An explicit discard never sets an automatic reason, but newer evidence can clear it.
    if (entry?.automaticArchiveReason && outcome !== 'archive_full') {
      delete entry.automaticArchiveReason
      this._schedulePersist()
    }
    if (outcome !== 'retained') {
      if (entry && outcome !== 'archive_full' && outcome !== 'archive_busy') entry.archiveAttempt = { failureId: entry.failureId, outcome }
      log.warn(`Failed restore ${sessionId} was NOT discarded: its history could not be archived first (${outcome})`)
      return { status: outcome }
    }
    if (!deferRemoval) this._failedRestores.delete(sessionId)
    return { status: 'discarded', archiveId }
  }

  /** No history needs no copy; otherwise require a readable retained record. */
  _hasRetainedParkedCopy(archiveReady, archiveId) {
    return !savedHasHistory(archiveReady) || (!!archiveId && this._sessionArchive.hasRetainedSnapshot?.(archiveReady, archiveId) === true)
  }

  /** Archive once, using the SAME prepared payload for write and keep decision. */
  _archiveParkedCopy(saved, reason, archiveReady) {
    const outcome = this._archiveSavedOutcome(saved, reason, archiveReady, { preserveExisting: true })
    if (!savedHasHistory(archiveReady) && outcome.status !== 'archive_busy') return { status: 'retained' }
    if (outcome.status !== 'archived') return outcome
    const archiveId = outcome.meta?.archiveId
    return this._hasRetainedParkedCopy(archiveReady, archiveId)
      ? { status: 'retained', archiveId }
      : { status: 'archive_copy_mismatch' }
  }

  /** Clock for the bulk-discard time budget; a test overrides it. @private */
  _discardClock() {
    return Date.now()
  }

  /** @private */
  _failedRestoreNotFound(sessionId) {
    return { ok: false, count: 0, code: 'FAILED_RESTORE_NOT_FOUND', message: `No failed-restore entry for session ${sessionId}` }
  }

  /**
   * Archive a saved session entry SYNCHRONOUSLY and report the outcome. NEVER
   * throws. The callers that are about to DROP the only copy of a session (the
   * failed-restore TTL prune, a discarded failed restore, a stale boot entry)
   * use the status. Parked removal additionally checks for a readable retained
   * record; duplicate alone may mean a tombstone or queued job.
   * @param {object} saved - a serialized session entry
   * @param {string} reason
   * @returns {'archived'|'duplicate'|'skipped'|'failed'|'archive_full'|'archive_record_too_large'}
   */
  _archiveSaved(saved, reason, archiveReady = withPendingFollowUpsMarked(saved), options) {
    return this._archiveSavedOutcome(saved, reason, archiveReady, options).status
  }

  _archiveSavedOutcome(saved, reason, archiveReady = withPendingFollowUpsMarked(saved), options) {
    try {
      const mode = ALLOWED_PERMISSION_MODE_IDS.has(saved?.preferredPermissionMode) ? saved.preferredPermissionMode : saved?.permissionMode
      this._conversationPermissionModes.save(permissionTranscriptSource(saved?.provider), saved?.sdkSessionId, mode, { ifMissing: true })
    } catch (err) {
      log.warn(`Could not retain the saved conversation permission mode (${err?.code || 'error'})`)
    }
    try {
      const outcome = this._sessionArchive.archiveOutcome(archiveReady, reason, options)
      return ['archived', 'duplicate', 'skipped', 'failed', 'archive_full', 'archive_busy', 'archive_copy_mismatch', 'archive_record_too_large'].includes(outcome?.status) ? outcome : { status: 'failed' }
    } catch (err) {
      log.warn(`Session archive failed (${reason}): ${getErrorMessage(err, 'unknown error')}`)
      return { status: 'failed' }
    }
  }

  _archiveInactiveAtStartup(saved) {
    const result = this._archiveSaved(saved, 'stale')
    if (result === 'archived') this._archivedInactiveAtStartup++
    return result
  }

  /** Reflect successful archives and failures still parked from this startup. */
  getStartupRestoreReport() {
    let failedRestore = 0
    let unavailableDirectory = 0
    for (const entry of this._failedRestores.values()) {
      // #9927: an acknowledged failure no longer needs explaining after a restart.
      if (!entry.replayed || entry.acknowledged) continue
      failedRestore++
      if (entry.error?.code === 'INVALID_DIRECTORY') unavailableDirectory++
    }
    if (!this._archivedInactiveAtStartup && !failedRestore) return undefined
    return {
      id: this._startupRestoreReportId,
      archivedInactive: this._archivedInactiveAtStartup,
      failedRestore,
      unavailableDirectory,
    }
  }

  isStartupRestoreFailure(sessionId) {
    return this._failedRestores.get(sessionId)?.replayed === true
  }

  _unarchivedStaleKey(saved) {
    return typeof saved?.id === 'string' && saved.id ? saved.id : `unarchived-${this._unarchivedStale.size}-${Date.now()}`
  }

  /**
   * Retry the archive of the retained stale snapshots; each one whose archive is
   * now satisfied (archived, duplicate or skipped) leaves the map and the state
   * file. Runs on the retention timer.
   */
  _retryUnarchivedStale() {
    if (this._unarchivedStale.size === 0) return
    let changed = false
    for (const [key, saved] of [...this._unarchivedStale]) {
      if (this._archiveSaved(saved, 'stale') === 'failed') continue
      this._unarchivedStale.delete(key)
      changed = true
    }
    if (changed) this._flushPersist()
  }

  /**
   * Snapshot a LIVE entry (before its history is dropped) and hand it to the
   * archive's off-event-loop queue. The snapshot and its JSON are taken
   * synchronously here (the cost the state persist already pays); compression
   * and the write happen later, so closing a session never stalls the daemon.
   * A failure is logged and never blocks the teardown, which proceeds exactly as
   * it did before the archive existed.
   */
  _queueLiveEntryForArchive(sessionId, entry, reason) {
    try {
      const saved = this._serializeSessionEntry(sessionId, entry)
      if (saved && saved.createdAt == null && typeof entry.createdAt === 'number') saved.createdAt = entry.createdAt
      const status = this._sessionArchive.enqueue(withPendingFollowUpsMarked(saved, 'start_failed'), reason)?.status
      if (status === 'failed') log.warn(`Session ${sessionId} was closed but could not be archived`)
      return status
    } catch (err) {
      log.warn(`Could not snapshot session ${sessionId} for the archive: ${getErrorMessage(err, 'unknown error')}`)
      return 'failed'
    }
  }

  /** Resolves once every just-closed session has been written to the archive. */
  async whenArchiveIdle() {
    await this._sessionArchive.whenIdle?.()
  }

  /**
   * #9747: the configured connection a closed conversation last ran on, so that
   * resuming it by its conversation id keeps the account that pays for it.
   * @param {string} conversationId
   * @returns {{ connectionId: string, provider: string }|null} null when the
   *   newest record ran without one, or there is no record
   */
  archivedConversationConnection(conversationId) {
    const row = this._sessionArchive.findConversation?.(conversationId)
    return row?.connectionId && row.provider ? { connectionId: row.connectionId, provider: row.provider } : null
  }

  _rememberConversationMode(entry) {
    const { session } = entry
    if (entry._isRestore && session.constructor.nativeResumeDriver === NATIVE_RESUME_DRIVER &&
        session.nativeRestoreVerified !== true) return
    const { resumeSessionId } = session
    const permissionMode = permissionModeToSave(entry)
    if (!resumeSessionId || (entry.rememberedMode?.conversationId === resumeSessionId && entry.rememberedMode.mode === permissionMode)) return
    try {
      if (this._conversationPermissionModes.save(permissionTranscriptSource(entry.provider), resumeSessionId, permissionMode)) {
        entry.rememberedMode = { conversationId: resumeSessionId, mode: permissionMode }
      }
    } catch (err) {
      log.warn(`Could not retain the session's conversation permission mode (${err?.code || 'error'})`)
    }
  }

  /** Restore the last mode, consulting old archive records from before the dedicated store. */
  async conversationPermissionMode(conversationId, provider) {
    const source = permissionTranscriptSource(provider)
    const mode = this._conversationPermissionModes.read(source, conversationId)
    if (mode !== undefined) return mode
    const matchesProvider = candidate => permissionTranscriptSource(candidate) === source
    const row = this._sessionArchive.findConversation?.(conversationId, { matchesProvider })
    if (!row) return undefined
    await this.whenArchiveIdle()
    const result = await this._sessionArchive.getSaved(row.archiveId)
    if (!result.ok) return 'approve'
    const { saved } = result
    if (!matchesProvider(saved.provider) || typeof saved.sdkSessionId !== 'string' ||
        saved.sdkSessionId.toLowerCase() !== conversationId.toLowerCase()) return 'approve'
    return ALLOWED_PERMISSION_MODE_IDS.has(saved.preferredPermissionMode) ? saved.preferredPermissionMode : saved.permissionMode
  }

  /** Read only the provider accounting needed by a new session taking over a conversation. */
  async readTakeoverAccounting(conversationId) {
    const accounting = { conversationId, cost: null, billing: null }
    // findConversation includes queued writes. A just-closed record must
    // finish writing before getSaved can read it.
    const row = this._sessionArchive.findConversation?.(conversationId, { accounting: true })
    if (row) {
      await this.whenArchiveIdle()
      const read = await this._sessionArchive.getSaved(row.archiveId)
      if (read.ok) collectConversationAccounting(accounting, read.saved)
    }
    // A session may have moved to another conversation while retaining
    // this ID's billing decision. Current owners are refused by the handler.
    for (const saved of [
      ...this._sessions.values(),
      ...Array.from(this._failedRestores.values(), parked => parked.saved),
      ...this._unarchivedStale.values(),
    ]) {
      collectConversationAccounting(accounting, saved)
    }
    return accounting.cost === null && !accounting.billing ? null : accounting
  }

  /**
   * The archive roster, newest first, plus the retention policy that governs it.
   * @returns {{ policy: object, sessions: object[] }}
   */
  listArchivedSessions() {
    const sessions = this._sessionArchive.list().map((row) => {
      const { locator, conversationId: _conversationId, connectionId: _connectionId, accountingIds: _accountingIds, ...wire } = row
      return { ...wire, restore: this._archiveRestoreOptions(row, locator) }
    })
    return { policy: this._sessionArchive.retentionPolicy(), sessions }
  }

  /**
   * #8866: what "continue" can mean for one archived session, from CHEAP checks
   * only (provider registered, a locator was recorded, the directory exists), so
   * the roster can enable or grey the two actions. It is advisory: the click
   * re-checks authoritatively (`restoreArchivedSession`), including that the
   * provider transcript is still on disk.
   *
   *   native    resume the SAME conversation (the boot / retry recipe)
   *   newThread a brand-new session in the archived directory, seeded with the
   *             archived transcript on its first message
   *
   * @param {{ provider: string|null, cwd: string|null }} meta
   * @param {boolean|null} locator - whether a provider conversation was recorded (`null` = unknown)
   * @returns {{ native: boolean, nativeReason?: string, newThread: boolean, newThreadReason?: string }}
   * @private
   */
  _archiveRestoreOptions(meta, locator) {
    const providerName = meta.provider || this._providerType
    let ProviderClass = null
    try { ProviderClass = getProvider(providerName) } catch { /* unregistered: reported below */ }
    const common = this._archiveCommonRefusal(ProviderClass, providerName, meta.cwd)
    const out = { native: false, newThread: false }
    if (common) {
      out.nativeReason = common.message
      out.newThreadReason = common.message
      return out
    }
    out.newThread = true
    const nativeRefusal = this._archiveNativeRefusal(ProviderClass, providerName, locator)
    if (nativeRefusal) out.nativeReason = nativeRefusal.message
    else out.native = true
    return out
  }

  /** Refusals that apply to BOTH modes. @returns {{code: string, message: string}|null} @private */
  _archiveCommonRefusal(ProviderClass, providerName, cwd) {
    if (!ProviderClass) {
      return { code: 'ARCHIVE_RESTORE_PROVIDER_UNAVAILABLE', message: `The "${providerName}" provider is not available on this server.` }
    }
    if (ProviderClass.isUserShell === true || providerName === USER_SHELL_PROVIDER) {
      return { code: 'ARCHIVE_RESTORE_FORBIDDEN_USER_SHELL', message: 'A user-shell session has no conversation to continue.' }
    }
    if (typeof cwd !== 'string' || cwd.length === 0 || !this._isDirectory(cwd)) {
      return { code: 'ARCHIVE_RESTORE_CWD_MISSING', message: 'The directory this session ran in no longer exists.' }
    }
    return null
  }

  /** @returns {{code: string, message: string}|null} @private */
  _archiveNativeRefusal(ProviderClass, providerName, locator) {
    const resumable = ProviderClass.nativeResumeDriver === NATIVE_RESUME_DRIVER || ProviderClass.capabilities?.resume === true
    if (!resumable) {
      return { code: 'ARCHIVE_RESTORE_NATIVE_UNSUPPORTED', message: `The ${ProviderClass.displayLabel || providerName} provider cannot resume a conversation; continue it as a new thread instead.` }
    }
    if (locator === false) {
      return { code: 'ARCHIVE_RESTORE_LOCATOR_MISSING', message: 'This session recorded no provider conversation to resume; continue it as a new thread instead.' }
    }
    // A worktree session's cwd IS its worktree, so
    // the directory check in _archiveCommonRefusal already covers that case.
    return null
  }

  /** @private */
  _isDirectory(path) {
    try { return statSync(path).isDirectory() } catch { return false }
  }

  /** Does the provider transcript a Claude-family locator names still exist? (test seam) @private */
  _claudeTranscriptExists(cwd, conversationId) {
    // Honours CLAUDE_CONFIG_DIR and answers true when it cannot check (S2).
    return hasPersistedTranscript(cwd, conversationId)
  }

  /**
   * #9527: is a native conversation (Claude conversation id or Codex thread id)
   * already held by one of this daemon's sessions, live or parked?
   * @param {string} conversationId
   * @returns {{ sessionId: string, name: string|null, parked: boolean }|null}
   */
  findConversationOwner(conversationId) {
    if (typeof conversationId !== 'string' || conversationId.length === 0) return null
    return this._findConversationOwner({ sdkSessionId: conversationId, nativeResume: { threadId: conversationId } })
  }

  /**
   * #8866: is the conversation `saved` names already held by a live session or a
   * parked failed restore? Matches the saved session id, the Claude conversation
   * id, or the Codex native thread id.
   * @returns {{ sessionId: string, name: string|null, parked: boolean }|null}
   * @private
   */
  _findConversationOwner(saved) {
    const str = (v) => (typeof v === 'string' && v.length > 0 ? v : null)
    // Conversation and thread ids are UUIDs, compared without case: a
    // case-insensitive filesystem opens one transcript for every casing (#9527).
    const uuid = (v) => str(v)?.toLowerCase() ?? null
    const savedId = str(saved?.id)
    const conversationId = uuid(saved?.sdkSessionId)
    const threadId = uuid(saved?.nativeResume?.threadId)
    const matches = (id, conv, thread) =>
      (savedId && id === savedId) || (conversationId && uuid(conv) === conversationId) || (threadId && uuid(thread) === threadId)
    for (const [id, entry] of this._sessions) {
      const s = entry.session
      if (matches(id, str(s?.resumeSessionId), str(s?.nativeResumeState?.threadId) || str(s?.takenOverThreadId))) {
        return { sessionId: id, name: entry.name ?? null, parked: false }
      }
    }
    for (const [id, parked] of this._failedRestores) {
      const p = parked?.saved
      if (matches(id, str(p?.sdkSessionId), str(p?.nativeResume?.threadId))) {
        return { sessionId: id, name: str(p?.name), parked: true }
      }
    }
    return null
  }

  /**
   * #8866 — bring an archived session back, because the user asked to.
   *
   * `mode: 'native'` resumes the SAME conversation through exactly the recipe
   * boot and `retryFailedRestore` use (`_attemptRestoreOne(saved, true)`, so an
   * ASYNC start failure re-parks it in the failed restores with its history).
   * It needs a recorded locator whose provider transcript / thread still exists
   * and a directory that still exists. When it works the record LEAVES the
   * archive (`release`, no tombstone): the session is live again, closing it
   * later re-archives it, and a tombstone would make that archive (or a dismissed
   * failed restore of the same snapshot) dedupe to `duplicate` and lose the only
   * copy. The release happens synchronously right after the sync attempt and
   * the state flush, under a lock keyed on the archiveId, so a double click gets
   * `ARCHIVED_SESSION_NOT_FOUND` rather than a second live copy.
   *
   * `mode: 'new_thread'` starts a NEW session (new id, `isRestore` false) in the
   * archived directory with the archived provider and model, and keeps the
   * container binding or refuses (never a silent move to the host). It carries
   * NO authority from the old session: not permissionMode (the host default
   * applies), not codexSandbox, not the native locator, not a worktree. The
   * record STAYS in the archive, because the old thread is not live again. The
   * model gets the archived transcript with the first message the user sends
   * (see `claimContinuationSeed`); the new session's history opens with a system
   * line saying so.
   *
   * @param {string} archiveId
   * @param {'native'|'new_thread'} mode
   * @param {{ settleTimeoutMs?: number }} [opts]
   * @returns {Promise<{ok: true, mode: string, sessionId: string, seed?: {messagesIncluded: number, messagesTotal: number, bytes: number}} | {ok: false, mode: string, code: string, message: string, sessionId?: string}>}
   */
  async restoreArchivedSession(archiveId, mode, { settleTimeoutMs = RETRY_RESTORE_SETTLE_TIMEOUT_MS, isAuthorized, allowAuto = true } = {}) {
    const fail = (code, message, extra = {}) => ({ ok: false, mode, code, message, ...extra })
    if (mode !== 'native' && mode !== 'new_thread') {
      return fail('ARCHIVE_RESTORE_INVALID', 'mode must be "native" or "new_thread"')
    }
    let release = await this._locks.acquire(`archive-restore:${archiveId}`)
    const releaseOnce = () => {
      if (!release) return
      const r = release
      release = null
      r()
    }
    let awaitStart = null
    try {
      assertAuthorized(isAuthorized)
      const read = await this._sessionArchive.getSaved?.(archiveId)
      assertAuthorized(isAuthorized)
      if (!read) return fail('ARCHIVED_SESSION_NOT_FOUND', 'No archived session with that id')
      if (!read.ok) return fail(read.code, read.message)
      const { saved, meta } = read

      const providerName = saved.provider || this._providerType
      let ProviderClass = null
      try { ProviderClass = getProvider(providerName) } catch { /* reported by the refusal */ }
      const refusal = this._archiveCommonRefusal(ProviderClass, providerName, saved.cwd)
      if (refusal) return fail(refusal.code, refusal.message)

      if (mode === 'native') {
        const nativeRefusal = this._archiveNativeRefusal(ProviderClass, providerName, meta.locator)
        if (nativeRefusal) return fail(nativeRefusal.code, nativeRefusal.message)
        // The same conversation must never be live twice (two writers on one
        // transcript / native thread). Also covers "resumed elsewhere first" and a
        // restore whose archive record was kept because the state flush failed.
        const owner = this._findConversationOwner(saved)
        if (owner) {
          return fail(
            'ARCHIVE_RESTORE_ALREADY_LIVE',
            owner.parked
              ? 'This conversation is already restored and parked in Failed restores; use Retry there.'
              : `This conversation is already live as "${owner.name}"; switch to it instead of resuming it again.`,
            { sessionId: owner.sessionId },
          )
        }
        if (ProviderClass.nativeResumeDriver === NATIVE_RESUME_DRIVER) {
          if (!saved.nativeResume || typeof saved.nativeResume !== 'object') {
            return fail('ARCHIVE_RESTORE_LOCATOR_MISSING', 'This session recorded no native Codex thread to resume; continue it as a new thread instead.')
          }
        } else if (typeof saved.sdkSessionId !== 'string' || saved.sdkSessionId.length === 0 || saved.conversationPersisted === false) {
          return fail('ARCHIVE_RESTORE_LOCATOR_MISSING', 'This session recorded no provider conversation to resume; continue it as a new thread instead.')
        } else if (!this._claudeTranscriptExists(saved.cwd, saved.sdkSessionId)) {
          return fail('ARCHIVE_RESTORE_LOCATOR_MISSING', 'The provider transcript for this session is no longer on disk; continue it as a new thread instead.')
        }
        try {
          // Explicit owner reopen can reapply the preference. Boot restores
          // and native Codex locators keep the effective permission mode.
          const reopen = allowAuto && ProviderClass.nativeResumeDriver !== NATIVE_RESUME_DRIVER &&
            ALLOWED_PERMISSION_MODE_IDS.has(saved.preferredPermissionMode)
            ? { ...saved, permissionMode: saved.preferredPermissionMode }
            : saved
          const restoredId = this._attemptRestoreOne(reopen, true, { allowAuto })
          const entry = this._sessions.get(restoredId)
          awaitStart = { restoredId, settled: this._awaitStartSettled(restoredId, settleTimeoutMs), startSettled: entry?._startSettled, saved, entry }
          // Older archives have only cumulative usage. Ignore any previously
          // saved latches and evaluate the balance against today's limit.
          const balance = Number.isFinite(saved.sessionBudget?.cost) ? saved.sessionBudget.cost : saved.cumulativeUsage?.costUsd
          this._costBudget.restoreSessionBalance(restoredId, balance)
          const flushed = await this._flushPersistConfirmedDurable(restoredId)
          // Only a conversation that is on disk, and still live or parked after the
          // write, may take the archive copy with it. One closed during the write may
          // have been archived as a duplicate of this very record. Release before the
          // authority check, so a lost authority never leaves two copies.
          if (flushed && this._findConversationOwner(saved)) {
            const released = this._sessionArchive.release(archiveId)
            if (released !== 'released') log.warn(`Restored archived session ${restoredId} but its archive record was not released (${released})`)
          } else {
            log.warn(`Restored archived session ${restoredId} but ${flushed ? 'it closed while its state was being saved' : 'state could not be saved'}; keeping its archive record`)
          }
          assertAuthorized(isAuthorized)
        } catch (err) {
          log.error(`Archive restore failed for ${JSON.stringify(String(saved.name))}: ${err?.message || err}`)
          return fail(err?.code || 'ARCHIVE_RESTORE_FAILED', err?.message || String(err))
        }
      } else {
        try {
          awaitStart = this._startSuccessorThread(saved, { ...meta, includeTranscript: true, origin: 'archive', allowAuto, settleTimeoutMs })
        } catch (err) {
          return fail(err?.code || 'ARCHIVE_RESTORE_FAILED', err?.message || String(err))
        }
      }
    } finally {
      releaseOnce()
    }

    if (!awaitStart) throw new Error('restoreArchivedSession: unreachable — every non-awaiting path returns')
    const { restoredId, settled, saved } = awaitStart
    const outcome = await settled
    if (!outcome.ok) {
      const err = outcome.error
      const message = err?.message || String(err)
      log.error(`Archive restore's provider start failed for ${JSON.stringify(String(saved.name))}: ${message}`)
      return fail(err?.code || 'START_FAILED', message, mode === 'native' ? { sessionId: restoredId } : {})
    }
    if (mode === 'native') {
      assertAuthorized(isAuthorized)
      if (this._destroying || this._sessions.get(restoredId) !== awaitStart.entry || awaitStart.entry?._destroying) {
        return fail('ARCHIVE_RESTORE_FAILED', 'The restored session closed before its state could be confirmed', { sessionId: restoredId })
      }
      if (outcome.pending) void awaitStart.startSettled?.then(result => {
        if (result.ok && !this._destroying && this._sessions.get(restoredId) === awaitStart.entry && !awaitStart.entry?._destroying) {
          this._recordSettledRestoreActivity(restoredId)
        }
      })
    }
    // The new-thread path already stamped activity in createSession().
    if (mode === 'native' && !outcome.pending) this._recordSettledRestoreActivity(restoredId)
    log.info(`Archive ${mode === 'native' ? 'restored' : 'continued as a new thread'}: ${JSON.stringify(String(saved.name))} (${saved.provider || 'default'})`)
    return { ok: true, mode, sessionId: restoredId, ...(awaitStart.seed ? { seed: awaitStart.seed } : {}) }
  }

  /** Shared new-thread create recipe; never replays the predecessor's authority. */
  _startSuccessorThread(saved, { omittedOldest, archivedAt, includeTranscript, origin, allowAuto, settleTimeoutMs }) {
    let containerBinding
    try {
      containerBinding = this._resolveRestoredContainerBinding(saved)
    } catch (err) {
      if (!err.code) err.code = 'ENVIRONMENT_UNAVAILABLE'
      throw err
    }
    const seed = includeTranscript ? buildContinuationSeed(saved.history, { omittedOldest }) : null
    const baseName = typeof saved.name === 'string' && saved.name.trim() ? saved.name.trim() : (origin === 'archive' ? 'Archived session' : 'Failed restore')
    let newId
    try {
      newId = this.createSession({
        // Named by the create plan, at its last step (a refused create spends no number).
        successorOf: { name: baseName, cwd: saved.cwd },
        nameOrigin: saved.nameOrigin,
        cwd: saved.cwd,
        // A failed restore's explicit null selects the provider default. Keep archive defaulting unchanged.
        model: origin === 'archive' ? saved.model || undefined : saved.model,
        // #7855: a model read back from a saved record is a replay, not a request
        // someone just made; a since-retired id degrades to the default (#3403).
        modelSource: 'replay',
        provider: saved.provider || undefined,
        allowAuto,
        connectionId: typeof saved.agentConnection?.id === 'string' && saved.agentConnection.provenance?.source === 'configured'
          ? saved.agentConnection.id
          : undefined,
        restoredAgentConnection: saved.agentConnection?.provenance?.source === 'configured'
          ? saved.agentConnection
          : undefined,
        ...containerBinding,
        // One flush below, after the seed and the opening line exist.
        skipPersist: true,
      })
      if (seed) {
        this._continuationSeeds.set(newId, {
          seed: { ...seed, name: sanitizeSeedText(baseName).slice(0, 256), archivedAt: typeof archivedAt === 'number' ? archivedAt : null },
          claimed: false,
          claimedAt: 0,
          token: null,
        })
      }
      const source = origin === 'archive' ? 'archived session' : 'failed restore'
      const omitted = seed ? seed.messagesTotal - seed.messagesIncluded : 0
      this._recordHistory(newId, 'message', {
        type: 'system',
        content: seed
          ? `Continued as a NEW thread from the ${source} "${baseName}". The model does not have that conversation natively: ` +
            `a transcript of ${seed.messagesIncluded} of ${seed.messagesTotal} messages${omitted > 0 ? ` (the ${omitted} oldest left out)` : ''} ` +
            'will be sent with your first message. Tool calls, file contents and approvals from it are not included.'
          : origin === 'failed_restore' && !includeTranscript
          ? `Started fresh as a NEW thread from the failed restore "${baseName}". This session carries no earlier conversation and the model starts with no earlier context.`
          : `Continued as a NEW thread from the ${source} "${baseName}". It had no conversation text to carry over, so the model starts with no earlier context.`,
        timestamp: Date.now(),
      })
      this._flushPersistOrWarn(newId)
      return {
        restoredId: newId,
        settled: this._awaitStartSettled(newId, settleTimeoutMs),
        saved,
        seed: seed ? { messagesIncluded: seed.messagesIncluded, messagesTotal: seed.messagesTotal, bytes: seed.bytes } : null,
      }
    } catch (err) {
      if (newId && this._sessions.has(newId)) this.destroySession(newId, { archive: false })
      log.error(`Continue-as-new-thread failed for ${JSON.stringify(String(saved.name))}: ${err?.message || err}`)
      throw err
    }
  }

  /** Keep the failed predecessor intact. A second create is refused until start settles. */
  async startNewThreadFromFailedRestore({ sessionId, failureId, includeTranscript = false }, {
    isAuthorized, settleTimeoutMs = RETRY_RESTORE_SETTLE_TIMEOUT_MS, allowAuto = true,
  } = {}) {
    const fail = (code, message) => ({ ok: false, code, message })
    const notFound = () => fail('FAILED_RESTORE_NOT_FOUND', 'No usable failed-restore entry with that session and failure id')
    const getTarget = () => {
      const parked = this._failedRestores.get(sessionId)
      return parked && failureId && parked.failureId === failureId && parked.saved &&
        typeof parked.saved === 'object' && !Array.isArray(parked.saved) ? parked : null
    }
    assertAuthorized(isAuthorized)
    // A stale target stays NOT_FOUND even while another request holds the lock.
    if (!getTarget()) return notFound()
    if (this._locks.isLocked(sessionId)) return fail('FAILED_RESTORE_NEW_THREAD_BUSY', 'This failed restore is busy. Wait for the current action to finish.')
    const release = await this._locks.acquire(sessionId)
    let started
    try {
      assertAuthorized(isAuthorized)
      const parked = getTarget()
      if (!parked) return notFound()
      if (typeof includeTranscript !== 'boolean') {
        return fail('FAILED_RESTORE_NEW_THREAD_INVALID', 'includeTranscript must be a boolean')
      }
      const { saved } = parked
      if (this._failedRestoreWorktreeBacked(saved)) {
        return fail('FAILED_RESTORE_NEW_THREAD_WORKTREE', 'This session ran in its own worktree, which the failed entry still owns. Retry it, or archive it and start a new session in the main folder.')
      }
      const providerName = saved.provider || this._providerType
      let ProviderClass = null
      try { ProviderClass = getProvider(providerName) } catch { /* refused below */ }
      const refusal = this._archiveCommonRefusal(ProviderClass, providerName, saved.cwd)
      if (refusal) return fail(refusal.code, refusal.message)
      // This separate map never mutates the parked record, including after a settle timeout.
      const prior = this._failedRestoreNewThreads.get(sessionId)
      if (prior && this._sessions.get(prior)?._starting) {
        return fail('FAILED_RESTORE_NEW_THREAD_BUSY', 'A new thread from this failed restore is still starting. Wait for it to finish.')
      }
      this._failedRestoreNewThreads.delete(sessionId)
      try {
        started = this._startSuccessorThread(saved, { includeTranscript, origin: 'failed_restore', allowAuto, settleTimeoutMs })
      } catch (err) {
        return fail(err?.code || 'ARCHIVE_RESTORE_FAILED', err?.message || String(err))
      }
      this._failedRestoreNewThreads.set(sessionId, started.restoredId)
      const entry = this._sessions.get(started.restoredId)
      const clear = () => {
        if (this._failedRestoreNewThreads.get(sessionId) === started.restoredId) this._failedRestoreNewThreads.delete(sessionId)
      }
      if (entry?._startSettled) void entry._startSettled.then(clear)
      else clear()
    } finally {
      // Like archive restore and retry, serialize only creation. The separate
      // busy map covers the provider start, including after a settle timeout.
      release()
    }
    const outcome = await started.settled
    if (!outcome.ok) return fail(outcome.error?.code || 'START_FAILED', outcome.error?.message || String(outcome.error))
    return { ok: true, sessionId: started.restoredId, sourceSessionId: sessionId, ...(started.seed ? { seed: started.seed } : {}) }
  }

  /**
   * #8866: take the pending archived-transcript seed of a session continued as a
   * NEW thread, as the one_turn text context item `prepareInputContext` merges
   * into the first message.
   *
   *   const claim = await sm.claimContinuationSeed(id)
   *   // null                       no seed (nothing owed)
   *   // { busy: true }             another input holds the claim and has not been
   *   //                            settled: the caller must REFUSE this input, or it
   *   //                            could become the first delivered input without
   *   //                            the transcript
   *   // { unpersisted: true }      the claim could not be confirmed durable; the
   *   //                            caller must REFUSE this input (retry-safe)
   *   // { token, item }            claimed; settle with the token
   *   await sm.settleContinuationSeed(id, token, consumed)
   *
   * The claim is persisted (fsync'd) BEFORE the caller dispatches, so a crash
   * mid-dispatch records the seed as in flight and restore drops it rather than
   * re-sending it. A claim older than CONTINUATION_CLAIM_TTL_MS that was never
   * settled counts as CONSUMED (never reclaimable: re-injecting the transcript
   * twice is worse than losing it once), and says so in the log.
   * @param {string} sessionId
   * @returns {null | { busy: true } | { unpersisted: true } | { token: string, item: object }}
   */
  async claimContinuationSeed(sessionId, { onClaim } = {}) {
    const entry = this._sessions.get(sessionId)
    if (this._destroying || !entry || entry._destroying) return { unpersisted: true }
    const held = this._continuationSeeds.get(sessionId)
    if (!held) return null
    const now = Date.now()
    if (held.claimed) {
      if (now - held.claimedAt < CONTINUATION_CLAIM_TTL_MS) return { busy: true }
      log.warn(`Continuation seed for session ${sessionId} was claimed ${now - held.claimedAt}ms ago and never settled; counting it as consumed`)
      this._continuationSeeds.delete(sessionId)
      await this._flushPersistOrWarn(sessionId, null, { durable: true })
      return null
    }
    held.claimed = true
    held.claimedAt = now
    held.token = randomBytes(8).toString('hex')
    const token = held.token
    // Expose the token before saving so teardown can return an unused claim.
    onClaim?.({ token })
    if (!await this._flushPersistConfirmedDurable(sessionId)) {
      // Disk may still say "unclaimed": dispatching now could replay the
      // transcript after a crash. Back out, leave the seed pending, and tell the
      // caller to refuse the input (retry-safe).
      if (this._continuationSeeds.get(sessionId) !== held || held.token !== token) return { unpersisted: true }
      held.claimed = false
      held.token = null
      log.warn(`Continuation seed claim for session ${sessionId} could not be confirmed durable; refusing the input rather than risk a replay`)
      if (!await this._flushPersistConfirmedDurable(sessionId)) this._schedulePersist()
      return { unpersisted: true }
    }
    if (!this.isContinuationSeedClaimCurrent(sessionId, token, entry.session)) {
      await this.settleContinuationSeed(sessionId, token, false)
      return { unpersisted: true }
    }
    return { token, item: continuationSeedItem(held.seed) }
  }

  isContinuationSeedClaimCurrent(sessionId, token, session) {
    const entry = this._sessions.get(sessionId)
    const held = this._continuationSeeds.get(sessionId)
    return !this._destroying && !!entry && !entry._destroying && entry.session === session &&
      !!held?.claimed && held.token === token
  }

  hasContinuationSeed(sessionId) {
    return this._continuationSeeds.has(sessionId)
  }

  /**
   * #9912: is another input's claim on this session's continuation seed still
   * unsettled? Read-only: it neither claims nor consumes the seed. An input that
   * sends nothing to the provider (a typed `/model`) asks this instead of
   * claiming, and is refused while it holds, so nothing changes under an input
   * whose admission is still open.
   * @param {string} sessionId
   * @returns {boolean}
   */
  continuationSeedClaimPending(sessionId) {
    const held = this._continuationSeeds.get(sessionId)
    return !!held?.claimed && Date.now() - held.claimedAt < CONTINUATION_CLAIM_TTL_MS
  }

  /**
   * @param {string} sessionId
   * @param {string} token - the claim's token; a stale or foreign one is ignored
   * @param {boolean} consumed - true once the provider ADMITTED the input (or its
   *   admission is uncertain, which counts as consumed); false returns the seed
   *   to pending after a definite rejection, or a send that settled with no outcome
   *   (nothing was written, #10114)
   */
  async settleContinuationSeed(sessionId, token, consumed) {
    const held = this._continuationSeeds.get(sessionId)
    if (!held || !held.claimed || held.token !== token) return
    if (consumed) {
      this._continuationSeeds.delete(sessionId)
      // Immediately, not on the debounce: a crash right after delivery must not
      // bring the transcript back.
      await this._flushPersistOrWarn(sessionId, null, { durable: true })
    } else {
      held.claimed = false
      held.token = null
      // Immediately: the file says claimed:true, and a crash before the debounce
      // would drop a seed that was never sent. #10103: durable, like the claim it
      // undoes (a queued input returns its claim this way at once).
      if (!await this._flushPersistConfirmedDurable(sessionId)) this._schedulePersist()
    }
  }

  /**
   * One page of an archived session's history (oldest first).
   * @param {string} archiveId
   * @param {{ offset?: number, limit?: number }} [opts]
   * @returns {Promise<object>}
   */
  async getArchivedSessionHistory(archiveId, opts) {
    return this._sessionArchive.getHistoryPage(archiveId, opts)
  }

  /** @returns {'deleted'|'not_found'|'failed'} */
  deleteArchivedSession(archiveId) {
    return this._sessionArchive.delete(archiveId)
  }

  /**
   * Apply a validated retention policy to the running archive and prune now.
   * @returns {object|null} the applied policy, or null when the archive store
   *   does not support a runtime policy update (an injected test store)
   */
  setArchiveRetentionPolicy(policy) {
    return typeof this._sessionArchive.setRetentionPolicy === 'function'
      ? this._sessionArchive.setRetentionPolicy(policy)
      : null
  }

  /** @returns {{ deleted: number, failed: number }} */
  deleteAllArchivedSessions() {
    return this._sessionArchive.deleteAll()
  }

  /**
   * One page of a parked failed restore's PRESERVED history (#8860), oldest
   * first. Read-only: it resumes, rebuilds and creates nothing, so the
   * fail-closed native resume (docs/providers.md "Native restart continuity")
   * is untouched. It exists because a session parked for a missing native
   * locator can never be restored, and the roster publishes only a count.
   *
   * Each entry is shaped by `historyWireEntry` (history-page.js: the persistence
   * boundary's `truncateEntry`, replay's server-only field strip, and a display
   * cap for an oversized entry), and the page stops early once its serialized
   * size would pass HISTORY_PAGE_BYTES, so `entries` can be
   * shorter than `limit`. `limit` is clamped to 1..MAX (default 50) and
   * `offset` to >= 0, whatever the caller sent; a non-numeric value takes the
   * default rather than propagating NaN into `slice`.
   *
   * Takes no lock: `retryFailedRestore` removes the entry before it attempts
   * anything, so a read racing it sees either the whole entry or none.
   *
   * @param {string} sessionId
   * @param {{ offset?: number, limit?: number }} [opts]
   * @returns {{ok: true, total: number, offset: number, entries: object[]} | {ok: false, code: string, message: string}}
   */
  getFailedRestoreHistory(sessionId, { offset, limit } = {}) {
    const parked = this._failedRestores.get(sessionId)
    if (!parked) {
      return {
        ok: false,
        code: 'FAILED_RESTORE_NOT_FOUND',
        message: `No failed-restore entry for session ${sessionId}`,
      }
    }
    // #9802: read a marked copy so a queued follow-up shows as not sent; the parked payload stays as-is for retry.
    return { ok: true, ...pageHistory(withPendingFollowUpsMarked(parked.saved)?.history, { offset, limit }, this._history) }
  }

  /**
   * Retry a parked failed restore (#7625) — the operator-triggered second
   * attempt at a session the boot restore could not bring back.
   *
   * Until #7625 nothing could act on a parked entry. The dominant real case
   * is an environment that was down at boot and is back now (a host reboot,
   * since the `docker run` args carry no `--restart` policy), so the retry is
   * non-destructive by design: nothing is discarded on failure, the entry is
   * simply re-parked with the history and worktree it already had.
   *
   * ORDERING IS LOAD-BEARING, in three places:
   *
   * 1. The entry is removed from `_failedRestores` BEFORE the attempt, and
   *    removing it AT ALL is what the tests actually pin. `serializeState()`
   *    writes one entry per `_sessions` id AND, in a separate unguarded loop,
   *    one per `_failedRestores` entry, so an entry left parked after a
   *    successful retry puts the id on disk TWICE — and the next boot's
   *    `preserveId` path treats a duplicate as malformed and silently mints a
   *    random id instead, giving the operator a phantom second session.
   *
   *    Doing it BEFORE rather than after is defence-in-depth, and the honest
   *    scope is narrower than it looks: mutation-testing this method showed
   *    that moving the delete after the attempt — with or without
   *    `skipPersist` — is NOT observable, because the success path flushes
   *    again after the delete and overwrites any bad intermediate write. What
   *    delete-first buys is that the two maps are never simultaneously live
   *    for this id, so a crash inside that window cannot leave a duplicate on
   *    disk, and the invariant survives `skipPersist` being dropped later.
   *
   * 2. The flush happens only AFTER a successful attempt.
   *    `_attemptRestoreOne` passes `skipPersist: true` for the reason
   *    createSession's own comment gives: flushing inside createSession runs
   *    BEFORE history is re-seeded and would write EMPTY history over the very
   *    data being restored. Flushing here instead is what makes that safe.
   *    The failure path deliberately does NOT flush — delete-then-re-register
   *    leaves `_failedRestores` byte-identical, so there is nothing to write.
   *
   * 3. The whole thing runs under the per-session lock, so two operators (or a
   *    double-tapped button) cannot interleave a delete against an attempt.
   *
   * A SECOND async start() rejection needs no handling HERE for the re-park:
   * `_attemptRestoreOne` passes `isRestore: true`, so `_handleAsyncStartFailure`
   * re-parks it (and emits `session_restore_failed`) exactly as it does on the
   * boot path. What this method adds (#8861) is that it WAITS for that outcome:
   * provider start() is async, and returning at the sync boundary reported
   * success for a session that was about to be re-parked, so the client had
   * already listed it as live. The contract is now:
   *
   *   - `ok: true` — the provider's start() settled successfully, or is STILL
   *     PENDING after `settleTimeoutMs` (default 30s; the session is live and
   *     a later rejection re-parks it through the normal path). Neither means
   *     the session has proven healthy.
   *   - `ok: false` — the sync attempt threw, OR start() rejected within the
   *     window. In the latter case the entry is already re-parked and
   *     `session_restore_failed` already emitted by `_handleAsyncStartFailure`;
   *     this method neither re-registers nor emits again.
   *
   * The per-session lock covers the delete → attempt → flush sequence and is
   * RELEASED before the settle wait: provider IO must not be held under the
   * mutation lock a concurrent rename/destroy of the restored session needs.
   *
   * @param {string} sessionId The parked session's id.
   * @param {{ settleTimeoutMs?: number }} [opts]
   * @returns {Promise<{ok: true, sessionId: string} | {ok: false, sessionId?: string, code: string, message: string}>}
   *   `sessionId` on an `ok: false` reply is set only when a start() rejection
   *   re-parked the session, and names the id it was re-parked under.
   */
  async retryFailedRestore(sessionId, { settleTimeoutMs = RETRY_RESTORE_SETTLE_TIMEOUT_MS, isAuthorized, allowAuto = true } = {}) {
    let release = await this._locks.acquire(sessionId)
    // Idempotent: the lock is released early on the success path (before the
    // settle wait) and by the `finally` on every other path.
    const releaseOnce = () => {
      if (!release) return
      const r = release
      release = null
      r()
    }
    // Set only by the success path, which wants to await the start outside the
    // lock. Declared out here so the `finally` can run before the await.
    let awaitStart = null
    try {
      assertAuthorized(isAuthorized)
      const parked = this._failedRestores.get(sessionId)
      if (!parked) {
        // Distinguishable from a failed attempt: the caller needs to tell "your
        // button is stale, this entry is gone" (a concurrent retry won the race,
        // or _pruneStaleFailedRestores dropped it at its TTL) from "the retry
        // ran and failed again".
        return {
          ok: false,
          code: 'FAILED_RESTORE_NOT_FOUND',
          message: `No failed-restore entry for session ${sessionId}`,
        }
      }
      const { saved } = parked

      // A user-shell session has no resumable state, and re-spawning one would
      // bypass the `userShell.enabled` gate if it was since turned off (#5983).
      //
      // REACHABILITY — corrected by review, because the first version of this
      // comment claimed the state was unreachable and that was too strong. The
      // daemon's own paths cannot park one: serializeState() skips
      // `isUserShell` so one is never persisted, and _handleAsyncStartFailure's
      // re-park branch requires `entry._isRestore`, which a fresh user-shell
      // session never has. But restoreState() reads
      // ~/.chroxy/session-state.json and parks whatever fails, so a
      // hand-edited or corrupted state file carrying a user-shell entry reaches
      // _registerFailedRestore through the ordinary boot path — and this file
      // already treats that file as untrusted input elsewhere (#7082 coerces
      // corrupt counters out of it). So this is a live guard, not dead code.
      //
      // It lives in SessionManager rather than the WS handler so it covers
      // every caller: the strict-primary user-shell gate exists only in
      // handleCreateSession, so a retry driven from anywhere else bypasses it.
      // Resolved from the provider REGISTRY and checked on the class, matching
      // every other user-shell gate in this file (`constructor.isUserShell`).
      // A saved entry carries only a provider NAME, so the name comparison is
      // kept as the fallback for a provider that is not registered in this
      // process — but the class check is what actually decides when it can.
      const SavedProviderClass = getProvider(saved.provider)
      if (SavedProviderClass?.isUserShell === true || saved.provider === USER_SHELL_PROVIDER) {
        return {
          ok: false,
          code: 'RETRY_FORBIDDEN_USER_SHELL',
          message: 'A user-shell session cannot be restored — it has no resumable state and re-spawning one would bypass the userShell.enabled gate.',
        }
      }

      this._failedRestores.delete(sessionId)

      try {
        const restoredId = this._attemptRestoreOne(saved, true, { allowAuto })
        if (saved.sessionBudget) this._costBudget.restoreSessionBalance(restoredId, saved.sessionBudget.cost)
        this._flushPersistOrWarn(restoredId)
        // Grab the settle promise NOW, synchronously, while the entry is still
        // mapped: a start() that rejects re-parks the session and drops it from
        // `_sessions`, after which there would be no handle left to look up.
        awaitStart = { restoredId, settled: this._awaitStartSettled(restoredId, settleTimeoutMs), saved }
      } catch (err) {
        // No orphan check here on purpose. `_attemptRestoreOne` tears down any
        // half-seeded session it created before it rethrows, and it is the only
        // scope that knows which id createSession actually used — `saved.id`
        // can differ from it when preserveId is malformed or collides. A check
        // at this level would be keyed on the wrong id in exactly the case that
        // matters (Copilot, #7630 review).
        //
        // Re-park with the previous snapshot fields. #7627: a failed restore's
        // lastActivityAt is frozen at the value it had when first parked, and
        // re-using `saved` rather than re-serializing is what keeps it frozen —
        // re-stamping it here would push the entry's 30-day TTL out on every
        // retry, so a chronically-failing session could never age out.
        this._registerFailedRestore({ ...saved, id: sessionId }, err)
        this._advanceSessionCounterPast(saved.name)
        log.error(`Retry failed to restore session ${JSON.stringify(String(saved.name))}: ${err?.message || err}`)
        this._emitFailedRestore(sessionId)
        this._flushPersistOrWarn(sessionId)
        return {
          ok: false,
          code: err?.code || 'RESTORE_FAILED',
          message: err?.message || String(err),
        }
      }
    } finally {
      releaseOnce()
    }

    if (!awaitStart) throw new Error('retryFailedRestore: unreachable — every non-awaiting path returns')
    const { restoredId, settled, saved } = awaitStart
    const outcome = await settled
    if (outcome.ok && outcome.pending) {
      log.warn(`Retry restored session ${JSON.stringify(String(saved.name))} but its provider start has not settled after ${settleTimeoutMs}ms; reporting ok (a later rejection re-parks it)`)
      return { ok: true, sessionId: restoredId }
    }
    if (outcome.ok) {
      this._recordSettledRestoreActivity(restoredId)
      log.info(`Retry restored session ${JSON.stringify(String(saved.name))} (${saved.provider || 'default'})`)
      return { ok: true, sessionId: restoredId }
    }
    // `_handleAsyncStartFailure` already re-parked the entry and emitted
    // `session_restore_failed`; doing either again would double-announce.
    const err = outcome.error
    const message = err?.message || String(err)
    log.error(`Retry's provider start failed for session ${JSON.stringify(String(saved.name))}: ${message}`)
    // `restoredId`, not the requested id: createSession falls back to a random
    // id when preserveId is malformed or collides, and the re-park is keyed on
    // the id it actually used, so that is the row the client must find.
    return { ok: false, sessionId: restoredId, code: err?.code || 'START_FAILED', message }
  }

  /**
   * #8861: resolve how a session's provider start() ended, without ever
   * rejecting. Reads the handle `createSession` left on the entry, so it must be
   * CALLED synchronously after the session was created (the entry is dropped
   * from `_sessions` when a rejected restore is re-parked).
   *
   * @param {string} sessionId
   * @param {number} timeoutMs
   * @returns {Promise<{ok: true} | {ok: false, error: any} | {ok: true, pending: true}>}
   *   `{ ok: true }` for a settled start OR a sync start (no handle);
   *   `{ ok: true, pending: true }` when it has not settled within `timeoutMs`.
   * @private
   */
  _awaitStartSettled(sessionId, timeoutMs) {
    const handle = this._sessions.get(sessionId)?._startSettled
    if (!handle) return Promise.resolve({ ok: true })
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: true, pending: true }), timeoutMs)
      timer.unref?.()
    })
    return Promise.race([handle, timeout]).finally(() => clearTimeout(timer))
  }

  /**
   * #8863: a restore the user asked for (Retry of a parked entry, or a native
   * restore from the archive) that came back is activity. `_attemptRestoreOne`
   * re-seeds the frozen `lastActivityAt` the record carried, which for these two
   * callers is usually older than the boot staleness window, so a restart before
   * the user typed would set the session aside again.
   *
   * Call it ONLY after the provider start has settled ok, never right after the
   * sync restore and never for a failed or still-pending start: a start() that
   * rejects re-parks from the live entry's timestamp, so stamping early would
   * thaw the #7627 freeze (a chronically failing entry could never age out).
   *
   * @param {string} sessionId
   * @private
   */
  _recordSettledRestoreActivity(sessionId) {
    if (!this._sessions.has(sessionId)) return
    this.touchActivity(sessionId)
    this._flushPersistOrWarn(sessionId)
  }

  /**
   * #9245: public wrapper over `_awaitStartSettled` for callers outside the
   * manager (the scheduler) that must not send into a session whose provider
   * `start()` is still in flight. Same contract: never rejects; call it
   * synchronously after the session was created or looked up.
   *
   * @param {string} sessionId
   * @param {number|null} timeoutMs Extra wait budget, or null to follow the provider's start deadline.
   * @returns {Promise<{ok: true} | {ok: false, error: any} | {ok: true, pending: true}>}
   */
  awaitSessionStart(sessionId, timeoutMs) {
    if (timeoutMs === null) return this._sessions.get(sessionId)?._startSettled ?? Promise.resolve({ ok: true })
    return this._awaitStartSettled(sessionId, timeoutMs)
  }

  /**
   * Check if all sessions are idle (not busy).
   * Used by drain protocol to wait for in-flight work.
   * @returns {boolean}
   */
  allIdle() {
    for (const [, entry] of this._sessions) {
      if (entry.session.isRunning || entry.session.hasPreparingInput) return false
    }
    return true
  }

  /**
   * Get message history for a session.
   * @returns {Array<{ type, ...data }>}
   */
  getHistory(sessionId) {
    return this._history.getHistory(sessionId)
  }

  /**
   * #9022 -- reply text streamed so far for a still-open stream; see
   * SessionMessageHistory#getPendingResponseStreams.
   */
  getPendingResponseStreams(sessionId) {
    return this._history.getPendingResponseStreams(sessionId)
  }

  /**
   * Get the count of messages in the ring buffer for a session.
   * @param {string} sessionId
   * @returns {number}
   */
  getHistoryCount(sessionId) {
    return this._history.getHistoryCount(sessionId)
  }

  /**
   * @param {string} sessionId
   * @returns {boolean}
   */
  isHistoryTruncated(sessionId) {
    return this._history.isHistoryTruncated(sessionId)
  }

  /**
   * #5555.3 — seq of the oldest history entry still retained in the ring
   * buffer (null when empty). The cursor-replay path compares a client's
   * `lastSeq` against this to detect a trim gap.
   * @param {string} sessionId
   * @returns {number|null}
   */
  getOldestHistorySeq(sessionId) {
    return this._history.getOldestSeq(sessionId)
  }

  /**
   * #5555.3 — seq of the newest history entry (0 when empty). When a client's
   * `lastSeq >= this`, there is nothing newer to replay.
   * @param {string} sessionId
   * @returns {number}
   */
  getLatestHistorySeq(sessionId) {
    return this._history.getLatestSeq(sessionId)
  }

  /**
   * #8415 -- tool inputs a client at `cursor` holds a card for without the input.
   * @param {string} sessionId
   * @param {number} cursor
   * @returns {Array<{messageId: string, toolUseId?: string, input: object}>}
   */
  getToolInputBackfills(sessionId, cursor) {
    return this._history.getToolInputBackfills(sessionId, cursor)
  }

  /**
   * Get the conversation ID (SDK session ID) for a session.
   * @returns {string|null}
   */
  getConversationId(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry) return null
    return entry.session.resumeSessionId || null
  }

  /**
   * Get full conversation history asynchronously by reading the JSONL file.
   * Avoids blocking the event loop for large files (use in WS handlers).
   * Falls back to the ring buffer if JSONL is unavailable.
   *
   * #7484 — returns a DESCRIPTOR, not a bare array, because the two sources are
   * not interchangeable and the caller has no other way to tell them apart:
   *
   *  - `source: 'jsonl'` is the common case for a live claude-family session (a
   *    `resumeSessionId` plus a readable transcript). Its entries are
   *    user_input/response/tool_use only — no `result`, no `_seq` — so a replay
   *    of them carries neither a turn boundary nor a cursor.
   *  - `source: 'ring'` is the fallback, and the only slice whose truncation
   *    `isHistoryTruncated()` describes.
   *  - `truncated` always describes THIS slice: the ring buffer's overflow flag
   *    for `'ring'`, the transcript reader's own MAX_MESSAGES/byte caps for
   *    `'jsonl'`. Reporting the ring's flag next to a JSONL slice is a statement
   *    about a collection the caller never received.
   *
   * #8348 — the daemon's saved `permission_outcome` records are folded into a
   * `'jsonl'` slice (they exist only in the ring buffer and the state file, never
   * in the provider's transcript), without their ring `_seq`, so the slice still
   * advertises no cursor.
   *
   * @returns {Promise<{ entries: Array<{ type, content, tool?, timestamp, messageId? }>, source: 'jsonl'|'ring', truncated: boolean }>}
   */
  async getFullHistoryAsync(sessionId, readOpts = {}) {
    const entry = this._sessions.get(sessionId)
    // No session (or one being torn down) read NEITHER source. Labelled 'ring'
    // because that is the slice a caller would have got — an empty one — and
    // the label must never imply a transcript was consulted.
    if (!entry || entry._destroying) return { entries: [], source: 'ring', truncated: false }

    const conversationId = entry.session.resumeSessionId
    if (conversationId && entry.session.constructor.nativeResumeDriver !== NATIVE_RESUME_DRIVER) {
      try {
        // Resolved inside the provider store with real-path containment and the
        // file's identity, like every other transcript read; the reader then
        // admits it through the shared limiter and checks the opened descriptor.
        const { messages, truncated } = await readClaudeTranscriptSlice({ conversationId, cwd: entry.cwd, readOpts })
        if (messages.length > 0) {
          return {
            entries: withRetainedPermissionOutcomes(messages, this.getHistory(sessionId), truncated),
            source: 'jsonl',
            truncated,
          }
        }
      } catch (err) {
        // Too many reads in flight: tell the caller, do not substitute the ring buffer.
        if (err?.name === 'ReadLimitError') throw err
        log.error(`Failed to read JSONL history for session ${sessionId}: ${err?.message || err}`)
      }
    }

    // Fallback to ring buffer
    return {
      entries: this.getHistory(sessionId),
      source: 'ring',
      truncated: this.isHistoryTruncated(sessionId),
    }
  }

  /**
   * #9541: the earlier turns of a Claude conversation about to be taken over, read
   * from its transcript on disk BEFORE the session that resumes it exists. Never
   * throws for a read that cannot be served: the takeover proceeds without the
   * turns, and `unavailable` names a short category (never a path or raw error
   * text) the leading note reports.
   *
   * @param {object} p
   * @param {string} p.conversationId
   * @param {string|null} [p.cwd]
   * @param {Array<{provider: string, projectsDir: string}>} [p.sources]
   * @param {{ clientKey?: string, restricted?: boolean, signal?: AbortSignal }} [p.readOpts]
   * @param {Function} [p.read] - test seam: the transcript reader
   * @returns {Promise<{ entries: Array<object>, truncated: boolean, unavailable: null|'busy'|'not_found'|'unreadable' }>}
   */
  async readEarlierTurns({ conversationId, cwd, sources, readOpts = {}, read = readClaudeTranscriptSlice }) {
    try {
      const { messages, truncated } = await read({ conversationId, cwd, sources, readOpts })
      return { entries: messages, truncated: truncated === true, unavailable: null }
    } catch (err) {
      const unavailable = err?.name === 'ReadLimitError'
        ? 'busy'
        : (err?.transcriptCode === 'source_unavailable' ? 'not_found' : 'unreadable')
      log.warn(`Earlier turns of conversation ${conversationId} not loaded: ${unavailable}`)
      return { entries: [], truncated: false, unavailable }
    }
  }

  /**
   * #9541: put a taken-over conversation's earlier turns into the NEW session's
   * history, as history and nothing else.
   *
   * The ring then holds, in order: a leading system note, the earlier turns (the
   * newest that fit, when the transcript or the ring is too small for all of
   * them), and a trailing system note. Every replay shows them: the one that
   * follows the takeover, a reconnect, a session switch, another client
   * subscribing, and a daemon restart (the ring is persisted).
   *
   * Recorded straight into the history, NOT through the live path: no
   * `session_event` (so no notification, no busy/idle, no permission or question
   * state), no activity touch, no declared-status candidate, and nothing goes to
   * the provider (the agent has these turns natively through `--resume`).
   *
   * Source-agnostic: `entries` are transcript-reader entries
   * (`{ type: 'user_input'|'response'|'tool_use', content, tool?, timestamp }`),
   * so another provider's reader can call this unchanged.
   *
   * @param {string} sessionId
   * @param {object} p
   * @param {Array<object>} [p.entries] - oldest first
   * @param {boolean} [p.truncated] - the source left older turns out already
   * @param {null|'busy'|'not_found'|'unreadable'} [p.unavailable] - the read failed; why, as a category
   * @returns {{ seeded: number, omitted: number } | null} null when the session is gone
   */
  seedEarlierHistory(sessionId, { entries = [], truncated = false, unavailable = null } = {}) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return null
    const max = this._history.maxHistory
    // Room for the new session's own turns: the seed never takes more than what
    // is left after two notes and this reserve (half the ring on a small one).
    const room = Math.min(EARLIER_TURNS_NEW_TURN_ROOM, Math.floor(max / 2))
    const budget = Math.max(0, max - 2 - room)
    const usable = (Array.isArray(entries) ? entries : []).filter((e) => e
      && (e.type === 'user_input' || e.type === 'response' || e.type === 'tool_use')
      && typeof e.content === 'string')
    // A tool call is two ring entries (its start and its result), a turn one: take the newest that fit.
    const cost = (e) => (e.type === 'tool_use' ? 2 : 1)
    const kept = []
    let used = 0
    for (let i = usable.length - 1; i >= 0; i--) {
      const c = cost(usable[i])
      if (used + c > budget) break
      used += c
      kept.unshift(usable[i])
    }
    const omitted = usable.length - kept.length
    const left = truncated || omitted > 0
    const now = Date.now()
    const firstTs = Number.isFinite(kept[0]?.timestamp) ? kept[0].timestamp : now
    let lead
    if (unavailable) {
      const why = unavailable === 'busy'
        ? 'too many transcript reads were in progress'
        : (unavailable === 'not_found' ? 'its transcript file was not found' : 'its transcript could not be read')
      lead = `Earlier turns of this conversation could not be loaded here (${why}). The agent still has the whole conversation.`
    } else if (kept.length === 0) {
      lead = 'This conversation had no earlier turns to show here. Taken over in Chroxy.'
    } else {
      lead = 'Earlier in this conversation (before it was taken over here)' +
        (left ? '. The oldest turns were left out.' : '.')
    }
    const record = (data) => this._history.recordHistory(sessionId, 'message', data)
    record({ type: 'system', subtype: EARLIER_HISTORY_SUBTYPE, content: lead, timestamp: Math.min(now, firstTs) - 1 })
    const usedIds = new Set()
    kept.forEach((e, i) => {
      const timestamp = Number.isFinite(e.timestamp) ? e.timestamp : now
      if (e.type !== 'tool_use') {
        record({ type: e.type, content: clipEarlierText(e.content), timestamp })
        return
      }
      // The shape a live call is recorded in (a start, then its result), so a client
      // reads a finished call and not one still running. The input goes through the
      // sanitizer the live path uses; the result is a constant, never transcript text.
      // Tool events are stamped when they are recorded, so earlier calls carry the takeover time.
      let input = null
      try { input = sanitizeToolInput(JSON.parse(e.content)) } catch { /* no input to show */ }
      let toolUseId = typeof e.messageId === 'string' && e.messageId ? e.messageId : `earlier-tool-${i}`
      if (usedIds.has(toolUseId)) toolUseId = `${toolUseId}-earlier-${i}`
      usedIds.add(toolUseId)
      this._history.recordHistory(sessionId, 'tool_start', {
        messageId: toolUseId,
        toolUseId,
        tool: typeof e.tool === 'string' && e.tool ? e.tool : 'tool',
        input,
      })
      this._history.recordHistory(sessionId, 'tool_result', {
        toolUseId,
        result: EARLIER_TOOL_RESULT_TEXT,
        truncated: false,
      })
    })
    record({ type: 'system', subtype: EARLIER_HISTORY_SUBTYPE, content: 'Taken over in Chroxy. New turns follow.', timestamp: Math.max(Date.now(), now) })
    if (left) this._history.markTruncated(sessionId)
    this._flushPersistOrWarn(sessionId)
    return { seeded: kept.length, omitted }
  }

  /**
   * Is this session LIVE right now — mid-turn, OR still waiting on background
   * work? (#7484; the name's "busy" is corrected to liveness here by #7507.)
   *
   * The full-history replay needs this to decide whether a synthesized
   * `agent_idle` would be TRUE. `agent_idle` sets `isIdle`, clears
   * `streamingMessageId` (hiding the stop button) and clears `activeTools` —
   * all correct after a finished turn, all wrong while the session is live.
   *
   * This is `entry.session.isRunning`, and that is deliberately WIDER than
   * "mid-turn": BaseSession defines it as
   * `_isBusy || _backgroundShellTracker.size > 0`, so a session whose turn has
   * ENDED but which still holds an un-polled `Bash(run_in_background: true)`
   * shell reads busy here (#4307 — `_clearMessageState` preserves that map by
   * design, and the 60s advisory sweep must not flip liveness, #5247).
   *
   * Do NOT narrow it to `_isBusy`. `listSessions()` publishes this very same
   * `isRunning` as each entry's `isBusy`, and the dashboard re-derives `isIdle`
   * from that on every `session_list` / `session_activity` broadcast (#4639).
   * Two readings of one authority that disagree means whichever side this method
   * feeds gets reverted by the next broadcast. Pinned in
   * tests/session-manager-full-history-source.test.js against a REAL BaseSession,
   * because a stub with an own `isRunning` property cannot tell the two apart.
   *
   * `_destroying` entries are skipped, matching `getSession()` and
   * `listSessions()` (#7507 N1). Unreachable from the current call site, which
   * gates on `resolveSession` → `getSession()`, but a session being torn down is
   * not one any future caller should be answered about.
   *
   * @param {string} sessionId
   * @returns {boolean}
   */
  isSessionBusy(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return false
    return !!(entry.session && entry.session.isRunning)
  }

  /**
   * Record a user input message in the session's history ring buffer.
   * Public API for ws-server to record user messages so they survive reconnect replay.
   *
   * On the first non-empty input, auto-labels sessions with default names
   * ("Session N" or "New Session") to a truncation of the input text.
   *
   * @param {string} sessionId
   * @param {string} text
   * @param {string} [messageId] - Stable ID propagated to replay and the
   *   live-echo broadcast so clients can dedup their optimistic copy against
   *   rehydrated history on reconnect (issue #2902).
   * @param {object} [options]
   * @param {boolean} [options.autoLabel=true] - false records the input without
   *   naming the session after it (and so without a semantic-title call on it).
   *   #9912: a typed `/model <id>` the daemon applied is a setting, not a prompt;
   *   as a session's first message it must not become the session's name, nor
   *   spend the once-per-session label the real first prompt is owed.
   */
  recordUserInput(sessionId, text, messageId, { autoLabel = true, attempt } = {}) {
    const entry = autoLabel ? this._sessions.get(sessionId) : undefined
    this._history.recordUserInput(sessionId, text, entry || undefined, messageId, undefined, attempt)
  }

  /**
   * #10088: a send recorded as a user message when it was acknowledged `queued` was later
   * turned away before it ran. Mark it not sent so a replay, or another device, does not show
   * the rejected attempt as sent (and a resend as a duplicate).
   * @param {string} sessionId
   * @param {string} messageId - the send's `clientMessageId`
   * @param {string} reason - one of NOT_SENT_REASONS
   * @returns {boolean} true when an entry was newly marked
   */
  markUserInputNotSent(sessionId, messageId, reason, attempt) {
    const marked = this._history.markUserInputNotSent(sessionId, messageId, reason, attempt)
    if (marked) this._schedulePersist()
    return marked
  }

  /**
   * #8362: the server accepted an answer to a `user_question`. Records it on the
   * history entry (so the restore-time sweep does not call it interrupted) and
   * schedules a persist, since a restart can follow immediately and the question
   * entry was written to the state file before it was answered.
   *
   * @param {string} sessionId
   * @param {string} [toolUseId] - the question's id; omitted by clients that send none
   */
  recordQuestionAnswered(sessionId, toolUseId) {
    if (this._history.markQuestionAnswered(sessionId, toolUseId)) {
      this._schedulePersist()
    }
  }

  /**
   * #8301: a person expressed intent to work with this session — they typed a chat
   * input or submitted a line in its terminal pane. Clears the "user stopped"
   * state (see `recordUserInterrupt`) and does nothing else: no history, no
   * activity touch, no label.
   *
   * Called at RECEIPT of the input, synchronously, by the input handlers — NOT
   * from `recordUserInput`, which runs at admission. For correlated input that is
   * later than the person's act: a provider that admits after awaiting its
   * transport would let an input sent BEFORE a Stop clear that Stop when it was
   * finally admitted. `recordDaemonUserInput` and the daemon's PTY wake never come
   * through here, so a wake can never re-enable wakes.
   *
   * @param {string} sessionId
   */
  recordUserIntent(sessionId) {
    // #8571: a person using a session ends any unadopted scheduled-task restore
    // hint on it. Only the CLIENT input handlers call this (the scheduler's turn
    // driver goes through `session.sendMessage` directly, never here).
    // #9242: and ends an ADOPTED task's ownership too. The scheduler drives its
    // session by `session.sendMessage` and never reaches here, so this is a person
    // by construction. Their session is no longer the task's: the next fire gets a
    // fresh one, and deleting the task leaves it alone.
    this.releaseScheduledTaskLink(sessionId)
    this._userStopped.delete(sessionId)
    // #8326: a person typing is also what ends a run of consecutive daemon wakes.
    this._daemonWakeCount.delete(sessionId)
  }

  /**
   * #8301: the user pressed Stop on this session. Until they next type into it,
   * daemon-authored turns (the CI wake) are refused: a Stop is the user saying
   * "stop", and a wake that lands right after it would start the very work they
   * just halted. Called from the interrupt handler; not from scheduler/orchestration
   * interrupts, which are not the user's word.
   *
   * @param {string} sessionId
   */
  recordUserInterrupt(sessionId) {
    if (this._sessions.has(sessionId)) this._userStopped.add(sessionId)
  }

  /**
   * #8281: why a handoff must not start from this session right now. The
   * session's own blockers (`BaseSession.getHandoffBlockers`) plus the reasons
   * only the manager can see. Not consumed anywhere yet; `isRunning`,
   * `listSessions().isBusy` and the idle timeout are untouched.
   *
   * Manager-level codes:
   *   - `not_found`          no such session (the only entry returned)
   *   - `destroying`         the entry is being torn down
   *   - `automation_owned`   the session is bound to a scheduled task or owned
   *                          by an orchestration run, read from the in-memory
   *                          `entry.metadata` those engines already stamp at
   *                          createSession (`scheduledTaskId` /
   *                          `orchestrationRunId`). Metadata is not persisted, so
   *                          it is absent for a session restored after a restart,
   *                          exactly as the engines' own session maps are. The
   *                          persisted `scheduledTaskId` is only a restore hint
   *                          (#8571): it adds this blocker once the scheduler has
   *                          adopted the session (`adoptScheduledTask`), not before.
   *   - `evaluator_pending`  the caller says the prompt evaluator holds a draft
   *
   * One input lives outside the SessionManager and must be passed in by the
   * caller, which today is the WS layer: `evaluatorPending`, because the
   * evaluator's draft state is on the WS handler context, not on the session.
   * Hook-routed permission prompts need no input: ws-permissions registers each
   * one on its owning session (`notifyPermissionPending`), and the session's
   * `getPendingPermissionIds()` reports it.
   *
   * @param {string} sessionId
   * @param {{ evaluatorPending?: boolean }} [options]
   * @returns {{ code: string, detail?: object }[]}
   */
  getHandoffBlockers(sessionId, { evaluatorPending = false } = {}) {
    const entry = this._sessions.get(sessionId)
    if (!entry) return [{ code: 'not_found' }]
    const blockers = []
    const sessionBlockers = typeof entry.session?.getHandoffBlockers === 'function'
      ? entry.session.getHandoffBlockers()
      : []
    for (const blocker of sessionBlockers) blockers.push(blocker)
    if (entry._destroying && !blockers.some((b) => b.code === 'destroying')) {
      blockers.push({ code: 'destroying' })
    }
    const scheduledTaskId = entry.metadata?.scheduledTaskId
    const orchestrationRunId = entry.metadata?.orchestrationRunId
    if (scheduledTaskId || orchestrationRunId) {
      blockers.push({
        code: 'automation_owned',
        detail: {
          ...(scheduledTaskId ? { scheduledTaskId } : {}),
          ...(orchestrationRunId ? { orchestrationRunId } : {}),
        },
      })
    }
    if (evaluatorPending) blockers.push({ code: 'evaluator_pending' })
    return blockers
  }

  /**
   * #8301: THE refusal seam for a daemon-authored turn — one answer, asked both
   * before dispatch and again when a queued wake is about to flush. Returns why
   * the session must not be handed one right now, or `null` when it may.
   *
   *   - `'no-session'`    the session is gone or being torn down
   *   - `'budget-paused'` the cost budget pause (typed input is refused for this)
   *   - `'user-stopped'`  the user pressed Stop and has not typed since
   *   - `'wake-cap'`      (#8326) `options.maxConsecutiveWakes` daemon turns have
   *                       already been dispatched with no user-typed input between
   *                       (`recordUserIntent` resets; `recordDaemonUserInput`
   *                       counts). Opt-in per call: absent = no cap. The count is
   *                       in-memory and per daemon run — a restart starts at 0,
   *                       which is acceptable because the loop it bounds needs a
   *                       live agent pushing in this process.
   *   - `'orchestrated'`  (#8327) a TurnDriver (scheduler, build-manager /
   *                       orchestration run) occupies the session: a wake turn
   *                       would interleave with the driven turn and its `result`
   *                       could settle the driver's waiter with the wake's text.
   *                       Checked after the user-facing reasons (they need a
   *                       person to act; this one clears by itself when the
   *                       driver releases) and after the cap, before the provider.
   *   - otherwise the provider's own reason (`session.daemonTurnRefusal()`): a
   *     state in which its `sendMessage` would respawn, error, or discard the
   *     user's queued follow-ups
   *
   * A provider hook that throws refuses (fail safe): not being able to tell is
   * not a reason to wake.
   *
   * Order is part of the contract: no-session, budget-paused, user-stopped,
   * wake-cap, orchestrated, provider.
   *
   * @param {string} sessionId
   * @param {{ maxConsecutiveWakes?: number }} [options]
   * @returns {string|null}
   */
  daemonTurnRefusal(sessionId, { maxConsecutiveWakes } = {}) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return 'no-session'
    if (this._costBudget.isPaused(sessionId)) return 'budget-paused'
    if (this._userStopped.has(sessionId)) return 'user-stopped'
    if (Number.isFinite(maxConsecutiveWakes) && (this._daemonWakeCount.get(sessionId) ?? 0) >= maxConsecutiveWakes) {
      return 'wake-cap'
    }
    if (this.isTurnDriven(sessionId)) return 'orchestrated'
    try {
      const reason = entry.session?.daemonTurnRefusal?.()
      return typeof reason === 'string' && reason.length > 0 ? reason : null
    } catch (err) {
      log.warn(`daemonTurnRefusal threw for session ${sessionId}; refusing: ${err?.message || err}`)
      return 'refusal-check-failed'
    }
  }

  /**
   * #8327: a TurnDriver took (or queued for) the session. `owner` is the driver
   * instance; several may hold one session at once, and it counts as driven until
   * every owner has released. Idempotent per owner. No-op for an unknown session.
   *
   * @param {string} sessionId
   * @param {object} owner
   */
  markTurnDriven(sessionId, owner) {
    if (!this._sessions.has(sessionId) || !owner) return
    let owners = this._turnDriven.get(sessionId)
    if (!owners) { owners = new Set(); this._turnDriven.set(sessionId, owners) }
    owners.add(owner)
  }

  /** #8327: the owner let go of the session (turn ended, errored, timed out, or driver disposed). */
  releaseTurnDriven(sessionId, owner) {
    const owners = this._turnDriven.get(sessionId)
    if (!owners) return
    owners.delete(owner)
    if (owners.size === 0) {
      this._turnDriven.delete(sessionId)
      this._announceReleased(sessionId)
    }
  }

  /**
   * #9301: tell the daemon-wake paths a session is free again, so a wake refused
   * as `orchestrated` can be delivered once. Fires only when the LAST owner has
   * released (the caller checks), and one tick LATER, re-checking occupancy: the
   * scheduler / orchestration may hand the session to its next turn synchronously
   * after a release, and a wake delivered into THAT turn is the interleaving the
   * refusal exists to prevent. If it is driven again by then nothing is emitted —
   * the next release announces it. Not emitted for a session destroyed meanwhile.
   * Emits `turn_driven_released { sessionId }`.
   */
  _announceReleased(sessionId) {
    if (this._releaseAnnouncing.has(sessionId)) return
    this._releaseAnnouncing.add(sessionId)
    setImmediate(() => {
      this._releaseAnnouncing.delete(sessionId)
      if (!this._sessions.has(sessionId) || this.isTurnDriven(sessionId)) return
      try {
        this.emit('turn_driven_released', { sessionId })
      } catch (err) {
        log.warn(`turn_driven_released listener threw for session ${sessionId}: ${err?.message || err}`)
      }
    })
  }

  /** #8327: is any TurnDriver occupying this session right now? */
  isTurnDriven(sessionId) {
    return (this._turnDriven.get(sessionId)?.size ?? 0) > 0
  }

  /**
   * #8326: a daemon turn was DISPATCHED to the model — counts toward the wake
   * cap (see `daemonTurnRefusal`). Separate from `recordDaemonUserInput`
   * (history/broadcast) because the claude-tui PTY route dispatches without ever
   * being recorded. The watcher calls this exactly once per dispatched wake.
   *
   * @param {string} sessionId
   */
  noteDaemonWake(sessionId) {
    if (!this._sessions.has(sessionId)) return
    this._daemonWakeCount.set(sessionId, (this._daemonWakeCount.get(sessionId) ?? 0) + 1)
  }

  /**
   * #8301: make a DAEMON-authored turn visible the way a typed one is. The CI
   * wake travels the provider's `sendMessage` seam as an ordinary user turn, but
   * `input-handlers.js` is the only thing that records a user turn to history
   * and echoes it to clients — and it only runs for a websocket `input`. So this
   * is the non-ws equivalent of its `commitForwardedEffects`: the history entry
   * (a reconnecting client replays it), `touchActivity`, and a `user_input`
   * session event that `ws-forwarding.js` broadcasts to the session's viewers.
   *
   * Deliberately NOT `recordUserInput`'s auto-label path: the first input of a
   * session names it, and a daemon line ("CI finished on PR #N…") must never be
   * what a session is called. No `clientId` goes out — there is no sender, so
   * every viewer renders it (a client skips only the `user_input` it sent).
   *
   * Call it only once the provider has DISPATCHED the line (a wake that queued
   * behind a running turn is recorded when it flushes, never at enqueue).
   * Nothing is recorded for a session that no longer exists.
   *
   * @param {string} sessionId
   * @param {string} text - the exact line the provider was given.
   * @param {string} messageId - stable id (matches the provider's queue mirror).
   * @returns {boolean} true when recorded and broadcast.
   */
  recordDaemonUserInput(sessionId, text, messageId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return false
    // `source: 'daemon'` rides on the history entry and the broadcast so a client
    // can tell this from something a person typed.
    this._history.recordUserInput(sessionId, text, undefined, messageId, 'daemon')
    this.touchActivity(sessionId)
    this.emit('session_event', {
      sessionId,
      event: 'user_input',
      data: { text, messageId, timestamp: Date.now(), source: 'daemon' },
    })
    return true
  }

  /**
   * #9808: deliver the one follow-up a session asked for after its turn's end
   * stopped background work. It travels the CI wake's seam: `wakeSession` with
   * `turnInput` (dispatches when idle, queues when busy, scrubs and caps the
   * text), the same refusals (`daemonTurnRefusal`: no session, budget pause,
   * user Stop, orchestrated, provider state) asked now and again at flush, and
   * recorded as `source: 'daemon'` only once it has been DISPATCHED. It is not
   * counted against the CI wake cap: the session offers at most one in a row
   * itself, and a person's input returns the allowance.
   */
  _sendBackgroundStopFollowup(sessionId, session, { text, messageId, stillWanted, release }) {
    const admit = () => stillWanted() === true && this.daemonTurnRefusal(sessionId) === null
    if (!admit()) return 'refused'
    return wakeSession(session, text, {
      turnInput: true,
      clientMessageId: messageId,
      seedSource: { sessionManager: this, sessionId }, // #10116
      // Refused when a queued follow-up is about to flush: it will never be a turn.
      admitAtFlush: () => {
        const ok = admit()
        if (!ok) release?.()
        return ok
      },
      onAdmission: ({ outcome, line }) => {
        if (outcome === 'injected') this.recordDaemonUserInput(sessionId, line, messageId)
        else if (outcome === 'rejected') release?.()
      },
    })
  }

  /** Update durable declared intent without changing provider activity. */
  setDeclaredStatus(sessionId, input, source = 'api') {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return null
    const parsed = DeclaredStatusInputSchema.safeParse(input)
    if (!parsed.success || !['marker', 'api', 'hook'].includes(source)) return null
    const declaration = parsed.data
    const decision = declaration.decision ?? entry.declaredStatus?.decision
    const status = { ...declaration, source, updatedAt: Date.now() }
    delete status.decision
    if (decision && !isExplicitNoDecision(decision)) status.decision = decision
    // Repeat complete messages/replays do not produce duplicate declarations.
    const previous = entry.declaredStatus
    if (previous && ['state', 'summary', 'next', 'blockedOn', 'etaMinutes', 'decision', 'source'].every((field) => previous[field] === status[field])) return { ...previous }
    entry.declaredStatus = status
    entry.session.setDeclaredStatusActivity?.(status)
    this._schedulePersist()
    this.emit('session_event', {
      sessionId,
      event: 'session_status',
      data: { declaredStatus: { ...status } },
      previousDeclaredStatus: previous,
      // An explicit API or hook declaration is live even while a restored
      // provider is warming up. Provider output can replay during that time.
      liveDeclaration: source !== 'marker' || !entry._bootRestoring,
    })
    return { ...status }
  }

  /** Record provider output and accept intent only after normal completion. */
  _recordHistory(sessionId, event, data) {
    const { persistNeeded, truncated, completedAssistant, assistantCompleted } = this._history.recordHistory(sessionId, event, data)
    const entry = this._sessions.get(sessionId)
    if (entry && assistantCompleted && sessionHasCanonicalResponses(entry.session) !== true) {
      // The latest completed assistant response supersedes an intermediate
      // response even when it carries no usable declaration. Never retain text:
      // only a bounded parsed candidate waits for the turn's normal result.
      entry._pendingDeclaredStatus = typeof completedAssistant === 'string' ? extractDeclaredStatus(completedAssistant) : null
    }
    if (event === 'result' && entry && ownsDeclarationEvent(entry, data)) {
      const pending = entry._pendingDeclaredStatus
      delete entry._pendingDeclaredStatus
      const eligible = sessionHasCanonicalResponses(entry.session) ? data?.declarationEligible === true : data?.declarationEligible !== false
      if (pending && eligible && data?.interrupted !== true && (!data?.turnOutcome || data.turnOutcome === 'completed')) {
        this.setDeclaredStatus(sessionId, pending, 'marker')
      }
    } else if (event === 'error' && data?.recoverable !== true && entry && ownsDeclarationEvent(entry, data)) {
      delete entry._pendingDeclaredStatus
    }
    if (persistNeeded) {
      this._schedulePersist()
    }
    if (truncated) {
      // #6431 — an over-size stream delta was dropped from history. The client
      // still received it (forwarded independently via the stream_delta proxy),
      // so its local copy now diverges from the persisted message. Surface a
      // client-visible error so the truncation is observable instead of a silent
      // desync. Emitted once per stream (the history layer dedupes).
      // The event-normalizer's generic `error` builder forwards only `message`
      // + `code` to clients, so the payload is kept to exactly what reaches them
      // — no dead `messageId` / `recoverable` fields that would imply a
      // correlation the wire never delivers (#6431 review).
      this.emit('session_event', {
        sessionId,
        event: 'error',
        data: {
          code: 'stream_truncated',
          message: 'A response exceeded the server buffer limit and was truncated server-side; the saved message may be incomplete.',
        },
      })
    }
  }

  /**
   * #8348: remember an open permission prompt so its outcome can be recorded.
   *
   * Two feeders, one per pipeline: the session's own `permission_request` event
   * (the in-process providers, via `_wireSessionEvents`) and ws-permissions.js
   * (the hook-routed providers, whose prompts never pass through a session
   * event). Only what the clients were already shown is kept: the tool, the
   * description they received (clipped by the history layer on recording) and, since
   * #8503, the sanitized `input` the `permission_request` carried.
   *
   * @param {string} sessionId
   * @param {{ requestId?: string, tool?: string, description?: string, input?: object }} request
   */
  notePermissionRequest(sessionId, request) {
    const requestId = request?.requestId
    if (typeof sessionId !== 'string' || !sessionId) return
    if (typeof requestId !== 'string' || !requestId) return
    // Re-noting an id moves it to the Map's tail, so the cap evicts the stalest.
    this._permissionRequests.delete(requestId)
    this._permissionRequests.set(requestId, {
      sessionId,
      tool: typeof request.tool === 'string' ? request.tool : '',
      description: describePermissionForOutcome(request.tool, request.description, request.input, request.recordDescription),
      // #8503: the input the clients were shown, held by reference (it is the
      // sanitized copy the broadcast carries, never the raw one) so the outcome
      // can journal it. The history layer bounds and re-checks it on recording.
      input: request.input,
      // #8357: the provider's tool-use id, so a replayed AskUserQuestion record
      // still pairs with its question. Absent for every other prompt.
      ...(typeof request.toolUseId === 'string' && request.toolUseId ? { toolUseId: request.toolUseId } : {}),
    })
    while (this._permissionRequests.size > MAX_TRACKED_PERMISSION_REQUESTS) {
      const oldest = this._permissionRequests.keys().next().value
      if (oldest === undefined) break
      this._permissionRequests.delete(oldest)
    }
    this.emit('session_permission_raised', { sessionId, requestId, toolUseId: request.toolUseId })
  }

  /**
   * #8348: record how a permission prompt ended, in the session's history, so a
   * full-rebuild replay (session switch, reload) can show it. The live
   * `permission_*` frames are transient and are not replayed.
   *
   * ONE outcome per requestId: the registry entry is consumed here, so a second
   * ending for the same prompt (the hook path can report both a user answer and
   * the turn's death) finds nothing and records nothing. A prompt this manager
   * never saw raised records nothing either -- there is no tool or description
   * to show, and the clients were never shown the prompt.
   *
   * Never throws: it is called from inside a session's event emission and from
   * the permission response paths, and a failure to journal an outcome must not
   * take either down.
   *
   * @param {string} requestId
   * @param {'allowed'|'denied'|'expired'|'stopped'} outcome
   * @param {string} [decision] #8503: the decision token the prompt was answered with
   *   (`allow` / `allowSession` / `allowAlways`); kept only on an `allowed` outcome
   * @returns {boolean} true when an entry was recorded
   */
  recordPermissionOutcome(requestId, outcome, decision) {
    try {
      if (typeof requestId !== 'string' || !requestId) return false
      const pending = this._permissionRequests.get(requestId)
      if (!pending) return false
      this._permissionRequests.delete(requestId)
      const entry = this._sessions.get(pending.sessionId)
      if (!entry || entry._destroying) return false
      this._recordHistory(pending.sessionId, 'permission_outcome', {
        requestId,
        tool: pending.tool,
        description: pending.description,
        outcome,
        input: pending.input,
        decision,
        toolUseId: pending.toolUseId,
      })
      return true
    } catch (err) {
      log.warn(`Failed to record permission outcome for ${requestId}: ${err?.message || err}`)
      return false
    }
  }

  /**
   * Push an entry to the history array, trimming to max size.
   * Backward-compatible delegate to SessionMessageHistory._pushHistory.
   * @param {Array} history - The session history array to push to
   * @param {object} entry - The history entry to add
   * @param {string} sessionId - The session ID (used for truncation tracking)
   */
  _pushHistory(history, entry, sessionId) {
    this._history._pushHistory(history, entry, sessionId)
  }

  /**
   * Schedule a debounced persist (trailing debounce with a max-wait, #8954).
   * No-op once `destroyAll()` has run — see `serializeState()` (#3697).
   */
  _schedulePersist() {
    if (this._destroying) return
    this._persistence.schedulePersist(() => this.serializeStateAsync())
  }

  /**
   * #9802: write the state now (async, coalesced with any write in flight) because a
   * follow-up entered or left an outgoing queue. No-op once `destroyAll()` has run.
   * If the process dies before this write lands, the file still holds the previous
   * queue: a follow-up queued in that window is lost silently (as before #9802), and one
   * dispatched in it is reported as not sent after the restart although it ran.
   */
  _persistQueueChange() {
    if (this._destroying) return
    this._persistence.persistNow(() => this.serializeStateAsync())
  }

  /**
   * Flush persist and await publication, bypassing the debounce. Use for session-list
   * mutations (create/rename/destroy) where losing the write on abrupt
   * shutdown erases a user's session. History/budget updates should keep
   * using the debounced path to avoid write amplification.
   */
  _flushPersist({ durable = false, onAcknowledgement } = {}) {
    return this._persistence.flushPersistAsync(() => {
      const snapshot = this.serializeState({ durable })
      if (onAcknowledgement && snapshot?.done) void snapshot.done.then(onAcknowledgement, () => {})
      return snapshot
    }, { durable })
  }

  /**
   * #8866: a durable flush whose verdict is CONFIRMED. `writeFileRestricted`
   * does not throw when only the post-rename directory fsync fails (the file is
   * live, its durability unproven), so a bare durable flush can "succeed"
   * without proving anything. A caller about to drop its only other copy of the
   * data must use this and treat `false` as "keep the copy".
   * Once `destroyAll()` has run, `serializeState` writes nothing, so that state
   * is never "confirmed".
   * @returns {Promise<boolean>} true only when publication and durability are confirmed
   */
  async _flushPersistConfirmedDurable(sessionId, name = null) {
    if (this._destroying) return false
    return this._flushPersistOrWarn(sessionId, name, { durable: true })
  }

  /**
   * #5701: flush a session-list mutation and surface a failure instead of
   * swallowing it. flushPersist used to catch-and-log write errors (disk full,
   * locked file, read-only home), so a create/rename/destroy could succeed in
   * memory yet never reach disk and silently revert on the next restart. Now a
   * failed flush is logged at error level with an operator-actionable hint and
   * emits `session_persist_failed` so it is observable. (A client-facing banner
   * is a follow-up — it needs a new wire message type; `session_warning` is
   * reserved for the idle-timeout countdown UI and must not be overloaded.)
   * @param {string} sessionId
   * @param {string|null} name - pass explicitly to control the logged label:
   *   the new name on rename, or the entry's name on destroy (where the entry
   *   is already removed from `_sessions` before this flush, so a lookup would
   *   be nameless). Omit to look it up from `_sessions`.
   * @returns {Promise<boolean>} true if the write succeeded; false if it failed, or if it was
   *   skipped because destroyAll() already wrote the final snapshot.
   */
  async _flushPersistOrWarn(sessionId, name = null, { durable = false } = {}) {
    if (await this._flushPersist({ durable })) return true
    // During shutdown the serializer skips on purpose (destroyAll() has written the
    // final snapshot), so this is not a disk or permissions failure: report not-saved
    // without the error log or the client-facing session_persist_failed event.
    if (this._destroying) {
      log.debug(`Session state save for ${sessionId} skipped: shutdown already wrote the final snapshot`)
      return false
    }
    const resolvedName = name || this._sessions.get(sessionId)?.name || null
    log.error(`Session state for ${sessionId}${resolvedName ? ` ("${resolvedName}")` : ''} was NOT persisted — it may be lost on restart. Check disk space and write permissions for ${this._stateFilePath}.`)
    this.emit('session_persist_failed', { sessionId, name: resolvedName })
    return false
  }

  /**
   * #8259: set or clear the persisted "a turn is in flight" flag and persist it at
   * once (not on the debounce), so a crash right after either edge leaves the state
   * file telling the truth.
   *
   * CONTRACT: the flag means "input was accepted and has not been answered". It is
   * set when a provider marks the session busy for a turn, which for claude-tui is
   * before it awaits prompt readiness and for byok before MCP prompt expansion, so a
   * restart in those awaits marks input that never reached the model. That is
   * accurate from the user's side (they sent input and got no answer; sending again
   * is the right advice) and is accepted. A turn typed directly into the claude-tui
   * terminal never sets busy and is not covered.
   *
   * Ignored during teardown: a session being destroyed flips busy off, and that is
   * not its turn ending.
   */
  _setTurnInFlight(sessionId, session, next, { priced = false } = {}) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry.session !== session || this._destroying || entry._destroying) return
    if ((entry.turnInFlight === true) === next && !priced) return
    entry.turnInFlight = next
    this._flushPersistOrWarn(sessionId, null, { durable: priced })
  }

  /**
   * #8857: does the directory exist? Only a definite "does not exist" (ENOENT) is
   * `false`; any other failure (permission, I/O) throws and is not a deletion.
   * @param {string} dir
   * @returns {Promise<boolean>}
   */
  async _worktreeDirExists(dir) {
    try {
      await statAsync(dir)
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return false
      throw err
    }
  }

  /** Record the notice; emit it live now, or with `deferEmit` return it for the caller to emit. */
  _noteMissingWorkspace(sessionId, entry, { deferEmit = false } = {}) {
    const data = {
      type: 'system',
      subtype: 'missing_workspace',
      messageId: `workspace-${randomBytes(16).toString('hex')}`,
      content: "This session's workspace is missing. Changes saved only there may be lost. Check your commits and backups before continuing.",
      timestamp: Date.now(),
    }
    this._recordHistory(sessionId, 'message', data)
    entry._worktreeLossWarned = entry.worktreePath
    log.warn(`Workspace missing for session ${sessionId}: ${entry.worktreePath}`)
    if (deferEmit) return data
    this._emitMissingWorkspace(sessionId, data)
    return data
  }

  _emitMissingWorkspace(sessionId, data) {
    try {
      this.emit('session_event', { sessionId, event: 'message', data })
    } catch (err) {
      log.warn(`Missing-workspace notice listener threw for ${sessionId}: ${err?.message || err}`)
    }
  }

  /**
   * #8857: a session in a chroxy-created worktree whose agent deleted that directory
   * keeps running in a folder that is gone. Called at the start and end of every turn
   * (the `turn_state` edges every provider emits), it tells the person ONCE per
   * deletion, as a `system` message in the session's history and an inline
   * chat warning, live and on replay. The missing directory is observable; whether
   * it held unsaved changes is not, so the notice describes possible loss only.
   *
   * Never delays or fails a turn: fire-and-forget, errors caught. Any failure other
   * than "does not exist" is logged at debug and ignored. Silent for a session that is
   * not in a worktree, and for one chroxy itself is tearing down: the session is marked
   * `_destroying` and dropped from `_sessions` before `_removeWorktree`, and the
   * entry's presence is re-read after the await.
   * @param {string} sessionId
   * @param {object} session - the provider session whose turn edge fired
   */
  _checkWorktreeStillExists(sessionId, session) {
    const entry = this._sessions.get(sessionId)
    const dir = entry?.worktreePath
    if (!entry || entry.session !== session || !dir || this._destroying || entry._destroying) return
    this._worktreeDirExists(dir).then((exists) => {
      // A check started before teardown must not warn a closed or replaced session.
      if (this._sessions.get(sessionId) !== entry) return
      if (exists) {
        // Back again: a later deletion is a new loss and warns again.
        delete entry._worktreeLossWarned
        return
      }
      if (entry._worktreeLossWarned === dir) return
      // Nothing awaits before _noteMissingWorkspace sets the marker after _recordHistory,
      // so two checks cannot both pass. A failed record leaves the loss unannounced,
      // so the next turn edge tries again; a throwing listener cannot repeat the notice.
      this._noteMissingWorkspace(sessionId, entry)
    }).catch((err) => {
      log.debug(`Worktree check for session ${sessionId} did not complete (not treated as a deletion, or the notice failed and will be retried): ${getErrorMessage(err, 'unknown error')}`)
    })
  }

  /** #8259: the turn's terminal outcome (result, error, stopped) was emitted. */
  _noteTurnEnded(sessionId, session, priced = false) {
    this._setTurnInFlight(sessionId, session, false, { priced })
  }

  /**
   * Wire session events to unified session_event emission.
   * Handles both CliSession and PtySession events.
   */
  _wireSessionEvents(sessionId, session) {
    session.on('provider_restarting', () => {
      const entry = this._sessions.get(sessionId)
      if (entry?.session === session && !entry._destroying) this.emit('session_provider_restarting', { sessionId })
    })
    session.on('sdk_billing_identity', data => {
      const entry = this._sessions.get(sessionId)
      if (!entry || entry.session !== session || entry._destroying || typeof data.sessionId !== 'string' || !data.sessionId) return
      // Missing query labels cannot establish a change. In particular,
      // never compare a host default with a previously observed project key.
      const reported = Object.values(BILLING_CLASSES).includes(data.billingClass)
      if (!data.source && !reported) return
      const billingClass = reported ? data.billingClass : this._usageBillingClass(sessionId, entry, data.source)
      this._noteConversationBilling(entry, data.sessionId, data.source, billingClass)
    })
    session.on('declaration_turn', (data) => {
      const entry = this._sessions.get(sessionId)
      if (!entry || entry._destroying || typeof data?.declarationTurnId !== 'string') return
      entry._declarationTurnId = data.declarationTurnId
      delete entry._pendingDeclaredStatus
    })
    session.on('assistant_response', (response) => {
      const entry = this._sessions.get(sessionId)
      if (entry && !entry._destroying && ownsDeclarationEvent(entry, response)) entry._pendingDeclaredStatus = extractDeclaredStatus(response?.text)
    })
    // #5431: background_tasks_changed — claude-tui's idle transcript re-scan
    // reporting that outstanding background work changed (a task-notification
    // landed or a wakeup fired while no turn was running). Deliberately NOT
    // an ACTIVITY_EVENT: the session is idle by definition when it fires, so
    // it must not reset the idle timeout.
    const PROXIED_EVENTS = PROXIED_SESSION_EVENTS
    // Events that indicate meaningful activity (reset idle timeout)
    const ACTIVITY_EVENTS = new Set(['message', 'stream_start', 'tool_start', 'result', 'user_question'])
    // Session-scoped logger — entries are tagged with sessionId for per-session routing
    const sessionLog = log.withSession(sessionId)
    // Events worth logging to the System tab (skip noisy delta/tool_result)
    const LOGGED_EVENTS = new Set(['ready', 'stream_start', 'stream_end', 'result', 'error'])

    // #5835 Phase 1: claude-tui live PTY mirror (the "remote viewer" / authenticity
    // surface). These are transient, high-frequency redraw bytes — proxy them to
    // subscribed clients but keep them OUT of _recordHistory (not conversation
    // history) and OUT of touchActivity (a mirror frame is not user activity).
    // Wired separately from PROXIED_EVENTS for exactly that reason.
    session.on('terminal_output', (data) => {
      this.emit('session_event', { sessionId, event: 'terminal_output', data })
    })

    // #5835 Phase 2: authoritative live-PTY size changes (a primary viewer drove
    // a resize). Like terminal_output, transient and kept out of history/activity
    // — ws-forwarding broadcasts it to terminal subscribers as `terminal_size`.
    session.on('terminal_resize', (data) => {
      this.emit('session_event', { sessionId, event: 'terminal_resize', data })
    })

    // #5982 — auto-remove a user-shell session when its PTY exits on its own
    // (the user typed `exit`, or the shell died). A short grace lets a live
    // viewer read the "[shell exited]" marker, then the session is destroyed so
    // no dead zombie shells linger in the list. UserShellSession emits
    // `shell_exited` ONLY from its natural-exit path; an explicit destroySession
    // detaches this listener first (removeAllListeners), so a deliberate
    // teardown never schedules a redundant auto-remove. The timer is unref'd so
    // it can't keep the process alive, and re-checks the session still exists
    // (and isn't already tearing down) before destroying.
    if (session.constructor?.isUserShell === true) {
      // #6276: record the live PTY pid to the orphan-reaper sidecar so a shell
      // left running by an ungraceful daemon death (SIGKILL/crash, which skips
      // destroySession's SIGTERM) can be reaped + audited on the next boot. The
      // matching record is dropped by destroySession on a clean teardown.
      session.on('shell_spawned', ({ pid } = {}) => {
        recordShell(this._userShellSidecarPath, { sessionId, pid, shell: session._shellPath })
      })
      session.on('shell_exited', () => {
        const timer = setTimeout(() => {
          const entry = this._sessions.get(sessionId)
          if (entry && !entry._destroying) {
            log.info(`Auto-removing exited user-shell session ${sessionId}`)
            // Calls destroySession directly, intentionally bypassing the
            // handler-layer "cannot destroy the last session" guard: that guard
            // stops a USER from emptying their list, not a dead shell from being
            // reaped — a zombie shell shouldn't be force-kept just because it's
            // the last session.
            this.destroySession(sessionId)
          }
        }, AUTO_REMOVE_ON_EXIT_DELAY_MS)
        if (typeof timer.unref === 'function') timer.unref()
      })
    }

    // #8259: BaseSession's `_isBusy` accessor reports a turn starting (input dispatched
    // to the provider, including a queued follow-up when it flushes) and ending
    // (result, error, stop, abort: every end reaches the same clear). Persist both
    // edges at once rather than on the 2 s debounce, so a crash right after either
    // leaves the state file saying the truth. Ignored during teardown: a session
    // being destroyed flips busy off, and that is not its turn ending.
    session.on('turn_state', ({ active } = {}) => {
      if (active === true) {
        const entry = this._sessions.get(sessionId)
        if (entry?.session === session) {
          delete entry._pendingDeclaredStatus
          // A real turn can start before CLI system.init confirms the resumed
          // process. Failures from this point belong to live work.
          entry._bootRestoring = false
        }
      }
      // Relay both dispatch edges. A provider can clear busy after preparation
      // is refused without ever emitting result, stopped or error.
      const entry = this._sessions.get(sessionId)
      if (entry?.session === session && !this._destroying && !entry._destroying && !session._destroying) {
        this.emit('session_event', { sessionId, event: 'turn_state', data: { active: active === true } })
      }
      this._setTurnInFlight(sessionId, session, active === true)
      // #8857: both edges of a turn (start and end) check the worktree is still there.
      this._checkWorktreeStillExists(sessionId, session)
    })
    // #10160: a flush may still be awaiting provider preflight. Its existing admission
    // callback retires recovery text only when dispatch starts (or becomes uncertain).
    // Internal persistence signal only: the live dequeue already went to clients.
    session.on('follow_up_settled', () => this._persistQueueChange())
    // #10059: a stream stall ended the turn with a cost-less synthetic result,
    // then the provider's own result arrived. The turn does not end again, but
    // the provider billed it: fold its cost and usage in exactly as a `result`
    // would, with no turn-end handling, history entry or client frame.
    session.on('late_turn_cost', (emitted) => {
      const owner = this._sessions.get(sessionId)
      if (owner?.session !== session || !emitted) return
      const superseded = typeof emitted.declarationTurnId === 'string' && !ownsDeclarationEvent(owner, emitted)
      const data = superseded ? { ...emitted, cost: 0 } : this._normalizeTurnCost(sessionId, 'result', emitted)
      // #10075: a superseded turn's late result arrives here, not as a `result`.
      if (superseded) sessionLog.warn('Skipped cost for a superseded SDK result. Session cost is approximate.')
      const priced = Number.isFinite(data?.cost)
      this._postTurnSpend(sessionId, session, owner, data, { superseded, priced })
      if (priced) this._flushPersistOrWarn(sessionId, null, { durable: true })
    })
    // A user Stop is a terminal outcome too (cli/tui emit it instead of a result).
    session.on('stopped', (data) => {
      // #7804: a turn the provider ended with Stop still spent its tokens. The
      // `stopped` wire frame carries only its code, so usage rides this event
      // for accounting alone; a payload without finite tokens counts nothing.
      if (Number.isFinite(data?.usage?.input_tokens)) this._trackUsage(sessionId, data)
      const entry = this._sessions.get(sessionId)
      if (entry && ownsDeclarationEvent(entry, data)) {
        delete entry._pendingDeclaredStatus
        this._noteTurnEnded(sessionId, session)
      }
    })

    for (const event of PROXIED_EVENTS) {
      session.on(event, (emitted, info) => {
        // #6630: an `error` carries no time of its own, and its wire frame and its
        // history entry each used to stamp one. A client that held the live bubble
        // and then took a cursor replay compares them to dedup (an error has no
        // message id), and two stamps a millisecond apart read as two errors.
        // Stamp ONCE, here, and let both consumers read it.
        const timedData = event === 'error' && emitted && typeof emitted === 'object' && !Number.isFinite(emitted.timestamp)
          ? { ...emitted, timestamp: Date.now() }
          : emitted
        // Normalize once, before history, forwarding, budgets and usage consume
        // this turn. The provider-owned payload remains untouched.
        const owner = this._sessions.get(sessionId)
        if (event === 'ready' && info?.startupConfirmed !== false && owner?.session === session) {
          owner._bootRestoring = false
        }
        // A native TUI model observation can arrive after its turn's result or
        // on a raw terminal turn. Persist before broadcasting the new model.
        if (event === 'ready' && info?.modelChanged === true && owner?.session === session) {
          this._flushPersistOrWarn(sessionId)
        }
        // The SDK tags the result with the original query ID even after an
        // await. Once a newer query starts, neither its baseline nor its
        // credential can be used to price the previous query.
        const superseded = event === 'result' && typeof timedData?.declarationTurnId === 'string' &&
          !ownsDeclarationEvent(owner, timedData)
        let data = timedData
        if (superseded) {
          data = { ...timedData, cost: 0 }
          sessionLog.warn('Skipped cost for a superseded SDK result. Session cost is approximate.')
        } else if (event === 'result' || event === 'error' || event === 'ready') {
          data = this._normalizeTurnCost(sessionId, event, timedData)
        }
        // #7393: a `late` thinking frame is a finished turn being decorated, not
        // activity: it must not push the idle timeout back.
        if (ACTIVITY_EVENTS.has(event) && data?.late !== true) this.touchActivity(sessionId)
        // Account before the terminal-state flush, so the saved baseline and
        // saved totals describe the same completed turn after a restart.
        // Track cumulative cost and token usage on turn-terminal events.
        // Both `result` (success path) AND `error` (failure path, partial
        // spend surfaced by #5037) fold into the same cumulative tracker —
        // otherwise the user-billed tokens on a failed turn would silently
        // drop out of cumulativeUsage / sessionCost / budget gates (#5038).
        //
        // Billing-class cost contract (#5630/#5629): which turns produce a
        // real dollar figure depends on the session's billing class.
        //   - subscription (claude-tui/claude-channel, and HOST claude-cli/sdk
        //     BEFORE 2026-06-15): no per-turn dollar charge, and the UI shows
        //     the no-dollar "Included (subscription)" chip. Do NOT assume the
        //     provider sends `total_cost_usd: null` here (#8624): the Agent SDK
        //     types it as a plain `number` on every result (sdk.d.ts
        //     SDKResultSuccess / SDKResultError, `total_cost_usd: number`, SDK
        //     0.2.141) and Claude Code computes it from token counts at its
        //     built-in list prices, so a subscription login can deliver a finite
        //     figure. The finite-cost gate below then accumulates an API-rate
        //     EQUIVALENT, not spend. Billing class — not the presence of a
        //     figure — decides whether it is a charge; the clients label it
        //     (`formatSessionCostBadge` / `describeCostFigure` in store-core).
        //   - programmatic-credit (HOST claude-cli/sdk ON/AFTER 2026-06-15):
        //     real metered credit spend — the provider now forwards a finite
        //     `total_cost_usd`, so the finite-cost gate below accumulates it
        //     exactly like api-key spend.
        //   - api-key (byok, docker-byok, docker-cli/sdk — which forward an
        //     ANTHROPIC_API_KEY into the container with no OAuth fallback — and
        //     every non-Claude provider): real per-token spend, always a finite
        //     cost (or `null` when pricing is unknown — see computePromptCostUsd,
        //     which now degrades 0→null; the finite gate skips a null without
        //     poisoning the accumulator).
        //
        // Two independent gates (#5115):
        //   1. COST gate — `Number.isFinite(data?.cost)`. Drives _trackCost
        //      (the $ accumulator + budget thresholds). Subscription-billed
        //      runs report `total_cost_usd: null`, so this stays zero for
        //      them (no dollar budget applies to a flat subscription).
        //   2. USAGE gate — finite cost OR finite `usage.input_tokens`.
        //      Drives _trackUsage (the cumulativeUsage token accumulator
        //      that lights up the dashboard header meter). A subscription
        //      `claude -p` turn carries real token counts with `cost: null`
        //      (#5095 / #5108 verified cli-session forwards the full usage
        //      payload verbatim), so the meter must ratchet on tokens, not
        //      cost. _trackUsage itself drops a non-finite cost via an
        //      explicit Number.isFinite coercion, so cumulativeCost is never
        //      poisoned even when this gate passes on tokens alone.
        //
        // Single-counting guarantee: each priced/usage-bearing turn folds
        // in exactly once.
        //   - Happy path: a single `result` (finite cost AND usage) per turn.
        //   - Subscription path: a single `result` (cost null, finite
        //     input_tokens) per turn → counted via the usage gate.
        //   - byok-session error path: a single `error` (finite cost for the
        //     partial spend, see #5037).
        //   - Stream-stall path (sdk-session._handleStreamStall and
        //     cli-session._handleStreamStall — the latter calls
        //     _emitInterruptedTurnResult for the synthetic `result` and
        //     then emits the `error` itself): emits BOTH a synthetic
        //     `result` AND `error` for the same turn — but the synthetic
        //     `result` carries `cost: null` AND `usage: null`, so BOTH gates
        //     filter it. The `error` half is plain stream-stall metadata
        //     (no cost / no usage field), also filtered by both gates.
        //   - Superseded SDK results count their own tokens and billed
        //     turn, without posting a charge to either budget.
        //
        // Number.isFinite also guards against NaN / Infinity (provider
        // bugs) poisoning cumulative totals or triggering spurious budget
        // events (#4088 review).
        const priced = (event === 'result' || event === 'error') && Number.isFinite(data?.cost)
        if (owner?.session === session && (event === 'result' || event === 'error')) {
          this._postTurnSpend(sessionId, session, owner, data, { superseded, priced })
        }
        this._recordHistory(sessionId, event, data)
        // #8259: the turn's terminal outcome has been emitted. Clear the persisted
        // in-flight flag HERE, whatever the provider process does next: a subprocess
        // provider emits its result and keeps `_isBusy` true until the child closes,
        // and a restart in that window must not call a finished turn interrupted. Every
        // provider's outcome passes this listener. A recoverable error (a rejected
        // follow-up, say) does not end the turn.
        // A helper error may already have cleared the flag. Checkpoint the
        // priced result anyway, once, without ending a successor's turn.
        if ((event === 'result' || (event === 'error' && data?.recoverable !== true)) && ownsDeclarationEvent(this._sessions.get(sessionId), data)) {
          this._noteTurnEnded(sessionId, session, priced)
        } else if (priced) {
          this._flushPersistOrWarn(sessionId, null, { durable: true })
        }
        this.emit('session_event', { sessionId, event, data })
        if (LOGGED_EVENTS.has(event)) {
          const detail = event === 'error' ? `: ${data?.message || ''}` : ''
          const logFn = event === 'error'
            ? (data?.code === 'mcp_prompt_invalid_arguments' ? sessionLog.warn : sessionLog.error)
            : sessionLog.info
          logFn(`[${event}]${detail}`)
        }

        // When SDK session reports ready, emit conversation_id if available
        if (event === 'ready' && session.resumeSessionId) {
          this.emit('session_event', {
            sessionId,
            event: 'conversation_id',
            data: { conversationId: session.resumeSessionId },
          })
        }
      })
    }

    // Transient events — forwarded but not recorded in history (not replayed on reconnect).
    // `skill_changed` (#3204) lands here so a paired dashboard / mobile client can
    // surface a "this skill's content has changed since first activation" prompt
    // without the event being replayed on every reconnect (the loader re-checks
    // the hash every time skills are scanned, so the latest state is always
    // canonical).
    // #4756: `stopped` is a transient signal — CliSession emits it when the
    // child process exits cleanly after a user-initiated Stop (see
    // cli-session.js `_handleChildClose`, gated on `_intentionalStop`). It
    // pairs with `error` (which fires for unexpected crashes that trigger
    // auto-respawn) so a paired dashboard / mobile client can render a quiet
    // "Session stopped." confirmation distinct from the louder crash toast.
    // Transient so it isn't replayed on reconnect — by the time a client
    // reconnects, either the session was destroyed or the user already saw
    // the confirmation.
    // #5016: `agent_event` carries a Task subagent's intermediate wire
    // events (tool_start / tool_result / tool_input_delta / stream_delta / warning)
    // tagged with the parent's toolUseId. A full history reload during a Task
    // loses earlier live warnings. A successful Task's final tool_result
    // includes the warning notes and is recorded in history.
    // #5160: `activity_delta` / `activity_snapshot` carry the Control Room
    // activity tree (ActivityRegistry on BaseSession). Transient — not
    // replayed from history; a reconnecting client gets the full tree from
    // the snapshot-on-subscribe in ws-history.sendSessionInfo.
    // #6832: `mcp_servers` (sdk/cli parse it off the live stream-json
    // `system/init`; claude-tui re-derives the CONFIGURED list on warmup /
    // respawn, #6820/#6831) is likewise transient — not recorded in history —
    // but a reconnecting/late-joining client still gets the current server
    // list via BaseSession's cached last payload, replayed in
    // ws-history.sendSessionInfo's snapshot-on-subscribe (getMcpServersSnapshot).
    // #5936: message_queued / message_dequeued mirror the server-authoritative
    // outgoing-message queue (BaseSession `_outgoingQueue`). Transient (like
    // activity_delta) — they are delta events, NOT replayed from history. This
    // slice ships only the deltas; a server→client queue SNAPSHOT (so a
    // reconnecting client can rehydrate any still-queued state) is the
    // store-core follow-up (#5937). Until then a client that reconnects
    // mid-queue won't see the pre-existing queued items — acceptable for the
    // foundation slice, tracked in #5937.
    const builtinTransient = BUILTIN_TRANSIENT_SESSION_EVENTS
    const declaredCustomEvents = Array.isArray(session.constructor.customEvents) ? session.constructor.customEvents : []
    // #8574: a name that is already PROXIED has its listener (above); a second
    // transient one would forward every frame to the client twice. Every
    // in-repo provider is held to this by tests/provider-custom-events-overlap.test.js;
    // this covers a provider registered from outside the repo, and says so
    // rather than hiding the provider's mistake.
    const overlapping = declaredCustomEvents.filter((e) => PROXIED_EVENTS.includes(e))
    if (overlapping.length > 0) {
      sessionLog.warn(`[customEvents] ${session.constructor.name} lists proxied event(s) ${overlapping.join(', ')} in customEvents; ignoring the duplicate (they are already forwarded)`)
    }
    const customEvents = declaredCustomEvents.filter((e) => !PROXIED_EVENTS.includes(e))
    const TRANSIENT_EVENTS = [...new Set([...builtinTransient, ...customEvents])]
    for (const event of TRANSIENT_EVENTS) {
      session.on(event, (data) => {
        // #8700: a level the SESSION changed or learned (a model switch, the
        // effort Claude Code reported at turn start) is logged here, under the
        // Chroxy session id an operator greps for, in the same summary format
        // the `set_thinking_level` handler prints.
        if (event === 'thinking_level_changed') {
          const described = typeof session.describeThinkingLevel === 'function'
            ? session.describeThinkingLevel()
            : `requested=${session.thinkingLevel || 'default'}`
          sessionLog.info(`Thinking level on session ${sessionId}: ${described}${data?.reason ? ` — ${data.reason}` : ''}`)
        }
        // #9014: a provider that never tracks its tools (BYOK) delivers the
        // sanitised input only as a single `tool_input_delta`, so
        // `tool_input_recorded` (#8371) never fires for it and the `tool_start`
        // history entry stays `input: null` -- a replay of a running tool lost
        // its input summary. Fold a COMPLETE delta into history. The fold
        // relies on every emitter sending the sanitised full input in one
        // frame (#8135 / #8137): byok-session.js, cli-session.js and
        // sdk-session.js each emit `JSON.stringify()` of what
        // `this._recordToolInput()` returned, which runs `sanitizeToolInput`
        // (redaction.js). A new emitter must keep that contract, or a
        // complete-looking partial would overwrite a better input here. A
        // chunk that is not a whole JSON object is ignored, never stitched
        // together, and a later tool_result backfill still wins. The parsed
        // copy is not registered with `markSanitized`: the one
        // `isSanitizedToolInput` check (`boundPermissionOutcomeInput`) reads a
        // permission event's own input, never this history entry.
        if (event === 'tool_input_delta') {
          const input = parseWholeToolInput(data?.partialJson)
          if (input !== undefined) this._history.backfillToolInput(sessionId, data.toolUseId, input)
        }
        // #9795: a follow-up a Stop discarded from the queue was recorded as a user
        // message when it was admitted. Mark that entry as not sent BEFORE the frame
        // goes out, so every replay (and a daemon restart) carries the outcome.
        // #9824: so is one that left the queue without reaching the provider for another
        // reason (cancelled by hand, its start failed, its admission refused): the
        // session names the reason in `notSentReason`. A flush carries none: provider
        // preflight may still be pending, so restart recovery retains it until admission.
        if (event === 'message_dequeued') {
          const notSentReason = data?.reason === 'interrupted' ? 'interrupted' : data?.notSentReason
          if (typeof notSentReason === 'string') this._history.markUserInputNotSent(sessionId, data.clientMessageId, notSentReason, data.attempt)
        }
        // #9802: the queue changed, so what is written with the state must change with it: a
        // follow-up that ran is never reported after a restart, one still waiting is. Rare
        // (once per queued follow-up), unlike a streamed delta, so it is written at once.
        if (event === 'message_queued' || event === 'message_dequeued') this._persistQueueChange()
        // #8348: journal the prompt's lifecycle BEFORE it is announced, so a
        // client that sees it end can always find the durable record. The
        // frames themselves stay transient; only the outcome is kept.
        if (event === 'permission_request') {
          this.notePermissionRequest(sessionId, data)
        } else if (event === 'permission_resolved' || event === 'permission_expired') {
          const outcome = permissionOutcomeForEvent(event, data)
          if (outcome) this.recordPermissionOutcome(data.requestId, outcome, event === 'permission_resolved' ? permissionDecisionToken(data.decision, data.scope) : undefined)
          // #8470: a question a newer one replaced has no requestId, so the outcome
          // journal above never sees it. Its verdict is recorded on the question's
          // own history entry instead.
          if (event === 'permission_resolved' && data?.reason === 'superseded' && typeof data.toolUseId === 'string') {
            if (this._history.markQuestionSuperseded(sessionId, data.toolUseId)) this._schedulePersist()
          }
        }
        // Not journaled yet: a BYOK Task subagent's prompts, which reach this
        // session wrapped in `agent_event { type, payload }`. The client holds such
        // a prompt inside the Task bubble's `childAgentEvents`, not as a top-level
        // prompt message, so it cannot yet reconcile a recorded outcome with it: it
        // would show the nested prompt and a second standalone record. Until it can
        // (a follow-up), child prompts keep their transient, live-only behaviour.
        this.emit('session_event', { sessionId, event, data })
      })
    }

    // #8371: a tracked tool's sanitised input is known before the tool runs.
    // Backfill the `tool_start` history entry now so a replay during the
    // running tool carries the INPUT. History only: nothing is sent to clients
    // (the live view already got it as `tool_input_delta`).
    session.on('tool_input_recorded', (data) => {
      this._history.backfillToolInput(sessionId, data?.toolUseId, data?.input)
    })

    // #9808: a session whose turn ended with background work stopped asks, once
    // the turn has fully ended, for one daemon-authored follow-up turn.
    if (this._backgroundStopFollowup && typeof session.setBackgroundStopFollowupHandler === 'function') {
      session.setBackgroundStopFollowupHandler((request) => this._sendBackgroundStopFollowup(sessionId, session, request))
      session.setTurnDrivenProbe?.(() => this.isTurnDriven(sessionId))
    }

    // models_updated is global (not per-session) — forward as transient event
    session.on('models_updated', (data) => {
      this.emit('session_event', { sessionId, event: 'models_updated', data })
    })

    // #5315 (WP-2.1) — a provider that exhausts its bounded PTY auto-respawn
    // budget emits `respawn_exhausted`. The transient-events loop above already
    // forwarded it to clients (it's in ClaudeTuiSession.customEvents); here we
    // ALSO drop the session from the list so the audit AC holds: the session
    // leaves the list with a clear error instead of lingering as an
    // input-rejecting zombie tab. Mirrors the session_timeout → destroySession
    // coordination. Ignore a duplicate signal or a previous provider's event.
    session.on('respawn_exhausted', (data) => {
      const entry = this._sessions.get(sessionId)
      if (entry?.session !== session) return
      sessionLog.error(`[respawn_exhausted] ${data?.reason || 'pty respawn gave up'}`)
      this._endAutomatically(sessionId, entry, 'respawn_exhausted')
    })
  }

  // ---------------------------------------------------------------------------
  // Session idle timeout (delegated to SessionTimeoutManager)
  // ---------------------------------------------------------------------------

  /**
   * Set the function used to check if a session has active WebSocket viewers.
   * Called by WsServer after construction to wire the two components together.
   * @param {(sessionId: string) => boolean} fn
   */
  setActiveViewersFn(fn) {
    this._timeoutManager.setActiveViewersFn(fn)
  }

  /**
   * Record activity for a session (resets idle timer).
   * Called internally on relevant events, and publicly by WsServer on user input.
   */
  touchActivity(sessionId) {
    this._sessionLastActivityAt.set(sessionId, Date.now())
    this._timeoutManager.touchActivity(sessionId)
  }

  /**
   * Expose internal timeout tracking state for backward compatibility.
   * Tests and internal code may reference these directly.
   */
  get _lastActivity() {
    return this._timeoutManager._lastActivity
  }

  get _sessionWarned() {
    return this._timeoutManager._sessionWarned
  }

  // ---------------------------------------------------------------------------
  // Cost budget tracking
  // ---------------------------------------------------------------------------

  /**
   * Fold one turn's cost and usage into the session's accumulators (the dollar
   * tracker and its budget gates, the token meter, the conversation billing
   * record). Shared by a turn's `result`/`error` and by `late_turn_cost`.
   * @param {{ superseded: boolean, priced: boolean }} flags
   */
  _postTurnSpend(sessionId, session, owner, data, { superseded, priced }) {
    if (priced && !superseded) this._trackCost(sessionId, data.cost, session.currentModel || owner.model || null)
    if (priced || Number.isFinite(data?.usage?.input_tokens)) {
      const conversation = data.sessionId || owner.lastReportedCostSessionId
      const first = owner.billingByConversation?.[conversation]
      const billingClass = this._usageBillingClass(sessionId, owner, session.observedApiKeySource ?? first?.source)
      // Live classification can change while the SDK decorates a
      // result. Check the actual posting class before using the meter.
      if (first && !superseded && priced) this._noteConversationBilling(owner, conversation, null, billingClass)
      const skipMonthly = superseded || first?.monthlyAmbiguous === true
      this._trackUsage(sessionId, data, { billingClass, skipMonthly })
    }
  }

  /** Convert Claude's running conversation cost into this turn's contribution. */
  _normalizeTurnCost(sessionId, event, data) {
    const entry = this._sessions.get(sessionId)
    if (!entry || !RUNNING_COST_PROVIDERS.has(entry.provider || this._providerType) || !data) return data
    const priced = event !== 'ready' && Number.isFinite(data.cost)
    const rejected = event === 'error' && data.code === 'resume_unknown'
    // An unpriced helper error says nothing about which conversation ran.
    if (event === 'error' && !priced && !rejected) return data
    const conversationId = data.sessionId || (priced ? entry.session.resumeSessionId : null)
    if (rejected && entry.billingByConversation) {
      delete entry.billingByConversation[data.attemptedResumeId || entry.lastReportedCostSessionId || entry.session.resumeSessionId]
    }
    if (rejected || (conversationId && entry.lastReportedCostSessionId && conversationId !== entry.lastReportedCostSessionId)) {
      entry.lastReportedCost = null
      entry.lastReportedCostSessionId = null
    }
    if (!priced) return data
    entry.lastReportedCostSessionId = conversationId || entry.lastReportedCostSessionId || null
    const previous = entry.lastReportedCost ?? 0
    // Preserve the higher baseline on a rounding step. A real decrease
    // starts a fresh segment even if the provider reused the same ID.
    if (data.cost < previous && previous - data.cost <= Number.EPSILON * previous) {
      return { ...data, cost: 0 }
    }
    entry.lastReportedCost = data.cost
    return { ...data, cost: data.cost < previous ? data.cost : data.cost - previous }
  }

  /**
   * Track cumulative cost for a session and check budget thresholds.
   * @param {string} sessionId
   * @param {number} cost - Cost of the latest query in dollars
   */
  _trackCost(sessionId, cost, model = null) {
    const budgetEvent = this._costBudget.trackCost(sessionId, cost, model)
    const cumulative = this._costBudget.getSessionCost(sessionId)

    // Emit cost_update for every result so app can track cumulative cost
    const entry = this._sessions.get(sessionId)
    this.emit('session_event', {
      sessionId,
      event: 'cost_update',
      data: {
        sessionCost: cumulative,
        totalCost: this._costBudget.getTotalCost(),
        budget: this._costBudget.getBudget(),
      },
    })

    if (budgetEvent) {
      const budget = this._costBudget.getBudget()
      this.emit('session_event', {
        sessionId,
        event: budgetEvent.event,
        data: {
          ...budgetEvent.data,
          message: budgetEvent.event === 'budget_exceeded'
            ? `Session "${entry?.name || sessionId}" has exceeded the $${budget.toFixed(2)} budget ($${cumulative.toFixed(4)})`
            : `Session "${entry?.name || sessionId}" has used ${budgetEvent.data.percent}% of the $${budget.toFixed(2)} budget ($${cumulative.toFixed(4)})`,
        },
      })
    }
  }

  /**
   * Accumulate per-session token usage + cost across turns and broadcast
   * a `session_usage` event so subscribed clients can update their
   * cost/token badges live (#4072 — sub-task of #4054).
   *
   * Reads SDK-style usage shape (`input_tokens`, `output_tokens`,
   * `cache_read_input_tokens`, `cache_creation_input_tokens`) and the
   * `cost` field added by #4056. Emits the camelCased aggregate shape
   * for the UI.
   *
   * Defensive: if the entry has no `cumulativeUsage` (e.g. a custom
   * provider built the entry directly without going through createSession),
   * lazily initialize on first use so subsequent calls accumulate.
   * @param {string} sessionId
   * @param {{ usage?: object, cost?: number }} resultData
   * @param {{ billingClass?: string, skipMonthly?: boolean }} [options] Withhold superseded or mixed-credential SDK spend.
   */
  _trackUsage(sessionId, resultData, options = {}) {
    const entry = this._sessions.get(sessionId)
    if (!entry) return
    if (!entry.cumulativeUsage) entry.cumulativeUsage = makeZeroCumulativeUsage()
    const u = resultData?.usage || {}
    const acc = entry.cumulativeUsage
    const { skipMonthly, billingClass = this._usageBillingClass(sessionId, entry) } = options
    if (skipMonthly) acc.costApproximate = true
    // #5115: coerce each delta defensively before accumulating. Plain
    // `Number(x) || 0` does NOT reject Infinity (Infinity is truthy), so a
    // provider bug that reports Infinity tokens / cost would poison the
    // accumulator. Now that the usage gate lets `cost: null` / non-finite
    // cost through (so subscription tokens ratchet), the cost line in
    // particular MUST drop a non-finite cost rather than add it — exactly
    // the cumulativeCost-poison guard called out in #5115's acceptance
    // criteria and #4088.
    //
    // Per-field coercion mirrors the restore-time clamp (restoreState's
    // `toWireCount`) and CumulativeUsageSchema (@chroxy/protocol):
    //   - Token fields are monotonic NON-NEGATIVE integer counters. A
    //     negative provider delta (bug) would drive them below zero and
    //     violate the schema's `.nonnegative()` contract, so drop any delta
    //     that isn't a finite, >= 0 number.
    //   - costUsd is finite but intentionally SIGNED — a refund / credit
    //     adjustment turn (#4099) legitimately subtracts — so only reject
    //     a non-finite cost.
    // #7082: `toWireCount` adds the `.int()` half these comments always claimed to
    // mirror — the guards enforced finite + non-negative and let a fractional or
    // past-2^53 value through, both of which the schema refuses. Applied to the RUNNING
    // TOTAL, not just the delta: integer deltas keep the sum integral, but a long-lived
    // session can still accumulate past the safe-integer ceiling.
    const finiteCost = (x) => (Number.isFinite(x) ? x : 0)
    acc.inputTokens = toWireCount(acc.inputTokens + toWireCount(u.input_tokens))
    acc.outputTokens = toWireCount(acc.outputTokens + toWireCount(u.output_tokens))
    acc.cacheReadTokens = toWireCount(acc.cacheReadTokens + toWireCount(u.cache_read_input_tokens))
    acc.cacheCreationTokens = toWireCount(acc.cacheCreationTokens + toWireCount(u.cache_creation_input_tokens))
    acc.costUsd += finiteCost(Number(resultData?.cost))
    acc.turnsBilled = toWireCount(acc.turnsBilled + 1)
    // #5630/#5629: carry the per-session billing class on the live usage
    // event so a client that joined before the first session_list (or after a
    // mid-session era flip) labels the cost row correctly without a refetch.
    // Shallow-copy on emit so a subscriber that mutates the payload
    // can't corrupt the canonical accumulator (#4072 review-prep).
    this.emit('session_event', {
      sessionId,
      event: 'session_usage',
      data: { cumulativeUsage: { ...acc }, billingClass, agentConnection: entry.agentConnection },
    })
    // #5665: feed this turn's cost into the machine-wide monthly
    // programmatic-credit meter, but ONLY for programmatic-credit sessions
    // (claude-cli/sdk on/after the 2026-06-15 era). The era gate is implicit:
    // billingClass only resolves to PROGRAMMATIC_CREDIT post-boundary. Broadcast
    // the updated meter to ALL clients (it's per-machine, not per-session).
    if (!skipMonthly && billingClass === BILLING_CLASSES.PROGRAMMATIC_CREDIT) {
      // Pass the RAW cost (not finiteCost-coerced) so recordSpend's own
      // Number.isFinite guard drops a non-finite turn entirely — coercing to 0
      // here would still bump turnsBilled for a turn with no real cost.
      const { status, justWarned, justExceeded } = this._creditBudget.recordSpend(Number(resultData?.cost), Date.now())
      this.emit('session_event', {
        sessionId,
        event: 'monthly_budget',
        data: { ...status, justWarned, justExceeded },
      })
    }
    // #4075: soft threshold crossing. Fire ONCE per session: the latch
    // (`costThresholdNotified`) stays true for the session's lifetime so
    // a tool-heavy turn that crosses the threshold doesn't spam the
    // banner. Subscription-billed providers never trigger this because
    // their cost stays at 0 — the `> 0` gate on the threshold itself
    // also short-circuits when an operator disables the feature.
    //
    // Both the latch and `cumulativeUsage` are persisted in the
    // session-state snapshot (#4089 / #4124), so the warning fires once
    // per LOGICAL session — survives server restarts and matches what
    // the dashboard / mobile UI shows.
    if (
      this._costThresholdUsd > 0 &&
      !entry.costThresholdNotified &&
      acc.costUsd >= this._costThresholdUsd
    ) {
      entry.costThresholdNotified = true
      this.emit('session_event', {
        sessionId,
        event: 'session_cost_threshold_crossed',
        data: {
          costUsd: acc.costUsd,
          thresholdUsd: this._costThresholdUsd,
        },
      })
    }
  }

  /**
   * #5665: current monthly programmatic-credit meter snapshot (machine-wide).
   * Sent to a client on connect so a freshly-loaded dashboard shows the meter
   * without waiting for the next billed turn. Shape mirrors the `monthly_budget`
   * event payload (minus the one-shot justWarned/justExceeded flags).
   */
  getMonthlyBudgetStatus() {
    return this._creditBudget.getStatus(Date.now())
  }

  /**
   * #4075: Validate + clamp a costThresholdUsd input. Accepts finite
   * non-negative numbers; coerces null/undefined to the supplied default;
   * rejects strings, NaN, Infinity, negatives.
   * @param {unknown} value
   * @param {number} fallback
   * @returns {number} threshold in USD; 0 means "disabled"
   */
  _normalizeCostThreshold(value, fallback) {
    if (value === null || value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      return fallback
    }
    return value
  }

  /**
   * #4601: Sanitise a per-provider timeout-override map at construction time.
   *
   * Returns a NEW plain object containing only the entries whose value passed
   * `isOperatorTimeoutInRange`. Non-object inputs return `null` (no overrides
   * apply). Each rejected entry logs ONE warn line tagged with the offending
   * provider id so an operator scanning logs can correlate it back to the
   * config.json key path.
   *
   * Keeping the validation here (vs. inlining it in createSession) means
   * each session boot does a single map lookup instead of revalidating
   * every entry on every call.
   *
   * @param {unknown} input — raw config map (object | null | undefined | bogus)
   * @param {object} opts
   * @param {string} opts.name — config-key prefix used in warn logs
   *   (e.g. `providerStreamStallTimeoutMs`); each rejected entry is logged as
   *   `<name>.<providerId>` so the warn matches the operator's config path.
   * @param {boolean} [opts.allowZero=false] — passed through to
   *   `isOperatorTimeoutInRange` (set true for stream-stall, which uses 0 as
   *   an explicit per-provider disable).
   * @returns {object|null} sanitised entries, or null if the input wasn't a
   *   plain object.
   */
  _sanitizeProviderTimeoutMap(input, { name, allowZero = false }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null
    const sanitised = {}
    const MAX_SANE_DURATION_MS = 24 * 60 * 60 * 1000
    for (const [providerId, value] of Object.entries(input)) {
      const ok = isOperatorTimeoutInRange(value, { allowZero, name: `${name}.${providerId}`, log })
      if (ok) {
        sanitised[providerId] = value
        continue
      }
      // `isOperatorTimeoutInRange` already emits a tagged warn for the
      // over-ceiling case (see duration.js:39); avoid duplicating it
      // here. The lower-bound / non-finite / negative paths return
      // false silently, so we still need to surface those — emit ONE
      // warn so an operator scanning logs can correlate the dropped
      // entry back to the config.json key path.
      const numericValue = typeof value === 'number' ? value : NaN
      if (Number.isFinite(numericValue) && numericValue > MAX_SANE_DURATION_MS) continue
      log.warn(`ignoring invalid entry '${name}.${providerId}'=${String(value)} — falling back to global / default`)
    }
    return sanitised
  }

  /**
   * #4075: Get the current cost threshold (USD). 0 means disabled.
   * @returns {number}
   */
  getCostThresholdUsd() {
    return this._costThresholdUsd
  }

  /**
   * #4075: Update the cost threshold at runtime (e.g. from the dashboard
   * settings panel). Setting to 0 disables the soft warning. Does NOT
   * reset per-session latches — operators raising the threshold mid-
   * session won't re-trigger an already-fired warning on the SAME session,
   * since the latch records "we already warned." Lowering the threshold
   * causes the next turn that crosses the new threshold to fire as
   * expected on sessions that haven't yet been notified.
   *
   * Invalid input (negative, NaN, Infinity, non-number) is silently
   * coerced to the CURRENT value via `_normalizeCostThreshold`'s
   * fallback — bad input is a no-op. Callers that want to validate
   * up-front should compare the return value against the input.
   * @param {number} value USD; must be a finite non-negative number
   * @returns {number} the applied value (unchanged if input was invalid)
   */
  setCostThresholdUsd(value) {
    this._costThresholdUsd = this._normalizeCostThreshold(value, this._costThresholdUsd)
    return this._costThresholdUsd
  }

  /**
   * Read the current cumulative usage for a session, or null if missing.
   * Returns a shallow copy so callers can't mutate the canonical entry.
   * @param {string} sessionId
   */
  getCumulativeUsage(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry?.cumulativeUsage) return null
    return { ...entry.cumulativeUsage }
  }

  /**
   * Start periodic session timeout checks.
   * Only starts if sessionTimeout was configured.
   */
  startSessionTimeouts() {
    this._timeoutManager.start()
  }

  /**
   * Stop periodic session timeout checks.
   */
  stopSessionTimeouts() {
    this._timeoutManager.stop()
  }

  /**
   * #7601 — start / stop the proactive container-liveness poll. No-op when the
   * monitor was not constructed (no `containerInspect` seam wired).
   */
  startContainerLiveness() {
    this._containerLivenessMonitor?.start()
  }

  stopContainerLiveness() {
    this._containerLivenessMonitor?.stop()
  }

  /**
   * #7601 — the live containerized sessions the liveness poll should inspect.
   *
   * A target is included only when its provider exposes the #7599 vanish-surface
   * contract (`notifyContainerVanished`) AND currently holds a container id.
   * The feature-detect is the gate, not a hard-coded provider list: `docker-byok`
   * advertised `containerized` without the surface until #7600 wired it, and was
   * excluded here by exactly that check — no enumeration change was needed. A session tearing down is skipped (its
   * container is being removed deliberately). An environment with no sessions
   * contributes no target, so nothing is inspected for it — the #7601 negative
   * control falls out of this enumeration rather than a separate check.
   *
   * @returns {Array<{sessionId: string, containerId: string, session: object}>}
   */
  _listContainerLivenessTargets() {
    const targets = []
    for (const [sessionId, entry] of this._sessions) {
      if (!entry || entry._destroying) continue
      const session = entry.session
      if (!session || typeof session.notifyContainerVanished !== 'function') continue
      // The LIVE container id lives on the provider (mutated at runtime when it
      // owns the container); the persisted `entry.containerId` is null for a
      // per-session `--rm` container, so read the provider's.
      const containerId = session._containerId
      if (!containerId) continue
      targets.push({ sessionId, containerId, session })
    }
    return targets
  }

  /**
   * #7602 — fan a recovery edge across every live session bound to `envId`, for a
   * container chroxy itself just brought back (`EnvironmentManager.restart()`,
   * which has already awaited `docker restart` and set `status: 'running'`).
   *
   * The #7601 fast-path was asymmetric without this: a Control Room restart
   * surfaced CONTAINER_VANISHED on every bound session IMMEDIATELY, but the
   * matching re-attach waited up to a full poll interval. That is not only slow
   * on the one trigger whose container is most certainly back — it leaves the
   * vanish latch SET for up to 30s, so a genuine second vanish inside that window
   * would find the latch armed and surface NOTHING. Clearing the latch promptly
   * is what makes the next real vanish visible again.
   *
   * MUST run AFTER the vanish fan-out for the same event: the edge is defined as
   * `clearContainerVanished()` actually flipping the latch, so a session whose
   * vanish has not been surfaced yet correctly contributes no edge, and a session
   * that never vanished is skipped rather than gratuitously re-resolved.
   *
   * Reads `_sessions` filtered by `environmentId` rather than the environment's
   * own `env.sessions` roster — deliberately the SAME source
   * `_listContainerLivenessTargets` reads, so the two paths that can produce a
   * recovery edge cannot disagree about who is in the environment.
   *
   * #7621 — that agreement is with the POLL. It is a DISAGREEMENT with the fan-out
   * this method is ordered directly behind: `WsServer._surfaceContainerVanishedForEnvironment`
   * arms the latch from `env.sessions`, and this clears it from `_sessions`. An
   * edge therefore exists only for a session in BOTH rosters, and the two
   * divergences are not equally harmless:
   *
   *   - in `_sessions` but NOT in `env.sessions` → armed by nothing, so there is
   *     no latch to clear and no edge. Costs latency only: the 30s poll reads
   *     this same roster and still reaches it.
   *   - in `env.sessions` but the entry is tagged with a different env (or null)
   *     → armed here and NOT cleared by this fast path, so the latch stays SET
   *     until the next poll tick. The latch is idempotent, so a genuine second
   *     vanish inside that window surfaces NOTHING. Worse than the first mode,
   *     but bounded the same way and not permanent: `_listContainerLivenessTargets`
   *     carries no `environmentId` filter, so the poll reaches a mis-tagged
   *     session this method cannot, and one tick clears it.
   *
   * #7552's `addSession`/`removeSession` tagging is what keeps the two rosters in
   * sync, which is why the second mode is a dependency rather than a live bug.
   * Both modes are pinned by tests — which set the two rosters directly and so
   * document the coupling; they do NOT exercise that tagging and would not catch
   * a regression in it.
   *
   * @param {string} envId
   * @param {string} [reason] the emitting event, for the log line
   * @returns {number} how many sessions were re-attached
   */
  reattachEnvironmentSessions(envId, reason = 'environment_restarted') {
    // No `!envId` guard: `entry.environmentId` is normalised to a non-empty
    // string or null at create time, so a blank/undefined `envId` matches no
    // entry and the filter below already makes this a no-op. A separate
    // emptiness check could not be made to fail — docs/false-safety-guards.md.
    let reattached = 0
    for (const [sessionId, entry] of [...this._sessions]) {
      // No `_destroying` filter here on purpose: `_reattachEnvironmentBoundSession`
      // already owns that gate, and a second copy of it could not be made to fail
      // independently — see docs/false-safety-guards.md.
      if (!entry || entry.environmentId !== envId) continue
      const session = entry.session
      try {
        // The edge, synthesised exactly as the poll observes it.
        if (session?.clearContainerVanished?.() !== true) continue
        const outcome = this._reattachEnvironmentBoundSession(sessionId)
        if (outcome.reattached) reattached++
        log.info(`[${reason}] re-attach for session ${sessionId} in env ${envId}: ${outcome.reason}`)
      } catch (err) {
        // Contained per session: one throwing provider must not strand the rest.
        log.warn(`[${reason}] re-attach failed for session ${sessionId}: ${err?.message || err}`)
      }
    }
    return reattached
  }

  /**
   * #7602 — the LIVE analogue of `_resolveRestoredContainerBinding`: re-affirm a
   * running env-bound session's container binding when the liveness poll reports
   * that container running again, so the next turn resumes inside it.
   *
   * Reconnect is BEST-EFFORT and sits strictly ON TOP of #7599's non-negotiable
   * fail-visible surface. The vanish has already been surfaced by the time this
   * runs; nothing here can make a session quietly resume something it should not,
   * because the only mutation it can produce is a re-affirmation of the binding
   * the session already has. Every refusal below leaves `_containerId` exactly as
   * it was — never nulled (the #7561 trap: a null id reads as `_containerOwned`
   * and spawns a fresh default `node:22-slim`), never repointed.
   *
   * The gate order, and why each case lands where it does:
   *
   *   1. No `reattachContainer` on the provider → SILENT no-op. Feature-detect,
   *      not a provider allow-list, exactly as #7601 gates the poll on
   *      `notifyContainerVanished`. `DockerSession` (always self-owned `--rm`)
   *      and `DockerByokSession` (whose whole re-attach is the readiness restore
   *      inside its own `clearContainerVanished`, #7600) are excluded by this
   *      and need no entry in any list here.
   *   2. No `entry.environmentId` → SILENT no-op: TERMINAL by classification.
   *      A session-owned `--rm` container and a bare-`containerId` session have
   *      no environment to re-resolve against and no registry that could vouch
   *      for the container; #7599's error is the whole story for them, and a
   *      second error would be noise on a case that is working as designed.
   *   3. Anything past that which cannot be confirmed — environments disabled,
   *      `getContainerInfo` refusing (`status !== 'running'`, `destroying`), no
   *      container on the environment, or an id that DIFFERS from the session's
   *      — is a REFUSAL: one visible `ENVIRONMENT_UNAVAILABLE` session error and
   *      no rebind. The differing-id case is the important one: it means the
   *      environment's container was REBUILT, so it carries none of this
   *      session's in-container state, and re-pointing at it would resume the
   *      conversation as a silently blank one.
   *
   * The refusal emits at most once per vanish because it can only be reached
   * from the poll's recovery EDGE (see ContainerLivenessMonitor._tick) — the
   * latch transitions once, so a permanently-refusing environment produces one
   * error, not one every 30s.
   *
   * `env.sessions` is deliberately untouched: the session never left the
   * environment, so `addSession`/`removeSession` symmetry — and with it the
   * #7562 destroy guard's truthfulness — is preserved by not participating.
   *
   * @param {string} sessionId
   * @returns {{reattached: boolean, reason: string}}
   * @private
   */
  _reattachEnvironmentBoundSession(sessionId) {
    const entry = this._sessions.get(sessionId)
    if (!entry || entry._destroying) return { reattached: false, reason: 'session_gone' }
    const session = entry.session
    if (!session || session._destroying) return { reattached: false, reason: 'session_gone' }
    if (typeof session.reattachContainer !== 'function') {
      return { reattached: false, reason: 'provider_unsupported' }
    }

    const environmentId = typeof entry.environmentId === 'string' && entry.environmentId.length > 0
      ? entry.environmentId
      : null
    if (!environmentId) return { reattached: false, reason: 'not_environment_bound' }

    const refuse = (reason, detail) => {
      log.warn(`Session ${sessionId}: refusing to re-attach to environment "${environmentId}" — ${detail}`)
      session.emit('error', {
        code: 'ENVIRONMENT_UNAVAILABLE',
        message: `This session's container environment cannot be re-entered: ${detail}. ` +
          `The session stays bound to its original container and will not be resumed elsewhere.`,
      })
      return { reattached: false, reason }
    }

    if (!this._environmentManager || typeof this._environmentManager.getContainerInfo !== 'function') {
      return refuse('environments_disabled', 'container environments are not enabled on this server')
    }

    let info
    try {
      info = this._environmentManager.getContainerInfo(environmentId)
    } catch (err) {
      // Covers "no such environment" and "not running (status: stopped | error |
      // destroying)" alike — getContainerInfo throws for each.
      return refuse('environment_unavailable', err?.message || String(err))
    }
    // LOAD-BEARING, and the reason teardown is checked ONCE at the top: the call
    // above is SYNCHRONOUS, so this whole method runs as one uninterrupted block
    // from those checks through `reattachContainer` below. If `getContainerInfo`
    // ever becomes async (a remote backend, say), `entry._destroying` /
    // `session._destroying` must be re-taken AFTER the await — a destroy landing
    // in that gap would emit 'error' on a session whose listeners are already
    // gone, and Node throws on an unhandled 'error'.
    if (!info || typeof info.containerId !== 'string' || info.containerId.length === 0) {
      return refuse('no_container', 'the environment reports no container')
    }
    if (info.containerId !== session._containerId) {
      return refuse(
        'container_replaced',
        `the environment now runs a different container (${info.containerId.slice(0, 12)}), ` +
        `not the one this session was created in (${String(session._containerId).slice(0, 12)})`,
      )
    }

    if (!session.reattachContainer(info)) {
      return refuse('provider_refused', 'the session provider refused the binding')
    }
    log.info(`Session ${sessionId} re-attached to environment "${environmentId}" container ${info.containerId.slice(0, 12)}`)
    return { reattached: true, reason: 'ok' }
  }

  getSessionCost(sessionId) {
    return this._costBudget.getSessionCost(sessionId)
  }

  getTotalCost() {
    return this._costBudget.getTotalCost()
  }

  getCostBudget() {
    return this._costBudget.getBudget()
  }

  isBudgetPaused(sessionId) {
    return this._costBudget.isPaused(sessionId)
  }

  resumeBudget(sessionId) {
    this._costBudget.resume(sessionId)
    this._schedulePersist()
    log.info(`Budget pause overridden for session ${sessionId}`)
  }

  getCostByModel() {
    return this._costBudget.getCostByModel()
  }

  getSpendRate() {
    return this._costBudget.getSpendRate()
  }
}
