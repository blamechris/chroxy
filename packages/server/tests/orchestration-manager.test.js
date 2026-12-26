// Tests for the OrchestrationManager committee engine (read/audit path, E-2).
// Drives full audit runs against a fake SessionManager whose sessions detect the
// expected decision kind from each prompt and emit scripted `chroxy-decision`
// blocks — exercising the same TurnDriver → RunLedger → decision-contract wire
// path production uses, with no real provider.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'

import { RunSummarySchema } from '@chroxy/protocol'
import { OrchestrationManager } from '../src/orchestration/orchestration-manager.js'
import { OrchestrationPermissionGate } from '../src/orchestration/permission-gate.js'
import { RunLedger } from '../src/orchestration/run-ledger.js'
import { TurnDriver } from '../src/orchestration/turn-driver.js'
import { installTurnDrivenRegistry } from './helpers/turn-driven-registry.js'

// --- fakes -----------------------------------------------------------------

const KIND_RE = /kind "([a-z_]+)"/

/**
 * Decider sentinel: model an operator pressing Stop on this turn. The provider
 * emits `stopped` INSTEAD of a result/error (#4881), which TurnDriver treats as
 * terminal and rejects as TURN_STOPPED (#7009). Distinct from the `null`
 * sentinel below, which hangs the turn with no terminal event at all.
 */
const STOP_TURN = Symbol('stop-turn')

/**
 * Decider sentinel: the provider errors out mid-turn → TurnError TURN_ERROR.
 * The counterfactual to {@link STOP_TURN}: same error class, different code.
 */
const ERROR_TURN = Symbol('error-turn')

/** Decider sentinel (#9147): an interrupted `result` WITH spend, then `stopped`. */
const STOP_WITH_SPEND = Symbol('stop-with-spend')

function fenced(obj) {
  return 'Here is my decision.\n\n```chroxy-decision\n' + JSON.stringify(obj) + '\n```'
}

class FakeSession extends EventEmitter {
  constructor(sessionId, sm, opts, decide, model) {
    super()
    this.sessionId = sessionId
    this._sm = sm
    this.opts = opts
    this._decide = decide
    this._model = model
    this.role = opts.metadata?.orchestrationRole ?? null
    this.permissionRules = null
    this.destroyed = false
    this.interrupted = 0
    this.lastKind = null
    this.kindCalls = Object.create(null)
    this.permissionResponses = []
  }
  setPermissionRules(rules) { this.permissionRules = rules }
  interrupt() { this.interrupted += 1 }
  respondToPermission(requestId, decision) { this.permissionResponses.push({ requestId, decision }) }
  sendMessage(prompt) {
    const m = String(prompt).match(KIND_RE)
    const kind = m ? m[1] : this.lastKind
    this.lastKind = kind
    this.kindCalls[kind] = (this.kindCalls[kind] || 0) + 1
    queueMicrotask(() => {
      if (this.destroyed) return
      const out = this._decide({ role: this.role, kind, prompt: String(prompt), n: this.kindCalls[kind], model: this._model })
      if (out == null) return // sentinel: hang this turn (no result emitted)
      if (out === STOP_TURN) {
        this._sm.emit('session_event', { sessionId: this.sessionId, event: 'stopped', data: {} })
        return
      }
      if (out === STOP_WITH_SPEND) {
        // A Stop answered by the provider's interrupted `result` (carries real spend).
        this._sm.emit('session_event', { sessionId: this.sessionId, event: 'result', data: { interrupted: true, cost: 0.4, usage: { input_tokens: 50, output_tokens: 5 } } })
        this._sm.emit('session_event', { sessionId: this.sessionId, event: 'stopped', data: {} })
        return
      }
      if (out === ERROR_TURN) {
        this._sm.emit('session_event', { sessionId: this.sessionId, event: 'error', data: { message: 'worker exploded' } })
        return
      }
      const text = typeof out === 'string' ? out : fenced(out)
      this._sm.emit('session_event', { sessionId: this.sessionId, event: 'stream_delta', data: { messageId: 'm1', delta: text } })
      this._sm.emit('session_event', {
        sessionId: this.sessionId,
        event: 'result',
        data: {
          model: this._model,
          cost: 0.01,
          duration: 500,
          apiDurationMs: 400,
          numTurns: 1,
          usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 10 },
          modelUsage: { [this._model]: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 10 } },
        },
      })
    })
    return Promise.resolve()
  }
}

class FakeSM extends EventEmitter {
  constructor(decide, { architectModel = 'fable-hi', workerModel = 'haiku' } = {}) {
    super()
    installTurnDrivenRegistry(this)
    this.setMaxListeners(0)
    this._decide = decide
    this._models = { architect: architectModel, worker: workerModel }
    this._sessions = new Map()
    this._n = 0
    this.created = []
    this.destroyedIds = []
  }
  createSession(opts) {
    const sessionId = `sess_${++this._n}`
    const isArch = opts.metadata?.orchestrationRole === 'architect'
    const model = isArch ? this._models.architect : this._models.worker
    const session = new FakeSession(sessionId, this, opts, this._decide, model)
    this._sessions.set(sessionId, session)
    this.created.push({ sessionId, opts, session })
    return sessionId
  }
  getSession(id) { const s = this._sessions.get(id); return s ? { session: s } : null }
  destroySession(id) {
    const s = this._sessions.get(id)
    if (!s) return
    s.destroyed = true
    this._sessions.delete(id)
    this.destroyedIds.push(id)
    this.emit('session_destroyed', { sessionId: id })
  }
  listSessions() { return [...this._sessions.keys()] }
}

