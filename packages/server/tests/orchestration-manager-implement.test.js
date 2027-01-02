// Tests for the OrchestrationManager IMPLEMENT (write) path (E-3 part 2).
// Drives full implement runs against a fake SessionManager (worktree-aware) and
// a fake gitOps that records calls and returns canned results — the manager's
// ORCHESTRATION logic is under test here; real git behavior is covered by
// orchestration-git-ops.test.js.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'

import { RunSummarySchema, RunDetailSchema, ServerOrchestrationRunDeltaSchema } from '@chroxy/protocol'
import { OrchestrationManager } from '../src/orchestration/orchestration-manager.js'
import { createGitOps } from '../src/orchestration/git-ops.js'
import { RunLedger } from '../src/orchestration/run-ledger.js'
import { applyEvent, makeRunRecord } from '../src/orchestration/run-record.js'
import { TurnDriver } from '../src/orchestration/turn-driver.js'
import { installTurnDrivenRegistry } from './helpers/turn-driven-registry.js'

const KIND_RE = /kind "([a-z_]+)"/
const fenced = (obj) => 'ok\n\n```chroxy-decision\n' + JSON.stringify(obj) + '\n```'

class FakeSession extends EventEmitter {
  constructor(sessionId, sm, opts, decide, model) {
    super()
    this.sessionId = sessionId
    this._sm = sm
    this.opts = opts
    this._decide = decide
    this._model = model
    this.role = opts.metadata?.orchestrationRole ?? null
    this.worktreePath = opts.worktree ? join(sm._wtRoot, sessionId) : null
    this.permissionRules = null
    this.destroyed = false
    this.lastKind = null
    this.kindCalls = Object.create(null)
    this.sends = []
    this.permissionResponses = []
  }
  setPermissionRules(rules) { this.permissionRules = rules }
  interrupt() {}
  respondToPermission(requestId, decision) { this.permissionResponses.push({ requestId, decision }) }
  sendMessage(prompt) {
    this.sends.push(String(prompt))
    const m = String(prompt).match(KIND_RE)
    const kind = m ? m[1] : this.lastKind
    this.lastKind = kind
    this.kindCalls[kind] = (this.kindCalls[kind] || 0) + 1
    queueMicrotask(() => {
      if (this.destroyed) return
      const out = this._decide({ role: this.role, kind, n: this.kindCalls[kind] })
      if (out == null) return
      const text = typeof out === 'string' ? out : fenced(out)
      this._sm.emit('session_event', { sessionId: this.sessionId, event: 'stream_delta', data: { messageId: 'm1', delta: text } })
      this._sm.emit('session_event', {
        sessionId: this.sessionId, event: 'result',
        data: { model: this._model, cost: 0.01, duration: 100, usage: { input_tokens: 10, output_tokens: 5 } },
      })
    })
    return Promise.resolve()
  }
}

class FakeSM extends EventEmitter {
  constructor(decide, { architectModel = 'fable', workerModel = 'codex-m', wtRoot } = {}) {
    super()
    installTurnDrivenRegistry(this)
    this.setMaxListeners(0)
    this._decide = decide
    this._models = { architect: architectModel, worker: workerModel }
    this._sessions = new Map()
    this._n = 0
    this._wtRoot = wtRoot ?? mkdtempSync(join(tmpdir(), 'impl-wt-'))
    this.created = []
    this.destroyedIds = []
  }
  createSession(opts, Session = FakeSession) {
    const sessionId = `sess_${++this._n}`
    const isArch = opts.metadata?.orchestrationRole === 'architect'
    const model = isArch ? this._models.architect : this._models.worker
    const session = new Session(sessionId, this, opts, this._decide, model)
    this._sessions.set(sessionId, session)
    this.created.push({ sessionId, opts, session })
    return sessionId
  }
  getSession(id) {
    const s = this._sessions.get(id)
    return s ? { session: s, cwd: s.opts.cwd, provider: s.opts.provider, worktreePath: s.worktreePath, cumulativeUsage: s.cumulativeUsage ?? null } : null
  }
  destroySession(id) { const s = this._sessions.get(id); if (s) { s.destroyed = true; this._sessions.delete(id); this.destroyedIds.push(id) } }
  listSessions() { return [...this._sessions.keys()] }
}

function makeFakeGitOps({ conflict = false, failCreateBranch = false } = {}) {
  const calls = []
  const branches = new Set() // retained worktrees keep their branches checked out
  const rec = (name, arg) => calls.push({ name, arg })
  return {
    calls,
    integrationWorktreePath: (runId) => `/wt/${runId}/integration`,
    async branchExists(_r, b) { return { exists: branches.has(b) } },
    async deleteBranch(_r, b) { rec('deleteBranch', b); return { deleted: false } },
    async createBranch(worktreePath, branchName) {
      rec('createBranch', { worktreePath, branchName })
      if (failCreateBranch || branches.has(branchName)) throw new Error('createBranch failed')
      branches.add(branchName)
      return { branch: branchName, baseSha: `base_${branchName}` }
    },
    async autoCommit(a) { rec('autoCommit', a); return { committed: true, sha: 'sha1' } },
    async isDirty() { return { dirty: false } },
    async computeCappedDiff(a) { rec('computeCappedDiff', a); return { stat: '1 file', patch: `+added line from ${a.repoDir}`, truncated: false, omittedFiles: [], includedFiles: ['f.js'] } },
    async createIntegrationWorktree({ runId, branchName, baseSha }) { rec('createIntegrationWorktree', { runId, branchName, baseSha }); return { worktreePath: `/wt/${runId}/integration`, branch: branchName } },
    async mergeNoFf({ branch, subtaskId }) { rec('mergeNoFf', { branch, subtaskId }); return conflict ? { ok: false, conflict: true, conflictFiles: ['README.md'] } : { ok: true } },
    async abortMerge() { rec('abortMerge'); return { aborted: true } },
    async removeWorktree(a) { rec('removeWorktree', a); return { removed: true, method: 'git' } },
    async pruneWorktrees() { rec('pruneWorktrees'); return { pruned: true } },
  }
}

const ROLES_CODEX = {
  architect: { provider: 'claude-sdk', model: 'fable' },
  auditWorker: { provider: 'codex', model: 'codex-m' }, // codex = implement-eligible
}
const ROLES_SDK = {
  architect: { provider: 'claude-sdk', model: 'fable' },
  auditWorker: { provider: 'claude-sdk', model: 'haiku' }, // NOT implement-eligible
}

function harness(decide, { roles = ROLES_CODEX, gitOpts = {}, config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'impl-mgr-'))
  const sm = new FakeSM(decide)
  const ledger = new RunLedger({ baseDir: dir })
  const driver = new TurnDriver({ sessionManager: sm })
  const gitOps = makeFakeGitOps(gitOpts)
  const mgr = new OrchestrationManager({ sessionManager: sm, ledger, turnDriver: driver, gitOps, roles, config })
  const cleanup = () => { mgr.dispose(); driver.dispose(); ledger.dispose?.(); rmSync(dir, { recursive: true, force: true }); rmSync(sm._wtRoot, { recursive: true, force: true }) }
  return { sm, ledger, driver, gitOps, mgr, cleanup }
}

