import { assistantResponseText } from './assistant-response.js'
import { mkdirSync, writeFileSync, rmSync, realpathSync } from 'fs'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'
import { join, basename, extname, posix as posixPath, win32 as win32Path } from 'path'
import { BaseSession, buildBaseSessionOpts, DEFAULT_RESULT_TIMEOUT_MS, reportInputAdmission } from './base-session.js'
import { CODEX_APPSERVER_CUSTOMIZATION } from './provider-customization.js'
import { sweepStaleOwnedDirs, ensureOwnedBaseDir, OWNER_PID_FILE } from './utils/stale-session-dirs.js'
import { isOperatorTimeoutInRange } from './duration.js'
import { nonNegInt, synthesizeModelUsage } from './usage-normalize.js'
import { CodexSession, resolveCodexSandbox } from './codex-session.js'
import { CodexAppServerClient } from './codex-app-server-client.js'
import { parseCodexUserAgent, capabilitiesForVersion, parseSemver, compareSemver } from './codex-protocol-capabilities.js'
import { findNewestBundledCodexClient } from './codex-bundled-client.js'
import {
  MODEL_UNSUPPORTED_CODE, detectModelRejection, codexClientKey, recordModelRejection,
  rejectedDefaultFor, rejectedModelsFor, suggestFallbackModel,
} from './codex-model-rejections.js'
import { describeCodexError, formatCodexError, rawCodexErrorForLog, UNREADABLE_CODEX_ERROR } from './codex-error-text.js'
import { PermissionManager, wirePermissionManager } from './permission-manager.js'
import { materializeAttachments, buildAttachmentsPromptSuffix } from './claude-tui-attachments.js'
import { buildSpawnEnv } from './utils/spawn-env.js'
import { maybeRatchetContextWindow } from './utils/context-window-learn.js'
import { getRegistryForProvider } from './models.js'
import { labelBinarySpawnFailure } from './utils/verify-binary.js'
import { createLogger, loggerForSession } from './logger.js'
import { USAGE_LIMIT_CODE } from './claude-tui/usage-limit.js'
import { NATIVE_RESUME_DRIVER, NATIVE_RESUME_PERMISSION_MODES, NATIVE_RESUME_VERIFIED_VERSIONS, canResumeNatively, isNativeResumeVersionVerified, assertNativeVersionPair, nativeRestoreError, nativeMachineId, bindNativeOwnership, validateLocator, validateEcho, policyNoBroader, writeBindings, resumeParams, sandboxMode } from './codex-native-resume.js'

// #9533: the value the clients give the Other option they add to every
// question (store-core OTHER_OPTION_VALUE). Never a real answer.
const OTHER_SENTINEL = '__chroxy_other__'

export const TURN_START_ADMISSION_DEADLINE_MS = 30_000

// Codex offers its question tool (`request_user_input`, which reaches Chroxy as
// `item/tool/requestUserInput`) outside Plan mode only when this experimental
// feature is on, and it is off by default. Every thread Chroxy starts, resumes
// or takes over asks for it through the per-thread config overrides. Without
// it Codex asks its questions in plain chat and the #9533 card never appears.
export const QUESTION_TOOL_FEATURE = 'default_mode_request_user_input'
const QUESTION_TOOL_CONFIG_KEY = `features.${QUESTION_TOOL_FEATURE}`

/** The same params with the question-tool feature added to their config overrides. */
function withQuestionTool(params) {
  return { ...params, config: { ...(params.config || {}), [QUESTION_TOOL_CONFIG_KEY]: true } }
}

// Codex answers a config override it cannot load with JSON-RPC -32600
// "failed to load configuration: ..." (seen on 0.163.0), and a param it
// refuses outright with -32602. An unknown feature name is ignored silently
// instead; the feature check after start covers that case.
function isConfigRejection(err) {
  const code = err?.jsonRpcCode
  if (code !== -32600 && code !== -32602) return false
  return /configuration|config\b|feature/i.test(String(err.message || ''))
}

// Image extensions codex can attach for VISION via a `localImage` input item.
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'])

// #6638: cap on cached fileChange diffs (itemId → changes). A turn deletes each on
// completion and clears the map at turn end, so this only bites a pathological
// flood of un-completed fileChange items.
const MAX_PENDING_FILE_CHANGES = 500

// #6684: cap the rendered mcpToolCall result text. A connector tool can return an
// arbitrarily large content array / structuredContent blob; bound it so a single
// tool_result can't balloon the transcript or the persisted history ring.
const MAX_MCP_RESULT_CHARS = 10_000

// #8710: cap on the ids of codex turns codex itself has ended (see
// `_noteNativeTurnEnded`). Stragglers only trail the last turn or two.
const MAX_ENDED_NATIVE_TURN_IDS = 32

// #10325: cap on the turns the daemon gave up on that codex may still be running.
const MAX_ABANDONED_NATIVE_TURNS = MAX_ENDED_NATIVE_TURN_IDS
// Bound: an evicted id moves to the ended set, which holds as many, so a turn
// abandoned with a known id is rejected until more than twice this many later
// turns were abandoned with no completion in between (each needs a result
// timeout or a stall, so that is out of practical reach). Beyond it, the oldest
// id's late completion can end the open turn. Like an id that was never known,
// that is a known residual.

// #8752: cap on the sub-agent threads whose cumulative token totals are tracked
// (`_childBaselines`). Oldest-touched is evicted first; a delegating run spawns a
// handful, and one evicted while still active is re-baselined on its next update.
const MAX_CHILD_USAGE_THREADS = 64

// #8752: the six counters of codex's `TokenUsageBreakdown`.
const USAGE_KINDS = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens']

// #7729/#8710: notifications about the SESSION rather than a turn, and their
// handlers. One table, so the three places that must agree on the set — with a
// turn open, with none, and for a turn that has already ended — cannot drift.
const SESSION_SCOPED_HANDLERS = new Map([
  ['thread/tokenUsage/updated', (session, params) => session._onTokenUsage(params)],
  // #7729 — codex moved this thread to another model server-side.
  ['model/rerouted', (session, params) => session._onModelRerouted(params)],
])

// #6629: bounded backstop for codex's OWN response-stream reconnect loop. #6623
// keeps the turn OPEN on a transient `Reconnecting... N/M` error so codex can
// recover, and the only pre-existing backstop was the 30-min result timeout.
// But a pending permission prompt CLEARS that timer outright
// (`_pauseResultTimeoutForPermission` → `_clearResultTimeout`), and it is only
// re-armed when the NEXT notification arrives (`_resetResultTimeout`, run at the
// top of `_onNotification`). A codex approval is a server→client REQUEST, not a
// notification, so it never re-arms anything. So the exact #6629 situation — a
// shell-escalation prompt pending, then the response stream wedges mid-reconnect
// with no further notifications — leaves NO active result timeout at all, and the
// session hangs in "Working..." indefinitely. This watchdog is the independent
// backstop for that gap: armed on a transient reconnect notification, NOT touched
// by the permission pause, disarmed the moment codex makes any real forward
// progress, and — if codex neither recovers nor emits its terminal give-up —
// fails the turn cleanly (clears busy + sweeps orphan tool_starts) with
// `error{code:'stream_stall'}` so the client shows its existing retry affordance
// instead of a stale spinner. 2 min comfortably clears codex's bounded N/5 retry
// cycle while bounding the worst-case stale state far below the 30-min default.
const RECONNECT_WATCHDOG_MS = 2 * 60 * 1000

// #6856: dedicated HARD CAP on how long a codex turn may stay in the transient-
// reconnect-SUPPRESSED state opened by #6854. The #6629 watchdog above is a
// SILENCE detector — it is RE-ARMED on every `Reconnecting...` tick, so it only
// fires after codex goes QUIET for a full window. That leaves one path still
// unbounded-but-slow: a codex that emits reconnect notifications FOREVER (never
// recovering, never silent, never emitting a terminal give-up). Each tick runs
// `_resetResultTimeout` (pushing the 30-min result timeout out) AND re-arms the
// silence watchdog — so BOTH backstops keep sliding forward and the turn stays
// "Working..." far longer than it should. This deadline is armed ONCE the moment
// the turn first enters suppression and is deliberately NOT re-armed on later
// reconnect ticks, so a never-ending reconnect storm fails on a fixed bound. It
// is cleared the instant codex makes genuine forward progress (any non-`error`
// notification) or the turn ends. 5 min sits above codex's bounded N/5 retry
// burst AND above the 2-min silence watchdog (so the faster silence path still
// wins its own case), while capping the worst case 6x below the 30-min result
// timeout. Override via `reconnectDeadlineMs` opt / CHROXY_CODEX_RECONNECT_DEADLINE_MS,
// clamped to the window below (#6967) so an override can't break either invariant.
const RECONNECT_DEADLINE_MS = 5 * 60 * 1000

// #6967: the operator override is CLAMPED to the window the #6856 design depends
// on, not merely checked for finite/positive. Two invariants define that window:
//
//   FLOOR (exclusive) — the deadline must sit ABOVE the #6629 silence watchdog.
//     Below it, the deadline would beat the silence path to every wedge and the
//     watchdog's "codex went quiet" case could never win on its own; and above
//     codex's bounded N/5 retry burst, a sub-watchdog deadline would kill turns
//     codex was about to recover on its own. `CHROXY_CODEX_RECONNECT_DEADLINE_MS=1000`
//     used to be accepted verbatim and fired near-instantly.
//   CEILING (exclusive) — the deadline must sit BELOW the default result timeout.
//     Its entire purpose is being a strictly-shorter bound than that timeout; at
//     or past it the deadline is dead code (the result timeout fires first).
//
// `isOperatorTimeoutInRange` runs first so this shares the finite/positive/<=24h
// guard rail (and its typo warning) with `resultTimeoutMs` & friends; the window
// check then narrows it to this timer's own bounds.
const RECONNECT_DEADLINE_FLOOR_MS = RECONNECT_WATCHDOG_MS
const RECONNECT_DEADLINE_CEILING_MS = DEFAULT_RESULT_TIMEOUT_MS

// #6856/#6967: resolve the reconnect-suppression deadline. The opt wins over the
// env var, but only when it is itself VALID — an out-of-range opt falls through
// to the env candidate rather than shadowing it. Anything outside the window
// above (including a non-finite value: unset env → NaN, garbage → NaN, and
// 0/negative) falls back to the default. Returns ms.
function resolveReconnectDeadlineMs(optValue, logger = log) {
  for (const candidate of [optValue, Number(process.env.CHROXY_CODEX_RECONNECT_DEADLINE_MS)]) {
    if (!isOperatorTimeoutInRange(candidate, { name: 'reconnectDeadlineMs', log: logger })) continue
    if (candidate > RECONNECT_DEADLINE_FLOOR_MS && candidate < RECONNECT_DEADLINE_CEILING_MS) return candidate
    // Same defensive shape as isOperatorTimeoutInRange's own warn — a stubbed
    // logger without .warn must not turn a rejected override into a throw.
    if (logger && typeof logger.warn === 'function') {
      logger.warn(
        `reconnectDeadlineMs ${candidate} is outside the supported window ` +
        `(${RECONNECT_DEADLINE_FLOOR_MS}ms < value < ${RECONNECT_DEADLINE_CEILING_MS}ms); ` +
        `falling back to the ${RECONNECT_DEADLINE_MS}ms default`,
      )
    }
  }
  return RECONNECT_DEADLINE_MS
}

const log = createLogger('codex-app-server')
const CODEX_FIRST_PARTY_API_BASE_URL = 'https://api.openai.com/v1'
const CODEX_FIRST_PARTY_CHATGPT_BASE_URL = 'https://chatgpt.com/backend-api/'
const CODEX_FIRST_PARTY_NATIVE_BASE_URL = 'https://chatgpt.com/backend-api/codex'

/**
 * Codex session driven through the `codex app-server` JSON-RPC protocol
 * (persistent process) instead of one-shot `codex exec --json` (see
 * codex-session.js). This is the foundation for surfacing codex's approval
 * requests through Chroxy's permission pipeline (epic #6605).
 *
 * PHASE 1 was the DRIVING LAYER: run turns + map the app-server's streaming
 * notifications onto Chroxy's standard event contract.
 *
 * PHASE 2 (#6605) surfaces codex's APPROVALS through Chroxy's permission
 * pipeline. `approvalPolicy` is `on-request` in EVERY permission mode (#8619:
 * Auto included — `never` would emit no approval RPC at all), so codex asks
 * before running a command or editing a file; the server → client approval RPC
 * (`item/commandExecution/requestApproval` / `item/fileChange/requestApproval`)
 * is routed into a PermissionManager exactly like SdkSession's `canUseTool`
 * bridge — it emits `permission_request`, waits for the user's
 * `permission_response`, and answers codex with the correct per-method decision
 * enum (CommandExecutionApprovalDecision vs ReviewDecision). `capabilities`
 * therefore advertises `permissions` / `inProcessPermissions` /
 * `permissionModeSwitch`.
 *
 * This is the DEFAULT driver for the `codex` provider (#6616, see providers.js
 * `getProvider`); set `CHROXY_CODEX_APPSERVER=0` to fall back to the legacy
 * exec-based CodexSession.
 *
 * Architecturally this mirrors SdkSession (persistent backend + streaming),
 * NOT the JsonlSubprocessSession middle layer (subprocess-per-turn). Codex
 * provider identity (binary / auth / models / preflight) is delegated to
 * CodexSession's statics so both paths report identically.
 */
export class CodexAppServerSession extends BaseSession {
  static canonicalAssistantResponses = true

  static get customizationDescriptor() { return CODEX_APPSERVER_CUSTOMIZATION }
  static get inputRequiresReady() { return true }
  static get customEvents() { return ['provider_runtime_info_changed'] }

  get providerBinaryVersion() { return this.codexVersion || 'unknown' }
  // #8609 — WHICH codex this session launched, and a newer bundled one it did not.
  get providerBinaryPath() { return this._spawnedBinary || null }
  get providerNewerBinary() { return this._newerBinary }
  /** #8909 — models the backend refused for this session's client + auth route (read live from the ledger). */
  get providerRejectedModels() {
    return this.codexVersion ? [...rejectedModelsFor(this._clientKey())] : []
  }
  get providerRuntimeCapabilities() {
    return {
      ...(this.codexCapabilities || {}),
      nativeResume: this._nativeLocator
        ? canResumeNatively({ ...this._nativeLocator, settingsVerified: !this._nativeSettingsUnverified }, this.permissionMode)
        : this._nativeResumeCapability,
      // Native turn readiness. Input during a fresh start is held until ready;
      // input during a resume is refused. Busy sessions still queue follow-ups.
      inputReady: Boolean(this._processReady && this._client),
    }
  }
  static get nativeResumeDriver() { return NATIVE_RESUME_DRIVER }

  /** Successful native restore, independent of later mode or settings changes. */
  get nativeRestoreVerified() { return this._nativeRestore && this._nativeResumeCapability === true }

  /** #9527: the outside thread this session took over, or null. */
  get takenOverThreadId() { return this._takeoverThreadId }

  get nativeResumeState() {
    if (!this._nativeLocator) return this._nativeResumeSaved ? structuredClone(this._nativeResumeSaved) : null
    return {
      ...structuredClone(this._nativeLocator),
      permissionMode: this.permissionMode,
      model: { requested: this.model || null, observed: this.bootedModel, provider: this._nativeLocator.model.provider },
      effort: { requested: this._reasoningEffortOverride, observed: this._bootedReasoningEffort },
      settingsVerified: !this._nativeSettingsUnverified || this._nativeResumePersistState?.fingerprint === this._nativeSettingsFingerprint(),
      skillsPrepended: this._skillsPrepended,
      threadTotals: this._threadTotals ? { ...this._threadTotals } : null,
    }
  }

  // -- Provider identity (delegated to CodexSession so both paths agree) --
  static get providerName() { return 'codex' }
  static get displayLabel() { return 'OpenAI Codex (app-server)' }
  static get dataDir() { return CodexSession.dataDir }
  static get messageIdPrefix() { return 'codex' }
  static get apiKeyEnv() { return CodexSession.apiKeyEnv }
  static get binaryCandidates() { return CodexSession.binaryCandidates }
  static get resolvedBinary() { return CodexSession.resolvedBinary }
  static hasAlternativeCredentials() { return CodexSession.hasAlternativeCredentials() }
  static resolveAuth(env, helpers) { return CodexSession.resolveAuth(env, helpers) }
  static get preflight() { return CodexSession.preflight }
  static getAllowedModels() { return CodexSession.getAllowedModels() }
  static getFallbackModels() { return CodexSession.getFallbackModels() }
  static getModelMetadata(id) { return CodexSession.getModelMetadata(id) }
  // #7731 — delegated for the same reason `refreshModels` is: `getProvider('codex')`
  // resolves THIS class, so a declaration that lives only on CodexSession is
  // invisible to anything that asks the provider registry.
  static get deprecatedSeedModelIds() { return CodexSession.deprecatedSeedModelIds }
  // #7726 — REQUIRED, not decorative. `providers.js` registers
  // `PROVIDERS['codex'] = CodexSession` with the models registry, but
  // `getProvider('codex')` returns THIS class (#6616) and that is what
  // `scheduleProviderModelsRefresh` (ws-history.js) resolves and calls. A
  // `refreshModels` that exists only on CodexSession is therefore never
  // invoked, and the symptom is a picker that looks like flaky discovery
  // rather than a wiring bug.
  static refreshModels(deps) { return CodexSession.refreshModels(deps) }
  // Explicit connection routes are supported only on app-server because its
  // account/read RPC can prove the active auth method before thread/start.
  static get agentConnectionRoutes() { return ['native', 'api'] }
  static get agentConnectionCredentialKey() { return 'OPENAI_API_KEY' }

  static get capabilities() {
    return {
      // Phase 2 (#6605): approvals are surfaced through the permission pipeline.
      permissions: true,
      inProcessPermissions: true, // requires respondToPermission + respondToQuestion
      // #7825/#8619: Auto is a real mode on this adapter because it does NOT
      // map to `approvalPolicy:'never'` (which emits no requestApproval RPC and
      // so has no pre-execution seam). Every mode keeps `on-request`, so every
      // native approval still reaches the PermissionManager, whose auto-mode
      // path resolves what passes the protected-path / secret-read floor and
      // prompts on a floor hit. Keep native sandbox truth separate: every mode
      // only surfaces approvals the native runtime requests, and sandbox-
      // authorized tools execute without an RPC in ANY mode — so no mode can
      // claim complete Chroxy floor interception, and `permissionFloor` stays
      // false (enforcement `unknown`, never `chroxy`).
      permissionFloor: false,
      autoPermissionMode: true,
      nativeSandbox: true,
      modelSwitch: true,
      permissionModeSwitch: true, // mode drives approvalPolicy + PermissionManager
      planMode: false,
      resume: false, // per-session projection becomes true only after verified native resume
      terminal: false,
      // #7730 — codex has a REAL reasoning control, and this is the driver that
      // can reach it: `model/list` advertises `supportedReasoningEfforts` per
      // model, `thread/start` seeds one through its `config` map, and
      // `turn/start` takes `effort` as a first-class per-turn field. The
      // offered levels come from the ACTIVE MODEL's catalog row, never from a
      // repo-wide list — see `setThinkingLevel` below and the per-model gate in
      // `handlers/settings-handlers.js`.
      thinkingLevel: true,
      // #7725: same as the exec driver — the Claude magic keywords are not
      // scanned for on any codex path. Explicit so #7730's `thinkingLevel`
      // flip cannot drag the keyword highlight along with it: the composer's
      // keyword highlight reads THIS flag, so flipping the one above lights the
      // dropdown and nothing else.
      thinkingKeywords: false,
      // #8700: the level codex reports is already `thinkingLevel` itself (the
      // booted effort when no override is set), so there is no separate report.
      thinkingLevelEffective: false,
      streaming: true,
      // #6888: despite inProcessPermissions:true (this session's
      // respondToPermission delegates to the shared PermissionManager, which DOES
      // compute a deny message via buildDenyMessage(reason)), _routeApproval only
      // reads `result.behavior` when building the RPC response back to codex —
      // `result.message` is never forwarded, so the operator's deny reason is
      // silently dropped. Explicit false (not just omitted) so this doesn't read
      // as an oversight: tracked by #6885 ("Codex deny reason either reaches the
      // model or is documented as unsupported"). Flip to true once that lands.
      denyReason: false,
      // #8301: the provider-neutral turn-input seam. `sendMessage` dispatches when
      // idle, queues via `enqueueOutgoingMessage` when busy (flushed at turn end,
      // cleared by `interrupt()`), and reports admission through
      // `onInputAdmission` — so a daemon-authored line (the CI-completion wake)
      // can travel it as an ordinary user turn. session-wake.js gates on this with
      // strict `=== true`; absent means NOT supported. Never duck-typed.
      daemonTurnInput: true,
    }
  }

