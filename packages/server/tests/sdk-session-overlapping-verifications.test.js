import { describe, it, mock, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * #10071 -- two claude-sdk sends in their trusted-folder verification at once.
 * The busy gate normally keeps the second one out; they overlap when an older
 * turn's teardown (a stream stall, a hard timeout) lets busy go while the first
 * send is still verifying. Each send keeps its own Stop record, so one that was
 * not stopped is never misread as stopped because the other one's verification
 * finished first. A Stop stops every send then verifying (the last one to resolve
 * reports the one `stopped`), never one that starts verifying after it. A send whose
 * verification resolves after another send has already been admitted is not admitted
 * beside it: it is reported not admitted (retry-safe), and the admitted turn stays
 * the live one, which a Stop then reaches.
 *
 * The verifications are held open by replacing the one module that decides them.
 */

const realSources = await import('../src/claude-setting-sources.js')
let verifications = []
// null: the folder needs a verification (held in `verifications`); a boolean: decided at once.
let decideNow = null
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...realSources,
    projectSettingsDecidedWithoutScan: () => decideNow,
    projectSettingsAllowedAsync: () => new Promise((resolve) => { verifications.push(resolve) }),
  },
})
const { SdkSession } = await import('../src/sdk-session.js')

const tmp = mkdtempSync(join(tmpdir(), 'sdk-overlapping-verifications-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
// A failed assertion must not leave a session (and its timers) holding the run open.
const sessions = []
afterEach(() => { while (sessions.length) sessions.pop().destroy() })

const init = { type: 'system', subtype: 'init', session_id: 'sdk-1', model: 'claude-x', tools: [] }
const result = { type: 'result', subtype: 'success', session_id: 'sdk-1', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0.01, usage: {} }

async function until(cond, ms = 2000) {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('until: condition not met before the deadline')
    await new Promise((r) => setTimeout(r, 5))
  }
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))
/** A send that never becomes a turn returns at once; an admitted one only when its turn ends. */
const settled = (send) => Promise.race([send, tick(200)])

/** Every query yields `init`, then holds the turn open until `h.end(i)`, then answers. */
function setup() {
  verifications = []
  decideNow = null
  const session = new SdkSession({ cwd: '/tmp', stateFilePath: join(tmp, `state-${Math.random().toString(36).slice(2)}.json`) })
  session._fetchSupportedModels = () => {}
  sessions.push(session)
  const h = { prompts: [], gates: [], stopped: [], admissions: {}, interrupted: [] }
  h.end = (i) => h.gates[i]()
  // The prompt reaches query() as a streaming input: read its text where it is built.
  const createTurnInput = session._createTurnInput.bind(session)
  session._createTurnInput = (msg, opts) => {
    h.lastText = msg.message.content.map((c) => c.text || '').join('')
    return createTurnInput(msg, opts)
  }
  session._callQuery = () => {
    const index = h.prompts.length
    h.prompts.push(h.lastText)
    let release
    const gate = new Promise((r) => { release = r })
    h.gates.push(release)
    const gen = (async function* () {
      yield init
      await gate
      yield result
    })()
    return { [Symbol.asyncIterator]() { return gen }, interrupt: async () => { h.interrupted.push(index) }, close: () => {}, index }
  }
  session.on('stopped', (e) => h.stopped.push(e))
  h.send = (text) => {
    const seen = (h.admissions[text] = [])
    return session.sendMessage(text, [], { onInputAdmission: (a) => seen.push(a) })
  }
  h.ran = (text) => h.prompts.some((p) => p === text)
  return { session, h }
}

/** B1 verifies; an older turn's teardown lets busy go; B2 claims and verifies too. */
async function twoVerifying(session, h) {
  const b1 = h.send('B1')
  await until(() => verifications.length === 1)
  session._isBusy = false // an older turn's stall / hard-timeout teardown
  const b2 = h.send('B2')
  await until(() => verifications.length === 2)
  assert.equal(h.prompts.length, 0, 'premise: neither send has started a query')
  return { b1, b2 }
}

