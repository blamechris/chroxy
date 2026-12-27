/**
 * #9924 — how much the paced replay loop keeps queued on a socket.
 *
 * The paced loop (`sendChunkedWithBackpressure`, ws-history.js) keeps the
 * socket's send buffer under a pause threshold, with an admission ceiling of
 * twice it. Those were 256 KB / 512 KB, sized against the 1 MB eviction limit.
 * That keeps a slow client connected, but every frame that is NOT paced (the
 * `session_switched` answering a tap, a permission prompt, a live reply) queues
 * behind whatever the loop already put on the socket: on a 1 Mbit/s tunnel
 * 256-512 KB is 2-4 s of link time, so a tap during the connect bootstrap was
 * answered 3 s later.
 *
 * So the loop keeps REPLAY_PACE_MIN_BYTES (32 KB, about 250 ms at 1 Mbit/s) with a
 * 64 KB ceiling, on every socket. No link rate is inferred: the buffer the
 * server can see is distorted by permessage-deflate (it counts deflate input at
 * its uncompressed size), by Node's whole-write accounting and by the kernel's
 * send buffer, and each estimator tried failed on one of them.
 *
 * A small buffer costs a FAST link nothing as long as the loop refills it the
 * moment the socket has sent it, rather than on its next 20 ms poll (which capped
 * the loop at 64 KB per poll, about 25 Mbit/s). The socket's 'drain' event cannot
 * say so: Node emits it only after a write found the queue at its high-water
 * mark, 64 KiB by default since Node 22, and a 64 KB ceiling keeps the queue
 * under that, so it never fires. Instead the drain wait queues an empty write
 * behind what the socket holds (`markReplayFlush`): its callback runs when every
 * byte before it has been handed to the kernel. The poll stays as the backstop
 * for bytes still waiting for deflate at that moment, and for sockets with no
 * write queue to mark.
 *
 * Known limit: a buffer in front of the server's view (the kernel's send buffer,
 * or a loopback hop to a local tunnel process and that process's own buffers)
 * adds queue the server cannot see or bound.
 */

/** The paced loop's pause threshold; its admission ceiling is twice this. */
export const REPLAY_PACE_MIN_BYTES = 32 * 1024
/**
 * How long a stalled replay holds out for the paced threshold before it accepts
 * the fixed (pre-pacing) one. Counted, like the drain wait's 30 s no-progress
 * close (BACKPRESSURE_MAX_WAIT_MS), from the start of the stall: a socket whose
 * live traffic keeps the buffer above 32 KB then resumes as it did before pacing,
 * and no sequence of waits outlasts the one 30 s deadline.
 */
export const REPLAY_PACE_FALLBACK_MS = 5_000

/**
 * How soon the drain wait looks again when all it is waiting for is deflate: the
 * socket has sent everything it holds, and the rest is still being compressed
 * (counted in `bufferedAmount` at its uncompressed size, but not yet written
 * anywhere a mark could follow). Compressing a 64 KB batch takes about a
 * millisecond, so this replaces the 20 ms poll only for that moment.
 */
export const REPLAY_DEFLATE_RECHECK_MS = 1

const FLUSH_MARK = Buffer.alloc(0)
// socket -> the callbacks waiting on its one pending mark
const pendingMarks = new WeakMap()

/**
 * Call `onFlushed` once everything the socket under `ws` holds now has left its
 * write queue. It queues an empty write behind those bytes (no byte on the wire,
 * and between two whole writes, so never inside a frame) and calls back when
 * that write completes. One mark per socket: a caller arriving while one is
 * pending waits on it (it completes no later than a new one would).
 *
 * Returns the function that withdraws `onFlushed`, or null, arming nothing, when
 * there is no such socket (a test double), it holds nothing to wait for, or it no
 * longer takes writes; the caller then relies on its timers. A failed write calls
 * nobody back.
 *
 * @param {object} ws
 * @param {() => void} onFlushed
 * @returns {(() => void) | null}
 */
export function markReplayFlush(ws, onFlushed) {
  const socket = ws?._socket
  if (ws?.readyState !== 1 || !socket || typeof socket.write !== 'function') return null
  if (socket.destroyed || socket.writableEnded) return null
  let waiting = pendingMarks.get(socket)
  if (!waiting) {
    if (!(socket.writableLength > 0)) return null
    const callbacks = new Set()
    pendingMarks.set(socket, callbacks)
    try {
      socket.write(FLUSH_MARK, (err) => {
        if (pendingMarks.get(socket) === callbacks) pendingMarks.delete(socket)
        if (err) return
        for (const cb of [...callbacks]) cb()
      })
    } catch (_) {
      pendingMarks.delete(socket)
      return null
    }
    waiting = callbacks
  }
  const entry = () => onFlushed()
  waiting.add(entry)
  return () => { waiting.delete(entry) }
}

/**
 * True when the socket under `ws` has sent everything it holds and the rest of
 * `bufferedAmount` is still waiting for deflate.
 *
 * @param {object} ws
 * @returns {boolean}
 */
export function replayAwaitsDeflate(ws) {
  const socket = ws?._socket
  if (!socket || typeof socket.writableLength !== 'number') return false
  return socket.writableLength === 0 && (ws.bufferedAmount || 0) > 0
}
