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
import { noteReplayDrain, replayPauseThreshold, replayDrainRate, REPLAY_PACE_MIN_BYTES, REPLAY_PACE_TARGET_MS } from '../src/replay-pacing.js'
import { scheduleAfterDrain, sendChunkedWithBackpressure, REPLAY_ADMIT_CEILING } from '../src/ws-history.js'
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
      noteReplayDrain(ws, { fromBytes: 400 * KB, toBytes: 400 * KB - bytesPerMs * 20, elapsedMs: 20 })
      assert.equal(replayPauseThreshold(ws, MAX_PAUSE), expected, `${bytesPerMs} bytes/ms`)
    }
  })

  it('a poll that finds the buffer empty can only raise the estimate; a rise or a bad sample is ignored', () => {
    const ws = {}
    noteReplayDrain(ws, { fromBytes: 100 * KB, toBytes: 100 * KB - 2500, elapsedMs: 20 })
    assert.equal(replayDrainRate(ws), 125)
    // Emptied within the poll: 50 KB in 20 ms is a lower bound on the rate.
    noteReplayDrain(ws, { fromBytes: 50 * KB, toBytes: 0, elapsedMs: 20 })
    assert.equal(replayDrainRate(ws), 50 * KB / 20)
    // An empty-buffer sample below the estimate says nothing new.
    noteReplayDrain(ws, { fromBytes: 1 * KB, toBytes: 0, elapsedMs: 20 })
    assert.equal(replayDrainRate(ws), 50 * KB / 20)
    // A live frame landed meanwhile (the buffer grew), no time passed, nothing was queued.
    noteReplayDrain(ws, { fromBytes: 10 * KB, toBytes: 20 * KB, elapsedMs: 20 })
    noteReplayDrain(ws, { fromBytes: 10 * KB, toBytes: 5 * KB, elapsedMs: 0 })
    noteReplayDrain(ws, { fromBytes: 0, toBytes: 0, elapsedMs: 20 })
    assert.equal(replayDrainRate(ws), 50 * KB / 20)
  })

  it('a buffer that stops draining falls back toward the floor', () => {
    const ws = {}
    noteReplayDrain(ws, { fromBytes: 400 * KB, toBytes: 400 * KB - 250_000, elapsedMs: 20 })
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), MAX_PAUSE)
    for (let i = 0; i < 40; i++) noteReplayDrain(ws, { fromBytes: 300 * KB, toBytes: 300 * KB, elapsedMs: 20 })
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), REPLAY_PACE_MIN_BYTES)
  })
})

describe('#9924 — replay pacing in the paced loop', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  /** A socket whose buffer drains `bytesPerMs` while simulated time passes. */
  function makeLink(bytesPerMs) {
    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      peak: 0,
      peakAfterMeasured: 0,
      written: 0,
      send(data) {
        ws.bufferedAmount += data.length
        ws.written += data.length
        ws.peak = Math.max(ws.peak, ws.bufferedAmount)
        if (replayDrainRate(ws) !== null) ws.peakAfterMeasured = Math.max(ws.peakAfterMeasured, ws.bufferedAmount)
      },
      close() { ws.readyState = 3 },
      step(ms = 20) {
        ws.bufferedAmount = Math.max(0, ws.bufferedAmount - bytesPerMs * ms)
        clock.advance(ms)
      },
    }
    return ws
  }

  it('the drain wait measures how fast the buffer falls while it waits', () => {
    const ws = makeLink(125)
    ws.bufferedAmount = 200 * KB
    let resumed = false
    scheduleAfterDrain(ws, () => { resumed = true }, { threshold: 32 * KB })
    for (let i = 0; i < 200 && !resumed; i++) ws.step()
    assert.ok(resumed)
    assert.equal(replayDrainRate(ws), 125)
  })

  it('on a 1 Mbit/s link the loop keeps about REPLAY_PACE_TARGET_MS queued once it has measured the link', () => {
    const ws = makeLink(125)
    const entries = Array.from({ length: 300 }, (_, i) => ({ i, body: 'x'.repeat(3000) }))
    let done = false
    sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
    let steps = 0
    for (; steps < 100_000 && !done; steps++) ws.step()
    assert.ok(done)
    assert.equal(replayDrainRate(ws), 125, 'the loop measured the link while it waited')
    // Pause threshold at the floor (32 KB), ceiling twice that, plus one entry.
    const bound = REPLAY_PACE_MIN_BYTES * (REPLAY_ADMIT_CEILING / MAX_PAUSE) + 3100
    assert.ok(ws.peakAfterMeasured <= bound, `queued ${ws.peakAfterMeasured} bytes after measuring, bound ${bound}`)
    // The link never idled: the last byte left about when it would at full rate.
    const ideal = ws.written / 125
    assert.ok(steps * 20 <= ideal + 200, `took ${steps * 20} ms; the link needs ${ideal} ms`)
  })

  it('on a fast link the loop keeps the fixed thresholds', () => {
    // 100 Mbit/s with a buffer that does fill (a burst larger than one poll drains).
    const ws = makeLink(12_500)
    const entries = Array.from({ length: 2000 }, (_, i) => ({ i, body: 'x'.repeat(4000) }))
    let done = false
    sendChunkedWithBackpressure(ws, entries, { emit: (e) => ws.send(JSON.stringify(e)), onDone: () => { done = true } })
    for (let i = 0; i < 100_000 && !done; i++) ws.step()
    assert.ok(done)
    assert.equal(replayPauseThreshold(ws, MAX_PAUSE), MAX_PAUSE)
    assert.ok(ws.peakAfterMeasured > 200 * KB, `the fast link was kept full: peak ${ws.peakAfterMeasured}`)
  })
})
