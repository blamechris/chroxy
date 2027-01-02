/**
 * OrchestrationManager (engine, epic #6691, steps E-2 + E-3) — the committee
 * engine. Owns run lifecycle: an architect session plans the epic, worker
 * sessions execute subtasks, the architect reviews each plan-of-attack and
 * result, and a synthesis turn produces the report.
 *
 * Two worker kinds:
 *  - audit (read-only): read/search the repo, report findings. sdk/byok/codex.
 *  - implement (write-capable, E-3): edit files in an ISOLATED worktree, then
 *    the orchestrator commits + merges the branch into a run-owned integration
 *    worktree. codex-ONLY in v1 (codexSandbox:'workspace-write' is the only
 *    verified path jail; sdk/byok write pending #6735). The engine NEVER touches
 *    the user's branch/working tree and NEVER pushes — output is branches.
 *
 * The wire projection is E-4; restart-reconcile / orphan-sweep / gate-timeouts /
 * pause-resume + the automated conflict-fixup worker are E-3 part 3.
 *
 * Wires the merged foundations: RunLedger (M-2) for durable state + usage,
 * run-budget (M-3) for soft caps, TurnDriver (E-1) to drive sessions,
 * decision-contract (E-1) for the structured committee decisions, run-model
 * (E-1) for the gate registry, role-prompts (this step), and the permission
 * gate. Sessions are real SessionManager sessions (one model per session).
 *
 * The manager is event-driven and async; each subtask advances through the
 * committee loop as its turns resolve. All external collaborators are injected,
 * so the whole loop is testable against a scripted fake provider.
 */

import { EventEmitter } from 'node:events'
import { worktreeContains } from '../worktree-reclaim.js'
import { sessionRunsIsolated } from '../session-isolation.js'
import { randomBytes } from 'node:crypto'
import { extractDecision, DecisionParseError, buildRepairPrompt } from './decision-contract.js'
import {
  makeGate, expireGate, resolveGate as resolveGateModel, nextGateId,
  assertRunTransition, assertNodeTransition, isTerminalRunStatus,
} from './run-model.js'
import {
  architectPreamble, auditWorkerPreamble, implementWorkerPreamble, presetFor,
  buildPlanPrompt, buildPoaPrompt, buildPoaReviewPrompt,
  buildExecutePrompt, buildResultReviewPrompt, buildSynthesisPrompt,
} from './role-prompts.js'
import { createGitOps } from './git-ops.js'
import { normalizeSessionLimit, formatSessionCountBare } from '../session-limit.js'
import { TurnError } from './turn-driver.js'
import { hasSpend } from './run-record.js'
import { recordToRunSummary, recordToRunDetail, gateToWire } from './to-wire.js'
import { buildRunReport, renderReportMarkdown } from './run-report.js'

const DEFAULTS = {
  maxParallelWorkers: 2,
  reserveSessions: 1,
  maxCommitteeIterations: 4,
  maxParseRetries: 2,
  turnTimeoutMs: 30 * 60 * 1000,
  diff: { maxBytes: 65536, maxFileBytes: 8192 },
  bash: { implementAllowlist: [] },
}

// Providers whose sessions can be metered AND permission-gated read-only (S-2
// design matrix). audit workers must be one of these.
const AUDIT_ELIGIBLE_PROVIDERS = new Set(['claude-sdk', 'claude-byok', 'codex'])

// #7036: providers vetted for the ARCHITECT role. The members coincide with
// AUDIT_ELIGIBLE_PROVIDERS today but the REASON is different, so this is named
// separately rather than aliased — the two can diverge without one silently
// re-opening the other's hole.
//
// The architect drives TurnDriver, which treats any `result` as turn-terminal.
// `claude-cli` emits a SYNTHETIC result on an intentional stop
// (`cli-session._emitInterruptedTurnResult`, fired BEFORE `stopped`), and
// TurnDriver cannot distinguish it from a real one. Two consequences: an
// interrupted architect turn resolves as COMPLETED, so the decision parser reads
// a truncated plan/review as authoritative; and since #7033 the trailing
// `stopped` lands on the NEXT queued turn and rejects it TURN_STOPPED — and
// committee reviews serialise on the architect session, so a queued turn there
// is the normal case, not an edge case.
//
// PRECISELY what this closes, and what it does NOT:
//
//   CLOSED — the queued-turn kill. Only claude-cli emits `result` THEN `stopped`
//   for one interrupt, so only claude-cli can settle turn 1 and have the trailing
//   `stopped` land on turn 2. None of the three below emit `stopped` after a
//   `result`, so excluding claude-cli removes this failure by construction.
//
//   CLOSED (#7072) — false success on an interrupted turn, for claude-sdk and
//   claude-byok. A `result` payload carries `interrupted: true` when the turn
//   ended by abort/interrupt/stall rather than completion, and TurnDriver rejects
//   it (TURN_STOPPED, or TURN_ERROR for a stall) instead of resolving it:
//     * claude-byok: an interrupt landing in the TOOL phase (not mid-stream) ends
//       the loop at the `signal.aborted` check and emits its `result` marked
//       stopped + interrupted.
//     * claude-sdk: the stream-STALL synthetic `result` is marked interrupted and
//       names the failure; a Stop the SDK answers with an `aborted_*` result is
//       marked by BaseSession.emit for every result whose turnOutcome is `stopped`.
//
//   codex app-server (#9241): `_finishTurn` now reads `turn.status` and reports an
//   `interrupted` turn as a `stopped` result, which closes this the same way. The
//   `turn/completed {status: 'interrupted'}` answer is documented by OpenAI but not
//   pinned against a live binary here (#7072 follow-up), so an operator Stop on a
//   codex architect session could still settle as a completed turn if it differs.
//
// So this set means "vetted to not kill the NEXT turn", and — for claude-sdk and
// claude-byok — "cannot report an interrupted turn as complete". Anything outside
// it is unvetted for either.
const ARCHITECT_ELIGIBLE_PROVIDERS = new Set(['claude-sdk', 'claude-byok', 'codex'])

// v1: write/implement workers are codex-ONLY. codexSandbox:'workspace-write' is a
// verified OS jail confining edits to the worktree; acceptEdits/allow rules are
// path-AGNOSTIC and do NOT confine paths, so sdk/byok can't be safely write-
// capable until their sandbox is verified (tracked in #6735). A run whose worker
// provider isn't implement-eligible has its implement subtasks coerced to audit.
const IMPLEMENT_ELIGIBLE_PROVIDERS = new Set(['codex'])
const UNSUPPORTED_HANDOFF = Symbol('unsupported implementation handoff')

// Engine-side subtask states that end scheduling. 'escalated' is deliberately
// excluded — it awaits a user gate, so it must block synthesis.
//
// 'interrupted' (#7038) IS included: nothing will re-drive a stopped subtask on
// its own, so leaving it out would park the run forever waiting on a node that
// can no longer move — a hang, not a status bug. It stays resumable in the
// transition table (`interrupted -> briefing`, run-model.js); an explicit resume
// re-enters the loop, which is what makes it different from 'failed'.
const TERMINAL_SUBTASK_STATES = new Set(['done', 'failed', 'skipped', 'interrupted'])
function isTerminalSubtaskState(state) { return TERMINAL_SUBTASK_STATES.has(state) }

export class OrchestrationManager extends EventEmitter {
  /**
   * @param {{
   *   sessionManager: any, ledger: any, turnDriver: any, permissionGateFactory?: Function,
   *   config?: object, roles?: object, validateCwd?: (cwd: string) => (string|null),
   *   now?: () => number, log?: object,
   * }} opts
   */
  constructor({ sessionManager, ledger, turnDriver, gitOps = null, permissionGateFactory = null, config = {}, roles = null, validateCwd = null, now = () => Date.now(), log = null }) {
    super()
    if (!sessionManager) throw new Error('OrchestrationManager requires a sessionManager')
    if (!ledger) throw new Error('OrchestrationManager requires a ledger')
    if (!turnDriver) throw new Error('OrchestrationManager requires a turnDriver')
    this._sm = sessionManager
    this._ledger = ledger
    this._driver = turnDriver
    const cfg = config.orchestration || config || {}
    this._cfg = {
      ...DEFAULTS,
      ...cfg,
      diff: { ...DEFAULTS.diff, ...(cfg.diff || {}) },
      bash: { ...DEFAULTS.bash, ...(cfg.bash || {}) },
    }
    this._gitOps = gitOps || createGitOps()
    this._roles = roles || cfg.roles || null
    this._validateCwd = validateCwd
    this._now = now
    this._log = log
    this._runs = new Map() // runId -> engine state
    // #7142: the backgrounded `startRun` promises `createAndStartRun` launches.
    // A start is a multi-minute architect turn that nothing awaits, so without a
    // handle `dispose()` could neither wait for it nor tell it the manager is
    // gone. Each entry removes itself when it settles (it never rejects).
    this._starts = new Set()
    this._usageClosed = false
    this._reports = new Map() // runId -> the architect's synthesis narrative markdown
    this._reportDocs = new Map() // runId -> { json, markdown } — the persisted M-4 report artifacts
    this._maxReports = 32
    // Final wire-projected snapshots for terminal runs (their engine state is
    // deleted from _runs, so gates/timeline would otherwise be gone). Bounded.
    this._completedSnapshots = new Map() // runId -> { seq, run: RunDetail }
    this._maxCompletedSnapshots = 32
    // null = the daemon has no session cap, so there is always a slot.
    this._maxSessions = normalizeSessionLimit(config.maxSessions)

    // #6733: a run stalled on session capacity has NOTHING in flight, so no
    // internal event will ever re-drive its scheduler. Subscribe unconditionally
    // (rather than arming on the first stall and disarming on recovery) — the
    // handler is a no-op walk of `_runs` when nothing is stalled, and arm/disarm
    // bookkeeping is exactly how a stall state latches. Removed in dispose().
    this._disposed = false
    this._onSessionFreed = () => this._onSessionCapacityFreed()
    if (typeof sessionManager.on === 'function') sessionManager.on('session_destroyed', this._onSessionFreed)

    // Owned-session registry drives the permission gate (answers ONLY our sessions).
    if (permissionGateFactory) {
      this._gate = permissionGateFactory({
        sessionManager,
        isOwnedSession: (sid) => this._isOwnedSession(sid),
        policyForSession: (sid) => this._roleClassForSession(sid),
        emitEscalation: (info) => this._onPermissionEscalation(info),
        bashAllowlist: this._cfg.bash.implementAllowlist || [],
        log,
      })
    }
  }

