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
      session._isBusy = true
      await session.sendMessage('follow-up', [], {
        clientMessageId: 'm-B', onInputAdmission: (admission) => admissions.push(admission),
      })
      session._isBusy = false
      session.dequeueNextOutgoing()
      await new Promise((resolve) => process.nextTick(resolve))
      assert.deepEqual(session.getQueuedFollowUps(), [{ id: 'm-B', text: 'follow-up' }])
      admissions.length = 0 // enqueue is a separate admission
      const notify = (notificationMethod, notificationParams) => session._client.emit('notification', {
        method: notificationMethod, params: { threadId: 'thread-10160', ...notificationParams },
      })
      try {
        // Other threads and already ended turns cannot admit this dispatch.
        session._client.emit('notification', { method, params: { ...params, threadId: 'other-thread' } })
        session._noteNativeTurnEnded('old-turn')
        notify('turn/completed', { turn: { id: 'old-turn', status: 'completed' } })
        assert.equal(admissions.length, 0)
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
