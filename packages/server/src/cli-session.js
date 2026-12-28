import { assistantResponseText, sdkDeclarationEligible } from './assistant-response.js'
import { spawn } from 'child_process'
import { stillAuthorized } from './connection-authority.js'
import { createInterface } from 'readline'
import { randomBytes, randomUUID } from 'crypto'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { normalizeSdkModelUsage } from './usage-normalize.js'
import { tmpdir } from 'os'
import { claudeConfigDir } from './utils/claude-config-dir.js'
import { claudeSettingSourcesValueFor, projectSettingsAllowedAsync, projectSettingsDecidedWithoutScan } from './claude-setting-sources.js'
import { join } from 'path'
import { createPermissionHookManager } from './permission-hook.js'
import { guardChildStreams } from './child-stream-guard.js'
import { BaseSession, buildBaseSessionOpts, reportInputAdmission, spawnRefusalAdmission } from './base-session.js'
import { buildContentBlocks } from './content-blocks.js'
import { ALLOWED_MODEL_IDS } from './models.js'
import { CLAUDE_FALLBACK_MODELS, claudeModelMetadata } from './claude-model-catalog.js'
import { forceKill, killProcessTree, killRecordedTree, recordProcessTree } from './platform.js'
import { MessageTransformPipeline } from './message-transform.js'
import { emitToolResults } from './tool-result.js'
import { buildToolStartData, extractToolInputSemantics, parseCompactBoundaryMeta, formatCompactBoundaryContent, formatStatusContent } from './claude-stream-parser.js'
import { ThinkingStreams } from './thinking-stream.js'
import { CLAUDE_BINARY_CANDIDATES, resolveClaudeBinary } from './utils/claude-binary.js'
import { labelBinarySpawnFailure } from './utils/verify-binary.js'
import { prepareSpawn } from './utils/win-spawn.js'
import { CLAUDE_CLI_CUSTOMIZATION } from './provider-customization.js'
import { buildSpawnEnv } from './utils/spawn-env.js'
import { RespawnRateLimiter } from './utils/respawn-rate-limiter.js'
import { assertSafeArgvValue } from './utils/argv-safety.js'
import { writePermissionModeSidecarAtomic } from './utils/permission-mode-sidecar.js'
import { freeformAnswerText } from './utils/freeform-answer.js'
import { sweepStaleOwnedDirs, ensureOwnedBaseDir, OWNER_PID_FILE } from './utils/stale-session-dirs.js'
import { createLogger, loggerForSession } from './logger.js'
import { formatIdleDuration } from './session-timeout-manager.js'
import { BILLING_CLASSES, isProgrammaticCreditEra } from './billing-class.js'
import { turnOutcomeField, outcomeFromSdkResult } from './turn-outcome.js'
import { CLAUDE_LOGIN_COMMAND } from './utils/claude-login-command.js'
import { CLAUDE_LOGIN_KINDS, apiKeyLoginAuth, getClaudeLoginKind, refreshClaudeLoginKind } from './claude-login-kind.js'

const log = createLogger('cli-session')

// Default max accumulated size for tool_use input_json_delta chunks (~256KB)
const DEFAULT_MAX_TOOL_INPUT_LENGTH = 262144

/**
 * Patterns the claude CLI emits on stderr when `--resume <id>` fails because
 * the conversation id is unknown locally (e.g. the operator wiped
 * `~/.claude/projects/` between chroxy boots, or restored a state file from a
 * different machine). Matched case-insensitively against each buffered stderr
 * line; one match is enough to classify the failure as `resume_unknown` and
 * trigger the one-shot fresh-conversation fallback in #4929.
 *
 * Kept as an exported constant so the regression test can pin both the
 * detection contract AND the exact strings without re-implementing the matcher.
 * If claude CLI ever changes its wording, the test will fail loudly here
 * rather than silently regressing back into the "exited unexpectedly" respawn
 * loop reported in #4929.
 *
 * #4950 — the original seventh pattern `/resume.*failed/i` was too loose:
 * unrelated stderr like "tool resume failed" or "user wanted to resume after
 * the failed sync" would falsely classify as resume_unknown and wipe
 * `_sessionId` mid-conversation. The three replacement patterns require both
 * the resume verb AND a session/conversation/id keyword nearby, so a tool-side
 * failure that happens to log "resume failed" in isolation no longer triggers
 * a phantom `_sessionId` wipe.
 */
export const RESUME_UNKNOWN_STDERR_PATTERNS = [
  /no conversation found/i,
  /conversation.*not.*found/i,
  /session.*not.*found/i,
  /no such conversation/i,
  /unknown session/i,
  /could not find session/i,
  // #4950 — tightened replacements for the dropped `/resume.*failed/i`. Each
  // requires the resume verb to co-occur with session/conversation/id so the
  // matcher stays scoped to the --resume-id failure mode it was designed for.
  //
  // #4968 — `id` is anchored with \b so it doesn't bleed into substrings of
  // unrelated words (invalid, considered, avoided, widget, mid, kid, …). The
  // long tokens `session` and `conversation` don't need anchoring.
  //
  // #4969 — `resum(e|ing)` covers the gerund form claude CLI may emit
  // ("Error resuming session abc-123"). Original `resume.*` patterns missed
  // the gerund and silently fell through to the generic "exited unexpectedly"
  // respawn loop reported in #4929.
  /resum(e|ing).*(fail|error).*(session|conversation|\bid\b)/i,
  /resum(e|ing).*(session|conversation|\bid\b).*(fail|error)/i,
  /(fail|error|could not|unable to|cannot).*resum(e|ing).*(session|conversation|\bid\b)/i,
]

/**
 * Inspect a buffered stderr line set and return true if any line matches a
 * known "unknown resume id" pattern. Pure helper — exported so the test suite
 * can pin the matcher behavior without spawning a child process.
 *
 * @param {string[]} stderrLines
 * @returns {boolean}
 */
export function stderrIndicatesUnknownResume(stderrLines) {
  if (!Array.isArray(stderrLines) || stderrLines.length === 0) return false
  for (const line of stderrLines) {
    if (typeof line !== 'string' || !line) continue
    for (const pattern of RESUME_UNKNOWN_STDERR_PATTERNS) {
      if (pattern.test(line)) return true
    }
  }
  return false
}

// #7847: the canonical rejection with every space removed, followed by the session UUID.
export const COMPACTED_UNKNOWN_RESUME_PATTERN =
  /noconversationfoundwithsessionid:?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * Cursor-positioned TUI rendering of claude's unknown-resume rejection can reach
 * the PTY tail as several fragments with the inter-word spaces removed
 * (`Noconvers` / `ation` / `foundwith` / `session` / `ID:<uuid>`, #7847), so
 * neither a single line nor a space-joined adjacent pair matches the
 * per-line patterns above. This tests a whitespace-compacted join of up to
 * `windowLines` consecutive lines against the canonical rejection ONLY: the full
 * phrase "No conversation found with session ID:" followed by a UUID. The UUID
 * anchor keeps it narrow — transcript text that merely discusses resume or
 * session errors has no such phrase+id shape and never matches.
 *
 * The window is 10 lines: the five phrase fragments plus a UUID that may itself
 * wrap across several rows at the narrowest widths.
 *
 * @param {string[]} lines
 * @param {number} [windowLines=10]
 * @returns {boolean}
 */
export function stderrIndicatesUnknownResumeCompacted(lines, windowLines = 10) {
  if (!Array.isArray(lines) || lines.length === 0) return false
  const compact = lines.map((l) => (typeof l === 'string' ? l.replace(/\s+/g, '') : ''))
  for (let i = 0; i < compact.length; i++) {
    const joined = compact.slice(i, i + windowLines).join('')
    if (COMPACTED_UNKNOWN_RESUME_PATTERN.test(joined)) return true
  }
  return false
}

/**
 * Build the argv passed to `claude -p --input-format stream-json …`.
 *
 * Extracted so #4887 has a single, pure place to assert the resume contract.
 * Mirrors the historical inline build in `start()` exactly — same arg order,
 * same flag spellings — plus an optional `--resume <id>` segment when a prior
 * `_sessionId` is known.
 *
 * Resume invariants (#4887):
 *   - A fresh session (no `_sessionId` yet) omits `--resume`. claude CLI
 *     allocates a brand-new conversation on first init.
 *   - A respawn (model switch, perm-mode flip, crash) or a server-restart
 *     restore call MUST include `--resume <id>`. Without it, the new
 *     subprocess inherits the chroxy-side history ring buffer (replayed to
 *     the dashboard) but the model itself starts cold mid-conversation —
 *     the failure mode reported in #4887.
 *
 * @param {object} opts
 * @param {string|null} opts.model
 * @param {string} opts.permissionMode
 * @param {string[]} opts.allowedTools
 * @param {string} opts.skillsText
 * @param {string|null} opts.resumeSessionId
 * @param {boolean} [opts.projectAllowed] - the launch decision for the session folder (claude-setting-sources.js); absent means not allowed
 * @returns {string[]}
 */
export function buildClaudeCliArgs({ model, permissionMode, allowedTools, skillsText, resumeSessionId, projectAllowed, hookSettingsPath } = {}) {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
  ]
  const allowed = projectAllowed === true
  args.push('--setting-sources', claudeSettingSourcesValueFor(allowed))
  // #8704: a relocated (preview/test) daemon carries its permission hook in a
  // per-daemon file passed here, never in the user-global settings.json.
  if (typeof hookSettingsPath === 'string' && hookSettingsPath.length > 0) {
    assertSafeArgvValue(hookSettingsPath, 'hookSettingsPath')
    args.push('--settings', hookSettingsPath)
  }

  if (model) {
    args.push('--model', model)
  }

  if (permissionMode === 'auto') {
    args.push('--permission-mode', 'bypassPermissions')
  } else if (permissionMode === 'plan') {
    args.push('--permission-mode', 'plan')
  }

  if (Array.isArray(allowedTools) && allowedTools.length > 0) {
    args.push('--allowedTools', allowedTools.join(','))
  }

  if (skillsText) {
    args.push('--append-system-prompt', skillsText)
  }

  // #4887 — wire the prior claude session_id back onto the new subprocess so
  // the model retains the full prior transcript. Only emitted when a non-empty
  // string is known; a brand-new session (first start()) leaves this off so
  // claude CLI mints a fresh conversation id on its `system.init` line.
  //
  // #7868 — REJECTED, not merely passed through, because `-r, --resume` is
  // declared with an OPTIONAL argument (`[value]`), not a required one.
  // Measured against the installed claude CLI (2.1.282):
  //
  //   claude -p --resume --this-is-not-a-real-flag-xyz --output-format ...
  //     → error: unknown option '--this-is-not-a-real-flag-xyz'   (exit 1)
  //
  // — i.e. the two-token form INJECTS for an optional-arg flag (the opposite
  // of `--model <model>` / `--append-system-prompt <prompt>` above, both
  // declared REQUIRED and measured swallowed-as-value). `resumeSessionId` can
  // never legitimately start with `-`: it is either this file's own
  // CLI-emitted `system.init` session_id, or a client-supplied resume target
  // already required to be a canonical UUID by
  // handlers/conversation-handlers.js's CONVERSATION_ID_RE before it reaches
  // here — but relying on every current and future caller to keep that
  // constraint is the exact "someone remembers to sweep" gap #7868 exists to
  // close, so it is asserted here too (case 1: reject).
  if (typeof resumeSessionId === 'string' && resumeSessionId.length > 0) {
    assertSafeArgvValue(resumeSessionId, 'resumeSessionId')
    args.push('--resume', resumeSessionId)
  }

  return args
}

/**
 * Manages a persistent Claude Code CLI session using headless mode.
 *
 * A single `claude -p --input-format stream-json --output-format stream-json`
 * process stays alive for the lifetime of the session. Messages are sent as
 * NDJSON on stdin; "message complete" is signaled by a `result` event on
 * stdout (not process exit).
 *
 * Events emitted:
 *   ready            { sessionId, model, tools }
 *   stream_start     { messageId }
 *   stream_delta     { messageId, delta }
 *   stream_end       { messageId }
 *   message          { type, content, tool, timestamp }
 *   tool_start       { messageId, tool, input }
 *   tool_input_delta { messageId, toolUseId, partialJson }
 *   result           { cost, duration, usage, sessionId }
 *   error            { message }
 *   user_question    { toolUseId, questions }
 *   agent_spawned    { toolUseId, description, startedAt }
 *   agent_completed  { toolUseId }
 *   plan_started     {}
 *   plan_ready       { allowedPrompts }
 *   tool_result      { toolUseId, result, truncated, input? }
 */

export class CliSession extends BaseSession {
  static canonicalAssistantResponses = true

  // #5858: Claude-family flag — single source of truth for isClaudeProvider().
  // DockerSession (docker-cli / docker) extends this and inherits it.
  static claudeFamily = true

  // #9912: runs Claude Code, which treats a `/model <id>` prompt as a local
  // switch for one process. The input handler applies it to the session instead
  // (model-command.js). Docker subclasses inherit it.
  static nativeModelCommand = true

  static get customizationDescriptor() {
    return CLAUDE_CLI_CUSTOMIZATION
  }

  /**
   * Human-readable label shown in the startup banner and anywhere else the
   * server needs to name this provider (#2953). Each provider owns its own
   * display name so `server-cli.js` no longer has to maintain a hardcoded
   * `PROVIDER_LABELS` map that drifts every time a new provider lands.
   */
  static get displayLabel() {
    return 'Claude Code (CLI)'
  }

  /**
   * #5698: `respawn_exhausted` is the terminal "session is dead (flapping)"
   * signal — emitted by `_scheduleRespawn` once the bounded auto-respawn budget
   * (the rolling rate cap or the consecutive max of 5) is spent. SessionManager
   * listens for it and drops the session from its list (no input-rejecting
   * zombie tab), mirroring ClaudeTuiSession's contract. Listing it here makes
   * `_wireSessionEvents` bridge it onto the transient `session_event` channel
   * as well. DockerSession is the only subclass of CliSession, so it inherits
   * this getter and the terminal signal; the other subprocess providers
   * (BYOK/DeepSeek extend BaseSession, Gemini/Codex extend
   * JsonlSubprocessSession) have no auto-respawn loop, so there is nothing to
   * exhaust there.
   */
  static get customEvents() {
    // #7346: `tool_input_delta` delivers the SANITIZED full tool input
    // as a single chunk once its content_block finalizes (see
    // `_captureFinalizedToolInput`, called from `content_block_stop`) —
    // matches byok-session.js's wire shape/client handler exactly so
    // store-core's `handleToolInputDelta` needs no provider branch.
    // Per #8135/#8137, NEITHER cli-session.js NOR byok-session.js
    // streams raw per-chunk `input_json_delta` partials any more — a
    // secret can straddle chunk boundaries and can't be sanitized
    // mid-stream, so both providers only ever emit once, already-safe.
    // Without listing it here, `session-manager.js`'s
    // `_wireSessionEvents` never bridges the local EventEmitter emit
    // onto the `session_event` channel and it never reaches the client
    // (same wiring requirement documented on byok-session.js's
    // `customEvents`).
    return ['respawn_exhausted', 'tool_input_delta']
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
      inProcessPermissions: false,
      permissionFloor: true,
      autoPermissionMode: true,
      modelSwitch: true,
      permissionModeSwitch: true,
      // #5609: switching to 'auto' mid-turn is the #3729 panic-button —
      // BaseSession lets 'auto' bypass the _isBusy guard and CliSession's
      // _onPermissionModeChanged respawns the `claude -p` subprocess, which
      // DROPS the in-flight turn. Surfaced as a capability so the dashboard /
      // app can word their confirm dialog accurately (CLI = interrupts;
      // SDK/TUI = safe) instead of silently differing per provider.
      interruptsTurnOnAutoSwitch: true,
      planMode: true,
      // #4887 — claude CLI supports `--resume <id>`; CliSession now wires
      // `_sessionId` into the spawn argv on respawn / restore so the model
      // retains the prior transcript instead of starting cold mid-conversation.
      // Persistence + UI gating both branch on this flag.
      resume: true,
      terminal: false,
      thinkingLevel: false,
      // #7725: the legacy `claude -p` subprocess never runs
      // detect-thinking-keyword.js, so typing `ultrathink` escalates nothing
      // here. Declared explicitly (like `streaming`) so the matrix stays
      // uniform rather than leaving the flag's absence to be guessed.
      thinkingKeywords: false,
      thinkingLevelEffective: false, // #8700: no report of the applied level
      // #3932: declared explicitly so the capability matrix matches across
      // providers — claude-tui is the only one that sets this to false.
      streaming: true,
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
   * The exact path the CLI subprocess will spawn, re-resolved fresh so
   * preflight verifies the SAME path the spawn uses (no stale const). (#6708)
   */
  static get resolvedBinary() {
    return resolveClaudeBinary()
  }

  /**
   * Preflight dependency spec used by `chroxy doctor`.
   * Declares the binary and credential requirements for this provider so
   * doctor.js can check only the binaries the configured provider actually
   * needs (see issue #2951).
   */
  static get preflight() {
    return {
      label: 'Claude CLI',
      binary: {
        name: 'claude',
        args: ['--version'],
        candidates: CLAUDE_BINARY_CANDIDATES,
        installHint: 'install Claude Code CLI',
      },
      credentials: {
        envVars: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
        hint: `run \`${CLAUDE_LOGIN_COMMAND}\` or set ANTHROPIC_API_KEY`,
        optional: true,
      },
    }
  }

  /**
   * Resolve runtime auth state for the dashboard (#4769).
   *
   * Host `claude-cli` always bills the Claude subscription: spawn-env.js's
   * `claude` denylist strips ANTHROPIC_API_KEY before the subprocess starts,
   * so the env var is irrelevant — the CLI auths via the host's ~/.claude
   * OAuth state. Mark ready up front; the on-disk OAuth probe doesn't see
   * Keychain credentials and would otherwise misreport unconfigured.
   *
   * @returns {{ready:boolean, source:string, envVar:string|null, envVars:string[], hint:string, detail:string, billingClass:string}}
   */
  static resolveAuth() {
    const envVars = this.preflight.credentials.envVars
    // claude-cli always auths via the host OAuth/subscription pool (the env
    // key is stripped before spawn), so it's never the `api-key` class. Before
    // 2026-06-15 this is flat subscription; on/after it draws from the metered
    // programmatic-credit pool (#5629). The era is read at call time so a
    // long-running daemon flips copy at the boundary without a restart.
    const era = isProgrammaticCreditEra()
    // #9659: the CLI strips ANTHROPIC_API_KEY but still uses whatever the host
    // `claude` login is — a Console login bills an API account. Cached read,
    // TTL-limited background refresh; `unknown` keeps the label below.
    void refreshClaudeLoginKind()
    const login = getClaudeLoginKind()
    if (login.kind === CLAUDE_LOGIN_KINDS.API_KEY) return apiKeyLoginAuth(login, envVars)
    return {
      ready: true,
      source: 'oauth',
      envVar: null,
      envVars,
      hint: `run \`${CLAUDE_LOGIN_COMMAND}\` if not yet authed`,
      detail: era
        ? 'Programmatic credit pool — monthly metered credits (CLI strips ANTHROPIC_API_KEY before spawn)'
        : 'Claude subscription (CLI strips ANTHROPIC_API_KEY before spawn)',
      billingClass: era ? BILLING_CLASSES.PROGRAMMATIC_CREDIT : BILLING_CLASSES.SUBSCRIPTION,
    }
  }

  /**
   * Per-provider fallback model list (#2956). Shared with every Claude
   * provider via `CLAUDE_FALLBACK_MODELS` in claude-model-catalog.js
   * (#6201 OCP). The default Claude registry is
   * what this provider uses at runtime — this static exists so
   * `getRegistryForProvider('claude-cli')` and the per-provider tests
   * can discover the Claude defaults through the same hook shape used
   * by Codex/Gemini.
   *
   * @returns {ReadonlyArray<{id:string,label:string,fullId:string,contextWindow:number}>}
   */
  static getFallbackModels() {
    return CLAUDE_FALLBACK_MODELS
  }

  static getAllowedModels() {
    return [...ALLOWED_MODEL_IDS]
  }

  /**
   * Claude-style metadata via the shared claudeModelMetadata() helper
   * (#6201 OCP). Mirrors SdkSession (#2956).
   *
   * @param {string} modelId
   * @returns {{id:string,label:string,fullId:string,contextWindow:number,description?:string}|null}
   */
  static getModelMetadata(modelId) {
    return claudeModelMetadata(modelId)
  }

  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts, { provider: opts.provider || 'claude-cli' }))
    // CliSession-local opts (not BaseSession opts — see buildBaseSessionOpts).
    const { allowedTools, port, apiToken, settingsPath, maxToolInput, transforms, resumeSessionId } = opts
    this.allowedTools = allowedTools || []
    this._port = port || null
    this._apiToken = apiToken || null
    // Per-session secret for the permission hook endpoint — never the primary API token
    this._hookSecret = randomBytes(32).toString('hex')
    this._maxToolInput = maxToolInput || DEFAULT_MAX_TOOL_INPUT_LENGTH
    this._transformPipeline = new MessageTransformPipeline(transforms || [])
    // #4887 — seed `_sessionId` from the persisted resume id so the very-first
    // start() (post-restore) passes `--resume <id>` and the new claude
    // subprocess re-hydrates the prior conversation. Falsy / non-string values
    // (older state files, missing opt) leave `_sessionId` null exactly as
    // before, so brand-new sessions still mint a fresh claude conversation.
    this._sessionId = (typeof resumeSessionId === 'string' && resumeSessionId.length > 0)
      ? resumeSessionId
      : null
    // #4828: session-scoped logger, lazily bound when the CLI emits its
    // `init` message (where session_id becomes known). Pre-init log lines
    // stay on the module-level `log` — same fallback pattern as SdkSession
    // / ClaudeTuiSession.
    this._log = null
    this._child = null
    this._rl = null
    this._stderrRL = null

