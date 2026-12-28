import { spawn } from 'child_process'
import { createInterface } from 'readline'
import { BaseSession, buildBaseSessionOpts, reportInputAdmission } from './base-session.js'
import { createLogger } from './logger.js'
import { guardChildStreams } from './child-stream-guard.js'
import { getErrorMessage } from './utils/error-message.js'
import { prepareSpawn } from './utils/win-spawn.js'
import { labelBinarySpawnFailure } from './utils/verify-binary.js'
import { killProcessTree, killRecordedTree, recordProcessTree } from './platform.js'

// #10119: how long an abandoned child gets to honor SIGTERM before it is SIGKILLed.
const ABANDONED_CHILD_KILL_GRACE_MS = 1000

const log = createLogger('jsonl-subprocess-session')

/**
 * JsonlSubprocessSession — shared spawn/readline/event-handling for session
 * providers that drive a CLI as a one-shot JSONL subprocess per message
 * (Codex, Gemini; future: Aider, Ollama).
 *
 * Subclasses supply the binary, the argv builder, the event mapper, and a few
 * descriptive constants; everything else (process lifecycle, readline loop,
 * stderr capture, error propagation, busy-flag bookkeeping) lives here.
 *
 * Required subclass overrides (statics):
 *   - binaryCandidates   — array of absolute binary paths tried in order
 *   - resolvedBinary     — result of resolveBinary(name, candidates)
 *   - apiKeyEnv          — env var name required for start() (e.g. 'OPENAI_API_KEY')
 *   - providerName       — short name used for log prefixes / error text (e.g. 'codex')
 *
 * Optional subclass overrides (statics — defaults derived from providerName):
 *   - displayLabel       — human label used in error text (defaults to providerName)
 *   - messageIdPrefix    — prefix for generated message IDs (defaults to providerName)
 *
 * Note: the required statics above throw when accessed on an unconfigured subclass,
 * but this happens at the time the getter is first read (e.g. during start() or
 * sendMessage()), not at module-load time.
 *
 * Required instance overrides:
 *   - _buildArgs(text)               — argv for spawn; inject model flag etc.
 *   - _buildChildEnv()               — env map passed to spawn (buildSpawnEnv wrapper)
 *   - _processJsonlLine(event, ctx)  — map one parsed JSONL event to emitter calls
 *
 * Optional hooks (default no-op):
 *   - _shouldSkipStderr(msg)         — return true to drop a stderr line entirely
 *   - _emitFallbackResult(ctx)       — fires on close; default emits minimal result
 *
 * The `ctx` passed to _processJsonlLine() / _emitFallbackResult() is mutable
 * and shared across all callbacks for a single sendMessage() invocation:
 *   {
 *     messageId: string,     // id shared by stream_start/delta/end for this turn
 *     didStreamStart: bool,  // has a stream_start been emitted yet?
 *     didEmitResult: bool,   // has the stream produced a `result` event?
 *     proc: ChildProcess,    // the spawned child, exposed for rare edge cases
 *   }
 *
 * Reasoning (#9848): a subclass that streams thoughts uses BaseSession's
 * `_streamThinkingDelta(ctx, text)` and calls `_endThinkingBlock(ctx)` before
 * each tool event and before reply text (history records a stream when it
 * ends, so this keeps a rebuild in the live order). Close ends any block left
 * open; the helper is a no-op when none is.
 */

const DEFAULT_STDERR_CAP = 1024
const STDERR_SLICE_FOR_ERROR = 500

export class JsonlSubprocessSession extends BaseSession {

  // ------------------------------------------------------------------
  // Static overrides — all throw by default so misconfigured subclasses
  // fail loudly at module-load time rather than at first sendMessage().
  // ------------------------------------------------------------------

  static get binaryCandidates() {
    throw new Error(`${this.name}.binaryCandidates must be overridden`)
  }

  static get resolvedBinary() {
    throw new Error(`${this.name}.resolvedBinary must be overridden`)
  }

  static get apiKeyEnv() {
    throw new Error(`${this.name}.apiKeyEnv must be overridden`)
  }