// Default happy-path decider: architect plans 2 subtasks, approves every review,
// synthesizes; workers propose a PoA and report a result.
function happyDecider({ role, kind }) {
  if (role === 'architect') {
    if (kind === 'epic_plan') {
      return {
        kind: 'epic_plan',
        summary: 'Two-area audit',
        subtasks: [
          { title: 'Audit server auth', goal: 'Review auth for bugs', role: 'audit' },
          { title: 'Audit tunnel', goal: 'Review tunnel for bugs', role: 'audit' },
        ],
      }
    }
    if (kind === 'poa_review') return { kind: 'poa_review', verdict: 'approve' }
    if (kind === 'result_review') return { kind: 'result_review', verdict: 'approve' }
    if (kind === 'synthesis') return { kind: 'synthesis', reportMarkdown: '# Audit Report\n\nAll clear.' }
  }
  if (kind === 'plan_of_attack') return { kind: 'plan_of_attack', plan: 'Read the files and grep.', summary: 'PoA' }
  if (kind === 'work_result') return { kind: 'work_result', summary: 'Found 2 issues in the area.' }
  throw new Error(`unexpected turn role=${role} kind=${kind}`)
}

const ROLES = {
  architect: { provider: 'claude-sdk', model: 'fable-hi' },
  auditWorker: { provider: 'claude-sdk', model: 'haiku' },
}