    // Persistent-process state
    this._inPlanMode = false
    this._planAllowedPrompts = null
    this._waitingForAnswer = false
    // #7457 -- the AskUserQuestion payload behind `_waitingForAnswer`, so a
    // reconnecting client can be handed the question the child is parked on
    // (`getPendingQuestions`). Kept strictly CO-LOCATED with the flag: every
    // line that writes `_waitingForAnswer` writes this in the same statement
    // block, so the two cannot disagree and there is no second lifecycle to
    // leak. `_waitingForAnswer` stays the read gate `respondToQuestion` uses --
    // this is a payload, not a new source of truth.
    this._pendingQuestion = null
    this._currentCtx = null
    this._pendingQueue = []
    this._respawnCount = 0
    this._respawnTimer = null
    this._respawnScheduled = false
    this._respawning = false
    // #5349: rolling-window respawn cap independent of `_respawnCount`, which
    // resets on every `system.init` (warmup success). Without it a session that
    // dies shortly after each successful init flaps forever. Mirrors the same
    // guard in ClaudeTuiSession.
    this._respawnRateLimiter = new RespawnRateLimiter()
    this._interruptTimer = null
    // #4929: track in-flight `--resume <id>` attempts so we can detect when
    // claude CLI rejects an unknown id and avoid the spin-retry loop reported
    // in the issue. Set in `_spawnPersistentProcess` whenever we passed
    // `--resume`, cleared by `system.init` (resume confirmed) and inspected
    // by `_handleChildClose` if the child exits before init fires.
    this._attemptedResumeId = null
    this._recentStderrLines = []
    // One-shot fallback latch: if we detect `resume_unknown`, drop `_sessionId`
    // and respawn a fresh conversation exactly once. If THAT also fails the
    // child exits for a different reason and the normal respawn path runs.
    // Prevents an infinite "clear → respawn → resume → clear" oscillation if
    // some future bug ever re-introduces a phantom resume id.
    this._didFallbackFromUnknownResume = false
    // #4602: distinguishes "user clicked Stop" (interrupt → child exits)
    // from "child crashed" so _handleChildClose skips the misleading
    // "exited unexpectedly" toast + auto-respawn on the stop path.
    // Single-use: set by interrupt(), cleared by _handleChildClose / destroy.
    // The flag itself is declared+initialized on BaseSession (#5375).

    // #7438: latched by the intentional-stop branch of _handleChildClose when
    // that stop leaves us with no child, and consumed by the next sendMessage
    // (_restartAfterStop). It is what makes a stopped session restartable —
    // see _restartAfterStop for why the restart is gated on this rather than
    // on "the child is gone".
    this._stoppedByUser = false

    // #9267: children the 5 s Stop timer retired, each with the descendants
    // recorded (pid + start time) before it was signalled, so the escalation and
    // destroy() can still reap a tree whose parent already exited. `_treeDeps`
    // is the test seam for the ps / process.kill the tree operations use.
    this._retiredChildren = new Set()
    // #9287: the tool calls of THIS turn whose input is complete and which have no result
    // yet, i.e. that are executing. Only these gate the stall timer: while a `tool_use`
    // block is still being streamed the model is producing output and a silent half-open
    // stream is exactly what the watchdog is for. Kept beside BaseSession's
    // `_inFlightToolStarts` (which a confirmed-backgrounded subagent leaves populated past
    // its turn) so a previous turn's tools never gate this one; emptied at every turn start
    // and end. See _markToolExecuting.
    this._turnToolIds = new Set()
    // #9287: ids already given a result this turn: a late or repeated block must not re-add them.
    this._turnToolsResolved = new Set()
    this._drainOutgoingFirst = false
    this._treeDeps = {}

    // Hook manager (shared module)
    this._hookManager = (this._port) ? createPermissionHookManager(this, { settingsPath }) : null

    // #7337: the re-readable permission-mode sidecar. `permission-hook.sh`
    // prefers this file over CHROXY_PERMISSION_MODE, which is frozen at spawn.
    // Created on the first start() when permissions are enabled, reused across
    // respawns, removed on destroy(). Null means "env-var-only" — either
    // permissions are off (no port) or the initial write failed.
    this._permissionModeFile = null
    this._permissionModeDir = null

