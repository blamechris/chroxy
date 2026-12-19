import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { BaseSession } from '../src/base-session.js'
import { addLogListener, removeLogListener } from '../src/logger.js'
import { SdkSession } from '../src/sdk-session.js'
import { GeminiSession } from '../src/gemini-session.js'
const footer = (decision='none', task='Continue tests (reviewer)') => `**Status:**\n- ✅ Verified\n- 🔄 none\n- ⛔ none\n- 🔶 DECISION: ${decision}\n\n**Next:** ⚪ IDLE — ${task}`
function h(Session=BaseSession) {
  const dir=mkdtempSync(join(tmpdir(), 'status-probe-'))
  const s=new Session({cwd:dir,skillsDir:dir,repoSkillsDir:null})
  if (Session===BaseSession) s.destroy=()=>{s._destroyPendingBackgroundShells();s.removeAllListeners()}
  const m=new SessionManager({skipPreflight:true,stateFilePath:dir+'/state.json'})
  m._sessions.set('s',{session:s,name:'Review',cwd:dir,provider:'claude-sdk',createdAt:Date.now()})
  m._wireSessionEvents('s',s)
  m.setDeclaredStatus('s',{state:'blocked',summary:'Keep',decision:'Keep'})
  return {s,m, saved: () => JSON.parse(readFileSync(join(dir, 'state.json'))).sessions[0], get status(){return m.getSession('s').declaredStatus},close(){m.destroyAll();rmSync(dir,{recursive:true,force:true})}}
}
const text = t=>({type:'assistant',message:{content:[{type:'text',text:t}]}})
const result=(extra={})=>({type:'result',subtype:'success',num_turns:1,total_cost_usd:0,duration_ms:1,usage:{},...extra})


for (const [severity,message] of [
  ['warning','Loop detected, stopping execution'],
  ['error','Maximum session turns exceeded'],
  ['warning','Agent execution blocked: policy denied'],
]) test(`Gemini ${message} then success must not clear decision`,()=>{
  const x=h(GeminiSession),ctx={messageId:'m',didStreamStart:false}
  try {
    for(const ev of [
      {type:'message',role:'assistant',content:footer(),delta:true},
      {type:'error',severity,message},
      {type:'result',status:'success',stats:{}}
    ]) x.s._processJsonlLine(ev,ctx)
    console.log('GEMINI OBSERVED', message, JSON.stringify(x.status))
    assert.equal(x.status.decision,'Keep')
  }finally{x.close()}
})
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}}
for(const [aSuccess,bSuccess] of [[true,false],[true,true],[false,true]]) test(`SDK old ${aSuccess ? 'success' : 'failure'} result cannot ${bSuccess?'consume':'apply'} successor candidate`,async()=>{
  const x=h(SdkSession),aGate=deferred(),bGate=deferred(),aSeen=deferred(),bSeen=deferred()
  let a,b,afterA
  try {
    x.s._processReady=true;x.s._fetchSupportedModels=()=>{}
    let count=0
    x.s._callQuery=()=>{
      const ordinal=++count
      const iterator=(async function*(){
        yield text(ordinal===1?'A ordinary output':footer(bSuccess?'Successor decision':'none'))
        ;(ordinal===1?aSeen:bSeen).resolve()
        await (ordinal===1?aGate:bGate).promise
        yield result((ordinal===1?aSuccess:bSuccess)?{}:{subtype:'error_during_execution',is_error:true})
      })()
      iterator.interrupt=async()=>{}
      return iterator
    }
    a=x.s.sendMessage('A');await aSeen.promise
    x.s._handleStreamStall(x.s._currentMessageId,false)
    assert.equal(x.status.decision,'Keep')
    b=x.s.sendMessage('B');await bSeen.promise
    aGate.resolve();await a
    afterA=x.status.decision
    console.log('SDK AFTER OLD RESULT',bSuccess,JSON.stringify(x.status))
    bGate.resolve();await b
    console.log('SDK AFTER SUCCESSOR',bSuccess,JSON.stringify(x.status))
    assert.equal(afterA,'Keep','superseded old success must not apply successor candidate')
    assert.equal(x.status.decision,bSuccess?'Successor decision':'Keep','old result must not consume valid successor candidate')
  }finally {aGate.resolve();bGate.resolve();await Promise.allSettled([a,b].filter(Boolean));x.close()}
})


