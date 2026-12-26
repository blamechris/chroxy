/**
 * #9924 — ONE writer of paced (chunked) frames per socket.
 *
 * Every batch the server streams to one client goes through
 * `sendChunkedWithBackpressure` (ws-history.js): the connect replay of the
 * active session, the replay of every background session a client subscribes
 * to, the post-auth queue flush, "Sync Full History" and the transcript viewer.
 * Each of those loops pauses on its own once the socket's send buffer passes
 * the pause threshold, but nothing made them take turns: a client that
 * subscribed to eleven sessions started eleven loops at once, each waking on
 * its own poll and each allowed one more entry after its check. Their sum is
 * what the eviction limit in ws-client-sender.js measures.
 *
 * The lane makes them take turns. A socket has at most one RUNNING job; the
 * rest wait in a queue ordered by priority (FIFO within a priority), so the
 * socket's whole paced output is governed by one loop and one budget. Frames
 * sent outside a paced loop (live broadcasts, single replies) never wait here.
 *
 * Ordering rules:
 *  - `flush` (the post-auth queue) runs before everything: it is the backlog of
 *    frames that were already sent, in order, while the key exchange ran.
 *  - `foreground` (the session the client is looking at, or asked for) runs
 *    before `background` (a session it only subscribed to).
 *  - a PREEMPTING job (`preempt: true`: the replay of the session the client has
 *    just opened) goes ahead of every queued foreground and background job, and
 *    asks the running one to step aside at its next chunk boundary
 *    (`ctl.shouldYield()` / `ctl.yield(resume)`). The running job is PARKED with
 *    its remaining entries and resumes later; it is never restarted or dropped.
 *    A flush is never asked to step aside. Without this, opening a session
 *    during the connect bootstrap waited behind the whole replay of the session
 *    the client had just left (about 20 s on a 1 Mbit/s link). A preempting job
 *    is preempting only until it starts: the next session opened steps it aside
 *    in turn. A job parked REPLAY_LANE_MAX_YIELDS times, or for
 *    REPLAY_LANE_MAX_PARKED_MS, writes once more before it can be parked again.
 *  - jobs of ONE session always run in the order they were queued, whatever
 *    their priorities: every job is measured at the highest priority of itself
 *    and any later queued job of its session (`effective`), and is never picked
 *    ahead of an earlier queued job of its session. Each replay sends its
 *    `history_replay_start` before it is queued, and a client pairs each start
 *    with the next end of that session.
 *  - one priority function decides everything: whether the running job steps
 *    aside, and which job runs next. A job that steps aside is therefore never
 *    the one picked next, and the dispatch is a loop, not a recursion: a job that
 *    finishes or steps aside at once inside it costs no stack depth.
 *
 * Frames of two different sessions may interleave between chunks once a job is
 * parked; the clients keep one replay window per session, so that is safe. A
 * job's own frames stay in order and it still ends exactly once.
 *
 * A job is never dropped while its socket is open: its start frame may already
 * be on the wire, and a start with no end wedges the client's replay window
 * (store-core replay-reconcile.ts). Once the socket closes, queued and parked
 * jobs are discarded without running (nothing they would write can be
 * delivered).
 */
import { createLogger } from './logger.js'

const log = createLogger('ws')

export const REPLAY_LANE_PRIORITY = Object.freeze({
  background: 0,
  foreground: 1,
  flush: 2,
})

// Between foreground and flush: a preempting job goes ahead of every foreground
// and background job, never ahead of the post-auth flush. Internal: callers say
// `preempt: true`, not a number.
const PREEMPT_PRIORITY = 1.5

// #9924 R9 — starvation bound. A job parked this many times, or parked at least
// this long, cannot be stepped aside again until it has written once more after
// it resumes. Without it, a person switching sessions faster than a chunk drains
// could keep one replay (and the client's open replay window for it) parked for
// as long as they kept switching.
export const REPLAY_LANE_MAX_YIELDS = 3
export const REPLAY_LANE_MAX_PARKED_MS = 10_000

const lanes = new WeakMap()

function laneFor(ws) {
  let lane = lanes.get(ws)
  if (!lane) {
    lane = {
      running: null,
      queue: [],
      closed: false,
      nextSeq: 0,
      nextFrontOrder: 0,
      // The dispatch loop below is running: a start or release that happens inside
      // it asks the loop to look again instead of starting a job in its own stack.
      dispatching: false,
      redispatch: false,
    }
    lanes.set(ws, lane)
    // A socket that closes while a job is parked on a drain would otherwise hold
    // the queued closures until the parked poll notices. Not every test double
    // is an EventEmitter; the start path below re-checks readyState anyway.
    if (typeof ws.once === 'function') {
      ws.once('close', () => {
        lane.closed = true
        lane.queue.length = 0
      })
    }
  }
  return lane
}

function isOpen(ws) {
  return ws.readyState === 1
}

function sameSession(a, b) {
  return a.sessionId !== null && a.sessionId === b.sessionId
}

function ownPriority(job) {
  return job.preempt ? PREEMPT_PRIORITY : job.basePriority
}

