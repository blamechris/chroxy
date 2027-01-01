import { EventEmitter } from 'events'
import { execFile } from 'child_process'
import { buildClaudeLaunchEnv } from './utils/spawn-env.js'
import { randomUUID } from 'crypto'
import { cliHelpAdvertisesFlag, cliHelpFlagArity, isSafeArgvValue } from './utils/argv-safety.js'
import { CliSession } from './cli-session.js'
import { claudeSettingSourcesValueFor, projectSettingsAllowedAsync, projectSettingsDecidedWithoutScan } from './claude-setting-sources.js'
import { createLogger } from './logger.js'

const log = createLogger('web-task-manager')

/**
 * Manages Claude Code Web tasks (cloud sandbox delegation).
 *
 * Web tasks are fire-and-forget cloud operations launched via the `&` prefix.
 * Unlike sessions, they run in Anthropic's infrastructure, not locally.
 *
 * Lifecycle: pending → running → completed | failed
 *
 * Feature detection:
 *   Parses `claude --help` at startup to check for `--remote` and `--teleport`
 *   flags. When unavailable, launchTask() returns a clear error message.
 *   Detection runs once at daemon start and latches via `_detected` — no
 *   caller in this codebase invokes `detectFeatures()` again afterwards, so
 *   picking up a newly-upgraded CLI's flags requires a daemon restart (#7299).
 *
 * Events:
 *   task_created  { task }           - New task launched
 *   task_updated  { task }           - Task status changed
 *   task_error    { taskId, message } - Task failed or launch error
 *
 * #8039 — every spawn below (feature detection, launch, teleport) used to run
 * a BARE `claude` resolved by the OS's own PATH lookup: no existence check,
 * no quarantine check, no opt-in provenance verification. In
 * `binaryProvenance.mode: 'block'` a hash-mismatched `claude` still ran here
 * unchecked, even though the exact same binary would refuse a fresh chat
 * session. `_verifyBinary()` routes every spawn through
 * `SessionManager.verifyOneShotExecutable(ProviderClass)` — the #8030 verified
 * one-shot resolver, generalized by #8036 to take an explicit provider class
 * — reusing the SAME gate the codex model-catalog probe now uses rather than
 * writing a second one. This class has no create-time session to pin a path
 * from, so the gate re-runs fresh on every call. What that gate actually
 * checks depends on `CliSession.preflight` (`cli-session.js`): existence,
 * quarantine, and the opt-in provenance/signature gate — CliSession declares
 * no `requiresDirectExec` and no `minVersion`, so the direct-exec shim
 * refusal and the version floor `runProviderPreflight` supports for OTHER
 * providers are no-ops here (#8060 review — the earlier text overclaimed
 * this). One concrete consequence: `execFile` is called directly here, with
 * none of `CliSession`'s own spawn-time `.cmd`-shim routing, so on a
 * `.cmd`-only Windows host the gate still passes and a launch/teleport then
 * fails with an unlabeled `spawn EINVAL` rather than a diagnosed shim
 * refusal — tracked as a follow-up, not fixed in this PR.
 */

const POLL_INTERVAL_MS = 10_000 // 10s between status checks
const MAX_TASKS = 100 // evict oldest completed/failed tasks beyond this
const MAX_POLL_COUNT = 60 // 60 polls × 10s = 10 min max poll duration

