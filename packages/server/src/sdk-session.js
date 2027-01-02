import { assistantResponseText, sdkDeclarationEligible } from './assistant-response.js'
import { query, forkSession } from '@anthropic-ai/claude-agent-sdk'
import { claudeConfigDir } from './utils/claude-config-dir.js'
import { claudeSettingSourcesFor, projectSettingsAllowedAsync, projectSettingsDecidedWithoutScan } from './claude-setting-sources.js'
import { performance } from 'node:perf_hooks'
import { CLAUDE_BINARY_CANDIDATES, resolveClaudeBinary } from './utils/claude-binary.js'
import { labelBinarySpawnFailure } from './utils/verify-binary.js'
import { sdkClaudeCodeVersion, CLAUDE_SDK_MIN_CLI_VERSION } from './utils/agent-sdk-version.js'
import { CLAUDE_SDK_CUSTOMIZATION } from './provider-customization.js'
import { updateModels, saveModelsCache, updateContextWindow, getModels, getRosterModelRow, ALLOWED_MODEL_IDS } from './models.js'
import { isWellFormedThinkingLevel, resolveThinkingLevels, LEGACY_DEFAULT_THINKING_LEVEL } from '@chroxy/protocol'
import { effortRoster, annotateSupportedModels } from './claude-model-refresh.js'
import { CLAUDE_FALLBACK_MODELS, claudeModelMetadata } from './claude-model-catalog.js'
import { BaseSession, buildBaseSessionOpts, reportInputAdmission, spawnRefusalAdmission, NOT_ADMITTED_ADMISSION } from './base-session.js'
import { buildBackgroundStopFollowupText, BACKGROUND_STOP_FOLLOWUP_ID_PREFIX } from './background-stop-followup.js'
import { normalizeSdkModelUsage } from './usage-normalize.js'
import { buildContentBlocks } from './content-blocks.js'
import { MessageTransformPipeline } from './message-transform.js'
import { emitToolResults } from './tool-result.js'
import {
  parseBackgroundShellId,
  parseBackgroundShellOutputPath,
  isRunInBackgroundInput,
  parseBashOutputShellId,
} from './background-shells.js'
import { buildToolStartData, extractToolInputSemantics, parseCompactBoundaryMeta, formatCompactBoundaryContent, formatStatusContent } from './claude-stream-parser.js'
import { createLogger, loggerForSession } from './logger.js'
import { PermissionManager, wirePermissionManager } from './permission-manager.js'
import { formatBytes } from './utils/format-bytes.js'
import { formatIdleDuration } from './session-timeout-manager.js'
import { detectThinkingKeyword } from './detect-thinking-keyword.js'
import { BILLING_CLASSES, isProgrammaticCreditEra } from './billing-class.js'
import { CLAUDE_LOGIN_COMMAND, CLAUDE_CONTAINER_CREDENTIAL_ADVICE } from './utils/claude-login-command.js'
import { CLAUDE_LOGIN_KINDS, apiKeyLoginAuth, cleanLabel, getClaudeLoginKind, refreshClaudeLoginKind } from './claude-login-kind.js'
import { isRunningInContainer } from './bind-host.js'
import { buildSpawnEnv } from './utils/spawn-env.js'
import { ClaudeApiKeyRouteError, assertClaudeUsesApiKey, buildClaudeApiKeyRouteEnv, createKeyedClaudeSpawn, requireStoredAnthropicKey, resolveStoredAnthropicKey } from './utils/claude-api-key-route.js'
import { classifyAuthCause } from './utils/auth-cause.js'
import { turnOutcomeField, outcomeFromSdkResult } from './turn-outcome.js'

const log = createLogger('sdk')

/**
 * #8700: the `value` the Agent SDK's `supportedModels()` gives the row for the
 * CLI's own default model — what a session with no model of its own runs. A
 * model alias, unrelated to the thinking level that happens to share the word.
 */
const SDK_DEFAULT_MODEL_ALIAS = 'default'

// #8223: an authentication failure is surfaced with this code so the clients can
// render a "sign in" card instead of a raw error line. Same wire code claude-tui
// emits (claude-tui/pty-driver.js AUTH_REQUIRED_CODE) — kept as a local literal
// because that module resolves the claude binary at import time, which this one
// must not do.
const AUTH_REQUIRED_CODE = 'AUTH_REQUIRED'
// The SDK reads credentials from ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN or a
// prior `claude auth login`, and nothing at the point of failure says which one
// this host meant to use — so the message covers both.
const AUTH_REQUIRED_MESSAGE = `Claude authentication failed on this host. If you use a Claude subscription, run \`${CLAUDE_LOGIN_COMMAND}\` in a terminal on the host; if you use an API key, check ANTHROPIC_API_KEY. Then retry.`
// A containerised session has no login command to run (see
// DockerSdkSession.preflight): its credentials are the container's env.
// #8235: the daemon itself runs in the Docker image, where the host-login advice
// above cannot be followed. Used for the no-explicit-credential causes only.
const AUTH_REQUIRED_IN_IMAGE_MESSAGE = `Claude authentication failed inside this container: no working Claude credential was found. To fix it, ${CLAUDE_CONTAINER_CREDENTIAL_ADVICE}. Then retry.`

/** #8235: the missing-credential hint, worded for the Docker image when running in it. */
function credentialHint() {
  return isRunningInContainer()
    ? CLAUDE_CONTAINER_CREDENTIAL_ADVICE
    : `run \`${CLAUDE_LOGIN_COMMAND}\` or set ANTHROPIC_API_KEY`
}
const AUTH_REQUIRED_CONTAINER_MESSAGE = 'Claude authentication failed inside the session container. Check that ANTHROPIC_API_KEY is set for it, then retry.'
// #8273: the session authenticates with ANTHROPIC_API_KEY, so a host login is not
// the fix. Never interpolates the key.
const AUTH_REQUIRED_API_KEY_MESSAGE = 'Claude authentication failed: the Anthropic API key (ANTHROPIC_API_KEY) was rejected. Check that it is correct and still active, or replace it, then retry.'
// #9747: the session was created on the stored-key connection.
const AUTH_REQUIRED_STORED_KEY_MESSAGE = "Claude authentication failed: Anthropic rejected the API key in Chroxy's credential store. Check in the Claude Console that it is still active, or save a new key in Settings, then retry."
// #8970: the other mechanisms a session can authenticate through. "Log in" is the
// wrong advice for each of them, and none of these messages carries a value.
const AUTH_REQUIRED_BEDROCK_MESSAGE = 'Claude authentication failed through Amazon Bedrock (CLAUDE_CODE_USE_BEDROCK is set). Check the AWS credentials, profile and region this host uses, refresh an expired AWS SSO session if you use one, and confirm the Bedrock model is enabled for the account, then retry.'
const AUTH_REQUIRED_VERTEX_MESSAGE = 'Claude authentication failed through Google Vertex AI (CLAUDE_CODE_USE_VERTEX is set). Check the Google Cloud credentials, project and region this host uses (for example re-run gcloud auth application-default login), and confirm the Claude model is enabled in Vertex AI, then retry.'
const AUTH_REQUIRED_AUTH_TOKEN_MESSAGE = 'Claude authentication failed: the bearer token (ANTHROPIC_AUTH_TOKEN) was rejected. Check that it is correct, unexpired and accepted by the endpoint it is sent to, then retry.'
const AUTH_REQUIRED_API_KEY_HELPER_MESSAGE = 'Claude authentication failed: the key returned by the apiKeyHelper in your Claude settings was rejected, or the helper failed to run. Run the helper yourself to check that it prints a valid, current key, then retry.'

/**
 * Manages a Claude Code session using the Agent SDK.
 *
 * Same EventEmitter interface as CliSession so SessionManager and WsServer
 * work identically regardless of which session type is in use.
 *
 * Key advantages over CliSession:
 *   - In-process permission handling via canUseTool (no HTTP hook pipeline)
 *   - setModel/setPermissionMode work live without process restart
 *   - One query() call per user message, SDK manages conversation state
 *
 * Events emitted (identical to CliSession):
 *   ready        { sessionId, model, tools }
 *   stream_start { messageId }
 *   stream_delta { messageId, delta }
 *   stream_end   { messageId }
 *   message      { type, content, timestamp }
 *   tool_start   { messageId, tool, input }
 *   result       { cost, duration, usage, sessionId }
 *   error        { message }
 *   permission_request { requestId, tool, description, input }
 *   user_question      { toolUseId, questions }
 *   agent_spawned      { toolUseId, description, startedAt }
 *   agent_completed    { toolUseId }
 *   tool_result        { toolUseId, result, truncated }
 */

// Default max accumulated size for tool_use input (~256KB)
const DEFAULT_MAX_TOOL_INPUT_LENGTH = 262144
// #5936 (epic #5935): the mid-turn follow-up queue moved to BaseSession's shared
// `_outgoingQueue` (capped at OUTGOING_QUEUE_MAX), so both SDK and CLI now QUEUE
// send-while-busy follow-ups and flush them FIFO on `result` — replacing the
// SDK's old `_pendingInput` (cap 3, #5711) and the CLI's "Already processing a
// message" reject with one consistent queue → flush-on-complete behaviour.

// Marker stamped on a proc the first time _attachSidecarProcessListeners()
// wires its default listeners (#3504 review).  Subsequent calls on the same
// proc short-circuit instead of attaching duplicate listeners — without this
// guard a re-wiring caller (resume/reconnect path, future K8s session class
// re-spawning into the same proc) would emit N copies of every warn-log.
// Symbol-keyed so it cannot collide with consumer code or test stubs.
const SIDECAR_LISTENERS_ATTACHED = Symbol('sdk-session.sidecarListenersAttached')

// #10082: the system messages a superseded turn's loop still handles (see
// `supersededPassesThrough`); every other message of its query but the result is
// dropped, as a stall-ended turn's is.
const SUPERSEDED_TURN_SYSTEM_SUBTYPES = new Set(['init', 'task_started', 'task_notification', 'task_updated'])

// Cumulative byte threshold for escalating stdin_dropped to error (#3506).
// Defaults to 10 MiB — equivalent to ten full pre-dial-cap chunks.  Once the
// running total of dropped bytes meets or exceeds this, a single error log
// is emitted (one-shot per crossing) so operators triaging "why did my
// prompt vanish?" get a loud signal even on a flood of small drops.
export const STDIN_DROPPED_BYTES_ERROR_THRESHOLD = 10 * 1024 * 1024

// Drop-count cadence for re-escalating stdin_dropped to error (#3506).
// In addition to the byte threshold, every Nth drop event is logged at error
// level so a stream of zero-byte / unknown-size drops still raises a loud
// signal.  Set to 10 to balance signal-to-noise.
export const STDIN_DROPPED_ESCALATION_EVERY_N = 10

// Minimum interval between refused-sendMessage warn logs (#3575).
// PR #3560 (#3539) added a warn on every refused sendMessage when
// `_stdinForwardingDisabled` is latched, but a stuck client retrying in a
// hot loop floods operator logs with the same line. The per-call `error`
// event still fires every time so client UI feedback is unaffected — only
// the log line is gated. 30s balances visibility ("the session is still
// stuck") with noise control.
export const REFUSED_SENDMESSAGE_WARN_INTERVAL_MS = 30 * 1000

// #8300: the text Claude Code writes into a tool_result when IT cancelled the
// tool call — the turn had no permission/hook channel left — rather than
// relaying a decision from this session's PermissionManager. A decision made
// here always reaches the CLI with chroxy's own reason text, so a tool_result
// that starts with one of these can only mean the control channel was gone
// (stdin closed under the CLI, or its permission request stream aborted). The
// second prefix is the Approve-mode spelling (`canUseTool` could not be asked:
// "Tool permission request failed: AbortError: Stream closed"). Matched by
// prefix; the CLI appends nothing stable after the sentence.
export const SDK_TOOL_CANCELLED_PREFIXES = [
  "The user doesn't want to take this action right now.",
  'Tool permission request failed:',
]

// #8936: the sentences Claude Code writes into the error tool_result of a tool
// that was refused. They address the model ("STOP what you are doing and wait
// for the user to tell you how to proceed"), so they are never shown to the
// user. A refusal this session decided is recognised by its tool_use id, not by
// this wording (the CLI has several spellings and changes them); the prefixes
// are only the fallback for a refusal block with no decision on record, and the
// check that makes an unexpected spelling visible in the log.
export const SDK_TOOL_REJECTED_PREFIXES = [
  "The user doesn't want to proceed with this tool use.",
  'Permission for this tool use was denied.',
  'Permission for this action has been denied.',
]

// Shown when a refusal is recognised but no decision of this session carries a
// sentence of its own (a refusal the CLI made from its own settings).
export const SDK_DENIED_FALLBACK_TEXT = 'Tool use was denied.'

/**
 * #8936: is this tool_result text one of Claude Code's model-facing refusals?
 * @param {unknown} text
 * @returns {boolean}
 */
