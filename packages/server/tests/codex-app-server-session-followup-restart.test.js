import { after, afterEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

const evidence = [
  ['turn/started', { turn: { id: 'turn-10160' } }],
  ['item/agentMessage/delta', { turnId: 'turn-10160', delta: 'answer' }],
  ['item/commandExecution/outputDelta', { turnId: 'turn-10160', itemId: 'cmd-1', delta: 'output' }],
  ['item/reasoning/textDelta', { turnId: 'turn-10160', itemId: 'reasoning-1', delta: 'reasoning' }],
  ['item/started', { turnId: 'turn-10160', item: { id: 'item-1', type: 'agentMessage' } }],
  ['item/completed', { turnId: 'turn-10160', item: { id: 'item-1', type: 'agentMessage', text: 'answer' } }],
  ['turn/completed', { turn: { id: 'turn-10160', status: 'completed' } }],
]

for (const [method, params] of evidence) {
  for (const rpcFails of [false, true]) {
    it(`${method} before the RPC ${rpcFails ? 'failure' : 'acknowledgement'} settles Codex recovery once (#10160)`, async () => {
      const stateFilePath = join(dir, `${method.replaceAll('/', '-')}-${rpcFails}.json`)
      const manager = new SessionManager({ skipPreflight: true, defaultCwd: dir, stateFilePath })
      managers.push(manager)
      const sid = manager.createSession({ cwd: dir, provider: 'codex-followup-restart-10160' })
      const session = manager._sessions.get(sid).session
      const admissions = []
      manager.recordUserInput(sid, 'follow-up', 'm-B')
      session._openTurn('old-turn')
      await session.sendMessage('follow-up', [], {
        clientMessageId: 'm-B', onInputAdmission: (admission) => admissions.push(admission),
      })
      session._failTurn('Codex turn timed out with no result')
      await new Promise((resolve) => process.nextTick(resolve))
      assert.deepEqual(session.getQueuedFollowUps(), [{ id: 'm-B', text: 'follow-up' }])
      admissions.length = 0 // enqueue is a separate admission
      const notify = (notificationMethod, notificationParams) => session._client.emit('notification', {
        method: notificationMethod, params: { threadId: 'thread-10160', ...notificationParams },
      })
      try {
        // Other threads and locally ended turns cannot admit this dispatch.
        session._client.emit('notification', { method, params: { ...params, threadId: 'other-thread' } })
        notify('turn/completed', { turn: { id: 'old-turn', status: 'completed' } })
        assert.equal(admissions.length, 0)
        // Item output and completion need a start that binds this dispatch first.
        if (method !== 'turn/started') notify('turn/started', { turn: { id: 'turn-10160' } })
        notify(method, params)
        assert.deepEqual(session.getQueuedFollowUps(), [], 'native turn evidence retires recovery before the RPC ack')
        assert.deepEqual(admissions, [{ status: 'accepted', delivery: 'dispatch_started' }])
        if (method !== 'turn/completed') notify('turn/completed', { turn: { id: 'turn-10160', status: 'completed' } })
        manager._persistQueueChange()
        await manager._persistence.whenIdle()
        assert.equal(JSON.parse(readFileSync(stateFilePath, 'utf8')).sessions[0].pendingFollowUps, undefined)
        session._openTurn('next-turn')
        if (rpcFails) session.rpc.reject(new Error('lost acknowledgement'))
        else session.rpc.resolve({ turn: { id: 'turn-10160' } })
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(admissions.length, 1, 'the late RPC acknowledgement must not report again')
        assert.equal(session._activeTurn?.turnId, 'next-turn', 'a late RPC outcome must not end the next turn')
      } finally {
        session.rpc.resolve({ turn: { id: 'turn-10160' } })
        await new Promise((resolve) => setImmediate(resolve))
      }
    })
  }
}

const unrelatedNotifications = [
  ['locally ended item delta', 'local', 'item/agentMessage/delta', { turnId: 'turn-A', delta: 'old answer' }],
  ['locally ended completion', 'local', 'turn/completed', { turn: { id: 'turn-A', status: 'completed' } }],
  ['locally ended start', 'local', 'turn/started', { turn: { id: 'turn-A' } }],
  ['natively ended item delta', 'native', 'item/agentMessage/delta', { turnId: 'turn-A', delta: 'old answer' }],
  ['natively ended completion', 'native', 'turn/completed', { turn: { id: 'turn-A', status: 'completed' } }],
  ['natively ended start', 'native', 'turn/started', { turn: { id: 'turn-A' } }],
  ['unbound item delta', 'local', 'item/agentMessage/delta', { turnId: 'unknown-turn', delta: 'unbound answer' }],
  ['unbound completion', 'local', 'turn/completed', { turn: { id: 'unknown-turn', status: 'completed' } }],
  ['item delta without turnId', 'local', 'item/agentMessage/delta', { delta: 'unidentified answer' }],
  ['completion without turnId', 'local', 'turn/completed', { turn: { status: 'completed' } }],
  ['start without turnId', 'local', 'turn/started', { turn: {} }],
  ['previously observed start', 'local', 'turn/started', { turn: { id: 'observed-turn' } }],
]

for (const [label, ending, method, params] of unrelatedNotifications) {
  it(`${label} cannot admit a pending follow-up or suppress its explicit refusal (#10160)`, async () => {
    const stateFilePath = join(dir, `refused-${label.replaceAll(' ', '-')}.json`)
    const manager = new SessionManager({ skipPreflight: true, defaultCwd: dir, stateFilePath })
    managers.push(manager)
    const sid = manager.createSession({ cwd: dir, provider: 'codex-followup-restart-10160' })
    const session = manager._sessions.get(sid).session
    const notify = (notificationMethod, notificationParams) => session._client.emit('notification', {
      method: notificationMethod, params: { threadId: 'thread-10160', ...notificationParams },
    })
    // Exercise actual turn dispatch, queue draining and timeout bookkeeping;
    // only the RPC transport is held instead of launching a provider binary.
    const firstSend = session.sendMessage('first turn')
    session.rpc.resolve({ turn: { id: 'turn-A' } })
    await firstSend
    notify('item/agentMessage/delta', { turnId: 'observed-turn', delta: 'earlier observation' })
    session.rpc = Promise.withResolvers()
    const admissions = []
    const dequeued = []
    const output = []
    session.on('message_dequeued', (event) => dequeued.push(event))
    session.on('stream_delta', (event) => output.push(event))
    manager.recordUserInput(sid, 'follow-up', 'm-B')
    await session.sendMessage('follow-up', [], {
      clientMessageId: 'm-B', onInputAdmission: (admission) => admissions.push(admission),
    })
    if (ending === 'local') session._failTurn('Codex turn timed out with no result')
    else notify('turn/completed', { turn: { id: 'turn-A', status: 'completed' } })
    await new Promise((resolve) => process.nextTick(resolve))
    const pendingTurn = session._activeTurn
    assert.equal(pendingTurn.turnId, null)
    assert.deepEqual(session.getQueuedFollowUps(), [{ id: 'm-B', text: 'follow-up' }])
    admissions.length = 0
    try {
      notify(method, params)
      const recoveryBeforeRefusal = session.getQueuedFollowUps()
      const activeBeforeRefusal = session._activeTurn
      const boundBeforeRefusal = pendingTurn.turnId
      session.rpc.reject(Object.assign(new Error('turn already running'), { jsonRpcCode: -32600 }))
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(admissions.map(({ status, delivery }) => ({ status, delivery })), [
        { status: 'rejected', delivery: 'not_dispatched' },
      ], 'unrelated notifications cannot suppress the explicit refusal')
      assert.deepEqual(recoveryBeforeRefusal, [{ id: 'm-B', text: 'follow-up' }], 'recovery survives until refusal')
      assert.equal(activeBeforeRefusal, pendingTurn, 'unrelated completion cannot end the pending turn')
      assert.equal(boundBeforeRefusal, null, 'unrelated notifications cannot bind the dispatch')
      assert.deepEqual(output, [], 'unrelated output cannot be attributed to the follow-up')
      assert.deepEqual(dequeued.map(({ reason, notSentReason }) => ({ reason, notSentReason })), [
        { reason: 'flush', notSentReason: undefined },
        { reason: 'cancelled', notSentReason: 'refused' },
      ])
      assert.equal(manager.getHistory(sid).find((row) => row.messageId === 'm-B').notSentReason, 'refused')
      assert.deepEqual(session.getQueuedFollowUps(), [], 'rejection retires recovery with a not-sent outcome')
      await manager._persistence.whenIdle()
      assert.equal(JSON.parse(readFileSync(stateFilePath, 'utf8')).sessions[0].pendingFollowUps, undefined)
    } finally {
      session.rpc.resolve({ turn: { id: 'turn-B' } })
      await new Promise((resolve) => setImmediate(resolve))
    }
  })
}
