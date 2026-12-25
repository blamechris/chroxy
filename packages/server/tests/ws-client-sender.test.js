import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createClientSender } from '../src/ws-client-sender.js'
import { metrics } from '../src/metrics.js'
import { createKeyPair, deriveSharedKey, decrypt, DIRECTION_SERVER } from '@chroxy/store-core/crypto'

describe('createClientSender', () => {
  let log
  let send

  beforeEach(() => {
    log = { error: () => {} }
    send = createClientSender(log)
  })

  describe('plain send (no encryption)', () => {
    it('sends JSON-serialized message via ws.send', () => {
      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = { _seq: 0 }
      const msg = { type: 'test', data: 'hello' }

      send(ws, client, msg)

      assert.equal(sent.length, 1)
      const parsed = JSON.parse(sent[0])
      assert.equal(parsed.type, 'test')
      assert.equal(parsed.data, 'hello')
      assert.equal(parsed.seq, 1)
    })

    it('increments sequence number on each send', () => {
      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = { _seq: 0 }

      send(ws, client, { type: 'a' })
      send(ws, client, { type: 'b' })
      send(ws, client, { type: 'c' })

      assert.equal(JSON.parse(sent[0]).seq, 1)
      assert.equal(JSON.parse(sent[1]).seq, 2)
      assert.equal(JSON.parse(sent[2]).seq, 3)
      assert.equal(client._seq, 3)
    })

    it('sends without seq when client is undefined', () => {
      const sent = []
      const ws = { send: (data) => sent.push(data) }

      send(ws, undefined, { type: 'test' })

      const parsed = JSON.parse(sent[0])
      assert.equal(parsed.type, 'test')
      assert.equal(parsed.seq, undefined)
    })
  })

  describe('encrypted send', () => {
    it('encrypts message when client has encryptionState', () => {
      const serverKp = createKeyPair()
      const clientKp = createKeyPair()
      const serverShared = deriveSharedKey(clientKp.publicKey, serverKp.secretKey)
      const clientShared = deriveSharedKey(serverKp.publicKey, clientKp.secretKey)

      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = {
        _seq: 0,
        encryptionState: {
          sharedKey: serverShared,
          sendNonce: 0,
        },
      }

      send(ws, client, { type: 'secret', payload: 'data' })

      assert.equal(sent.length, 1)
      const envelope = JSON.parse(sent[0])
      assert.equal(envelope.type, 'encrypted')
      assert.equal(typeof envelope.d, 'string')
      assert.equal(envelope.n, 0)

      // Decrypt and verify
      const parsed = decrypt(envelope, clientShared, 0, DIRECTION_SERVER)
      assert.equal(parsed.type, 'secret')
      assert.equal(parsed.payload, 'data')
      assert.equal(parsed.seq, 1)
    })

    it('increments sendNonce after each encrypted send', () => {
      const serverKp = createKeyPair()
      const clientKp = createKeyPair()
      const serverShared = deriveSharedKey(clientKp.publicKey, serverKp.secretKey)

      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = {
        _seq: 0,
        encryptionState: {
          sharedKey: serverShared,
          sendNonce: 0,
        },
      }

      send(ws, client, { type: 'a' })
      send(ws, client, { type: 'b' })

      assert.equal(client.encryptionState.sendNonce, 2)
    })
  })

  describe('post-auth queue', () => {
    it('queues messages when encryptionPending and postAuthQueue exist', () => {
      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = {
        _seq: 0,
        encryptionPending: true,
        postAuthQueue: [],
      }

      send(ws, client, { type: 'queued1' })
      send(ws, client, { type: 'queued2' })

      assert.equal(sent.length, 0)
      assert.equal(client.postAuthQueue.length, 2)
      assert.equal(client.postAuthQueue[0].type, 'queued1')
      assert.equal(client.postAuthQueue[1].type, 'queued2')
      // Sequence should not have been incremented
      assert.equal(client._seq, 0)
    })

    it('does not queue if encryptionPending is false', () => {
      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = {
        _seq: 0,
        encryptionPending: false,
        postAuthQueue: [],
      }

      send(ws, client, { type: 'test' })

      assert.equal(sent.length, 1)
      assert.equal(client.postAuthQueue.length, 0)
    })
  })

  describe('flush overflow buffering', () => {
    it('buffers messages into _flushOverflow when client._flushing is true', () => {
      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = {
        _seq: 0,
        _flushing: true,
      }

      send(ws, client, { type: 'overflow1' })
      send(ws, client, { type: 'overflow2' })

      assert.equal(sent.length, 0)
      assert.equal(client._flushOverflow.length, 2)
      assert.equal(client._flushOverflow[0].type, 'overflow1')
      assert.equal(client._seq, 0)
    })

    it('appends to existing _flushOverflow array', () => {
      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = {
        _seq: 0,
        _flushing: true,
        _flushOverflow: [{ type: 'existing' }],
      }

      send(ws, client, { type: 'new' })

      assert.equal(client._flushOverflow.length, 2)
      assert.equal(client._flushOverflow[0].type, 'existing')
      assert.equal(client._flushOverflow[1].type, 'new')
    })

    it('drains _flushOverflow in order with strictly ascending _seq stamps (#2745)', () => {
      // End-to-end ordering check that exercises createClientSender's monotonic
      // _seq counter through the full flush-overflow path. Replays the production
      // sequence: messages arrive while _flushing=true (queued into _flushOverflow),
      // then ws-history-style drain re-sends them with _flushing=false so each gets
      // a stamped _seq.
      const sent = []
      const ws = { send: (data) => sent.push(data) }
      const client = { _seq: 0, _flushing: true }

      // Phase 1: enqueue 5 messages while flushing — they land in _flushOverflow,
      // _seq stays 0, nothing is written to the wire.
      const enqueued = [
        { type: 'msg', n: 1 },
        { type: 'msg', n: 2 },
        { type: 'msg', n: 3 },
        { type: 'msg', n: 4 },
        { type: 'msg', n: 5 },
      ]
      for (const m of enqueued) send(ws, client, m)
      assert.equal(sent.length, 0, 'no messages sent while _flushing=true')
      assert.equal(client._flushOverflow.length, 5)
      assert.equal(client._seq, 0, '_seq not advanced while buffered')

      // Phase 2: drain the overflow exactly the way ws-history.js does — clear the
      // flushing flag, snapshot+empty the queue, then re-feed each message through
      // the same sender so each one picks up its monotonic seq.
      const drained = client._flushOverflow.slice()
      client._flushOverflow = []
      client._flushing = false
      for (const m of drained) send(ws, client, m)

      // All 5 messages reached the wire in original order.
      assert.equal(sent.length, 5)
      const parsed = sent.map(s => JSON.parse(s))
      assert.deepEqual(parsed.map(p => p.n), [1, 2, 3, 4, 5], 'enqueue order preserved')

      // _seq is strictly ascending and matches the drain order.
      const seqs = parsed.map(p => p.seq)
      assert.deepEqual(seqs, [1, 2, 3, 4, 5], '_seq stamps strictly ascending from 1')
      assert.equal(client._seq, 5, 'client._seq advanced for each drained message')
    })
  })

  describe('error handling', () => {
    it('logs error when ws.send throws', () => {
      const errors = []
      log.error = (msg) => errors.push(msg)

      const ws = { send: () => { throw new Error('connection closed') } }
      const client = { _seq: 0 }

      // Should not throw
      send(ws, client, { type: 'test' })

      assert.equal(errors.length, 1)
      assert.match(errors[0], /Send error: connection closed/)
    })

    it('does not throw when ws.send fails', () => {
      log.error = () => {}
      const ws = { send: () => { throw new Error('fail') } }
      const client = { _seq: 0 }

      assert.doesNotThrow(() => {
        send(ws, client, { type: 'test' })
      })
    })

    it('still increments seq even when send fails', () => {
      log.error = () => {}
      const ws = { send: () => { throw new Error('fail') } }
      const client = { _seq: 0 }

      send(ws, client, { type: 'test' })
      assert.equal(client._seq, 1)
    })
  })

  // #5721 — the delivery boolean callers gate crypto state on (the eager
  // handshake's auth_ok). The catch swallows the throw, so the return value is
  // the only observable signal that a frame did NOT reach the wire.
  describe('delivery return value (#5721)', () => {
    it('returns true when ws.send succeeds', () => {
      const ws = { send: () => {}, bufferedAmount: 0 }
      assert.equal(send(ws, { _seq: 0 }, { type: 'test' }), true)
    })

    it('returns false when ws.send throws (swallowed internally)', () => {
      log.error = () => {}
      const ws = { send: () => { throw new Error('half-open') } }
      assert.equal(send(ws, { _seq: 0 }, { type: 'test' }), false)
    })

    it('returns false when the client was already evicted', () => {
      const ws = { send: () => {}, bufferedAmount: 0 }
      assert.equal(send(ws, { _seq: 0, _evicted: true }, { type: 'test' }), false)
    })

    it('returns true when the message is queued (encryptionPending)', () => {
      const ws = { send: () => {}, bufferedAmount: 0 }
      const client = { _seq: 0, encryptionPending: true, postAuthQueue: [] }
      assert.equal(send(ws, client, { type: 'test' }), true)
      assert.equal(client.postAuthQueue.length, 1)
    })

    it('returns true when the message is buffered (_flushing)', () => {
      const ws = { send: () => {}, bufferedAmount: 0 }
      const client = { _seq: 0, _flushing: true }
      assert.equal(send(ws, client, { type: 'test' }), true)
      assert.equal(client._flushOverflow.length, 1)
    })
  })

  describe('backpressure eviction dedupe (#4834)', () => {
    /**
     * Build a fake ws whose bufferedAmount is set per-call (simulating a
     * client that's already past the evict threshold and stays that way
     * because ws.close() is async and CLOSED hasn't taken effect yet).
     */
    function createBackpressureWs({ bufferedAmount }) {
      const ws = {
        bufferedAmount,
        closed: false,
        closeCount: 0,
        closeCode: null,
        closeReason: null,
        sentCount: 0,
        send() {
          ws.sentCount++
          // bufferedAmount stays high — ws.close() hasn't drained yet
        },
        close(code, reason) {
          ws.closed = true
          ws.closeCount++
          ws.closeCode = code
          ws.closeReason = reason
        },
      }
      return ws
    }

    beforeEach(() => {
      metrics.reset()
    })

    it('logs eviction EXACTLY ONCE across N synchronous sends past the evict threshold', () => {
      const warns = []
      log.warn = (msg) => warns.push(msg)
      // Use small thresholds for the test
      send = createClientSender(log, { warnThreshold: 100, evictThreshold: 1000 })

      const ws = createBackpressureWs({ bufferedAmount: 2000 })
      const client = { id: 'c1', _seq: 0 }

      // Fire 10 sends in rapid succession on the same client; bufferedAmount
      // stays above evictThreshold across all of them.
      for (let i = 0; i < 10; i++) {
        send(ws, client, { type: 'msg', i })
      }

      const evictionWarns = warns.filter((w) => /evicting client/.test(w))
      assert.equal(evictionWarns.length, 1, 'eviction warn logged exactly once')
    })

    it('#9924: the eviction log names the frame type and byte count that crossed the limit', () => {
      const warns = []
      log.warn = (msg) => warns.push(msg)
      send = createClientSender(log, { warnThreshold: 100, evictThreshold: 1000 })
      const sent = []
      const ws = { bufferedAmount: 0, send(data) { sent.push(data); ws.bufferedAmount += data.length }, close: () => {} }
      const client = { id: 'c9', _seq: 0 }

      send(ws, client, { type: 'small', body: 'x'.repeat(100) })
      assert.equal(warns.filter((w) => /evicting/.test(w)).length, 0, 'under the limit: no eviction')
      // Multi-byte text: the logged size is UTF-8 bytes (what bufferedAmount
      // counts), not the string's UTF-16 length (R8).
      send(ws, client, { type: 'tool_result', result: '文'.repeat(1500) })

      const crossing = Buffer.byteLength(sent[1], 'utf8')
      assert.ok(crossing > sent[1].length, 'the fixture is one where the two measures differ')
      const eviction = warns.find((w) => /evicting client c9/.test(w))
      assert.ok(eviction, 'evicted')
      assert.ok(eviction.includes('type=tool_result'), `names the frame type: ${eviction}`)
      assert.ok(eviction.includes(`frameBytes=${crossing}`), `names the crossing frame's size ${crossing}: ${eviction}`)
      assert.deepEqual(client._evictionInfo, { type: 'tool_result', frameBytes: crossing, bufferedAmount: ws.bufferedAmount })
    })

    it('increments backpressure.disconnects EXACTLY ONCE across N synchronous sends past the evict threshold', () => {
      log.warn = () => {}
      send = createClientSender(log, { warnThreshold: 100, evictThreshold: 1000 })

      const ws = createBackpressureWs({ bufferedAmount: 2000 })
      const client = { id: 'c1', _seq: 0 }

      for (let i = 0; i < 10; i++) {
        send(ws, client, { type: 'msg', i })
      }

      assert.equal(metrics.get('backpressure.disconnects'), 1, 'metric incremented exactly once')
    })

    it('calls ws.close(4008, ...) EXACTLY ONCE across N synchronous sends past the evict threshold', () => {
      log.warn = () => {}
      send = createClientSender(log, { warnThreshold: 100, evictThreshold: 1000 })

      const ws = createBackpressureWs({ bufferedAmount: 2000 })
      const client = { id: 'c1', _seq: 0 }

      for (let i = 0; i < 10; i++) {
        send(ws, client, { type: 'msg', i })
      }

      assert.equal(ws.closeCount, 1, 'ws.close called exactly once')
      assert.equal(ws.closeCode, 4008)
    })

    it('sets sticky client._evicted flag on first eviction', () => {
      log.warn = () => {}
      send = createClientSender(log, { warnThreshold: 100, evictThreshold: 1000 })

      const ws = createBackpressureWs({ bufferedAmount: 2000 })
      const client = { id: 'c1', _seq: 0 }

      send(ws, client, { type: 'test' })
      assert.equal(client._evicted, true, 'client marked evicted')
    })

    it('eviction dedupe is per-client (a different client object still evicts)', () => {
      const warns = []
      log.warn = (msg) => warns.push(msg)
      send = createClientSender(log, { warnThreshold: 100, evictThreshold: 1000 })

      // Client A — evicts
      const wsA = createBackpressureWs({ bufferedAmount: 2000 })
      const clientA = { id: 'cA', _seq: 0 }
      for (let i = 0; i < 5; i++) send(wsA, clientA, { type: 'a', i })

      // Client B — a brand new object, different ws, also past threshold
      const wsB = createBackpressureWs({ bufferedAmount: 2000 })
      const clientB = { id: 'cB', _seq: 0 }
      for (let i = 0; i < 5; i++) send(wsB, clientB, { type: 'b', i })

      const evictionWarnsA = warns.filter((w) => /evicting client cA/.test(w))
      const evictionWarnsB = warns.filter((w) => /evicting client cB/.test(w))
      assert.equal(evictionWarnsA.length, 1, 'client A evicted exactly once')
      assert.equal(evictionWarnsB.length, 1, 'client B evicted exactly once')
      assert.equal(metrics.get('backpressure.disconnects'), 2, 'one disconnect per client')
      assert.equal(wsA.closeCount, 1)
      assert.equal(wsB.closeCount, 1)
    })
  })
})