test('Gemini terminal eligibility stays per-query, and harmless warning does not veto normal completion', () => {
  const x = h(GeminiSession)
  try {
    const stopped = { messageId: 'stopped' }
    x.s._processJsonlLine({ type: 'message', role: 'assistant', content: footer(), delta: true }, stopped)
    x.s._processJsonlLine({ type: 'error', severity: 'warning', message: 'Agent execution blocked: policy denied' }, stopped)
    x.s._processJsonlLine({ type: 'result', status: 'success', stats: {} }, stopped)
    assert.equal(x.status.decision, 'Keep')
    const next = { messageId: 'normal' }
    x.s._processJsonlLine({ type: 'message', role: 'assistant', content: footer('New choice'), delta: true }, next)
    x.s._processJsonlLine({ type: 'error', severity: 'warning', message: 'Transient retry recovered' }, next)
    x.s._processJsonlLine({ type: 'result', status: 'success', stats: {} }, next)
    assert.equal(x.status.decision, 'New choice', 'fresh context has no stale terminal flag')
  } finally { x.close() }
})

test('late old SDK assistant output and error cannot replace or discard a successor candidate', async () => {
  const x = h(SdkSession), releaseA = deferred(), releaseB = deferred(), aSeen = deferred(), bSeen = deferred()
  let a, b
  try {
    x.s._processReady = true
    x.s._fetchSupportedModels = () => {}
    let ordinal = 0
    x.s._callQuery = () => {
      const index = ++ordinal
      const iterator = (async function* () {
        yield text(index === 1 ? 'A starts' : footer('Successor choice'))
        ;(index === 1 ? aSeen : bSeen).resolve()
        await (index === 1 ? releaseA : releaseB).promise
        if (index === 1) {
          yield text(footer())
          throw new Error('Old query failed after successor output')
        }
        yield result()
      })()
      iterator.interrupt = async () => {}
      return iterator
    }
    a = x.s.sendMessage('A')
    await aSeen.promise
    x.s._handleStreamStall(x.s._currentMessageId, false)
    b = x.s.sendMessage('B')
    await bSeen.promise
    releaseA.resolve()
    await a
    assert.equal(x.status.decision, 'Keep')
    assert.equal(x.m.getSession('s')._pendingDeclaredStatus.decision, 'Successor choice')
    assert.equal(x.s._isBusy, true)
    releaseB.resolve()
    await b
    assert.equal(x.status.decision, 'Successor choice')
  } finally { releaseA.resolve(); releaseB.resolve(); await Promise.allSettled([a, b].filter(Boolean)); x.close() }
})

test('an old SDK result before successor output cannot commit the old candidate after the successor starts', async () => {
  const x = h(SdkSession), releaseA = deferred(), releaseBText = deferred(), releaseBResult = deferred(), aSeen = deferred(), bStarted = deferred(), bSeen = deferred()
  let a, b
  try {
    x.s._processReady = true
    x.s._fetchSupportedModels = () => {}
    let ordinal = 0
    x.s._callQuery = () => {
      const index = ++ordinal
      const iterator = (async function* () {
        if (index === 1) {
          yield text(footer())
          aSeen.resolve()
          await releaseA.promise
        } else {
          bStarted.resolve()
          await releaseBText.promise
          yield text(footer('Successor choice'))
          bSeen.resolve()
          await releaseBResult.promise
        }
        yield result()
      })()
      iterator.interrupt = async () => {}
      return iterator
    }
    a = x.s.sendMessage('A'); await aSeen.promise
    x.s._handleStreamStall(x.s._currentMessageId, false)
    b = x.s.sendMessage('B'); await bStarted.promise
    releaseA.resolve(); await a
    assert.equal(x.status.decision, 'Keep')
    assert.equal(x.m.getSession('s')._pendingDeclaredStatus, undefined)
    releaseBText.resolve(); await bSeen.promise
    assert.equal(x.status.decision, 'Keep')
    releaseBResult.resolve(); await b
    assert.equal(x.status.decision, 'Successor choice')
  } finally { releaseA.resolve(); releaseBText.resolve(); releaseBResult.resolve(); await Promise.allSettled([a, b].filter(Boolean)); x.close() }
})