export function isSdkToolRejectionText(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trimStart()
  return SDK_TOOL_REJECTED_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

/**
 * #8300: does this tool_result text mean Claude Code cancelled the tool call
 * itself, without consulting chroxy's permission pipeline?
 * @param {unknown} text
 * @returns {boolean}
 */
export function isSdkToolCancellationText(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trimStart()
  return SDK_TOOL_CANCELLED_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

/**
 * #7376: did the Claude CLI process die under the query (a crash or an external
 * kill) rather than the query ending on its own? Distinct from
 * {@link isQueryCloseError}, which is a DELIBERATE close.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isProcessExitError(err) {
  if (!err) return false
  const text = typeof err.message === 'string' ? err.message : String(err)
  // The SDK transport's two shapes for a CLI process that died under the query
  // (sdk.mjs: `Claude Code process exited with code ${code}` and
  // `Claude Code process terminated by signal ${signal}`), ANCHORED to the start
  // of the message so an unrelated error that merely mentions a subprocess
  // exiting ("subprocess exited with code 1", "the Claude Code process exited
  // with code 1 in the hook") is not read as the CLI dying. A CLI that exits 1
  // on an API or auth failure is still a process exit, and is labelled one.
  return /^Claude Code process (?:exited with code -?\d+|terminated by signal SIG[A-Z0-9]+)\b/.test(text)
}

/**
 * #8300: is this the error the SDK's generator throws after the session
 * itself closed the query (`Query.close()` aborts the transport and kills the
 * CLI)? Only these are swallowed after a deliberate close; anything else is
 * still a turn failure and is surfaced.
 * @param {unknown} err
 * @returns {boolean}
 */
function isQueryCloseError(err) {
  if (!err) return false
  if (err.name === 'AbortError') return true
  const text = typeof err.message === 'string' ? err.message : String(err)
  // The SDK's own shapes for a close: "… aborted …" from the abort controller,
  // and the transport's "terminated by signal SIGTERM/SIGKILL" from the kill
  // close() sends. A nonzero "process exited with code N" is a crash, never a
  // close, and stays surfaced even after a deliberate close.
  return /\baborted?\b|terminated by signal SIG(TERM|KILL)\b/i.test(text)
}

/**
 * #8300/#8302: is this a `task_updated` `patch.status` that closes the task?
 * One predicate for the two sites that care (the live roster and the shell
 * tracker), so they cannot disagree about which statuses are terminal.
 * @param {unknown} status
 * @returns {boolean}
 */
function isTerminalTaskStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'killed'
}

/**
 * Flatten a tool_result block's content to its text, the same way
 * `emitToolResults` (tool-result.js) does, so a pattern match over the text
 * sees the same string whether the CLI sent a string or a block array.
 * @param {object} block - a `tool_result` content block
 * @returns {string}
 */
function toolResultText(block) {
  if (typeof block?.content === 'string') return block.content
  if (Array.isArray(block?.content)) {
    return block.content
      .filter((b) => b?.type === 'text')
      .map((b) => b.text)
      .join('\n')
  }
  return ''
}

export class SdkSession extends BaseSession {
  static canonicalAssistantResponses = true
  static declarationTurnOwnership = true

  // #5858: marks this as a Claude-family provider — the single source of truth
  // for `isClaudeProvider()` (drives the createSession soft-fallback for stale
  // model ids + the shared models registry). Docker subclasses inherit it.
  static claudeFamily = true

  // #9912: runs Claude Code, which treats a `/model <id>` prompt as a local
  // switch for one process. The input handler applies it to the session instead
  // (model-command.js). Docker subclasses inherit it.
  static nativeModelCommand = true

  static get customizationDescriptor() {
    return CLAUDE_SDK_CUSTOMIZATION
  }

  // #6769: cap on how long the end-of-turn getContextUsage() control request
  // may delay the `result` broadcast. The CLI answers in milliseconds when
  // alive; the cap only bites when the process is already shutting down —
  // in which case the snapshot is skipped and the result emits without it.
  static CONTEXT_USAGE_SNAPSHOT_TIMEOUT_MS = 2000

  // #8300: how long a zero-turn `result` is held before it is taken as the
  // prompt's own. On `--resume`, Claude Code first replays an orphaned
  // background task (a shell or subagent that was still running when the
  // previous turn's process exited) as its own zero-cost turn: `init` →
  // `result` with `num_turns: 0` → a second `init` for the real prompt, about
  // 20–80 ms later. That first result must not end the turn (ending the input
  // there is exactly the lost-channel bug). A real prompt that produces no
  // assistant turn is the other reading of the same message, and the CLI then
  // just waits on stdin — so the held result is confirmed by the next `init`
  // or, failing that, taken as the real one when this window elapses.
  static ORPHAN_NOTICE_CONFIRM_MS = 2000

  /**
   * Human-readable label shown in the startup banner and anywhere else the
   * server needs to name this provider (#2953). Each provider owns its own
   * display name so `server-cli.js` no longer has to maintain a hardcoded
   * `PROVIDER_LABELS` map that drifts every time a new provider lands.
   */
  static get displayLabel() {
    return 'Claude Code (SDK)'
  }

  /**
   * Root data directory for this provider (#2965).
   * Consumers (conversation-scanner, ws-file-ops) use this to locate
   * provider-specific subdirs (projects/, agents/, commands/) without
   * hardcoding the path.
   */
  static get dataDir() {
    return claudeConfigDir()
  }

  static get capabilities() {
    return {
      permissions: true,
      inProcessPermissions: true,
      // #7825: Auto installs an SDK PreToolUse callback that routes every tool
      // through PermissionManager. Benign calls short-circuit immediately;
      // protected paths reach the shared interactive floor.
      permissionFloor: true,
      autoPermissionMode: true,
      modelSwitch: true,
      permissionModeSwitch: true,
      // #5609: SDK applies a mid-turn switch to 'auto' in-process (clears
      // rules + auto-resolves pending prompts at the next tool check) without
      // killing the turn. Declared false so the capability matrix is uniform —
      // CliSession is the only provider where the auto-switch is destructive.
      interruptsTurnOnAutoSwitch: false,
      // #8153: was `false` since the provider adapter's introduction (#583),
      // stale even then — `_sdkPermissionMode()` has always passed `'plan'`
      // straight through as the SDK's own native `PermissionMode`, which
      // query() forwards as a literal `--permission-mode plan` flag to the
      // same `claude` CLI binary CliSession spawns (query() execs
      // `pathToClaudeCodeExecutable`, #7986) — same binary, same read-only
      // enforcement, same EnterPlanMode/ExitPlanMode tool-use protocol. The
      // only missing piece was event wiring (now added in
      // _handleToolUseBlock + the 'result' case in _callQuery), not a
      // structural gap, so the capability is now `true` to match reality.
      planMode: true,
      resume: true,
      terminal: false,
      thinkingLevel: true,
      // #8700: true where `thinking_level_changed` carries `effective`, the
      // level the provider REPORTS it applied. SdkSession reads it from Claude
      // Code (`get_settings` → `applied.effort`) at the start of every turn; a
      // client shows it beside the picker, or "unknown" while it is null.
      // Every other provider declares false: no report, so no readout.
      thinkingLevelEffective: true,
      // #7725: true ONLY where the SERVER escalates on the magic keywords
      // ("think" / "think hard" / "ultrathink" …). SdkSession is the sole
      // importer of detect-thinking-keyword.js — it maps a detected keyword to
      // a per-turn maxThinkingTokens budget in _callQuery. Every other provider
      // declares false: the keyword is just prose to them, so a client that
      // highlighted it there would promise an escalation that never happens.
      // Separate from `thinkingLevel` on purpose — a provider can accept a
      // reasoning-effort dropdown without honouring the Claude-only keywords.
      thinkingKeywords: true,
      // #3932: explicit `streaming` so the capability matrix is uniform across
      // providers — claude-tui sets this to false (deliver-on-complete), all
      // others stream incremental deltas via stream_delta during a turn.
      streaming: true,
      // #6888: true when an operator's free-text deny reason (PermissionPrompt's
      // "sent with Deny" textarea) actually reaches the agent. The in-process
      // PermissionManager path feeds it back as the tool's denial message
      // (permission-manager.js buildDenyMessage) on the very next turn — the SDK
      // honors this end to end. Gates the dashboard's deny-reason affordance so
      // it isn't shown on providers that silently drop it (legacy-CLI, codex).
      denyReason: true,
      // #3209/#3246: SDK rebuilds systemPrompt.append on every turn
      // (see sdk-session.js#_callQuery), so a runtime toggle of
      // _activeManualSkills + _loadSkills() takes effect on the next
      // user message. Subprocess providers don't get this for free —
      // they snapshot the skills text at session start.
      skillToggle: true,
      // #6767: the SDK can fork/truncate a resumed conversation to a message
      // boundary (`forkSession({ upToMessageId })`), so a checkpoint restore
      // can branch the conversation ('conversation' / 'both' modes), not just
      // the files. Advertised so the checkpoint UI enables the "Conversation"
      // restore-mode option only where the server can actually honor it.
      // DockerSdkSession overrides this to false — see the instance-level
      // `supportsConversationFork` getter (transcript lives in-container).
      conversationFork: true,
      // #8301: the provider-neutral turn-input seam. `sendMessage` dispatches when
      // idle, queues via `enqueueOutgoingMessage` when busy (flushed at turn end,
      // cleared by `interrupt()`), and reports admission through
      // `onInputAdmission` — so a daemon-authored line (the CI-completion wake)
      // can travel it as an ordinary user turn. session-wake.js gates on this with
      // strict `=== true`; absent means NOT supported. Never duck-typed.
      daemonTurnInput: true,
    }
  }

  /**
   * Custom event names this provider emits beyond the BaseSession defaults.
   *
   * #3544: `stdin_dropped_totals` carries the cumulative running total of
   * bytes dropped at the SidecarProcess pre-dial cap so operators (mobile
   * users, dashboard-only operators) who can't tail the server log still
   * see how much input has been silently lost. SessionManager forwards
   * customEvents as transient session_events — they aren't recorded in
   * history and aren't replayed on reconnect, but the cumulative counters
   * are session-lifetime so a fresh emit on the next drop re-publishes
   * the running total.
   *
   * #7346: `tool_input_delta` delivers the SANITIZED full tool input as
   * a single chunk from `_handleToolUseBlock`, once the full
   * assistant-message `block.input` is known — mirroring
   * byok-session.js's wire shape/client handler exactly. Per #8135
   * (review), this does NOT stream raw per-chunk `input_json_delta`
   * partials the way BYOK does — the Agent SDK's `stream_event` does
   * carry those (same `includePartialMessages: true` config CliSession
   * reads), but a secret can straddle chunk boundaries and mid-stream
   * partial JSON can't be run through the sanitizer, so this only ever
   * emits once, already-safe. Listing it here is what makes
   * `session-manager.js`'s `_wireSessionEvents` bridge the emit onto the
   * `session_event` channel at all.
   *
   * @returns {string[]}
   */
  static get customEvents() {
    return ['stdin_dropped_totals', 'tool_input_delta']
  }

  /**
   * #8301: with stdin forwarding latched off, `sendMessage` emits a
   * user-visible `stdin_disabled` error AND silently discards the user's own
   * queued follow-ups (`clearOutgoingQueue({ emit: false })`). A daemon wake
   * must not trigger either.
   *
   * @returns {string|null}
   */
  daemonTurnRefusal() {
    return this._stdinForwardingDisabled ? 'stdin-disabled' : null
  }

  /**
   * #9808: each turn is one `query()` whose CLI process ends with the turn, so a
   * background subagent or shell cannot outlive it (the turn's end stops them).
   * Read by `BaseSession._buildSystemPrompt` to tell the model so.
   */
  static get backgroundWorkEndsWithTurn() {
    return true
  }

  /**
   * #9808: the manager's half of the follow-up. Called with
   * `{ text, messageId, stillWanted }` once a turn has fully ended after stopping
   * background work; it routes `text` through the daemon turn-input seam. Unset
   * (a session built outside a manager, or the switch off) means no follow-up.
   *
   * @param {((request: { text: string, messageId: string, stillWanted: () => boolean }) => void)|null} handler
   */
  setBackgroundStopFollowupHandler(handler) {
    this._backgroundStopFollowupHandler = typeof handler === 'function' ? handler : null
  }

  /**
   * #9808: asked at a turn's START whether something else (a TurnDriver:
   * scheduler, orchestration, build) is driving the session. A driver releases
   * the session when the turn's result arrives, BEFORE the end-of-turn code
   * offers a follow-up, so "driven" must be read where the turn starts.
   *
   * @param {(() => boolean)|null} probe
   */
  setTurnDrivenProbe(probe) {
    this._turnDrivenProbe = typeof probe === 'function' ? probe : null
  }

  _probeTurnDriven() {
    try {
      return this._turnDrivenProbe ? this._turnDrivenProbe() === true : false
    } catch {
      // Cannot tell: not a reason to speak into the session.
      return true
    }
  }

  /**
   * #9808: true while the last turn ended with background work stopped and no
   * turn has started since. The session list reads it.
   */
  get backgroundStoppedWithTurn() {
    return this._backgroundStoppedWithTurn !== null
  }

  /** Bounded: a queued follow-up cleared by Stop never reports back, so the set cannot grow without limit. */
  _rememberFollowupId(messageId) {
    this._followupMessageIds.add(messageId)
    while (this._followupMessageIds.size > 4) {
      this._followupMessageIds.delete(this._followupMessageIds.values().next().value)
    }
  }

  /** The ids minted for the turns this session asked for; see `_offerBackgroundStopFollowup`. */
  _takeFollowupMessageId(clientMessageId) {
    return typeof clientMessageId === 'string' && this._followupMessageIds.delete(clientMessageId)
  }

  /**
   * #10069: a newer turn has claimed the session (set busy) since turn `turnSeq`
   * started, even if it is still verifying its folder and has no token of its own yet.
   * `_claimOwner` is the claim holding the session; a claim that never became a
   * turn (refused, stopped, destroyed) hands it back, so the older turn is then
   * not superseded and does its own cleanup.
   */
  _isTurnSuperseded(turnSeq) {
    return this._turnSeq !== turnSeq || this._claimOwner !== turnSeq
  }

  /**
   * #10071: a send is still verifying its folder and can still become the turn: no
   * turn has been admitted since it claimed the session. One that another admission
   * has overtaken will be refused when its verification resolves, so it is not what
   * a Stop stops, and it does not hold busy or the queue for anyone.
   */
  _hasStartingClaim() {
    for (const decision of this._pendingDecisions) {
      if (decision.turnSeqAtClaim === this._turnSeq) return true
    }
    return false
  }

  // #10086: cleanup follows the provisional claim, but a terminal event cannot
  // be discarded until that claim is admitted. Settle synchronously on refusal,
  // before a queued send can claim the session; admission retires the old event.
  _settleTurnTerminal(turnSeq, finish) {
    if (this._destroying || this._turnSeq !== turnSeq || !this._hasStartingClaim()) {
      return finish()
    }
    return new Promise((resolve, reject) => {
      this._pendingTurnTerminals.add({ turnSeq, finish, resolve, reject })
    })
  }

  _flushTurnTerminals() {
    const finishing = []
    for (const pending of this._pendingTurnTerminals) {
      if (!this._destroying && this._turnSeq === pending.turnSeq && this._hasStartingClaim()) continue
      this._pendingTurnTerminals.delete(pending)
      try {
        const finished = pending.finish()
        pending.resolve(finished)
        finishing.push(finished)
      } catch (err) {
        pending.reject(err)
      }
    }
    if (finishing.length) return Promise.allSettled(finishing)
  }

  /**
   * #9808: ask for ONE daemon-authored turn telling the model what the turn's end
   * stopped. Called once the turn has fully ended; every bound is checked here and
   * again by `stillWanted` when a queued follow-up is about to be dispatched.
   */
  _offerBackgroundStopFollowup({ turnSeq, stopped, endedByUserStop, startedByFollowup, drivenAtStart }) {
    const handler = this._backgroundStopFollowupHandler
    if (!handler || stopped.length === 0) return
    // A turn this follow-up started gets no follow-up of its own: one in a row.
    // Any other input starts a turn without being in `_followupMessageIds`, which
    // is what returns the allowance.
    // A session something else is driving gets no daemon-authored turn, like the CI wake.
    if (startedByFollowup || endedByUserStop || drivenAtStart || this._destroying || this._turnSeq !== turnSeq) return
    // A person's queued message takes the next turn; the follow-up does not cut in.
    if (this._outgoingQueue.length > 0 || this.hasDequeueInFlight) return
    const text = buildBackgroundStopFollowupText(stopped)
    if (!text) return
    const messageId = `${BACKGROUND_STOP_FOLLOWUP_ID_PREFIX}${Date.now().toString(36)}-${turnSeq}`
    const stillWanted = () => !this._destroying && this._turnSeq === turnSeq
    // Off the finishing turn's stack, as the queue flush is.
    process.nextTick(async () => {
      if (!stillWanted()) return
      this._rememberFollowupId(messageId)
      // The id is spent by the turn it starts. On every path where that turn will
      // not happen (refused now, withdrawn or refused at flush, the handler threw)
      // it is removed again.
      const release = () => { this._followupMessageIds.delete(messageId) }
      try {
        const outcome = await handler({ text, messageId, stillWanted, release })
        if (outcome === 'refused' || outcome === 'rejected' || outcome === 'error' || outcome === 'not-tui' || outcome === 'empty-text') release()
      } catch (err) {
        release()
        ;(this._log || log).warn(`Background-stop follow-up handler threw: ${err?.message || err}`)
      }
    })
  }

  /**
   * #7986 — the exact path `query()` will spawn via `pathToClaudeCodeExecutable`
   * (see the per-turn options builder below). Preflight prefers this over a
   * fresh candidate resolve when a provider exposes it (#6708 defect #3), so
   * the existence/quarantine/provenance/version gates and the real spawn can
   * never diverge onto different binaries. Re-resolves fresh on every access —
   * NOT a frozen module-load const — so a `claude update` after daemon start
   * is picked up on the next session-create.
   */
  static get resolvedBinary() {
    return resolveClaudeBinary()
  }

  // #9747: one session can use the Anthropic key in Chroxy's credential store.
  // Own properties on purpose: DockerSdkSession authenticates inside its
  // container and does not offer the route.
  static agentConnectionRoutes = ['api']
  static agentConnectionCredentialKey = 'ANTHROPIC_API_KEY'
  static resolveAgentConnectionCredential() {
    return resolveStoredAnthropicKey()
  }

  /**
   * Preflight dependency spec used by `chroxy doctor`.
   *
   * SDK mode spawns the user's INSTALLED `claude` binary under the hood via
   * `pathToClaudeCodeExecutable` (#7986) — the desktop bundle does not ship
   * the Agent SDK's own platform binary, and `query()` throws if neither is
   * available. So the same binary check every other claude-family provider
   * runs applies here too, using the shared candidate list.
   *
   * Version floor is a HYBRID, hard-min + soft-advisory pair (#8031),
   * replacing the single hard `minVersion` derived straight from the
   * installed SDK's `claudeCodeVersion` field that #7986 originally shipped.
   * That field is the `claude` CLI build the SDK release was *published
   * alongside* — a pairing, not a genuine minimum — and the CLI's patch
   * number is its release counter, so every SDK bump instantly hard-blocked
   * any `claude` on a release channel that hadn't also updated yet (e.g. npm
   * `stable`, which trails `latest`). Now:
   *   - `minVersion: CLAUDE_SDK_MIN_CLI_VERSION` — a small, hand-raised,
   *     deliberately-conservative constant — is the HARD floor: below it,
   *     preflight still throws `ProviderBinaryVersionError` exactly as before.
   *   - `recommendedVersion: () => sdkClaudeCodeVersion()` — the SDK's own
   *     pairing — is a SOFT floor: below it (but at/above the hard floor),
   *     preflight logs a warning and returns an advisory instead of blocking.
   * A `claude` older than what this SDK build was tested against still gets
   * a `claude update` remediation either way — just a throw below the hard
   * floor, an advisory otherwise. Credentials can come from
   * ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, or a prior `claude login`
   * subscription.
   */
  static get preflight() {
    return {
      label: 'Claude SDK',
      binary: {
        name: 'claude',
        args: ['--version'],
        candidates: CLAUDE_BINARY_CANDIDATES,
        minVersion: CLAUDE_SDK_MIN_CLI_VERSION,
        recommendedVersion: () => sdkClaudeCodeVersion(),
        // #7986 review S2: the Agent SDK spawns `pathToClaudeCodeExecutable`
        // directly via `child_process.spawn`, no shell — a Windows npm shim
        // (`claude.cmd`/`claude.bat`) can never actually run under that. This
        // makes the refusal explicit and unconditional (see isShellShim +
        // ProviderBinaryUnsupportedError in utils/preflight.js) instead of
        // relying on it falling out of the version probe's EINVAL.
        requiresDirectExec: true,
        installHint: 'install Claude Code, or run `claude update` if it is installed — the SDK provider runs your installed claude',
        updateHint: 'run `claude update`',
      },
      credentials: {
        envVars: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
        hint: credentialHint(),
        optional: true,
      },
    }
  }

  /**
   * Resolve runtime auth state for the dashboard (#4769).
   *
   * Tries env vars first; falls back to the on-disk `claude login` OAuth
   * probe so the dashboard reports ready when the user has logged in via
   * subscription without exporting a key. Without the probe the dashboard
   * would lie about ready=true after #3674.
   *
   * @param {NodeJS.ProcessEnv} env
   * @param {{ hasClaudeOAuthCreds: () => boolean }} helpers
   * @returns {{ready:boolean, source:string, envVar:string|null, envVars:string[], hint:string, detail:string, billingClass:string}}
   */
  static resolveAuth(env, helpers) {
    const credSpec = this.preflight.credentials
    const envVars = credSpec.envVars
    const hint = credSpec.hint || `set ${envVars.join(' or ')}`
    // Built once rather than as a template nested inside the `detail` template below:
    // scripts/lint-session-opt-forwarding.mjs finds class bodies with a bracket matcher
    // that does not understand a template nested in a `${}`, and one went blind to this
    // class (the session-subclass count dropped from 11 to 10) while that was written.
    const fallbackHint = credentialHint()
    // Era read at call time so a long-running daemon flips OAuth/credit-pool
    // copy at the 2026-06-15 boundary without a restart (#5629).
    const era = isProgrammaticCreditEra()

    const matched = envVars.find(v => env[v])
    if (matched) {
      // An explicit ANTHROPIC_API_KEY is a raw API account (per-token billing),
      // NOT the subscription/credit pool — bill it `api-key` in BOTH eras
      // (#5630 refinement). CLAUDE_CODE_OAUTH_TOKEN and any other matched var
      // is the OAuth/credit-pool path, era-gated like the on-disk OAuth branch.
      const isApiKey = matched === 'ANTHROPIC_API_KEY'
      if (isApiKey) {
        return {
          ready: true,
          source: 'env',
          envVar: matched,
          envVars,
          hint: '',
          detail: `Anthropic API (${matched} set)`,
          billingClass: BILLING_CLASSES.API_KEY,
        }
      }
      const identity = matched === 'CLAUDE_CODE_OAUTH_TOKEN'
        ? 'Anthropic API (OAuth token)'
        : 'Claude subscription'
      return {
        ready: true,
        source: 'env',
        envVar: matched,
        envVars,
        hint: '',
        detail: era
          ? `Programmatic credit pool — monthly metered credits (${matched} set)`
          : `${identity} (${matched} set)`,
        billingClass: era ? BILLING_CLASSES.PROGRAMMATIC_CREDIT : BILLING_CLASSES.SUBSCRIPTION,
      }
    }

    if (helpers.hasClaudeOAuthCreds()) {
      // #9659: OAuth credentials on disk are present for an API-key (Console)
      // login too. The host `claude` login kind decides the label; this reads a
      // cache (never spawns) and asks for a TTL-limited background refresh.
      void refreshClaudeLoginKind()
      const login = getClaudeLoginKind()
      if (login.kind === CLAUDE_LOGIN_KINDS.API_KEY) return apiKeyLoginAuth(login, envVars)
      return {
        ready: true,
        source: 'oauth',
        envVar: null,
        envVars,
        hint,
        detail: era
          ? `Programmatic credit pool — monthly metered credits (OAuth from \`${CLAUDE_LOGIN_COMMAND}\`)`
          : `Claude subscription (OAuth from \`${CLAUDE_LOGIN_COMMAND}\`)`,
        billingClass: era ? BILLING_CLASSES.PROGRAMMATIC_CREDIT : BILLING_CLASSES.SUBSCRIPTION,
      }
    }

    return {
      ready: false,
      source: 'none',
      envVar: null,
      envVars,
      hint: hint || fallbackHint,
      detail: `Not configured — ${hint || fallbackHint}`,
      // Unconfigured: default to the era-gated credit-pool class (this is the
      // claude-sdk default auth path once configured via `claude login`).
      billingClass: era ? BILLING_CLASSES.PROGRAMMATIC_CREDIT : BILLING_CLASSES.SUBSCRIPTION,
    }
  }

  /**
   * Minimal model list for the per-provider registry (#2956). The live
   * Agent SDK push (`supportedModels()`) replaces this at runtime; the
   * fallback ships only short aliases so the dropdown is never empty
   * before the first SDK response arrives.
   */
  static getFallbackModels() {
    return CLAUDE_FALLBACK_MODELS
  }

  static getAllowedModels() {
    return [...ALLOWED_MODEL_IDS]
  }

  /**
   * Claude-style metadata: strip the `claude-` prefix for the short id,
   * reuse the shared context-window heuristic. Used by the per-provider
   * registry for both lookup and validation (#2956). Delegates to the shared
   * claudeModelMetadata() so all Claude providers stay in lockstep (#6201 OCP).
   *
   * @param {string} modelId - Full model id (e.g. 'claude-sonnet-4-6').
   * @returns {{id:string,label:string,fullId:string,contextWindow:number,description?:string}|null}
   */
  static getModelMetadata(modelId) {
    return claudeModelMetadata(modelId)
  }

  /**
   * Token budgets for the legacy levels, for the models that predate Claude
   * Code's effort setting and read only `maxThinkingTokens` (#8700: adaptive
   * models ignore a budget, so a level goes to them as `effort` instead — see
   * `_thinkingOptions`). null = adaptive (SDK default).
   */
  static THINKING_BUDGETS = { default: null, high: 32000, max: 128000 }

  /** Error patterns mapped to user-friendly messages. */
  static _ERROR_PATTERNS = [
    { test: /credit|billing|quota|usage.limit/i,
      msg: 'Insufficient API credits or billing limit reached. Check your API provider dashboard.' },
    { test: /rate.limit|too many requests|429/i,
      msg: 'API rate limit exceeded. Please wait a moment and try again.' },
    // #8223: carries `code: AUTH_REQUIRED`; `msg` is only the fallback — a session
    // swaps in its own host/container wording via `_authRequiredMessage()`.
    // `failed to authenticate` and `oauth session|token … expired|revoked|invalid`
    // are the OAuth-login wording ("Failed to authenticate: OAuth session expired
    // and could not be refreshed"), which the pre-existing alternatives missed.
    // `401` and `unauthorized` are bound, because a match now yields a no-retry
    // sign-in card and these tokens turn up in unrelated text: a hex id
    // (`container 7f3a4018c9e2…`), a request id (`req_011CTx401Qabc`), a port
    // (`127.0.0.1:4010`) and a version path (`versions/2.1.401/claude`). The `401`
    // bound is a lookaround rather than `\b401\b`, since `\b` still matches inside
    // `2.1.401/`: not after a word char or `.`, not before a word char or `.digit`.
    { test: /authentication|invalid.api.key|(?<![\w.])401(?!\w|\.\d)|\bunauthorized\b|failed to authenticate|oauth (?:session|token)\b[^.\n]{0,80}\b(?:expired|revoked|invalid)/i,
      msg: AUTH_REQUIRED_MESSAGE,
      code: AUTH_REQUIRED_CODE },
    { test: /overloaded|503|529|temporarily unavailable/i,
      msg: 'The API is temporarily overloaded. Please try again in a few minutes.' },
    { test: /SIGABRT|SIGKILL|SIGSEGV|terminated by signal/i,
      msg: 'Claude Code process crashed. This is often caused by API errors (insufficient credits, invalid key, or rate limits). Check your API provider dashboard.' },
  ]

  static _enrichErrorMessage(raw) {
    return SdkSession._classifyError(raw).message
  }

  /**
   * #8223: `_enrichErrorMessage` plus the row's `code`, when it has one. First
   * matching row wins, exactly as before, so a message that reads as a billing or
   * rate-limit failure is never reclassified as an auth one.
   * @returns {{ message: string, code?: string }}
   */
  static _classifyError(raw) {
    if (!raw) return { message: 'Unknown error' }
    for (const { test, msg, code } of SdkSession._ERROR_PATTERNS) {
      if (test.test(raw)) return code ? { message: msg, code } : { message: msg }
    }
    return { message: raw }
  }

  /**
   * #8273 / #8970: which credential this session authenticates with, so the
   * clients can name the real remedy. See `classifyAuthCause` for the precedence
   * (container, Bedrock, Vertex, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY,
   * apiKeyHelper, then a host login). `undefined` (field omitted): only
   * CLAUDE_CODE_OAUTH_TOKEN is set, where the source is ambiguous and the
   * combined message is kept.
   * @returns {import('@chroxy/protocol').AuthRequiredCause | undefined}
   */
  _authCause() {
    if (this._connectionAuthRoute === 'api') return 'api_key'
    return classifyAuthCause(buildSpawnEnv('claude-sdk'), {
      containerized: !!this.constructor.capabilities?.containerized,
    })
  }

  /** #8223: the AUTH_REQUIRED text for THIS session — mechanism-aware. */
  _authRequiredMessage(authCause = this._authCause()) {
    switch (authCause) {
      case 'container': return AUTH_REQUIRED_CONTAINER_MESSAGE
      case 'api_key': return this._connectionAuthRoute === 'api' ? AUTH_REQUIRED_STORED_KEY_MESSAGE : AUTH_REQUIRED_API_KEY_MESSAGE
      case 'bedrock': return AUTH_REQUIRED_BEDROCK_MESSAGE
      case 'vertex': return AUTH_REQUIRED_VERTEX_MESSAGE
      case 'auth_token': return AUTH_REQUIRED_AUTH_TOKEN_MESSAGE
      case 'api_key_helper': return AUTH_REQUIRED_API_KEY_HELPER_MESSAGE
      // #8235: 'login' and an unclassified cause (e.g. only CLAUDE_CODE_OAUTH_TOKEN
      // set, and it was rejected) both point at the host login, which cannot be
      // followed inside the image.
      case 'login':
      default: return isRunningInContainer() ? AUTH_REQUIRED_IN_IMAGE_MESSAGE : AUTH_REQUIRED_MESSAGE
    }
  }

  /** #8273: the `error` event payload for an auth failure on THIS session. */
  _authRequiredPayload() {
    const authCause = this._authCause()
    return {
      code: AUTH_REQUIRED_CODE,
      message: this._authRequiredMessage(authCause),
      ...(authCause ? { authCause } : {}),
    }
  }

  get thinkingLevel() { return this._thinkingLevel }

  /**
   * #8700 — the effort Claude Code reported it applied (`get_settings` →
   * `applied.effort`), read at the start of each turn. null until it reports,
   * and reset to null by a model or level change the running turn has not
   * reported on yet. Put on the wire by `buildThinkingLevelChanged`.
   */
  get effectiveThinkingLevel() { return this._effectiveEffort }

  /**
   * #8700 — the one-line `model= requested= effective=` summary an operator
   * reads in the daemon log before a send. Both log sites (the
   * `set_thinking_level` handler and session-manager, for a change the session
   * made itself) print this, so the line has one format.
   */
  describeThinkingLevel() {
    const model = this._effectiveModel || this.model || this.bootedModel || 'default'
    const requested = this._thinkingLevel || LEGACY_DEFAULT_THINKING_LEVEL
    return `model=${model} requested=${requested} effective=${this._effectiveEffort || 'unknown'}`
  }

  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts, { provider: opts.provider || 'claude-sdk' }))
    // SdkSession-local opts (not BaseSession opts — see buildBaseSessionOpts).
    const { resumeSessionId, transforms, maxToolInput, sandbox, stdinForwardingDisabled } = opts
    // #8030 / #8035: per-spawn re-verification gate. Stored by BaseSession's
    // constructor as `this._spawnPreflight` (see base-session.js's ctor param
    // doc and `_gatedSpawnBinary`) — moved there so JsonlSubprocessSession's
    // picker subclasses (Gemini/Codex-exec) inherit the same wiring instead of
    // this middle layer reading `opts.spawnPreflight` on its own and silently
    // dropping it for every subclass that forwards opts via the picker.
    this._maxToolInput = maxToolInput || DEFAULT_MAX_TOOL_INPUT_LENGTH
    this._transformPipeline = new MessageTransformPipeline(transforms || [])
    this._sandbox = sandbox || null
    // #9747: 'api' when the session was created on the stored-key connection,
    // null for the host login. The key itself is never held here.
    this._connectionAuthRoute = opts.connectionAuthRoute || null

    this._sdkSessionId = resumeSessionId || null
    this._sessionId = null
    // #8153: plan-mode bookkeeping, mirroring CliSession's _inPlanMode /
    // _planAllowedPrompts (see _handleToolUseBlock + the 'result' case in
    // _callQuery, and _clearMessageState's stale-flag reset).
    this._inPlanMode = false
    this._planAllowedPrompts = null
    // #4828: session-scoped logger, lazily bound on the SDK's first `init`
    // message (where session_id becomes known). Pre-init log lines stay on
    // the module-level `log` — same fallback pattern as ClaudeTuiSession.
    // No reset on destroy/respawn (unlike CliSession): SdkSession lacks a
    // _killAndRespawn path so session_id is stable for the instance
    // lifetime; the binding stays valid until destroy() drops the instance.
    this._log = null
    this._query = null
    // #10059: messageIds of turns a stream stall ended with a synthetic result,
    // for as long as that turn's query loop lives. `sendMessage` removes a turn's
    // entry in the `finally` of its loop, so nothing but the query ending drops
    // a marker (no size cap: evicting one would let a live query end its turn
    // a second time).
    this._stallEndedTurns = new Set()
    // #10059: messageIds whose query loop is still running (from just before its
    // `try` to the last statement of its `finally`). A stall registers a marker
    // only for one of these: a stall timer that outlives its turn's loop (the
    // iterator ended without a result, busy still set) still ends the turn, but
    // a marker then would have no `finally` left to remove it.
    this._liveTurnIds = new Set()
    // A hard timeout closes the response stream but leaves its provider terminal
    // eligible to report. Retain that stream end until the query's finally.
    this._hardTimeoutEndedStreams = new Set()
    // #10071: one Stop record per send still in its trusted-folder verification,
    // `{ stopped, turnSeqAtClaim }`. Each send adds its own and removes it when the
    // verification resolves; `interrupt()` marks them. Never one shared token: two
    // sends can verify at once (an older turn's teardown lets busy go meanwhile).
    this._pendingDecisions = new Set()
    this._pendingTurnTerminals = new Set()
    // #10071: a Stop's `stopped` that a stopped send left unsent because another send
    // could still start then (one that claimed after the Stop). The last such send to
    // end without a turn sends it; an admission drops it (that turn started after the
    // Stop, and a `stopped` would end it on the clients).
    this._owedStopNotice = false
    // #8321: the turn whose query() generator is still being consumed, from the
    // moment the query is created until its loop's `finally`. Busy state ends at
    // the prompt's `result`, which is BEFORE the generator does (the CLI exits
    // only once stdin closes), so `_isBusy` alone does not say whether a query
    // is alive. `{ query, waitTimer, forceTimer }`, or null.
    this._drainingTurn = null
    this._thinkingLevel = null
    // #8700: what Claude Code last reported it applied (see
    // `effectiveThinkingLevel`), the model it reported with it, the last
    // report announced (so an unchanged report each turn stays quiet), and an
    // epoch `_forgetEffortReport` bumps so a report still in flight across a
    // model or level change is dropped.
    this._effectiveEffort = null
    this._effectiveModel = null
    this._lastEffortReport = null
    this._effortEpoch = 0
    // Read order is independent of setting epochs: init can read while a live
    // setter is pending, then that setter reads again within the same epoch.
    this._effortReadSeq = 0
    // #8700: the SDK's own per-model effort answer from `supportedModels()`,
    // keyed by the row's `value` and its `resolvedModel`: 'effort' for a model
    // that takes Claude Code's effort, 'budget' for one that still reads only
    // `maxThinkingTokens`. Absent = this session has not heard.
    this._modelEffortSupport = new Map()

    // #6766: last SDK transcript message UUID seen this session. Captured from
    // each full `assistant` message in the query loop and used as the fork
    // boundary (`upToMessageId`) when a checkpoint created just after this
    // point is later restored — so rewind truncates the conversation to the
    // checkpoint instead of resuming the full latest transcript. Only the SDK
    // provider tracks this; subprocess providers leave `lastMessageUuid` null.
    this._lastMessageUuid = null
    // #6766: injectable handle for the SDK's standalone `forkSession` so tests
    // can stub the on-disk transcript fork without a live session (mirrors the
    // instance-level `_query` injection the rest of the suite uses).
    this._forkSessionImpl = forkSession

    // #5269 (Control Room Phase 2a): map a Task subagent's tool_use_id (the id
    // chroxy keys activity/agent nodes by) → the SDK's separate `task_id`,
    // captured from `task_started` system messages. cancelActivity() needs the
    // task_id to call query.stopTask(); the wire/activity layer only knows the
    // tool_use_id. Cleared per entry on the terminal `task_notification` and
    // wholesale at the start of each new turn (after `_callQuery`) and in
    // destroy().
    this._taskIdByToolUseId = new Map()

    // #8300: tasks the CLI reported with `task_started` and has not yet closed
    // with `task_notification`, keyed by the SDK `task_id`. Read at the
    // prompt's own `result`: a task still here then would outlive the turn's
    // process, and the SDK provider cannot service it past the turn (its tool
    // calls would be cancelled, see SDK_TOOL_CANCELLED_PREFIXES), so the turn
    // end stops it and says so. Turn-local: cleared alongside
    // `_taskIdByToolUseId` at the start of each turn.
    this._liveBackgroundTasks = new Map()

    // #8300: the current turn's streaming input handle (`_createTurnInput`),
    // so destroy() can release the CLI's stdin without waiting for the
    // message loop to observe `_destroying`. Null between turns.
    this._turnInput = null

    // #9808: see `_offerBackgroundStopFollowup`.
    this._backgroundStopFollowupHandler = null
    this._turnDrivenProbe = null
    this._followupMessageIds = new Set()
    // The stopped background work of the last turn, or null; cleared at turn start.
    this._backgroundStoppedWithTurn = null

    // Permission handling — delegated to PermissionManager. The pause/resume
    // hooks keep the inactivity timer suspended while a permission is pending:
    // waiting on user input is NOT inactivity, and without this a session with
    // a pending prompt silently goes unresponsive after 5 min (#2831). The
    // pause uses a reference count so concurrent prompts keep the timer
    // suspended until the last one resolves. (Shared wiring extracted in P2-9.)
    // #6794 — pass cwd so the protected-path floor can resolve relative tool
    // targets (.git/.claude/.env…) against this session's working directory.
    // #6771 — pass the durable rule store so an `allowAlways` decision persists
    // a project-scoped rule and this session seeds from prior grants for its cwd.
    this._permissions = new PermissionManager({ log, cwd: this.cwd, ruleStore: this._permissionRuleStore })
    // #8430: a prompt the user's Stop resolved -- including one raised between the
    // Stop and the abort, which the snapshot in `interrupt()` could not see -- marks
    // its tool row stopped. Driven by the `stopped` resolution itself -- the manager
    // attaches `sourceToolUseId` to that resolution only -- so a Deny, a timeout or a
    // rule decision made in the same window keeps its own row.
    this._permissions.on('permission_resolved', (d) => {
      if (typeof d?.sourceToolUseId !== 'string') return
      this._stopCancelledToolUseIds.add(d.sourceToolUseId)
      this._stopResolvedToolUseIds.add(d.sourceToolUseId)
    })
    wirePermissionManager(this, this._permissions, {
      onRequest: () => this._pauseResultTimeoutForPermission(),
      onResolved: () => this._resumeResultTimeoutForPermission(),
    })

    // Permission pause bookkeeping for _resultTimeout (#2831)
    this._permissionPauseCount = 0
    this._resultTimeoutPaused = false
    this._resetResultTimeout = null

    // stdin_dropped accounting (#3506) — every chunk dropped at the
    // SidecarProcess pre-dial cap accumulates here so operators can
    // see the running cost of dropped input.  The default listener
    // (see _attachSidecarProcessListeners) escalates to an error log
    // on the first drop, every Nth drop, and when the cumulative byte
    // total crosses STDIN_DROPPED_BYTES_ERROR_THRESHOLD.  Subsequent
    // drops fall back to warn so a hot-loop drop flood doesn't spam.
    this._stdinDroppedBytesTotal = 0
    this._stdinDroppedCount = 0
    this._stdinDroppedThresholdLogged = false

    // #3540: SESSION-STICKY stdin_disabled flag (latched by the
    // _attachSidecarProcessListeners 'stdin_disabled' handler, see #3501).
    // Initialised here so SessionManager.serializeState can read the field
    // unconditionally and so a hydrated value from restoreState survives
    // until the next process tick.  The metadata field is the canonical
    // signal for restored sessions: clients connecting after restart see
    // the disabled state in session_list / listSessions, no replayed
    // `error` event needed (the original event already fired and was
    // proxied; cold restart treats the persisted flag as authoritative).
    this._stdinForwardingDisabled = !!stdinForwardingDisabled

    // #3575: rate-limit the refused-sendMessage warn log. A stuck client that
    // retries on every error event would otherwise flood operator logs with
    // the same line on every attempt. Tracks the last Date.now() that the
    // refusal warn fired; the warn is gated on
    // `now - _lastRefusedWarnTs >= REFUSED_SENDMESSAGE_WARN_INTERVAL_MS`.
    // The per-call `error` event still fires on every refused sendMessage so
    // client UI feedback is unaffected.
    this._lastRefusedWarnTs = 0

    // #8363: tool_use ids whose permission prompt is awaiting a decision right
    // now (added when the provider asks, dropped when it settles), and the subset
    // that was still waiting when Stop was pressed. Stopping a turn makes the SDK
    // resolve a pending prompt as a denial and write ITS OWN tool_result, whose
    // text says the user did not want to proceed -- but nobody refused anything.
    // The tool_result path (`_terminatedReasonForToolResult`) uses the second set
    // to tag that result as a Stop. A decision the user actually gave never joins
    // it: it leaves `_pendingPermissionToolUseIds` first.
    this._pendingPermissionToolUseIds = new Set()
    this._stopCancelledToolUseIds = new Set()
    // #8430: the subset of those that a Stop-caused RESOLUTION confirmed. The
    // snapshot in `interrupt()` marks a prompt provisionally (the provider can
    // write its own denial before this session's resolution runs); a decision that
    // lands first -- a Deny, a timeout -- is not confirmed and takes the mark off.
    this._stopResolvedToolUseIds = new Set()
    // #8936: the user-facing sentence of each denial this session decided
    // (tool_use id -> PermissionManager's message), read once by the
    // tool_result path to replace the provider's model-facing refusal text.
    this._deniedToolMessages = new Map()

    // #4881: provider parity with CliSession's #4602 _intentionalStop flag.
    // Set by `interrupt()` immediately before aborting the active SDK query
    // generator, then consumed inside `_callQuery`'s try/catch/finally so a
    // user-initiated Stop:
    //   - suppresses the normal "Query error: AbortError" error emit, and
    //   - emits a single transient `stopped` event (no `code` — SdkSession is
    //     in-process, no child-process exit status to carry).
    // Cleared on every consume path (close, error, destroy) so the flag never
    // leaks past one turn — matches the single-use semantic CliSession pins
    // in `_handleChildClose` (capture-and-clear up front).
    // The flag itself is declared+initialized on BaseSession (#5375).
  }

  get sessionId() {
    return this._sessionId
  }

  /** Public accessor for the SDK session ID used to resume conversations. */
  get resumeSessionId() {
    return this._sdkSessionId
  }

  /**
   * #6766: the transcript UUID of the last full assistant message seen this
   * session, or null before the first turn completes. Checkpoint creation reads
   * this to record a fork boundary; `null` on providers that don't track it.
   * @returns {string|null}
   */
  get lastMessageUuid() {
    return this._lastMessageUuid || null
  }

  /**
   * #6766: whether this provider can fork/truncate a resumed conversation to a
   * message boundary. True for the SDK provider (the Agent SDK exposes
   * `forkSession({ upToMessageId })`); overridden false where the transcript is
   * not reachable by the host-side fork (see DockerSdkSession — the transcript
   * lives inside the container). The checkpoint restore path gates the real
   * conversation rewind on this; when false it degrades to a files-only restore.
   * @returns {boolean}
   */
  get supportsConversationFork() {
    return true
  }

  /**
   * #6766: record the fork boundary from a full SDK message. Guarded so a
   * message without a string `uuid` leaves the previous boundary intact.
   * Extracted from the query loop so it can be unit-tested directly.
   * @param {object} msg - An SDK stream message (expects a `uuid` field).
   */
  _captureBoundaryMessage(msg) {
    if (msg && typeof msg.uuid === 'string' && msg.uuid) {
      this._lastMessageUuid = msg.uuid
    }
  }

  /**
   * #6766: fork a conversation into a new, independent SDK session truncated to
   * a message boundary. Wraps the Agent SDK's standalone `forkSession`, which
   * copies the source transcript (remapping UUIDs) up to and including
   * `upToMessageId`, then returns the new session's id — resumable like any
   * other conversation id. This is what makes checkpoint "Rewind" actually
   * branch the conversation (not just the files) for the SDK provider.
   *
   * @param {object} params
   * @param {string} [params.sessionId] - Source conversation id to fork.
   *   Defaults to this session's current SDK id.
   * @param {string} [params.upToMessageId] - Fork boundary (inclusive). Omitted
   *   → full copy.
   * @returns {Promise<string|null>} The forked conversation id, or null if the
   *   SDK returned no id.
   */
  async forkConversation({ sessionId, upToMessageId } = {}) {
    const source = sessionId || this._sdkSessionId
    if (!source) throw new Error('Cannot fork conversation: no source session id')
    const opts = {}
    if (typeof upToMessageId === 'string' && upToMessageId) opts.upToMessageId = upToMessageId
    // Scope the transcript search to this session's project dir when known; the
    // SDK falls back to searching all project dirs when `dir` is omitted.
    if (this.cwd) opts.dir = this.cwd
    const result = await this._forkSessionImpl(source, opts)
    return result?.sessionId || null
  }

  /**
   * Public accessor for the cumulative stdin_dropped totals (#3544).
   *
   * Returns a snapshot of the session-lifetime counters maintained by
   * `_attachSidecarProcessListeners`. Operators can poll this from a test
   * client or session-info handler; the same numbers are published as a
   * `stdin_dropped_totals` session_event whenever a fresh drop arrives.
   *
   * @returns {{ bytes: number, count: number }}
   */
  get stdinDroppedTotals() {
    return {
      bytes: this._stdinDroppedBytesTotal,
      count: this._stdinDroppedCount,
    }
  }


  /**
   * #9659: the SDK `init` message states which credential THIS session is using
   * (`apiKeySource`). Keep it; SessionManager compares it with the billing class
   * it advertises, corrects the list entry and logs a mismatch once per session.
   */
  _recordObservedApiKeySource(apiKeySource) {
    // Cleaned and capped like the `auth status` fields: it is logged and may reach clients.
    this.observedApiKeySource = cleanLabel(apiKeySource)
  }

  /**
   * Start the SDK session. Creates the long-lived streaming input generator
   * and begins the query loop.
   */
  start() {
    this._processReady = true
    log.info('Ready for messages')
    this.emit('ready', { sessionId: null, model: this.model, tools: [] })
  }

  /**
   * #9912: a turn whose result cleared busy can still be draining (#8321); the
   * next send queues behind it, so it counts as pending turn work too.
   * @returns {boolean}
   */
  hasTurnWorkPending() {
    return !!this._drainingTurn || super.hasTurnWorkPending()
  }

  _canPrepareInputDispatch() {
    // SDK queries start on demand, without a persistent child readiness event.
    return !this._drainingTurn && super._canPrepareInputDispatch(true)
  }

  _resumeInputDrain() {
    if (!this._drainingTurn) super._resumeInputDrain()
  }

  /**
   * Send a message to Claude via the Agent SDK.
   * Each call creates a new query() with resume to maintain conversation.
   */
  async sendMessage(prompt, attachments, sendOptions = {}) {
    // #10098: consumed first, so a send nested in this one is judged as ordinary input.
    const own = this._takeDequeueDispatch()
    // #3539: once `_stdinForwardingDisabled` latches (see #3502/#3402), any
    // further sendMessage calls would be silently dropped on the SidecarProcess
    // PassThrough — the user sees a hung turn instead of an error. Refuse the
    // write up front, surface the same machine-readable `code: 'stdin_disabled'`
    // contract that #3502 established, and drain any queued follow-ups so the
    // post-finally dequeue path (#3541) does not re-trigger writes after the
    // flag flips. Decision: one-shot reject (per-call). The session is
    // unrecoverable until restart, so queueing for "flush on resume" would only
    // hide the problem; clients must handle the error and prompt for restart.
    if (this._stdinForwardingDisabled) {
      // #3575: rate-limit the refused-sendMessage warn so a stuck client
      // retrying in a hot loop does not flood operator logs. The per-call
      // `error` event below still fires on every attempt — only the log line
      // is gated. The "Discarding queued follow-ups" warn is also gated by
      // this same window because it only ever fires alongside the refusal
      // warn (one drain per latch transition).
      const now = Date.now()
      const warnSuppressed = (now - this._lastRefusedWarnTs) < REFUSED_SENDMESSAGE_WARN_INTERVAL_MS
      if (!warnSuppressed) {
        // #4828: session-scoped when init has fired (sendMessage typically
        // arrives after init; first-message pre-init path falls back to `log`).
        ;(this._log || log).warn(
          'Refusing sendMessage — stdin forwarding is disabled for this session; ' +
          'restart the session to recover'
        )
        this._lastRefusedWarnTs = now
      }
      // Drop any messages that piled up in the queue while the flag was
      // flipping. Without this, the post-turn dequeue would call
      // sendMessage(...) once per queued item and emit one error per message —
      // noisy, and pointless because none of them can be sent. #5936: the queue
      // is now the shared `_outgoingQueue`; clear it silently (no per-item
      // message_dequeued — these are discarded, not flushed) and surface the
      // single stdin_disabled error below.
      if (this._outgoingQueue.length) {
        if (!warnSuppressed) {
          // #4828: session-scoped when init has fired.
          ;(this._log || log).warn(
            `Discarding ${this._outgoingQueue.length} queued follow-up message(s) — ` +
            'stdin forwarding is disabled'
          )
        }
        this.clearOutgoingQueue({ emit: false })
      }
      this.emit('error', {
        code: 'stdin_disabled',
        message: 'Cannot send message — stdin forwarding is disabled; restart this session',
        recoverable: false,
      })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'stdin_disabled', message: 'The provider input channel is disabled; restart the session before retrying.',
      })
      return
    }

    // #9912: Claude Code runs a `/model <id>` prompt as a local switch for this
    // query's process only, and the next turn starts with `--model` = the
    // session's model again. One that names another model is refused here, from
    // every route (BaseSession._refuseMismatchedModelCommand).
    // Checked on the prompt as given AND as the transforms rewrite it (computed
    // once here and reused below), so "um /model x" cannot become "/model x.".
    const transformedForSend = this._transformPrompt(prompt, sendOptions)
    if (this._refuseMismatchedModelCommand(prompt, sendOptions, { transformed: transformedForSend })) return

    // #8321: a previous turn's query may still be draining after its result
    // cleared busy. A follow-up then waits in the same outgoing queue and is
    // flushed by that turn's `finally`, so one query() runs at a time.
    if (this._isBusy || this._drainingTurn || this._mustWaitForDequeue(own)) {
      // #5936 (epic #5935): a send-while-busy follow-up goes into the shared
      // outgoing queue (BaseSession) — flushed FIFO on the next `result`. The
      // overflow cap + the `message_queued` mirror event live in
      // enqueueOutgoingMessage; nothing to do here but enqueue and return.
      const queued = this.enqueueOutgoingMessage({ prompt, attachments, sendOptions })
      if (queued && !this._isBusy) this._armDrainRelease()
      reportInputAdmission(sendOptions, queued
        ? { status: 'queued', delivery: 'queued' }
        : {
            status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
            reason: 'queue_full', message: 'The provider input queue is full; retry after queued work advances.',
          })
      return
    }

    // Message transforms, computed once at the top: the text the #9912
    // backstop checked is the text written.
    let transformedPrompt = transformedForSend

    this._isBusy = true
    // #10069: claim the session in the same step as busy. `_claimSeq` moves before
    // the folder verification below, `_turnSeq` only once the turn is admitted, so
    // an older turn whose loop ends inside that window already reads as superseded
    // (`_isTurnSuperseded`): it neither flushes a queued follow-up beside this turn
    // nor clears this turn's Stop flag. A turn refused or stopped during the window
    // releases busy, hands the claim back (`releaseClaim`) and flushes the queue
    // itself (below), so nothing the older turn skipped is stranded. `_turnSeq` stays where it was, so a live-turn
    // check made by this turn's own admission (`stillWanted`) is not disturbed.
    const claimSeq = (this._claimSeq = (this._claimSeq || 0) + 1)
    this._claimOwner = claimSeq
    // #10071: the turn admitted when this claim was made. Nothing but another send's
    // admission moves `_turnSeq` while this one awaits its folder check below.
    const turnSeqAtClaim = this._turnSeq
    // A claim that ends before its turn starts hands the session back: to the turn
    // that held it (so a still-running older loop does its own cleanup, including
    // clearing its Stop flag), and, when no loop is left at all, clears a Stop flag
    // nothing would otherwise clear before it leaked into the next turn's error path.
    // Only while this claim still holds it: a later claim keeps its ownership.
    const releaseClaim = () => {
      if (this._claimOwner === claimSeq) {
        this._claimOwner = this._turnSeq
        if (this._liveTurnIds.size === 0) this._clearIntentionalStop()
      }
      return this._flushTurnTerminals()
    }
    let projectAllowed
    let stoppedDuringCheck = false
    let cleanupDone = false
    let cleanupReleased = false
    let cleanupSnapshot
    let dequeueAttempted = false
    const canReleaseCleanup = () => !cleanupSnapshot.anotherStarting
      && this._claimSeq === cleanupSnapshot.claimSeq
      && !this._hasStartingClaim() && this._turnSeq === turnSeqAtClaim
    // A claim that ends here without a turn. If another send is still verifying and
    // can still start, busy, the user-Stop label and the queue are that send's: it
    // releases them when it ends without a turn, or keeps them as its turn. Otherwise
    // this claim releases them, as the end of a turn does, and its caller sends a
    // Stop's owed `stopped` (`_owedStopNotice`). Returns whether it released them.
    const endWithoutTurn = async () => {
      // Record the debt before releasing busy. A turn_state listener can start
      // another claim and throw. Its admission retires the debt, or the last
      // refusal delivers it. Never re-arm it on a cleanup retry (#10312).
      if (!cleanupSnapshot && stoppedDuringCheck && !this._destroying && this._turnSeq === turnSeqAtClaim) {
        this._owedStopNotice = true
      }
      // Keep busy and the queue while the old turn settles a held terminal
      // (container-error classification may await). A new claim/admission made
      // by a terminal listener owns its own busy state when we resume.
      // A held terminal belongs to the old turn, but BaseSession's result and
      // cleanup paths use session-wide Stop bookkeeping. Preserve the stopped
      // provisional claim's state until its own `stopped` can mint its result.
      // Snapshot before the flush on purpose: only a claim/admission made DURING
      // it invalidates the restore, not a newer claim that already ended.
      // Retain the original snapshot across a cleanup retry: a throwing listener
      // may already have changed shared Stop fields or started a newer claim.
      cleanupSnapshot ??= {
        anotherStarting: this._hasStartingClaim(),
        claimSeq: this._claimSeq,
        stopState: stoppedDuringCheck ? {
          _stopMarkerArmed: this._stopMarkerArmed,
          _stopMarkerMinted: this._stopMarkerMinted,
          _stopMarkerEmitted: this._stopMarkerEmitted,
          _turnResultEmitted: this._turnResultEmitted,
          _turnOutputSeen: this._turnOutputSeen,
          _stopRequestedThisTurn: this._stopRequestedThisTurn,
          _stopAckedByResult: this._stopAckedByResult,
          _stoppedSinceStopRequest: this._stoppedSinceStopRequest,
        } : null,
      }
      const { claimSeq: claimSeqAtSnapshot, stopState } = cleanupSnapshot
      await releaseClaim()
      // A listener may have started another claim while the terminal flushed.
      // Its Stop state must never be overwritten with this claim's snapshot.
      if (stopState && !this._destroying && this._claimSeq === claimSeqAtSnapshot && this._turnSeq === turnSeqAtClaim) {
        Object.assign(this, stopState)
      }
      if (canReleaseCleanup()) {
        this._isBusy = false
        // Recheck after turn_state listeners: one may have started another send.
        if (canReleaseCleanup()) {
          this._permissions.clearUserStopInFlight()
          cleanupReleased = true
        }
      }
      cleanupDone = true
      return cleanupReleased
    }
    const finishWithoutTurn = () => {
      if (!cleanupReleased || !canReleaseCleanup()) return
      if (this._owedStopNotice) {
        // A pre-query Stop skips markIntentionalStop. Reset the dispatch marker
        // unless a result already acknowledged the Stop. BaseSession sets it
        // AFTER any synthetic result, just before calling stopped listeners.
        if (!this._stopAckedByResult) this._stoppedSinceStopRequest = false
        try {
          this.emit('stopped', { stopRequested: true })
        } finally {
          if (this._stoppedSinceStopRequest) this._owedStopNotice = false
        }
      }
      if (!dequeueAttempted && canReleaseCleanup() && this._outgoingQueue.length) {
        dequeueAttempted = true
        this.dequeueNextOutgoing()
      }
    }
    try {
      // The project-settings decision for this turn, taken before any query state is
      // set up. A folder with no trust record is decided at once; a trusted one is
      // verified by a fresh scan in a worker thread (busy is already set, so a
      // follow-up queues meanwhile).
      projectAllowed = projectSettingsDecidedWithoutScan(this.cwd)
      if (projectAllowed === null) {
        // #10071: this send's own Stop record, which is how a Stop during the
        // verification is seen (`interrupt()` marks it). Per send, not one session-wide
        // token: a second send verifying at the same time can neither overwrite it nor
        // clear it, so neither one is misread as stopped when the other resolves first.
        const decision = { stopped: false, turnSeqAtClaim }
        this._pendingDecisions.add(decision)
        try {
          projectAllowed = await projectSettingsAllowedAsync(this.cwd)
        } finally {
          this._pendingDecisions.delete(decision)
          stoppedDuringCheck = decision.stopped
        }
      }
      // #10071: another send was admitted while this one verified its folder (they
      // overlap when an older turn's teardown lets busy go meanwhile). Whichever of the
      // two claimed first, admitting this one too would run two queries at once, and
      // with the claims out of order neither turn would read as the live one. So it is
      // not admitted, and says so (retry-safe), whether or not a Stop came in meanwhile:
      // busy, the queue and the user-Stop label belong to the admitted turn, which took
      // the claim at its admission, so nothing here is this send's to release.
      if (this._turnSeq !== turnSeqAtClaim && !this._destroying) {
        releaseClaim()
        ;(this._log || log).info('A send overtaken by another admitted turn during its folder check was not admitted')
        reportInputAdmission(sendOptions, NOT_ADMITTED_ADMISSION)
        return
      }
      if (stoppedDuringCheck && !this._destroying) {
        // Stopped before the query started: the turn does not run. A Stop marks every
        // send then verifying; when another send can still start, the `stopped` is owed
        // and the last one to end without a turn reports it, once (#9241).
        if (await endWithoutTurn()) {
          // A send that arrived during the verification was queued: deliver it now, as the
          // end of a stopped turn does.
          finishWithoutTurn()
        }
        return
      }
      if (this._destroying) {
        this._isBusy = false
        this._owedStopNotice = false
        releaseClaim()
        return
      }
      // #9242: the verification above is an await; re-ask admission before any turn state
      // or the query exists. Refused: no dispatch; follow-ups that queued meanwhile go on.
      if (!this._admitPreparedSend(sendOptions)) {
        const released = await endWithoutTurn()
        reportInputAdmission(sendOptions, NOT_ADMITTED_ADMISSION)
        if (released) finishWithoutTurn()
        return
      }
    } catch (err) {
      // Verification and admission can throw before a turn exists. Release the
      // claim just as a refusal does, including any old terminal waiting on it.
      // Busy release, the synthetic result and stopped can each dispatch and
      // then throw. Resume only after progress and only for the same owner.
      // At most those three stages and one dequeue attempt remain (#10312).
      const errors = [err]
      for (let attempt = 0; attempt < 4; attempt++) {
        const busy = this._isBusy
        const hadResult = this._turnResultEmitted
        const owedStop = this._owedStopNotice
        try {
          if (!cleanupDone) await endWithoutTurn()
          finishWithoutTurn()
          break
        } catch (cleanupError) {
          errors.push(cleanupError)
          const progressed = (busy && !this._isBusy)
            || (!hadResult && this._turnResultEmitted)
            || (owedStop && !this._owedStopNotice)
          if (!progressed || dequeueAttempted || !canReleaseCleanup()) break
        }
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Failed to finish SDK claim cleanup', { cause: err })
      }
      throw err
    }
    // #7376: a turn starts with no Stop requested, whatever the last one did.
    this._stopRequestedThisTurn = false
    // #10086: traffic from the old query during folder verification is not
    // output or an in-flight tool of this newly admitted turn.
    this._turnOutputSeen = false
    this._inFlightToolStarts.clear()
    // #10071: ...and owes no earlier Stop a `stopped`: this send claimed after that Stop
    // (it was not marked), so reporting it now would end this turn on the clients.
    this._owedStopNotice = false
    // #10069: ...and with no Stop flag armed. Only `interrupt()` arms it, against the
    // query running then, and a Stop during this turn's folder check marks its pending
    // decision instead (#10071: a send overtaken while it verified, for which a Stop
    // does reach the running query, is never admitted): so a flag armed now belongs to
    // an older turn, which this admission supersedes and which no longer reads it. Left
    // armed, it would turn this turn's own provider error into `stopped`.
    this._clearIntentionalStop()
    this._stopCancelledToolUseIds.clear() // #8363
    this._stopResolvedToolUseIds.clear() // #8430
    this._deniedToolMessages.clear() // #8936
    // #8430: ...and with no user Stop in flight, whatever the last turn left (a
    // turn superseded before its teardown never reaches `_clearMessageState`).
    this._permissions.clearUserStopInFlight()
    // #8300: a per-session monotonic turn token. `supersededByNewerTurn`
    // compares against it: unlike a handle comparison it never reverts once
    // a follow-up turn has started and ended.
    this._turnSeq = claimSeq
    // #10069 / #10071: the admitted turn holds the session. A later claim still in its
    // folder check cannot become a turn now (this admission overtakes it, above), so
    // it does not keep the claim: left with it, this live turn would read as
    // superseded until that check resolved, and its result would be dropped as late.
    this._claimOwner = claimSeq
    const turnSeq = this._turnSeq
    this._flushTurnTerminals()
    // The session's resume locator belongs to the newest query. Keep this
    // query's own identity even if it initializes or finishes after a timeout.
    let querySessionId = this._sdkSessionId
    let querySource = null
    // The source label belongs to this query. A late init must still inform
    // billing without changing the successor's resume locator or credential.
    const reportBillingIdentity = msg => {
      this.emit('sdk_billing_identity', {
        sessionId: msg.session_id || querySessionId,
        source: cleanLabel(msg.apiKeySource) || querySource,
        billingClass: msg.billingClass,
      })
    }
    // #9808: a turn this session's own follow-up started; and no stopped work is
    // pending for the list any more, whoever started this turn.
    const startedByFollowup = this._takeFollowupMessageId(sendOptions?.clientMessageId)
    // Read here, not at the offer: a driver releases the session before the offer.
    // A person's message queued behind a driver's turn that flushes before the driver
    // releases the session reads as driven too and gets no follow-up; that is the
    // safe direction, and the list row still says background work was stopped.
    const drivenAtStart = this._probeTurnDriven()
    this._backgroundStoppedWithTurn = null
    // What this turn's end stops, for the follow-up: { kind, description, stopped }.
    const stoppedBackground = []
    // Recorded where the stop is reported, which is BEFORE the turn's result: the
    // session list a client takes at the turn's end is built after the result and
    // must already carry the mark (`backgroundStoppedWithTurn`). A superseded turn
    // leaves the mark to the newer one.
    const noteStoppedBackground = (item) => {
      if (stalled()) return // #10059: a stall-ended turn stops its work quietly
      stoppedBackground.push(item)
      if (!this._isTurnSuperseded(turnSeq) && !this._destroying) {
        this._backgroundStoppedWithTurn = { at: Date.now(), count: stoppedBackground.length }
      }
    }
    this._messageCounter++
    // `msg-{bootPrefix}-{counter}` — see BaseSession constructor for why
    // the boot-unique prefix is needed (#3700). Format change does not
    // affect the wire schema; clients treat messageId as opaque string.
    const messageId = `msg-${this._messageIdPrefix}-${this._messageCounter}`
    this._currentMessageId = messageId
    // This immutable request id remains this query's identity across awaits,
    // timeout recovery and a successor query taking over the session.
    // #10059: one live predicate for "a stream stall ended this turn". It is
    // read at the moment of every emission and shared-state change, never cached
    // across an await: a stall can fire during any of them. The marker stays set
    // until the very last statement of the turn's `finally`.
    const stalled = () => this._stallEndedTurns.has(messageId)
    // Every emission from this turn's own code goes through here, so a
    // stall-ended turn emits nothing but its late spend. Deliberately NOT routed
    // through it: `declaration_turn` (before any stall is possible),
    // `sdk_billing_identity` (cost classification needs it), `models_updated`
    // (a global model-cache correction, not turn traffic), and the stall
    // handler's own emits (it is what ends the turn).
    // #10082: a newer turn has been ADMITTED since this one started. `_turnSeq`
    // moves only at admission and never back, unlike `_claimOwner`
    // (`_isTurnSuperseded`), which a send takes before its folder check and hands
    // back (`releaseClaim`) if it is refused there. So this predicate, not the
    // claim, gates what cannot be undone: dropping this turn's traffic and emits,
    // and refusing its tool requests. While a claim can still be released, this
    // turn behaves as one with no successor.
    const successorAdmitted = () => this._turnSeq !== turnSeq
    // #10082: the same holds for a turn a newer admitted one superseded (its hard
    // timeout already ended it for the client, and the session's live events are
    // the newer turn's): an `error` from its background-work cleanup would surface
    // in that turn and count as its output (`_turnOutputSeen`). Decided at each
    // emit, never cached.
    const emitGuarded = (event, payload) => {
      if (event === 'late_turn_cost') return this.emit(event, payload)
      if (stalled()) return false
      if (event === 'stream_end' && this._hardTimeoutEndedStreams.has(payload?.messageId)) return false
      if (successorAdmitted()) {
        if (event === 'error') (this._log || log).warn(`Superseded turn's ${payload?.code || 'error'} not surfaced: ${payload?.message}`)
        return false
      }
      return this.emit(event, payload)
    }
    const emitTurnEvent = (event, payload) => emitGuarded(event, { ...payload, declarationTurnId: messageId })
    emitGuarded('declaration_turn', { declarationTurnId: messageId })
    // Shared ref so _handleResultTimeout can observe the latest value
    // when it fires (the timer was armed when hasStreamStarted was still
    // false, but the turn may have streamed before the timeout landed).
    const streamState = { hasStreamStarted: false }
    let didStreamText = false
    // #6756 — extended-thinking forwarding. Each thinking / redacted_thinking
    // content block gets a DISTINCT thinking messageId (`<turnId>-thinking-<n>`)
    // so its stream never collides with the response text stream. `thinkingBlocks`
    // maps the SDK stream event `index` → that thinking id so the thinking_delta
    // and content_block_stop events (which carry only the index) route correctly.
    const thinkingBlocks = new Map()
    // #6391 (chat-redesign footer-stat) — thinkingId -> performance.now() when
    // the reasoning block opened, so its content_block_stop can stamp the
    // elapsed `thinkingDurationMs` on the thinking stream_end. Turn-local;
    // entries are deleted alongside thinkingBlocks when the block closes.
    // #6943: monotonic clock (perf_hooks), not Date.now() — wall-clock jumps
    // (NTP step, manual change, DST) would otherwise clamp a backward jump to
    // 0 or inflate a forward jump.
    const thinkingStartMs = new Map()
    let thinkingBlockCount = 0
    let didStreamThinking = false

    const sdkPermMode = this._sdkPermissionMode()
    // Skills MVP (#2957) — append shared skills via SDK systemPrompt.append.
    // Per-skill injection mode (#3200): the append bucket flows through
    // systemPrompt.append; the prepend bucket is concatenated onto the
    // first user message, once per session.
    const skillsText = this._buildSystemPrompt()
    const systemPrompt = { type: 'preset', preset: 'claude_code' }
    if (skillsText) {
      systemPrompt.append = skillsText
    }
    // Don't flip `_skillsPrepended` until _callQuery() has accepted the
    // prompt (#3225). If the call throws synchronously — bad SDK args,
    // missing claude binary in DockerSdkSession's spawnClaudeCodeProcess,
    // etc. — the prepend bucket needs to ride on the next attempt.
    let firstMessagePrefix = ''
    let willPrependSkills = false
    if (!this._skillsPrepended) {
      const prependText = typeof this._buildPrependPrompt === 'function'
        ? this._buildPrependPrompt()
        : ''
      if (prependText) {
        firstMessagePrefix = `${prependText}\n\n---\n\n`
      }
      willPrependSkills = true
    }
    const options = {
      cwd: this.cwd,
      permissionMode: sdkPermMode,
      includePartialMessages: true,
      settingSources: claudeSettingSourcesFor(projectAllowed),
      systemPrompt,
      tools: { type: 'preset', preset: 'claude_code' },
      // The environment for the `claude` child query() spawns, built per turn
      // by the same spawn-env builder every other provider child goes
      // through: the full parent env minus the daemon-owned secrets and any
      // ambiently inherited per-session chroxy values, plus the host
      // identity. A containerised subclass receives it through
      // spawnClaudeCodeProcess's `env` and applies its own allowlist.
      // #9747: on the stored-key route every other credential is removed too;
      // the key travels by pipe (see `createKeyedClaudeSpawn` below).
      env: this._connectionAuthRoute === 'api'
        ? buildClaudeApiKeyRouteEnv(buildSpawnEnv('claude-sdk'))
        : buildSpawnEnv('claude-sdk'),
    }

    // SDK requires this flag when using bypassPermissions
    if (sdkPermMode === 'bypassPermissions') {
      options.allowDangerouslySkipPermissions = true
    }

    if (this.model) {
      options.model = this.model
    }

    // Apply thinking level if set — as Claude Code's effort, or as the legacy
    // budget for a model that predates effort (#8700, `_thinkingOptions`).
    Object.assign(options, this._thinkingOptions())

    // #4306 — magic thinking-keyword escalation. The native Claude Code CLI's
    // interactive REPL scans the user's prompt for keywords (`think`,
    // `think hard`, `think harder`, `megathink`, `ultrathink`) and escalates
    // the thinking budget for that turn. The Agent SDK's `query()` path does
    // NOT do this — the scanner lives in the REPL only. Re-implement it here
    // so the keyword behaviour is consistent between Chroxy and the native CLI.
    //
    // Important: the keyword detection runs against the ORIGINAL prompt
    // (`prompt`), not the transformed one. Voice / typo / etc. transforms
    // (#3203, MessageTransformPipeline) may legitimately rewrite the user's
    // input, but the keyword is a user-intent signal that must come from
    // their literal typed text.
    //
    // The detected budget takes precedence over the dropdown-driven level
    // ONLY when the keyword's budget is larger — otherwise a `think` keyword
    // could *lower* a session that the user already set to `max`. Matches
    // the native CLI's "more thinking, never less" semantic.
    const detectedKeyword = typeof prompt === 'string' ? detectThinkingKeyword(prompt) : null
    if (detectedKeyword) {
      const existing = options.maxThinkingTokens ?? 0
      if (detectedKeyword.budget > existing) {
        options.maxThinkingTokens = detectedKeyword.budget
        // #4828: session-scoped when init has fired.
        ;(this._log || log).info(`Thinking keyword "${detectedKeyword.keyword}" detected — escalating maxThinkingTokens to ${detectedKeyword.budget} for this turn`)
      } else {
        ;(this._log || log).debug(`Thinking keyword "${detectedKeyword.keyword}" detected but session already at higher budget (${existing}) — leaving unchanged`)
      }
    }

    // Sandbox settings (lightweight isolation without Docker)
    if (this._sandbox) {
      options.sandbox = this._sandbox
    }

    // In-process permission handling. In normal modes the SDK's canUseTool
    // request reaches PermissionManager. `bypassPermissions` suppresses those
    // native permission requests, so Auto uses the SDK's PreToolUse hook seam
    // instead: PreToolUse runs before every tool even under bypass, and the
    // callback routes the same (tool,input) pair through PermissionManager.
    // That keeps permission-floor.js as the one protected-path predicate.
    // We forward the SDK-provided `suggestions` to the permission manager
    // so the 'allow always' flow can echo them back via updatedPermissions.
    // Without this, respondToPermission('allowAlways') had nothing to
    // attach to the PermissionResult — and worse, the 2026-04-11 audit
    // (Skeptic) found the old code passed behavior:'allowAlways' which
    // isn't a valid PermissionResult.behavior (SDK only accepts
    // 'allow'|'deny'). The correct shape per the SDK's "always allow"
    // documentation is { behavior: 'allow', updatedPermissions:
    // <suggestions from callback options> }.
    if (this.permissionMode !== 'auto') {
      options.canUseTool = (toolName, input, { signal, suggestions, toolUseID }) =>
        // #10059: a stall-ended turn is over; a prompt from its lingering query is refused, not raised.
        this._stallEndedTurns.has(messageId)
          ? Promise.resolve({ behavior: 'deny', message: 'The turn ended (stream stalled).' })
          // #10082: so is a turn a newer admitted one superseded; its prompt would be raised in that turn.
          : successorAdmitted()
            ? Promise.resolve({ behavior: 'deny', message: 'The turn ended (a newer turn started).' })
            : this._handlePermission(toolName, input, signal, suggestions, toolUseID)
    } else {
      options.hooks = {
        PreToolUse: [{
          // #10059: a stall-ended turn is over; a lingering query's tool call is refused, not raised.
          // #10082: so is a turn a newer admitted one superseded; its prompt would be raised in that turn.
          hooks: [(input, toolUseId, { signal }) => {
            const ended = this._stallEndedTurns.has(messageId)
              ? 'The turn ended (stream stalled).'
              : successorAdmitted() ? 'The turn ended (a newer turn started).' : null
            return ended
              ? Promise.resolve({
                continue: true,
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: ended,
                },
              })
              : this._handleAutoPreToolUse(input, signal, toolUseId)
          }],
          // PermissionManager's default human-decision timeout is 300s. Give
          // its hook callback a small completion margin so the manager owns the
          // timeout result instead of the SDK aborting it first.
          timeout: 310,
        }],
      }
    }

    // Resume existing session if we have one
    if (querySessionId) {
      options.resume = querySessionId
    }

    // Safety timeouts: SOFT warning + HARD cap + STREAM-STALL recovery,
    // all armed on every SDK event. Soft fires `inactivity_warning`
    // (session stays alive); hard fires the existing kill path (force-
    // clear, auto-deny pending perms, emit error); stall (#4467) fires
    // the active-recovery path — clears busy state and emits
    // `error{code:'stream_stall'}` so the dashboard's StreamStallChip
    // can offer a retry without the user having to click Stop. All
    // three paused while a permission prompt is outstanding (#2831) —
    // awaiting user input is not inactivity / not a stall. Windows
    // configurable per server (#3749 / #3899 / #4467) — see BaseSession.
    const SOFT_TIMEOUT_MS = this._resultTimeoutMs
    const HARD_TIMEOUT_MS = this._hardTimeoutMs
    const STALL_TIMEOUT_MS = this._streamStallTimeoutMs
    const resetResultTimeout = () => {
      if (this._resultTimeout) clearTimeout(this._resultTimeout)
      if (this._hardTimeout) clearTimeout(this._hardTimeout)
      if (this._streamStallTimeout) clearTimeout(this._streamStallTimeout)
      this._resultTimeout = null
      this._hardTimeout = null
      this._streamStallTimeout = null
      if (this._resultTimeoutPaused) return
      this._resultTimeout = setTimeout(() => {
        this._resultTimeout = null
        this._handleInactivityWarning(messageId)
      }, SOFT_TIMEOUT_MS)
      this._hardTimeout = setTimeout(() => {
        this._hardTimeout = null
        this._handleHardTimeout(messageId, streamState.hasStreamStarted)
      }, HARD_TIMEOUT_MS)
      // #4467: only arm the stall timer when the operator has not
      // disabled the active-recovery path (value > 0). Soft + hard
      // still apply regardless. Mirrors CliSession._armResultTimeout.
      if (STALL_TIMEOUT_MS > 0) {
        this._streamStallTimeout = setTimeout(() => {
          this._streamStallTimeout = null
          this._handleStreamStall(messageId, streamState.hasStreamStarted)
        }, STALL_TIMEOUT_MS)
      }
    }
    this._resetResultTimeout = resetResultTimeout
    resetResultTimeout()

    // #8030: declared OUTSIDE the try below so the catch block can see them.
    // spawnRefused distinguishes "the binary gate refused this spawn before
    // query() was ever called" from every other turn failure — it must never
    // be routed through the same error-enrichment/container-classification
    // path a real query failure gets. spawnPath is the path this turn actually
    // asked the SDK to spawn (whichever of spawnPreflight()/resolvedBinary won
    // below), used by the post-preflight spawn-failure backstop further down.
    let spawnRefused = false
    let spawnPath = null
    // #8030: flips true on the first message this turn's `for await` loop
    // receives. Gates the spawn-failure backstop below: a labelBinarySpawnFailure
    // re-verify only makes sense for a failure BEFORE any SDK output — once a
    // message has streamed, the binary plainly launched fine and a later
    // failure is something else entirely.
    let receivedAnyMessage = false
    // #8223: an authentication failure can reach this turn twice — as an assistant
    // message carrying `error: 'authentication_failed'`, and again as the query
    // throwing. Declared outside the try for the same reason as the flags above;
    // the first one to surface it wins, so a turn shows one AUTH_REQUIRED.
    let authRequiredEmitted = false
    // #8300: the turn's streaming input handle (set once `_createTurnInput`
    // runs inside the try); the `finally` ends it on every exit path.
    let input = null
    // #8300: a zero-turn `result` held back as a probable orphan-task notice
    // (see ORPHAN_NOTICE_CONFIRM_MS), the timer that takes it as the real
    // result if no `init` follows, and whether this turn has seen the prompt
    // actually run (assistant output, stream events or tool results) — a
    // result after that is the prompt's own whatever its num_turns says.
    let heldNoticeResult = null
    let noticeTimer = null
    let promptActivitySeen = false
    // #8300: set when `finishTurn` closed the query on purpose (background
    // work still live at the prompt's result), so the abort the SDK then
    // throws is logged, not surfaced as a turn error.
    let closedAfterResult = false
    // #8300: the held-result window finalizes the turn itself (see the
    // timer in `case 'result'`); the loop awaits that work before its finally
    // runs, so the two can never finish the same turn twice.
    let timerFinish = null
    // #8300: this turn's own query handle, so the `finally` only clears
    // `this._query` when it still points here — a follow-up turn that started
    // while this one was draining must keep its handle.
    let turnQuery = null
    // #8321: this turn's entry in `_drainingTurn`; ended in the `finally`.
    let turnDrain = null
    // #8300: the task ids THIS turn saw start. The roster is shared per
    // session, so a turn that finishes after a follow-up turn has started
    // must only stop and report the tasks it owns, never the successor's.
    const turnTaskIds = new Set()
    // #8302: the background SHELL ids this turn's tool_results announced. A shell
    // is owned by the process that started it, and on this provider that is the
    // turn's own per-turn process: once the turn's query is closed nothing can
    // ever read the shell's output or hear its completion, so it must not keep
    // the session "running". Kept apart from `turnTaskIds` because a shell can
    // be tracked without a `task_started` ever naming it (an older CLI build,
    // `skip_transcript`), and that is exactly the shell no other path releases.
    const turnShellIds = new Set()
    // #8302: release every shell this turn started. `clearBackgroundShell` is a
    // no-op for an id that is not tracked, so this is idempotent and is called
    // from both the normal turn end and the `finally`. It never touches a shell
    // another turn tracked: a follow-up turn that took the session owns its own.
    const reapTurnShells = () => {
      for (const shellId of turnShellIds) this.clearBackgroundShell(shellId)
    }
    // #8302: set when the turn's query threw. Its control channel is then gone,
    // so a stop request cannot be made (and must not be pretended to have been).
    let queryFailed = false
    let queryClosed = false
    // #8329: set by the catch when the user's Stop is what aborted the turn, so the
    // shell report says "stopped" rather than "ended abnormally".
    let endedByUserStop = false
    // #8302: THE routine that asks the CLI to stop the turn's still-tracked
    // shells and turns the answers into reports. Used by the prompt's own result
    // (`finishTurn`, for shells no live task names) AND by the `finally` (every
    // other exit: a throw, an abort), so an abnormal exit cannot drop a spawned
    // shell silently. Idempotent: it only sees shells still tracked, and a shell
    // it handled is released by the caller, so the second call finds nothing.
    //
    // `outcome` per shell:
    //   'stopped'     the CLI acknowledged the stop
    //   'unconfirmed' it did not — rejected (a shell-only id the CLI never
    //                 named, a task already gone), timed out, or the channel was
    //                 not usable to ask at all. Termination is UNKNOWN, and is
    //                 worded that way: "it may still be running" would claim more
    //                 than we know, "could not be stopped" more than we tried.
    const turnShellsToStop = () => [...turnShellIds]
      .filter((shellId) => this._pendingBackgroundShells.has(shellId))
      .filter((shellId) => !reportedShellIds.has(shellId))
      .map((shellId) => ({
        taskId: shellId,
        toolUseId: null,
        taskType: 'local_bash',
        description: this._pendingBackgroundShells.get(shellId)?.command || shellId,
        background: true,
      }))
    const reportedShellIds = new Set()
    const stopTurnShells = (shells, channelUsable) => Promise.all(shells.map(async (task) => {
      if (channelUsable) {
        ;(this._log || log).warn(`Background shell "${task.description}" (${task.taskId}) was still running at the turn's end; stopping it with the turn`)
      }
      const stopped = channelUsable ? await this._stopLiveTask(turnQuery, task.taskId) : false
      return { task, outcome: stopped ? 'stopped' : 'unconfirmed', asked: channelUsable }
    }))
    const reportTurnShells = (results) => {
      for (const { task, outcome, asked } of results) {
        if (reportedShellIds.has(task.taskId)) continue
        reportedShellIds.add(task.taskId)
        if (stalled()) continue
        noteStoppedBackground({ kind: 'shell', description: task.description, stopped: outcome === 'stopped' })
        const tail = 'A claude-sdk session runs background work only within the turn that started it.'
        emitTurnEvent('error', {
          code: 'background_task_ended_with_turn',
          message: outcome === 'stopped'
            ? `Background shell "${task.description}" was still running when the turn ended and was stopped with it; ${tail}`
            : asked
              ? `Background shell "${task.description}" was still running when the turn ended; the CLI did not acknowledge a stop request, so its termination is UNCONFIRMED. ${tail}`
              : `Background shell "${task.description}" was still tracked when the turn ${endedByUserStop ? 'was stopped' : 'ended abnormally'}; the turn's query was no longer usable, so it could not be asked to stop and its termination is UNCONFIRMED. ${tail}`,
          toolUseId: null,
          taskId: task.taskId,
          stopped: outcome === 'stopped',
          unconfirmed: outcome !== 'stopped',
          recoverable: true,
        })
      }
    }
    // #8300: true once a follow-up turn owns the session (it started while
    // this one was still draining or stopping work, after a hard timeout or
    // stream stall cleared busy). This turn then only reports and ends its
    // own process; it must not clear busy state or flush the queue, which
    // belong to the newer turn.
    const supersededByNewerTurn = () => this._isTurnSuperseded(turnSeq)

    this._liveTurnIds.add(messageId)
    try {
      // #7986 / #8030: point the SDK at the installed `claude` binary on every
      // turn. The desktop bundle does not ship the SDK's own platform binary,
      // and without pathToClaudeCodeExecutable query() throws ("Native CLI
      // binary ... not found") even when a subclass supplies
      // spawnClaudeCodeProcess. The SDK execs a NEW process per turn, so
      // "verified at session-create" only covers turn one — `_gatedSpawnBinary`
      // (BaseSession; the gate is SessionManager's `spawnPreflight` opt)
      // re-runs the full binary gate against the create-time-pinned path
      // before every subsequent spawn too. Falls back to a plain
      // `resolvedBinary` read when no gate was wired (a direct `new
      // SdkSession(...)` caller that bypassed SessionManager, or a test).
      // Set BEFORE _augmentQueryOptions so a subclass can read it; a subclass
      // that CHANGES it is refused below, since the new path was never checked.
      //
      // Everything in this inner try runs before query() and decides WHAT would
      // be exec'd, so any throw here is a pre-dispatch refusal (spawnRefused).
      try {
        // #8035: an empty path would leave pathToClaudeCodeExecutable unset,
        // and the SDK would then fall back to its own bundled binary —
        // unverified. `_gatedSpawnBinary` (BaseSession) throws
        // PROVIDER_BINARY_UNVERIFIED for that case; any error the gate itself
        // throws propagates unchanged.
        spawnPath = this._gatedSpawnBinary('claude')
        options.pathToClaudeCodeExecutable = spawnPath

        // #9747: read per turn, so a key that was removed or replaced takes
        // effect on the next message. No stored key refuses the turn here.
        if (this._connectionAuthRoute === 'api') {
          options.spawnClaudeCodeProcess = createKeyedClaudeSpawn(requireStoredAnthropicKey())
        }

        // Allow subclasses to augment query options (e.g. DockerSdkSession
        // injects spawnClaudeCodeProcess here)
        this._augmentQueryOptions(options)
        if (options.pathToClaudeCodeExecutable !== spawnPath) {
          const err = new Error('A provider hook changed the claude binary path after it was verified; this turn was not sent.')
          err.code = 'PROVIDER_BINARY_UNVERIFIED'
          throw err
        }

        // #8030 review: a containerised subclass runs claude INSIDE its
        // container through spawnClaudeCodeProcess, and pathToClaudeCodeExecutable
        // is the HOST binary, which no gate has checked (containerised providers
        // get no spawnPreflight). Without the hook — e.g. DockerSdkSession before
        // `docker run` has returned a container id — query() would exec the host
        // claude outside the container. Refuse instead.
        if (this.constructor.capabilities?.containerized && typeof options.spawnClaudeCodeProcess !== 'function') {
          const err = new Error('The session container is not ready, so this turn was not sent (it would otherwise run the host claude outside the container). Retry once the container has started.')
          err.code = 'CONTAINER_SPAWN_UNAVAILABLE'
          throw err
        }
      } catch (err) {
        spawnRefused = true
        throw err
      }

      // If attachments present, build multimodal content blocks
      const promptWithSkills = firstMessagePrefix
        ? `${firstMessagePrefix}${transformedPrompt}`
        : transformedPrompt
      const promptContent = attachments?.length
        ? buildContentBlocks(promptWithSkills, attachments)
        : [{ type: 'text', text: typeof promptWithSkills === 'string' ? promptWithSkills : String(promptWithSkills ?? '') }]
      // #8300: the prompt goes to query() as a STREAMING input (an async
      // iterable of one user message), never as a plain string. With a string
      // the Agent SDK marks the query single-turn and closes the CLI's stdin at
      // the FIRST `result` it sees — and on `--resume` the first result can be
      // the orphan-task notice turn, not the prompt's: the prompt then runs
      // with no channel for `canUseTool`/PreToolUse, every tool call is
      // cancelled with the generic "user doesn't want to take this action"
      // text, and no permission_request ever reaches a client. With an
      // iterable the SDK closes stdin only after the iterable ENDS, and this
      // turn ends it in `finishTurn` — after the result that answers the
      // prompt — or in the `finally` below, so stdin is never left open past
      // the turn either.
      input = this._createTurnInput({
        type: 'user',
        session_id: querySessionId || '',
        message: { role: 'user', content: promptContent },
        parent_tool_use_id: null,
      }, { held: this._connectionAuthRoute === 'api' })
      this._turnInput = input
      const queryArgs = { prompt: input.iterable, options }
      this._query = this._callQuery(queryArgs)
      turnQuery = this._query
      turnDrain = { query: turnQuery, waitTimer: null, forceTimer: null, busyClearedAt: null }
      this._drainingTurn = turnDrain
      // #9747: the prompt stays here until Claude Code confirms which credential
      // it will use, so a refusal costs nothing on any account.
      if (this._connectionAuthRoute === 'api') {
        try {
          await assertClaudeUsesApiKey(turnQuery)
          // A Stop, a close or a timeout during the check ended this turn.
          if (this._intentionalStop || this._destroying || !this._isBusy || supersededByNewerTurn()) {
            const err = new Error('The turn was aborted before its prompt was sent')
            err.name = 'AbortError'
            throw err
          }
        } catch (err) {
          // Only the route's own refusals are complete messages; a process that
          // failed to start keeps the usual labelling in the catch below.
          if (err instanceof ClaudeApiKeyRouteError) spawnRefused = true
          else reportInputAdmission(sendOptions, spawnRefusalAdmission(err))
          queryClosed = true
          input.end()
          try { turnQuery.close?.() } catch { /* already closed */ }
          throw err
        }
        input.release()
      }
      // A message already waited while busy had cleared before this query existed.
      if (!this._isBusy && this._outgoingQueue.length) this._armDrainRelease()
      reportInputAdmission(sendOptions, { status: 'accepted', delivery: 'dispatch_started' })
      // #5269: a fresh turn — drop any task_id mappings left over from a prior
      // turn (every subagent should clear via task_notification, but a turn
      // aborted before its notifications would otherwise strand entries).
      this._taskIdByToolUseId.clear()
      // #8300: the live-task roster is NOT cleared here: a previous turn may
      // still be finishing (stopping its own tasks) and reads its entries by
      // the ids it saw start; a stale entry can never match a later turn.

      // _callQuery returned an iterable without throwing — the prepend
      // bucket is committed to this turn's prompt, so flip the flag (#3225).
      // If _callQuery threw synchronously, control falls into the catch
      // below with the flag still false, ensuring the next retry
      // re-includes the prepend skills.
      if (willPrependSkills) {
        this._skillsPrepended = true
      }

      // #8300: a held zero-turn result turned out to be the orphan-task
      // notice — the CLI went on with the prompt in the same process. Called
      // from the next `init` (the usual confirmation), from any prompt
      // activity, and from a further result; each is stronger evidence than
      // the 2 s window, which must never fire under a running prompt.
      const confirmHeldNotice = (how) => {
        if (heldNoticeResult === null) return
        heldNoticeResult = null
        if (noticeTimer) {
          clearTimeout(noticeTimer)
          noticeTimer = null
        }
        if (this._stallEndedTurns.has(messageId)) return // #10059: the client heard nothing of this turn since its stall
        ;(this._log || log).info(`Claude Code replayed a background task left over from an earlier turn (${how}); the prompt runs in the same process`)
        emitGuarded('message', {
          type: 'system',
          subtype: 'orphan_task_notice',
          content: 'A background task from an earlier turn ended with that turn; Claude Code noted it and is now running this prompt.',
          timestamp: Date.now(),
        })
      }

      // #8300: the prompt's own result ends the turn. A closure rather than a
      // `case` body so the held-notice timer and the post-loop fallback can
      // run the identical turn end. Idempotent: whichever of the three callers
      // gets here first finishes the turn, the others return. `heldPath` says
      // this is a held zero-turn result taken as the prompt's own (the CLI is
      // idle or already gone), so no context-usage snapshot is requested.
      let turnFinished = false
      // #8300: end this turn's own process, once. Used when live work would
      // keep it alive past the result, when a finished turn keeps receiving
      // messages (the process lingered), and when destroy() lands mid-stop.
      // (`queryClosed` itself is declared with the turn's other flags, above the
      // try, because the `finally` reads it too — #8302.)
      // #8300: set once finishTurn's stop requests have been answered (or
      // timed out). A message that lands during the stops must not close the
      // query first: the real SDK rejects pending control requests on close,
      // and a stop the CLI had already carried out would be reported as failed.
      let stopsDone = false
      const closeTurnQuery = () => {
        if (queryClosed || !turnQuery) return
        queryClosed = true
        closedAfterResult = true
        try {
          if (typeof turnQuery.close === 'function') turnQuery.close()
        } catch (closeErr) {
          ;(this._log || log).warn(`Query close after result failed: ${closeErr?.message || closeErr}`)
        }
      }
      // #8321: the drain bound closes the query through the turn's own close, so
      // the abort the SDK then throws is logged, not reported as a turn error.
      if (turnDrain) turnDrain.close = closeTurnQuery
      const finishTurn = async (msg, { heldPath = false } = {}) => {
        if (turnFinished) return
        turnFinished = true
        // Capture the accepted result before task stops or context sampling
        // can let a successor finish first. Held orphan notices never get here.
        const resultSessionId = msg.session_id || querySessionId
        // #10059: a stream stall already ended this turn (synthetic result +
        // stream_end) and aborted the query only best-effort, so the provider's
        // own result can still arrive. The turn does not end a second time, and
        // the client hears nothing more about it.
        // Read it afresh wherever it matters: a stall can fire during any of the
        // awaits below (task stops, context sampling).
        // Deliberate even for a stall-ended turn: the provider's own session id
        // is the better one to resume from.
        if (msg.session_id && !supersededByNewerTurn()) {
          this._sdkSessionId = msg.session_id
          this._sessionId = msg.session_id
        }
        // #8300: background work the CLI started this turn and has not
        // closed. The turn's process cannot outlive the turn, and the SDK
        // provider cannot service a task past the result (its tool calls
        // would be cancelled and its notification turn left unserviced), so
        // the work is stopped with the turn and each loss is said out loud —
        // never a silent cancellation.
        //
        // Stops go to THIS turn's query (`turnQuery`), never `this._query`,
        // which a follow-up turn may own by now. Asked in parallel and
        // bounded, so N hung tasks cost one STOP_TASK_TIMEOUT_MS, not N.
        const liveWork = this._liveBackgroundWork().filter((task) => turnTaskIds.has(task.taskId))
        // Only this turn's own tasks leave the roster: a follow-up turn that
        // took the session owns whatever else is in it.
        for (const task of liveWork) this._liveBackgroundTasks.delete(task.taskId)
        // #8302: a shell this turn's tool_result announced that no live task
        // names (no `task_started`, or a `skip_transcript` one) is still a shell
        // the CLI spawned, and a spawned shell can outlive the query (verified
        // live, above). Releasing it silently would leave it running, unreported.
        // So it goes through the SAME bounded stop pass and the SAME report as a
        // rostered task, and is released afterwards. Only shells still tracked:
        // one a notification already closed is gone from the tracker.
        const rosteredIds = new Set(liveWork.map((task) => task.taskId))
        const shellOnlyWork = turnShellsToStop().filter((task) => !rosteredIds.has(task.taskId))
        const stopWork = [...liveWork, ...shellOnlyWork]
        const [stopResults, shellOnlyResults] = await Promise.all([Promise.all(liveWork.map((task) => {
          const kind = task.taskType === 'local_bash' ? 'shell' : 'subagent'
          ;(this._log || log).warn(`Background ${kind} "${task.description}" (${task.taskId}) was still running at the turn's result; stopping it with the turn`)
          // Ask the CLI to stop the task while the control channel is still
          // open: closing the query alone ends the CLI, not a shell it spawned
          // (verified live: the shell outlived `close()`), so the report below
          // says which of the two happened.
          return this._stopLiveTask(turnQuery, task.taskId).then((stopped) => ({ task, kind, stopped }))
        })), stopTurnShells(shellOnlyWork, true)])
        // destroy() may have landed during the stops: it owns the UX from here
        // and has removed every listener, so nothing is emitted — but the
        // process is still ended, or a live task would keep it (and this
        // parked loop) alive for good.
        stopsDone = true
        if (this._destroying) {
          if (input) input.end()
          closeTurnQuery()
          return
        }
        // A hard timeout or stream stall during the stops may have cleared
        // busy and let a follow-up turn start: the session's state is then
        // that turn's, and this one only reports and ends its own process.
        const superseded = supersededByNewerTurn()
        for (const { task, kind, stopped } of stopResults) {
          // A stall-ended turn stops its work quietly: the client already saw the
          // stall, so no report, no stopped-background note, no follow-up offer.
          noteStoppedBackground({ kind, description: task.description, stopped })
          emitTurnEvent('error', {
            code: 'background_task_ended_with_turn',
            message: stopped
              ? `Background ${kind} "${task.description}" was still running when the turn ended and was stopped with it; a claude-sdk session runs background work only within the turn that started it.`
              : `Background ${kind} "${task.description}" was still running when the turn ended; the CLI did not acknowledge a stop request, so its termination is UNCONFIRMED. A claude-sdk session runs background work only within the turn that started it.`,
            toolUseId: task.toolUseId,
            taskId: task.taskId,
            stopped,
            unconfirmed: !stopped,
            recoverable: true,
          })
          // A background shell's `task_id` is the shell id the tool_result
          // announced ("Command running in background with ID: <id>"), which
          // `_recordBackgroundShellsFromToolResults` tracked as pending work
          // (#4307). The shell dies with the turn's process, so drop it now:
          // left in place it keeps the roster busy ("waiting on background
          // work") for a shell nothing will ever read (#8302's shape).
          if (task.taskType === 'local_bash') this.clearBackgroundShell(task.taskId)
        }
        // #8302: and any shell this turn tracked that no live task named (see
        // `turnShellIds`), reported through the same routine the abnormal-exit
        // path uses. The process that could report on it ends with the turn.
        // Before the result is emitted, so the idle snapshot a client takes at
        // the result already reads idle.
        reportTurnShells(shellOnlyResults)
        reapTurnShells()

        // Correct any static context-window guess using the SDK's
        // authoritative per-model values. Only cache + broadcast when
        // a value actually changed to avoid thrashy writes / UI churn.
        let contextWindowChanged = false
        if (msg.modelUsage && typeof msg.modelUsage === 'object') {
          const missingIds = []
          for (const [modelId, usage] of Object.entries(msg.modelUsage)) {
            if (usage && typeof usage.contextWindow === 'number') {
              if (updateContextWindow(modelId, usage.contextWindow)) {
                contextWindowChanged = true
              }
            } else {
              missingIds.push(modelId)
            }
          }
          // Drift signal: at least one modelUsage entry was missing a
          // numeric contextWindow. Catches both total drift (field renamed
          // or removed upstream) and partial drift (schema updated for one
          // model family before another). Log a redacted sample so a
          // future regression is diagnosable without flooding info-level
          // output.
          if (missingIds.length > 0) {
            const sampleId = missingIds[0]
            const sampleKeys = Object.keys(msg.modelUsage[sampleId] || {})
            // #4828: session-scoped (result handler runs strictly post-init).
            ;(this._log || log).debug(
              `modelUsage partial drift: contextWindow missing for modelIds=${JSON.stringify(missingIds)} sampleKeys=${JSON.stringify(sampleKeys)}`
            )
          }
        }
        if (contextWindowChanged) {
          saveModelsCache()
          // Notify connected clients so the picker / budget UI picks up
          // the corrected window without waiting for the next refresh.
          this.emit('models_updated', { models: getModels() })
        }

        // #6769: end-of-turn occupancy snapshot via the SDK's
        // getContextUsage() control API — the same number Claude Code's
        // own /context shows. Queried while `this._query` is still live
        // (we're inside the for-await; the CLI process is alive until
        // the generator completes). `msg.usage` below is the per-turn
        // BILLING aggregate (summed across agent-loop rounds) and must
        // never be read as occupancy — see context-window.ts (#6769).
        // Null on timeout/old-CLI/error → field omitted → clients keep
        // their previous snapshot (or the honest dash state).
        // The snapshot asks the session's current query, which a superseding
        // turn would own; a superseded turn reports without one.
        const contextUsageSnapshot = (heldPath || superseded || stalled()) ? null : await this._getContextUsageSnapshot()

        await this._settleTurnTerminal(turnSeq, () => {
        if (this._destroying) return
        // #10075: a superseded turn's stream was already ended for the client
        // (its hard timeout emitted `stream_end`); one now would end the
        // successor's stream on the client.
        if (streamState.hasStreamStarted && !stalled() && !successorAdmitted()) {
          const outcome = outcomeFromSdkResult(msg)
          emitGuarded('stream_end', { messageId, ...(msg.is_error === true || (outcome && outcome !== 'completed') ? { interrupted: true } : {}) })
          // Ended: a stall firing during the awaits below must not end it again.
          streamState.hasStreamStarted = false
        }

        // The stall may have fired during the snapshot: from here on this turn
        // is either still ours to end, or it is over and only reports spend.
        const endedByStall = stalled()

        // #8153: emit plan_ready before result — mirrors CliSession's
        // "the turn that calls ExitPlanMode ends with a normal result
        // event" ordering. `_planAllowedPrompts` is only non-null once
        // ExitPlanMode's tool_use block has been parsed (see
        // _handleToolUseBlock's 'exit_plan' branch above).
        if (!endedByStall && !successorAdmitted() && this._inPlanMode && this._planAllowedPrompts !== null) {
          emitGuarded('plan_ready', { allowedPrompts: this._planAllowedPrompts })
          this._inPlanMode = false
          this._planAllowedPrompts = null
        }

        // #10075: a turn a newer one superseded is over for the client too. It
        // can only be superseded once its busy state was cleared, which is
        // after the client saw it end: a hard timeout (error, no result), a
        // stall (synthetic result), or its own result. Emitted as `result`,
        // this late one would land as the live result of whichever turn holds
        // the session now: BaseSession would word it with that turn's Stop
        // flags (`endedByStop`) and count it as that turn's terminal result,
        // and a client would take it as that turn's end. Decided here, with no
        // await between the check and the emit below. A provisional claim has
        // resolved before this disposition runs; only admission retires it.
        if (endedByStall || successorAdmitted()) {
          // The provider billed this turn, so its cost and usage are still
          // reported, on an event that is not a turn end. The synthetic stall
          // result carried `cost: null`, so nothing was counted for the turn
          // yet; dropping this would lose real spend, and re-emitting `result`
          // would end the turn twice (stream_end, agent_idle, the session_list
          // turn-end refresh, an orchestration TurnDriver's first terminal
          // event). The session manager folds `late_turn_cost` into the same
          // cost and usage accumulators a `result` feeds (for a superseded
          // turn: its tokens, no dollar charge, as it did for its `result`).
          emitTurnEvent('late_turn_cost', {
            sessionId: resultSessionId,
            cost: msg.total_cost_usd,
            usage: msg.usage,
            modelUsage: normalizeSdkModelUsage(msg.modelUsage),
          })
          streamState.hasStreamStarted = false
          if (input) input.end()
          if (stopWork.length) closeTurnQuery()
          return
        }

        // #4628: sweep any orphan tool_starts before emitting result
        // so the dashboard's activeTools clears as part of the same
        // turn-end burst. _clearMessageState (called next) would also
        // clear the in-flight map but without broadcasting synthetic
        // tool_results to the dashboard.
        // Not superseded (checked just above, nothing awaited since), so the
        // in-flight tool_starts `_emitResult` sweeps are this turn's own.
        this._emitResult({
          sessionId: resultSessionId,
          cost: msg.total_cost_usd,
          duration: msg.duration_ms,
          usage: msg.usage,
          // #6692: surface the per-model split + turn metadata the SDK
          // already reports instead of discarding them. Additive — every
          // existing result consumer ignores unknown fields.
          numTurns: Number.isFinite(msg.num_turns) ? msg.num_turns : null,
          apiDurationMs: Number.isFinite(msg.duration_api_ms) ? msg.duration_api_ms : null,
          modelUsage: normalizeSdkModelUsage(msg.modelUsage),
          // #6769: occupancy snapshot (or absent when unavailable).
          // Wire field is contextOccupancy — NOT contextUsage — so it can
          // never be confused with the billing `usage` aggregate above.
          ...(contextUsageSnapshot ? { contextOccupancy: contextUsageSnapshot } : {}),
          // #7326: why the turn ended (truncated by max_tokens / max turns /
          // budget, refused, ...). Omitted when the SDK reported nothing we map.
          declarationTurnId: messageId,
          declarationEligible: !this._stdinForwardingDisabled && sdkDeclarationEligible(msg),
          ...turnOutcomeField(outcomeFromSdkResult(msg)),
          // #9241: `aborted_*` is the SDK saying the abort ended the turn.
          ...(outcomeFromSdkResult(msg) === 'stopped' ? { stopRequested: true } : {}),
        }, 'turn_ended_with_orphan_tool_start', { completion: 'normal' }) // #7376

        // #7340: NOT `{ turnEndedCleanly: true }`, however much this looks
        // like CliSession's `result` branch -- and the difference is the
        // whole reason that flag is opt-in.
        //
        // CliSession owns a PERSISTENT stream-json child that spans turns,
        // so after its `result` a backgrounded subagent's
        // `task_notification` still arrives. SdkSession creates one
        // `query()` PER TURN (`sendMessage`: "Each call creates a new
        // query() with resume"), and this turn ends it a few lines below:
        // the streaming input is released, and with live background work
        // the query is closed outright (#8300). No `task_notification` can
        // arrive for an agent spared here -- and every recovery route is
        // closed too: `_handleHardTimeout` / `_handleStreamStall`
        // early-return on `!_isBusy`, `interrupt()` early-returns on a null
        // `_query`, and `cancelActivity` answers `not-supported`. The agent
        // would be stranded until `destroy()`, pinning the session as
        // working -- the failure #7340 names as the worse one.
        //
        // The subagent dies with the query, so completing it here is not
        // merely safe, it is accurate -- and #8300 says so to the client
        // (the `background_task_ended_with_turn` error above) instead of
        // leaving the loss silent. Exempting on this path needs the query
        // kept alive past `result`, which is a much larger change.
        if (!supersededByNewerTurn() && !stalled()) this._clearMessageState({ completion: 'normal' }) // #7376

        })

        // #8300: the prompt is answered — release the streaming input so the
        // SDK closes the CLI's stdin and the process exits once idle. With
        // live background work the process would NOT go idle (the task keeps
        // it alive with its tools cancelled), so the query is closed outright;
        // the abort that follows is expected (see `closedAfterResult`).
        streamState.hasStreamStarted = false
        if (input) input.end()
        if (stopWork.length) closeTurnQuery()
      }

      // #10082: a superseded turn's messages that still run through the switch
      // below, whose branches leave the newer turn's state alone for it: its
      // `init` (its own query identity and billing), its `task_started` (rostered
      // so its own end stops the task, but no agent node or cancel mapping), and
      // the notifications that close its own tasks and shells (keyed by its own
      // task ids; its agents were completed by its hard timeout, so finalizing
      // one again is a no-op).
      const supersededPassesThrough = (msg) => msg?.type === 'system' && SUPERSEDED_TURN_SYSTEM_SUBTYPES.has(msg.subtype)
      // #10082: what a superseded turn still records from a message it otherwise
      // drops. Only turn-local state and work its own end must stop: a background
      // shell its tool_result announced (the process that could stop it is this
      // turn's) and the held-notice evidence (`promptActivitySeen`).
      const supersededTurnBookkeeping = (msg) => {
        if (msg?.type !== 'stream_event' && msg?.type !== 'assistant' && msg?.type !== 'user') return
        promptActivitySeen = true
        confirmHeldNotice('output followed it') // emits nothing for a superseded turn
        if (msg.type === 'user') this._recordBackgroundShellsFromToolResults(msg.message?.content, turnShellIds)
      }
      for await (const msg of this._query) {
        if (this._destroying) break
        // #8300: a finished turn expects nothing more; a message after the
        // finish means the process lingered (work this turn could not see
        // kept it alive). It is not relayed into a turn that is over — the
        // process is ended instead, and the first such message is logged.
        if (turnFinished) {
          // Only another turn's traffic means the process lingered: an init,
          // assistant output, stream events or tool results. Bookkeeping
          // that routinely follows a result (task_updated/task_notification
          // after a stop, status, hook events) is dropped quietly.
          const lingering = msg?.type === 'assistant' || msg?.type === 'stream_event' || msg?.type === 'user' ||
            (msg?.type === 'system' && msg?.subtype === 'init')
          if (lingering && stopsDone && !queryClosed) {
            ;(this._log || log).warn(`SDK message after the turn's result (${msg?.type}/${msg?.subtype || ''}); ending the lingering process`)
            closeTurnQuery()
          }
          continue
        }
        // #10059: a stream stall ended this turn. The query's remaining traffic
        // (buffered stream_start, deltas, tool_start, messages, plan_ready, ...)
        // belongs to a turn the client has seen end, and must neither reach it,
        // mutate session state nor re-arm the timers. Only the provider's result
        // passes, to report its spend in `finishTurn`.
        if (this._stallEndedTurns.has(messageId) && msg?.type !== 'result') continue
        receivedAnyMessage = true // #8030: gates the spawn-failure backstop below
        // #10082: a turn a newer admitted one superseded is over for the client
        // too (its hard timeout ended it), and the session's live events and
        // shared state (in-flight tools, plan state, fork boundary, agents, the
        // task-id map) are the newer turn's. Its query's remaining traffic is dropped like a
        // stall-ended turn's, except what this turn's own end and accounting
        // need: the provider result (spend, `finishTurn`), the system messages in
        // `supersededPassesThrough` (its own query identity, billing and task
        // roster), and `supersededTurnBookkeeping`. Decided per message, and only
        // for an admitted successor (`successorAdmitted`): a dropped message is
        // never replayed, and a claim still in its folder check may be handed back.
        if (msg?.type !== 'result' && successorAdmitted() && !supersededPassesThrough(msg)) {
          supersededTurnBookkeeping(msg)
          continue
        }
        // A superseded turn's traffic must not re-arm the session's
        // inactivity timers against the successor.
        if (!supersededByNewerTurn() && !stalled()) resetResultTimeout() // Any SDK event = activity, reset inactivity timer

        switch (msg.type) {
          case 'system': {
            if (msg.subtype === 'init') {
              // #8300: a second `init` right after a zero-turn `result` is the
              // CLI starting the prompt's own turn in the same process — the
              // held result was the orphan-task notice. Say so once and keep
              // the turn open; the prompt's result is still to come.
              confirmHeldNotice('a second init followed it')
              querySessionId = msg.session_id || querySessionId
              querySource = cleanLabel(msg.apiKeySource)
              reportBillingIdentity(msg)
              if (supersededByNewerTurn()) break
              this._sdkSessionId = msg.session_id
              this._sessionId = msg.session_id
              // #4828: bind the session-scoped logger now that session_id
              // is known. Subsequent log lines route through the WsServer
              // log fan-out (#4787) to dashboards bound to this session.
              this._log = loggerForSession('sdk', msg.session_id)
              // #3687: persist the actual model the SDK booted with so
              // sendSessionInfo (replay on reconnect / tab switch) reports
              // the truth instead of `null` when the user didn't specify a
              // model.
              if (typeof msg.model === 'string' && msg.model) {
                this.bootedModel = msg.model
              }
              ;(this._log || log).info(`Session initialized: ${msg.session_id} (model: ${msg.model})`)
              this._recordObservedApiKeySource(msg.apiKeySource)
              emitGuarded('ready', {
                sessionId: msg.session_id,
                model: msg.model,
                tools: msg.tools || [],
              })
              // Emit MCP server status if present (including empty list to clear stale state)
              if (Array.isArray(msg.mcp_servers)) {
                if (msg.mcp_servers.length > 0) {
                  // #4828: session-scoped (post-init).
                  ;(this._log || log).info(`MCP servers: ${msg.mcp_servers.map(s => `${s.name}(${s.status})`).join(', ')}`)
                }
                emitGuarded('mcp_servers', { servers: msg.mcp_servers })
              }
              // Fetch dynamic model list from SDK (non-blocking)
              this._fetchSupportedModels()
              // #8700: and the effort this turn actually runs at (non-blocking).
              // Caught here because nothing awaits it: a throwing listener on the
              // `thinking_level_changed` it emits must not become an unhandled
              // rejection, which ends the daemon (#5313).
              this._readEffectiveEffort().catch((err) => {
                ;(this._log || log).warn(`Effort report failed: ${err?.message || err}`)
              })
            } else if (msg.subtype === 'task_started') {
              // #5269: a Task subagent started. The SDK message carries BOTH
              // the subagent's `task_id` (needed by query.stopTask) and the
              // originating `tool_use_id` (the id chroxy keys agent nodes by).
              // Capture the mapping so cancelActivity() can translate an
              // activity id back to a stoppable task. No client-facing emit —
              // the agent node already exists via agent_spawned.
              // #10082: a turn a newer admitted one superseded gets no mapping: the
              // map is that turn's, and a cancel would reach that turn's query.
              const supersededNow = successorAdmitted()
              if (!supersededNow) this._captureTaskId(msg.tool_use_id, msg.task_id)
              // #8300: remember the task until its `task_notification`. Only a
              // task the CLI itself flags `is_backgrounded` counts as live work
              // at the prompt's result: a foreground Bash is ALSO reported as a
              // `local_bash` task (with `is_backgrounded: false`) and settles
              // before the result, so the task type alone says nothing. A
              // `task_updated` patch can flip the flag later (Ctrl+B-style
              // backgrounding). `skip_transcript` marks ambient housekeeping
              // work the user never started; it is never reported as a loss.
              if (typeof msg.task_id === 'string' && msg.task_id && msg.skip_transcript !== true) {
                turnTaskIds.add(msg.task_id)
                this._liveBackgroundTasks.set(msg.task_id, {
                  taskId: msg.task_id,
                  toolUseId: typeof msg.tool_use_id === 'string' ? msg.tool_use_id : null,
                  taskType: typeof msg.task_type === 'string' ? msg.task_type : 'unknown',
                  description: typeof msg.description === 'string' && msg.description
                    ? msg.description
                    : 'Background task',
                  background: msg.is_backgrounded === true,
                })
              }
              // #7340: `task_started` is the provider's OWN lifecycle event and
              // carries `is_backgrounded` — authoritative where the tool input
              // is only the model's request. It also arrives regardless of what
              // the subagent tool is NAMED, so tracking survives a future
              // rename the way the `Task` -> `Agent` one was not survived.
              // `task_type` distinguishes a subagent (`local_agent`) from a
              // backgrounded Bash (`local_bash`), which is #4307's surface and
              // must not be tracked as an agent.
              // #10082: nor an agent node, which would be spawned into the newer turn.
              if (msg.task_type === 'local_agent' && !supersededNow) {
                this._trackAgent({
                  toolUseId: msg.tool_use_id,
                  description: typeof msg.description === 'string' && msg.description
                    ? msg.description
                    : 'Background task',
                  background: msg.is_backgrounded === true,
                  // #7340: authoritative -- this is the provider's own account,
                  // so it overwrites the model's request in BOTH directions.
                  // It is also the evidence that this build emits task
                  // lifecycle messages at all, which is what makes the
                  // turn-end exemption safe: `task_notification` can arrive.
                  authoritative: true,
                })
                // #7397: the one message that names both ids, so a later
                // `background_tasks_changed` list can be matched to this agent.
                this._noteAgentTaskId(msg.tool_use_id, msg.task_id, msg.task_type)
              }
              break
            } else if (msg.subtype === 'background_tasks_changed') {
              // #7397: Claude Code's full list of background tasks, sent on
              // every change. Used only to end tracked entries it no longer
              // names (the safety net for a missed `task_notification`); see
              // `_reconcileBackgroundTasksFromSnapshot`. Not chroxy's own
              // `background_tasks_changed` session event, which is claude-tui's.
              this._reconcileBackgroundTasksFromSnapshot(msg)
              break
            } else if (msg.subtype === 'task_notification') {
              // #5269: a Task subagent reached a terminal state (completed /
              // failed / stopped — the last one is what query.stopTask emits).
              // Finalize the agent node promptly and drop the task mapping so a
              // cancel feels responsive instead of waiting for the turn-end
              // sweep. Idempotent (no-op if already finalized).
              this._finalizeAgentByToolUseId(msg.tool_use_id)
              // #8300: the task is closed; it no longer counts as live work at
              // the prompt's result.
              if (typeof msg.task_id === 'string') {
                this._liveBackgroundTasks.delete(msg.task_id)
                // #8302: a background shell's `task_id` IS the shell id its
                // tool_result announced, and a terminal notification is the
                // only completion signal that still exists (current Claude Code
                // has no `BashOutput` tool, so the acknowledgement clear can
                // never fire). Untracked ids are a no-op.
                this.clearBackgroundShell(msg.task_id)
              }
              break
            } else if (msg.subtype === 'task_updated') {
              // #8300: a task backgrounded after it started (`patch.is_backgrounded`)
              // becomes live work; a terminal `patch.status` closes it.
              const live = typeof msg.task_id === 'string' ? this._liveBackgroundTasks.get(msg.task_id) : null
              const patch = msg.patch && typeof msg.patch === 'object' ? msg.patch : null
              if (live && patch) {
                if (patch.is_backgrounded === true) live.background = true
                if (typeof patch.description === 'string' && patch.description) live.description = patch.description
                if (isTerminalTaskStatus(patch.status)) {
                  this._liveBackgroundTasks.delete(msg.task_id)
                }
              }
              // #8302: a terminal status closes the task's shell too — whether
              // or not the roster holds the task (a `skip_transcript` task is
              // never on it, yet its shell may still be tracked). Same id
              // equality and same no-op as the `task_notification` branch.
              if (patch && typeof msg.task_id === 'string' && isTerminalTaskStatus(patch.status)) {
                this.clearBackgroundShell(msg.task_id)
              }
              break
            } else if (msg.subtype === 'compact_boundary') {
              // #6768: the SDK compacted the conversation (auto-triggered
              // near the context limit, or manually via `/compact`). Parse
              // the structured `compact_metadata` into a distinct marker
              // instead of letting it fall through to the generic
              // "unknown system event" branch below, which would forward
              // the literal string `compact_boundary` as `content` with no
              // human-readable text and drop trigger/token/duration data
              // entirely.
              const meta = parseCompactBoundaryMeta(msg.compact_metadata)
              ;(this._log || log).info(
                `Context compacted (${meta.trigger}): ${meta.preTokens ?? '?'} -> ${meta.postTokens ?? '?'} tokens` +
                  (meta.durationMs != null ? ` in ${meta.durationMs}ms` : '')
              )
              emitGuarded('message', {
                type: 'system',
                subtype: 'compact_boundary',
                content: formatCompactBoundaryContent(meta),
                compactMetadata: meta,
                timestamp: Date.now(),
              })
              break
            } else if (msg.subtype === 'status') {
              // #8153 (review nit): `SDKStatusMessage` carries no
              // `message`/`text` field, just `status: 'compacting' |
              // 'requesting' | null` — the generic fallback below would
              // otherwise forward the bare literal string "status" as a
              // chat bubble. `status: null` means the previous status
              // cleared, nothing new to show, so it's suppressed entirely
              // rather than emitted as an empty/placeholder bubble.
              const statusText = formatStatusContent(msg.status)
              if (statusText) {
                emitGuarded('message', {
                  type: 'system',
                  subtype: 'status',
                  content: statusText,
                  timestamp: Date.now(),
                })
              }
              break
            } else {
              // Forward non-init system events (e.g. /usage, /cost, other
              // slash command responses) as system messages to the client
              const text = msg.message || msg.text || msg.subtype || 'System event'
              // #4828: session-scoped (non-init system event arrives after init).
              ;(this._log || log).info(`System event (${msg.subtype || 'unknown'}): ${typeof text === 'string' ? text.slice(0, 120) : text}`)
              emitGuarded('message', {
                type: 'system',
                content: text,
                timestamp: Date.now(),
              })
            }
            break
          }

          case 'stream_event': {
            promptActivitySeen = true // #8300: the prompt is running
            confirmHeldNotice('stream events followed it')
            // Handle partial message events (content_block_start/delta/stop)
            const event = msg.event
            if (!event) break

            switch (event.type) {
              case 'content_block_start': {
                const blockType = event.content_block?.type
                if (blockType === 'text') {
                  if (!streamState.hasStreamStarted) {
                    streamState.hasStreamStarted = true
                    emitGuarded('stream_start', { messageId })
                  }
                } else if (blockType === 'tool_use') {
                  // Delegate to the shared parser so CliSession + SdkSession
                  // emit identical tool_start payloads (see
                  // claude-stream-parser.js for the toolId-derivation rules).
                  const toolStartData = buildToolStartData(messageId, event.content_block)
                  emitGuarded('tool_start', toolStartData)
                  // #4628: defense-in-depth — track so _emitResult sweep
                  // catches any orphan if the API ever drops a tool_result.
                  this._trackToolStart(toolStartData.toolUseId, event.content_block.name)
                } else if (blockType === 'thinking' || blockType === 'redacted_thinking') {
                  // #6756 — extended-thinking block opened. Open a thinking
                  // stream on a distinct id so reasoning content streams into a
                  // `type: 'thinking'` bubble (not the response slot).
                  // Copilot review on #6817: if a reordered thinking_delta for
                  // this block index already lazily opened the stream, REUSE its
                  // id and don't re-emit stream_start — one block must never
                  // produce two streams.
                  let thinkingId = thinkingBlocks.get(event.index)
                  if (!thinkingId) {
                    thinkingId = `${messageId}-thinking-${thinkingBlockCount++}`
                    thinkingBlocks.set(event.index, thinkingId)
                    // #6391 footer-stat: mark the block's start for the
                    // content_block_stop elapsed-time computation. #6943:
                    // performance.now() (monotonic), not Date.now().
                    thinkingStartMs.set(thinkingId, performance.now())
                    emitGuarded('stream_start', { messageId: thinkingId, thinking: true })
                  }
                  didStreamThinking = true
                  if (blockType === 'redacted_thinking') {
                    // Redacted thinking carries encrypted `data`, never readable
                    // text — forward a marker so the block is never silently
                    // dropped (its content_block_stop still closes the stream).
                    emitGuarded('stream_delta', {
                      messageId: thinkingId,
                      delta: '[redacted thinking]',
                      thinking: true,
                    })
                  }
                }
                break
              }

              case 'content_block_delta': {
                const delta = event.delta
                if (!delta) break
                if (delta.type === 'text_delta') {
                  if (!streamState.hasStreamStarted) {
                    streamState.hasStreamStarted = true
                    emitGuarded('stream_start', { messageId })
                  }
                  didStreamText = true
                  // #5515 (epic #5514): stamp the monotonic emit time so
                  // ws-forwarding can measure emit→broadcast (the server-side
                  // coalescing cost). Monotonic (hrtime) — not wall-clock —
                  // because both ends are this same process; it's a true
                  // elapsed duration, unlike the cross-machine serverTs field.
                  emitGuarded('stream_delta', { messageId, delta: delta.text, _emitMonoMs: Number(process.hrtime.bigint() / 1_000_000n) })
                } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                  // #6756 — reasoning delta. Route to the thinking id opened on
                  // this block's content_block_start; lazy-open if the start was
                  // reordered/dropped so a delta is never lost. `signature_delta`
                  // (the block's signature, not content) falls through untouched.
                  let thinkingId = thinkingBlocks.get(event.index)
                  if (!thinkingId) {
                    thinkingId = `${messageId}-thinking-${thinkingBlockCount++}`
                    thinkingBlocks.set(event.index, thinkingId)
                    // #6391 footer-stat: mark the block's start (lazy-open path)
                    // for the content_block_stop elapsed-time computation.
                    // #6943: performance.now() (monotonic), not Date.now().
                    thinkingStartMs.set(thinkingId, performance.now())
                    emitGuarded('stream_start', { messageId: thinkingId, thinking: true })
                  }
                  didStreamThinking = true
                  emitGuarded('stream_delta', { messageId: thinkingId, delta: delta.thinking, thinking: true })
                }
                // #8135 (review on #7346): the Agent SDK's `input_json_delta`
                // chunks (present, since `includePartialMessages: true` is
                // set) are deliberately NOT forwarded here — a secret can
                // straddle chunk boundaries and mid-stream partial JSON
                // can't be sanitized. The sanitized FULL input is delivered
                // once instead, from `_handleToolUseBlock` below, once the
                // complete assistant-message `block.input` is known.
                break
              }

              case 'content_block_stop': {
                // #6756 — close the thinking stream for this block so the client
                // finalises its "Thinking… → Thought" label. Only thinking
                // blocks are tracked here; text/tool_use blocks are a no-op.
                const thinkingId = thinkingBlocks.get(event.index)
                if (thinkingId) {
                  thinkingBlocks.delete(event.index)
                  // #6391 footer-stat: elapsed monotonic time from the block's
                  // open to now → the client's `thought for Xs` footer. Omit
                  // when the start wasn't tracked (defensive) so we never send
                  // a bogus 0. No token count: Anthropic's usage folds thinking
                  // tokens into output_tokens with no per-block breakdown (see
                  // follow-up). #6943: startMs is a performance.now() sample
                  // (monotonic, immune to wall-clock jumps), so elapsed can
                  // never legitimately be negative — Math.max(0, …) is a
                  // defensive floor only, not a correctness requirement.
                  const startMs = thinkingStartMs.get(thinkingId)
                  thinkingStartMs.delete(thinkingId)
                  const streamEndMsg = { messageId: thinkingId, thinking: true }
                  if (typeof startMs === 'number') {
                    streamEndMsg.thinkingDurationMs = Math.max(0, Math.round(performance.now() - startMs))
                  }
                  emitGuarded('stream_end', streamEndMsg)
                }
                break
              }
            }
            break
          }

          case 'assistant': {
            // #8223: the SDK marks a synthetic assistant message with the failure
            // class (`SDKAssistantMessage.error`). For `authentication_failed` its
            // text block is the raw "Failed to authenticate: …" line; surface the
            // typed error INSTEAD of that text as a chat response, and do not take
            // this non-turn message as the fork boundary below.
            if (msg.error === 'authentication_failed') {
              if (!authRequiredEmitted) {
                authRequiredEmitted = true
                ;(this._log || log).warn('Assistant message reported authentication_failed')
                emitTurnEvent('error', this._authRequiredPayload())
              }
              break
            }
            // #6766: remember this message's transcript UUID as the fork
            // boundary. A checkpoint auto-created at the start of the NEXT turn
            // captures this as its boundary, so restoring that checkpoint can
            // fork the conversation truncated to exactly this point.
            this._captureBoundaryMessage(msg)
            promptActivitySeen = true // #8300: the prompt is running
            confirmHeldNotice('assistant output followed it')
            // Full assistant message — process content blocks for tool detection
            const content = msg.message?.content
            emitTurnEvent('assistant_response', { responseId: msg.message?.id ?? msg.uuid, text: assistantResponseText(content) })
            if (!Array.isArray(content)) break

            for (const block of content) {
              if (block.type === 'text' && block.text && !didStreamText && !streamState.hasStreamStarted) {
                // Fallback for non-streamed text
                emitGuarded('message', {
                  type: 'response',
                  content: block.text,
                  timestamp: Date.now(),
                })
              }

              // #6756 — fallback for thinking delivered only on the full
              // assistant message (partial-message streaming off, or a block the
              // stream_event path never surfaced). Only fires when NOTHING was
              // streamed this turn, so the streaming path is never double-emitted.
              if ((block.type === 'thinking' || block.type === 'redacted_thinking') && !didStreamThinking) {
                const thinkingId = `${messageId}-thinking-${thinkingBlockCount++}`
                const text = block.type === 'redacted_thinking'
                  ? '[redacted thinking]'
                  : (typeof block.thinking === 'string' ? block.thinking : '')
                emitGuarded('stream_start', { messageId: thinkingId, thinking: true })
                if (text) emitGuarded('stream_delta', { messageId: thinkingId, delta: text, thinking: true })
                emitGuarded('stream_end', { messageId: thinkingId, thinking: true })
              }

              if (block.type === 'tool_use') {
                this._handleToolUseBlock(messageId, block)
              }
            }
            break
          }

          case 'user': {
            promptActivitySeen = true // #8300: the prompt is running
            confirmHeldNotice('tool results followed it')
            // #8300: a tool_result carrying Claude Code's own cancellation text
            // means the CLI dropped the call WITHOUT asking this session's
            // PermissionManager — there was no channel to ask on. That is a
            // runtime fault of the turn, not a decision anyone took, so it is
            // surfaced as a session error naming the tool and its id (the
            // tool_result still follows, flagged isError, so the tool_start
            // it answers is closed). Read BEFORE emitToolResults, which drops
            // the in-flight entry that carries the tool name.
            if (Array.isArray(msg.message?.content)) {
              for (const block of msg.message.content) {
                if (block?.type !== 'tool_result' || !block.tool_use_id) continue
                // The CLI's cancellation block is always `is_error: true`; a
                // tool's OWN output that happens to start with the sentence (a
                // fetched page, a file, an echo) is not an error block.
                if (block.is_error !== true) continue
                // #8363: Stop cancelled this tool's pending prompt; the result is
                // tagged as a Stop below, and is not a provider-side fault.
                if (this._stopCancelledToolUseIds.has(block.tool_use_id)) continue
                // #9068: a decision this session took for the call reached the
                // pipeline; the CLI's sentence is only its model-facing echo of
                // that denial (emitToolResults swaps in our text), not a fault.
                if (this._deniedToolMessages.has(block.tool_use_id)) continue
                const text = toolResultText(block)
                if (!isSdkToolCancellationText(text)) continue
                const tool = this._inFlightToolStarts.get(block.tool_use_id)?.tool || 'unknown'
                const firstLine = text.trim().split('\n')[0].slice(0, 200)
                ;(this._log || log).error(
                  `Claude Code cancelled the ${tool} tool call ${block.tool_use_id} without consulting the permission pipeline: ${firstLine}`,
                )
                emitTurnEvent('error', {
                  code: 'tool_cancelled_by_provider',
                  message: `Claude Code cancelled the ${tool} tool call (${block.tool_use_id}) before it reached the permission pipeline: ${firstLine}`,
                  tool,
                  toolUseId: block.tool_use_id,
                  recoverable: true,
                })
              }
            }
            // Tool result content blocks appear in user-role messages during the tool loop
            emitToolResults(msg.message?.content, this)
            // #4307: scan tool_result blocks for the canonical
            // "Command running in background with ID: <id>" pattern so
            // we can record the shell as pending background work. Done
            // alongside emitToolResults rather than inside it so the
            // tracker stays out of the existing image-extraction /
            // truncation surface (tool-result.js is also used by
            // CliSession + GeminiSession, which don't share this
            // BaseSession path).
            this._recordBackgroundShellsFromToolResults(msg.message?.content, turnShellIds)
            break
          }

          case 'result': {
            reportBillingIdentity(msg)
            // #8300: on `--resume` the CLI can run an orphan-task notice as its
            // own zero-cost turn BEFORE the prompt: `init` → this result with
            // `num_turns: 0` → a second `init`. Taking it as the prompt's
            // result would end the turn (and the input) under the prompt.
            // Hold it: the next `init` confirms the notice; if none comes
            // within ORPHAN_NOTICE_CONFIRM_MS it was the prompt's own, the
            // input is released so the CLI exits, and the loop's end finishes
            // the held result below.
            // A further result while one is held: the held one was the notice
            // (the CLI ran another turn after it); this one is judged afresh.
            confirmHeldNotice('a further result followed it')
            // #10059: a stall-ended turn holds nothing: its result is reported as late spend.
            if (msg.num_turns === 0 && msg.is_error !== true && !promptActivitySeen && !this._stallEndedTurns.has(messageId)) {
              heldNoticeResult = msg
              ;(this._log || log).info(`Holding a zero-turn result (${msg.duration_ms ?? '?'}ms): probable orphan-task notice; waiting ${SdkSession.ORPHAN_NOTICE_CONFIRM_MS}ms for the prompt's own init`)
              // On expiry the held result is finished HERE, while the loop is
              // parked on the generator and the query is still live: finishTurn
              // releases the input and, if background work is keeping the
              // process alive, stops it and closes the query — so the turn can
              // never depend on an EOF that such work would withhold.
              noticeTimer = setTimeout(() => {
                noticeTimer = null
                if (heldNoticeResult === null || this._destroying) return
                const held = heldNoticeResult
                heldNoticeResult = null
                // #10059: a stall ended the turn while this was held. It is not the
                // prompt's own result; finishing it would use up the turn's one
                // finish before the real late result, which carries the spend.
                if (this._stallEndedTurns.has(messageId)) return
                ;(this._log || log).info('No init followed the zero-turn result within the window; taking it as the prompt\'s own')
                timerFinish = finishTurn(held, { heldPath: true }).catch((err) => {
                  ;(this._log || log).warn(`Finishing the held result failed: ${err?.message || err}`)
                })
              }, SdkSession.ORPHAN_NOTICE_CONFIRM_MS)
              break
            }
            await finishTurn(msg)
            break
          }
        }
      }
      // #8300: the loop ended (the CLI exited on its own) with a zero-turn
      // result still held and no init after it — it was the prompt's own.
      if (timerFinish) await timerFinish
      if (heldNoticeResult !== null && !this._destroying) {
        const held = heldNoticeResult
        heldNoticeResult = null
        if (!this._stallEndedTurns.has(messageId)) await finishTurn(held, { heldPath: true })
      }
    } catch (err) {
      // #8302: the query threw; its control channel is gone (see `queryFailed`).
      queryFailed = true
      // #8300: a held zero-turn result dies with the loop — its timer must
      // not finish a turn that is being reported as failed below.
      if (noticeTimer) {
        clearTimeout(noticeTimer)
        noticeTimer = null
      }
      heldNoticeResult = null
      // #8300: a timer-driven finish may be mid-flight (stopping live work);
      // let it complete so its result precedes any error surfaced below and
      // nothing it emits lands after `_clearMessageState`.
      if (timerFinish) {
        try { await timerFinish } catch { /* logged where it was started */ }
      }
      // Capture the cause before classification can await: a later Stop did
      // not cause an error that had already arrived.
      const wasIntentionalStop = !successorAdmitted() && this._intentionalStop
      const userStopEndedTurn = this._permissions.isUserStopInFlight()
      // Retain the terminal disposition before classification can await. A
      // refusal waits for it before releasing busy or queued successors.
      await this._settleTurnTerminal(turnSeq, async () => {
      if (this._destroying) return
      const containerGone = (!stalled() && !successorAdmitted()
        && !wasIntentionalStop && !spawnRefused && !(closedAfterResult && isQueryCloseError(err)))
        ? await this._classifyContainerFailure(err) : null
      // Classification can yield before any successor exists. Re-settle after
      // it returns so a claim made during that await gets its admission verdict
      // before this turn emits or clears shared state.
      return this._settleTurnTerminal(turnSeq, () => {
      if (this._destroying) return
      // #10059: a stall already ended this turn for the client (stream_end,
      // synthetic result, error). Its query's teardown error is not reported.
      // #10083: not for a superseded turn: its stream already ended for the
      // client (hard timeout), and this one would end the successor's.
      if (streamState.hasStreamStarted && !successorAdmitted()) {
        emitGuarded('stream_end', { messageId })
      }
      // #4881: capture-and-clear before any branch so the flag never leaks
      // past this turn even when _destroying short-circuits the emits below.
      // Mirrors CliSession._handleChildClose (#4602).
      // A superseded turn leaves the Stop flag to the turn it belongs to.
      if (!successorAdmitted() && wasIntentionalStop) this._consumeIntentionalStop()
      if (wasIntentionalStop) endedByUserStop = true
      if (!this._destroying && !stalled()) {
        if (successorAdmitted()) {
          // #10083: a superseded turn is over for the client (its hard timeout
          // ended it); a late `error` would surface in the successor's turn, so
          // none is emitted. Its admission verdict is bookkeeping, not a turn
          // event: a refusal that only became known after the timeout (the
          // API-key route check) is still reported, or the input would stay
          // unknown and its retries suppressed.
          if (spawnRefused) reportInputAdmission(sendOptions, spawnRefusalAdmission(err))
          ;(this._log || log).debug(`Superseded turn's query error not surfaced: ${err?.message || err}`)
        } else if (closedAfterResult && isQueryCloseError(err)) {
          // #8300: finishTurn already emitted this turn's result and closed
          // the query on purpose (background work was still live); the abort
          // the SDK throws for that is expected, not a turn failure. Any
          // OTHER error after the close is still surfaced below.
          ;(this._log || log).debug(`Query closed after the turn's result: ${err?.message || err}`)
        } else if (wasIntentionalStop) {
          // #4881: user clicked Stop — interrupt() set the flag, the SDK
          // generator threw an AbortError as a result. Skip the loud "Query
          // error" surface and emit the quiet `stopped` event for parity
          // with CliSession. No `code` because SDK runs in-process — there
          // is no child-process exit status to carry.
          ;(this._log || log).info('Query aborted after user stop')
          // #9241: `stopRequested` only for the abort the Stop caused, not any other
          // error that happened to land after it.
          emitTurnEvent('stopped', isQueryCloseError(err) ? { stopRequested: true } : {})
        } else if (spawnRefused) {
          // #8030: the turn was refused BEFORE query() was ever called — by the
          // per-spawn binary gate (a block-mode hash mismatch, quarantine, a
          // vanished pinned binary, …) or because a containerised session has
          // no in-container spawn hook yet. Two things this branch deliberately
          // does NOT do:
          //   - route through _enrichErrorMessage: a provenance message
          //     embeds a hex hash prefix (e.g. "...a4291b0c...") that can
          //     match the rate-limit ("429") or auth ("401") patterns in
          //     _ERROR_PATTERNS and get silently rewritten into a wrong,
          //     misleading "rate limit"/"auth failed" message instead of the
          //     real cause.
          //   - run container classification: the turn never reached the
          //     SDK, so there is no container to have vanished.
          // #8035: hoisted onto BaseSession (`_refuseTurnBeforeDispatch`) so
          // JsonlSubprocessSession's per-turn spawn gets byte-identical wire
          // shape instead of a second hand-rolled copy.
          this._refuseTurnBeforeDispatch(err, sendOptions, this._log || log)
        } else {
          // Classification ran before settlement. Re-check teardown and admission
          // before surfacing its payload.
          if (this._destroying || successorAdmitted()) {
            // fall through to _clearMessageState below; destroy() owns the UX
            // (#10083: a successor that claimed the session during the await owns it)
            if (!this._destroying) (this._log || log).debug(`Superseded turn's query error not surfaced: ${err?.message || err}`)
          } else if (containerGone) {
            ;(this._log || log).warn(`Container vanished during turn: ${containerGone.message}`)
            emitTurnEvent('error', containerGone)
          } else {
            // #8030 backstop: a spawn failure AFTER preflight passed (the
            // pinned binary was quarantined/moved/removed between the gate
            // call above and the actual exec, or the gate wasn't wired at
            // all) surfaces from the SDK as generic text ("native binary ...
            // failed to launch"). Re-verify the ATTEMPTED path and label the
            // real cause + fix, the same backstop cli-session.js /
            // jsonl-subprocess-session.js run for their own spawns — but only
            // when this is plausibly a launch failure: no SDK message has
            // arrived yet this turn, a path was actually attempted, and the
            // provider isn't containerised (its binary lives inside a
            // container a host-side verify can't see).
            const labeled = (!receivedAnyMessage && spawnPath && !this.constructor.capabilities?.containerized)
              ? labelBinarySpawnFailure({ attemptedPath: spawnPath, binary: 'claude' })
              : null
            // #4828: session-scoped when init has fired; falls back to module
            // `log` for pre-init query failures (e.g. spawn refused).
            ;(this._log || log).error(`Query error: ${err.message}`)
            // #8223: an auth-shaped failure carries AUTH_REQUIRED (so the clients
            // render the sign-in card) unless this turn already surfaced one from
            // the assistant message. A binary-launch label wins over classification,
            // exactly as it wins over enrichment.
            const classified = labeled ? { message: labeled } : SdkSession._classifyError(err.message)
            if (classified.code === AUTH_REQUIRED_CODE) {
              if (!authRequiredEmitted) {
                authRequiredEmitted = true
                emitTurnEvent('error', this._authRequiredPayload())
              }
            } else {
              emitTurnEvent('error', { message: classified.message })
            }
          }
        }
      }
      // #7376: a Stop that aborted the query leaves its in-flight tools "stopped",
      // and a CLI process that exited under the query leaves them cut off by the
      // exit; neither is a failed command. Any other throw has no considered
      // cause and keeps the generic sweep.
      if (!supersededByNewerTurn() && !stalled()) {
        this._clearMessageState({
          ...(wasIntentionalStop
            ? { terminatedReason: 'user_stop' }
            : isProcessExitError(err) ? { terminatedReason: 'process_exit' } : {}),
          userStop: userStopEndedTurn,
        })
      }
      })
      })
    } finally {
      // #10059: the query is over, so a stall marker for this turn has nothing left to guard.
      // #10059: the marker is dropped by the last statement of this block.
      try {
      // #8300: whatever ended the loop — the prompt's result, a throw, a
      // destroy() break — the streaming input is released here, so the SDK
      // closes the CLI's stdin and the process can exit. Idempotent; the
      // normal path already ended it in finishTurn. A still-pending notice
      // timer is dropped with the turn.
      if (noticeTimer) {
        clearTimeout(noticeTimer)
        noticeTimer = null
      }
      if (timerFinish) {
        try { await timerFinish } catch { /* logged where it was started */ }
      }
      if (input) input.end()
      if (this._turnInput === input) this._turnInput = null
      if (this._query === turnQuery) this._query = null
      // #8300: whatever this turn saw start is gone with its process.
      for (const taskId of turnTaskIds) this._liveBackgroundTasks.delete(taskId)
      // #8302: ...and so is every shell it started, whatever ended the loop (a
      // throw, a destroy, a result with no live task to report). Without this a
      // shell that died or was never acknowledged left the session reading busy
      // forever on a provider that has no `BashOutput` to clear it.
      //
      // On the normal path `finishTurn` has already stopped, reported and
      // released them. What reaches here are the abnormal exits (an AbortError, a
      // crash): ask the CLI to stop each still-tracked shell while the channel is
      // still usable, and where it is not, SAY each one is unconfirmed instead of
      // forgetting it. destroy() owns its own UX and reports nothing.
      // #8321: the drain is held until just before the flush below, whatever
      // happens here, so a send during these awaits queues behind older ones
      // instead of overtaking them.
      try {
      if (!this._destroying) {
        const leftover = turnShellsToStop()
        if (leftover.length > 0) {
          const channelUsable = !queryFailed && !queryClosed && !!turnQuery
          const results = await stopTurnShells(leftover, channelUsable)
          if (!this._destroying) reportTurnShells(results)
        }
      }
      reapTurnShells()
      // #4881: safety-net clear of _intentionalStop. The catch block clears
      // it on the throw path (AbortError after interrupt()), but if
      // query.interrupt() races a `result` message arriving first, the
      // for-await loop exits normally, skipping the catch. Without this
      // clear, the flag would stay armed until the next turn's catch and
      // mis-trigger a spurious `stopped` emit there. Idempotent — the
      // catch path already cleared it on the throw path. Not for a
      // superseded turn: the flag is then the successor's.
      if (!supersededByNewerTurn()) this._clearIntentionalStop()
      } finally {
        // The generator has ended; a follow-up queued behind it may now run.
        if (turnDrain) this._endDrain(turnDrain)
      }
      // #9808: the turn has fully ended (drain released). Offer the model one
      // follow-up about what was stopped.
      if (stoppedBackground.length > 0 && !stalled() && !supersededByNewerTurn() && !this._destroying) {
        this._offerBackgroundStopFollowup({ turnSeq, stopped: stoppedBackground, endedByUserStop, startedByFollowup, drivenAtStart })
      }
      // Dequeue any follow-up messages that arrived while busy (#5936: the
      // shared `_outgoingQueue`; flush one item via dequeueNextOutgoing, whose
      // re-dispatched sendMessage re-sets _isBusy so the next `result` drains
      // the following item — FIFO, one turn at a time).
      if (this._outgoingQueue.length && !this._destroying && !supersededByNewerTurn()) {
        // #3562: if the SidecarProcess latched stdin_disabled mid-turn (e.g.
        // the PassThrough closed while _callQuery was still streaming), the
        // entry-gate at the top of sendMessage has already been bypassed
        // for this turn. Without this short-circuit, we would shift one
        // follow-up, schedule a process.nextTick recursion, and only then
        // hit the entry gate — wasting a hop and emitting a per-message
        // error. Drain the queue at the dequeue site for symmetry with
        // the entry-gate drain (#3539/PR #3560), log a single warn, and
        // skip the recursion entirely.
        if (this._stdinForwardingDisabled) {
          // #4828: session-scoped (finally block runs strictly post-init).
          ;(this._log || log).warn(
            `Discarding ${this._outgoingQueue.length} queued follow-up message(s) after turn finish — ` +
            'stdin forwarding is disabled'
          )
          // Silent clear — these are discarded (stdin gone), not flushed, so no
          // message_dequeued (which signals "sent") should fire for them.
          this.clearOutgoingQueue({ emit: false })
          return
        }
        this.dequeueNextOutgoing()
      }
      } finally {
        this._stallEndedTurns.delete(messageId)
        this._hardTimeoutEndedStreams.delete(messageId)
        this._liveTurnIds.delete(messageId)
      }
    }
  }

  /**
   * Invoke the SDK query function. Extracted for testability.
   * @param {object} queryArgs - { prompt, options }
   * @returns {AsyncIterable} SDK message stream
   */
  _callQuery(queryArgs) {
    return query(queryArgs)
  }

  /**
   * #8300: the turn's streaming input — an async iterable that yields the
   * prompt's user message once and then stays open until `end()` is called.
   *
   * The Agent SDK decides when to close the CLI's stdin from the SHAPE of
   * `prompt`: a string marks the query single-turn and stdin closes at the
   * first `result`; an iterable keeps stdin open until the iterable ends. The
   * turn therefore owns the close: `finishTurn` ends the iterable once the
   * result that answers the prompt has been processed, and `sendMessage`'s
   * `finally` ends it on every other exit so the CLI is never left waiting.
   *
   * With `held` (#9747) the message is not yielded until `release()`; ending a
   * held input yields nothing.
   *
   * @param {object} userMessage - the SDKUserMessage to send
   * @param {{ held?: boolean }} [opts]
   * @returns {{ iterable: AsyncIterable<object>, release: () => void, end: () => void, readonly ended: boolean }}
   */
  _createTurnInput(userMessage, { held = false } = {}) {
    let openGate
    const gate = held ? new Promise((resolve) => { openGate = resolve }) : null
    let release
    const released = new Promise((resolve) => { release = resolve })
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      openGate?.()
      release()
    }
    const iterable = (async function* () {
      if (gate) {
        await gate
        if (ended) return
      }
      yield userMessage
      await released
    })()
    return {
      iterable,
      release: () => openGate?.(),
      end,
      get ended() { return ended },
    }
  }

  /**
   * #8300: background work the CLI reported as started and never closed. Read
   * at the prompt's result; anything still here would outlive the turn's
   * process.
   *
   * @returns {Array<{taskId:string,toolUseId:string|null,taskType:string,description:string,background:boolean}>}
   */
  _liveBackgroundWork() {
    // A `local_bash` task whose shell the tool_result announced ("Command
    // running in background with ID: <id>", tracked by
    // `_recordBackgroundShellsFromToolResults`) is background work whatever
    // `task_started` said: a foreground Bash never produces that text. This
    // keeps shell detection working if a CLI build stops sending the
    // undocumented `is_backgrounded` field on `task_started`.
    return [...this._liveBackgroundTasks.values()].filter((task) =>
      task.background === true ||
      (task.taskType === 'local_bash' && this._pendingBackgroundShells.has(task.taskId)))
  }

  // #8300: bound on `Query.stopTask()` at the turn's result. The CLI answers
  // the control request in milliseconds when alive; the cap only bites when
  // it is already gone, in which case the task is reported as not stopped.
  static STOP_TASK_TIMEOUT_MS = 3000
  // #8321: how long a follow-up may wait behind a previous query's generator
  // that is still draining after the turn's result, before that query is
  // closed, and the further grace after the close before the hold is dropped.
  static DRAIN_WAIT_MS = 10000
  static DRAIN_FORCE_GRACE_MS = 3000

  /**
   * #8300: ask the CLI to stop a task that would outlive the turn, via the
   * SDK's `stopTask` control request. Resolves true when the CLI acknowledged
   * the stop, false when the query has no `stopTask`, it threw, or it did not
   * answer within STOP_TASK_TIMEOUT_MS. Never throws.
   *
   * @param {object|null} q - the turn's own query handle
   * @param {string} taskId
   * @returns {Promise<boolean>}
   */
  async _stopLiveTask(q, taskId) {
    if (!q || typeof q.stopTask !== 'function') return false
    let timer = null
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), SdkSession.STOP_TASK_TIMEOUT_MS)
      })
      const ok = await Promise.race([q.stopTask(taskId).then(() => true), timeout])
      if (!ok) (this._log || log).warn(`stopTask(${taskId}) did not answer within ${SdkSession.STOP_TASK_TIMEOUT_MS}ms`)
      return ok === true
    } catch (err) {
      ;(this._log || log).warn(`stopTask(${taskId}) failed: ${err?.message || err}`)
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * #7599 — hook for a containerized subclass to classify a turn failure as a
   * vanished container. Called from the query catch before the generic error
   * surface. The base in-process SdkSession has no container, so it never
   * classifies a failure this way.
   *
   * @param {Error} _err the error the query threw
   * @returns {Promise<{code:string,message:string,recoverable?:boolean}|null>}
   *   a session-error payload to emit instead of the generic one, or null
   */
  async _classifyContainerFailure(_err) {
    return null
  }

  /**
   * #6769: fetch the end-of-turn context-window OCCUPANCY snapshot from the
   * SDK's `getContextUsage()` control API (verified on
   * @anthropic-ai/claude-agent-sdk 0.2.114: sdk.d.ts declares
   * `Query.getContextUsage(): Promise<SDKControlGetContextUsageResponse>` with
   * `totalTokens` / `maxTokens` / `percentage` / `autoCompactThreshold` (in
   * TOKENS — the CLI compares it directly against token counts) /
   * `isAutoCompactEnabled`).
   *
   * This is the ONLY honest occupancy source for this provider: the result
   * message's own `usage` is the per-turn billing aggregate summed across
   * agent-loop rounds (+ subagents) and over-reads window fill ≈N× on an
   * N-round turn.
   *
   * Fail-soft by design — returns null (result emits without the field) when:
   *   - the query is gone or the installed SDK predates the API (typeof guard)
   *   - the control request errors (CLI already shutting down post-result)
   *   - the response doesn't arrive within the timeout (bounds the latency
   *     this adds to the turn-end result broadcast)
   *   - the response lacks a finite totalTokens
   * Clients treat a missing field as "keep the previous snapshot / dash".
   *
   * @returns {Promise<{totalTokens: number, maxTokens: number|null, autoCompactThreshold: number|null, isAutoCompactEnabled: boolean|null, source: 'context-usage-api'}|null>}
   */
  async _getContextUsageSnapshot() {
    const q = this._query
    if (!q || typeof q.getContextUsage !== 'function') return null
    let timer = null
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), SdkSession.CONTEXT_USAGE_SNAPSHOT_TIMEOUT_MS)
        // Don't hold the process open for a race that already resolved (#6027).
        if (typeof timer.unref === 'function') timer.unref()
      })
      const res = await Promise.race([q.getContextUsage(), timeout])
      if (!res || typeof res.totalTokens !== 'number' || !Number.isFinite(res.totalTokens) || res.totalTokens < 0) {
        if (!res) {
          ;(this._log || log).debug('getContextUsage() timed out or returned nothing — result emits without occupancy')
        }
        return null
      }
      const pos = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)
      return {
        totalTokens: res.totalTokens,
        maxTokens: pos(res.maxTokens),
        autoCompactThreshold: pos(res.autoCompactThreshold),
        isAutoCompactEnabled: typeof res.isAutoCompactEnabled === 'boolean' ? res.isAutoCompactEnabled : null,
        source: 'context-usage-api',
      }
    } catch (err) {
      ;(this._log || log).debug(`getContextUsage() failed (${err?.message || err}) — result emits without occupancy`)
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * Hook for subclasses to modify query options before they're passed to query().
   * Default implementation is a no-op. Override in subclasses that need to inject
   * additional options (e.g. spawnClaudeCodeProcess for container isolation).
   * @param {object} options - The query options object (mutated in place)
   */
  _augmentQueryOptions(_options) {
    // No-op — override in subclasses
  }

  /**
   * Attach default log listeners for SidecarProcess stdin failure
   * signals (#3402, #3474, #3506).
   *
   * SidecarProcess (used by container/k8s spawnClaudeCodeProcess paths)
   * emits two stdin failure events the SDK itself does not surface:
   *
   *   - `stdin_disabled`  — fired when forwarding becomes unrecoverable
   *     (post-reconnect or live WS close mid-write). One-shot.
   *     Logged at warn level.
   *   - `stdin_dropped`   — fired for every chunk that exceeds the 1 MiB
   *     pre-dial cap. Payload: `{ bytes, reason: 'pre-dial-cap' }`.
   *     #3506: every drop logs with a cumulative running total
   *     (`_stdinDroppedBytesTotal` + `_stdinDroppedCount`); the level
   *     escalates to error on the first drop, every Nth drop
   *     (`STDIN_DROPPED_ESCALATION_EVERY_N`), and when the cumulative
   *     byte total crosses `STDIN_DROPPED_BYTES_ERROR_THRESHOLD`. All
   *     other drops log at warn.
   *
   * Both signal silent data loss from the consumer's perspective: the
   * underlying PassThrough still accepts writes, so without an explicit
   * listener the user sees a hung turn instead of an error.  This helper
   * provides the "log at minimum" guarantee — subclasses or future
   * K8s-aware paths may override to escalate further (e.g. emit a
   * session error event, abort the turn).
   *
   * Idempotent on two axes:
   *   1. Safe on non-SidecarProcess procs — Node ChildProcess (Docker path)
   *      never emits these events, so the listeners simply never fire.
   *   2. Safe on repeat calls — the proc is stamped with a Symbol marker
   *      after the first wiring; subsequent calls short-circuit so a
   *      resume/reconnect caller cannot accumulate duplicate listeners
   *      (and therefore duplicate logs) on the same proc.
   *
   * @param {EventEmitter|null|undefined} proc — the spawned process from
   *   `spawnClaudeCodeProcess`.  May be a Node ChildProcess (Docker path)
   *   or a SidecarProcess (K8s path); only the latter emits these events.
   */
  _attachSidecarProcessListeners(proc) {
    if (!proc || typeof proc.on !== 'function') return
    // Re-wiring guard (#3504 review): stamp the proc on first attach so
    // duplicate calls don't pile up listeners.  Symbol-keyed so it can't
    // collide with consumer code or arbitrary EventEmitters used as stubs.
    if (proc[SIDECAR_LISTENERS_ATTACHED]) return
    proc[SIDECAR_LISTENERS_ATTACHED] = true

    proc.on('stdin_dropped', (info) => {
      // #3506: track a cumulative byte counter and escalate to error
      // level on the first drop, every Nth drop, and when the running
      // total crosses STDIN_DROPPED_BYTES_ERROR_THRESHOLD.  Other drops
      // log at warn so the signal stays loud without flooding logs.
      const rawBytes = info?.bytes
      const knownBytes = typeof rawBytes === 'number' && Number.isFinite(rawBytes)
      const bytesLabel = knownBytes ? `${rawBytes} bytes` : 'unknown bytes'
      const reason = info?.reason ?? 'unknown'

      this._stdinDroppedCount += 1
      if (knownBytes && rawBytes > 0) {
        this._stdinDroppedBytesTotal += rawBytes
      }

      const cumulative = this._stdinDroppedBytesTotal
      const dropCount = this._stdinDroppedCount

      const isFirstDrop = dropCount === 1
      const crossedByteThreshold =
        !this._stdinDroppedThresholdLogged &&
        cumulative >= STDIN_DROPPED_BYTES_ERROR_THRESHOLD
      const hitCountCadence =
        dropCount > 1 && dropCount % STDIN_DROPPED_ESCALATION_EVERY_N === 0

      const escalate = isFirstDrop || crossedByteThreshold || hitCountCadence
      if (crossedByteThreshold) {
        this._stdinDroppedThresholdLogged = true
      }

      // #3543: keep the raw byte count for scriptable log consumers and
      // append a humanised KiB/MiB/GiB suffix so threshold-cross lines are
      // easier to scan at a glance.  Format: `cumulative=N bytes (X.X MiB)`.
      const cumulativeHuman = formatBytes(cumulative)
      const message =
        `Sidecar stdin chunk dropped (${bytesLabel}, reason=${reason}, ` +
        `cumulative=${cumulative} bytes (${cumulativeHuman}) over ${dropCount} drops) — ` +
        'turn input was truncated; consumer may need to retry'

      // #4828: session-scoped when init has fired; falls back to module
      // `log` for stdin drops that occur pre-init (rare — SidecarProcess
      // listener attach happens after spawn, before init normally arrives).
      if (escalate) {
        ;(this._log || log).error(message)
      } else {
        ;(this._log || log).warn(message)
      }

      // #3544: surface the cumulative totals as a session-level event so
      // SessionManager can proxy it onto the unified `session_event`
      // envelope. Dashboards and the mobile app see "X bytes lost over N
      // drops" instead of a hung turn. Emitted on every drop (not only
      // escalations) so the dashboard counter stays live; the `escalated`
      // flag lets the UI distinguish a "first drop / threshold-cross /
      // every-Nth" loud signal from routine warn-level updates.
      this.emit('stdin_dropped_totals', {
        bytes: cumulative,
        count: dropCount,
        reason,
        escalated: escalate,
      })
    })

    proc.on('stdin_disabled', () => {
      // #3468 + #3501: SESSION-STICKY semantics.  Once any spawn under this
      // session emits 'stdin_disabled' we latch `_stdinForwardingDisabled`
      // and log a single warn for the lifetime of the session.  Subsequent
      // spawns (next turn, post-reconnect retry) that fire their own
      // 'stdin_disabled' are intentionally silenced.
      //
      // Trade-off (decided in #3501): per-spawn warns would surface every
      // reconnect-induced loss but spam the operator log on a session that
      // is already known to be in the disabled state — the actionable signal
      // (reconnect/restart) was already delivered.  The session-sticky path
      // keeps the warn high-signal: one warn = "this session lost stdin
      // forwarding"; the latched flag is the persistent diagnostic for
      // anything more granular (e.g. metrics, dashboards).  If a future
      // K8s-aware subclass wants per-spawn visibility it can override this
      // method or read `_stdinForwardingDisabled` directly.
      if (this._stdinForwardingDisabled) return
      this._stdinForwardingDisabled = true
      // #3536 review: SidecarProcess explicitly does NOT re-wire stdin on
      // WS reconnect (see k8s.js `stdin_disabled signal` block) — once this
      // signal fires forwarding is permanently lost for the lifetime of the
      // session.  Recommend a session restart only; mentioning reconnect
      // contradicts `recoverable: false` and misleads users into a path
      // that cannot work.
      const message = 'Sidecar stdin forwarding is disabled — further writes will be ' +
        'silently dropped; restart this session to recover'
      // #4828: session-scoped when known; falls back to module `log` for
      // the rare pre-init case (same rationale as the stdin_dropped path).
      ;(this._log || log).warn(message)
      // #3502: surface the disabled flag to paired clients via the session
      // `error` channel.  SessionManager._wireSessionEvents proxies `error`
      // into the unified `session_event` envelope, so dashboards and the
      // mobile app receive a structured frame and can render a "stdin lost
      // — restart this session" banner instead of seeing a hung turn.
      // Single emit per session: gated by the same _stdinForwardingDisabled
      // short-circuit above so a flapping sidecar can't spam errors.
      this.emit('error', {
        code: 'stdin_disabled',
        message,
        recoverable: false,
      })
    })
  }

  /**
   * Handle tool_use blocks from assistant messages.
   * Detects Task tool for agent monitoring.
   *
   * Note: AskUserQuestion is NOT handled here — it flows through the
   * canUseTool callback in _handleAskUserQuestion(), which emits
   * user_question and waits for respondToQuestion().
   */
  _handleToolUseBlock(messageId, block) {
    // Guard against oversized tool inputs
    const inputStr = JSON.stringify(block.input || {})
    if (Buffer.byteLength(inputStr, 'utf8') > this._maxToolInput) {
      // #4828: session-scoped (tool_use only arrives after init).
      ;(this._log || log).warn(`Tool input for ${block.name} exceeded ${this._maxToolInput} bytes, skipping`)
      this.emit('error', {
        message: `Tool input too large (>${Math.round(this._maxToolInput / 1024)}KB) for ${block.name} — tool use was skipped`,
        declarationTurnId: messageId,
      })
      return
    }

    // #7346: backfill the finalized input onto the in-flight tool_start
    // tracking entry (`_trackToolStart` / base-session.js
    // `_recordToolInput`, which sanitizes + size-caps it — see
    // #8135/#8136) so `tool-result.js`'s `emitToolResults` can attach it
    // to the matching `tool_result` (`_getTrackedToolInput`). Runs for
    // EVERY tool_use block, not just the Task/plan-mode ones handled
    // below: the full "assistant" message this function is called from
    // always carries the complete `block.input`, so (unlike CliSession,
    // which must accumulate `input_json_delta` chunks) no buffering is
    // needed. Mirrors the `${messageId}-tool` fallback `buildToolStartData`
    // uses (and the Task branch below reuses) so the id always matches
    // whatever `_trackToolStart` was called with at `content_block_start`.
    const toolUseId = block.id || `${messageId}-tool`
    const sanitizedInput = this._recordToolInput(toolUseId, block.input ?? null)
    // #8135 (review): deliver the SANITIZED input as a single-shot
    // `tool_input_delta` here — this is the earliest point SdkSession
    // knows the full value, milliseconds after the block finalized and
    // well before the tool finishes executing. `null`/`undefined` means
    // "known to have no input" (the placeholder logic covers that on
    // its own); don't ship a literal "null" chunk for it.
    if (sanitizedInput !== null && sanitizedInput !== undefined) {
      this.emit('tool_input_delta', {
        messageId,
        toolUseId,
        partialJson: JSON.stringify(sanitizedInput),
      })
    }

    // #4307: stash the command text against the tool_use_id so the
    // matching tool_result (carrying the shellId Claude prints) can
    // recover it. Strict-boolean run_in_background check; non-Bash
    // tools and missing inputs are no-ops. The map is the ephemeral
    // turn-local one — entries that never see a tool_result clear at
    // turn-end.
    if (isRunInBackgroundInput(block.name, block.input)) {
      const cmd = typeof block.input?.command === 'string' ? block.input.command : ''
      this._pendingBackgroundCommands.set(block.id, cmd)
    }
    // #4307: when the agent calls BashOutput on a previously-tracked
    // shell, drop the pending entry. Whether output was complete or
    // not, the agent has acknowledged the shell — our local model of
    // "session is waiting on background work" is stale either way.
    const bashOutputId = parseBashOutputShellId(block.name, block.input)
    if (bashOutputId) {
      this.clearBackgroundShell(bashOutputId)
    }

    // Delegate Task / EnterPlanMode / ExitPlanMode interpretation to the
    // shared parser so SdkSession and CliSession cannot drift on tool
    // semantics. AskUserQuestion is intentionally skipped here — it flows
    // through the canUseTool callback in _handleAskUserQuestion() and
    // never reaches this code path.
    const semantics = extractToolInputSemantics(block.name, block.input)
    if (!semantics) return
    if (semantics.kind === 'task') {
      // #4778: when block.id is missing, mirror the synthesized fallback
      // used by buildToolStartData (`${messageId}-tool`) so the
      // agent_spawned toolUseId + _activeAgents key match the wire-emitted
      // tool_start id. Without this, _activeAgents.set(undefined, ...)
      // collides on undefined for any fallback-path Task spawn.
      // (#7346: reuses the same `toolUseId` computed above — one fallback
      // derivation, not two.)
      // #7340: this records the MODEL'S REQUEST (`run_in_background`) into
      // `background`. It does NOT exempt the agent from the turn-end sweep —
      // `backgroundConfirmed` does, and only `task_started` can set that.
      // (On this provider nothing is exempted at all; see the `result` branch.)
      // Whichever signal lands first wins via `_trackAgent`'s upgrade.
      this._trackAgent({
        toolUseId,
        description: semantics.payload.description,
        background: semantics.payload.background,
      })
    }
    // #8153: EnterPlanMode / ExitPlanMode wiring, mirroring CliSession's
    // _applyToolInputSemantics. `permissionMode: 'plan'` is a literal
    // `--permission-mode plan` pass-through to the same `claude` CLI binary
    // CliSession spawns (query() execs `pathToClaudeCodeExecutable`, #7986),
    // so the native read-only enforcement and EnterPlanMode/ExitPlanMode tool
    // calls are identical on both providers — only the event wiring was
    // missing here. Unlike CliSession (which buffers `toolInputChunks` across
    // stream deltas), SdkSession receives the full `block.input` directly, so
    // there is no overflow-discard case to special-case.
    if (semantics.kind === 'enter_plan') {
      this._inPlanMode = true
      this.emit('plan_started')
    } else if (semantics.kind === 'exit_plan') {
      this._planAllowedPrompts = semantics.payload.allowedPrompts
    }
  }

  /**
   * #4307: scan a user-role message's tool_result content blocks for
   * the canonical `Command running in background with ID: <id>` text
   * and register each pending background shell against the matching
   * command stashed earlier by `_handleToolUseBlock`.
   *
   * Defensive against non-array content (the SDK sometimes ships a
   * single string for content) and content blocks without `tool_use_id`
   * (no-op) — the standard tool-loop flow always populates both.
   *
   * @param {unknown} content
   * @param {Set<string>|null} [ownedShellIds] - #8302: the calling turn's set;
   *   every shell newly tracked here is added to it.
   * @private
   */
  _recordBackgroundShellsFromToolResults(content, ownedShellIds = null) {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (block?.type !== 'tool_result' || !block.tool_use_id) continue
      // Flatten the result text the same way `emitToolResults` does so
      // a shellId in a multi-block content array still matches.
      let text = ''
      if (typeof block.content === 'string') {
        text = block.content
      } else if (Array.isArray(block.content)) {
        text = block.content
          .filter((b) => b?.type === 'text')
          .map((b) => b.text)
          .join('\n')
      }
      const shellId = parseBackgroundShellId(text)
      if (!shellId) continue
      const command = this._pendingBackgroundCommands.get(block.tool_use_id) || ''
      this._pendingBackgroundCommands.delete(block.tool_use_id)
      // #5177: capture the output file path from the same tool_result so the
      // completion sweep can reap the shell on quiescence without a poll.
      const outputPath = parseBackgroundShellOutputPath(text)
      // #8302: remember which turn started it, so that turn's end can release it.
      if (this.trackBackgroundShell({ shellId, command, outputPath })) ownedShellIds?.add(shellId)
    }
  }

  /**
   * In-process permission handler for canUseTool callback.
   * Delegates to the PermissionManager.
   */
  _handlePermission(toolName, input, signal, suggestions, toolUseId = undefined) {
    return this._trackPermissionDecision(
      toolUseId,
      this._permissions.handlePermission(toolName, input, signal, this.permissionMode, suggestions, toolUseId),
    )
  }

  /**
   * #8363: follow a permission decision from the moment the provider asks until
   * it settles, so `interrupt()` knows which tool calls Stop caught mid-prompt.
   * Passes the decision through unchanged. An `allow` removes the call from the
   * stopped set again: if the user approved it in the instant between Stop and
   * the abort, the tool may run and its result is a real one.
   * @param {string|undefined} toolUseId
   * @param {Promise<{behavior: string}>} decision
   * @returns {Promise<{behavior: string}>}
   */
  _trackPermissionDecision(toolUseId, decision) {
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) return decision
    this._pendingPermissionToolUseIds.add(toolUseId)
    const settled = (result) => {
      this._pendingPermissionToolUseIds.delete(toolUseId)
      if (result?.behavior === 'deny' && typeof result.message === 'string' && result.message.trim()) {
        this._deniedToolMessages.set(toolUseId, result.message.trim())
      } else {
        this._deniedToolMessages.delete(toolUseId)
      }
      if (result?.behavior === 'allow') {
        this._stopCancelledToolUseIds.delete(toolUseId)
        this._stopResolvedToolUseIds.delete(toolUseId)
      } else if (!this._stopResolvedToolUseIds.has(toolUseId)) {
        // #8430: settled by something other than the Stop (the user's Deny, a
        // timeout, a rule): the tool row keeps that decision's own reading.
        this._stopCancelledToolUseIds.delete(toolUseId)
      }
    }
    return Promise.resolve(decision).then(
      (result) => { settled(result); return result },
      (err) => { settled(undefined); throw err },
    )
  }

  /**
   * #8936: the user-facing text for a provider `tool_result` that is a refusal,
   * or undefined. Consulted by `emitToolResults` for every result block.
   *
   * Keyed on this session's own decision: an error block whose tool_use id has a
   * recorded denial shows that denial's message, whatever wording the CLI chose.
   * Without a record, only a block that reads as one of the CLI's refusals gets
   * the generic sentence; any other error (a real tool failure) is untouched. A
   * non-error block never consumes the record.
   * @param {string} toolUseId
   * @param {{is_error?: boolean}} block
   * @returns {string|undefined}
   */
  _deniedTextForToolResult(toolUseId, block) {
    if (block?.is_error !== true) return undefined
    const text = toolResultText(block)
    const message = this._deniedToolMessages.get(toolUseId)
    if (message !== undefined) {
      this._deniedToolMessages.delete(toolUseId)
      // #9630: the CLI's cancelled sentence is also its echo of a recorded denial.
      if (!isSdkToolRejectionText(text) && !isSdkToolCancellationText(text)) {
        ;(this._log || log).warn(
          `Denied ${toolUseId} came back with an unrecognised refusal text: ${text.trim().split('\n')[0].slice(0, 120)}`,
        )
      }
      return message
    }
    return isSdkToolRejectionText(text) ? SDK_DENIED_FALLBACK_TEXT : undefined
  }

  /**
   * #8363: the termination reason for a provider `tool_result`, or undefined.
   * Consulted by `emitToolResults` for every result block. A result is a Stop's
   * when the call's permission prompt was still pending at the moment Stop was
   * pressed and the provider's block is an error (the denial it wrote itself).
   * Single-use: the id is dropped on the way out.
   * @param {string} toolUseId
   * @param {{is_error?: boolean}} block
   * @returns {string|undefined}
   */
  _terminatedReasonForToolResult(toolUseId, block) {
    this._stopResolvedToolUseIds.delete(toolUseId)
    if (!this._stopCancelledToolUseIds.delete(toolUseId)) return undefined
    return block?.is_error === true ? 'user_stop_before_run' : undefined
  }

  /**
   * SDK PreToolUse bridge for Auto turns (#7825). The hook contract supplies
   * the same tool name/input that canUseTool receives, but its response uses
   * hookSpecificOutput rather than PermissionResult.
   */
  async _handleAutoPreToolUse(hookInput, signal, hookToolUseId = undefined) {
    const toolName = hookInput?.tool_name
    const input = hookInput?.tool_input
    if (typeof toolName !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Malformed tool request',
        },
      }
    }

    // #8336: the provider's id for this tool call -- the hook's second argument,
    // else the same id on the hook payload.
    const toolUseId = typeof hookToolUseId === 'string' && hookToolUseId.length > 0
      ? hookToolUseId
      : hookInput?.tool_use_id
    // This callback is the only gate on an Auto turn (the SDK itself runs in
    // bypassPermissions), and a callback that rejects gives the SDK no decision.
    // So a permission check that throws, or whose promise rejects, becomes a
    // deny RESULT here, before it is tracked: it then goes through the same
    // bookkeeping as any other deny (the tool row shows this reason).
    const check = (async () => this._permissions.handlePermission(toolName, input, signal, this.permissionMode, undefined, toolUseId))()
      .catch((err) => {
        ;(this._log || log).warn(`Auto-mode permission check failed for ${toolName}; denying: ${err?.message || err}`)
        return { behavior: 'deny', message: 'Chroxy could not complete the permission check for this tool call. Failing closed (denied).' }
      })
    const result = await this._trackPermissionDecision(toolUseId, check)
    const allow = result?.behavior === 'allow'
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: allow ? 'allow' : 'deny',
        ...(allow && result.updatedInput ? { updatedInput: result.updatedInput } : {}),
        ...(!allow ? { permissionDecisionReason: result?.message || 'Permission denied' } : {}),
      },
    }
  }

  /**
   * Resolve a pending permission request (called by WsServer when
   * the app sends permission_response).
   */
  respondToPermission(requestId, decision, editedInput, reason, scope, resolvedBy) {
    return this._permissions.respondToPermission(requestId, decision, editedInput, reason, scope, resolvedBy)
  }

  /**
   * Send a response to an AskUserQuestion prompt.
   * In SDK mode, the canUseTool callback is holding a Promise open.
   * This method resolves it with the user's answer as structured updatedInput.
   */
  respondToQuestion(text, answersMap, toolUseId, opts) {
    // #8460: the id lets the manager refuse an answer meant for a different question.
    // #9531: opts carries an Other answer's typed text.
    return this._permissions.respondToQuestion(text, answersMap, toolUseId, opts)
  }

  /**
   * Change the model. In SDK mode this doesn't require process restart.
   * #5374: BaseSession.setModel owns the guard + resolve and fires this hook.
   */
  _onModelChanged() {
    // #4828: session-scoped when init has fired.
    ;(this._log || log).info(`Model changed to ${this.model || 'default'}`)
    // #8700: the level was chosen against the PREVIOUS model's roster. One the
    // new model does not offer would reach `--effort` anyway and be silently
    // downgraded (or, for a budget level, ignored), so it goes back to the
    // model default, announced rather than kept on a header it no longer
    // describes. Whatever was reported belonged to the old model too: with no
    // level of our own, Claude Code applies the effort saved for the NEW model
    // (`modelSettings.<model>.effortLevel`), so it is unknown until the next
    // turn reports it.
    let reason = 'the model changed; the effort is reported when the next turn starts'
    const dropped = this._thinkingLevel
    if (dropped && !this._offeredThinkingLevels().includes(dropped)) {
      this._thinkingLevel = null
      reason = `the model changed and ${this.model || 'the default model'} does not offer ${dropped}, so the session is back on the model default`
    }
    this._forgetEffortReport()
    this.emit('thinking_level_changed', { reason })
  }

  _onPermissionModeChanged(mode) {
    this._permissions.clearRules()
    // #3729: switching TO auto drains ordinary pending permission prompts so
    // the user isn't left staring at stale modals. PermissionManager preserves
    // protected-path prompts because the floor still applies in Auto.
    if (mode === 'auto') {
      this._permissions.autoAllowPending()
    }
    // #4828: session-scoped when init has fired.
    ;(this._log || log).info(`Permission mode changed to ${mode}`)
  }

  /**
   * Set per-session permission rules. Delegates to PermissionManager.
   * @param {Array<{tool: string, decision: string}>} rules
   */
  setPermissionRules(rules) {
    if (typeof this._permissions.setRules === 'function') {
      this._permissions.setRules(rules)
    }
  }

  /**
   * Get current per-session permission rules. Delegates to PermissionManager.
   * @returns {Array<{tool: string, decision: string}>}
   */
  getPermissionRules() {
    if (typeof this._permissions.getRules === 'function') {
      return this._permissions.getRules()
    }
    return []
  }

  /**
   * Clear all per-session permission rules. Delegates to PermissionManager.
   */
  clearPermissionRules() {
    if (typeof this._permissions.clearRules === 'function') {
      this._permissions.clearRules()
    }
  }

  /**
   * #6771 — durable (project-scoped) permission rules currently applied to this
   * session, tagged `persist:'project'`. Delegates to PermissionManager.
   * @returns {Array<{tool: string, decision: string, persist: 'project'}>}
   */
  getPersistentPermissionRules() {
    if (typeof this._permissions.getPersistentRules === 'function') {
      return this._permissions.getPersistentRules()
    }
    return []
  }

  /**
   * #6771 — re-seed this session's in-memory durable rule set (does NOT persist;
   * the caller owns the store write). Delegates to PermissionManager.
   * @param {Array<{tool: string, decision: string}>} rules
   */
  setPersistentPermissionRules(rules) {
    if (typeof this._permissions.setPersistentRules === 'function') {
      this._permissions.setPersistentRules(rules)
    }
  }

  /**
   * Set the session's thinking level: Claude Code's effort for a model that
   * has one, the legacy `maxThinkingTokens` budget for one that predates it
   * (#8700, `_thinkingOptions`). Never rejects: the per-model membership
   * decision belongs to the `set_thinking_level` handler, which knows the
   * session's model (#7730).
   *
   * Between turns the level simply rides on the next turn's `query()`
   * options, and the last report is dropped: it described a turn that ran at
   * the old level. Mid-turn the running process is asked to switch (the flag
   * settings layer for an effort, `setMaxThinkingTokens` for a budget) and then
   * asked what it now applies, so the reported level is the CLI's answer, not
   * this method's hope — `max` cannot be set that way (Claude Code's settings
   * do not take it) and reaches the CLI at the next turn.
   * @param {string} level
   */
  async setThinkingLevel(level) {
    this._thinkingLevel = level === LEGACY_DEFAULT_THINKING_LEVEL ? null : level
    // Invalidate pending reads and the previous answer before any live setter
    // can yield. Even Auto, Max and budget-only changes leave that answer behind.
    this._forgetEffortReport()
    // Note: thinking_level_changed is broadcast by the WS handler, not emitted here
    const query = this._query
    const turnSeq = this._turnSeq
    const epoch = this._effortEpoch
    if (!query) return

    // The same choice `_thinkingOptions` makes for the next turn, made live:
    // the effort is set when the next turn would send one, and cleared at
    // Auto; the budget is set when the next turn would send one, and cleared
    // at Auto or where the model reads no effort (a level with no budget then
    // means none). An unknown model gets both, as its next turn will. Each
    // setter fails on its own, so one the CLI refuses cannot keep the other
    // from landing, and the report is asked for last.
    const opts = this._thinkingOptions()
    const setsEffort = opts.effort !== undefined || !this._thinkingLevel
    const setsBudget = opts.effort === undefined || opts.maxThinkingTokens !== undefined
    const asksEffort = setsEffort && this._thinkingLevel !== 'max' && typeof query.applyFlagSettings === 'function'
    if (asksEffort) {
      try {
        await query.applyFlagSettings({ effortLevel: this._thinkingLevel })
      } catch (err) {
        ;(this._log || log).warn(`Failed to apply effort ${level ?? 'default (cleared)'} to the running turn: ${err?.message || err}`)
      }
    }
    if (setsBudget && typeof query.setMaxThinkingTokens === 'function') {
      try {
        await query.setMaxThinkingTokens(opts.maxThinkingTokens ?? null)
      } catch (err) {
        ;(this._log || log).warn(`Failed to apply the thinking budget for ${level ?? 'default (cleared)'} to the running turn: ${err?.message || err}`)
      }
    }
    // Capture ownership before the setters await: an older continuation must
    // not start a read under a newer setting, model, turn or query's identity.
    if (asksEffort && this._query === query && this._turnSeq === turnSeq && this._effortEpoch === epoch) {
      try {
        await this._readEffectiveEffort('after a mid-turn change')
      } catch (err) {
        ;(this._log || log).warn(`Effort report failed: ${err?.message || err}`)
      }
    }
  }

  /**
   * #8700 — the levels the session's current model offers, by the SAME
   * resolution the `set_thinking_level` gate and the dashboard picker use (the
   * model's roster row, else the legacy triple: SdkSession is Claude-family),
   * so a model switch keeps exactly the levels the gate would accept.
   * @returns {string[]}
   */
  _offeredThinkingLevels() {
    const modelId = this.model || this.bootedModel
    let row = null
    try {
      row = modelId ? getRosterModelRow(this._provider, modelId) : null
    } catch (err) {
      ;(this._log || log).warn(`Thinking-level roster lookup failed for model '${modelId}': ${err?.message || err}`)
    }
    return resolveThinkingLevels(row, { legacyFallback: true }).levels
  }

  /**
   * #8700 — does `modelId` take Claude Code's effort, a token budget, or is
   * that not known yet? The SDK's own `supportedModels()` answer for this
   * session comes first; failing that, a roster row that advertises levels
   * (stamped from that same answer by any session, and kept across restarts
   * in the models cache) means effort.
   * @returns {'effort'|'budget'|'unknown'}
   */
  _effortSupportFor(modelId) {
    const heard = this._modelEffortSupport.get(modelId || SDK_DEFAULT_MODEL_ALIAS)
    if (heard) return heard
    let row = null
    try {
      row = modelId ? getRosterModelRow(this._provider, modelId) : null
    } catch {
      row = null
    }
    return Array.isArray(row?.reasoningLevels) && row.reasoningLevels.length > 0 ? 'effort' : 'unknown'
  }

  /**
   * #8700 — the per-turn `query()` options for the session's level.
   *
   * An adaptive model (every current one) ignores `maxThinkingTokens`, which
   * is all a level used to set, so High and Max did nothing and a session ran
   * at Claude Code's default effort whatever the header said. A level now goes
   * to such a model as `effort` (the CLI's `--effort`). A model that predates
   * effort still reads the budget, and gets it alone. When neither is known
   * yet (no model list heard and no roster row that says), the level is sent
   * as an effort — the CLI drops `--effort` on a model without it — and a
   * legacy level's budget rides along exactly as it did before #8700, for the
   * pre-adaptive model that reads only that. No level (`default`) sends
   * neither, so Claude Code applies the user's own setting for the model.
   * @returns {{effort?: string, maxThinkingTokens?: number}}
   */
  _thinkingOptions() {
    const level = this._thinkingLevel
    if (!level) return {}
    const budget = SdkSession.THINKING_BUDGETS[level] ?? null
    const support = this._effortSupportFor(this.model || this.bootedModel)
    if (support === 'budget') return budget != null ? { maxThinkingTokens: budget } : {}
    if (support === 'effort' || budget == null) return { effort: level }
    return { effort: level, maxThinkingTokens: budget }
  }

  /** #8700: drop the last effort report — it described a model or level the session has left. */
  _forgetEffortReport() {
    this._effortEpoch += 1
    this._effectiveEffort = null
    this._effectiveModel = null
    this._lastEffortReport = null
  }

  /**
   * #8700 — ask the running turn's Claude Code what it applies
   * (`get_settings` → `applied: { model, effort }`) and announce it when it
   * changed. `query.getSettings()` is in the Agent SDK's runtime, not its
   * typings; a CLI or SDK without it, or a failed request, leaves the level
   * unknown and says so once. `applied.effort: null` (a model without effort,
   * or an environment override that turns it off) is shown as unknown and is
   * NOT read as "this model takes a budget": which parameter a model reads is
   * the `supportedModels()` answer's call alone (`_effortSupportFor`).
   * @param {string} [when] - for the log line
   */
  async _readEffectiveEffort(when = 'when the turn started') {
    const readSeq = ++this._effortReadSeq
    const query = this._query
    const turnSeq = this._turnSeq
    const epoch = this._effortEpoch
    let applied = null
    let reason
    if (!query || typeof query.getSettings !== 'function') {
      reason = 'this Claude Code cannot report the effort it applies'
    } else {
      try {
        applied = (await query.getSettings())?.applied ?? null
        reason = applied ? `reported by Claude Code ${when}` : 'Claude Code did not report the effort it applies'
      } catch (err) {
        reason = `Claude Code could not report the effort it applies (${err?.message || err})`
      }
    }
    // A report that lands after the session went away, after a newer turn
    // started (which makes its own), or after a model or level change
    // (`_forgetEffortReport`) is not this session's current answer. Within one
    // epoch only the latest read owns the answer, even when an init read races
    // the live setter's read. A latest read that lands after its own turn ended,
    // with nothing changed since, still is current.
    if (this._destroying || this._turnSeq !== turnSeq || this._effortEpoch !== epoch || this._effortReadSeq !== readSeq) return
    const effort = isWellFormedThinkingLevel(applied?.effort) ? applied.effort : null
    const model = typeof applied?.model === 'string' && applied.model.length > 0 ? applied.model : null
    if (applied && applied.effort === null) {
      reason = `Claude Code reports no effort level for ${model || 'this model'}`
    }
    this._effectiveEffort = effort
    this._effectiveModel = model
    const report = `${model}|${effort}|${applied ? 'reported' : reason}`
    if (report === this._lastEffortReport) return
    this._lastEffortReport = report
    this.emit('thinking_level_changed', { reason })
  }

  /**
   * #8700 — the SDK's per-model effort answer (`supportsEffort` +
   * `supportedEffortLevels`, which the CLI already narrows per model) as the
   * registry's `reasoningLevels` roster, the same translation
   * codex-model-catalog.js does for `supportedReasoningEfforts`. The model
   * default leads the list so the picker's first option is "Auto" — no effort
   * of our own, the user's saved one applies. null for a model without effort,
   * which keeps the legacy roster.
   * @param {object} modelInfo - one `supportedModels()` row
   * @returns {{reasoningLevels: string[], defaultReasoningLevel: string} | null}
   */
  static effortRoster(modelInfo) {
    return effortRoster(modelInfo)
  }

  /**
   * Map internal permission mode to SDK PermissionMode.
   */
  _sdkPermissionMode() {
    switch (this.permissionMode) {
      case 'auto': return 'bypassPermissions'
      case 'plan': return 'plan'
      default: return 'default'
    }
  }

  /**
   * Query the SDK for available models and emit models_updated.
   * Called after session init — non-blocking, failures are logged and ignored.
   */
  async _fetchSupportedModels() {
    if (!this._query || typeof this._query.supportedModels !== 'function') return

    try {
      const sdkModels = await this._query.supportedModels()
      // #8700: each row's effort roster rides into the registry as its
      // `reasoningLevels`; this session also remembers the per-model answer
      // for `_thinkingOptions` (see annotateSupportedModels).
      const withEffort = annotateSupportedModels(sdkModels, this._modelEffortSupport)
      const converted = updateModels(withEffort)
      if (converted && converted.length > 0) {
        // #4828: session-scoped (called from init handler so _log is set).
        ;(this._log || log).info(`Dynamic model list: ${converted.map(m => m.id).join(', ')}`)
        saveModelsCache()
        this.emit('models_updated', { models: converted })
      }
    } catch (err) {
      ;(this._log || log).warn(`Failed to fetch supported models: ${err?.message || err}`)
    }
  }

  /**
   * #5269: record a Task subagent's `task_id ↔ tool_use_id` mapping. Tolerant
   * of either id arriving missing (the SDK marks `tool_use_id` optional on
   * task messages) and of `task_started` racing ahead of `agent_spawned` — the
   * map is keyed by tool_use_id and read lazily at cancel time, so order does
   * not matter.
   * @param {unknown} toolUseId
   * @param {unknown} taskId
   * @private
   */
  _captureTaskId(toolUseId, taskId) {
    if (typeof toolUseId !== 'string' || !toolUseId) return
    if (typeof taskId !== 'string' || !taskId) return
    this._taskIdByToolUseId.set(toolUseId, taskId)
  }

  /**
   * #5269: finalize a Task subagent identified by its `tool_use_id` — drop the
   * task-id mapping and, if the agent is still tracked, balance the
   * `agent_spawned` with a matching `agent_completed` + `_activeAgents` delete
   * so the activity node terminates immediately (the turn-end sweep would
   * otherwise be the only finalizer on the SDK path). Idempotent.
   * @param {unknown} toolUseId
   * @private
   */
  _finalizeAgentByToolUseId(toolUseId) {
    if (typeof toolUseId !== 'string' || !toolUseId) return
    this._taskIdByToolUseId.delete(toolUseId)
    // #7340: the agent half is BaseSession's `_completeAgent` (idempotent, and
    // the single implementation shared with CliSession and ByokSession). This
    // wrapper adds only the SDK-specific task-id mapping cleanup above.
    this._completeAgent(toolUseId)
  }

  /**
   * #7397: end an agent Claude Code's task list no longer names, the way its
   * `task_notification` would: drop the task-id mapping and the agent
   * (`_finalizeAgentByToolUseId`), then the per-task roster entry below.
   * @param {string} toolUseId
   * @param {string} taskId
   * @protected
   */
  _endAgentFromSnapshot(toolUseId, taskId) {
    try {
      this._finalizeAgentByToolUseId(toolUseId)
    } finally {
      this._onTaskEndedFromSnapshot(taskId)
    }
  }

  /**
   * #7397: a task the list no longer names is no longer live work at the
   * prompt's result either (same as the `task_notification` branch).
   * @param {string} taskId
   * @protected
   */
  _onTaskEndedFromSnapshot(taskId) {
    this._liveBackgroundTasks.delete(taskId)
  }

  /**
   * #5269 (Control Room Phase 2a): cancel a single in-flight subagent by its
   * activity id (which, for an `agent` node, IS the Task's `tool_use_id`).
   * Translates the id to the SDK `task_id` and calls `query.stopTask()`. The
   * SDK responds with a `task_notification` (status `stopped`), which
   * `_finalizeAgentByToolUseId` turns into the terminal activity delta; we also
   * finalize optimistically on success so the node clears without waiting.
   *
   * Only `agent` nodes are cancellable — shells/tools are not individually
   * stoppable (chroxy doesn't own them). Returns a structured result rather
   * than throwing so the WS handler can map it to a reply.
   *
   * @param {string} activityId
   * @returns {Promise<{ ok: boolean, reason?: string, error?: string }>}
   */
  async cancelActivity(activityId) {
    if (typeof activityId !== 'string' || !activityId) return { ok: false, reason: 'invalid-id' }
    const entry = this._activity.getEntry(activityId)
    if (!entry) return { ok: false, reason: 'not-found' }
    if (entry.kind !== 'agent') {
      // Shells and tool calls have no per-node cancel surface. Distinguish the
      // shell case so the UI can explain "use Interrupt turn" rather than
      // implying a transient error.
      return { ok: false, reason: entry.kind === 'shell' ? 'shell-not-cancellable' : 'not-cancellable' }
    }
    // A finished agent isn't retained in the registry (terminal nodes are
    // dropped on _end), so a stale cancel for one resolves as not-found above —
    // no separate already-finished branch is reachable here.
    const taskId = this._taskIdByToolUseId.get(activityId)
    if (!taskId) {
      // agent_spawned landed but task_started hasn't (or this SDK build doesn't
      // emit task lifecycle messages) — we have no id to stop.
      return { ok: false, reason: 'no-task-id' }
    }
    // Feature-detect stopTask (mirrors the supportedModels / setMaxThinkingTokens
    // guards) — older SDK builds may not expose it even though interrupt() works.
    if (!this._query || typeof this._query.stopTask !== 'function') {
      return { ok: false, reason: 'not-supported' }
    }
    ;(this._log || log).info(`Cancelling subagent ${activityId} (task ${taskId})`)
    try {
      await this._query.stopTask(taskId)
    } catch (err) {
      ;(this._log || log).warn(`stopTask failed for ${activityId}: ${err.message}`)
      return { ok: false, reason: 'stop-failed', error: err.message }
    }
    // Optimistic finalize — idempotent with the incoming task_notification.
    this._finalizeAgentByToolUseId(activityId)
    return { ok: true }
  }

  /**
   * Interrupt the current query.
   */
  async interrupt() {
    // #5936: a deliberate Stop cancels the owner's queued follow-ups (cancel,
    // not flush) — clear BEFORE the abort so the turn-end `result` flush in the
    // `finally` sees an empty queue and nothing auto-fires after the halt.
    // Runs even when there is no active `_query` (queued sends with the turn
    // already settling) so an interrupt never strands a queued message.
    this.clearOutgoingQueue()

    if (this._hasStartingClaim()) {
      // A Stop while a send is still verifying the folder: sendMessage sees its marked
      // record and does not start the query. #10071: every send then verifying is
      // marked, since a Stop stops whatever is starting, and two can verify at once.
      // Only when none of them can still start (another send was admitted since they
      // claimed, so each will be refused) is the Stop for the admitted turn's query.
      for (const decision of this._pendingDecisions) decision.stopped = true
      return
    }

    if (!this._query) {
      // #8430: a Stop with nothing to interrupt -- no query yet -- and no prompt
      // open has nothing to label; do not leave it armed for the rest of the turn.
      if (!this._permissions.hasPendingPrompt()) this._permissions.clearUserStopInFlight()
      return
    }

    // #4881: mark the imminent query teardown as user-initiated so the
    // _callQuery catch block suppresses the AbortError-flavored "Query error"
    // emit and instead surfaces a quiet `stopped` event. Cleared in the
    // catch/finally (single-use, mirrors CliSession#4602).
    this.markIntentionalStop()
    this._noteTurnStopRequested() // #7376
    // #8363: every permission prompt still waiting is about to be resolved by the
    // abort, not by the user. Snapshot them BEFORE the abort -- the SDK writes the
    // tool_result for each as soon as it sees the interrupt, which can be before
    // this session's abort listeners have run.
    //
    // #8430: only for a USER Stop. Any other interrupt (an orchestration deadline,
    // the scheduler) is not one, and its prompts' rows must not read as the user's
    // doing. The mark is provisional: the prompt's own resolution confirms it (a
    // Stop-caused one) or removes it (a Deny or timeout that won first), see
    // `_trackPermissionDecision`.
    //
    // Only a prompt that is STILL waiting. A decision delivered in this same
    // synchronous tick (the scheduler denies, then interrupts, back to back) has
    // already left the permission manager's pending state, though its id leaves
    // `_pendingPermissionToolUseIds` a microtask later; that call was refused,
    // not stopped.
    if (this._permissions.isUserStopInFlight()) {
      for (const id of this._pendingPermissionToolUseIds) {
        if (this._permissions.hasPendingForToolUse(id)) this._stopCancelledToolUseIds.add(id)
      }
    }

    // #4828: session-scoped (interrupt() only meaningful with an active query).
    ;(this._log || log).info('Interrupting query')
    try {
      await this._query.interrupt()
    } catch (err) {
      ;(this._log || log).warn(`Interrupt error: ${err.message}`)
    }
  }

  /**
   * Handle the SOFT inactivity warning (#3899) — `_resultTimeoutMs` of
   * silence with no SDK event to reset it (default 30 min). Unlike
   * `_handleHardTimeout`, this does NOT clear busy state, does NOT
   * auto-deny pending permissions, and does NOT emit `error`. It just
   * emits a transient `inactivity_warning` event so the client can
   * render a check-in chip ("Status update?") and (if push is wired)
   * deliver an Expo notification.
   *
   * The hard-cap timer continues running in parallel — if the user
   * never engages, the kill path eventually fires anyway. The soft
   * timer is NOT re-armed here; each silent stretch fires exactly
   * one warning (any subsequent activity resets both timers, so the
   * next stretch fires a fresh warning).
   */
  _handleInactivityWarning(messageId) {
    if (!this._isBusy) return
    const idleMs = this._resultTimeoutMs
    const friendly = formatIdleDuration(idleMs)
    // #4828: session-scoped (inactivity warning fires from active turn).
    ;(this._log || log).info(`Inactivity warning (${friendly}) — session alive, prompting check-in`)
    this.emit('inactivity_warning', {
      messageId,
      idleMs,
      prefab: 'Status update?',
    })
  }

  /**
   * Handle the HARD-cap timeout (#3899; pre-#3899 this was the only
   * handler, named `_handleResultTimeout` — kept as the absolute
   * backstop for genuinely stuck sessions when the user never check-
   * ins on the soft warning). Emits stream_end (if streaming), auto-
   * denies any pending permissions, emits `permission_expired` for
   * each so the client UI clears stale prompts, then clears state and
   * emits an error. Issue #2831 added the permission cleanup so late
   * user approvals don't resolve into an abandoned SDK turn.
   */
  _handleHardTimeout(messageId, hasStreamStarted) {
    if (!this._isBusy) return
    const friendly = formatIdleDuration(this._hardTimeoutMs)
    // #4828: session-scoped (hard-cap fires from active turn).
    ;(this._log || log).warn(`Hard-cap timeout (${friendly} inactivity) — force-clearing busy state`)
    if (hasStreamStarted) {
      if (this._liveTurnIds.has(messageId)) this._hardTimeoutEndedStreams.add(messageId)
      this.emit('stream_end', { messageId })
    }
    // Fire permission_expired for every outstanding permission BEFORE
    // clearing state — the underlying Map is cleared by _clearMessageState
    // → PermissionManager.clearAll() below.
    if (this._pendingPermissions && this._pendingPermissions.size > 0) {
      for (const [requestId] of this._pendingPermissions) {
        this.emit('permission_expired', { requestId, message: 'Permission request expired (session timeout)' })
      }
    }
    // Attempt to abort the SDK query generator so no further events land
    // into a cleared message. Best-effort — the SDK's generator may not
    // support .return()/.throw() uniformly.
    this._abortActiveQuery()
    this._abandonDrain() // #8321
    // #7376: name the cause so a tool left in flight reads as "the turn was
    // terminated under it", not as a failed command.
    this._clearMessageState({ terminatedReason: 'hard_timeout' })
    this.emit('error', { message: `Response timed out after ${friendly} of inactivity`, declarationTurnId: messageId })
  }

  /**
   * Handle the STREAM-STALL recovery timer (#4467). Fires when the SDK
   * has been silent for `_streamStallTimeoutMs` despite the session
   * being busy — typically a half-open HTTPS to the Anthropic API that
   * the OS hasn't surfaced as an error yet. Distinct from the SOFT
   * inactivity warning (which is passive — just a chip) and the HARD
   * cap (which is the absolute backstop at 2h): this is the ACTIVE
   * recovery path so the user can retry without clicking Stop.
   *
   * On fire: log with context (messageId, elapsed) for triage; abort
   * the in-flight query so further events don't land in a cleared
   * context; emit `stream_end` (if streaming) then `error` with
   * `code: 'stream_stall'` so the dashboard's StreamStallChip can
   * render a dedicated retry affordance distinct from generic errors;
   * clear message state so `_isBusy` flips false and the next
   * `sendMessage` is no longer rejected by the busy guard.
   */
  _handleStreamStall(messageId, hasStreamStarted) {
    if (!this._isBusy) return
    const friendly = formatIdleDuration(this._streamStallTimeoutMs)
    // #4828: session-scoped (stall fires from active turn).
    ;(this._log || log).warn(
      `Stream stalled (${friendly}, messageId=${messageId}) — clearing busy state for retry`,
    )
    if (hasStreamStarted) {
      this.emit('stream_end', { messageId })
    }
    // Attempt to abort the SDK query generator so no further events land
    // into a cleared message context. Best-effort — matches _handleHardTimeout.
    this._abortActiveQuery()
    this._abandonDrain() // #8321
    // #4616: snapshot sessionId BEFORE _clearMessageState wipes it so the
    // synthetic `result` event below carries the correct identifier.
    const sessionId = this._sdkSessionId || this._sessionId
    this._clearMessageState({ terminatedReason: 'stream_stall' }) // #7376
    // #4616: emit a synthetic `result` so event-normalizer fans it to
    // `agent_idle`. Per #4308 handleAgentIdle clears `activeTools: []`
    // as a safety net, which is what stops the dashboard's footer pill
    // from ticking after the stall. CLI does the equivalent via
    // _emitInterruptedTurnResult (stream_end + result); the SDK was
    // previously missing the `result` half of the pair. cost:null skips
    // session-manager billing accumulation (mirrors CLI).
    const message = `Stream stalled — no response for ${friendly}. Try sending again.`
    // #7072: `failureMessage` is internal (event-normalizer whitelists the
    // wire fields); `interrupted` is forwarded (#10061). An orchestration TurnDriver settles on the FIRST
    // terminal event, this result, and drops the `error` below at its epoch guard;
    // without the mark a stalled turn reads as a completed one and the caller never
    // sees TURN_ERROR. The result itself stays: it is what clears activeTools.
    // #10059: remember the turn the synthetic result ended, so a provider
    // result that beats the best-effort abort above does not end it twice.
    // Keyed by messageId, which is unique per turn, so a later turn's real
    // result is never taken for it. From here the turn's loop drops everything
    // its query still sends except the provider result. A hard timeout emits no result, so it does
    // not register: its late result is the turn's only result and still ends it, unless a
    // newer turn has claimed the session since; it then reports only its spend (#10075).
    if (this._liveTurnIds.has(messageId)) this._stallEndedTurns.add(messageId)
    // The turn's own "background work was stopped with it" mark is not for a turn
    // the client saw end as a stall (it is reset at every turn start).
    this._backgroundStoppedWithTurn = null
    this.emit('result', { cost: null, duration: this._streamStallTimeoutMs, usage: null, sessionId, interrupted: true, failureMessage: message, declarationTurnId: messageId })
    this.emit('error', {
      code: 'stream_stall',
      message,
      declarationTurnId: messageId,
    })
  }

  /**
   * #8321: stop timing a drain and forget it. Idempotent, and a no-op for a
   * drain that is no longer the session's current one.
   */
  _endDrain(drain) {
    if (drain.waitTimer) clearTimeout(drain.waitTimer)
    if (drain.forceTimer) clearTimeout(drain.forceTimer)
    drain.waitTimer = null
    drain.forceTimer = null
    if (this._drainingTurn === drain) this._drainingTurn = null
  }

  /**
   * #8321: a hard timeout or stream stall gives up on the query: it was told to
   * abort and is not answering, and the point of the recovery is that the next
   * send runs now. Waiting behind such a query would only add the drain bound to
   * every retry, so the hold is dropped; the abandoned loop is superseded by the
   * next turn and touches nothing of its.
   */
  _abandonDrain() {
    if (this._drainingTurn) this._endDrain(this._drainingTurn)
  }

  /**
   * #8321: a drain has an end. Once a follow-up is waiting AND busy has cleared
   * (whichever happens last starts the clock; nothing waiting, nothing armed), the generator gets
   * `DRAIN_WAIT_MS` to finish; then its query is closed; and if even that does
   * not end it within `DRAIN_FORCE_GRACE_MS`, the hold is released anyway and
   * the next queued follow-up runs (the late loop is superseded by it, and its
   * own `finally` then touches nothing of the successor's). Without the bound
   * a generator that never ended would block the session forever.
   *
   * #8322: when the turn's busy state ended at least `DRAIN_WAIT_MS` before
   * the bound is armed, that wait has already been spent while the session sat
   * idle, so the query is closed at once instead of waiting the same time again
   * (exactly `DRAIN_WAIT_MS` counts as spent). A younger result keeps the full
   * wait from the moment of arming, and a drain whose busy state has not
   * cleared is never closed early. Only the arming sites call this, and all of
   * them require a waiting follow-up, so an idle lingering process with nothing
   * queued is still left alone.
   */
  _armDrainRelease() {
    const drain = this._drainingTurn
    if (!drain || drain.waitTimer || drain.forceTimer) return
    if (drain.busyClearedAt !== null && this._now() - drain.busyClearedAt >= SdkSession.DRAIN_WAIT_MS) {
      this._closeDrainingQuery(drain, `Previous query still draining ${this._now() - drain.busyClearedAt}ms after its result (wait of ${SdkSession.DRAIN_WAIT_MS}ms already elapsed); closing it`)
      return
    }
    drain.waitTimer = setTimeout(() => {
      drain.waitTimer = null
      this._closeDrainingQuery(drain, `Previous query still draining after ${SdkSession.DRAIN_WAIT_MS}ms; closing it`)
    }, SdkSession.DRAIN_WAIT_MS)
  }

  /**
   * #8322: the one place a draining query is closed: shared by the wait timer
   * and the immediate path of `_armDrainRelease`. Closes the query, then arms the
   * force timer that releases the hold if it still has not ended.
   */
  _closeDrainingQuery(drain, message) {
    if (this._drainingTurn !== drain || this._destroying) return
    // The follow-up it was held for may be gone (interrupt); a lingering
    // query with nothing waiting behind it is left as it always was.
    if (this._outgoingQueue.length === 0) return
    ;(this._log || log).warn(message)
    try {
      if (typeof drain.close === 'function') drain.close()
      else if (typeof drain.query?.close === 'function') drain.query.close()
    } catch (err) {
      ;(this._log || log).warn(`Failed to close draining query: ${err?.message || err}`)
    }
    drain.forceTimer = setTimeout(() => {
      drain.forceTimer = null
      if (this._drainingTurn !== drain || this._destroying) return
      ;(this._log || log).warn('Draining query did not end after close; releasing queued follow-ups anyway')
      this._endDrain(drain)
      if (this._query === drain.query) this._query = null
      if (this._outgoingQueue.length && !this._isBusy) this.dequeueNextOutgoing()
    }, SdkSession.DRAIN_FORCE_GRACE_MS)
  }

  /** #8322: the clock for the drain bound; private so tests can control it. */
  _now() {
    return Date.now()
  }

  /**
   * Best-effort abort of the active SDK query generator. Used when the
   * session times out mid-turn so tool results don't stream into a
   * cleared message context (#2831).
   */
  _abortActiveQuery() {
    const q = this._query
    if (!q) return
    try {
      if (typeof q.interrupt === 'function') {
        const p = q.interrupt()
        if (p && typeof p.catch === 'function') {
          // #4828: session-scoped (abort runs strictly post-init).
          p.catch((err) => (this._log || log).warn(`Query interrupt (timeout) failed: ${err.message}`))
        }
      } else if (typeof q.return === 'function') {
        q.return()
      }
    } catch (err) {
      // #4828: session-scoped.
      ;(this._log || log).warn(`Query abort (timeout) failed: ${err.message}`)
    }
  }

  /**
   * Pause the inactivity timer because a permission prompt is
   * outstanding. Ref-counted so concurrent prompts all have to resolve
   * before the timer re-arms. #2831.
   */
  _pauseResultTimeoutForPermission() {
    this._permissionPauseCount++
    if (this._permissionPauseCount === 1) {
      this._resultTimeoutPaused = true
      // #3899: clear BOTH the soft warning and hard cap. Awaiting user
      // input on a permission is not inactivity; both re-arm together
      // via `_resetResultTimeout()` when the last prompt resolves.
      if (this._resultTimeout) {
        clearTimeout(this._resultTimeout)
        this._resultTimeout = null
      }
      if (this._hardTimeout) {
        clearTimeout(this._hardTimeout)
        this._hardTimeout = null
      }
      // #4467: clear the stall timer too — waiting on the user is not a stall.
      if (this._streamStallTimeout) {
        clearTimeout(this._streamStallTimeout)
        this._streamStallTimeout = null
      }
    }
  }

  /**
   * Resume the inactivity timer when a permission prompt is resolved.
   * Only re-arms once the last concurrent prompt clears. #2831.
   */
  _resumeResultTimeoutForPermission() {
    if (this._permissionPauseCount === 0) return
    this._permissionPauseCount--
    if (this._permissionPauseCount === 0) {
      this._resultTimeoutPaused = false
      if (this._isBusy && typeof this._resetResultTimeout === 'function') {
        this._resetResultTimeout()
      }
    }
  }

  /**
   * Clear per-message state, marking us as ready for the next message.
   */
  // #7340: forward the opts to super. `turnEndedCleanly` decides whether a
  // confirmed-backgrounded subagent survives BaseSession's turn-end sweep;
  // an override that drops it silently disables the exemption.
  _clearMessageState(opts) {
    // #8430: read the user Stop BEFORE the base teardown clears it. A live Stop
    // ends the turn on the generator's AbortError, so the prompts still open are
    // resolved by `clearAll()` below, not by the abort listener.
    // The teardown of a failed query passes the cause it established earlier.
    const userStop = opts?.userStop ?? this._permissions.isUserStopInFlight()
    super._clearMessageState(opts)
    this._permissions.clearAll({ userStop })
    this._deniedToolMessages.clear() // #8936
    // #8321: busy ends here, possibly with the turn's generator still alive.
    // Bound how long a follow-up can be held behind it.
    // #8322: the base class has just cleared busy. Note when, the first time only: the drain bound spends no
    // wait on a result that is already older than the wait.
    if (this._drainingTurn && this._drainingTurn.busyClearedAt === null) this._drainingTurn.busyClearedAt = this._now()
    if (this._drainingTurn && !this._destroying && this._outgoingQueue.length) this._armDrainRelease()
    // Pause counter is tied to the previous message — reset so the next
    // message starts with a fresh counter.
    this._permissionPauseCount = 0
    this._resultTimeoutPaused = false
    this._resetResultTimeout = null
    // #8153: mirrors CliSession's stale-flag reset. If plan mode is active
    // but ExitPlanMode never arrived (interrupt/crash), the flag is stale —
    // reset it. In normal flow, _planAllowedPrompts is non-null (set by
    // ExitPlanMode) and plan_ready has already been emitted + both flags
    // reset before we reach here (see the 'result' case in _callQuery).
    if (this._inPlanMode && this._planAllowedPrompts === null) {
      this._inPlanMode = false
    }
    this._planAllowedPrompts = null
  }

  /**
   * Clean up resources.
   */
  destroy() {
    this._destroying = true
    this._flushTurnTerminals()
    this._deniedToolMessages.clear() // #8936
    if (this._drainingTurn) this._endDrain(this._drainingTurn)
    // #5936: tear down the shared outgoing queue silently — no message_dequeued
    // (which signals "sent") for a session that's going away.
    this.clearOutgoingQueue({ emit: false })
    // #4881: clear so a teardown after interrupt() never leaks the flag past
    // this session instance. Mirrors CliSession.destroy() (#4602).
    this._clearIntentionalStop()
    // #5269: drop subagent task-id mappings on teardown.
    this._taskIdByToolUseId.clear()

    if (this._resultTimeout) {
      clearTimeout(this._resultTimeout)
      this._resultTimeout = null
    }
    if (this._hardTimeout) {
      clearTimeout(this._hardTimeout)
      this._hardTimeout = null
    }
    // #4467: clear stall timer on destroy so a stale fire can't run
    // against a torn-down session.
    if (this._streamStallTimeout) {
      clearTimeout(this._streamStallTimeout)
      this._streamStallTimeout = null
    }

    // #8300: release the turn's streaming input first, so the CLI's stdin
    // closes even if the message loop never gets to observe `_destroying`
    // (it is parked on the generator's next message).
    if (this._turnInput) {
      this._turnInput.end()
      this._turnInput = null
    }

    // Interrupt active query, then close it: with the input released an idle
    // CLI exits on its own, but one kept alive by background work would not,
    // and the parked message loop would never end (#8300).
    if (this._query) {
      const q = this._query
      this._query = null
      q.interrupt().catch((err) => {
        // The close below rejects the pending interrupt ("Query closed
        // before response received"); that is the expected outcome here.
        const expected = /closed before/i.test(err?.message || '')
        // #4828: session-scoped when init has fired.
        ;(this._log || log)[expected ? 'debug' : 'warn'](`Failed to interrupt active query: ${err.message} (non-critical, session destroying)`)
      })
      try {
        if (typeof q.close === 'function') q.close()
      } catch (err) {
        ;(this._log || log).warn(`Failed to close query on destroy: ${err?.message || err}`)
      }
    }

    // Emit completions for any tracked agents and clear busy state
    this._clearMessageState()

    // #4307: drop any pending background-shell entries so the session-
    // list snapshot doesn't carry phantom entries for a destroyed
    // session and the map can't leak. Done after _clearMessageState so
    // the canonical "turn-end keeps pending shells" invariant from
    // _clearMessageState is preserved — the explicit destroy hook is
    // the only path that removes them.
    this._destroyPendingBackgroundShells()

    // Clean up permission manager
    this._permissions.destroy()

    this._processReady = false
    this.removeAllListeners()
  }
}
