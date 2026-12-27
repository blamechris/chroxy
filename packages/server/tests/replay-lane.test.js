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
import { runInReplayLane, replayLaneDepth, estimateFrameBytes, REPLAY_LANE_PRIORITY, REPLAY_LANE_MAX_YIELDS, REPLAY_LANE_MAX_PARKED_MS } from '../src/replay-lane.js'
import { installVirtualClock } from './virtual-clock.js'
import { REPLAY_PACE_FALLBACK_MS } from '../src/replay-pacing.js'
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

describe('#9924 R1 — a promoted parked job never yields to itself', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  const BIG = 20 * 1024
  function start(ws, log, tag, n, opts = {}) {
    const rec = { done: 0, errors: 0 }
    const entries = Array.from({ length: n }, (_, i) => ({ tag, i, body: 'p'.repeat(BIG) }))
    sendChunkedWithBackpressure(ws, entries, {
      priority: opts.priority,
      laneKey: opts.sessionId ?? tag,
      preempt: opts.preempt === true,
      emit: (e) => { log.push(`${e.tag}:${e.i}`); ws.send(JSON.stringify(e)) },
      onDone: () => { rec.done++; log.push(`${tag}:end`) },
    })
    return rec
  }
  const runAll = (ws, steps = 2000) => {
    for (let i = 0; i < steps && replayLaneDepth(ws) > 0; i++) {
      ws.bufferedAmount = 0
      clock.advance(20)
    }
  }

  it('A1 parked by B, C and A2 queued: A1 resumes, finishes, and every replay ends once', () => {
    const ws = makeSocket()
    const log = []
    const a1 = start(ws, log, 'A1', 100, { sessionId: 'a' })
    const b = start(ws, log, 'B', 100, { sessionId: 'b', preempt: true })
    ws.bufferedAmount = 0
    clock.advance(20) // A1 steps aside at its boundary; B writes
    assert.equal(replayLaneDepth(ws), 2)
    const c = start(ws, log, 'C', 40, { sessionId: 'c', preempt: true })
    const a2 = start(ws, log, 'A2', 40, { sessionId: 'a', preempt: true })
    assert.doesNotThrow(() => runAll(ws))
    for (const [rec, tag] of [[a1, 'A1'], [b, 'B'], [c, 'C'], [a2, 'A2']]) assert.equal(rec.done, 1, `${tag} ended once`)
    assert.ok(log.indexOf('A1:end') < log.indexOf('A2:0'), 'the two replays of a stay in order')
    assert.equal(replayLaneDepth(ws), 0)
  })
})