for (const late of [false, true]) test(late
  ? 'SDK B finishes before A, then C bills only the next delta and all three turns count tokens'
  : 'SDK rechecks ownership after awaiting a context snapshot, preserving the successor busy state and accounting', async () => {
  const x = h(SdkSession), snapshotStarted = deferred(), releaseSnapshot = deferred(), bSeen = deferred(), releaseB = deferred()
  let a, b
  try {
    x.s._processReady = true
    x.s._fetchSupportedModels = () => {}
    let queries = 0, snapshots = 0
    x.s._getContextUsageSnapshot = async () => {
      if (++snapshots === 1) { snapshotStarted.resolve(); await releaseSnapshot.promise }
      return null
    }
    x.s._callQuery = () => {
      const index = ++queries
      const iterator = (async function* () {
        yield text(index === 1 ? 'A completes' : footer('Successor choice'))
        if (index === 2) { bSeen.resolve(); await releaseB.promise }
        yield result({ session_id: 'conversation', total_cost_usd: index / 100, usage: { input_tokens: index } })
      })()
      iterator.interrupt = async () => {}
      return iterator
    }
    a = x.s.sendMessage('A'); await snapshotStarted.promise
    x.s._handleHardTimeout(x.s._currentMessageId, false)
    b = x.s.sendMessage('B'); await bSeen.promise
    if (late) {
      releaseB.resolve(); await b
      releaseSnapshot.resolve(); await a
      assert.equal(x.status.decision, 'Successor choice')
      const entry = x.m.getSession('s')
      assert.equal(entry.cumulativeUsage.costApproximate, true)
      assert.equal(entry.lastReportedCost, 0.02)
      assert.equal(x.m.getSessionCost('s'), 0.02)
      await x.s.sendMessage('C')
      assert.equal(entry.cumulativeUsage.turnsBilled, 3)
      assert.equal(entry.cumulativeUsage.inputTokens, 6)
      assert.equal(entry.cumulativeUsage.costUsd, 0.03)
      assert.equal(x.m.getSessionCost('s'), 0.03)
      return
    }
    releaseSnapshot.resolve(); await a
    assert.equal(x.m.getSessionCost('s'), 0)
    assert.equal(x.m.getSession('s').cumulativeUsage.costApproximate, true)
    assert.equal(x.s._isBusy, true, 'an old finish must not clear the successor after an await')
    assert.equal(x.status.decision, 'Keep')
    assert.equal(x.m.getSession('s')._pendingDeclaredStatus.decision, 'Successor choice')
    releaseB.resolve(); await b
    assert.equal(x.status.decision, 'Successor choice')
    assert.equal(x.m.getSession('s').cumulativeUsage.turnsBilled, 2, 'old accounting result remains recorded')
    // Both turns count, while 0.02 is the SDK's running cost total (#9827).
    assert.equal(x.m.getSession('s').cumulativeUsage.costUsd, 0.02)
  } finally { releaseSnapshot.resolve(); releaseB.resolve(); await Promise.allSettled([a, b].filter(Boolean)); x.close() }
})

// Pin the advertised class, but use the real SDK init and observed-credential
// correction. No host login or credential lookup is needed.
class CreditSdkSession extends SdkSession {
  static resolveAuth() { return { billingClass: 'programmatic-credit' } }
}

