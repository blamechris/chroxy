/**
 * History replay and post-auth state delivery for WsServer.
 *
 * Extracted from ws-server.js to separate the post-authentication
 * handshake and history replay concerns from core server orchestration.
 */
import { isServerAssignedMessageId } from './server-assigned-message-id.js'
import { toShortModelId, getRegistryForProvider, resolveRosterProvider } from './models.js'
import { getPermissionModes, isSessionViewer } from './handler-utils.js'
import { buildThinkingLevelChanged } from './thinking-level-wire.js'
import { buildFolderTrustStateMessageForDisplay, noteFolderTrustFrame } from './folder-trust-wire.js'
import { listProviders, getProvider, getProviderRuntimeInfo, resolveDaemonDefaultProvider } from './providers.js'
import { createLogger } from './logger.js'
import { isBoundClient } from './environments/authority.js'
import { sendRawTransport, isPrincipalClient } from './principal-policy.js'
import { streamKindOf, permissionOutcomeDecision } from './session-message-history.js'
import { runInReplayLane, estimateFrameBytes, REPLAY_LANE_PRIORITY } from './replay-lane.js'
import { markReplayFlush, replayAwaitsDeflate, REPLAY_DEFLATE_RECHECK_MS, REPLAY_PACE_MIN_BYTES, REPLAY_PACE_FALLBACK_MS } from './replay-pacing.js'
import { CLIENT_EVICT_THRESHOLD } from './ws-client-sender.js'
import { evictionBackoffKey } from './eviction-backoff.js'
import { createKeyPair, deriveSharedKey, deriveConnectionKey, signExchangeKey } from '@chroxy/store-core/crypto'
import { DEFAULT_RESULT_TIMEOUT_MS, DEFAULT_HARD_TIMEOUT_MS, DEFAULT_STREAM_STALL_TIMEOUT_MS } from './base-session.js'
import { MAX_SANE_DURATION_MS, REPLAY_BACKPRESSURE_MAX_WAIT_MS, STARTUP_RESTORE_REPORT_CAPABILITY } from '@chroxy/protocol'
import { restoreFailureNoticeFrames } from './restore-failure-notices.js'
import { holdStreamForSnapshot, settleSnapshotHold, dropSessionSkips } from './replay-delta-skip.js'

const log = createLogger('ws')

/**
 * Host-level startup summary, for unbound clients that render its recovery links.
 *
 * #9927: unbound, not strict primary. The report is counts and an opaque id, no
 * names or paths. An unbound pairing client (a linked phone) is already sent each
 * failure's name, cwd and reason (`session_restore_failed`) and may read the whole
 * roster (`list_failed_restores`, the UNBOUND bar), so the counts tell it nothing
 * new. A session-bound client and an agent principal (bound through
 * `isBoundClient`) never receive it.
 */
export function canReceiveStartupRestoreReport(client) {
  return !isBoundClient(client) &&
    client.clientCapabilities?.has(STARTUP_RESTORE_REPORT_CAPABILITY) === true
}

function permissionModesForProvider(provider) {
  let ProviderClass
  try { ProviderClass = provider ? getProvider(provider) : undefined } catch { /* unknown provider */ }
  return getPermissionModes(provider, ProviderClass)
}

// #4833 — back-pressure pause for the chunked send loop.
//
// `sendChunkedWithBackpressure` emits messages in 20-entry chunks separated by
// setImmediate yields, on behalf of every path that streams a batch to one
// client: replayHistory, flushPostAuthQueue, and the two conversation-handler
// replays. On sessions with fat tool_result payloads (200KB+ each), a single
// chunk can push ws.bufferedAmount past the 1MB EVICT_THRESHOLD in
// ws-client-sender.js, tripping a post-send 4008 close and surfacing as a
// "Reconnecting…" loop in the dashboard.
//
// Before scheduling the next chunk, the loop now polls bufferedAmount and
// pauses (via setTimeout, every BACKPRESSURE_POLL_INTERVAL_MS) until it falls
// back below BACKPRESSURE_PAUSE_THRESHOLD. The threshold (256KB) is well
// below the 1MB eviction line so the next chunk has headroom even on slow
// links. The poll interval (20ms) is short enough to keep the replay
// responsive but long enough to give the socket time to actually flush.
//
// The loop aborts the poll once ws.readyState leaves OPEN (client
// disconnected while paused), so the poll chain terminates on socket close
// without sending to a closed socket.
//
// #5328 (WP-5.6): the readyState check alone is NOT enough to bound the poll —
// a half-open TCP connection that stays stuck in OPEN, never drains, and never
// errors would keep re-scheduling setTimeout(poll) forever, leaking one timer
// chain per stuck replay/flush. BACKPRESSURE_MAX_WAIT_MS is a hard cap: once a
// drain has been blocked that long we stop polling and close the socket (1013
// "Try Again Later") so the client reconnects cleanly and re-runs the replay
// from scratch, rather than silently leaking a timer against a dead peer. The
// cap is comfortably longer than a healthy slow-link drain but far short of
// "forever".
//
// #7496: the cap is single-sourced in @chroxy/protocol because a client reads it
// too. While parked this loop emits NOTHING for the stream, so the dashboard's
// transcript inactivity watchdog (derived from this value there) must be longer
// than the longest park or it reports a timeout against a healthy replay.
// A keepalive frame is not the answer: it would queue behind the bytes that are
// not draining and arrive only after the park had ended. Do not hardcode a
// number here — `tests/ws-history-backpressure-cap.test.js` pins that the socket
// is closed at exactly the shared value.
//
// #9924: the shared paced loop (`sendChunkedWithBackpressure`) pauses at
// REPLAY_PACE_MIN_BYTES with an admission ceiling of twice that (replay-pacing.js),
// so a reply that is not paced is not queued seconds behind a replay on a slow
// link; this and REPLAY_ADMIT_CEILING are what it falls back to.
// A drain wait that cannot reach its paced threshold accepts the fixed one after
// REPLAY_PACE_FALLBACK_MS, so pacing never brings the max-wait close nearer.
const BACKPRESSURE_PAUSE_THRESHOLD = 256 * 1024
// #9924 — the most the paced loop may have queued on the socket after admitting
// one entry. Half the 1 MB eviction limit (ws-client-sender.js), leaving the
// other half for frames that are never paced (live broadcasts, replies). An
// entry estimated above it is written only onto a fully drained buffer. On a
// measured slow link the loop uses a lower ceiling in the same proportion to
// its pause threshold (see BACKPRESSURE_PAUSE_THRESHOLD).
export const REPLAY_ADMIT_CEILING = 512 * 1024
// #9924 — how far the buffer must drain before an entry too big for the ceiling
// is written. Not zero: on a slow link with live traffic flowing the buffer may
// never read exactly empty, and the drain wait would then hit its max-wait cap
// and close a healthy socket. Peak after it: this plus the entry.
export const REPLAY_OVERSIZE_RESUME_THRESHOLD = 32 * 1024
// #9924 — the largest estimated frame a replay will write at all: half the
// eviction limit, by the same rule as REPLAY_ADMIT_CEILING (R7). Written onto a
// buffer drained to REPLAY_OVERSIZE_RESUME_THRESHOLD it leaves the other half,
// less that threshold, for the frames that are never paced (live broadcasts,
// replies) arriving beside it. A bigger entry would leave them almost nothing,
// close the client, and its reconnect would replay it again: an eviction loop.
// Such an entry is replayed in a reduced form instead
// (`oversizedReplayPlaceholder`); the stored entry is untouched.
export const REPLAY_MAX_ENTRY_WIRE_BYTES = CLIENT_EVICT_THRESHOLD / 2
// #9924 R6 — how many times a replay asks for what was recorded while it ran
// before it ends anyway (an entry recorded after the last pass still reaches a
// subscribed client live). Each pass is bounded by what was recorded during the
// previous one, so on a busy session this stops a replay from chasing the live
// stream for ever.
export const REPLAY_MAX_CATCHUP_PASSES = 8
// #9924 R5 — added to every seq a bounded background TAIL puts on the wire.
//
// A tail is a full rebuild of the newest entries only, and every installed client
// keeps a per-session cursor that only ever moves FORWARD (store-core
// replay-reconcile.ts `recordHistorySeq`), advanced by each replayed entry's
// `historySeq` and by the end frame's `latestSeq`. With real seqs, a tailed
// session's cursor is its newest seq, and the next connect (the session made
// active after another was destroyed, or a full replay of it cut short by an
// eviction) honours that cursor with an empty delta: the client then shows the
// 20-entry tail as the session's whole history. A client cannot be told to drop
// a cursor, and the phone app in people's hands cannot be changed by this server.
//
// So a tail's seqs are raised past any real seq (2^52, still exact in a double
// and accepted by the `historyCursors` schema), and the cursor the client keeps
// for the session is in this range from the first tail entry on, which
// `resolveReplayPlan` always answers with a FULL replay: the same as a client
// that presented no cursor.
//
// R7: the client sorts a replay's entries by seq, and two replays of one session
// can overlap on a socket (a tail still running when the switch replay starts).
// A full replay with real seqs would then sort its catch-up entries BEFORE the
// tail's shifted copies. So once a session has been tailed on a socket, or the
// client's auth cursor for it is in this range, EVERY later replay of it on that
// socket is shifted too (`replaySeqOffset`): entries, catch-up entries, the
// start and end frames' `latestSeq` and an incomplete end's `failedSeq`. All the
// seqs the client sees for the session then live in one band.
//
// The cost, plainly: a session that was tailed on a connection uses FULL replays
// (no deltas) for that client until the app restarts (or otherwise drops its
// cursors: an explicit disconnect, or the session leaving the list). Its later
// connects with that session active replay the whole retained history.
export const TAIL_HISTORY_SEQ_BASE = 2 ** 52
const BACKPRESSURE_POLL_INTERVAL_MS = 20
const BACKPRESSURE_MAX_WAIT_MS = REPLAY_BACKPRESSURE_MAX_WAIT_MS

// #5622 — bound the eager X25519 key derivations done SYNCHRONOUSLY per
// event-loop iteration.
//
// The #5590 eager fold concentrates createKeyPair + DH (deriveSharedKey) + HKDF
// (deriveConnectionKey) into the synchronous auth-frame handler (sendPostAuthInfo
// below) for every connect. A reconnect storm delivers N auth frames in a single
// poll phase, so the N scalar-mults run back-to-back on the event loop and can
// delay the timer phase past the 15s keepalive sweep (#5594) — event-loop
// starvation that bites only at fan-out scale (swarm-audit round 3, Tunneler).
//
// A classic async semaphore is meaningless here: the crypto is synchronous, so
// no two derivations ever truly overlap — the cost is serialization within one
// loop iteration, not concurrency. The correct analog of a concurrency cap for
// synchronous work is therefore a per-iteration budget: run at most
// MAX_EAGER_DERIVATIONS_PER_TICK derivations inline, and let any further connects
// in the same iteration fall back to the DISCRETE key_exchange handshake. That
// fallback is already wired (the `!eagerServerPublicKey` branch below engages
// encryptionPending + the post-auth queue) and its derivation lands on a later
// frame/tick, which de-concentrates the work so the timer phase — and the
// keepalive sweep — gets to run between iterations.
//
// The counter resets on each setImmediate (fires once per loop iteration, in the
// check phase, after timers), so the budget is genuinely per-iteration. Under
// normal load (< CAP connects per iteration) the eager path is unchanged; only a
// storm degrades, and only to the pre-#5590 discrete handshake (one extra RTT),
// never to a failed connection.
const MAX_EAGER_DERIVATIONS_PER_TICK = 8
let _eagerDerivationsThisTick = 0
let _eagerResetScheduled = false
let _eagerResetHandle = null

/**
 * Reserve a slot for one synchronous eager key derivation in the current
 * event-loop iteration. Returns true if under the per-iteration budget (caller
 * should derive inline), false if the budget is spent (caller should skip the
 * eager fold and let the client use the discrete handshake). Schedules a
 * one-shot reset of the counter for the next iteration on first use.
 *
 * Exported for direct unit testing of the budget + reset behaviour.
 */
export function _reserveEagerDerivationSlot() {
  if (_eagerDerivationsThisTick >= MAX_EAGER_DERIVATIONS_PER_TICK) return false
  _eagerDerivationsThisTick++
  if (!_eagerResetScheduled) {
    _eagerResetScheduled = true
    // Retain the handle so the test reset helper can cancel a still-pending
    // reset and keep test isolation tight (#5764 review).
    _eagerResetHandle = setImmediate(() => {
      _eagerDerivationsThisTick = 0
      _eagerResetScheduled = false
      _eagerResetHandle = null
    })
  }
  return true
}

/**
 * Reset the per-iteration eager-derivation budget synchronously. Test-only — the
 * module-global counter is reset by setImmediate in production, but node:test can
 * run several synchronous test bodies within one macrotask, so a test that
 * exhausts the budget would otherwise leak into the next. Call in a `beforeEach`.
 */
export function _resetEagerDerivationBudgetForTests() {
  // Cancel any reset still queued from a prior test/tick so it can't fire mid
  // test (after an `await`) and mutate the budget unexpectedly (#5764 review).
  if (_eagerResetHandle) {
    clearImmediate(_eagerResetHandle)
    _eagerResetHandle = null
  }
  _eagerDerivationsThisTick = 0
  _eagerResetScheduled = false
}

// #9924 — sockets the drain wait below closed with 1013 because their buffer
// never drained: backpressure evictions in all but code.
const replayDrainTimedOut = new WeakSet()

/** #9924: did the replay drain wait close this socket (1013) for backpressure? */
export function wasClosedForReplayDrainTimeout(ws) {
  return replayDrainTimedOut.has(ws)
}

/**
 * Schedule `fn` once ws.bufferedAmount falls below BACKPRESSURE_PAUSE_THRESHOLD,
 * or immediately (via setImmediate) if the buffer is already drained. Polls
 * with setTimeout(BACKPRESSURE_POLL_INTERVAL_MS) while paused. Bails out
 * silently if ws.readyState transitions away from OPEN — the caller's first
 * action in `fn` already re-checks readyState so the bailout is safe.
 *
 * If the drain stays blocked for BACKPRESSURE_MAX_WAIT_MS (a half-open socket
 * that never drains), stop polling and close the socket so the client
 * reconnects cleanly — `fn` is then never called (#5328).
 *
 * Exported for direct unit testing of the max-wait cap.
 *
 * #9924 — two optional settings, both absent for every pre-existing caller:
 *  - `threshold`: resume once the buffer is at or below this many bytes instead of
 *    BACKPRESSURE_PAUSE_THRESHOLD. The shared loop passes a LOWER one to make room
 *    for an oversized entry.
 *  - `onCancel()`: runs instead of `fn` when the wait gives up (the socket left
 *    OPEN, or the max-wait cap closed it), so the caller can hand the socket's
 *    replay lane to the next job rather than leaving it held by a dead wait.
 *  - `interrupt()`: asked on every poll while the buffer is still above the
 *    threshold; when it returns true it has taken the wait over (the shared loop
 *    steps aside for the session the client just opened, R10) and the wait ends
 *    without calling `fn` or `onCancel`.
 *  - `fallbackThreshold`: a higher threshold the wait accepts once it has waited
 *    REPLAY_PACE_FALLBACK_MS. The shared loop pauses at the paced 32 KB
 *    (replay-pacing.js); this is the fixed one it would have used before, so a
 *    buffer that live traffic keeps above the paced threshold resumes as it did
 *    then rather than reaching the max-wait close. `fn` is then called with
 *    `{ relaxed: true }`.
 *  - `startedAt`: when the stall this wait belongs to began (default: now). The
 *    max-wait close and the fallback both count from it, so a caller that parks
 *    again without having written (the shared loop: a fallback resume whose next
 *    entry still does not fit) continues ONE no-progress deadline instead of
 *    starting another BACKPRESSURE_MAX_WAIT_MS.
 *
 * #9924: besides the poll, the wait queues an empty write behind what the socket
 * holds (replay-pacing.js `markReplayFlush`) and checks again the moment that
 * write completes, so a fast link is refilled as soon as the socket has sent its
 * bytes instead of idling until the next poll. One mark is pending per socket;
 * a check that still finds too much marks again behind whatever the socket now
 * holds, and every way out of the wait withdraws its callback. When the socket
 * has sent everything and the rest is still being compressed, there is nothing
 * to mark behind, so it looks again after REPLAY_DEFLATE_RECHECK_MS. The poll
 * remains the backstop (a socket with no write queue to mark) and is the only
 * place the max-wait close and `interrupt` run.
 */
export function scheduleAfterDrain(ws, fn, { threshold = BACKPRESSURE_PAUSE_THRESHOLD, onCancel, interrupt, fallbackThreshold, startedAt } = {}) {
  const cancel = () => { if (onCancel) onCancel() }
  if (ws.readyState !== 1) {
    cancel()
    return
  }
  const buffered = ws.bufferedAmount || 0
  if (buffered <= threshold) {
    setImmediate(fn)
    return
  }
  const start = typeof startedAt === 'number' ? startedAt : Date.now()
  let timer = null
  let soon = null
  let unmark = null
  let over = false
  const end = () => {
    over = true
    if (timer) clearTimeout(timer)
    timer = null
    if (soon) clearTimeout(soon)
    soon = null
    if (unmark) unmark()
    unmark = null
  }
  const watch = () => {
    if (!unmark) unmark = markReplayFlush(ws, () => { unmark = null; check(false) })
    if (!unmark && !soon && replayAwaitsDeflate(ws)) {
      soon = setTimeout(() => { soon = null; check(false) }, REPLAY_DEFLATE_RECHECK_MS)
    }
  }
  const check = (polled) => {
    if (over) return
    if (ws.readyState !== 1) {
      end()
      cancel()
      return
    }
    const nowBytes = ws.bufferedAmount || 0
    if (nowBytes <= threshold) {
      end()
      setImmediate(fn)
      return
    }
    if (fallbackThreshold !== undefined && nowBytes <= fallbackThreshold && Date.now() - start >= REPLAY_PACE_FALLBACK_MS) {
      end()
      setImmediate(() => fn({ relaxed: true }))
      return
    }
    // Still too much: wait for what the socket holds now to be sent (bytes written
    // after the last mark, compressed frames that deflate has since handed over),
    // or, when all of it is still being compressed, look again in a moment.
    watch()
    if (!polled) return
    if (interrupt && interrupt()) {
      end()
      return
    }
    if (Date.now() - start >= BACKPRESSURE_MAX_WAIT_MS) {
      end()
      log.warn(`replay/flush drain stalled >${BACKPRESSURE_MAX_WAIT_MS}ms (bufferedAmount=${ws.bufferedAmount}) — closing socket so the client reconnects`)
      // #9924: a backpressure close like 4008, so the device's next connect is
      // reduced too (ws-server.js reads this on close).
      replayDrainTimedOut.add(ws)
      try { ws.close(1013, 'Replay backpressure timeout') } catch (_) { /* already closing */ }
      cancel()
      return
    }
    timer = setTimeout(poll, BACKPRESSURE_POLL_INTERVAL_MS)
  }
  const poll = () => {
    timer = null
    check(true)
  }
  watch()
  timer = setTimeout(poll, BACKPRESSURE_POLL_INTERVAL_MS)
}

// #7460 / #7480 / #7485 — THE implementation of the #4833 chunk-and-drain loop.
// Every path in the server that streams a batch of frames to one client goes
// through it: `replayHistory` (connect / session-switch), `flushPostAuthQueue`
// (below), `handleRequestFullHistory` ("Sync Full History") and
// `handleRequestConversationTranscript` (the read-only transcript viewer), the
// last two in conversation-handlers.js.
//
// They were four hand-copied variants of the same twelve lines, and every
// copied piece drifted at least once: the `_seq` -> `historySeq` map (#7454),
// the `result` -> `agent_idle` synthesis (#7459), the bufferedAmount gating on
// the full-history replay (#7460) and again on the transcript replay (#7480),
// and a second chunk-size constant with the same value four lines from this
// one (#7485). A second copy of this loop is how that divergence started, so
// there is deliberately only one — and `tests/one-chunk-and-drain-loop.test.js`
// re-derives that claim from this source on every run rather than trusting
// this sentence, because a comment beside a set that can grow is exactly the
// shape docs/false-safety-guards.md catalogues.
const REPLAY_CHUNK_SIZE = 20