function makeHarness(decide, { roles = ROLES, config = {}, permissionGate = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orch-mgr-'))
  const sm = new FakeSM(decide)
  const ledger = new RunLedger({ baseDir: dir })
  const driver = new TurnDriver({ sessionManager: sm })
  const mgr = new OrchestrationManager({
    sessionManager: sm,
    ledger,
    turnDriver: driver,
    roles,
    config,
    permissionGateFactory: permissionGate ? (o) => new OrchestrationPermissionGate(o) : null,
  })
  const cleanup = () => {
    mgr.dispose()
    driver.dispose()
    ledger.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, sm, ledger, driver, mgr, cleanup }
}

// Resolve on the first of the named manager events; reject on run_failed unless
// it is one of the awaited events.
function waitFor(mgr, events, { timeoutMs = 5000 } = {}) {
  const wanted = new Set(events)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for ${events.join('/')}`)) }, timeoutMs)
    const handlers = new Map()
    const cleanup = () => { clearTimeout(timer); for (const [ev, h] of handlers) mgr.off(ev, h) }
    const allEvents = new Set([...wanted, 'run_failed'])
    for (const ev of allEvents) {
      const h = (payload) => { cleanup(); resolve({ event: ev, payload }) }
      handlers.set(ev, h)
      mgr.on(ev, h)
    }
  })
}

// --- tests -----------------------------------------------------------------

test('full audit run: plan → committee → synthesis → completed', async () => {
  const { sm, ledger, mgr, cleanup } = makeHarness(happyDecider)
  try {
    const rec = mgr.createRun({ goal: 'Audit the repo', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    const { event, payload } = await done
    assert.equal(event, 'run_completed')
    assert.match(payload.reportMarkdown, /Audit Report/)

    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.equal(record.subtasks.length, 2)
    assert.ok(record.subtasks.every((s) => s.status === 'done'), 'all subtasks done')

    // per-role + per-model attribution survived the turn-driver
    assert.ok(record.usageTotals.byRole.architect, 'architect role recorded')
    assert.ok(record.usageTotals.byRole['architect.review'], 'architect.review role recorded')
    assert.ok(record.usageTotals.byRole['worker.audit'], 'worker.audit role recorded')
    assert.ok(record.usageTotals.byModel['fable-hi'], 'architect model recorded')
    assert.ok(record.usageTotals.byModel.haiku, 'worker model recorded')

    // audit workers got read-allow / write-deny rules and were torn down
    const workerSessions = sm.created.filter((c) => c.opts.metadata?.orchestrationRole === 'worker.audit')
    assert.equal(workerSessions.length, 2)
    for (const w of workerSessions) {
      const rules = w.session.permissionRules
      assert.ok(rules.some((r) => r.tool === 'Write' && r.decision === 'deny'), 'Write denied')
      assert.ok(rules.some((r) => r.tool === 'Read' && r.decision === 'allow'), 'Read allowed')
    }
    // every spawned session destroyed by the end
    assert.equal(sm.listSessions().length, 0, 'no leaked sessions')
  } finally {
    cleanup()
  }
})

test('plan gate: startRun opens epic_plan gate; approve runs it to completion', async () => {
  const { ledger, mgr, cleanup } = makeHarness(happyDecider)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: false })
    const gated = waitFor(mgr, ['gate_opened'])
    const res = await mgr.startRun(rec.runId)
    assert.equal(res.phase, 'plan_review')
    const { payload } = await gated
    assert.equal(payload.gate.kind, 'epic_plan')
    assert.equal(ledger.getRun(rec.runId).status, 'plan_review')

    const done = waitFor(mgr, ['run_completed'])
    await mgr.resolveGate(rec.runId, payload.gate.gateId, { decision: 'approve' })
    await done
    assert.equal(ledger.getRun(rec.runId).status, 'completed')
  } finally {
    cleanup()
  }
})

// Journaled (status, reason) pairs for one run, read off the ledger's single
// status choke point. The run record keeps only the latest status, so the reason
// a run ended for is observable only on what setStatus was handed.
function spyStatuses(ledger) {
  const writes = []
  const orig = ledger.setStatus.bind(ledger)
  ledger.setStatus = (runId, status, reason = null) => {
    writes.push({ status, reason })
    return orig(runId, status, reason)
  }
  return writes
}

test('plan gate: reject cancels the run (#7131, engine.md 3.2: plan_review --reject--> cancelled)', async () => {
  const { sm, ledger, mgr, cleanup } = makeHarness(happyDecider)
  try {
    const writes = spyStatuses(ledger)
    const events = []
    mgr.on('run_failed', (p) => events.push(['run_failed', p]))
    mgr.on('run_cancelled', (p) => events.push(['run_cancelled', p]))
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: false })
    const gated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    const { payload } = await gated
    const cancelled = waitFor(mgr, ['run_cancelled'])
    await mgr.resolveGate(rec.runId, payload.gate.gateId, { decision: 'reject', note: 'no' })
    const { event, payload: cp } = await cancelled
    assert.equal(event, 'run_cancelled')
    assert.equal(cp.reason, 'plan_rejected')
    assert.equal(ledger.getRun(rec.runId).status, 'cancelled')
    assert.deepEqual(events.map(([name]) => name), ['run_cancelled'], 'cancelled, never failed')
    // full teardown through cancelRun: cancelling -> cancelled, both carrying the reason
    const tail = writes.slice(-2)
    assert.deepEqual(tail, [
      { status: 'cancelling', reason: 'plan_rejected' },
      { status: 'cancelled', reason: 'plan_rejected' },
    ])
    assert.ok(sm.destroyedIds.length > 0, 'the architect session was torn down')
  } finally {
    cleanup()
  }
})

test('revise verdict loops the subtask, then approves', async () => {
  // architect revises the first PoA of each subtask once, approves after.
  const decide = (ctx) => {
    if (ctx.role === 'architect' && ctx.kind === 'poa_review') {
      return { kind: 'poa_review', verdict: ctx.n === 1 ? 'revise' : 'approve', feedback: 'tighten scope' }
    }
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.ok(record.subtasks.every((s) => s.status === 'done'))
    // at least one poa committee review with a revise verdict was recorded
    const reviews = record.subtasks.flatMap((s) => s.committee)
    assert.ok(reviews.some((r) => r.phase === 'plan' && r.verdict === 'revise'), 'revise review recorded')
  } finally {
    cleanup()
  }
})

test('iteration cap escalates the subtask; skip lets the run finish', async () => {
  // architect always revises → subtask A can never pass poa_review → escalates.
  const decide = (ctx) => {
    if (ctx.role === 'architect' && ctx.kind === 'poa_review') return { kind: 'poa_review', verdict: 'revise', feedback: 'again' }
    if (ctx.role === 'architect' && ctx.kind === 'epic_plan') {
      return { kind: 'epic_plan', subtasks: [{ title: 'Only area', goal: 'g', role: 'audit' }] }
    }
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide, { config: { maxCommitteeIterations: 2 } })
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const escalated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    const { payload } = await escalated
    assert.equal(payload.gate.kind, 'escalation')

    const done = waitFor(mgr, ['run_completed'])
    await mgr.resolveGate(rec.runId, payload.gate.gateId, { decision: 'skip' })
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.equal(record.subtasks[0].status, 'skipped')
  } finally {
    cleanup()
  }
})

test('escalation gate: reject (fail-run) deliberately FAILS the run, unlike a rejected plan (#7131 pin, engine.md 3.3)', async () => {
  const decide = (ctx) => {
    if (ctx.role === 'architect' && ctx.kind === 'poa_review') return { kind: 'poa_review', verdict: 'revise', feedback: 'again' }
    if (ctx.role === 'architect' && ctx.kind === 'epic_plan') {
      return { kind: 'epic_plan', subtasks: [{ title: 'Only area', goal: 'g', role: 'audit' }] }
    }
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide, { config: { maxCommitteeIterations: 2 } })
  try {
    const events = []
    mgr.on('run_failed', (p) => events.push(['run_failed', p]))
    mgr.on('run_cancelled', (p) => events.push(['run_cancelled', p]))
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const escalated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    const { payload } = await escalated
    assert.equal(payload.gate.kind, 'escalation')

    const failed = waitFor(mgr, ['run_failed'])
    await mgr.resolveGate(rec.runId, payload.gate.gateId, { decision: 'reject', note: 'abandon' })
    const { event, payload: fp } = await failed
    assert.equal(event, 'run_failed')
    assert.equal(fp.code, 'ESCALATION_REJECTED')
    assert.equal(fp.message, 'abandon')
    assert.equal(ledger.getRun(rec.runId).status, 'failed')
    assert.deepEqual(events.map(([name]) => name), ['run_failed'], 'failed, never cancelled')
  } finally {
    cleanup()
  }
})

test('worker parse failure is repaired on retry', async () => {
  // worker emits garbage on the first work_result turn, valid on the repair.
  const decide = (ctx) => {
    if (ctx.kind === 'work_result' && ctx.n === 1) return 'I could not comply. No block here.'
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    assert.equal(ledger.getRun(rec.runId).status, 'completed')
  } finally {
    cleanup()
  }
})

test('unrecoverable parse failure fails the subtask', async () => {
  // one subtask's worker never emits a valid work_result → subtask fails, run
  // still synthesizes the rest.
  const decide = (ctx) => {
    if (ctx.kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'audit' }] }
    if (ctx.kind === 'work_result') return 'never a valid block'
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide, { config: { maxParseRetries: 1 } })
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.equal(record.subtasks[0].status, 'failed')
  } finally {
    cleanup()
  }
})

test('an operator Stop mid-subtask lands on `interrupted`, not `failed` (#7038)', async () => {
  // The orchestration half of #7038. TurnDriver already gives an interrupt its
  // OWN code (TURN_STOPPED) and run-model already declares an `interrupted`
  // subtask state — but nothing ever wrote it: the _schedule() catch mapped
  // EVERY thrown turn to `failed`, so a deliberate Stop was recorded exactly
  // like a worker that blew up. `interrupted` is resumable (`interrupted ->
  // briefing` is a legal transition); `failed` is terminal-and-final, so the
  // mislabel also threw away the one thing that distinguishes them.
  const decide = (ctx) => {
    if (ctx.kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'audit' }] }
    if (ctx.kind === 'plan_of_attack') return STOP_TURN
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    // The run must still REACH synthesis. `interrupted` has to count as a
    // scheduling-terminal subtask state; if it does not, the run sits forever
    // waiting on a subtask that will never move and this wait times out — the
    // exact trap a partial enumeration would leave behind.
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.subtasks[0].status, 'interrupted', 'a Stop is an interrupt, not a failure')
    assert.notEqual(record.subtasks[0].status, 'failed')
    assert.equal(record.status, 'completed', 'the run still terminates rather than hanging on the interrupted subtask')
  } finally {
    cleanup()
  }
})

