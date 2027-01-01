/**
 * Outgoing-message queue handlers (#5937, epic #5935 slice ②).
 *
 * Parsers + pure helpers for the per-session server-authoritative outgoing
 * queue mirrored from slice ①'s `message_queued` / `message_dequeued` events
 * (server `base-session.js` `_outgoingQueue`). The shared model is a per-session
 * `queuedMessages: QueuedSessionMessage[]` on BaseSessionState; these functions
 * compute the next array. State lookup + write stay at the call site (the
 * dispatch table / each client's message-handler), matching the rest of the
 * handler family.
 *
 * Lifecycle of one queued follow-up:
 *   1. Owner sends mid-turn → client OPTIMISTICALLY enqueues a `'pending'`
 *      entry (`enqueueOptimisticQueuedMessage`) keyed by its `clientMessageId`
 *      so the UI shows the queued bubble immediately.
 *   2. Server holds it and echoes `message_queued` → `handleMessageQueued`
 *      RECONCILES: the matching `'pending'` entry flips to `'confirmed'`
 *      (deduped by `clientMessageId`, never double-added); an entry arriving
 *      with no local optimistic copy is appended as `'confirmed'`.
 *   3. Turn completes → server flushes (or an interrupt cancels) → the server
 *      emits `message_dequeued` → `handleMessageDequeued` REMOVES the entry.
 *
 * Re-exported from ./index (the barrel) so the public surface is unchanged.
 */

import { inputAttempt, applyAttemptState } from '../input-attempt'
import type { ChatMessage, QueuedSessionMessage } from '../types'
import { isServerAssignedMessageId } from '../server-assigned-message-id'
import { resolveSessionId } from './_shared'
import { getReplayWindowDepth } from '../replay-reconcile'
import { isRefusedNotSent, type InputDeliveryMap, type InputDeliveryStatus } from '../input-delivery'

/**
 * Subset of session-state the queue handlers read to reconcile a faked-fresh
 * optimistic turn (#6291). The client may OPTIMISTICALLY show a live "working"
 * turn (a `'thinking'` bubble + `streamingMessageId: 'pending'`) for a send it
 * judged would start a turn; when the server instead QUEUES that send, the
 * `message_queued` echo must atomically retire that optimistic turn as the entry
 * flips to confirmed-queued. Both clients' `BaseSessionState` carry these fields.
 */
export interface FakedFreshTurnState {
  streamingMessageId: string | null
  messages: ChatMessage[]
  /**
   * #6302 — the `clientMessageId` that OWNS the current 'pending' optimistic
   * turn (set by the client alongside `streamingMessageId: 'pending'`). The
   * reconcile fires ONLY when the incoming `message_queued`'s `clientMessageId`
   * matches this — so another client's broadcast queued send (an id this client
   * doesn't own) can never retire this client's own optimistic turn.
   */
  pendingClientMessageId: string | null
}

/** Session subset {@link QueuedMessagesBuilder.rearmPendingTurn} reads (#10113). */
export interface RearmTurnState extends FakedFreshTurnState {
  queuedMessages: QueuedSessionMessage[]
}

/** The patch a faked-fresh-turn reconcile produces (omitted fields are unchanged). */
export interface FakedFreshTurnPatch {
  streamingMessageId?: string | null
  messages?: ChatMessage[]
  /** #6302 — null the pending-turn owner when the optimistic turn is retired. */
  pendingClientMessageId?: string | null
  /**
   * #10113 — set by the `message_queued` reconcile when it retired this client's own
   * pending turn: the id of the queue entry that then waits for the CLI to start.
   * The dispatcher marks that entry `awaitingTurnStart`.
   */
  retiredForQueuedId?: string
}

/**
 * Builder result for the queue handlers, mirroring `SessionInterventionBuilder`
 * (#4653): the next array is computed from the session's CURRENT one, so the
 * call site supplies it via `applyTo`. Returning `current` unchanged (referential
 * equality) lets React skip a re-render.
 */
export interface QueuedMessagesBuilder {
  /** Session the patch targets (active-session fallback applied). */
  sessionId: string | null
  /** Apply against the session's current queue; returns the next queue patch. */
  applyTo: (current: QueuedSessionMessage[]) => { queuedMessages: QueuedSessionMessage[] }
  /**
   * #6291 — reconcile a client-faked optimistic "working" turn in the SAME state
   * update that confirms this queued entry. Only `handleMessageQueued` populates
   * this. Given the session's current `{ streamingMessageId, messages }`, returns
   * a patch that clears the `'pending'` streamingMessageId and strips the
   * optimistic `'thinking'` bubble when this `message_queued` corresponds to that
   * optimistic turn; returns `null` (no patch) otherwise so the spinner→badge
   * swap happens in one step immediately rather than after the client's 5s
   * stream-stall safety net.
   */
  reconcileFakedFreshTurn?: (state: FakedFreshTurnState) => FakedFreshTurnPatch | null
  /**
   * #10113 — only `handleMessageDequeued` populates this, and only for `reason: 'flush'`
   * with an id. When the flushed entry carries `awaitingTurnStart` (this client's own send
   * whose faked turn the queue echo retired) and nothing is streaming, the CLI is starting
   * but silent: re-arm the pending-turn indicator (the 'thinking' bubble and
   * `streamingMessageId: 'pending'`, owned by that id) until `stream_start`, a result, an
   * error or a Stop clears it as it does any faked turn. `queue` is the queue BEFORE
   * `applyTo` removes the entry. Returns null (no change) otherwise.
   */
  rearmPendingTurn?: (state: RearmTurnState) => FakedFreshTurnPatch | null
  /**
   * #9795 — `message_dequeued{interrupted}`: the follow-up's input-delivery record is
   * cancelled, so a retry after a reconnect cannot send a discarded message.
   */
  cancelDeliveryFor?: string
  /**
   * #9795 — the snapshot's `notSentClientMessageIds`: marks held bubbles the daemon's
   * history says were not sent, and adds the one notice. Returns the same array when
   * nothing changes. The optional queue is the pre-removal queue (including the
   * local Stop stash), so stored daemon origin survives removal.
   */
  reconcileMessages?: (messages: ChatMessage[], queue?: readonly QueuedSessionMessage[]) => ChatMessage[]
  /**
   * #9825 — only `handleOutgoingQueueSnapshot` populates this. Given the queue AFTER
   * `applyTo` and the transcript AFTER the marks above, returns the queue with an entry
   * restored for every listed follow-up the page holds a bubble for but no entry (a
   * rebuilt transcript replays the bubble; nothing replays the queue). Returns the same
   * array when neither restoration nor ordering changes it.
   */
  restoreQueued?: (queue: QueuedSessionMessage[], messages: readonly ChatMessage[]) => QueuedSessionMessage[]
  /**
   * #9069 — only `handleMessageDequeued` populates this, and only for
   * `reason: 'interrupted'`. Given the session's state BEFORE `applyTo` removes
   * the entry, returns the patch that records the follow-up as "not sent" in a
   * single coalesced system notice, or null when nothing changes.
   */
  discardNotice?: (state: DiscardNoticeState, now: number) => DiscardNoticePatch | null
}

/** Session subset the discard-notice builder reads (both clients carry these). */
export interface DiscardNoticeState {
  queuedMessages: QueuedSessionMessage[]
  interruptedQueued: QueuedSessionMessage[]
  messages: ChatMessage[]
}

/** The patch a discard notice produces. */
export interface DiscardNoticePatch {
  messages: ChatMessage[]
  interruptedQueued: QueuedSessionMessage[]
}

/**
 * Read a well-formed, non-empty string field, else undefined. Deliberately
 * NOT `_shared`'s `parseStringField` (which trims + returns null): a
 * `clientMessageId` must not be trimmed, and `undefined` (not `null`) matches
 * the optional `QueuedSessionMessage.clientMessageId?` type so the field is
 * simply absent when unset rather than explicitly null.
 */