/**
 * Send `entries` to `ws` in REPLAY_CHUNK_SIZE batches, yielding the event loop
 * between chunks and pausing whenever `ws.bufferedAmount` climbs past
 * BACKPRESSURE_PAUSE_THRESHOLD (#4833). Three gates, of which TWO carry
 * behaviour on their own:
 *
 *  - chunk ENTRY (load-bearing) — the first chunk can land on a socket that is
 *    already congested from a preceding burst (post-auth info,
 *    session_switched), so it is deferred before anything is written. The
 *    mid-chunk break only fires *after* a send, so without this gate one fat
 *    payload still lands on a near-eviction buffer.
 *  - MID-chunk (load-bearing) — REPLAY_CHUNK_SIZE was sized for short messages;
 *    two 200KB tool_results blow past the threshold inside a single chunk, so
 *    the loop breaks out and resumes from the next UNSENT entry.
 *  - chunk SCHEDULING — pauses before queueing the next chunk. Retained as the
 *    inherited #4833 shape, but it is NOT independently load-bearing: replacing
 *    it with a bare `setImmediate` is an equivalent mutation, because the next
 *    `sendChunk` re-checks the chunk-ENTRY gate and enters the same drain wait
 *    (with the same #5328 max-wait cap) one tick later. Established by mutation
 *    testing and a 48-scenario differential during review of PR #7479; do not
 *    read this line as a third independent guard.
 *
 * `emit(entry, index)` writes one entry; `onDone()` runs once every entry has
 * been written. Neither runs after `ws.readyState` leaves OPEN — a client that
 * disconnects mid-replay gets no further frames and no end marker, which is
 * the behaviour every replay caller already relied on.
 *
 * #7485 — three OPTIONAL hooks let a caller carry state across the gate, which
 * is what `flushPostAuthQueue` needs and what kept it a separate copy of this
 * loop until now. Callers that pass none behave exactly as before:
 *
 *  - `onPause()` — fires immediately before the loop parks on a drain (the
 *    chunk-entry gate, the mid-chunk break, and the between-chunks yield all
 *    park through one place).
 *  - `onResume()` — fires each time the loop is CLEAR to write, including the
 *    first chunk and including the empty slice, which never enters a chunk
 *    body. A hook that only fired after a real pause would leave the
 *    empty-queue case latched.
 *  - `onError(err, entry, index)` — #9021: when given, a throw from `emit` STOPS
 *    the loop (no later entry is sent) and is handed here instead of propagating,
 *    so the caller can end the stream with an explicit incomplete marker. Without
 *    it the throw propagates, as it always did.
 *  - `onAbort()` — fires instead of `onDone` when the loop stops because
 *    `ws.readyState` left OPEN. It does NOT fire when the socket dies while
 *    parked inside `scheduleAfterDrain` (that chain exits silently, as it
 *    always has) or when the #5328 max-wait cap closes the socket.
 *
 * #9924 — the loop is this socket's paced writer for as long as it runs
 * (replay-lane.js): a second call for the same socket waits until the first has
 * finished, ordered by `priority` (REPLAY_LANE_PRIORITY; default foreground).
 * `laneKey` names the session a replay belongs to, so two replays of one session
 * keep the order of their start frames. A call queued behind another runs none
 * of its hooks if the socket closes before its turn (there is nobody to tell).
 * Each entry must also fit under REPLAY_ADMIT_CEILING beside what the socket has
 * queued; one that does not waits (via the same drain park) for room. Both the
 * pause threshold and that ceiling are the small paced ones (32 / 64 KB,
 * replay-pacing.js), so little is queued ahead of a reply on a slow link, and its
 * drain waits resume the moment the socket has sent what it held (a flush mark)
 * so a fast one is not slowed.
 *
 *  - `preempt: true` (the replay of the session the client just opened) makes a
 *    running loop step aside at its next chunk boundary: it is parked with the
 *    entries it has not sent yet and resumes once the preempting loop is done.
 *  - the entries are SNAPSHOTTED (`entries.slice(startOffset)`) when this is
 *    called. A loop may wait in the lane, or be parked, for a long time, and a
 *    caller's array can change meanwhile: the history ring shifts at capacity,
 *    so an offset into it would skip entries the client is missing and re-send
 *    ones it has. The copy holds references only. An entry recorded after this
 *    call is NOT in the snapshot; a caller whose client needs it inside the
 *    replay (a full rebuild discards whatever a live frame patched in the list
 *    it replaces) supplies `onExhausted`.
 *  - `onExhausted()`: asked when the snapshot has been sent, before `onDone`. A
 *    non-empty array it returns is sent next, through the same loop, and it is
 *    asked again afterwards (at most REPLAY_MAX_CATCHUP_PASSES times); anything
 *    else finishes the loop. `replayHistory` uses it to send what was recorded
 *    while the replay waited (the catch-up, R6).
 *  - `onOversize(entry, estimatedBytes)`: when given, an entry whose estimated
 *    frame is above REPLAY_MAX_ENTRY_WIRE_BYTES (it could never be written without
 *    crossing the eviction limit) is replaced by what this returns, or skipped
 *    when it returns null or undefined. Without it such an entry is written onto
 *    a nearly drained buffer, as before; so is a replacement that is still too
 *    big (`oversizedReplayPlaceholder` keeps a question or a permission record
 *    whole rather than invent a shape for it).
 *  - `measure(entry)`: the object whose size is estimated for `entry`, when the
 *    frame `emit` sends is not the entry itself (a wrapped backfill frame).
 *
 * @param {WebSocket} ws - The client socket.
 * @param {Array} entries - The full slice to deliver.
 * @param {{startOffset?: number, emit: (entry: any, index: number) => void, onDone: () => void, onPause?: () => void, onResume?: () => void, onAbort?: () => void, onError?: (err: unknown, entry: any, index: number) => void, priority?: number, laneKey?: string|null, preempt?: boolean, onOversize?: (entry: any, estimatedBytes: number) => any, onExhausted?: () => any[]|null|undefined, measure?: (entry: any) => any}} opts
 */
export function sendChunkedWithBackpressure(ws, entries, { startOffset = 0, emit, onDone, onPause, onResume, onAbort, onError, priority, laneKey = null, preempt = false, onOversize, onExhausted, measure }) {
  // #9924: what this call delivers is fixed NOW (see above). Indexes handed to
  // `emit` / `onError` stay positions in the caller's `entries` (a catch-up entry
  // continues the numbering past the end).
  const slice = entries.slice(startOffset)
  const base = Math.min(startOffset, entries.length)
  // #9924: the whole loop runs as this socket's ONE paced writer (replay-lane.js),
  // so concurrent replays to one client take turns instead of sharing the buffer
  // blind. With the lane idle (the common case) this runs synchronously, exactly
  // as before. `release` is called on every way out of the loop, below.
  runInReplayLane(ws, { priority, sessionId: laneKey, preempt }, (release, lane) => {
    let catchUpPasses = 0
    // R10: while a loop waits for the buffer to drain, the session the client has
    // just opened may take the lane over; this loop resumes at `offset` later.
    // #9924: when this loop's current stall began (its first park since it last
    // wrote an entry, or since it last got the lane back). Every wait of one stall
    // shares the drain wait's no-progress deadline and fallback clock.
    let stallSince = null
    const resumeAfterYield = (offset) => () => { stallSince = null; sendChunk(offset) }
    const stepAside = (offset) => lane.shouldYield() && lane.yield(resumeAfterYield(offset))
    // #9924: the loop pauses at REPLAY_PACE_MIN_BYTES (replay-pacing.js), so a
    // frame that is not paced (the answer to a tap) does not wait seconds behind
    // the replay on a slow link; the admission ceiling is twice it, the same 1:2
    // as the fixed BACKPRESSURE_PAUSE_THRESHOLD / REPLAY_ADMIT_CEILING a relaxed
    // chunk uses.
    const admitCeiling = (pause) => pause * (REPLAY_ADMIT_CEILING / BACKPRESSURE_PAUSE_THRESHOLD)
    // `fixed`: the threshold this wait would have had before pacing; a wait that
    // cannot reach the paced one accepts it after REPLAY_PACE_FALLBACK_MS, and the
    // chunk it resumes runs on the fixed thresholds (`relaxed`).
    const park = (offset, threshold, fixed) => {
      if (onPause) onPause()
      if (stallSince === null) stallSince = Date.now()
      scheduleAfterDrain(ws, (resumed) => sendChunk(offset, resumed?.relaxed === true), {
        threshold: threshold === undefined ? REPLAY_PACE_MIN_BYTES : threshold,
        fallbackThreshold: fixed === undefined ? BACKPRESSURE_PAUSE_THRESHOLD : fixed,
        startedAt: stallSince,
        onCancel: release,
        interrupt: () => stepAside(offset),
      })
    }
    const abort = () => {
      try {
        if (onAbort) onAbort()
      } finally {
        release()
      }
    }
    const finish = (fn) => {
      try {
        fn()
      } finally {
        release()
      }
    }
    // #9924: the room one entry needs. An entry that cannot fit under
    // REPLAY_ADMIT_CEILING beside what is already queued waits for the buffer to
    // drain far enough (a lone oversized entry waits for a nearly empty one), so the
    // "one more entry after the check" overshoot is bounded by the ceiling, not by
    // the size of the biggest tool result in the history. `undefined` = it fits.
    // Estimated once per entry: a held-back entry is asked again on every resume.
    // `SKIP` = the oversize hook dropped it.
    const SKIP = -1
    const estimates = new Map()
    const estimate = (j) => {
      if (estimates.has(j)) return estimates.get(j)
      let bytes
      try {
        bytes = estimateFrameBytes(measure ? measure(slice[j]) : slice[j])
        if (bytes > REPLAY_MAX_ENTRY_WIRE_BYTES && onOversize) {
          const replacement = onOversize(slice[j], bytes)
          if (replacement === null || replacement === undefined) {
            bytes = SKIP
          } else {
            slice[j] = replacement
            bytes = estimateFrameBytes(measure ? measure(slice[j]) : slice[j])
          }
        }
      } catch {
        // An entry that cannot even be read is the sender's to fail on, inside
        // `emit`, where the #9021 incomplete-end path handles it.
        bytes = undefined
      }
      estimates.set(j, bytes)
      return bytes
    }
    const admitThreshold = (j, pause) => {
      const bytes = estimate(j)
      const ceiling = admitCeiling(pause)
      if (bytes === undefined || bytes === SKIP || bytes <= ceiling - pause) return undefined
      return Math.max(ceiling - bytes, REPLAY_OVERSIZE_RESUME_THRESHOLD)
    }
    // R6: the snapshot is out; take what the caller says was recorded since.
    const refill = () => {
      if (!onExhausted || catchUpPasses >= REPLAY_MAX_CATCHUP_PASSES) return false
      catchUpPasses++
      const more = onExhausted()
      if (!Array.isArray(more) || more.length === 0) return false
      for (const entry of more) slice.push(entry)
      return true
    }
    const sendChunk = (offset, relaxed = false) => {
      if (ws.readyState !== 1) {
        abort()
        return
      }
      // #9924: a chunk boundary. The session the client just opened goes first;
      // this loop resumes from `offset` once it is the lane's writer again.
      if (lane.shouldYield()) {
        if (onPause) onPause()
        if (lane.yield(resumeAfterYield(offset))) return
      }
      const pause = relaxed ? BACKPRESSURE_PAUSE_THRESHOLD : REPLAY_PACE_MIN_BYTES
      if ((ws.bufferedAmount || 0) > pause) {
        park(offset)
        return
      }
      if (onResume) onResume()
      const end = Math.min(offset + REPLAY_CHUNK_SIZE, slice.length)
      let nextOffset = end
      let roomFor
      let roomForFixed
      let wrote = false
      for (let j = offset; j < end; j++) {
        const threshold = admitThreshold(j, pause)
        if (threshold !== undefined && (ws.bufferedAmount || 0) > threshold) {
          nextOffset = j
          roomFor = threshold
          roomForFixed = admitThreshold(j, BACKPRESSURE_PAUSE_THRESHOLD)
          break
        }
        if (estimates.get(j) === SKIP) continue
        try {
          emit(slice[j], base + j)
          wrote = true
        } catch (err) {
          if (!onError) {
            // Propagates, as it always did, but the lane is not left held by a
            // loop that will never run again.
            release()
            throw err
          }
          finish(() => onError(err, slice[j], base + j))
          return
        }
        if (j + 1 < end && (ws.bufferedAmount || 0) > pause) {
          nextOffset = j + 1
          break
        }
      }
      // R9: a job made immune after being parked too often is preemptable again
      // once it has written.
      if (wrote) {
        lane.wrote()
        stallSince = null
      }
      if (nextOffset < slice.length || (nextOffset === slice.length && refill())) {
        park(nextOffset, roomFor, roomFor === undefined ? undefined : (roomForFixed ?? BACKPRESSURE_PAUSE_THRESHOLD))
      } else {
        finish(onDone)
      }
    }
    // Both entry paths are gated on OPEN, not just the chunking one. `sendChunk`
    // re-checks readyState itself (it is also the resume point for every
    // scheduled continuation), but the EMPTY-slice path below reaches `onDone`
    // without going through it — so without this check a client that vanished
    // before an already-current replay still had its `history_replay_end` and
    // re-seed burst written at a dead socket, contradicting the contract stated
    // above. That is the comment-stronger-than-code class
    // (docs/false-safety-guards.md), and it hid in the path taken MOST often:
    // the already-current reconnect (Copilot review, PR #7479).
    if (ws.readyState !== 1) {
      abort()
      return
    }
    // An already-current client (startOffset === entries.length) still gets
    // `onDone` — the empty-slice path, and the most common replay of all — unless
    // something was recorded while it waited in the lane.
    if (slice.length === 0 && !refill()) {
      if (onResume) onResume()
      finish(onDone)
    } else {
      sendChunk(0)
    }
  })
}

/**
 * #9021: what a replay's end frame carries when an entry could not be sent. The
 * ONE definition, shared by `replayHistory` and the two conversation-handler
 * replays: `incomplete: true`, the seq of the entry that failed when it has one,
 * and deliberately NO `latestSeq`, so the client leaves "replaying" without
 * adopting a cursor past the gap. Logs the failure.
 *
 * @param {string} sessionId
 * @param {unknown} err
 * @param {any} entry - the entry whose emit threw
 * @param {number} [seqOffset] - #9924 R7: the replay's wire seq offset (`replaySeqOffset`)
 * @returns {{incomplete: true, failedSeq?: number}}
 */
export function incompleteReplayEndFields(sessionId, err, entry, seqOffset = 0) {
  log.warn(`Replay of ${sessionId} stopped at a history entry that failed to send: ${err?.message ?? err}`)
  return typeof entry?._seq === 'number' ? { incomplete: true, failedSeq: entry._seq + seqOffset } : { incomplete: true }
}

/**
 * #8374: the client capability that says "I can label a `permission_outcome` whose
 * outcome is `stopped`". Advertised in the auth handshake (CLIENT_CAPABILITIES in
 * @chroxy/protocol).
 */
const CAPABILITY_PERMISSION_OUTCOME_STOPPED = 'permission_outcome_stopped_v1'

/**
 * #6630: the client capability that says "a replayed `error` entry is safe to
 * send me". Errors became part of the transcript (they used to be live-only), and
 * a client build from before that raises its usage-limit alert for a rate-limit
 * error even when it arrives in a replay, so an old app would pop the modal on
 * every session switch for a quota that recovered long ago. Only a client that
 * advertises this (the replay-aware builds) is sent the recorded errors; the rest
 * get the transcript as it was, errors absent.
 */
export const CAPABILITY_HISTORY_ERROR_REPLAY = 'history_error_replay_v1'

/**
 * #6630: the client capability that says "a replayed reasoning entry with NO text is
 * safe to send me". Current Claude models send a thinking block with only its
 * signature, and the server records that as a response entry with `kind: 'thinking'`
 * and empty content. A client build from before `kind` was understood renders it as
 * an empty assistant bubble, one per turn, so only a client that advertises this is
 * sent one. A reasoning entry WITH text is unchanged for everyone (older builds
 * showed reasoning as an answer already).
 */
export const CAPABILITY_HISTORY_THINKING_REPLAY = 'history_thinking_replay_v1'

/**
 * #8470: the client capability that says "a replayed `user_question` carrying
 * `superseded: true` is safe to send me". A newer question replaced it while it
 * was open, so nobody answered it. A client build from before the flag was
 * understood ignores the field and builds the question as a LIVE card: its answer
 * controls are enabled until `history_replay_end` (a replay yields between chunks
 * and can pause under backpressure), and it is then stamped "(resolved)", which
 * reads as answered. Neither is true, and there is no older shape that says
 * "replaced": so such a client is not sent the question at all (the `tool_start`
 * for its tool is still replayed). Only the replay-aware builds get the verdict.
 */
export const CAPABILITY_HISTORY_QUESTION_SUPERSEDED = 'history_question_superseded_v1'

/**
 * #9022: the client capability that says "the text an open stream has produced so far
 * may be replayed to me as an unnumbered `response` entry". A client build from before
 * it reconciles that entry by id only: after a tool split it keeps the snapshot AND
 * its own live `-cont-` bubble, and shows the text twice. It keeps main's behaviour
 * (no snapshot) instead.
 */
export const CAPABILITY_HISTORY_INFLIGHT_REPLY = 'history_inflight_reply_v1'

/**
 * #8415: the client capability that says "I can apply a `tool_input_backfill` frame". A
 * delta replay starts after the client's cursor, so the input the server learned for a
 * tool card the client already holds (recorded without it) never reached it. A client
 * that advertises this is sent that input as a reconcile-only frame; an older build does
 * not know the frame and is sent nothing.
 */
export const CAPABILITY_HISTORY_TOOL_INPUT_BACKFILL = 'history_tool_input_backfill_v1'

/**
 * #9924 R7: the client capability that says "replay every session I subscribe to in
 * full; never send me a bounded background tail". The agent-control client
 * (agent-control/client.js `PROTOCOL_CAPABILITY_FULL_SUBSCRIBE_REPLAY`) fills its
 * event log from the `subscribe_sessions` replay and never sends `switch_session`,
 * so a tail would leave it the newest 20 entries of a session with no gap marked. Its
 * subscribe replay stays what it was before #9924 (a full rebuild), still paced
 * through the replay lane as a background job. Authorization is unchanged: only a
 * session that passed `handleSubscribeSessions`' gates is replayed at all.
 */
export const CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY = 'history_subscribe_full_replay_v1'

// #8415: private tag on a replay-slice item that is a `tool_input_backfill` frame, not
// a history entry. It lets the frames ride the same chunked, backpressure-aware,
// abort-guarded loop as the entries without passing through `sendHistoryEntry`
// (which would stamp `historySeq` on them).
const TOOL_INPUT_BACKFILL_FRAME = Symbol('toolInputBackfillFrame')
// #9892: an open-reply snapshot is built when it is WRITTEN, not when the replay is planned.
const PENDING_STREAM_FRAME = Symbol('pendingStreamFrame')

/**
 * Write ONE history entry to a client, the way BOTH replay paths must.
 *
 * Two things happen per entry, and both were forgotten by the second copy of
 * this loop — which is the whole reason this is a function (#7454, #7459):
 *
 *  1. #5555.3 — surface the server-internal `_seq` as `historySeq` (and strip
 *     the underscore-prefixed internal field) so the client can advance its
 *     per-session cursor as it applies each entry. #7420's live-vs-replayed
 *     discriminator keys on that field's PRESENCE, so a missing stamp reads as
 *     a live racer — and a fabricated one is just as wrong.
 *  2. #4628 — mirror the live `result` → `agent_idle` fan-out from
 *     event-normalizer.js. `agent_idle` is the frame that clears a zombie
 *     "Running X" chip left by an orphan tool_start (a dropped PostToolUse
 *     hook, the #4628 root cause): the mobile app has no `activeTools` reader
 *     at all, and the dashboard's own `case 'result'` sweep is a redundant
 *     second copy of the same wipe rather than an independent one. The
 *     companion `_emitResult` sweep in BaseSession stops new orphans being
 *     persisted; this heals the sessions already wedged, on every replay path
 *     a user can reach.
 *
 *     THIS PAIRING IS A WIRE CONTRACT, not an implementation detail (#7515).
 *     Until #7515 this comment claimed the clients' `case 'result'` was
 *     replay-gated "precisely so a replayed result cannot wipe" what
 *     `history_replay_start` preserves — which made the two halves of the
 *     paragraph contradict each other, since the very next frame wiped it
 *     regardless. The dashboard's gate is gone and its `result` sweep is
 *     unconditional again; both clients now depend on this synthesis being
 *     the authority. Removing it is a client-visible behaviour change, and
 *     `tests/ws-history.test.js`'s "emits synthetic agent_idle after each
 *     `result` entry …(#4628)" — which asserts the exact frame ORDER — is the
 *     test that must go red first if anyone tries.
 *
 * @param {(ws: WebSocket, payload: object) => void} send
 * @param {WebSocket} ws
 * @param {string} sessionId
 * @param {object} entry - A ring-buffer entry, possibly carrying `_seq`.
 * @param {{clientCapabilities?: Set<string>}|null} client - REQUIRED. The client
 *   RECORD (`clients.get(ws)`), which is where the auth handshake stores the
 *   capabilities it advertised. NOT `ws`: that is the raw socket and carries none
 *   (#8374). Omitting it (`undefined`) throws: a caller that forgot it used to
 *   downgrade every client to the older shape without a sound (#8431). `null` is
 *   the explicit, deliberate "no record, no capabilities" and is the only way to
 *   ask for that.
 * @param {() => boolean} [isSessionBusy]
 * @param {number} [seqOffset] - #9924 R5: added to the entry's `_seq` on the wire
 *   (`historySeq`). Zero except in a bounded tail (TAIL_HISTORY_SEQ_BASE).
 */