test('a genuinely CRASHED subtask still lands on `failed` (#7038 positive control)', async () => {
  // The counterfactual for the test above: only TURN_STOPPED gets the new
  // state. A worker whose turn ERRORS out rejects with the same TurnError class
  // and a different code, and must still be a failure — so the interrupt
  // mapping cannot be a blanket re-label of the catch arm. This one passes on
  // UNMODIFIED source, which is what makes the red above mean something.
  const decide = (ctx) => {
    if (ctx.kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'audit' }] }
    if (ctx.kind === 'plan_of_attack') return ERROR_TURN
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.subtasks[0].status, 'failed', 'a crash is still a failure')
    assert.notEqual(record.subtasks[0].status, 'interrupted')
  } finally {
    cleanup()
  }
})

test('budget cap pauses the run before spawning workers', async () => {
  // maxUsd below the plan-turn cost → evaluateBudget caps before the first
  // worker delegation → budget_paused.
  const { ledger, mgr, cleanup } = makeHarness(happyDecider)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true, budgetUsd: 0.005 })
    const paused = waitFor(mgr, ['run_budget_paused'])
    await mgr.startRun(rec.runId)
    await paused
    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'budget_paused')
    // no worker subtask ran to done
    assert.ok(record.subtasks.every((s) => s.status !== 'done'))
  } finally {
    cleanup()
  }
})

test('rejects an ineligible worker provider at createRun', () => {
  const { mgr, cleanup } = makeHarness(happyDecider, {
    roles: { architect: ROLES.architect, auditWorker: { provider: 'gemini', model: 'g' } },
  })
  try {
    assert.throws(() => mgr.createRun({ goal: 'x', cwd: '/repo' }), /cannot be permission-gated read-only/)
  } finally {
    cleanup()
  }
})

test('#7036: rejects an ineligible ARCHITECT provider at createRun', () => {
  // claude-cli was accepted here because only the worker was checked. It is the
  // one TurnDriver consumer that is not excluded by construction elsewhere, and
  // it emits a SYNTHETIC turn-terminal `result` on an intentional stop
  // (cli-session._emitInterruptedTurnResult, before `stopped`). TurnDriver cannot
  // tell that from a real result, so an interrupted architect turn resolves as a
  // COMPLETED one and the decision parser reads a truncated plan as authoritative
  // — and since #7033 the trailing `stopped` then lands on the next queued turn
  // and kills it. Committee reviews serialise on the architect session, so a
  // queued turn there is the normal case.
  const { mgr, cleanup } = makeHarness(happyDecider, {
    roles: { architect: { provider: 'claude-cli', model: 'sonnet' }, auditWorker: ROLES.auditWorker },
  })
  try {
    assert.throws(
      () => mgr.createRun({ goal: 'x', cwd: '/repo' }),
      /architect provider 'claude-cli'/,
      'an unvetted architect provider must be rejected by construction, not merely unlikely',
    )
  } finally {
    cleanup()
  }
})

test('#7036: still accepts every vetted architect provider', () => {
  for (const provider of ['claude-sdk', 'claude-byok', 'codex']) {
    const { mgr, cleanup } = makeHarness(happyDecider, {
      roles: { architect: { provider, model: 'm' }, auditWorker: ROLES.auditWorker },
    })
    try {
      assert.doesNotThrow(() => mgr.createRun({ goal: 'x', cwd: '/repo' }), `${provider} must stay eligible`)
    } finally {
      cleanup()
    }
  }
})

test('rejects a cwd that fails validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-cwd-'))
  const sm = new FakeSM(happyDecider)
  const ledger = new RunLedger({ baseDir: dir })
  const driver = new TurnDriver({ sessionManager: sm })
  const mgr = new OrchestrationManager({
    sessionManager: sm, ledger, turnDriver: driver, roles: ROLES,
    validateCwd: (cwd) => (cwd === '/ok' ? null : 'outside allowed roots'),
  })
  try {
    assert.throws(() => mgr.createRun({ goal: 'x', cwd: '/nope' }), /invalid cwd/)
    assert.doesNotThrow(() => mgr.createRun({ goal: 'x', cwd: '/ok' }))
  } finally {
    mgr.dispose(); driver.dispose(); rmSync(dir, { recursive: true, force: true })
  }
})