function optionalString(msg: Record<string, unknown>, key: string): string | undefined {
  const v = msg[key]
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

/** Read a finite numeric field, else undefined. */
function optionalNumber(msg: Record<string, unknown>, key: string): number | undefined {
  const v = msg[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/**
 * #5950 — defense-in-depth orphan-badge safety net. The server stamps every
 * `message_queued` / `message_dequeued` with the AUTHORITATIVE post-event
 * `queueLength`. If a `message_dequeued` is ever lost (a dropped frame, or a
 * server edge that flushes without emitting), a stale entry would otherwise keep
 * its "Queued" badge until a reconnect re-syncs. Reconciling against the
 * server's count on every queue event self-heals that orphan on the next queue
 * activity.
 *
 * STATUS-AWARE — this is load-bearing. Only `'confirmed'` entries correspond to
 * messages the server is actually holding (and thus counted in `queueLength`).
 * Optimistic `'pending'` entries (added synchronously on send, before their
 * `message_queued` round-trips) are NOT yet server-acknowledged, so they
 * legitimately make the local queue longer than `queueLength` and must NEVER be
 * trimmed — they resolve via their own `message_queued` confirmation. A blind
 * length trim would, on two fast queued sends, drop the just-confirmed entry
 * while keeping an unconfirmed one (a normal-path data-loss bug, no dropped
 * frame required). So we reconcile the CONFIRMED count only.
 *
 * Behaviour:
 *   - confirmed-count <= target → no-op (returns `current`, referential — React
 *     skips the re-render). Also covers "local SHORTER than server": we never
 *     PAD, since a missing confirmed entry's text was never seen.
 *   - confirmed-count > target → drop the oldest (FIFO-head) CONFIRMED orphans
 *     until the confirmed count equals `target`, preserving every pending entry
 *     and overall order.
 *   - non-finite/absent `queueLength` (older server) → returns `current`.
 *
 * FIFO-head trim is exact for the dominant case (a dropped flush retires the
 * front of the queue, so the orphan IS the oldest confirmed entry). A dropped
 * dequeue for a mid-queue `cancel_queued` of a confirmed entry is the only case
 * where head-trim could drop a different still-valid confirmed entry; that
 * compound failure is vanishingly unlikely, keeps the correct NUMBER of bubbles,
 * and is resolved by the `outgoing_queue_snapshot` a reconnect delivers
 * (`handleOutgoingQueueSnapshot`, #9734).
 */
export function reconcileQueueLength(
  current: QueuedSessionMessage[],
  serverQueueLength: number | undefined,
  protect?: QueuedSessionMessage,
): QueuedSessionMessage[] {
  if (typeof serverQueueLength !== 'number' || !Number.isFinite(serverQueueLength)) {
    return current
  }
  const target = Math.max(0, Math.floor(serverQueueLength))
  const confirmedCount = current.reduce((n, m) => (m.status === 'confirmed' ? n + 1 : n), 0)
  if (confirmedCount <= target) return current
  // Drop the oldest confirmed orphans (filter walks head→tail) until the
  // confirmed count matches the server's; pending entries always survive.
  // #10105: `protect` (an entry the server just put back at the FRONT) is never the one
  // trimmed: the head is otherwise the oldest orphan, and here it is the newest arrival.
  let toDrop = confirmedCount - target
  return current.filter((m) => {
    if (toDrop > 0 && m.status === 'confirmed' && m !== protect) {
      toDrop--
      return false
    }
    return true
  })
}

/**
 * #5937 — optimistic local enqueue for the send-while-busy path (called by a
 * client's send action, NOT a wire handler). Appends a `'pending'` entry so the
 * queued bubble renders immediately, before the server's `message_queued`
 * confirmation round-trips. Deduped by `clientMessageId`: a repeat call for an
 * id already present returns `current` unchanged (referential equality), so a
 * double-fire can't insert two bubbles for one send. An entry WITHOUT a
 * `clientMessageId` cannot be deduped/reconciled later, so it is always
 * appended — callers should pass an id whenever they have one.
 */
export function enqueueOptimisticQueuedMessage(
  current: QueuedSessionMessage[],
  entry: { clientMessageId?: string; text: string; queuedAt: number; busyReasonSetToTurn?: boolean },
): QueuedSessionMessage[] {
  if (entry.clientMessageId && current.some((m) => m.clientMessageId === entry.clientMessageId)) {
    return current
  }
  return [
    ...current,
    {
      clientMessageId: entry.clientMessageId,
      text: entry.text,
      queuedAt: entry.queuedAt,
      status: 'pending',
      ...(entry.busyReasonSetToTurn === true ? { busyReasonSetToTurn: true as const } : {}),
    },
  ]
}

/**
 * #9912: the daemon reported a turn running on the session (`agent_busy`, or a
 * snapshot whose `busyReason` is `'turn'`). A `'turn'` this client wrote for a
 * queued send is no longer only its own guess, so no later "not dispatched"
 * acknowledgement may put the reason back: drop every entry's
 * `busyReasonSetToTurn` mark. Returns `current` unchanged (referential
 * equality) when no entry carries the mark.
 */
export function clearBusyReasonTurnMarks(
  current: QueuedSessionMessage[] | undefined,
): QueuedSessionMessage[] | undefined {
  if (!current || !current.some((m) => m.busyReasonSetToTurn === true)) return current
  return current.map((m) => {
    if (m.busyReasonSetToTurn !== true) return m
    const { busyReasonSetToTurn: _cleared, ...rest } = m
    return rest
  })
}

/** Id prefix of the "Not sent" system notice (#9069). */
export const QUEUE_DISCARD_NOTICE_ID_PREFIX = 'queue-discarded-'
/** Dequeues for one Stop arrive in a burst; later than this starts a new notice. */
const DISCARD_NOTICE_COALESCE_MS = 5000
const DISCARD_PREVIEW_MAX = 60
/** Cap on the locally-cleared stash, in case a server never confirms a Stop. */
const INTERRUPTED_STASH_MAX = 50

/** True for the "Not sent" notice a Stop leaves in the transcript (#9069). */
export function isDiscardNotice(m: ChatMessage): boolean {
  return m.type === 'system' && (m.discardedFollowUps !== undefined || m.id.startsWith(QUEUE_DISCARD_NOTICE_ID_PREFIX))
}

/** Single-line, ~60-char preview of a queued message for the notice (cut by code point). */
export function previewQueuedText(text: string | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return '(attachment)'
  const points = Array.from(flat)
  return points.length > DISCARD_PREVIEW_MAX ? `${points.slice(0, DISCARD_PREVIEW_MAX - 1).join('').trimEnd()}…` : flat
}

/**
 * Notice wording: the follow-ups were NOT sent. A Stop says so; #9793: a follow-up the
 * daemon dropped because the agent exited or failed to start says the session could not
 * send it. That wording deliberately omits the cause; the daemon's own error row carries it.
 */
export function buildDiscardNoticeContent(items: { preview: string }[], cause: string = NOT_SENT_INTERRUPTED): string {
  const n = items.length
  const list = items.map((i) => `\u201c${i.preview}\u201d`).join(', ')
  const what = `${n} queued message${n === 1 ? '' : 's'}`
  if (cause === NOT_SENT_DAEMON_RESTARTED) return `Not sent \u2014 the daemon restarted before ${what} could be sent: ${list}`
  return cause === NOT_SENT_START_FAILED
    ? `Not sent \u2014 the session could not send ${what}: ${list}`
    : `Not sent \u2014 Stop discarded ${what}: ${list}`
}

/** Id prefix of a notice rebuilt after a replay from the discarded follow-ups it holds (#9795). */
export const REPLAYED_DISCARD_NOTICE_ID_PREFIX = `${QUEUE_DISCARD_NOTICE_ID_PREFIX}replayed-`

/** True when a "Not sent" notice in `messages` already names the follow-up `id`. */
export function hasDiscardNoticeFor(messages: readonly ChatMessage[], id: string): boolean {
  return messages.some((m) => isDiscardNotice(m) && m.discardedFollowUps?.some((item) => item.id === id))
}

/** The reason a Stop gives for a follow-up it discarded (#9795). */
export const NOT_SENT_INTERRUPTED = 'interrupted'

/**
 * #9824 — the reasons for a follow-up the daemon dropped without a Stop and without the
 * person asking: its turn failed to start, or its admission was refused. The bubble reads
 * "Not sent" and no "Stop discarded" notice names it. (A follow-up the person cancelled or
 * edited by hand is REMOVED, not marked: see {@link removeFollowUpBubble}.)
 */
export const NOT_SENT_START_FAILED = 'start_failed'
/** #9844 — the mark for a message the daemon refused in its `input_ack` (not retry-safe). */
export const NOT_SENT_REFUSED = 'refused'
/**
 * #10063 — the mark for a follow-up that was still queued when the daemon restarted. It reads
 * "Not sent" like a start failure but says so in its own words. An older client reads it as
 * any other reason (not sent, worded as a Stop's discard); nothing is rejected.
 */
export const NOT_SENT_DAEMON_RESTARTED = 'daemon_restarted'
const NOT_SENT_WITHOUT_STOP = new Set<string>([NOT_SENT_START_FAILED, NOT_SENT_REFUSED, NOT_SENT_DAEMON_RESTARTED])
/** The dropped reasons that get a notice of their own (a refusal is marked only). */
const NOT_SENT_NOTICE_CAUSES = new Set<string>([NOT_SENT_START_FAILED, NOT_SENT_DAEMON_RESTARTED])

/** The mark for a `cancelled` frame: the daemon's own word when it dropped the follow-up, else null (the person's cancel). */
function droppedReasonOf(value: unknown): string | null {
  return typeof value === 'string' && NOT_SENT_WITHOUT_STOP.has(value) ? value : null
}

/**
 * #9824 — remove the user bubble held for a follow-up the person cancelled or edited by
 * hand. Only a bubble that is not already marked: one a Stop discarded stays, marked.
 * Returns `messages` itself when there is no such bubble.
 */
export function removeFollowUpBubble(messages: ChatMessage[], id: string | undefined): ChatMessage[] {
  if (id === undefined) return messages
  const at = messages.findIndex((m) => m.type === 'user_input' && m.id === id && m.notSent === undefined)
  return at === -1 ? messages : [...messages.slice(0, at), ...messages.slice(at + 1)]
}

/** True when `reason` is a follow-up that left without a Stop (so no Stop notice names it). */
export function isNotSentWithoutStop(reason: string | undefined): boolean {
  return reason !== undefined && NOT_SENT_WITHOUT_STOP.has(reason)
}

/**
 * #9795 — mark the user bubble held for a follow-up that never reached the provider (a
 * Stop discarded it, #9824: or it was cancelled, its start failed, it was refused). The
 * bubble keeps its whole text and says it was not sent. Returns `messages` itself when
 * there is no such bubble or it is already marked, and never adds or removes a message.
 */
export function markFollowUpNotSent(
  messages: ChatMessage[],
  id: string | undefined,
  reason: string = NOT_SENT_INTERRUPTED,
  attempt?: number,
): ChatMessage[] {
  if (id === undefined) return messages
  const at = messages.findIndex((m) => m.type === 'user_input' && m.id === id)
  if (at === -1) return messages
  if (messages[at]!.attempt === undefined && messages[at]!.notSent !== undefined) return messages
  if (attempt !== undefined) {
    const updated = applyAttemptState(messages[at]!, attempt, reason)
    return updated === messages[at] ? messages : messages.map((m, i) => i === at ? updated : m)
  }
  if (messages[at]!.notSent !== undefined) return messages
  return messages.map((m, i) => (i === at ? { ...m, notSent: reason } : m))
}

/**
 * #9972 / #10004 — restore refused bubbles after a history replay. `previous` is the
 * pre-rebuild prefix (or the current list for a delta), without newly replayed rows.
 * Anchor missing bubbles by stable id: after the nearest earlier survivor, otherwise
 * before the first later survivor, otherwise append. Shared anchors retain old order.
 * ChatMessage.id holds the wire messageId / optimistic clientMessageId in both clients.
 * Returns `messages` itself when nothing changes; neither input is mutated.
 */
export function restoreRefusedNotSent(
  messages: ChatMessage[],
  previous: readonly ChatMessage[],
  deliveries: InputDeliveryMap | undefined,
): ChatMessage[] {
  const evidence = new Map<string, ChatMessage>()
  for (const m of previous) if (m.type === 'user_input' && m.attempt !== undefined) evidence.set(m.id, m)
  for (const [id, record] of Object.entries(deliveries ?? {})) {
    if (record.attempt === undefined) continue
    const held = evidence.get(id)
    const base = held ?? { id, type: 'user_input' as const, content: '', timestamp: 0 }
    evidence.set(id, applyAttemptState(base, record.attempt, isRefusedNotSent(record) ? NOT_SENT_REFUSED : undefined))
  }
  let attemptChanged = false
  const reconciled = messages.map((m) => {
    if (m.type !== 'user_input') return m
    const known = evidence.get(m.id)
    if (!known || known.attempt === undefined) return m
    // Keep explicit legacy history and fence delayed positive acks at the known attempt.
    if (m.attempt === undefined && m.notSent !== undefined) {
      attemptChanged = true
      return { ...m, attempt: known.attempt }
    }
    const updated = applyAttemptState(m, known.attempt, known.notSent)
    if (updated !== m) attemptChanged = true
    return updated
  })
  if (attemptChanged) messages = reconciled
  const refusalAttempts = new Map<string, number>()
  for (const m of previous) {
    if (m.type === 'user_input' && m.notSent === NOT_SENT_REFUSED) refusalAttempts.set(m.id, m.attempt ?? 0)
  }
  for (const [id, record] of Object.entries(deliveries ?? {})) {
    if (isRefusedNotSent(record)) refusalAttempts.set(id, Math.max(refusalAttempts.get(id) ?? 0, record.attempt ?? 0))
  }
  const refused = new Set(refusalAttempts.keys())
  if (refused.size === 0) return messages
  let changed = false
  const marked = messages.map((m) => {
    if (m.type !== 'user_input' || !refused.has(m.id)) return m
    // Explicit daemon state wins. Otherwise retain the client's refusal: input-handlers.js
    // records queued input before it can be refused on dequeue, so history presence alone
    // does not prove dispatch. An existing persisted refusal supplies the same evidence.
    if (m.notSent !== undefined) return m
    // Known admission evidence supersedes only strictly older refusals.
    const refusalAttempt = refusalAttempts.get(m.id) ?? 0
    if (m.attempt !== undefined && m.attempt > refusalAttempt) return m
    changed = true
    return { ...m, notSent: NOT_SENT_REFUSED }
  })
  const positions = new Map(marked.map((m, i) => [m.id, i]))
  const present = new Set(positions.keys())
  // Precompute the first later survivor so a missing prefix stays linear in history size.
  const later: (number | undefined)[] = new Array(previous.length)
  let next: number | undefined
  for (let i = previous.length - 1; i >= 0; i--) {
    later[i] = next
    next = positions.get(previous[i]!.id) ?? next
  }
  const insertions = new Map<number, ChatMessage[]>()
  let earlier: number | undefined
  for (let i = 0; i < previous.length; i++) {
    const m = previous[i]!
    earlier = positions.get(m.id) ?? earlier
    if (m.type !== 'user_input' || !refused.has(m.id) || present.has(m.id)) continue
    present.add(m.id)
    const at = earlier !== undefined ? earlier + 1 : later[i] ?? marked.length
    const bucket = insertions.get(at) ?? []
    bucket.push(m.notSent === NOT_SENT_REFUSED ? m : { ...m, notSent: m.notSent ?? NOT_SENT_REFUSED })
    insertions.set(at, bucket)
  }
  if (insertions.size === 0) return changed ? marked : messages
  const restored: ChatMessage[] = []
  for (let i = 0; i <= marked.length; i++) {
    for (const m of insertions.get(i) ?? []) restored.push(m)
    if (i < marked.length) restored.push(marked[i]!)
  }
  return restored
}

/**
 * #9795 — the newest user message that WAS sent. A follow-up a Stop discarded is skipped:
 * a retry or "resend the last message" must never send it as if it were the last thing
 * the person said. Returns undefined when there is none.
 */
export function lastSentUserInput<T extends { type: string; notSent?: string }>(messages: readonly T[]): T | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.type === 'user_input' && m.notSent === undefined) return m
  }
  return undefined
}

