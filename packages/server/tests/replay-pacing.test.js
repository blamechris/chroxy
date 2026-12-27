/**
 * #9924 — the paced replay loop keeps at most REPLAY_PACE_TARGET_MS of link time
 * queued on a socket (replay-pacing.js), so a frame that is not paced (the answer
 * to a tap) does not wait seconds behind a replay on a slow link, while a fast
 * link keeps the fixed byte thresholds and its throughput.
 *
 * The end-to-end case (12 sessions over 1 Mbit/s with a 500 ms round trip, a tap
 * answered within 2 s) is in connect-bootstrap-budget.test.js.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  noteReplayDrainRate, beginReplayDrainWait, observeReplayDrain, replayPauseThreshold, replayDrainRate, replayDrainLevel,
  REPLAY_PACE_MIN_BYTES, REPLAY_PACE_TARGET_MS, REPLAY_PACE_FALLBACK_MS,
} from '../src/replay-pacing.js'
import { scheduleAfterDrain, sendChunkedWithBackpressure, REPLAY_ADMIT_CEILING } from '../src/ws-history.js'
import { REPLAY_BACKPRESSURE_MAX_WAIT_MS } from '@chroxy/protocol'
import { replayLaneDepth } from '../src/replay-lane.js'
import { installVirtualClock } from './virtual-clock.js'

const MAX_PAUSE = 256 * 1024
const KB = 1024

describe('#9924 — replay pacing: the drain-rate estimate and the thresholds it gives', () => {
  it('a socket that has not been measured starts at the floor', () => {
    assert.equal(replayDrainRate({}), null)
    assert.equal(replayPauseThreshold({}, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
    assert.equal(replayPauseThreshold({}, 16 * KB), 16 * KB, 'never above the threshold it replaces')
  })

  it('keeps REPLAY_PACE_TARGET_MS of the measured rate queued, between the floor and the fixed threshold', () => {
    const cases = [
      { bytesPerMs: 125, expected: REPLAY_PACE_MIN_BYTES }, // 1 Mbit/s: 31 KB, held at the floor
      { bytesPerMs: 500, expected: 500 * REPLAY_PACE_TARGET_MS }, // 4 Mbit/s: 125 KB
      { bytesPerMs: 12_500, expected: MAX_PAUSE }, // 100 Mbit/s: the fixed threshold
    ]
    for (const { bytesPerMs, expected } of cases) {
      const ws = {}
      noteReplayDrainRate(ws, bytesPerMs)
      noteReplayDrainRate(ws, bytesPerMs)
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), expected, `${bytesPerMs} bytes/ms`)
    }
  })

  it('the estimate is the lower of the last two windows: faster must show twice running, slower is believed at once', () => {
    const ws = {}
    noteReplayDrainRate(ws, 125)
    assert.equal(replayDrainRate(ws), null, 'one window is not an estimate')
    noteReplayDrainRate(ws, 125)
    assert.equal(replayDrainRate(ws), 125)
    noteReplayDrainRate(ws, 5000) // one burst (a kernel buffer swallowing it, say)
    assert.equal(replayDrainRate(ws), 125, 'a single fast window does not raise it')
    noteReplayDrainRate(ws, 5000)
    assert.equal(replayDrainRate(ws), 5000, 'two running do')
    noteReplayDrainRate(ws, 100)
    assert.equal(replayDrainRate(ws), 100, 'a slow window lowers it at once')
    noteReplayDrainRate(ws, NaN)
    noteReplayDrainRate(ws, Infinity)
    noteReplayDrainRate(ws, -1)
    assert.equal(replayDrainRate(ws), 100)
  })

  it('reads the socket\'s own writable queue, not bufferedAmount, when there is one', () => {
    // bufferedAmount also counts messages waiting for deflate, at their uncompressed size.
    assert.equal(replayDrainLevel({ bufferedAmount: 9000, _socket: { writableLength: 1200 } }), 1200)
    assert.equal(replayDrainLevel({ bufferedAmount: 9000 }), 9000)
    assert.equal(replayDrainLevel({}), 0)
  })

  it('a buffer that stays flat and then drops by a whole write is measured from the drop before, never from the last poll', () => {
    // 125 bytes/ms; six 100 KB writes queued at t=0. The level reads 600 KB until the
    // first write has gone (819 ms), then 500 KB until 1638 ms, and so on.
    const WRITE = 100 * KB
    const ws = { bufferedAmount: 6 * WRITE }
    const wait = beginReplayDrainWait(ws, 0)
    for (let t = 20; t <= 6 * WRITE / 125 + 40; t += 20) {
      ws.bufferedAmount = Math.max(0, 6 * WRITE - Math.floor((t * 125) / WRITE) * WRITE)
      observeReplayDrain(wait, t)
      // A drop read against the last 20 ms would be 5,000 bytes/ms.
      const rate = replayDrainRate(ws)
      assert.ok(rate === null || rate <= 125, `t=${t}: rate ${rate} bytes/ms for a 125 bytes/ms link`)
    }
    const rate = replayDrainRate(ws)
    assert.ok(rate !== null && rate > 110, `rate ${rate} bytes/ms for a 125 bytes/ms link`)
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
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      peak: 0,
      peakAfterMeasured: 0,
      written: 0,
      closes: [],
      send(data) {
        queue.push(data.length)
        ws.written += data.length
        ws.sync()
        ws.peak = Math.max(ws.peak, ws.bufferedAmount)
        if (replayDrainRate(ws) !== null) ws.peakAfterMeasured = Math.max(ws.peakAfterMeasured, ws.bufferedAmount)
      },
      close(code) { ws.closes.push(code); ws.readyState = 3 },
      sync() {
        ws.bufferedAmount = wholeWrites ? queue.reduce((n, w) => n + w, 0) : ws.left()
      },
      left: () => queue.reduce((n, w) => n + w, 0) - ws.partial,
      partial: 0,
      step(ms = 20) {
        let budget = bytesPerMs * ms
        while (budget > 0 && queue.length) {
          const rest = queue[0] - ws.partial
          if (rest <= budget) { budget -= rest; queue.shift(); ws.partial = 0 } else { ws.partial += budget; budget = 0 }
        }
        ws.sync()
        clock.advance(ms)
      },
    }
    return ws
  }

  it('the drain wait measures how fast the buffer falls while it waits', () => {
    const ws = makeLink(125)
    // About 3 s of link time: two measurement windows (about 1 s each).
    for (let i = 0; i < 100; i++) ws.send('x'.repeat(4 * KB))
    let resumed = false
    scheduleAfterDrain(ws, () => { resumed = true }, { threshold: 32 * KB })
    for (let i = 0; i < 400 && !resumed; i++) ws.step()
    assert.ok(resumed)
    const rate = replayDrainRate(ws)
    assert.ok(rate !== null && rate <= 125 && rate > 100, `rate ${rate}`)
  })

  for (const wholeWrites of [false, true]) {
    const model = wholeWrites ? 'whole-write buffer' : 'byte-wise buffer'

    it(`${model}: on a 1 Mbit/s link the loop keeps about REPLAY_PACE_TARGET_MS queued once it has measured the link`, () => {
      const ws = makeLink(125, { wholeWrites })
      const entries = Array.from({ length: 300 }, (_, i) => ({ i, body: 'x'.repeat(3000) }))
      let done = false
      sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
      let steps = 0
      for (; steps < 100_000 && !done; steps++) ws.step()
      assert.ok(done)
      assert.ok(replayDrainRate(ws) !== null && replayDrainRate(ws) <= 125, `measured ${replayDrainRate(ws)} bytes/ms on a 125 bytes/ms link`)
      // Pause threshold at the floor (32 KB), ceiling twice that, plus one entry.
      const bound = REPLAY_PACE_MIN_BYTES * (REPLAY_ADMIT_CEILING / MAX_PAUSE) + 3100
      assert.ok(ws.peakAfterMeasured <= bound, `queued ${ws.peakAfterMeasured} bytes after measuring, bound ${bound}`)
      // The link never idled for long: the loop finished about when a full-rate link would.
      const ideal = ws.written / 125
      assert.ok(steps * 20 <= ideal * 1.05 + 200, `took ${steps * 20} ms; the link needs ${ideal} ms`)
    })

    it(`${model}: 100 KB entries over 1 Mbit/s do not inflate the estimate`, () => {
      // Each entry is on the link for about 820 ms. Read as "dropped 100 KB since the
      // last 20 ms poll", that is 5,000 bytes/ms and a 256 KB pause threshold.
      const ws = makeLink(125, { wholeWrites })
      const entries = Array.from({ length: 12 }, (_, i) => ({ i, body: 'x'.repeat(100 * KB) }))
      let done = false
      sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
      for (let i = 0; i < 100_000 && !done; i++) ws.step()
      assert.ok(done)
      assert.ok(replayDrainRate(ws) <= 125, `measured ${replayDrainRate(ws)} bytes/ms on a 125 bytes/ms link`)
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
      // One entry onto a buffer at the floor at most, never a 256-512 KB window.
      assert.ok(ws.peakAfterMeasured <= REPLAY_PACE_MIN_BYTES + 101 * KB, `queued ${ws.peakAfterMeasured} bytes after measuring`)
    })

    it(`${model}: on a fast link the loop keeps the fixed thresholds`, () => {
      // 100 Mbit/s with a buffer that does fill (a burst larger than one poll drains).
      const ws = makeLink(12_500, { wholeWrites })
      const entries = Array.from({ length: 2000 }, (_, i) => ({ i, body: 'x'.repeat(4000) }))
      let done = false
      sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
      let steps = 0
      for (; steps < 100_000 && !done; steps++) ws.step()
      assert.ok(done)
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), MAX_PAUSE)
      // 8 MB: the link needs about 640 ms. Before pacing the loop finished at about
      // 660 ms; measuring the link costs a few polls at the floor once, no more.
      const ideal = ws.written / 12_500
      assert.ok(steps * 20 <= ideal + 120, `took ${steps * 20} ms; the link needs ${ideal} ms`)
      assert.ok(ws.peakAfterMeasured > 200 * KB, `the fast link was kept full: peak ${ws.peakAfterMeasured}`)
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