  /**
   * Stop advancing runs synchronously. Already-settled turns may still record
   * spend while starts unwind, until the owner can close the ledger. Do not
   * wait for worker teardown, Git or synthesis to finish.
   *
   * The returned promise resolves once every backgrounded start has settled.
   * An in-flight start only settles when its architect turn does, and the turn
   * is the TurnDriver's to abort, not this class's — the driver is injected and
   * its owner disposes it (`dispose()` rejects in-flight turns SESSION_GONE).
   * Dispose the driver BEFORE awaiting this, and before disposing the ledger the
   * start would otherwise journal to.
   *
   * @returns {Promise<void>}
   */
  dispose() {
    this._disposed = true
    if (this._onSessionFreed && typeof this._sm.off === 'function') this._sm.off('session_destroyed', this._onSessionFreed)
    this._onSessionFreed = null
    this._gate?.dispose?.()
    return Promise.allSettled([...this._starts]).then(() => { this._usageClosed = true })
  }

  // --- status writes: the FSM choke point (#6732) --------------------------
  //
  // EVERY run/subtask status the engine journals goes through one of these two
  // methods, and nothing else in this file may call `this._ledger.setStatus` /
  // `this._ledger.updateSubtask` directly. run-model's transition tables are the
  // contract; before #6732 they were exported but never invoked, so an engine
  // bug that produced e.g. `planning -> synthesizing` or `pending -> done` was
  // journaled silently. A guard wired into only SOME write paths is worse than
  // none — it advertises coverage it does not have — hence the single choke
  // point (asserted by orchestration-transition-guards.test.js, which fails if a
  // second raw call site appears).
  //
  // Posture is FAIL-CLOSED: an illegal transition throws TransitionError
  // (code ILLEGAL_TRANSITION) and nothing is written. The transition tables
  // enumerate FORWARD PROGRESS only; the error terminals (`failed`, `cancelled`,
  // `cancelling`, `interrupted`, `suspended`) are legal from any non-terminal
  // state, so a teardown path can never be wedged by the guard it just tripped.

  /** Journal a run status change, asserting the transition first. Also advances
   *  the engine's `run.phase` mirror so the two can't drift. */
  _setRunStatus(run, next, reason = null) {
    const record = this._ledger.getRun(run.runId)
    // No record (evicted/never created) → the ledger write is a no-op, so there
    // is no transition to validate and nothing to journal.
    if (record) assertRunTransition(record.status, next)
    run.phase = next
    return this._ledger.setStatus(run.runId, next, reason)
  }

  /** Journal a subtask status change, asserting the transition first. */
  _setSubtaskStatus(run, subtaskId, next) {
    const st = this._ledger.getRun(run.runId)?.subtasks?.find((s) => s.subtaskId === subtaskId)
    if (st) assertNodeTransition(st.status, next)
    return this._ledger.updateSubtask(run.runId, subtaskId, { status: next })
  }

  // --- run creation --------------------------------------------------------

  createRun({ title = '', goal = null, cwd, preset = null, budgetUsd = null, autoApprovePlan = false, roleOverrides = null } = {}) {
    if (!cwd || typeof cwd !== 'string') throw new Error('createRun requires a cwd')
    this._sm._assertWorktreeNotReclaiming?.({ cwd })
    if (this._validateCwd) {
      const cwdError = this._validateCwd(cwd)
      if (cwdError) throw new Error(`invalid cwd: ${cwdError}`)
    }
    if (this._runs.size > 0) throw new Error('a run is already active (one run at a time in v1)')

    const presetDef = preset ? presetFor(preset) : null
    const effectiveGoal = goal || presetDef?.goalTemplate || null
    if (!effectiveGoal) throw new Error('createRun requires a goal or a preset that provides one')

    const roleModels = this._resolveRoles(roleOverrides)
    const implementEligible = IMPLEMENT_ELIGIBLE_PROVIDERS.has(roleModels.worker.provider)
    const configSnapshot = {
      cwd,
      roleModels,
      budget: { maxUsd: Number.isFinite(budgetUsd) ? budgetUsd : null, warnPercent: 80 },
    }
    const record = this._ledger.createRun({ title: title || (presetDef?.name ?? 'orchestration run'), preset, configSnapshot })
    const runId = record.runId

    this._runs.set(runId, {
      runId,
      cwd,
      goal: effectiveGoal,
      preset: presetDef,
      autoApprovePlan: autoApprovePlan === true,
      roleModels,
      implementEligible, // codex-only in v1 (#6735) — else implement subtasks coerce to audit
      architectSessionId: null,
      ownedSessions: new Map(), // sessionId -> { role: 'architect'|'audit'|'implement'|'fixup', subtaskId }
      gates: new Map(), // gateId -> gate
      subtasks: new Map(), // subtaskId -> { iterations, poa, result, state, role, branch, baseSha, worktreePath }
      results: [], // accepted { title, summary }
      integration: null, // { worktreePath, branch, merged: [] } — lazily created on first accepted implement subtask
      mergeChain: Promise.resolve(), // per-run mutex serializing integration-worktree ops (create/merge/abort)
      timeline: [], // [RunTimelineEntry] activity feed (gate opens/resolves + committee reviews)
      timelineSeq: 0, // monotonic per-run seq for timeline entries
      wireSeq: 0, // per-run wire delta seq (bumped on successful broadcast in E-4 part 3)
      phase: 'created',
      cancelled: false,
    })
    return record
  }

  _resolveRoles(overrides) {
    const base = this._roles || {}
    const merged = { ...base, ...(overrides || {}) }
    const architect = merged.architect
    const worker = merged.auditWorker || merged.worker
    if (!architect?.provider || !architect?.model) throw new Error('orchestration roles.architect must set { provider, model }')
    if (!worker?.provider || !worker?.model) throw new Error('orchestration roles.worker/auditWorker must set { provider, model }')
    // NOTE: this runs at createRun only. A future resume path (#6743) will carry
    // `configSnapshot.roleModels` persisted BEFORE this gate existed, so a
    // pre-#7036 record could reintroduce a claude-cli architect — re-validate
    // there too rather than trusting the snapshot.
    if (!ARCHITECT_ELIGIBLE_PROVIDERS.has(architect.provider)) {
      throw new Error(`architect provider '${architect.provider}' is not vetted for turn-terminal semantics (use ${[...ARCHITECT_ELIGIBLE_PROVIDERS].join('/')})`)
    }
    if (!AUDIT_ELIGIBLE_PROVIDERS.has(worker.provider)) {
      throw new Error(`audit worker provider '${worker.provider}' cannot be permission-gated read-only (use ${[...AUDIT_ELIGIBLE_PROVIDERS].join('/')})`)
    }
    return { architect, worker }
  }

  // --- lifecycle -----------------------------------------------------------

  async startRun(runId) {
    const run = this._get(runId)
    if (run.phase !== 'created') throw new Error(`run ${runId} already started (phase ${run.phase})`)
    this._setRunStatus(run, 'planning')
    // Announce the run the moment it starts planning. Before #7138 the first
    // delta a new run ever produced was the epic_plan gate below — the far side
    // of a multi-minute architect turn — which was invisible while nothing could
    // start a run at all. Now that starts work, that gap is what the operator
    // sees: the dashboard closes its new-run modal on the ack and waits for the
    // list delta to bring the run in, so without this the runs list stays empty
    // for minutes after a successful start.
    this._emitRunDelta(run)
    let plan
    try {
      plan = await this._plan(run)
    } catch (err) {
      // The owner disposed the manager (and so its TurnDriver) mid-plan: the
      // turn rejecting SESSION_GONE is the teardown, not a plan failure, and
      // there is no ledger left to journal it to (#7142).
      if (this._disposed) return { runId, phase: run.phase }
      return this._failRun(run, `PLAN_${err instanceof DecisionParseError ? 'PARSE' : 'FAILED'}`, err)
    }
    // A cancel that landed while this turn was in flight wins. Destroying a
    // session normally rejects its turn (SESSION_GONE), but a plan that resolves
    // in the window between `run.cancelled = true` and the destroy lands here
    // instead — and journals subtasks onto a run the ledger has already recorded
    // as cancelled. (`_setRunStatus` below would then trip the FSM guard, so the
    // record ends up with phantom subtasks AND a rejected startRun.) `_runSubtask`
    // makes the same re-check after its awaits.
    if (run.cancelled) return { runId, phase: run.phase }
    // Same for a dispose (#7142): the plan resolved after the manager went away,
    // and everything below journals to a ledger its owner is about to (or has
    // already) disposed.
    if (this._disposed) return { runId, phase: run.phase }
    // Materialize subtasks. A subtask runs 'implement' (write-capable) ONLY when
    // the architect asked for it AND the run's worker provider is
    // implement-eligible (codex, #6735) AND no preset forces audit. Otherwise it
    // is coerced to read-only 'audit' — labeling it worker.implement while it
    // actually runs read-only would make the run record lie.
    for (const spec of plan.subtasks) {
      const subtaskId = `st_${randomBytes(4).toString('hex')}`
      const wantsImplement = spec.role === 'implement'
      const role = run.preset?.forceRole ?? (wantsImplement && run.implementEligible ? 'implement' : 'audit')
      if (wantsImplement && role !== 'implement') {
        this._log?.warn?.(`orchestration: subtask "${spec.title}" requested implement; coerced to audit (${run.preset?.forceRole ? 'preset forces audit' : 'worker provider not implement-eligible'})`)
      }
      this._ledger.createSubtask(runId, { subtaskId, role: `worker.${role}`, title: spec.title })
      run.subtasks.set(subtaskId, { iterations: 0, spec: { ...spec, role }, state: 'pending', poa: null, result: null, branch: null, baseSha: null, worktreePath: null })
    }

    if (run.autoApprovePlan) {
      return this._beginExecuting(run)
    }
    // open the epic_plan user gate — the spend gate
    const gate = this._openGate(run, { kind: 'epic_plan', summary: `Approve the ${run.subtasks.size}-subtask audit plan`, detail: plan.summary ?? null })
    this._setRunStatus(run, 'plan_review')
    this._announceGate(run, gate)
    return { runId, phase: 'plan_review', gateId: gate.gateId }
  }

