import { after, afterEach, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

const sources = await import('../src/claude-setting-sources.js')
let verification
mock.module('../src/claude-setting-sources.js', {
  namedExports: {
    ...sources,
    projectSettingsDecidedWithoutScan: () => null,
    projectSettingsAllowedAsync: () => verification.promise,
  },
})
const { SdkSession } = await import('../src/sdk-session.js')
const { SessionManager } = await import('../src/session-manager.js')
const { registerProvider } = await import('../src/providers.js')
const { sendOutgoingQueueSnapshot } = await import('../src/ws-history.js')

class OfflineSdkSession extends SdkSession {
  start() { this._processReady = true }
  _fetchSupportedModels() {}
}
declareUnknownCustomization(OfflineSdkSession)
registerProvider('sdk-followup-restart-10160', OfflineSdkSession)

const dir = mkdtempSync(join(tmpdir(), 'sdk-followup-restart-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const managers = []
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.destroyAll()
    await manager._persistence.whenIdle()
  }
})

function managerAt(stateFilePath) {
  const manager = new SessionManager({ skipPreflight: true, defaultCwd: dir, stateFilePath })
  managers.push(manager)
  return manager
}

for (const started of [false, true]) {
  it(`SDK follow-up recovery after a flush write ${started ? 'after' : 'before'} query creation (#10160)`, async () => {
    verification = Promise.withResolvers()
    const stateFilePath = join(dir, `state-${started}.json`)
    const manager = managerAt(stateFilePath)
    const sid = manager.createSession({ cwd: dir, provider: 'sdk-followup-restart-10160' })
    const session = manager._sessions.get(sid).session
    const queryEnd = Promise.withResolvers()
    const queryStarted = Promise.withResolvers()
    let queries = 0
    session._callQuery = () => {
      queries++
      queryStarted.resolve()
      return {
        async *[Symbol.asyncIterator]() { await queryEnd.promise },
        close: () => queryEnd.resolve(),
      }
    }
    // No binary is launched: this test exercises the SDK's actual sendMessage
    // and folder-verification path, with only query() replaced above.
    session.resolvedBinary = '/fake/claude'
    const admissions = []
    manager.recordUserInput(sid, 'follow-up', 'm-B')
    session._isBusy = true
    await session.sendMessage('follow-up', [], {
      clientMessageId: 'm-B',
      onInputAdmission: (admission) => admissions.push(admission),
    })
    session._isBusy = false
    session.dequeueNextOutgoing()
    try {
      await new Promise((resolve) => process.nextTick(resolve))
      assert.equal(session._pendingDecisions.size, 1, 'folder verification is still pending')
      assert.equal(queries, 0, 'no query exists while verification is pending')
      if (started) {
        verification.resolve(true)
        let timeout
        try {
          await Promise.race([
            queryStarted.promise,
            new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('SDK query did not start')), 2000) }),
          ])
        } finally {
          clearTimeout(timeout)
        }
        assert.equal(admissions.at(-1).delivery, 'dispatch_started')
      }
      await manager._persistence.whenIdle()
      // Copy the on-disk snapshot without a graceful shutdown or another persist.
      const crashPath = join(dir, `crash-${started}.json`)
      copyFileSync(stateFilePath, crashPath)
      const restarted = managerAt(crashPath)
      assert.equal(restarted.restoreState(), sid)
      const row = restarted.getHistory(sid).find((entry) => entry.messageId === 'm-B')
      assert.equal(row.notSentReason, started ? undefined : 'daemon_restarted')
      assert.equal(row.content, 'follow-up')
      const frames = []
      sendOutgoingQueueSnapshot({ sessionManager: restarted, send: (_ws, frame) => frames.push(frame) }, {}, sid)
      assert.deepEqual(frames[0].droppedClientMessageIds, started ? undefined : ['m-B'])
      assert.equal(restarted._sessions.get(sid).session.outgoingQueueLength, 0)
      const saved = JSON.parse(readFileSync(stateFilePath, 'utf8')).sessions[0]
      assert.deepEqual(saved.pendingFollowUps, started ? undefined : [{ id: 'm-B', text: 'follow-up' }])
    } finally {
      session._destroying = true
      verification.resolve(true)
      queryEnd.resolve()
      await new Promise((resolve) => setImmediate(resolve))
    }
  })
}

async function heldFollowUp(session, manager, sid, id) {
  verification = Promise.withResolvers()
  manager.recordUserInput(sid, id, id)
  session._isBusy = true
  await session.sendMessage(id, [], { clientMessageId: id })
  session._isBusy = false
  session.dequeueNextOutgoing()
  await new Promise((resolve) => process.nextTick(resolve))
  assert.equal(session._pendingDecisions.size, 1, 'folder verification is held')
}

for (const count of [1, 21]) {
  it(`${count} stopped SDK preflights retire recovery without crowding out later follow-ups (#10160)`, async () => {
    const stateFilePath = join(dir, `stopped-${count}.json`)
    const manager = managerAt(stateFilePath)
    const sid = manager.createSession({ cwd: dir, provider: 'sdk-followup-restart-10160' })
    const session = manager._sessions.get(sid).session
    session._callQuery = () => assert.fail('a stopped preflight must not start a query')
    for (let i = 0; i < count; i++) {
      await heldFollowUp(session, manager, sid, `stopped-${i}`)
      await session.interrupt()
      verification.resolve(true)
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(session._pendingDecisions.size, 0)
    }
    if (count === 21) {
      session._isBusy = true
      manager.recordUserInput(sid, 'still queued', 'later')
      await session.sendMessage('still queued', [], { clientMessageId: 'later' })
    }
    await manager._persistence.whenIdle()
    const saved = JSON.parse(readFileSync(stateFilePath, 'utf8')).sessions[0]
    assert.deepEqual(saved.pendingFollowUps, count === 1 ? undefined : [{ id: 'later', text: 'still queued' }])
    assert.deepEqual(session.getQueuedFollowUps(), count === 1 ? [] : [{ id: 'later', text: 'still queued' }])
    const crashPath = join(dir, `stopped-crash-${count}.json`)
    copyFileSync(stateFilePath, crashPath)
    const restarted = managerAt(crashPath)
    assert.equal(restarted.restoreState(), sid)
    assert.equal(restarted.getHistory(sid).filter((row) => row.notSentReason === 'daemon_restarted').length, count === 1 ? 0 : 1)
    if (count === 21) assert.equal(restarted.getHistory(sid).find((row) => row.messageId === 'later').notSentReason, 'daemon_restarted')
  })
}

it('destroy drops a flushed SDK recovery entry even while verification is held (#10160)', async () => {
  const manager = managerAt(join(dir, 'destroyed.json'))
  const sid = manager.createSession({ cwd: dir, provider: 'sdk-followup-restart-10160' })
  const session = manager._sessions.get(sid).session
  await heldFollowUp(session, manager, sid, 'destroyed')
  try {
    session.destroy()
    assert.deepEqual(session.getQueuedFollowUps(), [])
  } finally {
    verification.resolve(true)
    await new Promise((resolve) => setImmediate(resolve))
  }
})