for (const order of ['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA']) {
  test(`only C owns cost when superseded SDK results arrive in order ${order}`, { timeout: 5000 }, async () => {
    const x = h(CreditSdkSession)
    const started = [deferred(), deferred(), deferred()]
    const gates = [deferred(), deferred(), deferred()]
    const turns = []
    const warnings = [], updates = [], delivered = []
    const listen = e => {
      if (e.level === 'warn' && /superseded/i.test(e.message) && /approximate/i.test(e.message)) warnings.push(e)
    }
    addLogListener(listen)
    try {
      x.s._processReady = true
      x.s._fetchSupportedModels = () => {}
      const entry = x.m.getSession('s')
      entry.agentConnection = { provenance: { source: 'legacy' } }
      x.m.on('session_event', ({ event, data }) => {
        if (event === 'session_usage') updates.push(data.cumulativeUsage)
        if (event === 'result' && data.usage) delivered.push([data.sessionId, data.cost])
      })
      let ordinal = 0
      x.s._callQuery = () => {
        const i = ordinal++
        const iterator = (async function* () {
          yield { type: 'system', subtype: 'init', session_id: ['x', 'y', 'x', 'x'][i], apiKeySource: 'oauth' }
          if (i < 3) { started[i].resolve(); await gates[i].promise }
          yield result({ total_cost_usd: [5, 1, 6, 7][i], usage: { input_tokens: 2 ** i } })
        })()
        iterator.interrupt = async () => {}
        return iterator
      }
      for (const [i, name] of [...'ABC'].entries()) {
        turns.push(x.s.sendMessage(name))
        await started[i].promise
        if (i < 2) x.s._handleHardTimeout(x.s._currentMessageId, false)
      }
      let tokens = 0, approximate = false
      for (const name of order) {
        const i = 'ABC'.indexOf(name)
        const before = [entry.lastReportedCost, entry.lastReportedCostSessionId]
        gates[i].resolve()
        await turns[i]
        tokens += 2 ** i
        if (name !== 'C') {
          approximate = true
          assert.deepEqual([entry.lastReportedCost, entry.lastReportedCostSessionId], before)
        }
        assert.deepEqual(delivered.at(-1), [i === 1 ? 'y' : 'x', i === 2 ? 6 : 0])
        assert.equal(x.s.resumeSessionId, 'x')
        assert.equal(updates.at(-1).inputTokens, tokens)
        assert.equal(updates.at(-1).turnsBilled, delivered.length)
        assert.equal(updates.at(-1).costApproximate, approximate || undefined)
        assert.equal(x.saved().cumulativeUsage.costApproximate, approximate || undefined)
      }
      assert.equal(entry.lastReportedCost, 6)
      assert.equal(entry.lastReportedCostSessionId, 'x')
      await x.s.sendMessage('D')
      assert.equal(warnings.length, 2, 'warn once per superseded result')
      assert.equal(x.m.getSessionCost('s'), 7)
      assert.equal(x.m.getMonthlyBudgetStatus().spentUsd, 7)
      assert.equal(entry.cumulativeUsage.costUsd, 7)
      assert.equal(entry.cumulativeUsage.turnsBilled, 4)
      assert.equal(entry.cumulativeUsage.inputTokens, 15)
      assert.equal(x.m.listSessions()[0].cumulativeUsage.costApproximate, true)
    } finally {
      removeLogListener(listen)
      for (const gate of gates) gate.resolve()
      await Promise.allSettled(turns)
      x.close()
    }
  })
}

for (const [aSource, bSource] of [['user', 'oauth'], ['oauth', 'user']]) {
  test(`superseded ${aSource} result cannot charge the monthly meter under ${bSource}`, { timeout: 5000 }, async () => {
    const x = h(CreditSdkSession), waiting = deferred(), release = deferred()
    let a
    try {
      x.s._processReady = true
      x.s._fetchSupportedModels = () => {}
      x.m.getSession('s').agentConnection = { provenance: { source: 'legacy' } }
      let ordinal = 0
      x.s._getContextUsageSnapshot = async () => {
        if (ordinal === 1) { waiting.resolve(); await release.promise }
        return null
      }
      x.s._callQuery = () => {
        const i = ++ordinal
        const iterator = (async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'conv-' + i, apiKeySource: i === 1 ? aSource : bSource }
          yield result({ total_cost_usd: i, usage: { input_tokens: i } })
        })()
        iterator.interrupt = async () => {}
        return iterator
      }
      a = x.s.sendMessage('A')
      await waiting.promise
      assert.equal(x.s.observedApiKeySource, aSource)
      x.s._handleHardTimeout(x.s._currentMessageId, false)
      await x.s.sendMessage('B')
      assert.equal(x.s.observedApiKeySource, bSource)
      const before = x.m.getMonthlyBudgetStatus()
      assert.equal(before.spentUsd, bSource === 'oauth' ? 2 : 0)
      assert.equal(before.turnsBilled, bSource === 'oauth' ? 1 : 0)
      release.resolve()
      await a
      assert.deepEqual(x.m.getMonthlyBudgetStatus(), before)
      assert.equal(x.m.getSessionCost('s'), 2)
      assert.equal(x.m.getSession('s').cumulativeUsage.turnsBilled, 2)
      assert.equal(x.m.getSession('s').cumulativeUsage.inputTokens, 3)
    } finally { release.resolve(); await Promise.allSettled([a]); x.close() }
  })
}

