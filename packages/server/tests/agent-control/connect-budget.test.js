import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { AgentControlClient, TimeoutError } from '../../src/agent-control/client.js'

function makeClient(t, handshakeMs) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })

  class FakeWebSocket extends EventEmitter {
    OPEN = 1
    readyState = 1

    constructor() {
      super()
      queueMicrotask(() => this.emit('open'))
    }

    send(raw) {
      const msg = JSON.parse(raw)
      if (msg.type === 'auth') {
        queueMicrotask(() => {
          // Consume handshake time without firing its timer: auth has arrived,
          // but connect's continuation has not started the pong wait yet.
          t.mock.timers.setTime(1000 + handshakeMs)
          this.emit('message', JSON.stringify({ type: 'auth_ok', encryption: 'optional' }))
        })
      } else if (msg.type === 'ping') {
        queueMicrotask(() => t.mock.timers.tick(Math.max(1, 100 - handshakeMs)))
      }
    }

    close() {}
  }

  const client = new AgentControlClient({
    url: 'ws://daemon.example',
    token: ['fixture', 'connect', 'budget'].join('-'),
    connectTimeoutMs: 100,
    silent: true,
    WebSocketImpl: FakeWebSocket,
  })
  t.after(() => client.close())
  return client
}

describe('connect budget diagnostics', () => {
  it('names the exhausted budget before waiting for WebSocket open', async (t) => {
    const client = makeClient(t, 0)
    const ws = new EventEmitter()
    const rejected = assert.rejects(client._waitForOpen(ws, 0), {
      name: 'TimeoutError',
      code: 'TIMEOUT',
      message: 'connect budget (connectTimeoutMs=100ms) was used up before the wait began for: WebSocket open',
    })
    t.mock.timers.tick(1)
    await rejected
    assert.equal(ws.listenerCount('open'), 0)
    assert.equal(ws.listenerCount('error'), 0)
  })

  for (const handshakeMs of [100, 101]) {
    it(`names the exhausted connect budget before waiting for pong after a ${handshakeMs}ms handshake`, async (t) => {
      const client = makeClient(t, handshakeMs)
      await assert.rejects(client.connect(), {
        name: 'TimeoutError',
        code: 'TIMEOUT',
        message: 'connect budget (connectTimeoutMs=100ms) was used up before the wait began for: pong',
      })
      assert.equal(client.state, 'error')
      assert.equal(client.listenerCount('_handshake'), 0)
      assert.equal(client._handshakeAbortListeners.size, 0)
    })
  }

  it('keeps the elapsed-time message when the pong wait starts with budget and times out', async (t) => {
    const client = makeClient(t, 65)
    await assert.rejects(client.connect(), (err) => {
      assert.ok(err instanceof TimeoutError)
      assert.equal(err.code, 'TIMEOUT')
      assert.equal(err.message, 'timed out after 35ms waiting for: pong')
      return true
    })
    assert.equal(client.listenerCount('_handshake'), 0)
    assert.equal(client._handshakeAbortListeners.size, 0)
  })
})