  /**
   * The WS surface's entry point (#7138): mint the run, then drive it — returning
   * as soon as the run EXISTS, not when planning finishes.
   *
   * `startRun` awaits the architect's planning turn, which is a real model call
   * measured in minutes. The surface cannot await that: the ack is documented as
   * carrying "the newly-minted runId" (surface.md, ServerOrchestrationActionAckSchema)
   * and the dashboard holds its pending-action spinner until the ack arrives with
   * no timeout of its own. Everything after the mint reaches clients through the
   * run_delta broadcasts instead.
   *
   * Validation therefore splits by WHEN it can be known: `createRun`'s rejections
   * (bad cwd, no goal, a run already active) are synchronous, so the caller can
   * report them and nothing is created. A failure once the run exists is journaled
   * onto the run — the same path any in-flight failure takes — so a client holding
   * the runId learns of it from the run's own status rather than from a reply it
   * has already received.
   */
  createAndStartRun(opts = {}) {
    const record = this.createRun(opts)
    const start = this.startRun(record.runId)
      .catch((err) => {
        // The run may already be gone (cancelled, or _failRun ran inside startRun).
        const run = this._runs.get(record.runId)
        if (!run || this._disposed) return null
        return this._failRun(run, 'START_FAILED', err)
      })
      .catch((err) => {
        // A disposed manager's log/ledger belong to someone else now (#7142).
        if (this._disposed) return
        this._log?.warn?.(`orchestration: run ${record.runId} failed to start and could not be journaled: ${err?.message || String(err)}`)
      })
    // Track it so `dispose()` can wait for it (#7142). `start` should never reject, but if
    // the final handler itself throws, removal still runs and no derived promise
    // is left rejecting unhandled.
    this._starts.add(start)
    const forget = () => { this._starts.delete(start) }
    start.then(forget, forget)
    return record
  }

  /**
   * Wire-level run control (`orchestration_run_action`). `cancel` is the only
   * action this engine implements, and the only one the wire schema carries
   * (#7140). `pause`/`resume` have no user-driven implementation —
   * `_pauseForBudget`/`_pauseForResources` are internal stalls the scheduler
   * clears itself, not a pause a client can hold — so the schema no longer
   * admits them. This refusal stays as the engine's own backstop for a caller
   * that reaches it without the wire validator: fail loudly rather than ack a
   * no-op.
   */
  async runAction(runId, action) {
    if (action === 'cancel') {
      const result = await this.cancelRun(runId, { reason: 'user' })
      // cancelRun answers null for an unknown run; acking that would report a
      // cancel that never happened.
      if (!result) throw new Error(`run ${runId} not found`)
      return result
    }
    const err = new Error(`run action '${action}' is not supported by this engine`)
    err.code = 'ACTION_UNSUPPORTED'
    throw err
  }

  async _plan(run) {
    const sessionId = this._spawnSession(run, { role: 'architect' })
    run.architectSessionId = sessionId
    run.ownedSessions.set(sessionId, { role: 'architect', subtaskId: null })
    // The architect reads/greps the repo to plan and review; it never edits.
    // Give it the same read-only rules as workers so its Read/Glob/Grep are
    // settled without prompting (else — with no rules and the gate deliberately
    // deny-only for it — a read request would wedge until the turn watchdog
    // fires and fails the run). Anything else it emits (Bash) hits the gate.
    this._applyReadOnlyRules(sessionId)
    const repoMap = ''
    const prompt = buildPlanPrompt({ goal: run.goal, repoMap, maxSubtasks: 8 })
    const { decision } = await this._driveDecision(run, sessionId, prompt, 'epic_plan', 'plan', null)
    return decision
  }

  async resolveGate(runId, gateId, { decision, note = null, budgetUsd = null } = {}) {
    const run = this._get(runId)
    const gate = run.gates.get(gateId)
    if (!gate) {
      const err = new Error(`gate ${gateId} not found`)
      err.code = 'GATE_NOT_FOUND'
      throw err
    }
    // Older clients can still offer retry. Leave the gate pending for a valid choice.
    if (gate.handoffUnsupported && gate.status === 'pending' && decision !== 'skip' && decision !== 'reject') {
      throw new Error('This worker cannot hand off a reviewable change. Skip this subtask or fail the run.')
    }
    const resolved = resolveGateModel(gate, { decision, note, budgetUsd, resolvedAt: this._now() })
    run.gates.set(gateId, resolved)
    this._appendTimeline(run, { kind: 'gate_resolved', gateId, nodeId: gate.nodeId ?? null, summary: `${gate.kind} gate ${decision}`, detail: note })
    this.emit('gate_resolved', { runId, gate: resolved })
    this._emitRunDelta(run, { gate: resolved })

    if (gate.kind === 'epic_plan') {
      if (decision === 'approve') return this._beginExecuting(run)
      // Any non-approve decision on the plan (reject, revise, skip) declines it,
      // and a declined plan is a cancellation, not a failure (design §3.2:
      // plan_review --reject--> cancelled; #7131). The reason code tells it apart
      // from a manual cancel ('user'); the reviewer's note is already journaled on
      // the gate_resolved timeline entry.
      return this.cancelRun(run.runId, { reason: 'plan_rejected' })
    }
    if (gate.kind === 'escalation') {
      return this._resolveEscalation(run, gate, decision, note)
    }
    return { runId, gateId, decision }
  }

  _beginExecuting(run) {
    this._setRunStatus(run, 'executing')
    this._schedule(run)
    return { runId: run.runId, phase: 'executing' }
  }

  // --- scheduler -----------------------------------------------------------

  _schedule(run) {
    if (!this._canAdvanceWorker(run)) return
    // `resource_paused` (#6733) is a STALL, not a stop — the scheduler MUST be
    // able to re-enter it, both when a freed session slot re-arms it and when a
    // gate resolution retires the last pending subtask while it is stalled.
    // Early-returning on it instead would latch the pause: with zero workers in
    // flight there is no other event that ever re-drives this run.
    if (run.phase !== 'executing' && run.phase !== 'resource_paused') return
    const all = [...run.subtasks.values()]
    // Ready to synthesize only when EVERY subtask is terminal. 'escalated' is
    // NOT terminal — it blocks synthesis until the user resolves its gate, so a
    // sibling escalation can't let the run synthesize with a hole in it.
    if (all.every((s) => isTerminalSubtaskState(s.state))) {
      // A failed or interrupted worker can still be auto-committing after
      // its status is terminal. Let _finishSubtask reschedule after release
      // so a sibling can't complete the run and strand that worker.
      for (const owner of run.ownedSessions.values()) {
        if (owner.role !== 'architect') return
      }
      this._synthesize(run).catch((err) => this._failRun(run, 'SYNTHESIS_FAILED', err))
      return
    }
    const pending = [...run.subtasks.entries()].filter(([, s]) => s.state === 'pending')
    for (const [subtaskId] of pending) {
      if (this._activeWorkerCount(run) >= this._cfg.maxParallelWorkers) break
      if (!this._sessionHeadroom()) {
        // #6733 — a stall needs ALL THREE: pending work (we are inside the
        // pending loop, and this subtask is still `pending`), ZERO workers in
        // flight, and no headroom. With a worker still running this is ordinary
        // saturation — its completion re-enters _schedule — and pausing there
        // would fire on most runs and train the operator to ignore the state.
        if (this._activeWorkerCount(run) === 0) this._pauseForResources(run)
        break
      }
      // Headroom is back, so the stall condition no longer holds. Clear it
      // BEFORE any other pause/spawn decision so the state never lies and the
      // next status write (a budget pause, say) starts from `executing`.
      this._clearResourcePause(run)
      const budget = this._ledger.evaluateBudget(run.runId, { role: 'worker.audit' })
      if (budget && budget.ok === false) { this._pauseForBudget(run); break }
      const st = run.subtasks.get(subtaskId)
      st.state = 'active'
      this._runSubtask(run, subtaskId).catch((err) => {
        if (!this._canAdvanceWorker(run)) return
        // #7038 — a DELIBERATE stop is not a crash. TurnDriver already gives an
        // interrupt its own code (TURN_STOPPED, #7009) and run-model already
        // declares an `interrupted` node state; this arm mapped every thrown
        // turn to `failed`, so nothing ever wrote it and an operator Stop was
        // recorded exactly like a worker that blew up. `interrupted` is also the
        // resumable one (`interrupted -> briefing`), so the mislabel discarded
        // the only thing that distinguishes the two.
        const interrupted = err instanceof TurnError && err.code === 'TURN_STOPPED'
        if (interrupted) this._log?.info?.(`subtask ${subtaskId} interrupted: ${err?.message || err}`)
        else this._log?.warn?.(`subtask ${subtaskId} crashed: ${err?.message || err}`)
        this._finishSubtask(run, subtaskId, interrupted ? 'interrupted' : 'failed').catch(() => {})
      })
    }
  }