test('architect session is spawned read-only', async () => {
  const { sm, mgr, cleanup } = makeHarness(happyDecider)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const arch = sm.created.find((c) => c.opts.metadata?.orchestrationRole === 'architect')
    assert.ok(arch, 'architect session created')
    const rules = arch.session.permissionRules
    assert.ok(Array.isArray(rules), 'architect got permission rules')
    assert.ok(rules.some((r) => r.tool === 'Read' && r.decision === 'allow'), 'architect Read allowed')
    assert.ok(rules.some((r) => r.tool === 'Write' && r.decision === 'deny'), 'architect Write denied')
  } finally {
    cleanup()
  }
})

test('gate denies an architect Bash request (never ignores it)', async () => {
  // C2: with a permission gate, an owned architect session that emits Bash is
  // answered (deny), not left to wedge.
  const { sm, mgr, cleanup } = makeHarness(happyDecider, { permissionGate: true })
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: false })
    const gated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    await gated // plan done; architect session still owned (destroyed at synthesis)
    const arch = sm.created.find((c) => c.opts.metadata?.orchestrationRole === 'architect').session
    sm.emit('session_event', { sessionId: arch.sessionId, event: 'permission_request', data: { explicitConsent: false, nonDelegable: false, requestId: 'rq', tool: 'Bash', input: { command: 'ls' } } })
    assert.deepEqual(arch.permissionResponses, [{ requestId: 'rq', decision: 'deny' }])
  } finally {
    cleanup()
  }
})

test('redelegate spawns a fresh worker session', async () => {
  const decide = (ctx) => {
    if (ctx.kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'audit' }] }
    if (ctx.role === 'architect' && ctx.kind === 'poa_review') {
      return { kind: 'poa_review', verdict: ctx.n === 1 ? 'redelegate' : 'approve' }
    }
    return happyDecider(ctx)
  }
  const { sm, ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    assert.equal(ledger.getRun(rec.runId).status, 'completed')
    // one subtask, redelegated once → TWO worker sessions were created for it
    const workers = sm.created.filter((c) => c.opts.metadata?.orchestrationRole === 'worker.audit')
    assert.equal(workers.length, 2, 'redelegate created a fresh worker')
  } finally {
    cleanup()
  }
})

test('architect review usage lands in architect.review, not the subtask cell', async () => {
  const { ledger, mgr, cleanup } = makeHarness(happyDecider)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    // architect: plan + synthesis = 2 turns; architect.review: 2 subtasks × 2 reviews = 4
    assert.equal(record.usageTotals.byRole.architect.turns, 2)
    assert.equal(record.usageTotals.byRole['architect.review'].turns, 4)
    // each subtask cell holds only its worker's 2 turns (poa + execute), and the
    // architect's review turns did NOT flip modelDrift on it
    for (const st of record.subtasks) {
      assert.equal(st.usage.turns, 2, 'subtask cell = worker turns only')
      assert.notEqual(st.modelDrift, true, 'no spurious modelDrift from the review turn')
    }
  } finally {
    cleanup()
  }
})

test('startRun is rejected if the run already started', async () => {
  const { mgr, cleanup } = makeHarness(happyDecider)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: false })
    const gated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    await gated
    await assert.rejects(() => mgr.startRun(rec.runId), /already started/)
  } finally {
    cleanup()
  }
})

test('cancel during a turn keeps status cancelled (no failed overwrite)', async () => {
  // architect plan turn hangs; cancel mid-turn destroys it → the turn rejects
  // SESSION_GONE → _plan throws → _failRun must NOT overwrite cancelled.
  const decide = (ctx) => (ctx.kind === 'epic_plan' ? null : happyDecider(ctx))
  const { ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    let failed = false
    mgr.on('run_failed', () => { failed = true })
    const startP = mgr.startRun(rec.runId)
    await new Promise((r) => setTimeout(r, 10)) // let the plan turn start + hang
    mgr.cancelRun(rec.runId)
    await startP
    assert.equal(ledger.getRun(rec.runId).status, 'cancelled')
    assert.equal(failed, false, 'no run_failed emitted after cancel')
  } finally {
    cleanup()
  }
})

test('coerces an implement subtask to audit even without a preset (E-2 read path)', async () => {
  const decide = (ctx) => {
    if (ctx.kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'implement' }] }
    return happyDecider(ctx)
  }
  const { sm, ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true }) // NO preset
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.subtasks[0].role, 'worker.audit', 'ledger role coerced to audit')
    // and the actual session was spawned read-only, matching the label
    const worker = sm.created.find((c) => c.opts.metadata?.orchestrationRole === 'worker.audit')
    assert.ok(worker, 'worker spawned as worker.audit (not worker.implement)')
  } finally {
    cleanup()
  }
})

test('repo-audit preset supplies the goal and forces audit role', async () => {
  // architect proposes an implement subtask; preset coerces it to audit.
  const decide = (ctx) => {
    if (ctx.kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'implement' }] }
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const rec = mgr.createRun({ cwd: '/repo', preset: 'repo-audit', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.equal(record.subtasks[0].role, 'worker.audit', 'implement coerced to audit')
    // the run was created with no explicit goal — the preset supplied it
    assert.equal(record.preset, 'repo-audit')
  } finally {
    cleanup()
  }
})