export function sendHistoryEntry(send, ws, sessionId, entry, client, isSessionBusy = () => false, seqOffset = 0) {
  if (client === undefined) {
    throw new TypeError('sendHistoryEntry: `client` is required (pass clients.get(ws), or null for a deliberately capability-less replay)')
  }
  // #9824: a follow-up the person cancelled by hand (or edited) is never replayed: it
  // never reached the provider and the person removed it on purpose, so a rebuild must
  // not bring it back. The entry stays in the history with its reason (nothing is
  // deleted from the saved state); a page whose cursor is already past it learns to
  // remove it from the snapshot's `cancelledClientMessageIds`.
  if (entry && entry.type === 'message' && entry.messageType === 'user_input' && entry.notSentReason === HAND_CANCELLED_REASON) {
    return
  }
  // #6630: a recorded error goes only to a client that said it can take one in a
  // replay (see CAPABILITY_HISTORY_ERROR_REPLAY). Skipped, not downgraded: there is
  // no older shape of an error bubble that is safe. Nothing else about the entry
  // changes, and the stored entry is untouched for the clients that do advertise it.
  if (
    entry && entry.type === 'message' && entry.messageType === 'error'
    && !(client?.clientCapabilities?.has?.(CAPABILITY_HISTORY_ERROR_REPLAY) ?? false)
  ) {
    return
  }
  // #6630: a text-less reasoning entry goes only to a client that can render it (see
  // CAPABILITY_HISTORY_THINKING_REPLAY). Skipped for the same reason as the error: an
  // older build has no safe shape for it.
  if (
    entry && streamKindOf(entry) === 'thinking'
    && (typeof entry.content !== 'string' || entry.content.length === 0)
    && !(client?.clientCapabilities?.has?.(CAPABILITY_HISTORY_THINKING_REPLAY) ?? false)
  ) {
    return
  }
  // #8470: a question a newer one replaced goes only to a client that can read the
  // flag; see CAPABILITY_HISTORY_QUESTION_SUPERSEDED. Both the in-place entry and the
  // tail copy carry it, so both are skipped.
  if (
    entry && entry.type === 'user_question' && entry.superseded === true
    && !(client?.clientCapabilities?.has?.(CAPABILITY_HISTORY_QUESTION_SUPERSEDED) ?? false)
  ) {
    return
  }
  // `sourceToolUseId` (#8336) is server-internal: it lets the restore-time sweep
  // pair a recorded question with its tool_start, and no client reads it. Live
  // broadcasts never carry it (the event normalizer picks fields), so the replay
  // frame must not either.
  // `answered` (#8362) is likewise server-only: the restore-time sweep reads it to
  // leave an answered question unmarked, and a replayed question reads as resolved
  // on the client already.
  const { _seq, sourceToolUseId: _sourceToolUseId, answered: _answered, ...wireEntry } = entry
  // #8374: a client build from before `stopped` existed drops a `permission_outcome`
  // whose outcome it cannot parse, and a full rebuild then loses the record
  // altogether. Say `expired` to a client that did not advertise it can label the
  // new value: the record survives, only its label degrades. The stored entry is
  // untouched (`wireEntry` is a copy), so a capable client still gets `stopped`.
  // #6630: say on the frame that a recorded response was reasoning, including an
  // entry an older run wrote without the field (classified by its message id),
  // so the client rebuilds the thinking bubble the live stream showed rather than
  // an answer. One classifier; the client reads the field and derives nothing.
  // #8282: the wire carries only what the classifier says ('thinking' or no field), never a
  // stored value: a kind this build does not know, or one over the schema's bound, stays off it.
  if (wireEntry.type === 'message') delete wireEntry.kind
  if (streamKindOf(entry) === 'thinking') wireEntry.kind = 'thinking'
  // #8503: a `permission_outcome` carries the tool input its prompt was shown with
  // (already sanitized and capped when recorded). A restored entry whose `input`
  // is not a plain object (a damaged or hand-edited state file) is sent without
  // it rather than as something a client would have to defend against.
  if (wireEntry.type === 'permission_outcome' && 'input' in wireEntry
    && !(wireEntry.input && typeof wireEntry.input === 'object' && !Array.isArray(wireEntry.input))) {
    delete wireEntry.input
  }
  // #8503: the decision token an `allowed` outcome carries; a restored entry whose
  // token is not one the recorder would keep is sent without it.
  if (wireEntry.type === 'permission_outcome' && 'decision' in wireEntry
    && permissionOutcomeDecision(wireEntry.outcome, wireEntry.decision) === undefined) {
    delete wireEntry.decision
  }
  if (wireEntry.type === 'permission_outcome' && wireEntry.outcome === 'stopped'
    && !(client?.clientCapabilities?.has?.(CAPABILITY_PERMISSION_OUTCOME_STOPPED) ?? false)) {
    wireEntry.outcome = 'expired'
  }
  // `replayed: true` on a result is the explicit "this is history" mark (#8965): a
  // JSONL full-history slice strips `_seq` (so no historySeq) yet still carries the
  // daemon-written interrupted-turn result, and a client must not read that as the
  // live turn ending.
  send(ws, {
    ...wireEntry,
    sessionId,
    ...(typeof _seq === 'number' ? { historySeq: _seq + seqOffset } : {}),
    ...(entry && entry.type === 'result' ? { replayed: true } : {}),
  })
  // The synthesized `agent_idle` mirrors the live fan-out so a client clears the
  // turn-scoped state a dropped event left behind (#4628). It must NOT be sent
  // while the session is BUSY (#8965): the entry is an OLD turn's result, the
  // client has nothing to clear for the turn that is still running, and the frame
  // flips the client's isIdle to true -- where nothing sets it back until the next
  // stream_start -- so the Send button shows during a run and a second replay of
  // the same turn sees an idle session. Busy is asked per result, because a replay
  // is chunked and a turn can start part-way through it. The JSONL heal
  // (conversation-handlers.js) already holds the same line. An idle session still
  // gets it.
  if (entry && entry.type === 'result' && !isSessionBusy()) {
    send(ws, { type: 'agent_idle', sessionId })
  }
}

/**
 * Send all post-authentication info to a newly authenticated client.
 * This includes auth_ok, server mode, session list, model/permission state,
 * and history replay.
 *
 * @param {object} ctx - Server context
 * @param {WebSocket} ws - The client WebSocket
 */
