import { after, afterEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const dir = mkdtempSync(join(tmpdir(), 'codex-followup-restart-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const managers = []
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.destroyAll()
    await manager._persistence.whenIdle()
  }
})

class OfflineCodexSession extends CodexAppServerSession {
  constructor(opts = {}) { super({ ...opts, skillsDir: dir, repoSkillsDir: null }) }
  start() {
    this._processReady = true
    this._threadId = 'thread-10160'
    this.rpc = Promise.withResolvers()
    this._client = new EventEmitter()
    this._client.request = () => this.rpc.promise
    this._client.kill = () => {}
    this._client.on('notification', (notification) => this._onNotification(notification))
  }
}
declareUnknownCustomization(OfflineCodexSession)
registerProvider('codex-followup-restart-10160', OfflineCodexSession)

const tick = () => new Promise((resolve) => setImmediate(resolve))
let sequence = 0
function boot() {
  const stateFilePath = join(dir, `state-${++sequence}.json`)
  const manager = new SessionManager({ skipPreflight: true, defaultCwd: dir, stateFilePath })
  managers.push(manager)
  const sid = manager.createSession({ cwd: dir, provider: 'codex-followup-restart-10160' })
  const session = manager._sessions.get(sid).session
  const notify = (method, params) => session._client.emit('notification', {
    method, params: { threadId: 'thread-10160', ...params },
  })
  return { manager, sid, session, notify, stateFilePath }
}
async function assertNotRecovered(ctx) {
  await ctx.manager._persistence.whenIdle()
  assert.equal(JSON.parse(readFileSync(ctx.stateFilePath, 'utf8')).sessions[0].pendingFollowUps, undefined)
  // Restore the completed write as a crash snapshot, without a shutdown flush.
  const snapshotPath = join(dir, `restart-${++sequence}.json`)
  copyFileSync(ctx.stateFilePath, snapshotPath)
  const restored = new SessionManager({ skipPreflight: true, defaultCwd: dir, stateFilePath: snapshotPath })
  managers.push(restored)
  const sid = restored.restoreState()
  assert.ok(sid)
  assert.equal(restored.getHistory(sid).find((row) => row.messageId === 'm-B').notSentReason, undefined)
  assert.deepEqual(restored._sessions.get(sid).session.getQueuedFollowUps(), [])
}
async function queueB(ctx, admissions) {
  ctx.manager.recordUserInput(ctx.sid, 'follow-up', 'm-B')
  await ctx.session.sendMessage('follow-up', [], {
    clientMessageId: 'm-B', onInputAdmission: (admission) => admissions.push(admission),
  })
  admissions.length = 0 // enqueue is a separate admission
}

const notifications = [
  ['turn/started', { turn: { id: 'turn-B' } }],
  ['item/agentMessage/delta', { turnId: 'turn-B', delta: 'answer' }],
  ['item/commandExecution/outputDelta', { turnId: 'turn-B', itemId: 'cmd-1', delta: 'output' }],
  ['item/reasoning/textDelta', { turnId: 'turn-B', itemId: 'reasoning-1', delta: 'reasoning' }],
  ['item/started', { turnId: 'turn-B', item: { id: 'item-1', type: 'agentMessage' } }],
  ['item/completed', { turnId: 'turn-B', item: { id: 'item-1', type: 'agentMessage', text: 'answer' } }],
  ['turn/completed', { turn: { id: 'turn-B', status: 'completed' } }],
]

for (const [method, params] of notifications) {
  for (const outcome of ['ack', 'transport loss', 'refusal']) {
    it(`${method} never reports admission before the RPC ${outcome} (#10160)`, async () => {
      const ctx = boot()
      const { session, notify } = ctx
      const admissions = []
      session._openTurn('old-turn')
      await queueB(ctx, admissions)
      session._failTurn('Codex turn timed out with no result')
      await tick()
      try {
        notify('turn/started', { turn: { id: 'turn-B' } })
        notify(method, params)
        assert.deepEqual(admissions, [], 'notifications must never report admission')
        assert.deepEqual(session.getQueuedFollowUps(), [], 'dispatch already retired restart recovery')
        if (method !== 'turn/completed') notify('turn/completed', { turn: { id: 'turn-B', status: 'completed' } })
        await assertNotRecovered(ctx)
        session._openTurn('next-turn')
        if (outcome === 'ack') session.rpc.resolve({ turn: { id: 'turn-B' } })
        else session.rpc.reject(Object.assign(new Error(outcome), outcome === 'refusal' ? { jsonRpcCode: -32600 } : {}))
        await tick()
        assert.deepEqual(admissions.map(({ status, delivery }) => ({ status, delivery })), [
          outcome === 'ack' ? { status: 'accepted', delivery: 'dispatch_started' } :
            outcome === 'refusal' ? { status: 'rejected', delivery: 'not_dispatched' } :
              { status: 'uncertain', delivery: 'unknown' },
        ])
        assert.equal(session._activeTurn?.turnId, 'next-turn', 'a late RPC outcome must not end or rebind the next turn')
      } finally {
        session.rpc.resolve({ turn: { id: 'turn-B' } })
        await tick()
      }
    })
  }
}