  _ownsRun(run) {
    return !this._disposed && this._runs.get(run.runId) === run
  }

  // Failure sets the phase before taking the teardown snapshot, but leaves the
  // run registered until teardown finishes. A worker resuming after an await
  // must still belong to this exact run and be allowed to advance it.
  _canAdvanceWorker(run) {
    return this._ownsRun(run) && !run.cancelled && !isTerminalRunStatus(run.phase)
  }

  async _runSubtask(run, subtaskId) {
    const st = run.subtasks.get(subtaskId)
    let sessionId = await this._spawnWorker(run, subtaskId)

    let feedback = null
    // committee loop for this subtask
    while (true) {
      if (!this._canAdvanceWorker(run)) return null
      // Initial spawn, redelegation and gate retries all enter here before
      // briefing. Never let a detached worker proceed to review or merge.
      if (sessionId === UNSUPPORTED_HANDOFF || run.ownedSessions.get(sessionId)?.handoffUnsupported) {
        return this._escalateSubtask(run, subtaskId,
          'This isolated Codex worker cannot hand off a reviewable change. This attempt stopped before briefing. Skip this subtask or fail the run.',
          { handoffUnsupported: true })
      }
      if (st.spec.role === 'implement' && (!st.worktreePath || !st.branch || !st.baseSha)) {
        return this._escalateSubtask(run, subtaskId, st.worktreePath ? 'could not create worker branch' : 'missing worker worktree')
      }
      // `iterations` counts committee round-trips already spent; at the cap we
      // stop and escalate rather than looping forever on a stubborn subtask.
      if (st.iterations >= this._cfg.maxCommitteeIterations) {
        return this._escalateSubtask(run, subtaskId, 'committee iteration cap exceeded')
      }
      // 1) plan-of-attack. This is also the loop's re-entry point after a revise
      // or a redelegate, so it owns the `briefing` write for every path.
      this._setSubtaskStatus(run, subtaskId, 'briefing')
      const poa = await this._driveDecision(run, sessionId, buildPoaPrompt({ subtask: st.spec }), 'plan_of_attack', 'poa', subtaskId).then((r) => r.decision)
      if (!this._canAdvanceWorker(run)) return null
      st.poa = poa
      // 2) architect reviews the PoA (usage attributed to architect.review, NOT
      // the subtask cell — see _architectReview)
      this._setSubtaskStatus(run, subtaskId, 'poa_review')
      const poaReview = await this._architectReview(run, buildPoaReviewPrompt({ subtask: st.spec, poa }), 'poa_review')
      if (!this._canAdvanceWorker(run)) return null
      this._ledger.recordCommitteeReview(run.runId, subtaskId, { phase: 'plan', verdict: poaReview.verdict, reviewerSessionId: run.architectSessionId, notes: poaReview.feedback ?? '' })
      if (!this._canAdvanceWorker(run)) return null
      this._appendTimeline(run, { kind: 'committee_review', nodeId: subtaskId, verdict: poaReview.verdict, summary: `plan-of-attack ${poaReview.verdict}`, detail: poaReview.feedback ?? null })
      if (poaReview.verdict === 'escalate') return this._escalateSubtask(run, subtaskId, poaReview.feedback || 'architect escalated the plan')
      if (poaReview.verdict === 'revise' || poaReview.verdict === 'redelegate') {
        st.iterations += 1
        feedback = poaReview.feedback ?? null
        if (poaReview.verdict === 'redelegate') sessionId = await this._respawnWorker(run, subtaskId, sessionId)
        continue
      }
      // 3) execute
      this._setSubtaskStatus(run, subtaskId, 'executing')
      const result = await this._driveDecision(run, sessionId, buildExecutePrompt({ subtask: st.spec, feedback }), 'work_result', 'execute', subtaskId).then((r) => r.decision)
      if (!this._canAdvanceWorker(run)) return null
      st.result = result
      // 3b) implement subtasks: commit the worktree and compute a review diff so
      // the architect reviews the ACTUAL change, not just the worker's summary.
      const diff = st.spec.role === 'implement' ? await this._commitAndDiff(run, subtaskId, sessionId) : null
      if (!this._canAdvanceWorker(run)) return null
      // 4) architect reviews the result (+ diff for implement)
      this._setSubtaskStatus(run, subtaskId, 'result_review')
      const resultReview = await this._architectReview(run, buildResultReviewPrompt({ subtask: st.spec, result, diff }), 'result_review')
      if (!this._canAdvanceWorker(run)) return null
      this._ledger.recordCommitteeReview(run.runId, subtaskId, { phase: 'result', verdict: resultReview.verdict, reviewerSessionId: run.architectSessionId, notes: resultReview.feedback ?? '' })
      if (!this._canAdvanceWorker(run)) return null
      this._appendTimeline(run, { kind: 'committee_review', nodeId: subtaskId, verdict: resultReview.verdict, summary: `result ${resultReview.verdict}`, detail: resultReview.feedback ?? null })
      if (resultReview.verdict === 'approve') {
        if (st.spec.role === 'implement') return await this._acceptImplement(run, subtaskId, sessionId, result)
        run.results.push({ title: st.spec.title, summary: result.summary })
        await this._destroySession(run, sessionId)
        return this._finishSubtask(run, subtaskId, 'done')
      }
      if (resultReview.verdict === 'escalate') return this._escalateSubtask(run, subtaskId, resultReview.feedback || 'architect escalated the result')
      // revise / redelegate → loop with feedback (redelegate gets a fresh worker)
      st.iterations += 1
      feedback = resultReview.feedback ?? null
      if (resultReview.verdict === 'redelegate') sessionId = await this._respawnWorker(run, subtaskId, sessionId)
    }
  }

  // Spawn + register + rule-gate + attach a worker session for a subtask.
  async _spawnWorker(run, subtaskId) {
    if (!this._canAdvanceWorker(run)) return null
    const st = run.subtasks.get(subtaskId)
    const role = st.spec.role === 'implement' ? 'implement' : 'audit'
    // `spawning` (design §3.3: pending -> spawning -> briefing) — the worker
    // session does not exist yet, so this state, not `briefing`, is what the
    // subtask is actually in while createSession + worktree setup run (and it is
    // what a SessionLimitError throw leaves behind). `briefing` is written by
    // the committee loop's first step, immediately after this returns.
    this._setSubtaskStatus(run, subtaskId, 'spawning')
    if (!this._canAdvanceWorker(run)) return null
    if (role === 'implement') {
      // Committee iterations also count revisions and reset on a gate retry.
      // Only a new worker starts a new branch and invalidates the old review.
      st.workerAttempt = (st.workerAttempt ?? 0) + 1
      st.branch = null
      st.baseSha = null
      st.worktreePath = null
      st.poa = null
      st.result = null
      if (run.roleModels.worker.provider === 'codex') {
        // _spawnSession always requests workspace-write for implementation.
        // Even a fresh repo would become isolated before host branch setup.
        if (this._gitOps.requiresHostGit === true) return UNSUPPORTED_HANDOFF
        // An isolated architect can also rule out worktree creation itself.
        const architect = this._sm.getSession?.(run.architectSessionId)
        if (architect?.cwd === run.cwd && sessionRunsIsolated(architect)) return UNSUPPORTED_HANDOFF
      }
    }
    const sessionId = this._spawnSession(run, { role, subtaskId })
    const worker = { role, subtaskId }
    run.ownedSessions.set(sessionId, worker)
    if (role === 'implement') {
      // The write worker got an isolated worktree (worktree:true) — put it on a
      // named branch and record the branch-point so the review diff + merge are
      // reproducible. Its writes are confined by the OS sandbox (codex
      // workspace-write), NOT by permission rules, so we do NOT apply read-only
      // rules (they would deny the edits acceptEdits is meant to allow).
      const entry = this._sm.getSession?.(sessionId)
      const worktreePath = this._workerWorktreePath(sessionId, entry)
      st.worktreePath = worktreePath
      // The current handoff requires host Git. Only a confirmed isolated Codex
      // worker is unsupported here. Missing paths and setup errors remain retryable.
      if (worktreePath && entry.provider === 'codex' && entry.session?.getCodexSandbox?.() === 'workspace-write') {
        worker.handoffUnsupported = true
      } else if (worktreePath) {
        const prefix = `chroxy/orch/${run.runId}/${subtaskId}`
        const candidate = st.workerAttempt === 1 ? prefix : `${prefix}-attempt-${st.workerAttempt}`
        try {
          // Retained checkouts still own their branches. switch -c also
          // refuses a collision that races the probe or occupies the fallback.
          const { exists } = await this._gitOps.branchExists(worktreePath, candidate)
          if (!this._canAdvanceWorker(run)) return null
          const branchName = exists ? `${candidate}-${sessionId}` : candidate
          const { branch, baseSha } = await this._gitOps.createBranch(worktreePath, branchName)
          if (!this._canAdvanceWorker(run)) return null
          if (branch !== branchName || !baseSha) throw new Error('incomplete worker branch setup')
          st.branch = branch
          st.baseSha = baseSha
        } catch (err) {
          this._log?.warn?.(`orchestration: createBranch failed for ${subtaskId}: ${err?.message || err}`)
        }
      }
    } else {
      this._applyReadOnlyRules(sessionId)
    }
    if (!this._canAdvanceWorker(run)) return null
    this._ledger.attachSession(run.runId, subtaskId, { sessionId, provider: run.roleModels.worker.provider, model: run.roleModels.worker.model, meterable: true })
    return sessionId
  }