    // Pending-permission bookkeeping for the inactivity timer (#2831).
    // WsServer calls notifyPermissionPending/Resolved when a hook
    // permission belonging to this session is broadcast/resolved.
    // #7382: `_pendingPermissionIds` now lives on BaseSession so every
    // hook-routed provider has it. The inactivity PAUSE stays CLI-local — it is
    // wired to this provider's timer trio via the _on*Permission* hooks below.
    this._resultTimeoutPaused = false
  }

  get sessionId() {
    return this._sessionId
  }

  /**
   * Public accessor for the claude CLI session id used to resume conversations
   * via `claude -p --resume <id>` (#4887). SessionManager.serializeState reads
   * this to persist `sdkSessionId` (the cross-provider name for the resume
   * token); restoreState forwards it back into the constructor as
   * `resumeSessionId` so the new chroxy boot re-attaches to the prior
   * conversation instead of starting cold.
   *
   * Returns `null` until the CLI emits its first `system.init` event (or until
   * the constructor seeds the value from a persisted state file).
   *
   * @returns {string|null}
   */
  get resumeSessionId() {
    return this._sessionId || null
  }

  // Verification and the child spawn handshake may finish after start().
  get defersStartupReady() { return true }

  /**
   * Start the persistent Claude process. Call once after construction.
   */
  start() {
    // #7438: the session is running again by any route (first start, backoff
    // respawn, model-switch respawn, restart-on-input), so the stop latch is
    // spent. Cleared FIRST so a throw below cannot leave it armed.
    this._stoppedByUser = false
    // Every start takes a new generation; a verification still pending for an older
    // one never launches (see below).
    const startGen = (this._startGen = (this._startGen || 0) + 1)
    this._pendingStartGen = null

    // Register permission hook before starting the process (only once, not on respawn)
    if (this._hookManager && this._respawnCount === 0) {
      this._hookManager.register()
    }

    // #8704: a relocated daemon's hook lives in a per-daemon --settings file.
    // It is (re)written on EVERY start, respawns included, and a failure stops
    // the start: claude must never run with --settings missing or stale, which
    // would leave the session with no permission hook at all.
    this._hookSettingsPath = null
    if (this._hookManager?.scopedSettingsPath && this._usesScopedHookSettings()) {
      try {
        this._hookSettingsPath = this._hookManager.prepareScopedSettings()
      } catch (err) {
        const message = `Failed to write the permission hook settings: ${err.message}. The session was not started.`
        ;(this._log || log).error(message)
        this.emit('error', { message })
        // Latch like a user Stop: the next input re-runs start() (and so the
        // write) instead of sitting in the pending queue forever (#7438).
        this._stoppedByUser = true
        return
      }
    }

    // #7337: must run BEFORE _spawnPersistentProcess, which is where
    // _buildChildEnv() reads `_permissionModeFile` to point the child at it.
    this._ensurePermissionModeSidecar()

    // One project-settings decision per launch: it picks the argv and is what is
    // reported as loaded in this running process. A folder with no trust record is
    // decided at once; a trusted one is verified by a fresh scan off the main
    // thread, and the process is launched when that answers (unless the session
    // was stopped or destroyed meanwhile).
    const decided = projectSettingsDecidedWithoutScan(this.cwd)
    if (decided !== null) {
      this._launchPersistent(decided)
      return
    }
    this._pendingStartGen = startGen
    projectSettingsAllowedAsync(this.cwd).catch(() => false).then((allowed) => {
      if (this._pendingStartGen === startGen) this._pendingStartGen = null
      // Launch only if nothing started, stopped or destroyed the session since, and no
      // child exists (a newer start that took the fast path has already spawned one).
      if (this._startGen !== startGen || this._destroying || this._stoppedByUser || this._child) return
      try {
        this._launchPersistent(allowed)
      } catch (err) {
        ;(this._log || log).error(`Start failed: ${err.message}`)
        this.emit('error', { message: `Failed to start the Claude process: ${err.message}` })
      }
    })
  }

  /**
   * Whether this session carries its permission hook in the per-daemon
   * `--settings` file (#8704). A subclass whose claude runs where that host path
   * is not visible (DockerSession) returns false and gets neither the flag nor the file.
   */
  _usesScopedHookSettings() {
    return true
  }

  /** Build the argv for the decided project-settings scope and spawn the persistent process. */
  _launchPersistent(projectAllowed) {
    // Skills MVP (#2957) — append shared skills to the Claude CLI system prompt.
    const skillsText = this._buildSystemPrompt()

    // #4887 — pass `_sessionId` as `--resume` whenever it's known. This is the
    // load-bearing flag for the bug: on respawn (crash / model switch / perm-
    // mode flip) and on server-restart restore, the new claude subprocess
    // would otherwise lose every prior turn in the model's context window and
    // the user would see the dashboard transcript replay correctly while the
    // model itself starts cold mid-conversation.
    this._launchedWithProject = projectAllowed
    const args = buildClaudeCliArgs({
      model: this.model,
      permissionMode: this.permissionMode,
      allowedTools: this.allowedTools,
      skillsText,
      resumeSessionId: this._sessionId,
      projectAllowed,
      hookSettingsPath: this._hookSettingsPath || undefined,
    })

    const resumeNote = this._sessionId ? ` (resume ${this._sessionId})` : ''
    log.info(`Starting persistent process (model: ${this.model || 'default'}, permission: ${this.permissionMode})${resumeNote}`)
    if (this._startGen > 1) this.emit('provider_restarting')
    this._spawnPersistentProcess(args)
  }

  /**
   * Spawn the persistent claude process and wire up event handlers.
   *
   * Uses buildSpawnEnv('claude') which strips ANTHROPIC_API_KEY from the
   * parent env (so the CLI uses OAuth/subscription auth instead of burning
   * API credits) while still forwarding the rest of the user's environment
   * — Claude Code tools expect the full shell env to be available.
   */
  _buildChildEnv() {
    const extras = {
      CI: '1',
      CLAUDE_HEADLESS: '1',
      CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1',
      CHROXY_PERMISSION_MODE: this.permissionMode,
      // #7337: the hook prefers this file and re-reads it on EVERY tool call,
      // so a mid-session mode change reaches even the child already running.
      // CHROXY_PERMISSION_MODE above stays as the fallback for a hook that
      // cannot read the file (deleted /tmp entry, container without the mount).
      //
      // ALWAYS set, never omitted. buildSpawnEnv('claude') is DENYLIST mode, so
      // the whole parent env passes through — and this daemon may itself have
      // been launched from inside another chroxy session, whose sidecar path is
      // then sitting in our env. Omitting the key would let that FOREIGN file
      // decide this session's permissions, since the hook prefers it over our
      // own CHROXY_PERMISSION_MODE. Empty string fails the hook's `[ -n ]` guard
      // and falls through to the env var, which is the documented intent.
      CHROXY_PERMISSION_MODE_FILE: this._permissionModeFile || '',
      ...(this._port ? { CHROXY_PORT: String(this._port) } : {}),
      // Pass a short-lived per-session secret instead of the primary API token.
      // This limits the blast radius if a tool reads process.env — the hook secret
      // only authorises POST /permission, not the WebSocket API.
      ...(this._port ? { CHROXY_HOOK_SECRET: this._hookSecret } : {}),
      // #8704: tells permission-hook.sh a per-daemon --settings copy is in play,
      // so a user-level chroxy entry (unmarked) stays inert instead of doubling
      // every prompt. Only in scoped mode; stripped from ambient env by buildSpawnEnv.
      ...(this._hookSettingsPath ? { CHROXY_SCOPED_HOOK: '1' } : {}),
    }
    return buildSpawnEnv('claude', extras)
  }

  _spawnPersistentProcess(args) {
    this._cleanupReadlines()
    this._processReady = false
    // #8038: clear any refusal latched by a PRIOR spawn attempt at the very
    // top of every attempt (mirrors ClaudeTuiSession._spawnPty). A fresh
    // attempt gets a fresh gate verdict — a stale latch from a prior crash
    // respawn must never suppress a NEW attempt's own error or silently
    // survive a revival that is about to succeed.
    this._spawnRefusal = null

    // #4929: capture which `--resume <id>` (if any) this spawn attempted.
    // Read off the argv we're about to pass instead of `_sessionId` so the
    // detection is robust to future refactors that build args differently —
    // we're asking "what did we actually tell claude to resume?" not "what's
    // our in-memory id?". `_handleChildClose` inspects this on exit to decide
    // whether to classify a quick failure as `resume_unknown` (#4929).
    const resumeIdx = args.indexOf('--resume')
    this._attemptedResumeId = (resumeIdx >= 0 && typeof args[resumeIdx + 1] === 'string')
      ? args[resumeIdx + 1]
      : null
    this._recentStderrLines = []

    // On Windows the resolver can land on a `claude.cmd` shim (npm-global install
    // with no native `claude.exe`); spawning a `.cmd` via child_process throws
    // EINVAL on Node 24, so route it through cmd.exe with proper escaping. No-op
    // for a directly-runnable `.exe` and on POSIX. See utils/win-spawn.js.
    // Captured so the spawn-time backstop (#6708) verifies the EXACT binary this
    // attempt used, not a fresh re-resolve that could land on a different path.
    //
    // #8038: routed through the shared binary gate instead of a bare
    // `resolveClaudeBinary()` — this ONE method is what every (re)spawn funnels
    // through (first start, `_killAndRespawn` for a model switch or permission-
    // mode change, `_restartAfterStop`'s post-Stop revival, and `_scheduleRespawn`'s
    // crash backoff), so gating it here covers every entry point in the #8038
    // issue with no per-caller duplication. A refusal here means the gate
    // rejected this attempt (provenance mismatch, quarantine, a vanished pinned
    // path, …): nothing is spawned, the backoff chain resets (the NEXT spawn is
    // user-initiated, mirroring `_killAndRespawn` zeroing `_respawnCount`), and
    // `_scheduleRespawn` is deliberately NOT called — this is not "the child
    // died", it is "we refused to start a child at all", and a timer retrying
    // the same refused gate would just burn the bounded respawn budget into a
    // misleading `respawn_exhausted` ("failed to stay alive"). Revival happens
    // lazily on the next `sendMessage` instead (see there, and `_refuseSpawn`).
    let attemptedBinary
    try {
      attemptedBinary = this._gatedSpawnBinary('claude')
    } catch (err) {
      // The chain that got us here (crash backoff, model switch, …) is over —
      // the next spawn attempt is a fresh, user-initiated one, exactly as
      // `_killAndRespawn` already resets this counter on its own respawn path.
      //
      // On the FIRST start this is only a race (create-time preflight passed
      // moments earlier), and it latches rather than throwing like every other
      // attempt. SessionManager has not broadcast `session_created` yet, so a
      // client can miss this error: the session is listed but never ready,
      // and its first input re-runs the gate and is rejected with the code.
      this._respawnCount = 0
      this._refuseSpawn(err, this._log || log)
      return
    }
    const spawnSpec = prepareSpawn(attemptedBinary, args)
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this._buildChildEnv(),
      ...spawnSpec.options,
    })

    this._child = child

    // A returned ChildProcess is not ready proof: missing or non-executable
    // binaries report ENOENT/EACCES asynchronously. Only expose readiness and
    // drain startup input after Node confirms the child `spawn` event. Ignore
    // a late event from a child that was replaced during a restart.
    child.once('spawn', () => {
      if (this._destroying || this._child !== child) return
      this._processReady = true
      log.info('Process started, ready for messages')
      this.emit('ready', { sessionId: null, model: this.model, tools: [] }, { startupConfirmed: false })
      this._drainPendingQueue()
    })

    // Do NOT close stdin — we write messages to it

    // Read stdout line by line — each line is a JSON object
    const rl = createInterface({ input: child.stdout })
    this._rl = rl

    // #9267: tag every line with the child that wrote it, so a child the Stop
    // safety timer retired cannot feed its late reply into the session.
    rl.on('line', (line) => this._handleStdoutLine(line, child))

    // Log stderr for debugging
    const stderrRL = createInterface({ input: child.stderr })
    this._stderrRL = stderrRL
    stderrRL.on('line', (line) => {
      if (line.trim()) {
        // #4828: session-scoped when init has fired (stderr arrives both
        // pre- and post-init; the fallback covers the pre-init case).
        ;(this._log || log).info(`stderr: ${line}`)
        // #4929: buffer the most recent stderr lines while a `--resume` is
        // outstanding so `_handleChildClose` can classify the failure. Bounded
        // to 50 lines so a chatty subprocess can't grow this unbounded — the
        // unknown-resume error fits in the first handful of lines so 50 is
        // generous. Only buffer until `system.init` clears `_attemptedResumeId`
        // (a successful resume confirms via init); after that we drop lines on
        // the floor and let the normal stderr->log path do its job.
        if (this._attemptedResumeId) {
          this._recentStderrLines.push(line)
          if (this._recentStderrLines.length > 50) {
            this._recentStderrLines.shift()
          }
        }
      }
    })

    // #5361 (follow-up to #5324) — guard the child's stdout/stderr streams
    // against an unhandled 'error' event that would crash the daemon. Shared
    // helper (P2-9); `_destroying` flips after attach so it is read lazily.
    guardChildStreams(child, { destroying: () => this._destroying, log: this._log || log })

    // Absorb EPIPE and other low-level stdin errors so they don't become
    // unhandled exceptions. Writes are already wrapped in try/catch below.
    child.stdin.on('error', (err) => {
      // #4828: session-scoped when init has fired.
      ;(this._log || log).warn(`stdin error (ignored): ${err.message}`)
    })

    child.on('error', (err) => {
      if (this._child !== child) return
      this._cleanupReadlines()
      this._processReady = false
      this._child = null
      // #6708 — a spawn error (ENOENT/EACCES) can mean the binary was quarantined
      // /moved/removed out from under the running daemon (this is the respawn
      // path too, so it fires mid-session). Verify the ATTEMPTED path and label
      // the cause + fix instead of surfacing a bare ENOENT. Falls back to raw.
      const labeled = labelBinarySpawnFailure({ attemptedPath: err?.path || attemptedBinary, binary: 'claude' })
      this.emit('error', { message: labeled || `Failed to spawn claude: ${err.message}` })
      this._scheduleRespawn()
    })

    child.on('close', (code) => {
      if (this._child !== child) return
      this._handleChildClose(code)
    })
  }

  /**
   * Warmup drain: dequeue the next pending message if not already busy.
   * sendMessage() sets _isBusy, so the loop sends at most one message.
   * Remaining items stay in the queue and are drained one-by-one via
   * _clearMessageState() after each result.
   *
   * Called at the end of every _spawnPersistentProcess — i.e. this is what
   * delivers a message queued while the process was down, whether it went down
   * for a crash, a model switch, or a user Stop (#7438).
   */
  /**
   * A startup-queued message is dispatched only while the connection that sent it
   * is still authorized; otherwise it is dropped and reported as not dispatched.
   */
  _admitPendingItem(pending) {
    // #9912: a parked `/model` naming a model the session no longer runs is
    // refused here, so both startup-queue drains go on to the next item.
    if (this._refuseMismatchedModelCommand(pending?.prompt, pending?.options)) return false
    if (stillAuthorized(pending?.options?.isAuthorized)) return true
    reportInputAdmission(pending?.options, {
      status: 'rejected', delivery: 'not_dispatched', retrySafe: false,
      reason: 'connection_not_authorized',
      message: 'The sending connection is no longer authorized; the input was not dispatched.',
    })
    return false
  }

  /**
   * #8281: the startup queue (`_pendingQueue`) counts as queued prompts. Both
   * drains shift an item and call `sendMessage` (which sets busy) in the same
   * synchronous step, so the item is in this queue until the instant the session
   * is busy: the post-result drain's nextTick window and the respawn-to-ready
   * window are both covered by the length alone, with no in-flight marker.
   * @returns {number}
   */
  _extraQueuedPromptCount() {
    return this._pendingQueue.length
  }

  _drainPendingQueue() {
    // #9267: the warmup of the child the Stop timer's retirement started drains the
    // OUTGOING queue first (a follow-up accepted during the 5 s window is older than
    // anything parked behind the fresh child), one turn at a time: the rest, startup
    // queue included, follows from each `result` in the order the result path keeps.
    // #10094: the backoff respawn after a crash and a revival by new input
    // (`_restartAfterStop`) set it too when sends are still queued. Model and
    // permission-mode respawns (`_killAndRespawn`) drain exactly what they always did.
    if (this._drainOutgoingFirst) {
      this._drainOutgoingFirst = false
      if (!this._isBusy && this._outgoingQueue.length > 0) {
        this.dequeueNextOutgoing()
        return
      }
    }
    // #10098: pending items are older than input that arrived in a dequeue window, so when a
    // drain step shifts an outgoing item the loop stops: its turn's result continues the drain.
    // Nothing the loop took is ever re-routed.
    while (this._pendingQueue.length > 0 && !this._isBusy && !this.hasDequeueInFlight) {
      const pending = this._pendingQueue.shift()
      if (!this._admitPendingItem(pending)) continue
      // #4828: session-scoped when init has fired (dequeue can race with
      // the very-first init so the fallback is intentional).
      ;(this._log || log).info(`Dequeuing pending message (${this._pendingQueue.length} remaining)`)
      this.sendMessage(pending.prompt, pending.attachments, pending.options || {})
    }
  }

  /**
   * Schedule a respawn with exponential backoff.
   * Backoff: 1s, 2s, 4s, 8s, 15s (max). Cap at 5 retries then stop.
   */
  _scheduleRespawn() {
    if (this._destroying) return
    if (this._respawning) return
    if (this._respawnScheduled) return

    // #5349: rolling-window cap, checked BEFORE _respawnCount so a session that
    // keeps surviving warmup (resetting _respawnCount on system.init) still
    // gives up once it flaps past the window cap.
    if (!this._respawnRateLimiter.record()) {
      const { maxPerWindow, windowMs } = this._respawnRateLimiter
      log.error(`Respawn rate cap reached (>${maxPerWindow} in ${Math.round(windowMs / 60000)}min), giving up — session is flapping`)
      // #5698: a CODED terminal error (so the client can render a distinct
      // "session ended (flapping)" final state instead of a transient toast)
      // PLUS `respawn_exhausted` so SessionManager drops the dead session.
      this.emit('error', { code: 'cli_respawn_exhausted', message: `Claude process is flapping — exceeded ${maxPerWindow} respawns in ${Math.round(windowMs / 60000)} minutes` })
      this._drainOutgoingFirst = false // #10094: no respawn is coming
      this.emit('respawn_exhausted', { reason: 'cli_respawn_rate_capped' })
      return
    }

    this._respawnCount++
    if (this._respawnCount > 5) {
      log.error('Max respawn attempts reached (5), giving up')
      // #5698: see the rate-cap branch above — coded terminal error + the
      // session-dropping `respawn_exhausted` signal.
      this.emit('error', { code: 'cli_respawn_exhausted', message: 'Claude process failed to stay alive after 5 attempts' })
      this._drainOutgoingFirst = false // #10094: no respawn is coming
      this.emit('respawn_exhausted', { reason: 'cli_respawn_exhausted', attempts: this._respawnCount - 1 })
      return
    }

    const delays = [1000, 2000, 4000, 8000, 15000]
    const delay = delays[Math.min(this._respawnCount - 1, delays.length - 1)]
    log.info(`Respawning in ${delay}ms (attempt ${this._respawnCount}/5)`)

    this._respawnScheduled = true
    this._respawnTimer = setTimeout(() => {
      this._respawnTimer = null
      this._respawnScheduled = false
      if (!this._destroying) {
        // #10094: a crash leaves sends accepted behind the dead turn in the OUTGOING
        // queue (`_processReady` was already false when the interrupted result was
        // emitted, so `_clearMessageState` did not flush it). They are older than
        // anything parked in `_pendingQueue` since, so the respawn's warmup drains them
        // first, through the same flag the retirement path (#9267) uses.
        if (this._outgoingQueue.length > 0) this._drainOutgoingFirst = true
        try {
          this.start()
        } catch (err) {
          this._drainOutgoingFirst = false
          throw err
        }
        if (this._spawnRefusal) this._drainOutgoingFirst = false // the gate refused: no child is coming
      }
    }, delay)
  }

  /**
   * #8301: a daemon wake is handed to a session that is READY, or not at all.
   *
   * `sendMessage` on a process that is not ready either respawns it
   * (`_restartAfterStop()`, right for typed input, wrong for a wake) or parks the
   * message in `_pendingQueue`. That queue is drained by `sendMessage` directly
   * from three places (the warmup drain, the post-result drain, and
   * DockerSession's start), none of which consults `admitAtFlush`, so a wake
   * parked there would reach the child after a budget pause or a user Stop had
   * been decided. The only way to keep the flush-time check meaningful is to
   * never let a wake in: any not-ready state refuses. A wake that finds the
   * session still starting is simply dropped; CI completion is not replayed, and
   * the user was notified.
   *
   * `'stopped'` is kept for the two latches because it is the more useful
   * answer (the user, or the binary gate, did this); everything else is
   * `'not-ready'` (pre-init, mid-respawn, crashed).
   *
   * @returns {string|null}
   */
  daemonTurnRefusal() {
    if (this._processReady) return null
    // `_stoppedByUser` is also the "retired by a watchdog (#9287) or the Stop timer, revivable by the next send" latch.
    return (this._stoppedByUser || this._spawnRefusal) ? 'stopped' : 'not-ready'
  }

  /**
   * #8301: a queued daemon item was refused at flush. The base hook just keeps
   * draining `_outgoingQueue`; CliSession has a SECOND queue behind it, and the
   * refused item's slot must not strand it. `_clearMessageState` hands the turn
   * to `_outgoingQueue` first and to `_pendingQueue` only when the former is
   * empty, so a refusal that empties the former has to fall through to the
   * latter exactly as `_clearMessageState` would have.
   */
  _continueDrainAfterRefusal() {
    if (this._destroying) return
    if (this._outgoingQueue.length > 0) {
      this.dequeueNextOutgoing()
    } else {
      this._drainNextPendingAfterResult()
    }
  }

  /**
   * Dispatch the next message parked while the child was not ready, on the next
   * tick (so synchronous `result` listeners finish first). Shared by the
   * post-result drain in `_clearMessageState` and `_continueDrainAfterRefusal`.
   */
  _drainNextPendingAfterResult() {
    if (!this._processReady || this._pendingQueue.length === 0) return
    process.nextTick(() => {
      if (this._destroying) return
      if (!this._processReady || this._pendingQueue.length === 0) return
      // #10098: an outgoing item is in flight; its turn's result drains this queue next.
      if (this.hasDequeueInFlight) return
      const pending = this._pendingQueue.shift()
      if (!this._admitPendingItem(pending)) {
        this._drainNextPendingAfterResult()
        return
      }
      // #4828: session-scoped (post-result, post-init).
      ;(this._log || log).info(`Dequeuing next pending message after result (${this._pendingQueue.length} remaining)`)
      this.sendMessage(pending.prompt, pending.attachments, pending.options || {})
    })
  }

  /**
   * Send a message to Claude via stdin NDJSON.
   */
  async sendMessage(prompt, attachments, options = {}) {
    // #10098: consumed first, so a send nested in this one is judged as ordinary input.
    const own = this._takeDequeueDispatch()
    // #9912: a `/model <id>` naming another model would switch only this
    // process's model and reply as if the session had switched. Refused from
    // every route before it can queue (BaseSession._refuseMismatchedModelCommand).
    // Checked on the prompt as given AND as the transforms rewrite it (computed
    // once here and reused below), so "um /model x" cannot become "/model x.".
    const transformedForSend = this._transformPrompt(prompt, options)
    if (this._refuseMismatchedModelCommand(prompt, options, { transformed: transformedForSend })) return

    // #10098: ready and idle, but a dequeued outgoing item has left the queue and its deferred send
    // has not begun: this input is newer, so it queues behind it like any send-while-busy.
    // Checked live, here; the item's own dispatch is exempt.
    if (this._isBusy || (this._processReady && this._mustWaitForDequeue(own))) {
      // #5936 (epic #5935): a send-while-busy follow-up now QUEUES into the
      // shared outgoing queue (BaseSession) instead of rejecting with "Already
      // processing a message" — flushed FIFO on the turn-complete `result` (via
      // _clearMessageState's drain below). Matches the SDK's behaviour. The
      // overflow cap + the message_queued mirror live in enqueueOutgoingMessage.
      const queued = this.enqueueOutgoingMessage({ prompt, attachments, sendOptions: options })
      reportInputAdmission(options, queued
        ? { status: 'queued', delivery: 'queued' }
        : {
            status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
            reason: 'queue_full', message: 'The provider input queue is full; retry after queued work advances.',
          })
      return
    }

    if (!this._processReady) {
      // #10098: this is the dispatch of an item `dequeueNextOutgoing` shifted, and the child is
      // gone at its tick (a crash, a model/permission respawn). It is admitted and older than
      // everything queued, so it goes back to the FRONT of the outgoing queue (one
      // `message_queued`), where the respawn's `_drainOutgoingFirst` warmup, or the revival
      // below, sends it before anything newer.
      const redispatch = own
      if (redispatch) this._requeueDequeuedFirst({ prompt, attachments, sendOptions: options })

      // #8038: revive FIRST, before deciding whether THIS input can be
      // admitted. `_restartAfterStop` now also fires on a latched spawn
      // refusal (see its doc) so a session left idle by a gate refusal gets
      // the same lazy on-next-input revival a user Stop already got via
      // #7438 — moved ahead of the queue-full check / push below. It used to
      // run AFTER queuing, which is fine when the restart spawns a child (the
      // warmup drain delivers the push), but with a gate that can refuse it
      // would admit this input as `queued` behind a child that never starts.
      this._restartAfterStop()

      // #8038: the revival attempt above may have hit the SAME gate refusal
      // again (or a fresh one) — reject THIS input immediately with the coded
      // admission instead of queuing it behind a child that is not coming
      // back on its own. Messages already sitting in `_pendingQueue` from
      // BEFORE this refusal are untouched (their admission was already
      // reported as `queued`; the input handler takes the later flush's admission as the
      // final outcome, #10088) — they stay queued and are delivered FIFO by the warmup drain
      // once a future revival actually spawns.
      if (this._spawnRefusal) {
        // A redispatched item was admitted earlier and stays queued for a later revival.
        if (!redispatch) reportInputAdmission(options, spawnRefusalAdmission(this._spawnRefusal))
        return
      }

      if (redispatch) {
        // The item is queued BEFORE the restart above, so a warmup that completes synchronously
        // already drained it (flag set by `_restartAfterStop`) and the ready branch below is
        // defensive: it covers a restart that left the session ready and idle without having
        // drained, which nothing else would. Otherwise a warmup still to come must send it first.
        if (this._processReady) {
          if (!this._isBusy && !this.hasDequeueInFlight) {
            this._drainOutgoingFirst = true
            this._drainPendingQueue()
          }
        } else if (!this._destroying) {
          this._drainOutgoingFirst = true
        }
        return
      }

      // #10098: the restart's warmup finished synchronously and an older outgoing send is
      // in flight: this input queues behind it in the outgoing queue, in arrival order.
      if (this._processReady && !this._isBusy && this._mustWaitForDequeue()) {
        const queued = this.enqueueOutgoingMessage({ prompt, attachments, sendOptions: options })
        reportInputAdmission(options, queued
          ? { status: 'queued', delivery: 'queued' }
          : {
              status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
              reason: 'queue_full', message: 'The provider input queue is full; retry after queued work advances.',
            })
        return
      }

      if (this._pendingQueue.length >= 3) {
        this.emit('error', { message: 'Pending message queue full (max 3) — message discarded' })
        reportInputAdmission(options, {
          status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
          reason: 'queue_full', message: 'The provider startup queue is full; retry after the session becomes ready.',
        })
        return
      }
      // #4828: session-scoped when init has fired (queuing typically happens
      // pre-init or during respawn — both can race with the binding).
      ;(this._log || log).info(`Process not ready, queuing message (queue depth: ${this._pendingQueue.length + 1})`)
      this._pendingQueue.push({ prompt, attachments, options })
      reportInputAdmission(options, { status: 'queued', delivery: 'queued' })
      // #9267: the restart above can finish its warmup synchronously (an existing
      // container, a folder needing no trust scan), i.e. BEFORE this push, leaving
      // nothing to drain the prompt just parked. Ready and idle now means drain now,
      // (A warmup that shifted an older outgoing send is handled above: this prompt then
      // queued behind it.)
      if (this._processReady && !this._isBusy && !this.hasDequeueInFlight) this._drainPendingQueue()
      return
    }

    // Message transforms, computed once at the top: the text the #9912
    // backstop checked is the text written.
    let transformedPrompt = transformedForSend

    // Per-skill injection mode (#3200): skills with `injection: prepend`
    // need to ride on the first user message. The append/system bucket is
    // already wired through `--append-system-prompt` at process start
    // (see _buildArgs); only the prepend bucket is handled here, once
    // per session.
    //
    // `_skillsPrepended` is NOT flipped here — we wait for the stdin write
    // to succeed (#3225). If the write throws (EPIPE on a dead child), a
    // retry needs to re-include the prepend bucket, otherwise the skill
    // text is silently lost. The flag is set just after the successful
    // `_child.stdin.write(...)` below.
    let willPrependSkills = false
    if (!this._skillsPrepended && typeof transformedPrompt === 'string') {
      const prependText = typeof this._buildPrependPrompt === 'function'
        ? this._buildPrependPrompt()
        : ''
      if (prependText) {
        transformedPrompt = `${prependText}\n\n---\n\n${transformedPrompt}`
        willPrependSkills = true
      } else {
        // Nothing to prepend — flag flip is a no-op cost-saver only;
        // mark prepended so we skip the cost on every subsequent turn.
        willPrependSkills = true
      }
    }

    this._isBusy = true
    // #9287: a turn starts with no tool executing, whatever an idle-time event left behind.
    this._turnToolIds.clear()
    this._turnToolsResolved.clear()
    // #7376: a turn starts with no Stop requested, whatever the last one did.
    this._stopRequestedThisTurn = false
    // #8365: the Stop flag ends with the turn it stopped. A Stop answered by a normal
    // `result` cancels the 5 s timer below and the child may still exit AFTER that
    // result, so the flag cannot be cleared on `result`; it is cleared here, where the
    // next turn begins, so a crash in this turn is not read as the earlier Stop.
    this._clearIntentionalStop()
    this._messageCounter++
    // `msg-{bootPrefix}-{counter}` — see BaseSession constructor for why
    // the boot-unique prefix is needed (#3700). Format change does not
    // affect the wire schema; clients treat messageId as opaque string.
    this._currentMessageId = `msg-${this._messageIdPrefix}-${this._messageCounter}`
    this._currentCtx = { hasStreamStarted: false, didStreamText: false, assistantTextSeen: 0, currentContentBlockType: null, currentToolName: null, currentToolUseId: null, toolInputChunks: '', toolInputBytes: 0, toolInputOverflow: false }

    const content = buildContentBlocks(transformedPrompt, attachments)

    const ndjson = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content,
      },
    })

    // #4828: session-scoped when init has fired. The very first message
    // sends pre-init (CLI's `init` arrives in the first response), so the
    // first turn falls back to module-level `log`; all subsequent sends
    // route through `this._log`.
    ;(this._log || log).info(`Sending message ${this._currentMessageId}: textLength=${prompt?.length || 0} attachmentCount=${attachments?.length || 0}`)
    try {
      this._child.stdin.write(ndjson + '\n')
    } catch (err) {
      // #4828: session-scoped when init has fired.
      ;(this._log || log).error(`stdin.write failed (sendMessage): ${err.message}`)
      this._clearMessageState()
      this.emit('error', { message: `Failed to send message: ${err.message}` })
      reportInputAdmission(options, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'write_failed', message: 'The provider input channel rejected the write.',
      })
      return
    }

    reportInputAdmission(options, { status: 'accepted', delivery: 'dispatch_started' })

    // Skills text is committed to the wire — safe to flip the flag now (#3225).
    // If the write threw above we returned early, leaving the flag false so
    // the next attempt re-injects the prepend bucket.
    if (willPrependSkills) {
      this._skillsPrepended = true
    }

    // Safety timeouts: soft warning + hard cap. Both armed on every
    // activity; soft fires `inactivity_warning` (session stays alive),
    // hard fires the existing kill path. Both paused while a permission
    // prompt is outstanding (#2831) — waiting on user input is not
    // inactivity. Defaults + overrides documented in BaseSession.
    this._armResultTimeout()
  }

  /**
   * Arm the SOFT-warning + HARD-cap + STREAM-STALL timers in parallel.
   * No-op when paused because of a pending permission prompt (#2831).
   * Windows are configurable per server via config.resultTimeoutMs /
   * hardTimeoutMs / streamStallTimeoutMs (#3749 / #3899 / #4467).
   *
   * Stall timer is only armed when `_streamStallTimeoutMs > 0` —
   * operators can disable the active-recovery path via config 0 — and
   * while no foreground tool call of this turn is executing (#9287; a tool_use block still
   * being streamed does not count, a half-open stream there is what the stall watchdog is for).
   *
   * All timers are cleared at the top of every call, so any activity-
   * triggered reset (`_handleStdoutLine`) restarts the silence windows
   * from zero. That's by design: every cap bounds *silent* stretches,
   * not the wall-clock session duration.
   */
  _armResultTimeout() {
    if (this._resultTimeout) clearTimeout(this._resultTimeout)
    if (this._hardTimeout) clearTimeout(this._hardTimeout)
    if (this._streamStallTimeout) clearTimeout(this._streamStallTimeout)
    this._resultTimeout = null
    this._hardTimeout = null
    this._streamStallTimeout = null
    if (this._resultTimeoutPaused) return
    this._resultTimeout = setTimeout(() => {
      this._resultTimeout = null
      this._handleInactivityWarning()
    }, this._resultTimeoutMs)
    this._hardTimeout = setTimeout(() => {
      this._hardTimeout = null
      this._handleHardTimeout()
    }, this._hardTimeoutMs)
    // #4467: only arm if configured > 0 (operators can disable).
    // #9287: NOT while a foreground tool is executing (its input fully streamed, no result yet). The stall timer resets only on child
    // stdout and a running Bash build/test is silent for as long as it runs; the stall path
    // now retires the child (killing that tool), and it exists to catch a dead API stream,
    // not a working tool. The soft warning and the hard cap stay armed as the backstops.
    //
    // The stall timer is armed iff no tool is executing OR a tool_use block is mid-stream
    // (parallel tool calls: another block's stop must not silence a stream still being written).
    // A foreground Task/subagent therefore disables stall for its whole run (its sidechain
    // tool ids add and drain consistently); the hard cap bounds it.
    const blockStreaming = !!this._currentCtx?.currentToolUseId
    if (this._streamStallTimeoutMs > 0 && (this._turnToolIds.size === 0 || blockStreaming)) {
      this._streamStallTimeout = setTimeout(() => {
        this._streamStallTimeout = null
        this._handleStreamStall()
      }, this._streamStallTimeoutMs)
    }
  }

  /**
   * A `tool_use` block is complete: the tool is now executing. Called from whichever comes
   * first of `content_block_stop` and the full `assistant` message carrying the block.
   * The add is idempotent, but the re-arm is not skipped on the second call: when the
   * `assistant` message comes first the block is still mid-stream (stall stays armed), and
   * only the later `content_block_stop` -- after it clears the streaming id -- can drop it.
   */
  _markToolExecuting(toolUseId) {
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) return
    // Idle: a backgrounded subagent's sidechain can emit tool_use after the turn ended, and
    // nothing would drain it before the next turn.
    if (!this._isBusy) return
    if (this._turnToolsResolved.has(toolUseId)) return
    this._turnToolIds.add(toolUseId)
    // The line that completed the block armed the timers before it was handled: re-arm now
    // rather than at the next line, so the stall gate sees the new set.
    this._rearmTimersIfArmed()
  }

  /**
   * #9287: a tool_use block started streaming. The timers were armed before the line was
   * handled; with other tools executing (parallel tool_use) the stall timer must come back
   * for the block that is mid-stream.
   */
  _trackToolStart(toolUseId, tool) {
    super._trackToolStart(toolUseId, tool)
    if (this._isBusy && this._turnToolIds.size > 0) this._rearmTimersIfArmed()
  }

  _trackToolResult(toolUseId) {
    super._trackToolResult(toolUseId)
    if (typeof toolUseId === 'string' && toolUseId.length > 0) this._turnToolsResolved.add(toolUseId)
    if (this._turnToolIds.delete(toolUseId) && this._turnToolIds.size === 0 && this._isBusy) {
      // Drained: the tool_result line armed the timers BEFORE it was handled (no stall timer,
      // the tool was still in flight), so re-arm for the silence that follows it.
      this._rearmTimersIfArmed()
    }
  }

  /**
   * #9287: re-evaluate the stall gate after the executing-tool set changed mid-line. Only
   * when the silence timers are already running: on a live stdout line `_handleStdoutLine`
   * armed them just before this, and with none running (paused for a pending permission,
   * or an event fed in without a stdout line) there is nothing to re-evaluate -- arming here
   * would start real multi-hour timers that nothing clears.
   */
  _rearmTimersIfArmed() {
    if (this._resultTimeout || this._hardTimeout || this._streamStallTimeout) this._armResultTimeout()
  }

  /**
   * Handle the SOFT inactivity warning (#3899). Fired after
   * `_resultTimeoutMs` of silence with no activity to reset it.
   *
   * Unlike `_handleHardTimeout`, this does NOT clear busy state,
   * does NOT auto-deny pending permissions, and does NOT emit `error`.
   * It just emits a transient `inactivity_warning` event so the client
   * can render a check-in affordance ("Status update?") and (if the
   * server has push wired) deliver an Expo notification.
   *
   * The hard-cap timer keeps running — if the user never engages, the
   * kill path eventually fires anyway. The soft timer is NOT re-armed
   * here: each silent stretch produces exactly one warning (subsequent
   * activity resets BOTH timers, so the next stretch fires a fresh
   * warning).
   */
  _handleInactivityWarning() {
    if (!this._isBusy) return
    const idleMs = this._resultTimeoutMs
    const friendly = formatIdleDuration(idleMs)
    // #4828: session-scoped (inactivity warning fires from active turn).
    ;(this._log || log).info(`Inactivity warning (${friendly}) — session alive, prompting check-in`)
    this.emit('inactivity_warning', {
      messageId: this._currentMessageId,
      idleMs,
      prefab: 'Status update?',
    })
  }

  /**
   * Handle the HARD-cap timeout (#3899; pre-#3899 this was the only
   * handler — kept as the absolute backstop for genuinely stuck
   * sessions). Before clearing state, emit `permission_expired` for
   * any registered pending permissions so the client UI clears stale
   * prompts (#2831). Without this, late user approvals would resolve
   * into a dead message context and no response ever streams.
   */
  _handleHardTimeout() {
    if (!this._isBusy) return
    const friendly = formatIdleDuration(this._hardTimeoutMs)
    // #4828: session-scoped (hard-cap fires from active turn).
    ;(this._log || log).warn(`Hard-cap timeout (${friendly}) — force-clearing busy state`)
    this._expirePendingPermissions('Permission request expired (session timeout)')
    // #9287: the child is abandoned, not kept: the turn is reported failed, so a late
    // reply from it must not land on it, and a retry must not queue behind it.
    this._endTurnRetiringChild(this._child, this._hardTimeoutMs, 'hard_timeout', 'hit the hard timeout')
    this.emit('error', { message: `Response timed out after ${friendly}` })
  }

  /**
   * Emit `permission_expired` for every prompt this session is still blocked
   * on, then drop the bookkeeping (#2831, extended by #7335).
   *
   * A prompt outlives its turn on BOTH sides and neither side says so:
   * client-side the card stays live until its own 5-minute `expiresAt`, and
   * server-side the daemon's HTTP handler tears the pending entry down on the
   * hook's `req 'aborted'` / `res 'close'` without broadcasting anything. So a
   * user who clicks Allow afterwards gets the "stale/unknown toolUseId …
   * already resolved" path with nothing explaining which decision died.
   *
   * The dashboard's `permission_expired` handler appends the expiry note AND
   * clears the prompt's `options`, which is what actually retires the dead
   * Allow button — so emitting here is the whole client-side fix.
   *
   * Wired at three sites, and the third is the one that matters:
   *
   *   - `_clearMessageState` — the FUNNEL. Every turn end reaches it: the
   *     normal `result`, the hard cap, the interrupt safety timeout,
   *     `destroy()`. It is also where the ids used to be dropped silently.
   *   - `_killAndRespawn`    — the #3729 panic-button, the auto-mode switch,
   *     mid-turn setModel. Needs its OWN call because it reaches the funnel via
   *     `_emitInterruptedTurnResult`, which early-returns when the session is
   *     not busy.
   *   - `_handleChildClose`  — a crash, or user Stop where the child dies. Same
   *     early-return caveat.
   *
   * An earlier draft wired only the two death sites and justified skipping the
   * rest in a table. Review found the table wrong twice over: the interrupt
   * safety timeout was excused as "the child ignored SIGINT so the prompt is
   * still answerable", which this file contradicts eleven hundred lines below
   * (`claude only aborts the current turn` — the hook dies with the turn), and
   * that path then wiped the ids anyway via `_clearMessageState`, so no later
   * close could expire them. The plain `result` path was not in the table at
   * all. Enumerating callers by hand is what produced both errors; wiring the
   * funnel is what fixes them.
   *
   * `_handleStreamStall` is genuinely unreachable with a permission pending —
   * `notifyPermissionPending` clears the stall timer and `_armResultTimeout`
   * bails on `_resultTimeoutPaused` — and it routes through the funnel anyway.
   * `_handleHardTimeout` expires first and then retires the child (#9287), whose
   * own call is a no-op: the set is already empty.
   *
   * NOT a full solution on its own: this retires the prompt in the CLIENTS. The
   * daemon's own `pendingPermissions` entry (ws-permissions.js) is still
   * released explicitly rather than by relying on the hook dying: since #7606
   * POSIX `killProcessTree` does signal the hook's `bash` → `curl` grandchildren
   * on a respawn/destroy, but a crash runs no kill at all, and an explicit
   * release is the only path that covers both. See #7379.
   *
   * @param {string} message Reason forwarded on the wire (clients log it; the
   *   user-visible copy is fixed client-side).
   */

  // #4467: stream-stall recovery. Fires when the child has been silent
  // for `_streamStallTimeoutMs` despite the session being busy — typically
  // a half-open TCP to the Anthropic API that the OS hasn't surfaced yet.
  // Logs with context, emits `error` with `code: 'stream_stall'` so the
  // dashboard can show a distinct "Stream stalled — retry?" affordance,
  // then clears busy state so the user CAN actually retry. #9287: the stalled child
  // is retired too (not kept), so its late output cannot reach the session and the
  // retry runs on a fresh child resumed from the same conversation.
  _handleStreamStall() {
    if (!this._isBusy) return
    const friendly = formatIdleDuration(this._streamStallTimeoutMs)
    // #4828: session-scoped (stall fires from active turn).
    ;(this._log || log).warn(
      `Stream stalled (${friendly}, messageId=${this._currentMessageId}) — clearing busy state for retry`,
    )
    // #9287: retire the stalled child (see _handleHardTimeout). The retry the user is told
    // to make starts a fresh child with `--resume`, instead of writing to the stuck one.
    this._endTurnRetiringChild(this._child, this._streamStallTimeoutMs, 'stream_stall', 'stalled')
    this.emit('error', {
      code: 'stream_stall',
      message: `Stream stalled — no response for ${friendly}. Try sending again.`,
    })
  }

  /**
   * Notify the session that a permission request belonging to it is
   * outstanding — pauses the inactivity timer so the session doesn't
   * time out while waiting on user input. #2831.
   *
   * @param {string} requestId
   */
  /**
   * #7382: the generic add/remove bookkeeping is BaseSession's. These hooks are
   * the CLI-specific half — pausing the inactivity trio while the user is being
   * asked (#2831/#3899/#4467), which is not behaviour every provider shares.
   */
  _onFirstPermissionPending() {
    this._resultTimeoutPaused = true
    // #3899: clear BOTH the soft warning and the hard cap. Awaiting user input
    // is not inactivity; the trio re-arms together when the last pending
    // permission resolves. #4467: the stall timer too — waiting on the user is
    // not a stall.
    if (this._resultTimeout) {
      clearTimeout(this._resultTimeout)
      this._resultTimeout = null
    }
    if (this._hardTimeout) {
      clearTimeout(this._hardTimeout)
      this._hardTimeout = null
    }
    if (this._streamStallTimeout) {
      clearTimeout(this._streamStallTimeout)
      this._streamStallTimeout = null
    }
  }

  /** Last prompt ANSWERED — the turn continues, so re-arm the trio. */
  _onLastPermissionResolved() {
    this._resultTimeoutPaused = false
    if (this._isBusy) {
      this._armResultTimeout()
    }
  }

  /**
   * Last prompt ABANDONED — the turn that raised it is over, so release the
   * pause but do NOT re-arm.
   *
   * #7375: releasing the flag is the load-bearing half. It and the id set are
   * one piece of bookkeeping, and `notifyPermissionResolved` only unsets the
   * flag for an id still IN the set — so taking the ids without releasing it
   * wedged the flag true on any path that does not reach `_clearMessageState`,
   * leaving the inactivity warning, the hard cap and the stall recovery dead
   * for the rest of the session.
   */
  _onPendingPermissionsAbandoned() {
    this._resultTimeoutPaused = false
  }

  /**
   * Process one raw line from the CLI subprocess's stdout. Skips blanks
   * and JSON-parse failures, then resets the inactivity timer (#3884 —
   * every parsed event proves the subprocess is alive, so the timer was
   * never meant to be wall-clock from send) before handing the parsed
   * event off to `_handleEvent`. Extracted from the inline `rl.on('line')`
   * handler so tests can drive the production path without standing up
   * a real readline interface.
   *
   * @param {string} line
   * @param {object} [child] #9267: the child that wrote the line. When given and
   *   it is no longer the session's current child (the Stop safety timer retired
   *   it, or a respawn replaced it) the line is dropped before it can touch the
   *   turn state of whatever the session is doing now.
   */
  _handleStdoutLine(line, child) {
    if (child && this._child !== child) return
    if (!line.trim()) return

    let data
    try {
      data = JSON.parse(line)
    } catch {
      return
    }

    // _armResultTimeout is a no-op while paused for a pending permission,
    // so this is safe to call unconditionally on every event.
    this._armResultTimeout()

    this._handleEvent(data)
  }

  /**
   * Handle a single parsed JSON event from Claude CLI stdout.
   * Uses instance state (_currentMessageId, _currentCtx) instead of params.
   */
  _handleEvent(data) {
    switch (data.type) {
      case 'system': {
        if (data.subtype === 'init') {
          this._sessionId = data.session_id
          this._respawnCount = 0
          // #4929: resume confirmed — claude CLI fired its first system.init,
          // so the `--resume` (if any) succeeded. Clear the attempt tracker so
          // a later unrelated exit doesn't get misclassified as resume failure,
          // drop the stderr buffer (was only useful for failure diagnostics),
          // and release the one-shot fallback latch so a FUTURE unknown-resume
          // (e.g. user wipes ~/.claude/projects/ while chroxy keeps running and
          // then crashes) can fall back again.
          this._attemptedResumeId = null
          this._recentStderrLines = []
          this._didFallbackFromUnknownResume = false
          // #4828: bind the session-scoped logger now that session_id is
          // known. Subsequent log lines route through the WsServer log
          // fan-out (#4787) to dashboards bound to this session.
          this._log = loggerForSession('cli-session', data.session_id)
          // #3687: persist the actual model the CLI booted with so
          // sendSessionInfo (replay on reconnect / tab switch) reports the
          // truth instead of `null` when the user didn't specify a model.
          if (typeof data.model === 'string' && data.model) {
            this.bootedModel = data.model
          }
          ;(this._log || log).info(`Session initialized: ${data.session_id}`)
          this.emit('ready', {
            sessionId: data.session_id,
            model: data.model,
            tools: data.tools,
          })
          // Emit MCP server status if present (including empty list to clear stale state)
          if (Array.isArray(data.mcp_servers)) {
            if (data.mcp_servers.length > 0) {
              // #4828: session-scoped (post-init).
              ;(this._log || log).info(`MCP servers: ${data.mcp_servers.map(s => `${s.name}(${s.status})`).join(', ')}`)
            }
            this.emit('mcp_servers', { servers: data.mcp_servers })
          }
        } else if (data.subtype === 'compact_boundary') {
          // #6768: `claude -p --output-format stream-json` mirrors the SDK's
          // `SDKCompactBoundaryMessage` shape, so this is the CLI equivalent
          // of SdkSession's compact_boundary branch — parse the structured
          // `compact_metadata` into a distinct marker instead of the generic
          // fallback below, which would forward the literal string
          // `compact_boundary` with no human-readable text.
          const meta = parseCompactBoundaryMeta(data.compact_metadata)
          ;(this._log || log).info(
            `Context compacted (${meta.trigger}): ${meta.preTokens ?? '?'} -> ${meta.postTokens ?? '?'} tokens` +
              (meta.durationMs != null ? ` in ${meta.durationMs}ms` : '')
          )
          this.emit('message', {
            type: 'system',
            subtype: 'compact_boundary',
            content: formatCompactBoundaryContent(meta),
            compactMetadata: meta,
            timestamp: Date.now(),
          })
        } else if (data.subtype === 'task_started' || data.subtype === 'task_notification') {
          // #7340: the CLI's subagent lifecycle events. Until now these fell
          // into the generic branch below, which forwarded the literal string
          // "task_started" / "task_notification" to the client as a chat
          // bubble — noise in place of state.
          //
          // `task_started` is authoritative in two ways the tool_use block is
          // not: it carries `is_backgrounded` (the model's `run_in_background`
          // is a request; this is what the CLI actually did), and it identifies
          // subagents by `task_type` rather than by tool NAME, so tracking
          // survives a rename the way `Task` -> `Agent` was not survived.
          // `task_type: 'local_bash'` is a backgrounded shell — #4307's
          // surface, tracked separately, and never an agent.
          //
          // `task_notification` is the terminal signal. It is the ONLY thing
          // that clears a backgrounded agent now that the turn-end sweep no
          // longer does, so it is wired here rather than left to the sweep.
          // It fires for FAILED and STOPPED subagents too, not just completed
          // ones — every terminal status must clear the badge, or a subagent
          // that errored pins the session as working forever.
          if (data.subtype === 'task_started') {
            if (data.task_type === 'local_agent') {
              this._trackAgent({
                toolUseId: data.tool_use_id,
                description: typeof data.description === 'string' && data.description
                  ? data.description
                  : 'Background task',
                background: data.is_backgrounded === true,
                // #7340: authoritative -- the CLI's own account, so it
                // overwrites the model's request in BOTH directions. It is
                // also the evidence that this build emits task lifecycle
                // messages at all, which is what makes the turn-end exemption
                // safe: `task_notification` can arrive.
                authoritative: true,
              })
              // #7397: the one message that names both ids, so a later
              // `background_tasks_changed` list can be matched to this agent.
              this._noteAgentTaskId(data.tool_use_id, data.task_id, data.task_type)
            }
          } else {
            this._completeAgent(data.tool_use_id)
          }
        } else if (data.subtype === 'background_tasks_changed') {
          // #7397: Claude Code's full list of background tasks, sent on every
          // change. Used only to end tracked entries it no longer names (the
          // safety net for a missed `task_notification`); see
          // `_reconcileBackgroundTasksFromSnapshot`. Not chroxy's own
          // `background_tasks_changed` session event, which is claude-tui's.
          this._reconcileBackgroundTasksFromSnapshot(data)
        } else if (data.subtype === 'status') {
          // #8153 (review nit): mirrors SdkSession's 'status' branch —
          // `SDKStatusMessage` carries no `message`/`text` field, just
          // `status: 'compacting' | 'requesting' | null`, so the generic
          // fallback below would otherwise forward the bare literal string
          // "status" as a chat bubble. `status: null` means the previous
          // status cleared — nothing new to show, so it's suppressed
          // entirely rather than emitted as an empty/placeholder bubble.
          const statusText = formatStatusContent(data.status)
          if (statusText) {
            this.emit('message', {
              type: 'system',
              subtype: 'status',
              content: statusText,
              timestamp: Date.now(),
            })
          }
        } else {
          // Forward non-init system events (e.g. usage limits, sub-agent
          // notifications) as system messages to the client
          const text = data.message || data.text || data.subtype || 'System event'
          // #4828: session-scoped (non-init system event arrives after init).
          ;(this._log || log).info(`System event (${data.subtype || 'unknown'}): ${text}`)
          this.emit('message', {
            type: 'system',
            content: text,
            timestamp: Date.now(),
          })
        }
        break
      }

      case 'stream_event': {
        const event = data.event
        if (!event) break

        const messageId = this._currentMessageId
        const ctx = this._currentCtx
        if (!messageId || !ctx) break

        switch (event.type) {
          case 'message_start': {
            // #7393: a new API message (the next round of a tool loop) restarts
            // block indexes at 0. A reasoning block the last message never closed
            // must not absorb this one's block 0.
            this._closeThinking(ctx)
            break
          }

          case 'content_block_start': {
            const blockType = event.content_block?.type
            ctx.currentContentBlockType = blockType

            if (blockType === 'text') {
              if (!ctx.hasStreamStarted) {
                ctx.hasStreamStarted = true
                this.emit('stream_start', { messageId })
              }
            } else if (blockType === 'thinking' || blockType === 'redacted_thinking') {
              // #7393: the model's reasoning. Open its stream now (the "it is
              // thinking" signal); the text is held until the block closes.
              const key = event.index ?? 0
              this._thinkingStreams(ctx, messageId).open(key)
              if (blockType === 'redacted_thinking') (ctx.redactedThinking ??= new Set()).add(key)
            } else if (blockType === 'tool_use') {
              ctx.currentToolName = event.content_block.name
              ctx.toolInputChunks = ''
              ctx.toolInputBytes = 0
              ctx.toolInputOverflow = false
              // Delegate to the shared parser so CliSession + SdkSession
              // emit identical tool_start payloads (see
              // claude-stream-parser.js for the toolId-derivation rules).
              const toolStartData = buildToolStartData(messageId, event.content_block)
              // #4778: align ctx with the wire-emitted toolUseId so the
              // synthesized fallback (`${messageId}-tool` when
              // content_block.id is missing) propagates to
              // _applyToolInputSemantics → user_question / agent_spawned
              // and _activeAgents.set(). Without this, ctx.currentToolUseId
              // stayed undefined on the fallback path and downstream
              // payloads carried toolUseId=undefined.
              ctx.currentToolUseId = toolStartData.toolUseId
              this.emit('tool_start', toolStartData)
              // #4628: track so _clearMessageState (or _emitResult) can
              // sweep on turn-end if the API ever drops a tool_result.
              this._trackToolStart(toolStartData.toolUseId, event.content_block.name)
            }
            break
          }

          case 'content_block_delta': {
            const delta = event.delta
            if (!delta) break

            if (delta.type === 'text_delta' && ctx.currentContentBlockType === 'text') {
              if (!ctx.hasStreamStarted) {
                ctx.hasStreamStarted = true
                this.emit('stream_start', { messageId })
              }
              ctx.didStreamText = true
              this.emit('stream_delta', { messageId, delta: delta.text })
            } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
              // #7393: opening is idempotent, so a delta that beats its
              // content_block_start still lands in ONE stream. `signature_delta`
              // is not reasoning and falls through to nothing.
              const key = event.index ?? 0
              const streams = this._thinkingStreams(ctx, messageId)
              streams.open(key)
              streams.append(key, delta.thinking)
            } else if (delta.type === 'input_json_delta' && ctx.currentContentBlockType === 'tool_use') {
              if (typeof delta.partial_json === 'string' && !ctx.toolInputOverflow) {
                const chunkBytes = Buffer.byteLength(delta.partial_json, 'utf8')
                if (ctx.toolInputBytes + chunkBytes > this._maxToolInput) {
                  ctx.toolInputChunks = ''
                  ctx.toolInputOverflow = true
                  // #4828: session-scoped (stream_event fires post-init).
                  ;(this._log || log).warn(`toolInputChunks exceeded ${this._maxToolInput} bytes, discarding buffer`)
                  this.emit('error', {
                    message: `Tool input too large (>${Math.round(this._maxToolInput / 1024)}KB) for ${ctx.currentToolName || 'unknown tool'} — input was truncated`,
                  })
                } else {
                  ctx.toolInputChunks += delta.partial_json
                  ctx.toolInputBytes += chunkBytes
                  // #8135 (review on #7346): do NOT forward this raw
                  // chunk as a live `tool_input_delta` — a secret can
                  // straddle chunk boundaries (e.g. "export TOKEN=sk-"
                  // in one delta, "ant-api03-…" in the next), so a
                  // per-chunk value can't be redacted safely, and
                  // mid-stream partial JSON can't be parsed to run the
                  // structured sanitizer over it either. The sanitized
                  // FULL input is instead delivered as a single
                  // `tool_input_delta` once the block finalizes — see
                  // `_captureFinalizedToolInput` at `content_block_stop`,
                  // a few ms later (execution, not this streaming
                  // window, is the long part of a Bash call).
                }
              }
            }
            break
          }

          case 'content_block_stop': {
            if (ctx?.thinking) {
              // #7393: close the reasoning block this stop belongs to (a no-op
              // for any other block type).
              const key = event.index ?? 0
              ctx.thinking.close(key, { redacted: ctx.redactedThinking?.delete(key) === true })
            }
            const stoppedToolUseId = ctx?.currentToolUseId // #9287: marked executing below, after the reset
            if (ctx && ctx.currentToolName) {
              // #7346: backfill EVERY tool's finalized input (not just the
              // four special-cased by _applyToolInputSemantics below) so a
              // generic Bash/Read/etc. call's input rides out on its
              // tool_result instead of staying null forever — the actual
              // root cause of the "(no input)" bug, in flight AND after
              // completion/session-switch replay. Must run before
              // _applyToolInputSemantics only by convention (the two are
              // independent; ordering doesn't matter since neither mutates
              // ctx.toolInputChunks).
              this._captureFinalizedToolInput(ctx)
              this._applyToolInputSemantics(ctx)
            }
            if (ctx) {
              ctx.currentContentBlockType = null
              ctx.currentToolName = null
              ctx.currentToolUseId = null
              ctx.toolInputChunks = ''
            }
            // #9287: the block is complete, so the tool starts executing (silence is now the tool's).
            // After the reset above: the re-arm must not see this block as still streaming.
            if (stoppedToolUseId) this._markToolExecuting(stoppedToolUseId)
            break
          }
        }
        break
      }

      case 'assistant': {
        // The assistant event fires repeatedly with --include-partial-messages,
        // delivering incrementally growing text content. When stream_event events
        // provide real-time deltas, we skip assistant text (didStreamText guard).
        // Otherwise, derive streaming from the incremental assistant text growth
        // so the dashboard shows real-time token-by-token rendering.
        const ctx = this._currentCtx
        const messageId = this._currentMessageId
        const content = data.message?.content
        this.emit('assistant_response', { responseId: data.message?.id ?? data.uuid, text: assistantResponseText(content) })
        if (ctx) ctx.assistantResponseSeen = true
        // #9287: a full message carries only complete tool_use blocks. This covers a stream
        // without partial events; with them `content_block_stop` got there first (the set add is then a no-op; the re-arm still runs).
        if (Array.isArray(content)) {
          for (const block of content) if (block?.type === 'tool_use') this._markToolExecuting(block.id)
        }
        if (Array.isArray(content) && ctx && messageId) {
          // If stream_event deltas already drove streaming, skip assistant text
          if (ctx.didStreamText) {
            break
          }

          // Concatenate all text blocks to handle multi-block content safely
          let fullText = ''
          for (const block of content) {
            if (block.type === 'text' && block.text) fullText += block.text
          }

          const prevLen = ctx.assistantTextSeen
          if (fullText.length > prevLen) {
            if (!ctx.hasStreamStarted) {
              ctx.hasStreamStarted = true
              this.emit('stream_start', { messageId })
            }
            this.emit('stream_delta', { messageId, delta: fullText.slice(prevLen) })
            ctx.assistantTextSeen = fullText.length
          }
          // tool_use blocks are handled by content_block_start → tool_start event;
          // emitting them here too would create duplicate tool messages in the app
        }
        break
      }

      case 'user': {
        // Tool result content blocks appear in user-role messages during the tool loop
        emitToolResults(data.message?.content, this)
        break
      }

      case 'result': {
        if (data.session_id) {
          this._sessionId = data.session_id
        }

        const messageId = this._currentMessageId
        const ctx = this._currentCtx

        if (!ctx?.assistantResponseSeen && typeof data.result === 'string') {
          this.emit('assistant_response', { text: assistantResponseText(data.result) })
        }

        // #7393: a turn can end under an open reasoning block; finalise it so the
        // client's "Thinking…" settles, before anything else this result emits.
        this._closeThinking(ctx)

        // #5064 — Fallback for turns that complete without ever emitting
        // streamed assistant text. The canonical case is `/compact`: the
        // CLI returns the compaction summary in `data.result` but emits
        // either no `assistant` event at all, or one with empty/no-growth
        // text content, so the dashboard sees nothing. Mirror the SDK
        // fallback (sdk-session.js:801) and surface `data.result` as a
        // `message` of type `response` before the `result` event fires.
        // Guard on !hasStreamStarted so normal streamed turns aren't
        // double-emitted.
        //
        // #5088 — Same silent-disappear pattern for error-subtype text.
        // Some result events carry human-readable text in `data.error.subtype`
        // (e.g. permission_denied, usage_limit_exceeded) without any
        // streamed assistant content. Surface that text by emitting a
        // `type: 'error'` message (→ `messageType: 'error'` on the wire) so
        // downstream consumers render it as a distinct error bubble rather
        // than a normal reply. The `data.result` path above takes priority —
        // only fall back to error-subtype text when `data.result` was
        // missing/empty so we never double-emit for the same turn.
        if (!ctx?.hasStreamStarted && typeof data.result === 'string' && data.result.length > 0) {
          this.emit('message', {
            type: 'response',
            content: data.result,
            timestamp: Date.now(),
          })
        } else if (
          !ctx?.hasStreamStarted &&
          typeof data.error?.subtype === 'string' &&
          data.error.subtype.length > 0
        ) {
          this.emit('message', {
            type: 'error',
            content: data.error.subtype,
            timestamp: Date.now(),
          })
        }

        // Close any open stream before emitting result
        if (ctx?.hasStreamStarted) {
          this.emit('stream_end', { messageId })
        }

        // Emit plan_ready before clearing state — the turn that calls
        // ExitPlanMode ends with a normal result event
        if (this._inPlanMode && this._planAllowedPrompts !== null) {
          this.emit('plan_ready', { allowedPrompts: this._planAllowedPrompts })
          this._inPlanMode = false
          this._planAllowedPrompts = null
        }

        this.emit('result', {
          sessionId: data.session_id,
          // #5629: `total_cost_usd` is forwarded verbatim from claude's
          // stream-json result. Historically this was `null` for subscription
          // runs (no dollar charge). On/after 2026-06-15 claude-cli draws on
          // the metered programmatic-credit pool, so this becomes REAL credit
          // spend — the session-manager finite-cost gate accumulates it the
          // same way it does api-key spend (see _trackUsage / the billing-class
          // cost contract there). No code change needed here; the field just
          // starts carrying a finite number for those runs.
          cost: data.total_cost_usd,
          duration: data.duration_ms,
          usage: data.usage,
          // #6692: the CLI's stream-json result is produced by the same
          // runtime as the SDK's; when it carries modelUsage/num_turns/
          // duration_api_ms, forward them — all three degrade to null on
          // older CLI builds that omit them.
          numTurns: Number.isFinite(data.num_turns) ? data.num_turns : null,
          apiDurationMs: Number.isFinite(data.duration_api_ms) ? data.duration_api_ms : null,
          modelUsage: normalizeSdkModelUsage(data.modelUsage),
          // #7326: the CLI's result is the same message the SDK's is, so it
          // carries the same stop_reason / subtype / terminal_reason.
          declarationEligible: sdkDeclarationEligible(data),
          ...turnOutcomeField(outcomeFromSdkResult(data)),
          // #9241: `aborted_*` is the child saying the abort ended the turn.
          ...(outcomeFromSdkResult(data) === 'stopped' ? { stopRequested: true } : {}),
        })

        // Message complete — ready for next message.
        // #7340: the CLI's own `result` message -- the child is alive and
        // reported the turn over itself, so a confirmed-backgrounded subagent
        // survives the sweep and clears later on `task_notification`. This and
        // SdkSession's `result` are the ONLY two sites that may pass this flag;
        // see the contract on `BaseSession._clearMessageState`.
        // #7376: `completion: 'normal'` -- the child's own `result` ended the
        // turn, so a Stop requested during it may have cut its tools off.
        this._clearMessageState({ turnEndedCleanly: true, completion: 'normal' })
        break
      }
    }
  }

  /**
   * #7346: backfill the finalized tool input onto `_inFlightToolStarts`
   * (base-session.js `_recordToolInput`, which sanitizes + size-caps it
   * — see #8135/#8136) so `tool-result.js`'s `emitToolResults` can
   * attach it to the matching `tool_result` via `_getTrackedToolInput`.
   * Runs for every tool (unlike `_applyToolInputSemantics`, which only
   * parses to drive four special-cased tools' session state) — the
   * #7346 root cause was that nothing captured the finalized input for
   * a generic Bash/Read/etc. call, so it stayed `null` forever: not
   * just in flight, but in the persisted `tool_start` history entry a
   * session-switch replay rebuilds from.
   *
   * #8135 (review): also delivers the SANITIZED full input as a
   * single-shot `tool_input_delta` right here, so the in-flight panel
   * lights up within milliseconds of the block finalizing — long
   * before the tool actually finishes executing (the #4341 client
   * fallback already renders whatever lands in `toolInputPartial`; one
   * complete-JSON chunk parses via `tryParseCompleteJson` exactly like
   * many partial ones would have). This REPLACES the raw per-chunk
   * `tool_input_delta` streaming `content_block_delta` used to do
   * (removed — see the comment there): a secret can straddle chunk
   * boundaries and mid-stream partial JSON can't be sanitized, so the
   * safe delivery point is "sanitize the complete parsed value, then
   * send it once."
   *
   * Best-effort and silent on failure: a JSON parse error (malformed
   * chunk) or an empty buffer (the overflow path already reset
   * `ctx.toolInputChunks` to `''` and told the user via the `error`
   * event emitted at accumulation time) simply skips both the backfill
   * and the delta — the tool_start entry's `input` stays `null` and the
   * client shows the "(input not received yet)" placeholder (#7346
   * direction 3) rather than a stale or fabricated value.
   *
   * @param {{ currentToolUseId: string|null, toolInputChunks: string }} ctx
   * @private
   */
  _captureFinalizedToolInput(ctx) {
    const toolUseId = ctx.currentToolUseId
    if (!toolUseId || !ctx.toolInputChunks) return
    let parsed
    try {
      parsed = JSON.parse(ctx.toolInputChunks)
    } catch {
      // Malformed/truncated JSON — nothing to backfill or deliver.
      return
    }
    const sanitized = this._recordToolInput(toolUseId, parsed)
    // `null`/`undefined` means "known to have no input" (or the parse
    // above legitimately produced one of those) — the placeholder logic
    // covers that case on its own; don't ship a literal "null" chunk.
    if (sanitized === null || sanitized === undefined) return
    const messageId = this._currentMessageId
    if (!messageId) return
    this.emit('tool_input_delta', {
      messageId,
      toolUseId,
      partialJson: JSON.stringify(sanitized),
    })
  }

  /**
   * Apply session-state side effects for tools whose accumulated
   * `toolInputChunks` JSON drives plan-mode flags, agent tracking, or
   * user-question prompts. Called at `content_block_stop` once the full
   * tool input has been buffered. Delegates the wire-format parsing to
   * the shared {@link extractToolInputSemantics} so SdkSession (which
   * receives the full input directly in `_handleToolUseBlock`) cannot
   * drift in how it interprets the same tool names.
   *
   * `ctx.toolInputChunks` is the empty string after overflow discard, so
   * AskUserQuestion / Task / ExitPlanMode paths that need a real payload
   * are naturally skipped on overflow; EnterPlanMode takes the no-input
   * path and still fires.
   *
   * @param {{ currentToolName: string|null, currentToolUseId: string|null, toolInputChunks: string }} ctx
   * @private
   */
  _applyToolInputSemantics(ctx) {
    const toolName = ctx.currentToolName
    const toolUseId = ctx.currentToolUseId
    // `parseSucceeded` tracks whether the buffered JSON parsed without
    // throwing — distinct from `parsed != null`, because JSON.parse can
    // legally return falsy values (0, false, '', null) and the
    // pre-extraction code emitted on any successful parse regardless of
    // the parsed value. Gating on truthiness would silently drop those
    // payloads. (#4774 Copilot review)
    let parsed = null
    let parseSucceeded = false
    if (ctx.toolInputChunks) {
      try {
        parsed = JSON.parse(ctx.toolInputChunks)
        parseSucceeded = true
      } catch (err) {
        // Parse-failure logging matches the per-tool pre-extraction
        // messages so existing log scraping continues to work.
        if (toolName === 'AskUserQuestion') {
          // #4828: session-scoped (tool parsing runs strictly post-init).
          ;(this._log || log).error(`Failed to parse AskUserQuestion input: ${err.message}`)
          return
        }
        // #7340: `Agent` alongside `Task` here too. Control flow is identical
        // either way (both `return`), so only the diagnostic differed -- which
        // is exactly how a roster gets fixed in three places and missed in the
        // fourth. A subagent spawn whose input failed to parse would have been
        // logged as a generic tool under the current tool name.
        if (toolName === 'Task' || toolName === 'Agent') {
          ;(this._log || log).warn(`Failed to parse ${toolName} tool input: ${err.message}`)
          return
        }
        if (toolName === 'ExitPlanMode') {
          ;(this._log || log).warn(`Failed to parse ExitPlanMode input: ${err.message}`)
          // ExitPlanMode falls through with parseSucceeded=false so the
          // empty allowedPrompts default still applies.
        }
      }
    }

    const semantics = extractToolInputSemantics(toolName, parsed)
    if (!semantics) return

    switch (semantics.kind) {
      case 'ask_user_question': {
        // The pre-extraction code required a non-empty buffer AND a
        // successful parse before emitting; preserve that gate via
        // `parseSucceeded` (truthiness of `parsed` would drop legal
        // falsy JSON values).
        if (!parseSucceeded) return
        // #4828: session-scoped.
        ;(this._log || log).info(`AskUserQuestion detected (${toolUseId})`)
        this._waitingForAnswer = true
        // #7457 -- co-located with the flag (see the constructor).
        this._pendingQuestion = { toolUseId, questions: semantics.payload.questions ?? [] }
        this.emit('user_question', {
          toolUseId,
          questions: semantics.payload.questions,
        })
        return
      }
      case 'task': {
        if (!parseSucceeded) return
        // #7340: this records the MODEL'S REQUEST (`run_in_background`) into
        // `background`. It does NOT exempt the agent from the turn-end sweep —
        // `backgroundConfirmed` does, and only the CLI's own `task_started` can
        // set that. Exempting on an unconfirmed request would strand an agent
        // on a build that emits no task lifecycle events, because the same
        // event is what proves a terminal `task_notification` can arrive.
        // `task_started` may correct this value in EITHER direction;
        // `_trackAgent` upgrades rather than re-emits, so either order is fine.
        this._trackAgent({
          toolUseId,
          description: semantics.payload.description,
          background: semantics.payload.background,
        })
        return
      }
      case 'enter_plan': {
        this._inPlanMode = true
        this.emit('plan_started')
        return
      }
      case 'exit_plan': {
        this._planAllowedPrompts = semantics.payload.allowedPrompts
        return
      }
    }
  }

  /**
   * #7393 — the turn's reasoning streams, created on first use. Lives on the
   * per-turn `ctx` so it dies with the turn, and is built lazily so a ctx built
   * without it (tests, an older shape) still works.
   */
  _thinkingStreams(ctx, messageId) {
    return (ctx.thinking ??= new ThinkingStreams((event, data) => this.emit(event, data), messageId))
  }

  /**
   * #7393 — finish every open reasoning block of `ctx` and forget which of them
   * were `redacted_thinking`. The two must go together: a redacted block that
   * never got its stop would otherwise leave its index in the set, and a later
   * plain block at that index would be shown as the redacted marker.
   */
  _closeThinking(ctx) {
    if (!ctx) return
    // A redacted block closes as the marker even when its stop never came.
    for (const key of ctx.redactedThinking ?? []) ctx.thinking?.close(key, { redacted: true })
    ctx.thinking?.closeAll()
    ctx.redactedThinking?.clear()
  }

  /**
   * Clear per-message state, marking us as ready for the next message.
   * After clearing, drains the next item from _pendingQueue (if any) so
   * that all queued messages are eventually delivered in FIFO order.
   */
  // #7340: forward the opts to super. `turnEndedCleanly` decides whether a
  // confirmed-backgrounded subagent survives BaseSession's turn-end sweep;
  // an override that drops it silently disables the exemption.
  _clearMessageState(opts) {
    super._clearMessageState(opts)
    this._turnToolIds.clear() // #9287: nothing of this turn gates the next turn's stall timer
    this._turnToolsResolved.clear()
    this._waitingForAnswer = false
    this._pendingQuestion = null // #7457 -- co-located with the flag.
    this._currentCtx = null
    // #7335: this is the ONE funnel every turn end passes through — the normal
    // `result`, the hard cap, the interrupt safety timeout, destroy() — and it
    // used to drop `_pendingPermissionIds` on the floor without telling anyone.
    // Expiring here rather than only at the individual death sites is the
    // difference between a guard wired to the callers someone remembered and
    // one wired to all of them (docs/false-safety-guards.md). Idempotent: a
    // no-op when the set is already empty, which it is on the paths that
    // expired explicitly moments earlier.
    // #7382: the expire itself moved to BaseSession._clearMessageState (called
    // by super above), so every provider inherits it rather than each wiring
    // its own. The explicit calls in _killAndRespawn / _handleChildClose stay:
    // both reach this funnel via _emitInterruptedTurnResult, which early-returns
    // when the session is not busy.
    // Reset permission pause bookkeeping — the next message starts fresh.
    this._pendingPermissionIds.clear()
    this._resultTimeoutPaused = false
    // If plan mode is active but ExitPlanMode never arrived (interrupt/crash),
    // the flag is stale — reset it. In normal flow, _planAllowedPrompts is
    // non-null (set by ExitPlanMode) and plan_ready has already been emitted
    // + both flags reset before we reach here.
    if (this._inPlanMode && this._planAllowedPrompts === null) {
      this._inPlanMode = false
    }
    this._planAllowedPrompts = null
    if (this._interruptTimer) {
      clearTimeout(this._interruptTimer)
      this._interruptTimer = null
    }

    // Drain the next queued message on the next tick so that any synchronous
    // 'result' event listeners finish before sendMessage() is called.
    // This prevents re-entrancy where both a result listener and the drain
    // both call sendMessage() in the same tick, sending two messages when
    // only one is expected.
    //
    // #5936: two distinct queues drain here, in priority order:
    //   1. `_outgoingQueue` (shared, BaseSession) — mid-turn send-while-busy
    //      follow-ups. Flushed via dequeueNextOutgoing() (which emits
    //      message_dequeued + re-dispatches on nextTick). This is the common
    //      case after a normal turn.
    //   2. `_pendingQueue` (CLI-only) — messages that arrived while the child
    //      process was NOT ready (pre-init / respawn). Pre-#5936 behaviour,
    //      unchanged. Only drained when the outgoing queue is empty so a single
    //      turn flushes exactly one message and the next `result` flushes the
    //      next (each re-dispatch re-sets _isBusy).
    if (this._processReady) {
      if (this._outgoingQueue.length > 0) {
        this.dequeueNextOutgoing()
      } else if (this._pendingQueue.length > 0) {
        this._drainNextPendingAfterResult()
      }
    }
  }

  /**
   * Kill the current child process (if any) and respawn.
   * Suppresses auto-respawn during the kill, clears timers, and starts fresh.
   *
   * @param {string} [terminatedReason] #7376: why the turn is being ended
   *   (`permission_mode_switch` / `model_switch`). Passed in by each caller
   *   rather than inferred -- this is shared by the panic-button and a mid-turn
   *   model change -- and stamped onto the synthetic `tool_result` of every tool
   *   the dying turn left in flight.
   */
  _killAndRespawn(terminatedReason) {
    // #7335: retire the prompts the dying turn was blocked on BEFORE
    // _emitInterruptedTurnResult, which reaches _clearMessageState and wipes
    // `_pendingPermissionIds` silently. Ordering is the whole fix: after that
    // call there is nothing left to tell the client about, which is exactly
    // how the card ended up stranded live on screen with a dead Allow button.
    this._expirePendingPermissions('Permission request expired (the turn it belonged to was interrupted and the session restarted)')

    // #7340: the child is about to be gone (or already is), and with it every
    // subagent it was running. `task_notification` -- the ONLY signal that
    // clears a confirmed-backgrounded agent now that the turn-end sweep spares
    // it -- can never arrive, so drain them here or the session claims to be
    // working for the rest of the daemon's life.
    //
    // Needs its OWN call for the same reason `_expirePendingPermissions` above
    // does (#7335): both reach the `_clearMessageState` funnel via
    // `_emitInterruptedTurnResult`, which early-returns when the session is not
    // busy -- and "not busy with a backgrounded agent still running" is the
    // exact state the exemption creates. Idempotent, and the funnel's own
    // unconditional sweep covers the busy case.
    this._completeAgents()

    // #7611: the same child-is-going-away reasoning for background SHELLS.
    // `killProcessTree` below (since #7608) signals the child's whole descendant
    // tree, which includes the shells the agent started with
    // `run_in_background`, and nothing can poll or hear back from them after
    // this. Forget them here — before `_emitInterruptedTurnResult`, so a
    // listener of its `result` already sees the truthful `isRunning` — or the
    // tracker keeps the session 'running' (immune to the idle timeout) until the
    // 4 h hard-quiesce reap. NOT `_destroyPendingBackgroundShells`: that is the
    // end-of-session teardown and also drops the activity tree. A no-op for a
    // provider that tracks no shells.
    this._clearPendingBackgroundShells()

    // #4471: emit synthetic terminating events BEFORE setting _respawning,
    // otherwise the _handleChildClose guard short-circuits and the dashboard
    // never receives `agent_idle` — Stop stays stuck on panic-button +
    // mid-turn setModel paths.
    this._emitInterruptedTurnResult(0, terminatedReason)

    this._respawning = true
    this._processReady = false
    // #4887 — DO NOT null `_sessionId` here. `start()` reads it as the
    // `--resume` argument; clearing it would force the respawned subprocess
    // to mint a brand-new conversation and the model would see the new user
    // message with no prior turns — exactly the cold-start failure in #4887.
    // The session id is re-confirmed by the next `system.init` (claude CLI
    // echoes the resumed id back), so the in-process value stays accurate
    // even on the rare fork case.
    // #4828: drop the session-scoped logger so the next init re-binds it
    // (the underlying session_id is unchanged on a normal resume, but the
    // logger context is re-created on every init for symmetry with first-
    // boot — cheap and avoids any stale closure).
    this._log = null

    // #4887 — the respawned child re-attaches to the prior conversation via
    // `--resume <_sessionId>`. The append/system bucket still rides on
    // `--append-system-prompt` at spawn (already in the new argv). The
    // prepend bucket is concatenated onto the FIRST user message; a respawn
    // means the next sendMessage() is once again that first message. Reset
    // the flag so the prepend bucket flows through on the next turn (#3225).
    this._skillsPrepended = false

    if (this._interruptTimer) {
      clearTimeout(this._interruptTimer)
      this._interruptTimer = null
    }

    if (this._respawnTimer) {
      clearTimeout(this._respawnTimer)
      this._respawnTimer = null
    }
    this._respawnScheduled = false

    // #3966: release the soft + hard inactivity timers armed for the dropped
    // turn. The panic-button path (`setPermissionMode('auto')` while busy)
    // and `setModel` mid-turn both detach the in-flight message context, so
    // these timers would otherwise either fire `_handleHardTimeout` against
    // a stale messageId or linger past test boundaries as phantom timers.
    if (this._resultTimeout) {
      clearTimeout(this._resultTimeout)
      this._resultTimeout = null
    }
    if (this._hardTimeout) {
      clearTimeout(this._hardTimeout)
      this._hardTimeout = null
    }
    // #4467: release the stream-stall timer too for the same reason.
    if (this._streamStallTimeout) {
      clearTimeout(this._streamStallTimeout)
      this._streamStallTimeout = null
    }
    this._resultTimeoutPaused = false

    this._cleanupReadlines()

    if (this._child) {
      const oldChild = this._child
      this._child = null

      let didClose = false
      const respawn = () => {
        if (didClose) return
        didClose = true
        this._respawning = false
        this._respawnCount = 0
        if (this._destroying) return
        this.start()
      }

      oldChild.on('close', () => {
        clearTimeout(forceKillTimer)
        respawn()
      })

      // Force-kill after 10s if process doesn't exit cleanly
      const forceKillTimer = setTimeout(() => {
        if (!didClose) {
          // #4828: session-scoped if init has fired before kill.
          ;(this._log || log).warn('Process did not exit after 10s, force-killing')
          try {
            forceKill(oldChild)
          } catch (_err) {
            // Process may already be gone, that's fine
          }
          respawn()
        }
      }, 10000)
      // #6043: fire-and-forget respawn safety net — never gate process exit on
      // it. Respawn runs either off the child's 'close' or this fallback; if the
      // loop is otherwise dead the process is exiting and there is nothing to
      // respawn into, so holding the loop open for 10s only leaks (notably in
      // tests with a mock child that never emits 'close').
      if (typeof forceKillTimer.unref === 'function') forceKillTimer.unref()

      // #6643 — on Windows a plain SIGTERM only TerminateProcess-es the cmd.exe
      // shim wrapping a `.cmd` provider (claude/codex/…); the real node
      // grandchild is orphaned and the wrapper's `close` above then cancels the
      // forceKill escalation before it can fire. killProcessTree reaps the whole
      // tree — since #7606 on POSIX too (graceful SIGTERM to every descendant,
      // enumerated before the child is signalled).
      killProcessTree(oldChild)
    } else {
      this._respawning = false
      this._respawnCount = 0
      if (!this._destroying) {
        this.start()
      }
    }
  }

  /** Clean up readline interfaces */
  _cleanupReadlines() {
    if (this._rl) {
      this._rl.close()
      this._rl = null
    }
    if (this._stderrRL) {
      this._stderrRL.close()
      this._stderrRL = null
    }
  }

  /**
   * Change the model used for subsequent messages.
   * Kills the current process and respawns with the new model (new session).
   * #5374: BaseSession.setModel owns the guard + resolve and fires this hook.
   */
  _onModelChanged() {
    // #4828: session-scoped if init has fired before the model change.
    ;(this._log || log).info(`Model changed to ${this.model || 'default'}, restarting process`)
    this._killAndRespawn('model_switch')
  }

  /**
   * Base dir for the per-session permission-mode sidecar dirs (#7337).
   * Exposed so the boot sweep and its tests name it once.
   */
  static get PERMISSION_MODE_SIDECAR_BASE() { return join(tmpdir(), 'chroxy-claude-cli') }

  /**
   * #7337: boot-time sweep of sidecar dirs orphaned by a crash. destroy()
   * removes a session's own dir, but a SIGKILL leaks it, so a long-lived host
   * accumulates one per crashed session. Same ownership rule as the claude-tui
   * sink sweep and the same implementation — only dirs whose `owner.pid` is
   * DEAD are removed, so a live daemon's dirs (including this one's) are kept
   * and the sweep is safe to run unconditionally at boot.
   *
   * @param {object} [logger] - logger with info/warn (defaults to module log)
   * @returns {{swept:number, kept:number}}
   */
  static sweepStaleSidecarDirs(logger = log) {
    return sweepStaleOwnedDirs(CliSession.PERMISSION_MODE_SIDECAR_BASE, {
      logger,
      label: 'claude-cli permission-mode sidecar',
    })
  }

  /**
   * #7337: create the re-readable permission-mode sidecar and seed it with the
   * session's current mode. Idempotent — a respawn calls start() again and must
   * keep the SAME path, because the sidecar the still-draining old child holds
   * in its env has to stay valid until that child is gone.
   *
   * Only meaningful when permissions are enabled: with no port there is no hook
   * endpoint, so `permission-hook.sh` never runs and the mode is moot. A failed
   * initial write leaves `_permissionModeFile` null and the session falls back
   * to env-var-only mode — losing the ability to hot-swap the mode is bad, but
   * failing session start over a /tmp write is worse (same trade ClaudeTuiSession
   * makes at #4013).
   */
  _ensurePermissionModeSidecar() {
    if (!this._port) return
    const mode = this.permissionMode || 'approve'

    // Re-seed on EVERY start(), not only the first. The path is kept stable
    // across a respawn (a still-draining old child holds it in its env), but
    // the CONTENTS must be re-asserted, because the file outranks the env var
    // in the hook's resolution order. Without this, a mid-session write that
    // failed (ENOSPC / EROFS / EIO) left the sidecar holding the OLD mode while
    // the respawned child carried the NEW one in CHROXY_PERMISSION_MODE — and
    // the hook read the file. A tighten to `approve` would then keep
    // auto-allowing for the rest of the session while the daemon, the state
    // file and the UI all said `approve`. The respawn was documented as the
    // repair and was not one.
    if (this._permissionModeFile) {
      try {
        writePermissionModeSidecarAtomic(this._permissionModeFile, mode)
        return
      } catch (err) {
        // The existing file is now untrustworthy — and a stale file is WORSE
        // than none, because it outranks the correct env var. Drop it so the
        // hook falls back to CHROXY_PERMISSION_MODE, then try a fresh dir below.
        ;(this._log || log).warn(`permission-mode sidecar re-seed failed (${err.message}) — dropping the stale sidecar so the hook falls back to the env var`)
        this._cleanupPermissionModeSidecar()
      }
    }

    let dir = null
    try {
      const base = ensureOwnedBaseDir(CliSession.PERMISSION_MODE_SIDECAR_BASE)
      dir = join(base, `s-${randomUUID()}`)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      // Stamp the owning pid so the boot-time sweep can tell a live daemon's
      // dir from one orphaned by a crash. Best-effort: a missing pidfile just
      // makes the dir sweep-eligible after a grace window, which is the safe
      // default for an orphan.
      try { writeFileSync(join(dir, OWNER_PID_FILE), String(process.pid)) } catch { /* best effort */ }
      const path = join(dir, 'permission-mode')
      writePermissionModeSidecarAtomic(path, mode)
      this._permissionModeDir = dir
      this._permissionModeFile = path
    } catch (err) {
      // Remove the dir we just created, if we got that far — otherwise a
      // persistent write failure leaks one dir per respawn, and because
      // owner.pid names this LIVE daemon the boot sweep keeps every one of
      // them for the daemon's whole lifetime.
      if (dir) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } }
      ;(this._log || log).warn(`permission-mode sidecar unavailable (${err.message}) — falling back to env-var-only mode; a mid-session permission switch will not reach the running process until it respawns`)
      this._permissionModeFile = null
      this._permissionModeDir = null
    }
  }

  /** Remove the sidecar dir created by _ensurePermissionModeSidecar. */
  _cleanupPermissionModeSidecar() {
    if (this._permissionModeDir) {
      try { rmSync(this._permissionModeDir, { recursive: true, force: true }) }
      catch (err) { (this._log || log).warn(`permission-mode sidecar cleanup failed: ${err.message}`) }
    }
    this._permissionModeDir = null
    this._permissionModeFile = null
  }

  _onPermissionModeChanged(mode) {
    // #7337: publish to the sidecar FIRST. `permission-hook.sh` prefers the
    // file over CHROXY_PERMISSION_MODE and re-reads it on every tool call, so
    // this takes effect immediately — including for the child that is still
    // alive right now. Without it the only channel was the respawn below, which
    // does not land until the old child's `close` fires (up to the 10s
    // force-kill grace in _killAndRespawn), and every PreToolUse hook that old
    // child raises in the meantime resolves the STALE mode. That is #7337: a
    // Bash approval card on a session whose state file already read `"auto"`.
    if (this._permissionModeFile) {
      try {
        writePermissionModeSidecarAtomic(this._permissionModeFile, mode)
      } catch (err) {
        // Hook precedence is file -> env var, so a sidecar left holding the
        // PREVIOUS mode outranks the correct value in CHROXY_PERMISSION_MODE —
        // and on a TIGHTEN that is fail-open. Remove it rather than leave it:
        // the hook then falls back to the env var, and start()'s re-seed
        // rebuilds a fresh sidecar on the respawn below. Leaving it in place
        // pinned the old mode for the whole session.
        ;(this._log || log).warn(`failed to write permission-mode sidecar (${err.message}) — removing it so the hook falls back to the spawn env var until the respawn re-seeds`)
        this._cleanupPermissionModeSidecar()
      }
    }

    // #3729 panic-button semantics: BaseSession.setPermissionMode lets `'auto'`
    // bypass the `_isBusy` guard, so flipping to auto mid-turn IS destructive —
    // the in-flight `claude -p` process is killed and respawned, dropping the
    // current turn. This is by design (parity with SDK auto-resolve of pending
    // prompts); see #3735 for the regression test pinning this behavior. The
    // respawn is still required for the OTHER mode channel: `--permission-mode
    // bypassPermissions` / `plan` is argv, not env, so only a new process picks
    // it up (buildClaudeCliArgs). The sidecar covers the hook; the respawn
    // covers claude's own flag.
    // #4828: session-scoped if init has fired.
    ;(this._log || log).info(`Permission mode changed to ${mode}, restarting process`)
    this._killAndRespawn('permission_mode_switch')
  }

  getRestartBlockers() {
    const reasons = super.getRestartBlockers()
    // Messages acknowledged as `queued` while the CLI child warms up or
    // respawns live here, NOT in `_outgoingQueue` (see sendMessage's
    // `!_processReady` branch) — a restart would drop them (#8324).
    const pending = this._pendingQueue.length
    if (pending > 0) reasons.push(`${pending} message(s) queued while the CLI is not ready`)
    return reasons
  }

  /**
   * #7457 -- the AskUserQuestion this child is parked on stdin for, if any.
   *
   * A read-through of `_pendingQuestion`, which is written and cleared in the
   * same statement block as `_waitingForAnswer` at every one of that flag's
   * four sites -- construction, the emit, the `_clearMessageState` turn-end
   * funnel ("the ONE funnel every turn end passes through": normal `result`,
   * hard cap, interrupt safety timeout, destroy) and `respondToQuestion`. So it
   * cannot report a question the child has stopped waiting on.
   *
   * It reads `_pendingQuestion` ALONE and does not re-check `_waitingForAnswer`.
   * The two are set and cleared together, so the extra clause could never
   * change an answer -- and it would make every one of those null-outs
   * unfalsifiable, since the flag would mask a leaked payload
   * (docs/false-safety-guards.md: a guard whose only two states are green).
   * `tests/pending-question-resend.test.js` asserts the co-location mechanically
   * rather than trusting this paragraph.
   *
   * @returns {{ toolUseId: string, questions: object[] }[]}
   */
  getPendingQuestions() {
    const pending = this._pendingQuestion
    if (!pending) return []
    return [{ toolUseId: pending.toolUseId, questions: pending.questions }]
  }

  /**
   * Send a response to an AskUserQuestion prompt.
   * Claude is waiting for user input on stdin mid-turn, so we bypass
   * the _isBusy check and write directly.
   *
   * #9912: the answer is written as a `user` message, which Claude Code runs
   * through its slash-command processor like any prompt, so it gets the same
   * `/model` backstop as `sendMessage`, on the exact text written. A refused
   * answer is not written, the question stays pending (`_waitingForAnswer`,
   * `_pendingQuestion`) and `false` tells the handler it was not delivered.
   */
  respondToQuestion(text, _answersMap, _toolUseId, opts) {
    if (!this._child || !this._waitingForAnswer) return
    // #9531: an Other answer's typed text, not the Other label.
    const answerText = freeformAnswerText(text, opts)
    if (this._refuseMismatchedModelCommand(answerText, undefined, { exactText: true })) return false
    this._waitingForAnswer = false
    this._pendingQuestion = null // #7457 -- co-located with the flag.
    const ndjson = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: answerText }],
      },
    })
    try {
      this._child.stdin.write(ndjson + '\n')
    } catch (err) {
      // #4828: session-scoped (respondToQuestion fires strictly post-init).
      ;(this._log || log).error(`stdin.write failed (respondToQuestion): ${err.message}`)
    }
  }

  // Synthetic terminating events for an interrupted turn. The `result` emit
  // is load-bearing: event-normalizer fans it to `agent_idle`, which clears
  // the dashboard's streamingMessageId/isIdle. Without it, an interrupted
  // turn leaves Stop stuck visible and "Thinking…" permanent.
  // Mirrors TUI #4010. cost:null skips session-manager billing.
  //
  // #7376: `terminatedReason` says WHY, so the tools this turn left in flight
  // are reported as "the turn was terminated under it" rather than as failed
  // commands. Supplied by each caller -- this is shared by the panic-button,
  // mid-turn setModel, Stop, a crash and both watchdogs -- and never inferred.
  // #9241: `stopSignal` is the caller's word that the Stop is why the turn ended: a real
  // child close after it. The 5 s safety timer does NOT give it (the child may still be
  // running and answer), and the stall / hard-timeout watchdogs never did.
  _emitInterruptedTurnResult(duration = 0, terminatedReason, { stopSignal = false } = {}) {
    if (!this._isBusy || !this._currentMessageId) return
    const messageId = this._currentMessageId
    const sessionId = this._sessionId
    this._closeThinking(this._currentCtx) // #7393
    if (this._currentCtx?.hasStreamStarted) {
      this.emit('stream_end', { messageId })
    }
    this._clearMessageState({ terminatedReason })
    // #7072: terminal but not a completed turn (`interrupted` reaches clients, #10061; `stopRequested` does not).
    this.emit('result', { cost: null, duration, usage: null, sessionId, interrupted: true, ...(stopSignal ? { stopRequested: true } : {}) })
  }

  _handleChildClose(code) {
    this._cleanupReadlines()
    this._processReady = false
    this._child = null

    // #4602: capture-and-clear up front so the flag never leaks past a
    // close, even when the _destroying / _respawning guards short-circuit
    // (e.g. user clicks Stop → flag set → model switch fires
    // _killAndRespawn → _respawning short-circuit hits, but the flag must
    // not persist to silently swallow a real crash on a future close).
    const wasIntentionalStop = this._consumeIntentionalStop()

    // #4929: capture the resume-attempt state for this child BEFORE the
    // destroy/respawn short-circuits return. A `--resume <id>` that the CLI
    // rejected ("No conversation found …") exits the child quickly without
    // ever emitting system.init, so `_attemptedResumeId` is still set when we
    // get here. We mirror the wasIntentionalStop capture-and-clear pattern so
    // the flag never leaks past a close.
    const attemptedResumeId = this._attemptedResumeId
    const stderrLines = this._recentStderrLines
    this._attemptedResumeId = null
    this._recentStderrLines = []

    if (this._destroying) return
    if (this._respawning) return

    // #7335: the child is gone, so every PreToolUse hook it had blocked on
    // died with it and its prompt can never be answered — same stranded card
    // as the respawn path, reached a different way. This covers a crash AND a
    // user Stop (interrupt() → SIGINT → the child exits here, NOT through
    // _killAndRespawn). Before _emitInterruptedTurnResult for the same reason:
    // that call reaches _clearMessageState, which drops the ids silently.
    //
    // The respawn path already expired them and set `_respawning`, so the
    // close it causes returns above — no double emit; pinned by a test.
    this._expirePendingPermissions('Permission request expired (the session process exited before it could be answered)')

    // #7340: the child is about to be gone (or already is), and with it every
    // subagent it was running. `task_notification` -- the ONLY signal that
    // clears a confirmed-backgrounded agent now that the turn-end sweep spares
    // it -- can never arrive, so drain them here or the session claims to be
    // working for the rest of the daemon's life.
    //
    // Needs its OWN call for the same reason `_expirePendingPermissions` above
    // does (#7335): both reach the `_clearMessageState` funnel via
    // `_emitInterruptedTurnResult`, which early-returns when the session is not
    // busy -- and "not busy with a backgrounded agent still running" is the
    // exact state the exemption creates. Idempotent, and the funnel's own
    // unconditional sweep covers the busy case.
    this._completeAgents()

    // #7376: Stop (SIGINT -> the child exits here) and a crash both reach this
    // point; the tools they leave in flight are worded differently.
    this._emitInterruptedTurnResult(0, wasIntentionalStop ? 'user_stop' : 'process_exit', { stopSignal: wasIntentionalStop })

    // #4602: user-initiated Stop sent SIGINT via interrupt(). The child
    // exited cleanly as a result — do NOT show "exited unexpectedly" and
    // do NOT auto-respawn the child the user explicitly stopped.
    if (wasIntentionalStop) {
      // #4828: session-scoped if init had fired before the stop.
      ;(this._log || log).info(`Process exited (code ${code}) after user stop`)
      // #7438: NOT a respawn — the user asked for this child to stop and it
      // stays stopped. This only records that the session is stoppable-but-
      // revivable, so the next sendMessage can bring it back (see
      // _restartAfterStop). Stop halts the turn; it must not end the session's
      // ability to answer the follow-up.
      this._stoppedByUser = true
      this.emit('stopped', { code, stopRequested: true }) // #9241
      return
    }

    // #4929: classify as resume-unknown when a `--resume <id>` spawn exited
    // before claude CLI fired its first system.init AND the buffered stderr
    // matches a known "no conversation found" pattern. Without this branch the
    // generic "exited unexpectedly" toast + auto-respawn loop would re-pass
    // the same broken resume id forever (the bug reported in #4929).
    //
    // Detection requires BOTH conditions:
    //   - attemptedResumeId is set (the spawn passed `--resume`)
    //   - stderrIndicatesUnknownResume(stderrLines) matched a known pattern
    //
    // We deliberately require the pattern match instead of treating "any exit
    // before init while resuming" as resume-unknown — a genuine CLI crash
    // mid-resume (network blip, OAuth refresh, OS OOM kill) would otherwise
    // get misclassified and we'd silently wipe the user's `_sessionId`. The
    // pattern matcher is the load-bearing safety net.
    if (attemptedResumeId && stderrIndicatesUnknownResume(stderrLines)) {
      // One-shot fallback latch (#4929 — see constructor). If we already
      // fell back from an unknown resume earlier this lifecycle and the
      // fresh spawn ALSO died with the same pattern, escalate to a terminal
      // "auto-recovery exhausted" path: surface a distinct error code and
      // STOP the auto-respawn so the session sits down until the user takes
      // a deliberate next step.
      //
      // #4948: previously this branch still called `_scheduleRespawn()` —
      // but the next spawn would re-confirm via `system.init` (clearing the
      // latch AND re-setting `_sessionId` from the init payload) which made
      // the "give up" toast immediately precede what looked like a normal
      // recovery. Two problems with that:
      //   1. The user sees a confusing "auto-recovery gave up" message and
      //      then the session appears to be working again, with no signal
      //      whether the underlying issue is actually resolved.
      //   2. If the fresh-start spawn ALSO fails the same way, we'd just
      //      respawn again, ad infinitum until `_respawnCount` hits the cap
      //      buried inside `_scheduleRespawn`.
      // Stopping here gives a clean terminal state: `_sessionId` is null,
      // the latch resets so a future explicit start can re-arm the one-shot
      // fallback, and the operator/UI gets an unambiguous "the auto-recovery
      // gave up, you need to act" signal.
      if (this._didFallbackFromUnknownResume) {
        ;(this._log || log).error(
          `Resume fallback also failed (code ${code}, attemptedResumeId=${attemptedResumeId}) — ` +
          'auto-recovery exhausted; will NOT respawn. User must start a fresh session manually.',
        )
        // Reset the latch so a future explicit user-driven start can re-arm
        // the one-shot fallback. Without this reset the latch would persist
        // past the terminal error and prevent recovery on the very next
        // manual start (which would silently skip the auto-fallback and
        // fall straight through to the generic-crash respawn loop).
        this._didFallbackFromUnknownResume = false
        // Keep `_sessionId = null` (was already cleared by the first
        // fallback branch below) so a manual restart omits `--resume` and
        // mints a brand-new conversation rather than re-attempting the
        // broken id a third time.
        this._sessionId = null
        this.emit('error', {
          code: 'resume_unknown_exhausted',
          message:
            'Auto-recovery exhausted: Claude CLI rejected the resumed conversation id and a fresh-start ' +
            'retry also failed. Start a new session manually to continue. ' +
            'Check the chroxy logs for the stderr from the claude subprocess.',
          attemptedResumeId,
        })
        return
      }

      ;(this._log || log).warn(
        `Resume rejected by claude CLI (code ${code}, attemptedResumeId=${attemptedResumeId}) — ` +
        'falling back to a fresh conversation. Prior transcript is preserved in the chroxy ring buffer ' +
        'but the model will not see the earlier turns (claude CLI does not know that conversation id).',
      )
      // Clear the broken id so the next spawn omits `--resume` and mints a
      // brand-new claude conversation. SessionManager will pick up the new
      // session_id from the next system.init via the existing
      // `resumeSessionId` getter → persistence chain (#4887).
      this._sessionId = null
      this._didFallbackFromUnknownResume = true
      // Reset _skillsPrepended so the prepend bucket flows onto the FIRST
      // user message of the fresh conversation (#3225) — mirrors the
      // _killAndRespawn handling, just for the resume-fallback path.
      this._skillsPrepended = false
      // Emit a distinct error event so the dashboard can render a one-shot
      // "Conversation no longer exists on this machine — starting fresh"
      // affordance instead of the generic "exited unexpectedly" toast.
      this.emit('error', {
        code: 'resume_unknown',
        message:
          'Previous Claude conversation could not be resumed (the id is unknown to the local claude CLI — ' +
          'it may have been wiped from ~/.claude/projects/). Starting a fresh conversation; the model will ' +
          'not see the earlier transcript.',
        attemptedResumeId,
      })
      this._scheduleRespawn()
      return
    }

    // #7599: give a containerized subclass a chance to classify this exit as a
    // vanished container (a distinct, non-respawnable-but-recoverable state)
    // BEFORE the generic crash→respawn path. Reached only for a genuine
    // unexpected exit — the intentional-stop and resume-unknown branches above
    // have already returned. Base returns false synchronously (no behavior
    // change for host sessions); DockerSession returns a Promise that PROBES the
    // container, so the generic respawn is DEFERRED until the probe resolves and
    // skipped entirely on a confirmed vanish.
    const maybeVanish = this._handleContainerGoneOnClose(code)
    if (maybeVanish && typeof maybeVanish.then === 'function') {
      maybeVanish.then((handled) => {
        if (!handled && !this._destroying) this._respawnAfterUnexpectedClose(code)
      })
      return
    }
    if (maybeVanish) return
    this._respawnAfterUnexpectedClose(code)
  }

  /**
   * #7599 — hook for a containerized subclass to intercept a child-close it can
   * attribute to its container vanishing, before the generic respawn. The base
   * host-CLI session has no container, so it never intercepts (returns false
   * synchronously — the generic respawn then runs inline as before).
   *
   * @param {number} _code exit code of the closed child
   * @returns {boolean|Promise<boolean>} true to suppress the generic crash→respawn
   */
  _handleContainerGoneOnClose(_code) {
    return false
  }

  /** #7599 — the generic "exited unexpectedly → restart" tail, extracted so the
   * container-vanish hook can defer or skip it. */
  _respawnAfterUnexpectedClose(code) {
    // #4828: session-scoped if init had fired.
    ;(this._log || log).info(`Process exited (code ${code}), scheduling respawn`)
    this.emit('error', { message: 'Claude process exited unexpectedly, restarting...' })
    this._scheduleRespawn()
  }

  /**
   * #7438 — restart-on-next-input for a session the user Stopped.
   *
   * Stop (interrupt → SIGINT → child exits) deliberately does NOT respawn
   * (#4602): respawning at stop time fights the thing the user just asked for.
   * But nothing else restarted the child either, so the next sendMessage hit
   * the `!_processReady` branch, pushed into `_pendingQueue` — and stranded
   * there forever, because the queue only drains on a start() warmup or after a
   * `result`, and with no child neither can ever fire. The follow-up was
   * silently eaten and the 4th one discarded outright ("queue full"). Stop
   * ended the conversation instead of interrupting a turn.
   *
   * So the respawn is lazy: it happens here, when the user actually asks for
   * more work. start() passes `--resume this._sessionId`, so the new child
   * re-attaches to the SAME claude conversation rather than starting cold, and
   * its warmup drain delivers the queued message.
   *
   * Gated on `_stoppedByUser` rather than on the broader "there is no child",
   * deliberately: every OTHER way to lose a child either already owns its own
   * restart (a crash schedules a backoff respawn; a model switch runs
   * _killAndRespawn) or is a considered terminal give-up — the respawn cap, the
   * rate cap, `resume_unknown_exhausted`. Typing into one of those must not
   * re-arm a flapping session behind the cap that just stopped it.
   *
   * #8038: ALSO fires on `_spawnRefusal` — a binary-gate refusal (model
   * switch / permission-mode change / crash respawn the gate rejected) is
   * revivable in exactly the same "nothing else will bring this child back"
   * sense a user Stop is, unlike the terminal give-ups listed above: the gate
   * refused a SPECIFIC verdict (this binary, right now), and a later input
   * is a legitimate reason to ask it again (the operator may have restored
   * the ledger, re-approved the hash, fixed the quarantine, …). Both flags
   * share this one restart path rather than two near-identical copies.
   */
  _restartAfterStop() {
    if (!this._stoppedByUser && !this._spawnRefusal) return
    // #9267: no restart of OURS is coming in these three, so a pending drain-first flag
    // must not be left for another respawn's warmup to consume.
    if (this._destroying || this._respawning || this._respawnScheduled) {
      this._drainOutgoingFirst = false
      return
    }
    // A child already exists — whoever spawned it owns the warmup drain.
    if (this._child) return

    ;(this._log || log).info(this._spawnRefusal
      ? 'Re-running the binary gate to restart claude for a new message (its last spawn was refused)'
      : 'Restarting the stopped claude process to deliver a new message')
    // Consume the latches BEFORE starting, not inside start(): DockerSession
    // overrides start() and defers super.start() behind an async container
    // launch, so a second message arriving in that window would otherwise see
    // `_stoppedByUser` still armed and no child yet, and start a SECOND
    // container. Single-shot here makes the restart at-most-once regardless of
    // what a subclass's start() does or how long it takes.
    this._stoppedByUser = false
    // #8038: the refusal latch is consumed too. The gate re-runs inside start()
    // and re-latches only if it refuses AGAIN; left armed, a synchronous throw
    // from elsewhere in start() would get this input rejected under the
    // previous refusal's code instead of its own error.
    this._spawnRefusal = null
    // #10094: sends still in the OUTGOING queue here were accepted before the child went
    // away (a crash whose respawn the gate refused, a Stop), so they are older than the
    // input that revived the session. Put them first, whichever way start() proceeds
    // (sync refusal, async folder trust, immediate spawn).
    if (this._outgoingQueue.length > 0) this._drainOutgoingFirst = true
    try {
      this.start()
      if (this._spawnRefusal) this._drainOutgoingFirst = false // the gate refused: no child is coming
    } catch (err) {
      this._drainOutgoingFirst = false
      // Re-arm the latch: start() threw synchronously (spawn/arg failure) BEFORE
      // any child or container launch, so nothing was started. Without this the
      // latch stays consumed and the next sendMessage would only enqueue — never
      // retry the restart — re-stranding the follow-up behind a start-time error
      // (the exact #7438 failure mode). Re-arming lets the next user input retry;
      // it is not a loop — a retry only happens on a fresh send. It is re-armed
      // for a refusal-triggered restart as well (#8038): a gate refusal never
      // throws (_spawnPersistentProcess latches it and returns), so reaching
      // here means a DIFFERENT failure, and `_stoppedByUser` is the latch that
      // keeps a childless session revivable whatever took its child away.
      this._stoppedByUser = true
      ;(this._log || log).error(`Restart on new input failed: ${err.message}`)
      this.emit('error', { message: `Failed to restart the Claude process: ${err.message}` })
    }
  }

  /**
   * #9267 / #9287: end the busy turn by retiring `child` (the Stop safety timer, the
   * stream-stall watchdog and the hard-timeout watchdog all do exactly this). Order is
   * load-bearing: retire BEFORE the emit, so nothing the child says later grows a reply
   * onto the ended turn and a send from a `result` listener starts a fresh child; decide
   * `_drainOutgoingFirst` BEFORE the emit, so the follow-ups accepted before the turn
   * ended go first whichever restart happens; restart AFTER for what is already queued.
   * A `child` that is no longer current (it closed meanwhile) is not retired, and the
   * turn is still ended.
   *
   * @param {object|null} child the child that owns the turn
   * @param {number} duration reported on the interrupted `result`
   * @param {string} terminatedReason #7376 reason for the tools left in flight
   * @param {string} retireReason log wording: "the claude process that <retireReason>"
   */
  _endTurnRetiringChild(child, duration, terminatedReason, retireReason) {
    const retired = !!child && this._child === child
    if (retired) this._retireUnresponsiveChild(child, retireReason)
    if (retired && this._outgoingQueue.length > 0) this._drainOutgoingFirst = true
    this._emitInterruptedTurnResult(duration, terminatedReason)
    // A follow-up accepted meanwhile is parked behind a child that is gone; start the
    // fresh one now (the path a new send takes) rather than waiting for another message.
    if (this._stoppedByUser) {
      if (this._outgoingQueue.length > 0) this._restartAfterStop()
      else this._drainOutgoingFirst = false // nothing left to put first, and no restart is coming
    }
  }

  /**
   * #9267: the Stop safety timer fired and the child had not answered SIGINT.
   * The turn is being reported as stopped, so the child is abandoned like a
   * respawn abandons one, minus the immediate respawn: its readlines are closed,
   * it stops being `_child` (so its stdout lines and its eventual `close` are
   * ignored -- no second result, no stop marker, no "exited unexpectedly"), its
   * tree is SIGTERMed, and the session is left as a Stop leaves it, revivable by
   * the next send (`_stoppedByUser`).
   *
   * The tree is recorded BEFORE the signal (pid + start time) and kept in
   * `_retiredChildren` until the escalation, so it still gets SIGKILLed when
   * the parent exits on SIGTERM but a descendant does not, and so `destroy()`
   * can reach it although `_child` no longer points at it. Recorded descendants
   * are signalled only while their start time still matches (never a recycled
   * pid), and the escalation is NOT cancelled by the parent's close.
   */
  _retireUnresponsiveChild(child, reason = 'ignored the Stop signal') {
    this._cleanupReadlines()
    this._processReady = false
    this._child = null
    this._stoppedByUser = true
    ;(this._log || log).warn(`Retiring the claude process that ${reason}; the next message starts a fresh one`)
    this._expirePendingPermissions('Permission request expired (the session process was stopped before it could be answered)')
    this._completeAgents()
    this._clearPendingBackgroundShells() // the shells died with the child, as on a respawn
    const entry = { child, recorded: this._recordChildTree(child), timer: null }
    this._retiredChildren.add(entry)
    entry.timer = setTimeout(() => {
      this._retiredChildren.delete(entry)
      try { this._killChildTree(child, { force: true, recorded: entry.recorded, handleOnly: true }) } catch {}
    }, 3000)
    if (typeof entry.timer.unref === 'function') entry.timer.unref()
    this._killChildTree(child, { recorded: entry.recorded })
  }

  /** #9267: snapshot the tree to reap (a seam: `_treeDeps` carries the ps stubs). */
  _recordChildTree(child) {
    try {
      return recordProcessTree(child, this._treeDeps)
    } catch (err) {
      ;(this._log || log).warn(`Could not record the retired child's process tree: ${err.message}`)
      return [] // fail safe: the handle-only kill still runs
    }
  }

  /**
   * #9267: the one seam for signalling a retired child's process tree. Defaults
   * to the platform helper; tests whose mock child carries a numeric pid inject
   * `_treeDeps` (or override this) so no real process is enumerated or signalled.
   */
  _killChildTree(child, { force = false, recorded = [], handleOnly = false } = {}) {
    killRecordedTree(child, recorded, { force, handleOnly, ...this._treeDeps })
  }

  /** Interrupt the current message (send SIGINT to child process) */
  interrupt() {
    // #5936: a deliberate Stop cancels the owner's queued follow-ups (cancel,
    // not flush). Clear BEFORE the SIGINT so the synthetic interrupted-turn
    // `result` → _clearMessageState drain sees an empty queue and nothing
    // auto-fires after the halt. Runs even with no child so a queued send is
    // never stranded.
    this.clearOutgoingQueue()

    // A Stop while a start is still verifying the folder: that start never launches, and
    // the session is left as a Stop leaves it, revivable by the next send.
    if (this._pendingStartGen !== null && this._pendingStartGen !== undefined) {
      this._pendingStartGen = null
      this._startGen = (this._startGen || 0) + 1
      this._stoppedByUser = true
      return
    }

    if (!this._child) return

    // #4602: mark the imminent child exit as user-initiated so
    // _handleChildClose suppresses the "exited unexpectedly" error and the
    // auto-respawn. If the child survives SIGINT (claude only aborts the
    // current turn), the next natural exit will be a real crash — the flag
    // is cleared in _handleChildClose on whichever exit fires first.
    this.markIntentionalStop()
    this._noteTurnStopRequested() // #7376

    // #4828: session-scoped if init has fired.
    ;(this._log || log).info('Sending SIGINT to claude process')
    this._child.kill('SIGINT')

    // Safety: if still busy after 5s, force-clear state.
    // Claude should either emit a result (process survives) or die (close handler respawns).
    // Clear any existing timer first to avoid orphaned timers on rapid interrupts.
    if (this._interruptTimer) {
      clearTimeout(this._interruptTimer)
      this._interruptTimer = null
    }
    const interruptedChild = this._child
    this._interruptTimer = setTimeout(() => {
      this._interruptTimer = null
      // #4602: if the child survived SIGINT (claude only aborted the turn),
      // clear the flag so a later natural crash still triggers respawn —
      // otherwise the flag stays armed indefinitely and swallows real crashes.
      this._clearIntentionalStop()
      if (this._isBusy) {
        // #4828: session-scoped.
        ;(this._log || log).warn('Interrupt safety timeout — force-clearing busy state')
        // #9267: the child ignored SIGINT and the turn is being reported as stopped:
        // retire THAT child (if it is still current) and end the turn.
        this._endTurnRetiringChild(interruptedChild, 0, 'user_stop', 'ignored the Stop signal')
      }
    }, 5000)
    // #6043: fire-and-forget busy-state safety net — never gate process exit on
    // it. It only force-clears local state if the child ignored SIGINT; if the
    // loop is otherwise idle the process is exiting and the state is moot.
    if (typeof this._interruptTimer.unref === 'function') this._interruptTimer.unref()
  }

  /** Clean up resources */
  destroy() {
    this._destroying = true
    this._respawning = false
    this._drainOutgoingFirst = false
    // #9267: a child the Stop timer retired is no longer `_child`, so reach its
    // tree here; the escalation timer is moot once the session is going away.
    for (const entry of this._retiredChildren) {
      clearTimeout(entry.timer)
      try { this._killChildTree(entry.child, { force: true, recorded: entry.recorded, handleOnly: true }) } catch {}
    }
    this._retiredChildren.clear()
    // #5936: tear down the shared outgoing queue silently (no message_dequeued
    // for a session that's going away).
    this.clearOutgoingQueue({ emit: false })
    this._clearIntentionalStop()

    // Clean up permission hook — destroy() now chains unregister() after any
    // in-flight register() promise, preventing a register-after-unregister race
    // that would leave a dead hook in settings.json.
    if (this._hookManager) {
      this._hookManager.destroy()
    }

    if (this._respawnTimer) {
      clearTimeout(this._respawnTimer)
      this._respawnTimer = null
    }
    this._respawnScheduled = false

    if (this._resultTimeout) {
      clearTimeout(this._resultTimeout)
      this._resultTimeout = null
    }
    if (this._hardTimeout) {
      clearTimeout(this._hardTimeout)
      this._hardTimeout = null
    }
    if (this._streamStallTimeout) {
      clearTimeout(this._streamStallTimeout)
      this._streamStallTimeout = null
    }

    if (this._interruptTimer) {
      clearTimeout(this._interruptTimer)
      this._interruptTimer = null
    }

    this._cleanupReadlines()

    if (this._child) {
      // Close stdin for clean exit
      try { this._child.stdin.end() } catch {}

      // Force-kill after 3s if still alive
      const child = this._child
      const forceKillTimer = setTimeout(() => {
        try { forceKill(child) } catch {}
      }, 3000)
      // #6043: fire-and-forget safety net — never gate process exit on it. If
      // the loop is otherwise idle the process is shutting down anyway and the
      // child is reaped on exit; the timer only matters while the loop is alive
      // for other reasons. Without unref it pins the loop for the full 3s in
      // tests whose mock child never emits 'close'.
      if (typeof forceKillTimer.unref === 'function') forceKillTimer.unref()

      child.on('close', () => clearTimeout(forceKillTimer))
      this._child = null
    }

    // #7337: remove the sidecar dir so long-lived daemons don't leak one
    // directory per session under /tmp. Nulls `_permissionModeFile` too, so a
    // setPermissionMode() after destroy() no-ops cleanly.
    //
    // Deliberately AFTER the kill above, not before it. The child stays alive
    // for up to the 3s force-kill grace and can fire a PreToolUse hook in that
    // window; removing the sidecar first makes that hook fall back to the
    // spawn-frozen CHROXY_PERMISSION_MODE, which is fail-open on a session that
    // was tightened since spawn (spawned `auto`, switched to `approve`, then
    // destroyed).
    this._cleanupPermissionModeSidecar()

    // Emit completions for any tracked agents and clear busy state.
    // Must happen before removeAllListeners() so events are delivered.
    this._clearMessageState()
    this._inPlanMode = false

    this._processReady = false
    this.removeAllListeners()
  }
}