// --- #6733: session-headroom starvation --------------------------------------

// maxSessions 3 with a reserve of 1 means the scheduler only spawns a worker
// while `liveSessions + 1 <= 2` — i.e. room for the architect plus exactly ONE
// worker. Adding a single unrelated (non-run) session therefore starves the run
// completely, which is the production shape of #6733: a busy daemon's own
// interactive sessions occupy the pool the orchestrator counts against.
const STARVED = { maxSessions: 3, reserveSessions: 1 }

const workerSessions = (sm) => sm.created.filter((c) => String(c.opts.metadata?.orchestrationRole ?? '').startsWith('worker'))

test('#6733: session-pool starvation surfaces resource_paused instead of a silent executing hang', async () => {
  const { sm, ledger, mgr, cleanup } = makeHarness(happyDecider, { config: STARVED })
  const stalls = []
  const deltas = []
  mgr.on('run_resource_paused', (p) => stalls.push(p))
  mgr.on('run_delta', (d) => deltas.push(d))
  try {
    // An unrelated interactive session already holds a slot before the run starts.
    sm.createSession({ metadata: {} })
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const stalled = waitFor(mgr, ['run_resource_paused'])
    await mgr.startRun(rec.runId)
    // Wait on the ACTUAL stall event, never a fixed sleep — a loaded CI runner
    // can outlast any hard-coded settle time. The swallowed rejection is
    // deliberate: on a regressed source this must still fall through to the
    // positive controls and the status assertion below, which name WHY it
    // failed, instead of dying on a bare `timeout waiting for ...`.
    await stalled.catch(() => {})

    // POSITIVE CONTROL (passes on UNMODIFIED source): the fixture really starves
    // the scheduler — the architect planned, but no worker was ever spawned and
    // no subtask left `pending`. Without this the stall assertions below could
    // pass for the wrong reason.
    const record = ledger.getRun(rec.runId)
    assert.equal(workerSessions(sm).length, 0, 'starvation fixture must block every worker spawn')
    assert.ok(record.subtasks.length > 0, 'the architect must have produced subtasks to starve')
    assert.ok(record.subtasks.every((s) => s.status === 'pending'), 'every subtask must still be pending')

    // THE DEFECT: pre-fix the run sits in `executing` forever with no gate and no
    // event. It must report the stall instead.
    assert.equal(record.status, 'resource_paused', 'a run that cannot spawn any worker must not look healthy')
    assert.equal(stalls.length, 1, 'exactly one run_resource_paused event')
    assert.equal(stalls[0].runId, rec.runId)

    // The stall must SURVIVE the wire, not just the ledger: RunSummarySchema.status
    // is a strict z.enum, so a status missing from RUN_STATUS_VALUES makes the
    // dashboard's safeParse drop the whole run header — the run would look frozen
    // at its last valid status, which is the very failure this issue is about.
    const stallDelta = deltas.at(-1)
    assert.equal(stallDelta.run.status, 'resource_paused', 'the stall reached the wire projection')
    const parsed = RunSummarySchema.safeParse(stallDelta.run)
    assert.equal(parsed.success, true, `stalled RunSummary must validate: ${JSON.stringify(parsed.error?.issues ?? [])}`)
  } finally {
    cleanup()
  }
})

test('no maxSessions configured: unrelated live sessions never starve a run (always a slot)', async () => {
  const { sm, ledger, mgr, cleanup } = makeHarness(happyDecider, { config: { reserveSessions: 1 } })
  const stalls = []
  mgr.on('run_resource_paused', (p) => stalls.push(p))
  try {
    for (let i = 0; i < 20; i++) sm.createSession({ metadata: {} })
    assert.equal(mgr._sessionHeadroom(), true)
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    assert.equal(stalls.length, 0, 'no stall without a cap')
    assert.ok(workerSessions(sm).length > 0, 'workers were spawned')
    assert.equal(ledger.getRun(rec.runId).status, 'completed')
  } finally {
    cleanup()
  }
})

test('maxSessions 0 / Infinity / NaN in config mean no cap, and the stall payload never carries Infinity', () => {
  for (const maxSessions of [0, Infinity, NaN, null]) {
    const { mgr, cleanup } = makeHarness(happyDecider, { config: { maxSessions } })
    try {
      assert.equal(mgr._maxSessions, null, String(maxSessions))
      assert.equal(mgr._sessionHeadroom(), true)
    } finally {
      cleanup()
    }
  }
  const { mgr, cleanup } = makeHarness(happyDecider, { config: { maxSessions: 3, reserveSessions: 1 } })
  try {
    assert.equal(mgr._maxSessions, 3)
    assert.equal(JSON.stringify({ maxSessions: mgr._maxSessions }), '{"maxSessions":3}')
  } finally {
    cleanup()
  }
})