export function sendPostAuthInfo(ctx, ws, extra = {}) {
  const {
    clients, sessionManager, cliSession, defaultSessionId,
    serverMode, serverVersion, latestVersion, dashboardBuildId, gitInfo,
    encryptionEnabled, localhostBypass, tunnelActive, keyExchangeTimeoutMs,
    protocolVersion, minProtocolVersion, webTaskManager,
    // #5721: `send` MUST be `WsServer._send` (which returns the delivery
    // boolean from the client-sender), NOT a wrapper that drops the return —
    // the eager-handshake gate below reads `authOkDelivered` to decide whether
    // to mark E2E established. A ctx-wiring refactor that swallows the return
    // would silently re-open the swallowed-send wedge this fix closes.
    send, broadcast, getConnectedClientList, permissions,
    resultTimeoutMs, hardTimeoutMs, streamStallTimeoutMs,
    // #5986 (epic #5982): whether the embedded user-shell terminal is enabled,
    // surfaced as the `userShell` capability so the dashboard gates its "New
    // shell" affordance. Optional — absent → false (fail-closed) for old servers.
    userShellEnabled,
    // #6481 (epic #6469): whether the opt-in IDE feature surface is enabled
    // (config.features.ide / CHROXY_ENABLE_IDE). Surfaced as the `ide` capability
    // so clients reveal IDE navigation/editing UI. Optional — absent → false
    // (fail-closed) for old servers / callers.
    ideEnabled,
    // #6691: whether the orchestration harness is enabled on this server,
    // surfaced as the `orchestration` capability so the dashboard reveals the
    // Runs surface. Optional — absent → false (fail-closed) for old servers.
    orchestrationEnabled,
    // #8619: whether `allowAutoPermissionMode: true` is set in the local
    // config, surfaced as the `autoPermissionMode` capability so clients can
    // disable Auto in their mode pickers and say why. Optional — absent →
    // false (fail-closed) for old callers / test harnesses.
    autoPermissionModeAllowed,
    // Whether this daemon names an unnamed new session after its project ("chroxy 7"),
    // i.e. SessionManager runs with sessionNaming 'project'. Surfaced as the
    // `projectSessionNames` capability so a client can stop prefilling/requiring a name.
    // Optional — absent → false (fail-closed): an older daemon keeps today's client behaviour.
    projectSessionNames,
    // #6006: whether the server has a rotating TokenManager (i.e. auth is on),
    // so the operator panic button (`revoke_token`) can fire. Surfaced as the
    // `tokenRevoke` capability, gated to primary-token clients below. Optional —
    // absent → false (fail-closed) for --no-auth servers and old callers.
    tokenRevocable,
    // #4835: per-device active-session memory. Consulted below before
    // falling back to defaultSessionId / firstSessionId so a reconnect
    // restores whatever session the client was actually viewing instead
    // of silently snapping them back to "session 1" on every WS drop.
    // Optional — older callers (and most tests) leave this undefined and
    // get the legacy default/first behavior.
    devicePreferences,
    // #5356: exposure snapshot ({ lanBind, bindHost, quickTunnel }) — null /
    // undefined when the server hasn't bound a socket (test harnesses) or the
    // ctx predates the field; the auth_ok field is omitted in that case.
    exposure,
    // #5821: current billing-canary snapshot ({ eraStarted, defaultProvider,
    // defaultBillingClass, warnings }) — null when no provider is wired; the
    // auth_ok field is omitted in that case.
    billingCanary,
    // #5536: long-lived identity keypair for signing the eager exchange key.
    serverIdentity,
    // #8331: the daily-daemon update status; sent below to strict-primary,
    // unbound clients only. Optional — absent on old callers and test harnesses.
    daemonUpdate,
    // #7821: configured explicit agent routes. Kept on the history context so
    // auth_ok feature derivation and auth_bootstrap use the same live config.
    agentConnections,
  } = ctx
  const client = clients.get(ws)

  // Get initial session info for auth_ok payload
  let sessionInfo = {}
  // #6638: the active session's provider, captured for the auth_ok permission-mode
  // copy (Codex gets codex-tuned descriptions). `entry` below is block-scoped, so
  // hoist the provider to function scope. #7811: this is `null` when there is no
  // active session, so it is resolved through `resolveRosterProvider` at the
  // send site below (same as `rosterProvider` further down this function)
  // rather than used directly — otherwise a codex-default daemon would fold
  // the CLAUDE mode copy into auth_ok for a client that has no session yet.
  let authOkProvider = null
  if (sessionManager) {
    // #6687: resolve the active session with the SAME precedence block 2 uses to
    // restore the client — the per-device persisted active session (#4835) first,
    // then defaultSessionId → firstSessionId, then the bound-session override — so
    // auth_ok's cwd + permission-mode copy describe the session the client is
    // actually switched to, not the server default.
    let activeId = null
    let entry = null
    const persistedDeviceId = client.deviceInfo?.deviceId
    if (devicePreferences && persistedDeviceId) {
      const persistedId = devicePreferences.getActiveSessionId(persistedDeviceId)
      if (persistedId) {
        const persistedEntry = sessionManager.getSession(persistedId)
        if (persistedEntry) {
          activeId = persistedId
          entry = persistedEntry
        }
      }
    }
    if (!entry) {
      activeId = defaultSessionId
      entry = activeId ? sessionManager.getSession(activeId) : null
    }
    if (!entry) {
      activeId = sessionManager.firstSessionId
      entry = activeId ? sessionManager.getSession(activeId) : null
    }
    // If client is bound to a specific session, use that session's cwd
    // instead of the server default to avoid leaking unrelated session info.
    if (isBoundClient(client)) {
      const boundEntry = sessionManager.getSession(client.boundSessionId)
      if (boundEntry) {
        entry = boundEntry
      } else {
        entry = null
      }
    }
    if (entry) {
      sessionInfo.cwd = entry.cwd
      authOkProvider = entry.provider || null
    }
  } else if (cliSession) {
    sessionInfo.cwd = cliSession.cwd
  }
  if (!sessionInfo.cwd) {
    sessionInfo.cwd = null
  }

  // Skip encryption for localhost connections.
  //
  // #6562: the loopback socket-IP check alone is NOT sufficient — cloudflared
  // forwards tunnel traffic to 127.0.0.1, so a REMOTE client over a Quick Tunnel
  // arrives with socketIp 127.0.0.1 and would be silently downgraded to plaintext,
  // which a paired (identity-pinned) mobile client correctly refuses ("did not
  // negotiate encryption"). Additionally require `client.localPeer` — the
  // upgrade-time locality CLASSIFICATION (unspoofable socket peer + proxy-header
  // ABSENCE), which is FALSE when proxy headers (cf-connecting-ip /
  // x-forwarded-for) are present. So a genuine local dashboard (loopback socket,
  // no proxy headers) is still bypassed, but a tunneled connection to 127.0.0.1 is
  // not — it does the full key_exchange. NB: header absence is a WEAK positive
  // "local" signal (a non-Cloudflare loopback-forwarding proxy that omits these
  // headers would classify local — see #6564), but an attacker cannot STRIP
  // cloudflared's edge-stamped cf-connecting-ip to GAIN the bypass, so the
  // security-relevant direction is safe.
  //
  // #6564: harden the residual operator-misconfiguration hole. When a tunnel is
  // running (`tunnelActive`), an UNKNOWN reverse proxy could be forwarding remote
  // traffic to the loopback listener without setting cf-connecting-ip /
  // x-forwarded-for — which would classify as localPeer and get the plaintext
  // bypass. So the bypass is DEFAULT-OFF while a tunnel is active: a genuine
  // same-host dashboard simply does the (cheap, already-supported) key exchange in
  // that window. With no tunnel there is no unknown edge, so the fast loopback
  // bypass still applies. Operators can force encryption on loopback unconditionally
  // with `encryptLocalhost: true` (CHROXY_ENCRYPT_LOCALHOST=1), which sets
  // `localhostBypass=false`. Trust assumption documented in
  // docs/security/encryption-threat-model.md.
  const isLoopbackSocket = client.socketIp === '127.0.0.1' || client.socketIp === '::1' || client.socketIp === '::ffff:127.0.0.1'
  const isLocalhost = localhostBypass && isLoopbackSocket && client.localPeer === true && !tunnelActive
  const requireEncryption = encryptionEnabled && !isLocalhost

  // #5555 (eager key exchange) — if the client supplied its ephemeral public
  // key + salt in the auth message (stashed as client.eagerKeyExchange in
  // handleAuthMessage), derive the shared key inline NOW and return the
  // server's public key in auth_ok below. This collapses the discrete
  // `key_exchange` round trip: the post-auth queue never has to gate, so
  // replay starts a full RTT earlier.
  //
  // Crypto is identical to handleKeyExchange's discrete path:
  // deriveSharedKey (X25519 DH) → deriveConnectionKey (per-connection sub-key
  // from the client salt, so the nonce counter can restart at 0 safely on
  // reconnect without reusing a (key, nonce) pair). Only the transport timing
  // differs — the eager path folds the second handshake leg into auth_ok
  // instead of a separate frame, so the TOFU exposure (#5536: no server
  // identity pinning) is unchanged: the server's public key still travels in
  // the clear over the same TLS-protected tunnel, just one frame earlier.
  //
  // Any failure to derive (malformed eager public key) falls back to the
  // discrete handshake rather than failing the connection — the client still
  // has its keypair and will send `key_exchange` when auth_ok arrives without
  // a serverPublicKey.
  //
  // IMPORTANT ordering: the derived encryptionState is NOT assigned to the
  // client yet. The auth_ok frame that carries serverPublicKey must go out in
  // PLAINTEXT — the client can't decrypt it because it derives the shared key
  // *from* that serverPublicKey. We assign client.encryptionState only AFTER
  // auth_ok is sent (see below), so the subsequent burst (server_mode, status,
  // session_list, …) is encrypted. This mirrors the discrete path, where
  // key_exchange_ok is plaintext and encryptionState is set right after.
  let eagerServerPublicKey = null
  let eagerServerKeySig = null
  let eagerEncryptionState = null
  if (client.eagerKeyExchange) {
    // #5622: only run the eager derivation inline while under the per-iteration
    // budget. Over budget (reconnect storm) we skip the fold and leave
    // eagerServerPublicKey null, so the `requireEncryption && !eagerServerPublicKey`
    // branch below transparently engages the discrete key_exchange handshake —
    // its scalar-mult lands on a later tick, keeping this iteration short enough
    // for the keepalive sweep to run.
    if (requireEncryption && _reserveEagerDerivationSlot()) {
      try {
        const serverKp = createKeyPair()
        const rawSharedKey = deriveSharedKey(client.eagerKeyExchange.publicKey, serverKp.secretKey)
        const encryptionKey = deriveConnectionKey(rawSharedKey, client.eagerKeyExchange.salt)
        eagerEncryptionState = { sharedKey: encryptionKey, sendNonce: 0, recvNonce: 0 }
        eagerServerPublicKey = serverKp.publicKey
        // #5536 — sign the eager exchange key with the long-lived identity so a
        // client that pinned our identity can verify it BEFORE keying off the
        // serverPublicKey in auth_ok. Same crypto binding as the discrete path
        // (key_exchange_ok.serverKeySig); only the carrying frame differs. Absent
        // when pinning is unavailable — old clients ignore it, exchange stays TOFU.
        if (serverIdentity?.secretKey) {
          try {
            eagerServerKeySig = signExchangeKey(serverKp.publicKey, serverIdentity.secretKey, { domainSeparated: true })
          } catch (sigErr) {
            log.warn(`Failed to sign eager exchange key for ${client.id}: ${sigErr.message}`)
            eagerServerKeySig = null
          }
        }
      } catch (err) {
        log.warn(`Eager key exchange failed for ${client.id}, falling back to discrete handshake: ${err.message}`)
        eagerEncryptionState = null
        eagerServerPublicKey = null
        eagerServerKeySig = null
      }
    }
    // Consumed (encryption required), unused (encryption disabled / localhost
    // bypass), or failed — never leave it set so a later discrete key_exchange
    // isn't shadowed by stale eager state and no handshake material lingers on
    // the client object longer than the one auth pass that could use it.
    client.eagerKeyExchange = null
  }

  const providers = listProviders({ agentConnections })
  const features = {
    environments: providers.some(p => p.capabilities?.containerized),
  }

  // #3272: server-advertised capability map. Dashboard / app gate UI
  // affordances on these flags so older servers don't silently no-op
  // a click against an unknown WS message type. Add new flags here
  // when shipping a dashboard-facing feature whose handler depends on
  // a specific server build and could run against mixed versions.
  const capabilities = {
    // #10357: pull retained final acknowledgements after a socket reconnect.
    inputStatusQuery: true,
    // #3235/#3269 — `skill_trust_accept` handler + `skill_trust_accepted`
    // broadcast. Gates the SkillsPanel 'Accept new content' button (#3270).
    skillTrustAccept: true,
    // #3297 — `skill_trust_grant` handler + `skill_trust_granted` broadcast.
    // Gates the community-skill first-activation trust-grant UI.
    skillTrustGrant: true,
    // #4560 — `notification_prefs_get` / `notification_prefs_set` handlers
    // + `notification_prefs` snapshot broadcast (added in #4541). Gates the
    // Notifications section in SettingsPanel / SettingsScreen so a client
    // connecting to a pre-#4541 server doesn't sit on "Loading
    // preferences…" indefinitely waiting for a snapshot that will never
    // arrive — instead the section either hides itself or surfaces a
    // "not supported on this server" message.
    notificationPrefs: true,
    // #5555 — this server emits an `auth_bootstrap` burst frame carrying the
    // provider / slash-command / agent lists right after auth_ok, so a new
    // client can SKIP its 3-request connect-time round trip (list_providers /
    // list_slash_commands / list_agents). Clients that don't see this flag
    // (older server) fall back to requesting the three lists as before. The
    // request handlers stay live either way for post-connect refreshes.
    authBootstrap: true,
    // #7821 — provider_list/auth_bootstrap include versioned, non-secret agent
    // connection descriptors and create_session accepts an explicit connectionId.
    // New clients require this flag before presenting strong route selection;
    // older clients keep provider-only creation and receive a legacy descriptor.
    agentConnections: true,
    // #8303 — `list_directory` accepts an optional `requestId` and `directory_listing`
    // echoes it. The New Session browsability probe sends only to a server that
    // advertises this: an older one answers untagged, and an untagged reply lands
    // in the shared listing slot (autocomplete / the picker), where an error wipes
    // autocomplete's suggestions.
    directoryListingRequestIdV1: true,
    // Successful MCP adds and removals both get a requester-only, stamped
    // list. A snapshot from a concurrent operation is never a receipt.
    mcpServerOpRequestIdV1: true,
    // #6481 (epic #6469): the opt-in IDE feature surface (file navigator, symbol
    // navigation, go-to-definition, find-references, edit-in-place) is enabled on
    // THIS server (config.features.ide / CHROXY_ENABLE_IDE). Clients gate ALL IDE
    // UI on this flag; absent/false (default, or older servers) → no IDE chrome
    // (fail-closed). A server-wide feature gate, not token-scoped — available to
    // every client when the operator opts in.
    ide: ideEnabled === true,
    // #6691: the opt-in orchestration/delegation harness ("committee") is
    // enabled on THIS server (features.orchestration / CHROXY_ENABLE_ORCHESTRATION).
    // Clients gate the Runs surface on this flag; absent/false (default, or older
    // servers) → no orchestration chrome (fail-closed).
    orchestration: orchestrationEnabled === true,
    // #8619: the operator's `allowAutoPermissionMode` opt-in. Server-wide, not
    // token-scoped, and NOT a promise that any one session can switch: a
    // paired (bound) client is still refused (AUTO_MODE_FORBIDDEN_BOUND_CLIENT)
    // and an adapter without `autoPermissionMode` still has no Auto. It tells
    // a client only whether the config gate would admit a switch, so it can
    // disable Auto with the real reason instead of a generic tooltip.
    autoPermissionMode: autoPermissionModeAllowed === true,
    // Unnamed sessions are named after their project by this daemon (sessionNaming 'project').
    projectSessionNames: projectSessionNames === true,
    // #6871 (epic #6784): this server has the scheduled-tasks WS surface
    // (scheduled_tasks_request / scheduled_task_action / set_scheduler_enabled +
    // the `scheduled_tasks` snapshot). CONSTANT true — deliberately NOT tied to
    // whether scheduled EXECUTION is enabled. The enable gate is off by default
    // and the registry exists either way, so gating the panel on the gate would
    // hide exactly the banner that tells an operator their saved tasks will never
    // fire. Clients read the real gate state off the snapshot's `scheduler` block.
    scheduledTasks: true,
    sessionRosterRequestIdV1: true,
    // #7822 — this server validates a versioned selected-context envelope,
    // correlates acceptance with clientMessageId, and rejects unsupported
    // kinds/lifetimes instead of letting an older passthrough schema drop them.
    // New clients must gate context sends on this flag; old clients omit the
    // envelope and continue through the legacy input path.
    inputContextV1: true,
    failedRestoreActions: true,
    failedRestoreNewThreadV1: true,
    failedRestoreActionRequestIdV1: true,
    // #7977 — `create_session` accepts a client `requestId` and echoes it on the
    // create-confirm `session_switched` and every error for that create. A client
    // that needs the correlation (agent-control) must refuse to create on a daemon
    // that lacks this flag: an older daemon would create the session and never
    // echo, orphaning it behind a timeout.
    createRequestIdV1: true,
    sessionActionAckV1: true,
    // #5986 (epic #5982) — the embedded user-shell terminal is available to THIS
    // client: the server has it enabled (userShell.enabled) AND this connection
    // holds the primary token. Both conditions of the create gate are reflected
    // here (config gate #5985a + primary-token gate #5985b) so a paired
    // (non-primary) device never sees a "New shell" affordance it would only get
    // a PRIMARY_TOKEN_REQUIRED rejection from. The provider is hidden from
    // listProviders(), so this flag is the only signal that creating a
    // `user-shell` session will succeed. Absent / false on servers without it, on
    // hosts with it disabled, or for paired clients → the affordance stays hidden
    // (fail-closed). The server gates remain the authority regardless.
    userShell: userShellEnabled === true && client?.isPrimaryToken === true,
    // #6006 — the operator panic button (revoke_token) is available to THIS
    // client: the server has a rotating TokenManager (auth on) AND this
    // connection holds the primary token. Mirrors the server-side gate in
    // token-handlers.js (isPrimaryToken === true) so a paired (non-primary)
    // device never sees a "Revoke token" affordance it would only get a
    // NOT_AUTHORIZED rejection from. Fail-closed: absent/false otherwise.
    tokenRevoke: tokenRevocable === true && client?.isPrimaryToken === true,
  }

  // #3760, #3905: surface the effective inactivity timeouts so clients
  // (e.g. the ActivityIndicator's "approaching timeout" warning + the check-in
  // chip's countdown to hard kill) can render against the real configured
  // values instead of assuming the BaseSession defaults. Older clients
  // ignore the fields; new clients fall back to a hardcoded 30-min / 2h
  // default when the server omits them (older servers).
  //
  // Require Number.isSafeInteger here — the protocol schema enforces
  // `int().positive().finite()` on both fields, so a fractional config
  // value (e.g. `CHROXY_HARD_TIMEOUT_MS=7200000.5` via `parseFloat`)
  // would silently fail client-side schema validation on the auth_ok
  // payload. Falling back to the default lets the wire stay valid.
  //
  // #4484: also enforce the `<= MAX_SANE_DURATION_MS` (24h) ceiling that the
  // protocol schemas apply via `.max(MAX_SANE_DURATION_MS)`. Without this
  // check an operator value like `CHROXY_HARD_TIMEOUT_MS=99999999999`
  // (>24h) would pass isSafeInteger here, hit the wire, and fail the
  // client-side schema's `.max()` gate — silently breaking the auth_ok
  // parse for every connecting client. Mirroring the ceiling here lets
  // the server degrade gracefully to the default instead.
  const effectiveResultTimeoutMs =
    Number.isSafeInteger(resultTimeoutMs) && resultTimeoutMs > 0 && resultTimeoutMs <= MAX_SANE_DURATION_MS
      ? resultTimeoutMs
      : DEFAULT_RESULT_TIMEOUT_MS
  const effectiveHardTimeoutMs =
    Number.isSafeInteger(hardTimeoutMs) && hardTimeoutMs > 0 && hardTimeoutMs <= MAX_SANE_DURATION_MS
      ? hardTimeoutMs
      : DEFAULT_HARD_TIMEOUT_MS
  // #4477: stream-stall window. Semantics differ from the two timeouts above —
  // 0 is a meaningful operator-set value ("explicitly disabled") that must
  // survive intact to the dashboard so the chip (#4476) can hide instead of
  // rendering against a disabled timer. Use `>= 0` here, not `> 0`.
  // Negative / fractional / NaN / Infinity / string inputs fail
  // isSafeInteger and fall back to the default — they'd otherwise fail the
  // protocol schema's int().nonnegative().max(MAX_SANE_DURATION_MS) gate at
  // the client and silently break dashboard message handling.
  // #4484: ceiling check mirrors the protocol schema's `.max()` gate; see
  // resultTimeoutMs above for the asymmetry rationale.
  const effectiveStreamStallTimeoutMs =
    Number.isSafeInteger(streamStallTimeoutMs) && streamStallTimeoutMs >= 0 && streamStallTimeoutMs <= MAX_SANE_DURATION_MS
      ? streamStallTimeoutMs
      : DEFAULT_STREAM_STALL_TIMEOUT_MS

  // #7811: same fallback the roster send further down this function applies —
  // fold in the daemon's resolved default when there is no active session,
  // instead of the CLAUDE default copy that `permissionModesForProvider(null)`
  // returns. Otherwise a codex-default daemon's auth_ok would carry Claude's
  // mode picker text.
  const authOkRosterProvider = resolveRosterProvider(authOkProvider, billingCanary?.defaultProvider)
  const authOkDelivered = send(ws, {
    type: 'auth_ok',
    clientId: client.id,
    serverMode,
    serverVersion,
    latestVersion,
    // #8268: id of the dashboard bundle the daemon serves now; a page that loaded a
    // different one is stale. Omitted (not null) when no dist is built.
    ...(dashboardBuildId ? { dashboardBuildId } : {}),
    serverCommit: gitInfo.commit,
    // A principal is told nothing about any session or peer at the source (#9116).
    cwd: isPrincipalClient(client) ? null : sessionInfo.cwd,
    // A session-scoped connection is told about its own session only: not the
    // host's default working directory, and only the peers sharing its session.
    defaultCwd: isBoundClient(client) ? null : (sessionManager?.defaultCwd || null),
    connectedClients: isPrincipalClient(client) ? [] : getConnectedClientList(client),
    encryption: requireEncryption ? 'required' : 'disabled',
    protocolVersion,
    minProtocolVersion,
    maxProtocolVersion: protocolVersion,
    webFeatures: webTaskManager.getFeatureStatus(),
    features,
    capabilities: { ...capabilities, ...(extra.sessionToken ? { pairedCredentialConfirmation: true } : {}) },
    // #5555 — fold the static permission-mode enum into auth_ok so a new
    // client never has to wait for (or react to) the discrete
    // `available_permission_modes` burst frame. The discrete frame is still
    // sent below for older clients that read the enum only from it.
    availablePermissionModes: permissionModesForProvider(authOkRosterProvider),
    // #8224 — the roster is a fact about a provider; name it so the client files
    // it under that provider instead of in a slot the next session inherits.
    availablePermissionModesProvider: authOkRosterProvider,
    resultTimeoutMs: effectiveResultTimeoutMs,
    hardTimeoutMs: effectiveHardTimeoutMs,
    streamStallTimeoutMs: effectiveStreamStallTimeoutMs,
    // #5356: exposure snapshot for the dashboard warning banner. Optional on
    // the wire — older servers omit it and clients treat that as "unknown".
    ...(exposure ? { exposure } : {}),
    // #5821: current billing-canary snapshot, so a freshly-connected client
    // renders the billing banner immediately. Optional — omitted when no
    // provider is wired (older servers / tests); live changes arrive via the
    // `billing_canary` broadcast.
    ...(billingCanary ? { billingCanary } : {}),
    // #5555: when the eager handshake succeeded, carry the server's public key
    // so the client derives the shared key immediately. Absent otherwise (no
    // eager fields / encryption disabled / derivation failed) → client falls
    // back to the discrete key_exchange.
    ...(eagerServerPublicKey ? { serverPublicKey: eagerServerPublicKey } : {}),
    // #5536: identity signature over the eager exchange key, so a pinned client
    // can verify it before keying off serverPublicKey. Absent when pinning is
    // unavailable; old clients ignore it.
    ...(eagerServerKeySig ? { serverKeySig: eagerServerKeySig } : {}),
    // #5616/#5976 — identity-rotation continuity cert. Present only alongside a
    // live exchange signature (the consume side needs BOTH the cert AND the new
    // identity's live serverKeySig to chain forward), and only when the daemon
    // was rotated (cert loaded at startup). Absent for un-rotated daemons / old
    // clients ignore it; a pin-mismatched client with no cert still refuses.
    ...(eagerServerKeySig && serverIdentity?.rotationCert
      ? { newIdentityKey: serverIdentity.publicKey, rotationCert: serverIdentity.rotationCert }
      : {}),
    ...extra,
    ...(extra.sessionToken && client.clientCapabilities?.has('paired_credential_confirmation_v1')
      ? { sessionToken: undefined } : {}),
  })

  // #5555: now that the plaintext auth_ok (carrying serverPublicKey) has been
  // flushed, activate encryption for this client so every subsequent frame in
  // the post-auth burst is encrypted. The client derives the same shared key
  // from auth_ok.serverPublicKey + its own secret, so both sides start at
  // nonce 0 in lockstep. This is the un-gated eager path — no postAuthQueue.
  if (eagerEncryptionState) {
    // #5721: gate the crypto activation on the auth_ok ACTUALLY reaching the
    // wire. `send` (_clientSend) swallows a send throw internally, so without
    // this check a failed/half-open auth_ok would still flip encryptionState —
    // the server would then encrypt the whole post-auth burst with a key the
    // client never received (it never got serverPublicKey), wedging the session
    // until the 15–30s heartbeat sweep reaps it. Mirror the discrete-path
    // rollback (#5702 8b / ws-auth.js key_exchange_ok): on non-delivery, do NOT
    // mark E2E established, and close so the client reconnects and retries.
    if (!authOkDelivered) {
      log.error(`Failed to deliver eager auth_ok to ${client.id} — aborting handshake (client never received serverPublicKey)`)
      client.encryptionState = null
      try { ws.close(1011, 'Handshake failed') } catch { /* socket already gone */ }
      return
    }
    client.encryptionState = eagerEncryptionState
    log.info(`E2E encryption established eagerly with ${client.id}`)
  }

  // #5555: the eager handshake already established the shared key above, so
  // the post-auth queue must NOT gate — it's un-gated immediately and the
  // burst frames flow encrypted right after auth_ok. Only fall into the
  // discrete-handshake gating below when encryption is required AND the eager
  // path did not run (old client, or derivation failed).
  // If encryption required, queue all subsequent messages until key exchange completes
  if (requireEncryption && !eagerServerPublicKey) {
    client.encryptionPending = true
    client.postAuthQueue = []
    client._keyExchangeTimeout = setTimeout(() => {
      if (client.encryptionPending) {
        log.error(`Key exchange timeout for ${client.id} — disconnecting (encryption required)`)
        client.encryptionPending = false
        client.postAuthQueue = null
        try {
          sendRawTransport(ws, client, { type: 'server_error', message: 'Encryption required but key exchange timed out. Please reconnect.', recoverable: false })
        } catch (_) {}
        // Guard close() too: if the socket is already CLOSING/CLOSED when this
        // timer fires (a race with a concurrent client disconnect), a bare
        // ws.close() can throw — and the uncaught error would escape this setTimeout
        // callback. Mirrors the guarded close() at the other timeout/error sites.
        try {
          ws.close(1008, 'Key exchange timeout')
        } catch (_) {}
      }
    }, keyExchangeTimeoutMs)
  }

  // #9116: an agent principal's bootstrap ENDS at auth_ok (plus the key exchange it
  // gates). It is sent no session list, no replay and none of the host-wide burst below:
  // its reads are the `principal_*` family, and what it may see is decided per frame at
  // the outgoing choke point. Stopping here also keeps the sentinel binding out of every
  // bound-session lookup that follows.
  if (isPrincipalClient(client)) return

  // Confirm the credential through the completed transport independently of catalogs.
  if (extra.sessionToken && client.clientCapabilities?.has('paired_credential_confirmation_v1')) {
    send(ws, { type: 'auth_bootstrap', credentialConfirmation: true, sessionToken: extra.sessionToken })
  }

  send(ws, { type: 'server_mode', mode: serverMode })
  send(ws, { type: 'status', connected: true })

  // #8331: the "update ready" banner's data. The SAME bar as the
  // `daemon_update_action` it exists to drive: strict primary token AND unbound.
  // A paired phone (an unbound pairing token) must not be told which commits are
  // queued for the owner's machine, and a bound client sees nothing host-level.
  if (daemonUpdate && client?.isPrimaryToken === true && !isBoundClient(client)) {
    try {
      send(ws, { type: 'daemon_update_status', ...daemonUpdate.getStatus() })
    } catch (err) {
      log.warn(`daemon_update_status failed for ${client.id}: ${err?.message || err}`)
    }
  }

  // Multi-session mode
  if (sessionManager) {
    let sessions = sessionManager.listSessions()
    if (isBoundClient(client)) {
      sessions = sessions.filter(s => s.sessionId === client.boundSessionId)
    }
    const startupRestoreReport = canReceiveStartupRestoreReport(client)
      ? sessionManager.getStartupRestoreReport?.()
      : undefined
    send(ws, { type: 'session_list', sessions, ...(startupRestoreReport ? { startupRestoreReport } : {}) })

    // #5665: send the current monthly programmatic-credit meter snapshot so a
    // freshly-connected dashboard shows it immediately, not only after the next
    // billed turn. Machine-wide, so it's sent regardless of boundSessionId.
    // Not sent to a session-scoped connection: it is the host's spend, not the session's.
    if (typeof sessionManager.getMonthlyBudgetStatus === 'function' && !isBoundClient(client)) {
      send(ws, { type: 'monthly_budget', ...sessionManager.getMonthlyBudgetStatus() })
    }

    // Surface any sessions that failed to restore at startup (#2954) so newly
    // connecting clients see the "needs attention" state without having to
    // reconnect after the event fired.
    // #9927: at most ONE frame per connect (the failure, or one summary of
    // several; restore-failure-notices.js), and none for a failure that was
    // acknowledged. A bound client only ever sees its own session's failure, so it
    // is never sent a summary that counts sessions it may not see.
    const listRestores = sessionManager.getUnacknowledgedFailedRestores ?? sessionManager.getFailedRestores
    if (typeof listRestores === 'function') {
      const visible = listRestores.call(sessionManager).filter((failed) =>
        !(isBoundClient(client) && failed.sessionId !== client.boundSessionId) &&
        !(startupRestoreReport && sessionManager.isStartupRestoreFailure?.(failed.sessionId)))
      // The literal `type` keeps this send resolvable by the outgoing-roster scan.
      for (const frame of restoreFailureNoticeFrames(visible)) send(ws, { type: 'session_restore_failed', ...frame })
    }

    // #4835: prefer the per-device persisted active session over the server
    // default. We only consult this for non-bound clients (boundSessionId
    // remains the security override below). The original snap-to-default
    // behavior was an infinite trap when combined with #4833's
    // backpressure eviction: every retry of the user's actually-active
    // session got bounced back to defaultSessionId.
    //
    // Restore order:
    //   1. devicePreferences[client.deviceInfo.deviceId] — if it still exists
    //   2. defaultSessionId — config-driven server default
    //   3. firstSessionId  — last-resort "any session beats no session"
    //
    // A stale persisted id (session destroyed between connects) falls
    // through to step 2 without throwing — see #4835 acceptance criteria.
    let activeId = null
    let entry = null
    const persistedDeviceId = client.deviceInfo?.deviceId
    if (devicePreferences && persistedDeviceId) {
      const persistedId = devicePreferences.getActiveSessionId(persistedDeviceId)
      if (persistedId) {
        const persistedEntry = sessionManager.getSession(persistedId)
        if (persistedEntry) {
          activeId = persistedId
          entry = persistedEntry
        }
      }
    }
    if (!entry) {
      activeId = defaultSessionId
      entry = activeId ? sessionManager.getSession(activeId) : null
    }
    if (!entry) {
      activeId = sessionManager.firstSessionId
      entry = activeId ? sessionManager.getSession(activeId) : null
    }

    // If the client is bound to a specific session (via session token), enforce
    // that they can only view that session regardless of the server default or
    // any persisted per-device preference. Fail closed: if the bound session
    // no longer exists, clear the active session rather than silently falling
    // back to a different session (or inheriting an unrelated persisted pref).
    if (isBoundClient(client)) {
      const boundEntry = sessionManager.getSession(client.boundSessionId)
      if (boundEntry) {
        activeId = client.boundSessionId
        entry = boundEntry
      } else {
        log.warn(`Bound session ${client.boundSessionId} not found for client ${client.id} — clearing active session`)
        activeId = null
        entry = null
      }
    }

    // #5563: route through the index-maintaining helper so the post-auth
    // restore keeps the sessionId→clients reverse index in sync. Falls back to
    // a bare assignment for test fixtures whose ctx predates the helper.
    if (typeof ctx.setActiveSession === 'function') {
      ctx.setActiveSession(client, activeId)
    } else {
      // lint-ignore-ws-index-mutation: guarded fixture fallback. This else-branch
      // only runs for legacy test fixtures whose ctx predates the #5563
      // index-maintaining setActiveSession helper; production always takes the
      // helper path above, so this bare write can't drift the reverse index.
      client.activeSessionId = activeId
    }

    // #9924: a device whose recent connections were closed for backpressure gets a
    // reduced bootstrap (smaller background tails; the active session is still
    // replayed in full) instead of the same burst that evicted it. Keyed by the
    // credential plus the device id the client reported at auth
    // (evictionBackoffKey); a client that reported none is never reduced.
    const evictionStrikes = ctx.evictionBackoff?.strikes(evictionBackoffKey(client)) ?? 0
    if (evictionStrikes > 0) {
      client._reducedBootstrap = true
      log.info(`Client ${client.id}: reduced connect bootstrap after ${evictionStrikes} recent backpressure eviction(s) of this device`)
    }

    if (entry) {
      send(ws, { type: 'session_switched', sessionId: activeId, name: entry.name, cwd: entry.cwd, conversationId: entry.session.resumeSessionId || null })
      // #5555: `sendSessionInfo` normally pushes `available_models` (the
      // tab-switch path, #4302). On the connect handshake the post-auth block
      // below already pushes one provider-scoped `available_models` snapshot
      // (and, for the no-active-session case, the ONLY snapshot), so skip the
      // duplicate here to avoid sending `available_models` twice per connect.
      // The post-auth block owns the refresh schedule in this path (below).
      sendSessionInfo(ctx, ws, activeId, { skipModels: true })
      replayHistory(ctx, ws, activeId, { connect: true })
    }

    if (activeId) {
      broadcast(
        { type: 'client_focus_changed', clientId: client.id, sessionId: activeId, timestamp: Date.now() },
        (c) => c.id !== client.id
      )
    }

    // Use the active session's provider to source available models so
    // Codex/Gemini sessions never see Claude-only entries (#2956). Non-
    // Claude providers expose static `getFallbackModels()` via their
    // class — getRegistryForProvider returns a provider-scoped registry
    // seeded from that list. Claude providers share the default registry
    // that is fed by `supportedModels()` on each SDK init.
    // #7728/#7759 — `activeProvider` is null on any post-auth connect with no
    // active session, and a null TAG is filed in the client's UNTAGGED bucket,
    // which it serves to a session of any provider while it is the only roster
    // it knows — a Claude roster labelled "could be anyone's". So the roster is
    // tagged with the daemon's resolved default instead, and its registry is
    // resolved from that SAME name (`resolveRosterProvider`) so the tag names
    // the registry that actually produced the rows.
    //
    // `activeProvider` itself is deliberately left as-is for the discovery
    // refresh below: that must keep no-opping for a client that has no
    // session. The permission-mode copy is a DIFFERENT statement — #7811: it
    // used to also read `activeProvider` (null with no session), so a
    // codex-default daemon paired the correctly-tagged `rosterProvider` roster
    // above with the CLAUDE mode-picker copy. It now reads `rosterProvider`
    // too, same as the roster it describes.
    const activeProvider = entry?.provider || null
    const rosterProvider = resolveRosterProvider(activeProvider, billingCanary?.defaultProvider)
    const activeRegistry = getRegistryForProvider(rosterProvider)
    send(ws, { type: 'available_models', models: activeRegistry.getModels(), defaultModel: activeRegistry.getDefaultModelId(), provider: rosterProvider })
    // #5421/#5555: dynamic-discovery refresh (ollama /api/tags). `sendSessionInfo`
    // above was told to skip its own `available_models` push (de-dupe on connect),
    // so it also skipped scheduling the refresh — this path now owns the single
    // schedule. With no active session activeProvider is null and there is nothing
    // to refresh (scheduleProviderModelsRefresh no-ops on a null provider).
    scheduleProviderModelsRefresh(ctx, ws, activeProvider)
    send(ws, { type: 'available_permission_modes', modes: permissionModesForProvider(rosterProvider), provider: rosterProvider })
    // #9015: the active session's prompts are NOT sent here. `replayHistory`
    // above always ends in `resendPendingPermissionsForSession` (its empty-history
    // early return and its `finishReplay` both call it), which delivers them
    // after `history_replay_end`; sending them here too put two copies on the
    // wire ~1 ms apart. Every other session, and ownerless hook-held prompts,
    // still go out through this unfiltered call.
    permissions.resendPendingPermissions(ws, client, entry ? { excludeSessionId: activeId } : undefined)
    // #5555: fire the connect-time bootstrap burst (providers + slash commands
    // + agents) so a new client never sends its 3-request list_* round trip.
    // Fire-and-forget — the slash/agent compute is async (disk scans) and the
    // synchronous post-auth burst above must not block on it.
    // #6823: include the active BYOK session's MCP prompts so the connect-time
    // burst's slash_commands match the on-demand list_slash_commands response.
    const bootMcpPrompts = typeof entry?.session?.getMcpPromptCommands === 'function'
      ? entry.session.getMcpPromptCommands()
      : []
    sendAuthBootstrap(ctx, ws, { scoped: isBoundClient(client), cwd: entry?.cwd || null, provider: activeProvider, sessionId: activeId, mcpPrompts: bootMcpPrompts, sessionToken: client.clientCapabilities?.has('paired_credential_confirmation_v1') ? undefined : extra.sessionToken })
    return
  }

  // Legacy single-session mode
  if (cliSession) {
    if (cliSession.isReady) {
      send(ws, { type: 'claude_ready' })
    }
    send(ws, {
      type: 'model_changed',
      // #3687: prefer the user's explicit override (`model`) so a later
      // `setModel()` isn't masked by a stale `bootedModel` (SdkSession's
      // setModel doesn't restart, so bootedModel only refreshes on the
      // next init). Fall back to bootedModel when no override was set so
      // the dashboard sees the real running model, not `null`.
      model: (cliSession.model || cliSession.bootedModel)
        ? toShortModelId(cliSession.model || cliSession.bootedModel)
        : null,
    })
    // #6368: scope the legacy single-session model list to the ACTIVE provider's
    // registry (the cliSession is the default-provider session) instead of the
    // Claude-only module-level getModels(). billingCanary.defaultProvider is the
    // resolved `config.provider || DEFAULT_PROVIDER`.
    //
    // #7759 — an absent canary (old ctx / test fixture) used to leave this
    // `null`, which resolves to the default Claude registry and then tags the
    // roster it produced as UNTAGGED at the client. The registry is the same
    // one either way — DEFAULT_PROVIDER is Claude-family — so what changes is
    // only that the send now NAMES it.
    const legacyProvider = resolveRosterProvider(null, billingCanary?.defaultProvider)
    const legacyRegistry = getRegistryForProvider(legacyProvider)
    send(ws, { type: 'available_models', models: legacyRegistry.getModels(), defaultModel: legacyRegistry.getDefaultModelId(), provider: legacyProvider })
    send(ws, {
      type: 'permission_mode_changed',
      mode: cliSession.permissionMode || 'approve',
    })
    send(ws, { type: 'available_permission_modes', modes: permissionModesForProvider(legacyProvider), provider: legacyProvider })
  }

  permissions.resendPendingPermissions(ws, client)
  // #5555: legacy single-session bootstrap burst — providers + slash commands
  // + agents for the cliSession's cwd (no provider scoping in legacy mode).
  sendAuthBootstrap(ctx, ws, { scoped: isBoundClient(client), cwd: cliSession?.cwd || null, provider: null, sessionId: null, sessionToken: client.clientCapabilities?.has('paired_credential_confirmation_v1') ? undefined : extra.sessionToken })
}