function waitFor(mgr, events, { timeoutMs = 5000 } = {}) {
  const wanted = new Set([...events, 'run_failed'])
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout for ${events.join('/')}`)) }, timeoutMs)
    const handlers = new Map()
    const cleanup = () => { clearTimeout(timer); for (const [e, h] of handlers) mgr.off(e, h) }
    for (const ev of wanted) { const h = (p) => { cleanup(); resolve({ event: ev, payload: p }) }; handlers.set(ev, h); mgr.on(ev, h) }
  })
}

function implementDecider(planRole = 'implement') {
  return ({ role, kind }) => {
    if (role === 'architect') {
      if (kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'Add a helper', goal: 'implement it', role: planRole }] }
      if (kind === 'poa_review') return { kind: 'poa_review', verdict: 'approve' }
      if (kind === 'result_review') return { kind: 'result_review', verdict: 'approve' }
      if (kind === 'synthesis') return { kind: 'synthesis', reportMarkdown: '# Done' }
    }
    if (kind === 'plan_of_attack') return { kind: 'plan_of_attack', plan: 'edit f.js', summary: 'poa' }
    if (kind === 'work_result') return { kind: 'work_result', summary: 'edited f.js', filesChanged: ['f.js'] }
    throw new Error(`unexpected ${role}/${kind}`)
  }
}

/**
 * Drive an implement run to a live worker WITHOUT a sleep. The fake gitOps'
 * `createBranch` is called from inside `_spawnWorker` AFTER the session is
 * registered in `run.ownedSessions` and after `st.worktreePath` is recorded, so
 * it is a precise seam for "a worker now owns a worktree" — the state a cancel
 * has to tear down. The architect hangs at poa_review so the run stays mid-flight.
 */
function atLiveImplementWorker() {
  const decide = ({ role, kind, n }) => {
    if (role === 'architect' && kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'implement' }] }
    if (role === 'architect' && kind === 'poa_review') return null // hang mid-committee
    return implementDecider()({ role, kind, n })
  }
  const h = harness(decide)
  let spawned
  const atWorker = new Promise((resolve) => { spawned = resolve })
  const origCreateBranch = h.gitOps.createBranch
  h.gitOps.createBranch = async (worktreePath, branchName) => {
    spawned()
    return origCreateBranch(worktreePath, branchName)
  }
  const rec = h.mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
  const startP = h.mgr.startRun(rec.runId)
  return { ...h, rec, startP, atWorker }
}

// --- tests -----------------------------------------------------------------

test('read API (getRunSnapshot/listRuns) returns schema-valid wire shapes, live and terminal', async () => {
  const { mgr, cleanup } = harness(implementDecider())
  try {
    const rec = mgr.createRun({ goal: 'Implement it well', cwd: '/repo', autoApprovePlan: false })
    // gate open → the run is live in _runs; project a live RunDetail
    const gated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    const { payload } = await gated
    const live = mgr.getRunSnapshot(rec.runId)
    assert.equal(RunDetailSchema.safeParse(live.run).success, true, 'live RunDetail is schema-valid')
    assert.ok(live.run.gates.length >= 1, 'the epic_plan gate is in the snapshot')
    assert.ok(live.run.timeline.some((t) => t.kind === 'gate_opened'), 'timeline has the gate_opened entry')
    assert.equal(live.run.pendingUserGates, 1)
    // listRuns projects RunSummary[]
    const list = mgr.listRuns()
    assert.equal(list.length, 1)
    assert.equal(RunSummarySchema.safeParse(list[0]).success, true, 'RunSummary is schema-valid')

    // run to completion → snapshot survives from the terminal cache
    const done = waitFor(mgr, ['run_completed'])
    await mgr.resolveGate(rec.runId, payload.gate.gateId, { decision: 'approve' })
    await done
    const terminal = mgr.getRunSnapshot(rec.runId)
    assert.equal(RunDetailSchema.safeParse(terminal.run).success, true, 'terminal RunDetail is schema-valid (from cache)')
    assert.equal(terminal.run.status, 'completed')
    assert.ok(terminal.run.timeline.some((t) => t.kind === 'gate_resolved'), 'timeline has the gate_resolved entry')
    assert.ok(terminal.run.timeline.some((t) => t.kind === 'committee_review'), 'timeline has committee reviews')
    // the terminal LIST row must be a lean RunSummary, NOT a fat RunDetail
    const listRow = mgr.listRuns()[0]
    assert.equal(RunSummarySchema.safeParse(listRow).success, true)
    assert.equal(listRow.timeline, undefined, 'list row is summary-shaped (no detail timeline)')
    assert.equal(listRow.nodes, undefined, 'list row is summary-shaped (no detail nodes)')
    assert.equal(listRow.usageRollup, undefined, 'list row is summary-shaped (no detail rollup)')
    // an unknown run → null snapshot, and absent from the list
    assert.equal(mgr.getRunSnapshot('nope'), null)
    assert.ok(!mgr.listRuns().some((r) => r.runId === 'nope'))
  } finally {
    cleanup()
  }
})

test('emits schema-valid run_delta events with monotonic seq across the run lifecycle', async () => {
  const { mgr, cleanup } = harness(implementDecider())
  try {
    const deltas = []
    mgr.on('run_delta', (d) => deltas.push(d))
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: false })
    const gated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    const { payload } = await gated
    // gate_opened produced a delta carrying the gate
    assert.ok(deltas.length >= 1)
    const g = deltas[deltas.length - 1]
    assert.equal(ServerOrchestrationRunDeltaSchema.safeParse(g).success, true, 'gate delta is schema-valid')
    assert.equal(g.runId, rec.runId)
    assert.ok(g.gate, 'gate delta carries the gate')
    assert.equal(g.run.status, 'plan_review')

    const done = waitFor(mgr, ['run_completed'])
    await mgr.resolveGate(rec.runId, payload.gate.gateId, { decision: 'approve' })
    await done
    // every delta is schema-valid and seq is strictly monotonic
    let prev = 0
    for (const d of deltas) {
      assert.equal(ServerOrchestrationRunDeltaSchema.safeParse(d).success, true)
      assert.ok(d.seq > prev, `seq strictly increasing (${d.seq} > ${prev})`)
      prev = d.seq
    }
    // a terminal delta reflects the completed status
    assert.equal(deltas[deltas.length - 1].run.status, 'completed')
  } finally {
    cleanup()
  }
})

test('completion persists report.{json,md}; annotate attaches the baseline to a terminal run', async () => {
  const { sm, ledger, mgr, cleanup } = harness(implementDecider())
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done

    // report persisted at completion, carried in the snapshot, narrative first
    const snap = mgr.getRunSnapshot(rec.runId)
    assert.ok(snap.run.report, 'terminal snapshot carries the report')
    assert.match(snap.run.report.markdown, /# Done[\s\S]*Orchestration run report/, 'synthesis narrative + metrics report')
    const persisted = ledger.readReport(rec.runId)
    assert.ok(persisted, 'report.{json,md} persisted')
    assert.equal(JSON.parse(persisted.json).status, 'completed')

    // a "monolithic baseline" session with cumulative usage
    const baseId = sm.createSession({ cwd: '/repo', metadata: null })
    sm._sessions.get(baseId).cumulativeUsage = { inputTokens: 9000, outputTokens: 1500, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 2.5, turnsBilled: 4 }
    await mgr.annotate(rec.runId, { baselineSessionId: baseId, verdictQuality: 'good' })

    // the terminal snapshot + persisted report reflect the annotation
    const snap2 = mgr.getRunSnapshot(rec.runId)
    assert.equal(snap2.run.baselineEffectiveUsd, 2.5)
    assert.equal(snap2.run.verdictQuality, 'good')
    const report2 = JSON.parse(ledger.readReport(rec.runId).json)
    assert.equal(report2.baseline.effectiveUsd, 2.5)
    assert.equal(report2.verdictQuality, 'good')
    assert.ok(report2.baseline.ratio > 0, 'delegated/baseline ratio computed')

    // unknown run / unknown baseline session → typed errors
    await assert.rejects(() => mgr.annotate('run_nope', { verdictQuality: 'x' }), /not found/)
    await assert.rejects(() => mgr.annotate(rec.runId, { baselineSessionId: 'sess_nope' }), /baseline session/)
  } finally {
    cleanup()
  }
})

test('annotate after a restart preserves the synthesis narrative (does not clobber report.md)', async () => {
  // boot 1: complete a run (report.md persisted with the narrative)
  const dir = mkdtempSync(join(tmpdir(), 'impl-restart-'))
  const sm1 = new FakeSM(implementDecider())
  const ledger1 = new RunLedger({ baseDir: dir })
  const driver1 = new TurnDriver({ sessionManager: sm1 })
  const mgr1 = new OrchestrationManager({ sessionManager: sm1, ledger: ledger1, turnDriver: driver1, gitOps: makeFakeGitOps(), roles: ROLES_CODEX })
  let runId
  try {
    const rec = mgr1.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    runId = rec.runId
    const done = waitFor(mgr1, ['run_completed'])
    await mgr1.startRun(runId)
    await done
    assert.match(ledger1.readReport(runId).markdown, /# Done/, 'narrative persisted at completion')
  } finally {
    mgr1.dispose(); driver1.dispose(); ledger1.dispose?.()
  }

  // boot 2: fresh manager over the same baseDir (in-memory narrative GONE)
  const sm2 = new FakeSM(implementDecider())
  const ledger2 = new RunLedger({ baseDir: dir })
  ledger2.recoverRuns()
  const driver2 = new TurnDriver({ sessionManager: sm2 })
  const mgr2 = new OrchestrationManager({ sessionManager: sm2, ledger: ledger2, turnDriver: driver2, gitOps: makeFakeGitOps(), roles: ROLES_CODEX })
  try {
    const baseId = sm2.createSession({ cwd: '/repo' })
    sm2._sessions.get(baseId).cumulativeUsage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 1.25, turnsBilled: 2 }
    await mgr2.annotate(runId, { baselineSessionId: baseId })
    const after = ledger2.readReport(runId)
    assert.match(after.markdown, /# Done/, 'narrative SURVIVED the post-restart annotate')
    const parsed = JSON.parse(after.json)
    assert.equal(parsed.synthesis, '# Done', 'synthesis field preserved in report.json')
    assert.equal(parsed.baseline.effectiveUsd, 1.25, 'baseline attached')
  } finally {
    mgr2.dispose(); driver2.dispose(); ledger2.dispose?.()
    rmSync(dir, { recursive: true, force: true })
    rmSync(sm1._wtRoot, { recursive: true, force: true })
    rmSync(sm2._wtRoot, { recursive: true, force: true })
  }
})

test('an unmetered (subscription) baseline never projects a $0 comparison', async () => {
  const { sm, ledger, mgr, cleanup } = harness(implementDecider())
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    // a subscription-billed baseline: real activity, zero cost signal
    const baseId = sm.createSession({ cwd: '/repo' })
    sm._sessions.get(baseId).cumulativeUsage = { inputTokens: 90000, outputTokens: 12000, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, turnsBilled: 12 }
    await mgr.annotate(rec.runId, { baselineSessionId: baseId })
    const snap = mgr.getRunSnapshot(rec.runId)
    assert.equal(snap.run.baselineEffectiveUsd, undefined, 'no misleading $0 baseline on the wire')
    const report = JSON.parse(ledger.readReport(rec.runId).json)
    assert.equal(report.baseline.unmetered, true)
    assert.equal(report.baseline.deltaUsd, null)
    assert.match(ledger.readReport(rec.runId).markdown, /unmetered/i)
  } finally {
    cleanup()
  }
})

test('a cancelled run is cached and served from the terminal snapshot', async () => {
  // hang at the plan gate so the run is live, then cancel it.
  const decide = ({ role, kind, n }) => {
    if (role === 'architect' && kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'implement' }] }
    if (role === 'architect' && kind === 'poa_review') return null // hang
    return implementDecider()({ role, kind, n })
  }
  const { mgr, cleanup } = harness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const startP = mgr.startRun(rec.runId)
    await new Promise((r) => setTimeout(r, 20))
    await mgr.cancelRun(rec.runId)
    await startP
    const snap = mgr.getRunSnapshot(rec.runId)
    assert.ok(snap, 'cancelled run still served from cache')
    assert.equal(RunDetailSchema.safeParse(snap.run).success, true)
    assert.equal(snap.run.status, 'cancelled')
    assert.equal(RunSummarySchema.safeParse(mgr.listRuns()[0]).success, true)
    assert.equal(mgr.listRuns()[0].timeline, undefined, 'cancelled list row is summary-shaped')
  } finally {
    cleanup()
  }
})

test('full implement run: branch → commit → diff review → merge → done → completed', async () => {
  const { sm, ledger, gitOps, mgr, cleanup } = harness(implementDecider())
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    const { payload } = await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.equal(record.subtasks[0].role, 'worker.implement')
    assert.equal(record.subtasks[0].status, 'done')

    const names = gitOps.calls.map((c) => c.name)
    assert.ok(names.includes('createBranch'), 'worker branch created')
    assert.ok(names.includes('autoCommit'), 'worktree auto-committed')
    assert.ok(names.includes('computeCappedDiff'), 'review diff computed')
    assert.ok(names.includes('createIntegrationWorktree'), 'integration worktree created')
    assert.ok(names.includes('mergeNoFf'), 'branch merged')
    assert.ok(names.includes('removeWorktree'), 'integration worktree cleaned up on complete')
    assert.equal(payload.integrationBranch, 'chroxy/orch/' + rec.runId + '/integration')
    // load-bearing ORDER: commit before the review diff, and the merge before cleanup
    assert.ok(names.indexOf('autoCommit') < names.indexOf('computeCappedDiff'), 'commit before diff')
    assert.ok(names.indexOf('autoCommit') < names.indexOf('mergeNoFf'), 'commit before merge')
    assert.ok(names.indexOf('createBranch') < names.indexOf('mergeNoFf'), 'branch before merge')
    assert.ok(names.indexOf('mergeNoFf') < names.lastIndexOf('removeWorktree'), 'merge before cleanup')

    // the implement worker was spawned write-capable
    const worker = sm.created.find((c) => c.opts.metadata?.orchestrationRole === 'worker.implement')
    assert.equal(worker.opts.worktree, true)
    assert.equal(worker.opts.permissionMode, 'acceptEdits')
    assert.equal(worker.opts.codexSandbox, 'workspace-write')
    assert.equal(worker.session.permissionRules, null, 'no read-only rules on the write worker')

    // the architect's result_review prompt carried the diff
    const arch = sm.created.find((c) => c.opts.metadata?.orchestrationRole === 'architect').session
    assert.ok(arch.sends.some((s) => s.includes('DIFF') && s.includes('+added line')), 'diff shown to reviewer')
  } finally {
    cleanup()
  }
})

test('two implement subtasks merge sequentially into ONE integration worktree (no race)', async () => {
  // architect plans TWO implement subtasks; both approved. maxParallelWorkers=2
  // runs them concurrently, so the accept/merge path must serialize.
  const decide = ({ role, kind }) => {
    if (role === 'architect' && kind === 'epic_plan') {
      return { kind: 'epic_plan', subtasks: [
        { title: 'A', goal: 'g', role: 'implement' },
        { title: 'B', goal: 'g', role: 'implement' },
      ] }
    }
    if (role === 'architect' && kind === 'poa_review') return { kind: 'poa_review', verdict: 'approve' }
    if (role === 'architect' && kind === 'result_review') return { kind: 'result_review', verdict: 'approve' }
    if (role === 'architect' && kind === 'synthesis') return { kind: 'synthesis', reportMarkdown: '# Done' }
    if (kind === 'plan_of_attack') return { kind: 'plan_of_attack', plan: 'p', summary: 'poa' }
    if (kind === 'work_result') return { kind: 'work_result', summary: 's' }
    throw new Error(`unexpected ${role}/${kind}`)
  }
  const { ledger, gitOps, mgr, cleanup } = harness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.status, 'completed')
    assert.ok(record.subtasks.every((s) => s.status === 'done'), 'both subtasks merged')
    const names = gitOps.calls.map((c) => c.name)
    assert.equal(names.filter((n) => n === 'createIntegrationWorktree').length, 1, 'integration worktree created EXACTLY once (no double-create race)')
    assert.equal(names.filter((n) => n === 'mergeNoFf').length, 2, 'both branches merged')
    assert.equal(names.filter((n) => n === 'abortMerge').length, 0, 'no spurious conflict/abort from a race')
    assert.equal(names.filter((n) => n === 'removeWorktree').length, 1, 'integration worktree cleaned up once')
    assert.equal(record.subtasks.length, 2)
  } finally {
    cleanup()
  }
})

// Exercise the public run entry point and the real status transitions, without
// writing a journal or creating any of the simulated worker directories.
function attemptHarness(t, decide, gitOpts = {}, roles = ROLES_CODEX, config = {}) {
  const record = makeRunRecord({ runId: 'run_attempts' })
  const apply = (type, fields) => applyEvent(record, { type, seq: record.lastSeq + 1, ts: Date.now(), ...fields })
  const ledger = {
    createRun: (fields) => apply('run_created', fields),
    getRun: () => record,
    setStatus: (_, status) => apply('run_status_changed', { status }),
    createSubtask: (_, fields) => apply('subtask_created', fields),
    updateSubtask: (_, subtaskId, fields) => apply('subtask_updated', { subtaskId, ...fields }),
    attachSession: (_, subtaskId, fields) => apply('session_attached', { subtaskId, ...fields }),
    evaluateBudget: () => ({ ok: true }),
    recordTurnUsage() {},
    recordCommitteeReview() {},
    writeReport() {},
  }
  const sm = new FakeSM(decide, { wtRoot: '/synthetic' })
  const driver = new TurnDriver({ sessionManager: sm })
  const gitOps = makeFakeGitOps(gitOpts)
  const mgr = new OrchestrationManager({ sessionManager: sm, ledger, turnDriver: driver, gitOps, roles, config })
  t.after(() => { driver.dispose(); return mgr.dispose() })
  const start = () => {
    const settled = waitFor(mgr, ['gate_opened', 'run_completed'])
    mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    return settled
  }
  const calls = (name) => gitOps.calls.filter((c) => c.name === name).map((c) => c.arg)
  return { mgr, sm, gitOps, record, start, calls, driver, ledger }
}

// Hold a real TurnDriver turn at the fake session. The second subtask, when
// present, opens the same unsupported-handoff gate a user can fail the run at.
function heldAuditTurn(t, kind, withGate = false) {
  const entered = Promise.withResolvers()
  const decide = implementDecider('audit')
  const h = attemptHarness(t, turn => {
    if (turn.kind === kind) { entered.resolve(); return null }
    const reply = decide(turn)
    if (withGate && turn.kind === 'epic_plan') {
      reply.subtasks.push({ title: 'B', goal: 'implement', role: 'implement' })
    }
    return reply
  })
  h.gitOps.requiresHostGit = true
  const usage = []
  h.ledger.recordTurnUsage = (_, entry) => usage.push(entry)
  const reply = (sessionId, text) => {
    h.sm.emit('session_event', { sessionId, event: 'stream_delta', data: { messageId: 'held', delta: text } })
    h.sm.emit('session_event', { sessionId, event: 'result', data: { cost: 0.37, usage: { input_tokens: 7 } } })
  }
  return { ...h, entered: entered.promise, usage, reply }
}

for (const [terminal, kind, role] of [
  ['failed', 'plan_of_attack', 'worker.audit'],
  ['cancelled', 'poa_review', 'architect.review'],
]) {
  test(`late decision: ${terminal} charges ${role} once without a repair`, async t => {
    const h = heldAuditTurn(t, kind, true)
    const { payload: { runId, gate } } = await h.start()
    assert.equal(gate.handoffUnsupported, true)
    await h.entered
    const { session, sessionId } = h.sm.created[role === 'worker.audit' ? 1 : 0]
    const sends = session.sends.length
    assert.equal(session.lastKind, kind)
    // A failed best-effort release can leave the old session addressable.
    // The manager must not rely on a missing session to suppress repairs.
    const destroy = h.sm.destroySession.bind(h.sm)
    h.sm.destroySession = id => {
      if (id === sessionId) throw new Error('synthetic release failure')
      destroy(id)
    }
    if (terminal === 'failed') await h.mgr.resolveGate(runId, gate.gateId, { decision: 'reject' })
    else await h.mgr.runAction(runId, 'cancel')
    assert.equal(h.record.status, terminal)
    const seq = h.record.lastSeq
    h.reply(sessionId, 'missing decision')
    await new Promise(setImmediate)
    assert.equal(session.sends.length, sends, 'no repair on a retired run')
    const charged = h.usage.filter(entry => entry.data.cost === 0.37)
    assert.equal(charged.length, 1)
    assert.equal(charged[0].role, role)
    assert.equal(charged[0].sessionId, sessionId)
    assert.equal(charged[0].subtaskId, role === 'worker.audit' ? h.record.subtasks[0].subtaskId : null)
    assert.equal(h.record.lastSeq, seq)
  })
}

test('late decision: a valid review settled just before Cancel keeps its charge but cannot redelegate', async t => {
  const h = heldAuditTurn(t, 'result_review')
  const reviews = []
  h.ledger.recordCommitteeReview = (_, __, entry) => reviews.push(entry.phase)
  const { runId } = h.mgr.createAndStartRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
  await h.entered
  h.reply(h.sm.created[0].sessionId, fenced({ kind: 'result_review', verdict: 'redelegate' }))
  await h.mgr.runAction(runId, 'cancel')
  await new Promise(setImmediate)
  assert.deepEqual(h.usage.filter(e => e.turnLabel === 'result_review').map(e => e.role), ['architect.review'])
  assert.deepEqual(reviews, ['plan'])
  assert.equal(h.sm.created.length, 2)
  assert.equal(h.record.status, 'cancelled')
})

test('late decision: a queued repair loses admission when its run ends', async t => {
  const h = heldAuditTurn(t, 'plan_of_attack')
  const { runId } = h.mgr.createAndStartRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
  await h.entered
  const { sessionId, session } = h.sm.created[1]
  const queued = Promise.withResolvers()
  session.sendMessage = (_, __, opts) => { queued.resolve(opts.admitAtFlush ?? (() => true)) }
  h.reply(sessionId, 'missing decision')
  const admit = await queued.promise
  assert.equal(admit(), true)
  await h.mgr.runAction(runId, 'cancel')
  assert.equal(admit(), false)
  assert.deepEqual(h.usage.filter(e => e.turnLabel === 'poa').map(e => e.data.cost), [0.37])
})

test('late decision: a live audit can repair, account both attempts and complete', async t => {
  const decide = implementDecider('audit')
  const h = attemptHarness(t, turn => turn.kind === 'poa_review' && turn.n === 1 ? 'invalid' : decide(turn))
  const usage = []
  h.ledger.recordTurnUsage = (_, entry) => usage.push(entry)
  const reports = []
  h.ledger.writeReport = (_, report) => reports.push(report)
  assert.equal((await h.start()).event, 'run_completed')
  assert.equal(h.sm.created[0].session.kindCalls.poa_review, 2)
  assert.deepEqual(usage.filter(e => e.turnLabel === 'poa_review').map(e => e.role), ['architect.review', 'architect.review'])
  assert.equal(reports.length, 1)
  assert.match(reports[0].markdown, /# Done/)
})

for (const boundary of ['result', 'architect release']) {
  test(`late decision: disposal at synthesis ${boundary} prevents report and completion`, async t => {
    const h = heldAuditTurn(t, 'synthesis')
    const events = []
    h.ledger.writeReport = () => events.push('report')
    h.mgr.createAndStartRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
    await h.entered
    assert.equal(h.record.status, 'synthesizing')
    const { sessionId } = h.sm.created[0]
    const seq = h.record.lastSeq
    const dispose = () => {
      for (const name of ['run_delta', 'run_completed', 'run_failed']) h.mgr.on(name, () => events.push(name))
      const drained = h.mgr.dispose()
      h.driver.dispose()
      return drained
    }
    const released = Promise.withResolvers()
    if (boundary === 'architect release') {
      const destroy = h.sm.destroySession.bind(h.sm)
      h.sm.destroySession = id => { destroy(id); released.resolve(dispose()) }
    }
    h.reply(sessionId, fenced({ kind: 'synthesis', reportMarkdown: '# Late' }))
    if (boundary === 'result') await dispose()
    else await released.promise
    await new Promise(setImmediate)
    assert.deepEqual(h.usage.filter(e => e.turnLabel === 'synthesis').map(e => e.data.cost), [0.37])
    assert.deepEqual(events, [])
    assert.equal(h.record.lastSeq, seq)
    assert.equal(h.record.status, 'synthesizing')
    assert.ok(!h.mgr.getRunSnapshot(h.record.runId).run.report)
  })
}

test('late decision: a delayed synthesis continuation cannot touch the ledger after disposal drains', async t => {
  const h = heldAuditTurn(t, 'synthesis')
  const held = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const drive = h.driver.driveTurn.bind(h.driver)
  h.driver.driveTurn = async (...args) => {
    const result = await drive(...args)
    if (args[2].label === 'synthesis') { held.resolve(); await resume.promise }
    return result
  }
  h.mgr.createAndStartRun({ goal: 'Audit', cwd: '/repo', autoApprovePlan: true })
  await h.entered
  h.reply(h.sm.created[0].sessionId, fenced({ kind: 'synthesis', reportMarkdown: '# Late' }))
  await held.promise
  const drained = h.mgr.dispose()
  h.driver.dispose()
  await drained
  const calls = []
  for (const method of ['recordTurnUsage', 'getRun', 'setStatus', 'writeReport']) {
    h.ledger[method] = () => calls.push(method)
  }
  resume.resolve()
  await new Promise(setImmediate)
  assert.deepEqual(calls, [])
})

test('late decision: disposal does not wait for held synthetic branch setup', async t => {
  const h = attemptHarness(t, implementDecider())
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  h.gitOps.branchExists = () => { entered.resolve(); return resume.promise }
  h.mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
  await entered.promise
  const drained = h.mgr.dispose()
  h.driver.dispose()
  await drained
  const seq = h.record.lastSeq
  resume.resolve({ exists: false })
  await new Promise(setImmediate)
  assert.equal(h.record.lastSeq, seq)
  assert.deepEqual(h.calls('createBranch'), [])
})

// Pause exactly one fake operation after it records entry. A second call
// (e.g. the cancelling owner's release) must not wait on the first.
function holdOperation(target, method, occurrence = 1) {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const original = target[method].bind(target)
  target[method] = async (...args) => {
    const result = await original(...args)
    if (--occurrence === 0) {
      entered.resolve()
      await resume.promise
    }
    return result
  }
  return { entered: entered.promise, resume }
}

// A failed implementation has a terminal subtask status while its best-effort
// auto-commit is still in flight. Finish a sibling audit in that exact window.
for (const action of ['complete', 'commit rejection', 'cancel', 'dispose']) {
  test(`worker release: sibling finishes during failed worker auto-commit (${action})`, async t => {
    const decide = implementDecider()
    const auditReady = Promise.withResolvers()
    const h = attemptHarness(t, turn => {
      if (turn.kind === 'epic_plan') {
        const plan = decide(turn)
        plan.subtasks.push({ title: 'Check', goal: 'audit', role: 'audit' })
        return plan
      }
      if (turn.role === 'worker.implement') {
        const { sessionId } = h.sm.created.find(c => c.session.role === turn.role)
        h.sm.emit('session_event', { sessionId, event: 'error', data: { message: 'synthetic worker failure' } })
        return null
      }
      if (turn.kind === 'work_result') { auditReady.resolve(); return null }
      return decide(turn)
    }, {}, ROLES_CODEX, { maxParallelWorkers: 2 })
    const held = holdOperation(h.gitOps, 'autoCommit')
    const destroys = t.mock.method(h.sm, 'destroySession')
    const completions = []
    h.mgr.on('run_completed', () => completions.push(h.sm.listSessions()))
    const { runId } = h.mgr.createAndStartRun({ goal: 'Implement and audit', cwd: '/repo', autoApprovePlan: true })
    await Promise.all([held.entered, auditReady.promise])
    const [architect, worker, audit] = h.sm.created
    assert.equal(h.calls('autoCommit')[0].worktreePath, worker.session.worktreePath)
    h.sm.emit('session_event', { sessionId: audit.sessionId, event: 'stream_delta', data: {
      messageId: 'audit', delta: fenced({ kind: 'work_result', summary: 'checked' }),
    } })
    h.sm.emit('session_event', { sessionId: audit.sessionId, event: 'result', data: {} })
    await new Promise(setImmediate)
    assert.deepEqual(h.record.subtasks.map(s => s.status), ['failed', 'done'])
    assert.equal(h.record.status, 'executing', 'synthesis waits for the failed worker to be released')
    assert.deepEqual(h.sm.listSessions(), [architect.sessionId, worker.sessionId])
    assert.equal(architect.session.kindCalls.synthesis, undefined)
    // Neither cancellation nor disposal should join the held release.
    if (action === 'cancel') await h.mgr.runAction(runId, 'cancel')
    if (action === 'dispose') {
      const drained = h.mgr.dispose()
      h.driver.dispose()
      await drained
    }
    const beforeResume = h.record.lastSeq
    if (action === 'commit rejection') held.resume.reject(new Error('synthetic commit failure'))
    else held.resume.resolve()
    await new Promise(setImmediate)
    const releases = destroys.mock.calls.filter(c => c.arguments[0] === worker.sessionId)
    if (action === 'complete' || action === 'commit rejection') {
      assert.deepEqual(completions, [[]], 'no worker may be left open at completion')
      assert.deepEqual(h.sm.listSessions(), [])
      assert.equal(h.record.status, 'completed')
      assert.equal(architect.session.kindCalls.synthesis, 1)
    } else {
      assert.deepEqual(completions, [])
      assert.equal(architect.session.kindCalls.synthesis, undefined)
      assert.equal(h.record.lastSeq, beforeResume)
      assert.equal(h.record.status, action === 'cancel' ? 'cancelled' : 'executing')
      if (action === 'cancel') assert.deepEqual(h.sm.listSessions(), [])
    }
    assert.equal(releases.length, action === 'dispose' ? 0 : 1)
    assert.deepEqual(h.calls('removeWorktree'), [])
  })
}

for (const [step, outcome] of [
  ['createIntegrationWorktree', 'success'],
  ['mergeNoFf', 'success'],
  ['mergeNoFf', 'conflict'],
  ['mergeNoFf', 'rejection'],
  ['abortMerge', 'conflict'],
]) {
  test(`late integration: cancellation during ${step} (${outcome}) leaves no follow-up work`, async t => {
    const decide = implementDecider()
    const h = attemptHarness(t, turn => {
      const reply = decide(turn)
      // A second accepted worker waits behind the same merge lock.
      if (turn.kind === 'epic_plan') reply.subtasks.push({ title: 'B', goal: 'second', role: 'implement' })
      return reply
    }, { conflict: outcome === 'conflict' }, ROLES_CODEX, { maxParallelWorkers: 2 })
    const held = holdOperation(h.gitOps, step)
    const { runId } = h.mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const run = h.mgr._runs.get(runId)
    await held.entered
    await new Promise(setImmediate)
    assert.deepEqual(h.record.subtasks.map(s => s.status), ['merging', 'merging'])
    assert.equal(h.calls(step).length, 1)
    const integration = run.integration
    const chain = run.mergeChain
    await h.mgr.runAction(runId, 'cancel')
    assert.equal(h.record.status, 'cancelled')
    const seq = h.record.lastSeq
    const events = []
    for (const name of ['gate_opened', 'run_delta', 'run_completed', 'run_failed']) h.mgr.on(name, () => events.push(name))
    if (outcome === 'rejection') held.resume.reject(new Error('synthetic failure'))
    else held.resume.resolve()
    await chain
    assert.deepEqual(run.results, [])
    assert.deepEqual(integration?.merged ?? [], [])
    if (!integration) assert.equal(run.integration, null, 'a late folder cannot be adopted')
    assert.equal(h.calls('createIntegrationWorktree').length, 1)
    assert.equal(h.calls('mergeNoFf').length, step === 'createIntegrationWorktree' ? 0 : 1)
    assert.equal(h.calls('abortMerge').length, step === 'abortMerge' ? 1 : 0)
    assert.deepEqual(h.calls('removeWorktree'), [], 'do not race the outstanding operation')
    assert.deepEqual(h.calls('pruneWorktrees'), [])
    assert.deepEqual(events, [])
    assert.equal(h.record.lastSeq, seq)
    assert.equal(h.record.status, 'cancelled')
    assert.deepEqual(h.sm.listSessions(), [])
  })
}

for (const [occurrence, stage] of [[1, 'review preparation'], [2, 'worker release']]) {
  test(`late integration: cancelling during ${stage} stops admission before the lock`, async t => {
    const h = attemptHarness(t, implementDecider())
    const held = holdOperation(h.gitOps, 'autoCommit', occurrence)
    const destroys = t.mock.method(h.sm, 'destroySession')
    const { runId } = h.mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    await held.entered
    const run = h.mgr._runs.get(runId)
    const chain = run.mergeChain
    await h.mgr.runAction(runId, 'cancel')
    const seq = h.record.lastSeq
    held.resume.resolve()
    await new Promise(setImmediate)
    assert.equal(h.calls('computeCappedDiff').length, occurrence - 1)
    assert.equal(destroys.mock.callCount(), 2, 'one release for the architect and one for its worker')
    assert.equal(run.mergeChain, chain)
    assert.deepEqual(h.calls('createIntegrationWorktree'), [])
    assert.equal(h.record.lastSeq, seq)
    assert.equal(h.record.status, 'cancelled')
  })
}

for (const phase of ['plan', 'result']) {
  test(`late integration: cancellation at ${phase} review stops the approved next step`, async t => {
    const h = attemptHarness(t, implementDecider())
    const cancelled = Promise.withResolvers()
    h.ledger.recordCommitteeReview = (id, _, entry) => {
      if (entry.phase === phase) cancelled.resolve(h.mgr.runAction(id, 'cancel'))
    }
    h.mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    await cancelled.promise
    await new Promise(setImmediate)
    assert.equal(h.record.subtasks[0].status, phase === 'plan' ? 'poa_review' : 'result_review')
    assert.equal(h.record.status, 'cancelled')
    assert.deepEqual(h.calls('createIntegrationWorktree'), [])
    assert.equal(h.calls('autoCommit').length, phase === 'plan' ? 1 : 2)
  })
}

for (const action of ['cancel', 'dispose']) {
  test(`late integration: ${action} during synthesis cleanup cannot repeat or extend teardown`, async t => {
    const h = attemptHarness(t, implementDecider())
    const held = holdOperation(h.gitOps, 'removeWorktree')
    const { runId } = h.mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    await held.entered
    assert.equal(h.record.status, 'synthesizing')
    if (action === 'cancel') await h.mgr.runAction(runId, 'cancel')
    else {
      const drained = h.mgr.dispose()
      h.driver.dispose()
      await drained
    }
    const seq = h.record.lastSeq
    held.resume.resolve()
    await new Promise(setImmediate)
    assert.equal(h.calls('removeWorktree').length, 1)
    assert.deepEqual(h.calls('pruneWorktrees'), [])
    assert.equal(h.record.lastSeq, seq)
    assert.equal(h.record.status, action === 'cancel' ? 'cancelled' : 'synthesizing')
  })
}

for (const action of ['cancel', 'fail']) {
  test(`late integration: disposal during ${action} cleanup prevents late events and ledger writes`, async t => {
    const h = attemptHarness(t, implementDecider(), { conflict: true })
    const held = holdOperation(h.gitOps, 'removeWorktree')
    const { payload: { runId, gate } } = await h.start()
    const ending = action === 'cancel'
      ? h.mgr.runAction(runId, 'cancel')
      : h.mgr.resolveGate(runId, gate.gateId, { decision: 'reject' })
    await held.entered
    const drained = h.mgr.dispose()
    h.driver.dispose()
    await drained
    const late = []
    for (const name of ['run_cancelled', 'run_failed', 'run_delta']) h.mgr.on(name, () => late.push(name))
    for (const name of ['getRun', 'setStatus']) h.ledger[name] = () => { late.push(name) }
    held.resume.resolve()
    await ending
    assert.deepEqual(late, [])
    assert.equal(h.calls('removeWorktree').length, 1)
    assert.deepEqual(h.calls('pruneWorktrees'), [])
  })
}

for (const conflict of [false, true]) {
  test(`late integration: a live capable handoff still ${conflict ? 'aborts and escalates' : 'completes'}`, async t => {
    const h = attemptHarness(t, implementDecider(), { conflict })
    const { event, payload } = await h.start()
    assert.equal(h.calls('mergeNoFf').length, 1)
    assert.equal(h.calls('abortMerge').length, conflict ? 1 : 0)
    assert.equal(event, conflict ? 'gate_opened' : 'run_completed')
    if (conflict) assert.match(payload.gate.detail, /merge conflict/)
    assert.equal(h.record.subtasks[0].status, conflict ? 'escalated' : 'done')
    assert.equal(h.calls('removeWorktree').length, conflict ? 0 : 1)
  })
}

for (const step of ['createIntegrationWorktree', 'mergeNoFf']) {
  test(`late integration: a live ${step} rejection still reaches its gate`, async t => {
    const h = attemptHarness(t, implementDecider())
    h.gitOps[step] = async () => { throw new Error('synthetic rejection') }
    const { event, payload } = await h.start()
    assert.equal(event, 'gate_opened')
    assert.match(payload.gate.detail, step === 'mergeNoFf' ? /merge failed/ : /could not create the integration worktree/)
    assert.deepEqual(h.calls('abortMerge'), [])
  })
}

function redelegateOnce(phase) {
  const approve = implementDecider()
  return (turn) => turn.role === 'architect' && turn.kind === phase && turn.n === 1
    ? { kind: phase, verdict: 'redelegate' }
    : approve(turn)
}

for (const phase of ['poa_review', 'result_review']) {
  test(`implement attempt: ${phase} redelegation retains the first branch and merges the reviewed replacement`, async (t) => {
    const { mgr, sm, record, start, calls } = attemptHarness(t, redelegateOnce(phase))
    assert.equal((await start()).event, 'run_completed')
    const [node] = mgr.getRunSnapshot(record.runId).run.nodes
    assert.equal(node.status, 'done')
    const workers = sm.created.filter((c) => c.opts.metadata.orchestrationRole === 'worker.implement')
    assert.equal(workers.length, 2)
    const branches = calls('createBranch')
    assert.equal(branches.length, 2)
    const [first, second] = branches
    assert.equal(first.branchName, `chroxy/orch/${record.runId}/${node.nodeId}`)
    assert.notEqual(second.branchName, first.branchName)
    assert.notEqual(second.worktreePath, first.worktreePath)
    assert.deepEqual(calls('deleteBranch'), [])
    const diffs = calls('computeCappedDiff')
    assert.equal(diffs.length, phase === 'poa_review' ? 1 : 2)
    assert.equal(diffs.at(-1).repoDir, workers[1].session.worktreePath)
    assert.equal(diffs.at(-1).baseSha, `base_${second.branchName}`)
    const reviews = sm.created[0].session.sends.filter((s) => s.includes('kind "result_review"'))
    assert.equal(reviews.length, diffs.length)
    assert.ok(reviews.at(-1).includes(`+added line from ${second.worktreePath}`))
    assert.ok(!reviews.at(-1).includes(first.worktreePath))
    assert.equal(calls('createIntegrationWorktree')[0].baseSha, diffs.at(-1).baseSha)
    assert.deepEqual(calls('mergeNoFf'), [{ branch: second.branchName, subtaskId: node.nodeId }])
    assert.deepEqual(calls('removeWorktree').map((a) => a.worktreePath), [`/wt/${record.runId}/integration`])
    assert.equal(node.branch, second.branchName)
  })
}

class IsolatedCodexSession extends FakeSession {
  static capabilities = { nativeSandbox: true }
  getCodexSandbox() { return this.opts.codexSandbox }
}

// Copy only the production adapter's static requirement. Every operation still
// goes to the in-memory fake, including if the preflight regresses.
const { requiresHostGit } = createGitOps({ git: null, fs: {}, worktreesRoot: '/synthetic' })

for (const registered of [false, true]) {
  const scenario = registered ? 'an already registered repo' : 'two sequential implementations'
  test(`implement attempt: a non-isolated architect gets a handoff gate for ${scenario}`, async (t) => {
    const titles = registered ? ['A'] : ['A', 'B']
    const decide = implementDecider()
    const { mgr, sm, gitOps, record, start } = attemptHarness(t, (turn) => turn.kind === 'epic_plan'
      ? { kind: 'epic_plan', subtasks: titles.map((title) => ({ title, goal: 'edit', role: 'implement' })) }
      : decide(turn), {}, ROLES_CODEX, { maxParallelWorkers: 1 })
    gitOps.requiresHostGit = requiresHostGit
    const spawn = sm.createSession.bind(sm)
    let isolated = registered
    let attempts = 0
    sm.createSession = (opts) => {
      if (!opts.worktree) return spawn(opts)
      attempts++
      if (isolated) throw new Error('synthetic worktree refusal')
      isolated = true // a first worker would register the shared repo
      return spawn(opts, IsolatedCodexSession)
    }
    const gates = []
    mgr.on('gate_opened', ({ gate }) => gates.push(gate))
    const { event } = await start()
    await new Promise(setImmediate) // drain the single-slot scheduler
    assert.equal(sm.created[0].opts.provider, 'claude-sdk')
    assert.equal(event, 'gate_opened')
    assert.deepEqual(record.subtasks.map((st) => st.status), titles.map(() => 'escalated'))
    assert.deepEqual(gates.map((gate) => gate.nodeId), record.subtasks.map((st) => st.subtaskId))
    assert.ok(gates.every((gate) => gate.handoffUnsupported === true))
    assert.equal(attempts, 0)
    assert.equal(sm.created.length, 1)
    const { runId } = record
    await assert.rejects(mgr.resolveGate(runId, gates[0].gateId, { decision: 'approve' }), /skip.*fail the run/i)
    if (gates.length === 2) {
      await mgr.resolveGate(runId, gates[0].gateId, { decision: 'skip' })
      assert.deepEqual(record.subtasks.map((st) => st.status), ['skipped', 'escalated'])
    }
    await mgr.resolveGate(runId, gates.at(-1).gateId, { decision: 'reject' })
    assert.equal(record.status, 'failed')
    assert.equal(attempts, 0)
    assert.deepEqual(gitOps.calls, [])
  })
}

const ROLES_CODEX_ARCHITECT = { ...ROLES_CODEX, architect: { provider: 'codex', model: 'fable' } }

test('implement attempt: an isolated architect blocks handoff before worker creation', async (t) => {
  const { mgr, sm, gitOps, record, start } = attemptHarness(t, implementDecider(), {}, ROLES_CODEX_ARCHITECT)
  const spawn = sm.createSession.bind(sm)
  let attempts = 0
  sm.createSession = (opts) => {
    if (opts.worktree) {
      attempts++
      throw new Error('synthetic worktree refusal')
    }
    return spawn(opts, IsolatedCodexSession)
  }
  const { event, payload } = await start()
  assert.equal(sm.created[0].session.getCodexSandbox(), 'read-only')
  assert.equal(event, 'gate_opened')
  assert.equal(attempts, 0)
  const { runId, gate } = payload
  assert.equal(gate.handoffUnsupported, true)
  assert.match(gate.detail, /before briefing/)
  await assert.rejects(mgr.resolveGate(runId, gate.gateId, { decision: 'approve' }), /skip.*fail the run/i)
  const done = waitFor(mgr, ['run_completed'])
  await mgr.resolveGate(runId, gate.gateId, { decision: 'skip' })
  assert.equal((await done).event, 'run_completed')
  assert.equal(record.subtasks[0].status, 'skipped')
  assert.equal(sm.created.length, 1)
  assert.deepEqual(gitOps.calls, [])
})

test('implement attempt: the same isolated architect can still delegate an audit', async (t) => {
  const { sm, gitOps, record, start } = attemptHarness(t, implementDecider('audit'), {}, ROLES_CODEX_ARCHITECT)
  gitOps.requiresHostGit = requiresHostGit
  const spawn = sm.createSession.bind(sm)
  sm.createSession = (opts) => spawn(opts, IsolatedCodexSession)
  assert.equal((await start()).event, 'run_completed')
  assert.equal(record.subtasks[0].status, 'done')
  assert.equal(sm.created[1].session.role, 'worker.audit')
  assert.ok(sm.created[1].session.sends.length > 0)
  assert.deepEqual(gitOps.calls, [])
})

function twoHandoffs(t) {
  const harness = attemptHarness(t, ({ kind }) => {
    assert.equal(kind, 'epic_plan')
    return { kind, subtasks: ['A', 'B'].map((title) => ({ title, goal: 'implement', role: 'implement' })) }
  })
  const spawn = harness.sm.createSession.bind(harness.sm)
  harness.sm.createSession = (opts) => spawn(opts, opts.worktree ? IsolatedCodexSession : FakeSession)
  return harness
}

for (const terminal of ['failed', 'cancelled']) {
  test(`implement attempt: a ${terminal} run expires unanswered sibling gates before teardown`, async (t) => {
    const { mgr, sm, start, gitOps } = twoHandoffs(t)
    const deltas = []
    mgr.on('run_delta', (delta) => deltas.push(ServerOrchestrationRunDeltaSchema.parse(delta)))
    const bothOpen = new Promise((resolve) => mgr.once('gate_opened', () => mgr.once('gate_opened', resolve)))
    assert.equal((await start()).event, 'gate_opened')
    const { runId } = await bothOpen
    const snapshot = () => RunDetailSchema.parse(mgr.getRunSnapshot(runId).run)
    const before = snapshot()
    assert.equal(before.pendingUserGates, 2)
    const [first, sibling] = before.gates
    const ending = terminal === 'failed'
      ? mgr.resolveGate(runId, first.gateId, { decision: 'reject' })
      : mgr.runAction(runId, 'cancel')
    const during = snapshot()
    await assert.rejects(mgr.resolveGate(runId, sibling.gateId, { decision: 'skip' }), { code: 'GATE_ALREADY_RESOLVED' })
    await ending
    assert.equal(during.pendingUserGates, 0)
    const after = snapshot()
    assert.equal(after.status, terminal)
    assert.equal(after.pendingUserGates, 0)
    assert.deepEqual(after.gates.map((g) => g.status), [terminal === 'failed' ? 'rejected' : 'expired', 'expired'])
    const expired = after.gates.filter((g) => g.status === 'expired')
    assert.ok(expired.every((g) => g.resolvedBy === 'policy' && g.resolvedAt != null))
    assert.deepEqual(deltas.filter((d) => d.gate?.status === 'expired').map((d) => d.gate), expired)
    assert.equal(deltas.at(-1).run.pendingUserGates, 0)
    assert.ok(deltas.filter((d) => d.run.status === terminal || d.run.status === 'cancelling')
      .every((d) => d.run.pendingUserGates === 0))
    await assert.rejects(mgr.resolveGate(runId, sibling.gateId, { decision: 'skip' }), /not found/)
    assert.equal(sm.created.length, 3)
    assert.ok(sm.created.slice(1).every(({ session }) => session.sends.length === 0))
    assert.deepEqual(gitOps.calls, [])
  })
}

test('implement attempt: cancelling on the first escalation cannot publish stale or late sibling prompts', async (t) => {
  const { mgr, start, sm } = twoHandoffs(t)
  const deltas = []
  let ending
  mgr.on('run_delta', (delta) => deltas.push(delta))
  mgr.once('gate_opened', ({ runId }) => { ending = mgr.runAction(runId, 'cancel') })
  const { payload: { runId } } = await start()
  await ending
  assert.equal(sm.created.length, 3)
  const { run } = mgr.getRunSnapshot(runId)
  assert.equal(run.status, 'cancelled')
  assert.deepEqual(run.gates.map((g) => g.status), ['expired'])
  assert.deepEqual(deltas.filter((d) => d.gate).map((d) => d.gate.status), ['expired'])
})

for (const decision of ['skip', 'reject']) {
  test(`implement attempt: unsupported isolated handoff allows only skip or fail run (${decision})`, async (t) => {
    const { mgr, sm, gitOps, record, start } = attemptHarness(t, implementDecider(), { failCreateBranch: true })
    const spawn = sm.createSession.bind(sm)
    sm.createSession = (opts) => {
      const id = spawn(opts)
      if (opts.provider === 'codex') sm.getSession(id).session.getCodexSandbox = () => opts.codexSandbox
      return id
    }
    let probes = 0
    gitOps.branchExists = async () => { probes++; return { exists: false } }
    const deltas = []
    mgr.on('run_delta', (delta) => { if (delta.gate) deltas.push(delta) })

    const { event, payload } = await start() // auto-approve the plan only
    assert.equal(event, 'gate_opened')
    const { gate, runId } = payload
    assert.equal(gate.kind, 'escalation')
    assert.match(gate.summary, /Implementation unsupported/)
    assert.match(gate.detail, /isolated Codex worker cannot hand off a reviewable change/)
    assert.equal(ServerOrchestrationRunDeltaSchema.parse(deltas[0]).gate.handoffUnsupported, true)
    const snapshot = () => RunDetailSchema.parse(mgr.getRunSnapshot(runId).run)
    assert.equal(snapshot().gates[0].handoffUnsupported, true)
    const worker = sm.created[1].session
    assert.equal(worker.getCodexSandbox(), 'workspace-write')
    assert.equal(worker.destroyed, true)
    assert.deepEqual(worker.sends, [])
    assert.equal(snapshot().nodes[0].worktreePath, worker.worktreePath)
    for (const stale of ['approve', 'revise']) {
      await assert.rejects(mgr.resolveGate(runId, gate.gateId, { decision: stale, note: 'retry' }), /skip.*fail the run/i)
      assert.equal(snapshot().gates[0].status, 'pending')
    }
    const done = waitFor(mgr, ['run_completed', 'gate_opened'])
    await mgr.resolveGate(runId, gate.gateId, { decision })
    assert.equal((await done).event, decision === 'skip' ? 'run_completed' : 'run_failed')
    assert.equal(record.status, decision === 'skip' ? 'completed' : 'failed')
    if (decision === 'skip') assert.equal(record.subtasks[0].status, 'skipped')
    assert.equal(sm.created.length, 2, 'one architect and no replacement worker')
    assert.equal(probes, 0)
    assert.deepEqual(gitOps.calls, [], 'no branch setup, auto-commit, integration or removal')
  })
}

for (const failure of ['missing worktree', 'branch creation']) {
  test(`implement attempt: ${failure} failure on replacement escalates before briefing and permits a fresh retry`, async (t) => {
    const { mgr, sm, gitOps, record, start, calls } = attemptHarness(t, redelegateOnce('result_review'))
    gitOps.requiresHostGit = false // the in-memory adapter can complete the handoff
    const spawn = sm.createSession.bind(sm)
    sm.createSession = (opts) => {
      const id = spawn(opts)
      if (sm.created.length === 3 && failure === 'missing worktree') sm.getSession(id).session.worktreePath = null
      return id
    }
    const create = gitOps.createBranch
    gitOps.createBranch = async (path, name) => {
      if (failure === 'branch creation' && path === sm.created[2]?.session.worktreePath) throw new Error('branch unavailable')
      return create(path, name)
    }
    const { event, payload } = await start()
    assert.deepEqual(calls('mergeNoFf'), [], 'never integrate the rejected first branch on setup failure')
    assert.equal(event, 'gate_opened')
    assert.equal(payload.gate.kind, 'escalation')
    assert.equal(payload.gate.handoffUnsupported, undefined)
    const replacement = sm.created[2].session
    assert.equal(replacement.destroyed, true)
    assert.deepEqual(replacement.sends, [])
    const [node] = mgr.getRunSnapshot(record.runId).run.nodes
    assert.equal(node.branch, null)
    assert.equal(node.sessionId, replacement.sessionId)
    assert.equal(node.worktreePath, replacement.worktreePath)
    assert.equal(node.planSummary, null)
    assert.equal(node.resultSummary, null)
    assert.equal(calls('computeCappedDiff').length, 1)
    assert.deepEqual(calls('createIntegrationWorktree'), [])
    const done = waitFor(mgr, ['run_completed', 'gate_opened'])
    await mgr.resolveGate(record.runId, payload.gate.gateId, { decision: 'approve' })
    assert.equal((await done).event, 'run_completed')
    const [first, retry] = calls('createBranch')
    assert.notEqual(retry.branchName, first.branchName)
    assert.deepEqual(calls('deleteBranch'), [])
    assert.deepEqual(calls('mergeNoFf'), [{ branch: retry.branchName, subtaskId: node.nodeId }])
  })
}

// Worker A is being replaced when the user ends the run at worker B's gate.
// Hold only the simulated auto-commit, never a real session or Git operation.
for (const [terminal, phase] of [['failed', 'poa_review'], ['cancelled', 'result_review']]) {
  test(`implement attempt: ${terminal} run cannot admit a late ${phase} replacement`, async (t) => {
    const decide = redelegateOnce(phase)
    const { sm, mgr, gitOps, start, record, calls } = attemptHarness(t, (turn) => {
      if (turn.kind === 'epic_plan') {
        return { kind: 'epic_plan', subtasks: ['A', 'B'].map((title) => ({ title, goal: 'implement', role: 'implement' })) }
      }
      if (sm.created.length > 3) return null // a leaked worker need not reply
      return decide(turn)
    })
    gitOps.requiresHostGit = false // simulate a capable handoff
    const spawn = sm.createSession.bind(sm)
    sm.createSession = (opts) => {
      const id = spawn(opts)
      if (sm.created.length === 3) sm.getSession(id).session.worktreePath = null // B escalates
      return id
    }
    const replacing = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const teardown = Promise.withResolvers()
    const commit = gitOps.autoCommit
    gitOps.autoCommit = async (args) => {
      // A result review has its own earlier commit, before the verdict.
      if (record.subtasks[0].status === phase) {
        if (record.status === 'executing') {
          replacing.resolve()
          await resume.promise
        } else {
          await teardown.promise
        }
      }
      return commit(args)
    }

    const { event, payload } = await start()
    assert.equal(event, 'gate_opened')
    const { runId, gate } = payload
    assert.equal(gate.nodeId, record.subtasks[1].subtaskId)
    await replacing.promise
    const ending = terminal === 'failed'
      ? mgr.resolveGate(runId, gate.gateId, { decision: 'reject' })
      : mgr.runAction(runId, 'cancel')
    // Resume A during failure teardown, or after cancellation has finished.
    if (terminal === 'cancelled') {
      teardown.resolve()
      await ending
      assert.deepEqual(sm.listSessions(), [])
    } else {
      assert.deepEqual(sm.listSessions(), [sm.created[1].sessionId])
    }
    assert.equal(record.status, terminal)
    const seq = record.lastSeq
    resume.resolve()
    await new Promise(setImmediate) // drain the released continuation
    teardown.resolve()
    await ending

    assert.deepEqual(sm.listSessions(), [], 'no worker outside the teardown snapshot')
    assert.equal(sm.created.length, 3, 'architect and two original workers only')
    assert.equal(calls('createBranch').length, 1)
    assert.deepEqual(calls('mergeNoFf'), [])
    assert.equal(record.lastSeq, seq, 'no new subtask status or session attachment')
    const { run } = mgr.getRunSnapshot(runId)
    assert.equal(run.status, terminal)
    assert.equal(run.nodes[0].sessionId, sm.created[1].sessionId)
  })
}

for (const step of ['branchExists', 'createBranch']) {
  test(`implement attempt: cancellation during ${step} prevents late setup and attachment`, async (t) => {
    const { sm, mgr, gitOps, record, calls } = attemptHarness(t, implementDecider())
    gitOps.requiresHostGit = false
    const entered = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const original = gitOps[step]
    gitOps[step] = async (...args) => {
      const result = await original(...args)
      entered.resolve()
      await resume.promise
      return result
    }
    mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    await entered.promise
    await mgr.runAction(record.runId, 'cancel')
    const seq = record.lastSeq
    resume.resolve()
    await new Promise(setImmediate)
    assert.equal(record.status, 'cancelled')
    assert.equal(calls('createBranch').length, step === 'branchExists' ? 0 : 1)
    assert.equal(record.lastSeq, seq, 'no late attachment')
    assert.deepEqual(sm.created[1].session.sends, [])
    assert.deepEqual(sm.listSessions(), [])
  })
}

test('implement attempt: an occupied first choice is left intact', async (t) => {
  const { record, start, gitOps, calls } = attemptHarness(t, implementDecider())
  gitOps.branchExists = async (_, name) => ({ exists: name === `chroxy/orch/${record.runId}/${record.subtasks[0].subtaskId}` })
  assert.equal((await start()).event, 'run_completed')
  const [{ subtaskId }] = record.subtasks
  const [{ branchName }] = calls('createBranch')
  assert.notEqual(branchName, `chroxy/orch/${record.runId}/${subtaskId}`)
  assert.deepEqual(calls('deleteBranch'), [])
  assert.deepEqual(calls('mergeNoFf'), [{ branch: branchName, subtaskId }])
})

test('implement attempt: audit workers still run without a worktree or branch', async (t) => {
  const { record, start, gitOps, sm } = attemptHarness(t, implementDecider('audit'))
  assert.equal((await start()).event, 'run_completed')
  assert.equal(record.subtasks[0].status, 'done')
  assert.equal(sm.created[1].session.worktreePath, null)
  assert.ok(Array.isArray(sm.created[1].session.permissionRules))
  assert.deepEqual(gitOps.calls, [])
})

test('implement attempt: a failed createBranch at spawn escalates before briefing and can be skipped', async (t) => {
  const { mgr, sm, record, start, calls } = attemptHarness(t, implementDecider(), { failCreateBranch: true })
  const { event, payload } = await start()
  assert.equal(event, 'gate_opened')
  assert.equal(payload.gate.kind, 'escalation')
  assert.deepEqual(sm.created[1].session.sends, [])
  assert.deepEqual(calls('mergeNoFf'), [])
  const done = waitFor(mgr, ['run_completed'])
  await mgr.resolveGate(record.runId, payload.gate.gateId, { decision: 'skip' })
  await done
  assert.equal(record.status, 'completed')
})

test('merge conflict aborts and escalates; skip completes the run', async () => {
  const { ledger, gitOps, mgr, cleanup } = harness(implementDecider(), { gitOpts: { conflict: true } })
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const gated = waitFor(mgr, ['gate_opened'])
    await mgr.startRun(rec.runId)
    const { payload } = await gated
    assert.equal(payload.gate.kind, 'escalation')
    assert.ok(gitOps.calls.some((c) => c.name === 'abortMerge'), 'merge aborted on conflict')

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

test('an implement subtask is coerced to audit when the worker provider is not implement-eligible', async () => {
  const { sm, ledger, gitOps, mgr, cleanup } = harness(implementDecider(), { roles: ROLES_SDK })
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    const record = ledger.getRun(rec.runId)
    assert.equal(record.subtasks[0].role, 'worker.audit', 'coerced to audit (sdk not implement-eligible)')
    assert.ok(!gitOps.calls.some((c) => c.name === 'createBranch'), 'no worktree/branch for a coerced audit subtask')
    const worker = sm.created.find((c) => c.opts.metadata?.orchestrationRole === 'worker.audit')
    assert.ok(!worker.opts.worktree, 'audit worker has no worktree')
    assert.ok(Array.isArray(worker.session.permissionRules), 'audit worker got read-only rules')
  } finally {
    cleanup()
  }
})

test('repo-audit preset forces audit even with a codex (implement-eligible) worker', async () => {
  const { ledger, gitOps, mgr, cleanup } = harness(implementDecider(), {})
  try {
    const rec = mgr.createRun({ cwd: '/repo', preset: 'repo-audit', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    assert.equal(ledger.getRun(rec.runId).subtasks[0].role, 'worker.audit')
    assert.ok(!gitOps.calls.some((c) => c.name === 'createBranch'))
  } finally {
    cleanup()
  }
})

test('auto-commit runs before the worker is destroyed on accept', async () => {
  const { gitOps, mgr, cleanup } = harness(implementDecider())
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    const done = waitFor(mgr, ['run_completed'])
    await mgr.startRun(rec.runId)
    await done
    // autoCommit was called against the worker's worktree at least once
    const commits = gitOps.calls.filter((c) => c.name === 'autoCommit')
    assert.ok(commits.length >= 1)
    assert.ok(commits.some((c) => typeof c.arg.worktreePath === 'string'), 'auto-commit targeted a worktree')
  } finally {
    cleanup()
  }
})

test('cancel during an implement run auto-commits the worker worktree before teardown', async () => {
  // architect review hangs after the worker committed → cancel mid-run. (No
  // integration worktree exists yet — that cleanup path is covered by the
  // full-run test's removeWorktree assertion.)
  const decide = ({ role, kind, n }) => {
    if (role === 'architect' && kind === 'epic_plan') return { kind: 'epic_plan', subtasks: [{ title: 'A', goal: 'g', role: 'implement' }] }
    if (role === 'architect' && kind === 'poa_review') return null // hang so the run is mid-flight
    return implementDecider()({ role, kind, n })
  }
  const { ledger, gitOps, mgr, cleanup } = harness(decide)
  try {
    const rec = mgr.createRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    let failed = false
    mgr.on('run_failed', () => { failed = true })
    const startP = mgr.startRun(rec.runId)
    await new Promise((r) => setTimeout(r, 20)) // let the worker spawn + branch, then hang at poa_review
    await mgr.cancelRun(rec.runId)
    await startP
    assert.equal(ledger.getRun(rec.runId).status, 'cancelled')
    assert.equal(failed, false, 'no run_failed after cancel')
    // the implement worker's worktree was auto-committed before teardown
    assert.ok(gitOps.calls.some((c) => c.name === 'autoCommit'), 'auto-commit before destroy on cancel')
  } finally {
    cleanup()
  }
})

test('#7132 a concurrent double cancel tears the worktrees down exactly once', async () => {
  // The half of #7132 the status trace cannot see: an unguarded second cancel
  // re-runs the teardown BODY. Both copies snapshot `ownedSessions` before
  // either has deleted from it, and both clear `run.integration` only after
  // their own await — so the implement worktree is auto-committed twice and the
  // integration worktree is `git worktree remove`d twice, on the same paths.
  const { mgr, gitOps, rec, startP, atWorker, cleanup } = atLiveImplementWorker()
  try {
    await atWorker
    // Arm the integration-cleanup path too. A live run reaches this shape only
    // after a subtask has merged; seeding the record the manager itself builds
    // is how this test gets both teardown limbs in one cancel.
    mgr._runs.get(rec.runId).integration = { worktreePath: `/wt/${rec.runId}/integration`, branch: 'chroxy/orch/int', merged: [] }

    // No sleep: `cancelRun` is synchronous up to its first await, so the second
    // call lands inside the first one's teardown window by construction.
    const settled = await Promise.allSettled([mgr.cancelRun(rec.runId), mgr.cancelRun(rec.runId)])
    await startP

    const rejected = settled.filter((s) => s.status === 'rejected')
    assert.equal(rejected.length, 0, `both cancels must settle; got: ${rejected.map((r) => r.reason?.message).join(' | ')}`)

    const named = (n) => gitOps.calls.filter((c) => c.name === n)
    // POSITIVE CONTROL: the teardown really ran (not vacuously zero on both counts).
    assert.equal(named('autoCommit').length, 1, `the worker worktree must be auto-committed exactly once, got ${named('autoCommit').length}`)
    assert.equal(named('removeWorktree').length, 1, `the integration worktree must be removed exactly once, got ${named('removeWorktree').length}`)
    assert.equal(named('pruneWorktrees').length, 1, `worktrees pruned exactly once, got ${named('pruneWorktrees').length}`)
  } finally {
    cleanup()
  }
})

test('#7141 cancel broadcasts a `cancelling` delta that leads the teardown', async () => {
  // The status write was journaled but never emitted, so `cancelling` reached a
  // poller and nobody else. The dashboard hides RunControls on `cancelling`
  // (OrchestrationRunsSection), so without the delta it keeps offering Cancel
  // for the whole teardown — interrupt + auto-commit of every implement
  // worktree — and only catches up at `cancelled`. Ordering is the assertion:
  // a delta emitted after the awaits would be indistinguishable from `cancelled`.
  const { mgr, gitOps, rec, startP, atWorker, cleanup } = atLiveImplementWorker()
  try {
    await atWorker
    const log = []
    const deltas = []
    mgr.on('run_delta', (d) => { deltas.push(d); log.push(`delta:${d.run.status}`) })
    const origAutoCommit = gitOps.autoCommit
    gitOps.autoCommit = async (a) => { log.push('teardown:autoCommit'); return origAutoCommit(a) }

    await mgr.cancelRun(rec.runId)
    await startP

    const iCancelling = log.indexOf('delta:cancelling')
    const iTeardown = log.indexOf('teardown:autoCommit')
    const iCancelled = log.indexOf('delta:cancelled')
    // POSITIVE CONTROL: the teardown really ran, so "leads it" is a real ordering.
    assert.ok(iTeardown >= 0, `expected the teardown to auto-commit, got:\n${log.join('\n')}`)
    assert.ok(iCancelling >= 0, `cancel must broadcast a cancelling delta, got:\n${log.join('\n')}`)
    assert.ok(iCancelling < iTeardown, `the cancelling delta must LEAD the teardown, got:\n${log.join('\n')}`)
    assert.ok(iCancelled > iCancelling, `the cancelled delta must follow it, got:\n${log.join('\n')}`)

    const cancelling = deltas.find((d) => d.run.status === 'cancelling')
    assert.equal(ServerOrchestrationRunDeltaSchema.safeParse(cancelling).success, true, 'the cancelling delta is schema-valid')
    assert.equal(cancelling.runId, rec.runId)
    let prev = 0
    for (const d of deltas) { assert.ok(d.seq > prev, `seq strictly increasing (${d.seq} > ${prev})`); prev = d.seq }
  } finally {
    cleanup()
  }
})

test('#7141 a backgrounded startRun failure is journaled onto the run as START_FAILED', async () => {
  // `createAndStartRun` returns at the MINT and drives the rest in the
  // background, so a failure after that point can never reach the caller's ack
  // — the run's own status is the only channel left. The engine-side half of
  // that contract had no test: orchestration-handlers.test.js exercises it
  // against a fake manager, which cannot fail the way the real one does.
  const { mgr, ledger, cleanup } = harness(implementDecider())
  try {
    // Break subtask journaling so startRun rejects OUTSIDE its own `_plan`
    // try/catch — i.e. through the `.catch` chain, not the PLAN_FAILED path.
    ledger.createSubtask = () => { throw new Error('ledger is wedged') }
    const failed = waitFor(mgr, ['run_failed'])
    const rec = mgr.createAndStartRun({ goal: 'Implement', cwd: '/repo', autoApprovePlan: true })
    // POSITIVE CONTROL: the mint is synchronous, which is the whole point of the
    // split — the ack carries a runId even though the drive has not finished.
    assert.ok(rec.runId, 'createAndStartRun returns the minted record synchronously')

    const { payload } = await failed
    assert.equal(payload.runId, rec.runId)
    assert.equal(payload.code, 'START_FAILED', 'a post-mint failure is journaled as START_FAILED')
    assert.equal(ledger.getRun(rec.runId).status, 'failed')
    // and it is served from the terminal cache, like any other finished run
    assert.equal(mgr.getRunSnapshot(rec.runId).run.status, 'failed')
  } finally {
    cleanup()
  }
})