export class WebTaskManager extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {string} [opts.cwd]
   * @param {object|null} [opts.sessionManager] - #8039: supplies
   *   `verifyOneShotExecutable(ProviderClass)`. Production (ws-server.js)
   *   always passes the real daemon `SessionManager`; a manager constructed
   *   with none refuses every spawn (fail closed — see `_verifyBinary`).
   * @param {Function} [opts.providerClass] - #8039: the provider class whose
   *   preflight is verified. Defaults to `CliSession` ('claude-cli') — web
   *   tasks always shell out to the `claude` CLI binary via `execFile`
   *   (`buildRemoteTaskArgs` / `--help` / `--teleport`), the same binary
   *   `CliSession.resolvedBinary` resolves through `resolveClaudeBinary()`
   *   and the same one `CliSession.preflight` declares — regardless of which
   *   provider the daemon's chat sessions currently use. Overridable for
   *   tests so they don't depend on the real `claude` binary being installed.
   */
  constructor({ cwd, sessionManager = null, providerClass = CliSession } = {}) {
    super()
    this._cwd = cwd || process.cwd()
    this._sessionManager = sessionManager
    this._providerClass = providerClass
    this._tasks = new Map()
    this._childProcesses = new Set()
    this._remoteAvailable = false
    this._teleportAvailable = false
    this._detected = false
    this._pollTimer = null
    this._pollCount = 0
    this._inPoll = false
    this._destroyed = false
  }

  /**
   * #8039 — the ONE verified-binary resolver every spawn site in this class
   * must go through instead of touching a bare `'claude'` name. Reuses
   * `SessionManager.verifyOneShotExecutable()` rather than writing a second
   * gate (see #8036, which did the same for the codex model-catalog probe).
   *
   * Fails CLOSED when this manager was constructed with no `sessionManager`
   * (or one too old to expose `verifyOneShotExecutable`) — the same
   * convention `ws-history.js`'s `scheduleProviderModelsRefresh` uses for the
   * #8036 gate — rather than silently falling back to an unverified PATH
   * lookup. Production always supplies a real `SessionManager`; only a
   * stubbed/minimal construction (or a future refactor that forgets to wire
   * it) hits this refusal.
   *
   * @returns {string} a verified, spawnable absolute path.
   * @throws {Error} `PROVIDER_BINARY_UNVERIFIED`, or one of
   *   `runProviderPreflight`'s own typed errors (e.g.
   *   `PROVIDER_BINARY_PROVENANCE`, `PROVIDER_BINARY_NOT_FOUND`,
   *   `PROVIDER_BINARY_QUARANTINED`) on a gate refusal.
   */
  _verifyBinary() {
    if (typeof this._sessionManager?.verifyOneShotExecutable !== 'function') {
      const err = new Error('web task: sessionManager.verifyOneShotExecutable is unavailable — refusing an unverified spawn (#8039)')
      err.code = 'PROVIDER_BINARY_UNVERIFIED'
      throw err
    }
    return this._sessionManager.verifyOneShotExecutable(this._providerClass)
  }

  /** Whether the CLI supports --remote (web task launch) */
  get isAvailable() {
    return this._remoteAvailable
  }

  /** Whether the CLI supports --teleport (pull cloud work locally) */
  get teleportAvailable() {
    return this._teleportAvailable
  }

  /** Whether feature detection has completed */
  get detected() {
    return this._detected
  }

  /**
   * Detect available CLI features by parsing `claude --help`.
   * Safe to call multiple times (e.g. after CLI upgrade).
   *
   * #8039: resolves the binary through `_verifyBinary()` (the same gate
   * every other spawn site in this class uses) before invoking `--help`. A
   * gate refusal degrades to "unavailable" exactly like a failed `--help`
   * invocation already did — this method has never thrown, and still
   * doesn't — but is logged at `warn` (naming the refusal's code) so a
   * `block`-mode hash mismatch leaves a legible trace instead of collapsing
   * into the same silent false/false a missing CLI produces.
   *
   * @param {object} [deps] - test seam: { exec } promisified execFile
   *   stand-in (used by tests that want to exercise the `--help` parsing
   *   logic in isolation from the binary gate itself; the gate ALWAYS runs
   *   via `_verifyBinary()` — #8060 review: an earlier draft also accepted a
   *   `{ bin }` override that bypassed the gate entirely, with no caller in
   *   `src/` or `tests/` — a bypass seam nobody used, in a security fix, is
   *   attack surface. Removed).
   */
  async detectFeatures(deps = {}) {
    const exec = deps.exec || execFileAsync
    let bin
    try {
      bin = this._verifyBinary()
    } catch (err) {
      this._remoteAvailable = false
      this._teleportAvailable = false
      this._detected = true
      const codeSuffix = err?.code ? ` (code=${err.code})` : ''
      log.warn(`web task feature detection refused: ${err?.message || err}${codeSuffix}`)
      return { remote: false, teleport: false }
    }
    try {
      const stdout = await exec(bin, ['--help'], { env: buildClaudeLaunchEnv() })
      // #7291: this was `stdout.includes('--remote')`, a SUBSTRING match, which
      // is satisfied by the LONGER flag `--remote-control`. The installed CLI
      // advertises `--remote-control` and `--remote-control-session-name-prefix`
      // and has NO `--remote` at all, so the gate reported the feature
      // available on a CLI that cannot accept it — a check that reports success
      // without checking (docs/false-safety-guards.md), and the very thing that
      // was supposed to keep a client prompt out of the argv in
      // _spawnRemoteTask below.
      //
      // The arity check is the second half, and it is load-bearing:
      // buildRemoteTaskArgs protects the prompt with a `--` separator, and a
      // separator is only correct when `--remote` is boolean or takes an
      // OPTIONAL argument. Against a REQUIRED-argument `--remote <name>` the
      // `--` is consumed as the flag's value and the prompt is freed to be
      // option-parsed — strictly worse than no separator at all (measured
      // against commander 12.1.0; the table is in utils/argv-safety.js). We
      // cannot make one argv correct under both arities, so when the help
      // advertises a required argument we refuse the feature instead.
      const remoteArity = cliHelpFlagArity(stdout, '--remote')
      this._remoteAvailable = remoteArity === 'boolean' || remoteArity === 'optional'
      this._teleportAvailable = cliHelpAdvertisesFlag(stdout, '--teleport')
    } catch (err) {
      this._remoteAvailable = false
      this._teleportAvailable = false
      // #7299: this used to be a bare `catch {}` — every failure mode (a
      // missing binary, a hang past the 15s timeout, a non-zero exit) fails
      // closed correctly but left ZERO trace, so an operator sees the feature
      // quietly absent with nothing to search for. Logged the same way
      // _verifyBinary's own refusal above is, including the error's message
      // and code.
      const codeSuffix = err?.code ? ` (code=${err.code})` : ''
      log.warn(`web task feature detection failed: ${err?.message || err}${codeSuffix}`)
    }
    this._detected = true
    return {
      remote: this._remoteAvailable,
      teleport: this._teleportAvailable,
    }
  }

  /**
   * Get the feature status object for WS broadcast.
   */
  getFeatureStatus() {
    return {
      available: this._remoteAvailable,
      remote: this._remoteAvailable,
      teleport: this._teleportAvailable,
    }
  }

  /**
   * Launch a cloud task.
   * @param {string} prompt - Task description
   * @param {Object} [opts]
   * @param {string} [opts.cwd] - Working directory context
   * @returns {{ taskId: string, task: Object }}
   * @throws {Error} if feature not available
   */
  launchTask(prompt, { cwd } = {}) {
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('Task prompt is required')
    }

    if (!this._remoteAvailable) {
      throw new WebTaskUnavailableError()
    }

    const taskId = randomUUID()
    const task = {
      taskId,
      prompt: prompt.trim(),
      status: 'pending',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      result: null,
      error: null,
      cwd: cwd || this._cwd,
    }

    this._tasks.set(taskId, task)
    this._evictIfNeeded()
    this.emit('task_created', { ...task })

    // Spawn the remote process
    this._spawnRemoteTask(task)

    return { taskId, task: { ...task } }
  }

  /**
   * List all tracked tasks.
   * @returns {Array<Object>}
   */
  listTasks() {
    return [...this._tasks.values()].map(t => ({ ...t }))
  }

  /**
   * Get a single task by ID.
   * @param {string} taskId
   * @returns {Object|null}
   */
  getTask(taskId) {
    const task = this._tasks.get(taskId)
    return task ? { ...task } : null
  }

  /**
   * Teleport a completed cloud task into a local session.
   *
   * #8039: resolves the binary through `_verifyBinary()` before spawning.
   * The gate call sits INSIDE the try so a refusal (a coded
   * `PROVIDER_BINARY_*`/`PROVIDER_CREDENTIAL_*` error) is wrapped in the same
   * `Teleport failed: …` shape every other teleport failure already
   * surfaces through — `handleTeleportWebTask` (feature-handlers.js) forwards
   * `err.message` verbatim as the `web_task_error` message, so the gate's
   * code is appended to the message text for legibility rather than added as
   * a new wire field.
   *
   * @param {string} taskId
   * @throws {Error} if teleport not available, task not found, or the
   *   binary gate refuses (no process is spawned in that case).
   */
  async teleportTask(taskId) {
    if (!this._teleportAvailable) {
      throw new Error('Claude CLI --teleport flag is not available. Update your CLI to enable this feature.')
    }

    const task = this._tasks.get(taskId)
    if (!task) {
      throw new Error(`Task not found: ${taskId}`)
    }

    try {
      const bin = this._verifyBinary()
      // Copy trust stays off until cloud --teleport settings behavior is verified.
      const projectAllowed = await projectSettingsAllowedAsync(task.cwd, { allowCopy: false })
      // The manager may have been destroyed while the folder was being verified.
      if (this._destroyed) throw new Error('the task manager was shut down')
      const stdout = await this._execTracked(bin, ['--setting-sources', claudeSettingSourcesValueFor(projectAllowed), '--teleport', task.taskId], { cwd: task.cwd, env: buildClaudeLaunchEnv() })
      return { success: true, output: stdout }
    } catch (err) {
      // #8060 review nitpick: only a GATE refusal gets a `(code=…)` suffix —
      // an ordinary execFile failure (a numeric exit code, ENOENT) also sets
      // `err.code`, and appending that to every teleport failure changed the
      // existing web_task_error text for failures unrelated to this PR.
      const isGateRefusal = typeof err?.code === 'string' && /^PROVIDER_(BINARY|CREDENTIAL)_/.test(err.code)
      const codeSuffix = isGateRefusal ? ` (code=${err.code})` : ''
      if (isGateRefusal) {
        log.warn(`web task teleport refused: ${err.message}${codeSuffix}`)
      }
      throw new Error(`Teleport failed: ${err.message}${codeSuffix}`)
    }
  }

  /**
   * Evict oldest completed/failed tasks when map exceeds MAX_TASKS.
   * @private
   */
  _evictIfNeeded() {
    if (this._tasks.size <= MAX_TASKS) return

    const terminal = [...this._tasks.values()]
      .filter(t => t.status === 'completed' || t.status === 'failed')
      .sort((a, b) => a.updatedAt - b.updatedAt)

    while (this._tasks.size > MAX_TASKS && terminal.length > 0) {
      this._tasks.delete(terminal.shift().taskId)
    }
  }

  /**
   * Spawn the remote CLI process for a task.
   *
   * #8039: resolves the binary through `_verifyBinary()` first. A refusal
   * never reaches `execFile` — it transitions the (already-created, already
   * `task_created`-emitted) task straight to `failed` and emits
   * `task_updated`/`task_error`, the exact same pair a spawn failure from
   * `execFile`'s own error callback below already emits, so a gate refusal
   * surfaces through the identical client-visible path as any other launch
   * failure.
   * @private
   */
  _spawnRemoteTask(task) {
    let bin
    try {
      bin = this._verifyBinary()
    } catch (err) {
      const codeSuffix = err?.code ? ` (code=${err.code})` : ''
      log.warn(`web task launch refused: ${err?.message || err}${codeSuffix}`)
      task.status = 'failed'
      task.error = `${err?.message || err}${codeSuffix}`
      task.updatedAt = Date.now()
      this.emit('task_updated', { ...task })
      this.emit('task_error', { taskId: task.taskId, message: task.error })
      return
    }
    // One project-settings decision per launch. A folder with no trust record is decided
    // at once; a trusted one is verified by a fresh scan off the main thread first.
    const decided = projectSettingsDecidedWithoutScan(task.cwd, { allowCopy: false })
    if (decided !== null) {
      this._execRemoteTask(task, bin, decided)
      return
    }
    projectSettingsAllowedAsync(task.cwd, { allowCopy: false }).then((allowed) => {
      // Not if the manager was destroyed, or the task was removed or is no longer pending.
      if (this._destroyed || this._tasks.get(task.taskId) !== task || task.status !== 'pending') return
      this._execRemoteTask(task, bin, allowed)
    }).catch((err) => {
      if (this._destroyed || this._tasks.get(task.taskId) !== task) return
      log.warn(`web task launch failed: ${err?.message || err}`)
      task.status = 'failed'
      task.error = err?.message || 'launch failed'
      task.updatedAt = Date.now()
      this.emit('task_updated', { ...task })
      this.emit('task_error', { taskId: task.taskId, message: task.error })
    })
  }

  /** execFile whose child is tracked, so destroy() stops it. @private */
  _execTracked(cmd, args, opts) {
    return new Promise((resolve, reject) => {
      const child = execFile(cmd, args, { timeout: 15_000, ...opts }, (err, stdout) => {
        this._childProcesses.delete(child)
        if (err) return reject(err)
        resolve(stdout)
      })
      this._childProcesses.add(child)
    })
  }

  /** Run the remote CLI for a task with the decided project-settings scope. @private */
  _execRemoteTask(task, bin, projectAllowed) {
    // Use execFile with args array to prevent command injection
    const child = execFile(bin, buildRemoteTaskArgs(task.prompt, projectAllowed), { cwd: task.cwd, timeout: 300_000, env: buildClaudeLaunchEnv() }, (err, stdout, stderr) => {
      this._childProcesses.delete(child)
      // #7299: this callback runs asynchronously and can fire AFTER
      // destroy() has already cleared _pollTimer and cleared _tasks — a late
      // callback mutating `task` and calling _startPolling() would arm a
      // fresh interval on an already-destroyed manager, leaking a timer that
      // outlives the object. Return before any state mutation or polling.
      if (this._destroyed) return

      if (err) {
        task.status = 'failed'
        task.error = err.message || stderr || 'Unknown error'
        task.updatedAt = Date.now()
        this.emit('task_updated', { ...task })
        this.emit('task_error', { taskId: task.taskId, message: task.error })
        return
      }

      // Parse task ID from CLI output if available (#7299: see
      // parseRemoteTaskId below for the anchoring + validation).
      task.remoteTaskId = parseRemoteTaskId(stdout)

      task.status = 'running'
      task.updatedAt = Date.now()
      this.emit('task_updated', { ...task })

      // Start polling if not already
      this._startPolling()
    })

    this._childProcesses.add(child)
  }

  /**
   * Start periodic polling for running task statuses.
   * @private
   */
  _startPolling() {
    if (this._destroyed) return // #7299: never arm a timer on a destroyed manager
    if (this._pollTimer) return

    this._pollCount = 0
    this._pollTimer = setInterval(() => {
      // _pollTaskStatus is async; swallow rejections so a status-check fault
      // can't surface as an unhandledRejection and crash the daemon (#5327).
      Promise.resolve(this._pollTaskStatus()).catch(() => {})
    }, POLL_INTERVAL_MS)
    // Don't keep the event loop (and the whole daemon) alive solely to poll a
    // handful of cloud tasks (#5327). Guarded for non-Node timer stand-ins.
    if (this._pollTimer && typeof this._pollTimer.unref === 'function') {
      this._pollTimer.unref()
    }
  }

  /**
   * Stop polling.
   * @private
   */
  _stopPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = null
    }
  }

  /**
   * Poll for status updates on running tasks.
   * @private
   */
  async _pollTaskStatus() {
    // Re-entrancy guard (#5327 review): if the previous poll is still awaiting a
    // status check (a real CLI call can exceed POLL_INTERVAL_MS), skip this tick
    // rather than overlapping. Overlap would advance _pollCount faster than
    // wall-clock (premature timeout) and race task-state transitions. The flag
    // is cleared in finally so a rejection can't wedge polling permanently.
    if (this._inPoll) return
    // #7299 review: a tick already queued when destroy() ran must not run.
    if (this._destroyed) return
    this._inPoll = true
    try {
      this._pollCount++

      const running = [...this._tasks.values()].filter(t => t.status === 'running')
      if (running.length === 0) {
        this._stopPolling()
        return
      }

      // Genuine timeout backstop: a task STILL running after MAX_POLL_COUNT polls
      // (10 min) is force-failed so a stuck cloud task can't poll forever. This
      // used to be the ONLY exit — every healthy task was force-failed here
      // because nothing implemented the running→completed transition (#5327).
      // Checked before any await so the synchronous timeout path stays sync.
      if (this._pollCount >= MAX_POLL_COUNT) {
        for (const task of running) {
          task.status = 'failed'
          task.error = 'Task timed out waiting for status update'
          task.updatedAt = Date.now()
          this.emit('task_updated', { ...task })
          this.emit('task_error', { taskId: task.taskId, message: task.error })
        }
        this._stopPolling()
        return
      }

      // Check each running task's remote status and transition it to a terminal
      // state when the cloud reports done/failed (#5327). _checkRemoteStatus is a
      // seam — a real CLI status command (or a test) drives the transition; the
      // default reports 'running' (unknown) until that command ships.
      for (const task of running) {
        let result
        try {
          result = await this._checkRemoteStatus(task)
        } catch {
          // A transient status-check failure must not fail the task — let the
          // timeout backstop catch a genuinely stuck one. Skip this pass.
          continue
        }
        // #7299 review: destroy() can run while the status check above is
        // awaited. Stop here instead of mutating discarded tasks or emitting
        // from a destroyed manager.
        if (this._destroyed) return
        const next = result && result.status
        if (next === 'completed') {
          task.status = 'completed'
          task.result = result.result ?? null
          task.error = null
          task.updatedAt = Date.now()
          this.emit('task_updated', { ...task })
        } else if (next === 'failed') {
          task.status = 'failed'
          task.error = result.error || 'Task failed'
          task.updatedAt = Date.now()
          this.emit('task_updated', { ...task })
          this.emit('task_error', { taskId: task.taskId, message: task.error })
        }
        // Any other value (incl. 'running'/undefined) leaves the task running.
      }

      // Once nothing is left running, stop the timer rather than spinning until
      // the timeout cap.
      if (![...this._tasks.values()].some(t => t.status === 'running')) {
        this._stopPolling()
      }
    } finally {
      this._inPoll = false
    }
  }

  /**
   * Check the remote status of a single running task. Seam for the
   * (not-yet-shipped) CLI status command — override or inject in tests to
   * drive the running→completed/failed transition.
   *
   * @param {Object} _task - the running task
   * @returns {Promise<{ status: 'running'|'completed'|'failed', result?: any, error?: string }>}
   *
   * Default: no CLI status command exists yet, so report 'running' (unknown)
   * and let the poll keep waiting until one ships or the timeout backstop fires.
   */
  async _checkRemoteStatus(_task) {
    return { status: 'running' }
  }

  /**
   * Clean up timers and state.
   */
  destroy() {
    this._destroyed = true // #7299: block late execFile callbacks and in-flight polls from mutating state or re-arming the timer
    this._stopPolling()
    // Kill any in-flight child processes
    for (const child of this._childProcesses) {
      try { child.kill() } catch {}
    }
    this._childProcesses.clear()
    this._tasks.clear()
    this.removeAllListeners()
  }
}