describe('overlapping claude-sdk folder verifications (#10071)', () => {
  it('the later verification resolving first: the earlier send is not reported stopped; it is not admitted beside the live turn', async () => {
    const { session, h } = setup()
    const { b1 } = await twoVerifying(session, h)
    verifications[1](true) // B2 resolves first and is admitted
    await until(() => h.prompts.length === 1)
    verifications[0](true) // then B1
    await settled(b1)
    await tick()
    assert.equal(h.stopped.length, 0, 'no Stop was pressed, so nothing is reported stopped')
    assert.equal(h.prompts.length, 1, 'one query at a time')
    assert.ok(h.ran('B2') && !h.ran('B1'), 'B2 runs, B1 does not')
    assert.equal(h.admissions.B1.at(-1)?.reason, 'not_admitted', 'B1 is reported not admitted')
    assert.equal(h.admissions.B1.at(-1)?.retrySafe, true, 'and may be retried')
    assert.equal(session._isBusy, true, "B1's refusal leaves the live turn's busy alone")
    assert.equal(session._isTurnSuperseded(session._turnSeq), false, 'B2 is the live turn')
    h.end(0)
    await until(() => session._liveTurnIds.size === 0 && !session._isBusy)
    session.destroy()
  })

  it('the earlier verification resolving first: it runs, and the later send is not admitted beside it', async () => {
    const { session, h } = setup()
    const { b2 } = await twoVerifying(session, h)
    verifications[0](true) // B1 resolves first and is admitted
    await tick()
    assert.equal(h.stopped.length, 0, 'no Stop was pressed, so B1 is not reported stopped')
    await until(() => h.prompts.length === 1)
    verifications[1](true) // then B2
    await settled(b2)
    await tick()
    assert.equal(h.stopped.length, 0, 'no Stop was pressed, so nothing is reported stopped')
    assert.equal(h.prompts.length, 1, 'one query at a time')
    assert.ok(h.ran('B1') && !h.ran('B2'), 'B1 runs, B2 does not')
    assert.equal(h.admissions.B2.at(-1)?.reason, 'not_admitted', 'B2 is reported not admitted')
    assert.equal(session._turnSeq, session._claimOwner, "B2 handed its claim back to B1's turn")
    assert.equal(session._isTurnSuperseded(session._turnSeq), false, 'B1 is the live turn')
    // B1, as the live turn, flushes what queued behind it when it ends.
    h.send('D')
    assert.equal(session._outgoingQueue.length, 1, 'premise: D is queued behind B1')
    decideNow = true
    h.end(0)
    await until(() => h.prompts.length === 2)
    assert.ok(h.ran('D'), "B1's end flushed D")
    h.end(1)
    await until(() => session._liveTurnIds.size === 0 && !session._isBusy)
    session.destroy()
  })

  it('a Stop during both verifications stops both, with one stopped', async () => {
    const { session, h } = setup()
    const { b1, b2 } = await twoVerifying(session, h)
    await session.interrupt()
    verifications[0](true)
    verifications[1](true)
    await Promise.all([settled(b1), settled(b2)])
    await tick()
    assert.equal(h.prompts.length, 0, 'neither send ran')
    assert.equal(h.stopped.length, 1, 'one Stop, one stopped')
    assert.equal(session._isBusy, false, 'the session is idle again')
    session.destroy()
  })

  it('a Stop during one verification stops that send, not one that starts verifying after it', async () => {
    const { session, h } = setup()
    const b1 = h.send('B1')
    await until(() => verifications.length === 1)
    await session.interrupt() // stops B1
    session._isBusy = false // an older turn's teardown
    h.send('B2') // claims after the Stop
    await until(() => verifications.length === 2)
    verifications[0](true)
    await settled(b1)
    verifications[1](true)
    await until(() => h.prompts.length === 1)
    assert.ok(h.ran('B2') && !h.ran('B1'), 'B1 was stopped; B2 runs')
    assert.equal(session._isBusy, true, 'B2 is running')
    assert.equal(session._isTurnSuperseded(session._turnSeq), false, 'B2 is the live turn')
    // B2 is a turn started after the Stop: a `stopped` now would end it on the clients.
    assert.equal(h.stopped.length, 0, 'no stopped during B2')
    h.end(0)
    await until(() => session._liveTurnIds.size === 0 && !session._isBusy)
    assert.equal(h.stopped.length, 0, 'nor after it: the Stop owes nothing to a later turn')
    session.destroy()
  })

  /** B1 verifies and is stopped; an older teardown lets busy go; B2 claims after the Stop; B1 resolves first. */
  async function stoppedB1ThenB2(session, h) {
    const b1 = h.send('B1')
    await until(() => verifications.length === 1)
    await session.interrupt() // stops B1
    session._isBusy = false // an older turn's teardown
    const b2 = h.send('B2') // claims after the Stop, unmarked
    await until(() => verifications.length === 2)
    verifications[0](true)
    await settled(b1)
    assert.equal(h.stopped.length, 0, 'premise: B1 ended quietly while B2 could still start')
    return { b2 }
  }

  it('a Stop whose later, unmarked send is refused by admission still reports one stopped', async () => {
    const { session, h } = setup()
    const { b2 } = await stoppedB1ThenB2(session, h)
    h.send('D') // queues behind B2
    assert.equal(session._outgoingQueue.length, 1, 'premise: D is queued')
    const admit = session._admitPreparedSend.bind(session)
    let refusedOnce = false
    session._admitPreparedSend = (o) => { if (refusedOnce) return admit(o); refusedOnce = true; return false } // B2 is refused
    verifications[1](true)
    await settled(b2)
    assert.equal(h.admissions.B2.at(-1)?.reason, 'not_admitted', 'B2 is reported not admitted')
    assert.equal(h.stopped.length, 1, 'the Stop is reported once')
    assert.equal(h.prompts.length, 0, 'nothing ran')
    await until(() => verifications.length === 3) // D was flushed and started its own verification
    assert.equal(session._outgoingQueue.length, 0, 'D left the queue')
    assert.equal(h.stopped.length, 1, 'still once')
  })

  it('a Stop whose later, unmarked send is stopped too reports one stopped', async () => {
    const { session, h } = setup()
    const { b2 } = await stoppedB1ThenB2(session, h)
    await session.interrupt() // a second Stop, now for B2
    verifications[1](true)
    await settled(b2)
    assert.equal(h.stopped.length, 1, 'one stopped')
    assert.equal(session._isBusy, false)
  })

  it('a Stop whose later, unmarked send is overtaken by another admitted turn reports no stopped into that turn', async () => {
    const { session, h } = setup()
    const { b2 } = await stoppedB1ThenB2(session, h)
    session._isBusy = false // another teardown
    decideNow = true
    h.send('C') // admitted at once
    await until(() => h.prompts.length === 1)
    decideNow = null
    verifications[1](true)
    await settled(b2)
    assert.equal(h.admissions.B2.at(-1)?.reason, 'not_admitted', 'B2 is reported not admitted')
    assert.equal(h.stopped.length, 0, 'no stopped while C runs')
    h.end(0)
    await until(() => session._liveTurnIds.size === 0 && !session._isBusy)
    assert.equal(h.stopped.length, 0, 'nor at its end')
  })

  it("a hard-timed-out turn's result waits for every starting claim to resolve", async () => {
    const { session, h } = setup()
    session.on('error', () => {}) // the hard timeout's error
    const refuseOnce = () => {
      const admit = session._admitPreparedSend.bind(session)
      let refused = false
      session._admitPreparedSend = (o) => { if (refused) return admit(o); refused = true; return false }
    }
    decideNow = true
    h.send('A')
    await until(() => h.prompts.length === 1)
    session._handleHardTimeout(session._currentMessageId, false) // A's query stays alive
    assert.equal(session._isBusy, false, 'premise: the hard timeout cleared busy')
    decideNow = null
    const b1 = h.send('B1')
    await until(() => verifications.length === 1)
    session._isBusy = false // a teardown lets busy go while B1 verifies
    decideNow = true
    refuseOnce()
    await settled(h.send('B2')) // decided at once, refused
    decideNow = null
    assert.equal(h.admissions.B2.at(-1)?.reason, 'not_admitted', 'premise: B2 was refused')
    const seen = []
    session.on('result', () => seen.push('result'))
    session.on('late_turn_cost', () => seen.push('late_turn_cost'))
    h.end(0) // A's provider result arrives while B1 still verifies
    await until(() => session._pendingTurnTerminals.size === 1)
    assert.deepEqual(seen, [], 'B1 can still be admitted: A has no terminal disposition yet')
    refuseOnce()
    verifications[0](true)
    await settled(b1)
    assert.equal(h.admissions.B1.at(-1)?.reason, 'not_admitted', 'B1 is refused too')
    await until(() => session._liveTurnIds.size === 0)
    assert.deepEqual(seen, ['result'], "A's result lands once after all claims are refused")
  })

  it('B verifying, C admitted without a scan, B resolves later: B is not admitted, and C ends as the live turn', async () => {
    const { session, h } = setup()
    const b = h.send('B')
    await until(() => verifications.length === 1)
    session._isBusy = false // an older turn's teardown
    decideNow = true // C's folder is decided without a scan
    h.send('C')
    await until(() => h.prompts.length === 1)
    const cSeq = session._turnSeq
    decideNow = null
    verifications[0](true) // B's verification resolves after C was admitted
    await settled(b)
    await tick()
    assert.equal(h.stopped.length, 0, 'B is not reported stopped')
    assert.equal(h.prompts.length, 1, 'B started no query beside C')
    assert.ok(h.ran('C') && !h.ran('B'))
    assert.equal(h.admissions.B.at(-1)?.reason, 'not_admitted', 'B is reported not admitted')
    assert.equal(h.admissions.B.at(-1)?.retrySafe, true)
    assert.equal(session._turnSeq, cSeq, 'C is still the admitted turn')
    assert.equal(session._claimOwner, cSeq, 'and holds the session')
    assert.equal(session._isBusy, true, 'C is still running')
    // C ends as the live turn: it clears its Stop flag and flushes the queue.
    h.send('D')
    assert.equal(session._outgoingQueue.length, 1, 'premise: D is queued behind C')
    session._intentionalStop = true // C's own Stop flag, armed
    h.end(0)
    await until(() => verifications.length === 2) // D was flushed and started its verification
    assert.equal(session._intentionalStop, false, "C's end cleared its Stop flag")
    assert.equal(session._outgoingQueue.length, 0, 'D left the queue')
    verifications[1](true)
    await until(() => h.prompts.length === 2)
    assert.ok(h.ran('D'))
    h.end(1)
    await until(() => session._liveTurnIds.size === 0 && !session._isBusy)
    session.destroy()
  })

  it('a Stop while the admitted turn runs and an overtaken send still verifies reaches the running turn', async () => {
    const { session, h } = setup()
    const b = h.send('B')
    await until(() => verifications.length === 1)
    session._isBusy = false // an older turn's teardown
    decideNow = true
    h.send('C') // admitted at once
    await until(() => h.prompts.length === 1)
    decideNow = null
    await session.interrupt() // B can no longer start: the Stop is for C
    assert.deepEqual(h.interrupted, [0], "C's query was interrupted")
    verifications[0](true)
    await settled(b)
    assert.equal(h.prompts.length, 1, 'B never ran')
    assert.equal(h.admissions.B.at(-1)?.reason, 'not_admitted')
    h.end(0)
    await until(() => session._liveTurnIds.size === 0 && !session._isBusy)
  })

  it('the earlier send admitted first completes its whole turn while the later one still verifies: its result lands and the session goes idle', async () => {
    const { session, h } = setup()
    const results = []
    session.on('result', (r) => results.push(r))
    const { b2 } = await twoVerifying(session, h)
    verifications[0](true) // B1 is admitted
    await until(() => h.prompts.length === 1)
    h.end(0) // and answers before B2's verification resolves
    await until(() => results.length === 1)
    await until(() => session._liveTurnIds.size === 0)
    assert.equal(session._isBusy, false, "B1's result ended its turn")
    verifications[1](true)
    await settled(b2)
    assert.equal(h.admissions.B2.at(-1)?.reason, 'not_admitted')
    assert.equal(session._isBusy, false, 'nothing left the session busy')
    assert.equal(h.prompts.length, 1)
  })
})
