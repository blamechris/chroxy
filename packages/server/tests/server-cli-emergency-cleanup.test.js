import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { emergencyCleanup, emergencyCleanupSync } from '../src/server-cli.js'

/**
 * #5369: the two extracted teardown helpers. Previously the teardown chain was
 * hand-written 4 times across startCliServer's error/crash paths; these tests
 * pin the two distinct SHAPES the extraction must preserve:
 *   - emergencyCleanup     — async, startup-error, awaits tunnel.stop()
 *   - emergencyCleanupSync — sync, crash, NEVER awaits tunnel.stop()
 *
 * Safety: emergencyCleanupSync calls the real removeConnectionInfo(), which
 * unlinks ~/.chroxy/connection.json. Redirect CHROXY_CONFIG_DIR to a temp dir
 * so the crash-path tests can never delete the operator's live connection file
 * (and the unlink just no-ops with ENOENT, swallowed internally).
 */

let prevConfigDir
before(() => {
  prevConfigDir = process.env.CHROXY_CONFIG_DIR
  process.env.CHROXY_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'emergency-cleanup-test-'))
})
after(() => {
  if (prevConfigDir === undefined) delete process.env.CHROXY_CONFIG_DIR
  else process.env.CHROXY_CONFIG_DIR = prevConfigDir
})

const silent = { warn() {}, error() {}, info() {} }

function startupFakes() {
  const calls = []
  return {
    calls,
    logger: silent,
    tunnel: { stop: async () => { calls.push('tunnel.stop') } },
    wsServer: { close: () => calls.push('wsServer.close') },
    mdnsService: { stop: () => calls.push('mdns.stop') },
    bonjourInstance: { destroy: () => calls.push('bonjour.destroy') },
    tokenManager: { destroy: () => calls.push('token.destroy') },
    pairingManager: { destroy: () => calls.push('pairing.destroy') },
    sessionManager: { destroyAll: () => calls.push('destroyAll') },
  }
}

describe('emergencyCleanup (#5369 — async startup-error teardown)', () => {
  it('stops/destroys every component in the deliberate startup-error order', async () => {
    const f = startupFakes()
    await emergencyCleanup(f)
    assert.deepEqual(f.calls, [
      'tunnel.stop', 'wsServer.close', 'mdns.stop', 'bonjour.destroy',
      'token.destroy', 'pairing.destroy', 'destroyAll',
    ])
  })

  it('isolates a failing step so the rest still run', async () => {
    const f = startupFakes()
    f.wsServer.close = () => { throw new Error('close boom') }
    await emergencyCleanup(f)
    // close threw but every later step still executed.
    assert.ok(f.calls.includes('destroyAll'), 'destroyAll runs despite wsServer.close throwing')
    assert.ok(f.calls.includes('pairing.destroy'))
  })

  it('is safe when components are absent (optional chaining)', async () => {
    // All undefined — must not throw.
    await emergencyCleanup({ logger: silent })
  })

  it('awaits tunnel.stop before resolving', async () => {
    const order = []
    await emergencyCleanup({
      logger: silent,
      tunnel: { stop: () => new Promise((r) => setTimeout(() => { order.push('tunnel-stopped'); r() }, 5)) },
      sessionManager: { destroyAll: () => order.push('destroyAll') },
    })
    // destroyAll ran AFTER the awaited tunnel.stop resolved.
    assert.deepEqual(order, ['tunnel-stopped', 'destroyAll'])
  })
})

describe('emergencyCleanupSync (bounded async crash teardown)', () => {
  it('waits for one final write before sockets close', async () => {
    const calls = []
    let acknowledge
    const pending = emergencyCleanupSync({
      kind: 'Test crash',
      tunnel: { stop: () => calls.push('tunnel.stop') },
      wsServer: { broadcastShutdown: r => calls.push(`broadcast:${r}`), close: () => calls.push('ws.close') },
      sessionManager: { destroyAll() {
        calls.push('destroyAll')
        return new Promise(resolve => { acknowledge = resolve })
      } },
      logger: silent,
    })
    assert.deepEqual(calls, ['broadcast:crash', 'destroyAll'])
    acknowledge(true)
    await pending
    assert.deepEqual(calls, ['broadcast:crash', 'destroyAll', 'ws.close', 'tunnel.stop'])
  })

  it('continues teardown when the final write throws a Symbol', async () => {
    let closed = false, attempts = 0
    await emergencyCleanupSync({
      kind: 'Test crash',
      wsServer: { broadcastShutdown() {}, close() { closed = true } },
      sessionManager: { destroyAll() { attempts++; throw Symbol('boom') } },
      logger: silent,
    })
    assert.equal(closed, true)
    assert.equal(attempts, 1)
  })

  it('does not await a hung tunnel stop', async () => {
    let stopCalled = false
    await emergencyCleanupSync({
      kind: 'Test crash',
      tunnel: { stop: () => { stopCalled = true; return new Promise(() => {}) } },
      wsServer: { broadcastShutdown() {}, close() {} },
      sessionManager: { destroyAll() { return true } },
      logger: silent,
    })
    assert.equal(stopCalled, true)
  })

  it('is safe when components are absent', async () => {
    await emergencyCleanupSync({ kind: 'k', logger: silent })
  })
})