/**
 * #9795 — once a replay is over, give each Stop whose follow-ups the history marks as
 * not sent its one "Not sent" notice, worded and previewed like the live one. The
 * replayed bubbles carry the mark; a notice that already names a follow-up (the live one,
 * an earlier settle) is not repeated, so this is idempotent. #9793: a `start_failed` bubble
 * gets a notice of its own ("the session could not send ..."), apart from a Stop's; a
 * refused one, and one marked only from a snapshot's dropped ids, get none.
 *
 * Known limits (cosmetic, no message is ever lost or named twice): the grouping can
 * differ from the live page in three cases. A follow-up cancelled on its own between two
 * that a later Stop discards splits that Stop into two notices; two Stops with no ordinary
 * message between them share one notice; and one Stop whose messages arrive in two replay
 * windows gets one notice per window.
 *
 * A Stop's discarded follow-ups all belong to the turn that was running, and a later Stop
 * needs a new turn, which starts with an unmarked user message: so the unnamed marked
 * bubbles between two such messages form one group. Its notice sits directly after the
 * group's last bubble. Returns null when nothing changes.
 */
export function settleReplayedDiscardNotices(messages: readonly ChatMessage[]): ChatMessage[] | null {
  // Old history could persist daemon wakes as user messages. Retire those held copies
  // before grouping notices, including copies loaded before this client updated.
  const visible = messages.filter((m) => !(m.type === 'user_input' && isServerAssignedMessageId(m.id)))
  const removedDaemon = visible.length !== messages.length
  messages = visible
  // #9793: a follow-up the daemon dropped because its turn failed to start gets a notice of
  // its own, kept apart from a Stop's, over the same unmarked-message boundaries.
  type Group = { cause: string; bubbles: ChatMessage[] }
  const groups: Group[] = []
  let open = new Map<string, Group>()
  for (const m of messages) {
    if (m.type !== 'user_input') continue
    if (m.notSent === undefined) {
      open = new Map()
      continue
    }
    // #9824: a follow-up that was refused was not a Stop's discard: its bubble says "Not
    // sent" and no notice names it. It neither joins a group nor ends one: a later Stop
    // needs a new turn, which starts unmarked.
    if (isNotSentWithoutStop(m.notSent) && !NOT_SENT_NOTICE_CAUSES.has(m.notSent as string)) continue
    // The snapshot's dropped ids mix refused and start_failed, so a bubble it marked cannot
    // be told apart: it keeps its mark and gets no notice (the live frame and a replay can tell).
    if (m.notSentUnattributed === true) continue
    if (hasDiscardNoticeFor(messages, m.id)) continue
    const cause = NOT_SENT_NOTICE_CAUSES.has(m.notSent as string) ? (m.notSent as string) : NOT_SENT_INTERRUPTED
    let group = open.get(cause)
    if (!group) {
      group = { cause, bubbles: [] }
      open.set(cause, group)
      groups.push(group)
    }
    group.bubbles.push(m)
  }
  if (groups.length === 0) return removedDaemon ? visible : null
  const after = new Map<ChatMessage, ChatMessage[]>()
  for (const { cause, bubbles: g } of groups) {
    const items = g.map((m) => ({ id: m.id, preview: previewQueuedText(m.content) }))
    const last = g[g.length - 1]!
    const notice: ChatMessage = {
      id: `${REPLAYED_DISCARD_NOTICE_ID_PREFIX}${g[0]!.id}`,
      type: 'system',
      content: buildDiscardNoticeContent(items, cause),
      timestamp: last.timestamp,
      discardedFollowUps: items,
      discardedLastAt: last.timestamp,
      ...(cause !== NOT_SENT_INTERRUPTED ? { discardedCause: cause } : {}),
    }
    after.set(last, [...(after.get(last) ?? []), notice])
  }
  const out: ChatMessage[] = []
  for (const m of messages) {
    out.push(m)
    const notices = after.get(m)
    if (notices) out.push(...notices)
  }
  return out
}

