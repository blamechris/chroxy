/**
 * #9924 — pace a socket's replays in link TIME, not only in bytes.
 *
 * The paced replay loop (`sendChunkedWithBackpressure`, ws-history.js) keeps the
 * socket's send buffer between a pause threshold and an admission ceiling. Those
 * were fixed byte counts (256 KB / 512 KB), sized against the 1 MB eviction
 * limit. That keeps a slow client connected, but every frame that is NOT paced
 * (the `session_switched` answering a tap, a permission prompt, a live reply) is
 * queued behind whatever the loop already put on the socket. On a 1 Mbit/s
 * tunnel 256-512 KB is 2-4 s of link time, so a tap during the connect
 * bootstrap was answered 3 s later even though the replay lane let the opened
 * session go first.
 *
 * So the loop measures how fast this socket's buffer actually drains (only while
 * it is parked waiting for a drain, the one time it writes nothing itself) and
 * keeps at most REPLAY_PACE_TARGET_MS of link time queued, never less than
 * REPLAY_PACE_MIN_BYTES and never more than the old fixed thresholds. A fast
 * link (where the buffer drains in well under the target) keeps the old byte
 * thresholds; a socket that has not been measured yet starts at the floor, which
 * costs a fast link one 20 ms poll and keeps the first burst on a slow link short.
 *
 * Throughput is not lost: the loop polls every 20 ms, so any threshold above
 * 20 ms of link time keeps the link busy, and the target is 250 ms.
 *
 * The measurement sees only what the server's own buffer holds. Buffers past it
 * (the kernel's socket buffer, a tunnel's) are invisible here; this bounds the
 * part the server controls.
 */

/** How much link time the paced loop may keep queued on a socket. */
export const REPLAY_PACE_TARGET_MS = 250
/**
 * The smallest pause threshold. Not smaller: on a slow link with live traffic
 * flowing the buffer may rarely read near empty, and the drain wait closes a
 * socket that never gets there (BACKPRESSURE_MAX_WAIT_MS). The same floor the
 * oversized-entry wait already uses (REPLAY_OVERSIZE_RESUME_THRESHOLD).
 */
export const REPLAY_PACE_MIN_BYTES = 32 * 1024
// Weight of a new drain sample in the running estimate.
const RATE_SMOOTHING = 0.3

/** Per socket: `{ bytesPerMs }`, the estimated drain rate. */
const meters = new WeakMap()

/**
 * Record one drain-wait poll: the buffer held `fromBytes` and, `elapsedMs` later,
 * `toBytes`, with the paced loop writing nothing in between.
 *
 * A live frame written meanwhile makes the drop look smaller, so the estimate
 * errs low (less queued, never more). A rise says nothing and is ignored. A poll
 * that finds the buffer empty is a lower bound on the rate (it may have emptied
 * early), so it can only raise the estimate.
 *
 * @param {object} ws
 * @param {{ fromBytes: number, toBytes: number, elapsedMs: number }} sample
 */
export function noteReplayDrain(ws, { fromBytes, toBytes, elapsedMs }) {
  if (!ws || !(elapsedMs > 0) || !(fromBytes > 0) || !(toBytes <= fromBytes)) return
  const rate = (fromBytes - Math.max(0, toBytes)) / elapsedMs
  const meter = meters.get(ws)
  if (!meter) {
    meters.set(ws, { bytesPerMs: rate })
    return
  }
  if (toBytes <= 0) {
    if (rate > meter.bytesPerMs) meter.bytesPerMs = rate
    return
  }
  meter.bytesPerMs = meter.bytesPerMs * (1 - RATE_SMOOTHING) + rate * RATE_SMOOTHING
}

/**
 * The pause threshold for this socket: REPLAY_PACE_TARGET_MS of its measured
 * drain rate, between REPLAY_PACE_MIN_BYTES and `max` (the fixed threshold it
 * replaces). REPLAY_PACE_MIN_BYTES until the socket has been measured.
 *
 * @param {object} ws
 * @param {number} max
 * @returns {number}
 */
export function replayPauseThreshold(ws, max) {
  const meter = ws ? meters.get(ws) : undefined
  const floor = Math.min(REPLAY_PACE_MIN_BYTES, max)
  if (!meter) return floor
  return Math.max(floor, Math.min(max, Math.floor(meter.bytesPerMs * REPLAY_PACE_TARGET_MS)))
}

/**
 * The measured drain rate in bytes per ms, or null before the first sample.
 * For logs and tests.
 *
 * @param {object} ws
 * @returns {number|null}
 */
export function replayDrainRate(ws) {
  return meters.get(ws)?.bytesPerMs ?? null
}
