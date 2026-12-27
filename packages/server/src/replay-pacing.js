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
 * costs a fast link a few 20 ms polls and keeps the first burst on a slow link
 * short.
 *
 * HOW the rate is measured matters. `ws.bufferedAmount` counts Node's writable
 * queue, which releases a write only when ALL of it has gone: the value stays
 * flat while a 100 KB frame crawls out for 800 ms, then drops by 100 KB at once.
 * Dividing that drop by the last poll interval reads a 125 bytes/ms link as
 * 5,000. So the meter anchors at an observed drop, at the poll BEFORE it: the
 * write that drop released completed after that poll, so every byte released by
 * a later drop started out after it. A sample is the bytes released since the
 * anchor over the time since it, and can only read low, never high. Flat polls
 * add nothing. The anchor moves on once it is MEASURE_WINDOW_MS old, so the
 * estimate follows a link that changes speed, and the one poll of slack at its
 * start costs at most a few percent. A sample is a lower bound on the link rate:
 * it raises the estimate at once, and a lower one pulls it down gradually.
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
 * The smallest pause threshold. The same floor the oversized-entry wait already
 * uses (REPLAY_OVERSIZE_RESUME_THRESHOLD).
 */
export const REPLAY_PACE_MIN_BYTES = 32 * 1024
/**
 * How long a drain wait holds out for its paced threshold before it accepts the
 * fixed (pre-pacing) one. Well inside BACKPRESSURE_MAX_WAIT_MS (30 s): a socket
 * whose live traffic keeps the buffer above the paced threshold then resumes as
 * it did before pacing, instead of being closed 1013 by the drain wait's cap.
 */
export const REPLAY_PACE_FALLBACK_MS = 5_000
// Weight of a sample BELOW the estimate (one above it is adopted at once: it is a
// lower bound on the link rate).
const RATE_SMOOTHING = 0.3
// A wait that starts this soon after the previous wait's last observed drop
// continues measuring from its anchor (the loop resumed, wrote and parked again
// at once).
const CARRY_MS = 100
// How long one anchor measures before the next observed drop starts a new one.
const MEASURE_WINDOW_MS = 1_000

/**
 * Per socket: `{ bytesPerMs: number|null, carry: { floorAt, drained, at }|null }`.
 * `carry` is the anchor as of the previous wait's last observed drop: `floorAt`
 * (the poll before the drop it was set at), `drained` (bytes released since),
 * and `at` (when that last drop was seen).
 */
const meters = new WeakMap()

function meterFor(ws) {
  let meter = meters.get(ws)
  if (!meter) {
    meter = { bytesPerMs: null, carry: null }
    meters.set(ws, meter)
  }
  return meter
}

/**
 * Fold one rate sample (bytes per ms, a lower bound on the link rate) into the
 * socket's estimate: adopted at once when higher, smoothed in when lower.
 *
 * @param {object} ws
 * @param {number} bytesPerMs
 */
export function noteReplayDrainRate(ws, bytesPerMs) {
  if (!ws || !(bytesPerMs >= 0) || !Number.isFinite(bytesPerMs)) return
  const meter = meterFor(ws)
  if (meter.bytesPerMs === null || bytesPerMs >= meter.bytesPerMs) meter.bytesPerMs = bytesPerMs
  else meter.bytesPerMs = meter.bytesPerMs * (1 - RATE_SMOOTHING) + bytesPerMs * RATE_SMOOTHING
}

/**
 * Start measuring one drain wait. `bytes` is the buffer as the wait starts.
 *
 * @param {object} ws
 * @param {number} bytes
 * @param {number} now
 * @returns {{ ws: object, prevBytes: number, prevAt: number, anchor: { floorAt: number, drained: number }|null }}
 */
export function beginReplayDrainWait(ws, bytes, now) {
  const carry = meters.get(ws)?.carry
  // Continue the previous wait's anchor only when this wait follows its last drop
  // at once: everything queued now started out after that anchor's floor. A
  // completion missed in between is never counted, so a sample can only read low.
  const anchor = carry && now - carry.at <= CARRY_MS ? { floorAt: carry.floorAt, drained: carry.drained } : null
  return { ws, prevBytes: bytes, prevAt: now, anchor }
}

/**
 * One drain-wait poll: the buffer reads `bytes` at `now`.
 *
 * A rise (a live frame landed) counts as no drop, which can only make a sample
 * read low; so does a drop that a live frame partly hid.
 *
 * @param {ReturnType<typeof beginReplayDrainWait>} wait
 * @param {number} bytes
 * @param {number} now
 */
export function observeReplayDrain(wait, bytes, now) {
  const { ws, prevAt } = wait
  const drop = wait.prevBytes - bytes
  wait.prevBytes = bytes
  wait.prevAt = now
  if (!(drop > 0)) return
  const anchor = wait.anchor
  if (anchor && now > anchor.floorAt) {
    anchor.drained += drop
    noteReplayDrainRate(ws, anchor.drained / (now - anchor.floorAt))
  }
  // A write completed after `prevAt`, so what is queued now started out after it:
  // the first anchor of a measurement, or the next one once this is old enough.
  if (!anchor || now - anchor.floorAt >= MEASURE_WINDOW_MS) wait.anchor = { floorAt: prevAt, drained: 0 }
  meterFor(ws).carry = { floorAt: wait.anchor.floorAt, drained: wait.anchor.drained, at: now }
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
  const rate = ws ? meters.get(ws)?.bytesPerMs : null
  const floor = Math.min(REPLAY_PACE_MIN_BYTES, max)
  if (rate === null || rate === undefined) return floor
  return Math.max(floor, Math.min(max, Math.floor(rate * REPLAY_PACE_TARGET_MS)))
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
