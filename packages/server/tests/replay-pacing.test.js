/**
 * #9924 — the paced replay loop (ws-history.js, replay-pacing.js): a fixed 32 KB
 * pause threshold per socket, admission up to twice that, and refill the moment
 * the socket has sent what it holds (an empty write queued behind it completes),
 * with a 20 ms poll as the backstop.
 *
 * No link rate is inferred. On a slow link a frame that is not paced (the answer
 * to a tap) waits behind at most about 64 KB of replay plus one entry. On a fast
 * link the loop refills as soon as the socket's write queue has been sent, so its
 * throughput comes from the link, not from 32 KB per 20 ms poll.
 *
 * The link here completes each write, in order, at its exact simulated time, and
 * calls each write's callback then, as a socket's writable queue does.
 *
 * The end-to-end case (12 sessions over 1 Mbit/s with a 500 ms round trip, a tap
 * answered within 2 s) is in connect-bootstrap-budget.test.js; the real `ws`
 * sender with permessage-deflate is in replay-pacing-ws-deflate.test.js.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { REPLAY_PACE_MIN_BYTES, REPLAY_PACE_FALLBACK_MS, REPLAY_DEFLATE_RECHECK_MS, markReplayFlush, replayAwaitsDeflate } from '../src/replay-pacing.js'
import { sendChunkedWithBackpressure, scheduleAfterDrain, REPLAY_ADMIT_CEILING } from '../src/ws-history.js'
import { REPLAY_BACKPRESSURE_MAX_WAIT_MS } from '@chroxy/protocol'
import { replayLaneDepth } from '../src/replay-lane.js'
import { installVirtualClock } from './virtual-clock.js'

const MAX_PAUSE = 256 * 1024
const KB = 1024
const POLL_MS = 20
// The pause threshold at the floor, the admission ceiling twice that.
const PACED_CEILING = REPLAY_PACE_MIN_BYTES * (REPLAY_ADMIT_CEILING / MAX_PAUSE)

/** A socket double that records writes and completes them only when told. */
function heldSocket() {
  const writes = []
  return {
    writes,
    destroyed: false,
    writableEnded: false,
    get writableLength() { return writes.reduce((n, w) => n + w.chunk.length, 0) },
    write(chunk, cb) { writes.push({ chunk, cb }) },
    /** Complete the oldest write. */
    complete(err) { const w = writes.shift(); if (w.cb) w.cb(err) },
  }
}

describe('#9924 — replay pacing: the flush mark', () => {
  it('queues one empty write behind what the socket holds and calls back when it completes', () => {
    const socket = heldSocket()
    socket.write(Buffer.alloc(3000))
    let calls = 0
    assert.equal(typeof markReplayFlush({ readyState: 1, _socket: socket }, () => { calls++ }), 'function')
    assert.equal(socket.writes.length, 2)
    assert.equal(socket.writes[1].chunk.length, 0, 'no byte on the wire')
    socket.complete()
    assert.equal(calls, 0, 'not before the bytes ahead of it')
    socket.complete()
    assert.equal(calls, 1)
  })

  it('one mark per socket: a second caller waits on the pending one; a withdrawn caller is not called', () => {
    const socket = heldSocket()
    socket.write(Buffer.alloc(3000))
    const ws = { readyState: 1, _socket: socket }
    const called = []
    const withdrawA = markReplayFlush(ws, () => called.push('a'))
    markReplayFlush(ws, () => called.push('b'))
    assert.equal(socket.writes.length, 2, 'one empty write')
    withdrawA()
    socket.complete()
    socket.complete()
    assert.deepEqual(called, ['b'])
    socket.write(Buffer.alloc(10))
    markReplayFlush(ws, () => called.push('c'))
    assert.equal(socket.writes.length, 2, 'a new mark once the last one completed')
  })

  it('arms nothing on an empty, closed, ended or absent socket, and a failed write never calls back', () => {
    const empty = heldSocket()
    assert.equal(markReplayFlush({ readyState: 1, _socket: empty }, () => assert.fail()), null)
    assert.equal(empty.writes.length, 0)
    const full = () => { const s = heldSocket(); s.write(Buffer.alloc(10)); return s }
    assert.equal(markReplayFlush({ readyState: 2, _socket: full() }, () => assert.fail()), null)
    assert.equal(markReplayFlush({ readyState: 1, _socket: Object.assign(full(), { destroyed: true }) }, () => assert.fail()), null)
    assert.equal(markReplayFlush({ readyState: 1, _socket: Object.assign(full(), { writableEnded: true }) }, () => assert.fail()), null)
    assert.equal(markReplayFlush({ readyState: 1 }, () => assert.fail()), null)
    assert.equal(markReplayFlush({ readyState: 1, _socket: {} }, () => assert.fail()), null)
    const failing = full()
    assert.notEqual(markReplayFlush({ readyState: 1, _socket: failing }, () => assert.fail('called back on error')), null)
    failing.complete()
    failing.complete(new Error('EPIPE'))
  })

  it('reads "only deflate input left" from an empty socket queue under a non-zero bufferedAmount', () => {
    const socket = heldSocket()
    assert.equal(replayAwaitsDeflate({ bufferedAmount: 5000, _socket: socket }), true)
    assert.equal(replayAwaitsDeflate({ bufferedAmount: 0, _socket: socket }), false)
    socket.write(Buffer.alloc(10))
    assert.equal(replayAwaitsDeflate({ bufferedAmount: 5000, _socket: socket }), false)
    assert.equal(replayAwaitsDeflate({ bufferedAmount: 5000 }), false)
  })
})