// A small deterministic PRNG, so every seed is a reproducible case.
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('#9924 R1 — property: random enqueue / preempt / promote / close sequences', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  const SESSIONS = ['a', 'b', 'c', 'd']

  function runSeed(seed) {
    const rnd = mulberry32(seed)
    const pick = (xs) => xs[Math.floor(rnd() * xs.length)]
    const ws = makeSocket()
    const jobs = []
    const events = [] // [kind, jobId] in order
    let writer = null // the job that holds the lane right now, by the jobs' own account
    let depth = 0
    let maxDepth = 0
    let violation = null
    let closed = false
    // R7: what the lane may still run once the socket has closed: the job that
    // held the lane then (its pending drain wakes it to see the close), and a job
    // started after the close (run at once with a no-op lane). Nothing queued or
    // parked at the close may run, and nothing at all may write or end after it.
    let closeAt = -1
    let runningAtClose = null
    let jobsAtClose = 0
    const postCloseSteps = []

    const enqueue = (kind) => {
      const id = jobs.length
      const sessionId = kind === 'flush' ? null : pick(SESSIONS)
      const job = { id, kind, sessionId, chunks: Math.floor(rnd() * 5), ends: 0 }
      jobs.push(job)
      const opts = kind === 'flush'
        ? { priority: REPLAY_LANE_PRIORITY.flush }
        : { priority: kind === 'bg' ? REPLAY_LANE_PRIORITY.background : REPLAY_LANE_PRIORITY.foreground, sessionId, preempt: kind === 'switch' }
      runInReplayLane(ws, opts, (release, ctl) => {
        const step = () => {
          depth++
          maxDepth = Math.max(maxDepth, depth)
          try {
            // A socket that has closed runs a new job's start at once with a no-op
            // lane (nothing it writes can be delivered); it is no writer.
            if (ws.readyState !== 1) { postCloseSteps.push(job.id); if (writer === job) writer = null; release(); return }
            if (writer !== null && writer !== job) violation ??= `seed ${seed}: job ${id} writes while job ${writer.id} holds the lane`
            writer = job
            if (ctl.shouldYield()) {
              writer = null
              // Logged before the call: the next job starts inside it.
              events.push(['yield', id])
              if (ctl.yield(step)) return
              events.pop()
              writer = job
            }
            if (job.chunks > 0) {
              job.chunks--
              events.push(['write', id])
              ctl.wrote?.() // optional: lets this property run against an older lane too
              // Wait for a "drain" on the virtual clock, holding the lane.
              setTimeout(step, 1 + Math.floor(rnd() * 40))
              return
            }
            job.ends++
            events.push(['end', id])
            writer = null
            release()
          } finally {
            depth--
          }
        }
        step()
      })
    }

    const ops = 10 + Math.floor(rnd() * 30)
    for (let i = 0; i < ops; i++) {
      const r = rnd()
      if (r < 0.2) enqueue('bg')
      else if (r < 0.35) enqueue('fg')
      else if (r < 0.65) enqueue('switch')
      else if (r < 0.7) enqueue('flush')
      else if (r < 0.71 && !closed) {
        closed = true
        closeAt = events.length
        runningAtClose = writer
        jobsAtClose = jobs.length
        ws.close()
      }
      else clock.advance(1 + Math.floor(rnd() * 60))
    }
    for (let i = 0; i < 100_000 && replayLaneDepth(ws) > 0; i++) clock.advance(20)

    assert.equal(violation, null, violation)
    assert.ok(maxDepth <= 2, `seed ${seed}: synchronous nesting ${maxDepth}`)
    assert.equal(replayLaneDepth(ws), 0, `seed ${seed}: the lane emptied`)
    if (closed) {
      assert.deepEqual(events.slice(closeAt), [], `seed ${seed}: nothing wrote, yielded or ended after the close`)
      for (const id of postCloseSteps) {
        assert.ok(id === runningAtClose?.id || id >= jobsAtClose, `seed ${seed}: job ${id}, queued or parked at the close, ran after it`)
      }
      assert.equal(new Set(postCloseSteps).size, postCloseSteps.length, `seed ${seed}: no job ran twice after the close`)
    }
    for (const job of jobs) {
      if (closed) assert.ok(job.ends <= 1, `seed ${seed}: job ${job.id} ended at most once`)
      else assert.equal(job.ends, 1, `seed ${seed}: job ${job.id} (${job.kind} ${job.sessionId}) ended exactly once`)
    }
    // Per-session order: a session's later job writes nothing before its earlier one ended.
    for (const s of SESSIONS) {
      const ofSession = jobs.filter((j) => j.sessionId === s)
      for (let x = 0; x < ofSession.length; x++) {
        const endAt = events.findIndex(([k, id]) => k === 'end' && id === ofSession[x].id)
        if (endAt === -1) continue
        for (let y = x + 1; y < ofSession.length; y++) {
          const firstLater = events.findIndex(([k, id]) => (k === 'write' || k === 'end') && id === ofSession[y].id)
          if (firstLater !== -1) assert.ok(firstLater > endAt, `seed ${seed}: session ${s} job ${ofSession[y].id} ran before job ${ofSession[x].id} ended`)
        }
      }
    }
    // A job that stepped aside is never the next to act.
    for (let i = 0; i + 1 < events.length; i++) {
      if (events[i][0] === 'yield') assert.notEqual(events[i + 1][1], events[i][1], `seed ${seed}: job ${events[i][1]} was re-selected straight after yielding`)
    }
  }

  for (let seed = 1; seed <= 300; seed++) {
    it(`seed ${seed}`, () => runSeed(seed))
  }
})