  constructor(opts = {}) {
    // #5367 canonical picker — forward every BaseSession opt; codex defaults in
    // the overrides bag (model omitted → app-server uses ~/.codex/config.toml).
    super(buildBaseSessionOpts(opts, {
      provider: opts.provider || 'codex',
      model: opts.model || null,
    }))
    this._nativeResumeSaved = opts.nativeResume || null
    this._nativePermissionFallback = opts.nativePermissionFallback === true
    this._nativeRestore = opts.isRestore === true || this._nativeResumeSaved !== null
    // #9527: a Codex thread started outside Chroxy that this NEW session takes
    // over. Never combined with a restore of Chroxy's own saved thread.
    this._takeoverThreadId = !this._nativeRestore && typeof opts.takeoverThreadId === 'string' && opts.takeoverThreadId ? opts.takeoverThreadId : null
    this._nativeLocator = null
    this._nativeResumeCapability = 'unknown'
    // #8744: the one "cannot be restored" note this session object may post (at start or on a later
    // mode switch). Once per session object: a restored session may say it again after a later switch.
    this._notRestorableNoted = false
    this._nativeSettingsUnverified = false
    this._nativeSettingsGeneration = 0
    this._nativeResumePersistState = null
    this._nativeHostResolver = typeof opts.nativeHostResolver === 'function' ? opts.nativeHostResolver : nativeMachineId
    this._nativeOwnerResolver = typeof opts.nativeOwnerResolver === 'function' ? opts.nativeOwnerResolver : () => process.getuid?.()
    this._nativeResumePersist = typeof opts.nativeResumePersist === 'function' ? opts.nativeResumePersist : null
    this._connectionAuthRoute = opts.connectionAuthRoute || null
    this._connectionChildEnv = opts.connectionChildEnv && typeof opts.connectionChildEnv === 'object'
      ? { ...opts.connectionChildEnv }
      : null
    this._client = null
    this._threadId = null
    // Codex's question tool: null until start, then see _openThreadWithQuestionTool / _checkQuestionTool.
    this._questionToolState = null
    // #7730 — the reasoning effort, split in two on PURPOSE.
    //
    // `_reasoningEffortOverride` is the operator's explicit choice (a
    // `set_thinking_level`, null until one arrives) and is the ONLY value the
    // param builders send: seeding `thread/start` with codex's own echoed
    // effort, or replaying it on every `turn/start`, would pin the thread to a
    // value codex chose for itself — the same trap `_buildTurnParams` documents
    // for `model`. `_bootedReasoningEffort` is what codex reported at
    // `thread/start` (from the operator's `~/.codex/config.toml`), and exists
    // so the control can SHOW the session's real effort before anyone touches
    // it. `get thinkingLevel` composes the two in that precedence.
    this._reasoningEffortOverride = null
    this._bootedReasoningEffort = null
    // #7729 — injectable JSON-RPC client factory (subclass-local opt, read off
    // `opts` directly; NOT a BaseSession opt). Production leaves it null and
    // start() builds a real CodexAppServerClient; a test supplies a stub so
    // start() can be executed rather than reproduced.
    this._clientFactory = typeof opts.clientFactory === 'function' ? opts.clientFactory : null
    this._binaryFailureLabeler = typeof opts.binaryFailureLabeler === 'function'
      ? opts.binaryFailureLabeler
      : labelBinarySpawnFailure
    // #7724 — filled from the `initialize` handshake in start(). Null / all-UNKNOWN
    // before the handshake AND after an unparseable userAgent: a cannot-check must
    // not read as a no, so callers probe (probeMethod) instead of disabling.
    this.codexUserAgent = null
    this.codexVersion = null
    this.codexCapabilities = capabilitiesForVersion(null)
    // #8609 — a newer client bundled in a desktop app ({path, version}), found
    // after the handshake; null when none / not newer. `bundledClientFinder` is a
    // test seam for the app-bundle probe.
    this._newerBinary = null
    // #8609 — verified auth route ('native' | 'api') once the handshake has
    // checked it; null when the connection pinned none. The backend's model
    // rejection is route-dependent, so the rejection ledger keys on it.
    this._observedAuthRoute = null
    // #8609 — a start-time substitute for a rejected catalog default. Deliberately
    // NOT `this.model`: that is the operator's explicit choice and is persisted.
    this._defaultFallbackModel = null
    this._findBundledClient = typeof opts.bundledClientFinder === 'function'
      ? opts.bundledClientFinder : findNewestBundledCodexClient
    this._activeTurn = null // { messageId, turnId, didStreamStart }
    // #8710 — codex turns codex has ended (`turn/completed`, or a terminal
    // `error`); a notification still naming one is a straggler, not a live turn.
    this._endedNativeTurnIds = new Set()
    this._interruptedNativeTurnIds = new Set()
    this._turnInterruptRequests = new Map()
    // #10245 — the last turn the daemon gave up on without codex ending it (a
    // timeout, a stall, a lost acknowledgement). Codex may still be running it.
    this._abandonedNativeTurn = null
    // #10325 — every turn the daemon gave up on that codex has not yet ended,
    // oldest first and bounded (`_abandonedNativeTurn` is the newest). Each may
    // still get its id late, from its own `turn/start` reply.
    this._abandonedNativeTurns = []
    // #10362: an abandoned turn evicted past the cap while its id was unknown may
    // still be running, and no later event can prove it ended. From then on a
    // `turn/started` never names the open turn; only a turn's own turn/start
    // reply does. It takes more than the cap of abandoned turns in a row.
    this._unnamedAbandonedEvicted = false
    // #10361: stopped turns awaiting an identity temporarily hold new dispatch.
    this._stopIdHolds = new Set()
    // #7769 — per-TURN, and reset in sendMessage(). It used to live for the
    // lifetime of the session, so a turn that carried no
    // `thread/tokenUsage/updated` re-reported the PREVIOUS turn's numbers and
    // session-manager's `_trackUsage` accumulated them a second time.
    this._lastUsage = null
    // #7794 — per-turn occupancy snapshot built from the same notification.
    this._lastOccupancy = null
    // #7773 — codex's `tokenUsage.total` is CUMULATIVE over the thread (proven
    // live: see _turnUsageBreakdown). These two make the per-turn figure a
    // DELTA of it: `_threadTotals` tracks the newest cumulative breakdown seen,
    // `_turnBaselineTotals` freezes it at turn start.
    this._threadTotals = null
    this._turnBaselineTotals = null
    // #7804 — the cumulative totals ALREADY handed to accounting. What holds:
    //
    //   - a turn's baseline is `_reportedTotals`, not what `_threadTotals`
    //     happened to be when the turn began;
    //   - whenever a turn ends, by any path that reaches `_finishTurn` or
    //     `_failTurn` while it is open, it reports `_threadTotals` minus that
    //     baseline once and moves `_reportedTotals` up to `_threadTotals`;
    //   - a token update that arrives after a turn ended is not reported then:
    //     the next turn starts with it (`_carriedUsage`), so it is counted with
    //     that turn.
    //
    // So, for a thread whose totals were known from the start, the sum of
    // everything reported equals the cumulative totals of the turns that have
    // ended. Not covered: tokens that arrived after the last turn ended and
    // before the next one starts, a session destroyed mid-turn (nothing is
    // listening), and a restored thread saved with no totals
    // (`_nativeUsageBaselineUnknown`, never cleared): its first turn is measured
    // from the update's `last` figure, as before this change, and only later
    // turns are deltas.
    this._reportedTotals = null
    // #8752 — a sub-agent's thread is relayed on this connection and each of its
    // `thread/tokenUsage/updated` carries ITS OWN cumulative `total`. What holds:
    //
    //   - `_childBaselines` (threadId -> cumulative totals already counted, bounded)
    //     is the baseline each child's delta is measured from, never the parent's;
    //   - a child's first-seen baseline is `total - last` (floor 0), so a forked
    //     child that starts with a total inherited from its parent is not counted
    //     twice (the parent already counted it), and one that starts at zero is
    //     counted in full; with no usable `last`, its first `total` is the baseline
    //     and nothing is counted for that notification;
    //   - the delta accumulates in `_childPending` and is handed out ONCE, with
    //     the usage of the next `_takeTurnUsage`, whichever terminal event that
    //     is; tokens that arrive with no parent turn open ride the next hand-out;
    //   - `_threadTotals`, `_reportedTotals`, `_lastOccupancy` and the saved
    //     native-resume state stay the PARENT's alone.
    //
    // Not covered: a session destroyed with child tokens still pending.
    this._childBaselines = new Map()
    this._childPending = null
    this._skillsPrepended = false // #6606 — inject the skills prefix once, on turn 1
    this._turnAbort = null // per-turn AbortController — cancels pending approvals
    this._reconnectWatchdog = null // #6629 — bounded backstop for a wedged reconnect
    this._reconnectDeadline = null // #6856 — one-shot hard cap on total reconnect-suppression time
    // #6856/#6967 — configurable reconnect-suppression deadline (opt / env /
    // default), clamped to the window between the #6629 silence watchdog and the
    // default result timeout. The out-of-range warning goes to the MODULE logger,
    // not the usual `this._log || log`: `this._log` is the thread-scoped logger
    // built in start() (it needs a thread id, which does not exist yet), so at
    // construction that expression is unconditionally `log` and writing it would
    // only imply a session scoping this warn can never have.
    this._reconnectDeadlineMs = resolveReconnectDeadlineMs(opts.reconnectDeadlineMs)
    // #6856 — injectable timer seam (defaults to node globals) so the reconnect
    // deadline is unit-testable without wall-clock waits, mirroring the #6908/#6911
    // byok-mcp-config `setTimer`/`clearTimer` pattern. Only the deadline routes
    // through this; the #6629 silence watchdog keeps using the globals directly.
    this._setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout
    this._clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout
    // #6638: per-session sandbox override (create_session `codexSandbox`) — wins
    // over CHROXY_CODEX_SANDBOX / the default. Applied at thread start.
    this._codexSandbox = opts.codexSandbox || null
    // #6929 review — the sandbox actually resolved+applied to `thread/start`
    // (set in start(), see below). null until then; getCodexSandbox() falls
    // back to a live resolve for that (normally unreachable) pre-start window.
    this._resolvedCodexSandbox = null
    // #6638: fileChange item.changes cached by itemId, so a fileChange approval
    // (whose params carry NO diff) can surface WHAT will change. Cleared per turn.
    this._pendingFileChanges = new Map()
    this._attachDir = null // #6609 — lazily-created temp dir for materialized attachments

    // #6605 Phase 2 — surface codex approvals through the same PermissionManager
    // bridge SdkSession uses. wirePermissionManager re-emits permission_request /
    // permission_resolved / user_question on THIS session and back-links
    // _pendingPermissions/_lastPermissionData for ws-permissions.js.
    // #6794 — pass cwd so the protected-path floor can resolve relative tool
    // targets (.git/.claude/.env…) against this session's working directory.
    // #6771 — pass the durable rule store (persistent per-project allow-always).
    this._permissions = new PermissionManager({ log, cwd: this.cwd, ruleStore: this._permissionRuleStore })
    wirePermissionManager(this, this._permissions, {
      onRequest: () => this._pauseResultTimeoutForPermission(),
      onResolved: () => this._resumeResultTimeoutForPermission(),
    })
  }

  /**
   * #6901: the ACTIVE/resolved sandbox mode this thread runs under — the exact
   * value passed to `thread/start` (see start()), which STORES the resolved
   * value on `this._resolvedCodexSandbox` at that moment. #6929 review: this
   * returns the stored value instead of re-resolving `CHROXY_CODEX_SANDBOX` on
   * every call, so a later env change can't make the display drift from what
   * this already-running thread actually got (Codex applies the sandbox once
   * at thread start; it cannot change mid-thread). Falls back to a live
   * resolve only in the window before start() has run (session constructed but
   * not yet started). Surfaced by `SessionManager.listSessions()` as
   * `SessionInfo.codexSandbox` so a client can DISPLAY the current sandbox for
   * a running codex session. Display-only: changing it needs a new session.
   * @returns {string} one of CODEX_SANDBOX_MODES
   */
  getCodexSandbox() {
    return this._resolvedCodexSandbox || resolveCodexSandbox(this._codexSandbox)
  }

  _buildChildEnv() {
    return this._connectionChildEnv ? { ...this._connectionChildEnv } : buildSpawnEnv('codex')
  }

  _buildClientArgs() {
    if (!this._connectionAuthRoute) return ['app-server']
    if (!['native', 'api'].includes(this._connectionAuthRoute)) {
      const err = new Error('Unsupported Codex connection authentication route. Select native or API authentication.')
      err.code = 'CODEX_AUTH_ROUTE_UNSUPPORTED'
      throw err
    }
    // #7852: openai_base_url overrides Codex's auth-dependent inference URL.
    // Pin the ChatGPT backend for native login and the API backend for API keys;
    // using the API URL for both sends subscription tokens to the wrong service.
    // Keep explicit overrides so user config cannot redirect either connection.
    const inferenceBaseUrl = this._connectionAuthRoute === 'native'
      ? CODEX_FIRST_PARTY_NATIVE_BASE_URL
      : CODEX_FIRST_PARTY_API_BASE_URL
    return [
      'app-server',
      '-c', 'model_provider="openai"',
      '-c', `openai_base_url="${inferenceBaseUrl}"`,
      '-c', `chatgpt_base_url="${CODEX_FIRST_PARTY_CHATGPT_BASE_URL}"`,
    ]
  }

  async _verifyConnectionAuthRoute() {
    if (!this._connectionAuthRoute) return
    const configResult = await this._client.request('config/read', { cwd: this.cwd, includeLayers: false })
    if (configResult?.config?.model_provider !== 'openai') {
      const err = new Error('Codex could not verify the built-in OpenAI provider for this explicit connection.')
      err.code = 'CODEX_PROVIDER_ROUTE_UNAVAILABLE'
      throw err
    }
    const result = await this._client.request('account/read', { refreshToken: false })
    const actual = result?.account?.type === 'chatgpt'
      ? 'native'
      : result?.account?.type === 'apiKey'
        ? 'api'
        : 'none'
    if (actual !== this._connectionAuthRoute) {
      const err = new Error(
        this._connectionAuthRoute === 'native'
          ? 'Codex native login is unavailable for this connection. Run `codex login`; API credentials are not used as a fallback.'
          : 'Codex API authentication is unavailable for this connection. Configure OPENAI_API_KEY; native login is not used as a fallback.'
      )
      err.code = this._connectionAuthRoute === 'native'
        ? 'NATIVE_LOGIN_REQUIRED'
        : 'API_AUTH_ROUTE_UNAVAILABLE'
      throw err
    }
    return actual
  }