/**
 * #5555 (auth_bootstrap) — compute the provider / slash-command / agent lists
 * and push them in a single `auth_bootstrap` burst frame right after the
 * post-auth sync block. This is the server half of the round-trip collapse:
 * a new client (one that saw `capabilities.authBootstrap` in auth_ok) consumes
 * these payloads and SKIPS its connect-time `list_providers` /
 * `list_slash_commands` / `list_agents` requests.
 *
 * Fire-and-forget by design: the slash-command and agent computes scan disk
 * (project + user `.claude/{commands,agents}`), so awaiting them inline would
 * stall the synchronous post-auth burst. We compute in the background and emit
 * the frame when ready; if the socket has since closed, the send is a no-op.
 *
 * The payloads are byte-identical to the `provider_list` / `slash_commands` /
 * `agent_list` request responses (same `listProviders()` and the shared
 * `computeSlashCommands` / `computeAgents` used by the request handlers), so
 * the client reuses its existing per-message handlers to consume them.
 *
 * Resilient: each list is computed independently; a failure in one (e.g. an
 * unreadable agents dir) still ships the others. A total failure ships an
 * empty bootstrap so the client doesn't sit waiting for data that never comes
 * — it can always refresh later via the (still-live) list_* request paths.
 *
 * @param {object} ctx
 * @param {WebSocket} ws
 * @param {{ cwd: string|null, provider: string|null, sessionId: string|null }} info
 */
function sendAuthBootstrap(ctx, ws, info = {}) {
  const { send, services, agentConnections } = ctx
  const fileOps = ctx.fileOps || services?.fileOps || null
  // #8151 round-2 review (Critical 1) — the real WsServer's `_historyCtx`
  // carries `config` FLAT (matching `fileOps`/`tunnelUrl` above), never
  // nested under `services` (that nesting is `_handlerCtx`'s shape, used by
  // settings-handlers.js's list_providers). Reading ONLY `services?.config`
  // here silently resolved to `undefined` on every real connection — never
  // caught because the round-2 test built its ctx by hand, with exactly
  // the `services.config` shape the (buggy) code expected. Same
  // either-shape fallback as `fileOps`, so a differently-shaped test ctx
  // (or a future caller) still works.
  const config = ctx.config || services?.config || null
  const cwd = info.cwd || null
  const provider = info.provider || null
  // #6823: MCP prompts to fold into the bootstrap slash-command list (empty for
  // non-BYOK / legacy sessions).
  const mcpPrompts = Array.isArray(info.mcpPrompts) ? info.mcpPrompts : []

  // providers is a cheap synchronous read off the registry — same source as
  // the list_providers handler.
  // A session-scoped connection gets neither: the provider list carries the
  // host's credential readiness and configured connections, and the slash-command
  // and agent catalogs fall back to the user-level directories when no session
  // directory resolves. Both still arrive per request for what the connection is
  // allowed to ask (its own session's catalogs).
  const scoped = info.scoped === true
  let providers = []
  try {
    providers = scoped ? [] : listProviders({ agentConnections })
  } catch (err) {
    log.warn(`auth_bootstrap: listProviders failed: ${err.message}`)
    providers = []
  }

  // slash commands + agents are async disk scans; compute in parallel and
  // tolerate either failing on its own.
  const catalogsAllowed = !scoped || cwd !== null
  const slashP = catalogsAllowed && fileOps && typeof fileOps.computeSlashCommands === 'function'
    ? fileOps.computeSlashCommands(cwd, provider, mcpPrompts, { projectOnly: scoped }).catch(err => {
        log.warn(`auth_bootstrap: computeSlashCommands failed: ${err.message}`)
        return []
      })
    : Promise.resolve([])
  const userAgentsDirs = ctx.userAgentsDirs
  const agentsOpts = {
    ...(Array.isArray(userAgentsDirs) && userAgentsDirs.length > 0 ? { userAgentsDirs } : {}),
    // A session-scoped connection is bootstrapped with the project's agents only.
    projectOnly: scoped,
  }
  const agentsP = catalogsAllowed && fileOps && typeof fileOps.computeAgents === 'function'
    ? fileOps.computeAgents(cwd, agentsOpts).catch(err => {
        log.warn(`auth_bootstrap: computeAgents failed: ${err.message}`)
        return []
      })
    : Promise.resolve([])

  Promise.all([slashP, agentsP]).then(([slashCommands, agents]) => {
    // Socket may have closed while the disk scans were in flight — bail out
    // rather than sending to a dead peer.
    if (ws.readyState !== 1) return
    send(ws, {
      type: 'auth_bootstrap',
      ...(info.sessionToken ? { sessionToken: info.sessionToken } : {}),
      providers,
      // #8151 (C3) — same field/derivation as list_providers' response; see
      // handleListProviders (settings-handlers.js).
      defaultProvider: resolveDaemonDefaultProvider(config),
      slashCommands,
      agents,
      ...(info.sessionId ? { sessionId: info.sessionId } : {}),
      // #5555 (sub-item 7): the live public tunnel URL, so a reconnecting
      // client re-learns it on every connect — durable recovery for the case
      // where a quick-tunnel rotation happened while the client was offline
      // and it could not receive the live `tunnel_url_changed` push. Omitted
      // for LAN / no-tunnel deployments (tunnelUrl is null).
      ...(ctx.tunnelUrl ? { tunnelUrl: ctx.tunnelUrl } : {}),
    })
  }).catch(err => {
    // Defensive: Promise.all here can only reject if one of the .catch handlers
    // above itself threw, which they don't — but never let a bootstrap failure
    // surface as an unhandled rejection.
    log.warn(`auth_bootstrap: burst failed for ${ctx.clients?.get(ws)?.id || 'client'}: ${err.message}`)
  })
}

/**
 * #5421: fire-and-forget dynamic model discovery for providers that opt in
 * via a static `refreshModels()` (currently ollama, which probes GET
 * /api/tags for the locally installed tag list). Called right after an
 * `available_models` snapshot goes out: when the refresh resolves with a
 * CHANGED list (non-null), the registry has already been updated, so we
 * re-push `available_models` to the same client. A null resolution means
 * the snapshot already sent is still accurate (probe failed / no change /
 * TTL-cached) and nothing further is emitted — Ollama being down costs one
 * debug log line, never an error or a retry storm (the provider caches
 * failures for its TTL window).
 *
 * Advisory only — this path feeds the picker; model VALIDATION for ollama
 * stays unrestricted via getAllowedModels() returning null (a user can
 * `ollama pull` mid-session or use an alias the tag list doesn't spell out).
 *
 * #8036 — this is also the ONLY production call site that reaches
 * `CodexSession.refreshModels()` with no live client: `probeCodexCatalog`
 * (codex-model-catalog.js) then spawns a short-lived `codex app-server` from
 * `ProviderClass.resolvedBinary` — a fresh, UNVERIFIED resolve — to answer
 * `model/list` on every post-auth `available_models` push. A `bin` thunk built
 * from `SessionManager.verifyOneShotExecutable(ProviderClass)` (#8030's
 * verified one-shot gate, generalized to take a provider class) is threaded
 * into `refreshModels(deps)` so that spawn is refused exactly like a fresh
 * codex chat session would be in `binaryProvenance.mode: 'block'`. Harmless
 * for every OTHER `refreshModels` implementation (ollama's HTTP `/api/tags`
 * probe, the anthropic-compatible catalog probe) — neither reads a `bin` key
 * from `deps`, so the extra property is simply ignored.
 *
 * Fails CLOSED when `ctx.sessionManager` is unavailable or too old to expose
 * `verifyOneShotExecutable` (a stubbed/minimal ctx in a test, or a future
 * refactor): the `bin` thunk still refuses rather than silently falling back
 * to `ProviderClass`'s own unverified default — same convention
 * `summarize-handlers.js` uses for the #8030 summarizer gate.
 */
export function scheduleProviderModelsRefresh(ctx, ws, providerName) {
  if (!providerName) return
  let ProviderClass = null
  try {
    ProviderClass = getProvider(providerName)
  } catch {
    return // unknown provider — nothing to refresh
  }
  if (typeof ProviderClass?.refreshModels !== 'function') return
  const sessionManager = ctx?.sessionManager
  const verifyBin = typeof sessionManager?.verifyOneShotExecutable === 'function'
    ? () => sessionManager.verifyOneShotExecutable(ProviderClass)
    : () => {
      const err = new Error(`model refresh for provider ${providerName}: sessionManager.verifyOneShotExecutable is unavailable — refusing an unverified spawn (#8036)`)
      err.code = 'PROVIDER_BINARY_UNVERIFIED'
      throw err
    }
  Promise.resolve()
    .then(() => ProviderClass.refreshModels({ bin: verifyBin }))
    .then((models) => {
      if (!Array.isArray(models) || models.length === 0) return
      if (ws.readyState !== undefined && ws.readyState !== 1) return // client gone
      const registry = getRegistryForProvider(providerName)
      ctx.send(ws, {
        type: 'available_models',
        models: registry.getModels(),
        defaultModel: registry.getDefaultModelId(),
        provider: providerName,
      })
    })
    .catch((err) => {
      // refreshModels contracts never to throw, but a provider bug must not
      // become an unhandled rejection in the post-auth path.
      log.debug(`model refresh for provider ${providerName} failed: ${err?.message || err}`)
    })
}

/**
 * Send session-specific info (model, permission, ready status) to a client.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.skipModels] - #5555: skip the `available_models` push
 *   (and its paired refresh schedule). Set by `sendPostAuthInfo` on connect,
 *   where the post-auth block sends a single `available_models` snapshot itself
 *   — without this the same client would receive `available_models` twice per
 *   connect. The tab-switch path (#4302) leaves it false so a switch still
 *   re-tags the dashboard's provider.
 */
export function sendSessionInfo(ctx, ws, sessionId, opts = {}) {
  const { sessionManager, send, billingCanary, clients } = ctx
  const entry = sessionManager?.getSession(sessionId)
  if (!entry) return
  const session = entry.session

  if (entry.declaredStatus) send(ws, { type: 'session_status', sessionId, declaredStatus: { ...entry.declaredStatus } })

  send(ws, {
    type: 'provider_runtime_info',
    sessionId,
    ...getProviderRuntimeInfo(entry.provider, session),
  })

  if (session.isReady) {
    send(ws, { type: 'claude_ready', sessionId })
  }
  // #4302: push the new session's provider-scoped model list on every
  // switch. Without this a client never learns the roster of a provider it
  // did not see at auth time (`sendPostAuthInfo`) — pre-#7728 that showed up
  // as the dashboard's single `availableModelsProvider` tag staying pinned to
  // the provider seen last, suppressing the picker for every other session;
  // since #7728 each roster is keyed by provider, so what a missing push
  // leaves behind is an EMPTY roster for that provider — no picker, and no
  // ids belonging to a provider that TAGGED its broadcast.
  //
  // #7759 — and no UNTAGGED roster either, on any send path: an entry that
  // reports no provider (and `sendPostAuthInfo`'s no-active-session case) used
  // to tag `null`, which the client files in the bucket that means "a
  // pre-provider daemon" and then serves to a session of any provider. The tag
  // is the daemon's resolved default in that case, and the registry is
  // resolved from that same name.
  if (!opts.skipModels) {
    const rosterProvider = resolveRosterProvider(entry.provider, billingCanary?.defaultProvider)
    const activeRegistry = getRegistryForProvider(rosterProvider)
    send(ws, {
      type: 'available_models',
      models: activeRegistry.getModels(),
      defaultModel: activeRegistry.getDefaultModelId(),
      provider: rosterProvider,
    })
    // #8224 — and the permission-mode roster for that same provider. Plan,
    // Auto and the mode copy differ per provider (claude-tui cannot plan,
    // claude-sdk can), and this is the one call every path that makes a session
    // the client's ACTIVE one already makes — create, switch, destroy re-home,
    // conversation resume, checkpoint rewind of another client — where
    // `switch_session` used to be the only one that sent it, so a
    // create-and-auto-switch left the PREVIOUS session's roster in place
    // ("Plan (unavailable)" on a fresh claude-sdk session beside an active
    // claude-tui one). Tagged with the provider, so a client keys it by provider.
    //
    // Sent ONLY for the client's active session. `handleSubscribeSessions` calls
    // this for every background session on every `session_list`; a client older
    // than #8224 keeps one flat roster slot and would end each connect on a
    // BACKGROUND session's roster. Clients that key by provider lose nothing: the
    // connect burst, create and switch each cover the active session. (The
    // connect burst passes `skipModels` and sends its own tagged roster.)
    if (clients?.get(ws)?.activeSessionId === sessionId) {
      send(ws, {
        type: 'available_permission_modes',
        modes: getPermissionModes(rosterProvider, session.constructor),
        provider: rosterProvider,
      })
    }
    // #5421: background dynamic-discovery refresh (ollama /api/tags); a
    // changed list is re-pushed to this client when the probe lands. Keyed on
    // the session's OWN provider, not the roster tag — a session that reports
    // none has nothing to probe.
    scheduleProviderModelsRefresh(ctx, ws, entry.provider || null)
  }
  send(ws, {
    type: 'model_changed',
    // #3687: prefer the user's explicit override (`model`) so a later
    // `setModel()` isn't masked by a stale `bootedModel` (SdkSession's
    // setModel doesn't restart, so bootedModel only refreshes on the
    // next init). Fall back to bootedModel when no override was set so
    // tab switches / reconnects see the real running model, not `null`.
    model: (session.model || session.bootedModel)
      ? toShortModelId(session.model || session.bootedModel)
      : null,
    sessionId,
  })
  send(ws, {
    type: 'permission_mode_changed',
    mode: session.permissionMode || 'approve',
    sessionId,
  })
  // Always sync thinking level on reconnect so stale dashboard state is overwritten
  const thinkingLevelMsg = buildThinkingLevelChanged(session)
  if (thinkingLevelMsg) {
    send(ws, { ...thinkingLevelMsg, sessionId })
  }
  // Replay permission rules so reconnecting clients have current whitelist.
  // #6771 — also replay durable per-project rules (persistentRules) so the
  // rules surfaces show standing "always allow" grants on session load, not
  // only after a fresh allowAlways in the current session.
  if (typeof session.getPermissionRules === 'function') {
    const rules = session.getPermissionRules()
    const persistentRules = typeof session.getPersistentPermissionRules === 'function'
      ? session.getPersistentPermissionRules()
      : []
    if (rules.length > 0 || persistentRules.length > 0) {
      send(ws, { type: 'permission_rules_updated', rules, persistentRules, sessionId })
    }
  }

  // #6832: replay the last-known `mcp_servers` list so a client subscribing
  // to an already-warmed session (dashboard reconnect, second client joining
  // a shared session) sees the current server list without waiting on the
  // next emission. `mcp_servers` is a transient event (not recorded in
  // history) — sdk/cli sessions emit it once at the stream-json `system/init`
  // and claude-tui re-derives it on warmup/respawn (#6820/#6831), so a late
  // joiner previously saw "No MCP servers" until the next respawn. The
  // session caches the last payload (BaseSession `getMcpServersSnapshot()`,
  // set via a self-listener on `mcp_servers`); null means this session has
  // never emitted one, so there is nothing to replay.
  if (typeof session.getMcpServersSnapshot === 'function') {
    const mcpSnapshot = session.getMcpServersSnapshot()
    if (mcpSnapshot) {
      send(ws, { ...mcpSnapshot, sessionId })
    }
  }

  // Whether the session folder's project settings are loaded, so the banner
  // shows on a switch or a fresh subscribe and not only after the next turn.
  // The scan runs on a worker thread, so it neither delays nor reorders any frame
  // above or below; the frame itself is sent strictly after them.
  buildFolderTrustStateMessageForDisplay(sessionId, entry)
    .then((trustMsg) => {
      if (!trustMsg) return
      noteFolderTrustFrame(ctx.sessionManager, trustMsg)
      send(ws, trustMsg)
    })
    .catch((err) => { log.debug?.(`folder trust state failed: ${err?.message}`) })

  // #5731 T5 / #5623 / #5613: re-sync the session's primary owner so the
  // presence badge ("Observing" / "Take over" / driver name) doesn't go
  // stale across a reconnect or tab switch. `session_role` is otherwise only
  // broadcast on an actual primary change (_announcePrimary), so a client
  // that dropped while a role was assigned would never re-learn it — mirroring
  // the model / permission-mode / thinking-level re-sync above. When the ctx
  // exposes getPrimary (always true for production wiring; a legacy/direct
  // caller without it simply skips this), send unconditionally — including the
  // unclaimed case as `primaryClientId: null`, a valid payload the client uses
  // to CLEAR a stale role. Both clients' `session_role` handlers are pure
  // state-setters (no toast), so re-emitting on every reconnect is idempotent.
  if (typeof ctx.getPrimary === 'function') {
    send(ws, {
      type: 'session_role',
      sessionId,
      primaryClientId: ctx.getPrimary(sessionId) ?? null,
    })
  }

  // #5160: snapshot-on-subscribe for the Control Room activity tree. A fresh
  // subscriber (new client, tab switch, reconnect) gets the full current tree
  // in one `activity_snapshot` so it reaches canonical state without replaying
  // the `activity_delta` stream — mirroring the `background_work_changed`
  // full-snapshot philosophy. Always sent (empty `entries` is the valid "no
  // in-flight activity" state) so a client can clear any stale tree from a
  // previous session on switch. We stamp the canonical `sessionId` here
  // (matching the live-broadcast path's normalizer injection) rather than
  // trusting whatever internal id the session held.
  if (typeof session.getActivitySnapshot === 'function') {
    const snapshot = session.getActivitySnapshot()
    send(ws, { ...snapshot, sessionId })
  }
}