/**
 * The ONE priority every decision uses (R1): whether the running job steps aside,
 * which queued job runs next, and where a parked job goes. A job's own priority
 * (its preempting priority while it has not yet run, its base priority after)
 * raised to that of any LATER queued job of its session, so a session's jobs can
 * never be overtaken by a later one of their own, and an earlier job of the
 * session just opened is preempting as well. Computed, never stored, so a running
 * job, a queued one and a parked one are all measured the same way.
 */
function effective(lane, job) {
  let priority = ownPriority(job)
  let preempt = job.preempt
  if (job.sessionId !== null) {
    for (const queued of lane.queue) {
      if (queued === job || queued.sessionId !== job.sessionId || queued.seq < job.seq) continue
      const own = ownPriority(queued)
      if (own > priority) priority = own
      if (queued.preempt) preempt = true
    }
  }
  return { priority, preempt }
}

/**
 * The queued job that runs next: the highest effective priority, then the lowest
 * `order` (FIFO within a priority; a parked job is put at the front of its
 * priority). A job is never picked ahead of an earlier queued job of its own
 * session, whatever the numbers say.
 */
function selectNext(lane) {
  let best = null
  let bestPriority = -Infinity
  for (const job of lane.queue) {
    let blocked = false
    if (job.sessionId !== null) {
      for (const other of lane.queue) {
        if (other !== job && other.sessionId === job.sessionId && other.seq < job.seq) { blocked = true; break }
      }
    }
    if (blocked) continue
    const { priority } = effective(lane, job)
    if (!best || priority > bestPriority || (priority === bestPriority && job.order < best.order)) {
      best = job
      bestPriority = priority
    }
  }
  return best
}

/**
 * Start (or resume) `job` as the lane's writer. A throw is logged and the job
 * released (`deferred`: started from another job's release or yield, often
 * inside a timer callback, where an escaping throw would take the daemon down);
 * returned to the caller otherwise (a job started directly by `runInReplayLane`
 * throws to its caller, as it always has).
 */
function runJob(ws, lane, job, { deferred }) {
  lane.running = job
  try {
    if (job.parked) {
      const resume = job.parked
      job.parked = null
      // R9: a job parked too often or too long writes once more before it can be
      // stepped aside again.
      if (job.yields >= REPLAY_LANE_MAX_YIELDS || Date.now() - job.parkedAt >= REPLAY_LANE_MAX_PARKED_MS) {
        job.immune = true
        job.yields = 0
      }
      resume()
    } else {
      // A preempting job has had its turn once it starts: from here it is measured
      // at its base priority, so the next session opened steps it aside in turn.
      job.preempt = false
      job.start(job.release, job.ctl)
    }
  } catch (err) {
    job.release()
    if (!deferred) return err
    log.error(`replay lane: a queued paced job threw when it started (session ${job.sessionId ?? 'none'}); released it and moved on: ${err?.message ?? err}`)
  }
  return null
}

/**
 * Give the lane to the next queued job while nothing is running. ITERATIVE, never
 * recursive (R1): a job that releases or yields inside this loop (synchronously,
 * from its own start or resume) only flags another pass, so a run of jobs that
 * finish or step aside at once costs one stack frame, not one per job.
 * `first` is a job to start directly (runInReplayLane on an idle lane); its throw
 * is returned rather than swallowed.
 */
function dispatch(ws, lane, first = null) {
  if (lane.dispatching) {
    if (first) lane.queue.push(first)
    lane.redispatch = true
    return null
  }
  lane.dispatching = true
  let thrown = null
  try {
    let pending = first
    do {
      lane.redispatch = false
      if (pending) {
        const job = pending
        pending = null
        thrown = runJob(ws, lane, job, { deferred: false })
        continue
      }
      if (lane.running) break
      if (lane.closed || !isOpen(ws)) {
        lane.queue.length = 0
        break
      }
      const next = selectNext(lane)
      if (!next) break
      lane.queue.splice(lane.queue.indexOf(next), 1)
      runJob(ws, lane, next, { deferred: true })
    } while (lane.redispatch || (!lane.running && lane.queue.length > 0 && !lane.closed && isOpen(ws)))
  } finally {
    lane.dispatching = false
  }
  return thrown
}