  _verifyStartedConnectionRoute(started, actualAuthRoute) {
    if (!this._connectionAuthRoute) return
    if (started?.modelProvider !== 'openai') {
      const err = new Error('Codex started this thread with a model provider outside the explicit OpenAI connection route.')
      err.code = 'CODEX_PROVIDER_ROUTE_MISMATCH'
      throw err
    }
    if (!this.agentConnection) return
    this.agentConnection.authentication = {
      ...this.agentConnection.authentication,
      observed: actualAuthRoute === 'native' ? 'native' : 'api-key',
    }
    this.agentConnection.entitlement = actualAuthRoute === 'api'
      ? { route: 'api', status: 'available' }
      : { route: 'subscription', status: 'unknown' }
    this.agentConnection.readiness = {
      state: 'ready',
      reasonCode: null,
      message: 'The selected authentication and first-party provider route was verified by Codex.',
      recoveryAction: null,
    }
    this.agentConnection.provenance = {
      ...this.agentConnection.provenance,
      observedAt: new Date().toISOString(),
    }
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  async start() {
    // #9781 only holds input for a fresh thread. Restores and takeovers resume
    // existing context and must refuse early input rather than replay it.
    this._starting = !this._nativeRestore && !this._takeoverThreadId
    try { return await this._startAppServer() }
    catch (err) {
      this._starting = false
      this._processReady = false
      this._nativeResumeCapability = false
      this._nativeLocator = null // retain original recipe if restore was rejected
      if (!this._destroying && this.clearOutgoingQueue({ reason: 'cancelled' }) > 0) {
        this.emit('error', {
          message: `Message not sent: the Codex app-server failed to start (${err?.message || err})`,
          recoverable: false,
        })
      }
      try { this._client?.kill() } catch { /* already stopped */ }
      if (this._nativeRestore && !String(err?.code || '').startsWith('CODEX_NATIVE_')) {
        const failed = nativeRestoreError('REJECTED', 'the original native thread could not be resumed; retry it or explicitly create a new session')
        failed.cause = err
        throw failed
      }
      throw err
    }
  }

  async _startAppServer() {
    if (this._nativeRestore) {
      validateLocator(this._nativeResumeSaved, this.permissionMode, undefined, { allowSaferPermissionMode: this._nativePermissionFallback })
    }
    // #6929 review — resolve AND STORE here, the actual `thread/start` apply
    // site, so getCodexSandbox() can report what this thread really got instead
    // of re-resolving the env (and potentially drifting from it) on every call.
    this._resolvedCodexSandbox = resolveCodexSandbox(this._codexSandbox)
    const sandbox = this._resolvedCodexSandbox
    // Capture the EXACT binary the client will spawn so the spawn-time backstop
    // (#6708) verifies that path — in start()'s catch AND later in
    // _onClientExit — rather than a fresh re-resolve.
    //
    // #8038: routed through the shared binary gate instead of the bare static
    // read. app-server spawns exactly once per session (at `start()`), but that
    // one spawn was STILL an unverified fresh resolve — `this._spawnPreflight`
    // (wired by SessionManager whenever create-time preflight ran) was already
    // sitting on this instance unused. A refusal here throws BEFORE
    // `_createClient`, so no child process is spawned; SessionManager's
    // `_handleAsyncStartFailure` handles the rejection the same way it handles
    // any other start() failure (fresh → session_create_failed with the gate's
    // code; restore → parked).
    const attemptedBinary = this._gatedSpawnBinary('codex')
    this._spawnedBinary = attemptedBinary
    this._client = this._createClient({
      bin: attemptedBinary,
      args: this._buildClientArgs(),
      cwd: this.cwd,
      env: this._buildChildEnv(),
      logger: log,
    })
    this._client.on('notification', (n) => this._onNotification(n))
    this._client.on('serverRequest', (r) => this._onServerRequest(r))
    this._client.on('exit', (e) => this._onClientExit(e))

    let init
    try {
      // #7724 — the handshake result is the ONLY in-band version signal, and it
      // reports the binary serving THIS session (not whatever is on PATH). It
      // gates FEATURES only: nothing below refuses to start, and an unparseable
      // userAgent leaves every gate UNKNOWN so callers probe rather than assume.
      init = await this._client.initialize({ name: 'chroxy', version: '1' })
    } catch (err) {
      // #6708 — the app-server child is spawned inside initialize(); a missing/
      // quarantined codex binary surfaces here as an initialize rejection (the
      // child errors and _onError rejects the pending request). Re-verify so the
      // session_create_failed names the quarantine + fix rather than an opaque
      // "codex app-server exited". Only relabels when the binary is actually
      // unhealthy; otherwise the original protocol error rethrows unchanged.
      const labeled = this._binaryFailureLabeler({
        attemptedPath: err?.path || this._spawnedBinary,
        binary: 'codex',
        prefix: 'Failed to start codex app-server',
      })
      if (labeled) throw new Error(labeled)
      throw err
    }
    if (this._destroying) return
    this._captureHandshake(init)
    this._noteNewerBundledClient()
    const actualAuthRoute = await this._verifyConnectionAuthRoute()
    if (this._destroying) return
    this._observedAuthRoute = actualAuthRoute || null
    // A takeover sends no fallback model (it would switch the thread's model).
    if (!this._nativeRestore && !this._takeoverThreadId) this._avoidRejectedDefaultModel()
    if (this._nativeRestore) this._verifyNativeOwnership(init)
    const started = await this._openThreadWithQuestionTool(
      this._nativeRestore || this._takeoverThreadId ? 'thread/resume' : 'thread/start',
      this._nativeRestore ? this._buildResumeParams()
        : this._takeoverThreadId ? this._buildTakeoverParams(sandbox)
          : this._buildThreadParams(sandbox),
    )
    if (this._destroying) return
    if (this._nativeRestore) this._verifyNativeResume(started, init)
    if (this._takeoverThreadId) this._verifyTakeover(started, sandbox)
    if (typeof started?.thread?.id !== 'string' || !started.thread.id) throw nativeRestoreError('THREAD_INVALID', 'native thread identity was missing')
    this._verifyStartedConnectionRoute(started, actualAuthRoute)
    this._threadId = started?.thread?.id || null
    // #7729 — the `thread/start` RESPONSE echoes the model codex actually
    // resolved (from ~/.codex/config.toml when chroxy sent none). Capture it
    // BEFORE `ready` so the emitted payload — and every later session_info
    // render — names a real model instead of the null this session is
    // constructed with by design.
    this._captureBootedModel(started)
    // #7730 — and the effort it resolved, from the same response. Also BEFORE
    // `ready`, so the very first `thinking_level_changed` replay names the
    // operator's real `~/.codex/config.toml` setting rather than nothing.
    this._captureBootedReasoningEffort(started)
    if (!this._nativeRestore) this._captureNativeStart(started, init)
    if (this._nativeLocator) {
      this.resumeSessionId = this._threadId
      if (this._nativeRestore && !this._nativeResumePersist) throw nativeRestoreError('PERSIST_UNAVAILABLE', 'durable native state writer is unavailable')
      if (this._nativeResumePersist) {
        const { persisted, current } = await this._persistNativeSettings()
        if (this._destroying) return
        if (!persisted) throw nativeRestoreError('PERSIST_FAILED', 'native identity could not be saved before readiness')
        if (current) this._setNativeSettingsUnverified(false)
      }
      if (this._nativeRestore) this._nativeResumeCapability = true
    }
    this._log = loggerForSession('codex-app-server', this._threadId || 'no-thread')
    this._processReady = true
    this._starting = false
    ;(this._log || log).info(`codex app-server ready (thread=${this._threadId} sandbox=${this.getCodexSandbox()})`)
    // #7726 — ask THIS binary for its own model roster, on the client that is
    // already up. Fire-and-forget on purpose: a wedged or old binary must not
    // delay `ready`, and every failure path inside leaves the previous catalog
    // untouched. Deliberately AFTER thread/start, so a catalog probe can never
    // be what breaks session creation.
    this._refreshModelCatalog()
    // Same fire-and-forget rule: the question-tool check only logs.
    if (this._questionToolState === 'requested') this._checkQuestionTool()
    // #7729 — report the model this thread is REALLY running. `this.model` is
    // the operator's explicit override and is null whenever codex was left to
    // pick; `bootedModel` is what it picked. Same precedence as
    // session-manager's session_info render, so the two cannot disagree.
    // #9781: a new session is registered before asynchronous start settles. Hold
    // early input in BaseSession's queue. Reserve its deferred dispatch before
    // ready listeners can send newer input; the dispatch runs after ready. The
    // session manager's existing provider-start deadline bounds the wait.
    this._maybeDequeue()
    this.emit('ready', { model: this._effectiveModelId() })
  }

  _buildResumeParams() { return resumeParams(this._nativeResumeSaved) }

  /**
   * Open the thread with Codex's question tool turned on (QUESTION_TOOL_FEATURE).
   * The feature is experimental, so it must never cost a session: when Codex
   * refuses the override, the same request goes again without it and the
   * thread starts with questions in plain chat. A failure of that second
   * request is the real start failure and is thrown as it is.
   *
   * Sets `_questionToolState` to 'requested' or 'refused'.
   */
  async _openThreadWithQuestionTool(method, params) {
    try {
      const started = await this._client.request(method, withQuestionTool(params))
      this._questionToolState = 'requested'
      return started
    } catch (err) {
      if (!isConfigRejection(err)) throw err
      const started = await this._client.request(method, params)
      this._questionToolState = 'refused'
      ;(this._log || log).warn(`codex ${this.codexVersion || '(unknown version)'} refused the ${QUESTION_TOOL_FEATURE} feature (${String(err.message).split('\n')[0].slice(0, 200)}); the thread started without it, so Codex questions arrive as plain chat`)
      return started
    }
  }

  /**
   * After start: ask Codex whether the question tool is really on for this
   * thread. A Codex that does not know the feature ignores the override
   * without an error, and this check is the only way to see it. Logs exactly
   * one line, never throws, and never delays or fails the session.
   *
   * Sets `_questionToolState` to 'on', 'off' or 'unconfirmed'.
   *
   * @returns {Promise<void>}
   */
  _checkQuestionTool() {
    const threadId = this._threadId
    const client = this._client
    if (!client) return Promise.resolve()
    const say = (level, line) => { ;(this._log || log)[level](line) }
    const version = this.codexVersion || '(unknown version)'
    return (async () => {
      let cursor = null
      for (let page = 0; page < 10; page++) {
        const res = await client.request('experimentalFeature/list', { threadId, limit: 200, ...(cursor ? { cursor } : {}) })
        const entry = Array.isArray(res?.data) ? res.data.find((f) => f?.name === QUESTION_TOOL_FEATURE) : undefined
        if (entry) return entry.enabled === true
        cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null
        if (!cursor) return false
      }
      return false
    })().then((on) => {
      if (this._destroying) return
      this._questionToolState = on ? 'on' : 'off'
      if (on) say('info', `codex question tool on (${QUESTION_TOOL_FEATURE}, thread=${threadId})`)
      else say('warn', `codex ${version} does not offer the ${QUESTION_TOOL_FEATURE} feature; Codex questions arrive as plain chat`)
    }, (err) => {
      if (this._destroying) return
      this._questionToolState = 'unconfirmed'
      say('warn', `codex ${version} could not confirm the ${QUESTION_TOOL_FEATURE} feature (${String(err?.message || err).split('\n')[0].slice(0, 200)}); if it is off, Codex questions arrive as plain chat`)
    })
  }

  /**
   * #9527: resume an outside thread under THIS session's authority: Chroxy's
   * approval policy, approvals routed to the user (so they reach Chroxy's
   * permission pipeline and the phone), Chroxy's sandbox and cwd. Nothing the
   * other app recorded for the thread (an auto-review reviewer, a broader
   * sandbox) carries over. Only an explicitly chosen model is sent; a fallback
   * would silently switch the thread's model.
   */
  _buildTakeoverParams(sandbox) {
    const config = {
      ...(this._reasoningEffortOverride ? { model_reasoning_effort: this._reasoningEffortOverride } : {}),
      // The outside thread may carry extra writable roots or network access;
      // a takeover gets none of them.
      ...(sandbox === 'workspace-write' ? { sandbox_workspace_write: { writable_roots: [], network_access: false } } : {}),
    }
    return {
      threadId: this._takeoverThreadId,
      excludeTurns: true,
      approvalPolicy: this._approvalPolicy(),
      approvalsReviewer: 'user',
      cwd: this.cwd,
      sandbox,
      ...(this.model ? { model: this.model } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    }
  }

  /**
   * #9527: the resumed thread must be the one asked for, in this session's cwd,
   * under the approval policy asked for, with a sandbox no broader than the one
   * asked for. Any doubt fails the start; there is no fallback thread.
   */
  _verifyTakeover(started, sandbox) {
    const fail = (why) => { throw new Error(`Codex takeover refused: ${why}`) }
    let echo
    try { echo = validateEcho(started) } catch { fail('the resumed thread did not confirm its identity, settings and approval policy') }
    if (echo.thread.id !== this._takeoverThreadId) fail('Codex resumed a different thread')
    if (echo.approvalPolicy !== this._approvalPolicy() || echo.approvalsReviewer !== 'user') fail('approvals would not be routed to Chroxy')
    let sameCwd = false
    try { sameCwd = realpathSync(echo.cwd) === realpathSync(this.cwd) } catch { /* unresolvable → not the same */ }
    if (!sameCwd) fail('the thread did not move to this session\'s working directory')
    const expected = {
      'read-only': { type: 'readOnly', networkAccess: false },
      'workspace-write': { type: 'workspaceWrite', networkAccess: false, writableRoots: [], excludeSlashTmp: false, excludeTmpdirEnvVar: false },
      'danger-full-access': { type: 'dangerFullAccess' },
    }[sandbox]
    if (!expected || sandboxMode(echo.sandbox) !== sandbox || !policyNoBroader(echo.sandbox, expected, this.cwd)) {
      fail('the thread\'s sandbox is broader than this session\'s')
    }
  }

  _nativeOwnership(init) {
    return bindNativeOwnership({ cwd: this.cwd, codexHome: init?.codexHome, machineId: this._nativeHostResolver(), ownerId: this._nativeOwnerResolver() })
  }

  _verifyNativeOwnership(init) {
    const saved = this._nativeResumeSaved
    assertNativeVersionPair(saved.binaryVersion, this.codexVersion)
    const current = this._nativeOwnership(init)
    for (const key of ['hostBinding', 'storeBinding', 'codexHome', 'cwdBinding', 'cwd']) {
      if (current[key] !== saved[key]) throw nativeRestoreError('OWNERSHIP_MISMATCH', 'the native store, machine owner or working directory has moved')
    }
    const writes = writeBindings(saved.sandboxPolicy, current.cwd, this._buildChildEnv())
    if (JSON.stringify(writes) !== JSON.stringify(saved.writeBindings)) throw nativeRestoreError('WRITE_OWNERSHIP_MISMATCH', 'saved writable roots or temporary directory ownership has changed')
  }

  _verifyNativeResume(started, init) {
    this._verifyNativeOwnership(init)
    const echo = validateEcho(started), saved = this._nativeResumeSaved
    if (echo.thread.id !== saved.threadId) throw nativeRestoreError('THREAD_MISMATCH', 'native runtime returned a different thread identity')
    const echoedOwnership = bindNativeOwnership({ cwd: echo.cwd, codexHome: init.codexHome, machineId: this._nativeHostResolver(), ownerId: this._nativeOwnerResolver() })
    if (echoedOwnership.cwdBinding !== saved.cwdBinding) throw nativeRestoreError('CWD_MISMATCH', 'native runtime returned a different working directory')
    if (!policyNoBroader(echo.sandbox, saved.sandboxPolicy, saved.cwd)) throw nativeRestoreError('POLICY_BROADER', 'native sandbox rights are broader or unknown')
    if (echo.model !== saved.model.observed || echo.modelProvider !== saved.model.provider || echo.reasoningEffort !== saved.effort.observed) throw nativeRestoreError('SETTINGS_MISMATCH', 'native model or reasoning effort changed while restoring')
    this.model = saved.model.requested
    this._reasoningEffortOverride = saved.effort.requested
    this._skillsPrepended = saved.skillsPrepended
    this._threadTotals = saved.threadTotals ? { ...saved.threadTotals } : null
    // #7804 — what a resumed thread already carried was accounted before.
    this._reportedTotals = this._threadTotals ? { ...this._threadTotals } : null
    this._nativeUsageBaselineUnknown = saved.threadTotals === null
    this._resolvedCodexSandbox = sandboxMode(echo.sandbox)
    this._nativeLocator = {
      ...structuredClone(saved), sandboxMode: sandboxMode(echo.sandbox), sandboxPolicy: structuredClone(echo.sandbox),
      writeBindings: writeBindings(echo.sandbox, saved.cwd, this._buildChildEnv()), binaryVersion: this.codexVersion,
    }
  }

  _captureNativeStart(started, init) {
    try {
      if (!isNativeResumeVersionVerified(this.codexVersion)) throw nativeRestoreError('VERSION_UNVERIFIED', 'native restart continuity is not verified for this binary version')
      const echo = validateEcho(started), ownership = this._nativeOwnership(init)
      const actualCwd = bindNativeOwnership({ cwd: echo.cwd, codexHome: init.codexHome, machineId: this._nativeHostResolver(), ownerId: this._nativeOwnerResolver() })
      if (actualCwd.cwdBinding !== ownership.cwdBinding || sandboxMode(echo.sandbox) !== this._resolvedCodexSandbox) throw nativeRestoreError('POLICY_MISMATCH', 'native cwd or sandbox differs from the requested boundary')
      this._nativeLocator = {
        schemaVersion: 1, provider: 'codex', driver: NATIVE_RESUME_DRIVER, binaryVersion: this.codexVersion,
        threadId: echo.thread.id, ...ownership,
        sandboxMode: sandboxMode(echo.sandbox), sandboxPolicy: structuredClone(echo.sandbox),
        writeBindings: writeBindings(echo.sandbox, ownership.cwd, this._buildChildEnv()),
        approvalPolicy: echo.approvalPolicy, approvalsReviewer: echo.approvalsReviewer, permissionMode: this.permissionMode,
        model: { requested: this.model || null, observed: echo.model, provider: echo.modelProvider },
        effort: { requested: this._reasoningEffortOverride, observed: echo.reasoningEffort },
        skillsPrepended: false, threadTotals: null, settingsVerified: true,
      }
      // The locator is kept so the daemon can restore with a supported mode.
      this._noteUnsupportedMode()
    } catch (err) {
      this._nativeResumeCapability = 'unknown'
      ;(this._log || log).warn(`Codex native restart continuity unavailable (${err.code || 'CODEX_NATIVE_UNVERIFIED'}): ${err.message}`)
      this._noteNotRestorable(err)
    }
  }

  // #8744 — say so in the chat, once per session, at the start: a session that cannot be
  // restored after a daemon restart is otherwise only found out about afterwards. A plain
  // system message, so it is kept in history like the other system notes and replays from
  // there instead of being emitted again.
  _noteNotRestorable(err) {
    let reason
    if (err?.code === 'CODEX_NATIVE_VERSION_UNVERIFIED') {
      reason = `this server has only checked restoring saved sessions on Codex ${NATIVE_RESUME_VERIFIED_VERSIONS.join(' and ')}, and Codex ${this.codexVersion || '(unknown version)'} is running`
    } else if (err?.code === 'CODEX_NATIVE_OWNERSHIP_UNKNOWN' && err.subject === 'identity') {
      reason = "this server could not verify this computer's identity or the account it runs under, which restoring needs, and it can verify that only on macOS and Linux"
    } else if (err?.code === 'CODEX_NATIVE_OWNERSHIP_UNKNOWN' || err?.code === 'CODEX_NATIVE_DIRECTORY_UNAVAILABLE') {
      reason = "this server could not verify a directory this session uses (its working directory, Codex's data directory, or a directory it may write to)"
    } else {
      reason = 'this server could not verify what it needs to restore this session later'
    }
    this._emitRestoreNote(`This session cannot be restored if the Chroxy server restarts: ${reason}. Its history stays readable afterwards, and you can start a new session to continue.`)
  }

  // Native restore keeps approval requests on the verified policy. The manager
  // routes a saved Auto session through that path in Approve mode.
  _noteUnsupportedMode() {
    if (NATIVE_RESUME_PERMISSION_MODES.includes(this.permissionMode)) return
    const label = { approve: 'Approve', acceptEdits: 'Accept Edits', auto: 'Auto', plan: 'Plan' }[this.permissionMode] || this.permissionMode
    this._emitRestoreNote(`If Chroxy can restore this ${label} session after a server restart, it will reopen it in Approve mode.`)
  }

  _emitRestoreNote(content) {
    if (this._notRestorableNoted) return
    this._notRestorableNoted = true
    try {
      this.emit('message', { type: 'system', content, timestamp: Date.now() })
    } catch (e) {
      ;(this._log || log).warn(`could not record the not-restorable note: ${e?.message || e}`)
    }
  }

  // A successful turn admits explicit choices, but it is not a settings echo.
  // Observe native metadata; an unavailable echo leaves restart visibly blocked.
  async _observeNativeSettings() {
    if (!this._nativeLocator || !this._nativeSettingsUnverified || this._isBusy) return
    try {
      const observedCounter = this._messageCounter
      const response = await this._client.request('thread/read', { threadId: this._threadId, includeTurns: false })
      if (this._destroying || observedCounter !== this._messageCounter || this._isBusy) return
      const thread = response?.thread
      if (thread?.id !== this._threadId || !this._readModelId(thread.model) || !Object.hasOwn(thread, 'reasoningEffort')) return
      if (!(thread.reasoningEffort === null || this._readModelId(thread.reasoningEffort))) return
      this.bootedModel = thread.model
      this._bootedReasoningEffort = thread.reasoningEffort
      const { persisted, current } = await this._persistNativeSettings()
      if (persisted && current) this._setNativeSettingsUnverified(false)
    } catch { /* retain unverified state rather than invent a settings echo */ }
  }

  _nativeSettingsFingerprint() {
    return JSON.stringify([this._threadId, this.model, this.bootedModel, this._reasoningEffortOverride,
      this._bootedReasoningEffort, this.permissionMode, this._messageCounter, this._nativeSettingsGeneration])
  }

  async _persistNativeSettings() {
    // Keep the verified projection available to a coalesced snapshot rebuild,
    // while the live capability stays unverified until acknowledgement.
    this._nativeSettingsUnverified = true
    const pending = { fingerprint: this._nativeSettingsFingerprint() }
    this._nativeResumePersistState = pending
    try {
      const persisted = await this._nativeResumePersist?.() === true
      const current = !this._destroying && !this._isBusy && this._nativeResumePersistState === pending
        && pending.fingerprint === this._nativeSettingsFingerprint()
      return { persisted, current }
    } finally {
      if (this._nativeResumePersistState === pending) this._nativeResumePersistState = null
    }
  }

  // #10245 — a turn ended without completing: codex refused it (no id) or ended
  // it itself. Read the settings again, unless a turn the daemon gave up on may
  // still be running: it could change them after the read.
  _observeAfterNativeEnd(turnId = null) {
    if (this._abandonedNativeTurn) {
      if (!turnId || this._abandonedNativeTurn.turnId !== turnId) return
      this._forgetAbandonedThrough(turnId)
    }
    this._observeNativeSettings()
  }

  _setNativeSettingsUnverified(unverified) {
    const previousNativeResume = this.providerRuntimeCapabilities.nativeResume
    this._nativeSettingsUnverified = unverified
    if (this.providerRuntimeCapabilities.nativeResume !== previousNativeResume) {
      this.emit('provider_runtime_info_changed')
    }
  }

  /**
   * #7729 — the injectable client seam. Production builds a real
   * `CodexAppServerClient` (which spawns `codex app-server`); a test hands in a
   * stub so `start()` itself — the param builders, the handshake capture, the
   * model echo — is under test instead of being REPRODUCED by a test that
   * cannot go red for start()'s own bugs. Mirrors the `spawnFn` (#7726) and
   * `setTimer` (#6856) injectable-seam pattern already in this file.
   */
  _createClient(config) {
    return this._clientFactory ? this._clientFactory(config) : new CodexAppServerClient(config)
  }

  /**
   * #7729 — the `thread/start` params. Extracted VERBATIM from the inline
   * object start() used to build; the keys, their order and the conditional
   * `model` spread are unchanged. Extraction is what gives the effort param
   * (#7730) and the resume branch (CDX-9) one place to land, and what lets a
   * test assert the shape without re-typing it.
   *
   * @param {string} sandbox  the RESOLVED sandbox mode (see start()).
   */
  _buildThreadParams(sandbox) {
    return {
      approvalPolicy: this._approvalPolicy(), // #6605 P2 — derived from permission mode
      approvalsReviewer: this._approvalsReviewer(), // #9532 — approvals come to Chroxy, never codex's own reviewer
      cwd: this.cwd,
      sandbox,
      ...((this.model || this._defaultFallbackModel) ? { model: this.model || this._defaultFallbackModel } : {}),
      // #7730 — effort is seeded ASYMMETRICALLY, and this half is the one that
      // is easy to get wrong. `thread/start` has NO top-level effort field:
      // the value goes through the generic `config` map as
      // `model_reasoning_effort`, exactly as `~/.codex/config.toml` spells it
      // (verified live on codex-cli 0.154.0 — passing
      // `{config: {model_reasoning_effort: 'xhigh'}}` made the response echo
      // `reasoningEffort: 'xhigh'`). A top-level `effort` key here is silently
      // IGNORED, which is why the omission has to be deliberate rather than
      // symmetrical with `_buildTurnParams` below.
      //
      // Omitted entirely when the operator has chosen nothing, so codex
      // resolves its own default from the config file and the echo tells us
      // what it picked.
      ...(this._reasoningEffortOverride ? { config: { model_reasoning_effort: this._reasoningEffortOverride } } : {}),
    }
  }

  /**
   * #7729 — the `turn/start` params, extracted verbatim from sendMessage()'s
   * inline object (same keys, same order, same conditional spread).
   *
   * #6608 — the CURRENT model rides every turn (turn/start accepts it) so a
   * mid-session set_model actually takes effect, matching the exec path's
   * per-turn model. thread/start seeds the initial model; this tracks changes.
   * Deliberately `this.model`, NOT `_effectiveModelId()`: echoing codex's own
   * resolved model back at it on every turn would pin a thread that codex
   * re-routed (`model/rerouted`) to the model it moved AWAY from.
   *
   * @param {Array<Object>} input  the codex UserInput items (see _buildTurnInput).
   */
  _buildTurnParams(input) {
    return {
      threadId: this._threadId,
      approvalPolicy: this._approvalPolicy(), // #6605 P2 — per-turn, tracks mode changes
      approvalsReviewer: this._approvalsReviewer(), // #9532 — re-pinned every turn
      input,
      ...(this.model ? { model: this.model } : {}),
      // #7730 — the OTHER half of the asymmetry: on `turn/start`, `effort` IS a
      // first-class param ("this turn and subsequent turns"). It rides EVERY
      // turn, not just the one after a `set_thinking_level`, for the same
      // reason `model` does (#6608): a mid-session change must take effect, and
      // a thread that was seeded at start must not silently drift back to the
      // binary's default on some later turn. `turn/settings/update` (change the
      // effort on a RUNNING turn) exists only at codex >= 0.154.0 and is
      // deliberately not used — "the next turn carries the new effort" needs no
      // version gate, and a capability probe here would buy a one-turn latency
      // difference at the price of a gate that can be wrong.
      ...(this._reasoningEffortOverride ? { effort: this._reasoningEffortOverride } : {}),
    }
  }

  /**
   * #7729 — the model id this session should be DESCRIBED by: the operator's
   * explicit override when there is one, else the model codex resolved at
   * `thread/start` (or re-routed to mid-turn), else null. Never a fabricated
   * default — a session whose binary told us nothing still reports null, and
   * the badge stays blank rather than lying.
   */
  _effectiveModelId() {
    return this.model || this.bootedModel || null
  }

  /**
   * #7729 — record the model codex resolved, from the `thread/start` response.
   *
   * BOTH reads are observed live. The UNTRIMMED codex-cli 0.154.0 capture
   * (https://github.com/blamechris/chroxy/issues/7721#issuecomment-5646200933)
   * carries the resolved model at the TOP LEVEL **and** on a nested `thread`
   * object — `thread.model` / `thread.reasoningEffort` mirror the top-level
   * `model` / `reasoningEffort` — and `thread` is in the generated
   * `ThreadStartResponse.required` alongside `model`. An earlier revision of
   * this docblock read the TRIMMED echo quoted in the #7721 body (only
   * `{model, reasoningEffort, modelProvider, sandbox, approvalPolicy}`) and
   * wrongly declared the nested object unobserved: cite the untrimmed capture,
   * never the trimmed excerpt.
   *
   * The ordering below is deliberate and unchanged — the TOP LEVEL wins, and
   * the nested read is the one `??` that still answers for a build carrying
   * only the mirrored copy. That same nested object is also the SOLE source of
   * `this._threadId` (`started?.thread?.id`, in `start()` above), which every
   * `turn/start` and `interrupt` depends on: observed live AND schema-required,
   * so it is neither speculative nor deletable defensive cruft.
   *
   * A response carrying NEITHER is a cannot-read, not a "codex cleared the
   * model": it leaves `bootedModel` at whatever it already was — `null` for a
   * brand-new session, or a value `SessionManager.createSession()` pre-seeded
   * from the persisted restore snapshot before calling `start()` — and never
   * blanks a known id (#7770; mirrors `_onModelRerouted`'s identical rule for
   * the same field — named, deliberately, WITHOUT a line offset: the "twelve
   * lines below" this docblock first carried was copied from #7770's body,
   * which quoted a pre-#7729 layout, and was ~87 lines wrong on arrival. A
   * method name survives a refactor; an offset does not). A session with no
   * prior value stays
   * `null`, never `undefined` — the badge, the usage split and the
   * context-window lookup all distinguish "codex did not say" from a model
   * id, and an `undefined` here would serialize away entirely rather than
   * reading as a cannot-check.
   *
   * The three log branches split on PROVENANCE, not on the resulting
   * truthiness. A carried-over value is not an echo, and saying "thread/start
   * echo" over one points an operator who changed `~/.codex/config.toml` at
   * codex's config resolution instead of at chroxy's restore snapshot — so the
   * cannot-read still warns (naming what it kept, `_onModelRerouted`'s shape)
   * rather than disappearing behind the success line.
   */
  _captureBootedModel(started) {
    const echoed = this._readModelId(started?.model) ?? this._readModelId(started?.thread?.model)
    const carried = echoed ? null : this.bootedModel || null
    this.bootedModel = echoed ?? this.bootedModel ?? null
    if (echoed && this.agentConnection) {
      this.agentConnection.model = { ...this.agentConnection.model, resolved: echoed }
    }
    if (echoed) {
      ;(this._log || log).info(`codex resolved model=${echoed} (native thread echo)`)
    } else if (carried) {
      ;(this._log || log).warn(`codex native thread carried no model echo; keeping ${carried} (restored before start)`)
    } else {
      ;(this._log || log).warn('codex native thread carried no model echo; the session model stays unknown rather than guessed')
    }
    return this.bootedModel
  }

  /**
   * #7729 — a non-empty string model id, or null. Kept as one helper so the
   * echo, the reroute and any later resume branch cannot disagree about what
   * counts as "codex named a model".
   */
  _readModelId(value) {
    return typeof value === 'string' && value.length > 0 ? value : null
  }

  _onModelChanged(model) {
    if (this.agentConnection) {
      this.agentConnection.model = {
        ...this.agentConnection.model,
        requested: model,
        resolved: null,
      }
    }
    ;(this._log || log).info(`codex requested model set to ${model ?? 'default'}; resolved model is unknown until the runtime reports it`)
  }

  /**
   * #7730 — the reasoning effort this session is running at: the operator's
   * explicit choice, else the effort codex reported at `thread/start`, else
   * null.
   *
   * Overriding this getter is not cosmetic. `BaseSession.thinkingLevel` returns
   * `undefined`, and `ws-history.js` skips the `thinking_level_changed` replay
   * on exactly that value — so without this override the control would reset to
   * whatever the client last had in memory on every reconnect and tab switch,
   * which for a codex session means a level the session never entered.
   *
   * Null (never `undefined`) when codex named none and nobody chose one:
   * "unknown" has to stay readable as itself rather than collapsing into the
   * "this provider has no thinking level" case the base class expresses.
   */
  get thinkingLevel() {
    return this._reasoningEffortOverride || this._bootedReasoningEffort || null
  }

  /**
   * #7730 — record the operator's chosen reasoning effort.
   *
   * Deliberately does NOT validate the level against a roster. The
   * authoritative membership check is `handlers/settings-handlers.js`, which is
   * the only layer that can see the ACTIVE MODEL's catalog row (`reasoningLevels`
   * from `model/list`); duplicating it here would be a second roster to drift,
   * and a per-model question answered in a place that does not know the model
   * can only be answered with a repo-wide literal — which is the whole defect
   * #7730 removes.
   *
   * The effort is not pushed to codex here: it rides the NEXT `turn/start`
   * (see `_buildTurnParams`). There is no separate "set the effort" RPC that
   * works on an idle thread, and `turn/settings/update` only applies to a turn
   * already running.
   *
   * #7786 — `null` CLEARS the override: `thinkingLevel` then shows codex's own
   * `thread/start` echo again and `turn/start` carries no `effort`, so codex
   * re-resolves its default from `~/.codex/config.toml`. A client reaches this
   * with `set_thinking_level { level: null }`; the handler passes that null
   * through without a roster check (a clear names no level). An empty string
   * also clears, as defence in depth — the wire schema and the handler both
   * refuse it before it gets here.
   */
  setThinkingLevel(level) {
    const next = typeof level === 'string' && level.length > 0 ? level : null
    if (next !== this._reasoningEffortOverride) this._nativeSettingsGeneration += 1
    this._reasoningEffortOverride = next
    ;(this._log || log).info(`codex reasoning effort set to ${next ?? 'unset'} (rides the next turn/start)`)
    return true
  }

  setModel(model) {
    const changed = super.setModel(model)
    if (changed) this._nativeSettingsGeneration += 1
    return changed
  }

  setPermissionMode(mode) {
    const changed = super.setPermissionMode(mode)
    if (changed) this._nativeSettingsGeneration += 1
    return changed
  }

  /**
   * #7730 — record the effort codex resolved at `thread/start`.
   *
   * Same two reads as `_captureBootedModel`, for the same reason: the untrimmed
   * codex-cli 0.154.0 capture
   * (https://github.com/blamechris/chroxy/issues/7721#issuecomment-5646200933)
   * carries `reasoningEffort` at the TOP LEVEL and mirrored on the nested
   * `thread` object, and `ReasoningEffort` is typed there as a free non-empty
   * STRING — so no value is validated against a list on the way in.
   *
   * This feeds the DISPLAY only (`get thinkingLevel`), never the param
   * builders: it is codex's own answer, and echoing it back at codex on the
   * next turn would pin a value the binary is free to resolve for itself. An
   * absent echo leaves it null — the control then shows nothing rather than
   * claiming the session is at a level nobody established.
   */
  _captureBootedReasoningEffort(started) {
    const nonEmpty = (v) => (typeof v === 'string' && v.length > 0 ? v : null)
    const echoed = nonEmpty(started?.reasoningEffort) ?? nonEmpty(started?.thread?.reasoningEffort)
    this._bootedReasoningEffort = echoed ?? null
    if (this._bootedReasoningEffort) {
      ;(this._log || log).info(`codex resolved reasoning effort=${this._bootedReasoningEffort} (native thread echo)`)
    }
    return this._bootedReasoningEffort
  }

  /**
   * #7729 — codex re-routed this thread to a different model server-side
   * (`model/rerouted` = `{threadId, turnId, fromModel, toModel, reason}`).
   * Track `toModel` so the badge follows the reroute instead of naming a model
   * the thread stopped running. A notification with no usable `toModel` is a
   * cannot-read and leaves the previous value ALONE — it must not blank a
   * model id we already know.
   */
  _onModelRerouted(params) {
    const to = this._readModelId(params?.toModel)
    if (!to) {
      ;(this._log || log).warn(`codex model/rerouted carried no toModel (${JSON.stringify(params ?? null).slice(0, 200)}); keeping ${this.bootedModel ?? 'unknown'}`)
      return false
    }
    const from = this._readModelId(params?.fromModel) || this.bootedModel || 'unknown'
    this.bootedModel = to
    if (this.agentConnection) {
      this.agentConnection.model = { ...this.agentConnection.model, resolved: to }
    }
    ;(this._log || log).info(`codex re-routed this thread ${from} → ${to}${params?.reason ? ` (${params.reason})` : ''}`)
    return true
  }

  /**
   * #7726 — refresh the codex model catalog from this live session's client.
   *
   * Capability-gated the #7724 way: a binary KNOWN not to serve `model/list`
   * (a parsed version below the floor) is not asked, while UNKNOWN — an absent
   * or unparseable userAgent — still probes, because a cannot-check must not
   * read as a no. Any error from the call itself degrades identically
   * (`probeMethod`), whatever JSON-RPC code it carries.
   *
   * #7762 — this live refresh claims the shared `'codex'` discovery slot
   * (model-discovery.js), so `scheduleProviderModelsRefresh`'s later scheduled
   * call sees an unchanged change key / hits the TTL and pushes nothing —
   * this call is the ONLY place a change made here can reach a connected
   * client. On a non-empty resolved roster, emit `models_updated` exactly the
   * `ollama-session.js` / `anthropic-compatible-session.js` shape:
   * session-manager forwards it as a provider-tagged `available_models`
   * broadcast. A `null`/empty resolution (no change, TTL-cached, or a failed
   * probe) emits nothing — pushing an empty roster would blank a picker that
   * already has one.
   *
   * The emit runs AFTER the probe's `.catch()`, with its own try/catch:
   * `EventEmitter.emit` rethrows a synchronous listener throw, and inside the
   * guarded chain that throw would be logged as `codex model catalog refresh
   * failed` and flip the resolved value to `null` — attributing a downstream
   * forwarding bug to the codex probe, which both succeeded and wrote the
   * registry. Ordering the two stages so each reports its own failure is the
   * point; do not collapse them back into one `.then().catch()`.
   *
   * @returns {Promise<Array<Object>|null>} always resolves; never throws.
   */
  _refreshModelCatalog() {
    if (!this._client) return Promise.resolve(null)
    if (this.codexCapabilities?.supportsModelList === false) {
      ;(this._log || log).debug('codex model catalog skipped: this binary is below the model/list floor')
      return Promise.resolve(null)
    }
    return Promise.resolve()
      .then(() => CodexAppServerSession.refreshModels({ client: this._client }))
      .catch((err) => {
        ;(this._log || log).debug(`codex model catalog refresh failed: ${err?.message || err}`)
        return null
      })
      .then((models) => {
        if (Array.isArray(models) && models.length > 0) {
          try {
            this.emit('models_updated', { models })
          } catch (err) {
            ;(this._log || log).debug(`codex models_updated listener threw: ${err?.message || err}`)
          }
        }
        return models
      })
  }

  /**
   * #7724 — record what the `initialize` handshake said about the binary serving
   * this session. Feature-gating ONLY: this never throws and never refuses a
   * session, so a binary below the protocol floor (or one whose userAgent we
   * cannot parse) still starts a thread and still sends turns.
   */
  _captureHandshake(init) {
    const { version, raw } = parseCodexUserAgent(init?.userAgent)
    this.codexUserAgent = raw
    this.codexVersion = version
    this.codexCapabilities = capabilitiesForVersion(version)
    if (version) {
      ;(this._log || log).info(`codex app-server handshake (version=${version} userAgent=${String(raw).slice(0, 200)})`)
    } else {
      // Not a warning about the binary — a note that the CHEAP gate is
      // unavailable and load-bearing features must be probed at runtime.
      ;(this._log || log).warn(`codex app-server handshake carried no parseable version (userAgent=${raw === null ? 'absent' : String(raw).slice(0, 200)}); capabilities fall through to runtime probes`)
    }
  }

  /** #8609 — the launched client's identity for the model-rejection ledger. */
  _clientKey() {
    return codexClientKey(this._spawnedBinary, this.codexVersion, this._observedAuthRoute || this._connectionAuthRoute)
  }

  /**
   * #8609 — after the handshake, note (warn once, expose in runtime info) a
   * client bundled in a desktop app that is newer than the one we launched.
   * Advisory only: never switches binaries and never throws.
   */
  _noteNewerBundledClient() {
    try {
      const have = parseSemver(this.codexVersion)
      const bundled = this._findBundledClient()
      if (!have || !bundled || bundled.path === this._spawnedBinary) return
      const want = parseSemver(bundled.version)
      if (!want || compareSemver(want, have) <= 0) return
      this._newerBinary = { path: bundled.path, version: bundled.version }
      ;(this._log || log).warn(`a newer codex client is installed: ${bundled.version} (${bundled.path}); this session launched ${this.codexVersion} (${this._spawnedBinary}) — set CHROXY_CODEX_BIN to use it`)
    } catch (err) {
      ;(this._log || log).debug(`bundled codex client probe failed: ${err?.message || err}`)
    }
  }

  /** #8609 — the first codex-roster model this client has not had rejected. */
  _suggestFallbackModel(rejected) {
    let roster = []
    try { roster = CodexAppServerSession.getFallbackModels().map((m) => m.id) } catch { /* no roster */ }
    return suggestFallbackModel(roster, this._clientKey(), rejected ? [rejected] : [])
  }

  /**
   * #8609 — an earlier session on THIS client (same path and version) had its
   * default model rejected by the backend. With no explicit model, start the
   * thread on the fallback instead of walking into the same refusal.
   */
  _avoidRejectedDefaultModel() {
    if (this.model) return
    const rejected = rejectedDefaultFor(this._clientKey())
    if (!rejected) return
    const fallback = this._suggestFallbackModel(rejected)
    if (!fallback) return
    this._defaultFallbackModel = fallback
    ;(this._log || log).info(`codex model '${rejected}' was rejected for this client earlier; starting on '${fallback}' instead`)
  }

  /**
   * #8609 — the backend refused the model: say so legibly (model, client,
   * alternative, newer client) and remember it for this client.
   */
  _modelUnsupportedPayload(rejection) {
    const ran = this._effectiveModelId()
    // Blame the client (and remember it) ONLY when the rejection text quoted a
    // model id AND that is the model this turn ran. An unquoted match ("the
    // requested model is not supported for this endpoint") says nothing about
    // the client's default, and recording it would blacklist a working model.
    const evidence = rejection.model !== null && rejection.model === ran
    const model = rejection.model || ran
    if (evidence) recordModelRejection(this._clientKey(), model, { wasDefault: !this.model })
    const version = this.codexVersion || 'unknown version'
    const path = this._spawnedBinary || 'codex'
    const parts = [evidence || rejection.model
      ? `Codex rejected model '${model}': it is not supported by the codex client this session launched (${version}, ${path}).`
      : `Codex reported that a model is not supported (session model: ${ran ? `'${ran}'` : 'unknown'}; codex client ${version}, ${path}).`]
    const fallback = this._suggestFallbackModel(model)
    if (fallback) parts.push(`Try '${fallback}'.`)
    if (this._newerBinary) {
      parts.push(`A newer codex client is installed: ${this._newerBinary.version} (${this._newerBinary.path}) — set CHROXY_CODEX_BIN to use it.`)
    }
    return { message: parts.join(' '), code: MODEL_UNSUPPORTED_CODE }
  }

  /**
   * #8301: `sendMessage` on a session whose app-server is not up emits a
   * user-visible "not started" error. A daemon wake must not cause one.
   * @returns {string|null}
   */
  daemonTurnRefusal() {
    return (!this._processReady || !this._client) ? 'not-started' : null
  }

  /**
   * #8281: `_activeTurn` is set when the turn is dispatched, before codex has
   * answered with a turn id (`turnId` is null until `turn/start` returns). That
   * window is still a turn in flight for a handoff.
   * @returns {boolean}
   */
  _hasTurnInFlight() {
    return !!this._activeTurn || super._hasTurnInFlight()
  }

  async sendMessage(prompt, attachments, sendOptions = {}) {
    // #10098: consumed first, so a send nested in this one is judged as ordinary input.
    const own = this._takeDequeueDispatch()
    // A native turn can become busy before thread/resume answers. Only fresh
    // starts hold early input; restores and takeovers still refuse it here.
    if ((!this._processReady || !this._client) && !(this._starting && !this._destroying)) {
      this.emit('error', { message: 'Codex app-server session is not started' })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'not_runnable', message: 'The provider session is not started.',
      })
      return
    }
    // A native notification can open a turn after the drain shifts an item but
    // before its deferred send. Return that older item to the front, not the tail.
    if (own && (this._isBusy || this._stopIdHolds?.size)) {
      this._requeueDequeuedFirst({ prompt, attachments, sendOptions })
      reportInputAdmission(sendOptions, { status: 'queued', delivery: 'queued' })
      return
    }
    if (this._isBusy || this._stopIdHolds?.size || this._mustWaitForDequeue(own) || (this._starting && !this._destroying)) {
      const queued = this.enqueueOutgoingMessage({ prompt, attachments, sendOptions })
      reportInputAdmission(sendOptions, queued
        ? { status: 'queued', delivery: 'queued' }
        : {
            status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
            reason: 'queue_full', message: 'The provider input queue is full; retry after queued work advances.',
          })
      return
    }
    const messageId = this._openTurn()
    if (typeof sendOptions.clientMessageId === 'string') this._activeTurn.clientMessageId = sendOptions.clientMessageId
    if (Number.isSafeInteger(sendOptions.attempt) && sendOptions.attempt > 0) this._activeTurn.attempt = sendOptions.attempt

    // #6606 review — mirror the exec path: prepend the combined skills prefix on
    // the FIRST turn so runtime skills reach codex. An acknowledgement or a
    // completed turn proves admission; a refused first turn retries the skills.
    let text = prompt || ''
    if (!this._skillsPrepended) {
      const combined = typeof this._buildCombinedSkillsPrefix === 'function' ? this._buildCombinedSkillsPrefix() : ''
      if (combined) text = `${combined}\n\n---\n\n${text}`
    }
    // #6609 — materialize attachments into codex UserInput items. Images become
    // `localImage` items (codex vision); documents / non-image file_refs are named
    // in a text suffix codex can read. Failure is non-fatal — send the prompt
    // without attachments rather than lose the turn.
    const input = this._buildTurnInput(text, attachments, messageId)

    ;(this._log || log).info(`codex app-server turn start (msg=${messageId} thread=${this._threadId} inputItems=${input.length})`)
    const dispatchedTurn = this._activeTurn
    // Admission can settle before the RPC: ending or stopping an unacknowledged
    // turn is uncertain, while completion proves it ran. Keep reply receipt
    // separate so a late refusal still tears down this turn after the deadline.
    let admissionReported = false
    let replyReceived = false
    let admissionTimer = null
    const uncertainAdmission = {
      status: 'uncertain', delivery: 'unknown', retrySafe: false,
      reason: 'turn_start_uncertain', message: 'The native turn acknowledgement was lost; it may have started. Check the original session before explicitly resending.',
    }
    const reportAdmissionOnce = (admission) => {
      if (admissionReported) return
      admissionReported = true
      clearTimeout(admissionTimer)
      admissionTimer = null
      if (admission.status === 'accepted') this._skillsPrepended = true
      reportInputAdmission(sendOptions, admission)
    }
    dispatchedTurn.settleAdmission = (admission = uncertainAdmission) => {
      try { reportAdmissionOnce(admission) }
      catch (err) { (this._log || log).warn(`Input admission callback failed: ${err?.message || err}`) }
    }
    const turnParams = this._buildTurnParams(input)
    const previouslyUnverified = this._nativeSettingsUnverified
    // Freeze the choices actually sent, before notifications can complete this
    // turn or setters select a different choice for the next one.
    this._setNativeSettingsUnverified(previouslyUnverified || !!((turnParams.model && turnParams.model !== this.bootedModel) || (turnParams.effort && turnParams.effort !== this._bootedReasoningEffort)))
    try {
      // Retire restart recovery before writing, without admitting the input.
      // A crash between this write and a refusal forfeits restart resend rather
      // than offering a duplicate of a turn that may have run. Live refusals still offer resend.
      sendOptions.onDispatchWritten?.()
      admissionTimer = setTimeout(() => dispatchedTurn.settleAdmission(), TURN_START_ADMISSION_DEADLINE_MS)
      admissionTimer.unref?.()
      const res = await this._client.request('turn/start', turnParams)
      replyReceived = true
      // Also for a turn the daemon already gave up on: its id is how its end is recognized.
      const replyTurnId = res?.turn?.id || null
      if (dispatchedTurn.stopRequested && replyTurnId && replyTurnId !== dispatchedTurn.turnId) {
        // The RPC reply owns this dispatch; a notification only guessed its id.
        dispatchedTurn.turnId = replyTurnId
        dispatchedTurn.stopInterruptSent = false
      } else if (!dispatchedTurn.turnId) dispatchedTurn.turnId = replyTurnId
      this._interruptStoppedAbandoned(dispatchedTurn)
      reportAdmissionOnce({ status: 'accepted', delivery: 'dispatch_started' })
    } catch (err) {
      // An admission callback throwing after a reply must not report twice.
      if (replyReceived) return
      const refused = typeof err?.jsonRpcCode === 'number'
      if (!refused) this._releaseAllStopIdHolds() // transport loss cannot resolve an identity
      if (refused && this._activeTurn === dispatchedTurn) this._setNativeSettingsUnverified(previouslyUnverified)
      const admission = refused ? {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'turn_start_failed', message: 'The provider rejected the turn before it started.',
      } : uncertainAdmission
      dispatchedTurn.settleAdmission(admission)
      // A timeout or completion may already have drained the next queued turn.
      // Report this RPC outcome, but never fail that newer turn.
      if (this._activeTurn !== dispatchedTurn) {
        if (refused) this._removeAbandoned(dispatchedTurn) // it never ran
        return
      }
      // Only an explicit native refusal proves this turn did not start.
      // A transport loss must keep its uncertainty visible to every caller.
      this._failTurn(
        refused ? `Codex turn failed to start: ${err.message}` : admission.message,
        refused ? { nativeEnded: true } : { code: admission.reason },
      )
    }
  }

