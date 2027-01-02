import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

for (const [kind, code, sentence] of [
  ['contended', 75, dir => `Another Chroxy server is already using this data folder (${dir}). Stop it, then start Chroxy again.`],
  ['unsupported', 78, dir => `Chroxy can't lock its data folder (${dir}) on this system, so it did not start. The server log has the reason.`],
  ['error', 74, dir => `Chroxy couldn't open the lock file in ${dir}. Check the folder's permissions and free space.`],
  ['ordinary', 1, () => 'Fatal error: Error: original error'],
]) it(`child entry point exits ${code} for ${kind} with the expected text`, t => {
  const dir = mkdtempSync(join(tmpdir(), 'child-lock-exit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const url = name => new URL('../src/' + name, import.meta.url).href
  const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', `
    import { mock } from 'node:test'
    import { StateLockRefusal } from ${JSON.stringify(url('state-owner.js'))}
    mock.module(${JSON.stringify(url('utils/is-entry-point.js'))}, { namedExports: { isEntryPoint: () => true } })
    mock.module(${JSON.stringify(url('server-cli.js'))}, { namedExports: {
      startCliServer: async () => { throw ${kind === 'ordinary' ? "new Error('original error')" : `new StateLockRefusal('${kind}', 'private detail')`} }
    } })
    await import(${JSON.stringify(url('server-cli-child.js'))})
  `], { encoding: 'utf8', timeout: 10000, env: { ...process.env, HOME: dir, USERPROFILE: dir, CHROXY_CONFIG_DIR: dir } })
  assert.equal(result.status, code, result.stderr)
  const output = result.stdout + result.stderr
  assert.ok(output.includes(sentence(dir)), output)
  if (kind !== 'ordinary') {
    assert.equal(output.includes('private detail'), false)
    assert.equal(output.includes('Fatal error:'), false)
    assert.equal(/\n\s+at /.test(output), false)
  } else assert.ok(/\n\s+at /.test(output), 'ordinary error retains its stack')
})