/**
 * #5555.3 — resolve a client's history cursor for a session into a replay plan.
 *
 * Given the client's `lastSeq` for this session (the highest `historySeq` it
 * has already applied), decide:
 *   - `fullHistory`: true  → replay the WHOLE retained ring buffer; the client
 *                            must REBUILD (swap) its message set. This is the
 *                            backward-compatible default and the fallback for
 *                            every case we can't honour a cursor.
 *   - `fullHistory`: false → CURSOR replay; replay only entries with
 *                            `_seq > lastSeq`. Naturally append-only on the
 *                            client; near-zero on a quick reconnect.
 *   - `startOffset`: index into `history` of the first entry to send.
 *
 * Fallback to full replay (fullHistory: true, startOffset 0) when:
 *   - no cursor supplied (old client, or first connect),
 *   - cursor <= 0 (client has nothing yet),
 *   - cursor > latestSeq — the client's cursor is numerically AHEAD of the
 *     newest retained entry. This is the server-restart reassignment trap:
 *     `_seq` is server-internal and reassigned 1..N on state restore, so a
 *     client reconnecting after a restart can hold a cursor (e.g. 500) far
 *     above the freshly-reassigned latest (e.g. 300). The trim-gap check below
 *     does NOT catch this (oldest is 1, not `> 501`), and a delta replay would
 *     hand the client an EMPTY slice while it keeps stale messages and never
 *     rebuilds — and the cursor (500) would never recover past latest (300).
 *     Force a full rebuild so the client re-syncs to the authoritative set.
 *   - the oldest RETAINED entry's seq is `> lastSeq + 1` — i.e. the entry the
 *     cursor pointed just-after has been trimmed off the front (or the seqs
 *     reset on a server restart), so a delta replay would leave a gap. The
 *     client can't append across a gap, so it must rebuild.
 *
 * When `lastSeq === latestSeq` the client is already current: cursor replay with
 * an empty slice (startOffset === history.length). The caller still emits the
 * start/end frames so the client clears its `receivingHistoryReplay` flag and
 * resolves any stale prompts — just with nothing to append.
 *
 * @param {object} sessionManager
 * @param {Array} history - the retained ring buffer (already fetched)
 * @param {string} sessionId
 * @param {number|null|undefined} lastSeq - client cursor, if any
 * @param {number} [latestSeq] - seq of the newest retained entry (0 when empty)
 * @returns {{ fullHistory: boolean, startOffset: number }}
 */
export function resolveReplayPlan(sessionManager, history, sessionId, lastSeq, latestSeq) {
  // No cursor / nothing applied yet → full replay (backward compatible).
  if (typeof lastSeq !== 'number' || !Number.isFinite(lastSeq) || lastSeq <= 0) {
    return { fullHistory: true, startOffset: 0 }
  }
  // #9924 R5: a cursor a bounded tail left behind (TAIL_HISTORY_SEQ_BASE) says the
  // client holds only the newest entries of this session: never a delta onto it.
  if (lastSeq >= TAIL_HISTORY_SEQ_BASE) {
    return { fullHistory: true, startOffset: 0 }
  }
  // Cursor ahead of the newest retained entry (server-restart seq reassignment,
  // or any seq regression): a delta replay would yield an empty slice and leave
  // the client wedged on stale messages with a cursor that never recovers. Force
  // a full rebuild. `latestSeq` is sourced by the caller from
  // getLatestHistorySeq; fall back to a fetch here so a direct caller / test
  // that omits it still gets the guard.
  const resolvedLatest = typeof latestSeq === 'number' && Number.isFinite(latestSeq)
    ? latestSeq
    : (typeof sessionManager.getLatestHistorySeq === 'function'
        ? sessionManager.getLatestHistorySeq(sessionId)
        : 0)
  if (lastSeq > resolvedLatest) {
    return { fullHistory: true, startOffset: 0 }
  }
  const oldestSeq = typeof sessionManager.getOldestHistorySeq === 'function'
    ? sessionManager.getOldestHistorySeq(sessionId)
    : null
  // Empty history can't happen here (caller guards history.length), but be safe.
  if (oldestSeq === null) return { fullHistory: true, startOffset: 0 }
  // Trim gap (or post-restart seq reset): the entry just after the cursor is
  // gone, so a delta replay would skip entries. Rebuild instead.
  if (oldestSeq > lastSeq + 1) {
    return { fullHistory: true, startOffset: 0 }
  }
  // Cursor honoured — find the first entry strictly newer than lastSeq. The
  // ring buffer is seq-ordered, so a linear scan from the front is fine (and
  // typically lands on the tail for a quick reconnect).
  let startOffset = 0
  while (startOffset < history.length && (history[startOffset]._seq || 0) <= lastSeq) {
    startOffset++
  }
  return { fullHistory: false, startOffset }
}

/**
 * #9924 — how much of a session's history a BOUNDED replay may send.
 *
 * `background` is a session the client subscribed to but is not looking at.
 * The mobile app subscribes to every other session on each `session_list` (the
 * dashboard sends no `subscribe_sessions`), and used to receive every retained
 * entry of every one of them on each connect: several
 * MB for a dozen long sessions, which a phone on a slow tunnel could not drain
 * before the eviction limit closed it, after which the reconnect sent it all
 * again. What a client derives from a session it is not showing needs only the
 * newest entries (the tab preview); its pending prompts are re-sent after every
 * replay (`finishReplay`), and its busy state rides `session_list`. The whole
 * history is sent when the session is OPENED: `switch_session` always replays in
 * full (session-handlers.js), and the full rebuild replaces this tail.
 *
 * `reducedBackground` applies to a device whose recent connections were evicted
 * for backpressure (EvictionBackoff, ws-server.js): its background tails are
 * smaller. Its ACTIVE session is still replayed in full: a truncated replay of
 * the session the person is looking at would show them a cut-down conversation
 * with nothing saying so, and the replay lane plus the admission ceiling already
 * bound what that replay can put on the buffer.
 *
 * A session this socket has already been sent in full (or as a cursor delta on
 * top of the client's own copy) is never sent a tail afterwards on the same
 * connection: a tail is a full rebuild, so it would REPLACE that history with its
 * newest entries (`replayHistory`).
 */
// #9924 R3 — how long a string inside a reduced entry may stay, tried in turn
// until the entry fits under REPLAY_MAX_ENTRY_WIRE_BYTES.
const REDUCED_ENTRY_TEXT_LIMITS = Object.freeze([4096, 512, 64])
// Top-level fields of a stored entry that are never shortened: they identify the
// entry or select how a client handles it, and none is long.
const REDUCED_ENTRY_KEPT_FIELDS = new Set([
  'type', 'messageType', 'messageId', 'toolUseId', 'requestId', 'kind', 'subtype',
  'code', 'outcome', 'decision', 'notSentReason', 'serverName', 'tool',
])
// The stored entry types whose main free text is `content` (the ring's `message`
// and the JSONL rows Sync Full History and the transcript viewer replay).
const CONTENT_ENTRY_TYPES = new Set(['message', 'user_input', 'response', 'tool_use'])

/** A deep copy of `value` with every string longer than `limit` cut to it. */
function shortenStrings(value, limit, depth = 0) {
  if (typeof value === 'string') return value.length > limit ? `${value.slice(0, limit)}…` : value
  if (value === null || typeof value !== 'object' || depth > 32) return value
  if (Array.isArray(value)) return value.map((v) => shortenStrings(v, limit, depth + 1))
  const out = {}
  for (const [key, v] of Object.entries(value)) out[key] = shortenStrings(v, limit, depth + 1)
  return out
}

/**
 * One reduction of `entry` at `limit`: the same type, the same fields and the
 * same structure (arrays and objects are kept, with their strings shortened), so
 * the frame stays valid for its type (R3). Per type:
 *  - a message (or a JSONL row): `content` too long is replaced by `notice`; its
 *    `splits` (positions in the old text) go with it.
 *  - `tool_result`: `result` replaced by `notice`, `truncated: true` (the flag the
 *    clients already render).
 *  - `tool_start`: `input` shortened; dropped to null (rendered "no input") only
 *    by the last reduction (`last`).
 *  - everything else (`user_question`, `permission_outcome`, `result`, a type this
 *    build does not know): shortened strings only, NEVER replaced. A question's
 *    `questions` and a permission record's fields are what its client handler
 *    requires, and there is no safe stand-in for either.
 */
function reduceEntry(entry, notice, limit, last) {
  const out = {}
  for (const [key, value] of Object.entries(entry)) {
    out[key] = REDUCED_ENTRY_KEPT_FIELDS.has(key) ? value : shortenStrings(value, limit)
  }
  if (CONTENT_ENTRY_TYPES.has(entry.type) && typeof entry.content === 'string' && entry.content.length > limit) {
    out.content = notice
    delete out.splits
  } else if (entry.type === 'tool_result') {
    out.result = notice
    out.truncated = true
  } else if (entry.type === 'tool_start' && last) {
    out.input = null
  }
  return out
}

/**
 * #9924 — what a replay sends in place of an entry whose frame alone is larger
 * than REPLAY_MAX_ENTRY_WIRE_BYTES (writing it would close the client, and the
 * reconnect would replay it again). The entry REDUCED, not replaced: the same
 * type, ids, `_seq` (so the client's cursor still advances past it), timestamp
 * and structure, with long text shortened and a short notice where the client
 * shows the entry's text (see `reduceEntry`). Reductions are tried with
 * progressively shorter strings until one fits; a type that is only ever
 * shortened (a question, a permission record) and still does not fit is sent
 * as the last reduction, which the loop then writes onto a nearly drained buffer.
 * The stored entry is not touched; Sync Full History and the transcript read it.
 *
 * Returns null for a wrapped tool-input backfill frame (the loop then skips it):
 * a backfill only adds a tool card's input, and the card is complete without it.
 *
 * @param {object} entry
 * @param {number} estimatedBytes
 * @param {string} [sessionId] - for the log line only
 * @param {{ measure?: (entry: object) => object }} [opts]
 */
export function oversizedReplayPlaceholder(entry, estimatedBytes, sessionId = null, { measure } = {}) {
  const where = `replay${sessionId ? ` of session ${sessionId}` : ''}`
  if (entry && typeof entry === 'object' && entry[TOOL_INPUT_BACKFILL_FRAME]) {
    log.warn(`${where}: a tool input backfill frame is about ${estimatedBytes} bytes on the wire, over the ${REPLAY_MAX_ENTRY_WIRE_BYTES}-byte limit for one frame; skipped it`)
    return null
  }
  if (!entry || typeof entry !== 'object') return entry
  const kb = Math.round(estimatedBytes / 1024)
  const notice = `[Not replayed: this entry is about ${kb} KB, too large to send over this connection. It is still in the session's saved history.]`
  let reduced = entry
  let fits = false
  for (let i = 0; i < REDUCED_ENTRY_TEXT_LIMITS.length && !fits; i++) {
    reduced = reduceEntry(entry, notice, REDUCED_ENTRY_TEXT_LIMITS[i], i === REDUCED_ENTRY_TEXT_LIMITS.length - 1)
    try {
      fits = estimateFrameBytes(measure ? measure(reduced) : reduced) <= REPLAY_MAX_ENTRY_WIRE_BYTES
    } catch {
      fits = true // the sender reports it
    }
  }
  log.warn(`${where}: entry seq=${entry._seq ?? 'none'} type=${entry.type ?? 'unknown'} is about ${estimatedBytes} bytes on the wire, over the ${REPLAY_MAX_ENTRY_WIRE_BYTES}-byte limit for one frame; replayed it reduced${fits ? '' : ' (still over the limit: sent alone onto a drained buffer)'}`)
  return reduced
}

export const BOUNDED_REPLAY_LIMITS = Object.freeze({
  background: Object.freeze({ entries: 20, bytes: 32 * 1024 }),
  reducedBackground: Object.freeze({ entries: 5, bytes: 8 * 1024 }),
})

/**
 * Index of the first entry of the newest slice of `history` that fits `limits`
 * (at most `entries` entries and, past the first, at most `bytes` estimated wire
 * bytes). 0 = everything fits.
 */
function boundedSliceStart(history, limits) {
  let start = history.length
  let bytes = 0
  while (start > 0 && history.length - start < limits.entries) {
    let next
    try {
      next = estimateFrameBytes(history[start - 1])
    } catch {
      // Unserializable: the replay's own emit reports it (#9021). Ends the slice.
      next = limits.bytes + 1
    }
    if (start < history.length && bytes + next > limits.bytes) break
    bytes += next
    start--
  }
  return start
}

/**
 * {@link boundedSliceStart}, moved forward to the first user turn inside the
 * slice when it holds one, so a tail does not open on a tool result whose call
 * it left out.
 */
function boundedTailStart(history, limits) {
  const start = boundedSliceStart(history, limits)
  if (start === 0) return 0
  for (let i = start; i < history.length; i++) {
    const e = history[i]
    if (e && e.type === 'message' && e.messageType === 'user_input') return i
  }
  return start
}

/**
 * #9924 — the plan for a bounded replay: a cursor delta when the client's cursor
 * can be honoured and what it is missing fits `limits`; otherwise a full rebuild
 * of the newest slice that fits (`tail: true`, the client's start frame says
 * `fullHistory: true`, so it REPLACES the session's messages with that slice
 * exactly as it does for any full replay, and the next full replay replaces it
 * again). A history that fits whole is an ordinary full replay.
 *
 * @returns {{ fullHistory: boolean, startOffset: number, tail: boolean }}
 */
export function planBoundedReplay(sessionManager, history, sessionId, lastSeq, latestSeq, limits) {
  const cursorPlan = resolveReplayPlan(sessionManager, history, sessionId, lastSeq, latestSeq)
  if (!cursorPlan.fullHistory && boundedSliceStart(history, limits) <= cursorPlan.startOffset) {
    return { ...cursorPlan, tail: false }
  }
  const start = boundedTailStart(history, limits)
  return { fullHistory: true, startOffset: start, tail: start > 0 }
}

/**
 * #7509 F7 -- read a list off a provider session for a replay follow-up, and turn
 * a provider that cannot answer into a LOGGED, empty result instead of a throw.
 *
 * `getActiveAgents()` and `getPendingQuestions()` are defined on BaseSession, but
 * `validateProviderClass` (providers.js) only requires six prototype methods, so
 * a custom provider that does not extend BaseSession can lack either -- and both
 * follow-ups run inside `finishReplay`, a `setImmediate` continuation, where a
 * throw is an uncaught exception that also skips every follow-up after it.
 *
 * This is deliberately NOT a feature-detect: the method is still called, so a
 * provider that lacks it or throws is reported (session id, method, cause) at
 * error level rather than treated as "nothing to send". It is the ONE place both
 * follow-ups read through, so a third caller inherits it.
 *
 * @param {object} session
 * @param {string} sessionId
 * @param {'getActiveAgents' | 'getPendingQuestions'} method
 * @returns {Array}
 */
function readProviderList(session, sessionId, method) {
  try {
    const list = session[method]()
    if (!Array.isArray(list)) {
      throw new TypeError(`${method}() returned ${list === null ? 'null' : typeof list}, expected an array`)
    }
    return list
  } catch (err) {
    log.error(`Replay follow-up ${method}() failed on session ${sessionId}: ${err?.message || err} -- skipping it, the replay still finishes`)
    return []
  }
}

/**
 * #9734 -- tell ONE client what a live session's outgoing queue holds now and how
 * recent entries left it, as a LIVE frame sent AFTER the replay's
 * `history_replay_end`.
 *
 * `message_queued` and `message_dequeued` are live deltas that are never replayed,
 * so a client that was offline while its queued follow-up left the queue (a Stop
 * from another page, a flush) would keep the "Queued" badge for ever. The frame is
 * transient (not recorded in history) and names only THIS session's ids.
 *
 * Sent after the end frame, never before it, for the reason `finishReplay` sends
 * pending prompts there: a full-rebuild replay swaps the client's message list at
 * `history_replay_end`, which drops a "Not sent" notice written to it earlier. The
 * client also ignores the frame while a replay window of the session is open.
 *
 * Sent wherever a LIVE session's replay ends (`replayHistory`, including its
 * empty-history exit, and `request_full_history`). Not sent for the closed
 * conversation transcript, whose id is not a session and has no queue, nor from
 * `sendSessionInfo`: the snapshot would reach a full-rebuild client before the
 * swap that discards what it wrote.
 *
 * A provider that does not extend BaseSession can lack the method: that is logged
 * and skipped, never thrown out of a replay continuation (#7509 F7).
 */
export function sendOutgoingQueueSnapshot(ctx, ws, sessionId) {
  const { sessionManager, send } = ctx
  const session = sessionManager?.getSession(sessionId)?.session
  if (!session) return
  let snapshot
  try {
    snapshot = session.getOutgoingQueueSnapshot()
  } catch (err) {
    log.error(`Outgoing queue snapshot failed on session ${sessionId}: ${err?.message || err} -- skipping it`)
    return
  }
  // #9795: the record of how follow-ups left the queue is in memory, capped, and empty
  // after a restart, while the "not sent" mark lives in the history. A client whose
  // replay cursor is already past a marked entry would otherwise keep an ordinary
  // bubble for it for ever, so the durable ids go with the snapshot. #9824: a follow-up
  // that left the queue some other way (cancelled by hand, start failed, admission
  // refused) is named separately, because a client words a Stop's discards differently:
  // `cancelledClientMessageIds` are removed by the client (the person took them back),
  // `droppedClientMessageIds` read "Not sent".
  const history = sessionManager.getHistory(sessionId)
  const latestAttempts = new Map()
  for (const row of history ?? []) {
    if (row.type === 'message' && row.messageType === 'user_input' && Number.isSafeInteger(row.attempt) && row.attempt > 0) {
      latestAttempts.set(row.messageId, Math.max(latestAttempts.get(row.messageId) ?? 0, row.attempt))
    }
  }
  snapshot.recentlyDequeued = snapshot.recentlyDequeued.filter((row) =>
    !latestAttempts.has(row.clientMessageId) || row.attempt === latestAttempts.get(row.clientMessageId))
  const notSent = notSentClientMessageIds(history)
  const cancelled = cancelledClientMessageIds(history)
  const dropped = droppedClientMessageIds(history)
  const droppedNotSent = droppedNotSentEntries(history)
  const declaredDaemonIds = new Set(snapshot.daemonClientMessageIds || [])
  const originOf = (id) => declaredDaemonIds.has(id) || isServerAssignedMessageId(id) ? 'daemon' : 'user'
  // Each durable list is already capped at 100. Reserve their combined budget before
  // capping live metadata, so named daemon ids survive as well as prefix-based ids.
  const durableDaemonIds = [...new Set([...notSent, ...cancelled, ...dropped])].filter((id) => originOf(id) === 'daemon')
  const durableSet = new Set(durableDaemonIds)
  // Live daemon ids beyond the live budget keep their origin only through the `srv-` prefix.
  const liveDaemonIds = [...declaredDaemonIds].filter((id) => !durableSet.has(id)).slice(0, 360 - durableDaemonIds.length)
  const ids = new Set([...snapshot.queuedClientMessageIds, ...notSent, ...cancelled, ...dropped])
  const attempts = Object.fromEntries([...ids].filter((id) => latestAttempts.has(id)).map((id) => [id, latestAttempts.get(id)]))
  send(ws, {
    type: 'outgoing_queue_snapshot',
    ...(Object.keys(attempts).length ? { attempts } : {}),
    ...snapshot,
    // One additive set describes daemon ids in every snapshot id list.
    daemonClientMessageIds: [...liveDaemonIds, ...durableDaemonIds],
    ...(notSent.length > 0 ? { notSentClientMessageIds: notSent } : {}),
    ...(cancelled.length > 0 ? { cancelledClientMessageIds: cancelled } : {}),
    ...(dropped.length > 0 ? { droppedClientMessageIds: dropped } : {}),
    // #9981: the same ids with each one's reason, additive: an older client ignores it.
    ...(droppedNotSent.length > 0 ? { droppedNotSent: droppedNotSent.map((entry) => ({ ...entry, origin: originOf(entry.clientMessageId), ...(latestAttempts.has(entry.clientMessageId) ? { attempt: latestAttempts.get(entry.clientMessageId) } : {}) })) } : {}),
    sessionId,
  })
}

