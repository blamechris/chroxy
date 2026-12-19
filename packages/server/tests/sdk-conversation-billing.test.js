import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

function send(source, total, { conversation = 'X', beforeInit, afterInit, afterResult, result = {} } = {}) {
  const sdk = session()
  sdk._callQuery = () => {
    const iterator = (async function* () {
      if (beforeInit) await beforeInit()
      yield { type: 'system', subtype: 'init', session_id: conversation, apiKeySource: source }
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

test('a billing class switch with the same source is sticky until resume rejection', async () => {
  advertised = 'subscription'
  await send('oauth', 2)
  advertised = 'programmatic-credit'
  await send('oauth', 5)
  check(5, 2, 0)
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