function makeJob(ws, lane, { priority, sessionId, preempt }, start) {
  const seq = lane.nextSeq++
  const job = {
    basePriority: priority,
    sessionId,
    preempt,
    // Creation order, never changed: the per-session ordering key.
    seq,
    // FIFO key within a priority; a parked job gets a front (negative) one.
    order: seq,
    start,
    parked: null,
    released: false,
    yields: 0,
    parkedAt: 0,
    immune: false,
  }
  job.release = () => {
    if (job.released) return
    job.released = true
    job.parked = null
    if (lane.running === job) {
      lane.running = null
    } else {
      const at = lane.queue.indexOf(job)
      if (at !== -1) lane.queue.splice(at, 1)
    }
    dispatch(ws, lane)
  }
  job.ctl = {
    /**
     * Should the running job step aside at this chunk boundary? Only for a
     * PREEMPTING job of another session whose effective priority is strictly above
     * this one's, measured by the same `effective` the selection uses, so the job
     * it would yield to is exactly the one that runs next. Never for a later job
     * of its own session, and never while it is immune (R9).
     */
    shouldYield: () => {
      if (lane.running !== job || job.released || job.immune) return false
      const next = selectNext(lane)
      if (!next || sameSession(next, job)) return false
      const theirs = effective(lane, next)
      return theirs.preempt && theirs.priority > effective(lane, job).priority
    },
    /**
     * Park the running job: `resume()` is called when it is the lane's writer
     * again. Returns false, and parks nothing, when the job is not the running one
     * or when it would be picked again at once (then it simply carries on writing);
     * after `true` the caller must return and write nothing more until `resume`.
     */
    yield: (resume) => {
      if (lane.running !== job || job.released) return false
      lane.running = null
      job.parked = resume
      job.preempt = false
      job.order = --lane.nextFrontOrder
      lane.queue.push(job)
      if (selectNext(lane) === job) {
        // Defensive: never step aside only to be re-selected in the same breath.
        lane.queue.pop()
        job.parked = null
        lane.running = job
        return false
      }
      job.yields++
      job.parkedAt = Date.now()
      dispatch(ws, lane)
      return true
    },
    /** The job wrote at least one frame since it last started or resumed. */
    wrote: () => {
      if (lane.running === job) job.immune = false
    },
  }
  return job
}

/**
 * Run `start(release, ctl)` as this socket's paced writer, now if the lane is
 * idle, otherwise when every job ahead of it has released (or yielded).
 * `start` MUST call `release` exactly once when it stops writing for any reason
 * (done, error, abort, socket gone); extra calls are ignored. A job that writes
 * in chunks should ask `ctl.shouldYield()` at each chunk boundary and, when it
 * is true and `ctl.yield(resumeFn)` returns true, return; and call `ctl.wrote()`
 * after a chunk that wrote something.
 *
 * @param {object} ws
 * @param {{ priority?: number, sessionId?: string|null, preempt?: boolean }} opts
 * @param {(release: () => void, ctl: { shouldYield: () => boolean, yield: (resume: () => void) => boolean, wrote: () => void }) => void} start
 */
export function runInReplayLane(ws, opts, start) {
  const priority = typeof opts?.priority === 'number' ? opts.priority : REPLAY_LANE_PRIORITY.foreground
  const sessionId = opts?.sessionId ?? null
  const preempt = opts?.preempt === true && priority < REPLAY_LANE_PRIORITY.flush
  const lane = laneFor(ws)
  if (lane.closed || !isOpen(ws)) {
    // Nothing can be written; let the caller's own readyState handling run so its
    // abort path (flushPostAuthQueue's state reset) still happens.
    start(() => {}, { shouldYield: () => false, yield: () => false, wrote: () => {} })
    return
  }
  const job = makeJob(ws, lane, { priority, sessionId, preempt }, start)
  if (!lane.running && lane.queue.length === 0) {
    const thrown = dispatch(ws, lane, job)
    if (thrown) throw thrown
    return
  }
  lane.queue.push(job)
}

/** Diagnostics / tests: how many paced jobs this socket has running + queued (parked included). */
export function replayLaneDepth(ws) {
  const lane = lanes.get(ws)
  if (!lane) return 0
  return (lane.running ? 1 : 0) + lane.queue.length
}

// The replay frame wraps a stored entry in a few fields of its own (`sessionId`,
// `historySeq`, the sender's `seq`, `replayed`): a generous allowance for them.
const FRAME_FIELDS_ALLOWANCE = 512
// nacl.secretbox's authenticator.
const SECRETBOX_TAG_BYTES = 16
// `{"type":"encrypted","d":"","n":<nonce>}` around the base64 ciphertext.
const ENVELOPE_BYTES = 64

/**
 * An upper estimate of the bytes `entry` puts on the socket as a replay frame:
 * its exact UTF-8 JSON size (escapes and multi-byte characters included) plus
 * an allowance for the frame's own fields, then encrypted (16-byte tag),
 * base64-encoded (4 bytes per 3) and wrapped in the envelope. An unencrypted
 * connection writes less than this, never more.
 *
 * It serializes the entry once more than the sender does. Measured on the
 * bootstrap fixture that is a few milliseconds per MB of history, and a cheaper
 * walk over `string.length` undercounts: a 195 K-character CJK reply is about
 * 585 KB of UTF-8, 780 KB on the wire, which a length count put at 266 KB.
 *
 * Used to keep one oversized entry (a huge tool result or reply) off a buffer
 * that cannot take it without crossing the eviction limit.
 */
export function estimateFrameBytes(entry) {
  const json = JSON.stringify(entry)
  const plain = (typeof json === 'string' ? Buffer.byteLength(json, 'utf8') : 4) + FRAME_FIELDS_ALLOWANCE
  return Math.ceil((plain + SECRETBOX_TAG_BYTES) / 3) * 4 + ENVELOPE_BYTES
}
