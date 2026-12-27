/**
 * #9892 -- keep a reconnect replay's open-reply snapshot and the live stream from
 * sending the reconnecting client the same text twice, or from letting live text
 * overtake the snapshot and be lost.
 *
 * History records a stream delta when the provider emits it; the live frame leaves
 * the event normalizer's micro-batch window (8-25 ms) later. A snapshot of the open
 * reply read from history therefore holds text the live stream has not sent yet.
 * Per client and stream the replay keeps one record, in two phases:
 *
 *  1. HOLD, from the moment the replay is planned until its snapshot frame is
 *     written (the replay may wait in the socket's lane, or be parked on
 *     backpressure, for as long as it likes). Live deltas for the stream are not
 *     sent to that client but kept: the snapshot is built at write time from
 *     history, which already holds all of them.
 *  2. SKIP, from the write on. The snapshot's content and this record are made in
 *     one synchronous step: the text the normalizer still buffers at that instant
 *     is in the snapshot and not yet on the wire, so exactly that many characters
 *     are trimmed from the next live frame(s) for this client.
 *
 * A snapshot that is not written (the stream ended, the entry was too large, the
 * client left the session) settles the hold without a skip. When frames were held back and
 * the snapshot is not what carries their text, the replay closes the socket (1013) so the
 * client reconnects and resyncs; held frames are never released. Records are dropped
 * when their stream starts or ends and when the client stops viewing the session
 * (`clearStreamRecords`, `clearSessionRecords`), so an id the server reuses never
 * meets a stale record. Every other client, and every frame no record covers, goes
 * out untouched.
 */

const keyOf = (sessionId, messageId) => `${sessionId}:${messageId}`

function record(client, sessionId, messageId, create) {
  const key = keyOf(sessionId, messageId)
  let rec = client._replayDeltaSkip?.get(key)
  if (!rec && create) {
    if (!client._replayDeltaSkip) client._replayDeltaSkip = new Map()
    rec = { holds: 0, skip: 0, dropped: false, invalid: false }
    client._replayDeltaSkip.set(key, rec)
  }
  return rec
}

function prune(client, sessionId, messageId, rec) {
  if (rec.holds === 0 && rec.skip === 0) client._replayDeltaSkip?.delete(keyOf(sessionId, messageId))
}

/** A replay has planned a snapshot of this stream: hold its live deltas for this client. */
export function holdStreamForSnapshot(client, sessionId, messageId) {
  if (!client || typeof sessionId !== 'string' || typeof messageId !== 'string') return
  record(client, sessionId, messageId, true).holds++
}

/**
 * The replay is done with its snapshot of this stream. `outcome`:
 *  - `written`: the snapshot frame was just written; `coveredLength` characters of the
 *    live stream are in it and not yet sent (recorded as the skip).
 *  - `discard`: the client left the session; nothing is owed.
 *  - `uncovered`: no replay frame carries the text of the frames held back.
 * Returns true when the client has lost live text no replay frame carries and must resync.
 */
export function settleSnapshotHold(client, sessionId, messageId, outcome, coveredLength = 0) {
  const rec = client && record(client, sessionId, messageId, false)
  if (!rec) return false
  rec.holds = Math.max(0, rec.holds - 1)
  if (outcome === 'written' && rec.holds === 0 && coveredLength > 0) rec.skip = coveredLength
  const resync = rec.dropped && outcome !== 'discard' && (outcome === 'uncovered' || rec.invalid)
  if (rec.holds === 0) rec.dropped = false
  prune(client, sessionId, messageId, rec)
  return resync
}

/**
 * The stream ended (`started` false) or a stream with this id started. A record whose
 * snapshot is still to be written stays: it settles when the snapshot does. One that
 * started a new stream under a held id is marked invalid, so its settlement resyncs.
 */
export function clearStreamRecords(client, sessionId, messageId, { started = false } = {}) {
  const rec = record(client, sessionId, messageId, false)
  if (!rec) return
  if (rec.holds > 0) {
    if (started) rec.invalid = true
    rec.skip = 0
    return
  }
  client._replayDeltaSkip.delete(keyOf(sessionId, messageId))
}

/**
 * Forget a client's records for a session. `keepHolds`: the turn ended but a snapshot is
 * still to be written; those records settle with it.
 */
export function clearSessionRecords(client, sessionId, { keepHolds = false } = {}) {
  const records = client?._replayDeltaSkip
  if (!records || records.size === 0) return
  const prefix = `${sessionId}:`
  for (const [key, rec] of [...records]) {
    if (!key.startsWith(prefix)) continue
    if (keepHolds && rec.holds > 0) rec.skip = 0
    else records.delete(key)
  }
}

/** A new replay plans from scratch: skips left by an earlier one for this session are void (holds stay). */
export function dropSessionSkips(client, sessionId) {
  const records = client?._replayDeltaSkip
  if (!records || records.size === 0) return
  const prefix = `${sessionId}:`
  for (const [key, rec] of [...records]) {
    if (!key.startsWith(prefix)) continue
    rec.skip = 0
    if (rec.holds === 0) records.delete(key)
  }
}

/**
 * The frame to send `client` in place of `message`: the same frame, one trimmed of text
 * its replay snapshot already carried, or null when nothing is left to send now.
 */
export function trimCoveredDelta(client, message) {
  const records = client?._replayDeltaSkip
  if (!records || records.size === 0 || message?.type !== 'stream_delta' || typeof message.delta !== 'string') return message
  // The normalizer buffers no length for a thinking stream, so nothing is ever recorded for one; this
  // keeps that true even if a thinking frame ever shared a reply's id.
  if (message.thinking === true) return message
  const key = keyOf(message.sessionId, message.messageId)
  const rec = records.get(key)
  if (!rec) return message
  if (rec.holds > 0) {
    rec.dropped = true
    return null
  }
  if (message.delta.length <= rec.skip) {
    rec.skip -= message.delta.length
    if (rec.skip === 0) records.delete(key)
    return null
  }
  const out = rec.skip === 0 ? message : { ...message, delta: message.delta.slice(rec.skip) }
  records.delete(key)
  return out
}