/**
 * The most `notSentClientMessageIds` (and, separately, `cancelledClientMessageIds`) one
 * snapshot carries (the protocol schema's bound). Only the newest 100 marked ids are
 * named: an entry trimmed from the history has no record at all, and a full replay
 * repairs anything still retained.
 */
export const NOT_SENT_IDS_MAX = 100

/** #9824 -- the history reason of a follow-up the person cancelled (or edited) by hand. */
const HAND_CANCELLED_REASON = 'cancelled'

/**
 * #9824 -- the reasons for a follow-up the daemon dropped without the person asking: its
 * start failed or its admission was refused. It reads "Not sent". A Stop's discards
 * (`interrupted`) and a reason a restore did not recognise are named in `notSentClientMessageIds`.
 */
const DROPPED_NOT_SENT_REASONS = new Set(['start_failed', 'refused', 'daemon_restarted'])

/**
 * The ids of the history's user messages marked as not sent for a reason `accepts`, oldest
 * first, the newest {@link NOT_SENT_IDS_MAX}. An id the snapshot schema would refuse
 * (empty or over 128 characters) is left out, so the frame satisfies its own schema.
 *
 * @param {Array|undefined} history
 * @param {(reason: string) => boolean} accepts
 * @returns {string[]}
 */
function markedUserInputIds(history, accepts) {
  return markedUserInputs(history, accepts).map((e) => e.clientMessageId)
}

/**
 * Like {@link markedUserInputIds}, but each entry also carries its `notSentReason`.
 *
 * @param {Array|undefined} history
 * @param {(reason: string) => boolean} accepts
 * @returns {{clientMessageId: string, reason: string}[]}
 */
function markedUserInputs(history, accepts) {
  if (!Array.isArray(history)) return []
  const ids = []
  const seen = new Set()
  for (const entry of history) {
    if (!entry || entry.type !== 'message' || entry.messageType !== 'user_input') continue
    if (entry.supersededByAttempt !== undefined) continue
    if (!entry.notSentReason || !accepts(entry.notSentReason)) continue
    const id = entry.messageId
    if (typeof id !== 'string' || id.length < 1 || id.length > 128 || seen.has(id)) continue
    seen.add(id)
    ids.push({ clientMessageId: id, reason: entry.notSentReason })
  }
  return ids.slice(-NOT_SENT_IDS_MAX)
}

/**
 * #9795 -- ids of the history's user messages marked as discarded by a Stop (or with a
 * reason this build does not recognise, which fails towards "not sent"), oldest first,
 * the newest {@link NOT_SENT_IDS_MAX}.
 *
 * @param {Array|undefined} history
 * @returns {string[]}
 */
export function notSentClientMessageIds(history) {
  return markedUserInputIds(history, (reason) => reason !== HAND_CANCELLED_REASON && !DROPPED_NOT_SENT_REASONS.has(reason))
}

/**
 * #9824 -- ids of the history's user messages the person cancelled (or edited) by hand,
 * oldest first, the newest {@link NOT_SENT_IDS_MAX}. A client removes such a bubble.
 *
 * @param {Array|undefined} history
 * @returns {string[]}
 */
export function cancelledClientMessageIds(history) {
  return markedUserInputIds(history, (reason) => reason === HAND_CANCELLED_REASON)
}

/**
 * #9824 -- ids of the history's user messages the daemon dropped without a Stop and
 * without the person asking (start failed, admission refused), oldest first, the newest
 * {@link NOT_SENT_IDS_MAX}. A client marks such a bubble "Not sent".
 *
 * @param {Array|undefined} history
 * @returns {string[]}
 */
export function droppedClientMessageIds(history) {
  return markedUserInputIds(history, (reason) => DROPPED_NOT_SENT_REASONS.has(reason))
}

/**
 * #9981 -- the dropped follow-ups with the reason each was not sent (`start_failed`,
 * `refused` or `daemon_restarted`), oldest first, the newest {@link NOT_SENT_IDS_MAX}. Same entries, same order
 * as {@link droppedClientMessageIds}, so a client can mark each bubble correctly.
 *
 * @param {Array|undefined} history
 * @returns {{clientMessageId: string, reason: string}[]}
 */
export function droppedNotSentEntries(history) {
  return markedUserInputs(history, (reason) => DROPPED_NOT_SENT_REASONS.has(reason))
}

/**
 * #7340 — re-seed a client's `activeAgents` after a history replay.
 *
 * Both clients WIPE `activeAgents` on `history_replay_start` (dashboard
 * `message-handler.ts`, app `message-handler.ts`) because `agent_spawned` /
 * `agent_completed` are transient and never replayed from history, so anything
 * they still held could be stale from before the disconnect. That wipe is
 * correct and is KEPT — it is the only thing that drops a completion the
 * client missed while offline. What was missing is the other half: nothing
 * re-asserted the subagents that ARE still running, so a reconnect or a tab
 * switch silently emptied the badge list.
 *
 * Sending the live set here turns the pair into a snapshot REPLACE, mirroring
 * `activity_snapshot`'s snapshot-on-subscribe and `background_work_changed`'s
 * full-snapshot philosophy. It runs AFTER `history_replay_end` deliberately:
 * `sendSessionInfo` is called BEFORE `replayHistory` on both the connect
 * handshake and the session-switch path, so anything seeded there is erased by
 * the wipe that follows it.
 *
 * Idempotent — both clients dedupe `agent_spawned` by `toolUseId`, so a client
 * that never lost the entry sees no change.
 *
 * Before #7340 this was reachable but pointless (nothing survived a turn end,
 * so the live set was empty on every replay); with the turn-end exemption a
 * confirmed-backgrounded subagent is exactly what is in it.
 */
export function reseedActiveAgents(ctx, ws, sessionId) {
  const { sessionManager, send } = ctx
  // No `typeof session.getActiveAgents === 'function'` guard: it is defined on
  // BaseSession, which every provider extends, so it can never be missing --
  // and a feature-detect that can never fail turns a future regression into a
  // silent no-op instead of a crash ("cannot check this" read as "nothing to
  // check", docs/false-safety-guards.md).
  //
  // What `readProviderList` adds is the opposite of a feature-detect: the call
  // is still made, and a provider that lacks it or throws is LOGGED loudly
  // (#7509 F7), never swallowed -- and never allowed to escape a `setImmediate`
  // continuation as an uncaught exception that skips the follow-ups after it.
  const session = sessionManager?.getSession(sessionId)?.session
  if (!session) return
  for (const agent of readProviderList(session, sessionId, 'getActiveAgents')) {
    send(ws, { type: 'agent_spawned', sessionId, ...agent })
  }
}

/**
 * #7457 -- re-send the AskUserQuestion prompts a session is still BLOCKED on,
 * as LIVE frames, immediately after a replay's `history_replay_end`.
 *
 * The bug this closes is the non-racing half of #7420. `history_replay_end`
 * stamps `answered: '(resolved)'` on every unanswered `prompt` the sweep is
 * entitled to touch, on the premise that anything in history is already
 * resolved. #7453 carved out the question that arrived LIVE during the replay
 * and deliberately could not carve out the still-pending one: `user_question`
 * is not in `builtinTransient`, so it IS in the ring buffer, so the replay
 * re-delivers it carrying `historySeq` -- correctly classified as
 * replay-delivered by the only discriminator there is. Background the phone
 * mid-question, reopen it, and the prompt is a resolved pill with the agent
 * still blocked on the resolver until it times out.
 *
 * Two properties make this the fix rather than a mitigation, and BOTH are why
 * it lives in `finishReplay` rather than beside `resendPendingPermissions` in
 * the post-auth block (the issue's own suggestion):
 *
 *  1. ORDER. `replayHistory` is chunked and yields the event loop between
 *     chunks, so a call placed after `replayHistory(...)` RETURNS still runs
 *     before `history_replay_end` reaches the client -- which is precisely why
 *     the sweep's own comment can say `resendPendingPermissions` runs "after
 *     replayHistory has already sent its first chunk". Permissions do not care
 *     (they are excluded from the sweep by `requestId`); a question's whole
 *     defence is landing after the end frame, so it must be sequenced by the
 *     replay's completion, not by its invocation.
 *  2. COVERAGE. `finishReplay` is the ONE exit both replay paths share (#7340),
 *     and `replayHistory` serves connect, `switch_session` (forceFull rebuild),
 *     `subscribe_sessions` and the checkpoint restore alike. Bolted onto the
 *     post-auth block instead, every one of those but connect stays broken.
 *
 * The frame carries NO `historySeq`, which is what makes the client treat it as
 * live: `dispatchUserQuestion` keys #7420's discriminator on that field's
 * presence. It is otherwise byte-identical to the dispatch-time frame -- no
 * wire-shape change, no protocol bump, and both clients supersede the copy they
 * already hold by `toolUseId` rather than stacking a duplicate bubble.
 *
 * `getPendingQuestions()` carries no feature-detect for the same reason
 * `getActiveAgents()` above does not: BaseSession defines it, so a detect here
 * could never fail and would only convert a future regression into a silent
 * no-op. It IS read through `readProviderList` (#7509 F7), so a custom provider
 * that lacks it or throws is logged with the session id and method rather than
 * escaping `finishReplay`'s `setImmediate` as an uncaught exception.
 *
 * No route registration: `_questionSessionMap` entries are pruned only when the
 * question resolves or its session is destroyed, so a still-pending question is
 * still mapped, and `handleUserQuestionResponse`'s viewer check is the same
 * predicate `_broadcastToSession` uses -- a client being replayed this session
 * necessarily passes it.
 *
 * @param {object} ctx
 * @param {WebSocket} ws
 * @param {string} sessionId
 */
export function resendPendingQuestions(ctx, ws, sessionId) {
  const { sessionManager, send } = ctx
  const session = sessionManager?.getSession(sessionId)?.session
  if (!session) return
  for (const { toolUseId, questions } of readProviderList(session, sessionId, 'getPendingQuestions')) {
    // An entry with no id is unanswerable: `handleUserQuestionResponse` routes
    // strictly by `toolUseId` and fails closed on one it cannot find. Skip it
    // rather than send a prompt whose answer can only be dropped -- and skip
    // only IT, so a malformed entry can't strand the valid ones behind it
    // (#6054's per-entry isolation, same reason).
    if (typeof toolUseId !== 'string' || toolUseId.length === 0) {
      log.warn(`Skipping pending question with no toolUseId on session ${sessionId}`)
      continue
    }
    send(ws, { type: 'user_question', sessionId, toolUseId, questions })
  }
}

/**
 * #8328 — re-assert the permission prompts a session is still blocked on, to
 * ONE client, after a replay of that session.
 *
 * `permission_request` is in `builtinTransient`: never in the ring buffer, so a
 * replay cannot deliver it, and a FULL-rebuild replay (`switch_session`'s
 * `forceFull`, `subscribe_sessions`) swaps in a message list built from history
 * alone — dropping the prompt card the client appended LIVE while the session
 * was a background one. The turn then sits at "Running Bash..." with no card
 * until the request's timeout denies it. Same shape as `resendPendingQuestions`
 * above, same fix, and the same reason it hangs off the replay's exit rather
 * than off `switch_session`: every replay path needs it.
 *
 * It delegates to `permissions.resendPendingPermissions` — the ONE
 * implementation, which the connect-time (unfiltered) resend also uses — and
 * covers both the SDK-held and the hook-held (claude-tui) pending sets.
 *
 * `ctx.permissions` is the permission handler; ctx fixtures that never built
 * one have nothing to re-send, hence the optional chain on it alone — the
 * method on a real handler is called unguarded so drift fails loudly.
 *
 * Connect (#9015): `sendPostAuthInfo` also does an unfiltered resend, but it
 * EXCLUDES the active session it is about to replay — this replay-exit call owns
 * that session's prompts, so they arrive exactly once, after `history_replay_end`.
 * The unfiltered call still delivers every other session's prompts (and
 * ownerless hook-held ones); a BACKGROUND session's later `subscribe_sessions`
 * full-rebuild replay re-asserts its card via this function, which is the
 * intended second delivery there (clients update in place by `requestId`).
 *
 * @param {object} ctx
 * @param {WebSocket} ws
 * @param {string} sessionId
 */
export function resendPendingPermissionsForSession(ctx, ws, sessionId) {
  const { permissions, clients } = ctx
  if (!permissions) return
  const client = clients && typeof clients.get === 'function' ? clients.get(ws) : undefined
  permissions.resendPendingPermissions(ws, client, { sessionId })
}

/**
 * Replay message history for a session to a single client.
 * Sends the retained ring buffer in batches to yield the event loop.
 *
 * #5555.3 — honours an optional per-session client cursor
 * (`client.historyCursors[sessionId]`). When the cursor can be honoured the
 * replay is INCREMENTAL: only entries newer than the cursor are sent and the
 * `history_replay_start` frame carries `fullHistory: false`, telling the client
 * to APPEND (no message wipe, no blank flash). When the cursor can't be honoured
 * (no cursor / trimmed past / seq reset) the replay falls back to FULL, with
 * `fullHistory: true` — the long-standing rebuild path.
 *
 * Each replayed entry carries its `historySeq` (the server-internal monotonic
 * seq) so the client can advance its cursor for the next reconnect.
 *
 * The `fullHistory: true` flag is why every reconnect doesn't stack duplicate
 * ring buffers: without it, the client would append a fresh copy on top of what
 * it already had. `isReplayDuplicate` cannot save us when ring-buffer entries
 * and live-broadcast entries have different messageIds — the user-visible
 * failure is duplicated assistant turns and scrambled order (#3743; discovered
 * during the v0.7.16 dogfood smoke-test in #3741).
 */
/**
 * #9924 — record, on this connection's client, that a replay of `sessionId` has
 * been planned (and its start frame is being sent now). The ONE place both sets
 * are written, called by every producer of a session replay: `replayHistory`
 * and "Sync Full History" (`handleRequestFullHistory`, R4).
 *
 *  - `_replayedSessionIds`: the auth-time cursor describes what the client held
 *    when it connected, so only the FIRST replay of a session on a connection may
 *    use it (see `replayHistory`).
 *  - `_fullReplaySessionIds` (`full: true`): the client holds (or is being sent)
 *    the session's history as a full rebuild or a delta onto its own copy. A
 *    bounded tail sent after that would REPLACE it with the newest entries, so a
 *    session in this set is never tailed again on this connection.
 *
 * @param {object|null} client
 * @param {string} sessionId
 * @param {{ full?: boolean }} [opts]
 */
export function noteSessionReplayed(client, sessionId, { full = false } = {}) {
  if (!client || typeof sessionId !== 'string') return
  if (!client._replayedSessionIds) client._replayedSessionIds = new Set()
  client._replayedSessionIds.add(sessionId)
  if (full) {
    if (!client._fullReplaySessionIds) client._fullReplaySessionIds = new Set()
    client._fullReplaySessionIds.add(sessionId)
  }
}

/**
 * #9924 R7 — the offset every seq of a replay of `sessionId` to this client carries
 * on the wire: TAIL_HISTORY_SEQ_BASE once the session has been tailed on this
 * connection (`tail: true` records that) or when the client's auth cursor for it
 * is already in the tail range; otherwise 0. Called by every producer of a session
 * replay that puts seqs on the wire (`replayHistory`, Sync Full History). See the
 * constant for why a tailed session keeps one band for the rest of the connection.
 *
 * @param {object|null} client
 * @param {string} sessionId
 * @param {{ tail?: boolean }} [opts]
 * @returns {number}
 */
export function replaySeqOffset(client, sessionId, { tail = false } = {}) {
  if (!client || typeof sessionId !== 'string') return tail ? TAIL_HISTORY_SEQ_BASE : 0
  const cursor = client.historyCursors?.[sessionId]
  if (tail || (typeof cursor === 'number' && cursor >= TAIL_HISTORY_SEQ_BASE)) {
    if (!client._tailSeqSessionIds) client._tailSeqSessionIds = new Set()
    client._tailSeqSessionIds.add(sessionId)
  }
  return client._tailSeqSessionIds?.has(sessionId) ? TAIL_HISTORY_SEQ_BASE : 0
}

