/**
 * #10103: a queued input's flush claims the continuation seed. If the provider's send then
 * ends without reporting any outcome, the input was not written and the claim must come
 * back. claude-sdk does exactly that for a Stop pressed while it verifies the folder's
 * project settings (`stoppedDuringCheck`): the send returns with no admission. Left
 * unsettled, the claim refused every later input as `continuation_seed_pending` for two
 * minutes and then counted the transcript as delivered.
 *
 * The real input handler, SessionManager, outgoing queue and SdkSession; the verification
 * is held open by replacing the one module that decides it, as in
 * stop-before-reply-sdk-preflight.test.js.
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

const tmp = mkdtempSync(join(tmpdir(), 'seed-sdk-preflight-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const MARK = 'the archived question about flags'
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)) }

describe('continuation seed: a flushed claude-sdk send stopped during its folder check (#10103)', () => {
  it('returns the claim, and the next input carries the transcript', async () => {
    const mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(tmp, 'state.json') })
    const session = new SdkSession({ cwd: '/tmp', stateFilePath: join(tmp, 'sdk-state.json') })
    session._fetchSupportedModels = () => {}
    session.on('error', () => {})
    const prompts = []
    const realSend = session.sendMessage.bind(session)
    session.sendMessage = (prompt, attachments, opts) => { prompts.push(String(prompt)); return realSend(prompt, attachments, opts) }
    mgr._sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
    const seed = buildContinuationSeed([
      { type: 'message', messageType: 'user_input', content: MARK },
      { type: 'message', messageType: 'response', content: 'the archived answer' },
    ])
    mgr._continuationSeeds.set('s1', { seed: { ...seed, name: 'Old work', archivedAt: 99 }, claimed: false, claimedAt: 0, token: null })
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
    const send = async (data, id) => { await handleSessionMessage({}, client, { type: 'input', data, clientMessageId: id }, ctx); await settle() }
    try {
      // A turn holds the session (inside its own folder check); it will not be admitted.
      session.sendMessage('warm', undefined, { admitAtFlush: () => false })
      assert.equal(gates.length, 1, 'premise: the first send is inside its folder check')
      await send('first', 'u1')
      assert.deepEqual(session._outgoingQueue.map((i) => i.sendOptions.clientMessageId), ['u1'], 'premise: queued')
      gates[0](true) // the first send is refused after its check; u1 flushes and claims the seed
      await settle()
      assert.equal(gates.length, 2, 'premise: u1\'s send is inside its folder check')
      assert.ok(prompts.at(-1).includes(MARK), 'u1 was handed over with the transcript')
      assert.equal(mgr._continuationSeeds.get('s1')?.claimed, true, 'premise: the flush holds the claim')
      session.markStopRequested()
      await session.interrupt()
      gates[1](true) // Stop during the check: the send ends without any outcome
      await settle()
      assert.equal(mgr._continuationSeeds.get('s1')?.claimed, false, 'the claim came back')
      await send('next', 'u2')
      const ack = sent.filter((m) => m.type === 'input_ack' && m.clientMessageId === 'u2').at(-1)
      assert.notEqual(ack?.reason, 'continuation_seed_pending', 'not refused')
      assert.ok(prompts.at(-1).includes(MARK) && prompts.at(-1).endsWith('User request:\nnext'), 'the next input carries the transcript')
    } finally {
      session.destroy()
      for (const g of gates) g(false)
      await settle()
      mgr.destroyAll()
    }
  })
})