for (const [aSource, bSource] of [['user', 'oauth'], ['oauth', 'user'], ['oauth', 'oauth']]) {
  const orders = ['A', 'B']
  if (aSource === 'user') orders.push('unrelated conversation')
  for (const first of orders) {
    const detour = first === 'unrelated conversation'
    test(`shared conversation ${aSource} to ${bSource}, ${first} first, skips ambiguous monthly spend`, { timeout: 5000 }, async () => {
      // Equal source labels can still span a change of billing class.
      let turn
      class SwitchingSession extends CreditSdkSession {
        static resolveAuth() {
          return aSource === bSource && turn?.name === 'A' ? { billingClass: 'subscription' } : super.resolveAuth()
        }
      }
      const x = h(SwitchingSession)
      const seen = { A: deferred(), B: deferred() }
      const release = { A: deferred(), B: deferred() }
      function send(name, cost, source, conversation = 'shared') {
        turn = { name, cost, source, conversation }
        return x.s.sendMessage(name)
      }
      let a, b
      try {
        x.s._processReady = true
        x.s._fetchSupportedModels = () => {}
        x.m.getSession('s').agentConnection = { provenance: { source: 'legacy' } }
        x.s._getContextUsageSnapshot = async () => {
          const { name } = turn
          if (seen[name]) { seen[name].resolve(); await release[name].promise }
          return null
        }
        x.s._callQuery = () => {
          const { cost, source, conversation } = turn
          const iterator = (async function* () {
            yield { type: 'system', subtype: 'init', session_id: conversation, apiKeySource: source }
            yield result({ total_cost_usd: cost, usage: { input_tokens: 1 } })
          })()
          iterator.interrupt = async () => {}
          return iterator
        }
        await send('baseline', 2, aSource)
        const before = x.m.getMonthlyBudgetStatus()
        assert.equal(before.spentUsd, aSource === 'oauth' ? 2 : 0)
        a = send('A', 5, aSource)
        await seen.A.promise
        x.s._handleHardTimeout(x.s._currentMessageId, false)
        if (detour) await send('unrelated', 1, 'user', 'other')
        b = send('B', 6, bSource)
        await seen.B.promise
        if (first === 'A') { release.A.resolve(); await a }
        release.B.resolve()
        await b
        // Only $1 belongs to B. Withhold the entire increase even if A
        // has already delivered its zero-cost result.
        assert.deepEqual(x.m.getMonthlyBudgetStatus(), before)
        assert.equal(x.saved().cumulativeUsage.costApproximate, true)
        assert.equal(x.m.getSessionCost('s'), detour ? 9 : 6)
        release.A.resolve()
        await a
        assert.deepEqual(x.m.getMonthlyBudgetStatus(), before)
        assert.equal(x.saved().lastReportedCost, 6)
        assert.equal(x.saved().cumulativeUsage.turnsBilled, detour ? 4 : 3)
        assert.equal(x.saved().cumulativeUsage.inputTokens, detour ? 4 : 3)
        await send('next ordered turn', 7, bSource)
        assert.equal(x.m.getSessionCost('s'), detour ? 10 : 7)
        assert.equal(x.m.getMonthlyBudgetStatus().spentUsd, before.spentUsd + (bSource === 'oauth' ? 1 : 0))
      } finally {
        for (const gate of Object.values(release)) gate.resolve()
        await Promise.allSettled([a, b])
        x.close()
      }
    })
  }
}