/**
 * The replay-end hook both clients call (after the swap, beside the reply layout):
 * settles the notices unless another replay window of the session is still open (its
 * entries may not have arrived; the last end does it). Returns the new messages or null.
 */
export function settleReplayedDiscardNoticesAtReplayEnd(
  sessionId: string | null | undefined,
  messages: readonly ChatMessage[],
): ChatMessage[] | null {
  if (getReplayWindowDepth(sessionId) > 0) return null
  return settleReplayedDiscardNotices(messages)
}

/**
 * #9069 — remember what a local Stop cleared, so the server's per-item
 * `message_dequeued{interrupted}` (which carries no text) can still name it.
 * Called by each client's `sendInterrupt` alongside the optimistic clear. A
 * fresh Stop REPLACES the stash: entries an earlier Stop left unconfirmed are
 * stale and must not be attributed to this one.
 */
export function stashClearedQueue(
  _stash: QueuedSessionMessage[] | undefined,
  cleared: QueuedSessionMessage[],
): QueuedSessionMessage[] {
  return cleared.slice(-INTERRUPTED_STASH_MAX)
}

/**
 * #9069 — build the discard-notice step for one `interrupted` dequeue. The text
 * comes from the live queue (another client pressed Stop) or the local-clear
 * stash (this client did). An existing notice is extended only while it is still
 * the transcript tail (a later user/response message means a new Stop) and its
 * last extension was at most COALESCE_MS ago (the window slides, so one Stop's
 * slow burst stays one notice).
 */
function buildDiscardNotice(clientMessageId: string | undefined, cause: string = NOT_SENT_INTERRUPTED, origin?: 'daemon' | 'user', attempt?: number) {
  return (state: DiscardNoticeState, now: number): DiscardNoticePatch | null => {
    const known = state.messages.find((m) => m.id === clientMessageId && m.type === 'user_input')?.attempt
    if (known !== undefined && (attempt === undefined || attempt < known)) return null
    // A dequeue with no id (FIFO head) is only meaningful against the live
    // queue; the stash is keyed by id and must never be consumed positionally.
    const live =
      clientMessageId === undefined
        ? state.queuedMessages[0]
        : state.queuedMessages.find((m) => m.clientMessageId === clientMessageId)
    const stashed =
      live || clientMessageId === undefined
        ? undefined
        : state.interruptedQueued.find((m) => m.clientMessageId === clientMessageId)
    const entry = live ?? stashed
    if (origin === 'daemon' || entry?.origin === 'daemon' || isServerAssignedMessageId(clientMessageId ?? entry?.clientMessageId)) return null
    const stash = stashed ? state.interruptedQueued.filter((m) => m !== stashed) : state.interruptedQueued
    // #9795: a notice rebuilt from the daemon's history may already name this follow-up
    // (the replay arrives before the queue snapshot that reports the same Stop). It is
    // never named twice; only the entry's leftovers are cleared.
    if (clientMessageId !== undefined && hasDiscardNoticeFor(state.messages, clientMessageId)) {
      const messages = markFollowUpNotSent(state.messages, clientMessageId, cause, attempt)
      return messages === state.messages && stash === state.interruptedQueued ? null : { messages, interruptedQueued: stash }
    }
    // #9793: a page that holds the bubble but not the queue entry (a rebuilt transcript)
    // still names the text; the Stop path keeps its wording for an entry it cannot find.
    const held =
      entry === undefined && cause !== NOT_SENT_INTERRUPTED && clientMessageId !== undefined
        ? state.messages.find((m) => m.type === 'user_input' && m.id === clientMessageId)
        : undefined
    const item = {
      id: clientMessageId,
      preview: entry ? previewQueuedText(entry.text) : held ? previewQueuedText(held.content) : '(text unavailable)',
    }

    let idx = -1
    for (let i = state.messages.length - 1; i >= 0; i--) {
      if (isDiscardNotice(state.messages[i]!)) {
        idx = i
        break
      }
    }
    const existing = idx === -1 ? undefined : state.messages[idx]
    // Only notices (and the Stop's own turn-outcome chip) may follow it.
    const atTail =
      idx !== -1 &&
      state.messages.slice(idx + 1).every((m) => isDiscardNotice(m) || (m.type === 'system' && m.turnOutcome !== undefined))
    // A Stop's notice and a "could not send" notice never merge: each says its own reason.
    const extend =
      existing !== undefined &&
      (existing.discardedCause ?? NOT_SENT_INTERRUPTED) === cause &&
      atTail &&
      now - (existing.discardedLastAt ?? existing.timestamp) <= DISCARD_NOTICE_COALESCE_MS
    const prior = extend ? (existing.discardedFollowUps ?? []) : []
    // A repeated frame for an id already listed must not add a second row.
    if (extend && item.id !== undefined && prior.some((p) => p.id === item.id)) return null
    const items = [...prior, item]
    const notice: ChatMessage = {
      id: extend ? existing.id : `${QUEUE_DISCARD_NOTICE_ID_PREFIX}${now}`,
      type: 'system',
      content: buildDiscardNoticeContent(items, cause),
      timestamp: extend ? existing.timestamp : now,
      discardedFollowUps: items,
      discardedLastAt: now,
      ...(cause !== NOT_SENT_INTERRUPTED ? { discardedCause: cause } : {}),
    }
    const placed = extend
      ? [...state.messages.slice(0, idx), notice, ...state.messages.slice(idx + 1)]
      : [...state.messages, notice]
    // #9795: the sender's own bubble keeps the whole text and is marked "Not sent", the
    // same as the bubble a rebuild of the transcript brings back.
    return { messages: markFollowUpNotSent(placed, clientMessageId, cause, attempt), interruptedQueued: stash }
  }
}

/**
 * #9955 — record that the person pressed Cancel on the entry (call it once the
 * `cancel_queued` frame has gone out). The entry stays; the daemon's answer settles
 * it. A snapshot that does not list a marked entry removes it even while it is
 * still `'pending'` (never acknowledged): the cancel travelled the same socket
 * after the send, so the daemon had seen the send before it answered. An entry
 * nobody cancelled keeps the in-flight protection. Returns `current` unchanged when
 * no entry matches or it is already marked.
 */
export function markQueuedCancelRequested(
  current: QueuedSessionMessage[],
  id: string,
): QueuedSessionMessage[] {
  const idx = current.findIndex((m) => m.clientMessageId === id)
  const hit = idx === -1 ? undefined : current[idx]
  if (!hit || hit.cancelRequested) return current
  const next = current.slice()
  next[idx] = { ...hit, cancelRequested: true }
  return next
}

let nextArmToken = 1

/**
 * #10113 — the ephemeral `'thinking'` placeholder a client arms for a pending turn, stamped with
 * a token distinct from every other arming. `fromFlush` marks one re-armed for a revived CLI start.
 */
export function makeThinkingPlaceholder(fromFlush = false): ChatMessage {
  return {
    id: 'thinking',
    type: 'thinking',
    content: '',
    timestamp: Date.now(),
    pendingArm: { token: nextArmToken++, ...(fromFlush ? { fromFlush: true as const } : {}) },
  }
}

/**
 * #10113 — may the send that armed `token` clear the pending turn on its safety-net timer? Not when
 * another arming (a flush re-arm) replaced its placeholder since. A placeholder that is gone, or
 * one without a token, keeps the old behaviour: the timer clears.
 */
export function isOwnArming(messages: readonly ChatMessage[], token: number | undefined): boolean {
  const current = messages.find((m) => m.id === 'thinking')?.pendingArm
  return current === undefined || token === undefined || current.token === token
}

/** An empty `'thinking'` placeholder: no content, no live reasoning stream. */
function isEmptyPlaceholder(m: ChatMessage): boolean {
  return m.id === 'thinking' && m.type === 'thinking' && !m.content && !m.thinkingStreaming
}

/** Session subset the pending-turn rule reads (#10113). */
export interface PendingTurnState {
  messages: ChatMessage[]
  streamingMessageId?: string | null
  pendingClientMessageId?: string | null
  inputDeliveries?: InputDeliveryMap
}

/**
 * #10113 — does this session hold a faked turn whose send the daemon has not yet acknowledged
 * as running? A terminal frame (`result`, `agent_idle`, `session_stopped`) that arrives before
 * that cannot be the send's own turn end: it belongs to the turn a Stop just ended (the daemon
 * emits `result`, `agent_idle` and `session_stopped` for it, and they can land after the new
 * send). Such a turn must survive them whole (placeholder, owner and `'pending'` stream id) so
 * the send's own `message_queued` echo can still retire and mark it. A turn re-armed for a revived
 * CLI start (`fromFlush`) is past that point, and so is a send the daemon acknowledged (any status
 * but `uncertain`, or ever `queued`: its echo has already come). With no acknowledgement ever
 * arriving (an older daemon) the turn is still bounded by `stream_start` and the send's own
 * safety-net timer: 5s in the dashboard, and in the app the server's stall window
 * (`streamStallTimeoutMs`, 300s by default), not 5s.
 */
