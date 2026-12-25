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
 *    the client had just left (about 20 s on a 1 Mbit/s link).
 *  - jobs of ONE session always run in the order they were queued, whatever
 *    their priorities: a job queued for a session promotes that session's
 *    earlier queued jobs to its own priority, and a parked job keeps a priority
 *    at least that of any later job of its session. Each replay sends its
 *    `history_replay_start` before it is queued, and a client pairs each start
 *    with the next end of that session.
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

const lanes = new WeakMap()

function laneFor(ws) {
  let lane = lanes.get(ws)
  if (!lane) {
    lane = { running: null, queue: [], closed: false, nextOrder: 0, nextFrontOrder: 0 }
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

function sortQueue(lane) {
  lane.queue.sort((a, b) => (b.priority - a.priority) || (a.order - b.order))
}

/** Start the head of the queue if nothing is running. A throw is logged, not raised. */
function startNext(ws, lane) {
  if (lane.running) return
  if (lane.closed || !isOpen(ws)) {
    lane.queue.length = 0
    return
  }
  const next = lane.queue.shift()
  if (next) runJob(ws, lane, next, { deferred: true })
}

/**
 * Run (or resume) `job` as the lane's writer. `deferred` = started from another
 * job's release or yield, i.e. inside that job's stack, often a timer callback:
 * a synchronous throw there would surface as an uncaught exception from a timer
 * and take the daemon down, so it is logged and the job released instead. A job
 * started directly by `runInReplayLane` throws to its caller, as it always has.
 */
function runJob(ws, lane, job, { deferred }) {
  lane.running = job
  try {
    if (job.parked) {
      const resume = job.parked
      job.parked = null
      resume()
    } else {
      job.start(job.release, job.ctl)
    }
  } catch (err) {
    job.release()
    if (!deferred) throw err
    log.error(`replay lane: a queued paced job threw when it started (session ${job.sessionId ?? 'none'}); released it and moved on: ${err?.message ?? err}`)
  }
}

function makeJob(ws, lane, { priority, sessionId, preempt }, start) {
  const job = {
    basePriority: priority,
    priority,
    sessionId,
    preempt: false,
    order: lane.nextOrder++,
    start,
    parked: null,
    released: false,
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
    startNext(ws, lane)
  }
  job.ctl = {
    /**
     * Should the running job step aside at this chunk boundary? Never for a later
     * job of its own session: parking it behind that job would reverse their order.
     */
    shouldYield: () => {
      if (lane.running !== job || job.released) return false
      const head = lane.queue[0]
      return !!head && head.preempt && head.priority > job.basePriority && !sameSession(head, job)
    },
    /**
     * Park the running job: `resume()` is called when it is the lane's writer
     * again. The caller must return right after this call and write nothing more
     * until `resume` runs. Returns false (and parks nothing) when the job is not
     * the running one.
     */
    yield: (resume) => {
      if (lane.running !== job || job.released) return false
      lane.running = null
      job.parked = resume
      job.preempt = false
      // Back to its own priority, at the FRONT of it (it was already running), but
      // never below a later-queued job of its own session: that one must run after it.
      let priority = job.basePriority
      for (const queued of lane.queue) {
        if (sameSession(queued, job) && queued.priority > priority) priority = queued.priority
      }
      job.priority = priority
      job.order = --lane.nextFrontOrder
      lane.queue.push(job)
      sortQueue(lane)
      startNext(ws, lane)
      return true
    },
  }
  if (preempt) {
    job.priority = PREEMPT_PRIORITY
    job.preempt = true
  }
  return job
}

/**
 * Run `start(release, ctl)` as this socket's paced writer, now if the lane is
 * idle, otherwise when every job ahead of it has released (or yielded).
 * `start` MUST call `release` exactly once when it stops writing for any reason
 * (done, error, abort, socket gone); extra calls are ignored. A job that writes
 * in chunks should ask `ctl.shouldYield()` at each chunk boundary and, when it
 * is true, call `ctl.yield(resumeFn)` and return.
 *
 * @param {object} ws
 * @param {{ priority?: number, sessionId?: string|null, preempt?: boolean }} opts
 * @param {(release: () => void, ctl: { shouldYield: () => boolean, yield: (resume: () => void) => boolean }) => void} start
 */
export function runInReplayLane(ws, opts, start) {
  const priority = typeof opts?.priority === 'number' ? opts.priority : REPLAY_LANE_PRIORITY.foreground
  const sessionId = opts?.sessionId ?? null
  const preempt = opts?.preempt === true && priority < REPLAY_LANE_PRIORITY.flush
  const lane = laneFor(ws)
  if (lane.closed || !isOpen(ws)) {
    // Nothing can be written; let the caller's own readyState handling run so its
    // abort path (flushPostAuthQueue's state reset) still happens.
    start(() => {}, { shouldYield: () => false, yield: () => false })
    return
  }
  const job = makeJob(ws, lane, { priority, sessionId, preempt }, start)
  if (!lane.running && lane.queue.length === 0) {
    runJob(ws, lane, job, { deferred: false })
    return
  }
  if (sessionId !== null) {
    for (const queued of lane.queue) {
      if (queued.sessionId !== sessionId) continue
      if (queued.priority < job.priority) queued.priority = job.priority
      // An earlier job of the session the client just opened runs first, so it
      // must be able to make the running job step aside as well.
      if (job.preempt) queued.preempt = true
    }
  }
  lane.queue.push(job)
  sortQueue(lane)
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