  // Turn-start bookkeeping, shared by a turn the daemon sends and one codex is
  // running that the daemon was not tracking (#8710). Returns the messageId.
  _openTurn(turnId = null) {
    this._isBusy = true
    this._permissions.clearUserStopInFlight() // #8430: a new turn starts with no user Stop in flight
    this._messageCounter += 1
    const messageId = `msg-${this._messageIdPrefix}-${this._messageCounter}`
    this._currentMessageId = messageId
    this._activeTurn = { messageId, turnId, didStreamStart: false }
    // #7769 — clear the PREVIOUS turn's usage here, not at turn end. A
    // `turn/completed` that arrives with no intervening
    // `thread/tokenUsage/updated` must report `usage: null` ("codex told us
    // nothing"), never the last turn's numbers: `session-manager._trackUsage`
    // ADDS `result.usage` into `cumulativeUsage` once per turn, so re-reporting
    // is a silent double count of user-visible tokens and cost.
    // #7773 — and freeze the cumulative baseline this turn's delta is measured
    // from, in the same place, so the two can never disagree about where a turn
    // starts.
    // #7804 — measured from what was last REPORTED, so tokens that arrived
    // after the previous turn ended count here rather than vanish.
    this._turnBaselineTotals = this._reportedTotals
    this._lastUsage = this._carriedUsage()
    this._lastOccupancy = null
    // Fresh abort scope for this turn's approvals — interrupt()/destroy() abort it
    // so a pending permission_request resolves (deny) instead of hanging the turn.
    this._turnAbort = new AbortController()
    this._armResultTimeout()
    return messageId
  }