export function holdsUnackedFakedTurn(ss: PendingTurnState): boolean {
  const owner = ss.pendingClientMessageId
  if (owner == null || ss.streamingMessageId !== 'pending') return false
  if (ss.messages.some((m) => m.id === 'thinking' && m.pendingArm?.fromFlush === true)) return false
  const record = ss.inputDeliveries?.[owner]
  // The daemon announces a queued send (`message_queued`) before it acknowledges it `queued`, so a
  // send that was ever acknowledged queued has been through its echo: it is past this rule.
  // #10324: a provider-correlated response start or result proved this send ran.
  if (record?.uncertainResolved === true) return false
  if (record?.wasQueued === true) return false
  return record === undefined || record.status === 'uncertain'
}

/**
 * #10113 — a turn ended (`result`, `agent_idle`) or a Stop was acknowledged (`session_stopped`;
 * on claude-sdk, claude-tui, Codex and ACP it is only an acknowledgement and the process stays
 * alive) with no `stream_start`: drop the empty placeholder the pending send left, clear its owner and
 * a leftover `'pending'` stream id, so no animated dots outlive the turn. A thinking bubble with
 * content is never touched. Returns null when there is nothing to clear, and always for a turn
 * {@link holdsUnackedFakedTurn} says is not yet over.
 */
export function retirePendingPlaceholder(
  ss: PendingTurnState,
): { messages?: ChatMessage[]; pendingClientMessageId?: null; streamingMessageId?: null } | null {
  if (holdsUnackedFakedTurn(ss)) return null
  const placeholder = ss.messages.find(isEmptyPlaceholder)
  const owned = ss.pendingClientMessageId != null
  if (!placeholder && !owned) return null
  const patch: { messages?: ChatMessage[]; pendingClientMessageId?: null; streamingMessageId?: null } = {}
  if (placeholder) patch.messages = ss.messages.filter((m) => !isEmptyPlaceholder(m))
  if (owned) patch.pendingClientMessageId = null
  if (ss.streamingMessageId === 'pending') patch.streamingMessageId = null
  return patch
}

/**
 * #10113 — mark the entry for `id` as waiting on the CLI to start (see
 * `QueuedSessionMessage.awaitingTurnStart`). Returns `current` when there is no such entry
 * or it is already marked.
 */
export function markAwaitingTurnStart(current: QueuedSessionMessage[], id: string): QueuedSessionMessage[] {
  const idx = current.findIndex((m) => m.clientMessageId === id)
  const hit = idx === -1 ? undefined : current[idx]
  if (!hit || hit.awaitingTurnStart === true) return current
  const next = current.slice()
  next[idx] = { ...hit, awaitingTurnStart: true }
  return next
}

/**
 * Whether a delivery record in this status makes its held follow-up this client's own. A `Record`
 * over every {@link InputDeliveryStatus}, so a status added later fails to compile until it is
 * classified here (a bare exclusion list would silently count it as own).
 */
const OWN_DELIVERY_STATUS: Record<InputDeliveryStatus, boolean> = {
  uncertain: true,
  accepted: true,
  queued: true,
  duplicate: true,
  rejected: false,
  expired: false,
  cancelled: false,
}

/**
 * #10121 — a stop is settling: every follow-up of this client's own that is still held waits for
 * the next turn to start, so mark it `awaitingTurnStart` as the queue echo does for a send that
 * revived a stopped session. This is how a send made while Stop was still settling (queued as an
 * ordinary follow-up, since the session still read busy) gets its working indicator at its flush.
 * Own means this client began a delivery for the id and the daemon has not refused, expired or
 * cancelled it (#10124: `accepted`, `queued`, `duplicate` and `uncertain` all count; a real daemon
 * acks a held send `queued`); another client's item has no such record. A follow-up queued behind a
 * turn that then ends normally is never marked. Called on `session_stopped` (an acknowledgement of
 * the Stop; on claude-sdk, claude-tui, Codex and ACP the process stays alive) and on a stop-settled
 * `result` (see {@link markOwnQueuedOnInterruptedResult}). It is idempotent, so a Stop that
 * produces both marks once. Follow-ups flush one at a time, so a second marked item re-arms the
 * indicator briefly after the first item's normal turn, until its own `stream_start`; that is
 * harmless, since the item is genuinely about to run. Returns `current` when nothing changes.
 */
export function markOwnQueuedAwaitingTurnStart(
  current: QueuedSessionMessage[] | undefined,
  deliveries: InputDeliveryMap | undefined,
): QueuedSessionMessage[] | undefined {
  if (!current || !deliveries) return current
  let next = current
  for (const entry of current) {
    const id = entry.clientMessageId
    if (id === undefined || entry.awaitingTurnStart === true) continue
    const status = deliveries[id]?.status
    if (status === undefined || !OWN_DELIVERY_STATUS[status]) continue
    next = markAwaitingTurnStart(next, id)
  }
  return next
}

/**
 * #10123 — the same mark for a Stop the daemon settled with its 5 s safety timer. A CLI child that
 * ignores SIGINT is abandoned and the turn is ended with `result{interrupted:true}` plus
 * `agent_idle`; the abandoned child's close is ignored, so no `session_stopped` follows, yet the
 * held follow-up is still flushed into a restarted CLI. The wire flags that result `interrupted`
 * (without `endedByStop`, which the timer path deliberately does not claim), so a live result
 * carrying either flag marks the client's own held follow-ups. The same marking also happens on
 * a stall or watchdog result, a crash, and an agent's own cancel: each ends the turn the same way
 * and the held follow-up is flushed into a restarted CLI, so the mark is intended and harmless.
 * A normal result, or a replayed one (history), never marks. Returns `current` when nothing
 * changes.
 */
export function markOwnQueuedOnInterruptedResult(
  msg: Record<string, unknown>,
  current: QueuedSessionMessage[] | undefined,
  deliveries: InputDeliveryMap | undefined,
): QueuedSessionMessage[] | undefined {
  if (msg.replayed === true || typeof msg.historySeq === 'number') return current
  if (msg.interrupted !== true && msg.endedByStop !== true) return current
  return markOwnQueuedAwaitingTurnStart(current, deliveries)
}

/**
 * #5937 — remove a queued entry by `clientMessageId`. Used by the dequeue
 * handler and available for a client-initiated cancel. Returns `current`
 * unchanged when no entry matches (so the patch is a no-op). When `id` is
 * undefined, removes the HEAD (the oldest entry) — the FIFO flush always retires
 * the front of the queue, so a `message_dequeued` that echoes no id still
 * removes the right item.
 */
export function removeQueuedMessage(
  current: QueuedSessionMessage[],
  id: string | undefined,
): QueuedSessionMessage[] {
  if (current.length === 0) return current
  if (id === undefined) {
    // #10105: an idless dequeue retires an idless entry. The head may be an id-bearing item
    // the server just put back at the front, which an idless departure must not remove.
    const idless = current.findIndex((m) => m.status === 'confirmed' && !m.clientMessageId)
    const at = idless === -1 ? 0 : idless
    return [...current.slice(0, at), ...current.slice(at + 1)]
  }
  const idx = current.findIndex((m) => m.clientMessageId === id)
  if (idx === -1) return current
  return [...current.slice(0, idx), ...current.slice(idx + 1)]
}

/**
 * Parse a `message_queued` event (wire shape
 * `{ sessionId, clientMessageId?, text, queueLength }` — see the server's
 * EventNormalizer) into a builder that RECONCILES the queued entry into the
 * target session's queue.
 *
 * `applyTo` semantics:
 *   - an existing entry with the same `clientMessageId` (the optimistic local
 *     copy) flips to `'confirmed'`, adopting the server's `text` (so a rewrite
 *     or normalization is reflected); it joins the end of the confirmed block.
 *   - otherwise the message joins the confirmed block ahead of pending entries (a send that
 *     never had a local optimistic entry — e.g. another of the owner's devices,
 *     or a client that didn't optimistically enqueue). An explicit server index or
 *     front position takes precedence; duplicate confirmations retain their order.
 *
 * Returns null when the payload is malformed (`text` missing/non-string) — the
 * caller leaves state untouched rather than inserting a blank bubble.
 */
