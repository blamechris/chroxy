import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conversationHandlers } from '../src/handlers/conversation-handlers.js'
import { makeSessionIndexCtx, nsCtx } from './test-helpers.js'
import { registerProvider } from '../src/providers.js'
import { SdkSession } from '../src/sdk-session.js'
import { SessionManager } from '../src/session-manager.js'

class BillingSession extends SdkSession {
  static resolveAuth() { return { ready: true, billingClass: advertised } }
  _fetchSupportedModels() {}
}
registerProvider('claude-sdk', BillingSession)

let dir, stateFilePath, manager, id, advertised
const session = () => manager.getSession(id).session
const saved = () => JSON.parse(readFileSync(stateFilePath, 'utf8')).sessions[0]
const gate = () => Promise.withResolvers()

function start(restore = false) {
  manager = new SessionManager({ providerType: 'claude-sdk', defaultCwd: dir, skipPreflight: true, stateFilePath })
  if (restore) manager.restoreState()
  else id = manager.createSession({ name: 'Billing', provider: 'claude-sdk', cwd: dir })
  assert.ok(session() instanceof BillingSession)
  // Resolve the billing class through the fixture, independent of host login.
  manager.getSession(id).agentConnection = { provenance: { source: 'legacy' } }
}

function restart() {
  manager.serializeState()
  manager.destroyAll()
  start(true)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sdk-conversation-billing-'))
  stateFilePath = join(dir, 'sessions.json')
  advertised = 'programmatic-credit'
  start()
})
afterEach(() => {
  manager.destroyAll()
  rmSync(dir, { recursive: true, force: true })
})

function send(source, total, { conversation = 'X', omitInit = false, beforeInit, afterInit, afterResult, result = {} } = {}) {
  const sdk = session()
  sdk._callQuery = () => {
    const iterator = (async function* () {
      if (beforeInit) await beforeInit()
      if (!omitInit) yield { type: 'system', subtype: 'init', session_id: conversation, apiKeySource: source }
      if (afterInit) await afterInit()
      yield {
        type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1,
        total_cost_usd: total, usage: { input_tokens: 3, output_tokens: 2 }, ...result,
      }
      if (afterResult) await afterResult()
    })()
    iterator.interrupt = async () => {}
    return iterator
  }
  return sdk.sendMessage('turn')
}

function check(cost, turns, monthly, approximate = true) {
  const usage = manager.getSession(id).cumulativeUsage
  assert.equal(manager.getSessionCost(id), cost)
  assert.equal(usage.costUsd, cost)
  assert.equal(usage.inputTokens, 3 * turns)
  assert.equal(usage.outputTokens, 2 * turns)
  assert.equal(usage.turnsBilled, turns)
  assert.equal(manager.getMonthlyBudgetStatus().spentUsd, monthly)
  assert.equal(usage.costApproximate === true, approximate)
  assert.deepEqual(saved().cumulativeUsage, usage)
}