for (const outcome of ['ack', 'transport loss', 'refusal']) {
  it(`retires restart recovery before writing turn/start, with a late ${outcome} after completion (#10160)`, async () => {
    const ctx = boot()
    const { session, notify } = ctx
    const admissions = []
    const recoveryAtWrite = []
    const settled = []
    session.on('follow_up_settled', () => settled.push(session.getQueuedFollowUps()))
    session._openTurn('old-turn')
    await queueB(ctx, admissions)
    session._client.request = () => {
      recoveryAtWrite.push(session.getQueuedFollowUps())
      return session.rpc.promise
    }
    session._failTurn('Codex turn timed out with no result')
    await tick()
    try {
      assert.deepEqual(recoveryAtWrite, [[]], 'restart recovery must be retired before the transport write')
      assert.deepEqual(settled, [[]], 'the dispatch boundary persists retirement once')
      assert.deepEqual(admissions, [], 'retirement does not report acceptance')
      notify('turn/started', { turn: { id: 'turn-B' } })
      notify('turn/completed', { turn: { id: 'turn-B', status: 'completed' } })
      await assertNotRecovered(ctx)
      if (outcome === 'ack') session.rpc.resolve({ turn: { id: 'turn-B' } })
      else session.rpc.reject(Object.assign(new Error(outcome), outcome === 'refusal' ? { jsonRpcCode: -32600 } : {}))
      await tick()
      assert.equal(admissions.length, 1)
      assert.equal(settled.length, 1, 'the late admission must not retire recovery twice')
    } finally {
      session.rpc.resolve({ turn: { id: 'turn-B' } })
      await tick()
    }
  })
}

it('an unseen delayed start for timed-out A cannot admit B or suppress B refusal (#10160)', async () => {
  const ctx = boot()
  const { session, notify, manager, sid } = ctx
  const firstRpc = session.rpc
  const firstAdmissions = []
  const firstSend = session.sendMessage('first turn', [], { onInputAdmission: (value) => firstAdmissions.push(value) })
  const admissions = []
  const dequeued = []
  const output = []
  session.on('message_dequeued', (event) => dequeued.push(event))
  session.on('stream_delta', (event) => output.push(event))
  await queueB(ctx, admissions)
  session.rpc = Promise.withResolvers()
  // A's RPC is still held: no native id is known when the result timeout fires.
  session._failTurn('Codex turn timed out with no result')
  await tick()
  const pendingB = session._activeTurn
  assert.equal(pendingB.turnId, null)
  try {
    notify('turn/started', { turn: { id: 'turn-A' } })
    session.rpc.reject(Object.assign(new Error('turn already running'), { jsonRpcCode: -32600 }))
    await tick()
    assert.deepEqual(admissions.map(({ status, delivery }) => ({ status, delivery })), [
      { status: 'rejected', delivery: 'not_dispatched' },
    ], 'A notification must not suppress B explicit refusal')
    assert.deepEqual(dequeued.map(({ reason, notSentReason }) => ({ reason, notSentReason })), [
      { reason: 'flush', notSentReason: undefined },
      { reason: 'cancelled', notSentReason: 'refused' },
    ])
    assert.equal(manager.getHistory(sid).find((row) => row.messageId === 'm-B').notSentReason, 'refused', 'live resend remains available')
    assert.deepEqual(session.getQueuedFollowUps(), [])
    await manager._persistence.whenIdle()
    assert.equal(JSON.parse(readFileSync(ctx.stateFilePath, 'utf8')).sessions[0].pendingFollowUps, undefined)
    notify('item/agentMessage/delta', { turnId: 'turn-A', delta: 'A is still running' })
    assert.equal(output.length, 1, 'main still follows untracked work after a local failure')
    assert.notEqual(output[0].messageId, pendingB.messageId, 'A output must not be attributed to refused B')
    const untrackedA = session._activeTurn
    firstRpc.resolve({ turn: { id: 'turn-A' } })
    await firstSend
    assert.equal(firstAdmissions.length, 1)
    assert.equal(session._activeTurn, untrackedA, 'A late ack must not replace a newer active turn')
  } finally {
    firstRpc.resolve({ turn: { id: 'turn-A' } })
    session.rpc.resolve({ turn: { id: 'turn-B' } })
    await firstSend
    await tick()
  }
})

for (const outcome of ['ack', 'transport loss', 'refusal']) {
  it(`A late ${outcome} after its timeout does not fail or rebind pending B (#10160)`, async () => {
    const ctx = boot()
    const { session } = ctx
    const firstRpc = session.rpc
    const firstAdmissions = []
    const firstSend = session.sendMessage('first turn', [], { onInputAdmission: (value) => firstAdmissions.push(value) })
    const admissions = []
    await queueB(ctx, admissions)
    session.rpc = Promise.withResolvers()
    session._failTurn('Codex turn timed out with no result')
    await tick()
    const pendingB = session._activeTurn
    try {
      if (outcome === 'ack') firstRpc.resolve({ turn: { id: 'turn-A' } })
      else firstRpc.reject(Object.assign(new Error(outcome), outcome === 'refusal' ? { jsonRpcCode: -32600 } : {}))
      await firstSend
      assert.equal(firstAdmissions.length, 1)
      assert.equal(session._activeTurn, pendingB, 'A late outcome must not end B')
      assert.equal(pendingB.turnId, null, 'A late ack must not bind B')
      assert.deepEqual(admissions, [])
      session.rpc.resolve({ turn: { id: 'turn-B' } })
      await tick()
      assert.deepEqual(admissions, [{ status: 'accepted', delivery: 'dispatch_started' }])
    } finally {
      firstRpc.resolve({ turn: { id: 'turn-A' } })
      session.rpc.resolve({ turn: { id: 'turn-B' } })
      await firstSend
      await tick()
    }
  })
}
