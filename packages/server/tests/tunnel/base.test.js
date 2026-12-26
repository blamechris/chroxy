import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'events'
import { BaseTunnelAdapter } from '../../src/tunnel/base.js'
import { waitForEvent, recordTimerArms } from '../test-helpers.js'
import { addLogListener, removeLogListener } from '../../src/logger.js'

/**
 * Concrete test adapter with configurable _startTunnel behavior.
 */
class TestAdapter extends BaseTunnelAdapter {
  constructor({ port, mode, config, startBehavior }) {
    super({ port, mode, config })
    this._startBehavior = startBehavior || (() => ({ httpUrl: 'https://test.example.com', wsUrl: 'wss://test.example.com' }))
    this._startCallCount = 0
  }

  static get name() { return 'test' }
  static get capabilities() {
    return { modes: ['default'], stableUrl: false, binaryName: 'test-bin', setupRequired: false, installHint: 'npm install test-bin' }
  }

  async _startTunnel() {
    this._startCallCount++
    const result = await this._startBehavior(this._startCallCount)

    // Simulate a process for stop() to work
    if (!this.process) {
      const fakeProc = new EventEmitter()
      fakeProc.kill = () => {
        fakeProc.killed = true
      }
      this.process = fakeProc
    }

    this.url = result.httpUrl
    return result
  }
}