for (const [first, second] of [['user', 'oauth'], ['oauth', 'user']]) {
  const initial = first === 'oauth' ? 2 : 0
  test(`ordered ${first} to ${second} stays ambiguous across restarts until a fresh conversation`, async () => {
    await send(first, 2)
    check(2, 1, initial, false)
    restart()
    await send(second, 5)
    check(5, 2, initial)
    restart()
    await send('oauth', 6)
    check(6, 3, initial)
    await send('oauth', 1)
    check(7, 4, initial)
    await send('oauth', 2, { conversation: 'Y' })
    check(9, 5, initial + 2)
    restart()
    await send('oauth', 3, { conversation: 'Y' })
    check(10, 6, initial + 3)
    // A return to X retains its own billing history.
    await send('oauth', 2)
    check(12, 7, initial + 3)
    assert.deepEqual(saved().billingByConversation.X, {
      source: first,
      billingClass: first === 'user' ? 'api-key' : 'programmatic-credit',
      monthlyAmbiguous: true,
    })
  })

  for (const early of [false, true]) {
    test(`overlapping ${first} to ${second}, ${early ? 'older' : 'newer'} result first, never resumes monthly spend on X`, { timeout: 5000 }, async () => {
      await send(first, 2)
      const aReady = gate(), finishA = gate(), bReady = gate(), finishB = gate()
      const a = send(first, 5, { afterInit: () => { aReady.resolve(); return finishA.promise } })
      await aReady.promise
      session()._handleHardTimeout(session()._currentMessageId, false)
      const b = send(second, 6, { afterInit: () => { bReady.resolve(); return finishB.promise } })
      try {
        await bReady.promise
        if (early) { finishA.resolve(); await a }
        finishB.resolve()
        await b
        finishA.resolve()
        await a
        check(6, 3, initial)
        assert.equal(saved().lastReportedCost, 6)
        await send('oauth', 7)
        check(7, 4, initial)
        await send('oauth', 8)
        check(8, 5, initial)
      } finally {
        finishA.resolve()
        finishB.resolve()
        await Promise.allSettled([a, b])
      }
    })
  }
}

test('a stable credit conversation bills only increases across restarts', async () => {
  await send('oauth', 2)
  restart()
  await send('oauth', 5)
  await send('oauth', 5)
  check(5, 3, 5, false)
})

test('a change of billing class while sampling context cannot charge the successor class', async () => {
  advertised = 'subscription'
  session()._getContextUsageSnapshot = async () => {
    advertised = 'programmatic-credit'
    return null
  }
  await send('oauth', 2)
  check(2, 1, 0)
  await send('oauth', 3)
  check(3, 2, 0)
})

test('missing init after a project key supplies no evidence of a billing switch', async () => {
  await send('project', 2)
  await send(null, 3, { omitInit: true })
  check(3, 2, 0, false)
  restart()
  await send(null, 4, { omitInit: true, result: { session_id: 'X' } })
  check(4, 3, 0, false)
  await send(null, 5)
  check(5, 4, 0, false)
  assert.equal(saved().billingByConversation.X.billingClass, 'api-key')
  assert.equal(saved().billingByConversation.X.monthlyAmbiguous, false)
  await send('oauth', 6)
  check(6, 5, 0)
})

test('SessionManager invalidates the billing record on receipt of resume_unknown', async () => {
  advertised = 'subscription'
  await send('oauth', 2)
  advertised = 'programmatic-credit'
  await send('oauth', 5)
  check(5, 2, 0)
  // Exercise the manager contract. CliSession produces this event. SdkSession does not.
  session().emit('error', { code: 'resume_unknown', attemptedResumeId: 'X', message: 'Resume rejected' })
  await send('oauth', 3)
  check(8, 3, 3)
})

for (const result of [{ apiKeySource: 'user' }, { billingClass: 'subscription' }]) {
  test(`a result-only change to ${Object.keys(result)[0]} stops monthly spend immediately`, async () => {
    await send('oauth', 1)
    await send('oauth', 3, { result })
    check(3, 2, 1)
    await send('oauth', 5)
    check(5, 3, 1)
  })
}

test('a superseded init can mark its conversation ambiguous before its result without emitting ready', { timeout: 5000 }, async () => {
  const started = gate(), init = gate(), initialized = gate(), finish = gate()
  const ready = []
  session().on('ready', data => ready.push(data.sessionId))
  const a = send('user', 3, {
    beforeInit: () => { started.resolve(); return init.promise },
    afterInit: () => { initialized.resolve(); return finish.promise },
  })
  try {
    await started.promise
    session()._handleHardTimeout(session()._currentMessageId, false)
    await send('oauth', 2)
    check(2, 1, 2, false)
    init.resolve()
    await initialized.promise
    assert.deepEqual(ready, ['X'])
    assert.equal(session().observedApiKeySource, 'oauth')
    assert.equal(manager.listSessions()[0].cumulativeUsage.costApproximate, true)
    await send('oauth', 4)
    finish.resolve()
    await a
    check(4, 3, 2)
    assert.equal(saved().lastReportedCost, 4)
  } finally {
    init.resolve()
    finish.resolve()
    await a
  }
})