  // redelegate: tear down the current worker and hand the subtask to a fresh one.
  async _respawnWorker(run, subtaskId, oldSessionId) {
    await this._destroySession(run, oldSessionId)
    if (!this._canAdvanceWorker(run)) return null
    this._setSubtaskStatus(run, subtaskId, 'respawning')
    return this._spawnWorker(run, subtaskId)
  }

  // Release each session this subtask still owns, waiting for any best-effort
  // implementation auto-commit before requesting session teardown.
  async _releaseSubtaskSessions(run, subtaskId) {
    for (const [sid, meta] of [...run.ownedSessions]) {
      if (meta.subtaskId === subtaskId && meta.role !== 'architect') await this._destroySession(run, sid)
    }
  }

  async _finishSubtask(run, subtaskId, status) {
    if (!this._canAdvanceWorker(run)) return
    const st = run.subtasks.get(subtaskId)
    if (st) st.state = status
    this._setSubtaskStatus(run, subtaskId, status)
    await this._releaseSubtaskSessions(run, subtaskId)
    this._schedule(run)
  }

  async _escalateSubtask(run, subtaskId, reason, { handoffUnsupported = false } = {}) {
    if (!this._canAdvanceWorker(run)) return null
    const st = run.subtasks.get(subtaskId)
    if (st) st.state = 'escalated'
    this._setSubtaskStatus(run, subtaskId, 'escalated')
    // Free this subtask's worker so a pending sibling can take the slot while
    // the user resolves the escalation gate.
    await this._releaseSubtaskSessions(run, subtaskId)
    if (!this._canAdvanceWorker(run)) return null
    const title = st?.spec?.title ?? subtaskId
    const summary = handoffUnsupported ? `Implementation unsupported for "${title}"` : `Subtask "${title}" escalated`
    const gate = this._openGate(run, { kind: 'escalation', nodeId: subtaskId, summary, detail: reason })
    if (handoffUnsupported) gate.handoffUnsupported = true
    this._announceGate(run, gate)
    this._schedule(run)
    return { runId: run.runId, subtaskId, escalated: true, gateId: gate.gateId }
  }

  async _resolveEscalation(run, gate, decision, note) {
    const subtaskId = gate.nodeId
    const st = subtaskId ? run.subtasks.get(subtaskId) : null
    if (!st) return { runId: run.runId, resolved: true }
    if (decision === 'skip') { await this._finishSubtask(run, subtaskId, 'skipped'); return { runId: run.runId, subtaskId, skipped: true } }
    // The escalation verb is `fail-run` (engine.md §3.3): the user is deliberately
    // failing the run, unlike a rejected plan, which cancels it (#7131).
    if (decision === 'reject') return this._failRun(run, 'ESCALATION_REJECTED', new Error(note || 'user failed the run'))
    // approve / revise → re-drive the subtask (iteration reset via a fresh worker)
    st.state = 'pending'
    st.iterations = 0
    this._schedule(run)
    return { runId: run.runId, subtaskId, retrying: true }
  }

  async _synthesize(run) {
    this._setRunStatus(run, 'synthesizing')
    const { decision } = await this._driveDecision(run, run.architectSessionId, buildSynthesisPrompt({ goal: run.goal, results: run.results }), 'synthesis', 'synthesis', null)
    if (!this._canAdvanceWorker(run)) return
    await this._destroySession(run, run.architectSessionId)
    if (!this._canAdvanceWorker(run)) return
    // Remove the integration worktree; its branch (the run's output) is kept.
    const integrationBranch = run.integration?.branch ?? null
    await this._cleanupIntegration(run)
    if (!this._canAdvanceWorker(run)) return
    // Publish the narrative only once the run can still complete.
    this._rememberReport(run.runId, decision.reportMarkdown)
    this._setRunStatus(run, 'completed')
    // M-4: derive + persist report.{json,md} (metrics report with the synthesis
    // narrative prepended) so the artifact survives restarts.
    this._buildAndPersistReport(run.runId)
    this.emit('run_completed', { runId: run.runId, reportMarkdown: decision.reportMarkdown, integrationBranch })
    this._emitRunDelta(run)
    this._cacheCompletedSnapshot(run)
    this._runs.delete(run.runId)
    return { runId: run.runId, phase: 'completed', reportMarkdown: decision.reportMarkdown, integrationBranch }
  }

  // --- turn driving + decisions -------------------------------------------

  async _architectReview(run, prompt, kind) {
    // subtaskId is intentionally null: the review turn's tokens belong to the
    // architect.review role, NOT the subtask's own usage cell (which tracks the
    // worker's cost). Folding it in would price the architect's turn with the
    // worker's provider and spuriously flip the subtask's modelDrift flag. The
    // review's LINK to the subtask is recorded separately via recordCommitteeReview.
    const { decision } = await this._driveDecision(run, run.architectSessionId, prompt, kind, kind, null)
    return decision
  }

  // --- implement (write) path ---------------------------------------------

  // Auto-commit an implement worker's worktree and compute a capped review diff
  // so the architect reviews the actual change.
  async _commitAndDiff(run, subtaskId, sessionId) {
    const st = run.subtasks.get(subtaskId)
    const worktreePath = st.worktreePath || this._workerWorktreePath(sessionId)
    if (!worktreePath || !st.baseSha) return null
    try {
      await this._gitOps.autoCommit({ worktreePath, subtaskId })
      if (!this._canAdvanceWorker(run)) return null
      return await this._gitOps.computeCappedDiff({
        repoDir: worktreePath, baseSha: st.baseSha, headRef: 'HEAD',
        maxBytes: this._cfg.diff.maxBytes, maxFileBytes: this._cfg.diff.maxFileBytes,
      })
    } catch (err) {
      if (!this._canAdvanceWorker(run)) return null
      this._log?.warn?.(`orchestration: commit/diff failed for ${subtaskId}: ${err?.message || err}`)
      return null
    }
  }

  // Accept an approved implement subtask: destroy the worker (auto-commits its
  // OWN worktree — safe to run concurrently), then merge its branch into the
  // run's integration worktree UNDER A PER-RUN LOCK so parallel accepts never
  // overlap (create/merge/abort share one integration checkout — concurrent git
  // merges would collide on index.lock and spuriously "fail"). Clean → done;
  // conflict → abort + escalate (the automated fixup worker is E-3 part 3).
  async _acceptImplement(run, subtaskId, sessionId, result) {
    const st = run.subtasks.get(subtaskId)
    this._setSubtaskStatus(run, subtaskId, 'merging')
    if (!this._canAdvanceWorker(run)) return null
    await this._destroySession(run, sessionId)
    if (!this._canAdvanceWorker(run)) return null
    if (!st.branch || !st.baseSha) return this._escalateSubtask(run, subtaskId, 'no branch/worktree to merge')
    return this._withMergeLock(run, () => this._mergeAccepted(run, subtaskId, result))
  }

  // Serialize the integration-worktree critical section per run: chain each
  // caller behind the previous one so at most one create/merge/abort runs at a
  // time. This is what makes "sequential merge" real.
  async _withMergeLock(run, fn) {
    const prev = run.mergeChain
    let release
    run.mergeChain = new Promise((r) => { release = r })
    await prev.catch(() => {})
    try { return await fn() } finally { release() }
  }

  async _mergeAccepted(run, subtaskId, result) {
    if (!this._canAdvanceWorker(run)) return null
    const st = run.subtasks.get(subtaskId)
    const integration = await this._ensureIntegration(run, st.baseSha)
    const current = () => this._canAdvanceWorker(run) && run.integration === integration
    if (!current()) return null
    if (!integration) return this._escalateSubtask(run, subtaskId, 'could not create the integration worktree')
    // The merge lock serializes workers, but cancellation must never wait for
    // Git. Leave the folder alone if ownership ends during merge or abort.
    integration.busy = true
    let merge
    try {
      merge = await this._gitOps.mergeNoFf({ integrationWorktree: integration.worktreePath, branch: st.branch, subtaskId })
      if (!current()) return null
      if (!merge.ok) {
        try { await this._gitOps.abortMerge(integration.worktreePath) } catch { /* best-effort */ }
        if (!current()) return null
      }
    } catch (err) {
      if (!current()) return null
      return this._escalateSubtask(run, subtaskId, `merge failed: ${err?.message || err}`)
    } finally {
      if (current()) integration.busy = false
    }
    if (merge.ok) {
      integration.merged.push(subtaskId)
      run.results.push({ title: st.spec.title, summary: result.summary, branch: st.branch })
      return this._finishSubtask(run, subtaskId, 'done')
    }
    return this._escalateSubtask(run, subtaskId, `merge conflict in: ${(merge.conflictFiles || []).join(', ') || '(see git status)'}`)
  }

  // Lazily create the run's integration worktree on the first accepted implement
  // subtask (audit-only / repo-audit runs never create one). Only ever called
  // from within _withMergeLock, so the check-then-act is not a TOCTOU race.
  async _ensureIntegration(run, baseSha) {
    if (run.integration) return run.integration
    const branchName = `chroxy/orch/${run.runId}/integration`
    try {
      const { worktreePath, branch } = await this._gitOps.createIntegrationWorktree({ repoDir: run.cwd, runId: run.runId, branchName, baseSha })
      // A cancelled run has no authority to adopt or remove a late checkout.
      if (!this._canAdvanceWorker(run)) return null
      run.integration = { worktreePath, branch, merged: [], busy: false }
      return run.integration
    } catch (err) {
      if (!this._canAdvanceWorker(run)) return null
      this._log?.warn?.(`orchestration: createIntegrationWorktree failed: ${err?.message || err}`)
      return null
    }
  }

