/**
 * #9924 — pace a socket's replays in link TIME, not only in bytes.
 *
 * The paced replay loop (`sendChunkedWithBackpressure`, ws-history.js) keeps the
 * socket's send buffer between a pause threshold and an admission ceiling (twice
 * the threshold). Those were fixed at 256 KB / 512 KB, sized against the 1 MB
 * eviction limit. That keeps a slow client connected, but every frame that is
 * NOT paced (the `session_switched` answering a tap, a permission prompt, a live
 * reply) is queued behind whatever the loop already put on the socket. On a
 * 1 Mbit/s tunnel 256-512 KB is 2-4 s of link time, so a tap during the connect
 * bootstrap was answered 3 s later even though the replay lane let the opened
 * session go first.
 *
 * So each socket's pause threshold is controlled the way TCP slow start controls
 * a window, between REPLAY_PACE_MIN_BYTES and the fixed threshold it replaces:
 *
 *  - It STARTS at the floor, so the first burst on a slow link is short.
 *  - It GROWS (doubles) when a link proves it is fast by EMPTYING the buffer: a
 *    drain wait ends with nothing queued at all (`bufferedAmount` and the
 *    socket's own write queue both 0) within REPLAY_PACE_TARGET_MS / 4 of
 *    parking, after a burst of at least half the threshold. Those bytes were
 *    written when the loop parked, so they left at REPLAY_PACE_TARGET_MS /
 *    (2 x threshold) per byte or faster: twice the threshold then still drains
 *    within the target. A fast link reaches the fixed threshold in a few polls,
 *    whether the bytes leave through permessage-deflate or not.
 *  - It SHRINKS to REPLAY_PACE_TARGET_MS of the link rate measured while the
 *    loop waits, when that is lower. The measurement reads the socket's own write
 *    queue (`ws._socket.writableLength`; `bufferedAmount` also counts messages
 *    waiting for deflate at their uncompressed size, which falls when deflate
 *    finishes with no byte sent), and that queue releases a write only once all
 *    of it has gone (flat for 800 ms while a 100 KB frame crawls out, then down
 *    100 KB at once). So a measurement window anchors at an observed drop, at the
 *    poll BEFORE it (the write it released completed after that poll, so
 *    everything released later started out after it), and counts what is
 *    released after it over the time since: a lower bound on the link rate. A
 *    window runs across consecutive waits and closes after MEASURE_WINDOW_MS or
 *    MEASURE_WINDOW_BYTES. A lower bound can only shrink the threshold more than
 *    needed, never too little, and 250 ms of even half the real rate still keeps
 *    far more than one 20 ms poll of link time queued. A measurement can never
 *    RAISE the threshold; only an emptied buffer does.
 *
 * Throughput is not lost: the loop polls every 20 ms, so any threshold above
 * 20 ms of link time keeps the link busy. A fast link pays a few polls at the
 * floor once per connection.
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
 * live traffic keeps the buffer above the paced threshold (so it never empties
 * and never grows the threshold) then resumes as it did before pacing, and no
 * sequence of waits outlasts the one 30 s deadline.
 */
export const REPLAY_PACE_FALLBACK_MS = 5_000
// A wait that empties the buffer within this long of parking may grow the threshold.
const GROW_WITHIN_MS = REPLAY_PACE_TARGET_MS / 4
// A wait that starts this soon after the previous wait's last observed drop
// continues its measurement window (the loop resumed, wrote and parked again).
const CARRY_MS = 100
// A measurement window closes at the first drop once it has run this long or
// released this many bytes.
const MEASURE_WINDOW_MS = 1_000
const MEASURE_WINDOW_BYTES = 64 * 1024

/** Per socket: the current pause threshold in bytes (absent = the floor). */
const paces = new WeakMap()
/** Per socket: the open measurement window as of the last observed drop. */
const carries = new WeakMap()

/**
 * The pause threshold for this socket, between the floor and `max` (the fixed
 * threshold it replaces).
 *
 * @param {object} ws
 * @param {number} max
 * @returns {number}
 */