  // #6609 — build the codex `turn/start` input array from the prompt + Chroxy
  // attachments. codex's UserInput union natively takes file paths, so:
  //   - binary image/document → materialized to a temp file (reused helper)
  //   - file_ref → its path used directly (no copy)
  //   - images → a `localImage` input item (codex vision)
  //   - documents / non-image file_refs → named in a text suffix codex can read
  // Always returns at least the text item; attachment failure is non-fatal.
  _buildTurnInput(text, attachments, messageId) {
    let outText = text
    const imageItems = []
    if (attachments?.length) {
      try {
        const binary = attachments.filter((a) => a && typeof a.data === 'string')
        // #6614 review — defence-in-depth: the WS layer already converts/rejects
        // file_refs upstream (absolute + `..` paths are refused there), so this
        // branch is effectively unreachable on the wire — but don't hand an
        // unconfined path to a localImage item for any future non-WS caller. Skip
        // + warn on an absolute or parent-traversing path.
        const fileRefs = attachments.filter((a) => {
          if (!a || a.type !== 'file_ref' || typeof a.path !== 'string') return false
          // #7273 — `startsWith('/')` missed every Windows absolute spelling
          // (`C:\\x`, `\\\\host\\share\\x`, `\\\\?\\C:\\x`). The `..` half already split on
          // both separators; the absolute half now tests both namespaces to match.
          if (posixPath.isAbsolute(a.path) || win32Path.isAbsolute(a.path) || a.path.split(/[/\\]/).includes('..')) {
            ;(this._log || log).warn(`codex attachment: skipping non-relative file_ref path "${a.path}"`)
            return false
          }
          return true
        })
        // #7373 — the attach dir lives inside a dedicated, `owner.pid`-stamped
        // per-session dir under ATTACH_BASE rather than a bare mkdtemp under
        // os.tmpdir(), so a crash leaves the boot-time sweep able to tell a
        // dead session's leftover attachment files from a live one's and
        // remove only the dead one (same shape as ClaudeTuiSession's sink
        // dirs and CliSession's permission-mode sidecar).
        if (binary.length && !this._attachDir) {
          const base = ensureOwnedBaseDir(CodexAppServerSession.ATTACH_BASE)
          const dir = join(base, `s-${randomUUID()}`)
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          // Stamp the owning pid so the boot-time sweep can tell a live
          // daemon's dir from one orphaned by a crash. Best-effort: a
          // missing pidfile just makes the dir sweep-eligible after a grace
          // window — the safe default for an orphan.
          try { writeFileSync(join(dir, OWNER_PID_FILE), String(process.pid)) } catch { /* best effort */ }
          this._attachDir = dir
        }
        const materialized = binary.length ? materializeAttachments(binary, this._attachDir, messageId) : []
        const refFiles = fileRefs.map((a) => ({ path: a.path, name: a.name || basename(a.path), mediaType: '', size: 0 }))
        const all = [...materialized, ...refFiles]
        for (const f of all.filter((f) => this._isImageFile(f))) imageItems.push({ type: 'localImage', path: f.path })
        const suffix = buildAttachmentsPromptSuffix(all.filter((f) => !this._isImageFile(f)))
        if (suffix.suffix) outText = (outText || '') + suffix.suffix
        // #6614 review — surface anything we couldn't place (no `data` and not a
        // usable file_ref) instead of dropping it silently.
        const dropped = attachments.length - all.length
        if (dropped > 0) {
          ;(this._log || log).warn(`codex attachments: ${dropped} of ${attachments.length} not attachable (no data / invalid file_ref) — omitted (msg=${messageId})`)
        }
        ;(this._log || log).info(`codex attachments prepared (msg=${messageId} images=${imageItems.length} docs=${all.length - imageItems.length})`)
      } catch (err) {
        // #6614 review — truly fall back to text-only so the log is accurate: an
        // exception AFTER some images were pushed / the suffix appended must not
        // leave a half-built input. Reset both to the un-suffixed prompt.
        imageItems.length = 0
        outText = text
        ;(this._log || log).warn(`codex attachment materialization failed (msg=${messageId}): ${err.message} — sending prompt without attachments`)
      }
    }
    return [{ type: 'text', text: outText }, ...imageItems]
  }

  _isImageFile(f) {
    if ((f?.mediaType || '').toLowerCase().startsWith('image/')) return true
    return IMAGE_EXTS.has(extname(f?.path || '').toLowerCase())
  }

  // ------------------------------------------------------------------
  // app-server notification → Chroxy event mapping
  // ------------------------------------------------------------------

  _onNotification({ method, params }) {
    // #8710 — a torn-down session maps nothing. The client is killed, but stdout
    // already read can still be dispatched, and with destroy()'s listeners gone
    // an `error` emitted here would throw out of the stream handler.
    if (this._destroying) return
    // #7724 — `deprecationNotice` is handled HERE, ahead of the between-turns
    // handling, NOT as a case in the switch below. It is a lifecycle notice
    // the binary can emit at any point — most plausibly right after the
    // handshake, when there is no active turn — and the switch is unreachable in
    // exactly that window. A case down there would be a handler that cannot fire
    // for its own main case.
    //
    // This early return DELIBERATELY bypasses `_resetResultTimeout()` and the
    // #6629/#6856 reconnect-backstop disarm below. Before this change a mid-turn
    // deprecationNotice reached `default: break` AFTER both, so it counted as
    // forward progress on the liveness path. It is not: the notice is emitted on
    // the binary's own schedule and says nothing about whether codex is still
    // streaming this turn, so treating it as a heartbeat would slide the result
    // timeout and the reconnect watchdog out on a payload that carries no
    // evidence of progress. A turn that has genuinely stalled must still time out.
    if (method === 'deprecationNotice') {
      this._onDeprecationNotice(params)
      return
    }
    // #8743 — a notification about a thread or a turn is codex doing something,
    // so the idle-only auto-deploy must not restart the daemon under it. That
    // includes the ones dropped below without an event: a sub-agent's thread, a
    // straggler from a turn codex already ended, anything for a turn the daemon
    // is not tracking. The emit() override only sees the ones that become events.
    // One that names neither (account rate limits, MCP or skills status) is
    // about the environment, may arrive on the binary's own schedule, and must
    // not hold a deploy off.
    if (this._notificationTurnId(params) || (typeof params?.threadId === 'string' && params.threadId !== '')) {
      this.noteProviderActivity()
    }
    if (this._isOtherThread(params)) {
      // #8710 — a sub-agent's thread. Its activity is evidence this turn's work
      // is still running (the parent is often blocked waiting on it), so it holds
      // off the result timeout — unless a pending permission has paused that
      // timer. Nothing else: it is not this thread's stream, so it neither
      // disarms the reconnect backstops below nor maps onto this turn's events.
      if (this._activeTurn && this._resultTimeout) this._armResultTimeout()
      // #8752 — and its spend is still this session's spend.
      if (method === 'thread/tokenUsage/updated') this._onChildTokenUsage(params)
      return
    }
    const turnId = this._notificationTurnId(params)
    const sessionHandler = SESSION_SCOPED_HANDLERS.get(method)
    if (turnId && !sessionHandler && this._endedNativeTurnIds.has(turnId)) {
      // #8710 — codex already ended this turn: a straggler (a background exec
      // reporting after its turn, or the `turn/completed` that follows a terminal
      // `error`), not a live turn, and never the turn that is open now.
      ;(this._log || log).debug(`codex app-server ${method} for ended turn ${turnId} — ignored`)
      return
    }
    if (turnId && !sessionHandler && this._activeTurn && this._isOtherTurnStraggler(method, params, turnId)) return
    if (!this._activeTurn) {
      // #7729 — a reroute and a usage update both describe the SESSION, not the
      // turn, so they are consumed here.
      if (sessionHandler) { sessionHandler(this, params); return }
      if (this._consumeStoppedAbandonedNotification(method, params, turnId)) return
      // #8710 — anything else is about a turn the daemon is not tracking. An
      // error is surfaced, and codex still reporting work opens a turn for it.
      if (!this._onUntrackedTurnNotification(method, params, turnId)) return
    }
    this._resetResultTimeout()
    // #6629/#6856 — any notification that is NOT another `error` tick is genuine
    // forward progress: codex's response stream is live again, so disarm BOTH the
    // reconnect backstops that #6623's suppression path may have armed — the #6629
    // silence watchdog and the #6856 one-shot suppression deadline. (A terminal
    // `error` clears both below on its way to _failTurn; a transient reconnect
    // `error` re-arms the watchdog but leaves the deadline untouched.)
    if (method !== 'error') { this._clearReconnectWatchdog(); this._clearReconnectDeadline() }
    if (sessionHandler) { sessionHandler(this, params); return }
    const t = this._activeTurn
    switch (method) {
      case 'turn/started':
        // #10325 — with an abandoned turn whose id is still unknown, this may be
        // ITS start: the open turn takes its id from its own `turn/start` reply.
        if (!t.turnId) {
          const startedId = params?.turn?.id || params?.turnId || null
          if (this._unnamedAbandonedEvicted || this._abandonedNativeTurns.some((a) => !a.turnId)) t.startedTurnId = startedId // Stop may interrupt it
          else t.turnId = startedId
        }
        break
      case 'item/agentMessage/delta': {
        const delta = params?.delta ?? params?.text ?? ''
        if (!delta) break
        this._ensureStreamStart(turnId)
        this.emit('stream_delta', { messageId: t.messageId, delta })
        break
      }
      case 'item/started':
        this._onItemStarted(params?.item)
        break
      case 'item/completed':
        this._onItemCompleted(params?.item, turnId)
        break
      case 'turn/completed':
        this._finishTurn(params?.turn, turnId)
        break
      case 'error': {
        // #6623 — codex emits transient `error` notifications WHILE its OWN retry
        // loop re-establishes a dropped response stream (a `Reconnecting... N/M`
        // message + `codexErrorInfo.responseStreamDisconnected`). This commonly
        // fires right after a permission / escalation round-trip stalls a shell
        // turn. These are NOT terminal: failing here surfaces a red provider error
        // and orphans the in-flight turn even though codex is still recovering and
        // may yet emit turn/completed. Keep the turn OPEN on a reconnect-in-progress
        // notification — the result timeout (re-armed by _resetResultTimeout above)
        // is the backstop if codex never recovers, and codex's terminal give-up
        // (a disconnect WITHOUT a reconnecting message) still falls through to fail.
        // #8754 — codex says whether it retries (`willRetry`); see _codexWillRetry.
        const err = this._errorPayload(params)
        if (this._codexWillRetry(params, err)) {
          ;(this._log || log).warn(`codex app-server retrying (turn kept open): ${err.message || 'stream error'}`)
          // #6629 — arm the bounded watchdog so a reconnect that NEVER recovers
          // (nor emits codex's terminal give-up) still reconciles the stale
          // working state, even when a pending permission has paused the result
          // timeout. Re-arms on each reconnect tick so codex's legit N/5 retry
          // burst doesn't trip it mid-recovery.
          this._armReconnectWatchdog()
          // #6856 — arm the one-shot suppression deadline the FIRST time this turn
          // enters the reconnect-suppressed state. Unlike the watchdog it is NOT
          // re-armed here on subsequent ticks (the guard in _armReconnectDeadline
          // makes a later call a no-op), so a reconnect storm that keeps ticking
          // forever still fails on a fixed bound instead of sliding both backstops out.
          this._armReconnectDeadline()
          break
        }
        this._clearReconnectWatchdog() // terminal error → about to fail; drop the backstops
        this._clearReconnectDeadline() // #6856
        // #8710 — codex has ended this turn: its `turn/completed` follows.
        const listedAbandoned = this._noteNativeTurnEnded(turnId ?? t.turnId)
        const { message, code } = this._terminalErrorPayload(err, params)
        this._logRawTerminalError(params)
        // An error naming another turn, or the one the daemon gave up on, says
        // nothing about how this turn ended.
        const sameTurn = t.turnId && turnId ? turnId === t.turnId : turnId !== this._abandonedNativeTurn?.turnId
        this._failTurn(message, { code, nativeEnded: sameTurn, turnId: turnId ?? t.turnId, listedAbandoned })
        break
      }
      default:
        break // reasoning/plan/other items are ignored in Phase 1
    }
  }

  /**
   * #8710 — every thread-scoped notification names its thread in `threadId`
   * (required in the v2 schema, codex-cli 0.163.0), and the app-server relays a
   * sub-agent's thread on its parent's connection. Trial run B2b ended its turn
   * on a worker's `turn/completed` 11 minutes into a turn codex ran for two
   * hours. An absent id is read as this thread, as every notification without
   * one always has been.
   */
  _isOtherThread(params) {
    const id = params?.threadId
    return typeof id === 'string' && id !== '' && this._threadId != null && id !== this._threadId
  }

  // #8710 — the codex turn a notification is about: `turnId` on item, error and
  // usage notifications, `turn.id` on turn/started and turn/completed.
  _notificationTurnId(params) {
    const id = params?.turnId ?? params?.turn?.id
    return typeof id === 'string' && id !== '' ? id : null
  }

  /**
   * #10325 — a notification naming a turn that is not the open one. The daemon
   * can give up on a turn codex still runs (result timeout, stall, lost
   * `turn/start` reply) and open the next; the abandoned turn's own end then
   * arrives while the next is open, and must not end it. Its id may only be
   * known late (the `turn/start` reply sets it on the abandoned turn object), so
   * it is compared here, when the notification arrives. A notification with no
   * turn id is not filtered (it is read as the open turn, as before), and
   * neither is one naming a turn when the open turn's id is not known yet and
   * no abandoned turn matches it. #10352: before identification a lost reply
   * or an evicted id can still leave attribution ambiguous. This filter does
   * not infer how a followed turn ended from another turn's completion.
   * Returns true when the notification is consumed.
   */
  _isOtherTurnStraggler(method, params, turnId) {
    const t = this._activeTurn
    if (t.turnId === turnId) return false
    // A known mismatch is enough to keep text, tools and retry timers separate.
    // Without an id for the open turn, only a tracked abandonment proves this.
    if (!t.turnId && !this._abandonedNativeTurns.some(a => a !== t && a.turnId === turnId)) return false
    const terminalError = method === 'error' && !this._codexWillRetry(params, this._errorPayload(params))
    const tlog = this._log || log
    // A terminal `error` ends its turn: the `turn/completed` that follows is a
    // straggler too.
    if (method === 'turn/completed' || terminalError) this._noteNativeTurnEnded(turnId)
    tlog.debug(`codex app-server ${method} for turn ${turnId}, not the open turn ${t.turnId ?? '(unacknowledged)'} — ignored`)
    return true
  }

  // #10325 — codex runs a thread's turns in order, so when an abandoned turn
  // ends, every older abandoned turn has ended too, and a turn listed twice
  // (codex's activity reopened it, then it was abandoned again) is gone in full:
  // forget them all, remembering the older ids as ended.
  _forgetAbandonedThrough(turnId) {
    const list = this._abandonedNativeTurns
    const last = list.findLastIndex((a) => a.turnId === turnId)
    if (last < 0) return false
    for (const older of list.splice(0, last + 1)) {
      this._turnInterruptRequests.delete(older.turnId)
      this._releaseStopIdHold(older)
      if (older.turnId && older.turnId !== turnId) this._noteNativeTurnEnded(older.turnId)
    }
    this._abandonedNativeTurn = list.at(-1) ?? null
    return true
  }

  // #10325 — the open turn ended natively, so the turns before it have too.
  _clearAbandoned() {
    const list = this._abandonedNativeTurns.splice(0)
    this._abandonedNativeTurn = null
    for (const a of list) {
      this._releaseStopIdHold(a)
      if (a.turnId) this._noteNativeTurnEnded(a.turnId)
    }
  }

  // #10325 — a turn the daemon gave up on that codex then refused never ran.
  _removeAbandoned(turn) {
    const i = this._abandonedNativeTurns.indexOf(turn)
    if (i < 0) return
    this._abandonedNativeTurns.splice(i, 1)
    this._abandonedNativeTurn = this._abandonedNativeTurns.at(-1) ?? null
    this._releaseStopIdHold(turn)
  }

  // #10361: send the interrupt before releasing queued work; failed requests
  // may retry on later identification. A late reply after native end, eviction
  // or teardown must never stop a new turn.
  _interruptStoppedAbandoned(turn) {
    if (this._destroying || !this._client || !turn?.stopRequested || !turn.turnId ||
        turn.stopInterruptSent || !this._abandonedNativeTurns.includes(turn) ||
        this._endedNativeTurnIds.has(turn.turnId)) return
    turn.stopInterruptSent = true
    this._requestTurnInterrupt(turn.turnId).then(sent => {
      if (!sent) turn.stopInterruptSent = false
    })
    this._releaseStopIdHold(turn)
  }

  async _requestTurnInterrupt(turnId, { explicit = false } = {}) {
    // Only automatic late-adoption/reply paths share in-flight requests.
    // A fresh Stop sends its own RPC even if another reply never arrives.
    const pending = this._turnInterruptRequests
    if (!explicit && pending.has(turnId)) return pending.get(turnId)
    const sent = this._interruptedNativeTurnIds
    if (!explicit && sent.has(turnId)) return true
    let request
    try { request = this._client.request('turn/interrupt', { threadId: this._threadId, turnId }) }
    catch (err) { request = Promise.reject(err) }
    const outcome = Promise.resolve(request).then(() => {
      if (!this._destroying && !this._endedNativeTurnIds.has(turnId)) {
        sent.add(turnId)
        if (sent.size > MAX_ENDED_NATIVE_TURN_IDS) sent.delete(sent.values().next().value)
      }
      return true
    }, err => {
      ;(this._log || log).debug(`turn/interrupt failed: ${err.message}`)
      return false
    }).finally(() => {
      if (pending.get(turnId) === outcome) pending.delete(turnId)
    })
    if (!explicit) pending.set(turnId, outcome)
    return outcome
  }

  _holdStoppedTurnId(turn) {
    ;(this._stopIdHolds ??= new Set()).add(turn)
    turn.stopIdTimer = setTimeout(() => {
      // Bounded from Stop, not dispatch. Beyond this bound an unnamed residual
      // has the same attribution ambiguity as result timeout (#10352).
      this._releaseStopIdHold(turn)
    }, TURN_START_ADMISSION_DEADLINE_MS)
    turn.stopIdTimer.unref?.()
  }

  _releaseStopIdHold(turn) {
    clearTimeout(turn.stopIdTimer)
    turn.stopIdTimer = null
    if (this._stopIdHolds?.delete(turn)) this._maybeDequeue()
  }

  _releaseAllStopIdHolds() {
    for (const turn of this._stopIdHolds ?? []) this._releaseStopIdHold(turn)
  }

  _consumeStoppedAbandonedNotification(method, params, turnId) {
    if (!turnId || SESSION_SCOPED_HANDLERS.has(method)) return false
    let turn = this._abandonedNativeTurns.find(a => a.turnId === turnId)
    if (!turn) {
      // Adopt only when there is no daemon turn (caller guarantees this) and
      // no other unnamed abandoned turn could own the notification (#10325).
      const unnamed = this._abandonedNativeTurns.filter(a => !a.turnId)
      if (unnamed.length !== 1 || !unnamed[0].stopRequested) {
        // During a Stop hold, even a timed-out non-stopped turn's ambiguous
        // activity must stay quiet: following it could resurrect stopped work.
        if (unnamed.some(a => a.stopRequested && this._stopIdHolds.has(a))) {
          ;(this._log || log).debug(`codex app-server ${method} for ambiguous turn ${turnId} during Stop hold — ignored`)
          return true
        }
        return false
      }
      turn = unnamed[0]
      turn.turnId = turnId
    }
    if (!turn.stopRequested) return false
    const ended = method === 'turn/completed' ||
      (method === 'error' && !this._codexWillRetry(params, this._errorPayload(params)))
    if (ended) {
      this._noteNativeTurnEnded(turnId)
      this._observeAfterNativeEnd(turnId)
    } else this._interruptStoppedAbandoned(turn)
    return true
  }

  // #8710 — remember a turn codex itself ended, so a straggler for it is not
  // taken for a live turn. Bounded: only recent turns still have any in flight.
  // #10325 — returns whether the turn was one the daemon had given up on (and is
  // now forgotten, with the abandoned turns older than it).
  _noteNativeTurnEnded(turnId) {
    if (typeof turnId !== 'string' || turnId === '') return false
    this._turnInterruptRequests.delete(turnId)
    this._endedNativeTurnIds.delete(turnId)
    this._endedNativeTurnIds.add(turnId)
    if (this._endedNativeTurnIds.size > MAX_ENDED_NATIVE_TURN_IDS) {
      this._endedNativeTurnIds.delete(this._endedNativeTurnIds.values().next().value)
    }
    return this._forgetAbandonedThrough(turnId)
  }

  /**
   * #8710 — a notification for this thread arrived with no daemon turn open.
   * It is about a turn the daemon is not tracking: one it gave up on itself (the
   * result timeout, the reconnect backstops, a lost `turn/start`
   * acknowledgement) or one codex runs without being asked. Before #8710 all of
   * it was discarded, which is how trial run B2b's last 1 h 50 min of work and
   * the usage-limit stop that ended it never reached a client.
   *
   * Returns true when it opened a turn, which the caller then maps as usual.
   */
  _onUntrackedTurnNotification(method, params, turnId) {
    const tlog = this._log || log
    if (method === 'error') {
      const err = this._errorPayload(params)
      // `willRetry` (required in 0.163.0) marks codex's own retry of a turn it is
      // still running: not an end, and that turn's later notifications are live.
      // #8754: the same rule as an active turn (_codexWillRetry), so an explicit
      // `willRetry: false` is an end here too.
      if (this._codexWillRetry(params, err)) {
        tlog.debug(`codex app-server retrying with no turn open: ${err.message || 'stream error'}`)
        return false
      }
      this._noteNativeTurnEnded(turnId)
      const payload = this._terminalErrorPayload(err, params)
      this._logRawTerminalError(params)
      tlog.warn(`codex app-server error with no turn open (turn=${turnId}): ${payload.message}`)
      this.emit('error', payload)
      this._observeAfterNativeEnd(turnId)
      return false
    }
    if (method === 'turn/completed') {
      this._noteNativeTurnEnded(turnId)
      const turn = params?.turn
      if (turn?.status === 'failed') {
        const payload = this._terminalErrorPayload(turn.error, turn.error)
        this._logRawTerminalError(turn.error)
        tlog.warn(`codex app-server turn ${turnId} failed with no turn open: ${payload.message}`)
        this.emit('error', payload)
      } else {
        tlog.info(`codex app-server turn ${turnId} ended (${turn?.status || 'completed'}) with no turn open`)
      }
      this._observeAfterNativeEnd(turnId)
      return false
    }
    // Only a turn/started, or a notification naming its turn, says a turn is live.
    if (method !== 'turn/started' && !turnId) {
      tlog.debug(`codex app-server ${method} with no turn open — ignored`)
      return false
    }
    this._openTurn(turnId)
    tlog.warn(`codex app-server ${method} for turn ${turnId} with no turn open — following codex's turn`)
    // stream_start is what tells clients the session is busy again.
    this._ensureStreamStart(turnId)
    return true
  }