  // Drive one turn and extract its decision, with a repair-reprompt ladder.
  async _driveDecision(run, sessionId, prompt, kind, turnLabel, subtaskId) {
    let attempt = 0
    let currentPrompt = prompt
    let lastError = null
    // Teardown can release the session before its terminal accounting arrives.
    // Keep the original role for spend, but recheck ownership for every send.
    const owner = run.ownedSessions.get(sessionId)
    const admit = () => !!owner && this._canAdvanceWorker(run) && run.ownedSessions.get(sessionId) === owner
    const roleClass = owner?.role
    const recordUsageUnsafe = (result, terminalEvent = 'result') => {
      if (this._usageClosed) return
      // dotted ledger role: architect plan/synthesis vs architect.review, worker.audit
      const ledgerRole = roleClass === 'architect'
        ? (turnLabel === 'poa_review' || turnLabel === 'result_review' ? 'architect.review' : 'architect')
        : `worker.${roleClass}`
      this._ledger.recordTurnUsage(run.runId, {
        subtaskId, sessionId, role: ledgerRole, turnLabel, terminalEvent, data: result,
      })
    }
    // #9147 — the ledger is bookkeeping about the turn, never the turn's outcome: a
    // failed write is logged and swallowed so the TurnError being rethrown (and so
    // the TURN_STOPPED -> `interrupted` subtask mapping) or the resolved result
    // propagates unchanged.
    const recordUsage = (result, terminalEvent = 'result') => {
      try { recordUsageUnsafe(result, terminalEvent) } catch (err) {
        this._log?.warn?.(`orchestration: recording ${turnLabel} usage failed: ${err?.stack || err?.message || err}`)
      }
    }
    // Skip null/empty synthetic stalls using the same token normalization as the
    // ledger reducer.
    while (attempt <= this._cfg.maxParseRetries) {
      if (!admit()) throw new TurnError('NOT_ADMITTED', 'The run no longer owns this turn')
      let turn
      try {
        turn = await this._driver.driveTurn(sessionId, currentPrompt, { label: turnLabel, timeoutMs: this._cfg.turnTimeoutMs, admit,
          // #9147: spend that arrives while a TURN_TIMEOUT drains (a bare `stopped`
          // carries none, see TurnDriver.driveTurn). TurnDriver delivers it at most once and never to the next turn.
          onLateUsage: (result, terminalEvent) => { if (hasSpend(result)) recordUsage(result, terminalEvent) },
        })
      } catch (err) {
        // A rejected terminal result OR error can still have spent money/tokens
        // (#8554). Require TurnDriver's explicit event provenance; thrown send
        // failures are not accounting evidence.
        const result = err instanceof TurnError && (err.terminalEvent === 'result' || err.terminalEvent === 'error') ? err.result : null
        if (hasSpend(result)) recordUsage(result, err.terminalEvent)
        throw err // an interrupted decision must never enter the parse/repair path
      }
      const { text, result } = turn
      recordUsage(result)
      try {
        return { decision: extractDecision(text, kind).decision }
      } catch (err) {
        lastError = err
        attempt += 1
        if (attempt > this._cfg.maxParseRetries) break
        currentPrompt = buildRepairPrompt(kind, err) // cheap: context is cached
      }
    }
    throw lastError || new DecisionParseError('no_block', 'exhausted parse retries')
  }

  // --- session spawn/teardown ---------------------------------------------

  _spawnSession(run, { role, subtaskId = null }) {
    const spec = role === 'architect' ? run.roleModels.architect : run.roleModels.worker
    const preamble = role === 'architect' ? architectPreamble()
      : role === 'implement' ? implementWorkerPreamble()
      : auditWorkerPreamble()
    const opts = {
      name: `orch:${run.runId}:${role}${subtaskId ? `:${subtaskId}` : ''}`,
      cwd: run.cwd,
      provider: spec.provider,
      model: spec.model,
      // implement workers accept their own edits (path confinement comes from the
      // OS sandbox, NOT permission rules); everyone else prompts (gate answers).
      permissionMode: role === 'implement' ? 'acceptEdits' : 'approve',
      sessionPreamble: preamble,
      metadata: { orchestrationRunId: run.runId, orchestrationRole: role === 'architect' ? 'architect' : `worker.${role}` },
    }
    if (role === 'implement') {
      // Fail-closed: the write jail is codex-only in v1 (#6735). createRun already
      // gates this, but hard-assert at the spawn choke point so any future path
      // that produced a non-codex implement role aborts loudly rather than
      // spawning an UNSANDBOXED write worker (acceptEdits does not confine paths).
      if (spec.provider !== 'codex') throw new Error(`implement worker requires a codex provider (write jail is codex-only in v1); got '${spec.provider}'`)
      // Isolated write worktree + the OS write jail.
      opts.worktree = true
      opts.codexSandbox = 'workspace-write'
    } else if (spec.provider === 'codex') {
      opts.codexSandbox = 'read-only' // architect + audit are read-only (#6690)
    }
    const sessionId = this._sm.createSession(opts)
    return sessionId
  }

  // The isolated worktree dir SessionManager created for a worktree:true session.
  _workerWorktreePath(sessionId, entry = this._sm.getSession?.(sessionId)) {
    return entry?.worktreePath || entry?.session?.worktreePath || null
  }

  _applyReadOnlyRules(sessionId) {
    const session = this._sm.getSession?.(sessionId)?.session
    if (session && typeof session.setPermissionRules === 'function') {
      session.setPermissionRules([
        { tool: 'Read', decision: 'allow' }, { tool: 'Glob', decision: 'allow' }, { tool: 'Grep', decision: 'allow' },
        { tool: 'Write', decision: 'deny' }, { tool: 'Edit', decision: 'deny' }, { tool: 'NotebookEdit', decision: 'deny' }, { tool: 'apply_patch', decision: 'deny' },
      ])
    }
  }

  // Auto-commit ordinary implementation work before release. An unsupported
  // worker never received a brief and its retained folder must stay untouched.
  async _destroySession(run, sessionId) {
    if (!sessionId || !this._ownsRun(run)) return
    const meta = run.ownedSessions.get(sessionId)
    if (!meta) return
    if (meta.role === 'implement' && meta.subtaskId && !meta.handoffUnsupported) {
      const st = run.subtasks.get(meta.subtaskId)
      const worktreePath = st?.worktreePath || this._workerWorktreePath(sessionId)
      if (worktreePath) {
        // Failure/cancel owns its own release pass. An earlier worker release
        // resuming from auto-commit must not destroy the session a second time.
        const fromWorker = this._canAdvanceWorker(run)
        const current = () => run.ownedSessions.get(sessionId) === meta &&
          (fromWorker ? this._canAdvanceWorker(run) : this._ownsRun(run))
        try {
          await this._gitOps.autoCommit({ worktreePath, subtaskId: meta.subtaskId })
        } catch (err) {
          if (current()) this._log?.warn?.(`orchestration: auto-commit before destroy failed for ${sessionId}: ${err?.message || err}`)
        }
        if (!current()) return
      }
    }
    run.ownedSessions.delete(sessionId)
    try { this._sm.destroySession?.(sessionId) } catch { /* best-effort */ }
  }

  // --- helpers -------------------------------------------------------------

  _announceGate(run, gate) {
    this.emit('gate_opened', { runId: run.runId, gate })
    // A synchronous listener can already have cancelled or answered the gate.
    if (run.gates.get(gate.gateId) === gate) this._emitRunDelta(run, { gate })
  }

  // Retire every prompt before teardown yields or a delta listener can answer
  // a sibling. Expiration records no user decision and never schedules work.
  _expirePendingGates(run) {
    const expired = []
    for (const gate of run.gates.values()) {
      if (gate.status !== 'pending') continue
      const next = expireGate(gate, { resolvedAt: this._now() })
      run.gates.set(next.gateId, next)
      expired.push(next)
    }
    for (const gate of expired) this._emitRunDelta(run, { gate })
  }

  _openGate(run, { kind, nodeId = null, summary, detail = null, budgetUsd = null }) {
    const gate = makeGate({ gateId: nextGateId(run.runId), runId: run.runId, kind, nodeId, summary, detail, budgetUsd, openedAt: this._now() })
    run.gates.set(gate.gateId, gate)
    this._appendTimeline(run, { kind: 'gate_opened', gateId: gate.gateId, nodeId, summary })
    return gate
  }

  // Append a bounded activity-feed entry (projected to RunTimelineEntry by to-wire).
  _appendTimeline(run, { kind, summary, nodeId = null, gateId = null, verdict = null, detail = null }) {
    run.timelineSeq += 1
    run.timeline.push({ seq: run.timelineSeq, at: this._now(), kind, summary, nodeId, gateId, verdict, detail })
    if (run.timeline.length > 500) run.timeline.splice(0, run.timeline.length - 500)
  }

  // Build + emit a wire `orchestration_run_delta` for host-level clients (the
  // daemon forwards it to WsServer._broadcastOrchestrationDelta). Carries the
  // updated run header (RunSummary) + the changed gate. `wireSeq` is bumped per
  // emit; a gap self-heals via the client re-requesting the full snapshot (the
  // reducer applies a delta only when seq === held + 1). No-op for a gone run.
  _emitRunDelta(run, { gate = null } = {}) {
    const record = this._ledger.getRun(run.runId)
    if (!record) return
    run.wireSeq += 1
    const delta = {
      type: 'orchestration_run_delta',
      runId: run.runId,
      seq: run.wireSeq,
      generatedAt: new Date(this._now()).toISOString(),
      run: recordToRunSummary(record, this._snapshotExtras(run)),
    }
    if (gate) delta.gate = gateToWire(gate)
    this.emit('run_delta', delta)
  }

  _pauseForBudget(run) {
    this._setRunStatus(run, 'budget_paused')
    this.emit('run_budget_paused', { runId: run.runId })
    this._emitRunDelta(run)
  }