export function handleMessageQueued(
  msg: Record<string, unknown>,
  activeSessionId: string | null,
): QueuedMessagesBuilder | null {
  const origin = isServerAssignedMessageId(msg.clientMessageId) || msg.origin === 'daemon' ? 'daemon' : msg.origin === 'user' ? 'user' : undefined
  const text = msg.text
  // Only the TYPE is guarded — an empty-string text is a valid queued entry
  // (attachment-only sends carry `text: ''` from the server; see the
  // QueuedSessionMessage doc). Do NOT tighten this to `!text`.
  if (typeof text !== 'string') return null
  const clientMessageId = optionalString(msg, 'clientMessageId')
  const queueLength = optionalNumber(msg, 'queueLength')
  // #10105: an already-dequeued item the server put back at the FRONT of its queue. Honoured only
  // for an item WITH an id: idless entries cannot be told apart, so an idless front frame keeps
  // the old behaviour and appends at the back. That keeps identity right (an idless dequeue
  // removes the first idless entry; none is lost or duplicated). The cost is display order only:
  // an idless re-queued item still shows at the back, as it did before this change.
  const atFront = msg.position === 'front' && clientMessageId !== undefined
  const explicitIndex = optionalNumber(msg, 'index') ?? optionalNumber(msg, 'position')
  const serverIndex = explicitIndex !== undefined && Number.isInteger(explicitIndex) && explicitIndex >= 0 ? explicitIndex : undefined
  const insertConfirmed = (current: QueuedSessionMessage[], entry: QueuedSessionMessage) => {
    const confirmed = current.filter((m) => m.status === 'confirmed')
    const pending = current.filter((m) => m.status !== 'confirmed')
    confirmed.splice(atFront ? 0 : serverIndex ?? confirmed.length, 0, entry)
    return [...confirmed, ...pending]
  }

  return {
    sessionId: resolveSessionId(msg, activeSessionId),
    // #6291 — when the client optimistically faked a fresh "working" turn for
    // this send (streamingMessageId === 'pending' + a 'thinking' bubble) but the
    // server queued it instead, retire that optimistic turn atomically as the
    // entry confirms. Without this the live turn evaporates and re-labels itself
    // "Queued" ~5s later when the client's stream-stall safety net fires, with no
    // user action. We key off the literal 'pending' sentinel the client writes
    // (it never sets streamingMessageId to a real clientMessageId before
    // stream_start), so this fires only for a faked-fresh turn — a genuinely live
    // turn carries a real stream id and is left untouched.
    //
    // #6302 — and ONLY for OUR OWN optimistic send: the reconcile fires only when
    // this `message_queued`'s clientMessageId matches the session's
    // `pendingClientMessageId` (the id that owns the 'pending' turn). In a
    // multi-client session another client's mid-turn send is broadcast as a
    // `message_queued` too; without this owner check that broadcast would clear
    // THIS client's pending turn early. A 'a user bubble with this id exists'
    // check is insufficient — mid-turn sends are echoed across clients, so this
    // client also holds bubbles for other clients' ids. When the queued send has
    // no clientMessageId at all (legacy/idless), it can't be correlated to any
    // owner, so it never retires a faked-fresh turn.
    reconcileFakedFreshTurn: ({ streamingMessageId, messages, pendingClientMessageId }) => {
      if (streamingMessageId !== 'pending') return null
      if (!clientMessageId || clientMessageId !== pendingClientMessageId) return null
      const patch: FakedFreshTurnPatch = {
        streamingMessageId: null,
        pendingClientMessageId: null,
        retiredForQueuedId: clientMessageId,
      }
      // Strip the optimistic 'thinking' bubble by its singleton id (matching the
      // canonical filterThinking in utils.ts) — NOT by type, which would also
      // delete real persisted thinking content that carries a non-'thinking' id.
      // Keep the array reference (and omit the field) when there's nothing to
      // remove so the dispatcher can elide a needless re-render.
      const stripped = messages.filter((m) => m.id !== 'thinking')
      if (stripped.length !== messages.length) patch.messages = stripped
      return patch
    },
    applyTo: (current) => {
      // #5950 — reconcile the result against the server's authoritative
      // queueLength so a leftover CONFIRMED orphan (from a dropped earlier
      // dequeue) is trimmed. Status-aware: optimistic pending entries are never
      // trimmed, so a 2nd fast send queued before the 1st confirms is safe. A
      // no-op (referential) when the confirmed count is already in sync.
      if (clientMessageId) {
        const idx = current.findIndex((m) => m.clientMessageId === clientMessageId)
        // `existing` is read off the index AND truthy-guarded so it narrows to a
        // defined QueuedSessionMessage under `noUncheckedIndexedAccess` (the
        // dashboard's stricter tsconfig) — `current[idx]` is `T | undefined`
        // there even after the `findIndex` check.
        const existing = idx === -1 ? undefined : current[idx]
        if (existing) {
          // Server positions address confirmed entries only, even in a mixed queue.
          const confirmedIndex = current.filter((m) => m.status === 'confirmed').indexOf(existing)
          // No-op (referential equality) when already confirmed with identical
          // text — a duplicate message_queued must not churn the array.
          if (existing.status === 'confirmed' && existing.text === text && (origin === undefined || existing.origin === origin) && !(atFront && confirmedIndex > 0) && (serverIndex === undefined || serverIndex === confirmedIndex)) {
            return { queuedMessages: reconcileQueueLength(current, queueLength, atFront ? existing : undefined) }
          }
          const entry: QueuedSessionMessage = { ...existing, text, ...(origin ? { origin } : {}), status: 'confirmed' }
          const remaining = current.filter((_, at) => at !== idx)
          const next = existing.status === 'pending' || atFront || serverIndex !== undefined
            ? insertConfirmed(remaining, entry)
            : current.map((m, at) => at === idx ? entry : m)
          return { queuedMessages: reconcileQueueLength(next, queueLength, atFront ? entry : undefined) }
        }
      }
      const entry: QueuedSessionMessage = {
        clientMessageId,
        ...(origin ? { origin } : {}),
        text,
        queuedAt: Date.now(),
        status: 'confirmed',
      }
      return {
        queuedMessages: reconcileQueueLength(insertConfirmed(current, entry), queueLength, atFront ? entry : undefined),
      }
    },
  }
}

/**
 * Parse a `message_dequeued` event (wire shape
 * `{ sessionId, clientMessageId?, queueLength, reason: 'flush' | 'interrupted' | 'cancelled' }`)
 * into a builder that REMOVES the dequeued entry. ALL exit reasons remove the
 * entry from the queue model — the handler is reason-agnostic: `'flush'` (the
 * message is now being sent — the normal user_input / stream path takes over
 * rendering it), `'interrupted'` (the whole queue was cancelled by a Stop), and
 * `'cancelled'` (#5943 — the owner cancelled this one entry via `cancel_queued`).
 * Removal is by `clientMessageId`, or FIFO head when the server echoed no id.
 *
 * Always returns a builder (no malformed-payload null) — a `message_dequeued`
 * with no id is the legitimate FIFO-head case, and an unknown id is a safe
 * no-op via {@link removeQueuedMessage}.
 */
export function handleMessageDequeued(
  msg: Record<string, unknown>,
  activeSessionId: string | null,
): QueuedMessagesBuilder {
  const clientMessageId = optionalString(msg, 'clientMessageId')
  const queueLength = optionalNumber(msg, 'queueLength')
  const origin = isServerAssignedMessageId(clientMessageId) || msg.origin === 'daemon' ? 'daemon' : undefined
  return {
    sessionId: resolveSessionId(msg, activeSessionId),
    // #10113 — a flush of this client's own send whose faked turn the queue echo retired.
    ...(msg.reason === 'flush' && clientMessageId !== undefined
      ? {
          rearmPendingTurn: ({ streamingMessageId, messages, queuedMessages }: RearmTurnState): FakedFreshTurnPatch | null => {
            // Something is already live (a real stream, or another pending turn): leave it.
            if (streamingMessageId !== null) return null
            const entry = queuedMessages.find((m) => m.clientMessageId === clientMessageId)
            if (entry?.awaitingTurnStart !== true) return null
            // The send's bubble must still be there and not marked "Not sent".
            const bubble = messages.find((m) => m.type === 'user_input' && m.id === clientMessageId)
            if (!bubble || bubble.notSent !== undefined) return null
            const thinking = makeThinkingPlaceholder(true)
            return {
              streamingMessageId: 'pending',
              pendingClientMessageId: clientMessageId,
              messages: [...messages.filter((m) => m.id !== 'thinking'), thinking],
            }
          },
        }
      : {}),
    // #9069 — only an interrupt (Stop) means "discarded, not sent".
    ...(msg.reason === 'interrupted' ? { discardNotice: buildDiscardNotice(clientMessageId, NOT_SENT_INTERRUPTED, origin, inputAttempt(msg.attempt)) } : {}),
    // #9793 — a `cancelled` frame the daemon sent because the agent exited or failed to start
    // names the follow-up in a notice too (a person's own cancel carries no reason: no notice).
    ...(msg.reason === 'cancelled' && droppedReasonOf(msg.notSentReason) === NOT_SENT_START_FAILED
      ? { discardNotice: buildDiscardNotice(clientMessageId, NOT_SENT_START_FAILED, origin, inputAttempt(msg.attempt)) }
      : {}),
    // #9795 — a discarded follow-up must never be re-sent by a delivery retry.
    ...(msg.reason === 'interrupted' && clientMessageId !== undefined ? { cancelDeliveryFor: clientMessageId } : {}),
    // #9824 — `cancelled` means the follow-up never reached the provider. When the daemon
    // dropped it (its start failed, its admission was refused) the frame says so and every
    // page marks the held bubble "Not sent". Otherwise it is the person's own cancel or
    // edit: every page removes the bubble when this frame arrives (the daemon never replays
    // it either), so the pressing page, a second page and a rebuild agree.
    ...(msg.reason === 'cancelled' && clientMessageId !== undefined
      ? {
          reconcileMessages: (messages: ChatMessage[], queue: readonly QueuedSessionMessage[] = []) => {
            if (origin === 'daemon' || queue.some((m) => m.clientMessageId === clientMessageId && m.origin === 'daemon')) return messages
            const heldAttempt = messages.find((m) => m.type === 'user_input' && m.id === clientMessageId)?.attempt
            const incomingAttempt = inputAttempt(msg.attempt)
            if (heldAttempt !== undefined && (incomingAttempt === undefined || incomingAttempt < heldAttempt)) return messages
            const dropped = droppedReasonOf(msg.notSentReason)
            return dropped !== null
              ? markFollowUpNotSent(messages, clientMessageId, dropped, inputAttempt(msg.attempt))
              : removeFollowUpBubble(messages, clientMessageId)
          },
        }
      : {}),
    // #5950 — after removing the dequeued entry, reconcile against the server's
    // authoritative queueLength so any leftover orphan (from a dropped earlier
    // dequeue) is trimmed too. Referential no-op when already in sync.
    applyTo: (current) => ({
      queuedMessages: reconcileQueueLength(removeQueuedMessage(current, clientMessageId), queueLength),
    }),
  }
}

