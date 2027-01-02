import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { flushAndDestroy, handleDrain } from '../src/server-cli-child.js'
import { awaitFinalStateWrite } from '../src/server-cli/final-state-write.js'

function makeFakes() {
  const calls = []
  const sessionManager = { destroyAll: () => { calls.push('destroyAll'); return true } }
  const wsServer = {
    broadcastShutdown: (reason, eta) => calls.push(`broadcast:${reason}:${eta}`),
    close: () => calls.push('close'),
  }
  const logger = { error: () => {}, info: () => {}, warn: () => {} }
  return { calls, sessionManager, wsServer, logger }
}

describe('server-cli-child flushAndDestroy', () => {
  it('holds drain_complete until the final write acknowledges', async () => {
    let acknowledge
    const sent = []
    const pending = handleDrain(30000, {
      sessionManager: { allIdle: () => true, destroyAll: () => new Promise(resolve => { acknowledge = resolve }) },
      wsServer: { broadcastShutdown() {}, setDraining() {} },
      send: message => sent.push(message),
    })
    assert.deepEqual(sent, [])
    acknowledge(true)
    await pending
    assert.deepEqual(sent, [{ type: 'drain_complete' }])
  })

  it('waits for the single final write before closing sockets', async () => {
    const { calls, sessionManager, wsServer, logger } = makeFakes()
    let acknowledge
    sessionManager.destroyAll = () => { calls.push('destroyAll'); return new Promise(resolve => { acknowledge = resolve }) }
    const pending = flushAndDestroy(sessionManager, wsServer, 'shutdown', logger)
    assert.deepEqual(calls, ['broadcast:shutdown:0', 'destroyAll'])
    acknowledge(true)
    await pending
    assert.deepEqual(calls, ['broadcast:shutdown:0', 'destroyAll', 'close'])
  })

  it('forwards the crash reason and makes one write attempt', async () => {
    const { calls, sessionManager, wsServer, logger } = makeFakes()
    await flushAndDestroy(sessionManager, wsServer, 'crash', logger)
    assert.deepEqual(calls, ['broadcast:crash:0', 'destroyAll', 'close'])
  })

  for (const failure of ['throw', 'reject', 'false']) it(`logs a ${failure} final write and still closes sockets`, async () => {
    const { calls, sessionManager, wsServer, logger } = makeFakes()
    sessionManager.destroyAll = () => {
      calls.push('destroyAll')
      if (failure === 'throw') throw new Error('disk full')
      if (failure === 'reject') return Promise.reject(new Error('disk full'))
      return false
    }
    let logged = false
    logger.error = () => { logged = true }
    await flushAndDestroy(sessionManager, wsServer, 'shutdown', logger)
    assert.ok(logged)
    assert.deepEqual(calls, ['broadcast:shutdown:0', 'destroyAll', 'close'])
  })

  it('tolerates absent components before startup', async () => {
    await flushAndDestroy(null, null, 'crash', { error: () => {} })
  })
})

describe('final state write deadline', () => {
  for (const ack of [
    { result: 'failed' }, { result: 'unconfirmed' }, { result: 'superseded' },
    { result: 'published', durabilityUnconfirmed: true },
    { result: 'published', durabilityUnconfirmed: 'directory fsync failed' },
  ]) it(`does not confirm ${ack.result}${ack.durabilityUnconfirmed ? ' without durability' : ''}`, async () => {
    assert.equal(await awaitFinalStateWrite({ destroyAll: () => Promise.resolve(ack) }), false)
  })

  it('confirms a published durable acknowledgement', async () => {
    assert.equal(await awaitFinalStateWrite({ destroyAll: () => Promise.resolve({ result: 'published' }) }), true)
  })

  it('bounds the wait independently of a late acknowledgement without retrying', async () => {
    let expire, acknowledge, attempts = 0, armedMs
    const pending = awaitFinalStateWrite({ destroyAll() {
      attempts++
      return new Promise(resolve => { acknowledge = resolve })
    } }, {
      timeoutMs: 2000,
      setTimer(fn, ms) { expire = fn; armedMs = ms; return 'timer' },
      clearTimer() {},
    })
    assert.equal(armedMs, 2000)
    expire()
    assert.equal(await pending, false)
    acknowledge(true)
    assert.equal(await pending, false)
    assert.equal(attempts, 1)
  })
})