  // --- #6733: session-pool starvation --------------------------------------
  //
  // `_sessionHeadroom()` counts the daemon's TOTAL live sessions, not this run's
  // own, so unrelated interactive sessions can leave a run unable to spawn ANY
  // worker. Before this, `_schedule` just `break`ed: the run stayed in
  // `executing` with pending subtasks, zero workers, and no gate — healthy-
  // looking and permanently stuck. It now reports the stall, and — because
  // nothing internal will ever re-drive a run with no work in flight — it
  // re-checks on the only signal that capacity came back: a session going away.

  /** Enter the stall. Callers must have established all three conditions. */
  _pauseForResources(run) {
    // No self-loop: a second pause while already stalled is not a state change
    // (and `resource_paused -> resource_paused` is illegal by design).
    if (run.phase === 'resource_paused') return
    const live = this._liveSessionCount()
    const detail = `${formatSessionCountBare(live, this._maxSessions)} daemon sessions live (${this._cfg.reserveSessions} reserved) — no slot for the next worker`
    this._setRunStatus(run, 'resource_paused', 'SESSION_POOL_EXHAUSTED')
    this._appendTimeline(run, { kind: 'resource_paused', summary: 'waiting for session capacity', detail })
    this.emit('run_resource_paused', {
      runId: run.runId,
      liveSessions: live,
      maxSessions: this._maxSessions,
      reserveSessions: this._cfg.reserveSessions,
    })
    this._emitRunDelta(run)
  }

  /** Leave the stall. No-op unless the run is actually stalled. */
  _clearResourcePause(run) {
    if (run.phase !== 'resource_paused') return
    this._setRunStatus(run, 'executing')
    this._appendTimeline(run, { kind: 'resource_resumed', summary: 'session capacity available — resuming' })
    this.emit('run_resource_resumed', { runId: run.runId, liveSessions: this._liveSessionCount() })
    this._emitRunDelta(run)
  }

  // A session — anyone's — went away, so the pool may have room again. Re-drive
  // every stalled run's scheduler; `_schedule` re-checks headroom itself and
  // clears the pause only if it can actually spawn.
  //
  // Deferred to a microtask because `session_destroyed` is emitted from INSIDE
  // SessionManager.destroySession: scheduling synchronously would call
  // createSession from within a teardown that has not finished its own
  // bookkeeping. The defer also means the headroom read sees the completed
  // destroy, never a half-torn-down pool.
  _onSessionCapacityFreed() {
    queueMicrotask(() => {
      if (this._disposed) return
      for (const run of [...this._runs.values()]) {
        if (run.cancelled || run.phase !== 'resource_paused') continue
        this._schedule(run)
      }
    })
  }

  _onPermissionEscalation(info) {
    const run = this._runForSession(info.sessionId)
    if (!run) return
    this.emit('permission_escalation', { runId: run.runId, ...info })
  }

  async _failRun(run, code, err) {
    // A manager that has been disposed owns nothing any more: its ledger may be
    // flushed and closed, its log gone. A start that was in flight at dispose
    // time is rejected by the TurnDriver teardown and lands here a tick later;
    // journaling `failed` then would write to a disposed ledger (#7142).
    // A cancel that already tore the run down wins: don't overwrite the
    // terminal 'cancelled' status with 'failed' (or double-emit lifecycle
    // events) when an in-flight turn rejects SESSION_GONE on the next tick.
    if (run.cancelled || !this._ownsRun(run)) return { runId: run.runId, phase: run.phase }
    this._setRunStatus(run, 'failed', code)
    this._expirePendingGates(run)
    // Failure closes worker admission before we take this teardown snapshot.
    for (const sid of [...run.ownedSessions.keys()]) await this._destroySession(run, sid)
    await this._cleanupIntegration(run)
    if (!this._ownsRun(run)) return { runId: run.runId, phase: run.phase }
    this.emit('run_failed', { runId: run.runId, code, message: err?.message || String(err) })
    this._emitRunDelta(run)
    this._cacheCompletedSnapshot(run)
    this._runs.delete(run.runId)
    return { runId: run.runId, phase: 'failed', code }
  }

  async cancelRun(runId, { reason = 'user' } = {}) {
    const run = this._runs.get(runId)
    if (!run) return null
    // #7132 — a cancel already in flight OWNS the teardown; a second one is a
    // no-op ack, not a second teardown. Nothing downstream stops it otherwise:
    // `cancelling -> cancelling` is a LEGAL transition (the run-model treats the
    // cancel/suspend/fail terminals as reachable from any non-terminal state), so
    // a concurrent cancel re-runs the whole body — auto-committing every
    // implement worktree twice and `git worktree remove`-ing the integration
    // worktree twice, both racing on the same paths. Worse, the loser then
    // reaches the `cancelled` write below with the ledger already `cancelled` —
    // a TERMINAL source, so the guard throws ILLEGAL_TRANSITION and the WS
    // surface reports ORCHESTRATION_ACTION_FAILED for a cancel that succeeded.
    // Now that `cancel` is reachable over the wire (#7138) a double-click does
    // exactly this, so the guard lands with the surface that exposes it.
    //
    // `phase` is the engine's own mirror, written synchronously by
    // `_setRunStatus` before this method's first `await` — so a re-entrant call
    // always observes it, without depending on the ledger having flushed.
    if (run.phase === 'cancelling' || run.phase === 'cancelled') return { runId, phase: run.phase }
    run.cancelled = true
    // `cancelling` is the teardown-in-progress state (design §3.2:
    // "any state --cancelRun--> cancelling --> cancelled"). Journaling it BEFORE
    // the awaits — rather than jumping straight to `cancelled` — is what makes
    // the FSM's intermediate state real: an observer polling during a slow
    // teardown (interrupt + auto-commit of every implement worktree) sees
    // `cancelling`, and a teardown that throws leaves a truthful non-terminal
    // status instead of a `cancelled` run that was never torn down.
    this._setRunStatus(run, 'cancelling', reason)
    this._expirePendingGates(run)
    // ...and BROADCAST it. Journaling alone makes the intermediate state visible
    // only to a poller; every other status write in this class emits a delta
    // immediately after, and this one was the exception. Without it the teardown
    // below — interrupt + auto-commit of every implement worktree, then the
    // integration cleanup — is silent on the wire, so the dashboard sits on the
    // pre-cancel status and keeps offering the Cancel button (RunControls hides
    // itself on `cancelling`) for the whole duration. Emitting BEFORE the awaits
    // is the point: the delta has to lead the teardown, not trail it.
    this._emitRunDelta(run)
    // Interrupt all owned sessions before releasing any. Implementation
    // auto-commits are best-effort and exclude unsupported handoffs.
    for (const sid of [...run.ownedSessions.keys()]) {
      try { this._sm.getSession?.(sid)?.session?.interrupt?.() } catch { /* ignore */ }
    }
    for (const sid of [...run.ownedSessions.keys()]) await this._destroySession(run, sid)
    await this._cleanupIntegration(run)
    if (!this._ownsRun(run)) return { runId, phase: run.phase }
    this._setRunStatus(run, 'cancelled', reason)
    this.emit('run_cancelled', { runId, reason })
    this._emitRunDelta(run)
    this._cacheCompletedSnapshot(run)
    this._runs.delete(runId)
    return { runId, phase: 'cancelled' }
  }

  // Remove the run's integration WORKTREE (orchestrator-owned, under the
  // worktrees root). The integration BRANCH is KEPT — it is the run's output.
  async _cleanupIntegration(run) {
    const { integration, phase } = run
    if (!integration?.worktreePath || integration.busy || !this._ownsRun(run)) return
    const current = () => this._ownsRun(run) && run.phase === phase && run.integration === integration
    integration.busy = true
    try {
      await this._gitOps.removeWorktree({ repoDir: run.cwd, worktreePath: integration.worktreePath })
      if (!current()) return
      await this._gitOps.pruneWorktrees(run.cwd)
    } catch (err) {
      if (current()) this._log?.warn?.(`orchestration: integration cleanup failed: ${err?.message || err}`)
    }
    if (current()) run.integration = null
  }

  _get(runId) {
    const run = this._runs.get(runId)
    if (!run) throw new Error(`run ${runId} not found`)
    return run
  }
  _isOwnedSession(sessionId) {
    for (const run of this._runs.values()) if (run.ownedSessions.has(sessionId)) return true
    return false
  }
  _roleClassForSession(sessionId) {
    // The gate policy per owned session:
    //  - implement/fixup → 'implement' (Bash matched against the allowlist; else escalate)
    //  - architect/audit → 'audit' (read-only; reads are rule-allowed and never
    //    reach the gate, anything else is denied). The architect maps to 'audit'
    //    rather than null so the gate answers (denies) it instead of IGNORING it
    //    and wedging a stray tool until the turn watchdog fires.
    for (const run of this._runs.values()) {
      const meta = run.ownedSessions.get(sessionId)
      if (meta) return (meta.role === 'implement' || meta.role === 'fixup') ? 'implement' : 'audit'
    }
    return null
  }
  _runForSession(sessionId) {
    for (const run of this._runs.values()) if (run.ownedSessions.has(sessionId)) return run
    return null
  }
  _activeWorkerCount(run) {
    let n = 0
    for (const s of run.subtasks.values()) if (s.state === 'active') n += 1
    return n
  }
  _liveSessionCount() {
    return typeof this._sm.listSessions === 'function' ? this._sm.listSessions().length : this._sm._sessions?.size ?? 0
  }
  _sessionHeadroom() {
    // NOTE: this is the daemon's TOTAL live session count, not the run's own —
    // unrelated sessions can starve a run, which is why #6733 exists. Reserving
    // orchestration capacity up front (counting only owned sessions) is the other
    // half of that issue and is deliberately not done here.
    const size = this._liveSessionCount()
    // Room to spawn ONE more session while still leaving reserveSessions slots
    // free — strict, so the reserve is preserved AFTER the new session exists.
    if (this._maxSessions == null) return true
    return size + 1 <= this._maxSessions - this._cfg.reserveSessions
  }

