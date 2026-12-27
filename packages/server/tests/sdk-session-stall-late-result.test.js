import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'

/**
 * #10059 — a stalled claude-sdk turn ends exactly once. `_handleStreamStall`
 * ends the turn with a synthetic result and aborts the query best-effort; if the
 * provider's own result wins that race, the turn must not end a second time.
 * A hard timeout emits no synthetic result, so a late result there still ends
 * the turn.
 */

let _tmp
function tmpStateFile() {
  if (!_tmp) _tmp = mkdtempSync(join(tmpdir(), 'sdk-stall-late-test-'))
  return join(_tmp, `state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}
after(() => {
  if (_tmp) rmSync(_tmp, { recursive: true, force: true })
})

async function until(cond, ms = 2000) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: condition not met before the deadline')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const init = { type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [] }
const textStart = { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } }
const textDelta = { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late' } } }
const toolStart = { type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_late', name: 'Bash', input: {} } } }
const providerResult = (cost) => ({ type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 10, output_tokens: 5 } })

/** Each query yields init, optionally streams text, waits on its gate, then yields its result. */
function harness(session, plans) {
  const h = { calls: 0, gates: [], options: [] }
  session._callQuery = (args) => {
    const plan = plans[h.calls] || {}
    const index = h.calls++
    h.options[index] = args?.options
    let release
    h.gates[index] = new Promise((r) => { release = r })
    h.gates[index].release = release
    const gen = (async function* () {
      yield init
      if (plan.stream) {
        yield { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } }
      }
      if (plan.script) {
        for (const item of plan.script) {
          if (item === 'GATE') await h.gates[index]
          else if (item && item.__throw) throw new Error('socket closed')
          else yield item
        }
        return
      }
      if (plan.hang) await h.gates[index]
      if (plan.throwAfterGate) throw new Error('socket closed')
      for (const m of plan.afterGate || []) yield m
      yield providerResult(plan.cost ?? 0.01)
    })()
    h.stopCalls = h.stopCalls || []
    return {
      [Symbol.asyncIterator]() { return gen },
      interrupt: async () => {},
      close: () => {},
      stopTask: async (taskId) => { h.stopCalls.push(taskId); if (plan.stopDelayMs) await new Promise((r) => setTimeout(r, plan.stopDelayMs)) },
      ...(plan.ctxDelayMs ? { getContextUsage: async () => { await new Promise((r) => setTimeout(r, plan.ctxDelayMs)); return { totalTokens: 1, maxTokens: 100 } } } : {}),
    }
  }
  return h
}

function capture(session) {
  const events = []
  for (const name of ['stream_start', 'stream_delta', 'tool_start', 'stream_end', 'result', 'error', 'agent_idle', 'late_turn_cost']) {
    session.on(name, (d) => events.push({ name, ...d }))
  }
  return events
}

const count = (events, name) => events.filter((e) => e.name === name).length

describe('a late provider result after a stalled turn (#10059)', () => {
  let session
  beforeEach(() => {
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile() })
    session._fetchSupportedModels = () => {}
  })
  afterEach(() => { session.destroy() })

  it('ends the turn once: no second stream_end or result, and the real cost is reported separately', async () => {
    const h = harness(session, [{ stream: true, hang: true, cost: 0.42 }])
    const events = capture(session)
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId && count(events, 'stream_start') === 1)
    session._handleStreamStall(session._currentMessageId, true)
    assert.equal(count(events, 'result'), 1, 'the synthetic stall result')
    assert.equal(count(events, 'stream_end'), 1)
    h.gates[0].release()
    await done
    await until(() => !session._isBusy)
    assert.equal(count(events, 'result'), 1, 'no second result for the same turn')
    assert.equal(count(events, 'stream_end'), 1, 'no second stream_end for the same turn')
    assert.equal(events.find((e) => e.name === 'result').interrupted, true)
    const late = events.filter((e) => e.name === 'late_turn_cost')
    assert.equal(late.length, 1, 'the billed spend is still reported, outside the turn end')
    assert.equal(late[0].cost, 0.42)
  })

  it('a new turn after the stall still gets its own result', async () => {
    const h = harness(session, [{ stream: true, hang: true }, { cost: 0.05 }])
    const events = capture(session)
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
    session._handleStreamStall(session._currentMessageId, true)
    const resultsAfterStall = count(events, 'result')
    await session.sendMessage('B')
    await until(() => !session._isBusy && count(events, 'result') === resultsAfterStall + 1)
    const real = events.filter((e) => e.name === 'result').at(-1)
    assert.equal(real.cost, 0.05)
    assert.notEqual(real.interrupted, true)
    h.gates[0].release()
    await aDone
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(count(events, 'result'), resultsAfterStall + 1, "A's late result adds no turn end beside B's")
  })

  it('a hard timeout emits no synthetic result, so the late result still ends the turn once', async () => {
    const h = harness(session, [{ stream: true, hang: true }])
    const events = capture(session)
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
    session._handleHardTimeout(session._currentMessageId, true)
    assert.equal(count(events, 'result'), 0, 'a hard timeout emits no result of its own')
    h.gates[0].release()
    await done
    await until(() => count(events, 'result') === 1)
    assert.equal(count(events, 'result'), 1)
    assert.equal(count(events, 'late_turn_cost'), 0)
  })

  const lateBuffered = [textStart, textDelta, toolStart]

  it('drops buffered output from the stalled query: no frame, no open stream, no orphan tool, not busy', async () => {
    const h = harness(session, [{ hang: true, afterGate: lateBuffered }])
    const events = capture(session)
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    session._handleStreamStall(session._currentMessageId, false)
    const before = events.length
    h.gates[0].release()
    await done
    await until(() => !session._isBusy)
    const after = events.slice(before).map((e) => e.name)
    assert.deepEqual(after.filter((n) => n !== 'late_turn_cost'), [], 'nothing from the stalled query reaches a client')
    assert.equal(count(events, 'result'), 1)
    assert.equal(session._inFlightToolStarts.size, 0)
    assert.equal(session._isBusy, false)
  })

  it("drops the stalled query's buffered output while a newer turn runs, leaving that turn untouched", async () => {
    const h = harness(session, [{ hang: true, afterGate: lateBuffered }, { stream: true, hang: true, cost: 0.07 }])
    const events = capture(session)
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    const aId = session._currentMessageId
    session._handleStreamStall(aId, false)
    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && count(events, 'stream_start') === 1)
    const bId = session._currentMessageId
    const before = events.length
    h.gates[0].release()
    await aDone
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(events.slice(before).filter((e) => e.name !== 'late_turn_cost'), [], "no frame from A's query")
    assert.equal(session._isBusy, true, "B is still busy")
    assert.equal(session._currentMessageId, bId)
    assert.equal(session._inFlightToolStarts.size, 0)
    const resultsBefore = count(events, 'result')
    h.gates[1].release()
    await bDone
    await until(() => !session._isBusy)
    assert.equal(count(events, 'result'), resultsBefore + 1, "B's own result")
    assert.equal(events.at(-1).messageId === aId, false)
  })

  it("keeps the marker for as long as the query lives: 17 later stalls do not evict the first turn's", async () => {
    const plans = Array.from({ length: 18 }, () => ({ stream: true, hang: true }))
    const h = harness(session, plans)
    const events = capture(session)
    const dones = []
    for (let i = 0; i < 17; i++) {
      dones.push(session.sendMessage(`T${i}`))
      await until(() => h.calls === i + 1 && session._currentMessageId)
      session._handleStreamStall(session._currentMessageId, true)
    }
    dones.push(session.sendMessage('C'))
    await until(() => h.calls === 18)
    const results = count(events, 'result')
    h.gates[0].release()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(count(events, 'result'), results, "the first turn's late result ends nothing during C")
    assert.equal(session._isBusy, true)
    for (const g of h.gates) g.release()
    await Promise.all(dones)
  })

  it('leaves no timer pending after a stall and a late result on an idle session', async () => {
    capture(session)
    const h = harness(session, [{ hang: true }])
    const done = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    session._handleStreamStall(session._currentMessageId, false)
    h.gates[0].release()
    await done
    await until(() => !session._isBusy)
    assert.equal(session._resultTimeout, null)
    assert.equal(session._hardTimeout, null)
    assert.equal(session._streamStallTimeout, null)
  })

  it('refuses a permission prompt from a stall-ended turn, with another turn running', async () => {
    const h = harness(session, [{ hang: true }, { stream: true, hang: true }])
    const events = []
    for (const n of ['permission_request', 'user_question', 'error']) session.on(n, (d) => events.push({ name: n, ...d }))
    session.permissionMode = 'approve'
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    session._handleStreamStall(session._currentMessageId, false)
    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2)
    const pauses = session._permissionPauseCount
    const decision = await h.options[0].canUseTool('AskUserQuestion', { questions: [{ question: 'q', header: 'h', options: [{ label: 'a', description: 'd' }], multiSelect: false }] }, { signal: new AbortController().signal, toolUseID: 'toolu_q' })
    assert.equal(decision.behavior, 'deny')
    assert.deepEqual(events.filter((e) => e.name !== 'error'), [])
    assert.equal(session._permissionPauseCount, pauses)
    for (const g of h.gates) g.release()
    await Promise.all([aDone, bDone])
  })

  it("refuses an Auto-mode tool hook from a stall-ended turn, with another turn running", async () => {
    session.destroy()
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), permissionMode: 'auto' })
    session._fetchSupportedModels = () => {}
    const h = harness(session, [{ hang: true }, { stream: true, hang: true }])
    const events = []
    for (const n of ['permission_request', 'user_question', 'error']) session.on(n, (d) => events.push({ name: n, ...d }))
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && session._currentMessageId)
    session._handleStreamStall(session._currentMessageId, false)
    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2)
    const pauses = session._permissionPauseCount
    const hook = h.options[0].hooks.PreToolUse[0].hooks[0]
    const out = await hook({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'q', header: 'h', options: [{ label: 'a', description: 'd' }], multiSelect: false }] } }, 'toolu_q', { signal: new AbortController().signal })
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
    assert.deepEqual(events.filter((e) => e.name !== 'error'), [])
    assert.equal(session._permissionPauseCount, pauses)
    for (const g of h.gates) g.release()
    await Promise.all([aDone, bDone])
  })

  for (const withB of [false, true]) {
    it(`a stalled query that throws while tearing down reports nothing more${withB ? ', with another turn running' : ''}`, async () => {
      const h = harness(session, [{ stream: true, hang: true, throwAfterGate: true }, { stream: true, hang: true }])
      const events = capture(session)
      const aDone = session.sendMessage('A')
      await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
      const aId = session._currentMessageId
      session._handleStreamStall(aId, true)
      let bDone = null
      if (withB) {
        bDone = session.sendMessage('B')
        await until(() => h.calls === 2 && count(events, 'stream_start') === 2)
      }
      const before = events.length
      h.gates[0].release()
      await aDone
      await new Promise((r) => setTimeout(r, 30))
      assert.deepEqual(events.slice(before).map((e) => e.name), [], 'no stream_end, error or result from the torn-down query')
      if (withB) {
        assert.equal(session._isBusy, true, 'B is untouched')
        h.gates[1].release()
        await bDone
      }
    })
  }

  it('a zero-turn notice held when the stall fires is not taken as the turn result: the real late result still reports its spend', async () => {
    const saved = SdkSession.ORPHAN_NOTICE_CONFIRM_MS
    SdkSession.ORPHAN_NOTICE_CONFIRM_MS = 40
    try {
      const notice = { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 1, num_turns: 0, total_cost_usd: 0, usage: {} }
      const h = harness(session, [{ script: [init, notice, 'GATE', providerResult(0.33)] }])
      const events = capture(session)
      const done = session.sendMessage('A')
      await until(() => h.calls === 1 && session._currentMessageId)
      await new Promise((r) => setTimeout(r, 10))
      session._handleStreamStall(session._currentMessageId, false)
      await new Promise((r) => setTimeout(r, 80))
      h.gates[0].release()
      await done
      await until(() => !session._isBusy)
      const late = events.filter((e) => e.name === 'late_turn_cost')
      assert.deepEqual(late.map((e) => e.cost), [0.33])
      assert.equal(count(events, 'result'), 1)
    } finally {
      SdkSession.ORPHAN_NOTICE_CONFIRM_MS = saved
    }
  })

  const shellTurn = (tail) => [
    init,
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-sh', name: 'Bash', input: {} } } },
    { type: 'system', subtype: 'task_started', task_id: 'sh-1', tool_use_id: 'tu-sh', task_type: 'local_bash', is_backgrounded: true, description: 'sleep 30' },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-sh', content: 'Command running in background with ID: sh-1' }] } },
    ...tail,
  ]
  const lossErrors = (events) => events.filter((e) => e.name === 'error' && e.code === 'background_task_ended_with_turn')

  for (const withB of [true, false]) {
    it(`a stalled turn's background shell is reaped quietly when its query throws${withB ? ', with another turn running' : ''}`, async () => {
      const h = harness(session, [{ script: shellTurn(['GATE', { __throw: true }]) }, { stream: true, hang: true }])
      const events = capture(session)
      const aDone = session.sendMessage('A')
      await until(() => h.calls === 1 && session._pendingBackgroundShells.has('sh-1'))
      session._handleStreamStall(session._currentMessageId, false)
      const errorsAfterStall = count(events, 'error')
      let bDone = null
      if (withB) {
        bDone = session.sendMessage('B')
        await until(() => h.calls === 2 && count(events, 'stream_start') === 1)
      }
      h.gates[0].release()
      await aDone
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(lossErrors(events).length, 0, 'no background_task_ended_with_turn')
      assert.equal(count(events, 'error'), errorsAfterStall, 'no error from the torn-down query')
      assert.equal(session._pendingBackgroundShells.has('sh-1'), false, 'the shell is reaped')
      assert.equal(session._backgroundStoppedWithTurn, null)
      assert.equal(h.calls, withB ? 2 : 1, 'no background-stop follow-up was offered')
      if (withB) {
        assert.equal(session._isBusy, true, 'B is untouched')
        h.gates[1].release()
        await bDone
      }
    })
  }

  it('a late result with live background work after a stall reports only its spend', async () => {
    const h = harness(session, [{ script: shellTurn(['GATE', providerResult(0.21)]) }])
    const events = capture(session)
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && session._pendingBackgroundShells.has('sh-1'))
    session._handleStreamStall(session._currentMessageId, false)
    const errorsAfterStall = count(events, 'error')
    h.gates[0].release()
    await aDone
    await until(() => !session._isBusy)
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(events.filter((e) => e.name === 'late_turn_cost').map((e) => e.cost), [0.21])
    assert.equal(lossErrors(events).length, 0)
    assert.equal(count(events, 'error'), errorsAfterStall)
    assert.equal(count(events, 'result'), 1)
    assert.ok(h.stopCalls.includes('sh-1'), 'the shell was still stopped')
    assert.equal(session._backgroundStoppedWithTurn, null)
    assert.equal(h.calls, 1, 'no follow-up offered')
  })

  it('a stall that fires while finishTurn is still awaiting leaves one result and one late_turn_cost', async () => {
    session.destroy()
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), streamStallTimeoutMs: 60 })
    session._fetchSupportedModels = () => {}
    const h = harness(session, [{ ctxDelayMs: 200, script: [init, textStart, providerResult(0.5)] }])
    const events = capture(session)
    await session.sendMessage('A')
    await until(() => !session._isBusy && count(events, 'late_turn_cost') === 1, 3000)
    assert.equal(count(events, 'result'), 1, 'only the synthetic stall result')
    assert.equal(events.find((e) => e.name === 'result').interrupted, true)
    assert.equal(count(events, 'stream_end'), 1)
    assert.equal(events.find((e) => e.name === 'late_turn_cost').cost, 0.5)
    void h
  })

  it('an error found while classifying a teardown failure is dropped if the turn stalled meanwhile', async () => {
    const h = harness(session, [{ script: [init, textStart, 'GATE', { __throw: true }] }, { stream: true, hang: true }])
    const events = capture(session)
    let releaseClassify
    let classifyCalled = false
    session._classifyContainerFailure = () => { classifyCalled = true; return new Promise((r) => { releaseClassify = r }) }
    const aDone = session.sendMessage('A')
    await until(() => h.calls === 1 && count(events, 'stream_start') === 1)
    h.gates[0].release()
    await until(() => classifyCalled)
    session._handleStreamStall(session._currentMessageId, true)
    const bDone = session.sendMessage('B')
    await until(() => h.calls === 2 && count(events, 'stream_start') === 2)
    const before = events.length
    releaseClassify(null)
    await aDone
    assert.deepEqual(events.slice(before).map((e) => e.name), [], 'nothing from A after the stall')
    assert.equal(session._isBusy, true, 'B is untouched')
    h.gates[1].release()
    await bDone
  })

  it('a stall during the context snapshot, after the stop pass noted stopped work, offers no follow-up and exposes no mark', async () => {
    session.destroy()
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), streamStallTimeoutMs: 60 })
    session._fetchSupportedModels = () => {}
    let offers = 0
    session._offerBackgroundStopFollowup = () => { offers++ }
    const h = harness(session, [{ stopDelayMs: 10, ctxDelayMs: 250, script: shellTurn([providerResult(0.4)]) }])
    const events = capture(session)
    await session.sendMessage('A')
    await until(() => !session._isBusy && count(events, 'late_turn_cost') === 1, 3000)
    assert.equal(count(events, 'result'), 1, 'only the synthetic stall result')
    assert.equal(offers, 0, 'no follow-up offered')
    assert.equal(session._backgroundStoppedWithTurn, null)
    // The stop report went out before the stall fired, as it should; nothing follows it.
    assert.ok(h.stopCalls.includes('sh-1'))
  })

  it("a stall during the loop's stop pass, with no result, reports nothing and leaves no marker behind", async () => {
    session.destroy()
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), streamStallTimeoutMs: 60 })
    session._fetchSupportedModels = () => {}
    let offers = 0
    session._offerBackgroundStopFollowup = () => { offers++ }
    const h = harness(session, [{ stopDelayMs: 200, script: shellTurn([]) }])
    const events = capture(session)
    await session.sendMessage('A')
    await until(() => !session._isBusy)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(count(events, 'error'), 1, "only the stall's own error")
    assert.equal(lossErrors(events).length, 0)
    assert.equal(offers, 0)
    assert.equal(session._pendingBackgroundShells.has('sh-1'), false)
    assert.equal(session._stallEndedTurns.size, 0, 'no marker outlives the query')
    void h
  })

  it('a stall timer that fires after the query already ended still recovers busy state but leaves no marker', async () => {
    session.destroy()
    session = new SdkSession({ cwd: '/tmp', stateFilePath: tmpStateFile(), streamStallTimeoutMs: 60 })
    session._fetchSupportedModels = () => {}
    // The iterator ends after partial output without yielding a result: the turn's
    // `finally` runs while busy is still set and the stall timer is still armed.
    harness(session, [{ script: [textStart, textDelta] }])
    const events = capture(session)
    await session.sendMessage('A')
    assert.equal(session._stallEndedTurns.size, 0)
    await until(() => !session._isBusy)
    assert.equal(count(events, 'result'), 1, 'the stall still ends the turn with its synthetic result')
    assert.equal(session._stallEndedTurns.size, 0, 'no marker for a query whose loop has already ended')
  })

  it('no emission in the turn closure bypasses the live stall guard', () => {
    const src = readFileSync(new URL('../src/sdk-session.js', import.meta.url), 'utf8')
    const from = src.indexOf('const emitGuarded =')
    const to = src.indexOf('  _callQuery(queryArgs)')
    assert.ok(from > 0 && to > from, 'the guard exists')
    const closure = src.slice(from, to)
    const direct = closure.split('\n').filter((l) => /this\.emit\(/.test(l) && !l.trim().startsWith('//'))
    const allowed = [/return this\.emit\(event, payload\)/, /this\.emit\('models_updated'/]
    const stray = direct.filter((l) => !allowed.some((re) => re.test(l)))
    assert.deepEqual(stray, [])
  })
})