/**
 * #6627 — reconcile the queued list against a turn-complete `result`'s
 * authoritative `queueLength`. `message_dequeued` self-heals only on queue events;
 * if that frame is dropped/late, a stale "Queued" bubble would otherwise persist
 * until the next queue event (or a reconnect). Stamping every `result` with the
 * server's queue length gives a self-heal point on every turn boundary.
 *
 * Returns null when the result carries no finite `queueLength` (older server), so
 * the caller skips the state write entirely. `reconcileQueueLength` only trims
 * CONFIRMED orphans down to the server's count — it never drops a `'pending'`
 * (unconfirmed) entry or a genuinely-still-queued message, so this is safe to run
 * on every result.
 */
export function handleResultQueueReconcile(
  msg: Record<string, unknown>,
  activeSessionId: string | null,
): QueuedMessagesBuilder | null {
  const queueLength = optionalNumber(msg, 'queueLength')
  if (queueLength === undefined) return null
  return {
    sessionId: resolveSessionId(msg, activeSessionId),
    applyTo: (current) => ({ queuedMessages: reconcileQueueLength(current, queueLength) }),
  }
}

const DEQUEUE_REASONS = ['flush', 'interrupted', 'cancelled'] as const
type DequeueReason = (typeof DEQUEUE_REASONS)[number]

/** The most ids a snapshot list carries, and the longest id (the protocol schema's bounds). */
const SNAPSHOT_QUEUED_IDS_MAX = 10
const SNAPSHOT_NOT_SENT_IDS_MAX = 100
const SNAPSHOT_ID_MAX_LENGTH = 128

/** Valid ids (1 to 128 characters) from a snapshot list, the first `max` of them; the rest is ignored. */
function parseSnapshotIds(raw: unknown, max: number): string[] | null {
  if (!Array.isArray(raw)) return null
  const ids: string[] = []
  for (const v of raw) {
    if (ids.length >= max) break
    if (typeof v === 'string' && v.length >= 1 && v.length <= SNAPSHOT_ID_MAX_LENGTH) ids.push(v)
  }
  return ids
}

/** #9981 — the snapshot's `droppedNotSent` as id -> reason; malformed entries and unknown reasons are skipped. */
function parseDroppedNotSent(value: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!Array.isArray(value)) return out
  for (const e of value.slice(0, SNAPSHOT_NOT_SENT_IDS_MAX) as unknown[]) {
    if (!e || typeof e !== 'object') continue
    const { clientMessageId, reason } = e as Record<string, unknown>
    if (typeof clientMessageId !== 'string' || clientMessageId.length === 0) continue
    if (reason !== NOT_SENT_START_FAILED && reason !== NOT_SENT_REFUSED && reason !== NOT_SENT_DAEMON_RESTARTED) continue
    out.set(clientMessageId, reason)
  }
  return out
}

/**
 * Order confirmed entries by the snapshot, keeping each unlisted entry ahead of
 * the next held listed entry it originally preceded. Restored entries have no
 * anchors; trailing unlisted entries and then pending sends follow in their order.
 */
function orderSnapshotQueue(
  current: QueuedSessionMessage[],
  listed: readonly string[],
  restored?: ReadonlyMap<string, QueuedSessionMessage>,
): QueuedSessionMessage[] {
  const listedIds = new Set(listed)
  const anchored = new Map<string, QueuedSessionMessage[]>()
  const pending: QueuedSessionMessage[] = []
  let unlisted: QueuedSessionMessage[] = []
  for (const entry of current) {
    if (entry.status !== 'confirmed') {
      pending.push(entry)
    } else if (entry.clientMessageId !== undefined && listedIds.has(entry.clientMessageId)) {
      const block = anchored.get(entry.clientMessageId) ?? []
      block.push(...unlisted, entry)
      anchored.set(entry.clientMessageId, block)
      unlisted = []
    } else {
      unlisted.push(entry)
    }
  }
  const ordered: QueuedSessionMessage[] = []
  for (const id of listedIds) {
    const block = anchored.get(id)
    if (block) ordered.push(...block)
    else {
      const entry = restored?.get(id)
      if (entry) ordered.push(entry)
    }
  }
  ordered.push(...unlisted, ...pending)
  return ordered.length === current.length && ordered.every((entry, index) => entry === current[index]) ? current : ordered
}

/**
 * #9734 — reconcile the queue against an `outgoing_queue_snapshot` (wire shape
 * `{ sessionId, queuedClientMessageIds, queueLength, recentlyDequeued }`), which the server sends once the history replay
 * has ended, because `message_queued` / `message_dequeued` are live deltas a
 * reconnecting client never saw.
 *
 * For each entry this client holds:
 *   - listed in `queuedClientMessageIds`: the server holds it. A `'pending'` one
 *     becomes `'confirmed'` (its acknowledgement was lost while the page was
 *     away); a `'confirmed'` one is untouched.
 *   - NOT listed, with a recorded reason (`recentlyDequeued`), `'pending'` or
 *     `'confirmed'`: the server held it and has let it go. It leaves exactly as
 *     a live `message_dequeued` with that reason would have removed it (this
 *     builds that very handler per entry, so `interrupted` gives the same "Not
 *     sent" notice and `flush` / `cancelled` the same removal). A pending entry
 *     counts: the cut can swallow the acknowledgement as well as the dequeue.
 *   - NOT listed, no record, `'pending'`: untouched. It may never have reached
 *     the server; the send path owns it. Exception (#9955): an entry the
 *     person cancelled (`cancelRequested`) leaves quietly, as a flush does. The cancel
 *     was sent on the same socket after the send, so a snapshot the daemon answers to
 *     it is taken after the daemon saw the send; absence then means it holds nothing.
 *     An entry nobody cancelled is still protected from a snapshot that predates its
 *     arrival.
 *   - NOT listed, no record, `'confirmed'`: the daemon knows nothing about it
 *     (it restarted, which empties the in-memory queue and record, or the record
 *     rolled over). The entry may well have run while the page was away, so it
 *     leaves quietly, as a flush does, and the page never claims "Not sent". Only
 *     a record that says `interrupted` gives that notice. The transcript cannot
 *     settle it: the server records a follow-up's user message when it ADMITS it,
 *     not when it leaves the queue.
 *   - a `'confirmed'` entry with no `clientMessageId` cannot be matched: untouched.
 *   - #9825: an id listed in `queuedClientMessageIds` for which the page holds NO entry but
 *     does hold the follow-up's bubble (a rebuilt transcript replays the bubble; nothing
 *     replays the queue) gets its entry back as `'confirmed'`, in the snapshot's order,
 *     with the bubble's text: "Queued", its position, Cancel and Edit all work again.
 *     A bubble already marked "Not sent" is never restored.
 *   - #9824: `cancelledClientMessageIds` (and a `cancelled` departure the record names) remove
 *     the held bubble, exactly as the live `message_dequeued` does for the person's own
 *     cancel; `droppedClientMessageIds` mark it "Not sent" (no Stop notice).
 *
 * Returns null (state untouched) for a malformed payload, and while the session's
 * history replay window is open: only a frame sent after the replay describes the
 * queue now.
 */