/**
 * Error thrown when web task features are not available.
 */
export class WebTaskUnavailableError extends Error {
  constructor() {
    super('Claude Code Web requires Claude CLI with --remote support. Update your Claude CLI to enable this feature.')
    this.name = 'WebTaskUnavailableError'
    this.code = 'WEB_TASK_UNAVAILABLE'
  }
}

/**
 * Build the argv for a remote web task (#7291).
 *
 * `prompt` is the highest-trust-boundary string here — it comes straight from
 * the client. It used to sit in a bare positional slot (`['--remote', prompt]`),
 * so a prompt beginning with `-` was parsed by the CLI as an OPTION rather
 * than as the task text.
 *
 * A prompt legitimately CAN begin with a dash ("- first point", "-- aside"),
 * so REJECTING one would break normal use. The correct fix for a
 * legitimately-dash-leading value is a `--` end-of-options separator with
 * every flag placed BEFORE it — see utils/argv-safety.js.
 *
 * Verification note: the currently-shipping Claude Code CLI has no `--remote`
 * flag at all (it has `--remote-control`), so this argv cannot be exercised
 * against a live binary today — and after the detectFeatures fix above, the
 * gate correctly keeps this path closed on such a CLI. The shape is asserted
 * against the CLI's documented grammar, `claude [options] [command] [prompt]`,
 * in which the prompt is positional and `--` therefore protects it. That `--`
 * is honoured was measured directly against the installed binary:
 * `claude --nonexistent-flag-xyz` errors "unknown option", while
 * `claude -- --nonexistent-flag-xyz` does not.
 *
 * @param {string} prompt - client-supplied task text.
 * @param {boolean} [projectAllowed] - the project-settings launch decision for the task folder; absent means not allowed
 * @returns {string[]}
 */