  /**
   * #8710 — what a turn-ending codex error tells the client. A usage limit
   * carries codex's own sentence (it names when the limit resets) and the
   * `usage_limit` code claude-tui sessions use for the same stop (#8400); a
   * failed turn that names no error says only that it failed.
   * `usageLimitExceeded` is the v2 `CodexErrorInfo` spelling (codex-cli 0.163.0
   * `generate-json-schema`).
   *
   * #8610 — any other error shows its readable message, decoding nested
   * JSON-encoded errors within fixed bounds (codex-error-text.js), with HTTP
   * status and error type as secondary detail. When nothing readable is found it
   * says so; the raw payload is never shown. The usage-limit and model-rejection
   * branches above keep their precedence, and nothing here changes whether the
   * turn ends.
   */
  _terminalErrorPayload(err, raw) {
    if (err?.codexErrorInfo === 'usageLimitExceeded' && typeof err.message === 'string' && err.message) {
      return { message: err.message, code: USAGE_LIMIT_CODE }
    }
    const rejection = detectModelRejection(err, raw)
    if (rejection) return this._modelUnsupportedPayload(rejection)
    if (raw == null) return { message: 'Codex turn failed' }
    const readable = describeCodexError(err ?? raw)
    return { message: readable ? formatCodexError(readable) : UNREADABLE_CODEX_ERROR }
  }

  /**
   * #8610 — the chat card shows only the readable message, so the full raw payload
   * goes to the server log: one line, redacted, cut at a fixed length (codex-error-text.js).
   */
  _logRawTerminalError(raw) {
    ;(this._log || log).warn(`codex app-server terminal error payload: ${rawCodexErrorForLog(raw)}`)
  }

  /**
   * #7724 — surface the app-server's own deprecation notice. Logged, not
   * emitted: it is operator-facing information about the codex binary, not a
   * turn event, and the switch's default arm used to swallow it entirely.
   *
   * The params shape is `{ summary: string (required), details: string|null }`,
   * verified against the live codex-cli 0.154.0 binary with
   * `codex app-server generate-json-schema --out <dir>` →
   * `ServerNotification.json` → `definitions.DeprecationNoticeNotification`.
   * There is no `message` field. The JSON.stringify fallback is kept for a
   * payload that carries neither field (a fork, or a future rename), so a
   * notice is never swallowed — but it is the FALLBACK, not the main path.
   */
  _onDeprecationNotice(params) {
    const summary = typeof params?.summary === 'string' && params.summary ? params.summary : null
    const details = typeof params?.details === 'string' && params.details ? params.details : null
    let detail
    if (summary) detail = details ? `${summary} — ${details}` : summary
    else detail = JSON.stringify(params ?? null)
    ;(this._log || log).warn(`codex app-server deprecation notice: ${String(detail).slice(0, 500)}`)
  }

  _onItemStarted(item) {
    if (!item) return
    // commandExecution / fileChange / mcpToolCall map to Chroxy tools. The
    // mcpToolCall EXECUTION is surfaced as a tool_start/tool_result so connector
    // tool calls are visible in the transcript (#6684 part 4). Note this is
    // transcript visibility only — a connector tool execution does not itself go
    // through the approval pipeline (that is the separate mcpServer/elicitation
    // request, #6635); see docs/design/codex-permission-model.md §8.
    if (item.type === 'commandExecution') {
      const toolUseId = item.id
      this.emit('tool_start', {
        messageId: this._activeTurn.messageId,
        toolUseId,
        tool: 'shell',
        input: { command: item.command, cwd: item.cwd },
      })
      this._trackToolStart(toolUseId, 'shell')
    } else if (item.type === 'fileChange') {
      const toolUseId = item.id
      const changes = item.changes ?? item.patch ?? null
      this.emit('tool_start', {
        messageId: this._activeTurn.messageId,
        toolUseId,
        tool: 'apply_patch',
        input: { changes },
      })
      this._trackToolStart(toolUseId, 'apply_patch')
      // #6638: remember the changes so a later fileChange approval (keyed by the
      // same itemId, but carrying no diff) can show what will change. Only cache a
      // non-null diff — a null-change item would just waste a slot and evict a real
      // diff earlier. Bounded: deleted on item completion / cleared per turn; evict
      // oldest at the cap.
      if (toolUseId != null && changes != null) {
        if (this._pendingFileChanges.size >= MAX_PENDING_FILE_CHANGES) {
          this._pendingFileChanges.delete(this._pendingFileChanges.keys().next().value)
        }
        this._pendingFileChanges.set(toolUseId, changes)
      }
    } else if (item.type === 'mcpToolCall') {
      // #6684: surface a connector tool EXECUTION in the transcript, labelled
      // `server/tool` (e.g. `github/create_issue`) so the source connector is
      // clear, with the call arguments as the input.
      const toolUseId = item.id
      const tool = this._mcpToolLabel(item)
      this.emit('tool_start', {
        messageId: this._activeTurn.messageId,
        toolUseId,
        tool,
        input: { server: item.server, tool: item.tool, arguments: item.arguments },
      })
      this._trackToolStart(toolUseId, tool)
    }
  }

  _onItemCompleted(item, turnId = null) {
    if (!item) return
    if (item.type === 'commandExecution') {
      this.emit('tool_result', { toolUseId: item.id, result: item.aggregatedOutput ?? '' })
      this._trackToolResult(item.id)
    } else if (item.type === 'fileChange') {
      // A patch the person declined completes `declined`, one that could not be
      // applied `failed`: flag both, as the mcpToolCall branch below does, so a
      // client does not treat the file as changed.
      const isError = item.status === 'failed' || item.status === 'declined'
      this.emit('tool_result', { toolUseId: item.id, result: item.status ?? '', isError })
      this._trackToolResult(item.id)
      if (item.id != null) this._pendingFileChanges.delete(item.id) // #6638: done — release the cached diff
    } else if (item.type === 'mcpToolCall') {
      // #6684/#6712: emit the connector tool's output as a tool_result. A failed
      // call surfaces error.message as the result text AND flags `isError` (which
      // now round-trips the wire → clients style the error). Large output is
      // capped and flagged `truncated`.
      const { result, truncated } = this._summarizeMcpResult(item)
      const isError = item.status === 'failed' || item.error != null
      this.emit('tool_result', { toolUseId: item.id, result, truncated, isError })
      this._trackToolResult(item.id)
    } else if (item.type === 'agentMessage') {
      this.emit('assistant_response', { responseId: item.id, text: assistantResponseText(item.text) })
      // Fallback: if the final text never arrived as deltas (short replies can
      // skip the delta stream), emit it once so the message isn't lost.
      if (!this._activeTurn.didStreamStart && item.text) {
        this._ensureStreamStart(turnId)
        this.emit('stream_delta', { messageId: this._activeTurn.messageId, delta: item.text })
      }
    }
  }

  // #6684: `server/tool` label for an mcpToolCall (e.g. `github/create_issue`),
  // degrading to whichever of the two is present, else a generic `mcp`.
  _mcpToolLabel(item) {
    const server = typeof item?.server === 'string' ? item.server.trim() : ''
    const tool = typeof item?.tool === 'string' ? item.tool.trim() : ''
    if (server && tool) return `${server}/${tool}`
    return tool || server || 'mcp'
  }

  // #6684: reduce an mcpToolCall completion to a { result, truncated } tool_result
  // (the caller adds `isError` from the item status). Prefers the connector's
  // error message, then the MCP content array (text parts inline, non-text parts
  // as a `[type]` marker), then structuredContent, then the bare status so the
  // card is never blank. Text is bounded by MAX_MCP_RESULT_CHARS.
  _summarizeMcpResult(item) {
    if (item?.error && typeof item.error.message === 'string' && item.error.message) {
      return this._capMcpResult(item.error.message)
    }
    const content = item?.result?.content
    if (Array.isArray(content) && content.length > 0) {
      const text = content
        .map((c) => (c && typeof c.text === 'string' ? c.text : c && typeof c.type === 'string' ? `[${c.type}]` : null))
        .filter(Boolean)
        .join('\n')
      if (text) return this._capMcpResult(text)
    }
    if (item?.result?.structuredContent != null) {
      return this._capMcpResult(JSON.stringify(item.result.structuredContent))
    }
    return { result: item?.status ?? '', truncated: false }
  }

  // Cap the rendered text at MAX_MCP_RESULT_CHARS, signalling an over-cap slice via
  // the wire `truncated` flag (ServerToolResultSchema.truncated → store-core's
  // toolResultTruncated) rather than an in-band marker.
  _capMcpResult(text) {
    const s = String(text)
    if (s.length > MAX_MCP_RESULT_CHARS) {
      return { result: s.slice(0, MAX_MCP_RESULT_CHARS), truncated: true }
    }
    return { result: s, truncated: false }
  }

  // Only Codex naming this turn's known id proves the output belongs to this send.
  // startedTurnId alone is ambiguous while a null-id abandoned turn exists (#10325).
  _correlatedClientMessageId(turnId) {
    const t = this._activeTurn
    return turnId && t?.turnId === turnId ? t.clientMessageId : undefined
  }

  _ensureStreamStart(turnId = null) {
    if (this._activeTurn.didStreamStart) return
    this._activeTurn.didStreamStart = true
    const { messageId } = this._activeTurn
    const clientMessageId = this._correlatedClientMessageId(turnId)
    this.emit('stream_start', { messageId, ...(clientMessageId !== undefined ? { clientMessageId } : {}) })
  }

  /**
   * #7804 — tokens Codex reported after the previous turn was reported (a
   * `thread/tokenUsage/updated` for an ended turn, or one between turns): the
   * usage this turn starts with, so they are counted once, with this turn.
   * Null when there is nothing new, so an idle turn still reports `usage: null`.
   */
  _carriedUsage() {
    const total = this._threadTotals
    const base = this._turnBaselineTotals
    if (!total || typeof total !== 'object') return null
    if (!base && this._nativeUsageBaselineUnknown) return null
    if (base && typeof base === 'object' && Object.keys(total).every((k) => total[k] === base[k])) return null
    return this._mapUsage({ tokenUsage: { total } })
  }

  /**
   * #7804 — the one place a turn's usage is read for reporting. Call it once,
   * for an OPEN turn, when that turn ends; it closes the books on the turn by
   * moving the reported totals up to the thread's and clearing `_lastUsage`, so
   * a second call returns null: a turn's usage is handed out once. (The
   * occupancy snapshot is a separate field and is left alone.)
   */
  _takeTurnUsage() {
    this._reportedTotals = this._threadTotals
    const own = this._lastUsage
    this._lastUsage = null
    // #8752 — sub-agent tokens counted since the last hand-out ride this one.
    const pending = this._childPending
    this._childPending = null
    if (!pending) return own
    const child = this._mapUsage({ usage: pending })
    if (!own) return child
    return {
      ...own,
      input_tokens: own.input_tokens + child.input_tokens,
      output_tokens: own.output_tokens + child.output_tokens,
      cache_read_input_tokens: own.cache_read_input_tokens + child.cache_read_input_tokens,
      cached_input_tokens: own.cached_input_tokens + child.cached_input_tokens,
    }
  }

  /**
   * #8752 — a `thread/tokenUsage/updated` for a sub-agent's thread: fold its
   * delta (its `total` minus its own baseline, see `_childBaselines`) into
   * `_childPending`. Touches nothing of the parent's.
   */
  _onChildTokenUsage(params) {
    const id = params?.threadId
    const total = params?.tokenUsage?.total
    if (typeof id !== 'string' || id === '' || !total || typeof total !== 'object') return
    let base = this._childBaselines.get(id)
    if (!base) {
      const last = params.tokenUsage.last
      const hasLast = last && typeof last === 'object'
      base = {}
      for (const k of USAGE_KINDS) base[k] = hasLast ? nonNegInt(nonNegInt(total[k]) - nonNegInt(last[k])) : nonNegInt(total[k])
    }
    const delta = {}
    const next = {}
    let any = false
    for (const k of USAGE_KINDS) {
      const t = nonNegInt(total[k])
      delta[k] = nonNegInt(t - base[k])
      if (delta[k] > 0) any = true
      next[k] = t
    }
    this._childBaselines.delete(id)
    this._childBaselines.set(id, next)
    if (this._childBaselines.size > MAX_CHILD_USAGE_THREADS) {
      this._childBaselines.delete(this._childBaselines.keys().next().value)
    }
    if (!any) return
    const pending = this._childPending || {}
    for (const k of USAGE_KINDS) pending[k] = (pending[k] || 0) + delta[k]
    this._childPending = pending
  }

  /**
   * #7729 — the one consumer of `thread/tokenUsage/updated`. It carries THREE
   * independent facts and they are handled separately:
   *
   *   - the token breakdown, mapped onto chroxy's accounting keys — a DELTA of
   *     the cumulative `total` since turn start (#7773);
   *   - the context-window OCCUPANCY snapshot the meter reads (#7794);
   *   - `tokenUsage.modelContextWindow`, which is the model's REAL window as
   *     reported by the binary running it — authoritative, and the only source
   *     that exists: `model/list` does not carry a window at all.
   *
   * #7773 — `_threadTotals` is advanced LAST, and deliberately after
   * `_mapUsage` has read it: the delta is always measured from the baseline
   * frozen at turn start, never from the previous notification, so N
   * notifications in one turn each report that turn's running sum rather than
   * one response's slice.
   */
  _onTokenUsage(params) {
    this._lastUsage = this._mapUsage(params)
    this._lastOccupancy = this._buildOccupancy(params)
    this._applyContextWindow(params)
    const total = params?.tokenUsage?.total
    if (total && typeof total === 'object') this._threadTotals = total
  }

  /**
   * #7794 — the context-window OCCUPANCY snapshot (wire field
   * `contextOccupancy`, NOT the billing `usage` aggregate beside it) built from
   * codex's own numbers, so a codex session's context meter renders instead of
   * staying dashed forever.
   *
   * **The series is `tokenUsage.last`, NOT `tokenUsage.total`** — #7794's body
   * specifies `total.total_tokens` and that is WRONG, falsified by a live
   * two-turn probe against codex-cli 0.154.0 (gpt-5.5, thread
   * 01a09778-0c52-7c41-8d24-e4f4ff68b708):
   *
   *   turn 1: total.totalTokens=14962  last.totalTokens=14962
   *   turn 2: total.totalTokens=31920  last.totalTokens=16958   (14962+16958)
   *
   * `total` is the thread-CUMULATIVE sum of every response's usage. Metered as
   * occupancy it grows without bound, reads 100% of a 258400 window after ~15
   * turns of a real session, and can never step down after a compaction — the
   * exact failure #7794's own second acceptance criterion forbids. `last` is
   * the most recent response: `inputTokens` is the conversation as codex last
   * sent it and `totalTokens` is that prompt plus the reply
   * (14935+27=14962, 16937+21=16958), i.e. the size the NEXT turn starts from.
   * That follows a compaction down, which is the #6769 semantics.
   *
   * No `source` field: the protocol enum has values for the SDK control API and
   * byok's final-round estimate, and this is neither. Absent parses to
   * `source: null` client-side, which renders the value un-flagged rather than
   * labelled an estimate — correct, since these are the binary's own figures.
   *
   * Returns null (field omitted, clients keep their previous snapshot / dash)
   * for the flat legacy shape, a missing/malformed `last`, or a zero total —
   * never a fabricated number (#5444).
   */
  _buildOccupancy(params) {
    const last = params?.tokenUsage?.last
    if (!last || typeof last !== 'object') return null
    const totalTokens = nonNegInt(last.totalTokens)
    if (totalTokens <= 0) return null
    const win = params?.tokenUsage?.modelContextWindow
    return {
      totalTokens,
      // Omitted rather than null when codex reported no window: the client's
      // ceiling resolution then falls back to the registry window, which the
      // ratchet may still have. `maxTokens: null` would mean the same thing to
      // `contextMeterCeiling`, but omitting keeps "codex said nothing" and
      // "codex said null" from being spelled differently on the wire.
      ...(Number.isFinite(win) && win > 0 ? { maxTokens: win } : {}),
    }
  }

  /**
   * #7729 — write codex's own `modelContextWindow` to the codex registry as
   * authoritative, falling back to the observed-tokens ratchet when the binary
   * did not report one.
   *
   * Three properties are deliberate:
   *
   *   - **No `models_updated` emit from either path.** The reason is #7729's
   *     AC, which rules the global broadcast out — NOT per-turn cost. The cost
   *     argument would in fact be wrong: `if (!changed) return false` below
   *     sits ahead of where any emit would go, so an emit would fire at most
   *     once per model per WINDOW CHANGE, not on every token update. What it
   *     would still be is a GLOBAL broadcast (`ws-forwarding.js` →
   *     `available_models` to EVERY client) originated by one session's turn,
   *     and that shape is what the AC forbids. #7728 fixed the client-side
   *     slot, so such a broadcast is harmless — harmless is not the same as
   *     wanted. The registry write persists via `saveCache()` and reaches
   *     clients on the next roster refresh; closing that last hop with a
   *     SESSION-scoped push is #7774.
   *   - **A missing/unusable window is a cannot-check, not a zero.** 0,
   *     negative, NaN and null all leave the registry entry exactly as it was
   *     and fall through to the ratchet — they never write, and they never
   *     substitute a default. A brand-new session that has not completed a turn
   *     therefore has NO window and its meter stays dashed; fabricating one
   *     would be worse than none (#5444).
   *   - **`Number.isFinite` guards the call.** `registry.updateContextWindow`
   *     tests `typeof === 'number' && > 0`, which NaN passes (`NaN <= 0` is
   *     false) — it would then write NaN, since `x !== NaN` is always true.
   *
   * @returns {boolean} true when the registry entry changed.
   */
  _applyContextWindow(params) {
    const modelId = this._effectiveModelId()
    // Unknown model → nothing to key the window on. The ratchet is equally
    // inert here (it no-ops on an id the registry does not carry), so this is
    // an early return, not a behaviour difference.
    if (!modelId) return false

    const reported = params?.tokenUsage?.modelContextWindow
    if (!Number.isFinite(reported) || reported <= 0) {
      // Codex did not report a window on this update — fall back to the shared
      // learn-loop, which can only ratchet UP off an observed prompt size.
      // Deliberately no emit callback: see above.
      //
      // The ratchet is fed the WHOLE prompt (codex's `inputTokens`, of which
      // `cachedInputTokens` is a subset), NOT `_lastUsage.input_tokens` — that
      // is the DISJOINT uncached half _mapUsage emits for accounting, and a
      // cache-heavy turn still occupies the full prompt in the context window.
      // codex-session.js:760 warns against conflating exactly these two.
      const u = this._usageBreakdown(params)
      const promptTokens = nonNegInt(u.inputTokens ?? u.input_tokens)
      if (promptTokens <= 0) return false
      return maybeRatchetContextWindow('codex', modelId, promptTokens)
    }

    const registry = getRegistryForProvider('codex')
    if (!registry || typeof registry.updateContextWindow !== 'function') return false
    const changed = registry.updateContextWindow(modelId, reported)
    if (!changed) return false
    // #4413 — persist so a restart keeps the authoritative window. Idempotent
    // and warn-on-failure, like the ratchet's own save.
    if (typeof registry.saveCache === 'function') registry.saveCache()
    ;(this._log || log).info(`codex reported context window ${reported} for ${modelId} (authoritative)`)
    return true
  }

  /**
   * #7729 — the LAST RESPONSE's token breakdown inside a
   * `thread/tokenUsage/updated` payload, for every shape this session has to
   * read.
   *
   * The LIVE shape is `{threadId, turnId, tokenUsage: {total, last,
   * modelContextWindow}}` (verified against codex-cli 0.154.0), so the
   * pre-existing `params.usage` read found nothing there and every token count
   * mapped to zero. `params.usage` keeps its precedence for any caller/build
   * still using the flat shape.
   *
   * #7773 — the docstring here USED to call this "the per-turn token
   * breakdown", which is more than `last` delivers: `last` is one model
   * RESPONSE, and a coding turn with N tool round-trips emits N notifications.
   * The per-turn figure is `_turnUsageBreakdown` below. This one keeps
   * one-response semantics on purpose, because the context-window RATCHET in
   * `_applyContextWindow` wants a single response's prompt size — summing a
   * turn's responses there would ratchet the learned window far above the real
   * one.
   */
  _usageBreakdown(params) {
    return params?.usage || params?.tokenUsage?.last || params || {}
  }

  /**
   * #7773 — THIS TURN's token breakdown: `tokenUsage.total` minus the
   * cumulative baseline frozen at turn start.
   *
   * `total` is CUMULATIVE over the thread. Proven live on codex-cli 0.154.0
   * (two turns, one thread — full capture in `_buildOccupancy`): turn 2
   * reported `total.totalTokens = 31920` for `last.totalTokens = 16958`,
   * exactly turn 1's 14962 plus turn 2's 16958. So neither raw field is the
   * turn:
   *
   *   - `total` compounds — session-manager's `_trackUsage` ADDS `result.usage`
   *     into `cumulativeUsage` once per turn, so reporting a running total
   *     re-counts the whole thread every turn (the #7767 rationale, correct);
   *   - `last` DROPS — every response but the final one of the turn is thrown
   *     away, a systematic undercount concentrated on exactly the tool-heavy
   *     turns that dominate a coding session (#7773).
   *
   * The delta does neither, and it is what every other chroxy provider reports
   * (an Anthropic turn sums all of its requests).
   *
   * Measured from the TURN BASELINE rather than the previous notification, so
   * the value is the turn's running sum on each of N notifications and the
   * final one — the only one `_finishTurn` reports — is the whole turn.
   *
   * Every field is clamped at 0 by `nonNegInt`, so a `total` that moved
   * BACKWARDS (a resumed thread, or a future build that resets its counters
   * after compacting) undercounts rather than emitting a negative into an
   * accumulator.
   *
   * Falls through to `_usageBreakdown` when there is no `total` to difference:
   * the flat `params.usage` shape, and any build that stops sending `total`.
   */
  _turnUsageBreakdown(params) {
    if (params?.usage) return params.usage
    const total = params?.tokenUsage?.total
    if (!total || typeof total !== 'object') return this._usageBreakdown(params)
    const base = this._turnBaselineTotals
    if (!base || typeof base !== 'object') return this._nativeUsageBaselineUnknown ? this._usageBreakdown(params) : total
    const delta = (key) => nonNegInt(nonNegInt(total[key]) - nonNegInt(base[key]))
    return {
      totalTokens: delta('totalTokens'),
      inputTokens: delta('inputTokens'),
      cachedInputTokens: delta('cachedInputTokens'),
      cacheWriteInputTokens: delta('cacheWriteInputTokens'),
      outputTokens: delta('outputTokens'),
      reasoningOutputTokens: delta('reasoningOutputTokens'),
    }
  }