export function replayHistory(ctx, ws, sessionId, opts = {}) {
  const { sessionManager, send, clients } = ctx
  if (!sessionManager) return
  const client = (clients && typeof clients.get === 'function' ? clients.get(ws) : null) ?? null
  // #9924: the auth-time cursor describes what the client held when it CONNECTED.
  // Once this connection has replayed a session, the client has been receiving
  // its live frames (which carry no seq), so that cursor lags what it holds and a
  // delta would duplicate them: only the FIRST replay of a session per connection
  // may use it. Recorded before the empty-history return, which is a "first
  // replay" too (the client is subscribed from here on).
  const firstReplayThisConnection = !client?._replayedSessionIds?.has(sessionId)
  noteSessionReplayed(client, sessionId)
  // #9924: sessions this socket has been sent a non-tail replay of (full, or a
  // cursor delta onto the client's own copy), planned or still running. A tail is
  // a full rebuild of the newest entries only, so one sent after any of those
  // would REPLACE the history the client holds with a cut-down copy, and nothing
  // the client does afterwards recovers it on this connection.
  const holdsFullHistory = client?._fullReplaySessionIds?.has(sessionId) === true
  let background = opts.background === true
  if (background && client && sessionId === client.activeSessionId) {
    // The app's first `session_list` after a connect arrives before
    // `session_switched`, so its `subscribe_sessions` names the session the
    // server just made active too. That session is never a background one: when
    // this socket already has (or is being sent) its full history, its live
    // frames keep it current and there is nothing to send; otherwise it gets the
    // ordinary foreground replay, exactly as on connect.
    if (holdsFullHistory) return
    background = false
  }
  const markFullHistory = () => noteSessionReplayed(client, sessionId, { full: true })
  // #9892: from here the replay writes this session's frames (or finds nothing open), so skips an
  // earlier replay left are void. Not before the no-op return above: that replay changes nothing.
  dropSessionSkips(client, sessionId)
  const history = sessionManager.getHistory(sessionId)
  if (history.length === 0) {
    // Nothing retained: the client holds all of it (none), so a later tail could
    // only ever be a replacement too.
    markFullHistory()
    // #8328: no replay frames means the client does not rebuild this session's
    // messages, so nothing it holds is dropped here — but a client that never
    // received the live broadcast (it was not subscribed when the request was
    // raised) still needs the prompt, and an in-place update by `requestId`
    // makes the re-send free for one that did.
    try {
      resendPendingPermissionsForSession(ctx, ws, sessionId)
    } finally {
      // #9734: no replay window, so the snapshot applies at once.
      sendOutgoingQueueSnapshot(ctx, ws, sessionId)
    }
    return
  }

  const historyTruncated = sessionManager.isHistoryTruncated(sessionId)

  // #5555.3 — resolve the client's cursor into a replay plan. clients map may
  // be absent in some test fixtures → treat as no cursor (full replay).
  //
  // `opts.forceFull` short-circuits the cursor and forces a FULL rebuild. The
  // CONNECT handshake (sendPostAuthInfo) honours the cursor — the client was
  // fully disconnected, so no background live messages arrived to desync it.
  // SESSION SWITCH (session-handlers.js) passes forceFull: a background session
  // streams live broadcasts into the client's per-session messages WHILE it's
  // viewed elsewhere, so the cursor lags behind those live appends and a delta
  // replay would re-send (and, with mismatched ids, duplicate) them. Forcing a
  // full rebuild on switch keeps the long-standing authoritative-replace
  // semantics and the atomic swap (#5555.4) hides the rebuild with no flash.
  //
  // #9924 — `opts.background` (subscribe_sessions: a session the client is not
  // looking at) is a BOUNDED replay: the auth-time cursor delta when this is the
  // session's first replay on this connection and the delta is small, otherwise
  // a full rebuild of only the newest entries (planBoundedReplay). The client's
  // `switch_session` replays the session in full when it is opened. A device
  // recently evicted for backpressure (`client._reducedBootstrap`) gets smaller
  // background tails; its active session is still replayed in full.
  //
  // A background session this socket already holds in full is NOT bounded: it
  // was opened earlier on this connection and has since been neither active nor
  // subscribed (that is the only way it is newly subscribed again), so the
  // client may have missed live frames and no cursor describes what it holds. It
  // gets the full rebuild the old forced replay gave, never a tail.
  //
  // R7: a client that advertises CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY (the
  // agent-control client) is never bounded: its subscribe replay is the full
  // rebuild it was before #9924, still a background job in the lane.
  const reduced = client?._reducedBootstrap === true
  const fullSubscribeReplay = opts.background === true
    && client?.clientCapabilities?.has?.(CAPABILITY_HISTORY_SUBSCRIBE_FULL_REPLAY) === true
  const limits = background && !holdsFullHistory && !fullSubscribeReplay
    ? (reduced ? BOUNDED_REPLAY_LIMITS.reducedBackground : BOUNDED_REPLAY_LIMITS.background)
    : null
  const lastSeq = opts.forceFull || fullSubscribeReplay || (opts.background && !firstReplayThisConnection)
    ? undefined
    : client?.historyCursors?.[sessionId]

  // `latestSeq` rides the start frame so the client can advance its cursor even
  // when the slice is empty (already-current reconnect) — there'd be no entry
  // to read a `historySeq` off otherwise. Defensive against legacy ctx fixtures
  // whose manager predates the seq helper. Computed BEFORE resolveReplayPlan so
  // the cursor-ahead-of-latest guard (#5555.3 server-restart trap) can use it.
  const latestSeq = typeof sessionManager.getLatestHistorySeq === 'function'
    ? sessionManager.getLatestHistorySeq(sessionId)
    : 0
  const { fullHistory, startOffset, tail = false } = limits
    ? planBoundedReplay(sessionManager, history, sessionId, lastSeq, latestSeq, limits)
    : resolveReplayPlan(sessionManager, history, sessionId, lastSeq, latestSeq)
  // A tail leaves older entries out, which is what `truncated` already says for a
  // trimmed ring; the clients read nothing more into it.
  const truncated = historyTruncated || tail
  if (!tail) markFullHistory()
  // #9924 R5: every seq a TAIL puts on the wire (each entry's `historySeq`, the
  // end frame's `latestSeq`) is raised by TAIL_HISTORY_SEQ_BASE, so the cursor an
  // installed client keeps for the session afterwards, however far the tail got,
  // is one the server can never delta from (resolveReplayPlan). R7: so is every
  // later replay of a session tailed on this socket (or presented with a
  // tail-range cursor), so all its seqs sort in one band. See the constant.
  const seqOffset = replaySeqOffset(client, sessionId, { tail })
  const wireSeq = (seq) => (typeof seq === 'number' ? seq + seqOffset : seq)
  // #9924 R6: the newest seq the replay has covered: the snapshot's (the history
  // as it is now), then each catch-up's. `endSeq` is what the end frame says.
  let coveredSeq = -Infinity
  for (const entry of history) if (entry && typeof entry._seq === 'number' && entry._seq > coveredSeq) coveredSeq = entry._seq
  let endSeq = latestSeq

  send(ws, { type: 'history_replay_start', sessionId, truncated, fullHistory, latestSeq: wireSeq(latestSeq) })

  // #7340: ONE exit from the replay, because there are two ways out of it (an
  // empty slice and a drained final chunk) and the re-seed must follow BOTH.
  // Two `history_replay_end` sends with the follow-up bolted onto only one of
  // them leaves the empty-slice path — the quick reconnect, the most common
  // replay of all — silently unfixed.
  // #9892: the open replies this replay plans to snapshot and has not written yet (see
  // replay-delta-skip.js). Settled by the frame's own write, or at the end of the replay.
  const openHolds = new Set()
  // Live text was held back for a snapshot that carries none of it: the client reconnects and
  // replays, and the plan-time check (an open reply that is too large or truncated is not held)
  // keeps that from looping. Returns true when it closed the socket.
  const settleHold = (messageId, outcome, coveredLength = 0, reason = '') => {
    if (!openHolds.delete(messageId)) return false
    if (!settleSnapshotHold(client, sessionId, messageId, outcome, coveredLength)) return false
    log.warn(`replay of session ${sessionId}: live text of reply ${messageId} was held back for a snapshot that cannot carry it (${reason || outcome}); closing so the client reconnects and replays`)
    try { ws.close(1013, 'Replay resync') } catch (_) { /* already closing */ }
    return true
  }
  // #9986: replies that ended while their snapshot waited with no live frame dropped. The catch-up
  // below is what carries their recorded text; it reads a ring that can turn over meanwhile.
  const endedWhileWaiting = new Set()
  const finishReplay = (incompleteInfo = null) => {
    for (const messageId of [...openHolds]) settleHold(messageId, 'uncovered', 0, 'the replay ended before it was written')
    // #9015: the permission re-send is the ONLY delivery of the active
    // session's pending prompt on connect (the post-auth resend excludes it), so
    // it runs in a `finally`: a throw from the end frame or the agent re-seed
    // must not drop the sole copy. The success path still sends it exactly once.
    //
    // #8357: PERMISSIONS BEFORE QUESTIONS. A question card is withheld until its
    // own AskUserQuestion permission is allowed, and the client can only know
    // that permission exists once it has arrived. Sent the other way round, a
    // reconnecting client holds the re-sent question with no permission to gate
    // it, and can show and answer it before the permission lands: not a
    // millisecond race, a whole resend apart.
    // #9734: the outgoing-queue snapshot is its OWN link, last, after the end frame:
    // a failed permission or question re-send cannot drop it, and it cannot drop them.
    try {
      try {
        // #9021: an INCOMPLETE end names the gap and carries NO `latestSeq`. The
        // client leaves "replaying" but must not adopt a cursor past an entry it
        // never received (a later delta reconnect would skip it for good); with no
        // `latestSeq` an older client advances nothing either. Pairs with
        // `handleHistoryReplayEnd` in store-core.
        // ONE producer site: `pending-question-resend.test.js` pins the count.
        // A tail cannot certify the older entries it omitted. Every other
        // completed replay certifies the canonical seq independently of the wire
        // band, so an updated client can return to deltas on the next socket.
        send(ws, { type: 'history_replay_end', sessionId, ...(incompleteInfo ? incompleteInfo : { latestSeq: wireSeq(endSeq), ...(!tail ? { resumeCursor: endSeq } : {}) }) })
        reseedActiveAgents(ctx, ws, sessionId)
      } finally {
        try {
          // #8328: AFTER the end frame. A full-rebuild replay swaps in a
          // history-only message list at `history_replay_end`, dropping the live
          // permission card the client held for this session; `permission_request`
          // is transient, so the replay itself cannot restore it. Sent after the
          // swap, the re-send lands on the rebuilt list and is kept.
          resendPendingPermissionsForSession(ctx, ws, sessionId)
        } finally {
          // #7457: AFTER the end frame, never before it. The client's replay-end
          // sweep has already run by the time this lands, which is the entire
          // reason a still-pending question survives the reconnect. In its own
          // `finally` so a failed permission re-send cannot lose the question.
          resendPendingQuestions(ctx, ws, sessionId)
        }
      }
    } finally {
      sendOutgoingQueueSnapshot(ctx, ws, sessionId)
    }
  }

  // A manager that cannot answer reads as idle, as in the JSONL heal's own check
  // (conversation-handlers.js); asked again for each replayed result.
  const isSessionBusy = () => typeof sessionManager.isSessionBusy === 'function'
    ? sessionManager.isSessionBusy(sessionId)
    : false

  // #5555.3 — start at the resolved offset: 0 for a full replay, the
  // first-newer-than-cursor index for a delta replay. When the client is
  // already current (startOffset === history.length) sendChunkedWithBackpressure
  // falls straight through to the empty-slice path and emits start+end with
  // nothing between.
  //
  // #7460 — the chunk-and-drain machinery and the per-entry wire mapping both
  // live in ONE place now (above), because `handleRequestFullHistory` is the
  // second caller of exactly this loop and every hand-copied piece of it has
  // drifted: the `_seq` map (#7454), the `result` → `agent_idle` synthesis
  // (#7459), and the bufferedAmount gating (#7460) were each missing there.
  // #9022 -- a reply is recorded only when its stream closes, so a turn paused
  // mid-stream (on a permission prompt) has its text in no entry. Splice what has
  // streamed so far in, at its place in the transcript. The position matters for a
  // DELTA replay, which appends in arrival order; a full replay's provenance sort
  // puts the (unnumbered) snapshot after the numbered entries (#9024).
  const pending = client?.clientCapabilities?.has?.(CAPABILITY_HISTORY_INFLIGHT_REPLY)
    ? pendingStreamEntries(sessionManager, sessionId)
    : []
  // #8415 -- DELTA replays only: a full replay's `tool_start` entries carry their
  // input. The frames lead the slice (after `history_replay_start`, before the end).
  // The typeof guard tolerates stub/test managers. The frames carry the stored input,
  // already capped by sanitizeToolInput, so there is no second cap here.
  const backfills = !fullHistory && typeof lastSeq === 'number'
    && typeof sessionManager.getToolInputBackfills === 'function'
    && client?.clientCapabilities?.has?.(CAPABILITY_HISTORY_TOOL_INPUT_BACKFILL)
    ? sessionManager.getToolInputBackfills(sessionId, lastSeq).map((b) => ({
      [TOOL_INPUT_BACKFILL_FRAME]: { ...b, type: 'tool_input_backfill', sessionId },
    }))
    : []
  // #9924: `sendChunkedWithBackpressure` snapshots the slice it is handed, here,
  // in the same turn as `latestSeq` above was read. The replay may wait in the
  // socket's lane behind other replays, and the live ring shifts at capacity, so
  // an offset into it would drift. What is recorded meanwhile is sent by the
  // catch-up (`onExhausted`, below) before the end frame.
  // #9892: each open reply is snapshotted when its frame is WRITTEN (writeOpenReply, below), and
  // its live deltas are held for this client until then. See replay-delta-skip.js.
  const pendingFrames = pending.map((p) => {
    // A reply that is already too large to send whole, or whose history lost text, carries no text
    // the client could take from a snapshot: nothing to hold, the live frames flow as they always did.
    let tooLarge = p.truncated
    if (!tooLarge) { try { tooLarge = estimateFrameBytes(p.entry) > REPLAY_MAX_ENTRY_WIRE_BYTES } catch { tooLarge = true } }
    if (tooLarge) return p
    holdStreamForSnapshot(client, sessionId, p.entry.messageId)
    openHolds.add(p.entry.messageId)
    return { startSeq: p.startSeq, entry: { [PENDING_STREAM_FRAME]: { messageId: p.entry.messageId, entry: p.entry } } }
  })
  // The snapshot as it is NOW: history's text for the stream, the normalizer's buffered tail.
  const writeOpenReply = ({ messageId }) => {
    if (client && !isSessionViewer(client, sessionId)) {
      settleHold(messageId, 'discard')
      return
    }
    const now = pendingStreamEntries(sessionManager, sessionId).find((p) => p.entry.messageId === messageId)
    if (!now) {
      // Closed while its snapshot waited. The recorded entry is in the replay's work only if the
      // snapshot slice already had it; catch-up reads the mutable history ring and a busy ring
      // can evict it first. So nothing here owes the client that text: if a live frame was
      // dropped for it, the client resyncs (rare: it takes a parked replay and a stream end).
      if (!settleHold(messageId, 'uncovered', 0, 'the reply ended while its snapshot was waiting')) endedWhileWaiting.add(messageId)
      return
    }
    let bytes = 0
    try { bytes = estimateFrameBytes(now.entry) } catch { /* the send reports it */ }
    if (now.truncated || bytes > REPLAY_MAX_ENTRY_WIRE_BYTES) {
      if (settleHold(messageId, 'uncovered', 0, now.truncated ? 'its history lost text' : 'it grew too large to send')) return
      sendHistoryEntry(send, ws, sessionId, now.truncated ? now.entry : oversizedReplayPlaceholder(now.entry, bytes, sessionId), client, isSessionBusy, seqOffset)
      return
    }
    sendHistoryEntry(send, ws, sessionId, now.entry, client, isSessionBusy, seqOffset)
    // Same synchronous step as the write: what the normalizer still buffers is in the frame above.
    settleHold(messageId, 'written', ctx.bufferedDeltaLength?.(sessionId, messageId) ?? 0)
  }
  const sliced = pending.length > 0 || backfills.length > 0
  const replayEntries = sliced
    ? [...backfills, ...(pending.length > 0
      ? spliceInPendingStreams(history.slice(startOffset), pendingFrames)
      : history.slice(startOffset))]
    : history
  sendChunkedWithBackpressure(ws, replayEntries, {
    startOffset: sliced ? 0 : startOffset,
    // #9924: a session the client is not looking at waits behind the one it is.
    priority: background ? REPLAY_LANE_PRIORITY.background : REPLAY_LANE_PRIORITY.foreground,
    laneKey: sessionId,
    // #9924: the session the client has just OPENED (switch_session, or a re-home
    // onto another session after a destroy or rewind) goes ahead of the replay it
    // left, which steps aside at its next chunk boundary and resumes afterwards.
    // The connect replay is the first one there is, and a background one never is.
    preempt: !background && !opts.connect && client?.activeSessionId === sessionId,
    // #9924: an entry too large to ever write safely is replayed reduced (R3).
    onOversize: (entry, bytes) => {
      const open = entry[PENDING_STREAM_FRAME]
      if (!open) return oversizedReplayPlaceholder(entry, bytes, sessionId)
      // It grew past the limit since the plan: the same as at the write.
      if (settleHold(open.messageId, 'uncovered', 0, 'it grew too large to send')) return null
      return oversizedReplayPlaceholder(open.entry, bytes, sessionId)
    },
    // #9021: a throwing entry STOPS the replay (no later entry is sent, so the
    // client's per-entry cursor cannot move past the gap) and ends it with an
    // explicit `incomplete: true` end frame instead of never ending. #9015's
    // permission re-send still runs, via `finishReplay`'s own `finally`, once.
    // #9924 R8: a backfill frame is wrapped; size the frame `emit` actually sends.
    measure: (entry) => entry[TOOL_INPUT_BACKFILL_FRAME] ?? entry[PENDING_STREAM_FRAME]?.entry ?? entry,
    // #9924 R6: what was recorded while this replay waited or ran. Not in the
    // snapshot, and a live frame does not make up for it inside a full rebuild: a
    // live `tool_result` patches the newest copy of its tool card, which is in the
    // list the end-of-replay swap discards (or not there yet), so the rebuilt card
    // would have no result. Selected by seq, so a ring that shifted meanwhile
    // neither skips nor repeats an entry; a client that also holds the live copy
    // dedups the replayed one exactly as it does a racing entry.
    onExhausted: () => {
      const more = []
      for (const entry of sessionManager.getHistory(sessionId)) {
        if (entry && typeof entry._seq === 'number' && entry._seq > coveredSeq) more.push(entry)
      }
      for (const entry of more) {
        if (entry._seq > coveredSeq) coveredSeq = entry._seq
        if (typeof endSeq !== 'number' || entry._seq > endSeq) endSeq = entry._seq
      }
      // #9986: a reply that ended while its snapshot waited is carried by its recorded entry, here. When
      // the ring has already evicted it (a 1000-entry turnover during a parked replay) nothing carries
      // that text and no frame was dropped to say so: resync rather than end the replay without it.
      // Each id is checked until its entry has been seen once: later passes start past it. A thinking
      // entry (`kind`) shares no id with a reply, but is excluded so it can never stand in for one.
      for (const messageId of [...endedWhileWaiting]) {
        if (more.some((e) => e.messageId === messageId && e.messageType === 'response' && e.kind !== 'thinking')) {
          endedWhileWaiting.delete(messageId)
          continue
        }
        endedWhileWaiting.delete(messageId)
        log.warn(`replay of session ${sessionId}: reply ${messageId} ended while its snapshot was waiting and its recorded entry left the history ring; closing so the client reconnects and replays`)
        try { ws.close(1013, 'Replay resync') } catch (_) { /* already closing */ }
        break
      }
      return more
    },
    emit: (entry) => {
      if (entry[TOOL_INPUT_BACKFILL_FRAME]) send(ws, entry[TOOL_INPUT_BACKFILL_FRAME])
      else if (entry[PENDING_STREAM_FRAME]) writeOpenReply(entry[PENDING_STREAM_FRAME])
      else sendHistoryEntry(send, ws, sessionId, entry, client, isSessionBusy, seqOffset)
    },
    onError: (err, entry) => finishReplay(incompleteReplayEndFields(sessionId, err, entry?.[PENDING_STREAM_FRAME]?.entry ?? entry, seqOffset)),
    onDone: finishReplay,
  })
}

/**
 * #9022 -- the still-open reply streams of a session as replayable entries.
 *
 * Sent on a delta replay too, whatever the client's cursor: the client dedups a
 * reply it already holds by id, completes one it holds only the start of (#8444's
 * `completeHeldResponseStream`, which also refills deltas missed in a dropped
 * connection), and keeps one that has run ahead of the snapshot. A cursor filter
 * would not be a sound "did the client see this stream start" test anyway: live
 * frames carry no `historySeq`, so a cursor says nothing about a stream's start.
 *
 * The entries carry no `_seq`, so a client advances no cursor off them, and no
 * field the stream's own completed entry lacks: when the stream closes, the
 * recorded entry has the same `messageId`, so a client that kept this one dedups.
 */
function pendingStreamEntries(sessionManager, sessionId) {
  if (typeof sessionManager.getPendingResponseStreams !== 'function') return []
  const streams = sessionManager.getPendingResponseStreams(sessionId)
  const now = Date.now()
  return streams.map((s) => ({
    startSeq: s.startSeq,
    truncated: s.truncated === true,
    entry: {
      type: 'message',
      messageType: 'response',
      content: s.content,
      messageId: s.messageId,
      // #9024: where tool calls have interrupted it so far, as the closing entry will say.
      ...(s.splits?.length ? { splits: s.splits } : {}),
      timestamp: now,
    },
  }))
}

/**
 * Put each pending-stream entry before the first recorded entry that came after
 * its stream opened (the end, when none did). Returns a new array; `entries` is
 * the ring buffer's own and is not touched.
 */
function spliceInPendingStreams(entries, pending) {
  const out = entries.slice()
  // Latest-opened first, so an earlier splice never shifts the index a later one
  // was computed for.
  const ordered = [...pending].sort((a, b) => b.startSeq - a.startSeq)
  for (const { startSeq, entry } of ordered) {
    let at = out.findIndex((e) => typeof e._seq === 'number' && e._seq >= startSeq)
    if (at === -1) at = out.length
    out.splice(at, 0, entry)
  }
  return out
}

/**
 * Flush queued post-auth messages to a client through the shared chunk +
 * back-pressure loop.
 *
 * #7485 — this was the last hand-copied instance of that loop: its own
 * `CHUNK_SIZE = 20` four lines from `REPLAY_CHUNK_SIZE`, its own readyState
 * exit, its own chunk-entry gate, its own mid-chunk break and its own
 * scheduling gate, all maintained in parallel since #4845. What kept it
 * separate is the queue state it owns on top of the loop, and each piece maps
 * onto one of the hooks `sendChunkedWithBackpressure` now takes:
 *
 *  - `_flushing` is the gate ws-client-sender.js reads. It must be TRUE
 *    whenever this flush is parked, so a concurrent `send` lands in
 *    `_flushOverflow` behind the queued messages instead of overtaking them,
 *    and FALSE while a chunk is actually being written — which is exactly
 *    onPause / onResume.
 *  - a socket that leaves OPEN mid-flush must drop BOTH `_flushing` (or every
 *    later send is swallowed by a gate nothing will ever release) and
 *    `_flushOverflow` (nothing will drain it) — onAbort.
 *  - the terminal branch recurses into whatever arrived while we were parked,
 *    rather than sending an end frame — onDone.
 */
export function flushPostAuthQueue(ctx, ws, queue) {
  const { clients, send } = ctx
  const client = clients.get(ws)
  if (client) client._flushing = true
  sendChunkedWithBackpressure(ws, queue, {
    // #9924: the queued frames were sent (in order) before anything replayed now,
    // so they go first in the socket's replay lane.
    priority: REPLAY_LANE_PRIORITY.flush,
    emit: (message) => send(ws, message),
    onPause: () => { if (client) client._flushing = true },
    onResume: () => { if (client) client._flushing = false },
    onAbort: () => {
      if (client) {
        client._flushing = false
        client._flushOverflow = null
      }
    },
    onDone: () => {
      if (client?._flushOverflow?.length) {
        const overflow = client._flushOverflow
        client._flushOverflow = null
        flushPostAuthQueue(ctx, ws, overflow)
      }
    },
  })
}
