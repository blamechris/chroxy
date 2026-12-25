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

  it('counts UTF-8 bytes and JSON escapes, not UTF-16 units', () => {
    // Same .length, very different wire size: 3 UTF-8 bytes per CJK character,
    // 6 per escaped control character.
    const ascii = estimateFrameBytes({ content: 'a'.repeat(30_000) })
    const cjk = estimateFrameBytes({ content: '漢'.repeat(30_000) })
    const control = estimateFrameBytes({ content: '\u0001'.repeat(30_000) })
    assert.ok(cjk >= 30_000 * 3 * 4 / 3, `CJK estimate ${cjk}`)
    assert.ok(control >= 30_000 * 6 * 4 / 3, `control-character estimate ${control}`)
    assert.ok(cjk > ascii * 2.5 && control > ascii * 5, `ascii ${ascii} cjk ${cjk} control ${control}`)
  })

  it('throws on an entry JSON cannot serialize (callers treat it as the sender\'s to fail on)', () => {
    assert.throws(() => estimateFrameBytes({ n: 10n }))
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

describe('#9924 replay lane — a preempting job (the session just opened)', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  // One paced job on `ws`: `n` small entries tagged `tag`, recording what it wrote
  // and how it ended into the shared `log`.
  function start(ws, log, tag, n, opts = {}) {
    const rec = { tag, done: 0, aborts: 0, errors: 0 }
    const entries = Array.from({ length: n }, (_, i) => ({ tag, i, body: 'p'.repeat(opts.bytes ?? 512) }))
    sendChunkedWithBackpressure(ws, entries, {
      priority: opts.priority,
      laneKey: opts.sessionId ?? tag,
      preempt: opts.preempt === true,
      emit: (e) => {
        if (opts.throwAt === e.i) throw new Error(`emit ${tag} ${e.i}`)
        log.push(`${e.tag}:${e.i}`)
        ws.send(JSON.stringify(e))
      },
      onDone: () => { rec.done++; log.push(`${tag}:end`) },
      onAbort: () => { rec.aborts++ },
      ...(opts.onError ? { onError: (err, e, i) => { rec.errors++; log.push(`${tag}:incomplete@${i}`) } } : {}),
    })
    return rec
  }
  // With 20 KB entries a chunk passes the pause threshold, so each job parks on a
  // drain poll after every chunk and `step` advances exactly one chunk.
  const BIG = 20 * 1024
  const step = (ws) => {
    ws.bufferedAmount = 0
    clock.advance(20)
  }
  // Drain fast enough that the only pauses are the between-chunk yields.
  const runAll = (ws, steps = 500) => {
    for (let i = 0; i < steps; i++) {
      ws.bufferedAmount = 0
      clock.advance(20)
    }
  }
  const entriesOf = (log, tag) => log.filter((l) => l.startsWith(`${tag}:`) && !l.endsWith(':end') && !l.includes('incomplete'))
  const assertWhole = (log, tag, n) => {
    assert.deepEqual(entriesOf(log, tag), Array.from({ length: n }, (_, i) => `${tag}:${i}`), `${tag}: every entry once, in order`)
    assert.equal(log.filter((l) => l === `${tag}:end`).length, 1, `${tag}: ends exactly once`)
    assert.ok(log.indexOf(`${tag}:end`) > log.lastIndexOf(`${tag}:${n - 1}`), `${tag}: the end follows its last entry`)
  }

  it('steps the running job aside at its next chunk boundary; it resumes where it stopped', () => {
    const ws = makeSocket()
    const log = []
    const a = start(ws, log, 'A', 100)
    assert.equal(entriesOf(log, 'A').length, 20, 'A wrote its first chunk synchronously')
    const b = start(ws, log, 'B', 50, { preempt: true })
    assert.equal(entriesOf(log, 'B').length, 0, 'B never writes in the middle of a chunk of A')
    runAll(ws)
    assertWhole(log, 'A', 100)
    assertWhole(log, 'B', 50)
    // A: one chunk, then all of B, then the rest of A.
    assert.equal(log.indexOf('B:0'), 20)
    assert.ok(log.indexOf('B:end') < log.indexOf('A:20'), 'B ran to its end before A resumed')
    assert.equal(a.done + b.done, 2)
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('keeps one drain loop per socket while a job is parked (never two pending polls)', () => {
    const ws = makeSocket()
    const log = []
    start(ws, log, 'A', 200, { bytes: 40 * 1024 })
    start(ws, log, 'B', 40, { preempt: true, bytes: 40 * 1024 })
    let maxPending = 0
    for (let i = 0; i < 5000 && replayLaneDepth(ws) > 0; i++) {
      maxPending = Math.max(maxPending, clock.pending())
      ws.bufferedAmount = Math.max(0, ws.bufferedAmount - 64 * 1024)
      clock.advance(20)
    }
    assert.equal(replayLaneDepth(ws), 0)
    assert.equal(maxPending, 1, `at most one scheduled continuation at a time (saw ${maxPending})`)
    assertWhole(log, 'A', 200)
    assertWhole(log, 'B', 40)
  })

  it('a socket that closes while a job is parked runs nothing more of it', () => {
    const ws = makeSocket()
    const log = []
    const a = start(ws, log, 'A', 100, { bytes: BIG })
    start(ws, log, 'B', 100, { preempt: true, bytes: BIG })
    step(ws) // A yields at its boundary; B writes its first chunk
    assert.ok(entriesOf(log, 'B').length > 0 && replayLaneDepth(ws) === 2, 'A is parked behind B')
    const written = ws.sent.length
    ws.close()
    runAll(ws, 50)
    assert.equal(ws.sent.length, written, 'nothing written after close')
    assert.equal(a.done, 0)
    assert.equal(a.aborts, 0, 'a parked job is discarded like a queued one: no hooks for a socket that is gone')
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('a parked job whose socket left OPEN without a close event is discarded when its turn comes', () => {
    const ws = makeSocket()
    ws.once = undefined // a test double with no event interface
    const log = []
    const a = start(ws, log, 'A', 100, { bytes: BIG })
    start(ws, log, 'B', 30, { preempt: true, bytes: BIG })
    step(ws)
    assert.equal(replayLaneDepth(ws), 2, 'A is parked behind B')
    ws.readyState = 2
    runAll(ws, 50)
    assert.equal(a.done, 0)
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('a parked job that fails when it resumes ends incomplete once, and the lane moves on', () => {
    const ws = makeSocket()
    const log = []
    const a = start(ws, log, 'A', 100, { throwAt: 30, onError: true })
    const b = start(ws, log, 'B', 30, { preempt: true })
    const c = start(ws, log, 'C', 10, { priority: REPLAY_LANE_PRIORITY.background })
    runAll(ws)
    assert.equal(a.errors, 1)
    assert.equal(a.done, 0)
    assert.deepEqual(log.filter((l) => l.startsWith('A:incomplete')), ['A:incomplete@30'])
    assert.equal(b.done, 1)
    assert.equal(c.done, 1, 'the job behind the failed one still runs')
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('the same session opened again while its replay is parked: the parked replay finishes first', () => {
    const ws = makeSocket()
    const log = []
    start(ws, log, 'A1', 100, { sessionId: 'a', bytes: BIG })          // connect replay of session a
    start(ws, log, 'B', 100, { sessionId: 'b', preempt: true, bytes: BIG }) // switch to b
    step(ws)
    assert.equal(replayLaneDepth(ws), 2, 'A1 parked, B running')
    start(ws, log, 'A2', 40, { sessionId: 'a', preempt: true, bytes: BIG }) // switch back to a
    runAll(ws)
    for (const [tag, n] of [['A1', 100], ['B', 100], ['A2', 40]]) assertWhole(log, tag, n)
    // Two replays of one session run in the order their start frames were sent.
    assert.ok(log.indexOf('A1:end') < log.indexOf('A2:0'), 'A1 completes before A2 writes')
    assert.ok(log.indexOf('A2:end') < log.lastIndexOf('B:99'), 'both replays of a go ahead of the rest of B')
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('three switches in a row: the newest goes first, every replay still completes once', () => {
    const ws = makeSocket()
    const log = []
    start(ws, log, 'A', 100, { bytes: BIG })
    start(ws, log, 'B', 60, { preempt: true, bytes: BIG })
    step(ws) // B running, A parked
    assert.ok(entriesOf(log, 'B').length > 0 && replayLaneDepth(ws) === 2)
    start(ws, log, 'C', 60, { preempt: true, bytes: BIG })
    step(ws) // C running, B parked
    assert.ok(entriesOf(log, 'C').length > 0 && replayLaneDepth(ws) === 3)
    start(ws, log, 'D', 60, { preempt: true, bytes: BIG })
    const bg = start(ws, log, 'bg', 10, { priority: REPLAY_LANE_PRIORITY.background })
    runAll(ws)
    for (const [tag, n] of [['A', 100], ['B', 60], ['C', 60], ['D', 60], ['bg', 10]]) assertWhole(log, tag, n)
    const firstEndAfterD = ['A', 'B', 'C', 'D'].map((t) => [t, log.indexOf(`${t}:end`)]).sort((x, y) => x[1] - y[1])[0][0]
    assert.equal(firstEndAfterD, 'D', 'the session opened last finishes first')
    assert.ok(log.indexOf('bg:0') > log.indexOf('A:end'), 'a background replay waits behind every parked foreground one')
    assert.equal(bg.done, 1)
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('never steps a flush aside', () => {
    const ws = makeSocket()
    const log = []
    start(ws, log, 'F', 100, { priority: REPLAY_LANE_PRIORITY.flush })
    start(ws, log, 'B', 20, { preempt: true })
    runAll(ws)
    assert.ok(log.indexOf('F:end') < log.indexOf('B:0'), 'the post-auth backlog goes out first, whole')
  })

  it('a preempting job of the session that is running waits for it instead of parking it', () => {
    const ws = makeSocket()
    const log = []
    start(ws, log, 'A1', 100, { sessionId: 'a' })
    start(ws, log, 'A2', 20, { sessionId: 'a', preempt: true })
    runAll(ws)
    assert.ok(log.indexOf('A1:end') < log.indexOf('A2:0'))
    assertWhole(log, 'A1', 100)
  })

  it('a parked job is never put behind a later job of its own session', () => {
    const ws = makeSocket()
    const log = []
    start(ws, log, 'bgA', 100, { sessionId: 'a', priority: REPLAY_LANE_PRIORITY.background })
    start(ws, log, 'fgA', 20, { sessionId: 'a' }) // a later, higher-priority replay of a
    start(ws, log, 'B', 20, { sessionId: 'b', preempt: true })
    runAll(ws)
    assert.ok(log.indexOf('bgA:end') < log.indexOf('fgA:0'), `order: ${log.filter((l) => l.endsWith(':end')).join(',')}`)
  })
})

describe('#9924 replay lane — a job started from another job\'s release', () => {
  it('a job that throws when it starts is logged and released; the lane goes on and nothing is raised', () => {
    const ws = makeSocket()
    const ran = []
    let releaseFirst
    runInReplayLane(ws, {}, (r) => { releaseFirst = r })
    runInReplayLane(ws, {}, () => { throw new Error('boom at start') })
    runInReplayLane(ws, {}, (r) => { ran.push('third'); r() })
    // releaseFirst runs inside the first job's finish / drain timer in production:
    // a throw escaping it would be an uncaught exception from a timer.
    assert.doesNotThrow(() => releaseFirst())
    assert.deepEqual(ran, ['third'])
    assert.equal(replayLaneDepth(ws), 0)
  })

  it('a parked job that throws when it resumes is released too', () => {
    const ws = makeSocket()
    let releaseB
    let ctlA
    runInReplayLane(ws, { sessionId: 'a' }, (_r, ctl) => { ctlA = ctl })
    runInReplayLane(ws, { sessionId: 'b', preempt: true }, (r) => { releaseB = r })
    assert.equal(ctlA.shouldYield(), true)
    // A parks with a continuation that throws when it runs.
    assert.equal(ctlA.yield(() => { throw new Error('boom on resume') }), true)
    const ran = []
    runInReplayLane(ws, { sessionId: 'c', priority: REPLAY_LANE_PRIORITY.background }, (r) => { ran.push('c'); r() })
    assert.doesNotThrow(() => releaseB())
    assert.deepEqual(ran, ['c'])
    assert.equal(replayLaneDepth(ws), 0)
  })
})
