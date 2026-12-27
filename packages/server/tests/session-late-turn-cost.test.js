import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

class LateCostSession extends EventEmitter {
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
LateCostSession.capabilities = { resume: true }
declareUnknownCustomization(LateCostSession)
registerProvider('claude-sdk', LateCostSession)

describe('late_turn_cost: spend of a stalled turn whose provider result arrived late (#10059)', () => {
  let dir
  let mgr
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'chroxy-late-cost-'))
    mgr = new SessionManager({
      skipPreflight: true,
      providerType: 'claude-sdk',
      defaultCwd: process.cwd(),
      costBudget: 5,
      stateFilePath: join(dir, 'sessions.json'),
    })
  })
  afterEach(() => {
    mgr.destroyAll()
    rmSync(dir, { recursive: true, force: true })
  })

  it('counts the cost and tokens once, without a turn end, history entry or client result frame', () => {
    const id = mgr.createSession({ name: 'Late' })
    const session = mgr.getSession(id).session
    const events = []
    mgr.on('session_event', (e) => events.push(e))
    session.emit('late_turn_cost', {
      sessionId: 'conversation-1',
      cost: 0.42,
      usage: { input_tokens: 10, output_tokens: 5 },
    })
    assert.equal(mgr.getSessionCost(id), 0.42)
    assert.equal(mgr.getTotalCost(), 0.42)
    assert.equal(mgr.listSessions()[0].cumulativeUsage.inputTokens, 10)
    assert.equal(events.filter((e) => e.event === 'cost_update').length, 1)
    assert.equal(events.some((e) => e.event === 'result' || e.event === 'late_turn_cost'), false)
  })
})