test('#6733: freeing a session slot clears resource_paused and the run runs to completion', async () => {
  const { sm, ledger, mgr, cleanup } = makeHarness(happyDecider, { config: STARVED })
  const resumes = []
  mgr.on('run_resource_resumed', (p) => resumes.push(p))
  try {
    const interactive = sm.createSession({ metadata: {} })
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const stalled = waitFor(mgr, ['run_resource_paused'])
    await mgr.startRun(rec.runId)
    await stalled
    assert.equal(ledger.getRun(rec.runId).status, 'resource_paused')

    // The user closes their unrelated session → capacity is back. A stall that
    // latches is worse than none, so this must self-clear with no user action.
    const done = waitFor(mgr, ['run_completed'], { timeoutMs: 8000 })
    sm.destroySession(interactive)
    await done

    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.ok(record.subtasks.every((s) => s.status === 'done'), 'every subtask completed after the stall cleared')
    assert.equal(resumes.length, 1, 'exactly one run_resource_resumed event')
    assert.equal(resumes[0].runId, rec.runId)
  } finally {
    cleanup()
  }
})

test('#6733: a destroy that does NOT restore headroom re-drives without re-pausing', async () => {
  // Two unrelated sessions. Freeing ONE still leaves the run starved, so the
  // session_destroyed re-drive lands on an already-stalled run. That re-entry is
  // the crash path the engine's own no-op guard covers: `resource_paused ->
  // resource_paused` is illegal by design, and _onSessionCapacityFreed schedules
  // from inside a queueMicrotask, so a TransitionError there is an UNCAUGHT
  // exception that takes the daemon down — not a caught, logged failure.
  const { sm, ledger, mgr, cleanup } = makeHarness(happyDecider, { config: STARVED })
  const stalls = []
  const resumes = []
  mgr.on('run_resource_paused', (p) => stalls.push(p))
  mgr.on('run_resource_resumed', (p) => resumes.push(p))
  const uncaught = []
  const onUncaught = (err) => uncaught.push(err)
  process.on('uncaughtException', onUncaught)
  try {
    const first = sm.createSession({ metadata: {} })
    const second = sm.createSession({ metadata: {} })
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const stalled = waitFor(mgr, ['run_resource_paused'])
    await mgr.startRun(rec.runId)
    await stalled

    // POSITIVE CONTROL (passes on UNMODIFIED source): freeing the FIRST slot
    // really does leave the run starved — architect + `second` still fill the
    // pool — so the re-drive below genuinely re-enters a stalled run rather
    // than finding headroom and taking the ordinary clear path.
    const settled = waitFor(mgr, ['run_resource_resumed'], { timeoutMs: 250 }).catch(() => null)
    sm.destroySession(first)
    await settled
    assert.equal(ledger.getRun(rec.runId).status, 'resource_paused', 'still starved after the first slot frees')
    assert.equal(resumes.length, 0, 'a re-drive with no headroom must not claim the stall cleared')
    assert.equal(stalls.length, 1, 'and must not re-emit the stall it is already in')
    assert.deepEqual(uncaught, [], 'the microtask re-drive must not throw an illegal self-transition')

    // ...and the run is still live, not wedged: the NEXT free completes it.
    const done = waitFor(mgr, ['run_completed'], { timeoutMs: 8000 })
    sm.destroySession(second)
    await done
    assert.equal(ledger.getRun(rec.runId).status, 'completed')
    assert.equal(resumes.length, 1, 'exactly one clear, on the free that actually restored headroom')
  } finally {
    process.off('uncaughtException', onUncaught)
    cleanup()
  }
})

test('#6733: ordinary saturation with a worker still in flight does NOT report a stall', async () => {
  // No unrelated session: the architect + one worker exactly fill the pool, so
  // the second subtask hits `!headroom` on every pass while the first worker
  // runs. That is progress, not a stall — pausing here would fire on most runs
  // and train the operator to ignore the state.
  const { sm, ledger, mgr, cleanup } = makeHarness(happyDecider, { config: STARVED })
  const stalls = []
  mgr.on('run_resource_paused', (p) => stalls.push(p))
  let peakLive = 0
  const origCreate = sm.createSession.bind(sm)
  sm.createSession = (opts) => {
    const id = origCreate(opts)
    peakLive = Math.max(peakLive, sm.listSessions().length)
    return id
  }
  try {
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done

    // POSITIVE CONTROL: the headroom gate really engaged — with maxParallelWorkers
    // defaulting to 2, an ungated scheduler would have had 3 sessions live at once.
    assert.equal(peakLive, 2, 'the headroom gate must have serialized the two workers')
    assert.equal(ledger.getRun(rec.runId).status, 'completed')
    assert.equal(stalls.length, 0, 'a saturated but progressing run must not report a stall')
  } finally {
    cleanup()
  }
})

// #7142 — `createAndStartRun` launches `startRun` in the background. A manager
// disposed while that start is still inside the architect's planning turn used
// to leave a floating promise: the owner's `driver.dispose()` rejects the turn
// (SESSION_GONE), `startRun` catches it and calls `_failRun`, which journals
// `failed` onto a ledger the owner has already torn down.
test('#7142 dispose() mid-planning: the in-flight start journals and logs nothing afterwards', async () => {
  // `null` hangs the architect's planning turn: no result is ever emitted.
  const { mgr, ledger, driver, sm, cleanup } = makeHarness(() => null)
  try {
    const logged = []
    mgr._log = { info: (m) => logged.push(m), warn: (m) => logged.push(m), error: (m) => logged.push(m) }

    const rec = mgr.createAndStartRun({ goal: 'Plan something', cwd: '/repo', autoApprovePlan: true })
    // POSITIVE CONTROL: the start really is mid-planning — the architect session
    // exists and its turn is in flight, so the abort below has something to hit.
    assert.equal(sm.created.length, 1, 'the architect was spawned')
    assert.equal(ledger.getRun(rec.runId).status, 'planning', 'the run is mid-planning')
    assert.equal(mgr._starts.size, 1, 'the backgrounded start is tracked')

    // Count only what happens AFTER dispose.
    const calls = []
    const origFail = mgr._failRun.bind(mgr)
    mgr._failRun = (...args) => { calls.push('_failRun'); return origFail(...args) }
    const origSetStatus = ledger.setStatus.bind(ledger)
    ledger.setStatus = (...args) => { calls.push('ledger.setStatus'); return origSetStatus(...args) }
    logged.length = 0

    // The owner's teardown order (see build-manager): dispose the manager, abort
    // the turn via the driver, then wait for the start to unwind.
    const drained = mgr.dispose()
    driver.dispose()
    await drained
    // and a few more turns of the event loop, for any straggler continuation
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    assert.deepEqual(calls, [], 'no _failRun / ledger write against the disposed manager')
    assert.deepEqual(logged, [], 'no log call against the disposed manager')
    assert.equal(mgr._starts.size, 0, 'the settled start removed itself from the tracker')
  } finally {
    cleanup()
  }
})