test('a superseded price first observed during B’s context snapshot can still be in C’s increase', { timeout: 5000 }, async () => {
  const x = h(CreditSdkSession)
  const started = deferred(), finishA = deferred(), sampled = deferred(), finishB = deferred()
  let a, b
  try {
    x.s._processReady = true
    x.s._fetchSupportedModels = () => {}
    x.m.getSession('s').agentConnection = { provenance: { source: 'legacy' } }
    let index = 0, sampling = false
    x.s._getContextUsageSnapshot = async () => {
      if (!sampling) { sampling = true; sampled.resolve(); await finishB.promise }
      return null
    }
    x.s._callQuery = () => {
      const i = index++
      const iterator = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'shared', apiKeySource: i === 0 ? 'user' : 'oauth' }
        if (i === 0) { started.resolve(); await finishA.promise }
        yield result({ total_cost_usd: [5, 2, 6, 7][i] })
      })()
      iterator.interrupt = async () => {}
      return iterator
    }
    a = x.s.sendMessage('A')
    await started.promise
    x.s._handleHardTimeout(x.s._currentMessageId, false)
    b = x.s.sendMessage('B')
    await sampled.promise
    finishA.resolve()
    await a
    finishB.resolve()
    await b
    assert.equal(x.m.getMonthlyBudgetStatus().spentUsd, 0)
    await x.s.sendMessage('C')
    assert.equal(x.m.getSessionCost('s'), 6)
    assert.equal(x.m.getMonthlyBudgetStatus().spentUsd, 0)
    await x.s.sendMessage('D')
    assert.equal(x.m.getMonthlyBudgetStatus().spentUsd, 1)
  } finally {
    finishA.resolve()
    finishB.resolve()
    await Promise.allSettled([a, b])
    x.close()
  }
})

test('late SDK init belongs only to A after B is priced and cannot redirect the next resume', { timeout: 5000 }, async () => {
  const x = h(SdkSession), waiting = deferred(), release = deferred()
  let a
  try {
    x.s._processReady = true
    x.s._fetchSupportedModels = () => {}
    const ready = [], results = []
    x.s.on('ready', data => ready.push(data.sessionId))
    x.s.on('result', data => results.push(data.sessionId))
    let ordinal = 0
    x.s._callQuery = () => {
      const index = ++ordinal
      const iterator = (async function* () {
        if (index === 1) { waiting.resolve(); await release.promise }
        if (index < 3) yield { type: 'system', subtype: 'init', session_id: index === 1 ? 'A' : 'B' }
        yield result({ total_cost_usd: index, usage: { input_tokens: index } })
      })()
      iterator.interrupt = async () => {}
      return iterator
    }
    a = x.s.sendMessage('A')
    await waiting.promise
    x.s._handleHardTimeout(x.s._currentMessageId, false)
    await x.s.sendMessage('B')
    assert.equal(x.m.getSessionCost('s'), 2)
    release.resolve()
    await a
    assert.deepEqual(ready, ['B'])
    assert.equal(x.s.resumeSessionId, 'B')
    assert.equal(x.s._sessionId, 'B')
    assert.equal(x.m.getSession('s').lastReportedCost, 2)
    assert.equal(x.m.getSession('s').lastReportedCostSessionId, 'B')
    await x.s.sendMessage('C')
    assert.deepEqual(results, ['B', 'A', 'B'])
    assert.equal(x.m.getSessionCost('s'), 3, 'only the current conversation contributes cost')
    assert.equal(x.m.getSession('s').cumulativeUsage.costApproximate, true)
    assert.equal(x.m.getSession('s').cumulativeUsage.inputTokens, 6)
    assert.equal(x.m.getSession('s').cumulativeUsage.turnsBilled, 3)
  } finally { release.resolve(); await Promise.allSettled([a]); x.close() }
})
