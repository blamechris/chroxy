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
 *  - a job queued for a session that already has a LOWER-priority job queued
 *    promotes that earlier job to its own priority, so two replays of one
 *    session always run in the order their `history_replay_start` frames were
 *    sent. A client pairs each start with the next end of that session.
 *
 * A job is never dropped while its socket is open: its start frame may already
 * be on the wire, and a start with no end wedges the client's replay window
 * (store-core replay-reconcile.ts). Once the socket closes, queued jobs are
 * discarded without running (nothing they would write can be delivered).
 */

export const REPLAY_LANE_PRIORITY = Object.freeze({
  background: 0,
  foreground: 1,
  flush: 2,
})

const lanes = new WeakMap()

function laneFor(ws) {
  let lane = lanes.get(ws)
  if (!lane) {
    lane = { running: null, queue: [], closed: false }
    lanes.set(ws, lane)
    // A socket that closes while a job is parked on a drain would otherwise hold
    // the queued closures until the parked poll notices. Not every test double
    // is an EventEmitter; the release path below re-checks readyState anyway.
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

function runJob(ws, lane, job) {
  lane.running = job
  let released = false
  const release = () => {
    if (released) return
    released = true
    if (lane.running === job) lane.running = null
    if (lane.closed || !isOpen(ws)) {
      lane.queue.length = 0
      return
    }
    const next = lane.queue.shift()
    if (next) runJob(ws, lane, next)
  }
  try {
    job.start(release)
  } catch (err) {
    release()
    throw err
  }
}

/**
 * Run `start(release)` as this socket's paced writer, now if the lane is idle,
 * otherwise when every job ahead of it has released. `start` MUST call
 * `release` exactly once when it stops writing for any reason (done, error,
 * abort, socket gone); extra calls are ignored.
 *
 * @param {object} ws
 * @param {{ priority?: number, sessionId?: string|null }} opts
 * @param {(release: () => void) => void} start
 */
export function runInReplayLane(ws, opts, start) {
  const priority = typeof opts?.priority === 'number' ? opts.priority : REPLAY_LANE_PRIORITY.foreground
  const sessionId = opts?.sessionId ?? null
  const lane = laneFor(ws)
  if (lane.closed || !isOpen(ws)) {
    // Nothing can be written; let the caller's own readyState handling run so its
    // abort path (flushPostAuthQueue's state reset) still happens.
    start(() => {})
    return
  }
  const job = { priority, sessionId, start }
  if (!lane.running && lane.queue.length === 0) {
    runJob(ws, lane, job)
    return
  }
  if (sessionId !== null) {
    for (const queued of lane.queue) {
      if (queued.sessionId === sessionId && queued.priority < priority) queued.priority = priority
    }
  }
  lane.queue.push(job)
  // Array.prototype.sort is stable, so insertion order breaks ties: FIFO within a
  // priority, and a promoted job stays ahead of the job that promoted it.
  lane.queue.sort((a, b) => b.priority - a.priority)
}

/** Diagnostics / tests: how many paced jobs this socket has running + queued. */
export function replayLaneDepth(ws) {
  const lane = lanes.get(ws)
  if (!lane) return 0
  return (lane.running ? 1 : 0) + lane.queue.length
}

/**
 * A cheap upper estimate of the bytes `entry` puts on the wire once it is
 * serialized, encrypted and base64-encoded (x4/3) inside an envelope. Walks the
 * value instead of serializing it (the sender serializes it again anyway) and
 * stops once `cap` is passed, because the caller only asks "bigger than X?".
 *
 * Used to keep one oversized entry (a huge tool result or reply) off a buffer
 * that cannot take it without crossing the eviction limit.
 */
export function estimateFrameBytes(entry, cap = Infinity) {
  let raw = 0
  const stack = [entry]
  let visited = 0
  while (stack.length > 0) {
    const value = stack.pop()
    visited++
    if (typeof value === 'string') {
      raw += value.length + 2
    } else if (value === null || typeof value !== 'object') {
      raw += 8
    } else if (Array.isArray(value)) {
      raw += 2 + value.length
      for (const v of value) stack.push(v)
    } else {
      for (const key of Object.keys(value)) {
        raw += key.length + 4
        stack.push(value[key])
      }
    }
    // A wire estimate, not an exact count: the 4/3 is base64 over the ciphertext.
    if ((raw * 4) / 3 > cap || visited > 100_000) break
  }
  return Math.ceil((raw * 4) / 3) + 128
}