test('an init without a priced result still establishes the first source across restart', { timeout: 5000 }, async () => {
  const started = gate(), never = gate()
  void send('user', 2, { afterInit: () => { started.resolve(); return never.promise } })
  await started.promise
  session()._handleHardTimeout(session()._currentMessageId, false)
  restart()
  await send('oauth', 4)
  check(4, 1, 0)
})

for (const initialized of [true, false]) {
  test(`an abandoned query ${initialized ? 'after' : 'before'} init never blocks a fresh conversation`, { timeout: 5000 }, async () => {
    const stalled = gate(), never = gate()
    const hang = () => { stalled.resolve(); return never.promise }
    // The generator stays suspended even through teardown. No timer, process
    // or file handle is tied to the unresolved promise.
    void send('user', 9, initialized ? { afterInit: hang } : { beforeInit: hang })
    await stalled.promise
    session()._handleHardTimeout(session()._currentMessageId, false)
    for (const total of [2, 3, 4]) await send('oauth', total)
    check(4, 3, initialized ? 0 : 4, initialized)
    await send('oauth', 2, { conversation: 'Y' })
    check(6, 4, initialized ? 2 : 6, initialized)
  })
}

for (const held of [false, true]) {
  test(`superseded result during ${held ? 'zero-turn hold' : 'context sampling'} stays excluded after clean restart`, { timeout: 5000 }, async () => {
    const started = gate(), finishA = gate(), waiting = gate(), finishB = gate()
    const a = send('user', 5, { afterInit: () => { started.resolve(); return finishA.promise } })
    await started.promise
    session()._handleHardTimeout(session()._currentMessageId, false)
    const pause = () => { waiting.resolve(); return finishB.promise }
    if (!held) session()._getContextUsageSnapshot = async () => {
      session()._getContextUsageSnapshot = async () => null
      await pause()
      return null
    }
    const b = send('oauth', 2, held ? { result: { num_turns: 0 }, afterResult: pause } : {})
    try {
      await waiting.promise
      finishA.resolve()
      await a
      assert.equal(manager.getSessionCost(id), 0)
      finishB.resolve()
      await b
      check(2, 2, 0)
      assert.equal(saved().lastReportedCost, 2)
      restart()
      await send('oauth', 6)
      check(6, 3, 0)
      await send('oauth', 7)
      check(7, 4, 0)
    } finally {
      finishA.resolve()
      finishB.resolve()
      await Promise.allSettled([a, b])
    }
  })
}

const conversation = '9846abcd-0000-4000-8000-000000009846'

async function takeOver() {
  const ws = new EventEmitter()
  ws.readyState = 1
  const client = { id: 'dashboard', activeSessionId: null, subscribedSessionIds: new Set() }
  const index = makeSessionIndexCtx()
  index.clientManager.clients.set(ws, client)
  const sent = []
  const ctx = nsCtx({
    ...index,
    sessionManager: manager,
    config: { homeOverride: dir },
    findLiveClaudeHolder: () => ({ state: 'free' }),
    transcriptSources: [{ provider: 'claude', projectsDir: join(dir, 'projects') }],
    send: (_ws, message) => sent.push(message),
    sendSessionInfo() {}, replayHistory() {}, broadcastSessionList() {}, broadcast() {}, broadcastToSession() {},
  })
  await conversationHandlers.resume_conversation(ws, client, {
    type: 'resume_conversation', provider: 'claude-sdk', cwd: dir, conversationId: conversation.toUpperCase(),
  }, ctx)
  const switched = sent.find(m => m.type === 'session_switched')
  assert.ok(switched, sent.find(m => m.type === 'session_error')?.message)
  assert.notEqual(switched.sessionId, id)
  id = switched.sessionId
  manager.getSession(id).agentConnection = { provenance: { source: 'legacy' } }
  assert.equal(session().resumeSessionId, conversation)
}

