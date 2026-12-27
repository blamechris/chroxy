/**
 * #9924 — the paced replay loop's pause threshold per socket (replay-pacing.js):
 * it starts at the floor, doubles when the link proves fast by emptying the
 * buffer, and is cut to REPLAY_PACE_TARGET_MS of a measured slow link. A frame
 * that is not paced (the answer to a tap) then does not wait seconds behind a
 * replay on a slow link, while a fast link keeps the fixed byte thresholds and
 * its throughput.
 *
 * The end-to-end case (12 sessions over 1 Mbit/s with a 500 ms round trip, a tap
 * answered within 2 s) is in connect-bootstrap-budget.test.js; the real `ws`
 * sender with permessage-deflate is in replay-pacing-ws-deflate.test.js.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  growReplayPace, capReplayPace, beginReplayDrainWait, observeReplayDrain, endReplayDrainWait,
  replayPauseThreshold, replayDrainLevel, REPLAY_PACE_MIN_BYTES, REPLAY_PACE_TARGET_MS, REPLAY_PACE_FALLBACK_MS,
} from '../src/replay-pacing.js'
import { sendChunkedWithBackpressure, REPLAY_ADMIT_CEILING } from '../src/ws-history.js'
import { REPLAY_BACKPRESSURE_MAX_WAIT_MS } from '@chroxy/protocol'
import { replayLaneDepth } from '../src/replay-lane.js'
import { installVirtualClock } from './virtual-clock.js'

const MAX_PAUSE = 256 * 1024
const KB = 1024

describe('#9924 — replay pacing: the per-socket pause threshold', () => {
  it('starts at the floor, never above the threshold it replaces', () => {
    assert.equal(replayPauseThreshold({}, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
    assert.equal(replayPauseThreshold({}, 16 * KB), 16 * KB)
  })

  it('grows by doubling up to the fixed threshold; a cap only ever lowers it, never below the floor', () => {
    const ws = {}
    for (const expected of [64 * KB, 128 * KB, 256 * KB, 256 * KB]) {
      growReplayPace(ws, MAX_PAUSE)
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), expected)
    }
    capReplayPace(ws, 500, MAX_PAUSE) // 4 Mbit/s: 125 KB of link in 250 ms
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), 500 * REPLAY_PACE_TARGET_MS)
    capReplayPace(ws, 12_500, MAX_PAUSE)
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), 500 * REPLAY_PACE_TARGET_MS, 'a cap never raises it')
    capReplayPace(ws, 10, MAX_PAUSE)
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
    capReplayPace(ws, NaN, MAX_PAUSE)
    capReplayPace(ws, -1, MAX_PAUSE)
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
  })

  it('reads the socket\'s own write queue, not bufferedAmount, when there is one', () => {
    // bufferedAmount also counts messages waiting for deflate, at their uncompressed size.
    assert.equal(replayDrainLevel({ bufferedAmount: 9000, _socket: { writableLength: 1200 } }), 1200)
    assert.equal(replayDrainLevel({ bufferedAmount: 9000 }), 9000)
    assert.equal(replayDrainLevel({}), 0)
  })

  it('a wait that empties the buffer quickly after a real burst grows it; slowly, or after a small burst, it does not', () => {
    const run = ({ burst, emptyAt }) => {
      const ws = { bufferedAmount: 40 * KB }
      const wait = beginReplayDrainWait(ws, { now: 0, burst, max: MAX_PAUSE })
      ws.bufferedAmount = 0
      observeReplayDrain(wait, emptyAt)
      endReplayDrainWait(wait, emptyAt)
      return replayPauseThreshold(ws, MAX_PAUSE)
    }
    assert.equal(run({ burst: 40 * KB, emptyAt: 20 }), 64 * KB, 'emptied within one poll: grow')
    assert.equal(run({ burst: 40 * KB, emptyAt: REPLAY_PACE_TARGET_MS / 2 }), REPLAY_PACE_MIN_BYTES, 'took 125 ms: no proof the doubled threshold drains in time')
    assert.equal(run({ burst: 2 * KB, emptyAt: 20 }), REPLAY_PACE_MIN_BYTES, 'a 2 KB burst leaving quickly proves little')
  })

  it('a buffer that stays flat and then drops by whole writes is measured from the drop before, and cuts a grown threshold', () => {
    // 125 bytes/ms; six 100 KB writes queued. The level stays at 600 KB until the
    // first write has gone (819 ms), then 500 KB until 1638 ms, and so on. A drop
    // read against the last 20 ms poll would be 5,000 bytes/ms.
    const WRITE = 100 * KB
    const ws = { bufferedAmount: 6 * WRITE }
    for (let i = 0; i < 3; i++) growReplayPace(ws, MAX_PAUSE)
    const wait = beginReplayDrainWait(ws, { now: 0, burst: 0, max: MAX_PAUSE })
    let t = 0
    for (t = 20; ws.bufferedAmount > 2 * WRITE; t += 20) {
      ws.bufferedAmount = Math.max(0, 6 * WRITE - Math.floor((t * 125) / WRITE) * WRITE)
      observeReplayDrain(wait, t)
    }
    endReplayDrainWait(wait, t)
    // The measured rate is at most 125 bytes/ms: 31 KB in 250 ms, held at the floor.
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
  })
})

describe('#9924 — replay pacing in the paced loop', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  /**
   * A socket whose buffer drains `bytesPerMs` while simulated time passes.
   * `wholeWrites`: report the buffer as the real `ws` socket does (Node's writable
   * queue holds each write whole until its last byte has gone).
   */
  function makeLink(bytesPerMs, { wholeWrites = false } = {}) {
    const queue = []
    let partial = 0
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      peak: 0,
      written: 0,
      closes: [],
      send(data) {
        queue.push(data.length)
        ws.written += data.length
        sync()
        ws.peak = Math.max(ws.peak, ws.bufferedAmount)
      },
      close(code) { ws.closes.push(code); ws.readyState = 3 },
      step(ms = 20) {
        let budget = bytesPerMs * ms
        while (budget > 0 && queue.length) {
          const rest = queue[0] - partial
          if (rest <= budget) { budget -= rest; queue.shift(); partial = 0 } else { partial += budget; budget = 0 }
        }
        sync()
        clock.advance(ms)
      },
      idle: () => queue.length === 0,
    }
    const sync = () => {
      const total = queue.reduce((n, w) => n + w, 0)
      ws.bufferedAmount = wholeWrites ? total : total - partial
    }
    return ws
  }

  /** Run a replay of `entries` to its last byte; returns the simulated ms. */
  function replay(ws, entries) {
    let done = false
    sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
    let steps = 0
    for (; steps < 200_000 && (!done || !ws.idle()) && ws.readyState === 1; steps++) ws.step()
    assert.ok(done, 'the replay finished')
    return steps * 20
  }

  for (const wholeWrites of [false, true]) {
    const model = wholeWrites ? 'whole-write buffer' : 'byte-wise buffer'

    it(`${model}: on a 1 Mbit/s link the threshold stays at the floor and the link never idles`, () => {
      const ws = makeLink(125, { wholeWrites })
      const ms = replay(ws, Array.from({ length: 300 }, (_, i) => ({ i, body: 'x'.repeat(3000) })))
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
      // Pause threshold at the floor (32 KB), ceiling twice that, plus one entry.
      const bound = REPLAY_PACE_MIN_BYTES * (REPLAY_ADMIT_CEILING / MAX_PAUSE) + 3100
      assert.ok(ws.peak <= bound, `queued ${ws.peak} bytes, bound ${bound}`)
      const ideal = ws.written / 125
      assert.ok(ms <= ideal * 1.02 + 40, `took ${ms} ms; the link needs ${ideal} ms`)
    })

    it(`${model}: 100 KB entries over 1 Mbit/s never grow the threshold`, () => {
      // Each entry is on the link for about 820 ms, then leaves the buffer at once.
      const ws = makeLink(125, { wholeWrites })
      replay(ws, Array.from({ length: 12 }, (_, i) => ({ i, body: 'x'.repeat(100 * KB) })))
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
      assert.ok(ws.peak <= REPLAY_PACE_MIN_BYTES + 101 * KB, `queued ${ws.peak} bytes`)
    })

    it(`${model}: a threshold grown on a link that then slows to 1 Mbit/s is cut back`, () => {
      const ws = makeLink(125, { wholeWrites })
      for (let i = 0; i < 3; i++) growReplayPace(ws, MAX_PAUSE)
      replay(ws, Array.from({ length: 300 }, (_, i) => ({ i, body: 'x'.repeat(3000) })))
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
    })

    it(`${model}: on a 100 Mbit/s link the threshold reaches the fixed one within a few polls and the replay keeps the link's pace`, () => {
      const ws = makeLink(12_500, { wholeWrites })
      const ms = replay(ws, Array.from({ length: 2000 }, (_, i) => ({ i, body: 'x'.repeat(4000) })))
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), MAX_PAUSE)
      // 8 MB: the link needs about 640 ms; before pacing the loop took about 660 ms.
      const ideal = ws.written / 12_500
      assert.ok(ms <= ideal * 1.2, `took ${ms} ms; the link needs ${ideal} ms`)
    })
  }

  it('a stall keeps ONE no-progress deadline across the fallback resume and every re-park', () => {
    // A frozen 200 KB buffer on a socket never measured, and a next entry too big
    // for the room the fixed ceiling leaves: the chunk-entry gate parks at the paced
    // 32 KB, the fallback resumes at 5 s against the fixed 256 KB, admission parks
    // again. All of it is one stall: the socket is closed 1013 at 30 s, not 35 s.
    const ws = {
      readyState: 1,
      bufferedAmount: 200 * KB,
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
    clock.advance(80)
    assert.equal(emitted, 0)
    assert.equal(ws.closes.length, 1, `closed once: ${JSON.stringify(ws.closes)}`)
    assert.equal(ws.closes[0].code, 1013)
    assert.ok(ws.closes[0].at <= REPLAY_BACKPRESSURE_MAX_WAIT_MS + 20, `closed at +${ws.closes[0].at} ms`)
    assert.equal(replayLaneDepth(ws), 0, 'the lane was released')
  })

  it('live traffic that holds the buffer above the paced threshold falls back to the fixed one, never to the 1013 close', () => {
    // 1 Mbit/s, and live frames sent just fast enough to hold the buffer near 100 KB:
    // above the paced 32 KB floor for good, under the fixed 256 KB threshold.
    const ws = makeLink(125, { wholeWrites: true })
    const entries = Array.from({ length: 30 }, (_, i) => ({ i, body: 'x'.repeat(40 * KB) }))
    let done = false
    sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
    const live = 'l'.repeat(2500)
    let steps = 0
    for (; steps < (3 * REPLAY_BACKPRESSURE_MAX_WAIT_MS) / 20 && !done && ws.readyState === 1; steps++) {
      if (ws.bufferedAmount < 100 * KB) ws.send(live)
      ws.step()
    }
    assert.deepEqual(ws.closes, [], 'the drain wait never closed the socket')
    assert.ok(done, `the replay finished (after ${steps * 20} ms)`)
    assert.ok(steps * 20 >= REPLAY_PACE_FALLBACK_MS, 'it waited for its paced threshold first')
  })
})