  _mapUsage(params) {
    const u = this._turnUsageBreakdown(params)
    const rawInput = nonNegInt(u.inputTokens ?? u.input_tokens)
    const cached = nonNegInt(u.cachedInputTokens ?? u.cached_input_tokens)
    return {
      // #6692: codex reports cached tokens as a SUBSET of input (OpenAI's
      // prompt_tokens_details convention; corroborated in-repo by the exec
      // path's context ratchet treating input_tokens as the full prompt —
      // codex-session.js). Chroxy's accounting keys are ADDITIVE (Anthropic
      // shape: input excludes cache reads), so split into uncached input +
      // cache_read. The subtraction is clamped, so a future codex build that
      // switched to additive reporting would undercount input rather than
      // go negative. Before this fix the cache count was emitted only under
      // `cached_input_tokens`, a key `_trackUsage` never reads — codex cache
      // tokens were silently dropped from cumulativeUsage.
      input_tokens: nonNegInt(rawInput - cached),
      output_tokens: nonNegInt(u.outputTokens ?? u.output_tokens),
      cache_read_input_tokens: cached,
      // Deprecated duplicate of cache_read_input_tokens — kept one release
      // for any external reader of the raw result payload (#6692).
      cached_input_tokens: cached,
      // #7773 — `TokenUsageBreakdown` has six fields and this maps three;
      // the other two are UNREAD ON PURPOSE, and a test pins each.
      //
      //   - `reasoningOutputTokens` is a SUBSET of `outputTokens`, proven by
      //     the live capture's own arithmetic: totalTokens 14962 =
      //     inputTokens 14935 + outputTokens 27, while reasoningOutputTokens
      //     was 20. Were it additive, totalTokens would have been 14982. So
      //     `output_tokens` above already contains it and adding it anywhere
      //     would double count. Surfacing it SEPARATELY for display is
      //     #7730/#6942, not an accounting key.
      //   - `cacheWriteInputTokens` maps to NOTHING, so
      //     `cache_creation_input_tokens` stays absent (and `_trackUsage`
      //     accumulates 0) for every codex session. Read 0 in every capture so
      //     far, which means its relationship to `inputTokens` is UNPROVEN —
      //     and under the OpenAI convention the rest of this function is built
      //     on it is plausibly another subset, where an additive map would
      //     double count real tokens. Absent is the fail-safe reading: it
      //     under-reports a cost line rather than inflating one. Map it the day
      //     a capture shows it non-zero AND shows whether totalTokens counts it
      //     twice.
    }
  }

  // #7072 / #9241: a turn the operator stopped arrives HERE. `interrupt()` sends
  // `turn/interrupt`, and codex documents the answer as `turn/completed` with
  // `status: 'interrupted'` (app-server docs, "Interrupt a turn"), not an `error`
  // notification. It is reported as a `stopped` result (BaseSession marks it
  // `interrupted`, so an orchestration TurnDriver no longer settles it as a success),
  // and the requested-Stop handling there applies: no chip, the quiet `stopped`, and
  // the stop-before-reply marker when nothing had been produced. CAVEAT: this shape is
  // documented by OpenAI but NOT pinned by a live probe in this repo's tests (#6606's C1
  // test only models turn/completed-after-interrupt); a binary that answers differently
  // gets the old behaviour, a normal result.
  _finishTurn(turn, turnId = null) {
    if (!this._activeTurn) return
    const t = this._activeTurn
    const clientMessageId = this._correlatedClientMessageId(turnId)
    t.settleAdmission?.({ status: 'accepted', delivery: 'dispatch_started' })
    // #8710 — codex ended this turn: a straggler naming it is never taken for a
    // live turn, or for the next one.
    const listedAbandoned = this._noteNativeTurnEnded(turnId ?? t.turnId)
    // Completion can precede the RPC acknowledgement. Persist first-turn skills
    // admission before result listeners save the now-completed native session.
    this._skillsPrepended = true
    this._clearResultTimeout()
    const usage = this._takeTurnUsage()
    if (t.didStreamStart) this.emit('stream_end', { messageId: t.messageId, ...(turn?.status && turn.status !== 'completed' ? { interrupted: true } : {}) })
    this._emitResult(
      {
        cost: null,
        duration: turn?.durationMs ?? null,
        ...(clientMessageId !== undefined ? { clientMessageId, ...(t.attempt ? { attempt: t.attempt } : {}) } : {}),
        declarationEligible: turn?.status === 'completed' && !turn?.error,
        usage,
        // #6692: single-model split (codex runs one model per session; cost
        // is unknown at the source — pricing happens downstream).
        // #7729: key on the EFFECTIVE model. `this.model` is null whenever the
        // operator left codex to pick, and synthesizeModelUsage returns null
        // for a null id — so before the thread/start echo was captured, every
        // default codex session's per-model usage split was silently dropped.
        modelUsage: synthesizeModelUsage(this._effectiveModelId(), usage),
        sessionId: this._threadId,
        // #9241: codex answers `turn/interrupt` with `turn/completed {status:'interrupted'}`
        // (TurnStatus), not an error. That is a cancelled turn, which BaseSession then treats
        // like every other provider's Stop (no chip for a requested one, the marker when
        // nothing had been produced).
        ...(turn?.status === 'interrupted' ? { turnOutcome: 'stopped', stopRequested: true } : {}),
        // #7794 — occupancy snapshot, or the field omitted entirely when codex
        // sent no usable one (clients then keep their previous snapshot / the
        // honest dash). Wire name is contextOccupancy, NOT contextUsage: the
        // `usage` field above is the billing aggregate and must never be
        // metered against the window (#6769).
        ...(this._lastOccupancy ? { contextOccupancy: this._lastOccupancy } : {}),
      },
      'turn_ended_with_orphan_tool_start',
    )
    this._activeTurn = null
    this._endTurnAbort()
    // #6606 review — disarm the intentional-stop flag on a NORMAL completion too
    // (mirrors sdk-session.js). interrupt() arms it; if the turn then completes
    // cleanly, only _failTurn would otherwise consume it, so a leftover flag
    // would mis-report a LATER genuine error as a clean `stopped` (#4881 race).
    this._clearIntentionalStop()
    this._clearMessageState()
    // #8710 — codex reports a turn its error ended (a usage limit, among others)
    // as `failed`, with the error beside it. The result above keeps the turn's
    // usage accounted; this says the work did not finish. Normally the `error`
    // notification ahead of it has already failed the turn, and this
    // `turn/completed` never gets here.
    if (turn?.status === 'failed') {
      const payload = this._terminalErrorPayload(turn.error, turn.error)
      this._logRawTerminalError(turn.error)
      ;(this._log || log).warn(`codex app-server turn failed: ${payload.message}`)
      this.emit('error', payload)
    }
    // Codex runs a thread's turns in order: this turn's end proves the ones
    // abandoned before it ended, unless it was itself one of them (a follow turn,
    // #8710), which only proves the older ones (already forgotten above).
    if (!listedAbandoned) this._clearAbandoned()
    if (!this._abandonedNativeTurn) this._observeNativeSettings() // #10245: not while an abandoned turn may still run
    this._maybeDequeue()
  }