export function buildRemoteTaskArgs(prompt, projectAllowed) {
  return ['--setting-sources', claudeSettingSourcesValueFor(projectAllowed === true), '--remote', '--', prompt]
}

/**
 * Parse a remote task ID out of the launch CLI's stdout, if present (#7299).
 *
 * The old capture, `/task[:\s]+([a-zA-Z0-9-]+)/i`, put `-` inside the
 * character class with no position constraint — the identical shape
 * catalogued as entry 13 in docs/false-safety-guards.md for `getDiff`'s
 * revision allowlist. Output like `task: --evil` would capture `--evil`
 * verbatim. `remoteTaskId` is dead today (nothing consumes it yet), but it is
 * a sibling argv site in the very file #7291 hardened, and the moment it
 * feeds `--teleport` or similar it becomes the same class of bug.
 *
 * Fixed two ways, deliberately redundant: the capture group is anchored so
 * its first character can never be `-` (`[a-zA-Z0-9][a-zA-Z0-9-]*`), and the
 * result is re-validated with `isSafeArgvValue` before being returned — the
 * same guard `utils/argv-safety.js` documents as fix (1) for a value that can
 * never legitimately start with `-`.
 *
 * @param {string} stdout
 * @returns {string|null} the captured ID, or `null` when absent or unsafe.
 */
export function parseRemoteTaskId(stdout) {
  const match = typeof stdout === 'string' ? stdout.match(/task[:\s]+([a-zA-Z0-9][a-zA-Z0-9-]*)/i) : null
  const candidate = match ? match[1] : null
  return candidate && isSafeArgvValue(candidate) ? candidate : null
}

/**
 * Promisified execFile helper (no shell — safe from injection).
 * @private
 */
function execFileAsync(cmd, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15_000, ...opts }, (err, stdout) => {
      if (err) return reject(err)
      resolve(stdout)
    })
  })
}
