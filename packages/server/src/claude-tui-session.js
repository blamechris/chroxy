import { refreshClaudeModels } from './claude-model-refresh.js'
import { stillAuthorized } from './connection-authority.js'
import { randomBytes, randomUUID } from 'crypto'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
// #6132 (HOL fix from #5337): the per-turn hook-drain hot path uses async fs so a
// slow/stuck sink (FUSE/NFS, full disk, tmpwatch race) can't block the shared
// event loop — which would freeze EVERY claude-tui session.
import { lstat, open, readdir, unlink } from 'fs/promises'
import { tmpdir } from 'os'
import { claudeConfigDir, sanitizeClaudeConfigDirEnv } from './utils/claude-config-dir.js'
import { performance } from 'node:perf_hooks'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { BaseSession, buildBaseSessionOpts, reportInputAdmission, spawnRefusalAdmission } from './base-session.js'
import { CLAUDE_TUI_PTY_SIZE, CLAUDE_TUI_PTY_MIN_SIZE } from '@chroxy/protocol'
// #5417 — the TUI shares CliSession's pinned "unknown resume id" patterns
// (RESUME_UNKNOWN_STDERR_PATTERNS, #4929/#4950) via this matcher: the PTY
// merges stdout+stderr, so claude's resume rejection lands in _outputTail.
import { stderrIndicatesUnknownResume, stderrIndicatesUnknownResumeCompacted } from './cli-session.js'
// #6820 — the interactive TUI exposes no runtime MCP status (unlike SDK/CLI
// stream-json `system/init`), so for MCP visibility parity we emit the
// CONFIGURED server list discovered from the same ~/.claude.json / .mcp.json
// sources Claude Code reads, labelled `configured` (not live).
import { discoverConfiguredMcpServers } from './byok-mcp-config.js'
import { CLAUDE_TUI_CUSTOMIZATION } from './provider-customization.js'
import { ALLOWED_MODEL_IDS } from './models.js'
import { buildModelEvidence, claudeModelMatchesRequest, MODEL_MISMATCH_CODE } from './claude-model-request.js'
import { CLAUDE_FALLBACK_MODELS, claudeModelMetadata, resolveClaudeCliModelId } from './claude-model-catalog.js'
import { RespawnRateLimiter } from './utils/respawn-rate-limiter.js'
import { classifyUsageLimit } from './claude-tui/usage-limit.js'
import { classifyModelError } from './claude-tui/model-error.js'
import { writePermissionModeSidecarAtomic } from './utils/permission-mode-sidecar.js'
import { sweepStaleOwnedDirs, ensureOwnedBaseDir, OWNER_PID_FILE } from './utils/stale-session-dirs.js'
import { labelBinarySpawnFailure } from './utils/verify-binary.js'
import { CHROXY_SECRET_DENYLIST, stripInheritedChroxySecrets, stripParentClaudeSessionEnv } from './utils/spawn-env.js'
import { assertSafeArgvValue } from './utils/argv-safety.js'
import { nodePtyImportFailureError } from './utils/node-pty-support.js'
import { redactBounded, REDACT_KEEP_MAX } from './redaction.js'
import { sanitizeQuestionsForClients } from './claude-tui/sanitize-question-payload.js'
import { createLogger, loggerForSession, redactSensitive, redactSensitivePreservingEscapes } from './logger.js'
import { formatIdleDuration, formatWatchdogDuration } from './session-timeout-manager.js'
import { isOperatorTimeoutInRange } from './duration.js'
import { buildClaudeNativeRouteEnv } from './utils/claude-native-route.js'
import { materializeAttachments, buildAttachmentsPromptSuffix } from './claude-tui-attachments.js'
import { TranscriptTaskScanner, transcriptPathForSessionData } from './transcript-tasks.js'
import { ThinkingStreams } from './thinking-stream.js'
import { extractToolInputSemantics } from './claude-stream-parser.js'
import { hasPersistedTranscript } from './jsonl-reader.js'
import { hasClaudeOAuthCreds } from './auth-probes.js'
import { claudeAuthStatusArgs, runClaudeAuthStatus } from './claude-login-kind.js'
import { CLAUDE_LOGIN_COMMAND } from './utils/claude-login-command.js'
import { BILLING_CLASSES } from './billing-class.js'
import {
  parseBackgroundShellId,
  parseBackgroundShellOutputPath,
  isRunInBackgroundInput,
  parseBashOutputShellId,
} from './background-shells.js'
import { normalizeClaudeTuiToolResponse } from './claude-tui-tool-response.js'
import { scrubTerminalText } from './claude-tui/diagnostic-tail.js'
import { claudeSettingSourcesValueFor, projectSettingsAllowedAsync } from './claude-setting-sources.js'
// #5559 — PTY-write / paste-throttle layer + interactive-form driver carved out
// into focused modules. The empirically-pinned helpers, constants and methods
// are moved byte-identically; the *Mixin classes carry the write/form methods,
// applied onto ClaudeTuiSession.prototype via applyMixin() below.
import {
  ANSI_STRIP,
  formatHexDump,
  CLAUDE_BINARY_CANDIDATES,
  resolveClaudeBinary,
  AUTH_FAILURE_PATTERNS,
  AUTH_FAILURE_COMPACT_PATTERNS,
  AUTH_FAILURE_FOOTER_PATTERNS,
  AUTH_FAILURE_FOOTER_COMPACT_PATTERNS,
  AUTH_REQUIRED_CODE,
  AUTH_REQUIRED_MESSAGE,
  ensureCwdTrusted,
  writeHookSettings,
  buildNativeRouteCheckHook,
  PtyDriverMixin,
  ptyWireText,
} from './claude-tui/pty-driver.js'
import {
  ASK_USER_QUESTION_WATCHDOG_MS,
  FormDriver,
  multiSelectReinjectEnabled,
} from './claude-tui/form-driver.js'

function nativeConnectionError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

/**
 * The ONE catch body shared by `_spawnPty`'s two node-pty import shapes
 * (the `_ptyModOverride` test seam and the real `await import('node-pty')`).
 *
 * #8151 round-2 review (Critical 1): before this, each `catch` block below
 * duplicated the `describeNodePtyUnavailable` + latch + emit construction
 * verbatim. Only the `try`/`await import(...)` SHAPE stays duplicated
 * (lint-argv-sinks.mjs needs to see the literal `ptyMod = await
 * import('node-pty')` AST form to argv-guard that spawn sink — a wrapper
 * around the import call itself would make the lint blind to it); the
 * failure object and the session-visible side effects (the `_spawnFailure`
 * latch `start()` rethrows, and the `error` emit) are not part of that AST
 * shape and are safe to share.
 *
 * @param {ClaudeTuiSession} session
 * @param {unknown} err - the caught import rejection
 */
function latchNodePtyImportFailure(session, err) {
  const failure = nodePtyImportFailureError(err)
  session._spawnFailure = failure
  session.emit('error', { code: failure.code, message: failure.message })
}

// #8223: the pre-spawn login probe warns ONCE per daemon process when `claude auth
// status` exits non-zero without JSON (see `_probeLoginBeforeFirstSpawn`). A
// module-level latch, not a per-session one: the cause (claude rejecting an
// argument, or changing its output) is the same for every session on the host,
// and a warn per session would be noise.
let loginProbeBrokenWarned = false
/** Test seam: re-arm the once-per-process warning. */
export function _resetLoginProbeWarningForTests() { loginProbeBrokenWarned = false }

// Re-export the public writeHookSettings helper so existing
// `import { writeHookSettings } from './claude-tui-session.js'` callers (and the
// permission-hook test) keep working unchanged after the #5559 split.
export { writeHookSettings, buildNativeRouteCheckHook }

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const log = createLogger('claude-tui-session')

// #5792: how long a DENIED-shape AskUserQuestion pending entry may linger past
// turn-end before the reaper drops it. Derived from (not a re-declared copy of)
// the stall-watchdog window so the two can't drift: long enough for any
// in-flight teardown / reinject to clear the entry on its own (making the reaper
// a no-op), short enough that a leaked entry can't shadow the most-recent
// fallback for long. Same recovery-window class as the answer stall.
const DENIED_QUESTION_REAPER_MS = ASK_USER_QUESTION_WATCHDOG_MS

// #8252: the sentence the chat gets when a turn or the PTY ends abnormally. One
// plain line each. The terminal tail, the exit code and the signal are
// diagnostics for the daemon log (`_logPtyDiagnostic`), never part of the
// message a client renders in a red card.

// #8252: stand-in for a character `redactSensitivePreservingEscapes` redacted,
// and the run of them that becomes one `[REDACTED]` once escapes are scrubbed.
const REDACTION_FILL = '\ue000'
const REDACTION_RUN = /\ue000+(?:[ \n]+\ue000+)*/g
const PTY_EXITED_MESSAGE = 'Claude exited — restarting.'
const PTY_EXITED_BEFORE_PROMPT_MESSAGE = 'Claude exited before your message could be sent.'
const PTY_EXITED_MID_TURN_MESSAGE = 'Claude exited mid-turn — restarting.'
const PROMPT_EMPTY_MESSAGE = 'Your message was empty after removing control characters, so nothing was sent.'
const PTY_RESPAWN_EXHAUSTED_MESSAGE = 'Claude kept exiting; stopped restarting it.'
// #9241: Claude Code's reply-line glyph, U+23FA on macOS and U+25CF elsewhere (see _appendToOutputTail).
const REPLY_GLYPH_RE = /[\u23FA\u25CF]/

/**
 * ClaudeTuiSession — drives the interactive `claude` TUI under a PTY so the
 * round-trip bills as a subscription instead of programmatic (`claude -p` and
 * the Agent SDK are meter-shifted to programmatic pricing starting 2026-06-15;
 * the TUI path is untouched). #3902.
 *
 * Persistent-process shape — start() spawns ONE PTY (paying ~3.5s warmup
 * once), then every sendMessage() writes the next prompt to the same PTY
 * and reads its Stop hook payload. destroy() kills the PTY.
 * Deliver-on-complete only (no incremental streaming).
 *
 * Events emitted:
 *   ready         { sessionId, model, tools }
 *   stream_start  { messageId }
 *   stream_delta  { messageId, delta }
 *   stream_end    { messageId }
 *   (and the same three with `thinking: true` on a distinct
 *    `<messageId>-thinking-<n>` id for the model's reasoning, #7393)
 *   result        { cost, duration, usage, sessionId }
 *   tool_start    { messageId, toolUseId, tool, input }
 *   tool_result   { toolUseId, result, truncated }
 *   error         { message }
 */

/**
 * #6178: bound an fs promise so a stuck mount can't hold it open forever. Races
 * `promise` against a timer that rejects with a tagged `HOOK_FS_TIMEOUT` error
 * after `ms`. The timer is `unref`'d (never keeps the process alive) and cleared
 * on settle (no leak on the happy path). Used only on the hot-path hook-drain
 * fs ops. Exported for unit testing.
 */
export function withHookFsTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`hook-fs ${label} timed out after ${ms}ms`)
      err.code = 'HOOK_FS_TIMEOUT'
      reject(err)
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * #7372 — start() refused the shared hook-sink base dir under `os.tmpdir()`.
 * Distinct code so the client can tell a host-hygiene problem apart from a
 * spawn failure or AUTH_REQUIRED.
 */
export const SINK_BASE_UNTRUSTED_CODE = 'SINK_BASE_UNTRUSTED'

/**
 * #7881: coded startup diagnostic for a claude child that was alive but produced
 * NO PTY bytes through the whole warmup window while no readiness signal arrived
 * either. Seen live with a child blocked in getcwd() on a macOS privacy-protected
 * directory. The session is not advertised ready until bytes (or a signal) show up.
 */
export const STARTUP_NO_OUTPUT_CODE = 'STARTUP_NO_OUTPUT'
// #7881: the per-send refusal while the child is still silent (the full
// diagnostic is emitted once, at startup).
export const STARTUP_NO_OUTPUT_REFUSAL = 'Not sent: claude has not produced any output yet, so this session is not ready. Your message was kept; send it again once the session is ready.'

export class ClaudeTuiSession extends BaseSession {
  static get customizationDescriptor() {
    return CLAUDE_TUI_CUSTOMIZATION
  }

  static agentConnectionRoutes = ['native']
  // #5858: Claude-family flag — single source of truth for isClaudeProvider().
  // It was the DEFAULT_PROVIDER when #5855 made this membership load-bearing.
  static claudeFamily = true

  // #5984 (epic #5982): this IS the claude-tui PTY mirror — the only legitimate
  // target for server-initiated PTY writes (mailbox wakeup) and the Control
  // Room isTui flag. See BaseSession.isClaudeTui for why this is a positive
  // discriminator rather than `typeof writeTerminalInput` duck-typing.
  static get isClaudeTui() {
    return true
  }

  static get displayLabel() {
    return 'Claude Code (TUI · subscription)'
  }

  // #9958: runs Claude Code, so a typed `/model <id>` would switch the TUI's own
  // model behind Chroxy's back while the session's model, cost and context
  // figures keep naming the old one. Chroxy cannot switch a live TUI's model
  // (`capabilities.modelSwitch` is false), so the input handler refuses the
  // command with the capability refusal and `sendMessage` backstops any other
  // route (model-command.js).
  static nativeModelCommand = true
  static modelCommandProviderId = 'claude-tui'

  static get dataDir() {
    return claudeConfigDir()
  }

  static get capabilities() {
    return {
      // Permissions are gated via the chroxy permission-hook.sh script that
      // posts to /permission on the chroxy HTTP server, same flow as
      // CliSession. Requires a `port` arg at construction so the
      // PreToolUse hook can phone home.
      permissions: true,
      inProcessPermissions: false,
      permissionFloor: true,
      autoPermissionMode: true,
      // #7327: model *switching* stays unavailable — the TUI's model picker
      // is outside chroxy's control surface (#7855 tracks that half).
      // *Reporting* the booted model is unaffected by this flag: see
      // `getBackgroundTaskSnapshot`/`_adoptObservedModel`, which observe it
      // from the session transcript regardless.
      modelSwitch: false,
      // #4013: TUI supports mid-session permission switch via a sidecar
      // file the hook script re-reads on every tool call. No PTY restart
      // (which would lose the resumed conversation context), unlike
      // CliSession's restart-based setPermissionMode.
      permissionModeSwitch: true,
      // #5609: the sidecar rewrite above means a mid-turn switch to 'auto'
      // takes effect on the next tool call WITHOUT a PTY restart — the
      // running turn survives. False keeps the matrix uniform; only CliSession
      // interrupts the turn on the auto-switch.
      interruptsTurnOnAutoSwitch: false,
      planMode: false,
      // #5307 (WP-0.1) — the TUI now persists its upstream conversation uuid
      // (get resumeSessionId) and, on restore, respawns claude with
      // `--resume <id>` so the conversation continues across daemon restart /
      // upgrade / crash-recovery instead of silently starting a fresh chat.
      resume: true,
      terminal: false,
      thinkingLevel: false,
      // #7725: the TUI forwards the prompt to a PTY verbatim. Whatever the
      // upstream `claude` binary does with a magic keyword is opaque to the
      // daemon, and Chroxy does not run detect-thinking-keyword.js on this
      // path, so it must not advertise the escalation.
      thinkingKeywords: false,
      thinkingLevelEffective: false, // #8700: no report of the applied level
      streaming: false,
      tools: true,
      // #5791 — advertise whether the server will actually honor a single
      // multi-select AskUserQuestion (the #5776 reinject path, gated by
      // CHROXY_TUI_MULTISELECT_REINJECT, default OFF). Clients gate the
      // checkbox-form affordance on this so they don't render a form the
      // server is wired to refuse. Read at access time (listProviders is
      // called per connection), so it reflects the daemon's env.
      multiSelectReinject: multiSelectReinjectEnabled(),
    }
  }

  /**
   * The exact path node-pty will spawn, re-resolved fresh so preflight verifies
   * the SAME path the spawn uses (no stale module-load const). (#6708)
   */
  static get resolvedBinary() {
    return resolveClaudeBinary()
  }

  /**
   * #8275 — a claude-tui daemon never starts an SDK session, so nothing else
   * feeds the Claude picker the live list. `SessionManager` calls this once a
   * user-created claude-tui session has started (never at boot or on connect:
   * the probe launches `claude` with the user's configuration, which is only
   * acceptable beside a launch the user asked for) and broadcasts the result
   * as `models_updated`. Not named `refreshModels`: that name marks a
   * catalog-source registry (#7776, #7731), which the Claude registry is not.
   */
  static refreshLiveModels(deps = {}) {
    return refreshClaudeModels(deps)
  }

  static get preflight() {
    return {
      label: 'Claude TUI',
      binary: {
        name: 'claude',
        args: ['--version'],
        candidates: CLAUDE_BINARY_CANDIDATES,
        installHint: 'install Claude Code CLI',
      },
      credentials: {
        envVars: [],
        hint: `run \`${CLAUDE_LOGIN_COMMAND}\` (subscription required — this provider does NOT accept ANTHROPIC_API_KEY)`,
        optional: true,
      },
    }
  }

  /**
   * Resolve runtime auth state for the dashboard (#4769).
   *
   * claude-tui explicitly deletes ANTHROPIC_API_KEY from the spawn env and
   * routes via the OAuth subscription. #5321 (WP-4.1): best-effort on-disk
   * probe instead of the old hardcoded `ready:true`, via the shared
   * `hasClaudeOAuthCreds()` (#3674), which covers all known on-disk stores
   * (`~/.claude/auth.json`, `~/.claude/.credentials.json`, the `claudeAiOauth`
   * block in `~/.claude.json`) and honours `CHROXY_CLAUDE_HOME` /
   * `CHROXY_CLAUDE_CONFIG`. macOS stores the token in the Keychain (no file),
   * so a miss there is inconclusive. Hence:
   *   - creds found on disk            → ready (authenticated)
   *   - absent on darwin               → can't rule out Keychain → ready, flagged
   *   - absent on non-darwin           → logged out → ready:false + `claude login`
   * This is a pre-spawn hint only; the AUTHORITATIVE check is the runtime warmup
   * classifier (#5321), which surfaces AUTH_REQUIRED at session start on every
   * platform regardless of where the token lives.
   *
   * @returns {{ready:boolean, source:string, envVar:string|null, envVars:string[], hint:string, detail:string, billingClass:string}}
   */
  static resolveAuth() {
    const envVars = this.preflight.credentials.envVars
    const hasFileCreds = hasClaudeOAuthCreds()
    if (hasFileCreds) {
      return {
        ready: true,
        source: 'oauth',
        envVar: null,
        envVars,
        hint: 'authenticated — Claude OAuth credentials found on disk',
        detail: 'Claude subscription (OAuth credentials on disk)',
        // TUI is an interactive PTY that bypasses programmatic credit metering
        // — flat subscription billing in both eras (#5629 leaves this UNCHANGED).
        billingClass: BILLING_CLASSES.SUBSCRIPTION,
      }
    }
    const keychainPossible = process.platform === 'darwin'
    return {
      // On macOS the token lives in the Keychain (unreadable here), so absence of
      // the file does NOT prove logged-out — stay ready but flag it. On other
      // platforms the file is the only store, so absence means logged out.
      ready: keychainPossible,
      source: 'oauth',
      envVar: null,
      envVars,
      hint: keychainPossible
        ? `auth not verifiable on disk (macOS Keychain) — run \`${CLAUDE_LOGIN_COMMAND}\` if a session reports AUTH_REQUIRED`
        : `run \`${CLAUDE_LOGIN_COMMAND}\` — no Claude OAuth credentials found (subscription required; ANTHROPIC_API_KEY is not accepted)`,
      detail: keychainPossible
        ? 'Claude subscription (OAuth in macOS Keychain — not on-disk-verifiable; runtime AUTH_REQUIRED is authoritative)'
        : 'Claude subscription — no on-disk OAuth credentials found (logged out)',
      billingClass: BILLING_CLASSES.SUBSCRIPTION,
    }
  }

  static getFallbackModels() {
    return CLAUDE_FALLBACK_MODELS
  }

  static getAllowedModels() {
    return [...ALLOWED_MODEL_IDS]
  }

  static getModelMetadata(modelId) {
    return claudeModelMetadata(modelId)
  }

  /**
   * #4653: provider-specific events the SessionManager should forward as
   * transient `session_event`s. `multi_question_intervention` fires from
   * `_emitToolHookEvent` whenever PreToolUse sees an AskUserQuestion whose
   * `questions[]` has length > 1 — i.e. the EXACT condition the bash
   * permission-hook (`packages/server/hooks/permission-hook.sh`, #4648)
   * denies on. The dashboard renders an inline notice + a session-footer
   * counter so the user knows chroxy intercepted the multi-question form.
   * Without this surface the user wonders if the model is being clever
   * (asking one at a time naturally) or if chroxy is intervening — see
   * the v0.9.24 dogfood feedback captured on #4653.
   */
  static get customEvents() {
    // #5315 (WP-2.1) — `respawn_exhausted` is emitted by `_scheduleRespawn`
    // when bounded PTY auto-respawn gives up (max attempts reached). WHY it's a
    // custom event and not just an `error`: SessionManager keys its
    // drop-the-session-from-the-list coordination on this distinct signal
    // (`_wireSessionEvents` calls destroySession on it) so the session leaves
    // the list with a clear error instead of lingering as an input-rejecting
    // zombie tab. Listing it here also forwards it to paired clients as a
    // transient `session_event` so the dashboard can surface the give-up reason.
    return ['multi_question_intervention', 'respawn_exhausted']
  }

  constructor(opts = {}) {
    super(buildBaseSessionOpts(opts, { provider: opts.provider || 'claude-tui' }))
    // Keep the create request as evidence even as the active model follows the
    // native journal. A boot on a different model must still be reported (#7855).
    this._requestedModel = this.model
    this._followedModel = null
    this._modelFollowBaseline = null
    this._observedModelPollTimer = null
    this.on('ready', () => this._startObservedModelPoll())
    // ClaudeTuiSession-local opts (not BaseSession opts — see buildBaseSessionOpts).
    const { port, firstOutputTimeoutMs, skipPermissions, resumeSessionId, conversationPersisted, monotonicNow } = opts
    this._connectionChildEnv = opts.connectionChildEnv && typeof opts.connectionChildEnv === 'object'
      ? { ...opts.connectionChildEnv }
      : null
    this._connectionAuthRoute = opts.connectionAuthRoute || null
    this._connectionVerifiedBinary = typeof opts.connectionVerifiedBinary === 'string'
      ? opts.connectionVerifiedBinary
      : null
    this._connectionRuntimePreflight = typeof opts.connectionRuntimePreflight === 'function'
      ? opts.connectionRuntimePreflight
      : null
    this._nativeRouteVerifiedForSpawn = false
    this._connectionAuthStatusRunner = typeof opts.connectionAuthStatusRunner === 'function'
      ? opts.connectionAuthStatusRunner
      : runClaudeAuthStatus
    // #8223: the pre-spawn login probe (_probeLoginBeforeFirstSpawn) has its OWN
    // runner rather than sharing the native route's. A native-route test that
    // blocks `connectionAuthStatusRunner` to hold a respawn open would otherwise
    // also block the probe on the FIRST spawn, which is a different step.
    this._loginProbeRunner = typeof opts.loginProbeRunner === 'function'
      ? opts.loginProbeRunner
      : runClaudeAuthStatus

    // #5332: monotonic clock for turn-duration logging and watchdog poll-loop
    // deadlines (hook poll, waitForPrompt, PTY write). Wall-clock (Date.now())
    // jumps backward on laptop sleep / NTP step, which can make a `while
    // (Date.now() - start < timeout)` deadline never expire (hang) or expire
    // early (false stall). performance.now() is monotonic — immune to both.
    // Truncated to integer ms so it is a drop-in for the Date.now() deltas the
    // instrumentation logs already print. Injectable so tests can step the
    // clock backward and prove the watchdogs don't false-fire. Date.now() is
    // retained ONLY where a real wall-clock epoch is required (file mtime
    // comparison, timestamp payloads to clients, log-throttle bookkeeping).
    // Truncate at the seam (not just the default) so the integer-ms invariant
    // holds for an injected clock too — `performance.now()` and a test clock
    // may both be fractional.
    const rawMonotonicNow = typeof monotonicNow === 'function' ? monotonicNow : () => performance.now()
    this._monotonicNowFn = () => Math.trunc(rawMonotonicNow())

    // #6178: per-call bound for the hot-path hook-drain fs ops. #6132 made the
    // drain async so a stuck sink fs can't block OTHER sessions; this bound lets
    // the stuck session ITSELF self-recover — a hung readdir/readFile/unlink
    // rejects after this many ms so the poll loop re-checks its hard-timeout
    // guard instead of awaiting a frozen mount forever. Overridable in tests.
    this._hookFsTimeoutMs = ClaudeTuiSession.HOOK_FS_TIMEOUT_MS
    // #6178 (review): a timed-out fs op can't be canceled — it stays pending in
    // the libuv threadpool. Re-issuing it every poll pass would pile up stuck
    // work and exhaust the shared 4-thread pool, reintroducing the cross-session
    // impact #6132 fixed. So coalesce: keep ONE outstanding op per (kind,path)
    // and re-race the SAME promise each pass until it settles (see _boundedHookFs).
    this._inFlightHookFs = new Map()

    this._port = port || null
    // #4044: when true, spawn `claude` with --dangerously-skip-permissions
    // and skip chroxy's permission-hook + sidecar entirely. The user wants
    // unmediated Claude TUI behaviour, not chroxy's `auto` mode (which still
    // routes every call through the hook). Distinct from `permissionMode`:
    // skipPermissions disables the whole permission system; permissionMode
    // selects between approve/auto/acceptEdits/plan WITHIN it.
    this.skipPermissions = !!skipPermissions
    // #8529: true only while _expirePendingPermissions is running. See there.
    this._abandoningPermissions = false
    // Per-session hook secret — picked up by WsServer's session_created handler
    // (ws-server.js:_registerSessionHookSecretIfMissing reads
    // `entry.session._hookSecret` duck-typed). Mirrors the same name CliSession
    // uses so the existing permission HTTP route routes us with no changes.
    this._hookSecret = this._port ? randomBytes(32).toString('hex') : null
    // #5307 (WP-0.1) — seed the upstream conversation uuid from the persisted
    // resume id (SessionManager.restoreState passes it through from the saved
    // sdkSessionId). When present, start() reuses it and spawns claude with
    // `--resume <id>` so the conversation continues across restart; when absent
    // (fresh session, or an older state file) it stays null and start() mints a
    // new uuid spawned with `--session-id <id>`, exactly as before. Provider-
    // local — NOT a BaseSession opt, so it is not forwarded via super() (matches
    // CliSession's seeding pattern, cli-session.js:333).
    this._sessionId = (typeof resumeSessionId === 'string' && resumeSessionId.length > 0)
      ? resumeSessionId
      : null   // upstream claude conversation uuid, assigned at start() when fresh
    this._resumedFromPersisted = this._sessionId !== null
    // #5348 — remember whether this session was SEEDED from a persisted resume
    // id. `_resumedFromPersisted` flips to true on every respawn (the respawn
    // must `--resume` the live conversation), so later code can't use it to
    // tell a restored session from an originally-fresh one. #5417: no longer
    // the retry-FRESH eligibility gate (the PTY-tail classification in
    // _scheduleRespawn is — claude itself must report the conversation id as
    // unknown); kept to word the resume_unknown message honestly (restored =
    // "the persisted conversation is gone from this machine" vs fresh = "it
    // was likely never persisted before the PTY died").
    this._seededFromPersisted = this._resumedFromPersisted
    // #8239 — has claude ever persisted a transcript for `_sessionId`? claude
    // writes `<id>.jsonl` on the first turn, not at launch, so the id minted at
    // start() (and serialized as soon as the session is ready) names NO
    // conversation until a turn has completed. Resuming it makes claude exit
    // with "No conversation found" and the user sees a bogus "could not be
    // resumed" notice. Latched true by a completed turn (Stop hook) or by
    // seeing the transcript on disk (`_conversationPersisted`); never cleared
    // for the same id, so a transcript that existed and later vanishes mid-run
    // still takes the `--resume` -> #5348/#7847 classifier path with its honest
    // message. It describes ONE id: wherever `_sessionId` is replaced with a
    // fresh uuid the latch is reset with it.
    //
    // #8418 — a restored session carries the bit its previous run serialized
    // (`conversationPersisted`), so a daemon restart no longer erases whether a
    // turn ever completed. Seeded true ONLY for a session restored from a
    // persisted id; `_restoredConversationUnverified` makes the first spawn
    // check that claim against the disk (see `_spawnPty`) instead of trusting a
    // seed over a transcript that may since have been removed.
    this._conversationEverPersisted = this._sessionId !== null && conversationPersisted === true
    this._restoredConversationUnverified = this._conversationEverPersisted
    // #8418 — the loss notice, decided in `_spawnPty` (a seeded claim, no
    // transcript) and delivered by start() once the fresh PTY is up.
    this._wipedConversationNotice = null
    // #5348 — one-shot latch for the retry-FRESH fallback (mirrors
    // cli-session.js's `_didFallbackFromUnknownResume`). Re-armed by a respawn
    // that survives warmup, so a FUTURE doomed-resume window can fall back
    // again; the #5349 rolling rate cap bounds any flapping alternation.
    this._didFallbackFromUnknownResume = false
    // #5348 — set by _scheduleRespawn when the next respawn attempt must spawn
    // FRESH (`--session-id` with the newly-minted uuid) instead of `--resume`.
    // Consumed (cleared) by _respawnPty before the spawn.
    this._freshRetryPending = false
    // #5348 — the conversation uuid abandoned by the retry-FRESH fallback,
    // surfaced as `attemptedResumeId` on the terminal resume_unknown_exhausted
    // emit (by then `_sessionId` is already the replacement uuid).
    this._abandonedResumeId = null
    // #4792: session-scoped logger. Assigned in start() once _sessionId is
    // generated. Until then, code paths that need to log MUST fall back to
    // the module-level `log` (e.g. trust pre-write failure, sink dir create
    // failure). Per-session log lines (sendMessage, respondToQuestion,
    // attachment materialization) prefer `this._log` so the WsServer log
    // listener can route them to the right bound client (#4787, #4793).
    this._log = null
    this._sinkDir = null     // created on start, removed on destroy
    this._sinkRecoverErrLoggedMs = 0  // #5329: throttle the can't-recreate error log
    this._sinkTransientWarnLoggedMs = 0  // #5329: throttle the dir-exists-but-readdir-failed warn
    // #7875 — identity of the sink BASE (dirname(_sinkDir)), captured via an
    // open fd at start() (and refreshed on a legitimate _recoverSinkDir
    // recreate). Lets the poll-loop read path prove it's still talking to the
    // SAME directory ensureOwnedBaseDir validated, not merely one that
    // currently resolves to the same path. See _validateSinkBase().
    this._sinkBaseFd = null
    this._sinkBaseIdentity = null  // { dev, ino } as BigInts (#9351)
    this._sinkBaseCompromiseWarnLoggedMs = 0  // throttle the compromised-base error log
    this._term = null        // persistent PTY for the session's lifetime
    this._settingsPath = null
    // What the settings file at `_settingsPath` was written under (project settings allowed or not).
    this._settingsProjectAllowed = false
    // #4013: sidecar file containing the current permission mode. The
    // hook script re-reads it on every tool call so setPermissionMode()
    // can take effect without restarting the PTY (which would lose the
    // resumed conversation context).
    this._permissionModeFile = null
    this._consumedFiles = new Set()  // hook payload filenames already processed
    this._activeTurn = null  // { messageId, startedAt, aborted, synthSeq, thinking? }
    this._ptyExited = false
    this._ptyExitInfo = null
    // #5321 (WP-4.1) — latched true when warmup classifies claude's output as a
    // logged-out / expired-login failure, so start() rejects with AUTH_REQUIRED.
    this._authFailureDetected = false
    // #8223 — the pre-spawn `claude auth status` probe runs on this session's FIRST
    // spawn only (see _probeLoginBeforeFirstSpawn); a respawn never re-asks.
    this._loginProbeRan = false
    // #8223: what the probe concluded, set once on the first spawn and KEPT across
    // respawns: 'logged_in' (exit 0 AND JSON `loggedIn: true`), 'logged_out' (the
    // explicit refusal), or 'unknown' — every fail-open path, the native-route skip,
    // and probe-not-run. Only 'logged_in' changes behaviour: it switches the warmup
    // footer scan off (see `_scanWarmupOutputForAuthFailure`).
    this._loginProbeOutcome = 'unknown'
    // #5315 (WP-2.1) — bounded per-session PTY auto-respawn state, mirroring
    // CliSession (cli-session.js:351). WHY: when the persistent claude PTY dies
    // unexpectedly mid-session, `_onPtyGone` used to tear the session down into
    // a permanently input-rejecting zombie (every later sendMessage rejected
    // "no longer alive"). The TUI provider is becoming the PRIMARY backend, so
    // it must self-heal like CliSession does. Backoff [1s,2s,4s,8s,15s], max 5
    // attempts, then `respawn_exhausted` (SessionManager drops the session).
    this._respawnCount = 0
    this._respawnTimer = null
    this._respawnScheduled = false
    this._respawning = false
    // #5349: a rolling-window cap INDEPENDENT of `_respawnCount` (which resets
    // on every warmup that survives — see _onWarmupComplete). A session that
    // dies shortly after each successful warmup flaps forever under the
    // consecutive cap alone; this gives up once it exceeds the window cap
    // regardless of warmup success. Mirrors the same guard in CliSession.
    this._respawnRateLimiter = new RespawnRateLimiter()
    // #5317 (WP-2.3) — SIGKILL escalation timer armed by destroy() after SIGTERM.
    // Cleared by _onPtyGone the moment the process is confirmed gone (which also
    // closes the pid-reuse window — we only force-kill when onExit never fired).
    this._killTimer = null
    // Ring buffer of recent PTY output bytes — what the TUI rendered when it
    // failed (rate-limit, auth failure, "switch back to API mode"), which would
    // otherwise be silently dropped (#3919). Since #8252 it is NOT part of any
    // `error` message the chat renders: it is written, cleaned and redacted, to
    // the session log (`_logPtyDiagnostic`), and the auth-failure scans classify
    // it into the dedicated AUTH_REQUIRED error. Quota / rate-limit text has no
    // detector and so reaches the log only. Kept small (~4KB) so it doesn't eat
    // memory on long sessions.
    this._outputTail = ''
    // #5794: monotonic count of ALL PTY output bytes ever appended. Unlike
    // _outputTail (capped at PTY_TAIL_BYTES, so its length stops growing once
    // full — e.g. after a long resume transcript), this keeps growing, so the
    // first-turn nudge can detect "output arrived since arm" even when the tail
    // is already at the cap (#5809 review).
    this._totalOutputBytes = 0
    // #8223: `_totalOutputBytes` at the start of the current turn, so a turn-time
    // auth scan can look at ONLY the bytes this turn produced (the 4KB tail, shortly
    // after a `--resume`, still holds re-rendered history). 0 = "since construction"
    // until the first turn marks it.
    this._turnOutputStartBytes = 0
    // #8441: true once a turn has begun on the CURRENT PTY. Before that, the tail
    // is startup chrome plus whatever `claude --resume` re-rendered, so a limit
    // banner in it is history, not why claude died. Reset for every spawn.
    this._turnStartedOnThisPty = false
    // #8454: where the usage-limit scans start reading PTY output. Unlike
    // `_turnOutputStartBytes` it moves forward twice: past the terminal's echo of
    // the prompt (`_markPromptWritten`), and past a turn's output once that turn
    // has ended and reported its outcome (`_markTurnOutputEnd`). And whether the
    // last turn ended on a Stop, after which an idle exit is never a limit.
    this._limitScanFromBytes = 0
    this._lastTurnStopped = false
    // #4031 (review): _outputTail is ANSI-stripped for readability +
    // probe stability, so the hex-dump diagnostic sourced from it
    // could never surface the very escape/control bytes we wanted to
    // see when the probe missed. Keep an UNSTRIPPED parallel tail —
    // sized in real bytes via Buffer — exclusively for the hex dump
    // so 0x1b/OSC/SS3 sequences land in the log. node-pty returns
    // UTF-8 strings already decoded, but the relevant control bytes
    // are 7-bit ASCII and survive the decode unchanged.
    this._outputTailRaw = Buffer.alloc(0)
    // #8401: true once the byte cap has discarded the START of `_outputTailRaw`
    // (the tail may open mid-sequence). Set where the cap cuts, cleared wherever
    // the tail is emptied; `_totalOutputBytes` cannot say this, it spans respawns.
    this._tailTruncated = false
    // #6601: PTY output-quiescence readiness signal. `_lastOutputMs` is the
    // monotonic time of the most recent onData chunk; `_sawFirstOutput` gates the
    // signal until claude has actually rendered something on THIS spawn (so the
    // `now - 0` at init doesn't read as "already quiescent"). Together (checkReady)
    // they detect a settled composer when no ~/.claude/sessions file exists.
    this._lastOutputMs = 0
    this._sawFirstOutput = false
    // #7881: warmup expired with a live child that printed nothing and gave no
    // readiness signal; `ready` is withheld until output arrives.
    this._startupNoOutput = false
    // #7881: true while start()/_respawnPty is inside _spawnPty.
    this._spawnInFlight = false
    // #8324: monotonic time of the last byte `writeTerminalInput` wrote (null =
    // never). See getRestartBlockers.
    this._lastTerminalInputMs = null
    // #5835 Phase 1: live remote-viewer mirror. PTY onData fires very frequently
    // during a TUI redraw, so coalesce bytes into a buffer and flush one
    // `terminal_output` event per tick (MIRROR_FLUSH_MS) — bounding the broadcast
    // rate to the tunnel rather than emitting per byte. Buffer + timer are reset
    // on flush and cleared on teardown.
    this._mirrorBuffer = ''
    this._mirrorTimer = null
    // #5837: gate the coalescer on having ≥1 subscriber. The mirror is OFF until a
    // client opts in (terminal_subscribe), so a claude-tui session nobody is
    // watching pays nothing per PTY redraw (no string concat, no timer, no
    // session_event). WsServer toggles this via setTerminalMirrorActive when the
    // terminal-subscriber count for the session crosses 0↔1 (subscribe / unsubscribe
    // / client departure). Forward-only: a subscriber sees redraws from when it
    // subscribed onward — same as Phase 1, the mirror was never a snapshot.
    this._terminalMirrorActive = false
    // #5835 Phase 2: the live PTY's current grid size. Spawns at the shared
    // default and tracks every applied resize so a respawn re-spawns at the
    // operator's chosen size (not back to the default), and so a newly-
    // subscribing viewer can be told the authoritative size to letterbox to.
    // #8254: a viewer's size does not outlive the viewer — setTerminalMirrorActive
    // (false) puts it back to the default, and a request below
    // CLAUDE_TUI_PTY_MIN_SIZE is clamped up (resizeTerminal).
    this._ptyCols = CLAUDE_TUI_PTY_SIZE.cols
    this._ptyRows = CLAUDE_TUI_PTY_SIZE.rows
    // #4278: when claude TUI calls AskUserQuestion, chroxy's PreToolUse
    // hook emits user_question and stashes the toolUseId here. The
    // dashboard's QuestionPrompt UI eventually sends a
    // `user_question_response` which routes to respondToQuestion() —
    // that method writes the chosen answer back to the PTY (claude's
    // own TTY-style prompt is waiting on stdin).
    //
    // #4668 (Map refactor): when claude TUI emits parallel AskUserQuestion
    // tool_use blocks in one assistant turn (which it has been observed to
    // do post-#4648 deny), the single-field `_pendingUserAnswer` was
    // overwritten by each new tool_use — so the user's answer to question
    // 1 got routed to question 4's slot. Map keyed by toolUseId preserves
    // every pending answer independently; respondToQuestion(toolUseId, …)
    // routes the dashboard's answer to the right entry. Back-compat getter
    // `_pendingUserAnswer` returns the most-recently-set entry so legacy
    // tests + callers that read the single field keep working.
    this._pendingUserAnswers = new Map()
    this._lastPendingAnswerToolUseId = null
    // #5617 — the interactive-form driver is an injected collaborator rather than
    // a prototype mixin; it reaches session state/PTY writers through `this` as
    // its host. `respondToQuestion` (below) delegates to it; the stall watchdog
    // calls `this._formDriver._onAskUserQuestionStall`.
    this._formDriver = new FormDriver(this)
    // #4604 / #5319 (WP-3.2): per-toolUseId stall watchdogs armed in
    // respondToQuestion(). If PostToolUse never arrives after we write an answer
    // (multi-question form wedge), the matching watchdog fires
    // _onAskUserQuestionStall to clear busy state + emit an error so the session
    // is recoverable. Keyed by toolUseId (mirrors the #4668 _pendingUserAnswers
    // Map) so PARALLEL AskUserQuestion calls each get an independent watchdog —
    // answering / stalling one no longer disarms the others. Cleared per-id on
    // PostToolUse and cleared wholesale on the turn-ending paths + destroy().
    this._askUserQuestionWatchdogs = new Map()
    // #5792: denied-shape AskUserQuestion reapers, keyed by toolUseId. A
    // multi-question (questions.length > 1) or multi-select (any question
    // multiSelect:true) AskUserQuestion is DENIED at the permission hook, so
    // claude blocks → Stops with no PostToolUse. The Stop success path
    // (_clearTurnEndState) clears the sibling lock + stall watchdogs but
    // deliberately NOT _pendingUserAnswers (a legit sibling answer may still be
    // in flight — see _pendingUserAnswers_clearAll's doc). For a denied shape
    // there is NO legit answer coming, so that pending entry leaks: a later
    // no-toolUseId respondToQuestion would misroute to it via the most-recent
    // back-compat fallback. This reaper, armed ONLY for denied shapes at
    // pending-creation, drops the still-leaked entry after a short window. It is
    // deliberately keyed/cleared per toolUseId and does NOT touch the global
    // askuserquestion-active lock (already cleared at the denied turn's Stop; a
    // later turn may own a fresh lock by the time the reaper fires).
    this._deniedQuestionReapers = new Map()
    // #5798: observability-only marker for the multi-select reinject "stop and
    // wait" steer. When CHROXY_TUI_MULTISELECT_REINJECT is on and a multi-select
    // AskUserQuestion is denied, the deny reason steers the model to STOP its
    // turn so the reinjected selection (sendMessage) lands as a fresh turn. The
    // FormDriver sets this marker right after the flag-on sendMessage; if the
    // model instead emits another tool_use before the reinjected turn's first
    // output clears it, we log a loud WARN (greppable: reinject_stop_wait_violation
    // / #5798) — the signal the steer was NOT honored. Shape when set:
    // { deniedToolUseId, at } where `at` is _nowMonotonic(). Null = no window
    // open. Set ONLY on the flag-on reinject path; cleared one-shot on the WARN,
    // on the reinjected turn's first consumed hook (_clearFirstOutputWatchdog),
    // and on every teardown/destroy/pty-gone path so a stale marker can't leak.
    // This NEVER changes behavior — it is a measurement aid only.
    this._reinjectStopWaitWatch = null
    // #4732: effective pre-first-output timeout in ms. Distinct from
    // _streamStallTimeoutMs (#4638) — that watchdog only re-arms BETWEEN
    // hook events, so a turn where claude TUI accepts the prompt write
    // but never emits ANY hook (stuck Anthropic API call, frozen dialog
    // screen) had no recoverable watchdog short of the 2h hard cap. This
    // timer arms at _armResultTimeout() time and disarms on the first
    // consumed hook event. 0 disables; non-finite, negative, or above
    // the 24h ceiling falls back to FIRST_OUTPUT_TIMEOUT_MS (90s).
    this._firstOutputTimeoutMs =
      isOperatorTimeoutInRange(firstOutputTimeoutMs, { allowZero: true, name: 'firstOutputTimeoutMs', log })
        ? firstOutputTimeoutMs
        : ClaudeTuiSession.FIRST_OUTPUT_TIMEOUT_MS
    this._firstOutputTimeout = null
    this._firstOutputArmedAt = 0
    // #4732: per-turn latch — flipped true by `_clearFirstOutputWatchdog`
    // so subsequent `_armResultTimeout` re-arms (one per consumed hook)
    // don't re-arm the first-output timer. Reset to false on each new
    // turn via `_resetFirstOutputWatchdogForTurn` (sendMessage entry path).
    this._firstOutputDisarmed = false
    // #5777: first-message submit nudge. A freshly-spawned TUI can report
    // status:idle (ready) before its composer actually accepts the submit, so
    // the FIRST message's trailing \r lands on a not-yet-interactive prompt and
    // the text sits unsent until a second message nudges it (the manual "go"
    // workaround). On the first turn only, a one-shot timer re-sends a bare \r
    // if no hook output has arrived within the window. 0 disables.
    this._firstTurnSubmitNudgeMs = ClaudeTuiSession.FIRST_TURN_SUBMIT_NUDGE_MS
    this._firstTurnSubmitNudgeTimer = null
    // #5794: per-spawn latch so the nudge arms on the FIRST message after each
    // (re)spawn, not only the lifetime-first message. `_messageCounter` is
    // monotonic (never reset), so keying the nudge on `=== 1` left a mid-session
    // respawn's first turn un-nudged even though the warm-composer wedge can
    // recur on the fresh PTY. Reset to false in _spawnPty (every successful
    // (re)spawn), flipped true the first time sendMessage arms the nudge.
    this._firstTurnNudgedForSpawn = false
    // #6578: cache the session-file path resolved by resolveSessionFile so the
    // per-turn readiness probe doesn't re-scan ~/.claude/sessions every turn.
    // Invalidated on every (re)spawn (reset in _spawnPty alongside the nudge
    // latch) because a respawn under a wrapper shim can land on a new pid, and a
    // retry-FRESH fallback mints a new sessionId → the old path no longer maps.
    this._resolvedSessionFile = null
    this._resolvedClaudePid = null
    this._ptySpawnStartedAt = null
    // #6578: last time the readiness probe ran the (readdir-heavy) session-file
    // dir-scan, so it can be throttled to ~2/sec during warmup. -Infinity so the
    // first cold-resolve scans immediately; reset on each (re)spawn.
    this._lastSessionDirScanMs = -Infinity
    // #5431: incremental transcript scanner for outstanding background work
    // (run_in_background Bash/Agent, Monitor, ScheduleWakeup). Created
    // lazily by getBackgroundTaskSnapshot() once the per-PID session file
    // resolves to a transcript path; replaced if the transcript path
    // changes (new conversation id after /clear or resume).
    this._transcriptTaskScanner = null
    // #7396 (review): what the poll needs to give up on a confirmed background
    // subagent whose transcript stopped delivering. `_agentWatch` maps a
    // confirmed agent's tool-use id to when it was confirmed, and the path and
    // discard count of the scanner it was confirmed against (the baseline belongs
    // to that one file, #8515); `_agentBlindTicks` counts consecutive ticks on
    // which the transcript could not be looked at; `_pollTickErrors` counts
    // consecutive poll ticks that threw.
    this._agentWatch = new Map()
    this._agentBlindTicks = 0
    this._pollTickErrors = 0
    // #5431: change-detection poll armed while the last snapshot reported
    // outstanding work. Re-scans the transcript so a task-notification that
    // lands while the session is IDLE still clears the dashboard indicator
    // (the TUI re-invokes itself on notifications — chroxy sees no turn).
    this._backgroundTaskPollTimer = null
    this._lastBackgroundTaskKey = null
    // #8223: transcript-based fast path for an EXPIRED login (see
    // _checkTranscriptForAuthFailure). `_authFailureBaseline` is the transcript's
    // cumulative auth-failure count captured at turn start (null until a scan
    // could read it); `_lastAuthTranscriptScanMs` throttles the poll-loop scan.
    // `_authTranscriptScanMs` is an instance field, not only a static, so a test
    // can shrink the ~1s cadence without sleeping.
    this._authFailureBaseline = null
    this._lastAuthTranscriptScanMs = 0
    this._authTranscriptScanMs = ClaudeTuiSession.AUTH_TRANSCRIPT_SCAN_MS
    // #7393: surface the model's reasoning, read from the same transcript. On by
    // default; CHROXY_TUI_THINKING=0 (also false/no/off) turns off both halves:
    // asking claude for thinking summaries (the settings key written into this
    // session's --settings file) and showing what it writes. A per-instance
    // field, like `_authTranscriptScanMs`, so a test can shrink the cadence.
    this._thinkingEnabled = !['0', 'false', 'no', 'off'].includes(String(process.env.CHROXY_TUI_THINKING ?? '').trim().toLowerCase())
    this._thinkingScanMs = ClaudeTuiSession.THINKING_SCAN_MS
    this._lastThinkingScanMs = 0
    // #7393: one record per turn whose reasoning is still being collected: the
    // active turn, plus turns that have been answered but are inside their late
    // window (see _endThinkingForTurn). `_thinkingLateTimer` drives the late ones.
    this._thinkingRecords = []
    this._thinkingLateTimer = null
    this._thinkingLateMs = ClaudeTuiSession.THINKING_LATE_MS
    // #8400: usage-limit / rate-limit / overload, read from the same transcript.
    // `_usageLimitBaseline` is the cumulative count at turn start (null until a
    // scan could read it), `_lastUsageLimitScanMs` throttles the poll-loop scan on
    // the `_authTranscriptScanMs` cadence. `_usageLimitEpisode` is the limit already
    // reported ({ key, at }), so a repeat inside its window ends the turn without
    // saying it again; `_usageLimitEpisodeMs` is an instance field so a test can
    // move the window without waiting for it.
    this._usageLimitBaseline = null
    this._lastUsageLimitScanMs = 0
    this._usageLimitEpisode = null
    this._usageLimitEpisodeMs = ClaudeTuiSession.USAGE_LIMIT_EPISODE_MS
  }

  /**
   * Back-compat getter for the pre-#4668 single-field `_pendingUserAnswer`.
   * Returns the most-recently-set pending answer entry, or null when none
   * are pending. New code should iterate / look up `_pendingUserAnswers`
   * directly by toolUseId.
   */
  get _pendingUserAnswer() {
    if (!this._lastPendingAnswerToolUseId) return null
    return this._pendingUserAnswers.get(this._lastPendingAnswerToolUseId) || null
  }

  /**
   * Back-compat setter: writing an entry sets it in the Map keyed by its
   * toolUseId AND updates the "most recent" pointer. Pre-#4668 callers
   * that wrote `_pendingUserAnswer = { ... }` don't need to change.
   *
   * #4802: the previous null-branch behaviour (`= null` → Map.clear()) is
   * removed. Implicit clear-all at every teardown site silently wiped
   * sibling AskUserQuestion entries that still had answers in flight
   * (see `_pendingUserAnswers_clearAll` for the audit + the per-callsite
   * rationale). Writing null now throws so the regression is loud — each
   * callsite must pick `_pendingUserAnswers_clearAll()` (intentional
   * turn-level wipe with documented reason) or
   * `_clearPendingAnswerByToolUseId(tid)` (surgical, the watchdog path)
   * explicitly.
   */
  set _pendingUserAnswer(entry) {
    if (entry === null || entry === undefined) {
      throw new Error('_pendingUserAnswer = null/undefined forbidden (#4802) — use _pendingUserAnswers_clearAll() or _clearPendingAnswerByToolUseId(tid) so the destructive intent is visible at the call site')
    }
    const toolUseId = entry.toolUseId
    if (toolUseId) {
      this._pendingUserAnswers.set(toolUseId, entry)
      this._lastPendingAnswerToolUseId = toolUseId
    }
  }

  /**
   * #4802: explicit clear-all for the turn-level teardown sites that
   * unambiguously kill the PTY for the current turn (Ctrl-C via
   * `_teardownTurn` / `interrupt()`, or SIGTERM via `destroy()`). After
   * any of those, even a surviving Map entry can't be served — claude
   * TUI is no longer waiting on its prompt — so wiping the slot keeps
   * a late `respondToQuestion` from writing into a torn-down form.
   *
   * NOT used by `_finishTurnError` (no Ctrl-C, sibling answers may still
   * be valid for the brief race window — see audit P1.2) nor by the
   * AskUserQuestion stall watchdog (knows the exact `toolUseId` that
   * stalled, so it calls `_clearPendingAnswerByToolUseId` instead per
   * #4691).
   */
  _pendingUserAnswers_clearAll() {
    this._pendingUserAnswers.clear()
    this._lastPendingAnswerToolUseId = null
    // #5792: pending entries are gone → their reapers have nothing to guard.
    this._clearAllDeniedQuestionReapers()
  }

  /** Internal: drop a specific pending answer entry (PostToolUse cleanup). */
  _clearPendingAnswerByToolUseId(toolUseId) {
    if (!toolUseId) return
    this._pendingUserAnswers.delete(toolUseId)
    // #5792: the entry is gone → cancel its denied-shape reaper (no-op if none).
    this._clearDeniedQuestionReaper(toolUseId)
    if (this._lastPendingAnswerToolUseId === toolUseId) {
      // Advance the "most recent" pointer to whichever entry was set most
      // recently after the one we just removed (insertion-order via Map
      // iteration). null when the Map is empty.
      const keys = [...this._pendingUserAnswers.keys()]
      this._lastPendingAnswerToolUseId = keys.length > 0 ? keys[keys.length - 1] : null
    }
  }

  /**
   * A restart-unsafe TUI is one whose PTY is still producing output (#8324).
   *
   * A turn typed straight into the terminal (`writeTerminalInput`, the user
   * attached to the PTY) never goes through `sendMessage`, so it never sets
   * `_isBusy` and the busy probe reads idle while claude is mid-turn. What it
   * does leave is output: the same #6601 recency stamp readiness uses
   * (`_lastOutputMs` / `_sawFirstOutput`, on the monotonic `_nowMonotonic`
   * clock) is fresh for as long as claude is rendering. A TUI that has never
   * produced output has nothing to lose.
   *
   * @returns {string[]}
   */
  getRestartBlockers() {
    const reasons = super.getRestartBlockers()
    if (this._sawFirstOutput) {
      const quietMs = this._nowMonotonic() - this._lastOutputMs
      if (quietMs < ClaudeTuiSession.RESTART_QUIESCENCE_MS) {
        reasons.push(`terminal output in the last ${Math.round(ClaudeTuiSession.RESTART_QUIESCENCE_MS / 1000)}s`)
      }
    }
    // Output silence alone does not prove a terminal-typed turn is over, so a
    // recent keystroke blocks too, however quiet the PTY has gone.
    if (this._lastTerminalInputMs !== null) {
      const sinceInputMs = this._nowMonotonic() - this._lastTerminalInputMs
      if (sinceInputMs < ClaudeTuiSession.RESTART_INPUT_WINDOW_MS) {
        reasons.push(`terminal input in the last ${Math.round(ClaudeTuiSession.RESTART_INPUT_WINDOW_MS / 60000)}m`)
      }
    }
    return reasons
  }

  /**
   * #7457 -- the AskUserQuestion prompts this TUI turn is still blocked on.
   *
   * A read-through of `_pendingUserAnswers`, which is the map claude TUI's own
   * answer routing consults: `respondToQuestion` looks the entry up here, and
   * every teardown path drops it (`_clearPendingAnswerByToolUseId` from
   * PostToolUse, the stall watchdog and the #5792 denied-shape reaper;
   * `_pendingUserAnswers_clearAll` from `_teardownTurn` / `interrupt()` /
   * `destroy()`). So an entry present here is one the PTY is still parked on,
   * and there is no second record that could outlive it.
   *
   * Keyed by the MAP KEY rather than `entry.toolUseId` for the same reason
   * `getActiveAgents` is: a record whose field drifted from its key would be
   * re-announced under one id and answered under another, and
   * `handleUserQuestionResponse` routes strictly by the id on the wire.
   *
   * @returns {{ toolUseId: string, questions: object[] }[]}
   */
  getPendingQuestions() {
    return Array.from(this._pendingUserAnswers, ([toolUseId, entry]) => ({
      toolUseId,
      questions: entry?.questions ?? [],
    }))
  }

  /**
   * #5617 — delegate the AskUserQuestion answer to the injected FormDriver.
   * Kept on the session because external callers (input-handlers.js) and the
   * provider contract call `session.respondToQuestion(...)`; the driving logic
   * lives in form-driver.js, reaching session state/PTY writers via its host.
   *
   * #7812: the driver's return value is passed straight through — see
   * FormDriver#respondToQuestion for the drain-handle contract. Production
   * callers ignore it; it exists so a test can await the throttled keystroke
   * drive instead of sleeping a fixed wall-clock guess.
   */
  respondToQuestion(text, answersMap, toolUseId, opts) {
    return this._formDriver.respondToQuestion(text, answersMap, toolUseId, opts)
  }

  /**
   * #5319 (WP-3.2): arm (or re-arm) the per-toolUseId AskUserQuestion stall
   * watchdog. Each toolUseId gets its own timer so a parallel sibling's arm
   * can't clobber this one. On fire it deletes its own Map entry, then calls
   * _formDriver._onAskUserQuestionStall. A null/undefined toolUseId is keyed
   * verbatim (one anonymous slot) so the defensive no-toolUseId path keeps a
   * watchdog. `ms` defaults to the standard window but the Other-freeform
   * two-stage flow passes OTHER_FREEFORM_WATCHDOG_MS for its longer second stage.
   */
  _armAskUserQuestionWatchdog(toolUseId, ms = ASK_USER_QUESTION_WATCHDOG_MS) {
    const existing = this._askUserQuestionWatchdogs.get(toolUseId)
    if (existing) clearTimeout(existing)
    const t = setTimeout(() => {
      this._askUserQuestionWatchdogs.delete(toolUseId)
      this._formDriver._onAskUserQuestionStall(toolUseId)
    }, ms)
    this._askUserQuestionWatchdogs.set(toolUseId, t)
  }

  /** #5319 (WP-3.2): cancel + drop ONE toolUseId's stall watchdog (PostToolUse / per-question teardown). Idempotent. */
  _clearAskUserQuestionWatchdog(toolUseId) {
    const t = this._askUserQuestionWatchdogs.get(toolUseId)
    if (t) {
      clearTimeout(t)
      this._askUserQuestionWatchdogs.delete(toolUseId)
    }
  }

  /** #5319 (WP-3.2): cancel + drop ALL stall watchdogs (turn-ending paths + destroy()). Idempotent. */
  _clearAllAskUserQuestionWatchdogs() {
    for (const t of this._askUserQuestionWatchdogs.values()) clearTimeout(t)
    this._askUserQuestionWatchdogs.clear()
  }

  /**
   * #9072: will chroxy's PreToolUse hook route THIS AskUserQuestion to a
   * `permission_request`? Mirrors hooks/permission-hook.sh, which is the only
   * authority; keep the two in step. True only when ALL hold:
   *   - the hook is installed (a port + secret, and not skipPermissions);
   *   - the mode routes a non-file tool to the phone: `approve` (default, and
   *     what the hook falls back to for an unknown value) or `acceptEdits`.
   *     `auto` allows with no prompt and `plan` defers to claude's own;
   *   - the shape is one the hook prompts for: a single question, none multiSelect
   *     (anything else is denied before any prompt);
   *   - no other AskUserQuestion is already pending (the hook's sibling lock denies
   *     a second one). Call BEFORE this call's own entry is added to the map.
   */
  _permissionWillFollowQuestion(questions) {
    if (!(this._port && this._hookSecret) || this.skipPermissions) return false
    const mode = this.permissionMode || 'approve'
    if (mode === 'auto' || mode === 'plan') return false
    if (!Array.isArray(questions) || questions.length !== 1) return false
    if (questions.some((q) => q && q.multiSelect === true)) return false
    if (this._pendingUserAnswers.size > 0) return false
    return true
  }

  /**
   * #5792: arm (or re-arm) the denied-shape reaper for one toolUseId. Called
   * from `_emitToolHookEvent` ONLY when the AskUserQuestion payload is a denied
   * shape (multi-question or multi-select) — a legitimate single single-select
   * arms its own stall watchdog in `respondToQuestion` instead and is left
   * alone. On fire, `_reapDeniedQuestion` drops the pending entry if it still
   * leaks. Unlike the stall watchdog (which assumes a live, busy turn), this
   * reaper must OUTLIVE the turn: the denied turn Stops immediately, so the
   * reaper is intentionally NOT cleared by `_clearTurnEndState` — only when the
   * pending entry it guards is cleared (see `_clearPendingAnswerByToolUseId` /
   * `_pendingUserAnswers_clearAll`).
   */
  _armDeniedQuestionReaper(toolUseId, ms = DENIED_QUESTION_REAPER_MS) {
    if (!toolUseId) return
    const existing = this._deniedQuestionReapers.get(toolUseId)
    if (existing) clearTimeout(existing)
    const t = setTimeout(() => {
      this._deniedQuestionReapers.delete(toolUseId)
      this._reapDeniedQuestion(toolUseId)
    }, ms)
    this._deniedQuestionReapers.set(toolUseId, t)
  }

  /** #5792: cancel + drop ONE toolUseId's denied-shape reaper. Idempotent. */
  _clearDeniedQuestionReaper(toolUseId) {
    const t = this._deniedQuestionReapers.get(toolUseId)
    if (t) {
      clearTimeout(t)
      this._deniedQuestionReapers.delete(toolUseId)
    }
  }

  /** #5792: cancel + drop ALL denied-shape reapers (turn-level wipe + destroy()). Idempotent. */
  _clearAllDeniedQuestionReapers() {
    for (const t of this._deniedQuestionReapers.values()) clearTimeout(t)
    this._deniedQuestionReapers.clear()
  }

  /**
   * #5792: drop a denied-shape AskUserQuestion's pending entry if it STILL
   * leaks after the reaper window (deny → Stop → idle with no answer). A no-op
   * when the entry is already gone (PostToolUse arrived, the user answered, or a
   * turn-ending teardown cleared it). Clears only this toolUseId's state — the
   * pending entry and its own (keyed) stall watchdog. It deliberately does NOT
   * touch the global `askuserquestion-active` lock: that lock is already cleared
   * at the denied turn's Stop (`_clearTurnEndState`), and clearing it here could
   * drop a LATER turn's legitimate lock if a fresh AskUserQuestion is in flight
   * when the reaper fires.
   */
  _reapDeniedQuestion(toolUseId) {
    if (this._destroying) return
    if (!this._pendingUserAnswers.has(toolUseId)) return
    ;(this._log || log).warn(`AskUserQuestion denied-shape reaper (#5792): tool=${toolUseId} pending entry never cleared after deny→Stop→idle — dropping leaked entry so a later no-toolUseId answer can't misroute to it`)
    // _clearPendingAnswerByToolUseId re-enters _clearDeniedQuestionReaper; that's
    // an idempotent no-op here (this reaper already self-deleted from the Map
    // before its callback ran).
    this._clearPendingAnswerByToolUseId(toolUseId)
    this._clearAskUserQuestionWatchdog(toolUseId)
  }

  /**
   * #4668 cleanup: drop the askuserquestion-active sibling lock the
   * permission-hook.sh leaves under our sink dir. The hook script's
   * PostToolUse cleanup (tee | grep | rm) handles the happy path, but
   * when a turn tears down for ANY other reason (watchdog fire, stream
   * stall, hard timeout, PTY exit mid-turn, destroy()) the lock leaks
   * and blocks the next turn's AskUserQuestion at the sibling-deny
   * check. Cheap idempotent rm — call from every teardown path.
   */
  _clearAskUserQuestionLock() {
    if (!this._sinkDir) return
    try { rmSync(join(this._sinkDir, 'askuserquestion-active'), { recursive: true, force: true }) } catch {}
  }

  // #6178: hot-path hook-drain fs accessors. Thin wrappers over fs/promises so a
  // test can override them to simulate a hung mount; production just forwards.
  // The drain calls them via _boundedHookFs (bound + coalesced), never directly.
  _hookReaddir(dir) { return readdir(dir) }
  /**
   * #7926 (review) — O_NOFOLLOW + regular-file check before a hook payload is
   * parsed. `_validateSinkBase()` proves the sink BASE hasn't been swapped;
   * it says nothing about an individual entry inside a base that DID
   * validate. A plain `readFile(path)` follows a symlink unconditionally, so
   * a symlink planted at a hook-file NAME — inside a base that is otherwise
   * legitimate, e.g. during the narrow window `ensureOwnedBaseDir` leaves
   * between adopting an existing dir and re-chmod-ing it back to 0700 — would
   * be read and parsed as a genuine hook event with no base-level check ever
   * catching it. `O_NOFOLLOW` makes `open()` reject (`ELOOP`) rather than
   * follow; the `isFile()` check on top additionally refuses a FIFO/device/
   * socket planted at the same name, which `O_NOFOLLOW` alone would still
   * open. `O_NOFOLLOW` is undefined on Windows, where the bitwise OR is a
   * no-op (same idiom as `_captureSinkBaseIdentity`'s fd open).
   *
   * #7926 (re-review) — `O_NONBLOCK` is required for that isFile() refusal to
   * ever be REACHED for a FIFO. POSIX open(2) on a FIFO opened O_RDONLY
   * without O_NONBLOCK blocks the calling thread until a writer opens the
   * other end — confirmed empirically: a FIFO planted at a hook-file name
   * left `open()` (and the real libuv-threadpool op behind it) permanently
   * unsettled, surviving even `process.exit()` in the reproduction. The
   * bounded `_boundedHookFs` wrapper makes the RACE resolve on schedule (the
   * caller sees a timely HOOK_FS_TIMEOUT), but the underlying real op stays
   * queued in the shared 4-thread libuv pool forever — one attacker-planted
   * FIFO per distinct hook-file name permanently consumes one thread, and the
   * pool is shared process-wide across every `fs` call in every session, not
   * just this one (the same class of cross-session exhaustion #6132/#6178
   * built this file's whole async-fs pattern to prevent, one layer lower).
   * `O_NONBLOCK` makes `open()` return immediately regardless of whether a
   * writer exists; the subsequent `fstat` still reports `isFIFO()`, so the
   * `isFile()` check below refuses it exactly as the comment above already
   * claimed it would — same idiom as `O_NOFOLLOW`, undefined on Windows,
   * `|| 0` no-op there (Windows has no FIFO-open-blocks semantics to guard).
   * POSIX defines `O_NONBLOCK` as a no-op for a regular file, so legitimate
   * hook-file reads are unaffected.
   */
  async _hookReadFile(path) {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0)
    const handle = await open(path, flags)
    try {
      const st = await handle.stat()
      if (!st.isFile()) throw new Error(`${path} is not a regular file`)
      return await handle.readFile('utf8')
    } finally {
      try { await handle.close() } catch { /* best effort */ }
    }
  }
  _hookUnlink(path) { return unlink(path) }
  // #7926 (review) — bounded async lstat for _validateSinkBaseAsync(), so the
  // per-poll base re-check (~7/s during an active turn) can't block the
  // shared event loop the same way readdir/readFile/unlink already can't.
  // See _boundedHookFs's kind switch and _validateSinkBaseAsync().
  _hookLstat(path) { return lstat(path, { bigint: true }) }

  /**
   * #7875 — bind an fd to the validated sink BASE dir and record its identity
   * (dev+ino), so a later re-check can tell "still the same directory
   * ensureOwnedBaseDir validated" from "a directory that currently resolves
   * to the same PATH" — the latter is exactly what a swap (rm + mkdir, or a
   * symlink pointed elsewhere) produces, and a path-only re-check cannot tell
   * them apart. `O_NOFOLLOW` is defence in depth against the narrow race
   * between `ensureOwnedBaseDir`'s own check and this open (undefined on
   * Windows, where the bitwise OR below is a no-op — Windows has no uid
   * semantics either, see _validateSinkBase).
   *
   * Called once from start() and again from _recoverSinkDir's recreate
   * branch (a legitimate recreate changes the inode, so the identity must be
   * refreshed or every subsequent poll would flag the session's OWN recovery
   * as a compromise).
   *
   * #7938 — `O_NONBLOCK` is also ORed in. Without it, a FIFO swapped in for
   * `base` during the exact race the comment above describes (between
   * `ensureOwnedBaseDir`'s check and this open) would block this open()
   * forever waiting for a writer — the same class of hang that hit
   * claude-hooks `resolveIngestSecret` (#7923), `trusted-file-read.js`
   * (#7924), and this file's OWN `_hookReadFile` (#7926 re-review), all three
   * missing exactly this flag. `O_NONBLOCK` is a no-op for a regular
   * directory open on every platform that matters here (undefined on
   * Windows, where the bitwise OR is a no-op like `O_NOFOLLOW` above); what
   * it changes is that a FIFO no longer blocks the open. That means the open
   * can now SUCCEED against a FIFO, so the post-open `isDirectory()` check
   * below is required to refuse it — without O_NONBLOCK the FIFO case never
   * reached this line at all, so there was nothing to check; with it, there
   * is.
   *
   * @param {string} base the validated sink base dir (ensureOwnedBaseDir's return)
   * @throws if the base cannot be opened, or is not (still) a directory
   *   (caller treats this as base failure)
   */
  _captureSinkBaseIdentity(base) {
    if (this._sinkBaseFd != null) {
      try { closeSync(this._sinkBaseFd) } catch { /* best effort */ }
      this._sinkBaseFd = null
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0)
    const fd = openSync(base, flags)
    let st
    try {
      // BigInt: a 64-bit file ID read as a Number loses everything above 2^53, so two
      // different directories can compare equal (#9351). An ino of 0n (a filesystem
      // with no inode numbers) compares equal to itself, exactly as 0 === 0 did, so
      // that case is accepted as before and never refused.
      st = fstatSync(fd, { bigint: true })
      if (!st.isDirectory()) {
        throw new Error(`${base} is not a directory`)
      }
    } catch (err) {
      try { closeSync(fd) } catch { /* best effort */ }
      throw err
    }
    this._sinkBaseFd = fd
    this._sinkBaseIdentity = { dev: st.dev, ino: st.ino }
  }

  /**
   * #7875 — re-validate the sink BASE on the poll loop's READ path, not only
   * at create (start()) / recreate (_recoverSinkDir's vanished branch) time.
   * Before this, `ensureOwnedBaseDir` ran in exactly those two places, and
   * the poll loop's happy path (drainHookFiles → readdir succeeds) never
   * re-checked the base at all: a squat that left a READABLE directory at
   * the sink path was never checked, and _recoverSinkDir's `isDir` branch
   * returned `true` for one too (see the mutation table in #7864/#7875).
   *
   * Re-applies the same static checks `ensureOwnedBaseDir` enforces at
   * create (symlink / not-a-directory / foreign uid / group-or-other-
   * accessible), PLUS the fd-bound identity comparison _captureSinkBaseIdentity
   * recorded. The mode check deliberately does NOT self-heal the way
   * `ensureOwnedBaseDir` does for an adopted dir (chmod back to 0700): a mode
   * WIDENING discovered mid-session, after the base was already validated
   * once, is itself the signal of tampering the read path exists to catch —
   * silently re-tightening it and continuing would be exactly the
   * false-safety shape `docs/false-safety-guards.md` catalogues.
   *
   * When `_sinkBaseIdentity` was never captured (no start() has run — e.g.
   * a unit test poking `_sinkDir` directly), the identity comparison is
   * skipped and only the static checks apply, matching what
   * `ensureOwnedBaseDir` itself would enforce.
   *
   * Cost: one `lstat` per call, no readdir/readFile. Two callers, two
   * transports (#7926 review): `_recoverSinkDir`'s `isDir` branch only runs
   * after a readdir FAILURE (rare, already fully synchronous — it also has
   * a `statSync` immediately above this check), so it uses the SYNC form
   * below. `drainHookFiles`'s per-pass calls (~every 150ms while a turn is
   * active, i.e. the actual hot path) use `_validateSinkBaseAsync()`
   * instead, which routes the `lstat` through `_boundedHookFs` — the same
   * bounded+coalesced machinery readdir/readFile/unlink already use. A
   * synchronous `lstatSync` on THAT path would reintroduce exactly the
   * cross-session freeze #6132/#6178 built this class's async-fs pattern to
   * prevent: a hung FUSE/NFS mount at the base (not just the session
   * sub-dir) would block the single-threaded event loop on every poll of
   * EVERY claude-tui session, with no timeout, for as long as the mount
   * stays wedged. Both forms share `_evaluateSinkBaseStat` so the actual
   * verdict logic has exactly one implementation.
   *
   * @returns {{ok: true} | {ok: false, reason: string}}
   */
  _validateSinkBase() {
    if (!this._sinkDir) return { ok: false, reason: 'no sink dir is set' }
    const base = dirname(this._sinkDir)
    let st
    try {
      st = lstatSync(base, { bigint: true })
    } catch (err) {
      return { ok: false, reason: `${base} is missing or unstat-able (${err.code || err.message})` }
    }
    return this._evaluateSinkBaseStat(base, st)
  }

  /**
   * #7926 (review) — the async, bounded-timeout twin of `_validateSinkBase()`
   * for the hot poll-loop path. See that method's doc for why the two forms
   * exist. A timeout is NOT the same verdict as a failed check: `!ok` means
   * "the base looked wrong" (a security verdict — treat as compromised),
   * while `timedOut` means "could not tell, the fs didn't answer in time"
   * (an availability problem, same as a stuck readdir) — conflating them
   * would turn a slow NFS mount into a false SINK_BASE_UNTRUSTED that ends
   * every turn on a session whose base was never actually touched.
   *
   * @returns {{ok: true} | {ok: false, reason: string, timedOut?: boolean}}
   */
  async _validateSinkBaseAsync() {
    if (!this._sinkDir) return { ok: false, reason: 'no sink dir is set' }
    const base = dirname(this._sinkDir)
    let st
    try {
      st = await this._boundedHookFs('lstat', base)
    } catch (err) {
      if (err && err.code === 'HOOK_FS_TIMEOUT') {
        return { ok: false, timedOut: true, reason: `${base} lstat timed out after ${this._hookFsTimeoutMs}ms — sink fs may be stuck` }
      }
      return { ok: false, reason: `${base} is missing or unstat-able (${err.code || err.message})` }
    }
    return this._evaluateSinkBaseStat(base, st)
  }

  /**
   * #7926 (review) — the actual verdict logic shared by `_validateSinkBase()`
   * and `_validateSinkBaseAsync()`, given an already-obtained `lstat` result
   * for `base`. Kept as pure logic over a stat object (no fs access of its
   * own) so the sync and async callers can share exactly one implementation
   * of the checks rather than two hand-copies drifting apart.
   *
   * Re-applies the same static checks `ensureOwnedBaseDir` enforces at
   * create (symlink / not-a-directory / foreign uid / group-or-other-
   * accessible), PLUS the fd-bound identity comparison _captureSinkBaseIdentity
   * recorded. The mode check deliberately does NOT self-heal the way
   * `ensureOwnedBaseDir` does for an adopted dir (chmod back to 0700): a mode
   * WIDENING discovered mid-session, after the base was already validated
   * once, is itself the signal of tampering the read path exists to catch —
   * silently re-tightening it and continuing would be exactly the
   * false-safety shape `docs/false-safety-guards.md` catalogues.
   *
   * When `_sinkBaseIdentity` was never captured (no start() has run — e.g.
   * a unit test poking `_sinkDir` directly), the identity comparison is
   * skipped and only the static checks apply, matching what
   * `ensureOwnedBaseDir` itself would enforce.
   *
   * @param {string} base
   * @param {import('fs').BigIntStats} st
   * @returns {{ok: true} | {ok: false, reason: string}}
   */
  _evaluateSinkBaseStat(base, st) {
    if (st.isSymbolicLink()) return { ok: false, reason: `${base} is now a symlink` }
    if (!st.isDirectory()) return { ok: false, reason: `${base} is no longer a directory` }
    // POSIX only, mirroring ensureOwnedBaseDir: Windows has no uid, and its
    // per-user profile tmpdir already provides the isolation these checks
    // stand in for. The symlink/is-a-directory checks above and the identity
    // comparison below apply everywhere.
    // `st` is a BigInt stat (see _captureSinkBaseIdentity), so uid/mode come back
    // as BigInts too; bring them back to Numbers for the Number arithmetic here.
    const uid = process.getuid?.()
    if (uid !== undefined) {
      const stUid = Number(st.uid)
      const stMode = Number(st.mode)
      if (stUid !== uid) return { ok: false, reason: `${base} is now owned by uid ${stUid}, not ${uid}` }
      if (stMode & 0o077) {
        return { ok: false, reason: `${base} is now group/other-accessible (mode ${(stMode & 0o777).toString(8)})` }
      }
    }
    if (this._sinkBaseIdentity && (st.dev !== this._sinkBaseIdentity.dev || st.ino !== this._sinkBaseIdentity.ino)) {
      return { ok: false, reason: `${base} was replaced with a different directory since it was validated (dev/ino changed)` }
    }
    return { ok: true }
  }

  /**
   * #7875 — backstop for a sink base that failed re-validation mid-turn.
   * Mirrors `_handleStreamStall`/`_handleHardTimeout`: force-clear busy state
   * via the shared `_teardownTurn` helper (Ctrl-C into the PTY, emit a
   * coded error, emit the result) rather than parsing whatever the
   * untrusted base contains. Deliberately does NOT tear down the session
   * object itself — the same as those other backstops, which leave the
   * session alive for a retry. If the base is still compromised on the next
   * turn, this fires again on that turn's very first poll pass (within
   * ~150ms), so the session settles into "every turn fails fast and clean"
   * rather than either hanging or trusting attacker-planted data.
   *
   * @param {string} reason from _validateSinkBase()
   */
  _handleSinkBaseCompromised(reason) {
    if (!this._isBusy) return
    this._assertBusyHasMessageId('_handleSinkBaseCompromised')
    const logger = this._log || log
    const now = Date.now()
    if (now - this._sinkBaseCompromiseWarnLoggedMs >= 5000) {
      this._sinkBaseCompromiseWarnLoggedMs = now
      logger.error(`hook sink base failed re-validation (${reason}) — refusing to read further hook events`)
    }
    const duration = this._activeTurn ? this._nowMonotonic() - this._activeTurn.startedAt : 0
    this._teardownTurn('sink_base_compromised', {
      duration,
      errorPayload: {
        code: SINK_BASE_UNTRUSTED_CODE,
        message: `Hook sink base is no longer trustworthy (${reason}) — refusing to process further tool events. `
          + `Remove or fix ownership of the base and start a new session.`,
      },
      errorBeforeResult: true,
      gateStreamEndOnMessageId: false,
    })
  }

  /**
   * #6178 (review) — run a hot-path hook-drain fs op bounded by HOOK_FS_TIMEOUT_MS
   * AND coalesced so at most one underlying op per (kind,path) is outstanding.
   *
   * A timed-out fs op can't be canceled: the real readdir/readFile/unlink stays
   * pending in the libuv threadpool until the mount unfreezes. If each poll pass
   * started a fresh op we'd accumulate stuck threadpool work and exhaust the
   * shared 4-thread pool — reintroducing the cross-session blocking #6132 fixed.
   * So we keep the SAME underlying promise per (kind,path) and re-race a fresh
   * timer against it each pass; only after it finally settles is a new op issued.
   *
   * @param {'readdir'|'readFile'|'unlink'} kind
   * @param {string} path  the sink dir (readdir) or a hook file (readFile/unlink)
   * @returns {Promise<*>} the op result, or a HOOK_FS_TIMEOUT rejection
   */
  _boundedHookFs(kind, path) {
    const key = `${kind}:${path}`
    let inflight = this._inFlightHookFs.get(key)
    if (!inflight) {
      inflight = kind === 'readdir' ? this._hookReaddir(path)
        : kind === 'readFile' ? this._hookReadFile(path)
          : kind === 'lstat' ? this._hookLstat(path)
            : this._hookUnlink(path)
      // Free the slot when the real op finally settles (even long after our race
      // gave up), so a recovered mount can issue a fresh op. The then(noop,noop)
      // marks the underlying promise handled so a late rejection is never an
      // unhandledRejection; the guard avoids clobbering a newer entry.
      inflight.then(() => {}, () => {}).finally(() => {
        if (this._inFlightHookFs.get(key) === inflight) this._inFlightHookFs.delete(key)
      })
      this._inFlightHookFs.set(key, inflight)
    }
    return withHookFsTimeout(inflight, this._hookFsTimeoutMs, kind)
  }

  /**
   * #5329 (IP-1): recover the hook sink dir after a readdir failure during the
   * poll loop. The sink lives under /tmp, so a tmpwatch sweep / tmpfs clear /
   * manual rm can delete it mid-turn — and claude's hook commands write to this
   * exact path, so once the dir is gone every `cat > <sink>/…` also fails and
   * the turn wedges silently until the hard timeout.
   *
   * Recreate the SAME path (claude's already-loaded hooks embed it) plus the
   * owner.pid stamp and the permission-mode sidecar (so the hook reads the live
   * mode rather than falling back to the stale spawn-time env var). If
   * recreation itself fails (e.g. /tmp is full → ENOSPC), surface it loudly
   * (throttled) instead of spinning silently.
   *
   * #7372 — the recreate re-establishes the SAME guarantees start() makes, not
   * a weaker copy of them. The trigger for this path is "something under
   * os.tmpdir() was cleared", which on a shared /tmp is precisely the moment
   * another local user's squat can win: a bare `mkdirSync(sinkDir, { recursive:
   * true })` would re-create the BASE too, through whatever is now at that path
   * (recursive mkdir resolves symlinks) and at the umask default, silently
   * undoing both halves of the hardening mid-session. So the base goes back
   * through `ensureOwnedBaseDir` and the session dir is re-created 0700. A
   * refusal lands in the catch below — the same loud, throttled "could NOT be
   * recreated" path an ENOSPC takes, and the same fail-closed answer start()
   * gives: no hook sink, no pretending there is one.
   *
   * #7875 — the `isDir` branch below used to `return true` unconditionally:
   * `statSync` follows a symlinked base, so an attacker-owned directory left
   * at the sink path (readdir failing for some OTHER transient reason, e.g.
   * EACCES) reported the sink usable without ever reaching
   * `ensureOwnedBaseDir`. It now runs the same `_validateSinkBase()` the poll
   * loop's happy path uses before trusting `isDir`. The readable-squat case
   * (readdir SUCCEEDS, so this method is never entered at all) is closed by
   * the read-path check in `drainHookFiles` (sendMessage), not here — this
   * method only runs after a readdir failure.
   *
   * @param {Error} [cause] the readdir error that triggered recovery
   * @returns {boolean} true if the sink is usable afterward
   */
  _recoverSinkDir(cause) {
    if (!this._sinkDir) return false
    const logger = this._log || log
    // Distinguish three states by what's actually AT the sink path:
    //   - a real directory → readdir failed transiently (EACCES/EMFILE); warn
    //     (throttled) but don't thrash recreation.
    //   - nothing → vanished (tmpwatch/rm); recreate.
    //   - a non-directory (file/symlink squatting the path) → readdir would
    //     throw ENOTDIR forever; rm the squatter, then recreate.
    let isDir = false
    try { isDir = statSync(this._sinkDir).isDirectory() } catch { /* missing or unstat-able */ }
    if (isDir) {
      // #7875 — a stat-able directory is not necessarily a TRUSTED one: the
      // base above it may since have become a symlink, changed owner, or
      // widened permissions. Re-validate before reporting the sink usable.
      const baseCheck = this._validateSinkBase()
      if (!baseCheck.ok) {
        const now = Date.now()
        if (now - this._sinkRecoverErrLoggedMs >= 5000) {
          this._sinkRecoverErrLoggedMs = now
          logger.error(`hook sink ${this._sinkDir} readdir failed and its base is untrusted (${baseCheck.reason}) — refusing to treat it as usable`)
        }
        return false
      }
      const now = Date.now()
      if (now - this._sinkTransientWarnLoggedMs >= 5000) {
        this._sinkTransientWarnLoggedMs = now
        logger.warn(`hook sink readdir failed though ${this._sinkDir} is a directory: ${cause?.message || cause}`)
      }
      return true
    }
    try {
      // Clear a non-directory squatting the path (no-op if nothing is there)
      // so mkdir can create a real directory.
      try { rmSync(this._sinkDir, { recursive: true, force: true }) } catch { /* best effort */ }
      // #7372: re-check the BASE (dirname, not the static — this recreates the
      // path this session actually holds) before creating through it, and put
      // the session dir back at 0700. Throws → the catch below.
      const recreatedBase = ensureOwnedBaseDir(dirname(this._sinkDir))
      // #7875 — a legitimate recreate changes the base's inode (or re-adopts
      // an existing one), so refresh the captured identity here too. Without
      // this, every poll after a real vanish-and-recover would flag the
      // session's OWN recovery as a mid-session compromise.
      this._captureSinkBaseIdentity(recreatedBase)
      mkdirSync(this._sinkDir, { recursive: true, mode: 0o700 })
      try { writeFileSync(join(this._sinkDir, OWNER_PID_FILE), String(process.pid)) } catch { /* best effort */ }
      if (this._permissionModeFile) {
        try { this._writePermissionModeSidecarAtomic(this._permissionModeFile, this.permissionMode || 'approve') } catch { /* hook falls back to env var */ }
      }
      this._sinkRecoverErrLoggedMs = 0
      logger.warn(`hook sink ${this._sinkDir} vanished mid-turn and was recreated — hook delivery restored (cause: ${cause?.message || cause})`)
      return true
    } catch (err) {
      // Persistent failure (disk full, parent gone): throttle the error so a
      // 150ms poll loop doesn't flood the log.
      const now = Date.now()
      if (now - this._sinkRecoverErrLoggedMs >= 5000) {
        this._sinkRecoverErrLoggedMs = now
        logger.error(`hook sink ${this._sinkDir} vanished and could NOT be recreated (${err.message}) — tool events for this turn may be lost (disk full?)`)
      }
      return false
    }
  }

  // #5332: monotonic now (integer ms). Used for every turn-duration delta and
  // watchdog poll-loop deadline so a wall-clock jump can't hang or false-fire
  // them. See the _monotonicNowFn note in the constructor.
  _nowMonotonic() { return this._monotonicNowFn() }

  // Tail length to keep + length to include in error diagnostics.
  static get PTY_TAIL_BYTES() { return 4096 }
  static get PTY_TAIL_DIAGNOSTIC_BYTES() { return 1024 }

  // #5835 Phase 1: coalescing window for the live remote-viewer mirror. PTY
  // onData fires many times per redraw; flushing one `terminal_output` per
  // ~50ms caps the broadcast rate (the deliberate latency-for-bandwidth trade —
  // a faithful-but-slightly-laggy mirror) without dropping any bytes.
  static get MIRROR_FLUSH_MS() { return 50 }

  // #4269: per-character delay when writing the prompt to the PTY.
  // claude TUI's paste detector triggers on byte-arrival rate, not DEC
  // mode 2004 — a single bulk write of ~hundreds of bytes is collapsed
  // into a "[Pasted text #1 +N lines] paste again to expand" placeholder
  // that chroxy never confirms, hanging the turn silently. Throttling to
  // ~1 ms per char makes the bytes look like typed input. A 600-char
  // prompt costs ~600 ms of one-time latency before claude starts —
  // imperceptible during interactive use.
  //
  // The loop iterates by code-point (`for (const ch of text)`), not by
  // UTF-16 code unit, so each non-BMP char (emoji, supplementary CJK)
  // is one write of a 2-code-unit string and writes its 4 UTF-8 bytes
  // in a single tick. An emoji-heavy prompt therefore arrives at ~4×
  // the byte-rate of ASCII, still well under any reasonable bulk-paste
  // threshold given the 1ms throttle. If paste-detection symptoms ever
  // surface for emoji-only prompts, decompose to UTF-8 bytes (or
  // graphemes) before the loop (#4274).
  static get PROMPT_CHAR_DELAY_MS() { return 1 }

  // #4732: default pre-first-output silence timeout (ms). Fires once at
  // turn start when claude TUI accepts the prompt write but emits no
  // hook events for this long — see _firstOutputTimeoutMs JSDoc + the
  // describe block in claude-tui-session.test.js for the why. Sized at
  // 90s: wide enough to cover slow first-token latency (cold model,
  // big context, slow Anthropic backend) but tight enough that the
  // dashboard chip surfaces within a minute or two of a real stall so
  // the user can retry without waiting for the 2h hard cap.
  static get FIRST_OUTPUT_TIMEOUT_MS() { return 90 * 1000 }

  // #5777: first-turn submit-nudge interval (ms) and max attempts. A freshly-
  // spawned TUI can report ready before its composer accepts the submit, so the
  // first message's \r is dropped. If no hook output arrives within this window
  // the nudge re-sends a bare \r. 1.5s is long enough that a normally-submitted
  // turn has usually produced its first hook (so the nudge no-ops), short enough
  // that a real wedge unsticks in seconds instead of waiting for the 90s
  // first-output watchdog. Two attempts (≈1.5s, ≈3s) then defer to the watchdog.
  static get FIRST_TURN_SUBMIT_NUDGE_MS() { return 1500 }
  static get FIRST_TURN_SUBMIT_NUDGE_MAX_ATTEMPTS() { return 2 }

  // #4276: per-char throttling is O(N) blocking latency. For huge
  // prompts (pasted file contents, JSON dumps) the cumulative cost
  // dominates the turn — at ~1ms per code-point a 100K-char prompt
  // would block sendMessage for over a minute with no user-visible
  // progress. Above this threshold the helper falls back to a single
  // bulk `_term.write(text)`, accepting that very large prompts may
  // trip claude TUI's paste detector. That symptom (visible "Pasted
  // text" placeholder) is strictly better than a multi-minute silent
  // hang, and small/medium prompts — the typical interactive path —
  // are unaffected.
  //
  // 8192 was chosen as a generous interactive ceiling: ~8s worst case
  // even with a 1ms-floor event loop, and well above any realistic
  // hand-typed or single-paragraph prompt. Adjust if the dirty-test
  // stub (#4271) measures the actual paste-detector threshold.
  static get MAX_THROTTLED_CHARS() { return 8192 }

  // Path to the per-PID session file claude TUI maintains. The file
  // surfaces a `status` field (busy/idle/...) updated by claude itself
  // on every state transition — `claude ps` consumes the same files.
  // Polling this is the readiness signal #4040 adopted in place of the
  // prior screen-scrape, which was fundamentally fragile (the TUI's
  // input prompt is bordered + has status widgets rendered AFTER it,
  // so any "glyph at trailing edge" regex misses, and any "glyph
  // anywhere in window" regex false-positives on welcome text).
  //
  // Coupling worth flagging: claude only writes `status` when its
  // entrypoint is `cli` (the plain `claude` binary we spawn). If a
  // future refactor switches this provider to spawn via `sdk-cli` or
  // a different entrypoint, the file may exist without a `status`
  // field — `readSessionStatus` will return null forever, the probe
  // will time out on every turn, and we degrade silently to "always
  // not-ready" (the warn at the timeout site catches this at runtime).
  static sessionFilePath(pid, env = process.env) {
    return join(claudeConfigDir(env), 'sessions', `${pid}.json`)
  }

  // Read + parse the session file. Returns the `status` string when
  // the file exists and is valid JSON with a string status; otherwise
  // returns null. Any error is swallowed (file not yet written, mid-
  // write JSON.parse failure, transient FS race) — callers re-poll.
  static readSessionStatus(filePath) {
    try {
      const data = JSON.parse(readFileSync(filePath, 'utf8'))
      return typeof data.status === 'string' ? data.status : null
    } catch {
      return null
    }
  }

  /**
   * #6578: resolve the on-disk session file for THIS session, keyed on the
   * deterministic `sessionId` (passed to claude as `--session-id`/`--resume`)
   * rather than only the pty pid. Two breakages on current claude (2.1.186+)
   * made the pid-only path unreliable:
   *   - MODE A: under a wrapper-shim install the real claude pid != pty pid,
   *     so `~/.claude/sessions/<pty-pid>.json` never appears.
   *   - MODE B: the session file carries NO `status` field at all, so the old
   *     status-only signal returned null even when the file WAS found.
   * Since claude writes this file at startup with a matching `sessionId`, the
   * file is resolvable by directory scan regardless of pid, and its mere
   * existence (with a matching sessionId) is itself a startup-readiness signal.
   *
   * Resolution order:
   *   1. Fast path — `sessionFilePath(ptyPid)`; verify its parsed `sessionId`
   *      matches (or accept it verbatim when `sessionId` is falsy, preserving
   *      the legacy pid-keyed behaviour for callers without a known id).
   *   2. Dir-scan — read `<claude config dir>/sessions` and return the first `*.json`
   *      whose parsed `sessionId === sessionId`.
   *
   * Swallows ALL I/O/parse errors (returns null) — this feeds the readiness
   * path and must NEVER throw. Returns the absolute path or null.
   *
   * @param {string|null} sessionId  the upstream claude conversation uuid
   * @param {number} ptyPid          the pty child pid (fast-path filename)
   * @returns {string|null}
   */
  static resolveSessionFile(sessionId, ptyPid, {
    allowDirScan = true, env = process.env, withData = false,
    processPid = null, startedAfter = null, cachedPath = null,
  } = {}) {
    const readCandidate = (path, expectedPid) => {
      let fd
      try {
        fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0))
        const data = JSON.parse(readFileSync(fd, 'utf8'))
        if (!data || typeof data !== 'object') return null
        if (withData) {
          if (expectedPid ? data.pid !== expectedPid : !sessionId || data.sessionId !== sessionId) return null
          if (startedAfter != null) {
            const hasStartedAt = Number.isFinite(data.startedAt)
            if (data.startedAt != null && !hasStartedAt) log.debug('Session file startedAt is not a finite number; using file mtime for freshness')
            // The metadata must belong to the JSON we read, even if the path
            // was replaced while it was open.
            const startedAt = hasStartedAt ? data.startedAt : fstatSync(fd).mtimeMs
            if (!Number.isFinite(startedAt) || startedAt < startedAfter - 2000) return null
          }
        } else if (sessionId && data.sessionId !== sessionId) return null
        return withData ? { path, data } : path
      } catch { return null } // absent / mid-write / unreadable
      finally { if (fd !== undefined) { try { closeSync(fd) } catch {} } }
    }
    const tried = new Set()
    const tryPath = (path, expectedPid) => {
      if (!path || tried.has(path)) return null
      tried.add(path)
      return readCandidate(path, expectedPid)
    }
    // Once resolved, a wrapper's Claude pid is just as authoritative as the
    // PTY pid. Conversation ids may change inside that same live process.
    const cached = tryPath(cachedPath, processPid || (cachedPath === this.sessionFilePath(ptyPid, env) ? ptyPid : null))
    if (cached) return cached
    // Fast path: the pty-pid-named file. When we have no sessionId to match on
    // (older callers), accept it verbatim if it exists — matches the legacy
    // pid-keyed behaviour. With a sessionId, only accept it on a match. This is a
    // single stat+read and runs on every poll; the dir-scan below is the costly
    // part and the caller throttles it via `allowDirScan`.
    if (Number.isInteger(ptyPid) && ptyPid > 0) {
      const fast = this.sessionFilePath(ptyPid, env)
      const result = tryPath(fast, processPid || ptyPid)
      if (result) return result
    }
    // Dir-scan fallback keyed on sessionId. Nothing to scan for without an id, and
    // callers can suppress the scan (allowDirScan=false) to throttle its per-poll
    // cost during the warmup window — the cheap fast-path above still runs.
    if (!sessionId || !allowDirScan) return null
    try {
      const dir = join(claudeConfigDir(env), 'sessions')
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue
        const full = join(dir, name)
        const result = tryPath(full, processPid)
        if (result) return result
      }
    } catch { /* sessions dir missing / unreadable — degrade to null */ }
    return null
  }

  /**
   * #6578: does `filePath` still map to `sessionId`? Used to validate a cached
   * `_resolvedSessionFile` before reusing it — the file could be deleted or
   * (after a retry-FRESH fallback) now carry a different id. When `sessionId`
   * is falsy the check reduces to "the file still exists AND parses as JSON"
   * (legacy pid-keyed callers). Swallows errors → false (a missing OR
   * unreadable/corrupt file), so a stale cache forces a re-resolve.
   */
  static _sessionFileMatches(filePath, sessionId) {
    try {
      const data = JSON.parse(readFileSync(filePath, 'utf8'))
      return sessionId ? data.sessionId === sessionId : true
    } catch {
      return false
    }
  }

  // #5431: cadence for the idle background-task re-scan. 15s mirrors the
  // BackgroundShellTracker sweep — fast enough that a task-notification
  // landing while the session is idle clears the dashboard indicator
  // promptly, slow enough to be negligible I/O (each tick reads only the
  // transcript bytes appended since the last scan).
  static get BACKGROUND_TASK_POLL_MS() { return 15_000 }

  // #7396 (review): a CONFIRMED background subagent is exempt from the turn-end
  // sweep on the strength of a promise -- the transcript will eventually name it
  // in a task-notification. These two bound that promise so a transcript that
  // goes bad cannot pin the session as working (and a daemon restart as blocked)
  // forever, which is #7340's worse failure.
  //
  // Consecutive poll ticks (15s each, so about a minute) on which the transcript
  // could not be looked at -- removed, unreadable, or no longer the file the
  // session file resolves to -- before the confirmed agents are drained. Short
  // enough to be useful, long enough to ride out a file being replaced.
  static get AGENT_BLIND_TICKS_MAX() { return 4 }
  // Absolute lifetime of a confirmed agent, the backstop for every failure the
  // blind-tick check cannot see (a notification that is simply never written).
  // Hours, not minutes: a legitimate background agent can run a long time, and an
  // early clear is recoverable (the notification still arrives; completing is
  // idempotent) where a stuck badge is not.
  static get AGENT_MAX_LIFETIME_MS() { return 12 * 60 * 60 * 1000 }
  // #8515: consecutive poll ticks that may throw while confirmed agents are
  // tracked before they are drained. A failing tick must not silently stop the
  // only mechanism that drains those agents, and must not retry for ever either.
  static get AGENT_POLL_ERRORS_MAX() { return 4 }

  /**
   * #5431 — outstanding background work derived from the session transcript:
   * `{ backgroundTasks: [{ toolUseId, kind, description, startedAt }],
   *    scheduledWakeup: { at, reason } | null,
   *    observedModel: string | null }`, or null when no transcript
   * is resolvable (no PTY pid, no per-PID session file, parse failure — the
   * "degrade to plain ready" contract).
   *
   * The per-PID session file that drives the readiness probe carries
   * `sessionId` + `cwd`, which derive the transcript path
   * (`~/.claude/projects/<slug>/<sessionId>.jsonl`). The scanner is
   * incremental (byte offset per instance) so calling this on every
   * readiness edge costs only the new transcript tail.
   *
   * Side effect: arms/disarms the idle re-scan poll (`_backgroundTaskPollTimer`)
   * based on whether the snapshot reports outstanding work, so callers
   * (event-normalizer's `ready` / `result` handlers, ws-history replay)
   * keep the watch fresh without extra wiring. Also (#7327) folds a fresh
   * `observedModel` into `bootedModel` via `_adoptObservedModel` — assignment
   * only, no client-facing emit, because this method is itself invoked FROM
   * INSIDE the `ready` event handler (event-normalizer's `backgroundTaskFields`)
   * on the plain per-session-start `ready` emits below; emitting another
   * `ready` from here would recurse into that same handler. See
   * `_refreshObservedModel` for the call site that reacts to the change —
   * and note it reads the transcript via `_scanTranscript()` directly,
   * NEVER through this method, because THIS method's poll bookkeeping
   * (`_lastBackgroundTaskKey` / `_refreshBackgroundTaskPoll`) must only ever
   * advance on a call that also broadcasts the result (#7327 review C1: a
   * turn-end scan that silently moved the dedup baseline — or stopped the
   * poll — without broadcasting stranded the background-task indicator).
   * #8052 fix: every OTHER caller — the push-notification handler's idle-body
   * read (no active viewers), #8048's turn-end model refresh — must go
   * through `peekBackgroundTaskSnapshot()` instead (see below), which returns
   * the identical data with none of this method's side effects. Picking THIS
   * method for a read that will not broadcast is the exact #8052 bug: it
   * silently advances the baseline (and can stop the poll) with nothing ever
   * telling the client what changed.
   * Never throws.
   */
  getBackgroundTaskSnapshot() {
    try {
      const snapshot = this._scanTranscript()
      if (!snapshot) return null
      this._lastBackgroundTaskKey = this._backgroundTaskKey(snapshot)
      this._refreshBackgroundTaskPoll(snapshot)
      this._adoptObservedModel(snapshot.observedModel)
      return snapshot
    } catch (err) {
      ;(this._log || log).debug?.(`getBackgroundTaskSnapshot failed: ${err.message} — degrading to plain ready`)
      return null
    }
  }

  /**
   * #8052 — side-effect-free counterpart to `getBackgroundTaskSnapshot()`,
   * for any external caller that reads the snapshot WITHOUT broadcasting it:
   * composing a push-notification body (`readBackgroundTaskSnapshot()` in
   * `notifications/ready-body.js`, which `PushNotificationHandler` calls),
   * or any other purely-informational read. Returns the SAME
   * `_scanTranscript()` data as `getBackgroundTaskSnapshot()` but touches
   * NONE of its bookkeeping — no `_lastBackgroundTaskKey` advance, no
   * `_refreshBackgroundTaskPoll` (so an outstanding task's poll is never
   * stopped by a read nobody broadcasts), no `_adoptObservedModel`.
   *
   * A caller that WILL broadcast the result (event-normalizer's `ready`
   * handler via `backgroundTaskFields`, the poll tick) must keep using
   * `getBackgroundTaskSnapshot()` instead — its side effects are only ever
   * safe on a path that also tells the client what changed. Reaching for
   * this method there would silently drop the poll-arming / baseline-commit
   * a real broadcast depends on.
   *
   * (`_refreshObservedModel()`, #8048's turn-end model refresh, already
   * calls `_scanTranscript()` directly rather than through either public
   * method — this is a second, public wrapper around the same private
   * scanner, not a replacement for that call site.)
   *
   * Same "degrade to null on any failure" contract as
   * `getBackgroundTaskSnapshot()` / `_scanTranscript()`. Never throws.
   */
  peekBackgroundTaskSnapshot() {
    try {
      return this._scanTranscript()
    } catch (err) {
      ;(this._log || log).debug?.(`peekBackgroundTaskSnapshot failed: ${err.message} — degrading to plain ready`)
      return null
    }
  }

  /**
   * #7327 (review C1) — resolve the incremental transcript scanner for the
   * currently-running PTY and return its raw `scan()` result, with NO side
   * effects on the background-task-poll bookkeeping. This is the ONE shared
   * journal reader: `getBackgroundTaskSnapshot()` layers the poll
   * bookkeeping (`_lastBackgroundTaskKey` / `_refreshBackgroundTaskPoll`) on
   * top of it, while `_refreshObservedModel()` (directly) and
   * `peekBackgroundTaskSnapshot()` (#8052, for external callers) both call
   * this directly and must NOT touch that bookkeeping — see the C1 note on
   * `getBackgroundTaskSnapshot`.
   * `scan()` itself never throws (per `TranscriptTaskScanner`'s own
   * contract) and neither does path resolution, but callers still wrap this
   * in their own try/catch, matching this file's defensive posture
   * elsewhere. Returns null when no transcript is resolvable (no PTY pid,
   * no per-PID session file) — same "degrade to null" contract as
   * `getBackgroundTaskSnapshot()`.
   */
  _scanTranscript() {
    const scanner = this._resolveTranscriptScanner()
    if (!scanner) return null
    const snapshot = scanner.scan()
    const position = scanner.modelObservationPosition
    const baseline = this._modelFollowBaseline
    if (snapshot.authFailureCount !== null &&
        (!baseline || baseline.scanner !== scanner || baseline.generation !== position.generation)) {
      this._modelFollowBaseline = { scanner, ...position }
      this._followedModel = null
    }
    return snapshot
  }

  /**
   * The incremental scanner for the running PTY's transcript, created (or
   * replaced, when the path changed) on demand; null when no transcript is
   * resolvable. Split out of `_scanTranscript()` (#7393) so the thinking drain
   * can start capture on the scanner BEFORE it reads, which `_scanTranscript()`
   * (resolve and scan in one step) cannot do.
   */
  _resolveTranscriptScanner() {
    const transcriptPath = this._resolveTranscriptPath()
    if (!transcriptPath) return null
    if (!this._transcriptTaskScanner || this._transcriptTaskScanner.path !== transcriptPath) {
      this._transcriptTaskScanner = new TranscriptTaskScanner(transcriptPath, this._log || log)
      // #7396 (review): the subagents still being waited on must never be
      // evicted from the scanner's bounded notified-id set.
      this._transcriptTaskScanner.pinnedToolUseIds = this._activeAgents
    }
    return this._transcriptTaskScanner
  }

  /**
   * #7396 (review) -- where the session file says the transcript is right now, or
   * null when it cannot be resolved (no live PTY pid, no per-PID file, a bad
   * file). Factored out of `_scanTranscript` so the poll can ask the same
   * question of a scanner it already holds.
   */
  _resolveTranscriptPath() {
    const pid = this._term && this._term.pid
    if (!Number.isInteger(pid) || pid <= 0) return null
    // Unlike readiness's legacy callers, transcript consumers need a known
    // conversation id before treating any session file as their own.
    if (!this._sessionId) {
      ;(this._log || log).debug?.('Transcript unresolved: no known Claude session id')
      return null
    }
    const resolved = this._resolveLiveSessionFile()
    if (!resolved) return null
    const transcriptPath = transcriptPathForSessionData(resolved.data, this._claudeEnv())
    if (!transcriptPath) {
      ;(this._log || log).debug?.('Transcript unresolved: no session file owned by the live Claude process')
      return null
    }
    this._sessionId = resolved.data.sessionId
    return transcriptPath
  }

  // Every transcript consumer and readiness share this bounded directory scan.
  // Keep the parsed record so ownership, path and status use one disk read.
  _resolveLiveSessionFile() {
    const pid = this._term?.pid
    if (!Number.isInteger(pid) || pid <= 0) return null
    const now = this._nowMonotonic()
    const allowDirScan = now - this._lastSessionDirScanMs >= 500
    if (allowDirScan) this._lastSessionDirScanMs = now
    const resolved = ClaudeTuiSession.resolveSessionFile(this._sessionId, pid, {
      env: this._claudeEnv(), allowDirScan, withData: true,
      processPid: this._resolvedClaudePid, startedAfter: this._ptySpawnStartedAt,
      cachedPath: this._resolvedSessionFile,
    })
    this._resolvedSessionFile = resolved?.path || null
    if (!resolved && allowDirScan) {
      ;(this._log || log).debug?.('Transcript unresolved: no session file owned by the live Claude process')
    }
    if (Number.isInteger(resolved?.data.pid) && resolved.data.pid > 0) this._resolvedClaudePid = resolved.data.pid
    return resolved
  }

  /**
   * The env the claude child runs with (the per-connection env when one was
   * supplied, else the daemon's). claude's data dir is derived from it, so
   * every session-file / transcript lookup agrees with where claude writes
   * (#8270).
   */
  _claudeEnv() {
    return this._connectionChildEnv || process.env
  }

  /**
   * #7327 review N1 — the background-task-poll dedup key must reflect ONLY
   * the fields the poll actually broadcasts (`backgroundTasks` /
   * `scheduledWakeup`), never `observedModel`: an idle poll tick where only
   * the model changed (no task/wakeup change) would otherwise register as
   * "changed" and broadcast `background_tasks_changed` with an unchanged
   * task list. Shared by `getBackgroundTaskSnapshot()` and the idle-poll
   * tick in `_refreshBackgroundTaskPoll()` so the two keys stay comparable.
   * @param {{backgroundTasks: Array, scheduledWakeup: object|null}} snapshot
   */
  _backgroundTaskKey(snapshot) {
    return JSON.stringify({ backgroundTasks: snapshot.backgroundTasks, scheduledWakeup: snapshot.scheduledWakeup })
  }

  /**
   * #7327 — fold a freshly scanned transcript model observation into
   * `bootedModel`. Assignment ONLY: never emits, so it is safe to call from
   * `getBackgroundTaskSnapshot()` even when that runs re-entrantly inside the
   * `ready` event handler's own call stack. Never derives from `this.model`
   * (the configured/requested model, when the caller set one) — only a value
   * actually seen in the transcript counts as an observation. No-ops on a
   * falsy/unchanged value so a scan that hasn't seen a fresh line (or hit the
   * transient-failure empty snapshot) can never blank out an already-known
   * model.
   * @param {string|null} observedModel
   */
  _adoptObservedModel(observedModel) {
    if (typeof observedModel !== 'string' || !observedModel) return
    if (observedModel !== this.bootedModel) this.bootedModel = observedModel
    // Every successful observation refreshes the evidence, including one that
    // confirms a restored bootedModel (which only then counts as observed).
    this._observedModelAt = Date.now()
  }

  /**
   * #7855 — requested and observed model, kept apart. `requested` is what this
   * session was asked to run (`--model` at spawn); `observed` is only ever a
   * value the native journal showed, with its source and age. A configured
   * model is not proof of the running one: `status` is `unobserved` until the
   * journal says something, then `match` or `mismatch`.
   */
  get modelEvidence() {
    return buildModelEvidence({
      requested: this._requestedModel,
      observed: this._observedModelAt ? this.bootedModel : null,
      observedAt: this._observedModelAt || null,
    })
  }

  /**
   * #7855 — tell the user when the native journal shows a model other than the
   * one requested. Latched per observed value so a steady mismatch is reported
   * once, not on every turn end. Non-fatal: the session stays usable and the
   * evidence getter keeps reporting `mismatch`.
   */
  _reportModelMismatch() {
    const evidence = this.modelEvidence
    if (evidence.status !== 'mismatch') return
    const key = `${evidence.requested}->${evidence.observed}`
    if (this._reportedMismatchKey === key) return
    this._reportedMismatchKey = key
    const message = `Session is running '${evidence.observed}' (seen in its conversation journal); requested '${evidence.requested}'. ` +
      'It may have been switched in the native client.'
    ;(this._log || log).warn(`model mismatch (#7855): ${message}`)
    this.emit('error', { code: MODEL_MISMATCH_CODE, message })
  }

  // SessionManager attributes priced results through currentModel. Native TUI
  // results still carry null cost/usage. The switch turn would be priced on
  // the old model; only later results use the newly followed model.
  get currentModel() {
    return this.model || this.bootedModel
  }

  _onModelChanged(model) {
    // Consume entries already on disk at an in-app selection, even if another
    // reader has not scanned them yet. Only a later entry may override it.
    this._scanTranscript()
    if (this._modelFollowBaseline) {
      this._modelFollowBaseline = {
        scanner: this._transcriptTaskScanner,
        ...this._transcriptTaskScanner.modelObservationPosition,
      }
    }
    this._followedModel = model === 'default' || model === 'best' ? null : model
  }

  /**
   * #10007: terminal_input turns never enter sendMessage's turn-end funnel.
   * Poll the existing incremental transcript scanner while the PTY is live,
   * also catching journal writes flushed after Stop. Busy managed turns use
   * _clearTurnEndState instead so BaseSession.setModel's busy guard still holds.
   */
  _startObservedModelPoll() {
    if (this._observedModelPollTimer || !this._processReady || this._ptyExited || this._destroying) return
    this._observedModelPollTimer = setInterval(() => {
      if (!this._isBusy && this._processReady && !this._ptyExited && !this._destroying) this._refreshObservedModel()
    }, 1000)
    this._observedModelPollTimer.unref?.()
  }

  _stopObservedModelPoll() {
    if (this._observedModelPollTimer) clearInterval(this._observedModelPollTimer)
    this._observedModelPollTimer = null
  }

  /**
   * Read message.model through the shared scanner, bypassing background-task
   * poll bookkeeping. Keep history as evidence; only entries after the scanner
   * baseline can change the selected model. Other readers may scan them first.
   * Apply changes through setModel (whose TUI hook never writes to the PTY),
   * then use the existing ready -> model_changed path. Equivalent aliases,
   * date pins and context suffixes use the existing Claude comparison.
   * Dead PTYs can supply evidence but must never be announced ready.
   */
  _refreshObservedModel() {
    let observedModel
    try {
      const snapshot = this._scanTranscript()
      observedModel = snapshot?.observedModel
      this._adoptObservedModel(observedModel)
    } catch (err) {
      ;(this._log || log).debug?.(`_refreshObservedModel scan failed: ${err.message}`)
      return
    }
    if (!observedModel) return
    const firstObservation = !this._followedModel
    if (firstObservation) this._reportModelMismatch()
    const baseline = this._modelFollowBaseline
    if (!baseline) return
    const position = baseline.scanner.modelObservationPosition
    const fresh = position.count > baseline.count
    const before = this._followedModel || this.model
    const wildcard = this.model === 'default' || this.model === 'best'
    // A wildcard's first concrete observation establishes what to follow;
    // only fresh observations can establish that comparison, never history.
    // Persisting the first fresh model would pin an unchanged alias on resume.
    const changed = fresh && (!wildcard || !!this._followedModel) && !claudeModelMatchesRequest(before, observedModel) && !claudeModelMatchesRequest(observedModel, before)
    if (changed && !this.setModel(observedModel)) return
    // setModel's hook rescans; entries it consumed must stay behind the baseline.
    this._modelFollowBaseline = { scanner: this._transcriptTaskScanner, ...this._transcriptTaskScanner.modelObservationPosition }
    if (fresh) this._followedModel = observedModel
    else if (firstObservation && !wildcard) this._followedModel = this.model || observedModel
    // Preserve the initial bootedModel announcement for sessions without an
    // explicit selection, without persisting history as a requested model.
    if (!changed && !(firstObservation && !this.model)) return
    if (this._ptyExited || !this._processReady || this._destroying) {
      ;(this._log || log).debug?.(
        `Observed model ${this.bootedModel} from transcript, but the PTY is not live — ` +
        'deferring the ready re-emit to the next boot/respawn',
      )
      return
    }
    ;(this._log || log).info(`Observed model from transcript: ${this.bootedModel}`)
    this.emit('ready', { sessionId: this._sessionId, model: this.model, tools: [] }, { modelChanged: true })
  }

  /**
   * #5431 — arm the idle re-scan while work is outstanding, stop it when
   * the snapshot drains. The tick skips busy turns (the turn-end `result`
   * path recomputes anyway) and emits `background_tasks_changed` only when
   * the snapshot actually changed, which the event-normalizer maps to an
   * enriched `claude_ready` wire message (empty `backgroundTasks: []` on
   * the final tick clears the client indicator).
   */
  _refreshBackgroundTaskPoll(snapshot) {
    const outstanding = snapshot && (snapshot.backgroundTasks.length > 0 || snapshot.scheduledWakeup)
    // #7396: a backgrounded subagent is outstanding work too, and the only
    // thing that ever ends it is a task-notification in this same transcript.
    if (!outstanding && !this._hasConfirmedBackgroundAgents()) {
      this._stopBackgroundTaskPoll()
      return
    }
    this._armBackgroundTaskPoll()
  }

  /**
   * #5431 / #7396 -- start the idle re-scan if it is not already running. Never
   * stops it: `_refreshBackgroundTaskPoll` owns that decision for the callers
   * that hold a snapshot, and the tick owns it for itself. A caller that only
   * knows about ONE kind of outstanding work (a subagent just confirmed) must
   * not be able to stop a poll the other kind still needs, which is why arming
   * is a separate method.
   *
   * Each tick re-scans the transcript, ends the tracked subagents a
   * task-notification has reported finished, and -- while the session is idle --
   * broadcasts a changed task list. It stops itself once nothing of either kind
   * is outstanding.
   */
  _armBackgroundTaskPoll() {
    if (this._backgroundTaskPollTimer || this._destroying) return
    this._backgroundTaskPollTimer = setInterval(() => this._backgroundTaskPollTick(), ClaudeTuiSession.BACKGROUND_TASK_POLL_MS)
    // Don't keep the event loop alive solely for the background-task watch.
    if (typeof this._backgroundTaskPollTimer.unref === 'function') this._backgroundTaskPollTimer.unref()
  }

  /** #5431 / #7396 -- one tick of the idle re-scan. See `_armBackgroundTaskPoll`. */
  _backgroundTaskPollTick() {
    try {
      if (this._destroying || this._ptyExited) {
        this._stopBackgroundTaskPoll()
        return
      }
      const scanner = this._transcriptTaskScanner
      if (!scanner) {
        // A confirmed agent implies a scanner existed; its absence is a tick the
        // transcript could not be looked at.
        this._watchConfirmedAgents(null)
        // Same exit as the idle tick below: nothing confirmed left, nothing to poll for.
        if (!this._hasConfirmedBackgroundAgents()) this._stopBackgroundTaskPoll()
        this._pollTickErrors = 0
        return
      }
      const next = scanner.scan()
      // #7396: runs busy or idle. A subagent that finished in the middle of a
      // long turn should leave the badge then, not when the turn ends.
      this._completeNotifiedAgents(scanner.notifiedToolUseIds)
      this._watchConfirmedAgents(scanner)
      // The broadcast (and the decision to stop) stays idle-only, as before:
      // the turn-end `result` path recomputes the snapshot anyway, and stopping
      // on a busy tick would swallow a drain nobody has been told about yet.
      if (this._isBusy) {
        this._pollTickErrors = 0
        return
      }
      const key = this._backgroundTaskKey(next)
      if (key !== this._lastBackgroundTaskKey) {
        this._lastBackgroundTaskKey = key
        this.emit('background_tasks_changed', next)
      }
      if (next.backgroundTasks.length === 0 && !next.scheduledWakeup && !this._hasConfirmedBackgroundAgents()) {
        this._stopBackgroundTaskPoll()
      }
      this._pollTickErrors = 0
    } catch (err) {
      // Never let the poll throw out of a timer tick. With nothing confirmed to
      // wait on, stop watching and degrade to "no live updates until the next
      // readiness edge". With confirmed agents the poll is the only thing that
      // drains them (#8515), so a failing tick keeps it armed for a bounded
      // number of consecutive failures, then gives up on those agents.
      this._pollTickErrors++
      if (!this._hasConfirmedBackgroundAgents()) {
        ;(this._log || log).debug?.(`background-task poll failed: ${err.message} — stopping poll`)
        this._stopBackgroundTaskPoll()
        return
      }
      if (this._pollTickErrors < ClaudeTuiSession.AGENT_POLL_ERRORS_MAX) {
        ;(this._log || log).debug?.(`background-task poll failed (${this._pollTickErrors}/${ClaudeTuiSession.AGENT_POLL_ERRORS_MAX}): ${err.message} — keeping poll for confirmed agents`)
        return
      }
      ;(this._log || log).warn(`background-task poll failed ${this._pollTickErrors} ticks in a row: ${err.message} — giving up on the confirmed agents`)
      this._pollTickErrors = 0
      try {
        const confirmed = [...this._activeAgents].filter(([, a]) => a?.backgroundConfirmed === true).map(([id]) => id)
        this._drainWatchedAgents(confirmed, 'poll_failed')
      } catch (drainErr) {
        ;(this._log || log).debug?.(`draining after poll failure failed: ${drainErr.message}`)
      }
      this._stopBackgroundTaskPoll()
    }
  }

  /**
   * #7396 (review) -- the way out for a CONFIRMED background subagent whose
   * transcript stops delivering its notification. Runs on every poll tick.
   *
   * Independent reasons to stop waiting, each ending the agent with
   * `agent_completed { reason }` (the wire message carries only the id; the
   * reason is for in-process listeners and the log):
   *
   *  - `transcript_unreadable`: the transcript has been impossible to look at
   *    for `AGENT_BLIND_TICKS_MAX` consecutive ticks -- the last scan failed, or
   *    the session file now resolves to a different path than the scanner holds
   *    (or to none), or there is no scanner. `scan()` degrades a read error to
   *    an empty snapshot, which reads as "nothing new" for ever, so health is
   *    asked of the scanner (`readable`) rather than inferred.
   *  - `transcript_replaced`: the scanner now reads a different file from the one
   *    the agent was confirmed against (a `/clear` or resume gave the session a new
   *    transcript, and any `_scanTranscript()` caller swapped the scanner before the
   *    tick looked). The notification belongs to a file this session no longer
   *    reads, so waiting for it is waiting for nothing.
   *  - `poll_failed`: the poll tick itself threw `AGENT_POLL_ERRORS_MAX` times in
   *    a row (see `_backgroundTaskPollTick`).
   *  - `transcript_gap`: the scanner skipped an over-cap unread tail after the
   *    agent was confirmed. A notification in that prefix is gone for good.
   *  - `max_lifetime`: `AGENT_MAX_LIFETIME_MS` since confirmation, the backstop
   *    for a notification that is simply never written.
   *
   * Every reason fails toward clearing the badge early, which is recoverable (the
   * notification may still arrive; completing is idempotent), where a stuck
   * badge pins the session working and blocks daemon restarts.
   *
   * @param {TranscriptTaskScanner|null} scanner
   */
  _watchConfirmedAgents(scanner) {
    const confirmed = []
    for (const [toolUseId, agent] of this._activeAgents) {
      if (agent?.backgroundConfirmed === true) confirmed.push(toolUseId)
    }
    if (confirmed.length === 0) {
      this._agentBlindTicks = 0
      this._agentWatch.clear()
      return
    }
    for (const id of this._agentWatch.keys()) {
      if (!confirmed.includes(id)) this._agentWatch.delete(id)
    }
    const now = this._nowMonotonic()
    const blind = !scanner || scanner.readable !== true || this._resolveTranscriptPath() !== scanner.path
    if (blind) {
      this._agentBlindTicks++
      if (this._agentBlindTicks >= ClaudeTuiSession.AGENT_BLIND_TICKS_MAX) {
        this._agentBlindTicks = 0
        this._drainWatchedAgents(confirmed, 'transcript_unreadable')
        return
      }
    } else {
      this._agentBlindTicks = 0
    }
    for (const id of confirmed) {
      let watch = this._agentWatch.get(id)
      if (!watch) {
        watch = this._newAgentWatch(now, scanner)
        this._agentWatch.set(id, watch)
      }
      // #8515: a scanner replaced by some other caller reads a different file at
      // byte 0, so the blind check above (which compares the SESSION FILE with the
      // scanner) cannot see it, and `watch.discards` counted another file.
      if (scanner && watch.path === null) {
        watch.path = scanner.path
        watch.discards = scanner.discardCount
      }
      if (scanner && scanner.path !== watch.path) this._drainWatchedAgents([id], 'transcript_replaced')
      else if (scanner && scanner.discardCount > watch.discards) this._drainWatchedAgents([id], 'transcript_gap')
      else if (now - watch.at > ClaudeTuiSession.AGENT_MAX_LIFETIME_MS) this._drainWatchedAgents([id], 'max_lifetime')
    }
  }

  /**
   * #8515 -- the watch entry for an agent being confirmed now: when, and which
   * transcript (path + discard baseline) its notification is expected in. A null
   * path means no scanner existed yet; such an entry adopts the first scanner it
   * sees rather than being compared against nothing.
   */
  _newAgentWatch(now, scanner) {
    return { at: now, path: scanner ? scanner.path : null, discards: scanner ? scanner.discardCount : 0 }
  }

  _drainWatchedAgents(toolUseIds, reason) {
    ;(this._log || log).warn(`giving up on ${toolUseIds.length} background subagent(s) (${reason}): ${toolUseIds.join(', ')}`)
    for (const id of toolUseIds) {
      this._agentWatch.delete(id)
      // One id's completion (a throwing `agent_completed` listener) must not
      // leave the rest of the batch tracked. `_completeAgent` removes the agent
      // before it emits, so a throw here has still ended that agent.
      try {
        this._completeAgent(id, { reason })
      } catch (err) {
        ;(this._log || log).warn(`completing background subagent ${id} (${reason}) failed: ${err.message}`)
      }
    }
  }

  /** #5431 — idempotent stop for the background-task re-scan poll. */
  _stopBackgroundTaskPoll() {
    if (this._backgroundTaskPollTimer) {
      clearInterval(this._backgroundTaskPollTimer)
      this._backgroundTaskPollTimer = null
    }
    // #8515: the consecutive-failure budget belongs to one poll lifetime; every
    // stop path (not just a healthy tick) hands the next lifetime a full one.
    this._pollTickErrors = 0
  }

  // ---------------------------------------------------------------------
  // #7396 -- subagent tracking. claude-tui drives a PTY, so it has none of the
  // stream-JSON `task_started` / `task_notification` events CliSession and
  // SdkSession track subagents with (#7340/#7395). The same lifecycle is
  // rebuilt from two things the session already reads:
  //
  //   spawn      PreToolUse hook of the Agent/Task tool  (what the SDK path
  //              reads off the tool_use block)
  //   foreground PostToolUse hook with an `AgentOutput` of status "completed"
  //   background PostToolUse hook with status "async_launched", then the
  //              session transcript's `<task-notification>` for that
  //              tool-use-id -- the PTY-side counterpart of `task_notification`
  //
  // Everything goes through BaseSession's `_trackAgent` / `_completeAgent(s)`,
  // so the record shape, the idempotency and the activity-registry wiring are
  // the ones the other providers have; this block only decides WHEN to call
  // them.
  // ---------------------------------------------------------------------

  /** #7396 -- a tracked subagent that the turn end must not sweep. */
  _hasConfirmedBackgroundAgents() {
    for (const agent of this._activeAgents.values()) {
      if (agent?.backgroundConfirmed === true) return true
    }
    return false
  }

  /**
   * #7396 -- PreToolUse of a subagent tool. `extractToolInputSemantics` is the
   * parser the CLI/SDK/BYOK paths use (it knows both tool names, `Agent` and the
   * older `Task`, and applies the strict `run_in_background === true` reading),
   * so the description and the model's background REQUEST mean the same thing
   * here. The request is recorded but does not exempt the agent from the
   * turn-end sweep: only a confirmed launch does (see below).
   */
  _trackAgentFromPreToolUse(toolName, toolUseId, payload) {
    const semantics = extractToolInputSemantics(toolName, payload.tool_input)
    if (semantics?.kind !== 'task') return
    this._trackAgent({
      toolUseId,
      description: semantics.payload.description,
      background: semantics.payload.background,
    })
  }

  /**
   * #7396 -- PostToolUse of a subagent tool: the call returned.
   *
   * `tool_response` is the tool's `AgentOutput`, a union on `status`:
   * "completed" means the subagent ran to the end inside the call (so this IS
   * its completion, exactly as BYOK's tool_result is), "async_launched" means it
   * was handed to the background and keeps running. The response is the
   * authority, not the input's `run_in_background`: Claude Code also backgrounds
   * a call that never asked, and a call that asked can still run in the
   * foreground. `isAsync` is the same fact on the transcript's `toolUseResult`.
   *
   * A background launch is CONFIRMED -- exempted from the turn-end sweep -- only
   * when a terminal signal can actually arrive: the hook named a real
   * `tool_use_id` (a synthesized one can never match a notification) AND the
   * transcript is readable. Without either it stays tracked but unconfirmed, so
   * the turn-end sweep clears it. That is #7340's rule carried over: stuck-busy
   * is the worse failure, and an agent with no way out must not be exempted.
   */
  _settleAgentFromPostToolUse(toolName, toolUseId, payload) {
    if (extractToolInputSemantics(toolName, null)?.kind !== 'task') return
    const response = payload.tool_response
    const launchedInBackground = !!response && typeof response === 'object'
      && (response.status === 'async_launched' || response.isAsync === true)
    if (!launchedInBackground) {
      this._completeAgent(toolUseId)
      return
    }
    const hasRealId = typeof payload.tool_use_id === 'string' && payload.tool_use_id.length > 0
    const confirmable = hasRealId && this._canObserveAgentNotifications()
    const semantics = extractToolInputSemantics(toolName, payload.tool_input)
    this._trackAgent({
      toolUseId,
      description: typeof response.description === 'string' && response.description
        ? response.description
        : semantics?.payload?.description,
      background: true,
      authoritative: confirmable,
    })
    if (!confirmable) return
    if (!this._agentWatch.has(toolUseId)) {
      this._agentWatch.set(toolUseId, this._newAgentWatch(this._nowMonotonic(), this._transcriptTaskScanner))
    }
    // A notification can already be in the transcript (a very short-lived
    // subagent); read it now rather than after the next poll interval.
    this._reconcileAgentsFromTranscript()
    if (this._hasConfirmedBackgroundAgents()) this._armBackgroundTaskPoll()
  }

  /** #7396 -- can this session read the transcript a task-notification lands in? */
  _canObserveAgentNotifications() {
    try {
      return this._scanTranscript() !== null
    } catch {
      return false
    }
  }

  /** #7396 -- scan the transcript and end the tracked subagents it reports finished. */
  _reconcileAgentsFromTranscript() {
    if (this._activeAgents.size === 0) return
    try {
      if (this._scanTranscript() === null) return
    } catch {
      return
    }
    this._completeNotifiedAgents(this._transcriptTaskScanner?.notifiedToolUseIds)
  }

  /**
   * #7396 -- complete every tracked subagent whose tool-use id a
   * task-notification has named. `_completeAgent` is idempotent, which is what
   * makes the notification's several appearances in the transcript (enqueue,
   * the re-delivered attachment, the dequeue) and its re-notifications harmless.
   * Never spawns: a notification for an id nobody tracks is ignored.
   * @param {ReadonlySet<string>|undefined} notified
   */
  _completeNotifiedAgents(notified) {
    if (!notified || notified.size === 0) return
    for (const toolUseId of [...this._activeAgents.keys()]) {
      if (notified.has(toolUseId)) this._completeAgent(toolUseId)
    }
  }

  /**
   * #7396 -- turn-end settlement of the tracked subagents; the TUI counterpart of
   * `_clearMessageState`'s agent sweep (the Stop-hook path does not run through
   * it). Only the Stop hook is the provider reporting its own turn end, so only
   * that path (`turnEndedCleanly`) lets a confirmed background subagent survive;
   * every other end -- an error, a hard cap, a Ctrl-C -- drains them all, because
   * a recoverable failure (a badge cleared early) beats an unrecoverable one (a
   * badge nothing can clear). Whatever a notification already reported finished
   * is completed first, so a subagent that ended during the turn is never kept.
   */
  _settleAgentsAtTurnEnd(turnEndedCleanly) {
    if (this._activeAgents.size === 0) return
    if (turnEndedCleanly === true) this._reconcileAgentsFromTranscript()
    this._completeAgents({ exempt: this._survivingAgentIds(turnEndedCleanly) })
  }

  /**
   * #5323 (WP-5.1) — boot-time sweep of orphaned hook-sink dirs under
   * `/tmp/chroxy-claude-tui/s-*`. destroy() rmSyncs a session's own sink dir,
   * but a CRASH leaks it forever, so a long-lived host accumulates one dir per
   * crashed session. Mirrors the worktree reaper's dead-pid-lock logic: each
   * dir carries an `owner.pid` (written at start()); a dir is removed only when
   * its owner is DEAD (or the pidfile is missing/garbage). A live owner — this
   * just-booted daemon, or another chroxy on the host — keeps its dirs, so the
   * sweep is safe to run unconditionally at boot (our own pid is alive, so we
   * never delete a dir we are about to use).
   * @param {object} [logger] - logger with info/warn (defaults to module log)
   * @returns {{swept:number, kept:number}}
   */
  static sweepStaleSinkDirs(logger = log) {
    // #7337: the reaper itself lives in utils/stale-session-dirs.js — CliSession
    // now has a per-session dir of its own to sweep, and two hand-written copies
    // of a "delete directories under /tmp" loop is not a drift this repo accepts.
    return sweepStaleOwnedDirs(ClaudeTuiSession.SINK_BASE, {
      graceMs: ClaudeTuiSession.SINK_SWEEP_GRACE_MS,
      logger,
      label: 'claude-tui sink',
    })
  }

  /**
   * Base dir the per-session hook-sink dirs live under (#7372). Named once so
   * start() and the boot sweep cannot drift onto two different paths — the
   * defect shape `docs/false-safety-guards.md` calls a hardcoded copy beside a
   * growing set. Mirrors `CliSession.PERMISSION_MODE_SIDECAR_BASE`.
   */
  static get SINK_BASE() { return join(tmpdir(), 'chroxy-claude-tui') }

  // Upper bounds on how long we'll wait for status=idle before falling
  // through (and writing anyway, with a warn). Spawn warmup is generous
  // because cold claude can take a few seconds on a fresh keychain
  // unlock; per-turn is short because between-turn idle->busy->idle
  // transitions are sub-second once the session is up.
  static get SPAWN_WARMUP_MAX_MS() { return 15_000 }
  static get TURN_PROMPT_WAIT_MAX_MS() { return 5_000 }
  // #8979: how long to wait for the SessionStart hook to write the native-route
  // marker. The hook is a node process claude launches AFTER its session file
  // reports non-busy, so the warmup probe can return before it has run — a
  // live cold start lost the race at 307 ms. A cold node + claude start on a
  // fresh keychain can take a few seconds, so 5 s (the same budget as a
  // per-turn prompt wait, a third of the spawn warmup) covers it while a host
  // where the hook never runs is still stopped promptly.
  static get NATIVE_ROUTE_MARKER_WAIT_MS() { return 5_000 }
  static get NATIVE_ROUTE_MARKER_POLL_MS() { return 50 }
  // #6601: how long PTY output must be quiet before the composer counts as ready
  // when no session file resolves (current claude's INTERACTIVE TUI writes none,
  // so the file probe never resolves and the caller used to burn the full
  // warmup/turn ceiling then "write anyway"). The composer's render burst settles
  // well within this window; the idle TUI then stays silent for seconds. Validated
  // live: cold composer ready ~1.1s (vs the 15s warmup ceiling), between-turn
  // redraw sub-second (vs the 5s per-turn ceiling). Comfortably above the observed
  // intra-render gaps (~270ms) so it can't false-trigger mid-render; the
  // warmup/turn ceilings still backstop a genuinely-stuck TUI.
  //
  // Override with CHROXY_TUI_READY_QUIESCENCE_MS (positive integer ms) to widen
  // the window on a flaky/slow host — a genuine mid-warmup pause (MCP enumeration,
  // a slow skills-dir read, a loaded host) exceeding 400ms would fire quiescence
  // early and land the throttled prompt on a not-yet-ready composer. In the
  // no-session-file case quiescence is the only readiness signal, so if it fires
  // early the #5794 first-turn nudge (a bare `\r` re-send) is the backstop that
  // recovers the composer — an early fire is a brief wedge at worst (#6603).
  static get READY_QUIESCENCE_MS() {
    // Strict digits-only (after trim) so a partial-numeric value like "1200ms"
    // is rejected → 400, matching the documented "positive integer" contract
    // (parseInt alone would silently accept "1200ms" as 1200).
    const raw = (process.env.CHROXY_TUI_READY_QUIESCENCE_MS || '').trim()
    const override = /^\d+$/.test(raw) ? parseInt(raw, 10) : NaN
    return override > 0 ? override : 400
  }
  // #5317 (WP-2.3) — grace window between destroy()'s SIGTERM and the SIGKILL
  // escalation. Long enough for claude to flush its Stop hook + reap its own
  // tool children on a clean SIGTERM, short enough that a hung claude (or a
  // child holding the PTY open) can't orphan past it.
  static get DESTROY_GRACE_MS() { return 3_000 }
  // #8324 — how long the PTY must have been silent before the idle-only
  // auto-deploy treats the TUI as safe to restart (see getRestartBlockers).
  static get RESTART_QUIESCENCE_MS() { return 30_000 }
  // #8324 — a terminal-typed turn never sets `_isBusy`, and 30s of PTY silence
  // does not prove it finished. Any `writeTerminalInput` within this window also
  // blocks. Residual: a turn whose last keystroke is older than this AND that has
  // been silent for 30s reads as idle (the TUI animates a spinner while working).
  static get RESTART_INPUT_WINDOW_MS() { return 10 * 60_000 }
  // #5359 review — grace window before the boot sweep reaps a PIDFILE-LESS sink
  // dir, so a dir caught between another process's mkdir and its owner.pid write
  // (a cross-process race) isn't deleted mid-creation. Dirs with a (dead) pid
  // are reaped immediately; only the pidfile-less ambiguous case waits this out.
  static get SINK_SWEEP_GRACE_MS() { return 60_000 }
  // Wedge instrumentation (#4678 follow-up): hook-poll loop emits a
  // heartbeat log line every HOOK_HEARTBEAT_MS of silent waiting (no
  // stop-hook yet). Sized so healthy short turns (<5s end-to-end) emit
  // zero heartbeats but wedges produce a 5s-cadence trail of state.
  static get HOOK_HEARTBEAT_MS() { return 5_000 }
  // #8223: how often the hook-poll loop re-reads the transcript for an
  // authentication_failed entry while a turn has produced no output yet. The
  // scan reads only the bytes appended since the last one, so ~1s is cheap and
  // is what bounds how long an expired login takes to surface (vs the 90s
  // first-output watchdog).
  static get AUTH_TRANSCRIPT_SCAN_MS() { return 1_000 }
  // #7393: how often the hook-poll loop reads the transcript for new thinking
  // blocks while a turn is busy. Tighter than the auth cadence because this one
  // is what the user watches: a reasoning block shows up within about this long
  // of claude writing it. The read is incremental (only appended bytes).
  static get THINKING_SCAN_MS() { return 250 }
  // #7393: how long after a turn is ANSWERED its reasoning is still collected.
  // Claude Code batches its transcript writes, so the thinking block can reach the
  // disk well after the Stop hook (seen: seconds). The answer never waits for it;
  // the block is shown when it lands, inside this window.
  static get THINKING_LATE_MS() { return 5_000 }
  // #8400: how long a reported usage limit shortens a repeat of itself to one line. The
  // longest window claude names is the 5-hour session, so a retry inside six
  // hours of the message is the same episode; past that, the message is a
  // reminder, not spam. A successful turn ends the episode at once.
  static get USAGE_LIMIT_EPISODE_MS() { return 6 * 60 * 60 * 1000 }
  // #6178: per-call timeout for the hot-path hook-drain fs ops (readdir/readFile/
  // unlink). A healthy sink read is sub-ms; this generous 2s bound only trips on
  // a genuinely stuck mount (FUSE/NFS freeze), letting the poll loop re-check its
  // hard-timeout guard rather than awaiting a frozen fs forever.
  static get HOOK_FS_TIMEOUT_MS() { return 2_000 }

  get sessionId() {
    return this._sessionId
  }

  /**
   * #8239 — does claude hold a conversation for `_sessionId`? True once a turn
   * has completed in this process, or when the transcript is on disk (the only
   * signal a daemon restart leaves). The disk probe fails safe: it answers
   * `false` only when it could look and the file was absent, so an unreadable
   * `~/.claude` keeps today's `--resume`. A test seam: stub this method.
   * @param {string} cwdReal - realpath of the dir claude is launched in
   * @param {Record<string, string|undefined>} env - the env claude is spawned
   *   with, so the probe reads the same `CLAUDE_CONFIG_DIR` claude writes to
   * @param {{verifyDisk?: boolean}} [opts] - #8418: check the disk even when the
   *   latch is already set (a latch seeded from saved state is a claim, not a
   *   sighting)
   */
  _conversationPersisted(cwdReal, env, { verifyDisk = false } = {}) {
    if (this._conversationEverPersisted && !verifyDisk) return true
    if (!hasPersistedTranscript(cwdReal, this._sessionId, env)) return false
    this._conversationEverPersisted = true
    return true
  }

  // #5307 (WP-0.1) — SessionManager.serializeState reads `resumeSessionId` off
  // the session and persists it as `sdkSessionId`; restoreState passes it back
  // into the constructor so the conversation resumes. Without this getter the
  // read was `undefined` → persisted null → every restart started a brand-new
  // claude conversation while the dashboard replayed stale history (the silent
  // context-amnesia bug, audit TUI-AUDIT-001). Mirrors cli-session.js:386.
  get resumeSessionId() {
    return this._sessionId
  }

  // A fresh fallback or silent PTY can outlive the start() promise.
  get defersStartupReady() { return true }

  /**
   * #8418 — whether claude has ever saved a conversation for `resumeSessionId`.
   * SessionManager persists it beside the id, so a restart can tell a session
   * that never completed a turn (nothing to lose) from one whose transcript has
   * since been removed (the model is about to forget everything).
   */
  get conversationPersisted() {
    return this._conversationEverPersisted
  }

  /**
   * #8418 — saved state says claude held a conversation for this session, and
   * the transcript is no longer on disk (wiped or moved ~/.claude/projects, an
   * unmounted or different config root, a state file carried to another
   * machine). Spawning `--resume` would only be rejected, and spawning fresh in
   * silence would leave the user believing the model remembers. So spawn fresh
   * on the SAME id, exactly as the no-transcript path already does (#8239), and
   * queue a visible notice (the existing `resume_unknown` frame) for start() to
   * deliver once the fresh PTY is up.
   *
   * The same id on purpose: this check cannot tell a removed transcript from one
   * it merely failed to find (another root, a retargeted symlink, an unmounted
   * volume), and starting fresh on the same id can never abandon a conversation
   * — put the environment back and the next restart resumes it. A false alarm
   * costs one notice. Nothing is persisted differently until the fresh
   * conversation completes a turn, so `conversationPersisted` stays true (and a
   * failed start is retried from the same saved state, announcing again) until
   * the notice has actually been emitted.
   */
  _queueWipedConversationNotice() {
    this._wipedConversationNotice = {
      code: 'resume_unknown',
      message: 'Previous Claude conversation could not be resumed (its transcript is no longer on this machine — ' +
        'it may have been removed from ~/.claude/projects/). Started a fresh conversation; the model will not ' +
        'see the earlier transcript.',
      attemptedResumeId: this._sessionId,
    }
    ;(this._log || log).warn(
      `restored conversation ${this._sessionId} was persisted but its transcript is not on disk — ` +
      'starting fresh on the same id and telling the user (#8418)',
    )
  }

  /**
   * #8418 — deliver the queued notice, once. The latch drops first: this
   * conversation now holds nothing claude has saved, so a respawn before its
   * first turn starts fresh (not `--resume`), and the next save says
   * `conversationPersisted:false`, so a restart before any new turn is an
   * ordinary silent fresh start. The notice is recorded in history by
   * SessionManager, which is what a later replay shows.
   */
  _deliverWipedConversationNotice() {
    const notice = this._wipedConversationNotice
    if (!notice) return
    this._wipedConversationNotice = null
    this._conversationEverPersisted = false
    this.emit('error', notice)
  }

  async start() {
    // Pre-flight: ensure cwd is trusted so the dialog doesn't block PTY spawns.
    try {
      ensureCwdTrusted(this.cwd, this._claudeEnv())
    } catch (err) {
      log.warn(`trust pre-write failed (continuing): ${err.message}`)
    }

    // Create per-session sink dir for hook payloads + settings.json.
    //
    // #7372 — FAIL CLOSED on a base another local user could have prepared.
    // `mkdirSync(base, { recursive: true })` returns silently when `base`
    // already exists, INCLUDING when it is a symlink to a directory, and then
    // creates children through it at the umask default (0755 dir / 0644 file).
    // On Linux `os.tmpdir()` is the shared `/tmp`, so another local user can
    // pre-create `/tmp/chroxy-claude-tui` (or point it elsewhere), read the
    // world-readable base to learn the session uuid, and substitute the session
    // dir. That dir holds `settings.json`, the hook payloads AND the
    // permission-mode sidecar, so the substitution decides whether tool calls
    // are prompted at all. macOS is unaffected (per-user `$TMPDIR` at 0700) —
    // which is exactly why this is an explicit check and not a platform
    // assumption. `ensureOwnedBaseDir` is the one implementation of the rule
    // (#7337); this is its second caller, not a second copy.
    //
    // Unlike CliSession, which degrades to env-var-only when its base is
    // unusable, this REFUSES: the sink is load-bearing for the permission floor
    // on this provider, and a session that ran on without hook
    // permissions would be the false-safety shape docs/false-safety-guards.md
    // catalogues — success and not-checking reported identically. Surfaced on
    // the same `error`-then-throw path as the PTY/auth failures below, so
    // SessionManager tears the session down instead of leaving a zombie.
    const sinkBase = ClaudeTuiSession.SINK_BASE
    let base
    try {
      base = ensureOwnedBaseDir(sinkBase)
      // #7875 — bind an fd to the validated base and record its identity so
      // the poll loop's read path (drainHookFiles / _recoverSinkDir) can
      // re-prove it's still talking to the SAME directory on every pass, not
      // merely one that currently resolves to the same path. See
      // _validateSinkBase() for why a path-only re-check isn't enough.
      this._captureSinkBaseIdentity(base)
    } catch (err) {
      const message = `claude-tui hook sink base ${sinkBase} is not usable: ${err.message}. `
        + `Chroxy will not start a session without hook permissions — remove or fix ownership of ${sinkBase} and try again.`
      log.error(message)
      this.emit('error', { code: SINK_BASE_UNTRUSTED_CODE, message })
      const wrapped = new Error(message)
      wrapped.code = SINK_BASE_UNTRUSTED_CODE
      throw wrapped
    }
    this._sinkDir = join(base, `s-${randomUUID()}`)
    // 0700 explicitly: the base is shared between sessions, so a umask-default
    // 0755 session dir would leave the hook payloads and the permission-mode
    // sidecar world-readable even under a correctly-owned base.
    mkdirSync(this._sinkDir, { recursive: true, mode: 0o700 })
    // #5323 (WP-5.1) — stamp the owning pid so the boot-time sweep
    // (sweepStaleSinkDirs) can tell a live daemon's sink dir from one orphaned
    // by a prior crash. Best-effort: a missing pidfile just makes the dir
    // sweep-eligible, which is the safe default for an orphan.
    try { writeFileSync(join(this._sinkDir, OWNER_PID_FILE), String(process.pid)) } catch { /* best effort */ }

    // Generate the upstream session uuid here so the JSONL path is
    // predictable + so claude resumes the same conversation across turns.
    // #5307 (WP-0.1) — only mint a fresh uuid when this isn't a restore. When
    // the constructor seeded `_sessionId` from a persisted resume id, keep it
    // so the spawn below can `--resume <id>` the same conversation.
    if (!this._sessionId) this._sessionId = randomUUID()
    // #4792: now that the session id exists, bind the per-instance logger
    // so subsequent log lines carry sessionId and route correctly through
    // the WsServer log fan-out (#4787). Anything that logs before this
    // point uses the module-level `log` (unscoped) and only reaches
    // unbound dashboard clients — that is the desired behaviour for
    // pre-start setup failures.
    this._log = loggerForSession('claude-tui-session', this._sessionId)

    // #4044: skipPermissions wins over port — when the user opts in to
    // unmediated TUI behaviour, the hook installation + sidecar write must
    // both be elided. Otherwise we'd run two competing permission systems
    // (chroxy's hook + claude's own --dangerously-skip-permissions flag).
    const permissionsEnabled = !!(this._port && this._hookSecret) && !this.skipPermissions
    this._settingsPath = this._writeHookSettings({ permissionsEnabled })

    // #4013: write the initial permission mode to a sidecar file so the
    // hook script can pick up mid-session changes (env vars on the
    // running PTY can't be mutated from outside). The file is the source
    // of truth once start() returns; the CHROXY_PERMISSION_MODE env var
    // only matters as a fallback when the file is unreadable. If the
    // initial write itself fails (disk full, permissions, etc.) we drop
    // the sidecar and continue with env-var-only mode — losing the
    // ability to hot-swap is acceptable; failing session start is not.
    if (permissionsEnabled) {
      const sidecarPath = join(this._sinkDir, 'permission-mode')
      try {
        // Atomic from the first write too (#5334): a respawn / hot-restart can
        // rewrite this sidecar while a hook from a still-draining turn reads it.
        this._writePermissionModeSidecarAtomic(sidecarPath, this.permissionMode || 'approve')
        this._permissionModeFile = sidecarPath
      } catch (err) {
        log.warn(`initial permission-mode sidecar write failed (${err.message}) — falling back to env-var-only mode; mid-session permission switch will not take effect`)
        this._permissionModeFile = null
      }
    }

    // Spawn node-pty + wait for TUI warmup. Extracted so tests can stub
    // the prototype method instead of mocking node-pty at the module level.
    await this._spawnPtyTracked(permissionsEnabled)

    // #5316 (WP-2.2) — never resolve start() (and never emit `ready` / set
    // `_processReady`) when the PTY failed to come up. Before this, start()
    // emitted an `error` and *returned*, so SessionManager's
    // `session.start().catch(...)` guard never fired and the dead session sat in
    // the list as an input-rejecting zombie. Worse, the two `_spawnPty`
    // early-return failure paths (node-pty import fail, spawn throw) emit `error`
    // and return WITHOUT setting `_ptyExited` and WITHOUT a live `_term`, so the
    // old `if (this._ptyExited)` guard missed them entirely and fell straight
    // through to `emit('ready')` — marking a session with no process alive
    // (the audit's "never mark a dead PTY ready"). Cover every no-live-PTY shape
    // by rejecting, so SessionManager surfaces the failure (fresh → cleanup;
    // restore → preserve history, mark retryable).
    if (this._destroying) {
      // destroy() raced the spawn; `_spawnPty`'s post-spawn guard already killed
      // the fresh PTY and nulled `_term`. This is a benign abort, not a start
      // failure to surface — resolve quietly without emitting `ready`.
      return
    }
    // #5321 (WP-4.1) — surface a logged-out / expired subscription login as a
    // clear AUTH_REQUIRED error (with `claude login` guidance) BEFORE the generic
    // exit/timeout paths, so the operator gets actionable guidance instead of a
    // bare "PTY exited" or a 90s silent hang. Covers both shapes: claude printed
    // its login banner and sat there (_authFailureDetected, latched in
    // _spawnPty's warmup scan) AND claude printed it then exited (re-scan the
    // tail here, since the warmup loop returns on _ptyExited before scanning).
    // #8223: warmup is FOOTER-ONLY (`_scanOutputForLoginFooter`) — a banner this
    // early is resumed history, not a live failure.
    if (this._authFailureDetected || this._scanWarmupOutputForAuthFailure()) {
      this.emit('error', { code: AUTH_REQUIRED_CODE, message: AUTH_REQUIRED_MESSAGE })
      const err = new Error(AUTH_REQUIRED_MESSAGE)
      err.code = AUTH_REQUIRED_CODE
      throw err
    }
    if (this._ptyExited) {
      // #6576 (Option A) — the dying warmup already went through _onPtyGone →
      // _scheduleRespawn. If claude's own tail CONFIRMED the resume id is unknown,
      // that path armed a retry-FRESH (`_freshRetryPending`) + scheduled a respawn
      // on a brand-new conversation. Do NOT reject start() in that case: a restore
      // start() rejection makes SessionManager (`_handleAsyncStartFailure`) tear
      // down the provider, which cancels the scheduled respawn — the exact
      // restore-on-restart wedge #6576 is about (the background retry never runs).
      // Return quietly instead; the scheduled respawn spawns the fresh conversation
      // and emits `ready` when it warms up, so the session recovers in place with no
      // `session_restore_failed` and no teardown. A genuinely unrecoverable death
      // (no retry armed) still rejects below.
      if (this._freshRetryPending) {
        return
      }
      const message = `claude PTY exited during warmup (code=${this._ptyExitInfo?.exitCode ?? 'unknown'})`
      this.emit('error', { message })
      throw new Error(message)
    }
    if (!this._term) {
      // `_spawnPty` hit an early-return failure path (node-pty unavailable /
      // spawn throw). It already emitted a descriptive `error`; reject so the
      // failure isn't swallowed.
      // #8151 (C4) — when the early return latched a SPECIFIC failure
      // (currently: node-pty unavailable), reject with THAT error — preserving
      // its `.code` and full actionable message — instead of the generic
      // fallback below, so session_create_failed.errorMessage carries the
      // real, actionable reason a client actually renders.
      if (this._spawnFailure) throw this._spawnFailure
      throw new Error('claude PTY failed to spawn (no live process after _spawnPty)')
    }

    // #8418 — told here, once the fresh conversation has actually started, not
    // from `_spawnPty` where it is decided: a start that fails in between leaves
    // the saved claim untouched and the retry announces it. Past SessionManager's
    // seeding of the restored history, so the notice is recorded after the
    // history it explains and a client that connects later, or replays, sees it.
    this._deliverWipedConversationNotice()
    if (this._withholdReadyForSilentChild()) return
    this._processReady = true
    this.emit('ready', { sessionId: this._sessionId, model: this.model, tools: [] })
    this._emitConfiguredMcpServers()
  }

  /**
   * #7881: `_spawnPty` with `_spawnInFlight` held for its whole run (including the
   * native-route marker wait). A byte landing inside that window only clears the
   * silent-child latch; the caller's own post-spawn path then declares `ready`
   * exactly once, after the marker verdict and the wiped-conversation notice.
   */
  async _spawnPtyTracked(permissionsEnabled) {
    this._modelFollowBaseline = null
    this._followedModel = null
    this._spawnInFlight = true
    try {
      await this._spawnPty(permissionsEnabled)
    } finally {
      this._spawnInFlight = false
    }
  }

  /**
   * #7881: the text of the STARTUP_NO_OUTPUT diagnostic — what was observed, where,
   * and the likeliest cause, so the operator can act without reading daemon logs.
   */
  _startupNoOutputMessage() {
    const waitedSec = Math.round(ClaudeTuiSession.SPAWN_WARMUP_MAX_MS / 1000)
    return `claude produced no output during startup (waited ${waitedSec}s) in ${this.cwd}. ` +
      'The directory may be inaccessible to the Chroxy daemon (for example a macOS ' +
      'privacy-protected folder such as Documents, Desktop or Downloads); try a ' +
      'different working directory or grant the daemon access. This session is not ' +
      'ready and becomes ready if claude starts producing output.'
  }

  /**
   * #7881: if warmup latched a silent child, surface the coded diagnostic and
   * report true so the caller skips `ready`; readiness is declared later by
   * `_declareReadyAfterSilentStart` when output arrives. Shared by start() and
   * the respawn path so both refuse to claim success the same way.
   */
  _withholdReadyForSilentChild() {
    if (!this._startupNoOutput) return false
    ;(this._log || log).warn(`claude TUI produced no output during warmup — withholding ready (${STARTUP_NO_OUTPUT_CODE})`)
    this.emit('error', { code: STARTUP_NO_OUTPUT_CODE, message: this._startupNoOutputMessage() })
    return true
  }

  /**
   * #7881: the first PTY byte after a withheld `ready` — a genuinely slow start —
   * declares readiness, emitting what start() / the respawn path would have.
   */
  _declareReadyAfterSilentStart() {
    this._startupNoOutput = false
    if (this._destroying || this._ptyExited || !this._term) return
    ;(this._log || log).info('claude TUI produced output after a silent warmup — declaring ready')
    this._respawnCount = 0
    this._processReady = true
    this.emit('ready', { sessionId: this._sessionId, model: this.model, tools: [] })
    this._emitConfiguredMcpServers()
  }

  /**
   * #6820 — emit the CONFIGURED MCP server list for MCP visibility parity.
   *
   * The interactive claude TUI communicates over a PTY + hook payloads and
   * exposes NO runtime MCP status (unlike the SDK/CLI stream-json `system/init`
   * event, which carries live `mcp_servers` with real connection status). The
   * honest signal we CAN give is what the config DECLARES: the merged
   * user/global + project + `.mcp.json` server list for this session's cwd,
   * emitted with status `configured` (never `connected`) so the client renders
   * a neutral, not-live indicator. Emits even an empty list so a stale list
   * clears on respawn — mirroring sdk/cli-session's "including empty list to
   * clear stale state" behaviour. Best-effort: a discovery failure logs a warn,
   * still emits the EMPTY list (so clients don't keep rendering stale servers),
   * and never blocks the ready path.
   */
  _emitConfiguredMcpServers() {
    try {
      const { servers, warnings } = discoverConfiguredMcpServers(this.cwd, {
        // What the RUNNING process was launched with (the decision its spawn took), so this
        // listing matches what it loaded and never scans the folder again.
        includeProjectFile: this._launchedWithProject === true,
      })
      for (const warning of warnings) {
        ;(this._log || log).warn(`MCP config: ${warning}`)
      }
      const payload = servers.map((s) => ({ name: s.name, status: 'configured' }))
      if (payload.length > 0) {
        ;(this._log || log).info(
          `MCP servers (configured, not live): ${payload.map((s) => s.name).join(', ')}`,
        )
      }
      this.emit('mcp_servers', { servers: payload })
    } catch (err) {
      ;(this._log || log).warn(
        `MCP configured-server discovery failed: ${err?.message || String(err)}`,
      )
      // Documented contract: even on failure, emit the empty list so a client
      // holding a previous session's servers clears instead of rendering stale
      // state forever. Guarded — a throwing listener must not escape the ready
      // path this method is called from.
      try {
        this.emit('mcp_servers', { servers: [] })
      } catch {
        // Swallow: nothing more to do if even the emit fails.
      }
    }
  }

  /**
   * #5311 (WP-1.1) — single idempotent teardown for "the PTY is gone", reached
   * from onExit (process exit) AND from the 'close'/'error' socket events that
   * fire on a node-pty fault with no process-exit callback. Resets turn state so
   * the next sendMessage() sees a clean idle (it still rejects with "no longer
   * alive", but isn't locked by a stale _isBusy from the interrupted turn,
   * #3924) and emits ONE session-scoped error. Guards on `_ptyExited` so the
   * several wired events collapse to a single teardown + error emit.
   *
   * @param {object|null} info — node-pty exit info ({exitCode, signal}) when known
   * @param {string} source — diagnostic label for the log line
   */
  _onPtyGone(info, source) {
    // Always capture the most specific exit info, even on a repeat event.
    if (info) this._ptyExitInfo = info
    if (this._ptyExited) return
    this._ptyExited = true
    this._processReady = false
    this._stopObservedModelPoll()
    // #5317 (WP-2.3) — the process is confirmed gone (onExit/close/error fired),
    // so cancel any pending SIGKILL escalation destroy() armed. Doing this here
    // (rather than via a timer-only check) is what closes the pid-reuse window:
    // the escalation only fires when onExit NEVER arrives, i.e. the process is
    // genuinely still alive, so the captured pid can't have been recycled.
    if (this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null }
    // #5835: drop any pending live-mirror flush so a dead PTY's leftover frame
    // never broadcasts and the timer doesn't leak.
    this._clearTerminalMirror()
    // Reset turn state so the next sendMessage() sees a clean idle.
    const hadActiveTurn = this._activeTurn !== null
    // #4022: clean up the in-flight turn's attachment dir BEFORE nulling
    // _activeTurn, otherwise sendMessage's poll loop reaches _finishTurnError
    // with activeTurn=null and the helper no-ops → dir leaks until destroy().
    // The cleanup is idempotent (rmSync force:true) so a later call is fine.
    this._cleanupTurnAttachments(this._activeTurn)
    this._endThinkingForTurn() // #7393
    this._activeTurn = null
    // #7382: the PTY is gone, so every PreToolUse hook it had blocked on died
    // with it — the prompt can never be answered. Reached on 'exit', 'error'
    // and 'close'; this path nulls the busy triple by hand and never touches
    // _clearTurnEndState or _clearMessageState, so it needs its own call.
    this._expirePendingPermissions('Permission request expired (the session process exited before it could be answered)')
    this._isBusy = false
    this._currentMessageId = null
    // #7396: subagents are tasks inside the claude process, so they died with it
    // and the task-notification that would clear them can never be written.
    // (Contrast the background SHELLS below, which run in their own process
    // groups and can outlive it.) Like `_expirePendingPermissions` above, this
    // path never reaches `_clearTurnEndState` or `_clearMessageState`.
    this._completeAgents()
    // #4307: the PTY is gone, so the ephemeral intra-turn run_in_background
    // tool_use→command map can never be resolved by a result on this PTY — drop
    // it (matches _clearTurnEndState / base _clearMessageState). On respawn the
    // next turn starts clean; on destroy _clearMessageState would clear it anyway.
    this._pendingBackgroundCommands.clear()
    // #8558: a Stop requested for the turn that just died is spent with it. This
    // path nulls the busy triple by hand and never reaches `_clearTurnEndState`.
    this._resetStopRequestState()
    // #8379: the cross-turn BackgroundShellTracker is deliberately NOT cleared
    // here (contrast CliSession._killAndRespawn, #7611, which calls
    // _clearPendingBackgroundShells()). That clear is right only where chroxy
    // itself signals the shells' whole process tree. Here it does not, and for an
    // UNEXPECTED death (crash, OOM, SIGKILL) the shells do not die with the PTY:
    // claude starts every Bash-tool shell in its OWN process group (observed:
    // each `zsh -c` child of a live claude has pgid == its own pid, != claude's),
    // so a PTY teardown — the SIGHUP the kernel sends the foreground group, a
    // master close, or SIGTERM/SIGKILL of claude — never reaches them; and
    // destroy()'s SIGKILL escalation targets only claude's group (-pid). Probed
    // with node-pty on macOS: a shell in the PTY child's own group died on
    // SIGKILL, SIGTERM and master close, but one in its own group (spawn
    // `detached`) or run under `nohup` survived all three.
    //
    // NOT verified: what a REAL claude does with its own tasks on a clean exit
    // (`/exit`, code 0) or a graceful SIGTERM. It may reap them itself, in which
    // case this keeps a pin for shells that are gone. A follow-up tracks the
    // real-claude check; if it shows a graceful exit reaps tasks, the clear
    // belongs here for `exitCode === 0` / SIGTERM, and only there.
    //
    // What the keep costs if the shells ARE gone: `isRunning` stays true and the
    // idle timeout stays suppressed. The output-mtime sweep does NOT release
    // them — it only marks an entry `quiesced`, which drops it from the banner;
    // the entry stays in the map. After the respawn the new claude has no handle
    // for the old shellId, so no BashOutput poll will ever clear it either. The
    // only release is the BACKGROUND_SHELL_HARD_QUIESCE_MS reap (4 h of output
    // silence; from startedAt when there is no output path), and with
    // CHROXY_BACKGROUND_SHELL_HARD_QUIESCE_MS=0 the pin is unbounded. For a
    // surviving shell the keep is the right side to fail on: clearing it would
    // let the idle timeout kill a session with a live dev server (#4307).
    // #5777 (#5788): cancel a pending first-turn submit nudge directly here.
    // _onPtyGone is the one teardown path that does NOT route through
    // _clearFirstOutputWatchdog, so without this an armed nudge would only be
    // saved by the tick's !_isBusy guard — fragile. Clear before the
    // _destroying early-return so it runs on both the destroy and respawn paths.
    this._clearFirstTurnSubmitNudge()
    // #5798: _onPtyGone does NOT route through _clearFirstOutputWatchdog, so
    // close the reinject stop-and-wait window explicitly here (before the
    // _destroying early-return, so it runs on both the destroy and respawn
    // paths) — a dead/respawning PTY can't legitimately emit the reinjected
    // turn, and a stale marker must not leak into a later turn. Observability-only.
    this._reinjectStopWaitWatch = null
    if (this._destroying) return
    // #5311 review — the socket 'close'/'error' paths have no exit info, so
    // render a clear "unknown" instead of a bare "code=undefined". The
    // "Claude PTY exited" prefix is preserved (clients/log scrapers key on it).
    const code = this._ptyExitInfo?.exitCode
    const codeStr = (code === undefined || code === null) ? 'unknown' : code
    log.warn(`claude PTY gone (${source}) (code=${codeStr} signal=${this._ptyExitInfo?.signal ?? 'unknown'})`)
    // Suppress the generic error when a turn was in flight — sendMessage's poll
    // loop emits a more specific "PTY exited mid-turn" error instead, so the
    // dashboard sees one root cause not two.
    if (!hadActiveTurn) {
      // #5321 (WP-4.1) — if the PTY died with a logged-out / expired-login
      // banner in its tail, surface AUTH_REQUIRED (actionable) rather than a
      // bare exit code. The respawn below will keep failing the same way until
      // the operator re-logs in, so the categorized error is what matters.
      // #8223: FOOTER-ONLY. No turn was in flight (`!hadActiveTurn`), so this is a
      // death during warmup or at idle, and there a message banner in the tail is
      // re-rendered history (a `--resume` replays it) or an earlier turn's failure
      // that was already surfaced when it happened. The live signal is the footer.
      if (this._scanWarmupOutputForAuthFailure()) {
        this.emit('error', { code: AUTH_REQUIRED_CODE, message: AUTH_REQUIRED_MESSAGE })
      } else {
        this._logPtyDiagnostic(`Claude PTY exited (code=${codeStr}${this._ptyExitInfo?.signal ? ` signal=${this._ptyExitInfo.signal}` : ''})`)
        // #8441: since #8387 the tail is in the log, not the message, so a limit
        // that ended claude would be invisible here. Only when a turn ran on this
        // PTY: before one, the tail is re-rendered history (see
        // `_turnStartedOnThisPty`). The generic sentence stays for everything else.
        // #8454: and only what claude printed after the last turn ended, never a
        // completed turn's reply or a failure that turn already reported.
        const limit = classifyUsageLimit(this._outputForIdleExit())
        this.emit('error', limit ? this._usageLimitPayload(limit) : { message: PTY_EXITED_MESSAGE })
      }
    }
    // #5315 (WP-2.1) — an UNEXPECTED PTY death (we already returned above when
    // `_destroying`, so this is never a deliberate teardown). Try to bring the
    // session back instead of leaving a zombie. The error(s) above still fire
    // so the dashboard sees the death; the respawn is the recovery layer on top.
    this._scheduleRespawn()
  }

  /**
   * #5315 (WP-2.1) — schedule a bounded PTY respawn with exponential backoff,
   * mirroring CliSession._scheduleRespawn (cli-session.js:556). Backoff is
   * [1s,2s,4s,8s,15s] and caps at 5 attempts (a session whose dying PTY tail
   * confirms the resume id is unknown gets ONE extra drop-and-retry-FRESH
   * attempt at the cap, #5348/#5417); on exhaustion it
   * emits a categorized `error` AND a `respawn_exhausted` event so
   * SessionManager drops the session from its list (no input-rejecting zombie
   * tab — the audit AC).
   * Guarded on `_destroying` / `_respawning` / `_respawnScheduled` so the
   * several wired PTY-fault events (onExit/close/error) can't stack timers.
   */
  _scheduleRespawn() {
    if (this._destroying) return
    if (this._respawning) return
    if (this._respawnScheduled) return

    // #5349: rolling-window cap, checked BEFORE _respawnCount so a session that
    // keeps surviving warmup (resetting _respawnCount) still gives up once it
    // flaps past the window cap.
    if (!this._respawnRateLimiter.record()) {
      const { maxPerWindow, windowMs } = this._respawnRateLimiter
      ;(this._log || log).error(`PTY respawn rate cap reached (>${maxPerWindow} respawns in ${Math.round(windowMs / 60000)}min), giving up — session is flapping`)
      this._logPtyDiagnostic(`Claude PTY is flapping — exceeded ${maxPerWindow} respawns in ${Math.round(windowMs / 60000)} minutes`)
      this.emit('error', { code: 'pty_respawn_exhausted', message: PTY_RESPAWN_EXHAUSTED_MESSAGE })
      this.emit('respawn_exhausted', { reason: 'pty_respawn_rate_capped' })
      return
    }

    this._respawnCount++
    // #6576 — fire the retry-FRESH as soon as the dying tail CONFIRMS the resume id
    // is unknown (the `_scanOutputForUnknownResume()` disjunct), not only at the
    // 5-respawn cap. Retrying a `--resume` claude has ALREADY rejected is pointless,
    // and the cap-gated ~30s of backoff exceeds a client's readiness timeout — a
    // ghost resume otherwise broadcast `session_restore_failed` and wedged every
    // real client into a reconnect loop (daemon restarts also reset `_respawnCount`,
    // so the cap was never reached). The one-shot `_didFallbackFromUnknownResume`
    // latch (the `|| this._didFallbackFromUnknownResume` disjunct) keeps a fresh
    // attempt that ALSO dies routing to exhaustion instead of looping; the
    // `_respawnCount > 5` disjunct still governs UNCONFIRMED crash loops (#5417) so a
    // real conversation is never abandoned without claude's own rejection.
    if (this._scanOutputForUnknownResume() || this._didFallbackFromUnknownResume || this._respawnCount > 5) {
      // #5348 — drop-and-retry-FRESH fallback. A FRESH session (spawned with
      // `--session-id`) that died before claude persisted its conversation
      // makes every `--resume` respawn doomed: claude can't find the
      // conversation and exits during warmup. Reaching this cap means 5
      // consecutive respawns never survived warmup — spend ONE extra attempt
      // on a brand-new conversation id before giving up.
      //
      // #5417 — eligibility is the PTY-tail CLASSIFICATION, not the seeding
      // origin. The cap alone proves 5 respawns died during warmup, NOT that
      // the conversation is missing: a crash loop with an unrelated cause
      // (OOM, broken install, claude crashing while loading a large-but-
      // present conversation file) used to trigger the #5348 blunt fallback
      // on originally-fresh sessions and abandon real context a fresh spawn
      // may not even fix. Requiring claude's own resume rejection in the
      // dying output ("No conversation found with session ID …" — the same
      // pinned patterns CliSession's #4929 stderr classifier uses; the PTY
      // merges stdout+stderr so it lands in _outputTail, which _spawnPty
      // resets per attempt so the match describes the LAST death) confines
      // the fallback to the failure it was designed for AND safely extends
      // it to RESTORED sessions (CliSession parity): when claude confirms
      // the persisted conversation is gone (wiped ~/.claude/projects/, state
      // file from another machine), a loud fresh retry beats burning to a
      // destroyed session. No match → exhaustion is the honest outcome for
      // both seeding origins (the TUI-AUDIT-001 amnesia class stays closed:
      // an UNCONFIRMED cause never abandons a conversation id).
      if (this._scanOutputForUnknownResume() && !this._didFallbackFromUnknownResume) {
        this._didFallbackFromUnknownResume = true
        this._freshRetryPending = true
        const abandonedId = this._sessionId
        // Kept for the terminal resume_unknown_exhausted emit below — by the
        // time the fallback attempt fails, _sessionId is already the new uuid.
        this._abandonedResumeId = abandonedId
        this._sessionId = randomUUID()
        this._conversationEverPersisted = false // the latch describes one id (#8418)
        this._resumedFromPersisted = false
        // Rebind the session-scoped logger to the new conversation uuid so
        // subsequent lines route under the id the dashboard will see on the
        // re-emitted `ready` (mirrors cli-session.js rebinding on system.init).
        this._log = loggerForSession('claude-tui-session', this._sessionId)
        ;(this._log || log).warn(
          `all --resume respawns died during warmup and the PTY tail confirms claude does not know the ` +
          `conversation id (attemptedResumeId=${abandonedId}) — retrying once with a fresh --session-id`,
        )
        // Loud one-shot signal (same code as cli-session.js) so the dashboard
        // can render "starting fresh" instead of a generic crash toast.
        this.emit('error', {
          code: 'resume_unknown',
          message: this._seededFromPersisted
            ? 'Previous Claude conversation could not be resumed (claude reports the persisted conversation id ' +
              'as unknown on this machine — it may have been wiped from ~/.claude/projects/). Retrying once with ' +
              'a fresh conversation; the model will not see the earlier transcript.'
            : 'Previous Claude conversation could not be resumed (claude reports the conversation id as unknown — ' +
              'it may never have been persisted before the PTY died, or it was removed from this machine). ' +
              'Retrying once with a fresh conversation; the model will not see any earlier transcript.',
          attemptedResumeId: abandonedId,
        })
        // Fall through to the scheduling below — this IS the extra attempt.
      } else {
        // #6576 — with the early retry-FRESH firing, this else can be reached via
        // the `_didFallbackFromUnknownResume` latch (fresh fallback also died) BEFORE
        // the 5-respawn cap, so log the real reason instead of a misleading
        // "Max PTY respawn attempts reached" when the count never hit the cap.
        ;(this._log || log).error(this._didFallbackFromUnknownResume
          ? `Fresh-conversation retry also died during warmup after the resume id was rejected — giving up (${this._respawnCount - 1} attempt(s))`
          : `Max PTY respawn attempts reached (${this._respawnCount - 1}), giving up`)
        // When the retry-FRESH fallback itself failed, escalate with the same
        // terminal code CliSession uses (resume_unknown_exhausted, #5004) —
        // event-normalizer forwards it + attemptedResumeId, and the dashboard/
        // app already render the distinct "auto-recovery exhausted" affordance.
        // Otherwise keep the provider's own distinct code so the dashboard can
        // render a terminal "give up" state rather than a recoverable crash
        // toast.
        const failedFallback = this._didFallbackFromUnknownResume
        const code = failedFallback ? 'resume_unknown_exhausted' : 'pty_respawn_exhausted'
        this._logPtyDiagnostic(failedFallback
          ? 'Auto-recovery exhausted: every --resume respawn died during warmup and a fresh-conversation retry also failed'
          : `Claude PTY failed to stay alive after ${this._respawnCount - 1} respawn attempts`)
        const message = failedFallback
          ? 'Auto-recovery exhausted: every --resume respawn died during warmup and a fresh-conversation retry also failed. Start a new session manually to continue.'
          : PTY_RESPAWN_EXHAUSTED_MESSAGE
        const errEnvelope = { code, message }
        if (failedFallback && this._abandonedResumeId) errEnvelope.attemptedResumeId = this._abandonedResumeId
        this.emit('error', errEnvelope)
        // SessionManager listens for this and calls destroySession() so the
        // session leaves the list cleanly (see _wireSessionEvents).
        this.emit('respawn_exhausted', { reason: code, attempts: this._respawnCount - 1 })
        return
      }
    }

    const delays = [1000, 2000, 4000, 8000, 15000]
    const delay = delays[Math.min(this._respawnCount - 1, delays.length - 1)]
    // The #5348 fallback attempt is the one-past-the-cap extra — label it
    // honestly instead of logging a nonsensical "attempt 6/5".
    ;(this._log || log).info(this._freshRetryPending
      ? `Respawning claude PTY in ${delay}ms (fresh-conversation retry after ${this._respawnCount - 1} failed resume attempts)`
      : `Respawning claude PTY in ${delay}ms (attempt ${this._respawnCount}/5)`)

    this._respawnScheduled = true
    this._respawnTimer = setTimeout(() => {
      this._respawnTimer = null
      this._respawnScheduled = false
      if (this._destroying) return
      this._respawnPty()
    }, delay)
  }

  /**
   * #5315 (WP-2.1) — re-spawn the persistent PTY in place after an unexpected
   * death. Reuses the existing sink dir / hook secret by re-invoking
   * `_spawnPty()` with the same `permissionsEnabled` decision start() made.
   * Explicit native connections rewrite settings.json here only to mint the
   * fresh per-spawn route-marker nonce; legacy sessions reuse the file unchanged.
   *
   * Two subtleties that are load-bearing:
   *   1. Guard reset — `_onPtyGone` latched `_ptyExited=true` (plus
   *      `_ptyExitInfo` / `_processReady=false`). Without resetting these,
   *      `_onPtyGone`'s `if (this._ptyExited) return` guard stays latched and
   *      the NEXT death would no-op instead of tearing down / respawning again
   *      (the #5315 #1 footgun). Reset them before re-spawning.
   *   2. Conversation continuity — the upstream claude conversation already
   *      exists from the prior PTY run and `_sessionId` is preserved, so the
   *      respawn MUST use `--resume <id>`, NOT `--session-id` (claude rejects a
   *      reused session-id as "already in use"). Set `_resumedFromPersisted`
   *      so `_spawnPty`'s idArgs picks `--resume`; do NOT mint a new id.
   */
  async _respawnPty() {
    if (this._destroying) return
    this._respawning = true
    this.emit('provider_restarting')
    // #8043: drop the dead PTY's handle before anything below awaits. Every
    // caller reaches here only after the old PTY was declared gone — the
    // backoff timer, the post-spawn and non-refusal-catch reschedules, and
    // #8038's sendMessage revival of a refused session — and `_onPtyGone`
    // deliberately leaves `_term` pointing at the dead handle (destroy()'s
    // #5351 note). Resetting `_ptyExited` below while keeping that handle made
    // the two disagree: `_spawnPty`'s early returns (node-pty import failure,
    // the argv guard, a sync spawn throw) assign no new `_term`, so the
    // `!this._term || this._ptyExited` check after the spawn passed on the DEAD
    // handle, emitted `ready`, reset the budget and armed no retry; and a
    // destroy() landing mid-respawn SIGTERMed the reaped pid and armed SIGKILL
    // against it. With the handle gone, both read "no live PTY", which is true.
    this._term = null
    // (1) reset the teardown latches so a future death re-triggers _onPtyGone.
    this._ptyExited = false
    this._ptyExitInfo = null
    this._processReady = false
    // #5321 (WP-4.1) — clear the auth latch so the respawn's own warmup scan
    // re-evaluates fresh (a re-login between attempts must let the session
    // recover; a still-logged-out respawn re-sets it via _spawnPty's scan).
    this._authFailureDetected = false
    // #8038: capture BEFORE it is consumed below — a gate refusal needs to
    // know whether THIS attempt was a fresh-retry attempt so it can re-arm
    // the latch on the way out (see the catch block).
    const wasFreshRetry = this._freshRetryPending
    // (2) continue the SAME upstream conversation via --resume — UNLESS
    // #5348's retry-FRESH fallback armed this attempt: then `_sessionId` is a
    // freshly-minted uuid claude has never seen, so the spawn must use
    // `--session-id` (forcing `--resume` here would re-doom the attempt).
    if (this._freshRetryPending) {
      this._freshRetryPending = false
    } else {
      this._resumedFromPersisted = true
    }
    // Recompute permissionsEnabled exactly as start() did — the sink dir and
    // hook secret are still in place from the original start.
    const permissionsEnabled = !!(this._port && this._hookSecret) && !this.skipPermissions
    try {
      await this._spawnPtyTracked(permissionsEnabled)
    } catch (err) {
      this._respawning = false
      // #8038: a binary-gate refusal is NOT "the PTY died" — nothing was
      // spawned, so scheduling the backoff respawn here would burn the ≤5
      // budget into a misleading `pty_respawn_exhausted` ("failed to stay
      // alive") for a binary chroxy deliberately refused to launch. Revival
      // happens lazily on the next `sendMessage` instead (see there) — same
      // contract as CliSession's `_spawnPersistentProcess` gate refusal.
      // Identity check (not error-code sniffing): `_spawnPty` sets
      // `this._spawnRefusal = err` to this EXACT thrown object only on its
      // refusal paths — the binary gate, the native re-check before the spawn,
      // (#8044) the native `claude auth status` verdict, and (#8057) the
      // post-spawn endpoint-marker verdict. Any other throw (the nonce /
      // hook-settings write, a node-pty import failure, …) leaves it unset.
      if (err === this._spawnRefusal) {
        // A destroy() that landed while this respawn was awaiting (e.g. the
        // native `claude auth status` probe) owns the session's end; a coded
        // refusal error for a destroyed session would reach no client.
        if (this._destroying) return
        // #5348: this attempt already consumed `_freshRetryPending` above to
        // decide `--session-id` vs `--resume`, and the fresh-uuid decision it
        // was making is still owed. Re-arm it so the eventual revival still
        // starts a NEW conversation instead of `--resume`-ing an id claude may
        // never have learned about — and give that revival a NEW uuid: a
        // post-spawn refusal (#8057, the endpoint marker) DID launch claude
        // with this `--session-id`, which claude may now hold, so reusing it
        // could die "already in use" and, with the fallback latch still set,
        // exhaust the session. For a pre-spawn refusal the old uuid was never
        // used, so replacing it costs nothing.
        if (wasFreshRetry) {
          this._freshRetryPending = true
          this._sessionId = randomUUID()
          this._conversationEverPersisted = false // the latch describes one id (#8418)
          this._log = loggerForSession('claude-tui-session', this._sessionId)
        }
        // The PTY that died before this attempt is still dead and no new one
        // was spawned, so restore the latch the top of this method cleared.
        // The top of this method already dropped the dead handle (#8043), so
        // destroy() has nothing to signal either way; the latch is kept true so
        // every `_ptyExited` reader (sendMessage's runnable check, the
        // `_onPtyGone` guard) agrees with the null `_term` that no PTY is live
        // for as long as the refusal lasts — until the next input.
        this._ptyExited = true
        this._respawnCount = 0
        this._refuseSpawn(err, this._log || log)
        return
      }
      ;(this._log || log).error(`PTY respawn threw: ${err?.message || err}`)
      // Treat a throw like a death: schedule the next attempt (respects the cap).
      this._scheduleRespawn()
      return
    }
    this._respawning = false
    if (this._destroying) {
      // #5315 review (MAJOR-1) — destroy() raced our respawn. _spawnPty's own
      // post-spawn guard kills a PTY it managed to assign, but cover it here too
      // (and so a stubbed _spawnPty in tests can't leave a live _term): kill any
      // PTY that exists and bail without emitting `ready`.
      try { this._term?.kill?.('SIGTERM') } catch {}
      this._term = null
      return
    }
    // #5315 review (MINOR-1) — _spawnPty has early-return paths (node-pty import
    // fail, spawn throw) that emit('error') and return WITHOUT setting
    // _ptyExited and without assigning a live _term. Treat "no live PTY" the
    // same as a death so we don't falsely emit `ready` + mark _processReady on a
    // dead session; reschedule (respects the cap).
    if (!this._term || this._ptyExited) {
      // Respawn warmup failed: the PTY died again during _spawnPty. _onPtyGone
      // DID fire (it set _ptyExited), but its _scheduleRespawn was suppressed
      // by the `_respawning` guard that was true for the whole _spawnPty await.
      // Now that we've cleared `_respawning`, schedule the next attempt here so
      // the backoff chain continues toward the cap (it won't loop forever —
      // _scheduleRespawn enforces the 5-attempt limit).
      this._scheduleRespawn()
      return
    }
    // #5321 (WP-4.1) — the respawn's warmup classified a logged-out / expired
    // login (live PTY sitting at the login banner, never reaching ready). Do NOT
    // emit `ready` on an unauthenticated session — surface AUTH_REQUIRED and stop
    // respawning: every further attempt re-resumes into the same logged-out state
    // until the operator runs `claude login`, so retrying is futile. (start() is
    // not on the respawn path, so this is the only place to catch it here.)
    if (this._authFailureDetected) {
      ;(this._log || log).warn(`claude TUI respawn warmup classified ${AUTH_REQUIRED_CODE} — surfacing instead of marking ready`)
      this.emit('error', { code: AUTH_REQUIRED_CODE, message: AUTH_REQUIRED_MESSAGE })
      this.emit('respawn_exhausted', { reason: AUTH_REQUIRED_CODE, attempts: this._respawnCount })
      return
    }
    // Respawn succeeded and stayed alive through warmup. Reset the count so a
    // FUTURE unrelated death gets the full retry budget again (matches how
    // CliSession resets _respawnCount on system.init, cli-session.js:888), mark
    // ready, and re-emit `ready` so the dashboard knows the session recovered.
    // #7881: a respawned child that stayed silent through warmup has not proven
    // it came back — withhold ready (and keep the retry budget) like start().
    if (this._withholdReadyForSilentChild()) return
    this._respawnCount = 0
    // #5348 — release the one-shot retry-FRESH latch on a warmup that survived
    // (mirrors cli-session.js releasing it on system.init): a FUTURE
    // doomed-resume window may fall back again; the #5349 rolling rate cap
    // bounds any flapping alternation.
    this._didFallbackFromUnknownResume = false
    this._processReady = true
    this.emit('ready', { sessionId: this._sessionId, model: this.model, tools: [] })
    this._emitConfiguredMcpServers()
  }

  /**
   * Build the env object for the spawned claude TUI PTY.
   *
   * Legacy provider-only TUI sessions inherit the operator's full shell env
   * (denylist semantics) so Claude Code tools see the user's environment.
   * Explicit agent connections instead supply the cloned, route-specific env
   * that their readiness probe verified. Both paths strip two classes of
   * secret here as a final spawn-time backstop:
   *   - ANTHROPIC_API_KEY: would pin auth to API billing and defeat the whole
   *     point of this subscription/OAuth provider.
   *   - CHROXY_SECRET_DENYLIST (API_TOKEN): the full-authority primary bearer
   *     token must never reach a tool/MCP/subagent the TUI runs (#6311). The
   *     scoped per-session CHROXY_HOOK_SECRET below is the only chroxy secret
   *     the child legitimately needs.
   *   - CHROXY_INHERITED_SESSION_ENV (CHROXY_PORT / CHROXY_HOOK_SECRET): an
   *     AMBIENTLY-inherited value from process.env — e.g. this daemon was
   *     itself launched from inside another chroxy session — is a FOREIGN
   *     session's hook secret and must not reach this TUI's child either
   *     (#7360). Stripped unconditionally, then reassigned below with THIS
   *     session's own value only when `permissionsEnabled`.
   *
   * Extracted from _spawnPty so the secret-stripping invariant is unit-testable
   * without spawning a real PTY.
   *
   * @param {boolean} permissionsEnabled
   * @returns {Record<string, string>}
   */
  _buildPtyEnv(permissionsEnabled) {
    let env = this._connectionChildEnv ? { ...this._connectionChildEnv } : { ...process.env }
    if (this._connectionAuthRoute === 'native') env = buildClaudeNativeRouteEnv(env)
    // The TUI path must route via OAuth subscription. ANTHROPIC_API_KEY would
    // pin auth to API and defeat the whole point of this provider.
    delete env.ANTHROPIC_API_KEY
    // #6311: strip chroxy-owned daemon secrets (the primary API_TOKEN) so a
    // tool/MCP/subagent/shell the TUI runs can't read them from process.env.
    for (const key of CHROXY_SECRET_DENYLIST) {
      delete env[key]
    }
    // #7360: drop any ambiently-inherited CHROXY_PORT/CHROXY_HOOK_SECRET
    // BEFORE the `permissionsEnabled` block below reassigns THIS session's
    // own values — must run before that assignment, never after.
    stripInheritedChroxySecrets(env)
    // #8262: a parent Claude session's markers make this child a "nested"
    // session and turn transcript saving off, which breaks --resume.
    stripParentClaudeSessionEnv(env)
    // #8270: same data-dir policy as the readers (see claude-config-dir.js).
    sanitizeClaudeConfigDirEnv(env)
    env.TERM = 'xterm-256color'

    // permission-hook.sh reads these to phone home to /permission on the
    // chroxy HTTP server with the per-session secret.
    if (permissionsEnabled) {
      env.CHROXY_PORT = String(this._port)
      env.CHROXY_HOOK_SECRET = this._hookSecret
      // #8263: tells permission-hook.sh it is running inside a chroxy-managed
      // claude-tui child, where only the copy this session's own --settings
      // file registers (it carries SESSION_SETTINGS_HOOK_MARKER) may decide.
      // A user-level orphan copy sees this and stays inert instead of
      // doubling every prompt. Set ONLY here: claude-cli children (whose
      // legitimate registration IS the user-level file) never get it, and
      // CHROXY_INHERITED_SESSION_ENV strips an ambient one from every builder.
      env.CHROXY_TUI_CHILD = '1'
      env.CHROXY_PERMISSION_MODE = this.permissionMode || 'approve'
      // #4013: hook reads sidecar first (per-tool-call, picks up
      // mid-session changes from setPermissionMode), falls back to the
      // env var above when the file is missing/unreadable.
      if (this._permissionModeFile) {
        env.CHROXY_PERMISSION_MODE_FILE = this._permissionModeFile
      }
      // #4668 (short-term): per-session sink directory so the hook can
      // place its sibling-AskUserQuestion lockfile somewhere that's
      // automatically cleaned up by destroy()'s rmSync of this._sinkDir.
      // The hook silently no-ops the sibling-deny check when this env
      // var is absent, so removing it again later is safe. Set under
      // permissionsEnabled because the hook itself only runs in that
      // mode — outside it, claude TUI takes its own permission path and
      // none of CHROXY_* env vars are read.
      env.CHROXY_SINK_DIR = this._sinkDir
    }
    return env
  }

  async _verifyNativeConnectionRoute({ binary, cwd, env }) {
    if (this._connectionAuthRoute !== 'native') return
    if (!this._connectionVerifiedBinary || binary !== this._connectionVerifiedBinary) {
      throw nativeConnectionError(
        'NATIVE_RUNTIME_UNVERIFIED',
        'Claude Code native authentication cannot be checked because the session binary was not verified.',
      )
    }

    let result
    try {
      result = await this._connectionAuthStatusRunner({
        binary,
        args: claudeAuthStatusArgs(),
        cwd,
        env,
      })
    } catch (err) {
      const labeled = labelBinarySpawnFailure({
        attemptedPath: err?.path || binary,
        binary: 'claude',
        prefix: 'Failed to verify Claude Code native authentication',
      })
      if (labeled) throw new Error(labeled)
      throw nativeConnectionError(
        'NATIVE_AUTH_STATUS_UNVERIFIED',
        'Claude Code auth status could not be read, so the native authentication route cannot be verified.',
      )
    }

    if (result?.status !== 0) {
      throw nativeConnectionError(
        'NATIVE_LOGIN_REQUIRED',
        'Claude Code native login is unavailable. Run `claude auth login`; API credentials are not used as a fallback.',
      )
    }

    let status
    try {
      status = JSON.parse(result.stdout || '{}')
    } catch {
      throw nativeConnectionError(
        'NATIVE_AUTH_STATUS_UNVERIFIED',
        'Claude Code auth status could not be interpreted, so the native authentication route cannot be verified.',
      )
    }
    const loggedIn = status.loggedIn === true || status.logged_in === true || status.authenticated === true
    const apiKeySource = status.apiKeySource
    const noApiKeySource = apiKeySource == null || apiKeySource === '' || apiKeySource === 'none'
    if (!loggedIn || status.authMethod !== 'claude.ai' || status.apiProvider !== 'firstParty' || !noApiKeySource) {
      throw nativeConnectionError(
        'NATIVE_AUTH_ROUTE_MISMATCH',
        'Claude Code is using a different authentication or API provider than this native connection allows.',
      )
    }

    if (this.agentConnection) {
      this.agentConnection.authentication = { ...this.agentConnection.authentication, observed: 'native' }
      this.agentConnection.entitlement = { route: 'subscription', status: 'unknown' }
    }
  }

  /**
   * #8223 — ask `claude auth status --json` whether this host is logged in, once,
   * before the session's first PTY spawn. Only an EXPLICIT logged-out answer
   * (non-zero exit AND stdout that parses as JSON AND `loggedIn === false`) fails
   * the start, with the same AUTH_REQUIRED error the warmup scan produces. Every
   * other outcome — spawn error, ENOENT, the runner's 5s timeout, a claude too old
   * to have the `auth` subcommand, unparseable output, `loggedIn` true or absent,
   * exit 0 — proceeds exactly as before: this is a fast pre-check in front of the
   * PTY scan, never a new way for a healthy session to be refused.
   *
   * What it can and cannot see: a logged-OUT host reports `loggedIn: false`, but an
   * EXPIRED oauth token still reports `loggedIn: true`, so expiry is still caught
   * only by the PTY scan (AUTH_FAILURE_PATTERNS). What it adds is the never-logged-
   * in case, including claude's first-run onboarding screen, which prints no
   * `/login` text for the scan to find.
   *
   * The native connection route is skipped: `_verifyNativeConnectionRoute` already
   * runs the same command (and is strict where this is not). The runner is the
   * injectable `_loginProbeRunner` (default: the same `runClaudeAuthStatus` the
   * native route uses, so one execFile site and one 5s timeout).
   */
  async _probeLoginBeforeFirstSpawn({ binary, cwd, env }) {
    if (this._loginProbeRan) return
    this._loginProbeRan = true
    if (this._connectionAuthRoute === 'native') return

    // No `--settings` (see claudeAuthStatusArgs): it made this probe a no-op.
    const args = claudeAuthStatusArgs()
    let result
    try {
      result = await this._loginProbeRunner({ binary, args, cwd, env })
    } catch (err) {
      ;(this._log || log).debug?.(`login probe could not run (${err?.code || err?.message || 'error'}) — proceeding to spawn`)
      return
    }
    if (typeof result?.status !== 'number') return
    let status
    try {
      status = JSON.parse(result.stdout || '')
    } catch {
      if (result.status !== 0) {
        // Non-zero exit with no JSON is the signature of a BROKEN probe, not of a
        // logged-out host (claude's own logged-out answer prints JSON): the
        // `--settings` rejection looked exactly like this and silently disabled the
        // probe on every real host while every unit test stayed green. Still fails
        // open — but loudly, once per process, so the next claude change cannot do
        // the same unseen. Every other inconclusive path stays at debug.
        if (!loginProbeBrokenWarned) {
          loginProbeBrokenWarned = true
          const stderr = redactSensitive(String(result.stderr || '')).replace(/\s+/g, ' ').trim().slice(0, 200)
          ;(this._log || log).warn(
            `claude auth status exited ${result.status} without JSON${stderr ? ` (stderr: ${stderr})` : ''} — the pre-spawn login probe cannot tell whether this host is logged in, so it is failing open; ${AUTH_REQUIRED_CODE} for a logged-out host will only be caught at warmup/turn time (logged once per process)`,
          )
        }
      } else {
        ;(this._log || log).debug?.('login probe exited 0 without JSON — proceeding to spawn')
      }
      return
    }
    if (result.status === 0) {
      // Only a positive, consistent answer counts: exit 0 AND `loggedIn: true`.
      if (status?.loggedIn === true) this._loginProbeOutcome = 'logged_in'
      return
    }
    if (status?.loggedIn !== false) return
    // destroy() can land during the await above; a torn-down session has nothing
    // left to refuse, and start()'s own `_destroying` guard resolves it quietly.
    if (this._destroying) return

    this._loginProbeOutcome = 'logged_out'
    ;(this._log || log).warn(`claude auth status reports logged out — ${AUTH_REQUIRED_CODE} before spawning the PTY`)
    this.emit('error', { code: AUTH_REQUIRED_CODE, message: AUTH_REQUIRED_MESSAGE })
    const err = new Error(AUTH_REQUIRED_MESSAGE)
    err.code = AUTH_REQUIRED_CODE
    throw err
  }

  _cancelNativeRouteMarkerWait() {
    if (this._nativeRouteMarkerTimer) clearTimeout(this._nativeRouteMarkerTimer)
    this._nativeRouteMarkerTimer = null
    const wake = this._nativeRouteMarkerWake
    this._nativeRouteMarkerWake = null
    if (wake) wake()
  }

  _beginNativeRouteVerification() {
    if (this._connectionAuthRoute !== 'native' || !this.agentConnection) return
    this.agentConnection.readiness = {
      state: 'unknown',
      reasonCode: 'NATIVE_ROUTE_REVERIFYING',
      message: 'Claude Code native authentication and endpoint are being reverified for this spawn.',
      recoveryAction: null,
    }
  }

  _blockNativeRouteVerification(err) {
    if (this._connectionAuthRoute !== 'native' || !this.agentConnection) return
    this.agentConnection.readiness = {
      state: 'blocked',
      reasonCode: typeof err?.code === 'string' ? err.code : 'NATIVE_ROUTE_UNVERIFIED',
      message: typeof err?.message === 'string' && err.message
        ? err.message
        : 'Claude Code native authentication or endpoint could not be verified for this spawn.',
      recoveryAction: null,
    }
  }

  /**
   * #8979: wait (bounded) for the SessionStart hook's marker, then validate it.
   * Resolves true once a parseable marker passes validation. Resolves false,
   * without touching any spawn state, when the wait ended because the session
   * is being destroyed or its PTY already exited: teardown belongs to
   * destroy() / _onPtyGone, and fabricating a refusal here would race them.
   * Throws NATIVE_ENDPOINT_ROUTE_MISMATCH at once for a parseable marker that
   * fails validation (waiting cannot change a verdict the hook already wrote),
   * and NATIVE_ENDPOINT_UNVERIFIED if no parseable marker appears before the
   * deadline or the marker cannot be read for a reason other than absence.
   * Only an absent file (ENOENT), empty content or unparseable JSON counts as
   * not-yet-written (the hook's write is not atomic).
   */
  async _verifyNativeRouteMarker(nonce) {
    if (this._connectionAuthRoute !== 'native') return true
    const markerPath = join(this._sinkDir, 'native-route.json')
    const waitMs = this._nativeRouteMarkerWaitMs ?? ClaudeTuiSession.NATIVE_ROUTE_MARKER_WAIT_MS
    const pollMs = ClaudeTuiSession.NATIVE_ROUTE_MARKER_POLL_MS
    const deadline = Date.now() + waitMs
    let marker
    for (;;) {
      // Cancellation first, before any marker I/O: once destroy() or a real PTY
      // exit owns teardown, a read error or a stale marker must not be turned
      // into a refusal that fabricates `_ptyExited` and disarms the kill
      // escalation.
      if (this._destroying || this._ptyExited) return false
      let raw
      try {
        raw = readFileSync(markerPath, 'utf8')
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          ;(this._log || log).warn(`native-route marker unreadable (${err?.code || err?.message}) — stopping the connection`)
          throw nativeConnectionError(
            'NATIVE_ENDPOINT_UNVERIFIED',
            'Claude Code endpoint route marker could not be read, so this native connection was stopped.',
          )
        }
      }
      if (raw) {
        try {
          marker = JSON.parse(raw)
        } catch {
          marker = undefined // partially written; read again
        }
        if (marker !== undefined) {
          // Best-effort: a failed delete must not turn a valid marker into a refusal.
          try { rmSync(markerPath, { force: true }) } catch (err) {
            ;(this._log || log).warn(`could not remove native-route marker: ${err?.message || err}`)
          }
          break
        }
      }
      if (Date.now() >= deadline) break
      await new Promise((resolve) => {
        this._nativeRouteMarkerWake = resolve
        this._nativeRouteMarkerTimer = setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now())))
      })
      this._cancelNativeRouteMarkerWait()
    }
    if (marker === undefined) {
      throw nativeConnectionError(
        'NATIVE_ENDPOINT_UNVERIFIED',
        'Claude Code did not expose its effective endpoint route at startup, so this native connection was stopped.',
      )
    }
    if (marker?.version !== 1 || marker?.nonce !== nonce || marker?.safe !== true || marker?.firstPartyEndpoint !== true || !Array.isArray(marker?.blockedKeys) || marker.blockedKeys.length > 0) {
      throw nativeConnectionError(
        'NATIVE_ENDPOINT_ROUTE_MISMATCH',
        'Claude Code applied a custom endpoint, token, gateway, or cloud provider selector to this native connection.',
      )
    }
    if (this.agentConnection) {
      this.agentConnection.readiness = {
        state: 'ready',
        reasonCode: null,
        message: 'Claude Code native authentication and direct first-party endpoint were observed at startup.',
        recoveryAction: null,
      }
      this.agentConnection.provenance = {
        ...this.agentConnection.provenance,
        observedAt: new Date().toISOString(),
      }
    }
    this._nativeRouteVerifiedForSpawn = true
    return true
  }

  /**
   * Spawn the persistent PTY under node-pty + wait for the TUI to render.
   * Sets `this._term`, wires onData/onExit handlers, then sleeps for
   * WARMUP_MS so the TUI's input prompt is ready before the first
   * sendMessage() writes. Tests stub this method on the prototype to
   * skip the real spawn.
   *
   * @param {boolean} permissionsEnabled
   */
  async _spawnPty(permissionsEnabled) {
    // #8038: clear any refusal latched by a PRIOR spawn attempt at the top of
    // every attempt (mirrors CliSession._spawnPersistentProcess). A fresh
    // attempt gets a fresh gate verdict.
    this._spawnRefusal = null
    // #8151 (C4): same reset, for a prior attempt's latched node-pty-unavailable
    // failure — see the node-pty import catch below and start()'s read of it.
    this._spawnFailure = null
    if (this._connectionAuthRoute === 'native') {
      this._nativeRouteVerifiedForSpawn = false
      this._beginNativeRouteVerification()
    }
    const cwdReal = realpathSync(this.cwd)
    // The ONE project-settings decision for this spawn: it picks `--setting-sources`
    // and whether the per-session settings file enables `.mcp.json` servers.
    // Direct approvals and possible linked copies use a fresh worker scan.
    // A plainly unrelated unrecorded folder is decided without a walk.
    const projectAllowed = await projectSettingsAllowedAsync(cwdReal)
    if (this._destroying) return
    this._launchedWithProject = projectAllowed
    const env = this._buildPtyEnv(permissionsEnabled)
    let attemptedBinary
    // #8038: the binary-gate step gets its OWN try, split out from the nonce /
    // hook-settings and native-auth-status steps below. A failure here latches
    // `_spawnRefusal` (the non-native route goes through `_gatedSpawnBinary`,
    // which previously read `_connectionVerifiedBinary` once at create time and
    // never re-verified it on a respawn; the native route's own
    // `_connectionRuntimePreflight` re-check is its gate). Four steps latch a
    // refusal: this one, the native `claude auth status` verdict below (#8044),
    // the native re-check just before the spawn, and the post-spawn endpoint
    // marker (#8057). The nonce / hook-settings write in between does not —
    // that is a local I/O failure, not a verdict.
    try {
      attemptedBinary = this._connectionAuthRoute === 'native'
        ? this._connectionRuntimePreflight?.()
        : this._gatedSpawnBinary('claude')
      if (this._connectionAuthRoute === 'native' && attemptedBinary !== this._connectionVerifiedBinary) {
        throw nativeConnectionError('NATIVE_RUNTIME_UNVERIFIED', 'Claude Code native authentication requires the configured binary provenance check before every spawn.')
      }
    } catch (err) {
      this._spawnRefusal = err
      this._blockNativeRouteVerification(err)
      throw err
    }
    let nativeRouteNonce = null
    try {
      nativeRouteNonce = this._connectionAuthRoute === 'native' ? randomBytes(16).toString('hex') : null
      if (nativeRouteNonce) {
        this._settingsPath = this._writeHookSettings({ permissionsEnabled, nativeRouteNonce, projectAllowed })
      }
    } catch (err) {
      this._blockNativeRouteVerification(err)
      throw err
    }
    // The settings file written at start (or by a previous spawn) carries the
    // decision it was written under; rewrite it when this spawn decided otherwise.
    if (this._settingsProjectAllowed !== projectAllowed && this._sinkDir && !nativeRouteNonce) {
      this._settingsPath = this._writeHookSettings({ permissionsEnabled, projectAllowed })
    }
    try {
      await this._verifyNativeConnectionRoute({ binary: attemptedBinary, cwd: cwdReal, env })
    } catch (err) {
      // #8044: `claude auth status` reporting logged-out
      // (NATIVE_LOGIN_REQUIRED) or a non-first-party route
      // (NATIVE_AUTH_ROUTE_MISMATCH) is a verdict about the host's auth state,
      // not a PTY that failed to stay up. NATIVE_AUTH_STATUS_UNVERIFIED also
      // covers the probe itself failing (its 5s timeout, spawn/resource errors,
      // oversized or unparseable output), which can be transient — latched all
      // the same, deliberately: the next input re-runs the check, whereas the
      // backoff it replaces re-ran it ≤5 times and then DESTROYED the session
      // with a misleading `pty_respawn_exhausted`. Latch it exactly like a
      // #8038 gate refusal: `_respawnPty` arms no backoff, emits the native
      // code once, and a `claude login` recovers the session in place.
      this._spawnRefusal = err
      this._blockNativeRouteVerification(err)
      throw err
    }

    // #8223: a host that is logged out would otherwise spawn a PTY that sits on
    // claude's login screen (or first-run onboarding, which no output scan can
    // classify) until the 90s first-output watchdog fires.
    await this._probeLoginBeforeFirstSpawn({ binary: attemptedBinary, cwd: cwdReal, env })
    // The probe can sit in its await for up to its 5s timeout, and destroy() may land
    // in that window (a user deleting a session right after Create). Whatever the
    // probe concluded, a torn-down session must not go on to launch claude for a
    // sink dir that is already gone. Same shape as start()'s own `_destroying`
    // guard after `_spawnPty`: return quietly; start() sees `_destroying` and
    // resolves without emitting `ready`.
    if (this._destroying) return

    let ptyMod
    // Test seam (#6417): a test may inject a capturing node-pty stand-in so the
    // REAL arg-builder below runs against it — catching drift on the actual spawn
    // argv (e.g. a dropped --no-chrome), which a wholesale _spawnPty mock cannot.
    // Undefined in production → the genuine dynamic import runs unchanged.
    //
    // #8151 (C4): a FUNCTION override additionally lets a test simulate the
    // import ITSELF rejecting (not just stand in for what it resolves to),
    // exercising the real catch/latch/emit logic below instead of mocking the
    // whole spawn away. Kept as a SEPARATE branch rather than unifying it with
    // the plain `import('node-pty')` call below through a shared wrapper
    // function: lint-argv-sinks.mjs recognises `ptyMod = await
    // import('node-pty')` as a literal AST shape (an import expression bound
    // DIRECTLY to `ptyMod`) to find this node-pty spawn sink and argv-guard
    // it — routing the real import through a wrapper would make the lint
    // blind to this call site, which is exactly the "guard that goes blind"
    // defect class docs/false-safety-guards.md warns about. The two branches
    // below duplicate the `try`/`await import(...)` SHAPE (see
    // latchNodePtyImportFailure's doc, above) rather than risk that.
    if (typeof this._ptyModOverride === 'function') {
      try {
        ptyMod = await this._ptyModOverride()
      } catch (err) {
        latchNodePtyImportFailure(this, err)
        return
      }
    } else if (this._ptyModOverride) {
      ptyMod = this._ptyModOverride
    } else {
      try {
        ptyMod = await import('node-pty')
      } catch (err) {
        // #8151 (C4) — latch the ACTIONABLE message so start() (below) can
        // reject with it. Before this fix, start()'s generic "claude PTY
        // failed to spawn (no live process after _spawnPty)" overwrote
        // whatever this emit() carried the instant start() rejected — the
        // 'error' event and the REJECTION are two different channels, and
        // session_create_failed.errorMessage (what the client actually
        // renders) reads the rejection, not the emit. This is the
        // PRODUCTION branch: node-pty-production-import.test.js exercises
        // it in a real child process via a `node:module` resolve hook, not
        // just the `_ptyModOverride` test seam above.
        latchNodePtyImportFailure(this, err)
        return
      }
    }

    // #5307 (WP-0.1) — on a fresh session, set the conversation uuid with
    // `--session-id <id>` (claude requires a brand-new uuid here). On restore,
    // the same uuid is now claude's existing conversation id, so resume it with
    // `--resume <id>` instead — reusing `--session-id` with an already-used id
    // is rejected by claude. Falls back to the fresh path whenever the session
    // wasn't seeded from a persisted id. Resume-failure handling (claude can't
    // find the conversation, e.g. cleared ~/.claude history) surfaces via the
    // warmup `_ptyExited` error path → bounded respawn (#5315) → and, when 5
    // resume-respawns all died during warmup AND the dying PTY tail confirms
    // claude does not know the conversation id, ONE drop-and-retry-FRESH
    // attempt with a new uuid (#5348/#5417, see _scheduleRespawn) before
    // exhaustion destroys the session.
    //
    // #7929 follow-on: `_sessionId` is always a self-minted `randomUUID()` (or
    // a persisted value that traces back to one — see the constructor and the
    // two `randomUUID()` assignments below) and so can never legitimately
    // start with `-`, exactly like codex-session.js's `threadId` (argv-safety
    // case 1). Guarding it costs nothing and matters because `-r, --resume`
    // is declared with an OPTIONAL argument on the claude CLI (`claude --help`:
    // `-r, --resume [value]`) — measured while fixing #7868/#7869 in
    // cli-session.js's `buildClaudeCliArgs`: the two-token form of an
    // optional-arg flag INJECTS a dash-leading value as a separate option
    // rather than swallowing it. This spawn goes through node-pty
    // (`ptyMod.spawn`), not `child_process` — at the time this guard was
    // added, that made the call site invisible to `scripts/lint-argv-sinks.mjs`
    // entirely, so the guard below was the ONLY gate. #7935 closed that gap:
    // the lint now scans node-pty spawns too, and (with the accompanying
    // `pathKeyOf` `this.`-support fix) structurally recognises this exact
    // `assertSafeArgvValue(this._sessionId, ...)` call as guarding the sink
    // below — no catalogue entry needed (see `utils/argv-safety.js`'s
    // `claude-tui-session.js` section). The guard call itself still has to
    // stay right here regardless: it is what makes the runtime value safe,
    // not merely what satisfies the lint.
    try {
      assertSafeArgvValue(this._sessionId, 'sessionId')
    } catch (err) {
      this.emit('error', { message: `Refusing to spawn claude TUI: ${err.message}` })
      return
    }
    // #7935 review: built as a ternary-of-two-array-literals plus `.push()`
    // (not `[...idArgs, ...]` spread into a fresh array) so
    // `scripts/lint-argv-sinks.mjs` can statically resolve `args` at all —
    // its array resolution traces a `const name = <literal | ternary-of-two-
    // literals>` plus same-function `.push()` calls, but a spread of another
    // local array is opaque to it (same as any dynamic/spread argv), which
    // made this whole call unresolvable and untraceable at an ELEMENT level.
    // Same final array contents either way; this is a shape change only.
    // #8239: `_resumedFromPersisted` says "this session has run before", not
    // "claude holds a conversation for the id". Only `--resume` an id claude has
    // actually persisted; otherwise relaunch fresh on the SAME id (nothing was
    // ever saved under it, so claude cannot call it "already in use").
    // #8418: a restored session whose saved state says a turn DID complete gets
    // its first spawn checked against the disk even though the latch is already
    // set, because the latch came from a file and the transcript may be gone.
    const verifySeed = this._restoredConversationUnverified
    this._restoredConversationUnverified = false
    const resumeExisting = this._resumedFromPersisted
      && this._conversationPersisted(cwdReal, env, { verifyDisk: verifySeed })
    if (this._resumedFromPersisted && !resumeExisting) {
      if (verifySeed) {
        this._queueWipedConversationNotice()
      } else {
        log.info(`no persisted claude transcript for ${this._sessionId.slice(0, 8)} (no turn completed) — spawning fresh with --session-id instead of --resume (#8239)`)
      }
    }
    const args = resumeExisting
      ? ['--resume', this._sessionId]
      : ['--session-id', this._sessionId]
    args.push(
      '--settings', this._settingsPath,
      '--setting-sources', claudeSettingSourcesValueFor(projectAllowed),
      // Claude Code 2.1.186 added a "Claude in Chrome extension detected"
      // first-run prompt that interactively blocks the TUI (1/2/Enter/Esc) when
      // the browser extension is installed. chroxy's PTY driver can't dismiss
      // that prompt, so the session wedges and the claude PTY exits mid-turn
      // (code=1). A headless chroxy TUI session never drives the browser
      // integration, so disable it at spawn — no prompt, no wedge.
      '--no-chrome',
    )
    if (this.skipPermissions) {
      // #4044: bypass chroxy's hook + claude's per-tool prompt entirely.
      // Caller is expected to opt in explicitly via the session option.
      // The dashboard CreateSessionModal surface + warning copy + WS
      // protocol plumbing are tracked separately in #4208 — until then
      // this option is only reachable via direct programmatic construction.
      args.push('--dangerously-skip-permissions')
    }
    if (this.model) {
      // claude TUI accepts --model (verified against `claude --help`). Without
      // this the requested model was silently dropped, leaving ready.model
      // disagreeing with the actual model the TUI booted on (#3921).
      //
      // #8934: only the argv spelling is resolved. A roster short id
      // (`haiku-5-5`) is Chroxy's, not the CLI's, and the CLI rejects it on the
      // first prompt; `this.model` stays what the user asked for.
      const cliModel = resolveClaudeCliModelId(this.model)
      // Validate the RESOLVED value: the create-time allowlist is bypassed when an
      // operator opts the provider into allowAnyModel, and the two-token
      // `--model <v>` form option-parses a value that starts with `-`. Refuse
      // rather than fall back to the default model.
      try {
        assertSafeArgvValue(cliModel, 'model')
      } catch (err) {
        this.emit('error', { code: 'invalid_model', message: `Refusing to spawn claude TUI: ${err.message}` })
        return
      }
      args.push('--model', cliModel)
    }
    // Inject the append-bucket skills text via --append-system-prompt at
    // spawn time so the TUI sees it as part of the system prompt — same
    // channel CliSession uses (#3917). The prepend bucket would need to
    // ride on the first user message instead, but writing multi-line text
    // to a PTY input box prematurely-submits on every embedded \n, so
    // we route the prepend bucket through the same system-prompt channel
    // here. Semantically not identical to CliSession's split (prepend goes
    // to user message there), but functionally correct for the MVP and
    // avoids the PTY newline problem.
    const skillsPrefix = (typeof this._buildCombinedSkillsPrefix === 'function')
      ? this._buildCombinedSkillsPrefix()
      : ''
    if (skillsPrefix) {
      args.push('--append-system-prompt', skillsPrefix)
    }
    if (this._connectionAuthRoute === 'native') {
      // #8038: this second re-check is ALSO the gate for the native route — a
      // provenance mutation landing in the window between the first gate call
      // above and this one (nonce mint + settings write + auth-status probe
      // all ran in between) must still be caught before argv ever names a
      // binary to node-pty. A failure here latches `_spawnRefusal` exactly
      // like the first gate call.
      try {
        const spawnBinary = this._connectionRuntimePreflight?.()
        if (spawnBinary !== attemptedBinary) {
          throw nativeConnectionError('NATIVE_RUNTIME_UNVERIFIED', 'The verified Claude Code binary changed between native authentication verification and PTY startup.')
        }
      } catch (err) {
        this._spawnRefusal = err
        this._blockNativeRouteVerification(err)
        throw err
      }
    }
    log.info(`spawn claude TUI (uuid=${this._sessionId.slice(0, 8)} model=${this.model || 'default'} perms=${permissionsEnabled} skills=${skillsPrefix ? skillsPrefix.length + 'b' : 'none'})`)

    // Captured so the spawn-time backstop (#6708) verifies the EXACT binary this
    // attempt used, not a fresh re-resolve that could land on a different path.
    // #8254: a respawn re-uses the tracked size, so refuse to carry a degenerate
    // one into a new PTY. resizeTerminal already clamps, which makes this
    // unreachable through the public API; it is the backstop for any other writer
    // of _ptyCols/_ptyRows, because a 10x6 spawn blinds the recovery classifiers
    // and every respawn then dies the same way.
    this._applySpawnSizeFloor()
    try {
      this._ptySpawnStartedAt = Date.now()
      // node-pty spawns CLAUDE directly — no cmd.exe routing needed even when
      // the Windows resolver lands on a `claude.cmd` shim. node-pty routes
      // through conpty/cmd.exe internally and runs a `.cmd` fine (verified),
      // unlike child_process.spawn which throws EINVAL on a `.cmd` (Node 24) and
      // needs the utils/win-spawn.js escaping the cli-session path uses.
      this._term = ptyMod.spawn(attemptedBinary, args, {
        name: 'xterm-256color',
        // #5839: single-sourced default so the dashboard mirror renders at the
        // same grid. #5835 Phase 2: a prior resize is preserved across respawns
        // via _ptyCols/_ptyRows (seeded from CLAUDE_TUI_PTY_SIZE on construct).
        cols: this._ptyCols,
        rows: this._ptyRows,
        cwd: cwdReal,
        env,
      })
    } catch (err) {
      // #6708 — node-pty throws synchronously when the binary is missing/
      // unspawnable. If it was quarantined/moved/removed out from under the
      // running daemon (also the respawn path), name the cause + fix rather than
      // a bare error. Falls back to the raw message when the binary looks healthy.
      const labeled = labelBinarySpawnFailure({
        attemptedPath: err?.path || attemptedBinary,
        binary: 'claude',
        prefix: 'Failed to spawn claude under PTY',
      })
      this.emit('error', { message: labeled || `Failed to spawn claude under PTY: ${err.message}` })
      return
    }

    // #5315 (WP-2.1) review — destroy() can race an in-flight (re)spawn: it kills
    // the OLD _term and sets _destroying while we're awaiting the spawn above, so
    // the PTY we just created would be orphaned (nothing left to kill it). If a
    // teardown landed during the await, kill the fresh PTY now and bail.
    if (this._destroying) {
      try { this._term.kill('SIGTERM') } catch {}
      this._term = null
      return
    }

    // #5321 (WP-4.1) — reset the output tails for THIS spawn so the warmup auth
    // scan (and a later _onPtyGone / stall scan) can't match a banner left over
    // from a prior process on a respawn. Constructor already empties these for
    // the first spawn; this covers every subsequent _respawnPty.
    this._resetOutputForSpawn()
    // #6601: re-evaluate output-quiescence readiness for THIS spawn — require
    // fresh output before trusting a quiet stretch, so a leftover _lastOutputMs
    // from the prior process can't read as "ready" the instant we respawn (#6604).
    this._resetQuiescenceForSpawn()
    // #7881: a new spawn starts with no silent-child verdict.
    this._startupNoOutput = false

    // #5794: a fresh PTY can swallow the first submit again, so re-arm the
    // first-turn submit nudge for the first message on THIS spawn. Reset after
    // the destroy-race guard above so an aborted (re)spawn doesn't clear it.
    this._firstTurnNudgedForSpawn = false
    // #6578: a (re)spawn can land on a new pid (wrapper shim) or a new sessionId
    // (retry-FRESH fallback), so the cached session-file path is stale — force
    // the next readiness probe to re-resolve (and scan immediately).
    this._resolvedSessionFile = null
    this._resolvedClaudePid = null
    this._lastSessionDirScanMs = -Infinity

    this._term.onData((data) => {
      this._appendToOutputTail(data)
      // #5835 Phase 1: feed the live remote-viewer mirror (the authenticity
      // surface). Same raw bytes that go to _outputTail, but coalesced and
      // broadcast to subscribed clients so they can watch the real TUI redraw.
      this._feedTerminalMirror(data)
    })
    this._term.onExit((info) => this._onPtyGone(info, 'exit'))

    // #5311 (WP-1.1) — keep a per-session PTY fault from crashing the WHOLE
    // daemon (every session on the host) via an uncaught throw. node-pty's
    // internal socket 'error' handler (unixTerminal.js) returns silently for
    // EAGAIN/EIO (the normal child-exit path, which surfaces through onExit
    // above) but for any OTHER error it calls _close() + emits 'close' and then
    // `throw err` UNLESS the Terminal has >= 2 'error' listeners. It never
    // emits 'error' to those listeners — they exist solely to clear that
    // rethrow threshold. So:
    //   - drive the actual teardown off 'close' (which node-pty DOES emit), and
    //   - also off 'error' in case a future node-pty starts emitting it, and
    //   - register a second no-op 'error' listener so the count is >= 2 and the
    //     otherwise-uncaught throw is suppressed.
    // _onPtyGone is idempotent (guards on _ptyExited) so onExit + close + error
    // firing in any order tears down + emits exactly once.
    this._term.on('error', (err) => this._onPtyGone(null, `error: ${err?.message || 'unknown'}`))
    this._term.on('error', () => {}) // bumps listener count >= 2 so node-pty does not rethrow
    this._term.on('close', () => this._onPtyGone(null, 'close'))

    // Wait for the TUI to reach status=idle before returning. The prior
    // implementations (hardcoded sleep, then glyph screen-scrape across
    // #4014/#4031/#4035/#4039) all failed silently when claude's render
    // shape didn't match expectation. #4040 swaps to claude's own
    // session file — `~/.claude/sessions/<pid>.json` carries a `status`
    // field claude updates on every state transition. Atomic, kernel-
    // backed, decoupled from TUI rendering changes. On miss we still
    // proceed so a transient FS race doesn't brick the session.
    const ready = await this._waitForPrompt(ClaudeTuiSession.SPAWN_WARMUP_MAX_MS, { detectAuthFailure: true })
    // #5321 (WP-4.1) — also scan once on the timeout fallback (a logged-out
    // claude may print its login prompt and then sit there without ever exiting
    // or writing a `status`, so the in-loop scan above could miss a late banner).
    // #8223: footer-only, like the in-loop scan (see _scanOutputForLoginFooter).
    if (!ready && !this._ptyExited && !this._authFailureDetected && this._scanWarmupOutputForAuthFailure()) {
      this._authFailureDetected = true
    }
    if (this._authFailureDetected) {
      log.warn(`claude TUI auth failure detected during warmup — ${AUTH_REQUIRED_CODE}`)
      // start() inspects _authFailureDetected and rejects with AUTH_REQUIRED.
      return
    }
    if (!ready && !this._ptyExited) {
      ;(this._log || log).warn(
        `TUI session file did not reach status=idle within ${ClaudeTuiSession.SPAWN_WARMUP_MAX_MS}ms${this._degradedProbeSuffix()} — proceeding (first sendMessage may stall)\n` +
        `_outputTail dump:\n${this._outputTailLogDump()}`,
      )
      // #7881: a live PTY that never printed a byte AND never produced a
      // readiness signal is not "ready, probe degraded" — nothing observed says
      // claude started at all. Latch it so the caller withholds `ready`.
      this._startupNoOutput = !this._sawFirstOutput
    }
    if (nativeRouteNonce && !this._ptyExited) {
      try {
        // false: destroy() / a real PTY exit ended the wait and owns teardown;
        // leave _term, _ptyExited and the kill escalation to them (#8979).
        if (!(await this._verifyNativeRouteMarker(nativeRouteNonce))) return
      } catch (err) {
        // A destroy() that landed while the verdict was being reached owns the
        // PTY's end: latching a refusal here would mark it exited and disarm
        // destroy()'s SIGKILL escalation.
        if (this._destroying) return
        // #8057: the SessionStart route marker is the native route's last
        // verdict — a custom endpoint / token / gateway / cloud selector
        // (NATIVE_ENDPOINT_ROUTE_MISMATCH) comes from configuration, so a
        // backoff retry cannot change it, and a missing marker
        // (NATIVE_ENDPOINT_UNVERIFIED — the hook never ran, or warmup timed
        // out before it wrote) is latched the same way, matching #8044's
        // NATIVE_AUTH_STATUS_UNVERIFIED: the next input retries, where the
        // backoff relaunched claude under the rejected configuration up to
        // five times (each paying the warmup) and then destroyed the session
        // with an uncoded "failed to stay alive". Unlike the pre-spawn
        // refusals the PTY DID launch, so it is killed and dropped here and
        // `_ptyExited` / `_term` stay consistent with #8043.
        this._spawnRefusal = err
        this._blockNativeRouteVerification(err)
        this._ptyExited = true
        try { this._term?.kill?.('SIGTERM') } catch {}
        this._term = null
        throw err
      }
    }
  }

  /**
   * #5328 (WP-5.6) / #6578: build the diagnostic suffix for a readiness-probe
   * timeout. Since #6578 the probe resolves the session file by matching
   * `sessionId` (resolveSessionFile) and treats existence-with-matching-id as
   * ready even when the file carries no `status`, so `_lastProbeSawStatus` now
   * means "resolved a matching session file". That collapses the degraded case
   * to ONE: no session file carrying this session's `sessionId` was found
   * anywhere under ~/.claude/sessions — neither at the pty pid nor via the
   * dir-scan. Likely causes: a wrapper shim whose real claude writes to a
   * DIFFERENT ~/.claude (so no matching file is reachable), or claude never
   * wrote the file. Returns '' when the probe resolved a matching file (found
   * but busy = healthy, real busy).
   */
  _degradedProbeSuffix() {
    if (this._lastProbeSawStatus !== false) return ''
    const pid = this._term && this._term.pid
    const pidNote = Number.isInteger(pid) && pid > 0 ? ` (pty pid ${pid})` : ''
    const idNote = this._sessionId ? ` sessionId ${this._sessionId}` : ' (no sessionId)'
    return ` — no session file for${idNote} found under ${join(claudeConfigDir(this._claudeEnv()), 'sessions')}${pidNote}; claude may be running under a different pid or a different claude config dir (a wrapper shim that forks node without exec, or a redirected HOME), so the readiness probe can't resolve its state and readiness gating is effectively disabled for this session`
  }

  /**
   * Resolve `true` when the TUI is ready for input (claude's per-PID
   * session file reports a status other than 'busy'), `false` on
   * timeout or PTY exit.
   *
   * Reads `~/.claude/sessions/<pty.pid>.json` — the same file
   * `claude ps` consumes. Claude TUI writes this file at startup and
   * updates `status` on every state transition: 'busy' while processing
   * a turn, 'idle' (or other non-busy variants) when waiting for input.
   *
   * Used by _spawnPty (one-time, generous timeout) and sendMessage
   * (per-turn, short timeout). Replaces the #4014/#4031/#4035 screen-
   * scrape approaches, which never had a stable signal to anchor on:
   * the input box is followed by status widgets in the trailing buffer,
   * so a trailing-edge match never fires, and a looser line-anchored
   * match false-positives on welcome text. The session file is what
   * claude itself uses for the `claude ps` state machine, so it's
   * decoupled from rendering and survives TUI redraw changes (#4040).
   */
  async _waitForPrompt(timeoutMs, { detectAuthFailure = false } = {}) {
    // No usable PTY pid — treat as not-ready and fall through to the
    // existing warn-and-write path. Returning true here would silently
    // disable readiness gating on any platform/runtime where node-pty
    // doesn't populate `pid` (Copilot review on #4040). Tests that
    // explicitly want to skip the probe stub `_waitForPrompt` directly
    // rather than rely on this guard.
    //
    // Wedge instrumentation (#4678 follow-up): record elapsedMs +
    // sawStatus + result on every exit path. The wedge symptom is
    // `stream_start` then silence — without this log we cannot tell
    // whether the call returned promptly (write stage stalled) or
    // burned its 5s timeout (probe degraded). Routes via `_activeTurn`
    // so the line is sourced from the same turn the caller is logging.
    const startMs = this._nowMonotonic()
    const finish = (ready) => {
      const elapsedMs = this._nowMonotonic() - startMs
      if (this._activeTurn) {
        this._activeTurn.waitForPromptMs = elapsedMs
        this._activeTurn.waitForPromptReady = ready
        this._activeTurn.waitForPromptSawStatus = this._lastProbeSawStatus
      }
      log.info(`waitForPrompt (msg=${this._activeTurn?.messageId ?? 'none'} elapsedMs=${elapsedMs} sawStatus=${this._lastProbeSawStatus} ready=${ready})`)
      // #5777 FIX-0 (diagnostic) — readiness is a session-FILE status check,
      // decoupled from what the TUI renders, so claude can report status:idle
      // (ready=true) WHILE a one-shot startup interstitial (trust dialog,
      // release-notes / opus-notice / remote-control upsell / onboarding) is
      // on screen and silently swallowing the injected first prompt → the
      // consumed=0 first_output_timeout wedge (#5777). The existing tail dumps
      // only fire on !ready, so that wedged-but-"ready" screen was invisible.
      // Dump the readable tail ONCE per session on the first ready so the exact
      // interstitial can be named and FIX-1's detector anchored on a real
      // token. Opt-in (CHROXY_TUI_DUMP_READY_TAIL=1) so healthy sessions are
      // untouched; one-shot latch so even when enabled it logs at most once.
      if (ready && !this._readyTailDumped && process.env.CHROXY_TUI_DUMP_READY_TAIL === '1') {
        this._readyTailDumped = true
        // #5322 redaction: route through _outputTailDiagnostic() (redactSensitive
        // + bounded slice) instead of dumping raw _outputTail, so an enabled
        // diagnostic can't leak token-shaped secrets into the server log.
        const tail = this._outputTailDiagnostic()
        log.info(`waitForPrompt ready-path tail (FIX-0 #5777, msg=${this._activeTurn?.messageId ?? 'none'}):\n${tail}`)
      }
      return ready
    }
    const pid = this._term && this._term.pid
    if (!Number.isInteger(pid) || pid <= 0) {
      this._lastProbeSawStatus = false
      return finish(false)
    }
    // #6578: resolve the session file by matching `sessionId` (not just the pty
    // pid) so a wrapper-shim install (real claude pid != pty pid, MODE A) still
    // finds the file, and treat the file's EXISTENCE-with-matching-sessionId as
    // a readiness signal because current claude session files carry no `status`
    // field at all (MODE B). `_lastProbeSawStatus` now means "resolved a
    // matching session file this poll" (not "read a non-null status string").
    let sawStatus = false
    const checkReady = () => {
      const resolved = this._resolveLiveSessionFile()
      if (!resolved) {
        // #6601: no session file resolved. Current claude's INTERACTIVE TUI
        // writes no ~/.claude/sessions/<pid>.json at all, so the file probe
        // never resolves and the caller used to burn the full warmup/turn
        // ceiling then "write anyway" (the degraded path). Fall back to PTY
        // OUTPUT QUIESCENCE: once claude has rendered on this spawn and output
        // has been quiet for READY_QUIESCENCE_MS, the composer's render burst has
        // settled and it is ready for input. Validated live (cold ready ~1.1s,
        // between-turn redraw sub-second). The file path below is UNCHANGED for
        // -p / claude-desktop / any version that DOES write a file; the
        // warmup/turn ceilings still backstop a genuinely-stuck TUI, and the
        // auth-failure scan (poll loop, above this) still runs first so a
        // logged-out banner can't be mistaken for a settled composer.
        return this._sawFirstOutput &&
          (this._nowMonotonic() - this._lastOutputMs) >= ClaudeTuiSession.READY_QUIESCENCE_MS
      }
      // A matching file was resolved → we have this session's readiness signal.
      sawStatus = true
      const status = typeof resolved.data.status === 'string' ? resolved.data.status : null
      // Ready = a status is present and it's not 'busy' (versions that still
      // write status keep between-turn gating), OR the file exists with no
      // status field at all (current claude — existence IS the ready signal).
      return status === null ? true : status !== 'busy'
    }
    while (this._nowMonotonic() - startMs < timeoutMs) {
      if (this._ptyExited) {
        this._lastProbeSawStatus = sawStatus
        return finish(false)
      }
      // #5321 (WP-4.1) — short-circuit the (up to 90s) warmup wait the moment
      // claude prints a logged-out / expired-login message, so start() can
      // surface AUTH_REQUIRED immediately instead of burning the full timeout
      // on a session that can never become ready. Warmup-only (opt-in) so
      // normal per-turn output is never scanned. #8223: FOOTER-ONLY — see
      // _scanOutputForLoginFooter for why a message banner here is history.
      if (detectAuthFailure && this._scanWarmupOutputForAuthFailure()) {
        this._authFailureDetected = true
        this._lastProbeSawStatus = sawStatus
        return finish(false)
      }
      if (checkReady()) {
        this._lastProbeSawStatus = sawStatus
        return finish(true)
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    const ready = checkReady()
    this._lastProbeSawStatus = sawStatus
    return finish(ready)
  }

  /**
   * #6601: reset the output-quiescence readiness state for a fresh (re)spawn —
   * clear the "saw first output" gate and re-stamp `_lastOutputMs` to now, so a
   * leftover `_lastOutputMs` from the prior process can't read as "ready" the
   * instant we respawn. The counterpart to `_appendToOutputTail` (which SETS
   * these). Extracted from `_spawnPty` so the guard is unit-testable without a
   * real PTY (#6604).
   */
  _resetQuiescenceForSpawn() {
    this._sawFirstOutput = false
    this._lastOutputMs = this._nowMonotonic()
  }

  /**
   * Append a PTY onData chunk to the recent-output tails (#3919).
   *
   * Maintains two tails:
   *   - `_outputTailRaw` — an UNSTRIPPED byte Buffer for the timeout hex
   *     dump (#4031), and the canonical source the readable tail is
   *     derived from.
   *   - `_outputTail` — an ANSI-stripped, human-readable string for inline
   *     error diagnostics and the auth-failure scan.
   *
   * #5325 (WP-5.3): the readable tail is derived by stripping ANSI from
   * the CONCATENATED raw buffer, NOT per-chunk. An escape sequence split
   * across two onData chunks (e.g. "\x1b[" arriving in one chunk, "0m" in
   * the next) survives a per-chunk strip and corrupts the tail; deriving
   * from the merged buffer strips the sequence once it's whole. We don't
   * visual-render the PTY, so the colors aren't useful. Strip pattern
   * covers CSI / OSC / SS3 / single-char terminal-mode codes (#4031).
   */
  _appendToOutputTail(data) {
    // #6601: output-quiescence readiness — stamp the recency of PTY output so
    // checkReady can detect a settled composer (see READY_QUIESCENCE_MS) when no
    // session file exists. Two cheap field writes on a hot (per-redraw) path.
    this._lastOutputMs = this._nowMonotonic()
    this._sawFirstOutput = true
    // #7881: output after a silent warmup — a slow start, now provably alive.
    if (this._startupNoOutput) {
      if (this._spawnInFlight) this._startupNoOutput = false // the spawn caller declares ready
      else this._declareReadyAfterSilentStart()
    }
    const rawStr = String(data)
    // #9241: the first assistant line on the screen is the earliest sign claude began
    // answering, and for a text-only reply it is the ONLY one until the Stop hook (no
    // PreToolUse fires, and the text reaches `emit` as a stream_delta at the end).
    // Claude Code prefixes assistant text and tool lines with a platform-dependent glyph:
    // its own `macos ? '\u23FA' : '\u25CF'` (U+23FA on macOS, U+25CF on every other
    // platform), so BOTH are accepted. U+25CF also appears elsewhere in its UI, but an
    // over-match only suppresses the marker, never mints it over visible text (fail-safe).
    // DEPENDENCY: if a Claude Code release changes either glyph, a Stop over visible text
    // can again be marked "stopped before a reply" (the marker errs toward showing).
    // Armed only once this turn's prompt has been written (`_markPromptWritten`), so the
    // echo of the prompt and the previous turn's screen do not count; a redraw that
    // re-prints an older glyph line after that only suppresses the marker (fail-safe).
    if (this._replyGlyphWatch && this._isBusy && REPLY_GLYPH_RE.test(rawStr)) {
      this._replyGlyphWatch = false
      this._noteTurnOutput()
    }
    const chunk = Buffer.from(rawStr, 'utf8')
    // #5794/#5809: monotonic total — never capped, so the nudge's progress check
    // works even when _outputTail is pinned at PTY_TAIL_BYTES.
    this._totalOutputBytes += chunk.length
    const merged = this._outputTailRaw.length === 0
      ? chunk
      : Buffer.concat([this._outputTailRaw, chunk])
    if (merged.length > ClaudeTuiSession.PTY_TAIL_BYTES) this._tailTruncated = true
    this._outputTailRaw = merged.length > ClaudeTuiSession.PTY_TAIL_BYTES
      ? merged.subarray(-ClaudeTuiSession.PTY_TAIL_BYTES)
      : merged
    this._outputTail = this._outputTailRaw
      .toString('utf8')
      .replace(ANSI_STRIP, '')
      .slice(-ClaudeTuiSession.PTY_TAIL_BYTES)
  }

  /**
   * #5835 Phase 1: feed the live remote-viewer mirror. Appends a raw PTY chunk
   * (ANSI intact — the viewer xterm renders it) to the coalescing buffer and
   * arms a single flush timer if one isn't already pending. The bytes are NOT
   * stripped or transformed: faithful reproduction is the whole point.
   */
  _feedTerminalMirror(data) {
    // #5837: skip ALL coalescer work when nobody is subscribed to this session's
    // mirror. This is the common case (the Output tab is closed), and onData fires
    // very frequently — gating here saves the per-redraw string concat + timer +
    // session_event for the whole life of an unwatched session.
    if (!this._terminalMirrorActive) return
    this._mirrorBuffer += String(data)
    if (this._mirrorTimer) return
    this._mirrorTimer = setTimeout(() => this._flushTerminalMirror(), ClaudeTuiSession.MIRROR_FLUSH_MS)
    // Don't keep the event loop alive for a mirror flush — teardown clears it.
    if (typeof this._mirrorTimer.unref === 'function') this._mirrorTimer.unref()
  }

  /**
   * #8254: put the tracked PTY size back at the default if it is below
   * CLAUDE_TUI_PTY_MIN_SIZE. Called just before each spawn (first start and every
   * respawn). resizeTerminal clamps, so this only fires for a size written some
   * other way; the point is that no spawn ever starts at a grid that wraps
   * claude's output into fragments the recovery classifiers cannot match.
   */
  _applySpawnSizeFloor() {
    if (this._ptyCols >= CLAUDE_TUI_PTY_MIN_SIZE.cols && this._ptyRows >= CLAUDE_TUI_PTY_MIN_SIZE.rows) return
    this._ptyCols = CLAUDE_TUI_PTY_SIZE.cols
    this._ptyRows = CLAUDE_TUI_PTY_SIZE.rows
  }

  /**
   * #5837: turn the live mirror coalescer on/off based on whether any client is
   * subscribed to this session's terminal. WsServer calls this when the
   * terminal-subscriber count crosses 0↔1. When turning OFF, drop any pending
   * buffer/timer (nobody is watching, so a trailing flush is pure waste) — this
   * reuses the same teardown as _clearTerminalMirror.
   */
  setTerminalMirrorActive(active) {
    const next = !!active
    if (next === this._terminalMirrorActive) return
    this._terminalMirrorActive = next
    if (!next) {
      this._clearTerminalMirror()
      // #8254: the last viewer has left, so the size it chose has no owner. Put
      // the PTY back at the default — the grid the recovery classifiers were
      // written against — instead of leaving it wherever that viewer last sized
      // it. A returning viewer measures its pane again and asks for what it needs.
      this.resizeTerminal(CLAUDE_TUI_PTY_SIZE.cols, CLAUDE_TUI_PTY_SIZE.rows)
    }
  }

  /**
   * Emit the coalesced mirror buffer as one `terminal_output` event and reset.
   * No-op when the buffer is empty (e.g. a stray flush after teardown).
   */
  _flushTerminalMirror() {
    this._mirrorTimer = null
    const data = this._mirrorBuffer
    if (!data) return
    this._mirrorBuffer = ''
    this.emit('terminal_output', { data })
  }

  /**
   * #5835 Phase 2: the live PTY's current grid size, for a newly-subscribing
   * viewer to letterbox to (and for tests). Always reflects the last applied
   * resize, or the spawn default before any resize.
   * @returns {{cols: number, rows: number}}
   */
  getTerminalSize() {
    return { cols: this._ptyCols, rows: this._ptyRows }
  }

  /**
   * #5835 Phase 2: resize the live PTY (the remote-viewer mirror). Clamps to the
   * same bounds the protocol schema enforces so a bad caller can't throw inside
   * node-pty, records the size so it survives a respawn, and applies it to the
   * running PTY when one exists (a resize requested before/after the PTY is alive
   * still updates the tracked size, taking effect on the next spawn). The real
   * TUI redraws at the new size; those bytes flow out through the normal mirror.
   *
   * #8254: the floor is CLAUDE_TUI_PTY_MIN_SIZE (80x24), not 1x1. A viewer that
   * measured a collapsed or hidden pane asked for 10x6 in the field; at that grid
   * claude wraps a few characters per line and the screen-reading recovery
   * classifiers (#7847 unknown-resume, #8223 logged-out) never see their banner.
   * A too-small request is clamped UP rather than refused, so a legitimately
   * narrow viewer still gets the nearest sane grid and letterboxes to it.
   * @returns {{cols: number, rows: number}|null} the applied size, or null if the
   *   request was a no-op (unchanged) so the caller can skip a redundant broadcast.
   */
  resizeTerminal(cols, rows) {
    const c = Math.max(CLAUDE_TUI_PTY_MIN_SIZE.cols, Math.min(1000, Math.floor(Number(cols))))
    const r = Math.max(CLAUDE_TUI_PTY_MIN_SIZE.rows, Math.min(1000, Math.floor(Number(rows))))
    // Load-bearing guard: NaN (e.g. resizeTerminal('x', 'y')) survives
    // Math.floor/min/max unchanged, so the clamp above does NOT guarantee
    // finiteness — without this a NaN would reach _term.resize. Don't remove.
    if (!Number.isFinite(c) || !Number.isFinite(r)) return null
    if (c === this._ptyCols && r === this._ptyRows) return null
    this._ptyCols = c
    this._ptyRows = r
    if (this._term && !this._ptyExited) {
      try {
        this._term.resize(c, r)
      } catch (err) {
        // A resize race against PTY teardown shouldn't crash the daemon; the
        // tracked size still applies on the next spawn.
        log.warn(`claude-tui resize failed (${c}x${r}): ${err?.message || err}`)
      }
    }
    // Tell subscribed viewers the new authoritative size (ws-forwarding routes
    // this to terminal subscribers as `terminal_size`), so observers re-letterbox
    // and the requesting primary renders the confirmed grid.
    this.emit('terminal_resize', { cols: c, rows: r })
    return { cols: c, rows: r }
  }

  /**
   * #6313: force the live PTY to repaint by toggling the grid width one column and
   * back. Each resize sends SIGWINCH, so the real TUI redraws its canvas (and a
   * shell prompt redraws its current line). This is the only recovery for the
   * stateless raw-byte mirror after a WS-backpressure-dropped frame desyncs the
   * xterm grid — there is no app-level snapshot to replay. The width is restored,
   * so the authoritative size is unchanged. No-op (false) when there is no live
   * PTY. Caveat: a process that ignores SIGWINCH won't repaint.
   * @returns {boolean} whether a repaint was driven against a live PTY.
   */
  forceTerminalRepaint() {
    if (!this._term || this._ptyExited) return false
    const { cols, rows } = this.getTerminalSize()
    // Toggle to a definitely-different width (cols-1, or cols+1 when at the
    // CLAUDE_TUI_PTY_MIN_SIZE floor, which resizeTerminal would clamp back to the
    // same width) then restore — each resizeTerminal call changes the width so
    // neither hits its unchanged-size no-op guard, and the original grid is restored.
    const toggleCols = cols > CLAUDE_TUI_PTY_MIN_SIZE.cols ? cols - 1 : cols + 1
    this.resizeTerminal(toggleCols, rows)
    this.resizeTerminal(cols, rows)
    return true
  }

  /**
   * #5835 Phase 3: write raw client keystrokes to the live PTY — true remote
   * control (the read-only mirror becomes interactive). Bytes are written AS-IS:
   * no prompt throttle (interactive keys arrive naturally paced over the wire;
   * the throttle exists only for bulk programmatic prompts) and no transform
   * (faithful remote keyboard, including control bytes like \x03 / escape seqs).
   * The handler enforces authority (bound session + primary-ownership gate); this
   * just writes. An explicit native connection additionally stays closed until
   * this PTY spawn's fresh effective-route marker passes. No-op (returns false)
   * when there is no live or route-verified PTY.
   * @returns {boolean} true if the bytes were written to a live PTY.
   */
  writeTerminalInput(data) {
    if (typeof data !== 'string' || data.length === 0) return false
    if (!this._term || this._ptyExited || this._destroying) return false
    if (this._connectionAuthRoute === 'native' && !this._nativeRouteVerifiedForSpawn) return false
    // #7881: kernel echo of keys typed into a wedged child would count as output
    // and falsely declare ready, so a silent child takes no terminal input.
    // The refusal is the existing `false` return (callers report not-written);
    // the coded STARTUP_NO_OUTPUT error was already emitted once at startup, and
    // re-emitting per keystroke would flood clients.
    if (this._startupNoOutput) return false
    try {
      this._term.write(data)
      this._lastTerminalInputMs = this._nowMonotonic()
      return true
    } catch (err) {
      log.warn(`claude-tui terminal input write failed: ${err?.message || err}`)
      return false
    }
  }

  /**
   * Drop any pending mirror flush + buffered bytes. Called on teardown so a
   * dead PTY's leftover frame never broadcasts and no timer leaks.
   */
  _clearTerminalMirror() {
    if (this._mirrorTimer) {
      clearTimeout(this._mirrorTimer)
      this._mirrorTimer = null
    }
    this._mirrorBuffer = ''
  }

  /**
   * Dump the trailing bytes of the UNSTRIPPED PTY tail as a hex+ASCII
   * block for a log line (#4031). Called on readiness timeout or any
   * other diagnostic surface where seeing what claude actually wrote —
   * including escape/control sequences — saves a debugging round-trip.
   * Public-ish (single underscore) so tests can assert on the format
   * without re-implementing it.
   *
   * Sourced from `_outputTailRaw` rather than the ANSI-stripped tail so
   * 0x1b / OSC / SS3 bytes land in the log; the stripped variant would
   * hide the very bytes the diagnostic exists to surface (#4031 review).
   */
  _outputTailHexDump() {
    // Cap at PTY_TAIL_DIAGNOSTIC_BYTES so logs stay bounded while still
    // showing enough context to identify a TUI-rendered error inline.
    // The raw (un-stripped) buffer is used so escape/control bytes
    // survive into the diagnostic — sourcing from the stripped tail
    // would hide the very bytes we want to see (#4031 review).
    //
    // #5322 (WP-4.2, security) — redact token-shaped runs BEFORE hex-encoding so
    // a pasted/echoed OAuth token can't leak via the dump's hex AND ASCII
    // columns. The redact runs on a latin1 (binary) round-trip, which preserves
    // every byte 0–255 losslessly (so 0x1b / OSC / SS3 escape bytes still land
    // in the dump); redactSensitive only rewrites the ASCII token runs.
    // #5358: redactSensitivePreservingEscapes is used ALONE (NOT layered after
    // redactSensitive). It must see the ORIGINAL bytes to reassemble a token the
    // TUI split with a mid-token escape: running redactSensitive first would
    // partially redact a marker-prefixed split token (e.g. `token=sk-ant-AAAA`
    // → `token= [REDACTED]`), consuming the marker so the escape-aware pass can
    // no longer detect the run — and the tail after the escape would LEAK. This
    // pass covers the contiguous case too (same patterns, incl. Bearer / JWT /
    // key=value), scrubbing token chars to 'X' while preserving the escape bytes
    // the dump exists to show.
    const latin1 = this._outputTailRaw.toString('latin1')
    const redacted = Buffer.from(redactSensitivePreservingEscapes(latin1), 'latin1')
    return formatHexDump(redacted, ClaudeTuiSession.PTY_TAIL_DIAGNOSTIC_BYTES)
  }

  /**
   * Log-facing variant of the PTY tail dump. By default only the byte length
   * is logged: even a hex preview would retain recoverable prompt/answer text.
   * CHROXY_DEBUG_PTY_TAIL=1 is an explicit operator debug switch, OFF by default.
   * It enables the full token-redacted hex dump, which still contains ordinary
   * terminal content (including prompts and answers). Every log call site for
   * this dump routes through here; `_outputTailHexDump()` retains its behavior.
   */
  _outputTailLogDump() {
    if (process.env.CHROXY_DEBUG_PTY_TAIL === '1') return this._outputTailHexDump()
    return `${this._outputTailRaw.length} bytes (content omitted; set CHROXY_DEBUG_PTY_TAIL=1 for full dump)`
  }

  /**
   * #5321 (WP-4.1) — classify the ANSI-stripped PTY tail as a subscription-auth
   * failure (logged out / expired login). Returns true when claude's output
   * matches an AUTH_FAILURE_PATTERNS entry. TURN-time only: it takes the text to
   * scan as a REQUIRED argument (#8223) — warmup uses `_scanOutputForLoginFooter`,
   * and production passes THIS turn's output via `_scanTurnOutputForAuthFailure`.
   * There is deliberately no whole-tail default: a bare call would scan the 4KB
   * tail, which a `--resume` fills with re-rendered history, and a bare call now
   * simply matches nothing. Those texts CAN contain rendered response text, so the
   * false-positive defence lives in the patterns themselves: each requires claude's `/login` / `claude login` remediation
   * command token, which a model merely *discussing* authentication won't emit.
   *
   * #8223: also matches the SAME banner with all whitespace removed
   * (AUTH_FAILURE_COMPACT_PATTERNS). `ANSI_STRIP` deletes the cursor-move
   * sequences claude uses to space words and rows, and replaces them with
   * nothing, so a banner or footer painted at a narrow PTY arrives as
   * "Pleaserun/login" / "Notloggedin·Run/login" and the space-requiring
   * patterns miss it.
   */
  _scanOutputForAuthFailure(tail) {
    if (!tail) return false
    // Collapse whitespace (the TUI wraps/box-pads the banner with newlines +
    // spaces) so a line-wrapped "Please run\n  /login" still matches.
    const normalized = tail.replace(/\s+/g, ' ')
    if (AUTH_FAILURE_PATTERNS.some((re) => re.test(normalized))) return true
    const compact = tail.replace(/\s+/g, '')
    return AUTH_FAILURE_COMPACT_PATTERNS.some((re) => re.test(compact))
  }

  /**
   * #8223 — the matcher WARMUP uses: claude's FOOTER status line ("Not logged
   * in · Run /login") and nothing else. A message banner (`Please run /login`,
   * `Login expired · …`, `Not logged in · Please run /login`) during warmup can
   * only be history that `claude --resume` re-rendered — no prompt has run on a
   * fresh spawn — so matching it refused every restore of a session whose last
   * turn hit an auth failure, even after the user had logged in again. See
   * AUTH_FAILURE_FOOTER_PATTERNS for the measurements and the full argument.
   * Used by the warmup loop, the post-timeout fallback, start()'s post-warmup
   * re-scan, and the no-turn PTY-death path in `_onPtyGone`; every TURN-time
   * caller uses `_scanTurnOutputForAuthFailure` instead.
   */
  _scanOutputForLoginFooter(tail = this._outputTail || '') {
    if (!tail) return false
    const normalized = tail.replace(/\s+/g, ' ')
    if (AUTH_FAILURE_FOOTER_PATTERNS.some((re) => re.test(normalized))) return true
    const compact = tail.replace(/\s+/g, '')
    return AUTH_FAILURE_FOOTER_COMPACT_PATTERNS.some((re) => re.test(compact))
  }

  /**
   * #8223 — the warmup-phase auth check every pre-turn scan site goes through
   * (`_waitForPrompt`'s detectAuthFailure loop, `_spawnPty`'s post-timeout
   * fallback, `start()`'s post-warmup re-scan, `_onPtyGone`'s no-turn scan):
   * `_scanOutputForLoginFooter`, UNLESS the pre-spawn probe positively answered
   * `loggedIn: true`.
   *
   * Why skipping loses nothing there: claude paints the footer at startup only
   * when it holds no usable credentials, and then `claude auth status` says
   * `loggedIn: false` and the probe has already refused. For an EXPIRED token the
   * probe says `true` but claude paints no footer at startup (measured: nothing in
   * 12s). So after a positive probe a footer during warmup can only be re-rendered
   * history — a resumed conversation that merely QUOTES "Not logged in · Run
   * /login", as a session about this very issue would — and matching it would
   * refuse every restore of that session. An inconclusive probe ('unknown': every
   * fail-open path, the native route, probe not run) keeps the footer scan as the
   * backstop. The outcome is recorded once and kept across respawns; a login state
   * that changes later in the session's life is caught by the turn-time paths
   * (`_scanTurnOutputForAuthFailure`, the transcript fast path), which this does
   * not touch.
   */
  _scanWarmupOutputForAuthFailure() {
    if (this._loginProbeOutcome === 'logged_in') return false
    return this._scanOutputForLoginFooter()
  }

  /**
   * #8223 — record where this turn's PTY output begins, so a turn-time scan can
   * ignore everything older. Called at turn start, before the prompt is written.
   */
  _markTurnOutputStart() {
    this._turnOutputStartBytes = this._totalOutputBytes
    this._turnStartedOnThisPty = true // #8441
    this._limitScanFromBytes = this._totalOutputBytes // #8454
    this._lastTurnStopped = false
    this._replyGlyphWatch = false // #9241: armed again by _markPromptWritten
  }

  /**
   * #8454 — the prompt has been written. The terminal echoes what is typed, so
   * the bytes since `_markTurnOutputStart` include the user's own prompt, and a
   * prompt that pastes a limit sentence would classify as claude's. The limit
   * scans start here instead. (The auth scans keep the turn-start boundary: their
   * tests, and the real banner, can arrive while the prompt is still being typed.)
   */
  _markPromptWritten() {
    this._limitScanFromBytes = this._totalOutputBytes
    this._replyGlyphWatch = true // #9241: see _appendToOutputTail
  }

  /**
   * #8454 — the turn just ended (every path: success, error, watchdog teardown).
   * Whatever claude printed up to here belongs to that turn, whose outcome was
   * already reported, so an idle exit afterwards must not classify it again.
   */
  _markTurnOutputEnd() {
    this._limitScanFromBytes = this._totalOutputBytes
  }

  /**
   * Empty the output tails for a fresh PTY (every spawn after the constructor's
   * own initial state). #8441: also forgets that a turn ran, because
   * `_turnOutputStartBytes` spans respawns and would otherwise point the
   * turn-scoped scan at the whole new PTY's output, re-rendered history included.
   */
  _resetOutputForSpawn() {
    this._outputTail = ''
    this._outputTailRaw = Buffer.alloc(0)
    this._tailTruncated = false // #8401
    this._turnStartedOnThisPty = false // #8441
    // #8454: `_limitScanFromBytes` / `_lastTurnStopped` need no reset: both are read
    // only behind `_turnStartedOnThisPty`, and the next turn's mark rewrites them.
  }

  /**
   * #8223 — ANSI-stripped text of ONLY the PTY bytes produced since the turn
   * began: the last `min(_totalOutputBytes - start, _outputTailRaw.length)` bytes
   * of the raw tail, stripped the same way `_appendToOutputTail` strips it. Zero
   * new bytes is '' (no match). Slicing the raw bytes can start mid-escape-
   * sequence or mid-character; that leaves a little junk at the very start of the
   * slice, which cannot form a match, so it is accepted rather than avoided.
   * `_totalOutputBytes` never resets (not even on a respawn, which does empty the
   * tail), so a PTY replaced mid-turn only shortens the slice via the `min`.
   */
  _outputSinceTurnStart() {
    return this._outputSinceBytes(this._turnOutputStartBytes)
  }

  /**
   * #8454 — what claude printed when no turn is in flight and it then died: only
   * the output after the last turn ENDED (or, if none did, after its prompt was
   * written). Null (nothing to classify) before any turn ran on this PTY
   * (re-rendered `--resume` history, #8441) and after a turn that ended on a Stop:
   * that turn succeeded, so its output, which may quote a limit sentence, cannot
   * be why claude died, and a redraw after the Stop (a terminal resize repaints
   * the screen) must not revive it. A turn that ended without a Stop already
   * reported its failure (a limit included), so only text printed after that
   * report counts, not the text that was reported.
   * @returns {string|null}
   */
  _outputForIdleExit() {
    if (!this._turnStartedOnThisPty || this._lastTurnStopped) return null
    return this._outputSinceBytes(this._limitScanFromBytes)
  }

  _outputSinceBytes(startBytes) {
    const fresh = this._totalOutputBytes - startBytes
    if (!(fresh > 0)) return ''
    const raw = this._outputTailRaw
    if (!raw || raw.length === 0) return ''
    return raw
      .subarray(-Math.min(fresh, raw.length))
      .toString('utf8')
      .replace(ANSI_STRIP, '')
  }

  /**
   * #8223 — the TURN-time auth classifier: the full pattern set (banner, footer,
   * compact forms) over only this turn's output. Used by the stall and
   * first-output handlers so history re-rendered by a `--resume` — still in the
   * 4KB tail shortly afterwards — cannot turn an ordinary stall into AUTH_REQUIRED.
   */
  _scanTurnOutputForAuthFailure() {
    return this._scanOutputForAuthFailure(this._outputSinceTurnStart())
  }

  /**
   * #5417 — classify the ANSI-stripped PTY tail as a "--resume id unknown"
   * failure. The PTY merges stdout+stderr, so the same diagnostics
   * CliSession's stderr classifier pins ("No conversation found with session
   * ID …" — RESUME_UNKNOWN_STDERR_PATTERNS in cli-session.js, #4929/#4950)
   * land in `_outputTail` when claude rejects a `--resume <id>` and exits
   * during warmup. `_outputTail` is reset at the top of every _spawnPty, so a
   * match always describes the MOST RECENT death, never a stale prior
   * attempt.
   *
   * Matching is PER LINE plus adjacent-line pairs — NOT one collapsed blob.
   * CliSession's classifier tests each stderr line separately, which bounds
   * the `.*` in the #4950 co-occurrence patterns (e.g.
   * `/(fail|error|…).*resum(e|ing).*(session|conversation|\bid\b)/i`) to a
   * single line. Collapsing the whole 4KB tail into one string would let
   * those patterns match "error" + "resume" + "session" scattered across
   * UNRELATED lines — and a `--resume` warmup re-renders the restored
   * transcript into the tail, so ordinary conversation content (the exact
   * large-but-present-conversation crash this gate exists to protect) could
   * false-positive and abandon a real conversation id. Joining each adjacent
   * line pair (whitespace-collapsed, mirroring _scanOutputForAuthFailure's
   * normalization) still catches a rejection the TUI wrapped/box-padded
   * across one rendered line break, while keeping the match window ≤ two
   * lines instead of the whole tail. A second, narrower pass handles
   * cursor-wrapped output whose spaces were dropped (#7847): a
   * whitespace-compacted window of up to 10 lines must contain the full
   * canonical phrase AND a session UUID. Consulted by _scheduleRespawn at the
   * respawn cap to decide retry-FRESH eligibility. The tail is only SCANNED
   * here, never logged — every diagnostic surface keeps routing through the
   * redaction helpers (_outputTailDiagnostic / _outputTailHexDump,
   * #5322/#5358).
   */
  _scanOutputForUnknownResume() {
    const tail = this._outputTail || ''
    if (!tail) return false
    const lines = tail
      .split(/[\r\n]+/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    if (lines.length === 0) return false
    const candidates = lines.slice()
    for (let i = 0; i + 1 < lines.length; i++) candidates.push(`${lines[i]} ${lines[i + 1]}`)
    if (stderrIndicatesUnknownResume(candidates)) return true
    // #7847: cursor-wrapped fragments with the inter-word spaces removed.
    return stderrIndicatesUnknownResumeCompacted(lines)
  }

  async sendMessage(prompt, attachments, sendOptions = {}) {
    // #9958: a `/model <id>` that reaches here (not through the input handler)
    // would switch the TUI's own model only. Refused before the turn starts or
    // a byte is written. The text checked is what the PTY writer will put on the
    // wire (`ptyWireText`: its control-byte stripping can join `/model\r opus`
    // into a command) and, with attachments, followed by the one-line attachment
    // suffix that is appended to it (`/model [I attached ...]`).
    const wireText = ptyWireText(typeof prompt === 'string' ? prompt + (attachments?.length ? ' [attachments]' : '') : '')
    if (this._refuseMismatchedModelCommand(prompt, sendOptions, { transformed: wireText })) {
      return { ok: false, reason: 'model_command_refused' }
    }
    // #5800: these two guards signal failure to callers via a typed result
    // ({ ok: false, reason }) IN ADDITION to the legacy emit('error', ...).
    // The emit is unchanged (existing error surfacing relies on it); the
    // typed return lets a caller (e.g. the multi-select reinject path in
    // form-driver.js) observe the failure via the call result instead of
    // mirroring these host internals from the outside. The happy path
    // returns undefined as before — callers branch only on the failure
    // shape. input-handlers.js (the non-reinject caller) ignores the
    // resolved value entirely; it only attaches a defensive .catch, which a
    // resolved typed object never trips.
    //
    // #8038: revive a session parked on a latched spawn refusal BEFORE
    // deciding anything else about this input — a PTY-death respawn the gate
    // rejected (the TUI respawns only when its PTY dies) leaves `_spawnRefusal`
    // set and no PTY alive, and nothing else will retry the gate until a user
    // asks for more work (mirrors CliSession's `_restartAfterStop` revival).
    // Skip the retry when a respawn is already in flight or scheduled (it
    // owns the next verdict) or the session is tearing down.
    if (this._spawnRefusal && !this._respawning && !this._respawnScheduled && !this._destroying) {
      await this._respawnPty()
    }
    if (this._spawnRefusal) {
      // Still latched — the retry above either didn't run (already in
      // flight/scheduled/destroying) or ran and the gate refused again.
      // Reject THIS input with the coded admission rather than proceeding
      // into a turn with no live PTY. `_respawnPty` already emitted the
      // coded `error` event for this verdict, so no second emit here.
      reportInputAdmission(sendOptions, spawnRefusalAdmission(this._spawnRefusal))
      return { ok: false, reason: 'spawn_refused' }
    }
    if (this._isBusy) {
      this.emit('error', { message: 'Already processing a message' })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'busy', message: 'The provider is already processing a message.',
      })
      return { ok: false, reason: 'busy' }
    }
    if (!this._processReady || !this._term || this._ptyExited) {
      // #7881: a session still waiting on a silent child says so, with the code.
      // The full diagnostic (cwd, privacy-folder hint) was shown once at startup;
      // the refusal says only what happened to THIS message, so it does not
      // repeat that paragraph for every send.
      const silent = this._startupNoOutput && !!this._term && !this._ptyExited
      const refusal = silent ? STARTUP_NO_OUTPUT_REFUSAL : null
      this.emit('error', silent
        ? { code: STARTUP_NO_OUTPUT_CODE, message: refusal }
        : { message: 'Session not started or PTY no longer alive' })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: silent ? STARTUP_NO_OUTPUT_CODE : 'not_runnable',
        message: silent ? refusal : 'The provider session is not ready to accept input.',
      })
      return { ok: false, reason: 'not_runnable' }
    }

    this._isBusy = true
    this._messageCounter += 1
    const messageId = `${this._messageIdPrefix}-${this._messageCounter}`
    this._currentMessageId = messageId
    const startedAt = this._nowMonotonic()
    this._activeTurn = { messageId, startedAt, aborted: false, synthSeq: 0 }
    // Wedge instrumentation (#4678 follow-up): entry log for grep'ing
    // every turn from chroxy.log. Per-stage timings + completion get
    // accumulated on _activeTurn and emitted in the summary line at
    // turn finish (success or error). Together they let us reconstruct
    // where the wedge actually sits without re-instrumenting the file.
    // #4792: prefer the session-bound logger so the entry routes to the
    // correct bound dashboard client. Falls back to module-level `log`
    // only if start() hasn't run (defensive — sendMessage on an unstarted
    // session is a misuse, but the fallback keeps the diagnostic alive).
    ;(this._log || log).info(`sendMessage start (msg=${messageId} sessionId=${this._sessionId} bytes=${Buffer.byteLength(prompt || '', 'utf8')} attachments=${attachments?.length || 0})`)

    // #4012: TUI can't accept inline multimodal blocks the way SDK/CLI
    // do, but it CAN read files via the Read tool. Materialize each
    // attachment under the per-session sink dir and append a structured
    // suffix to the prompt naming each file. Pre-fix, attachments were
    // dropped on the floor (the `_attachments` underscore was load-
    // bearing). Failure here is non-fatal: we log and proceed with the
    // unaugmented prompt so a write-fault doesn't lose the user's text.
    let promptToSend = prompt
    if (attachments?.length && this._sinkDir) {
      try {
        const baseDir = join(this._sinkDir, 'attachments')
        // #4022: record the per-turn dir up-front so cleanup runs on
        // every exit path (success, abort, hard timeout, PTY exit
        // mid-turn). materializeAttachments() creates the dir before it
        // decides whether any individual attachment is salvageable, so
        // even an "all skipped" outcome (every att.data invalid → files
        // returns []) leaves the empty dir on disk. If we only recorded
        // attachmentsDir when the suffix was truthy, that empty dir
        // would leak until destroy() rmSync'd the whole sinkDir — fine
        // for short sessions, an on-disk drip for long-lived ones.
        this._activeTurn.attachmentsDir = join(baseDir, messageId)
        const files = materializeAttachments(attachments, baseDir, messageId)
        const suffixResult = buildAttachmentsPromptSuffix(files)
        if (suffixResult.suffix) {
          promptToSend = (prompt || '') + suffixResult.suffix
          log.info(`TUI attachments materialized (msg=${messageId} count=${files.length} dir=${this._activeTurn.attachmentsDir})`)
          // #4026: cap-firing diagnostic. The whole point of
          // MAX_ATTACHMENT_SUFFIX_BYTES is to catch pathological path-
          // generation regressions (deterministic hashes, deeper base
          // dirs) before users hit the PTY's silent ~4KB truncation —
          // a quiet truncation here defeats the cap's purpose. Two
          // distinct warn lines so ops can grep for either degradation:
          //   - regular truncation: some files dropped from the list
          //   - bareFallback: even one entry exceeded the cap (worst)
          // #4792: same session-scoped logger fallback as sendMessage start.
          const slog = this._log || log
          if (suffixResult.bareFallback) {
            slog.warn(`TUI attachment suffix bare-fallback fired (msg=${messageId} count=${files.length} cap=${suffixResult.cap}B) — all file paths omitted from prompt suffix; agent will only see the size-cap marker. Pathological path-generation regression?`)
          } else if (suffixResult.truncated) {
            slog.warn(`TUI attachment suffix truncated (msg=${messageId} suffixBytes=${suffixResult.byteLength} cap=${suffixResult.cap}B omitted=${suffixResult.omitted} of=${files.length})`)
          }
        }
      } catch (err) {
        log.warn(`TUI attachment materialization failed (msg=${messageId}): ${err.message} — sending prompt without attachments`)
      }
    }

    // #4010: fire stream_start the moment the turn begins, not after the
    // Stop hook arrives. This is the only signal the dashboard has for
    // `agent_busy` (event-normalizer.js:62-66 synthesizes it from
    // stream_start). Pre-fix, stream_start was deferred until the response
    // came back as one burst — fine on a normal 10-30s turn, but if the
    // TUI stalls (claude not yet at the prompt when our bytes arrive),
    // stream_start NEVER fires, the dashboard thinks the session is idle
    // even though _isBusy=true, so the Send button doesn't toggle to Stop
    // and the user has no UI escape hatch from a stuck session.
    this.emit('stream_start', { messageId })

    // #4014/#4040: wait for the TUI to report status=idle before writing.
    // Between turns the TUI flips back to idle after the Stop hook fires
    // (it must — claude updates its own session file on every transition,
    // and `claude ps` relies on the same field). If our bytes arrive
    // mid-busy the keystrokes get dropped or queued behind the in-flight
    // turn. On the first turn this also catches the case where
    // _spawnPty's warmup window expired before claude wrote idle. We
    // still write if the probe misses — a transient FS race shouldn't
    // refuse to deliver the prompt.
    const ready = await this._waitForPrompt(ClaudeTuiSession.TURN_PROMPT_WAIT_MAX_MS)
    if (!ready && !this._ptyExited) {
      ;(this._log || log).warn(
        `TUI session file not at status=idle before turn (msg=${messageId})${this._degradedProbeSuffix()} — writing anyway\n` +
        `_outputTail dump:\n${this._outputTailLogDump()}`,
      )
    }
    if (this._ptyExited) {
      const code = this._ptyExitInfo?.exitCode
      const signal = this._ptyExitInfo?.signal
      this._logPtyDiagnostic(`Claude PTY exited before prompt write (code=${code}${signal ? ` signal=${signal}` : ''})`)
      this._finishTurnError(PTY_EXITED_BEFORE_PROMPT_MESSAGE, messageId)
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'pty_exited', message: 'The provider terminal exited before the prompt was written.',
      })
      // #5813: return the typed failure (like the up-front busy/not_runnable
      // guards) so callers that key off `result.ok === false` — e.g. the reinject
      // stop-and-wait watch-close in form-driver.js — don't have to rely on
      // _finishTurnError's side-effect to know the turn never started.
      return { ok: false, reason: 'pty_exited' }
    }
    // If the user clicked Stop during the probe wait, interrupt() has
    // already written Ctrl-C to the PTY and marked the turn aborted.
    // Writing the prompt now would queue it behind the cancel and either
    // execute against a half-reset TUI or silently desync busy state
    // (server clears busy via _finishTurnError below, but the TUI might
    // still process the bytes once it returns to prompt). Bail cleanly.
    // The waits above (a respawn, the idle probe) can outlast the connection that
    // sent this input; do not write a prompt for one that is no longer authorized.
    if (!stillAuthorized(sendOptions.isAuthorized)) {
      this._logPtyDiagnostic('sending connection no longer authorized; prompt not written', 'info')
      this._finishTurnStopped(messageId)
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: false,
        reason: 'connection_not_authorized', message: 'The sending connection is no longer authorized; the input was not dispatched.',
      })
      return { ok: false, reason: 'not_authorized' }
    }
    if (this._activeTurn?.aborted) {
      this._logPtyDiagnostic('turn aborted before prompt write', 'info')
      this._finishTurnStopped(messageId)
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'aborted', message: 'The turn was aborted before the prompt was written.',
      })
      return { ok: false, reason: 'aborted' } // #5813: typed failure
    }

    // #4732: reset the per-turn pre-first-output watchdog latch so the
    // upcoming `_armResultTimeout` call arms a fresh first-output timer
    // for this turn (the latch was set true when the PREVIOUS turn
    // consumed its first hook). Must happen BEFORE `_armResultTimeout`
    // below — that helper checks the latch.
    this._resetFirstOutputWatchdogForTurn()
    // #8223: baseline the transcript's auth-failure count BEFORE the prompt is
    // written, so a failure the prompt itself causes is always newer than it.
    this._beginAuthFailureWatchForTurn()
    // #7393: and the point in the transcript this turn's reasoning starts from.
    this._beginThinkingForTurn()
    // #8223: and the PTY-output boundary the turn-time auth scans start from.
    this._markTurnOutputStart()

    try {
      // #4269: claude TUI's paste detector triggers on byte-arrival rate,
      // not DEC mode 2004 — a single bulk write of the whole prompt is
      // collapsed into "[Pasted text #1 +N lines] paste again to expand"
      // and chroxy never confirms, hanging the turn silently. The
      // shared _writePtyTextThrottled() helper writes the text one char
      // at a time with PROMPT_CHAR_DELAY_MS between each so the bytes
      // look like typed input. The bracketed-paste-disable / re-enable
      // wrap is kept as defense-in-depth for any claude version that
      // DOES honor mode 2004; the throttle is what actually fixes the
      // bug. Same helper also serves respondToQuestion() (#4278).
      // `_writePtyTextThrottled` calls `onAbort` for THREE different reasons, and
      // only one of them is a Stop: the turn was aborted by `interrupt()`, the PTY
      // died under the write, or the prompt sanitised to nothing (a control- or
      // escape-only message). Only the first is a requested Stop (#8558); the
      // other two stay errors, so a dead PTY is not announced as a quiet Stop and
      // an empty prompt is not either. `abortCause` is read again below for the
      // typed admission result.
      let abortCause = null
      const completed = await this._writePtyTextThrottled(promptToSend, {
        onAbort: () => {
          if (this._activeTurn?.aborted) {
            abortCause = 'aborted'
            this._logPtyDiagnostic('turn aborted during prompt write', 'info')
            this._finishTurnStopped(messageId)
          } else if (this._ptyExited) {
            abortCause = 'pty_exited'
            this._finishTurnWithoutStopHook(messageId, this._nowMonotonic())
          } else {
            abortCause = 'prompt_empty'
            this._logPtyDiagnostic('prompt was empty after sanitising control characters; nothing written')
            this._finishTurnError(PROMPT_EMPTY_MESSAGE, messageId)
          }
        },
      })
      // #5813: typed failure. _writePtyTextThrottled returns false for an aborted
      // turn, a mid-write PTY exit AND a prompt that sanitised to nothing, so
      // report the actual cause (#5848 review) rather than always labelling it
      // 'aborted'. `abortCause` is what `onAbort` decided; the fallback covers a
      // write that returned false without calling it.
      if (!completed) {
        const reason = abortCause || (this._ptyExited ? 'pty_exited' : 'aborted')
        const messages = {
          pty_exited: 'The provider terminal exited before the prompt write completed.',
          prompt_empty: 'The prompt was empty after removing control characters, so nothing was written.',
          aborted: 'The turn was aborted before the prompt write completed.',
        }
        reportInputAdmission(sendOptions, {
          status: 'rejected', delivery: 'not_dispatched', retrySafe: true, reason,
          message: messages[reason],
        })
        return { ok: false, reason }
      }
    } catch (err) {
      this._finishTurnError(`Failed to write prompt to PTY: ${err.message}`, messageId)
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'write_failed', message: 'The provider terminal rejected the prompt write.',
      })
      return { ok: false, reason: 'write_failed' } // #5813: typed failure
    }

    // #8454: the usage-limit scans start after the terminal's echo of the prompt.
    this._markPromptWritten()
    reportInputAdmission(sendOptions, { status: 'accepted', delivery: 'dispatch_started' })

    // Arm soft + hard inactivity timers (#3920). Each new hook file the
    // poll loop drains re-arms both, so a long turn that's making
    // progress (tool calls firing, intermediate hooks) never trips them.
    // Soft fires once per silent stretch → inactivity_warning;
    // hard fires after the full window of silence → force-clear + error.
    this._armResultTimeout()

    // #5777/#5794: on the FIRST message of each (re)spawn, schedule the submit
    // nudge. A freshly-spawned TUI sometimes reports ready before its composer
    // accepts the trailing \r, so the prompt sits typed-but-unsent. If no hook
    // output arrives within the window, _scheduleFirstTurnSubmitNudge re-sends a
    // bare \r (a no-op on an already-submitted/empty composer, a submit on a
    // stuck one). Two gates keep the blast radius minimal:
    //   - #5794 (1): single-line only. A multi-line prompt takes the
    //     bracketed-paste path in _writePtyTextThrottled (its own `hasNewlines`
    //     check, mirrored here on the SAME promptToSend the write used), where a
    //     bare \r is interpreted as a newline-in-composition / can submit a
    //     partial paste — not a safe re-submit. Skip the nudge for that path.
    //   - #5794 (2): first-message-per-spawn, not lifetime-first. `_messageCounter`
    //     is monotonic and never reset, so the old `=== 1` gate left a post-respawn
    //     wedge un-nudged. The `_firstTurnNudgedForSpawn` latch (reset in
    //     _spawnPty) re-arms once per (re)spawn instead.
    const hasNewlines = /\r?\n/.test(promptToSend || '')
    if (!this._firstTurnNudgedForSpawn && !hasNewlines) {
      this._firstTurnNudgedForSpawn = true
      this._scheduleFirstTurnSubmitNudge(messageId)
    }

    // Poll the sink dir for new hook files. mktemp-named filenames make each
    // turn's Stop / Pre / Post events distinct from previous turns'; the
    // session-level _consumedFiles Set ensures we never re-process a file
    // that an earlier turn already handled.
    const HOOK_TIMEOUT_MS = this._hardTimeoutMs
    const pollStart = this._nowMonotonic()
    let stopPayload = null
    // Wedge instrumentation (#4678 follow-up): track loop progress so
    // a wedge that manifests as "stuck waiting for stop-hook" produces
    // a heartbeat log every HOOK_HEARTBEAT_MS — without this we cannot
    // tell whether the loop is iterating but the sink dir stays empty,
    // or whether the loop itself has stopped iterating.
    let pollIters = 0
    let lastHeartbeatMs = pollStart
    // #5323 (WP-5.1) — track consumed-file count explicitly. We can no longer
    // infer progress from `_consumedFiles.size` because consumed files are now
    // unlinked + dropped from the Set in the same drain, so the Set size doesn't
    // grow. This cumulative counter drives the heartbeat/exit diagnostics.
    let totalConsumed = 0

    const drainHookFiles = async () => {
      // #7875 — re-validate the sink BASE before every readdir, not just at
      // start()/recreate. A squat that leaves a READABLE directory at the
      // sink path makes readdir below succeed, so without this check the
      // happy path never re-checked the base at all — this is the primary
      // gap the class doc on _validateSinkBase() describes. Cheap: one
      // bounded async lstat, no readdir/readFile. Uses the ASYNC form
      // (#7926 review) — this call happens on every pass (~7/s during an
      // active turn), so a blocking lstatSync here would reintroduce the
      // exact cross-session event-loop freeze the async readdir/readFile
      // pattern above exists to prevent, on a hung FUSE/NFS base.
      const baseCheck = await this._validateSinkBaseAsync()
      if (baseCheck.timedOut) {
        // Same shape as the readdir HOOK_FS_TIMEOUT branch below: a slow fs
        // is an availability problem, not a security verdict — skip this
        // pass and let the poll loop's hard-timeout watchdog own a truly
        // wedged turn, rather than surfacing SINK_BASE_UNTRUSTED for a base
        // that was never actually tampered with.
        log.warn(`hook sink base lstat timed out (${this._hookFsTimeoutMs}ms) — sink fs may be stuck; skipping pass`)
        return
      }
      if (!baseCheck.ok) {
        this._handleSinkBaseCompromised(baseCheck.reason)
        return
      }
      let entries
      try {
        entries = await this._boundedHookFs('readdir', this._sinkDir)
      } catch (err) {
        // #6178: a hung sink fs (FUSE/NFS freeze) — DON'T treat it as deletion.
        // Skip this pass and return; the while-guard re-checks HOOK_TIMEOUT_MS so
        // the turn self-terminates via the hard-timeout watchdog instead of
        // awaiting a frozen mount. Recreating the sink (below) would be wrong (the
        // dir isn't gone, it's slow) and its sync mkdir could itself block.
        if (err && err.code === 'HOOK_FS_TIMEOUT') {
          log.warn(`hook drain readdir timed out (${this._hookFsTimeoutMs}ms) — sink fs may be stuck; skipping pass`)
          return
        }
        // #5329 (IP-1): the sink lives under /tmp, which a tmpwatch sweep, a
        // tmpfs clear, or a manual rm can delete mid-turn. A silent return here
        // spins this poll loop to the hard timeout while every claude
        // `cat > <sink>/…` hook write also fails — the turn wedges with no
        // signal. Try to recover the sink (recreate the same path so hook
        // delivery resumes); fail loud if recreation itself fails.
        this._recoverSinkDir(err)
        return
      }
      // Per-drain progress counter — replaces the old `_consumedFiles.size`
      // delta, which no longer changes now that consumed files are unlinked +
      // pruned (#5323). Drives the first-output disarm + timer re-arm below.
      let drainedThisPass = 0
      // Process prefixes in causal order: pre- (tool_start) MUST fire
      // before post- (tool_result) so the dashboard can pair them via
      // toolUseId. Naive lex sort puts "post-…" before "pre-…" because
      // 'o' < 'r', which surfaced as tool_result-before-tool_start in
      // the #3902 smoke test. stop- is processed last so we drain any
      // late-arriving tool files before returning to the caller.
      const ordered = []
      for (const prefix of ['pre-', 'post-', 'stop-']) {
        for (const name of entries.sort()) {
          if (name.startsWith(prefix)) ordered.push(name)
        }
      }
      // #7926 (review) — read-side TOCTOU: the top-of-pass _validateSinkBase()
      // above proves the base was trustworthy at the START of this pass, but
      // each `readFile` below is a real async fs call that yields the event
      // loop, so a swap could land AFTER that check and BEFORE (or between)
      // these reads without ever being seen. Collect this pass's reads into
      // `pending` WITHOUT emitting anything or unlinking anything, then
      // re-validate the base exactly once more before any of it is trusted —
      // if the identity changed mid-pass, the whole batch is discarded
      // (nothing partially delivered), not just the file(s) read after the
      // swap. Residual: a swap that lands, gets read, and swaps BACK to the
      // bit-identical original dev+ino before the check below runs would
      // survive it — indistinguishable from "nothing happened", and not
      // achievable by recreating a lookalike (a fresh mkdir/rm allocates a
      // fresh inode).
      const pending = []
      for (const name of ordered) {
        if (this._consumedFiles.has(name)) continue
        const full = join(this._sinkDir, name)
        let parsed
        try {
          // #6178: bounded + coalesced — a timeout rejects and folds into this
          // skip-and-retry (same as a partial-write/parse failure: re-read next
          // pass), and the SAME readFile is re-raced rather than re-issued.
          const raw = await this._boundedHookFs('readFile', full)
          if (raw.length === 0) continue  // partial write — poll again
          parsed = JSON.parse(raw)
        } catch (err) {
          // #7926 (review) — ELOOP means _hookReadFile's O_NOFOLLOW refused a
          // symlink planted at a hook-file name. That should never happen
          // during normal operation (hook writes are plain `cat > file`), so
          // it's worth a loud, specific log rather than folding silently into
          // the generic partial-write/parse-failure retry below.
          if (err && err.code === 'ELOOP') {
            log.warn(`hook file ${full} is a symlink — refusing to read it`)
          }
          continue
        }
        pending.push({ name, full, parsed })
      }
      if (pending.length === 0) return
      const postCheck = await this._validateSinkBaseAsync()
      if (postCheck.timedOut) {
        // Same availability-vs-security distinction as the top-of-pass check:
        // skip this pass (nothing in `pending` was consumed/unlinked, so the
        // next successful pass re-reads the same files) rather than treating
        // a slow fs as a compromise.
        log.warn(`hook sink base lstat timed out (${this._hookFsTimeoutMs}ms) re-validating after reading ${pending.length} file(s) this pass — sink fs may be stuck; skipping pass`)
        return
      }
      if (!postCheck.ok) {
        log.warn(`hook sink base failed re-validation after reading ${pending.length} file(s) this pass (${postCheck.reason}) — discarding the batch`)
        this._handleSinkBaseCompromised(postCheck.reason)
        return
      }
      // #7393 (#8513 review): bring the wire up to the transcript NOW,
      // synchronously, right before this batch's events go out, so a thinking
      // block already on disk is not overtaken by the tool_start that follows it.
      // The unforced drain at the top of the pass is throttled (250 ms against a
      // 150 ms poll) and runs before this pass's async file reads, so it cannot
      // promise that.
      //
      // KNOWN LIMIT: this only orders what is already in the transcript. Claude
      // Code writes a turn's assistant lines AFTER it has run the PreToolUse hook,
      // so on a turn that thinks and then calls a tool the thinking block is not
      // on disk yet when the hook is read, and it reaches the wire after the
      // tool_start. The same lag hits the Stop: see _endThinkingForTurn's late
      // window. Measured on a real Haiku turn (#8513): thinking stamped .588 and
      // tool_use .594 in the transcript, yet the transcript still lacked the
      // tool_use 500 ms after the hook was read. Waiting for it was tried and
      // removed: it cost up to 500 ms on the first tool of every tool turn, and it
      // timed out anyway. The fix goes the other way (#8518): the block, when it
      // does arrive, says what it precedes (`thinkingPrecedes`, read off the
      // transcript's own order by TranscriptTaskScanner) and the client puts it
      // above that tool row / the answer. Do not reintroduce a wait here.
      this._drainTurnThinking({ force: true })
      for (const { name, full, parsed } of pending) {
        this._consumedFiles.add(name)
        drainedThisPass++
        totalConsumed++

        if (name.startsWith('stop-')) {
          stopPayload = parsed
        } else {
          try {
            this._emitToolHookEvent(name.startsWith('pre-') ? 'PreToolUse' : 'PostToolUse', parsed, messageId)
          } catch (err) {
            log.warn(`tool hook emit failed: ${err.message}`)
          }
        }
        // #5323 (WP-5.1) — unlink the consumed hook file so the per-session sink
        // dir stays bounded over a long-lived persistent PTY (one file per turn
        // + 2 per tool call accumulate fast). On a successful unlink drop the
        // name from _consumedFiles too — the on-disk file is gone, so it can't be
        // re-read, which keeps the Set bounded as well (filenames are UUID-unique
        // so there's no cross-turn collision to guard against). If unlink fails
        // (rare), KEEP the name in _consumedFiles as the dedup guard so a later
        // readdir can't re-process it.
        try {
          // #6178: bounded — a timeout rejects into the catch below, which keeps
          // the name in _consumedFiles as the dedup guard (same as any unlink
          // failure), so a stuck unlink can't re-process the file or wedge. The
          // file then stays on disk (never re-unlinked); on a permanently stuck
          // mount that's bounded sink growth, with sweepStaleSinkDirs as backstop.
          await this._boundedHookFs('unlink', full)
          this._consumedFiles.delete(name)
        } catch { /* leave the dedup guard in place */ }
      }
      // Any new hook file = progress evidence. Re-arm timers so a turn
      // that's actively producing tool events doesn't trip the soft
      // inactivity warning (#3920). #5323: gate on the per-drain counter, NOT
      // `_consumedFiles.size` (which no longer grows — files are unlinked +
      // pruned), otherwise the disarm/re-arm would stop firing on progress.
      if (drainedThisPass > 0 && this._isBusy) {
        // #9241: a consumed hook file is the earliest structured proof that claude
        // began working on this turn (the PreToolUse / Stop hook fires as it happens),
        // so it is what a Stop is judged against. The PTY mirror (`terminal_output`,
        // `terminal_resize`: prompt echo, redraws) is the screen and does not count,
        // and claude's transcript lags both (see the KNOWN LIMIT above). KNOWN LIMIT:
        // a Stop that lands before this poller drains a hook file that was already
        // written (the loop checks `aborted` first) sees no output yet, so a tool the
        // user watched start can still be marked "stopped before a reply".
        this._noteTurnOutput()
        // #4732: a consumed hook file = first output observed for this
        // turn. Disarm the pre-first-output watchdog BEFORE the
        // re-arm below — `_armResultTimeout` would otherwise re-arm
        // it, defeating the disarm and giving the watchdog a fresh
        // window after every hook. The inter-stream `_streamStallTimeout`
        // continues to re-arm on each consumed event as before.
        this._clearFirstOutputWatchdog()
        this._armResultTimeout()
      }
    }

    while (this._nowMonotonic() - pollStart < HOOK_TIMEOUT_MS) {
      if (this._activeTurn?.aborted) break
      if (this._ptyExited) break
      // _handleHardTimeout clears _isBusy; bail out cleanly if it fired.
      if (!this._isBusy) break
      // #7393: show the reasoning claude has written since the last pass, BEFORE
      // this pass's hook files (see the KNOWN LIMIT note above, at the batch emit).
      this._drainTurnThinking()
      await drainHookFiles()
      pollIters++
      // #7875 — drainHookFiles can now tear the turn down SYNCHRONOUSLY
      // within this await (_handleSinkBaseCompromised → _teardownTurn),
      // unlike the timer-driven watchdogs below which fire independently of
      // this loop. Re-check immediately so a compromised base doesn't sit
      // through an extra 150ms sleep before the loop notices; the `!_isBusy`
      // guard at the top of the loop would eventually catch it either way.
      if (!this._isBusy) break
      // #8223: an EXPIRED login is invisible to the PTY scan — claude paints no
      // footer at startup and, at a narrow PTY, never paints the banner either —
      // but it writes the failed API call to the transcript as a structured
      // entry. While the turn has produced nothing, look for it; the 90s
      // first-output watchdog stays as the backstop for everything this misses.
      if (!this._firstOutputDisarmed && this._checkTranscriptForAuthFailure()) {
        this._handleTranscriptAuthFailure()
        break
      }
      // #8400: a usage limit hits at turn start OR mid-turn, and either way claude
      // returns to its prompt without a Stop hook, so the turn would sit until a
      // watchdog and then say "try sending again". The transcript names it; read it
      // for the whole turn. A Stop already found wins (the response is delivered).
      if (!stopPayload) {
        const limit = this._checkTranscriptForUsageLimit()
        if (limit) {
          this._handleUsageLimit(limit)
          break
        }
      }
      // Wedge instrumentation (#4678 follow-up): if the loop has been
      // running >= HOOK_HEARTBEAT_MS since the last heartbeat with no
      // stop-hook, emit a progress line. Sized at 5s so a healthy
      // ~2-5s tool turn emits zero heartbeats while a wedge gets
      // logged every 5s with sink-dir state.
      const now = this._nowMonotonic()
      if (now - lastHeartbeatMs >= ClaudeTuiSession.HOOK_HEARTBEAT_MS) {
        lastHeartbeatMs = now
        let sinkFileCount = 0
        // #6178 (review): shares the coalesced readdir slot with the drain, so the
        // heartbeat never enqueues a second stuck readdir on a frozen mount.
        try { sinkFileCount = (await this._boundedHookFs('readdir', this._sinkDir)).length } catch {}
        log.info(`hookPoll heartbeat (msg=${messageId} iters=${pollIters} elapsedMs=${now - pollStart} sinkFiles=${sinkFileCount} consumed=${totalConsumed} stopFound=${stopPayload ? 'yes' : 'no'})`)
      }
      if (stopPayload) break
      await new Promise((r) => setTimeout(r, 150))
    }
    // Wedge instrumentation (#4678 follow-up): always log the loop's
    // exit shape — whether it broke on stopPayload, abort, ptyExited,
    // !isBusy, or timeout. Pair with sendMessage's final summary to
    // reconstruct the wedge stage post-hoc.
    log.info(`hookPoll exit (msg=${messageId} iters=${pollIters} elapsedMs=${this._nowMonotonic() - pollStart} consumed=${totalConsumed} stopFound=${stopPayload ? 'yes' : 'no'} aborted=${this._activeTurn?.aborted ? 'yes' : 'no'} ptyExited=${this._ptyExited ? 'yes' : 'no'} stillBusy=${this._isBusy ? 'yes' : 'no'})`)

    if (!stopPayload) {
      // #8558: a turn the user (or the scheduler / orchestration watchdog) stopped
      // through `interrupt()` is not a failure. It ends as the quiet `stopped`
      // every other provider sends, with no `error` and so no red card.
      //
      // This is checked on `_activeTurn`, and a PTY death nulls `_activeTurn`
      // (`_onPtyGone`) -- so a Stop that coincides with the PTY dying is NOT a quiet
      // stop. It falls through to the error below, which is the safe direction: the
      // process the Stop was aimed at is gone, and the person should hear that.
      if (this._activeTurn?.aborted) {
        this._logPtyDiagnostic('turn aborted', 'info')
        this._finishTurnStopped(messageId)
        return
      }
      this._finishTurnWithoutStopHook(messageId, pollStart)
      return
    }

    // #8239: a Stop hook means claude completed a turn, so it has saved the
    // conversation; every later respawn must `--resume` it.
    this._conversationEverPersisted = true
    this._lastTurnStopped = true // #8454
    const duration = this._nowMonotonic() - startedAt
    const text = typeof stopPayload.last_assistant_message === 'string' ? stopPayload.last_assistant_message : ''

    // #7393: claude has finished. Show what the transcript already holds that the
    // periodic drain has not reached yet BEFORE the response text. What claude has
    // not flushed to the transcript yet is NOT waited for (that would delay the
    // answer): claude batches its transcript writes, so the block often lands
    // after this Stop, and the late window opened here shows it when it does.
    this._drainTurnThinking({ force: true })
    this._endThinkingForTurn({ answered: true })

    // Deliver the response as a single stream burst so the dashboard renders
    // one assistant bubble (matches CliSession's event shape on Claude's side).
    // stream_start was already emitted at turn start (#4010) — don't fire it
    // again here or the dashboard creates two assistant bubbles for one turn.
    if (text) this.emit('stream_delta', { messageId, delta: text })
    this.emit('stream_end', { messageId })

    // #4628: sweep any tool_starts whose PostToolUse hook never fired
    // BEFORE emitting result. _emitResult does this in one step. The
    // sweep ensures the synthetic tool_result is broadcast first, so
    // the dashboard's activeTools clears as part of the same turn-end
    // burst rather than zombifying until next chroxy restart.
    this._emitResult({
      // #4072: `cost: null` (not 0) is the chroxy convention for
      // "subscription-billed provider, cost not measured". The session-
      // manager `_trackCost`/`_trackUsage` gate is
      // `typeof data.cost === 'number'`, so null skips the cumulative
      // accumulator and keeps `cumulativeUsage` at zero — that's the
      // signal the dashboard / app uses to suppress the cost badge.
      cost: null,                    // not exposed by Stop hook in MVP
      duration,
      usage: null,                   // not exposed by Stop hook in MVP
      sessionId: this._sessionId,
    }, 'stop_hook_fired_without_post_hook')

    // Wedge instrumentation (#4678 follow-up): summary log on success
    // path, matching the one _finishTurnError emits on error paths so
    // every turn lands one grep-able line regardless of outcome.
    this._logSendMessageSummary('success')
    // #8400: an answered turn ends any reported usage-limit episode.
    this._endUsageLimitEpisode()
    // Per-turn teardown: inactivity timers (#3920, #4638, #4732), pre-first-output
    // watchdog, per-turn attachment dir (#4022 — Read results are already in the
    // model's context window), the busy-state triple, and — previously MISSING on
    // this path — the AskUserQuestion sibling lock + stall watchdogs (#4604/#5319).
    // Shared with _finishTurnError so the two can't re-diverge. See helper doc.
    // #7396: the Stop hook is claude reporting its own turn end, so a subagent
    // confirmed as running in the background survives it.
    this._clearTurnEndState({ turnEndedCleanly: true })
  }

  /**
   * #4022: rmSync the per-turn attachment directory if the turn
   * materialized any files. No-op when the turn had no attachments
   * (the common case). rmSync uses `force: true` so a missing dir
   * (already cleaned up by an earlier path, or never created) doesn't
   * throw. The session-level _sinkDir cleanup in destroy() remains as
   * a backstop for any cleanup we miss here.
   */
  _cleanupTurnAttachments(activeTurn) {
    const dir = activeTurn?.attachmentsDir
    if (!dir) return
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (err) {
      log.warn(`per-turn attachment cleanup failed (${dir}): ${err.message}`)
    }
  }

  /**
   * Translate one PreToolUse / PostToolUse hook payload into BaseSession tool
   * events. Hook payloads carry tool_use_id (when Claude Code provides it),
   * tool_name, tool_input, and on Post a tool_response. The dashboard pairs
   * `tool_start` with `tool_result` by toolUseId so each tool call renders as
   * one collapsible bubble.
   *
   * tool_use_id is sometimes absent from hook payloads (older claude
   * builds, certain MCP tools); when missing we synthesize a stable id
   * from messageId + a per-turn sequence so the pair still matches.
   *
   * @param {'PreToolUse' | 'PostToolUse'} kind
   * @param {object} payload — parsed hook JSON
   * @param {string} messageId — the current turn's wire-level messageId
   */
  _emitToolHookEvent(kind, payload, messageId) {
    if (!payload || typeof payload !== 'object') return
    const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : 'unknown'
    let toolUseId = typeof payload.tool_use_id === 'string' && payload.tool_use_id.length > 0
      ? payload.tool_use_id
      : null
    if (!toolUseId) {
      // Synthesize a stable id when the hook payload omits tool_use_id
      // (older claude builds, certain MCP tools). Increment ONLY on
      // PreToolUse; reuse the current value on the matching PostToolUse
      // so the dashboard can pair tool_start with tool_result by
      // toolUseId (#3923). Breaks if tool calls overlap or Pre fires
      // without a Post, but strictly better than the previous always-
      // mismatch behaviour. The common path — payload carries
      // tool_use_id from claude — is unaffected.
      if (!this._activeTurn) return
      if (kind === 'PreToolUse') {
        this._activeTurn.synthSeq = (this._activeTurn.synthSeq || 0) + 1
      }
      toolUseId = `${messageId}-tool-${this._activeTurn.synthSeq || 1}`
    }

    if (kind === 'PreToolUse') {
      // #5798: observability-only — did the model honor the reinject "stop and
      // wait" steer? When a flag-on multi-select reinject fired, the FormDriver
      // opened a watch window (this._reinjectStopWaitWatch). The model SHOULD
      // have ended its turn so the reinjected selection becomes a fresh turn; a
      // PreToolUse arriving while the window is still open means it kept going
      // and tool-called instead. Log a loud WARN with greppable fields, then
      // clear the marker (one-shot — log once per reinject). The window is also
      // cleared on the reinjected turn's first consumed hook
      // (_clearFirstOutputWatchdog) and on teardown/destroy/pty-gone, so this
      // fires ONLY for a tool_use in the gap between the deny and the reinjected
      // turn's start.
      //
      // Heuristic + honest false-pos/neg profile (this is a tunable measurement
      // aid, not a gate): the detector is "any PreToolUse observed while the
      // post-reinject-deny watch is open". FALSE POSITIVE risk: a leftover
      // pre-*.json hook file from the DENIED turn that drains after the marker is
      // set could trip the WARN even though it predates the reinject (the denied
      // form is denied before it renders, so no PostToolUse is expected, but a
      // racing pre- file is theoretically possible). FALSE NEGATIVE risk: if the
      // reinjected turn's own first legitimate output is a non-tool hook (or its
      // first PreToolUse is preceded by another consumed hook in the same drain
      // pass that clears the window first), a later "didn't stop" tool_use would
      // be missed. Both are acceptable for a default-on gating signal — count the
      // greppable token and tune later if the rate is noisy.
      if (this._reinjectStopWaitWatch) {
        const watch = this._reinjectStopWaitWatch
        this._reinjectStopWaitWatch = null
        const deltaMs = Math.round(this._nowMonotonic() - watch.at)
        ;(this._log || log).warn(`reinject stop-and-wait NOT honored (#5798, reinject_stop_wait_violation): model emitted tool_use after a multi-select reinject deny instead of stopping | deniedToolUseId=${watch.deniedToolUseId || '?'} newTool=${toolName} newToolUseId=${toolUseId} deltaMs=${deltaMs}`)
      }
      // #4307: stash the command text so the matching PostToolUse can
      // record the resulting shellId with the original command. Same
      // behaviour as sdk-session.js _handleToolUseBlock — keeps TUI
      // parity for the dashboard "waiting on …" chip.
      if (isRunInBackgroundInput(toolName, payload.tool_input)) {
        // #8373: this text becomes the chip's `command` on the wire and in
        // history, so redact it here, before anything clips it (a clip first
        // can leave a token prefix the patterns no longer recognise).
        const cmd = typeof payload.tool_input?.command === 'string'
          ? redactBounded(payload.tool_input.command, REDACT_KEEP_MAX) : ''
        this._pendingBackgroundCommands.set(toolUseId, cmd)
      }
      // #4307: a BashOutput call means the agent has acknowledged the
      // backgrounded shell. Clear the pending entry so the session is
      // no longer reported as waiting (the agent saw the output or is
      // about to act on it — either way our pending model is stale).
      const bashOutputShellId = parseBashOutputShellId(toolName, payload.tool_input)
      if (bashOutputShellId) {
        this.clearBackgroundShell(bashOutputShellId)
      }
      // #4628: track this tool_start so _emitResult can sweep it on
      // turn-end if the matching PostToolUse hook is never written
      // (the upstream failure mode observed in #4628). Tracked BEFORE the
      // emit (#8251) so `_recordToolInput` below finds its entry.
      this._trackToolStart(toolUseId, toolName)
      // #8251: the hook payload carries the tool's whole `tool_input`, so it
      // rides on `tool_start` itself (claude-tui never sends
      // `tool_result.input`, and the persisted `tool_start` history entry is
      // what a session-switch/reload replay rebuilds the INPUT panel from).
      // It used to go out RAW — unredacted and uncapped on the live wire and
      // in the history ring buffer. `_recordToolInput` is the one choke point
      // the SDK/CLI/BYOK paths already use (#8135/#8136): it applies
      // `sanitizeToolInput` (secret-shaped keys/values redacted, serialized
      // size capped at MAX_INPUT_CHARS) and returns the safe value.
      const sanitizedToolInput = this._recordToolInput(toolUseId, payload.tool_input ?? null)
      this.emit('tool_start', {
        messageId: toolUseId,
        toolUseId,
        tool: toolName,
        input: sanitizedToolInput ?? null,
      })
      // #7396: a subagent launch. After `tool_start`, as on the SDK/CLI paths.
      this._trackAgentFromPreToolUse(toolName, toolUseId, payload)
      // #4278: AskUserQuestion in TUI sessions previously had no special
      // path — the tool_use bubble appeared in the chat with no
      // interactive way to answer, and claude sat on its own TTY-style
      // prompt waiting for stdin until the inactivity hard timeout. Now
      // we ALSO emit user_question (same shape sdk-session emits) so
      // the dashboard renders its QuestionPrompt UI. The user's answer
      // arrives via respondToQuestion() which writes it back to the PTY.
      //
      // tool_start above still fires so the existing tool-pairing path
      // works once PostToolUse arrives — we accept the duplicate display
      // (collapsed bubble + standalone QuestionPrompt) as MVP; #4279
      // makes the bubble usefully expandable so this is acceptable.
      if (toolName === 'AskUserQuestion') {
        // #8373: redact + cap every string BEFORE anything keeps or forwards
        // it. This one copy feeds the live `user_question`, the history entry,
        // the pending-question replay (`getPendingQuestions`) and the answer
        // routing below, so there is no second, raw copy to leak. Answer
        // routing matches the label the client sends back against these same
        // options, and the form is driven by option position, so nothing
        // needs the raw text.
        const questions = sanitizeQuestionsForClients(payload.tool_input?.questions)
        // #4290 / #4604 Chunk B: stash the FULL questions array (not just
        // q[0].options) so respondToQuestion can drive multi-question
        // forms keystroke-by-keystroke. `options` is kept on the entry
        // for back-compat with pre-Chunk-B tests/callers that read
        // `_pendingUserAnswer.options` directly — it always points at
        // questions[0].options (the only question the single-q happy
        // path drives).
        const options = (questions[0] && Array.isArray(questions[0].options))
          ? questions[0].options
          : []
        // #9072: decided before this call's own entry joins the map.
        const willAwaitPermission = this._permissionWillFollowQuestion(questions)
        this._pendingUserAnswer = { toolUseId, questions, options }
        // #4604: surface the AskUserQuestion shape in chroxy.log so the
        // multi-question wedge condition is greppable. The bug was
        // diagnosed via /tmp/.../pre-*.json spelunking — never again.
        const questionCount = questions.length
        // #4828: session-scoped — runs strictly post-start when `this._log`
        // is cached. Falls back to module-level `log` only defensively.
        ;(this._log || log).info(`AskUserQuestion pending: tool=${toolUseId} questions=${questionCount} options.q1=${options.length}`)
        if (questionCount > 1) {
          // #4604 Chunk B note: kept the historical "not yet supported"
          // wording so existing test guards (regex on this string) keep
          // matching. The driver IS now multi-question-aware — what's
          // still unsupported is the dashboard sending an answersMap
          // covering all N questions on every client build. The
          // back-compat default-to-option-1 fallback in respondToQuestion
          // means even old dashboards no longer wedge the session, just
          // pick defaults the user can re-prompt past.
          // #4828: session-scoped.
          ;(this._log || log).warn(`AskUserQuestion has ${questionCount} questions — multi-question forms are not yet supported (see #4604). Only question 1 will be answered.`)
          // #4653: surface the deny to the user. The bash permission-hook
          // returns `permissionDecision: deny` for this exact payload
          // shape (questions.length > 1), so this server-side mirror
          // event reports the same decision through the WS wire. Without
          // it, the deny is invisible — the user wonders if the model is
          // being clever (asking one at a time naturally) or if chroxy
          // intervened. Per-toolUseId so the dashboard can dedup repeats
          // when claude TUI re-emits the same multi-q payload (a known
          // failure mode pre-#4668).
          // #5320 (WP-3.3) — isolate this emit. A synchronous throw from a
          // listener here would skip the `user_question` emit + backstop suspend
          // below, leaving `_pendingUserAnswer` set with no dashboard prompt and
          // no recovery — an orphaned pending. Swallow + log so the question
          // still surfaces.
          try {
            this.emit('multi_question_intervention', {
              toolUseId,
              questionCount,
              reason: 'multi_question',
              timestamp: Date.now(), // #5332: wall-clock epoch — a payload field for clients, not a duration

            })
          } catch (err) {
            ;(this._log || log).warn(`multi_question_intervention listener threw (continuing): ${err?.message || err}`)
          }
        }
        // #9072: this question and its permission_request are raised at the same
        // PreToolUse, and the question can reach a client first. Say so when the
        // hook WILL prompt, so the client holds the card until the permission is
        // decided instead of guessing from its absence. Computed BEFORE the pending
        // entry above is counted (see `_permissionWillFollowQuestion`).
        this.emit('user_question', {
          toolUseId,
          questions,
          ...(willAwaitPermission ? { awaitingPermission: true } : {}),
        })
        // #5318 (WP-3.1) — we're now blocked on a human answer. Suspend the
        // turn backstops immediately rather than waiting for the next drain-loop
        // _armResultTimeout(); the _armResultTimeout() guard keeps them suspended
        // across any subsequent re-arm until the answer's PostToolUse clears the
        // pending entry.
        this._suspendBackstopsForPendingQuestion()
        // #5792: a DENIED shape (multi-question OR any multi-select question) is
        // rejected at the permission hook, so claude Stops with no PostToolUse
        // and no answer ever arrives — the pending entry above would leak past
        // turn-end (the Stop success path keeps pending). Arm a reaper to drop
        // it. A legitimate single single-select is NOT a denied shape: it gets a
        // PostToolUse (or its own respondToQuestion stall watchdog) and is left
        // untouched.
        const isDeniedShape = questionCount > 1 || questions.some((q) => q && q.multiSelect === true)
        if (isDeniedShape) {
          this._armDeniedQuestionReaper(toolUseId)
        }
      }
      return
    }

    // #4278 (PostToolUse half): claude resolved its own AskUserQuestion
    // prompt — either via the answer chroxy wrote in respondToQuestion()
    // or via the underlying terminal multiplexer if a human typed into
    // the same PTY. Either way, clear the pending state so the next
    // user_question_response doesn't write into a stale context.
    //
    // #4668: clear only THIS specific tool_use's entry from the pending
    // Map, not every entry. Pre-#4668 chroxy used a single field so
    // clearing was all-or-nothing; with the Map there may be sibling
    // pending answers from other tool_uses in the same turn that
    // shouldn't be wiped when this one completes.
    //
    // #4689: clear by the resolved local `toolUseId`, not by raw
    // `payload.tool_use_id`. When the hook payload omits `tool_use_id`
    // (older claude builds, certain MCP tools), `_emitToolHookEvent`
    // synthesizes a stable id at line ~1340 and the PreToolUse branch
    // above stores the pending entry under THAT synthesized id. Gating
    // cleanup on `payload.tool_use_id` would skip the clear for those
    // builds and leak Map entries indefinitely.
    if (toolName === 'AskUserQuestion' && toolUseId) {
      this._clearPendingAnswerByToolUseId(toolUseId)
    }
    // #4669 cleanup: drop the askuserquestion-active sibling lock for THIS
    // tool_use's PostToolUse (the original PostToolUse hook in
    // writeHookSettings() does this via tee/grep/rm — duplicated here for
    // the defensive path where the hook script's cleanup didn't run, e.g.
    // when claude TUI emitted PostToolUse but the hook chain raced with
    // turn teardown). Cheap idempotent rm via the canonical helper so
    // teardown/cleanup behaviour stays consistent (#4692).
    if (toolName === 'AskUserQuestion') {
      this._clearAskUserQuestionLock()
    }
    // #4604: PostToolUse means claude accepted the answer (single-question
    // happy path). Cancel THIS tool's stall watchdog so it doesn't fire a
    // spurious ASK_USER_QUESTION_STALL error 30s later. #5319 (WP-3.2): clear
    // only this toolUseId's watchdog — a parallel sibling's watchdog stays armed.
    if (toolName === 'AskUserQuestion' && toolUseId) {
      this._clearAskUserQuestionWatchdog(toolUseId)
    }

    // PostToolUse — extract a string-ish result for the dashboard.
    // #8082: `tool_response` is Claude Code's raw structured tool result
    // (stdout/stderr for Bash, a `file` object for Read, …) — forwarding it
    // stringified showed the JSON envelope in every tool card instead of the
    // actual output. normalizeClaudeTuiToolResponse unwraps the known shapes
    // into the same flattened display text SdkSession/CliSession forward for
    // a real tool_result content block; an unrecognised shape still falls
    // back to JSON.stringify (unchanged from before this fix).
    let result = normalizeClaudeTuiToolResponse(toolName, payload.tool_response)
    let truncated = false
    const MAX = 10240  // mirror tool-result.js MAX_TOOL_RESULT_SIZE
    if (result.length > MAX) {
      result = result.slice(0, MAX)
      truncated = true
    }

    this.emit('tool_result', {
      toolUseId,
      result,
      truncated,
    })
    // #4628: matching tool_start resolved — drop from the in-flight map
    // so _emitResult's sweep doesn't double-emit a synthetic for it.
    this._trackToolResult(toolUseId)
    // #7396: the subagent call returned -- either it ran to the end inside the
    // call, or it was handed to the background.
    this._settleAgentFromPostToolUse(toolName, toolUseId, payload)

    // #4307: scan PostToolUse output for the canonical "Command running
    // in background with ID: <id>" pattern. The PostToolUse hook
    // payload runs through stringify above, so the same regex SDK uses
    // matches against the resulting JSON (the shellId pattern is
    // unique enough that a false positive on stringified-quoted text
    // is improbable). Pull the command stashed at PreToolUse so the
    // pending-shell entry carries it. Note we parse from the
    // post-truncation text intentionally: the canonical message is
    // ~60 chars and lands at the FRONT of the response, so truncation
    // never strips it (and if it ever did we'd accept that — the
    // result event already carries truncated=true, the dashboard chip
    // would just lack the command).
    const shellId = parseBackgroundShellId(result)
    if (shellId) {
      const command = this._pendingBackgroundCommands.get(toolUseId) || ''
      this._pendingBackgroundCommands.delete(toolUseId)
      // #5177: capture the output file path so the completion sweep can reap
      // the shell on quiescence without an explicit BashOutput poll.
      const outputPath = parseBackgroundShellOutputPath(result)
      this.trackBackgroundShell({ shellId, command, outputPath })
    }
  }

  /**
   * Wedge instrumentation (#4678 follow-up): one-line per-turn summary
   * with all the per-stage timings accumulated on _activeTurn during
   * sendMessage. Called from both the success path and _finishTurnError
   * so every turn ends with the same grep-able shape regardless of
   * outcome. Reads from _activeTurn; safe to call when it is null.
   */
  _logSendMessageSummary(reason) {
    const turn = this._activeTurn
    if (!turn) {
      log.info(`sendMessage done (msg=none reason=${reason})`)
      return
    }
    const duration = this._nowMonotonic() - turn.startedAt
    log.info(`sendMessage done (msg=${turn.messageId} reason=${reason} duration=${duration}` +
      ` waitForPromptMs=${turn.waitForPromptMs ?? 'n/a'} ready=${turn.waitForPromptReady ?? 'n/a'} sawStatus=${turn.waitForPromptSawStatus ?? 'n/a'}` +
      ` writePath=${turn.writePath ?? 'n/a'} writeMs=${turn.writeMs ?? 'n/a'} writeBytes=${turn.writeBytes ?? 'n/a'} writeCompleted=${turn.writeCompleted ?? 'n/a'})`)
  }

  /**
   * #4642: observability-only invariant check. Every `sendMessage` sets
   * `_isBusy=true` AND `_currentMessageId` together (lines 848/851), and
   * every teardown path clears them together. If a teardown site ever
   * observes `_isBusy=true` with `_currentMessageId=null`, the session
   * is in a state the construction contract forbids — the `if(messageId)`
   * guards in `_finishTurnError`, `_handleHardTimeout`,
   * `_handleStreamStall`, and `_onAskUserQuestionStall` would silently
   * skip `stream_end`, recreating the wedge mode #4638 fixed.
   *
   * Cheap (one warn line on violation, no-op otherwise) defensive
   * instrumentation so a future regression that breaks the invariant
   * surfaces in logs rather than as a wedge only triageable from
   * screenshots. Callsite tag is grep-able so an operator can identify
   * which teardown path observed the corruption.
   */
  _assertBusyHasMessageId(callsite) {
    if (this._isBusy && !this._currentMessageId) {
      log.warn(
        `[invariant violation] ${callsite}: _isBusy=true but _currentMessageId=null — ` +
        `construction contract requires both set together (sendMessage) or both cleared together (teardown). ` +
        `Silently skipping stream_end here would recreate the #4638 wedge.`,
      )
    }
  }

  /**
   * #8558: the turn is over, so a Stop requested during it is spent. Left armed,
   * `_stopRequestedThisTurn` would tag the NEXT turn's cut-off tools `user_stop`
   * and mark its result as a requested Stop, and `_intentionalStop` (which no
   * child-close handler consumes here, unlike the subprocess providers) would
   * stay true for the life of the session. BaseSession resets the first in
   * `_clearMessageState`, which this provider's turn ends do not reach.
   */
  _resetStopRequestState() {
    this._stopRequestedThisTurn = false
    this._clearIntentionalStop()
  }

  /**
   * Common per-turn teardown shared by the success path and `_finishTurnError`
   * (audit P1-1). Both previously hand-rolled these clears and the success path
   * had DRIFTED — it omitted the AskUserQuestion sibling-lock clear and the
   * stall-watchdog clear, so a Stop-hook success whose PostToolUse never fired
   * could (a) leak the `askuserquestion-active` lock and spuriously deny the
   * NEXT turn's question inside the 60s stale-reclaim window (#4604), and
   * (b) leave an armed 30s watchdog that could tear down a later unrelated busy
   * turn. Routing both paths through one helper keeps them from re-diverging.
   *
   * Owns: the inactivity timers, the pre-first-output watchdog, the per-turn
   * attachment dir (cleaned BEFORE `_activeTurn` is nulled so it still has the
   * dir), the busy-state triple, the AskUserQuestion sibling lock, and the
   * per-toolUseId stall watchdogs.
   *
   * Deliberately does NOT call `_pendingUserAnswers_clearAll()`: neither caller
   * issues Ctrl-C, so a sibling AskUserQuestion answer already on the wire can
   * still validly consume its entry (#4802). The Ctrl-C / kill paths
   * (`_teardownTurn`, `interrupt`, `destroy`) clear pending answers themselves.
   *
   * DOES clear `_pendingBackgroundCommands` — the ephemeral intra-turn
   * tool_use→command lookup (#4307). Per its base-session contract that map is
   * dropped every turn (CLI/SDK do so via `_clearMessageState`): once a turn
   * ends, any run_in_background `tool_use` that never saw its result this turn is
   * stranded, and the agent re-emits a fresh `tool_use` next turn if it still
   * cares. This is NOT the cross-turn "waiting on background shell" state — that
   * lives in `_backgroundShellTracker` (transient-by-design, quiesced
   * separately) and is untouched here. Leaving the map uncleared per-turn was
   * the leak audit P1-1 flagged: ClaudeTuiSession is the only subclass that
   * didn't run the base per-turn reset.
   */
  _clearTurnEndState({ turnEndedCleanly = false } = {}) {
    // #7393: every non-Stop way a turn ends (error, abort, interrupt, hard
    // timeout, stall) funnels here, and none of them reaches the Stop path's own
    // call. Without this the scanner keeps queueing reasoning on every idle scan.
    this._endThinkingForTurn()
    // #7396: settle the subagents this turn end owns. See `_settleAgentsAtTurnEnd`.
    this._settleAgentsAtTurnEnd(turnEndedCleanly)
    // #7382: the turn is ending, so any prompt it was blocked on can never be
    // answered — the hook died with the turn. Expire them BEFORE the state below
    // is torn down, so the clients retire the card and #7381's release
    // after-effect frees the daemon's pending entry (otherwise
    // resendPendingPermissions hands a dead prompt, with a live Allow button, to
    // the next client that connects).
    //
    // Wired to this FUNNEL rather than to the individual death sites
    // (_finishTurnError, _handleHardTimeout, _handleStreamStall, interrupt,
    // destroy) on purpose: hand-enumerating them is exactly what missed two
    // paths in #7375. Idempotent — a no-op when nothing is pending.
    this._expirePendingPermissions('Permission request expired (the turn it belonged to ended before it was answered)')
    if (this._resultTimeout) { clearTimeout(this._resultTimeout); this._resultTimeout = null }
    if (this._hardTimeout) { clearTimeout(this._hardTimeout); this._hardTimeout = null }
    if (this._streamStallTimeout) { clearTimeout(this._streamStallTimeout); this._streamStallTimeout = null }
    this._clearFirstOutputWatchdog()
    this._cleanupTurnAttachments(this._activeTurn)
    this._activeTurn = null
    this._isBusy = false
    this._currentMessageId = null
    this._clearAskUserQuestionLock()
    this._clearAllAskUserQuestionWatchdogs()
    this._pendingBackgroundCommands.clear()
    this._resetStopRequestState() // #8558
    this._markTurnOutputEnd() // #8454
    // #7327: the turn that just ended is the readiness edge most likely to
    // have written a fresh `message.model` to the transcript — re-scan and
    // tell clients if it changed. See `_refreshObservedModel` doc for why
    // this lives here rather than inside `getBackgroundTaskSnapshot()`.
    this._refreshObservedModel()
  }

  /**
   * The turn ended with no Stop payload and nobody asked it to: the PTY died, or
   * the poll loop ran out its budget. Reports an error and classifies it (auth
   * failure, usage limit) from what THIS turn printed. Shared by the poll loop and
   * the prompt-write abort so a PTY that dies mid-write reports exactly what one
   * dying mid-poll does (#8558: the write path used to say "Stopped.").
   *
   * @param {string} messageId - the turn's id, for stream_end pairing
   * @param {number} pollStart - monotonic start of the wait, for the give-up message
   */
  _finishTurnWithoutStopHook(messageId, pollStart) {
    // #8252: `message` is what the chat shows; `diagnostic` is what the log
    // gets alongside the terminal tail.
    let message
    let diagnostic
    if (this._ptyExited) {
      const code = this._ptyExitInfo?.exitCode
      const signal = this._ptyExitInfo?.signal
      message = PTY_EXITED_MID_TURN_MESSAGE
      diagnostic = `Claude PTY exited mid-turn (code=${code}${signal ? ` signal=${signal}` : ''})`
    } else if (!this._isBusy) {
      // _handleHardTimeout already cleared state + emitted its own
      // error. Just return without double-firing.
      return
    } else {
      const seconds = Math.round((this._nowMonotonic() - pollStart) / 1000)
      message = `Claude did not finish responding (gave up after ${seconds}s).`
      diagnostic = `Stop hook timeout after ${seconds}s`
    }
    this._logPtyDiagnostic(diagnostic, 'warn')
    // #8252 review: the tail used to ride in this message, so a login banner the
    // TUI rendered was visible in the card. It is in the log now, so classify it
    // here as the stall, first-output and hard-timeout paths do: an auth failure
    // still gets its dedicated, actionable error. The scan reads only what THIS
    // turn printed (#8223).
    const authFail = this._scanTurnOutputForAuthFailure()
    // #8441: and a usage limit that ended claude (or the turn) says so. The poll
    // loop leaves on `_ptyExited` before it reads the transcript, so
    // `_detectTurnUsageLimit` reads the transcript first and then this turn's PTY
    // output, as the stall handlers do. An auth failure wins.
    const limit = authFail ? null : this._detectTurnUsageLimit()
    if (limit) {
      const payload = this._usageLimitPayload(limit)
      this._finishTurnError(payload.message, messageId, { code: payload.code })
      return
    }
    this._finishTurnError(
      authFail ? AUTH_REQUIRED_MESSAGE : message,
      messageId,
      authFail ? { code: AUTH_REQUIRED_CODE } : undefined,
    )
  }

  /**
   * #8558: end a turn the user asked to stop. The same wire shape every other
   * provider gives a requested Stop: `stream_end`, then ONE terminal `result`
   * marked `turnOutcome: 'stopped'`, and no `error`. BaseSession.emit does the
   * rest because `interrupt()` armed the request (`_noteTurnStopRequested`): it
   * drops the Stopped chip (a Stop somebody asked for is not a failure to
   * announce), marks the result `interrupted: true` for an orchestration
   * TurnDriver (#7072 / TURN_STOPPED), and sends the one quiet `stopped`.
   *
   * Reached ONLY for a turn `interrupt()` aborted. A PTY that died, a hard
   * timeout, a stall watchdog and a destroy all keep `_finishTurnError` /
   * `_teardownTurn`, and with them an `error` the person can see.
   */
  _finishTurnStopped(callerMessageId) {
    this._assertBusyHasMessageId('_finishTurnStopped')
    this._logSendMessageSummary('stopped')
    // Same pairing rule as `_finishTurnError`: the caller's id first, because a
    // PTY exit racing the Stop can null `_currentMessageId` before we get here.
    const messageId = callerMessageId || this._currentMessageId
    const duration = this._activeTurn ? this._nowMonotonic() - this._activeTurn.startedAt : 0
    if (messageId) this.emit('stream_end', { messageId })
    // The tools the Stop cut off were cut off, not failed (#7376).
    this._emitResult(
      { cost: null, duration, usage: null, sessionId: this._sessionId, turnOutcome: 'stopped', interrupted: true, stopRequested: true }, // #9241: the Stop's own end
      'user_stop',
    )
    this._clearTurnEndState()
  }

  _finishTurnError(message, callerMessageId, errorExtras) {
    this._assertBusyHasMessageId('_finishTurnError')
    this._logSendMessageSummary('error')
    // #4010: balance the early stream_start with stream_end + result so the
    // dashboard's busy state clears (event-normalizer.js:215 synthesizes
    // agent_idle from result). Without this, an aborted/failed TUI turn
    // leaves the Send button toggled to Stop indefinitely.
    //
    // Prefer the caller-supplied messageId so a PTY-exit-mid-turn race
    // (onExit nulls _currentMessageId before the poll loop falls through
    // to here) still pairs stream_end with the stream_start we opened.
    // Without that fallback, the if(messageId) guard would silently skip
    // stream_end, leaving session-message-history._pendingStreams holding
    // the entry until destroy(). Read messageId/duration BEFORE the teardown
    // helper nulls the turn fields.
    const messageId = callerMessageId || this._currentMessageId
    const duration = this._activeTurn ? this._nowMonotonic() - this._activeTurn.startedAt : 0
    if (messageId) this.emit('stream_end', { messageId })
    this.emit('error', errorExtras ? { ...errorExtras, message } : { message })
    // #4072: subscription-billed → cost: null so SessionManager skips
    // accumulation. See companion sites above.
    // #4628: sweep orphan tool_starts before result so the dashboard's
    // activeTools clears as part of the same error burst.
    //
    // #7376: a turn that ended because the user pressed Stop, or because the
    // PTY died under it, left its in-flight tools CUT OFF, not failed. Name the
    // cause (read before `_clearTurnEndState` nulls the turn) so the synthetic
    // tool_result says so; any other error keeps the generic sweep reason.
    const sweepReason = this._activeTurn?.aborted
      ? 'user_stop'
      : this._ptyExited
        ? 'process_exit'
        : 'turn_finished_with_error'
    this._emitResult(
      { cost: null, duration, usage: null, sessionId: this._sessionId },
      sweepReason,
    )
    // Shared per-turn teardown: timers, pre-first-output watchdog, attachment
    // dir (#4022), the busy-state triple, the AskUserQuestion sibling lock
    // (#4604), and the per-toolUseId stall watchdogs (#5319). The emits above
    // are synchronous, so deferring the timer clears into the helper (vs the
    // old before-emit position) cannot let a timer fire in between. The helper
    // intentionally does NOT clear `_pendingUserAnswers` — see its doc (#4286 /
    // #4802): this path issues no Ctrl-C, so a sibling answer already on the
    // wire can still validly consume its entry; the Ctrl-C/kill paths
    // (`_teardownTurn` / `interrupt()` / `destroy()`) clear pending answers.
    this._clearTurnEndState()
  }

  /**
   * The text `_outputTailDiagnostic` cleans, and whether its START was cut by
   * the byte cap. The raw tail when the session has one: it still carries the
   * escape sequences, so a cursor-forward can become the word gap it stood for
   * and a private-mode sequence is removed whole (#8252). The already-stripped
   * tail otherwise (a session that never received PTY output, or a test that
   * sets `_outputTail` directly).
   *
   * @returns {{ text: string, truncatedStart: boolean }}
   */
  _outputTailText() {
    if (this._outputTailRaw && this._outputTailRaw.length > 0) {
      return {
        text: this._outputTailRaw.toString('utf8'),
        // #8401: explicit flag. `_totalOutputBytes` spans respawns (which empty the
        // buffer), so comparing it with the buffer length misread a clean tail.
        truncatedStart: this._tailTruncated === true,
      }
    }
    const text = this._outputTail || ''
    return { text, truncatedStart: text.length >= ClaudeTuiSession.PTY_TAIL_BYTES }
  }

  /**
   * #8252: write an abnormal-end diagnostic to the daemon log, with the
   * redacted, cleaned terminal tail under it. This is where the tail lives now;
   * it used to ride in the `error` message and render in the chat's red card.
   * The session-scoped logger routes it to the System tab / View logs for the
   * session (and to the daemon log either way).
   *
   * @param {string} summary - what happened, with the exit code / signal
   * @param {'warn'|'info'} [level] - `info` for a Stop the user asked for
   */
  _logPtyDiagnostic(summary, level = 'warn') {
    const tail = this._outputTailDiagnostic()
    ;(this._log || log)[level](tail ? `${summary}\nTUI output tail:\n${tail}` : summary)
  }

  /**
   * Return the tail of recent PTY output for the daemon log, or '' when
   * there's nothing useful. Cleaned of terminal control debris and collapsed
   * to compact whitespace (#3919, #8252). Never put this in an `error`
   * message: those render in the chat.
   */
  _outputTailDiagnostic() {
    const { text: source, truncatedStart } = this._outputTailText()
    if (!source) return ''
    // #5322 (WP-4.2, security) — this tail is written to the session-scoped log,
    // which fans out to clients and the System tab, so redact any token-shaped run (pasted
    // or echoed OAuth token / API key) before it leaves the process.
    // #5357 review — redact BEFORE slicing: a token straddling the
    // PTY_TAIL_DIAGNOSTIC_BYTES boundary must be matched in full (and collapse
    // to [REDACTED]) rather than leaving a trailing fragment the regex can't
    // catch. The slice then bounds the already-scrubbed string.
    //
    // #8252 review: redact the RAW text first. The scrubber turns a cursor move
    // into a space or a newline, so a token an escape interleaved (ESC[2C, ESC[5G,
    // ESC[1A/B) is no longer contiguous once scrubbed. The escape-preserving pass
    // sees through the escapes and redacts both halves of a split token (it must
    // run first: redactSensitive alone would replace the leading half and orphan
    // the rest). redactSensitive after the scrub is the backstop.
    // The preserving pass fills a redacted character with a private-use sentinel;
    // after the scrub, a run of them (a split token's halves now sit either side of
    // the space or newline their escape became) is one `[REDACTED]`.
    const redactedRaw = redactSensitivePreservingEscapes(source, REDACTION_FILL)
    return redactSensitive(scrubTerminalText(redactedRaw, { truncatedStart }).replace(REDACTION_RUN, '[REDACTED]'))
      .slice(-ClaudeTuiSession.PTY_TAIL_DIAGNOSTIC_BYTES)
      .replace(/[\r\n]+/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim()
  }

  /**
   * Arm (or re-arm) the soft + hard inactivity + stream-stall timers
   * (#3920, #4638).
   *
   * Soft: fires `inactivity_warning` after _resultTimeoutMs of silence.
   * Session stays alive — the dashboard renders a check-in chip.
   *
   * Hard: force-clears busy state + emits `error` after _hardTimeoutMs.
   * Last-resort kill path for sessions that are genuinely stuck.
   *
   * Stream-stall: active-recovery for the `stream_start fired then
   * nothing` wedge — claude TUI accepting the prompt write, emitting
   * nothing, never returning a Stop hook. #4467 wired the same timer
   * into CliSession + SdkSession; the TUI provider was the outlier, so
   * this wedge surfaced as a "Working…" banner that ticked indefinitely.
   * Default lives in `BaseSession.DEFAULT_STREAM_STALL_TIMEOUT_MS`; only
   * armed when `_streamStallTimeoutMs > 0` (operators can disable via 0).
   *
   * All three are cleared+re-armed on each call, so any progress signal
   * (new hook file processed) resets every window. Mirrors
   * `CliSession._armResultTimeout()`.
   */
  /**
   * #5318 (WP-3.1) — suspend the "claude went silent" backstops while a human is
   * answering an AskUserQuestion: the soft-inactivity, stream-stall, and
   * pre-first-output timers. When a question is pending the HUMAN is the
   * bottleneck, not claude, so these would only fire a misleading
   * force-cancel / stall error / check-in chip mid-answer. The dedicated
   * per-toolUseId `_askUserQuestionWatchdogs` (armed in respondToQuestion) still
   * recover a genuinely wedged form after the answer is written.
   *
   * Deliberately does NOT touch the HARD cap (`_hardTimeout`): that 2h
   * last-resort backstop stays armed even across a pending question, so a human
   * who walks away and never answers still gets force-cleared eventually (and
   * `_handleHardTimeout` keeps its existing pending-answer cleanup). Idempotent.
   */
  _suspendBackstopsForPendingQuestion() {
    this._suspendSilenceBackstops()
    // Disarms + latches the per-turn first-output watchdog. By the time a
    // question is pending the first output (the tool_use) has already arrived,
    // so the watchdog is moot for the rest of this turn anyway.
    this._clearFirstOutputWatchdog()
  }

  /** Clear the two silence timers (soft inactivity, stream stall). Idempotent. */
  _suspendSilenceBackstops() {
    if (this._resultTimeout) { clearTimeout(this._resultTimeout); this._resultTimeout = null }
    if (this._streamStallTimeout) { clearTimeout(this._streamStallTimeout); this._streamStallTimeout = null }
  }

  /**
   * #8529: a hook-routed permission prompt for this session is waiting on a
   * human (ws-permissions parked the hook's POST /permission). That wait is not
   * silence from claude, so the silence backstops are suspended for as long as
   * one is pending, exactly as they are for a pending AskUserQuestion (#5318)
   * and as CliSession and SdkSession already do (#2831).
   *
   * Without this the stream-stall watchdog (default 300 s, armed when the
   * PreToolUse event drained) and the daemon's decision window (300 s, armed
   * when the hook's request arrived) ran side by side on the same prompt, and
   * whichever clock started first tore the turn down or denied it.
   *
   * The HARD cap stays armed, as it does for a pending question. The request
   * itself proves a hook ran this turn, so the first-output watchdog is
   * disarmed too.
   *
   * The handlers themselves are NOT taught to ignore a pending prompt. With the
   * timers cleared here and kept clear by `_armResultTimeout`, they cannot fire
   * under one; and if one ever did, ending the turn through `_teardownTurn`
   * (which expires the prompt, #7382) is the safe outcome, not a silent return.
   */
  _onFirstPermissionPending() {
    this._suspendBackstopsForPendingQuestion()
  }

  /** The last pending prompt was answered or timed out by the daemon: the turn goes on. */
  _onLastPermissionResolved() {
    // Not when the prompts are being abandoned with their turn (below).
    if (this._abandoningPermissions) return
    if (this._isBusy) this._armResultTimeout()
  }

  /**
   * #8529: expiring is ABANDONING, not resolving, and must never re-arm.
   *
   * The base emits `permission_expired` for each id BEFORE it drops them. In a
   * running daemon that event releases the daemon's entry, and the release
   * comes straight back, synchronously, through `notifyPermissionResolved`
   * (event-normalizer's `release_permission` after-effect, then
   * ws-permissions' cleanup). Every caller of this method is tearing a turn
   * down and has not yet cleared `_isBusy`, so without this latch the last
   * release would look like "answered, turn goes on" and re-arm the timers of
   * a turn that is ending.
   */
  _expirePendingPermissions(message) {
    this._abandoningPermissions = true
    try {
      super._expirePendingPermissions(message)
    } finally {
      this._abandoningPermissions = false
    }
  }

  _armResultTimeout() {
    if (this._resultTimeout) clearTimeout(this._resultTimeout)
    if (this._hardTimeout) clearTimeout(this._hardTimeout)
    if (this._streamStallTimeout) clearTimeout(this._streamStallTimeout)
    this._resultTimeout = null
    this._hardTimeout = null
    this._streamStallTimeout = null
    // Hard cap ALWAYS arms — it's the last-resort backstop and stays live even
    // while an AskUserQuestion answer is pending (a human who never answers for
    // hours still gets force-cleared). #5318 suspends only the silence-detecting
    // backstops below.
    this._hardTimeout = setTimeout(() => {
      this._hardTimeout = null
      this._handleHardTimeout()
    }, this._hardTimeoutMs)
    // #5318 (WP-3.1) — while an AskUserQuestion answer is pending, keep the
    // silence backstops suspended even though hook drains (or a defensive
    // re-arm) call through here. Resuming is automatic: PostToolUse clears the
    // pending entry, and the next drain-loop _armResultTimeout() falls through.
    if (this._pendingUserAnswers.size > 0) {
      this._suspendBackstopsForPendingQuestion()
      return
    }
    // #8529: the same while a hook-routed permission prompt is pending, so a
    // hook-drain re-arm cannot resurrect the silence timers under it. The
    // first-output watchdog is left to its own latch here: a pending id that
    // outlived its turn must not switch that watchdog off for the next one.
    if (this._pendingPermissionIds.size > 0) {
      this._suspendSilenceBackstops()
      this._armFirstOutputWatchdog()
      return
    }
    this._resultTimeout = setTimeout(() => {
      this._resultTimeout = null
      this._handleInactivityWarning()
    }, this._resultTimeoutMs)
    // #4638: only arm if configured > 0 (operators can disable via 0).
    if (this._streamStallTimeoutMs > 0) {
      this._streamStallTimeout = setTimeout(() => {
        this._streamStallTimeout = null
        this._handleStreamStall()
      }, this._streamStallTimeoutMs)
    }
    // #4732: first-output watchdog. Independent from the inter-stream
    // stall timer above — that one only re-arms BETWEEN hook events, so
    // a turn where claude TUI accepts the prompt and emits zero hooks
    // gets no protection from it. The first-output timer arms once per
    // turn here, disarms on the first consumed hook event via
    // `_clearFirstOutputWatchdog()`, and on fire calls
    // `_handleFirstOutputTimeout` which routes through `_teardownTurn`
    // with the stream_stall error code so the dashboard chip surfaces
    // through the same wire path. 0 disables.
    this._armFirstOutputWatchdog()
  }

  /**
   * #4732: arm (or re-arm) the pre-first-output silence watchdog.
   * No-op when `_firstOutputTimeoutMs` is 0 (operator opt-out) or
   * when `_firstOutputDisarmed` is true (a hook event was already
   * consumed this turn — re-arming would defeat the disarm). Always
   * clears any existing handle before re-arming so back-to-back
   * `_armResultTimeout` calls produce exactly one live timer.
   *
   * Called from `_armResultTimeout()`. The matching disarm helper
   * (`_clearFirstOutputWatchdog`) is called from the hook-drain loop
   * on first consumed event and from every teardown path (success,
   * error, hard timeout, stream stall, AskUserQuestion stall,
   * destroy) so a late fire cannot land on an idle session.
   */
  _armFirstOutputWatchdog() {
    if (this._firstOutputTimeout) {
      clearTimeout(this._firstOutputTimeout)
      this._firstOutputTimeout = null
    }
    if (this._firstOutputTimeoutMs <= 0) return
    if (this._firstOutputDisarmed) return
    this._firstOutputArmedAt = this._nowMonotonic()
    this._firstOutputTimeout = setTimeout(() => {
      this._firstOutputTimeout = null
      this._handleFirstOutputTimeout()
    }, this._firstOutputTimeoutMs)
  }

  /**
   * #4732: disarm the pre-first-output silence watchdog without
   * affecting the inter-stream stall timer. Called from the hook-drain
   * loop the first time any hook file is consumed, and from every
   * teardown path so a late fire cannot land on a torn-down session.
   * Idempotent and safe to call when the timer was never armed.
   *
   * Sets the per-turn `_firstOutputDisarmed` latch so subsequent
   * `_armResultTimeout` calls (one per consumed hook) don't re-arm
   * the watchdog. The latch is reset to false in `sendMessage` at
   * turn start via `_resetFirstOutputWatchdogForTurn` so the NEXT
   * turn gets a fresh arm cycle.
   */
  _clearFirstOutputWatchdog() {
    if (this._firstOutputTimeout) {
      clearTimeout(this._firstOutputTimeout)
      this._firstOutputTimeout = null
    }
    // #5777: first output (or any teardown) means the submit landed / the turn
    // is over — cancel any pending first-turn submit nudge so a late \r can't
    // land on an idle composer. _clearFirstOutputWatchdog is called from the
    // hook-drain loop on first consumed event and from every teardown path, so
    // this one site covers all of them.
    this._clearFirstTurnSubmitNudge()
    this._firstOutputDisarmed = true
    // #5798: first consumed hook of a turn (or any teardown that routes through
    // here) is the legitimate turn-start boundary — close the reinject
    // stop-and-wait window so a tool_use in a LATER, unrelated turn can't trip
    // the violation WARN. In the hook-drain loop this runs AFTER the per-event
    // _emitToolHookEvent pass (line ~2046 vs the clear at ~2076), so a PreToolUse
    // that IS the first hook of the reinjected turn still fires the WARN first;
    // this clear then prevents any spurious re-fire. Observability-only.
    this._reinjectStopWaitWatch = null
  }

  /**
   * #4732: reset the per-turn `_firstOutputDisarmed` latch so the
   * next turn's `_armResultTimeout` call arms the watchdog fresh.
   * Called from `sendMessage` immediately before the prompt write so
   * a long-lived session with many turns gets first-output protection
   * on every turn (not just the first).
   */
  _resetFirstOutputWatchdogForTurn() {
    this._firstOutputDisarmed = false
  }

  /**
   * #5777: schedule the first-turn submit nudge. A freshly-spawned claude TUI
   * can write status:idle (readiness is a session-FILE check, decoupled from
   * what's rendered) before its composer is actually interactive, so the first
   * message's trailing \r is swallowed and the prompt sits typed-but-unsent
   * until a later keystroke submits it (the manual "go" workaround). This
   * re-sends a bare \r after the nudge window if no hook output has been
   * consumed yet (`!_firstOutputDisarmed`). A bare \r is a no-op on an
   * already-submitted (empty) composer and a submit on a stuck one, so it is
   * safe either way. Retries up to FIRST_TURN_SUBMIT_NUDGE_MAX_ATTEMPTS, then
   * defers to the longer first-output watchdog. Cancelled by
   * _clearFirstOutputWatchdog (first output / any teardown / destroy).
   *
   * #5794 hardening:
   *   - The CALLER (sendMessage) only schedules this for a SINGLE-LINE first
   *     message of each (re)spawn — a multi-line prompt goes through the
   *     bracketed-paste write path where a bare \r is unsafe.
   *   - Belt-and-braces no-op guard: the tick also skips the \r if PTY output
   *     (`_totalOutputBytes`) has grown since arm time. The submit landing
   *     re-renders the TUI (output before any hook), so new output is
   *     independent evidence the composer accepted the submit on a slow-but-
   *     healthy turn — don't risk a stray second submit; defer to the
   *     first-output watchdog instead. Uses the uncapped byte total (not
   *     _outputTail.length, which stops growing at PTY_TAIL_BYTES — #5809).
   *
   * @param {string} messageId
   */
  _scheduleFirstTurnSubmitNudge(messageId) {
    if (!(this._firstTurnSubmitNudgeMs > 0)) return
    this._clearFirstTurnSubmitNudge()
    let attempts = 0
    // #5794 (3): snapshot the total PTY output bytes at arm time. The submit
    // landing makes the TUI re-render (the typed prompt scrolls up, the thinking
    // spinner appears) which arrives as PTY output BEFORE the first hook is
    // written — so growth here is independent evidence the composer accepted the
    // submit, even on a slow-but-healthy turn whose first hook arrives after the
    // window. We re-snapshot before each retry so a nudge that itself produced
    // progress doesn't double-fire. _totalOutputBytes is 0 in the stubbed-term
    // unit tests (no onData wired), so the existing nudge tests still fire.
    // Uses the uncapped byte total, not _outputTail.length — the tail caps at
    // PTY_TAIL_BYTES and would stop growing after a long resume transcript (#5809).
    let bytesAtArm = this._totalOutputBytes
    const tick = () => {
      this._firstTurnSubmitNudgeTimer = null
      // Nothing to nudge if the turn ended/aborted, the PTY died, the composer
      // is gone, or first output already arrived (the submit landed).
      if (!this._isBusy) return
      if (this._activeTurn?.aborted) return
      if (this._ptyExited || !this._term) return
      if (this._firstOutputDisarmed) return
      // #5794 (3): genuine progress since we armed → the submit landed; a stray
      // \r now risks an empty second submit on an already-warm composer. Defer
      // to the first-output watchdog instead of nudging.
      if (this._totalOutputBytes > bytesAtArm) {
        ;(this._log || log).info(`first-turn submit nudge skipped (#5794, msg=${messageId}) — output grew since arm, submit landed`)
        return
      }
      attempts += 1
      try {
        this._term.write('\r')
        ;(this._log || log).info(`first-turn submit nudge #${attempts} (#5777, msg=${messageId}) — no hook output yet, re-sent \\r`)
      } catch (err) {
        ;(this._log || log).warn(`first-turn submit nudge write failed (#5777, msg=${messageId}): ${err.message}`)
        return
      }
      if (attempts < ClaudeTuiSession.FIRST_TURN_SUBMIT_NUDGE_MAX_ATTEMPTS) {
        // Re-snapshot so the next tick's no-progress check measures growth since
        // THIS nudge (if our \r landed the submit, the next tick should skip).
        bytesAtArm = this._totalOutputBytes
        this._firstTurnSubmitNudgeTimer = setTimeout(tick, this._firstTurnSubmitNudgeMs)
      }
    }
    this._firstTurnSubmitNudgeTimer = setTimeout(tick, this._firstTurnSubmitNudgeMs)
  }

  /**
   * #5777: cancel any pending first-turn submit nudge. Idempotent and safe to
   * call when no nudge was ever scheduled.
   */
  _clearFirstTurnSubmitNudge() {
    if (this._firstTurnSubmitNudgeTimer) {
      clearTimeout(this._firstTurnSubmitNudgeTimer)
      this._firstTurnSubmitNudgeTimer = null
    }
  }

  _handleInactivityWarning() {
    if (!this._isBusy) return
    // #5318 (WP-3.1) — defence in depth: never warn while blocked on a human
    // answer (the suspend should already have cleared this timer).
    if (this._pendingUserAnswers.size > 0) return
    const idleMs = this._resultTimeoutMs
    const friendly = formatIdleDuration(idleMs)
    log.info(`Inactivity warning (${friendly}) — session alive, prompting check-in`)
    this.emit('inactivity_warning', {
      messageId: this._currentMessageId,
      idleMs,
      prefab: 'Status update?',
    })
  }

  _handleHardTimeout() {
    if (!this._isBusy) return
    // #5318 (WP-3.1) — NOTE: intentionally NOT guarded on a pending question.
    // The hard cap is the last-resort backstop and must still fire (and run its
    // pending-answer cleanup, #4691) even if a human never answers.
    this._assertBusyHasMessageId('_handleHardTimeout')
    const friendly = formatIdleDuration(this._hardTimeoutMs)
    log.warn(`Hard-cap timeout (${friendly}) — force-clearing busy state`)
    const duration = this._activeTurn ? this._nowMonotonic() - this._activeTurn.startedAt : this._hardTimeoutMs
    // #4641: shared teardown helper. Flags preserve exact historical
    // behaviour — hard-timeout emits stream_end unconditionally (even if
    // messageId is null) and emits error BEFORE _emitResult; stream-stall
    // gates stream_end on messageId and emits error AFTER. Both are kept
    // as-is so this refactor is behaviour-preserving.
    this._teardownTurn('hard_timeout', {
      duration,
      errorPayload: { message: `Response timed out after ${friendly}` },
      errorBeforeResult: true,
      gateStreamEndOnMessageId: false,
    })
  }

  /**
   * #4638: stream-stall active recovery. Fires after
   * `_streamStallTimeoutMs` of silence post-stream_start with no Stop
   * hook, no tool hooks, and no PTY output at all — the wedge mode
   * observed live in v0.9.21 where claude TUI accepts the prompt and
   * then emits nothing forever. Mirrors `CliSession._handleStreamStall`
   * (#4467) and `SdkSession._handleStreamStall` (#4616) so the
   * dashboard's recovery path is provider-agnostic.
   *
   * Distinct from the soft inactivity warning (passive chip after 30
   * min) and the hard cap (force-clear after 2h): this is the ACTIVE
   * recovery in minutes, not hours, so a user staring at a stuck
   * "Working…" banner can retry without waiting for the hard backstop
   * or having to click Stop and hope.
   *
   * Sequence: best-effort Ctrl-C into the TUI (so claude TUI itself
   * unsticks for the next turn) → emit stream_end (pairs with the
   * stream_start fired at turn-start) → _emitResult (sweeps orphan
   * tool_starts, fires synthetic result → agent_idle fan-out via the
   * event-normalizer) → emit error with `code: 'stream_stall'` so the
   * dashboard surfaces a dedicated retry affordance distinct from
   * generic errors.
   */
  _handleStreamStall() {
    if (!this._isBusy) return
    // #5318 (WP-3.1) — defence in depth: a pending human answer is not a stall
    // (the suspend should already have cleared this timer).
    if (this._pendingUserAnswers.size > 0) return
    this._assertBusyHasMessageId('_handleStreamStall')
    // #8223: stated as a fact in the message below, so not rounded (see
    // formatWatchdogDuration). `timeoutMs` rides in the payload so the clients
    // can say how long THIS watchdog waited — the 5-minute mid-turn stall and
    // the 90s first-output one share the `stream_stall` code.
    const friendly = formatWatchdogDuration(this._streamStallTimeoutMs)
    const messageId = this._currentMessageId
    log.warn(
      `Stream stalled (${friendly}, messageId=${messageId}) — clearing busy state for retry`,
    )
    const duration = this._activeTurn ? this._nowMonotonic() - this._activeTurn.startedAt : this._streamStallTimeoutMs
    // #5321 (WP-4.1) — a turn that stalled WITH a logged-out / expired-login
    // banner in its tail is an auth failure, not a generic stall. Upgrade the
    // error so mid-session expiry gives actionable `claude login` guidance
    // instead of "try sending again" (which would just stall again). The tail
    // still holds rendered RESPONSE text here, so false-positive safety rests on
    // the patterns requiring claude's `/login` / `claude login` command token
    // (see AUTH_FAILURE_PATTERNS) — a model merely DISCUSSING auth won't match.
    // #8223: scans only what THIS turn printed, never the older tail.
    const authFail = this._scanTurnOutputForAuthFailure()
    // #8400: a stall that is really a usage limit says so (retrying cannot help).
    const limit = authFail ? null : this._detectTurnUsageLimit()
    // #4641: shared teardown helper. See companion call in _handleHardTimeout
    // for the meaning of the asymmetric flags — preserved here as-is so this
    // refactor introduces no behaviour change.
    this._teardownTurn('stream_stall', {
      duration,
      errorPayload: authFail
        ? { code: AUTH_REQUIRED_CODE, message: AUTH_REQUIRED_MESSAGE }
        : limit
          ? this._usageLimitPayload(limit)
          : {
            code: 'stream_stall',
            message: `Stream stalled — no response for ${friendly}. Try sending again.`,
            timeoutMs: this._streamStallTimeoutMs,
          },
      errorBeforeResult: false,
      gateStreamEndOnMessageId: true,
    })
  }

  /**
   * #7393 — write this session's `--settings` file (the hook sink + permission
   * hook registration) and return its path. The ONE place that decides whether
   * claude is asked for thinking summaries, so the start and the native-route
   * rewrite cannot disagree: `showThinkingSummaries` makes claude request
   * summaries from the API, which is what puts readable text in the transcript's
   * `thinking` blocks (without it the block carries only its signature).
   */
  _writeHookSettings({ permissionsEnabled, nativeRouteNonce = null, projectAllowed = false }) {
    // The spawn's ONE project-settings decision is passed in (see _spawnPty), so the
    // settings file and `--setting-sources` can never disagree.
    this._settingsProjectAllowed = projectAllowed
    return writeHookSettings(this._sinkDir, {
      permissionsEnabled,
      ...(nativeRouteNonce ? { nativeRouteNonce } : {}),
      thinkingSummaries: this._thinkingEnabled,
      enableAllProjectMcpServers: projectAllowed,
    })
  }

  /**
   * #7393 — start of a turn: open its record and arm collection from now.
   * Reasoning is read from the transcript (claude-tui has no stream to read it
   * from), so what separates this turn's blocks from history and from the
   * neighbouring turns is the entry's own timestamp: each record owns the window
   * [sinceMs, untilMs] and a block goes to the record whose window holds its
   * stamp. A previous turn still inside its late window keeps collecting; a
   * block it is owed can land after this turn has started and still goes to it.
   */
  _beginThinkingForTurn() {
    const turn = this._activeTurn
    if (!turn) return
    turn.thinking = null
    if (!this._thinkingEnabled) return
    this._dropStaleThinking() // #8519
    const sinceMs = Date.now()
    turn.thinking = {
      turn,
      sinceMs,
      untilMs: null, // set when the turn is answered
      expiresMono: null,
      streams: new ThinkingStreams((event, data) => this.emit(event, data), turn.messageId),
      seen: new Set(),
    }
    this._thinkingRecords.push(turn.thinking)
    this._transcriptTaskScanner?.startThinkingCapture(sinceMs)
    this._lastThinkingScanMs = this._nowMonotonic()
  }

  /**
   * #7393 — emit the thinking blocks claude has written to the transcript since
   * the last drain, each as its own `thinking: true` stream (see
   * thinking-stream.js). Throttled to `_thinkingScanMs`; `force` bypasses that
   * (right before a hook batch's events, and the final drain at Stop). Only for a
   * live turn; an aborted turn's blocks are dropped when routed. Never throws: reasoning is a nicety,
   * and nothing here may cost a turn its answer.
   */
  _drainTurnThinking({ force = false } = {}) {
    const turn = this._activeTurn
    if (!turn?.thinking) return
    const nowMs = this._nowMonotonic()
    if (!force && nowMs - this._lastThinkingScanMs < this._thinkingScanMs) return
    this._lastThinkingScanMs = nowMs
    this._routeThinking()
  }

  /**
   * #7393 — read the transcript and give each new thinking block to the turn
   * record whose window holds its timestamp. Used by the poll loop (through
   * `_drainTurnThinking`) and by the late timer. Never throws.
   */
  _routeThinking() {
    try {
      if (this._thinkingRecords.length === 0) return
      const scanner = this._resolveTranscriptScanner()
      if (scanner) {
        // Idempotent while active; (re)arms a scanner that was replaced, from the
        // earliest window still open.
        scanner.startThinkingCapture(Math.min(...this._thinkingRecords.map((r) => r.sinceMs)))
        scanner.scan()
        for (const block of scanner.drainThinking()) {
          const rec = this._thinkingRecords.find((r) => block.ts >= r.sinceMs && (r.untilMs === null || block.ts <= r.untilMs))
          if (!rec || rec.turn?.aborted) continue
          if (block.uuid) {
            if (rec.seen.has(block.uuid)) continue
            rec.seen.add(block.uuid)
          }
          // A record that has been answered is past its `result`: its blocks are late.
          // #8519 — the blocks are already drained, so a listener that throws on
          // one must cost that block and not the rest of the pass.
          try {
            rec.streams.emitBlock({ ...block, late: rec.untilMs !== null })
          } catch (err) {
            ;(this._log || log).debug?.(`thinking emit failed (turn ${rec.turn?.messageId}, block ${block.uuid ?? 'n/a'}): ${err?.stack || err?.message} — block skipped`)
          }
        }
      }
    } catch (err) {
      ;(this._log || log).debug?.(`thinking drain failed: ${err?.message} — no reasoning this pass`)
    }
    this._settleThinking()
  }

  /**
   * #7393 — a turn is over. `answered` (the Stop path) opens its late window: the
   * record keeps collecting for `_thinkingLateMs`, driven by a timer, because the
   * block may reach the disk after the Stop hook; the caller has already shown
   * what was there. Any other end (error, abort, interrupt, timeout, stall, PTY
   * exit) has no answer to decorate, so the record is dropped at once.
   */
  _endThinkingForTurn({ answered = false } = {}) {
    const rec = this._activeTurn?.thinking
    if (!rec) return
    this._activeTurn.thinking = null
    if (answered) {
      rec.untilMs = Date.now()
      rec.expiresMono = this._nowMonotonic() + this._thinkingLateMs
      if (!this._thinkingLateTimer && !this._destroying) {
        this._thinkingLateTimer = setInterval(() => this._routeThinking(), Math.max(50, this._thinkingScanMs))
        this._thinkingLateTimer.unref?.()
      }
    } else {
      this._thinkingRecords = this._thinkingRecords.filter((r) => r !== rec)
    }
    this._settleThinking()
  }

  /** #7393 — drop expired late windows; with none left, stop collecting and stop the timer. */
  _settleThinking() {
    const nowMs = this._nowMonotonic()
    this._dropStaleThinking() // #8519
    this._thinkingRecords = this._thinkingRecords.filter((r) => r.expiresMono === null || r.expiresMono > nowMs)
    // #8519 — the timer only serves answered (late) windows. The next turn's own
    // open record is the poll loop's to drain, so it is no reason to keep ticking.
    if (this._thinkingLateTimer && !this._thinkingRecords.some((r) => r.expiresMono !== null)) {
      clearInterval(this._thinkingLateTimer)
      this._thinkingLateTimer = null
    }
    if (this._thinkingRecords.length > 0) return
    this._transcriptTaskScanner?.stopThinkingCapture()
  }

  /**
   * #8519 — a record still open (`untilMs === null`) is only legitimate while it
   * is the active turn's own, and only `_endThinkingForTurn` closes it. A turn-end
   * path that skipped that call would leave its record open for good, and
   * `_routeThinking` would hand every later turn's blocks to it (first match
   * wins). A turn is over once it is no longer the active turn, so drop any open
   * record that is not the live one. Never throws.
   */
  _dropStaleThinking() {
    const live = this._activeTurn?.thinking
    const kept = this._thinkingRecords.filter((r) => r.untilMs !== null || r === live)
    if (kept.length === this._thinkingRecords.length) return
    ;(this._log || log).debug?.('dropping a thinking window left open by an earlier turn')
    this._thinkingRecords = kept
  }

  /** #7393 — destroy(): forget every window and stop the timer. */
  _disposeThinking() {
    this._thinkingRecords = []
    if (this._thinkingLateTimer) { clearInterval(this._thinkingLateTimer); this._thinkingLateTimer = null }
    this._transcriptTaskScanner?.stopThinkingCapture()
  }

  /**
   * #8223 — start of a turn: forget the previous turn's baseline and capture a
   * fresh one. A resumed (or simply long) transcript can already hold an old
   * `authentication_failed` entry, and only an entry NEWER than turn start may
   * fire the fast path below.
   */
  _beginAuthFailureWatchForTurn() {
    this._authFailureBaseline = null
    this._lastAuthTranscriptScanMs = this._nowMonotonic()
    this._checkTranscriptForAuthFailure({ force: true })
    // #8400: and the same for usage limits.
    this._usageLimitBaseline = null
    this._lastUsageLimitScanMs = this._nowMonotonic()
    this._checkTranscriptForUsageLimit({ force: true })
  }

  /**
   * #8223 — has the transcript gained an `authentication_failed` API-error entry
   * since this turn's baseline? Reads through `_scanTranscript()`: the SAME
   * incremental scanner the background-task poll and the observed-model refresh
   * share, and with none of `getBackgroundTaskSnapshot()`'s bookkeeping
   * (`_lastBackgroundTaskKey` / the idle poll). Sharing is safe because the
   * snapshot is cumulative — bytes consumed here still show in the next idle
   * poll tick's snapshot, so the key changes there and nothing is lost.
   *
   * Throttled to `_authTranscriptScanMs` (~1s) so the 150ms poll loop does not
   * stat the transcript on every pass; `force` bypasses it (baseline capture).
   *
   * The baseline is taken from the first scan that can READ the transcript
   * (`authFailureCount` a number): a scan that cannot — no PTY pid or per-PID
   * session file yet, or an unreadable transcript, `null` — leaves it unset
   * rather than baselining against a guess, and a transcript that does not
   * exist yet counts as a known 0. Trade-off: a failure written before the
   * first scan that could read the transcript is folded into the baseline and
   * missed; the 90s first-output watchdog (and its PTY scan) still covers that.
   *
   * Fails quiet: a missing scanner, a missing transcript, a scan error, or
   * transcripts switched off all just mean "no fast path" — never a throw out
   * of the poll loop.
   * @returns {boolean} true when a NEW auth failure has appeared
   */
  _checkTranscriptForAuthFailure({ force = false } = {}) {
    try {
      const now = this._nowMonotonic()
      if (!force && now - this._lastAuthTranscriptScanMs < this._authTranscriptScanMs) return false
      this._lastAuthTranscriptScanMs = now
      const count = this._scanTranscript()?.authFailureCount
      if (typeof count !== 'number') return false
      if (this._authFailureBaseline === null) {
        this._authFailureBaseline = count
        return false
      }
      return count > this._authFailureBaseline
    } catch (err) {
      ;(this._log || log).debug?.(`transcript auth-failure check failed: ${err?.message} — no fast path this pass`)
      return false
    }
  }

  /**
   * #8400 — has the transcript gained a usage-limit / rate-limit / overload
   * entry since this turn's baseline? Same shape as
   * `_checkTranscriptForAuthFailure` (the baseline is the first scan that can read
   * the transcript, a scan that cannot leaves it unset, throttled to
   * `_authTranscriptScanMs`, `force` bypasses the throttle, never throws) and the
   * same shared incremental scanner, so it moves no poll bookkeeping.
   * @returns {import('./claude-tui/usage-limit.js').UsageLimit|null} the limit,
   *   when a NEW entry has appeared
   */
  _checkTranscriptForUsageLimit({ force = false } = {}) {
    try {
      const now = this._nowMonotonic()
      if (!force && now - this._lastUsageLimitScanMs < this._authTranscriptScanMs) return null
      this._lastUsageLimitScanMs = now
      const snapshot = this._scanTranscript()
      const count = snapshot?.usageLimitCount
      if (typeof count !== 'number') return null
      if (this._usageLimitBaseline === null) {
        this._usageLimitBaseline = count
        return null
      }
      return count > this._usageLimitBaseline ? (snapshot.lastUsageLimit ?? null) : null
    } catch (err) {
      ;(this._log || log).debug?.(`transcript usage-limit check failed: ${err?.message} — no fast path this pass`)
      return null
    }
  }

  /**
   * #8400 — the limit THIS turn ran into, for the watchdog handlers that fire
   * when a turn went quiet: the transcript's structured entry first (it does not
   * depend on terminal width), then this turn's PTY output. Never the whole 4KB
   * tail, which a `--resume` fills with re-rendered history (#8223).
   * @returns {import('./claude-tui/usage-limit.js').UsageLimit|null}
   */
  _detectTurnUsageLimit() {
    return this._checkTranscriptForUsageLimit({ force: true })
      ?? classifyUsageLimit(this._outputSinceBytes(this._limitScanFromBytes))
  }

  /**
   * #8400 — the `error` payload that says the limit. The first report of a quota
   * limit (session / weekly / usage / credits) is the full message; a repeat of the
   * same one inside its window (the user sent again and nothing changed) is its
   * one-line `repeatMessage`, so a send is never met with silence and the first
   * card is not duplicated. A limit without an `episodeKey` (a rate limit or an
   * overload) is per request and is always said in full. The turn is torn down once
   * per send, so this is one notice per send, not per poll. Recording the episode
   * here keeps the "said in full once" decision next to the thing that says it.
   * @param {import('./claude-tui/usage-limit.js').UsageLimit} limit
   * @returns {{ code: string, message: string }}
   */
  _usageLimitPayload(limit) {
    if (limit.episodeKey !== null) {
      const now = this._nowMonotonic()
      const prior = this._usageLimitEpisode
      if (prior && prior.key === limit.episodeKey && now - prior.at < this._usageLimitEpisodeMs) {
        ;(this._log || log).info(`usage limit repeated (${limit.episodeKey}) — turn ended with the short notice`)
        return { code: limit.code, message: limit.repeatMessage }
      }
      this._usageLimitEpisode = { key: limit.episodeKey, at: now }
    }
    return { code: limit.code, message: limit.message }
  }

  /**
   * #8400 — a successful turn means the limit has lifted (or was never the
   * reason): the next limit is a new episode and gets its own message.
   */
  _endUsageLimitEpisode() {
    this._usageLimitEpisode = null
  }

  /**
   * #8400 — the transcript says this turn ran into a usage limit: end it now with
   * one plain message instead of letting it sit for a watchdog. Same `_teardownTurn`
   * shape as `_handleTranscriptAuthFailure`; the caller breaks out of the poll
   * loop, so this must always end the turn.
   * @param {import('./claude-tui/usage-limit.js').UsageLimit} limit
   */
  _handleUsageLimit(limit) {
    if (!this._isBusy) return
    this._assertBusyHasMessageId('_handleUsageLimit')
    ;(this._log || log).warn(`transcript recorded a new ${limit.kind} limit entry (baseline ${this._usageLimitBaseline}) — ending the turn`)
    const duration = this._activeTurn
      ? this._nowMonotonic() - this._activeTurn.startedAt
      : 0
    this._teardownTurn('usage_limit', {
      duration,
      errorPayload: this._usageLimitPayload(limit),
      errorBeforeResult: false,
      gateStreamEndOnMessageId: true,
    })
  }

  /**
   * #8934 — at the first-output watchdog: did the TUI print its "issue with the
   * selected model" screen for THIS session's model? Only the post-prompt PTY
   * output is read, and only the screen naming exactly the id we passed to
   * `--model` counts. The sentence is plain text, so the TUI's own echo of a
   * typed prompt (or a quoted reply) can contain it; naming a different model
   * is therefore not evidence about ours. No live scan: a classification made
   * mid-turn would kill healthy turns that merely quote the sentence.
   * @returns {{ code: string, model: string, message: string }|null}
   */
  _detectRejectedModel() {
    if (!this.model) return null
    const found = classifyModelError(this._outputSinceBytes(this._limitScanFromBytes))
    return found && found.model === resolveClaudeCliModelId(this.model) ? found : null
  }

  /**
   * #8223 — the transcript says this turn's API call failed authentication:
   * tear the turn down now with AUTH_REQUIRED instead of letting it sit until the
   * first-output watchdog. Same `_teardownTurn` shape as `_handleFirstOutputTimeout`
   * (result before error, `stream_end` gated on messageId) with its own teardown
   * reason, `'auth_required'`, so the post-mortem logs can tell the two apart.
   */
  _handleTranscriptAuthFailure() {
    // No `_pendingUserAnswers` guard, unlike the watchdog handlers: this runs only
    // while `!_firstOutputDisarmed`, and a pending AskUserQuestion implies a hook
    // was already consumed, so the guard was unreachable — and the caller breaks out
    // of the poll loop unconditionally, so a guard that DID return early would leave
    // `_isBusy` true with nobody polling (and the turn ending as "Stop hook timeout").
    if (!this._isBusy) return
    this._assertBusyHasMessageId('_handleTranscriptAuthFailure')
    ;(this._log || log).warn(
      `transcript recorded a new authentication_failed entry (baseline ${this._authFailureBaseline}) before any output — ${AUTH_REQUIRED_CODE}`,
    )
    const duration = this._activeTurn
      ? this._nowMonotonic() - this._activeTurn.startedAt
      : 0
    this._teardownTurn('auth_required', {
      duration,
      errorPayload: { code: AUTH_REQUIRED_CODE, message: AUTH_REQUIRED_MESSAGE },
      errorBeforeResult: false,
      gateStreamEndOnMessageId: true,
    })
  }

  /**
   * #4732: pre-first-output silence watchdog handler. Fires once per
   * turn when claude TUI accepts the prompt write (writePtyText
   * completed=true) but emits NO hook events for
   * `_firstOutputTimeoutMs`. Distinct from `_handleStreamStall` —
   * that one fires on silence BETWEEN hook events, this one fires on
   * silence BEFORE the first one.
   *
   * Live failure that motivated this (v0.9.32 dogfooding, #4732):
   * `writePtyText completed=true` at T+0; 200s of `hookPoll
   * heartbeat … consumed=0 stopFound=no` with no recovery. claude TUI
   * subprocess had 2.71s CPU after 4 min wall — consistent with a
   * stuck Anthropic API call. User clicked Stop manually.
   *
   * Reuses the `stream_stall` error code so the dashboard's existing
   * recovery chip surfaces without provider-specific wiring. The
   * distinct teardown reason `'first_output_timeout'` keeps the two
   * stall flavors distinguishable in post-mortem logs / metrics.
   */
  _handleFirstOutputTimeout() {
    if (!this._isBusy) return
    // #5318 (WP-3.1) — defence in depth: don't fire while blocked on a human
    // answer. (Normally moot — first output already arrived before any question
    // — but kept symmetric with the other backstop handlers.)
    if (this._pendingUserAnswers.size > 0) return
    // #4642: mirror the invariant check the other teardown sites
    // (`_finishTurnError`, `_handleHardTimeout`, `_handleStreamStall`,
    // `_onAskUserQuestionStall`) emit so a future regression that
    // breaks the `_isBusy ↔ _currentMessageId` construction contract
    // surfaces from THIS path too.
    this._assertBusyHasMessageId('_handleFirstOutputTimeout')
    const elapsedMs = this._firstOutputArmedAt > 0
      ? this._nowMonotonic() - this._firstOutputArmedAt
      : this._firstOutputTimeoutMs
    // #8223: 90s by default — formatIdleDuration read that as "2 minutes".
    const friendly = formatWatchdogDuration(this._firstOutputTimeoutMs)
    log.warn(`first-output watchdog fired (elapsedMs=${elapsedMs}) — claude TUI did not respond`)
    const duration = this._activeTurn
      ? this._nowMonotonic() - this._activeTurn.startedAt
      : this._firstOutputTimeoutMs
    // #5321 (WP-4.1) — upgrade to AUTH_REQUIRED when the pre-first-output
    // silence came WITH a logged-out / expired-login banner (e.g. an expired
    // login on the very first turn after restore). False-positive safety rests
    // on the command-token patterns (see AUTH_FAILURE_PATTERNS), not on the turn
    // having stalled. #8223: only what THIS turn printed — right after a
    // `--resume` the tail still holds re-rendered history.
    const authFail = this._scanTurnOutputForAuthFailure()
    // #8400: silence that is really a usage limit says so (retrying cannot help).
    const limit = authFail ? null : this._detectTurnUsageLimit()
    // #8934: and a model the CLI rejected says so, naming it.
    const modelErr = authFail || limit ? null : this._detectRejectedModel()
    // Mirrors _handleStreamStall's `_teardownTurn` call shape (result
    // before error, gate stream_end on messageId) so the dashboard sees
    // the same fan-out it already handles for the inter-stream stall.
    this._teardownTurn('first_output_timeout', {
      duration,
      errorPayload: authFail
        ? { code: AUTH_REQUIRED_CODE, message: AUTH_REQUIRED_MESSAGE }
        : limit
          ? this._usageLimitPayload(limit)
          : modelErr
            ? { code: modelErr.code, message: modelErr.message, model: modelErr.model }
          : {
            code: 'stream_stall',
            // #7881: the prompt WAS written to the PTY, and a child that printed
            // nothing may still act on it later — so this must not invite a blind
            // resend (a duplicate turn if it does).
            message: `No response from claude TUI within ${friendly}. The message was written to the terminal but nothing confirmed it was received; check the session before sending it again.`,
            timeoutMs: this._firstOutputTimeoutMs,
            delivery: 'uncertain',
            retrySafe: false,
          },
      errorBeforeResult: false,
      gateStreamEndOnMessageId: true,
    })
  }

  /**
   * #4641: shared per-turn teardown for the timeout/stall recovery paths
   * (`_handleHardTimeout`, `_handleStreamStall`). Centralises the cleanup
   * sequence so the next #4286/#4604-class symmetry fix only needs to
   * touch one site.
   *
   * Sequence (matches the historical inline code in both callers):
   *   1. Best-effort Ctrl-C into the PTY so claude TUI unsticks the
   *      in-flight request and returns to its prompt. Doesn't kill the
   *      process — _isBusy=false below lets the next sendMessage proceed.
   *   2. Emit `stream_end` so the dashboard clears `streamingMessageId`.
   *      The two callers disagree on whether to gate on `messageId`
   *      (hard-timeout emits unconditionally, stream-stall gates),
   *      hence the `gateStreamEndOnMessageId` flag — kept asymmetric
   *      because changing either side would alter observable wire
   *      behaviour for a contract-violation edge case (_isBusy=true with
   *      a null _currentMessageId, tracked in #4642).
   *   3. Drop the per-turn attachment dir (#4022), null `_activeTurn`,
   *      clear `_isBusy` + `_currentMessageId`.
   *   4. Clear the pending AskUserQuestion answer slot (#4286), the
   *      askuserquestion-active lock (#4669), and the AskUserQuestion
   *      stall watchdog (#4604) — all symmetric across teardown paths.
   *   5. Emit `error` and `_emitResult` in the order the caller requests.
   *      Hard-timeout historically fired error BEFORE result; stream-stall
   *      after. The order is observable to listeners and the asymmetry
   *      is preserved here verbatim (`errorBeforeResult` flag) so this
   *      refactor is strictly behaviour-preserving — flipping the order
   *      to a single canonical sequence is intentionally OUT OF SCOPE
   *      and tracked separately if ever needed.
   *
   * `errorPayload` is optional — when omitted no error is emitted (none
   * of the current callers exercise this, but it leaves room for future
   * teardown paths that only want the cleanup half).
   */
  /**
   * #7382 (review): `_teardownTurn` is the OTHER turn-end path — the hard cap,
   * the stall watchdog and the first-output watchdog all land here, and none of
   * them reaches `_clearTurnEndState` or `_clearMessageState`. An earlier draft
   * wired only `_clearTurnEndState` and called it "the funnel"; it has two call
   * sites (the success path and `_finishTurnError`), so five of the six ways a
   * TUI turn dies still stranded their prompt. Naming a funnel does not make it
   * one — the same defect #7375 hit, one provider over.
   */
  _teardownTurn(reason, {
    duration,
    errorPayload = null,
    errorBeforeResult = false,
    gateStreamEndOnMessageId = true,
  } = {}) {
    const messageId = this._currentMessageId
    // #4682: per-turn summary log so the wedge-mode teardown paths
    // (hard_timeout, stream_stall) land the same grep-able
    // `sendMessage done` line as the success and _finishTurnError paths.
    // Placed before any state mutation so the helper sees populated
    // turn fields (messageId, startedAt, waitForPrompt*, write*).
    // PR #4681 added the summary helper for the wedge investigation;
    // missing it on the stream-stall path defeated the whole point.
    this._logSendMessageSummary(reason)
    // 1. Best-effort Ctrl-C into the PTY.
    if (this._term) {
      try { this._term.write('\x03') } catch { /* ignore */ }
    }
    // 2. Emit stream_end (gated per caller).
    if (gateStreamEndOnMessageId) {
      if (messageId) this.emit('stream_end', { messageId })
    } else {
      this.emit('stream_end', { messageId })
    }
    // 3. Per-turn attachment + busy-state cleanup. _cleanupTurnAttachments
    // runs BEFORE _activeTurn is nulled so the helper still has access
    // to attachmentsDir; no-op when the turn had no attachments.
    this._expirePendingPermissions('Permission request expired (the turn it belonged to ended before it was answered)')
    // The turn is over, so no turn timer may outlive it. _clearTurnEndState and
    // destroy() clear all three; this path cleared none, which left the others
    // armed on an idle session after any one of them fired.
    this._suspendSilenceBackstops()
    if (this._hardTimeout) { clearTimeout(this._hardTimeout); this._hardTimeout = null }
    this._cleanupTurnAttachments(this._activeTurn)
    this._endThinkingForTurn() // #7393
    this._activeTurn = null
    this._isBusy = false
    this._currentMessageId = null
    // #7396: the Ctrl-C above ended the turn from the outside, so no subagent
    // is exempt -- see `_settleAgentsAtTurnEnd`. Before the result, as the SDK's
    // hard-timeout and stall paths sweep before theirs.
    this._settleAgentsAtTurnEnd(false)
    // 4. AskUserQuestion-related slot/lock/watchdog symmetry. #4802:
    //    explicit `_pendingUserAnswers_clearAll()` (was an implicit
    //    `_pendingUserAnswer = null` via the back-compat setter). Safe
    //    here because _teardownTurn always issues Ctrl-C above
    //    (step 1), so the TUI has dropped its current AskUserQuestion
    //    form — any sibling pending entry can no longer be served and
    //    leaving it would just risk a late respondToQuestion writing
    //    stale keystrokes into whatever form the next turn brings up.
    this._pendingUserAnswers_clearAll()
    this._clearAskUserQuestionLock()
    // #5319 (WP-3.2): Ctrl-C above dropped the TUI's current form, so every
    // per-toolUseId watchdog is now stale — clear them all.
    this._clearAllAskUserQuestionWatchdogs()
    // #4732: clear the pre-first-output watchdog so a teardown via
    // `_handleHardTimeout` / `_handleStreamStall` / `_handleFirstOutputTimeout`
    // can never leak a live handle that would re-fire on a torn-down turn.
    this._clearFirstOutputWatchdog()
    // #4307: drop the ephemeral intra-turn run_in_background tool_use→command
    // map on this turn-end too (matches _clearTurnEndState / base _clearMessageState).
    this._pendingBackgroundCommands.clear()
    this._resetStopRequestState() // #8558
    this._markTurnOutputEnd() // #8454
    // 5. Error + result emit, in the order the caller requests. The two
    // existing callers disagree (hard-timeout: error first; stream-stall:
    // result first), and that asymmetry is preserved exactly.
    const emitResult = () => {
      this._emitResult(
        { cost: null, duration, usage: null, sessionId: this._sessionId },
        reason,
      )
    }
    const emitError = () => {
      if (errorPayload) this.emit('error', errorPayload)
    }
    if (errorBeforeResult) {
      emitError()
      emitResult()
    } else {
      emitResult()
      emitError()
    }
  }

  /**
   * #4013: mid-session permission switch. Unlike CliSession, the TUI
   * does NOT restart its PTY on mode change — env vars on a running
   * process can't be mutated from outside, so we write the new mode to
   * a sidecar file the hook script re-reads on every tool call. The
   * persistent conversation context survives the change. Takes effect
   * on the next tool-call boundary; an in-flight tool that already
   * routed to /permission is unaffected.
   */
  // #5374: BaseSession.setPermissionMode owns the validation + guard and fires
  // this hook after `this.permissionMode` is set, only when the mode changed.
  // #5334 (IP-6): the write is atomic (tmp file + rename(2)) so a concurrent
  // PreToolUse hook `cat` can never read a truncated value and fall through to
  // the stale env var. #7337 moved the implementation to utils/ — CliSession
  // now needs the same channel, and a second hand-written copy of it is the
  // drift class docs/false-safety-guards.md catalogues. Kept as a thin method
  // so subclasses and tests can still stub the write.
  _writePermissionModeSidecarAtomic(path, value) {
    writePermissionModeSidecarAtomic(path, value)
  }

  _onPermissionModeChanged(mode) {
    if (!this._permissionModeFile) {
      if ((this._term || this._spawnInFlight) && this._port && this._hookSecret && !this.skipPermissions) {
        // Startup can continue after its initial write failed. Without a
        // sidecar path the running hook can only use its spawn-time mode.
        log.warn('Permission mode change failed because the provider hook has no mode sidecar')
        return false
      }
      log.info(`Permission mode changed to ${mode} (no sidecar — hook script not active)`)
      return
    }
    try {
      this._writePermissionModeSidecarAtomic(this._permissionModeFile, mode)
      log.info(`Permission mode changed to ${mode} (sidecar updated, no PTY restart)`)
    } catch (err) {
      // Hook precedence is file → env var. If the rename failed the
      // sidecar still holds the previous mode, so the next tool call
      // reads the stale FILE value (not the env var). Be explicit so
      // the operator isn't misled.
      log.warn(`failed to write permission-mode sidecar (${err.message}) — next tool call will use the previously written mode from the sidecar file`)
      return false
    }
  }

  /**
   * Abort the current turn. Sends SIGINT to the persistent PTY — claude's
   * TUI treats Ctrl-C as "cancel current request, return to input prompt"
   * (NOT as a process kill), so the session stays alive and the next
   * sendMessage() works normally.
   */
  interrupt() {
    if (!this._activeTurn) return
    this._activeTurn.aborted = true
    // #8558: a Stop somebody asked for. Arm BaseSession's requested-Stop
    // machinery, as claude-cli / claude-sdk / byok do, so `_finishTurnStopped`'s
    // `result` is confirmed with the one quiet `stopped` and not a red error.
    // `_activeTurn.aborted` is still the discriminator that routes the turn end
    // (it is set here and nowhere else); these two make BaseSession.emit treat
    // the result as a requested Stop. Both are reset when the turn ends
    // (`_resetStopRequestState`).
    this.markIntentionalStop()
    this._noteTurnStopRequested()
    if (this._term) {
      // Write Ctrl-C (0x03) to the PTY rather than killing the process.
      // Claude TUI intercepts it as "cancel current request, return to
      // input prompt", so the session stays alive and the next
      // sendMessage() works normally. Matches _handleHardTimeout.
      try { this._term.write('\x03') } catch { /* ignore */ }
    }
    // #4278 / #4802: drop any pending AskUserQuestion so a subsequent
    // user_question_response can't write into a torn-down context.
    // Explicit `_pendingUserAnswers_clearAll()` (was an implicit
    // `_pendingUserAnswer = null` → Map.clear() via the back-compat
    // setter). Safe here: interrupt() writes Ctrl-C to the PTY above,
    // so the TUI is no longer waiting on any AskUserQuestion form —
    // every sibling pending entry is now equally stale.
    this._pendingUserAnswers_clearAll()
    this._clearAskUserQuestionLock()
    // #4604: cancel the stall watchdogs too. interrupt() does NOT clear
    // _isBusy directly (Ctrl-C surfaces async via _finishTurn*), so without
    // this a watchdog could fire ~30s later and emit a spurious
    // ASK_USER_QUESTION_STALL for a session the user already interrupted.
    // #5319 (WP-3.2): clear every per-toolUseId watchdog.
    this._clearAllAskUserQuestionWatchdogs()
    // #4732: same reasoning for the pre-first-output watchdog. interrupt()
    // doesn't synchronously flip _isBusy=false, so without this clear the
    // watchdog could fire in the 150ms poll-loop window before
    // _finishTurnError runs and emit a spurious stream_stall for a
    // session the user has already interrupted.
    this._clearFirstOutputWatchdog()
  }

  async destroy() {
    this._destroying = true
    this._cancelNativeRouteMarkerWait() // #8979
    this._processReady = false
    this._isBusy = false
    this._disposeThinking() // #7393
    this._activeTurn = null
    // #5315 (WP-2.1) — cancel any pending respawn so a scheduled _respawnPty
    // can't fire after teardown and spawn a fresh claude into a destroyed
    // session. `_destroying` is already true above, so _scheduleRespawn would
    // short-circuit anyway, but a timer already armed before destroy() must be
    // cleared explicitly. _respawning is reset so a re-create of this instance
    // (defensive) starts from a clean state.
    if (this._respawnTimer) { clearTimeout(this._respawnTimer); this._respawnTimer = null }
    this._respawnScheduled = false
    this._respawning = false
    // #4278 / #4802: drop any pending AskUserQuestion so a late
    // user_question_response can't write into a dead PTY. Explicit
    // `_pendingUserAnswers_clearAll()` (was an implicit
    // `_pendingUserAnswer = null` → Map.clear() via the back-compat
    // setter). Unambiguous here: destroy() SIGTERMs the PTY below and
    // nulls `_term`, so every pending entry is permanently unservable.
    this._pendingUserAnswers_clearAll()
    this._clearAskUserQuestionLock()
    if (this._resultTimeout) { clearTimeout(this._resultTimeout); this._resultTimeout = null }
    if (this._hardTimeout) { clearTimeout(this._hardTimeout); this._hardTimeout = null }
    // #4638: clear the stream-stall watchdog on destroy too — otherwise
    // a late fire could land in _handleStreamStall after _term is null,
    // skipping the Ctrl-C path but still emitting events into a dead session.
    if (this._streamStallTimeout) { clearTimeout(this._streamStallTimeout); this._streamStallTimeout = null }
    // #4732: same reasoning for the pre-first-output watchdog — a late
    // fire post-destroy must not emit a stream_stall error into a torn-
    // down listener set or write Ctrl-C into a killed PTY.
    this._clearFirstOutputWatchdog()
    // #4604 / #5319 (WP-3.2): cancel every AskUserQuestion stall watchdog so
    // none can fire a stale ASK_USER_QUESTION_STALL event into a torn-down
    // listener.
    this._clearAllAskUserQuestionWatchdogs()
    // #5431: stop the background-task transcript re-scan so a late tick
    // can't emit background_tasks_changed into a torn-down listener set.
    this._stopBackgroundTaskPoll()
    this._stopObservedModelPoll()
    // #9432 — test-only seam, inert unless a test harness registers a function
    // under this global symbol (tests/_setup.mjs does; production never does).
    // The Symbol.for key is reserved for tests.
    // It runs BEFORE the PTY handle is read so the harness can detach a mock
    // handle whose pid could name a live process, instead of arming the real
    // SIGKILL timer below.
    const testPidBackstop = globalThis[Symbol.for('chroxy.testPtyPidBackstop')]
    if (typeof testPidBackstop === 'function') testPidBackstop(this)
    if (this._term) {
      // #5317 (WP-2.3) — capture the handle + pid BEFORE nulling so the
      // escalation timer (and _onPtyGone's cancel) still have something to act
      // on. SIGTERM first so claude can flush its Stop hook and reap its own
      // tool children; escalate to SIGKILL only if it ignores us.
      const term = this._term
      const pid = term.pid
      this._term = null
      // #5351 review — only signal a PTY we believe is still alive. _onPtyGone
      // does NOT null _term, so after an unexpected exit destroy() can see
      // `_term` non-null AND `_ptyExited` true. The process has already been
      // reaped by then, so sending ANY signal — even SIGTERM — risks hitting a
      // recycled pid. Skip the whole kill path; the PTY is already gone and
      // there's nothing to reap. (Every respawn attempt drops the dead handle
      // first — #8043 — so after one, whether in flight, refused, early-
      // returned or exhausted, `_term` is null or the NEW PTY's handle.)
      if (!this._ptyExited) {
        try { term.kill('SIGTERM') } catch { /* already dead */ }
      }
      // Arm the SIGKILL escalation. _onPtyGone clears this timer when the JS
      // onExit/close/error callback runs, which handles the common case. But that
      // is NOT sufficient on its own to rule out pid reuse: node-pty reaps the
      // child with waitpid() on its internal thread BEFORE it schedules the JS
      // onExit callback, so the OS can recycle the pid in the gap between the
      // reap and our latch being set — and the grace timer + the onExit callback
      // are unordered event-loop tasks. So the timer callback re-checks the
      // _ptyExited latch AND probes liveness with signal 0 before escalating, so
      // a blind `process.kill(-pid)` can't land on a recycled process group.
      if (!this._ptyExited && Number.isInteger(pid) && pid > 0) {
        const graceMs = ClaudeTuiSession.DESTROY_GRACE_MS
        this._killTimer = setTimeout(() => {
          this._killTimer = null
          // The onExit callback has run since we armed the timer → process is
          // already gone (and possibly its pid recycled). Never escalate.
          if (this._ptyExited) return
          // Liveness probe: signal 0 throws ESRCH if the pid is gone. This won't
          // catch a pid that was reaped-then-recycled into a live process, but
          // combined with the _ptyExited latch above it narrows escalation to
          // "the latch never fired AND the pid is still alive" — i.e. a genuinely
          // hung claude, not a recycled stranger.
          try { process.kill(pid, 0) } catch { return /* already exited */ }
          log.warn(`claude PTY (pid=${pid}) did not exit ${graceMs}ms after SIGTERM — escalating to SIGKILL`)
          // Reap the whole process group so claude's tool children die too, not
          // just the session leader. node-pty spawns claude with setsid, so it's
          // its own process-group leader (pgid == pid) and `-pid` targets the
          // group. Fall back to the single pid (and node-pty's own kill) when the
          // group signal isn't deliverable (non-POSIX, or the leader already reaped).
          let killed = false
          if (process.platform !== 'win32') {
            try { process.kill(-pid, 'SIGKILL'); killed = true } catch { /* group gone / not a leader */ }
          }
          if (!killed) {
            try { term.kill('SIGKILL') } catch {
              try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
            }
          }
        }, graceMs)
        // Don't keep the event loop alive solely for the grace timer.
        if (typeof this._killTimer.unref === 'function') this._killTimer.unref()
      }
    }
    // Clean up the per-session sink dir so we don't leak hook payload
    // files under /tmp (#3918). One file per turn (stop) plus 2 per
    // tool call (pre + post) accumulate fast on long-running sessions.
    if (this._sinkDir) {
      try { rmSync(this._sinkDir, { recursive: true, force: true }) }
      catch (err) { log.warn(`sink dir cleanup failed: ${err.message}`) }
      this._sinkDir = null
    }
    // #7875 — release the fd _captureSinkBaseIdentity opened at start() (or
    // the last recreate). Never held open past destroy(): a leaked directory
    // fd is exactly the class of handle-leak #6027 catalogues.
    if (this._sinkBaseFd != null) {
      try { closeSync(this._sinkBaseFd) } catch { /* already closed / best effort */ }
      this._sinkBaseFd = null
    }
    this._sinkBaseIdentity = null
    // Sidecar file lived inside _sinkDir which we just removed — clear
    // the reference so setPermissionMode() after destroy() no-ops cleanly.
    this._permissionModeFile = null
    this._consumedFiles.clear()
    this._clearMessageState()
    // #4307: drop any pending background-shell entries so the session-
    // list snapshot doesn't carry phantom entries past destroy. Done
    // after _clearMessageState (which preserves the pending shells —
    // the #4307 core invariant); the explicit destroy hook is the only
    // path that removes them.
    this._destroyPendingBackgroundShells()
  }
}

// #5559 — copy the moved PTY-write / form-driver methods onto the prototype.
// Class methods are non-enumerable, so Object.assign won't see them; copy the
// own property descriptors verbatim instead (preserving non-enumerability).
// The method bodies are byte-identical to their pre-split form and run with
// `this` bound to the ClaudeTuiSession instance exactly as before.
function applyMixin(targetClass, mixinClass) {
  const proto = mixinClass.prototype
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor') continue
    Object.defineProperty(
      targetClass.prototype,
      name,
      Object.getOwnPropertyDescriptor(proto, name),
    )
  }
}

applyMixin(ClaudeTuiSession, PtyDriverMixin)
// #5617 — FormDriver is no longer mixed onto the prototype; it's an injected
// collaborator constructed per-session (see the constructor) and reached via
// the `respondToQuestion` delegator + `this._formDriver` for the stall callback.