  // --- read API (consumed by the S-2 handlers) — wire-projected via to-wire ---

  // RunSummary[] for the runs list. Active runs use their live engine extras (so
  // pendingUserGates is accurate); a terminal run whose engine state is gone
  // uses its cached final snapshot, else projects from the record alone.
  listRuns() {
    // The ledger index gives ordering (newest first) + the run ids; project each
    // from its full record so the summary is complete.
    return this._ledger.listRuns().map((row) => {
      const record = this._ledger.getRun(row.runId)
      if (!record) return null
      const run = this._runs.get(row.runId)
      if (run) return recordToRunSummary(record, this._snapshotExtras(run))
      const cached = this._completedSnapshots.get(row.runId)
      // cached.summary (a lean RunSummary) — NOT cached.run (a fat RunDetail):
      // the runs list must stay lightweight (RunSummarySchema is .passthrough(),
      // so a RunDetail would silently balloon every terminal row with its
      // nodes/timeline/rollup).
      return cached ? cached.summary : recordToRunSummary(record, { report: this._reportExtra(row.runId) })
    }).filter(Boolean)
  }

  usesWorktree(path, sessionId) {
    for (const run of this._runs.values()) {
      if (run.ownedSessions.has(sessionId) || worktreeContains(path, run.cwd) ||
          worktreeContains(path, run.integration?.worktreePath) ||
          [...run.subtasks.values()].some(st => worktreeContains(path, st.worktreePath))) return true
    }
    return false
  }

  // { seq, run: RunDetail } for one run.
  getRunSnapshot(runId) {
    const run = this._runs.get(runId)
    if (run) {
      const record = this._ledger.getRun(runId)
      if (!record) return null
      return { seq: run.wireSeq, run: recordToRunDetail(record, this._snapshotExtras(run)) }
    }
    const cached = this._completedSnapshots.get(runId)
    if (cached) return cached
    const record = this._ledger.getRun(runId)
    if (!record) return null
    return { seq: 0, run: recordToRunDetail(record, { report: this._reportExtra(runId) }) }
  }

  // Assemble the projection `extras` bag from a run's live engine state.
  _snapshotExtras(run) {
    const nodeExtras = {}
    for (const [subtaskId, st] of run.subtasks) {
      nodeExtras[subtaskId] = {
        branch: st.branch ?? null,
        worktreePath: st.worktreePath ?? null,
        planSummary: st.poa?.plan ?? null,
        resultSummary: st.result?.summary ?? null,
        attempt: st.iterations ?? 0,
        committeeIterations: st.iterations ?? 0,
      }
    }
    return {
      epicPrompt: run.goal ?? '',
      gates: [...run.gates.values()],
      timeline: run.timeline,
      nodeExtras,
      report: this._reportExtra(run.runId),
    }
  }

  // The report artifacts for a run, in preference order: the in-memory docs
  // (built at completion / re-annotation), then the persisted report.{json,md}
  // (a restarted daemon), then the bare synthesis narrative (legacy fallback).
  // The disk read is SKIPPED for live runs: a report only exists at terminal
  // state, and _snapshotExtras runs on hot paths (every delta emit, listRuns) —
  // probing the filesystem per delta for a file that can't exist yet would be
  // pure waste.
  _reportExtra(runId) {
    const docs = this._reportDocs.get(runId)
    if (docs) return docs
    if (!this._runs.has(runId)) {
      const persisted = this._ledger.readReport?.(runId)
      if (persisted) return persisted
    }
    const md = this._reports.get(runId)
    return md ? { json: '', markdown: md } : null
  }

  // M-4: derive the metrics report from the ledger record, prepend the
  // architect's synthesis narrative, persist report.{json,md}, and keep the
  // docs in memory for snapshots. Never throws (derived state; the journal is
  // ground truth and the report can be regenerated).
  _buildAndPersistReport(runId) {
    try {
      const record = this._ledger.getRun(runId)
      if (!record) return null
      // The synthesis narrative's only durable copy is the persisted report's
      // `synthesis` field — after a restart (or _reports LRU eviction) the
      // in-memory copy is gone, and overwriting report.{json,md} without this
      // fallback would DESTROY the narrative (a re-annotated old run would lose
      // its audit findings forever).
      const narrative = this._reports.get(runId) ?? this._persistedNarrative(runId)
      const report = buildRunReport(record)
      report.synthesis = narrative
      const markdown = (narrative ? `${narrative}\n\n---\n\n` : '') + renderReportMarkdown(report)
      const json = JSON.stringify(report, null, 2)
      this._ledger.writeReport(runId, { json, markdown })
      this._reportDocs.set(runId, { json, markdown })
      while (this._reportDocs.size > this._maxReports) {
        this._reportDocs.delete(this._reportDocs.keys().next().value)
      }
      return { json, markdown }
    } catch (err) {
      this._log?.warn?.(`orchestration: report generation failed for ${runId}: ${err?.message || err}`)
      return null
    }
  }

  // Recover the synthesis narrative from the persisted report.json (a restarted
  // daemon / evicted in-memory copy). Null when absent or unparseable.
  _persistedNarrative(runId) {
    try {
      const persisted = this._ledger.readReport?.(runId)
      if (!persisted?.json) return null
      const parsed = JSON.parse(persisted.json)
      return typeof parsed?.synthesis === 'string' ? parsed.synthesis : null
    } catch {
      return null
    }
  }

  // M-4 (#6701): annotate a run for the dogfood measurement — attach the
  // monolithic-baseline session's usage and/or a verdict-quality note. Works on
  // live AND terminal runs (operates via the ledger, not engine state); on a
  // terminal run the persisted report + frozen snapshot are refreshed.
  async annotate(runId, { baselineSessionId = null, verdictQuality = undefined } = {}) {
    const record = this._ledger.getRun(runId)
    if (!record) {
      const err = new Error(`run ${runId} not found`)
      err.code = 'RUN_NOT_FOUND'
      throw err
    }
    if (verdictQuality !== undefined) this._ledger.note(runId, { verdictQuality })
    if (baselineSessionId) {
      const entry = this._sm.getSession?.(baselineSessionId)
      if (!entry) {
        const err = new Error(`baseline session ${baselineSessionId} not found`)
        err.code = 'BASELINE_SESSION_NOT_FOUND'
        throw err
      }
      const u = entry.cumulativeUsage || null
      const costUsd = Number.isFinite(u?.costUsd) ? u.costUsd : 0
      // A subscription-billed baseline (claude-tui) keeps
      // costUsd at 0 forever while doing real work — recording it as a $0
      // baseline would render "delegation cost MORE than the monolithic run",
      // the exact inversion the honesty rules exist to prevent. Same for a
      // session with NO usage accumulator at all: no signal ≠ $0. Flag both
      // unmetered so the report suppresses the money delta and surfaces the gap.
      const hadActivity = (u?.turnsBilled ?? 0) > 0 || (u?.inputTokens ?? 0) > 0 || (u?.outputTokens ?? 0) > 0
      this._ledger.setBaseline(runId, {
        sessionId: baselineSessionId,
        // a plain session's spend signal is its provider-reported cumulative cost
        effectiveUsd: costUsd,
        unmetered: !u || (costUsd === 0 && hadActivity),
        inputTokens: u?.inputTokens, outputTokens: u?.outputTokens,
        cacheReadTokens: u?.cacheReadTokens, cacheCreationTokens: u?.cacheCreationTokens,
      })
    }
    // refresh derived artifacts for a terminal run (a live run rebuilds at completion)
    if (!this._runs.has(runId)) {
      const docs = this._buildAndPersistReport(runId)
      const cached = this._completedSnapshots.get(runId)
      if (cached) {
        const fresh = this._ledger.getRun(runId)
        // suppress the money figure for an unmetered baseline (matches the report)
        if (Number.isFinite(fresh?.baseline?.effectiveUsd) && fresh?.baseline?.unmetered !== true) cached.run.baselineEffectiveUsd = fresh.baseline.effectiveUsd
        if (fresh?.notes?.verdictQuality != null) cached.run.verdictQuality = String(fresh.notes.verdictQuality)
        if (docs) cached.run.report = docs
      }
    }
    return { runId, annotated: true }
  }

  // On terminal, freeze BOTH the detail (for getRunSnapshot) and the summary
  // (for the lightweight runs list) so the snapshot survives the run's engine
  // state being deleted from _runs. Never throws: a projection failure must not
  // skip the caller's _runs.delete (a leaked run wedges createRun's one-run-at-
  // a-time guard for the process lifetime).
  _cacheCompletedSnapshot(run) {
    try {
      const record = this._ledger.getRun(run.runId)
      if (!record) return
      const extras = this._snapshotExtras(run)
      this._completedSnapshots.set(run.runId, {
        seq: run.wireSeq,
        run: recordToRunDetail(record, extras),
        summary: recordToRunSummary(record, extras),
      })
      while (this._completedSnapshots.size > this._maxCompletedSnapshots) {
        this._completedSnapshots.delete(this._completedSnapshots.keys().next().value)
      }
    } catch (err) {
      this._log?.warn?.(`orchestration: caching terminal snapshot failed for ${run.runId}: ${err?.message || err}`)
    }
  }

  _rememberReport(runId, markdown) {
    this._reports.set(runId, markdown)
    while (this._reports.size > this._maxReports) {
      const oldest = this._reports.keys().next().value
      this._reports.delete(oldest)
    }
  }
}