export function handleOutgoingQueueSnapshot(
  msg: Record<string, unknown>,
  activeSessionId: string | null,
): QueuedMessagesBuilder | null {
  const listed = parseSnapshotIds(msg.queuedClientMessageIds, SNAPSHOT_QUEUED_IDS_MAX)
  if (listed === null) return null
  const sessionId = resolveSessionId(msg, activeSessionId)
  if (sessionId && getReplayWindowDepth(sessionId) > 0) return null
  const queuedIds = new Set(listed)
  const daemonIds = new Set(parseSnapshotIds(msg.daemonClientMessageIds, 360) ?? [])
  const origins = new Map<string, 'daemon' | 'user'>()
  for (const list of [msg.recentlyDequeued, msg.droppedNotSent]) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (entry && typeof entry.clientMessageId === 'string' && (entry.origin === 'daemon' || entry.origin === 'user')) origins.set(entry.clientMessageId, entry.origin)
    }
  }
  // Older snapshots omit origin metadata entirely; preserve optional user origins
  // for those frames, but never let a truncated daemon list override a srv- id.
  const originOf = (id: string, stored?: 'daemon' | 'user') =>
    daemonIds.has(id) || isServerAssignedMessageId(id) || origins.get(id) === 'daemon' || stored === 'daemon'
      ? 'daemon' as const : origins.get(id) ?? stored ?? (Array.isArray(msg.daemonClientMessageIds) ? 'user' as const : undefined)
  const reasons = new Map<string, DequeueReason>()
  const dequeueAttempts = new Map<string, number | undefined>()
  if (Array.isArray(msg.recentlyDequeued)) {
    for (const r of msg.recentlyDequeued as unknown[]) {
      if (!r || typeof r !== 'object') continue
      const { clientMessageId, reason } = r as Record<string, unknown>
      if (typeof clientMessageId !== 'string' || clientMessageId.length === 0) continue
      if (!(DEQUEUE_REASONS as readonly unknown[]).includes(reason)) continue
      // Newest last: a later record of the same id wins.
      reasons.set(clientMessageId, reason as DequeueReason)
      dequeueAttempts.set(clientMessageId, inputAttempt((r as Record<string, unknown>).attempt))
    }
  }
  // #9795 — the daemon's durable list of follow-ups its history marks "not sent". A held
  // bubble for one of them that is still unmarked (this client's cursor is past the entry,
  // so no replay brought the mark, and the in-memory record above has rolled over or was
  // lost in a restart) is marked, and the Stop's notice is made for it unless one names it.
  const notSentIds = parseSnapshotIds(msg.notSentClientMessageIds, SNAPSHOT_NOT_SENT_IDS_MAX) ?? []
  // An id the departure record no longer names but the history marks left the queue discarded.
  for (const id of notSentIds) if (!reasons.has(id)) reasons.set(id, 'interrupted')
  // #9824 — likewise for a follow-up the history marks as cancelled, failed to start or refused.
  const cancelledIds = parseSnapshotIds(msg.cancelledClientMessageIds, SNAPSHOT_NOT_SENT_IDS_MAX) ?? []
  for (const id of cancelledIds) if (!reasons.has(id)) reasons.set(id, 'cancelled')
  const droppedIds = parseSnapshotIds(msg.droppedClientMessageIds, SNAPSHOT_NOT_SENT_IDS_MAX) ?? []
  // #9981 — the per-id reason an up-to-date daemon names. An older daemon sends none: those ids
  // keep today's reason-less behaviour.
  const droppedReasons = parseDroppedNotSent(msg.droppedNotSent)
  const droppedAttempts = new Map<string, number | undefined>()
  if (Array.isArray(msg.droppedNotSent)) {
    for (const entry of msg.droppedNotSent) {
      if (entry && typeof entry === 'object' && typeof entry.clientMessageId === 'string') {
        droppedAttempts.set(entry.clientMessageId, inputAttempt(entry.attempt))
      }
    }
  }
  for (const id of droppedReasons.keys()) if (!droppedIds.includes(id)) droppedIds.push(id)
  for (const id of droppedIds) if (!reasons.has(id)) reasons.set(id, 'cancelled')
  const droppedSet = new Set(droppedIds)
  // A `cancelled` departure is the person's own cancel unless the history says the daemon dropped it.
  const removeIds = [...reasons].filter(([id, reason]) => reason === 'cancelled' && !droppedSet.has(id)).map(([id]) => id)
  const hasId = (m: QueuedSessionMessage): m is QueuedSessionMessage & { clientMessageId: string } =>
    typeof m.clientMessageId === 'string' && m.clientMessageId.length > 0
  const departed = (current: QueuedSessionMessage[]) =>
    current.filter(
      (m) =>
        hasId(m) &&
        !queuedIds.has(m.clientMessageId) &&
        (m.status === 'confirmed' || m.cancelRequested === true || reasons.has(m.clientMessageId)),
    )
  const listedAttempt = (id: string) => inputAttempt((msg.attempts as Record<string, unknown> | undefined)?.[id])
  const droppedAttempt = (id: string) => droppedAttempts.has(id) ? droppedAttempts.get(id) : listedAttempt(id)
  const departureAttempt = (id: string) => dequeueAttempts.has(id) ? dequeueAttempts.get(id) : listedAttempt(id)
  const dequeueFor = (m: QueuedSessionMessage) =>
    handleMessageDequeued(
      {
        sessionId,
        clientMessageId: m.clientMessageId,
        attempt: departureAttempt(m.clientMessageId as string),
        origin: originOf(m.clientMessageId as string, m.origin),
        reason: reasons.get(m.clientMessageId as string) ?? 'flush',
      },
      activeSessionId,
    )
  return {
    sessionId,
    ...(listed.length > 0 || notSentIds.length > 0 || removeIds.length > 0 || droppedIds.length > 0
      ? {
          reconcileMessages: (messages: ChatMessage[], queue: readonly QueuedSessionMessage[] = []) => {
            const isDaemon = (id: string) => originOf(id, queue.find((m) => m.clientMessageId === id)?.origin) === 'daemon'
            const snapshotAttempt = (id: string) => listedAttempt(id)
            const isOlder = (id: string, incoming: number | undefined) => {
              const held = messages.find((m) => m.id === id && m.type === 'user_input')?.attempt
              return held !== undefined && (incoming === undefined || incoming < held)
            }
            let marked = messages.map((m) => {
              if (m.type !== 'user_input' || !queuedIds.has(m.id)) return m
              const attempt = snapshotAttempt(m.id)
              return attempt === undefined ? m : applyAttemptState(m, attempt)
            })
            if (marked.every((m, i) => m === messages[i])) marked = messages
            for (const id of removeIds) if (!isDaemon(id) && !isOlder(id, departureAttempt(id))) marked = removeFollowUpBubble(marked, id)
            for (const id of droppedIds) {
              if (isDaemon(id) || isOlder(id, droppedAttempt(id))) continue
              const before = marked
              const known = droppedReasons.get(id)
              marked = markFollowUpNotSent(marked, id, known ?? NOT_SENT_START_FAILED, droppedAttempt(id))
              // A mark an older daemon's legacy list left (unattributed) is upgraded once the named reason
              // arrives; an attributed mark is never overridden, and a legacy-only snapshot never downgrades one.
              if (known !== undefined) {
                marked = marked.map((m) => {
                  if (m.id !== id || m.type !== 'user_input' || m.notSentUnattributed !== true) return m
                  const { notSentUnattributed: _drop, ...rest } = m
                  return { ...rest, notSent: known }
                })
              }
              // Marked only because of the id list, which does not say refused or start_failed
              // (an older daemon): a named reason is attributed, so start_failed gets its notice.
              if (known === undefined && marked !== before) marked = marked.map((m) => (m.id === id && m.type === 'user_input' ? { ...m, notSentUnattributed: true } : m))
            }
            for (const id of notSentIds) if (!isDaemon(id) && !isOlder(id, snapshotAttempt(id))) marked = markFollowUpNotSent(marked, id, NOT_SENT_INTERRUPTED, snapshotAttempt(id))
            return settleReplayedDiscardNotices(marked) ?? marked
          },
        }
      : {}),
    ...(listed.length > 0
      ? {
          restoreQueued: (queue: QueuedSessionMessage[], messages: readonly ChatMessage[]) => {
            const held = new Map<string, QueuedSessionMessage>()
            for (const m of queue) if (hasId(m) && !held.has(m.clientMessageId)) held.set(m.clientMessageId, m)
            const restored = new Map<string, QueuedSessionMessage>()
            for (const id of listed) {
              if (held.has(id) || restored.has(id)) continue
              const bubble = messages.find((m) => m.type === 'user_input' && m.id === id)
              if (originOf(id) === 'daemon') {
                restored.set(id, { clientMessageId: id, text: '', queuedAt: bubble?.timestamp ?? 0, status: 'confirmed', origin: 'daemon' })
              } else if (bubble && bubble.notSent === undefined) {
                restored.set(id, { clientMessageId: id, text: bubble.content, queuedAt: bubble.timestamp, status: 'confirmed', ...(originOf(id) ? { origin: originOf(id) } : {}) })
              }
            }
            return orderSnapshotQueue(queue, listed, restored)
          },
        }
      : {}),
    applyTo: (current) => {
      const gone = departed(current)
      const needsUpdate = current.some((m) => {
        if (!hasId(m) || !queuedIds.has(m.clientMessageId)) return false
        const origin = originOf(m.clientMessageId, m.origin)
        return m.status === 'pending' || (origin !== undefined && m.origin !== origin)
      })
      let next = current
      for (const m of gone) next = dequeueFor(m).applyTo(next).queuedMessages
      if (needsUpdate) {
        next = next.map((m) => {
          if (!hasId(m) || !queuedIds.has(m.clientMessageId)) return m
          const origin = originOf(m.clientMessageId, m.origin)
          return { ...m, status: 'confirmed' as const, ...(origin ? { origin } : {}) }
        })
      }
      return { queuedMessages: orderSnapshotQueue(next, listed) }
    },
    discardNotice: (state, now) => {
      let patch: DiscardNoticePatch | null = null
      let working: DiscardNoticeState = state
      for (const m of departed(state.queuedMessages)) {
        const step = dequeueFor(m).discardNotice?.(working, now)
        if (!step) continue
        patch = step
        // Each step reads the entry's text from the still-present queue; only the
        // transcript and the stash move on.
        working = { ...working, messages: step.messages, interruptedQueued: step.interruptedQueued }
      }
      return patch
    },
  }
}
