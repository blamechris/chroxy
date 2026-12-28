/**
 * #10114: the DIRECT send of a continued session's first input (not queued: the session is
 * idle) claims the continuation seed. If the provider's send then ends without reporting
 * any outcome, the input was not written and the claim must come back, exactly as for a
 * queued item's flush (#10103). claude-sdk does that for a Stop pressed while it verifies
 * the folder's project settings (`stoppedDuringCheck`): the send returns with no admission.
 * Before #10114 the direct path counted that as consumed, so the transcript was never sent
 * and the next input carried no history.
 *
 * The real input handler, SessionManager and SdkSession; the verification is held open by
 * replacing the one module that decides it, as in continuation-seed-sdk-preflight-stop.
 */
import { describe, it, mock, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const gates = []
const realSources = await import('../src/claude-setting-sources.js')
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...realSources,
    projectSettingsDecidedWithoutScan: () => null,
    projectSettingsAllowedAsync: () => new Promise((resolve) => { gates.push(resolve) }),
  },
})
const { SdkSession } = await import('../src/sdk-session.js')
const { SessionManager } = await import('../src/session-manager.js')
const { handleSessionMessage } = await import('../src/ws-message-handlers.js')
const { buildContinuationSeed } = await import('../src/archive-continuation.js')
const { nsCtx } = await import('./test-helpers.js')

const tmp = mkdtempSync(join(tmpdir(), 'seed-sdk-direct-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const MARK = 'the archived question about flags'
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)) }
const waitFor = async (pred, what) => {
  for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(pred(), what)
}

function setup() {
  gates.length = 0
  const mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(tmp, `state-${Math.random().toString(36).slice(2)}.json`) })
  const session = new SdkSession({ cwd: '/tmp', stateFilePath: join(tmp, `sdk-${Math.random().toString(36).slice(2)}.json`) })
  session._fetchSupportedModels = () => {}
  session.on('error', () => {})
  // A turn that is admitted runs a stub query that answers at once.
  let queries = 0
  session._callQuery = () => {
    queries += 1
    const id = `sdk-${queries}`
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: id, model: 'claude-x', tools: [] }
      yield { type: 'result', session_id: id, total_cost_usd: 0, duration_ms: 1, num_turns: 1, usage: {} }
    })()
  }
  const prompts = []
  const realSend = session.sendMessage.bind(session)
  session.sendMessage = (prompt, attachments, opts) => { prompts.push(String(prompt)); return realSend(prompt, attachments, opts) }
  mgr._sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
  const seed = buildContinuationSeed([
    { type: 'message', messageType: 'user_input', content: MARK },
    { type: 'message', messageType: 'response', content: 'the archived answer' },
  ])
  mgr._continuationSeeds.set('s1', { seed: { ...seed, name: 'Old work', archivedAt: 99 }, claimed: false, claimedAt: 0, token: null })
  const settles = []
  const realSettle = mgr.settleContinuationSeed.bind(mgr)
  mgr.settleContinuationSeed = (id, token, consumed) => { settles.push(consumed); return realSettle(id, token, consumed) }
  const sent = []
  const ctx = nsCtx({
    sessionManager: mgr,
    send: mock.fn((_ws, m) => sent.push(m)),
    broadcast: mock.fn(),
    broadcastToSession: mock.fn(),
    updatePrimary: mock.fn(),
    getPrimary: mock.fn(),
    checkpointManager: { createCheckpoint: mock.fn(() => Promise.resolve()) },
    permissionSessionMap: new Map(),
    questionSessionMap: new Map(),
    pendingPermissions: new Map(),
    clients: new Map(),
  })
  const client = { id: 'c1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1', 'queued_outcome_v1']) }
  const input = (data, id) => handleSessionMessage({}, client, { type: 'input', data, clientMessageId: id }, ctx)
  const teardown = async () => {
    session.destroy()
    for (const g of gates) g(false)
    await settle()
    mgr.destroyAll()
  }
  return { mgr, session, prompts, sent, settles, input, teardown, queries: () => queries }
}

describe('continuation seed: a DIRECT claude-sdk first input stopped during its folder check (#10114)', () => {
  it('returns the claim, and the next input carries the transcript', async () => {
    const t = setup()
    try {
      // Direct (not queued) first input to an idle SDK session: its own folder check runs.
      await t.input('first', 'u1')
      assert.equal(t.session._outgoingQueue.length, 0, 'premise: not queued')
      assert.equal(gates.length, 1, 'premise: u1 is inside its folder check')
      assert.ok(t.prompts.at(-1).includes(MARK), 'premise: u1 was handed over with the transcript')
      assert.equal(t.mgr._continuationSeeds.get('s1')?.claimed, true, 'premise: the direct send holds the claim')
      t.session.markStopRequested()
      await t.session.interrupt()
      gates[0](true) // Stop during the check: the send ends without any outcome
      await settle()
      assert.equal(t.queries(), 0, 'premise: nothing reached the model')
      assert.ok(t.mgr._continuationSeeds.has('s1'), 'the seed is still owed')
      assert.equal(t.mgr._continuationSeeds.get('s1').claimed, false, 'the claim came back')
      assert.deepEqual(t.settles, [false], 'returned, never counted as consumed')

      await t.input('next', 'u2')
      const ack = t.sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === 'u2').at(-1)
      assert.notEqual(ack?.reason, 'continuation_seed_pending', 'not refused')
      assert.ok(t.prompts.at(-1).includes(MARK) && t.prompts.at(-1).endsWith('User request:\nnext'), 'the next input carries the transcript')
      assert.equal(gates.length, 2, 'premise: u2 is inside its folder check')
      gates[1](true) // admitted this time: the query runs and the input is accepted
      await waitFor(() => !t.mgr._continuationSeeds.has('s1'), 'the accepted send consumed the seed')
      assert.equal(t.queries(), 1)
      assert.deepEqual(t.settles, [false, true])
    } finally {
      await t.teardown()
    }
  })

  it('an accepted direct first input consumes the seed exactly once; the next input is plain', async () => {
    const t = setup()
    try {
      await t.input('first', 'u1')
      assert.equal(gates.length, 1, 'premise: u1 is inside its folder check')
      gates[0](true)
      await waitFor(() => !t.mgr._continuationSeeds.has('s1'), 'consumed on acceptance')
      await waitFor(() => !t.session._isBusy && !t.session._drainingTurn, 'premise: the turn ended')
      assert.equal(t.queries(), 1)
      assert.deepEqual(t.settles, [true], 'settled once, as consumed')
      await t.input('second', 'u2')
      assert.equal(t.prompts.at(-1), 'second', 'the second input is the plain text')
      gates[1]?.(true)
      await settle()
      assert.equal(t.prompts.filter((p) => p.includes(MARK)).length, 1, 'the transcript went once')
      assert.deepEqual(t.settles, [true], 'nothing settled again')
    } finally {
      await t.teardown()
    }
  })
})