export function replayPauseThreshold(ws, max) {
  const floor = Math.min(REPLAY_PACE_MIN_BYTES, max)
  const pace = ws ? paces.get(ws) : undefined
  return pace === undefined ? floor : Math.max(floor, Math.min(max, pace))
}

/**
 * Double this socket's pause threshold, up to `max`.
 *
 * @param {object} ws
 * @param {number} max
 */
export function growReplayPace(ws, max) {
  if (ws) paces.set(ws, Math.min(max, 2 * replayPauseThreshold(ws, max)))
}

/**
 * Lower this socket's pause threshold to REPLAY_PACE_TARGET_MS of `bytesPerMs`
 * (a lower bound on its link rate) when that is lower; never below the floor.
 *
 * @param {object} ws
 * @param {number} bytesPerMs
 * @param {number} max
 */
export function capReplayPace(ws, bytesPerMs, max) {
  if (!ws || !(bytesPerMs >= 0) || !Number.isFinite(bytesPerMs)) return
  const cap = Math.floor(bytesPerMs * REPLAY_PACE_TARGET_MS)
  paces.set(ws, Math.max(Math.min(REPLAY_PACE_MIN_BYTES, max), Math.min(replayPauseThreshold(ws, max), cap)))
}

/**
 * The level the rate measurement reads: the socket's own write queue when there
 * is one (it falls only when a write completes), otherwise `bufferedAmount`.
 *
 * @param {object} ws
 * @returns {number}
 */
export function replayDrainLevel(ws) {
  const level = ws?._socket?.writableLength
  return typeof level === 'number' ? level : (ws?.bufferedAmount || 0)
}

/**
 * Start following one drain wait of the paced loop.
 *
 * @param {object} ws
 * @param {{ now: number, burst: number, max: number }} opts - `burst`: bytes the
 *   loop added to the buffer since its previous drain wait ended (0 when it
 *   parked without writing); `max`: the fixed pause threshold.
 */
export function beginReplayDrainWait(ws, { now, burst, max }) {
  const carry = carries.get(ws)
  // Continue the previous wait's window only when this wait follows its last drop
  // at once: everything queued now started out after that window's floor. A
  // completion missed in between is never counted, so the window can only read low.
  const anchor = carry && now - carry.at <= CARRY_MS ? { floorAt: carry.floorAt, drained: carry.drained } : null
  return { ws, max, burst, pause: replayPauseThreshold(ws, max), startAt: now, prevLevel: replayDrainLevel(ws), prevAt: now, anchor }
}

/**
 * One poll of the wait at `now`. A rise (a frame was queued) counts as no drop,
 * which can only make the measurement read low.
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
      capReplayPace(ws, anchor.drained / (now - anchor.floorAt), wait.max)
      close = true
    }
  }
  // A write completed after `prevAt`, so what is queued now started out after it:
  // the next window starts there.
  if (close) wait.anchor = { floorAt: prevAt, drained: 0 }
  carries.set(ws, { floorAt: wait.anchor.floorAt, drained: wait.anchor.drained, at: now })
}

/**
 * The wait is over at `now` (the loop resumes). It grows the threshold when the
 * buffer is EMPTY (nothing queued, deflate input included) within GROW_WITHIN_MS
 * of parking after a burst of at least half the threshold: those bytes all left
 * at (threshold / 2) per GROW_WITHIN_MS or faster, so twice the threshold drains
 * within REPLAY_PACE_TARGET_MS.
 *
 * @param {ReturnType<typeof beginReplayDrainWait>} wait
 * @param {number} now
 */
export function endReplayDrainWait(wait, now) {
  const { ws } = wait
  const empty = (ws.bufferedAmount || 0) === 0 && replayDrainLevel(ws) === 0
  if (empty && wait.burst >= wait.pause / 2 && now - wait.startAt <= GROW_WITHIN_MS) growReplayPace(ws, wait.max)
}