describe('BaseTunnelAdapter', () => {
  describe('start()', () => {
    it('resets recovery state and calls _startTunnel', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.recoveryAttempt = 2

      const result = await adapter.start()

      assert.equal(adapter.recoveryAttempt, 0)
      assert.equal(adapter.intentionalShutdown, false)
      assert.equal(result.httpUrl, 'https://test.example.com')
      assert.equal(adapter._startCallCount, 1)

      await adapter.stop()
    })

    it('retries _startTunnel after a transient failure', async () => {
      const adapter = new TestAdapter({
        port: 3000,
        startBehavior: (attempt) => {
          if (attempt === 1) throw new Error('cloudflared exited with code 1 before establishing tunnel')
          return { httpUrl: 'https://recovered.example.com', wsUrl: 'wss://recovered.example.com' }
        },
      })
      adapter.recoveryBackoffs = [10, 20, 30]

      const result = await adapter.start()

      assert.equal(adapter._startCallCount, 2)
      assert.equal(result.httpUrl, 'https://recovered.example.com')

      await adapter.stop()
    })

    it('throws after maxStartAttempts when every attempt fails', async () => {
      const adapter = new TestAdapter({
        port: 3000,
        startBehavior: () => { throw new Error('persistent failure') },
      })
      adapter.recoveryBackoffs = [10, 20, 30]

      await assert.rejects(adapter.start(), /persistent failure/)
      assert.equal(adapter._startCallCount, adapter.maxStartAttempts)
    })

    it('aborts mid-retry when stop() is called during the cold-start sleep', async (t) => {
      const adapter = new TestAdapter({
        port: 3000,
        startBehavior: () => { throw new Error('boom') },
      })
      // Long backoff so the test would hang for ~30s without abort.
      adapter.recoveryBackoffs = [30_000, 30_000, 30_000]

      // #7041: not an elapsed-time bound. Record the backoff sleep the retry loop
      // arms (clamped to 2s of real time so a regressed abort fails fast rather
      // than sitting out 30s) and require that stop() cancelled it before it fired.
      const arms = recordTimerArms(t, { realDelay: (ms) => Math.min(ms, 2000) })
      const startPromise = adapter.start()
      // Trigger stop() during the first cold-start backoff sleep.
      setTimeout(() => { adapter.stop().catch(() => {}) }, 50)

      await assert.rejects(startPromise, /boom/)
      const backoff = arms.filter((a) => a.ms === 30_000)
      assert.equal(backoff.length, 1, 'the first cold-start backoff sleep was armed')
      assert.equal(backoff[0].fired, false, 'stop() during cold-start sleep must cancel it, not let it run out')
      assert.equal(adapter._startCallCount, 1, 'should not retry after abort')
    })
  })

  describe('stop()', () => {
    it('sets intentionalShutdown, clears process and url', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      await adapter.start()

      assert.ok(adapter.process)
      assert.ok(adapter.url)

      await adapter.stop()

      assert.equal(adapter.intentionalShutdown, true)
      assert.equal(adapter.process, null)
      assert.equal(adapter.url, null)
    })
  })

  describe('_handleUnexpectedExit()', () => {
    it('does nothing when intentionalShutdown is true', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.intentionalShutdown = true

      let lostFired = false
      adapter.on('tunnel_lost', () => { lostFired = true })

      await adapter._handleUnexpectedExit(0, null)

      assert.equal(lostFired, false)
    })

    it('emits tunnel_lost on unexpected exit', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.recoveryBackoffs = [10, 20, 30]

      const lostPromise = waitForEvent(adapter, 'tunnel_lost')

      // Don't await — let recovery run
      const recoveryPromise = adapter._handleUnexpectedExit(1, null)

      const lostEvent = await lostPromise
      assert.equal(lostEvent.code, 1)
      assert.equal(lostEvent.signal, null)

      // Let recovery finish
      await recoveryPromise
      await adapter.stop()
    })

    it('emits tunnel_recovering with backoff info', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.recoveryBackoffs = [10, 20, 30]

      const recoveringPromise = waitForEvent(adapter, 'tunnel_recovering')

      const recoveryPromise = adapter._handleUnexpectedExit(1, null)

      const event = await recoveringPromise
      assert.equal(event.attempt, 1)
      assert.equal(event.delayMs, 10)

      await recoveryPromise
      await adapter.stop()
    })

    it('logs and emits how long recovery took (#9970)', async () => {
      const entries = []
      const listener = (e) => entries.push(e)
      addLogListener(listener)
      try {
        const adapter = new TestAdapter({ port: 3000 })
        adapter.recoveryBackoffs = [30, 60, 90]
        const recovered = waitForEvent(adapter, 'tunnel_recovered')
        const recovery = adapter._handleUnexpectedExit(0, null)
        const event = await recovered
        await recovery
        await adapter.stop()
        assert.ok(Number.isFinite(event.durationMs) && event.durationMs >= 25, `durationMs=${event.durationMs}`)
        const line = entries.find((e) => /Recovery successful/.test(e.message))
        assert.ok(line, 'recovery outcome must be logged')
        assert.equal(line.level, 'info')
        assert.match(line.message, new RegExp(`\\(${event.durationMs}ms since the tunnel was lost\\)`))
      } finally {
        removeLogListener(listener)
      }
    })

    it('emits tunnel_recovered on successful recovery', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.recoveryBackoffs = [10, 20, 30]

      const recoveredPromise = waitForEvent(adapter, 'tunnel_recovered')

      const recovery = adapter._handleUnexpectedExit(1, null)

      const event = await recoveredPromise
      assert.equal(event.httpUrl, 'https://test.example.com')
      assert.equal(event.wsUrl, 'wss://test.example.com')
      assert.equal(event.attempt, 1)
      assert.equal(adapter.recoveryAttempt, 0, 'Should reset on success')

      await recovery
      await adapter.stop()
    })

    it('emits tunnel_url_changed when URL changes on recovery', async () => {
      let callCount = 0
      const adapter = new TestAdapter({
        port: 3000,
        startBehavior: () => {
          callCount++
          const url = callCount === 1 ? 'https://old.example.com' : 'https://new.example.com'
          return { httpUrl: url, wsUrl: url.replace('https://', 'wss://') }
        },
      })
      adapter.recoveryBackoffs = [10, 20, 30]

      // Set initial state as if we had a previous URL
      await adapter.start()
      assert.equal(adapter.url, 'https://old.example.com')

      const urlChangedPromise = waitForEvent(adapter, 'tunnel_url_changed')

      const recovery = adapter._handleUnexpectedExit(1, null)

      const event = await urlChangedPromise
      assert.equal(event.oldUrl, 'https://old.example.com')
      assert.equal(event.newUrl, 'https://new.example.com')

      await recovery
      await adapter.stop()
    })

    it('does NOT emit tunnel_url_changed when URL stays the same', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.recoveryBackoffs = [10, 20, 30]

      await adapter.start()

      let urlChangedFired = false
      adapter.on('tunnel_url_changed', () => { urlChangedFired = true })

      const recoveredPromise = waitForEvent(adapter, 'tunnel_recovered')

      const recovery = adapter._handleUnexpectedExit(1, null)
      await recoveredPromise
      await new Promise(resolve => setTimeout(resolve, 50))

      assert.equal(urlChangedFired, false)

      await recovery
      await adapter.stop()
    })

    it('stops recovery when intentionalShutdown is set during backoff', async () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.recoveryBackoffs = [200, 400, 600]

      const recoveringPromise = waitForEvent(adapter, 'tunnel_recovering')

      const recovery = adapter._handleUnexpectedExit(1, null)
      await recoveringPromise

      // Stop during backoff
      adapter.intentionalShutdown = true

      await recovery

      // Should have stopped after first attempt was scheduled but not completed new spawn
      assert.equal(adapter._startCallCount, 0, 'Should not have spawned during recovery (shutdown during backoff)')
    })

    it('emits tunnel_failed (recoveryOngoing) after max fast attempts but KEEPS RETRYING (2026-04-11 audit Task #2)', async () => {
      // Pre-audit: the adapter bailed after maxRecoveryAttempts and
      // left the process port-bound but unreachable forever. Post-fix:
      // tunnel_failed still fires at the round boundary (back-compat)
      // but carries recoveryOngoing:true, AND the loop keeps going
      // with capped exponential backoff until stop() is called or
      // recovery succeeds.
      let callCount = 0
      const adapter = new TestAdapter({
        port: 3000,
        startBehavior: () => {
          callCount++
          throw new Error(`Recovery attempt ${callCount} failed`)
        },
      })
      adapter.recoveryBackoffs = [10, 20, 30]
      adapter.maxRetryBackoffMs = 50 // keep long-tail fast for tests

      const failedPromise = waitForEvent(adapter, 'tunnel_failed')
      const roundExhaustedPromise = waitForEvent(adapter, 'tunnel_recovery_exhausted_round')

      // Kick off recovery; don't await — the loop is now infinite.
      const recoveryPromise = adapter._handleUnexpectedExit(1, null)

      // Wait for the round-exhausted signal + the back-compat tunnel_failed
      const roundEvent = await roundExhaustedPromise
      const failedEvent = await failedPromise

      assert.equal(roundEvent.attempts, 3)
      assert.equal(roundEvent.lastExitCode, 1)
      assert.ok(typeof roundEvent.nextBackoffMs === 'number' && roundEvent.nextBackoffMs > 0,
        'round-exhausted event must include the next retry delay')
      assert.ok(failedEvent.message.includes('3 attempts'))
      assert.equal(failedEvent.recoveryOngoing, true,
        'tunnel_failed must signal recoveryOngoing:true (not a permanent giveup)')

      // Wait for 2 more attempts past the fast round (event-driven, not
      // wall-clock) — this is the proof the loop doesn't give up. Fixes #2811.
      await new Promise((resolve) => {
        const check = () => {
          if (callCount >= 5) {
            adapter.removeListener('tunnel_recovering', check)
            resolve()
          }
        }
        adapter.on('tunnel_recovering', check)
        check() // in case we already passed 5
      })
      assert.ok(callCount >= 5,
        `adapter should keep retrying past the fast round; got callCount=${callCount}`)

      adapter.intentionalShutdown = true
      await adapter.stop()
      await recoveryPromise
    })

    it('emits all tunnel_recovering events during the fast round', async () => {
      const adapter = new TestAdapter({
        port: 3000,
        startBehavior: () => {
          throw new Error('fail')
        },
      })
      adapter.recoveryBackoffs = [10, 20, 30]
      adapter.maxRetryBackoffMs = 50

      const recoveringEvents = []
      adapter.on('tunnel_recovering', (info) => recoveringEvents.push(info))

      const recoveryPromise = adapter._handleUnexpectedExit(1, null)

      // Event-driven wait: wait for at least 3 recovering events from
      // the fast round instead of wall-clock sleep. Fixes #2811.
      await new Promise((resolve) => {
        const check = () => {
          if (recoveringEvents.length >= 3) {
            adapter.removeListener('tunnel_recovering', check)
            resolve()
          }
        }
        adapter.on('tunnel_recovering', check)
        check()
      })
      adapter.intentionalShutdown = true
      await adapter.stop()
      await recoveryPromise

      assert.ok(recoveringEvents.length >= 3,
        `expected >=3 recovering events from fast round, got ${recoveringEvents.length}`)
      assert.equal(recoveringEvents[0].attempt, 1)
      assert.equal(recoveringEvents[0].delayMs, 10)
      assert.equal(recoveringEvents[1].attempt, 2)
      assert.equal(recoveringEvents[1].delayMs, 20)
      assert.equal(recoveringEvents[2].attempt, 3)
      assert.equal(recoveringEvents[2].delayMs, 30)
    })

    it('_backoffForAttempt uses fast schedule then exponential capped at maxRetryBackoffMs', () => {
      const adapter = new TestAdapter({ port: 3000 })
      adapter.recoveryBackoffs = [3000, 6000, 12000]
      adapter.maxRetryBackoffMs = 60000

      // Fast schedule
      assert.equal(adapter._backoffForAttempt(1), 3000)
      assert.equal(adapter._backoffForAttempt(2), 6000)
      assert.equal(adapter._backoffForAttempt(3), 12000)
      // Long-tail: double from last fast value
      assert.equal(adapter._backoffForAttempt(4), 24000) // 12000 * 2
      assert.equal(adapter._backoffForAttempt(5), 48000) // 12000 * 4
      assert.equal(adapter._backoffForAttempt(6), 60000) // 12000 * 8 = 96000 → capped
      assert.equal(adapter._backoffForAttempt(7), 60000) // capped
      assert.equal(adapter._backoffForAttempt(100), 60000) // still capped
    })

    it('recovery round emits tunnel_recovery_exhausted_round only ONCE per outage', async () => {
      // Guards against notification spam — the consumer should see
      // exactly one "round exhausted" event per outage, not one per
      // retry after the fast round.
      const adapter = new TestAdapter({
        port: 3000,
        startBehavior: () => { throw new Error('fail') },
      })
      adapter.recoveryBackoffs = [10, 20, 30]
      adapter.maxRetryBackoffMs = 50

      const roundEvents = []
      adapter.on('tunnel_recovery_exhausted_round', (e) => roundEvents.push(e))

      const recoveryPromise = adapter._handleUnexpectedExit(1, null)
      await new Promise((r) => setTimeout(r, 200))
      adapter.intentionalShutdown = true
      await recoveryPromise

      assert.equal(roundEvents.length, 1,
        'tunnel_recovery_exhausted_round must be emitted exactly once per outage')
    })
  })

  describe('hasStableUrl', () => {
    it('returns false by default', () => {
      const adapter = new TestAdapter({ port: 3000 })
      assert.equal(adapter.hasStableUrl, false)
    })
  })

  describe('static methods', () => {
    it('setup is a no-op by default', async () => {
      await BaseTunnelAdapter.setup({}) // Should not throw
    })
  })
})