describe('#9924 R9 — a job parked too often or too long finishes a quantum before it can be parked again', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it(`after ${REPLAY_LANE_MAX_YIELDS} yields the resumed job ignores the next switch until it has written`, () => {
    const ws = makeSocket()
    let ctlA
    let resumes = 0
    runInReplayLane(ws, { sessionId: 'a' }, (_r, ctl) => { ctlA = ctl })
    for (let i = 0; i < REPLAY_LANE_MAX_YIELDS; i++) {
      let releaseX
      runInReplayLane(ws, { sessionId: `x${i}`, preempt: true }, (r) => { releaseX = r })
      assert.equal(ctlA.shouldYield(), true, `switch ${i} steps A aside`)
      assert.equal(ctlA.yield(() => { resumes++ }), true)
      releaseX() // the switch replay finishes; A resumes
    }
    assert.equal(resumes, REPLAY_LANE_MAX_YIELDS)
    runInReplayLane(ws, { sessionId: 'y', preempt: true }, () => {})
    assert.equal(ctlA.shouldYield(), false, 'immune right after the resume that hit the limit')
    ctlA.wrote()
    assert.equal(ctlA.shouldYield(), true, 'preemptable again once it has written')
  })

  it(`a job parked for ${REPLAY_LANE_MAX_PARKED_MS} ms or more is immune for one quantum after it resumes`, () => {
    const ws = makeSocket()
    let ctlA
    runInReplayLane(ws, { sessionId: 'a' }, (_r, ctl) => { ctlA = ctl })
    let releaseB
    runInReplayLane(ws, { sessionId: 'b', preempt: true }, (r) => { releaseB = r })
    assert.equal(ctlA.yield(() => {}), true)
    clock.advance(REPLAY_LANE_MAX_PARKED_MS)
    releaseB()
    runInReplayLane(ws, { sessionId: 'c', preempt: true }, () => {})
    assert.equal(ctlA.shouldYield(), false)
    ctlA.wrote()
    assert.equal(ctlA.shouldYield(), true)
  })

  it('repeated switches through the chunked loop: the first replay keeps writing, and completes', () => {
    const ws = makeSocket()
    let writtenA = 0
    let doneA = 0
    const body = 'p'.repeat(20 * 1024)
    sendChunkedWithBackpressure(ws, Array.from({ length: 200 }, (_, i) => ({ i, body })), {
      laneKey: 'a', emit: (e) => { writtenA++; ws.send(JSON.stringify(e)) }, onDone: () => { doneA++ },
    })
    const initial = writtenA
    // Each switch replay fills the buffer past the pause threshold and ends (each of
    // its 40 KB entries alone is over the paced 32 KB), so A resumes onto a full
    // buffer and waits for a drain; the next switch arrives during that wait.
    // Without the bound A would step aside every time and never write again until
    // the switching stopped.
    const switchBody = 'q'.repeat(40 * 1024)
    for (let k = 0; k < 40; k++) {
      sendChunkedWithBackpressure(ws, Array.from({ length: 13 }, (_, i) => ({ i, body: switchBody })), {
        laneKey: `s${k}`, preempt: true, emit: (e) => ws.send(JSON.stringify(e)), onDone: () => {},
      })
      clock.advance(20) // A, waiting for a drain, steps aside (unless it is immune)
      // Drain until the switch replay has ended and A waits on a full buffer again.
      for (let i = 0; i < 50 && replayLaneDepth(ws) > 1; i++) {
        ws.bufferedAmount = 0
        clock.advance(20)
      }
    }
    const duringStorm = writtenA - initial
    // A quantum (what fits under the paced 32 KB threshold: two of these 20 KB
    // entries) for every REPLAY_LANE_MAX_YIELDS + 1 switches.
    assert.ok(duringStorm >= Math.floor(40 / (REPLAY_LANE_MAX_YIELDS + 1)), `A kept writing while the sessions switched (${duringStorm} entries)`)
    for (let i = 0; i < 5000 && replayLaneDepth(ws) > 0; i++) { ws.bufferedAmount = 0; clock.advance(20) }
    assert.equal(doneA, 1)
    assert.equal(writtenA, 200)
    assert.equal(replayLaneDepth(ws), 0)
  })
})

describe('#9924 R10 — a loop waiting for a drain steps aside for the session just opened', () => {
  let clock
  beforeEach(() => { clock = installVirtualClock() })
  afterEach(() => clock.uninstall())

  it('an oversized entry waiting for room does not hold the lane against a switch', () => {
    // Live traffic holds the buffer at 100 KB: above the paced 32 KB, under the
    // fixed thresholds, so each wait here ends only through the 5 s fallback.
    const ws = makeSocket()
    const HELD = 100 * 1024
    const log = []
    ws.bufferedAmount = HELD
    // A: one 400 KB entry, waiting for room.
    sendChunkedWithBackpressure(ws, [{ tag: 'A', body: 'x'.repeat(400 * 1024) }], {
      laneKey: 'a',
      emit: (e) => { log.push(e.tag); ws.send(JSON.stringify(e)) },
      onDone: () => log.push('A:end'),
    })
    assert.deepEqual(log, [], 'A waits for room')
    clock.advance(1000)
    // B: the session the client just opened.
    const openedAt = clock.now()
    let bAt = null
    sendChunkedWithBackpressure(ws, [{ tag: 'B', body: 'small' }], {
      laneKey: 'b',
      preempt: true,
      emit: (e) => { log.push(e.tag); bAt = clock.now() - openedAt; ws.send(JSON.stringify(e)) },
      onDone: () => log.push('B:end'),
    })
    // A steps aside at its next poll, so B's own wait (and its fallback clock)
    // starts now. Without that, B would get the lane only when A's stall ends
    // (its fallback, 4 s on) and then begin a 5 s wait of its own.
    for (let i = 0; i < 1000 && bAt === null; i++) { ws.bufferedAmount = HELD; clock.advance(20) }
    assert.ok(bAt !== null && bAt <= REPLAY_PACE_FALLBACK_MS + 40, `B was written ${bAt} ms after it was opened`)
    for (let i = 0; i < 2000 && replayLaneDepth(ws) > 0; i++) { ws.bufferedAmount = 0; clock.advance(20) }
    assert.deepEqual(log, ['B', 'B:end', 'A', 'A:end'], `B went first: ${log.join(',')}`)
  })
})