for (const [kind, first, oldMonthly, newCost, newMonthly] of [
  ['ambiguous', 'user', 0, 1, 0],
  ['stable credit', 'oauth', 5, 1, 6],
  ['first switch on takeover', 'user', 0, 1, 0],
  ['unknown', 'oauth', 5, 6, 11],
]) {
  test(`resume_conversation preserves accounting without replaying spend (${kind})`, async () => {
    const previous = kind === 'unknown' ? 'different' : conversation
    await send(first, 2, { conversation: previous })
    await send(kind === 'first switch on takeover' ? 'user' : 'oauth', 5, { conversation: previous })
    check(5, 2, oldMonthly, kind === 'ambiguous')
    manager.destroySession(id)
    await manager.whenArchiveIdle()
    assert.equal(manager.listArchivedSessions().sessions.length, 1)
    await takeOver()
    assert.equal(manager.getSessionCost(id), 0)
    assert.equal(manager.getSession(id).cumulativeUsage.turnsBilled, 0)
    assert.equal(manager.getSession(id).cumulativeUsage.costApproximate === true, kind === 'ambiguous')
    assert.equal(manager.getMonthlyBudgetStatus().spentUsd, oldMonthly)
    await send('oauth', 6, { conversation })
    check(newCost, 1, newMonthly, first === 'user')
    assert.equal(saved().lastReportedCost, 6)
    assert.equal(saved().lastReportedCostSessionId, conversation)
    if (kind !== 'unknown') assert.equal(saved().billingByConversation[conversation].source, first)
  })
}

test('takeover ignores a price and billing record belonging to another provider conversation', async () => {
  await send('user', 2)
  await send('oauth', 5)
  // The resume locator can advance before the replacement earns a price.
  session()._sdkSessionId = conversation
  manager.destroySession(id)
  await manager.whenArchiveIdle()
  await takeOver()
  await send('oauth', 6, { conversation })
  check(6, 1, 6, false)
  assert.equal(saved().billingByConversation.X, undefined)
})

test('takeover finds matching accounting after the archived resume locator has moved on', async () => {
  await send('user', 2, { conversation })
  await send('oauth', 5, { conversation })
  session()._sdkSessionId = 'replacement'
  manager.destroySession(id)
  await manager.whenArchiveIdle()
  manager.destroyAll()
  manager = new SessionManager({ providerType: 'claude-sdk', defaultCwd: dir, skipPreflight: true, stateFilePath })
  assert.equal(JSON.stringify(manager.listArchivedSessions()).includes(conversation), false)
  await takeOver()
  check(0, 0, 0)
  await send('oauth', 6, { conversation })
  check(1, 1, 0)
})

test('takeover preserves a retained billing decision even when its former session now owns another ID', async () => {
  await send('user', 2, { conversation })
  await send('oauth', 5, { conversation })
  await send('oauth', 1, { conversation: 'another' })
  const former = id
  await takeOver()
  await send('oauth', 6, { conversation })
  // No price for this ID remains, but its exclusion is still known.
  assert.equal(manager.getSessionCost(id), 6)
  assert.equal(manager.getMonthlyBudgetStatus().spentUsd, 1)
  assert.equal(manager.getSession(id).cumulativeUsage.costApproximate, true)
  assert.equal(manager.getSession(former).session.resumeSessionId, 'another')
})

test('an older stable archive cannot undo a switch retained by a later session', async () => {
  await send('oauth', 2, { conversation })
  manager.destroySession(id)
  await manager.whenArchiveIdle()
  await takeOver()
  await send('user', 5, { conversation })
  await send('oauth', 1, { conversation: 'another' })
  await takeOver()
  await send('oauth', 6, { conversation })
  assert.equal(manager.getSessionCost(id), 4)
  assert.equal(manager.getMonthlyBudgetStatus().spentUsd, 3)
  assert.equal(manager.getSession(id).cumulativeUsage.costApproximate, true)
})