  // #6629 — `code` lets the reconnect-watchdog surface its failure as
  // `error{code:'stream_stall'}` so clients reuse the existing recoverable-stall
  // retry chip (parity with SdkSession's stall recovery) instead of rendering a
  // bare, non-actionable error. An intentional stop still wins and reports `stopped`.
  // #10245 — `nativeEnded` says codex refused or ended the turn itself, so its
  // settings can no longer change; `turnId` is the turn codex named, if any.
  _failTurn(message, { code, nativeEnded = false, turnId = null, listedAbandoned = false } = {}) {
    this._clearResultTimeout()
    const t = this._activeTurn
    t?.settleAdmission?.()
    // #7804 — a turn that ends here still spent what it spent. The usage rides
    // the terminal event the clients already get (`stopped` / `error`) instead
    // of a `result`, so a stopped or failed turn does not look completed; both
    // wire builders pick their fields by name, so it never reaches a client,
    // and session-manager folds it into usage and cost.
    const usage = t ? this._takeTurnUsage() : null
    if (t?.didStreamStart) this.emit('stream_end', { messageId: t.messageId })
    const wasIntentional = this._consumeIntentionalStop()
    if (wasIntentional) this.emit('stopped', usage ? { usage } : {})
    else this.emit('error', { message, ...(code ? { code } : {}), ...(usage ? { usage } : {}) })
    this._activeTurn = null
    this._endTurnAbort()
    this._clearMessageState()
    if (nativeEnded) {
      // A turn codex ran and ended proves only the turns OLDER than it ended. If
      // it was itself an abandoned one (a follow turn, #8710) the ones after it
      // may still run, and `listedAbandoned` says the forgetting already stopped
      // at it. Otherwise it is the newest turn, and every listed one ended before
      // it. An end that names no id is read as this newest turn (deliberate: the
      // daemon's own open turn is the one that ended). A refusal names no turn
      // and says nothing about the earlier ones.
      if (turnId && !listedAbandoned) this._clearAbandoned()
      this._observeAfterNativeEnd(turnId)
    }
    else if (t) {
      const list = this._abandonedNativeTurns
      if (t.turnId) for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].turnId === t.turnId) list.splice(i, 1)
      list.push(t)
      // Past the cap the oldest is forgotten. A known id goes to the ended set
      // (which holds as many), so its stragglers are still dropped; one whose id
      // is still unknown is the known residual.
      if (list.length > MAX_ABANDONED_NATIVE_TURNS) {
        const evicted = list.shift()
        this._releaseStopIdHold(evicted)
        if (evicted.turnId) this._noteNativeTurnEnded(evicted.turnId)
        else this._unnamedAbandonedEvicted = true
      }
      this._abandonedNativeTurn = t
    }
    this._maybeDequeue()
  }

  // #6623 — codex's `error` notification carries the error under an `error` wrapper
  // in the wild ({ error: { message, codexErrorInfo, ... } }) but a bare shape
  // ({ message, ... }) elsewhere. Normalize to the inner error object either way so
  // the callers read one shape.
  _errorPayload(params) {
    return params?.error && typeof params.error === 'object' ? params.error : (params || {})
  }

  // #6623 — true iff this error is codex's OWN transient response-stream reconnect
  // (its retry loop is still running) rather than a terminal failure. Codex tags the
  // retry with BOTH `codexErrorInfo.responseStreamDisconnected` AND a
  // `Reconnecting... N/M` message; the terminal give-up drops the reconnecting
  // message (or is a different error entirely), so it still fails the turn. Gating
  // on both keeps the suppression conservative — anything not clearly a retry falls
  // through to _failTurn.
  _isTransientReconnect(err) {
    const info = err?.codexErrorInfo
    const disconnected = info && typeof info === 'object' && info.responseStreamDisconnected != null
    if (!disconnected) return false
    return /reconnect/i.test(typeof err?.message === 'string' ? err.message : '')
  }

  // #8754 — is this `error` notification codex retrying on its own (the turn goes on)
  // or a turn-ending error? Since codex-cli 0.163.0 the app-server says so:
  // `ErrorNotification.willRetry` is required, `true` for an EventMsg::StreamError that
  // codex retries itself and `false` for a turn-ending EventMsg::Error. When the field
  // is PRESENT it decides, both ways: only `true` keeps the turn open, even when the
  // message does not look like a reconnect (e.g. responseStreamConnectionFailed), and
  // anything else ends it, even when the message does. That includes a malformed value
  // (`null`, `'true'`, `1`): a codex that sends the field has stopped promising the
  // #6623 shape, so its message is no evidence of a retry, and ending the turn is the
  // conservative reading. Only a payload WITHOUT the field (an older codex) falls back
  // to the #6623 heuristic above. Keeping the turn open never removes the hard bounds:
  // the #6629 watchdog and the #6856 one-shot deadline are armed exactly as for a
  // #6623 reconnect.
  _codexWillRetry(params, err) {
    if (params && typeof params === 'object' && Object.hasOwn(params, 'willRetry')) {
      return params.willRetry === true
    }
    return this._isTransientReconnect(err)
  }

  // #6638: also release cached fileChange diffs when per-turn state is cleared
  // (turn end / fail / destroy), so a diff can't outlive its turn.
  // #7340: forward the opts to super. `turnEndedCleanly` decides whether a
  // confirmed-backgrounded subagent survives BaseSession's turn-end sweep;
  // an override that drops it silently disables the exemption.
  _clearMessageState(opts) {
    super._clearMessageState(opts)
    this._pendingFileChanges.clear()
    this._clearReconnectWatchdog() // #6629 — drop the reconnect backstop on any turn teardown
    this._clearReconnectDeadline() // #6856 — drop the suppression deadline on any turn teardown
  }

  // Abort this turn's approval scope (any pending permission_request resolves as
  // a deny) and drop the controller. Safe to call with no active turn.
  _endTurnAbort() {
    if (this._turnAbort) {
      try { this._turnAbort.abort() } catch { /* noop */ }
      this._turnAbort = null
    }
  }

  _maybeDequeue() {
    if (this._processReady && !this._isBusy && !this._stopIdHolds?.size && !this.hasDequeueInFlight && !this._destroying && this._outgoingQueue.length) {
      this.dequeueNextOutgoing()
    }
  }

  // Basic result-timeout so a wedged turn can't hang busy forever. Reset on
  // every notification (progress), cleared on turn end.
  _armResultTimeout() {
    this._clearResultTimeout()
    this._resultTimeout = setTimeout(() => {
      ;(this._log || log).warn(`codex app-server turn result timeout (msg=${this._currentMessageId})`)
      this._failTurn('Codex turn timed out with no result')
    }, this._resultTimeoutMs)
    if (typeof this._resultTimeout.unref === 'function') this._resultTimeout.unref()
  }

  _resetResultTimeout() {
    if (this._activeTurn) this._armResultTimeout()
  }

  _clearResultTimeout() {
    if (this._resultTimeout) { clearTimeout(this._resultTimeout); this._resultTimeout = null }
  }

  // #6629 — bounded reconnect watchdog. Armed when #6623 keeps a turn open on a
  // transient response-stream reconnect; unlike the result timeout it is NOT
  // paused by a pending permission, so a codex that wedges mid-reconnect (never
  // recovers, never emits its terminal give-up) still reconciles the stale
  // working state promptly. Re-armed (clear + set) on each reconnect tick so
  // codex's legit multi-attempt retry burst doesn't trip it — it only fires
  // after a full window of silence following the last thing codex said. Disarmed
  // by any genuine forward-progress notification (recovery) and on turn teardown.
  _armReconnectWatchdog() {
    this._clearReconnectWatchdog()
    this._reconnectWatchdog = setTimeout(() => {
      this._reconnectWatchdog = null
      if (!this._activeTurn) return
      // #6629 — INTENTIONAL that this fires even while a permission prompt is
      // pending. The watchdog only arms on a genuine disconnect and is disarmed by
      // ANY forward-progress notification, so reaching this callback means codex
      // emitted no ticks and made no progress for the full window — the response
      // stream is genuinely wedged and the turn cannot complete regardless of the
      // pending approval. Failing cleanly (deny the pending approval via
      // _endTurnAbort + surface a recoverable stall) is the actionable outcome;
      // deliberately NOT firing during a pending permission would just restore the
      // #6629 indefinite-stale-state bug (the paused result timeout is exactly what
      // this watchdog exists to backstop). The user can retry to continue.
      ;(this._log || log).warn(`codex app-server response stream did not recover within ${RECONNECT_WATCHDOG_MS}ms — reconciling stale working state (#6629)`)
      this._failTurn('Codex response stream disconnected and did not recover — the turn was stopped. Retry to continue.', { code: 'stream_stall' })
    }, RECONNECT_WATCHDOG_MS)
    if (typeof this._reconnectWatchdog.unref === 'function') this._reconnectWatchdog.unref()
  }

  _clearReconnectWatchdog() {
    if (this._reconnectWatchdog) { clearTimeout(this._reconnectWatchdog); this._reconnectWatchdog = null }
  }

  // #6856 — one-shot HARD CAP on the transient-reconnect-suppressed state. Armed
  // ONCE on entering suppression; the `if (this._reconnectDeadline) return` guard
  // is load-bearing — a subsequent reconnect tick must NOT push the deadline out
  // (that re-arming is exactly the #6854 gap this closes). It is a strictly-shorter
  // bound than the 30-min result timeout and independent of the #6629 silence
  // watchdog (which keeps sliding forward on every tick). Cleared on genuine
  // forward progress or turn teardown. Routes through the injectable timer seam so
  // it is hermetically testable, and unref's the handle so a bare test/CI run
  // self-exits with no leaked timer (#6933).
  _armReconnectDeadline() {
    if (this._reconnectDeadline) return // already suppressed — do NOT extend the deadline
    this._reconnectDeadline = this._setTimer(() => {
      this._reconnectDeadline = null
      if (!this._activeTurn) return
      const secs = Math.round(this._reconnectDeadlineMs / 1000)
      ;(this._log || log).warn(`codex app-server reconnect exceeded ${secs}s without recovery — failing the turn (#6856)`)
      this._failTurn(`Codex reconnect exceeded ${secs}s without recovery — the turn was stopped. Retry to continue.`, { code: 'stream_stall' })
    }, this._reconnectDeadlineMs)
    if (this._reconnectDeadline && typeof this._reconnectDeadline.unref === 'function') this._reconnectDeadline.unref()
  }

  _clearReconnectDeadline() {
    if (this._reconnectDeadline) { this._clearTimer(this._reconnectDeadline); this._reconnectDeadline = null }
  }

  // ------------------------------------------------------------------
  // Server → client requests (approvals) — routed into the permission pipeline
  // ------------------------------------------------------------------

  // Codex asks before running a command / editing a file (approvalPolicy
  // 'on-request'). All three approval families route through the PermissionManager:
  // command/file as decision enums, and the scope-escalation variant as a
  // permission-grant prompt (#6610). See docs/design/codex-permission-model.md.
  _onServerRequest({ id, method, params }) {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      this._routeApproval(id, method, params)
      return
    }
    if (method === 'item/permissions/requestApproval') {
      // Scope-escalation: codex wants BROADER permissions than its sandbox. Surface
      // it through the permission pipeline as a distinctly-worded prompt (#6610).
      this._routePermissionsApproval(id, params)
      return
    }
    if (method === 'mcpServer/elicitation/request') {
      // A codex MCP server (connector, e.g. GitHub) is eliciting the user — most
      // commonly a write/action confirmation. Previously this fell through to the
      // -32601 decline below, so the connector approval was silently rejected and
      // "missed" (#6635). Surface it as an accept/decline prompt. NOTE: structured
      // form-content collection and interactive url-mode flows are a follow-up —
      // accept currently answers with the action only, no `content`.
      this._routeMcpElicitation(id, params)
      return
    }
    if (method === 'item/tool/requestUserInput') {
      // #9533: codex is asking the user a question. Surface it as a Chroxy
      // question card (the same AskUserQuestion flow SDK sessions use) and answer
      // the RPC with what the user picked or typed. Was declined with -32601, so
      // the question only ever reached the user as end-of-turn text.
      this._routeUserInput(id, params)
      return
    }
    ;(this._log || log).warn(`codex app-server: unsupported serverRequest ${method} — declining`)
    this._client?.respondError(id, -32601, 'unsupported request')
  }

  // Bridge one codex approval RPC → a Chroxy permission_request and back. Mirrors
  // SdkSession's canUseTool: handlePermission emits permission_request, resolves
  // when the user answers (or on rule/mode short-circuit, timeout, or abort), and
  // we answer codex with the decision enum that matches THIS approval family.
  async _routeApproval(rpcId, method, params) {
    const { tool, input } = this._describeApproval(method, params)
    let result
    try {
      // Pass a sentinel `suggestions` entry so an "Allow always" response sets
      // `updatedPermissions` on the result (respondToPermission only echoes it
      // when suggestions were provided) — that's how we detect a SESSION grant
      // and answer codex with acceptForSession/approved_for_session. The sentinel
      // is never persisted (no SDK behind this path); it's a local marker only.
      const suggestions = [{ codexApproval: method }]
      result = await this._permissions.handlePermission(tool, input, this._turnAbort?.signal, this.permissionMode, suggestions)
    } catch (err) {
      result = { behavior: 'deny', message: err?.message || 'permission error' }
    }
    const allow = result?.behavior === 'allow'
    const session = allow && !!result?.updatedPermissions // "always allow" → session grant
    this._client?.respond(rpcId, this._codexDecision(method, allow, session))
  }

  // Map a codex approval request into the (tool, input) shape PermissionManager
  // renders. `description`/`command`/`file_path` drive the human-facing prompt.
  _describeApproval(method, params) {
    if (method === 'item/fileChange/requestApproval') {
      // #6638: the approval params carry no diff, so correlate to the fileChange
      // item's cached changes (same itemId) and surface WHAT changes — a paths
      // summary in the description (visible with no client change) + the raw
      // changes for a client that renders a diff.
      const changes = params?.itemId != null ? this._pendingFileChanges.get(params.itemId) ?? null : null
      const summary = this._summarizeFileChanges(changes)
      const description = summary
        ? (params?.reason ? `${params.reason} — ${summary}` : `Apply changes: ${summary}`)
        : (params?.reason || 'Apply file changes')
      return {
        tool: 'apply_patch',
        input: { description, file_path: params?.grantRoot, changes },
      }
    }
    // item/commandExecution/requestApproval
    return {
      tool: 'shell',
      // Always give the prompt a non-empty description so a null/blank command
      // can't render an empty approval prompt (#6611 review nitpick).
      input: { command: params?.command, cwd: params?.cwd, description: params?.reason || params?.command || 'Run a shell command' },
    }
  }

  // #6638: summarize a fileChange `changes` array (FileUpdateChange[] =
  // { path, kind, diff }) into a paths line for the approval prompt, e.g.
  // "2 files: src/a.js, src/b.js". Caps the list (+N more) so it stays bounded
  // for the ≤200-char prompt. Returns null when there's nothing to summarize.
  _summarizeFileChanges(changes) {
    if (!Array.isArray(changes) || changes.length === 0) return null
    const MAX = 3
    const paths = changes.map((c) => (c && typeof c.path === 'string' ? c.path : null)).filter(Boolean)
    if (paths.length === 0) return `${changes.length} file change(s)`
    const shown = paths.slice(0, MAX)
    const extra = paths.length - shown.length
    const list = shown.join(', ') + (extra > 0 ? `, +${extra} more` : '')
    return `${paths.length} file${paths.length === 1 ? '' : 's'}: ${list}`
  }

  // The two approval families use DIFFERENT decision vocabularies (from the
  // app-server JSON schema): fileChange → ReviewDecision, commandExecution →
  // CommandExecutionApprovalDecision.
  _codexDecision(method, allow, session) {
    if (method === 'item/fileChange/requestApproval') {
      if (!allow) return { decision: 'denied' }
      return { decision: session ? 'approved_for_session' : 'approved' }
    }
    if (!allow) return { decision: 'decline' }
    return { decision: session ? 'acceptForSession' : 'accept' }
  }

  // #6610: codex's THIRD approval family — item/permissions/requestApproval — is a
  // scope-escalation (it wants broader filesystem/network access than its sandbox).
  // Unlike the command/file families the response is a permission-GRANT object
  // (PermissionsRequestApprovalResponse: { permissions, scope?, strictAutoReview? }),
  // not a decision enum, so it needs its own routing + response mapping. It still
  // flows through the same PermissionManager prompt (a distinctly-worded request),
  // so existing clients render + answer it with the normal allow/deny UI.
  async _routePermissionsApproval(rpcId, params) {
    let result
    try {
      const input = {
        description: this._describePermissionsRequest(params),
        // Structured detail for any client that wants to render the exact scope.
        requestedPermissions: params?.permissions ?? null,
      }
      // Sentinel suggestion → respondToPermission echoes updatedPermissions on an
      // "always allow", which we read as a SESSION-scoped grant (mirrors _routeApproval).
      const suggestions = [{ codexApproval: 'item/permissions/requestApproval' }]
      result = await this._permissions.handlePermission('request_permissions', input, this._turnAbort?.signal, this.permissionMode, suggestions)
    } catch (err) {
      result = { behavior: 'deny', message: err?.message || 'permission error' }
    }
    const allow = result?.behavior === 'allow'
    const session = allow && !!result?.updatedPermissions
    this._client?.respond(rpcId, this._codexPermissionsGrant(allow, session, params?.permissions))
  }

  // Build the PermissionsRequestApprovalResponse. Approve → grant EXACTLY what codex
  // requested. RequestPermissionProfile and GrantedPermissionProfile share the same
  // {fileSystem?, network?} shape (the request is even additionalProperties:false), so
  // we reconstruct the grant from those two known fields rather than echoing the raw
  // request object: that grants precisely the requested scope while making a malformed
  // frame (an array — typeof [] === 'object' — or any unexpected key) structurally
  // unable to reach the wire and wedge the turn (#6612). Scope 'session' for an
  // "always allow" else 'turn'. Deny → an empty `permissions` object with `scope`
  // OMITTED (an explicit 'none' is an invalid PermissionGrantScope enum and wedges
  // the turn — #6612).
  _codexPermissionsGrant(allow, session, requestedPermissions) {
    if (!allow) return { permissions: {} }
    const src = requestedPermissions && typeof requestedPermissions === 'object' && !Array.isArray(requestedPermissions)
      ? requestedPermissions
      : {}
    const permissions = {}
    if (src.fileSystem !== undefined) permissions.fileSystem = src.fileSystem
    if (src.network !== undefined) permissions.network = src.network
    return { permissions, scope: session ? 'session' : 'turn' }
  }

  // Human-readable summary of the requested scope for the approval prompt, so the
  // operator sees WHAT codex wants to broaden before granting it. The prompt is
  // truncated to 200 chars downstream, so cap each list to a few entries + a
  // "+N more" tail (keeps the most-load-bearing detail — including the trailing
  // "network access" — from being sliced off) and stringify every path defensively.
  _describePermissionsRequest(params) {
    const MAX_ENTRIES = 3
    const summarize = (arr, render) => {
      const shown = arr.slice(0, MAX_ENTRIES).map(render)
      const extra = arr.length - shown.length
      return extra > 0 ? [...shown, `+${extra} more`] : shown
    }
    const parts = []
    const fs = params?.permissions?.fileSystem
    if (fs && typeof fs === 'object') {
      const entries = Array.isArray(fs.entries) ? fs.entries : []
      for (const p of summarize(entries, (e) => {
        const path = e?.path?.path ?? e?.path?.pattern ?? e?.path?.value?.kind ?? 'a path'
        return `filesystem ${e?.access ?? 'access'} → ${String(path)}`
      })) parts.push(p)
      if (Array.isArray(fs.read) && fs.read.length) parts.push(`filesystem read: ${summarize(fs.read, String).join(', ')}`)
      if (Array.isArray(fs.write) && fs.write.length) parts.push(`filesystem write: ${summarize(fs.write, String).join(', ')}`)
    }
    if (params?.permissions?.network?.enabled) parts.push('network access')
    const scope = parts.length ? parts.join('; ') : 'broader permissions'
    const reason = typeof params?.reason === 'string' && params.reason.trim()
      ? ` — ${params.reason.trim()}`
      : ''
    return `Codex is requesting to broaden its sandbox permissions${reason}: ${scope}`
  }

  // #6635: an MCP server (connector) is eliciting the user. Surface it as an
  // accept/decline prompt through the permission pipeline (was silently declined
  // with -32601, so a GitHub-connector write approval was "missed" and the tool
  // call rejected). The elicitation response is { action: accept|decline|cancel,
  // content? }; we answer with the action only — structured `content` collection
  // (form / openai/form modes) and interactive url-mode flows are a follow-up.
  async _routeMcpElicitation(rpcId, params) {
    let result
    try {
      const input = {
        description: this._describeMcpElicitation(params),
        serverName: params?.serverName ?? null,
        mode: params?.mode ?? null,
        // Surfaced so the client can show a url-mode elicitation's link.
        url: typeof params?.url === 'string' ? params.url : null,
        message: typeof params?.message === 'string' ? params.message : null,
      }
      // The sentinel is inert for this tool (unlike command/file/escalation, we
      // don't read updatedPermissions): an elicitation "allow" is a one-shot
      // accept, never a persisted rule — kept only for handlePermission symmetry.
      const suggestions = [{ codexApproval: 'mcpServer/elicitation/request' }]
      result = await this._permissions.handlePermission('mcp_elicitation', input, this._turnAbort?.signal, this.permissionMode, suggestions)
    } catch (err) {
      result = { behavior: 'deny', message: err?.message || 'permission error' }
    }
    const allow = result?.behavior === 'allow'
    // #6635: we can't collect structured `content` yet (#6684), so a form-mode
    // elicitation that REQUIRES fields is DECLINED even on allow — an action-only
    // accept could make the connector act on empty/default params the user never
    // saw. Confirmation-style (no required fields) + url-mode accept normally; a
    // decline is always the safe status quo (matches the pre-#6635 -32601 outcome).
    const action = allow && !this._elicitationRequiresContent(params) ? 'accept' : 'decline'
    this._client?.respond(rpcId, { action })
  }

  // #9533: bridge `item/tool/requestUserInput` (ToolRequestUserInputParams:
  // questions[] of { id, header, question, isOther, isSecret, options[]|null })
  // into PermissionManager's AskUserQuestion flow, which emits `user_question`
  // and resolves when the user answers, the turn is stopped or the question times
  // out. The response is ToolRequestUserInputResponse:
  // { answers: { [questionId]: { answers: string[] } } }.
  //
  // Each question is asked as its OWN card, one after another. The clients'
  // single-question card takes free text (a question with no options) and the
  // typed text of an Other answer; their multi-question form does neither, so a
  // codex question with no options could not be answered there and an Other
  // pick would come back as the client's internal sentinel.
  //
  // A secret question is refused rather than shown: the card, its answer and the
  // session's history are not a place for a password. Anything that ends a
  // question without an answer (Stop, timeout, a newer question) is a JSON-RPC
  // error, so codex sees the tool call fail instead of an empty answer it could
  // mistake for the user's choice.
  async _routeUserInput(rpcId, params) {
    const raw = Array.isArray(params?.questions) ? params.questions.filter((q) => q && typeof q === 'object') : []
    if (raw.length === 0) {
      this._client?.respondError(rpcId, -32602, 'requestUserInput carried no questions')
      return
    }
    if (raw.some((q) => q.isSecret === true)) {
      ;(this._log || log).warn('codex app-server: secret requestUserInput is not shown in Chroxy — declining (#9533)')
      this._client?.respondError(rpcId, -32000, 'Secret input cannot be collected through Chroxy; ask the user to provide it another way.')
      return
    }
    const sourceToolUseId = typeof params?.itemId === 'string' && params.itemId ? params.itemId : undefined
    // The turn this request belongs to. Stop and destroy both end it through
    // `_endTurnAbort()`, which aborts this controller. A Stop that lands
    // BETWEEN two questions finds nothing pending to deny, so check here before
    // every card and before answering: a later question must not open on a
    // stopped turn. Handing the aborted signal on is not enough by itself,
    // because PermissionManager's abort listener never fires for a signal that
    // was already aborted when it was added.
    const signal = this._turnAbort?.signal
    const stillLive = () => signal?.aborted !== true
    const answers = {}
    for (const [i, q] of raw.entries()) {
      if (!stillLive()) {
        this._client?.respondError(rpcId, -32000, 'Cancelled')
        return
      }
      const text = (typeof q.question === 'string' && q.question.trim()) || (typeof q.header === 'string' && q.header.trim()) || `Question ${i + 1}`
      const options = Array.isArray(q.options)
        ? q.options
          .filter((o) => o && typeof o.label === 'string' && o.label.length > 0)
          .map((o) => ({ label: o.label, ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}) }))
        : []
      const question = { question: text, ...(typeof q.header === 'string' && q.header ? { header: q.header } : {}), options, multiSelect: false }
      let result
      try {
        result = await this._permissions.handlePermission('AskUserQuestion', { questions: [question] }, signal, this.permissionMode, undefined /* suggestions */, sourceToolUseId)
      } catch (err) {
        result = { behavior: 'deny', message: err?.message || 'question error' }
      }
      if (result?.behavior !== 'allow') {
        this._client?.respondError(rpcId, -32000, result?.message || 'The user did not answer')
        return
      }
      const value = result.updatedInput?.answers?.[text]
      // An unresolved Other pick (a client that sent its sentinel instead of the
      // typed text) is not an answer the agent should act on.
      if (typeof value !== 'string' || value.length === 0 || value === OTHER_SENTINEL) {
        this._client?.respondError(rpcId, -32000, 'The user did not give an answer')
        return
      }
      answers[typeof q.id === 'string' && q.id ? q.id : `q${i}`] = { answers: [value] }
    }
    if (!stillLive()) {
      this._client?.respondError(rpcId, -32000, 'Cancelled')
      return
    }
    this._client?.respond(rpcId, { answers })
  }

  // True when accepting would need structured `content` we can't yet collect:
  // `openai/form` (freeform content) or a `form` whose schema declares required
  // properties. `url`-mode and content-less confirmation forms return false.
  _elicitationRequiresContent(params) {
    const mode = params?.mode
    if (mode === 'openai/form') return true
    if (mode !== 'form') return false
    const required = params?.requestedSchema?.required
    return Array.isArray(required) && required.length > 0
  }

  // Human-readable elicitation prompt: which connector is asking, and what for.
  _describeMcpElicitation(params) {
    const server = typeof params?.serverName === 'string' && params.serverName.trim()
      ? params.serverName.trim()
      : 'an MCP connector'
    const msg = typeof params?.message === 'string' && params.message.trim() ? params.message.trim() : ''
    const url = params?.mode === 'url' && typeof params?.url === 'string' && params.url.trim()
      ? ` (opens ${params.url.trim()})`
      : ''
    // Build the two shapes explicitly rather than post-cleaning whitespace: with a
    // message → `connector "x" asks: <msg>`, without → `connector "x": is requesting…`.
    return msg
      ? `Codex connector "${server}" asks: ${msg}${url}`
      : `Codex connector "${server}": is requesting your input${url}`
  }

  // #8619: `on-request` in EVERY mode, Auto included. codex's own `never`
  // policy would emit no approval RPC, which is exactly the seam Chroxy's
  // protected-path / secret-read floor needs (#7825) — so Auto never maps to
  // it. Under Auto the PermissionManager's auto-mode path answers each request
  // without a prompt unless the floor reserves it for a human, which is the
  // same floor coverage Approve and Accept Edits have. What no mode covers is
  // an action the native sandbox already authorizes: codex runs those without
  // any RPC, in Auto as in Approve.
  _approvalPolicy() {
    return 'on-request'
  }

  // #9532: who reviews an approval request. Always `user`, i.e. the client,
  // which is Chroxy. A user's `~/.codex/config.toml` may set
  // `approvals_reviewer = "auto_review"`; codex then hands every escalation to
  // its own reviewer subagent and never sends Chroxy a requestApproval RPC, so
  // the phone never hears about it and the permission floor never sees it.
  // Pinned on thread/start and on every turn/start, so nothing the config says
  // and no mode switch can move it.
  //
  // Auto is no exception. Auto is Chroxy's own unattended answer: the
  // PermissionManager decides each request, and the floor (#7825) still
  // reserves protected paths for a human. Letting codex's reviewer decide
  // instead would skip that floor, which is exactly what #8619 kept Auto from
  // doing. The native-resume contract (codex-native-resume.js) already
  // requires `user` for the same reason.
  _approvalsReviewer() {
    return 'user'
  }

  // In-process permission responses (capabilities.inProcessPermissions) — thin
  // delegators to the PermissionManager, mirroring SdkSession.
  respondToPermission(requestId, decision, editedInput, reason, scope, resolvedBy) {
    return this._permissions.respondToPermission(requestId, decision, editedInput, reason, scope, resolvedBy)
  }

  respondToQuestion(text, answers, toolUseId, opts) {
    // #8460: same shared manager, same id check as SDK/BYOK. #9531: opts as there.
    return this._permissions.respondToQuestion(text, answers, toolUseId, opts)
  }

  // #6829 — permission-rule accessors, mirroring SdkSession/ByokSession. Codex's
  // PermissionManager already owns a rule store (seeded per-cwd in the ctor), but
  // without these thin wrappers a codex session's rules were invisible on the
  // wire: the `permission_rules_updated` broadcast (settings-handlers.js) and the
  // ws-history reconnect replay (ws-history.js) both gate on `getPermissionRules`
  // / `getPersistentPermissionRules`, and the projectRules re-seed calls
  // `setPersistentPermissionRules` — so on codex an allowAlways persisted at the
  // enforcement layer but never broadcast, replayed, or re-seeded. Session-rule
  // MUTATION (`setPermissionRules`) is intentionally NOT exposed so codex keeps
  // advertising `sessionRules:false` in the provider picker (providers.js derives
  // the capability from `setPermissionRules` presence); only the durable
  // project-rule read/replay surface is wired.

  /** Current session-scoped permission rules. Delegates to PermissionManager. */
  getPermissionRules() {
    if (typeof this._permissions.getRules === 'function') {
      return this._permissions.getRules()
    }
    return []
  }

  /**
   * #6771/#6829 — durable (project-scoped) permission rules applied to this
   * session, tagged `persist:'project'`. Delegates to PermissionManager.
   */
  getPersistentPermissionRules() {
    if (typeof this._permissions.getPersistentRules === 'function') {
      return this._permissions.getPersistentRules()
    }
    return []
  }

  /**
   * #6771/#6829 — re-seed this session's in-memory durable rule set (no persist;
   * the caller owns the store write). Delegates to PermissionManager.
   */
  setPersistentPermissionRules(rules) {
    if (typeof this._permissions.setPersistentRules === 'function') {
      this._permissions.setPersistentRules(rules)
    }
  }

  // A permission prompt can outlast the result timeout while it waits on a human;
  // pause the timer on request, re-arm it once the decision lands (#3920 pattern).
  _pauseResultTimeoutForPermission() { this._clearResultTimeout() }
  _resumeResultTimeoutForPermission() { if (this._activeTurn) this._armResultTimeout() }

  _onClientExit({ code, signal, error }) {
    if (this._destroying) return
    const detail = error ? error.message : `code=${code}${signal ? ` signal=${signal}` : ''}`
    ;(this._log || log).warn(`codex app-server exited unexpectedly (${detail})`)
    this._processReady = false
    this._releaseAllStopIdHolds()
    // Close startup input admission before any terminal event can reenter
    // sendMessage. Keep whether the held-input startup notice is still owed.
    const wasStarting = this._starting
    this._starting = false
    // #6708 — app-server has no respawn, so an unexpected exit IS the terminal
    // signal. If the child died because its binary was quarantined/removed out
    // from under the running daemon, name the cause + fix instead of a bare
    // "exited (spawn … ENOENT)". Only relabels when the binary is unhealthy.
    const labeled = labelBinarySpawnFailure({
      attemptedPath: error?.path || this._spawnedBinary,
      binary: 'codex',
      prefix: 'Codex app-server exited',
    })
    const message = labeled || `Codex app-server exited (${detail})`
    if (this._activeTurn) this._failTurn(message)
    else this.emit('error', { message, recoverable: true })
    // Readiness is terminal after exit: report the failed turn before cancelling
    // follow-ups that the guarded drain can no longer dispatch. Include items
    // shifted by an earlier terminal error: destroy may run before their tick.
    const cleared = this.clearOutgoingQueue({ reason: 'cancelled', includeDeferred: true })
    if (wasStarting && cleared > 0) {
      // The exit owns this clear, so start()'s later catch has no held items
      // left to announce. Emit its notice now, while listeners are still live.
      this.emit('error', {
        message: `Message not sent: the Codex app-server failed to start (${message})`,
        recoverable: false,
      })
    }
  }

  // ------------------------------------------------------------------
  // Interrupt / teardown
  // ------------------------------------------------------------------

  async interrupt() {
    this._activeTurn?.settleAdmission?.({
      status: 'uncertain', delivery: 'unknown', retrySafe: false,
      reason: 'stopped_before_ack', message: 'The turn was stopped before the provider confirmed it started.',
    })
    this.clearOutgoingQueue()
    // A repeat Stop after an unnamed turn ended can still clear queued input.
    // Only an active turn can consume the marker before the next turn fails.
    if (this._activeTurn) this.markIntentionalStop()
    this._noteTurnStopRequested() // #9241: so a `turn/completed{interrupted}` takes the Stop path
    // Stop must not wait on a prompt: abort this turn's approval scope so a
    // pending permission_request resolves (deny → decline) immediately, instead
    // of leaving the turn wedged until the 5-min timeout (#6611 review).
    this._endTurnAbort()
    const interruptId = this._activeTurn?.turnId ?? this._activeTurn?.startedTurnId
    if (this._activeTurn && !interruptId) {
      this._activeTurn.stopRequested = true
      this._holdStoppedTurnId(this._activeTurn)
      this._failTurn('Turn stopped before the provider confirmed its identity')
      return
    }
    if (this._client && interruptId) {
      await this._requestTurnInterrupt(interruptId, { explicit: true })
    }
  }

  // #3729 panic button: a switch to Auto drains the prompts already pending
  // as allow. `autoAllowPending` leaves a floored prompt and a sandbox-scope
  // escalation (`request_permissions`, NOT_DELEGABLE_TOOLS — #7975) pending for
  // a human, and `approvalPolicy` stays `on-request` after the switch (#8619).
  _onPermissionModeChanged(mode) {
    if (mode === 'auto') this._permissions.autoAllowPending()
    // #8744: a restorable session moved into a mode restore refuses says so, once.
    if (this._nativeLocator) this._noteUnsupportedMode()
  }

  /**
   * Base dir the per-session materialized-attachment dirs live under
   * (#7373). Named once so `_buildTurnInput()`'s lazy creation and the boot
   * sweep cannot drift onto two different paths. Mirrors
   * `CliSession.PERMISSION_MODE_SIDECAR_BASE` and `ClaudeTuiSession.SINK_BASE`.
   */
  static get ATTACH_BASE() { return join(tmpdir(), 'chroxy-codex-attach') }

  /**
   * #7373 — boot-time sweep of materialized-attachment dirs orphaned by a
   * crash. destroy() removes a session's own dir, but a SIGKILL leaks it, so
   * a long-lived host accumulates one per crashed session that ever
   * materialized a binary attachment. Same ownership rule and implementation
   * as the claude-tui sink sweep and the claude-cli sidecar sweep — only
   * dirs whose `owner.pid` is DEAD are removed, so a live daemon's dirs
   * (including this one's) are kept and the sweep is safe to run
   * unconditionally at boot.
   *
   * @param {object} [logger] - logger with info/warn (defaults to module log)
   * @returns {{swept:number, kept:number}}
   */
  static sweepStaleAttachDirs(logger = log) {
    return sweepStaleOwnedDirs(CodexAppServerSession.ATTACH_BASE, {
      logger,
      label: 'codex attach',
    })
  }

  async destroy() {
    this._destroying = true
    this._turnInterruptRequests.clear()
    this._releaseAllStopIdHolds()
    this._activeTurn?.settleAdmission?.()
    this._starting = false
    this.clearOutgoingQueue({ emit: false })
    this._clearIntentionalStop()
    this._clearResultTimeout()
    this._clearReconnectWatchdog() // #6629 — never leave the reconnect timer armed past teardown
    this._clearReconnectDeadline() // #6856 — never leave the suppression deadline armed past teardown
    this._endTurnAbort() // resolve any in-flight approval as a deny before teardown
    try { this._permissions?.destroy() } catch { /* noop */ }
    // #6609 — drop the materialized-attachment temp dir.
    if (this._attachDir) { try { rmSync(this._attachDir, { recursive: true, force: true }) } catch { /* noop */ } this._attachDir = null }
    try { this._client?.kill() } catch { /* already gone */ }
    this._client = null
    this._activeTurn = null
    this._clearMessageState()
    this._destroyPendingBackgroundShells()
    this._processReady = false
    this.removeAllListeners()
  }
}
