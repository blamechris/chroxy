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
CostSession.capabilities = {}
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

  function manager() {
    const mgr = new SessionManager({
      skipPreflight: true,
      providerType: 'claude-sdk',
      defaultCwd: process.cwd(),
      costBudget: 5,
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

  it('reports the ten-turn issue example as $18.76', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Ten turns' })
    for (const cost of [4.85, 5.56, 6.06, 7.22, 10.35, 13.39, 15.26, 16.09, 18.25, 18.76]) turn(mgr, id, cost)
    assert.ok(Math.abs(mgr.getSessionCost(id) - 18.76) < 1e-9)
    assert.ok(Math.abs(mgr.getSession(id).cumulativeUsage.costUsd - 18.76) < 1e-9)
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

  it('persists the baseline and totals together when a turn ends', () => {
    const mgr = manager()
    const id = mgr.createSession({ name: 'Terminal snapshot' })
    const session = mgr.getSession(id).session
    session.emit('turn_state', { active: true })
    turn(mgr, id, 1)
    session.emit('turn_state', { active: true })
    turn(mgr, id, 3)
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
