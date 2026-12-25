import { encrypt, DIRECTION_SERVER } from '@chroxy/store-core/crypto'
import { metrics } from './metrics.js'

/** Backpressure thresholds (bytes) */
const WARN_THRESHOLD = 64 * 1024    // 64KB — log warning
const EVICT_THRESHOLD = 1024 * 1024 // 1MB — close stale client
// #9924: the replay loop (ws-history.js) sizes its largest single frame against it.
export const CLIENT_EVICT_THRESHOLD = EVICT_THRESHOLD

/** Minimum interval between backpressure warnings per client (ms) */
const WARN_THROTTLE_MS = 30_000

/**
 * Factory that creates a send function for WebSocket clients.
 * Handles JSON serialization, optional encryption, sequence numbering,
 * post-auth queue buffering, flush-overflow buffering, and post-send
 * backpressure monitoring.
 *
 * Post-send backpressure is intentionally distinct from the pre-send
 * check in `WsBroadcaster._sendOneWithBackpressure` (#4775). The
 * broadcaster only protects multi-recipient broadcast paths; single-
 * recipient sends from `WsServer._send` (pong, token_rotated,
 * auth_fail, rate_limited, server_status, error, etc.) bypass the
 * broadcaster entirely, so this post-send path is the only thing that
 * evicts a slow client on those code paths. Per #4804 both paths must
 * emit `backpressure.disconnects` so alerting catches either eviction
 * source — see `metrics.inc('backpressure.disconnects')` below.
 *
 * @param {object} log - Logger with .error() and .warn() methods
 * @param {object} [opts] - Optional overrides (for testing)
 * @param {number} [opts.warnThreshold] - Bytes above which to log warning
 * @param {number} [opts.evictThreshold] - Bytes above which to close client
 * @param {number} [opts.warnThrottleMs] - Min ms between warnings per client
 * @returns {(ws: WebSocket, client: object|undefined, message: object) => boolean}
 *   Returns `true` when the message was handed to `ws.send` without throwing
 *   (or accepted into the post-auth / flush-overflow queue for later delivery),
 *   `false` when it could not be delivered — the client was already evicted, or
 *   `ws.send` threw (a torn-down / half-open socket). #5721: callers that gate
 *   crypto state on a frame actually reaching the wire (the eager handshake's
 *   `auth_ok` carrying `serverPublicKey`) MUST check this — the catch below
 *   swallows the throw, so there is no exception to observe otherwise.
 */
export function createClientSender(log, opts = {}) {
  const warnThreshold = opts.warnThreshold ?? WARN_THRESHOLD
  const evictThreshold = opts.evictThreshold ?? EVICT_THRESHOLD
  const warnThrottleMs = opts.warnThrottleMs ?? WARN_THROTTLE_MS
  // Optional delivery gate: (client, message) => boolean. A false answer drops the
  // frame (a connection whose credential is no longer valid receives no replies).
  const mayDeliver = typeof opts.mayDeliver === 'function' ? opts.mayDeliver : null

  return function send(ws, client, message) {
    // #4834: short-circuit if this client has already been evicted. ws.close()
    // is async (CLOSING → CLOSED), so subsequent synchronous sends in the same
    // chain (e.g. replayHistory / flushPostAuthQueue) would otherwise keep
    // serializing + encrypting messages that will never leave the buffer.
    if (client?._evicted) {
      return false
    }
    if (client && mayDeliver && !mayDeliver(client, message)) {
      log.debug?.(`Dropped ${message?.type || 'unknown'} for client ${client.id}: credential no longer valid`)
      return false
    }
    // Queue messages while key exchange is pending
    if (client?.encryptionPending && client.postAuthQueue) {
      client.postAuthQueue.push(message)
      return true
    }
    // Buffer messages while post-auth queue is still flushing
    if (client?._flushing) {
      client._flushOverflow = client._flushOverflow || []
      client._flushOverflow.push(message)
      return true
    }
    // Assign per-client monotonic sequence number
    if (client) {
      client._seq++
      message = { ...message, seq: client._seq }
    }
    try {
      // Encrypt if encryption is active for this client
      let wire
      if (client?.encryptionState) {
        const envelope = encrypt(JSON.stringify(message), client.encryptionState.sharedKey, client.encryptionState.sendNonce, DIRECTION_SERVER)
        client.encryptionState.sendNonce++
        wire = JSON.stringify(envelope)
      } else {
        wire = JSON.stringify(message)
      }
      ws.send(wire)

      // Post-send backpressure monitoring
      const buffered = ws.bufferedAmount
      if (buffered > evictThreshold && client && !client._evicted) {
        // #4834: sticky _evicted flag prevents log spam + metric over-counting
        // while ws.close() is in flight. Without this, 10+ sends after the
        // first eviction can each re-log and re-increment for a single close.
        client._evicted = true
        // #9924: name the frame that crossed the limit and its size, so a log can
        // tell one oversized frame from a burst of ordinary ones.
        // UTF-8 bytes, as `bufferedAmount` counts them, not UTF-16 units (R8).
        const frameBytes = Buffer.byteLength(wire, 'utf8')
        client._evictionInfo = { type: message?.type || 'unknown', frameBytes, bufferedAmount: buffered }
        log.warn(`Backpressure: evicting client ${client.id} — bufferedAmount ${buffered} exceeds ${evictThreshold} bytes (crossed by type=${message?.type || 'unknown'} frameBytes=${frameBytes})`)
        // #4804: unify observability with WsBroadcaster._sendOneWithBackpressure
        // so both backpressure systems feed the same metric. Without this the
        // single-recipient eviction path silently bypasses alerting.
        metrics.inc('backpressure.disconnects')
        ws.close(4008, 'Backpressure: slow client evicted')
      } else if (buffered > warnThreshold && client) {
        const now = Date.now()
        const lastWarn = client._lastBackpressureWarn || 0
        if (now - lastWarn >= warnThrottleMs) {
          client._lastBackpressureWarn = now
          // Wedge instrumentation (#4678 follow-up): include the message
          // type so we can correlate a warn at restore-time with which
          // broadcast tipped the buffer. Without the type we cannot tell
          // whether the restore session_list broadcast or a subsequent
          // stream_start broadcast pushed past the threshold.
          log.warn(`Backpressure: client ${client.id} bufferedAmount ${buffered} exceeds warning threshold (${warnThreshold} bytes) type=${message?.type || 'unknown'}`)
        }
      }
      // #5721: the frame was handed to ws.send without throwing. A post-send
      // backpressure eviction above (ws.close) affects FUTURE sends, not this
      // one — this message already left for the socket buffer, so report success.
      return true
    } catch (err) {
      log.error(`Send error: ${err.message}`)
      return false
    }
  }
}