test('#7142 dispose() waits for the backgrounded start to settle', async () => {
  const { mgr, driver, cleanup } = makeHarness(() => null)
  try {
    mgr.createAndStartRun({ goal: 'Plan something', cwd: '/repo', autoApprovePlan: true })
    let settled = false
    const drained = mgr.dispose().then(() => { settled = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(settled, false, 'the start is still planning, so dispose() has not resolved')
    driver.dispose() // aborts the hung turn
    await drained
    assert.equal(settled, true)
  } finally {
    cleanup()
  }
})

// #7142 — the other half of the race: the plan RESOLVES after dispose(). Nothing
// rejects here (the driver is deliberately left alone), so the failure path is
// not involved; `startRun`'s continuation would materialise subtasks and, with
// autoApprovePlan, spawn workers against the disposed manager's ledger.
test('#7142 a plan that resolves after dispose() journals no subtasks and spawns no workers', async () => {
  const { mgr, ledger, sm, cleanup } = makeHarness(() => null)
  try {
    const logged = []
    mgr._log = { info: (m) => logged.push(m), warn: (m) => logged.push(m), error: (m) => logged.push(m) }
    const rec = mgr.createAndStartRun({ goal: 'Plan something', cwd: '/repo', autoApprovePlan: true })
    assert.equal(sm.created.length, 1, 'the architect was spawned')
    assert.equal(mgr._starts.size, 1, 'the backgrounded start is tracked')

    const calls = []
    for (const name of ['createSubtask', 'setStatus', 'updateSubtask', 'recordTurnUsage']) {
      const orig = ledger[name].bind(ledger)
      ledger[name] = (...args) => { calls.push(name); return orig(...args) }
    }
    logged.length = 0

    const drained = mgr.dispose()
    // Now let the architect's turn complete with a valid plan.
    const architect = sm.created[0]
    const plan = { kind: 'epic_plan', summary: 'p', subtasks: [{ title: 'A', goal: 'g', role: 'audit' }] }
    sm.emit('session_event', { sessionId: architect.sessionId, event: 'stream_delta', data: { messageId: 'm1', delta: fenced(plan) } })
    sm.emit('session_event', {
      sessionId: architect.sessionId,
      event: 'result',
      data: { model: 'fable-hi', cost: 0.01, duration: 5, usage: { input_tokens: 1, output_tokens: 1 } },
    })
    await drained // settles because the plan resolved
    await new Promise((resolve) => setImmediate(resolve))

    // recordTurnUsage runs inside _driveDecision BEFORE the continuation guard,
    // so it is expected; what must not happen is anything the continuation does.
    assert.deepEqual(calls.filter((c) => c !== 'recordTurnUsage'), [], 'no subtask / status journaling after dispose')
    assert.equal(sm.created.length, 1, 'no worker was spawned after dispose')
    assert.deepEqual(logged, [], 'no log call after dispose')
    assert.equal(ledger.getRun(rec.runId).status, 'planning', 'the run was left untouched at planning')
  } finally {
    cleanup()
  }
})

test('a failing ledger write does not mask a Stop: the subtask is still `interrupted` (#9147)', async () => {
  const decide = (ctx) => {
    if (ctx.kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'audit' }] }
    if (ctx.kind === 'plan_of_attack') return STOP_WITH_SPEND
    return happyDecider(ctx)
  }
  const { ledger, mgr, cleanup } = makeHarness(decide)
  try {
    const record = ledger.recordTurnUsage.bind(ledger)
    let attempts = 0
    ledger.recordTurnUsage = (runId, args) => {
      if (args.terminalEvent === 'result' && args.data?.cost === 0.4) { attempts += 1; throw new Error('ledger disk full') }
      return record(runId, args)
    }
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    assert.equal(attempts, 1, 'the throwing write was reached')
    const run = ledger.getRun(rec.runId)
    assert.equal(run.subtasks[0].status, 'interrupted', 'the TurnError, not the ledger error, decides the subtask')
    assert.equal(run.status, 'completed')
  } finally {
    cleanup()
  }
})

test('a failing ledger write on the SUCCESS path does not fail the run (#9147)', async () => {
  const { ledger, mgr, cleanup } = makeHarness(happyDecider)
  try {
    ledger.recordTurnUsage = () => { throw new Error('ledger disk full') }
    const rec = mgr.createRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    assert.equal(ledger.getRun(rec.runId).status, 'completed')
  } finally {
    cleanup()
  }
})
