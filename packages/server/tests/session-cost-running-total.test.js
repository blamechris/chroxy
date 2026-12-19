import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

class CostSession extends EventEmitter {
  constructor(opts = {}) {
    super()
    this.resumeSessionId = opts.resumeSessionId || 'conversation-1'
    this.isRunning = false
    this.model = 'test-model'
  }
  start() {}
  destroy() {}
  sendMessage() {}
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
}
CostSession.capabilities = { resume: true }
declareUnknownCustomization(CostSession)
registerProvider('claude-sdk', CostSession)

describe('Claude running cost totals (#9827)', () => {
  let dir
  let managers
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-running-cost-'))
    managers = []
  })
  afterEach(() => {
    for (const mgr of managers) mgr.destroyAll()
    rmSync(dir, { recursive: true, force: true })
  })

  function manager(costBudget = 5) {
    const mgr = new SessionManager({
      skipPreflight: true,
      providerType: 'claude-sdk',
      defaultCwd: process.cwd(),
      costBudget,
      costThresholdUsd: 4,
      billing: { monthlyCreditBudgetUsd: 5 },
      stateFilePath: join(dir, 'sessions.json'),
    })
    // Exercise the monthly-credit consumer regardless of the host's auth/era.
    mgr._billingClassFromObservedCredential = () => 'programmatic-credit'
    managers.push(mgr)
    return mgr
  }

  function turn(mgr, id, cost, event = 'result') {
    mgr.getSession(id).session.emit(event, {
      cost,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 },
    })
  }

  it('adds 1, 2, 3 as three dollars across every accumulated-cost reader', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Cost' })
    const events = []
    mgr.on('session_event', (e) => events.push(e))
    for (const cost of [1, 2, 3]) turn(mgr, id, cost)

    assert.equal(mgr.getSessionCost(id), 3)
    assert.equal(mgr.getTotalCost(), 3)
    assert.equal(mgr.isBudgetPaused(id), false)
    assert.equal(mgr.getSession(id).costThresholdNotified, undefined)
    assert.deepEqual(events.filter(e => e.event === 'cost_update').map(e => e.data.sessionCost), [1, 2, 3])
    assert.deepEqual(events.filter(e => e.event === 'session_usage').map(e => e.data.cumulativeUsage.costUsd), [1, 2, 3])
    assert.deepEqual(events.filter(e => e.event === 'result').map(e => e.data.cost), [1, 1, 1], 'turn consumers receive deltas too')
    assert.equal(events.some(e => ['budget_warning', 'budget_exceeded', 'session_cost_threshold_crossed'].includes(e.event)), false)
    assert.deepEqual(mgr.listSessions()[0].cumulativeUsage, {
      inputTokens: 30, outputTokens: 15, cacheReadTokens: 6,
      cacheCreationTokens: 3, costUsd: 3, turnsBilled: 3,
    })
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 3)
    assert.equal(JSON.parse(readFileSync(join(dir, 'monthly-budget-state.json'))).spentUsd, 3)

    turn(mgr, id, 5)
    assert.equal(mgr.isBudgetPaused(id), true)
    assert.equal(events.filter(e => e.event === 'session_cost_threshold_crossed').length, 1)
  })

  it('starts a new segment on a decrease and ignores missing/nonfinite totals', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Reset' })
    for (const cost of [1, 3, null, NaN, Infinity, undefined, 0, 0.5, 1, 1]) turn(mgr, id, cost)
    assert.equal(mgr.getSessionCost(id), 4)
    assert.equal(mgr.getSession(id).cumulativeUsage.costUsd, 4)
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 4)
  })

  for (const first of [0.5, 1, 2]) {
    it(`charges a fresh conversation's full first $${first} after restart`, () => {
      let mgr = manager()
      const id = mgr.createSession({ name: 'New conversation' })
      mgr.getSession(id).session.emit('result', { sessionId: 'conversation-1', cost: 1 })
      // The resume locator can change before the new conversation is priced.
      mgr.getSession(id).session.resumeSessionId = 'conversation-2'
      mgr.serializeState()
      mgr.destroyAll()
      mgr = manager()
      mgr.restoreState()
      const session = mgr.getSession(id).session
      session.emit('result', { sessionId: 'conversation-2', cost: first })
      session.emit('result', { sessionId: 'conversation-2', cost: first + 0.25 })
      assert.equal(mgr.getSessionCost(id), 1 + first + 0.25)
      assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 1 + first + 0.25)
      assert.equal(mgr.serializeState().sessions[0].lastReportedCostSessionId, 'conversation-2')
    })
  }

  it('drops the CLI baseline on resume rejection even before a priced result identifies the new conversation', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Rejected resume' })
    const entry = mgr.getSession(id)
    entry.provider = 'claude-cli'
    turn(mgr, id, 1)
    entry.session.resumeSessionId = null
    entry.session.emit('error', { code: 'resume_unknown', attemptedResumeId: 'conversation-1' })
    assert.equal(mgr.serializeState().sessions[0].lastReportedCost, null)
    entry.session.resumeSessionId = 'conversation-2'
    entry.session.emit('ready', { sessionId: 'conversation-2' })
    turn(mgr, id, 2)
    assert.equal(mgr.getSessionCost(id), 3)
  })

  it('uses the result identity over a lagging resume locator until a new init confirms a change', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Provider identity' })
    const session = mgr.getSession(id).session
    session.emit('result', { sessionId: 'current', cost: 1 })
    session.emit('error', { message: 'helper warning', recoverable: true })
    session.emit('result', { sessionId: 'current', cost: 2 })
    assert.equal(mgr.getSessionCost(id), 2)
    session.emit('ready', { sessionId: 'replacement' })
    assert.equal(mgr.serializeState().sessions[0].lastReportedCost, null)
    session.emit('result', { sessionId: 'replacement', cost: 2 })
    assert.equal(mgr.getSessionCost(id), 4)
  })

  it('retains the higher baseline across a one-step floating-point decrease', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Rounding' })
    turn(mgr, id, 0.1 + 0.2)
    turn(mgr, id, 0.3)
    assert.equal(mgr.getSessionCost(id), 0.1 + 0.2)
    assert.equal(mgr.getSession(id).lastReportedCost, 0.1 + 0.2)
    turn(mgr, id, 0.299999999)
    assert.equal(mgr.getSessionCost(id), 0.1 + 0.2 + 0.299999999, 'a genuine small decrease resets')
  })

  it('rebuilds the archived budget without carrying a resume or replaying monthly spend', async () => {
    const mgr = manager()
    mgr._claudeTranscriptExists = () => true
    const id = mgr.createSession({ name: 'Archived' })
    async function reopen() {
      mgr.destroySession(id)
      await mgr.whenArchiveIdle()
      assert.equal(mgr.getSessionCost(id), 0)
      const row = mgr.listArchivedSessions().sessions.find(r => r.sessionId === id)
      assert.ok(row)
      const restored = await mgr.restoreArchivedSession(row.archiveId, 'native')
      assert.equal(restored.ok, true, restored.message)
      assert.equal(restored.sessionId, id)
    }
    turn(mgr, id, 4)
    await reopen()
    const saved = JSON.parse(readFileSync(join(dir, 'sessions.json')))
    assert.equal(saved.costs[id], 4)
    assert.ok(saved.budgetWarned.includes(id))
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 4)
    turn(mgr, id, 5)
    assert.equal(mgr.getSessionCost(id), 5)
    assert.equal(mgr.getSession(id).cumulativeUsage.costUsd, 5)
    assert.equal(mgr.isBudgetPaused(id), true)
    await reopen()
    assert.equal(mgr.isBudgetPaused(id), true)
    mgr.resumeBudget(id)
    await reopen()
    assert.equal(mgr.isBudgetPaused(id), true, 'archive restore requires a new resume')
    mgr.resumeBudget(id)
    turn(mgr, id, 6)
    assert.equal(mgr.isBudgetPaused(id), false)
    assert.equal(mgr.getSessionCost(id), 6)
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 6)
  })

  for (const { name, limit, override, warned, paused } of [
    { name: 'unchanged after override', limit: 5, override: true, warned: true, paused: true },
    { name: 'raised after override', limit: 10, override: true, warned: false, paused: false },
    { name: 'raised while paused', limit: 6, override: false, warned: true, paused: false },
    { name: 'lowered after override', limit: 4, override: true, warned: true, paused: true },
    { name: 'removed while paused', limit: null, override: false, warned: false, paused: false },
  ]) {
    it(`re-evaluates the native archive budget when the cap is ${name}`, async () => {
      let mgr = manager()
      const id = mgr.createSession({ name: 'Changed budget' })
      turn(mgr, id, 4)
      turn(mgr, id, 5)
      assert.equal(mgr.isBudgetPaused(id), true)
      if (override) mgr.resumeBudget(id)
      // A live restart preserves the original latches even if the cap changed.
      // Closing afterwards must not stamp those latches with the new limit.
      mgr.serializeState()
      mgr.destroyAll()
      mgr = manager(limit)
      mgr.restoreState()
      assert.equal(mgr.isBudgetPaused(id), !override)
      mgr.destroySession(id)
      await mgr.whenArchiveIdle()
      mgr.destroyAll()

      mgr = manager(limit)
      mgr._claudeTranscriptExists = () => true
      const [row] = mgr.listArchivedSessions().sessions
      const { saved: archived } = await mgr._sessionArchive.getSaved(row.archiveId)
      assert.deepEqual(archived.sessionBudget, { cost: 5 })
      const restored = await mgr.restoreArchivedSession(row.archiveId, 'native')
      assert.equal(restored.ok, true, restored.message)
      assert.equal(mgr.getSessionCost(id), 5)
      assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 5)
      assert.equal(mgr.isBudgetPaused(id), paused)
      const saved = JSON.parse(readFileSync(join(dir, 'sessions.json')))
      assert.equal(saved.budgetWarned.includes(id), warned)
      assert.equal(saved.budgetExceeded.includes(id), paused)
      assert.equal(saved.budgetPaused.includes(id), paused)
      if (limit === 10) {
        const events = []
        mgr.on('session_event', ({ event }) => events.push(event))
        turn(mgr, id, 8)
        turn(mgr, id, 10)
        assert.deepEqual(events.filter(e => e.startsWith('budget_')), ['budget_warning', 'budget_exceeded'])
        assert.equal(mgr.isBudgetPaused(id), true)
      }
    })
  }

  it('reports the ten-turn issue example as $18.76', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Ten turns' })
    for (const cost of [4.85, 5.56, 6.06, 7.22, 10.35, 13.39, 15.26, 16.09, 18.25, 18.76]) turn(mgr, id, cost)
    assert.ok(Math.abs(mgr.getSessionCost(id) - 18.76) < 1e-9)
    assert.ok(Math.abs(mgr.getSession(id).cumulativeUsage.costUsd - 18.76) < 1e-9)
  })

  it('reconstructs the pause at the cap for an older archive with only usage', async () => {
    const mgr = manager()
    mgr._claudeTranscriptExists = () => true
    const id = mgr.createSession({ name: 'Old archive' })
    turn(mgr, id, 5)
    const saved = mgr.serializeState().sessions[0]
    delete saved.sessionBudget
    mgr.destroySession(id, { archive: false })
    mgr._sessionArchive.archiveOutcome(saved)
    const [row] = mgr.listArchivedSessions().sessions
    const restored = await mgr.restoreArchivedSession(row.archiveId, 'native')
    assert.equal(restored.ok, true, restored.message)
    assert.equal(mgr.getSessionCost(id), 5)
    assert.equal(mgr.isBudgetPaused(id), true)
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 5)
  })

  it('uses the same delta for usage-bearing error results', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Partial' })
    turn(mgr, id, 1)
    turn(mgr, id, 2, 'error')
    assert.equal(mgr.getSessionCost(id), 2)
    assert.equal(mgr.getSession(id).cumulativeUsage.costUsd, 2)
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 2)
  })

  it('keeps approximate cost visible after restart and later ordered results', () => {
    let mgr = manager()
    const id = mgr.createSession({ name: 'Approximate' })
    turn(mgr, id, 2)
    const state = mgr.serializeState()
    mgr.destroyAll()
    state.sessions[0].cumulativeUsage.costApproximate = true
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify(state))
    mgr = manager()
    mgr.restoreState()
    turn(mgr, id, 3)
    assert.equal(mgr.listSessions()[0].cumulativeUsage.costApproximate, true)
    assert.equal(mgr.getSessionCost(id), 3)
  })

  it('persists the baseline across daemon restarts, including a new lower segment', () => {
    let mgr = manager()
    const id = mgr.createSession({ name: 'Restored' })
    turn(mgr, id, 1)
    turn(mgr, id, 3)
    mgr.serializeState()
    mgr.destroyAll()
    for (const [cost, expected] of [[4, 4], [0.5, 4.5], [1, 5]]) {
      mgr = manager()
      mgr.restoreState()
      assert.ok(mgr.getSession(id), 'logical session restored')
      turn(mgr, id, cost)
      assert.equal(mgr.getSessionCost(id), expected)
      assert.equal(mgr.listSessions()[0].cumulativeUsage.costUsd, expected)
      assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, expected)
      mgr.serializeState()
      mgr.destroyAll()
    }
  })

  it('persists the baseline and totals together when a turn ends', (t) => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Terminal snapshot' })
    const session = mgr.getSession(id).session
    session.emit('turn_state', { active: true })
    turn(mgr, id, 1)
    session.emit('turn_state', { active: true })
    const writes = t.mock.method(mgr._persistence, 'serializeState')
    turn(mgr, id, 3)
    assert.equal(writes.mock.calls.at(-1)?.arguments[1]?.durable, true)
    // Read the immediate terminal-state flush, without a manual serialize or
    // graceful destroy that could mask an out-of-date persisted accumulator.
    const state = JSON.parse(readFileSync(join(dir, 'sessions.json')))
    assert.equal(state.sessions[0].lastReportedCost, 3)
    assert.equal(state.sessions[0].cumulativeUsage.costUsd, 3)
    assert.equal(state.costs[id], 3)
  })

  it('restores a pre-fix snapshot using its last raw running total without backfilling old spend', () => {
    let mgr = manager()
    const id = mgr.createSession({ name: 'Legacy snapshot' })
    turn(mgr, id, 1)
    turn(mgr, id, 3)
    const state = mgr.serializeState()
    mgr.destroyAll()
    delete state.sessions[0].lastReportedCost
    delete state.sessions[0].lastReportedCostSessionId
    state.sessions[0].history = [{ type: 'result', cost: 1 }, { type: 'result', cost: 3 }]
    state.sessions[0].cumulativeUsage.costUsd = 4
    state.costs[id] = 4
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify(state))
    const monthlyPath = join(dir, 'monthly-budget-state.json')
    const monthly = JSON.parse(readFileSync(monthlyPath))
    monthly.spentUsd = 4
    writeFileSync(monthlyPath, JSON.stringify(monthly))

    mgr = manager()
    mgr.restoreState()
    turn(mgr, id, 4)
    assert.equal(mgr.getSessionCost(id), 5, 'only the new dollar is added to the historical total')
    assert.equal(mgr.getSession(id).cumulativeUsage.costUsd, 5)
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 5, 'only the new dollar reaches monthly spend')
  })

  for (const [locator, replacementPrice] of [[null, null], ['replacement', null], ['replacement', 1]]) {
    it(`legacy recovery stops at the last rejection (locator ${locator}, replacement price ${replacementPrice})`, () => {
      let mgr = manager()
      const id = mgr.createSession({ name: 'Rejected legacy resume' })
      turn(mgr, id, 3)
      if (replacementPrice) turn(mgr, id, replacementPrice)
      const state = mgr.serializeState()
      mgr.destroyAll()
      const saved = state.sessions[0]
      delete saved.lastReportedCost
      delete saved.lastReportedCostSessionId
      saved.sdkSessionId = locator
      saved.history = [
        { type: 'result', cost: 3 },
        { type: 'message', messageType: 'error', code: 'resume_unknown', attemptedResumeId: 'conversation-1' },
        { type: 'result', cost: replacementPrice },
      ]
      writeFileSync(join(dir, 'sessions.json'), JSON.stringify(state))
      mgr = manager()
      mgr.restoreState()
      const entry = mgr.getSession(id)
      assert.equal(entry.lastReportedCost ?? null, replacementPrice)
      entry.session.resumeSessionId = 'replacement'
      entry.session.emit('ready', { sessionId: 'replacement' })
      turn(mgr, id, 4)
      assert.equal(mgr.getSessionCost(id), 7)
      assert.equal(entry.cumulativeUsage.costUsd, 7)
      assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 7)
      assert.equal(mgr.isBudgetPaused(id), true)
    })
  }

  it('charges the first total in full when legacy history evicted every priced result, then resumes differencing', () => {
    let mgr = manager()
    const id = mgr.createSession({ name: 'Evicted result' })
    turn(mgr, id, 3)
    const state = mgr.serializeState()
    mgr.destroyAll()
    delete state.sessions[0].lastReportedCost
    delete state.sessions[0].lastReportedCostSessionId
    state.sessions[0].history = [{ type: 'result', cost: null }]
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify(state))
    mgr = manager()
    mgr.restoreState()
    turn(mgr, id, 4)
    turn(mgr, id, 5)
    assert.equal(mgr.getSessionCost(id), 8)
    assert.equal(mgr.getSession(id).cumulativeUsage.costUsd, 8)
    assert.equal(mgr.getMonthlyBudgetStatus().spentUsd, 8)
  })

  for (const provider of ['claude-cli', 'docker-cli', 'docker-sdk', 'docker']) {
    it(`${provider} shares the Claude running-total contract`, () => {
      const mgr = manager()
      const id = mgr.createSession({ name: provider })
      mgr.getSession(id).provider = provider
      for (const cost of [1, 2, 3]) turn(mgr, id, cost)
      assert.equal(mgr.getSessionCost(id), 3)
      assert.equal(mgr.getSession(id).cumulativeUsage.costUsd, 3)
    })
  }

  for (const provider of ['codex', 'claude-byok', 'docker-byok', 'gemini', 'deepseek', 'ollama', 'custom-provider']) {
    it(`${provider} retains per-turn costs and signed credits`, () => {
      const mgr = manager()
      const id = mgr.createSession({ name: provider })
      mgr.getSession(id).provider = provider
      for (const cost of [1, 2, 3, -0.5]) turn(mgr, id, cost)
      assert.equal(mgr.getSessionCost(id), 5.5)
      assert.equal(mgr.getSession(id).cumulativeUsage.costUsd, 5.5)
    })
  }
})