describe('#9924 — replay pacing in the paced loop', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  /**
   * A socket on a link of `bytesPerMs`: each write leaves, in order, at its exact
   * simulated time, and its callback runs then (an empty write right after the
   * one before it), as a socket's writable queue does.
   * `wholeWrites`: report the buffer as the real `ws` socket does (Node's writable
   * queue holds each write whole until its last byte has gone); otherwise byte-wise.
   */
  function makeLink(bytesPerMs, { wholeWrites = false } = {}) {
    const later = globalThis.setTimeout // the virtual clock's, captured before any test wraps it
    const queue = [] // { len, cb }
    let headSince = 0
    const total = () => queue.reduce((n, w) => n + w.len, 0)
    const startHead = () => {
      headSince = Date.now()
      later(finishHead, queue[0].len / bytesPerMs)
    }
    const finishHead = () => {
      const w = queue.shift()
      if (w.len) ws.lastByteAt = Date.now()
      if (queue.length) startHead()
      if (w.cb) w.cb()
    }
    const push = (len, cb) => {
      queue.push({ len, cb })
      if (queue.length === 1) startHead()
    }
    const socket = {
      destroyed: false,
      writableEnded: false,
      marks: 0,
      get writableLength() { return total() },
      write(chunk, cb) { if (chunk.length === 0) socket.marks++; push(chunk.length, cb) },
    }
    const ws = {
      readyState: 1,
      _socket: socket,
      peak: 0,
      written: 0,
      closes: [],
      lastByteAt: 0,
      get bufferedAmount() {
        if (!queue.length) return 0
        if (wholeWrites) return total()
        return total() - Math.min(queue[0].len, (Date.now() - headSince) * bytesPerMs)
      },
      send(data) {
        ws.written += data.length
        push(data.length)
        ws.peak = Math.max(ws.peak, ws.bufferedAmount)
      },
      close(code) { ws.closes.push(code); ws.readyState = 3 },
      idle: () => queue.length === 0,
    }
    return ws
  }

  /** Run a replay of `entries` to its last byte; returns the simulated ms. */
  function replay(ws, entries) {
    const start = clock.now()
    let done = false
    sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
    for (let i = 0; i < 200_000 && (!done || !ws.idle()) && ws.readyState === 1; i++) clock.advance(POLL_MS)
    assert.ok(done, 'the replay finished')
    return ws.lastByteAt - start
  }

  for (const wholeWrites of [false, true]) {
    const model = wholeWrites ? 'whole-write buffer' : 'byte-wise buffer'

    it(`${model}: on a 1 Mbit/s link the buffer stays within the paced ceiling and the link never idles`, () => {
      const ws = makeLink(125, { wholeWrites })
      const ms = replay(ws, Array.from({ length: 300 }, (_, i) => ({ i, body: 'x'.repeat(3000) })))
      const bound = PACED_CEILING + 3100
      assert.ok(ws.peak <= bound, `queued ${ws.peak} bytes, bound ${bound}`)
      const ideal = ws.written / 125
      assert.ok(ms <= ideal * 1.02 + 40, `took ${ms} ms; the link needs ${ideal} ms`)
    })

    it(`${model}: 100 KB entries over 1 Mbit/s queue one at a time beside the floor`, () => {
      const ws = makeLink(125, { wholeWrites })
      replay(ws, Array.from({ length: 12 }, (_, i) => ({ i, body: 'x'.repeat(100 * KB) })))
      assert.ok(ws.peak <= REPLAY_PACE_MIN_BYTES + 101 * KB, `queued ${ws.peak} bytes`)
    })

    for (const [label, rate] of [['100 Mbit/s', 12_500], ['20 Mbit/s', 2_500], ['4 Mbit/s', 500]]) {
      it(`${model}: on a ${label} link the replay keeps the link's pace (refilled when the socket has sent, not on the poll)`, (t) => {
        const ws = makeLink(rate, { wholeWrites })
        const ms = replay(ws, Array.from({ length: 2000 }, (_, i) => ({ i, body: 'x'.repeat(4000) })))
        const ideal = ws.written / rate
        t.diagnostic(`${model} ${label}: last byte at ${Math.round(ms)} ms; the link needs ${Math.round(ideal)} ms`)
        // 8 MB; 32 KB per 20 ms poll would cap it at 1.6 MB/s.
        assert.ok(ms <= ideal * 1.2, `took ${ms} ms; the link needs ${ideal} ms`)
        assert.ok(ws.peak <= PACED_CEILING + 4100, `queued ${ws.peak} bytes`)
      })
    }

    it(`${model}: a 2 KB live frame pending at every 20 ms poll does not hold a 100 Mbit/s link to the poll`, (t) => {
      // A live frame lands just before each backstop poll would run, so no poll
      // ever finds the buffer empty. The refill runs when the socket has sent what
      // it held, so it never waits for one.
      const ws = makeLink(12_500, { wholeWrites })
      const live = 'l'.repeat(2000)
      const schedule = globalThis.setTimeout
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay === POLL_MS) schedule(() => { if (ws.readyState === 1) ws.send(live) }, POLL_MS - 0.001)
        return schedule(fn, delay, ...args)
      }
      try {
        const ms = replay(ws, Array.from({ length: 2000 }, (_, i) => ({ i, body: 'x'.repeat(4000) })))
        const ideal = ws.written / 12_500
        t.diagnostic(`${model} 100 Mbit/s with live frames: last byte at ${Math.round(ms)} ms; the link needs ${Math.round(ideal)} ms`)
        assert.ok(ms <= ideal * 1.2, `took ${ms} ms; the link needs ${ideal} ms`)
      } finally {
        globalThis.setTimeout = schedule
      }
    })
  }

  it('a socket with no write queue to mark (no `_socket`) still paces at the floor by polling', () => {
    const ws = makeLink(125)
    delete ws._socket
    const start = clock.now()
    let done = false
    sendChunkedWithBackpressure(ws, Array.from({ length: 100 }, (_, i) => ({ i, body: 'x'.repeat(3000) })), {
      emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true },
    })
    for (let i = 0; i < 10_000 && (!done || !ws.idle()); i++) clock.advance(POLL_MS)
    assert.ok(done)
    assert.ok(ws.peak <= PACED_CEILING + 3100, `queued ${ws.peak} bytes`)
    assert.ok(ws.lastByteAt - start <= (ws.written / 125) * 1.02 + 40)
  })

  describe('at most one flush mark per parked wait, inert once the wait is over', () => {
    const parked = () => {
      const socket = heldSocket()
      socket.write(Buffer.alloc(100 * KB))
      const ws = {
        readyState: 1,
        _socket: socket,
        get bufferedAmount() { return socket.writableLength + ws.deflating },
        deflating: 0,
        close(code) { ws.closed = code; ws.readyState = 3 },
      }
      const marks = () => socket.writes.filter((w) => w.chunk.length === 0).length
      return { ws, socket, marks }
    }

    it('resumes when the mark completes; one mark at a time across polls', () => {
      const { ws, socket, marks } = parked()
      let resumed = 0
      scheduleAfterDrain(ws, () => { resumed++ }, { threshold: REPLAY_PACE_MIN_BYTES })
      assert.equal(marks(), 1)
      clock.advance(10 * POLL_MS)
      assert.equal(marks(), 1, 'polls add no second mark')
      socket.complete() // the 100 KB
      socket.complete() // the mark
      clock.flush()
      assert.equal(resumed, 1)
      assert.equal(marks(), 0)
      clock.advance(100)
      assert.equal(resumed, 1, 'resumed once')
    })

    it('a mark that completes with too much left marks again behind the newer bytes; with only deflate input left it looks again in a moment', () => {
      const { ws, socket, marks } = parked()
      let resumed = 0
      scheduleAfterDrain(ws, () => { resumed++ }, { threshold: REPLAY_PACE_MIN_BYTES })
      socket.write(Buffer.alloc(40 * KB)) // live frames after the mark
      socket.complete()
      socket.complete() // the mark: 40 KB still queued
      assert.equal(resumed, 0)
      assert.equal(marks(), 1, 'marked again behind the 40 KB')
      socket.complete() // the 40 KB
      ws.deflating = 50 * KB // a batch still being compressed
      socket.complete() // the second mark: nothing in the socket to mark behind
      assert.equal(marks(), 0)
      ws.deflating = 0
      clock.advance(REPLAY_DEFLATE_RECHECK_MS)
      clock.flush()
      assert.equal(resumed, 1, `looked again after ${REPLAY_DEFLATE_RECHECK_MS} ms, not at the ${POLL_MS} ms poll`)
    })

    it('a mark completing after a close, an interrupt or the stall close does nothing', () => {
      for (const way of ['close', 'interrupt', 'stall']) {
        const { ws, socket } = parked()
        let cancelled = 0
        scheduleAfterDrain(ws, () => assert.fail(`${way}: resumed`), {
          threshold: REPLAY_PACE_MIN_BYTES,
          onCancel: () => { cancelled++ },
          interrupt: way === 'interrupt' ? () => true : undefined,
        })
        if (way === 'close') ws.readyState = 3
        clock.advance(way === 'stall' ? REPLAY_BACKPRESSURE_MAX_WAIT_MS + POLL_MS : POLL_MS)
        if (way === 'stall') assert.equal(ws.closed, 1013)
        assert.equal(cancelled, way === 'interrupt' ? 0 : 1, way)
        socket.complete()
        socket.complete()
        clock.advance(100)
        assert.equal(cancelled, way === 'interrupt' ? 0 : 1, `${way}: nothing more`)
      }
    })
  })

  it('a stall keeps ONE no-progress deadline across the fallback resume and every re-park', () => {
    // A frozen 200 KB buffer and a next entry too big for the room the fixed
    // ceiling leaves: the chunk-entry gate parks at the paced 32 KB, the fallback
    // resumes at 5 s against the fixed 256 KB, admission parks again. All of it
    // is one stall: the socket is closed 1013 at 30 s, not 35 s.
    const socket = heldSocket()
    socket.write(Buffer.alloc(200 * KB))
    const ws = {
      readyState: 1,
      bufferedAmount: 200 * KB,
      _socket: socket,
      closes: [],
      send() { throw new Error('nothing may be written onto a frozen buffer') },
      close(code) { ws.closes.push({ code, at: clock.now() - startedAt }); ws.readyState = 3 },
    }
    const startedAt = clock.now()
    let emitted = 0
    sendChunkedWithBackpressure(ws, [{ type: 'tool_result', toolUseId: 't', result: 'x'.repeat(300 * KB) }], {
      emit: () => { emitted++ },
      onDone: () => {},
    })
    clock.advance(REPLAY_BACKPRESSURE_MAX_WAIT_MS - 40)
    assert.equal(ws.readyState, 1, 'still open just before the deadline')
    assert.ok(socket.writes.filter((w) => w.chunk.length === 0).length <= 1, 'one mark at a time')
    clock.advance(80)
    assert.equal(emitted, 0)
    assert.equal(ws.closes.length, 1, `closed once: ${JSON.stringify(ws.closes)}`)
    assert.equal(ws.closes[0].code, 1013)
    assert.ok(ws.closes[0].at <= REPLAY_BACKPRESSURE_MAX_WAIT_MS + 20, `closed at +${ws.closes[0].at} ms`)
    assert.equal(replayLaneDepth(ws), 0, 'the lane was released')
  })

  it('live traffic that holds the buffer above the paced threshold falls back to the fixed one, never to the 1013 close', () => {
    // 1 Mbit/s, and live frames sent just fast enough to hold the buffer near 100 KB:
    // above the paced 32 KB floor for good (every completed mark finds newer live
    // frames queued), under the fixed 256 KB threshold.
    const ws = makeLink(125, { wholeWrites: true })
    const entries = Array.from({ length: 30 }, (_, i) => ({ i, body: 'x'.repeat(40 * KB) }))
    let done = false
    sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
    const live = 'l'.repeat(2500)
    let steps = 0
    for (; steps < (3 * REPLAY_BACKPRESSURE_MAX_WAIT_MS) / POLL_MS && !done && ws.readyState === 1; steps++) {
      if (ws.bufferedAmount < 100 * KB) ws.send(live)
      clock.advance(POLL_MS)
    }
    assert.deepEqual(ws.closes, [], 'the drain wait never closed the socket')
    assert.ok(done, `the replay finished (after ${steps * POLL_MS} ms)`)
    assert.ok(steps * POLL_MS >= REPLAY_PACE_FALLBACK_MS, 'it waited for its paced threshold first')
  })
})
