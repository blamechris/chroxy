/**
 * #9892 -- keep a reconnect replay's open-reply snapshot and the live stream from
 * sending the same text twice, for the ONE client that took the snapshot.
 *
 * History records a stream delta when the provider emits it; the live frame leaves
 * the event normalizer's micro-batch window (8-25 ms) later. A replay that snapshots
 * the open reply in that gap hands the client text its next live `stream_delta` then
 * repeats. The snapshot is the authority for what it covered, so the text the
 * normalizer still holds at that moment is recorded against the client, and the
 * first live frame(s) for the stream drop exactly that many characters on their way
 * to it. Every other client, and every frame the snapshot did not cover, goes out
 * untouched.
 *
 * The count is exact, not a guess: the normalizer flushes a stream's whole buffer
 * at once, in order, so the buffered text at snapshot time is a prefix of the next
 * flush for that key.
 */

const keyOf = (sessionId, messageId) => `${sessionId}:${messageId}`

/**
 * Record that `client`'s snapshot of an open reply already holds `length` characters
 * the live stream has not sent it yet. Replaces an earlier record for the stream (a
 * second snapshot covers the same buffer again); 0 clears it.
 */
export function noteSnapshotCoveredDelta(client, sessionId, messageId, length) {
  if (!client || typeof sessionId !== 'string' || typeof messageId !== 'string') return
  const key = keyOf(sessionId, messageId)
  if (!(length > 0)) {
    client._replayDeltaSkip?.delete(key)
    return
  }
  if (!client._replayDeltaSkip) client._replayDeltaSkip = new Map()
  client._replayDeltaSkip.set(key, length)
}

/**
 * The frame to send `client` in place of `message`: the same frame, or one trimmed of
 * text its replay snapshot already carried, or null when nothing is left to send.
 */
export function trimCoveredDelta(client, message) {
  const skip = client?._replayDeltaSkip
  if (!skip || skip.size === 0 || message?.type !== 'stream_delta' || typeof message.delta !== 'string') return message
  const key = keyOf(message.sessionId, message.messageId)
  const remaining = skip.get(key)
  if (remaining === undefined) return message
  if (message.delta.length <= remaining) {
    if (message.delta.length === remaining) skip.delete(key)
    else skip.set(key, remaining - message.delta.length)
    return null
  }
  skip.delete(key)
  return { ...message, delta: message.delta.slice(remaining) }
}