  /**
   * #6563 — whether this provider can authenticate WITHOUT `apiKeyEnv` set
   * (e.g. Codex OAuth tokens in ~/.codex/auth.json from `codex login`). When
   * true, start() does NOT throw on a missing env var. Base default: false
   * (env-var-only). A subclass with a non-env credential source overrides this
   * to reuse the SAME probe its resolveAuth()/preflight use, so display, runtime,
   * and preflight share one definition of "authenticated".
   */
  static hasAlternativeCredentials() {
    return false
  }

  static get providerName() {
    throw new Error(`${this.name}.providerName must be overridden`)
  }

  static get displayLabel() {
    return this.providerName
  }

  static get messageIdPrefix() {
    return this.providerName
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  constructor(opts = {}) {
    // #5367: forward every BaseSession opt via the canonical picker (preserves
    // the #3805 / #4660 / #3899 / #4790 / #5288 plumbing that this middle layer
    // historically had to re-declare by hand — the trap documented in
    // [[feedback_jsonl_subprocess_middle_layer]]). The lone override is
    // permissionMode, which defaults to 'auto' for subprocess providers.
    super(buildBaseSessionOpts(opts, { permissionMode: opts.permissionMode || 'auto' }))
    // JsonlSubprocessSession-local opt (not a BaseSession opt).
    const { resumeSessionId } = opts
    // #3865: accept resumeSessionId from constructor so SessionManager's
    // serializeState/restoreState path carries a captured Codex thread_id
    // across server restarts. Without this, persistence was wired up at
    // every layer EXCEPT here, so restored Codex sessions silently lost
    // their thread and the user experienced the same "context loss" the
    // PR was supposed to fix.
    this.resumeSessionId = resumeSessionId || null
    this._process = null
    // Skills MVP (#2957) — providers without a system-prompt flag (Codex,
    // Gemini) prepend skills text to the first user message only.
    this._skillsPrepended = false
    // #4881: provider parity with CliSession's #4602 _intentionalStop flag.
    // Set by `interrupt()` immediately before SIGINT-ing the child, then
    // consumed inside `proc.on('close')` so a user-initiated Stop:
    //   - suppresses the loud "{provider} process exited with code N" error
    //     emit (SIGINT exits the JSONL subprocess with code 130 or null
    //     depending on the CLI), and
    //   - emits a single transient `stopped` event with the exit `code` so
    //     the dashboard/mobile UX can render the same quiet confirmation
    //     surface PR #4868 wired for CliSession.
    // Single-use: cleared on every close path (close, destroy) so the flag
    // never leaks past one sendMessage cycle. Matches CliSession's
    // capture-and-clear discipline in `_handleChildClose`.
    // The flag itself is declared+initialized on BaseSession (#5375).
  }

  start() {
    const envVar = this.constructor.apiKeyEnv
    // #6563: OAuth-only providers (Codex via `codex login`) have no env key — the
    // child authenticates from its OAuth file (e.g. ~/.codex/auth.json; HOME is
    // forwarded to the child). Only throw when there is NEITHER the env var NOR an
    // alternative credential source, so a `codex login`-only user isn't rejected
    // by the runtime despite resolveAuth() reporting ready.
    if (!process.env[envVar] && !this.constructor.hasAlternativeCredentials()) {
      throw new Error(`${envVar} environment variable is not set`)
    }
    this._processReady = true
    process.nextTick(() => {
      this.emit('ready', { sessionId: null, model: this.model, tools: [] })
    })
  }

  /**
   * #8502: true from the moment this turn's `result` is emitted until the child
   * has exited and `_isBusy` has cleared (the close handler, which then emits
   * `busy_cleared`). The result precedes the end of the busy window for this
   * family, so a session list built in between would say a finished session is
   * busy; the forwarder holds the result-time list back while this is true.
   * @returns {boolean}
   */
  get busyClearedOwed() {
    return this._busyClearedOwed === true
  }

  destroy() {
    this._destroying = true
    this._busyClearedOwed = false
    this._processReady = false
    this._isBusy = false
    // #4881: clear so a teardown after interrupt() never leaks the flag past
    // this session instance. Mirrors CliSession.destroy() (#4602).
    this._clearIntentionalStop()
    if (this._process) {
      // #6643 — on Windows SIGTERM only TerminateProcess-es the cmd.exe shim
      // wrapping a `.cmd` provider (codex/gemini/…), orphaning the real node
      // grandchild (there is no forceKill escalation on this path). Reap the
      // whole tree; POSIX behaviour is an identical graceful SIGTERM.
      killProcessTree(this._process)
      this._process = null
    }
    this.removeAllListeners()
  }

  interrupt() {
    if (!this._process) return
    // #4881: mark the imminent child exit as user-initiated so the
    // proc.on('close') handler suppresses the "exited with code N" error and
    // instead emits a quiet `stopped` event with the exit code. Cleared in
    // the close handler (single-use, mirrors CliSession #4602).
    this.markIntentionalStop()
    try {
      this._process.kill('SIGINT')
    } catch { /* already dead */ }
  }

  setPermissionMode(_mode) {
    // Subprocess providers don't support mode switching mid-flight. Subclasses
    // may override if their CLI gains support.
  }

  // ------------------------------------------------------------------
  // Required subclass methods
  // ------------------------------------------------------------------

  /** @returns {string[]} argv passed to spawn() */
  _buildArgs(_text) {
    throw new Error(`${this.constructor.name}._buildArgs must be overridden`)
  }

  /**
   * Called once when a turn's child exits non-zero (not on a user Stop). Default no-op.
   * @param {number} _code the exit code
   * @param {object} _ctx   the turn's context (what `_processJsonlLine` mutated)
   */
  _onTurnFailed(_code, _ctx) {}

  /** @returns {object} env map passed to spawn() */
  _buildChildEnv() {
    throw new Error(`${this.constructor.name}._buildChildEnv must be overridden`)
  }

  /**
   * Map a single parsed JSONL event to emitter calls. Mutate `ctx` to flip
   * didStreamStart / didEmitResult as appropriate.
   *
   * @param {object} _event  parsed JSON line
   * @param {object} _ctx    shared per-sendMessage mutable context
   */
  _processJsonlLine(_event, _ctx) {
    throw new Error(`${this.constructor.name}._processJsonlLine must be overridden`)
  }

  // ------------------------------------------------------------------
  // Optional subclass hooks
  // ------------------------------------------------------------------

  /** Return true to silently drop a stderr line (e.g. node DeprecationWarning). */
  _shouldSkipStderr(_msg) {
    return false
  }

  /**
   * Emitted from close when the JSONL stream never produced a `result`.
   * Default: emit a minimal result so clients transition from busy → idle.
   * Codex overrides to only emit when turn.completed was missing.
   */
  _emitFallbackResult(_ctx) {
    this.emit('result', { cost: null, duration: null, usage: null, sessionId: null })
  }

  // ------------------------------------------------------------------
  // sendMessage — the shared runtime
  // ------------------------------------------------------------------

  async sendMessage(text, attachments, sendOptions = {}) {
    if (!this._processReady) {
      this.emit('error', { message: 'Session is not running' })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'not_runnable', message: 'The provider session is not running.',
      })
      return
    }
    if (this._isBusy) {
      this.emit('error', { message: 'Session is busy' })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'busy', message: 'The provider session is busy.',
      })
      return
    }
    if (attachments && attachments.length > 0) {
      this.emit('error', {
        message: `${this.constructor.displayLabel} provider does not support attachments`,
      })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'unsupported_attachments', message: 'This provider does not support attachments.',
      })
      return
    }

    const Klass = this.constructor
    // #8035: re-verify the binary before every turn, not just at session
    // create. `_gatedSpawnBinary` (BaseSession) re-runs the full binary gate
    // against the create-time-pinned path when SessionManager wired a
    // `spawnPreflight` (block-mode hash mismatch, quarantine, a vanished
    // pinned binary, … all refuse here), and falls back to a plain
    // `Klass.resolvedBinary` read when no gate was wired (a direct
    // constructor call that bypassed SessionManager, or a test) — the
    // pre-#8035 behavior for that case. Deliberately BEFORE `_isBusy = true`
    // and the skills-prepend bookkeeping below: a refusal here must leave the
    // session idle and untouched, exactly as if sendMessage had never been
    // called, so a retry (once the binary is fixed) behaves like a first
    // attempt rather than a resumed one.
    let spawnBinary
    try {
      spawnBinary = this._gatedSpawnBinary(Klass.providerName)
    } catch (err) {
      this._refuseTurnBeforeDispatch(err, sendOptions, log)
      return
    }
    this._isBusy = true
    // `{providerLabel}-msg-{bootPrefix}-{counter}` — the bootPrefix from
    // BaseSession ensures messageIds from different server boots can never
    // collide with the dashboard's localStorage cache (#3700). Without
    // it, Codex/Gemini sessions would still hit the same collision class
    // that CliSession/SdkSession were fixed for.
    this._currentMessageId = `${Klass.messageIdPrefix}-msg-${this._messageIdPrefix}-${++this._messageCounter}`

    // Skills MVP (#2957) — prepend skills text to the first user message when
    // the provider has no system-prompt flag (Codex, Gemini). Only done once
    // per session; subsequent messages flow through unmodified.
    //
    // Per-skill injection mode (#3200): subprocess providers have only one
    // injection channel — the user message. Skills that asked for
    // `injection: append` / `system` (the system-prompt channel) have
    // nowhere else to land here, so we concatenate both buckets. The
    // provider-default mode for Codex / Gemini is `prepend`, so in
    // practice every loaded skill ends up in the prepend bucket and the
    // system-prompt bucket is empty; the concat is defensive against
    // user-authored frontmatter that pins `injection: append` explicitly.
    //
    // Header dedupe (#3228): build the combined payload via
    // `_buildCombinedSkillsPrefix()` so the `# User skills` header is
    // rendered exactly once at the top. The previous implementation
    // concatenated the string outputs of `_buildPrependPrompt()` and
    // `_buildSystemPrompt()` directly; each carries its own header and
    // the join produced two headers in the user-message prefix.
    //
    // The `_skillsPrepended` flag is flipped AFTER the spawn succeeds (#3225).
    // If spawn throws synchronously, leaving the flag false ensures the next
    // sendMessage() retry still includes the skills text — otherwise a
    // failed first turn would leak the skill bucket forever.
    let effectiveText = text
    let willPrependSkills = false
    if (!this._skillsPrepended) {
      const combined = typeof this._buildCombinedSkillsPrefix === 'function'
        ? this._buildCombinedSkillsPrefix()
        : ''
      if (combined) {
        effectiveText = `${combined}\n\n---\n\n${text}`
      }
      willPrependSkills = true
    }

    const args = this._buildArgs(effectiveText)
    let proc
    // Captured once here so the spawn-time backstop (#6708) verifies the EXACT
    // binary this attempt used — both the sync catch below and the async
    // proc.on('error') handler — rather than a fresh re-resolve that could land
    // on a different path than the one that failed.
    let attemptedBinary = null
    try {
      // #6484 — the resolver can hand us a `.cmd` shim on Windows (npm-only host,
      // no native `.exe`); spawning a `.cmd` via child_process throws EINVAL on
      // Node 24, so route it through cmd.exe with proper escaping — the same
      // prepareSpawn cli-session.js uses. No-op for a `.exe` and on POSIX.
      // The prepareSpawn(spawnBinary, args) call is kept verbatim (the #6484
      // source guard scans for it, updated by #8035 to the gated spelling);
      // attemptedBinary captures the same binary for the #6708 spawn-time
      // backstop (err.path is preferred at the catch sites, this is only the
      // fallback). #8035: `spawnBinary` is the gate-verified path resolved
      // above, not a fresh `Klass.resolvedBinary` read — see the comment at
      // its declaration.
      attemptedBinary = spawnBinary
      const spawnSpec = prepareSpawn(spawnBinary, args)
      proc = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: this.cwd,
        // We pass the prompt as argv, not stdin. Some CLIs, notably
        // `codex exec`, treat an open stdin pipe as extra prompt input and
        // wait for EOF forever, leaving the session stuck busy.
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this._buildChildEnv(),
        ...spawnSpec.options,
      })
    } catch (err) {
      // spawn() can throw synchronously (EINVAL for a bad `.cmd` on Node 24,
      // etc.) — leave _skillsPrepended false so a retry still injects the
      // skills text. Reset busy state and surface the error to the caller.
      this._isBusy = false
      // #6708 — a spawn failure AFTER preflight passed means the binary changed
      // out from under us (quarantined / moved / removed by XProtect between
      // session-create and this turn). Re-verify the ATTEMPTED path so the error
      // names the real cause + fix instead of an opaque failure.
      const labeled = labelBinarySpawnFailure({
        attemptedPath: err?.path || attemptedBinary,
        binary: Klass.providerName,
      })
      this.emit('error', {
        message: labeled || getErrorMessage(err, `Failed to spawn ${Klass.providerName}`),
      })
      reportInputAdmission(sendOptions, {
        status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
        reason: 'spawn_failed', message: 'The provider process could not be started.',
      })
      return
    }

    // child_process.spawn() returning a ChildProcess does not prove that the
    // executable launched: ENOENT/EACCES arrive asynchronously via `error`.
    // Attach both admission listeners immediately, before any other setup, and
    // distinguish launch failure from errors after the child's `spawn` event.
    // #10114: and this call settles only once one of them has reported. The input
    // handler reads a send that settles with no outcome as one that wrote nothing
    // (its continuation seed is owed again); here argv is already handed to a child,
    // so the outcome must come first.
    let admissionReported = false
    let launchDecided
    const launchOutcome = new Promise((resolve) => { launchDecided = resolve })
    const reportAdmissionOnce = (admission) => {
      if (admissionReported) return
      admissionReported = true
      try {
        reportInputAdmission(sendOptions, admission)
      } finally {
        launchDecided()
      }
    }
    // #10116: everything from here to the end of the wiring runs with the prompt already
    // in a child's argv. A throw in it must not settle this call before the launch outcome
    // is reported (the input handler would return a continuation seed the child has, and
    // the transcript would be sent again). So the wiring is guarded: on a throw the child
    // is abandoned (killed, the session left idle), and the call still waits for the
    // outcome before it rejects. If the admission listeners themselves were never
    // attached, nothing will report the launch, so the outcome is `uncertain` (consumed).
    let admissionListening = false
    let rl = null
    let abandoned = false
    try {
      proc.once('spawn', () => {
        reportAdmissionOnce({ status: 'accepted', delivery: 'dispatch_started' })
      })
      proc.once('error', () => {
        reportAdmissionOnce({
          status: 'rejected', delivery: 'not_dispatched', retrySafe: true,
          reason: 'spawn_failed', message: 'The provider process could not be started.',
        })
      })
      admissionListening = true

      // Spawn succeeded: argv is committed to the wire, so flip the flag.
      if (willPrependSkills) {
        this._skillsPrepended = true
      }

      this._process = proc

      const ctx = {
        messageId: this._currentMessageId,
        didStreamStart: false,
        didEmitResult: false,
        proc,
      }
      // Two buffers: `stderrBuf` collects high-signal lines (those the
      // subclass did NOT skip via _shouldSkipStderr); `rawStderrBuf` collects
      // every line as a fallback so non-zero exits never surface as a bare
      // "exited with code N" with no detail (#3834). A subclass filter that's
      // too aggressive — or a CLI that writes its real failure reason in a
      // line that doesn't match the filter — would otherwise hide the cause.
      let stderrBuf = ''
      let rawStderrBuf = ''

      rl = createInterface({ input: proc.stdout })

      rl.on('line', (line) => {
        if (this._destroying) return
        const event = this._parseJsonLine(line)
        if (!event) return
        this._processJsonlLine(event, ctx)
        // #8502: the result went out while the child is still alive and busy; the
        // close handler owes the refresh once it has cleared busy. Set after the
        // emit, in the same synchronous stack, before the forwarder's microtask.
        if (ctx.didEmitResult && this._process === proc) this._busyClearedOwed = true
      })

      proc.stderr.on('data', (chunk) => {
        if (this._destroying) return
        // Split per-line so _shouldSkipStderr is applied to each line individually.
        // A single data chunk may contain multiple lines; trimming the whole chunk
        // would cause a skippable line (e.g. DeprecationWarning) to suppress real
        // error lines that share the same chunk.
        const lines = chunk.toString().split('\n')
        for (const line of lines) {
          const msg = line.trim()
          if (!msg) continue
          if (rawStderrBuf.length < DEFAULT_STDERR_CAP) {
            rawStderrBuf += (rawStderrBuf ? '\n' : '') + msg
          }
          if (this._shouldSkipStderr(msg)) continue
          if (stderrBuf.length < DEFAULT_STDERR_CAP) {
            stderrBuf += (stderrBuf ? '\n' : '') + msg
          }
        }
      })

      // #5324 (WP-5.2) — guard the child's stdout/stderr streams against an
      // unhandled 'error' event that would crash the daemon. Shared helper (P2-9);
      // `_destroying` flips after attach so it is read lazily.
      guardChildStreams(proc, { destroying: () => this._destroying, log, label: Klass.providerName })

      proc.on('close', (code) => {
        // #10116: only this turn's child clears the session's state; an abandoned one
        // (its wiring threw) was already cleared and must not touch a later turn's.
        if (abandoned) return
        if (this._process === proc || this._process === null) {
          this._process = null
          this._isBusy = false
          this._busyClearedOwed = false
        }
        // #4881: capture-and-clear BEFORE the _destroying short-circuit so the
        // flag never leaks past a close even when destroy() fires first.
        // Mirrors CliSession._handleChildClose (#4602).
        const wasIntentionalStop = this._consumeIntentionalStop()
        if (this._destroying) return
        // Reasoning first: history records a stream when it ends (#9821 / #9848).
        this._endThinkingBlock(ctx)
        if (ctx.didStreamStart) {
          this.emit('stream_end', { messageId: ctx.messageId })
          ctx.didStreamStart = false
        }
        if (wasIntentionalStop) {
          // #4881: user clicked Stop — interrupt() set the flag, SIGINT brought
          // the child down. Skip the loud "{provider} process exited with code
          // N" error surface and emit the quiet `stopped` event for parity
          // with CliSession (#4868). SIGINT typically exits with 130 or null
          // depending on the CLI; both are user-initiated and not crashes.
          this.emit('stopped', { code, stopRequested: true }) // #9241
          // #9241: BaseSession answered a Stop before any output with the marker, which IS
          // this turn's one terminal result; the fallback below would be a second.
          if (this._stopMarkerEmitted) ctx.didEmitResult = true
        } else if (code !== 0 && code !== null) {
          // Hook for a provider that must forget per-turn state a failed turn proves bad.
          this._onTurnFailed(code, ctx)
          // Prefer high-signal stderr; fall back to raw so the user always
          // sees *some* explanation when the child died.
          const sourceBuf = stderrBuf || rawStderrBuf
          // #3841 — surface a one-shot warning when the raw fallback was the
          // only signal. That means the subclass's _shouldSkipStderr filter
          // swallowed every stderr line yet the child still died, so the
          // filter is over-aggressive and worth tightening.
          if (!stderrBuf && rawStderrBuf) {
            log.warn(
              `[${Klass.providerName}] _shouldSkipStderr filtered all stderr but child exited ${code} — using raw fallback`,
            )
          }
          const detail = sourceBuf ? `: ${sourceBuf.slice(0, STDERR_SLICE_FOR_ERROR)}` : ''
          this.emit('error', {
            message: `${Klass.displayLabel} process exited with code ${code}${detail}`,
          })
        }
        if (!ctx.didEmitResult) {
          this._emitFallbackResult(ctx)
        } else {
          // #8502: this turn's `result` went out when its JSONL line was parsed,
          // while the child was still exiting and `_isBusy` was still true, so the
          // session_list that result triggered said busy. Nothing else announces
          // that busy has now cleared, so a client that is not viewing the session
          // would keep showing it working. The forwarder refreshes the list on this.
          this.emit('busy_cleared', {})
        }
      })

      proc.on('error', (err) => {
        if (abandoned) return
        if (this._process === proc || this._process === null) {
          this._process = null
          this._isBusy = false
          this._busyClearedOwed = false
        }
        // Spawn-level error (ENOENT, EACCES, etc.) means the argv never
        // reached a real process — revert `_skillsPrepended` so the next
        // sendMessage retry still injects the prepend bucket (#3225). We
        // can't distinguish a launch failure from a runtime crash via this
        // event alone, but in practice 'error' on a ChildProcess fires for
        // launch failures; runtime crashes flow through 'close' with a
        // non-zero exit code (where the argv DID reach the process, so
        // the flag rightly stays true).
        if (willPrependSkills) {
          this._skillsPrepended = false
        }
        if (this._destroying) return
        // #6708 — a launch failure here (async ENOENT/EACCES is the REAL missing-
        // /quarantined-binary path; the sync catch above only sees Node-24 `.cmd`
        // EINVAL) → label the ATTEMPTED path's cause + fix instead of a bare ENOENT.
        const labeled = labelBinarySpawnFailure({
          attemptedPath: err?.path || attemptedBinary,
          binary: Klass.providerName,
        })
        this.emit('error', {
          message: labeled || err.message || `Failed to spawn ${Klass.providerName}`,
        })
      })
    } catch (err) {
      if (!admissionListening) {
        reportAdmissionOnce({
          status: 'uncertain', delivery: 'unknown', retrySafe: false,
          reason: 'launch_setup_failed',
          message: 'The provider process was started but could not be wired up; it may have received the input. Check the session before resending.',
        })
      }
      abandoned = true
      // The abandoned child is killed, and its runtime `error` handler (which reverts the
      // flag on the launch-failure path) may never have been attached: revert it here so
      // the next send still injects the skills (#3225).
      if (willPrependSkills) this._skillsPrepended = false
      this._abandonLaunchedChild(proc, err, rl)
      throw err
    } finally {
      await launchOutcome
    }
  }

  /**
   * #10116: the wiring of a launched child threw. Nothing would read its output or see it
   * exit, so it is killed and the session is left idle (not stuck busy), and the throw is
   * surfaced as a session error. Every step is best-effort: this runs after something
   * already failed.
   * Its readline and stderr listeners are detached; the close/error handlers, if they
   * were attached, return early for an abandoned child.
   * @param {import('child_process').ChildProcess} proc
   * @param {unknown} err
   * @param {import('readline').Interface|null} rl
   */
  _abandonLaunchedChild(proc, err, rl) {
    const Klass = this.constructor
    if (this._process === proc || this._process === null) {
      this._process = null
      this._isBusy = false
      this._busyClearedOwed = false
    }
    try { rl?.close() } catch { /* best-effort */ }
    try { proc?.stderr?.removeAllListeners?.('data') } catch { /* best-effort */ }
    // A late launch or stream error must not reach an emitter with no listener.
    for (const emitter of [proc, proc?.stdout, proc?.stderr]) {
      try { emitter?.on?.('error', () => {}) } catch { /* best-effort */ }
    }
    // Only a child that has a pid: one whose launch failed has none, and signalling it
    // could reach this process's own group.
    // #10119: the whole tree, then SIGKILL after a grace window. The descendants are
    // recorded BEFORE the first signal: a provider that honours SIGTERM exits at once and
    // its worker (reparented, so no longer reachable by a walk) may ignore it. The forced
    // pass signals the recorded set even though the parent has exited, each only while it
    // is still the same process (killRecordedTree). The timer is unref'd and is not
    // cleared on the parent's exit, because that is exactly when it is needed.
    if (Number.isInteger(proc?.pid) && proc.pid > 0) {
      let recorded = []
      try { recorded = recordProcessTree(proc) } catch { /* best-effort */ }
      try { killRecordedTree(proc, recorded) } catch { /* best-effort */ }
      const grace = setTimeout(() => {
        // A parent that ignored SIGTERM may have spawned since: walk it again and add what
        // is new (a parent that has exited cannot be walked; its recorded set stands).
        try {
          if (proc.exitCode == null && !proc.signalCode) {
            const known = new Set(recorded.map((r) => r.pid))
            for (const r of recordProcessTree(proc)) if (!known.has(r.pid)) recorded.push(r)
          }
        } catch { /* best-effort */ }
        try { killRecordedTree(proc, recorded, { force: true, handleOnly: true }) } catch { /* best-effort */ }
      }, ABANDONED_CHILD_KILL_GRACE_MS)
      if (typeof grace.unref === 'function') grace.unref()
    }
    log.error(`[${Klass.providerName}] wiring the launched child failed; killed it: ${getErrorMessage(err, 'unknown error')}`)
    if (!this._destroying) {
      this.emit('error', { message: `${Klass.displayLabel} could not be started: ${getErrorMessage(err, 'setup failed')}` })
    }
  }
}
