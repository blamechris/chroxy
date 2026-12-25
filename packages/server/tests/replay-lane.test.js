/**
 * #9924 — the per-socket replay lane and the oversized-entry admission rule.
 *
 * Unit level: the lane's ordering and release rules (replay-lane.js), and the
 * two things `sendChunkedWithBackpressure` now does with it — take turns with
 * other paced loops on the same socket, and keep an entry too big for the
 * buffer's remaining room off it until the buffer has drained far enough.
 * Time is mocked; the fake sockets drain only when the test says so.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { runInReplayLane, replayLaneDepth, estimateFrameBytes, REPLAY_LANE_PRIORITY } from '../src/replay-lane.js'
import { installVirtualClock } from './virtual-clock.js'
import { sendChunkedWithBackpressure, scheduleAfterDrain, REPLAY_ADMIT_CEILING, REPLAY_OVERSIZE_RESUME_THRESHOLD } from '../src/ws-history.js'

function makeSocket() {
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.bufferedAmount = 0
  ws.peak = 0
  ws.sent = []
  ws.send = (data) => {
    ws.bufferedAmount += data.length
    if (ws.bufferedAmount > ws.peak) ws.peak = ws.bufferedAmount
    ws.sent.push(data)
  }
  ws.close = () => { ws.readyState = 3; ws.emit('close') }
  return ws
}

describe('#9924 replay lane — ordering and release', () => {
  it('runs a job at once when the lane is idle', () => {
    const ws = makeSocket()
    const ran = []
    runInReplayLane(ws, {}, (release) => { ran.push('a'); release() })
    assert.deepEqual(ran, ['a'])
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('runs one job at a time; queued jobs go by priority, FIFO within a priority', () => {
    const ws = makeSocket()
    const ran = []
    let releaseFirst
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.foreground }, (r) => { ran.push('first'); releaseFirst = r })
    const job = (name) => (r) => { ran.push(name); r() }
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.background, sessionId: 'b1' }, job('bg1'))
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.background, sessionId: 'b2' }, job('bg2'))
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.foreground, sessionId: 'f1' }, job('fg1'))
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.flush }, job('flush'))
    assert.deepEqual(ran, ['first'], 'nothing else runs while a job holds the lane')
    assert.equal(replayLaneDepth(ws), 5)
    releaseFirst()
    assert.deepEqual(ran, ['first', 'flush', 'fg1', 'bg1', 'bg2'])
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('a foreground job for a session promotes that session\'s queued background job ahead of itself', () => {
    const ws = makeSocket()
    const ran = []
    let releaseFirst
    runInReplayLane(ws, {}, (r) => { ran.push('active'); releaseFirst = r })
    const job = (name) => (r) => { ran.push(name); r() }
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.background, sessionId: 'a' }, job('tail-a'))
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.background, sessionId: 'b' }, job('tail-b'))
    runInReplayLane(ws, { priority: REPLAY_LANE_PRIORITY.foreground, sessionId: 'b' }, job('switch-b'))
    releaseFirst()
    assert.deepEqual(ran, ['active', 'tail-b', 'switch-b', 'tail-a'])
  })

  it('a second release is ignored', () => {
    const ws = makeSocket()
    const ran = []
    let rel
    runInReplayLane(ws, {}, (r) => { rel = r })
    runInReplayLane(ws, {}, () => { ran.push('2') }) // holds the lane
    runInReplayLane(ws, {}, (r) => { ran.push('3') ; r() })
    rel()
    rel()
    assert.deepEqual(ran, ['2'], 'the double release did not start job 3 early')
  })

  it('a throwing job releases the lane and the throw propagates', () => {
    const ws = makeSocket()
    assert.throws(() => runInReplayLane(ws, {}, () => { throw new Error('boom') }), /boom/)
    const ran = []
    runInReplayLane(ws, {}, (r) => { ran.push('next'); r() })
    assert.deepEqual(ran, ['next'])
  })

  it('closing the socket drops queued jobs without running them', () => {
    const ws = makeSocket()
    const ran = []
    let rel
    runInReplayLane(ws, {}, (r) => { rel = r })
    runInReplayLane(ws, {}, (r) => { ran.push('queued'); r() })
    assert.equal(replayLaneDepth(ws), 2)
    ws.close()
    assert.equal(replayLaneDepth(ws), 1, 'only the running job is left, and it ends on its own readyState check')
    rel()
    assert.deepEqual(ran, [])
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('a socket without an event interface still drops its queue once it is not OPEN', () => {
    const ws = { readyState: 1 }
    const ran = []
    let rel
    runInReplayLane(ws, {}, (r) => { rel = r })
    runInReplayLane(ws, {}, (r) => { ran.push('queued'); r() })
    ws.readyState = 3
    rel()
    assert.deepEqual(ran, [])
    assert.equal(replayLaneDepth(ws), 0)
  })
})

describe('#9924 estimateFrameBytes', () => {
  it('is at least the JSON size of a string-heavy entry, with the base64 overhead', () => {
    const entry = { type: 'tool_result', toolUseId: 't1', result: 'r'.repeat(30_000), truncated: false }
    const est = estimateFrameBytes(entry)
    assert.ok(est >= JSON.stringify(entry).length * 4 / 3, `estimate ${est}`)
    assert.ok(est < JSON.stringify(entry).length * 2, `estimate ${est} is not wildly high`)
  })

  it('stops counting past the cap', () => {
    const entry = { a: 'x'.repeat(10_000), b: 'y'.repeat(10_000) }
    assert.ok(estimateFrameBytes(entry, 100) > 100)
  })
})

describe('#9924 sendChunkedWithBackpressure — one paced writer per socket', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  const drainAll = (ws, perStep, steps) => {
    for (let i = 0; i < steps; i++) {
      ws.bufferedAmount = Math.max(0, ws.bufferedAmount - perStep)
      clock.advance(20)
    }
  }

  it('two loops on one socket never interleave and together stay under the ceiling', () => {
    const ws = makeSocket()
    const entry = (tag, i) => ({ tag, i, body: 'z'.repeat(40 * 1024) })
    const a = Array.from({ length: 30 }, (_, i) => entry('a', i))
    const b = Array.from({ length: 30 }, (_, i) => entry('b', i))
    const order = []
    let done = 0
    const emit = (e) => { order.push(e.tag); ws.send(JSON.stringify(e)) }
    sendChunkedWithBackpressure(ws, a, { emit, onDone: () => done++ })
    sendChunkedWithBackpressure(ws, b, { emit, onDone: () => done++ })
    drainAll(ws, 16 * 1024, 2000)
    assert.equal(done, 2)
    const runs = order.filter((t, i) => i === 0 || order[i - 1] !== t)
    assert.deepEqual(runs, ['a', 'b'], 'the second loop waited for the first')
    assert.ok(ws.peak <= REPLAY_ADMIT_CEILING, `peak ${ws.peak}`)
  })

  it('an entry too big for the room left waits for the buffer to drain, then goes out', () => {
    const ws = makeSocket()
    const small = { tag: 's', body: 'y'.repeat(200 * 1024) }
    const big = { tag: 'big', body: 'B'.repeat(700 * 1024) } // estimate > ceiling: needs a nearly empty buffer
    const sentTags = []
    let bufferedWhenBigSent = null
    const emit = (e) => {
      if (e.tag === 'big') bufferedWhenBigSent = ws.bufferedAmount
      sentTags.push(e.tag)
      ws.send(JSON.stringify(e))
    }
    let done = false
    sendChunkedWithBackpressure(ws, [small, big], { emit, onDone: () => { done = true } })
    assert.deepEqual(sentTags, ['s'], 'the big entry is held back while 200 KB is still queued')
    drainAll(ws, 32 * 1024, 200)
    assert.ok(done)
    assert.deepEqual(sentTags, ['s', 'big'])
    assert.ok(bufferedWhenBigSent !== null && bufferedWhenBigSent <= REPLAY_OVERSIZE_RESUME_THRESHOLD,
      `an entry above the ceiling is written only onto a nearly empty buffer (was ${bufferedWhenBigSent})`)
  })

  it('a loop parked on a socket that then closes releases the lane (no writes after close)', () => {
    const ws = makeSocket()
    let sends = 0
    const emit = (e) => { sends++; ws.send(JSON.stringify(e)) }
    const entries = Array.from({ length: 40 }, (_, i) => ({ i, body: 'q'.repeat(100 * 1024) }))
    sendChunkedWithBackpressure(ws, entries, { emit, onDone: () => {} })
    let secondRan = false
    sendChunkedWithBackpressure(ws, [{ x: 1 }], { emit, onDone: () => { secondRan = true } })
    const before = sends
    ws.readyState = 3
    drainAll(ws, 1024 * 1024, 5)
    assert.equal(sends, before, 'nothing written after the socket left OPEN')
    assert.equal(secondRan, false)
    assert.equal(replayLaneDepth(ws), 0)
  })
})

describe('#9924 scheduleAfterDrain — threshold and onCancel', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('resumes only at or below the given threshold', () => {
    const ws = { readyState: 1, bufferedAmount: 100_000, close() {} }
    let ran = false
    scheduleAfterDrain(ws, () => { ran = true }, { threshold: 10_000 })
    ws.bufferedAmount = 50_000 // below the default pause threshold, above this one
    clock.advance(20)
    assert.equal(ran, false)
    ws.bufferedAmount = 10_000
    clock.advance(20)
    assert.equal(ran, true)
  })

  it('calls onCancel, not fn, when the socket leaves OPEN while waiting', () => {
    const ws = { readyState: 1, bufferedAmount: 900_000, close() {} }
    let ran = false
    let cancelled = 0
    scheduleAfterDrain(ws, () => { ran = true }, { onCancel: () => cancelled++ })
    ws.readyState = 3
    clock.advance(20)
    assert.equal(ran, false)
    assert.equal(cancelled, 1)
  })
})
