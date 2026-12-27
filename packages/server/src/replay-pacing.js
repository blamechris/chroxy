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
 * HOW the rate is measured matters; three things make the buffer lie about it:
 *
 *  - Node's writable queue releases a write only when ALL of it has gone: the
 *    level stays flat while a 100 KB frame crawls out for 800 ms, then drops by
 *    100 KB at once. Dividing that drop by the last poll interval reads a
 *    125 bytes/ms link as 5,000. So a measurement anchors at an observed drop,
 *    at the poll BEFORE it (the write it released completed after that poll, so
 *    every byte released by a later drop started out after it), and counts the
 *    bytes released since the anchor over the time since it. Flat polls add
 *    nothing; the result can only read low.
 *  - `ws.bufferedAmount` also counts messages waiting for permessage-deflate at
 *    their UNCOMPRESSED size, replaced by the compressed size when deflate
 *    finishes: a fall with no byte sent. The meter therefore reads the socket's
 *    own writable queue (`ws._socket.writableLength`), which only ever falls when
 *    a write completes, and `bufferedAmount` only where there is no such socket.
 *  - The kernel's send buffer can swallow a burst at once. So no single
 *    measurement raises the estimate: it is the LOWER of the last two completed
 *    measurement windows (each at least MEASURE_WINDOW_MS or MEASURE_WINDOW_BYTES
 *    long). A faster link must show it twice running; a slower one is believed
 *    after one window.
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
 * How long a stalled replay holds out for its paced threshold before it accepts
 * the fixed (pre-pacing) one. Counted, like the drain wait's 30 s no-progress
 * close (BACKPRESSURE_MAX_WAIT_MS), from the start of the stall: a socket whose
 * live traffic keeps the buffer above the paced threshold then resumes as it did
 * before pacing, and no sequence of waits outlasts the one 30 s deadline.
 */
export const REPLAY_PACE_FALLBACK_MS = 5_000
// A wait that starts this soon after the previous wait's last observed drop
// continues measuring from its anchor (the loop resumed, wrote and parked again
// at once).
const CARRY_MS = 100
// A measurement window closes at the first observed drop once it has run this
// long, or released this many bytes (so a fast link is measured in a few polls).
const MEASURE_WINDOW_MS = 1_000
const MEASURE_WINDOW_BYTES = 64 * 1024

/**
 * Per socket: `{ windows: number[], carry: { floorAt, drained, at }|null }`.
 * `windows`: the rates (bytes per ms) of the last two completed windows. `carry`:
 * the open window as of the previous wait's last observed drop, its `floorAt`
 * (the poll before the drop it was anchored at), `drained` (bytes released since)
 * and `at` (when that last drop was seen).
 */
const meters = new WeakMap()

function meterFor(ws) {
  let meter = meters.get(ws)
  if (!meter) {
    meter = { windows: [], carry: null }
    meters.set(ws, meter)
  }
  return meter
}

/**
 * The level the meter reads: the socket's own writable queue when there is one
 * (it falls only when a write completes), otherwise `bufferedAmount`.
 *
 * @param {object} ws
 * @returns {number}
 */
export function replayDrainLevel(ws) {
  const level = ws?._socket?.writableLength
  return typeof level === 'number' ? level : (ws?.bufferedAmount || 0)
}

/**
 * Record one completed measurement window's rate (bytes per ms; a lower bound on
 * the link rate over that window). The estimate is the lower of the last two.
 *
 * @param {object} ws
 * @param {number} bytesPerMs
 */
export function noteReplayDrainRate(ws, bytesPerMs) {
  if (!ws || !(bytesPerMs >= 0) || !Number.isFinite(bytesPerMs)) return
  const windows = meterFor(ws).windows
  windows.push(bytesPerMs)
  if (windows.length > 2) windows.shift()
}

/**
 * Start measuring one drain wait.
 *
 * @param {object} ws
 * @param {number} now
 * @returns {{ ws: object, prevLevel: number, prevAt: number, anchor: { floorAt: number, drained: number }|null }}
 */
export function beginReplayDrainWait(ws, now) {
  const carry = meters.get(ws)?.carry
  // Continue the previous wait's window only when this wait follows its last drop
  // at once: everything queued now started out after that window's floor. A
  // completion missed in between is never counted, so the window can only read low.
  const anchor = carry && now - carry.at <= CARRY_MS ? { floorAt: carry.floorAt, drained: carry.drained } : null
  return { ws, prevLevel: replayDrainLevel(ws), prevAt: now, anchor }
}

/**
 * One drain-wait poll at `now`.
 *
 * A rise (a frame was queued) counts as no drop, which can only make the window
 * read low; so does a drop a newly queued frame partly hid.
 *
 * @param {ReturnType<typeof beginReplayDrainWait>} wait
 * @param {number} now
 */
export function observeReplayDrain(wait, now) {
  const { ws, prevAt } = wait
  const level = replayDrainLevel(ws)
  const drop = wait.prevLevel - level
  wait.prevLevel = level
  wait.prevAt = now
  if (!(drop > 0)) return
  const anchor = wait.anchor
  let close = !anchor
  if (anchor && now > anchor.floorAt) {
    anchor.drained += drop
    if (now - anchor.floorAt >= MEASURE_WINDOW_MS || anchor.drained >= MEASURE_WINDOW_BYTES) {
      noteReplayDrainRate(ws, anchor.drained / (now - anchor.floorAt))
      close = true
    }
  }
  // A write completed after `prevAt`, so what is queued now started out after it:
  // the next window starts there.
  if (close) wait.anchor = { floorAt: prevAt, drained: 0 }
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
  const rate = ws ? replayDrainRate(ws) : null
  const floor = Math.min(REPLAY_PACE_MIN_BYTES, max)
  if (rate === null) return floor
  return Math.max(floor, Math.min(max, Math.floor(rate * REPLAY_PACE_TARGET_MS)))
}

/**
 * The estimated drain rate in bytes per ms: the lower of the last two completed
 * measurement windows, or null before there have been two.
 *
 * @param {object} ws
 * @returns {number|null}
 */
export function replayDrainRate(ws) {
  const windows = meters.get(ws)?.windows
  return windows && windows.length >= 2 ? Math.min(windows[0], windows[1]) : null
}
