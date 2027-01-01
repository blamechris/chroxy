import {
  ServerInputAckSchema,
  type InputContextEnvelope,
} from '@chroxy/protocol/schemas'

export type InputDeliveryStatus =
  | 'uncertain'
  | 'accepted'
  | 'queued'
  | 'duplicate'
  | 'rejected'
  | 'expired'
  | 'cancelled'

export interface InputDeliveryRecord {
  clientMessageId: string
  attempt?: number
  sessionId: string | null
  status: InputDeliveryStatus
  delivery: 'dispatch_started' | 'queued' | 'evaluation_held' | 'not_dispatched' | 'unknown'
  retrySafe: boolean
  pendingContextItemIds: string[]
  acceptedAt?: number
  retentionExpiresAt?: number
  reason?: string
  message?: string
  /**
   * #9844: set once the daemon has acknowledged the input as admitted (accepted, queued or a
   * duplicate of one) and kept for the rest of the record's life, so a later refusal of the same
   * id (the daemon answers a re-used id with a refusal such as a budget pause) cannot make an
   * admitted message look refused.
   */
  admitted?: true
  /**
   * #10088: the daemon acknowledged this id as queued at some point (`queued`, a `duplicate`
   * of a queued send, or a final ack carrying `afterQueued`), kept for the rest of the record's life. A retry-safe rejection that
   * follows is a send turned away AFTER it left the composer for good, so the bubble stays,
   * marked not sent, instead of vanishing with nothing to offer.
   */
  wasQueued?: true
  /**
   * #10095: this record's CURRENT acknowledgement is a rejection the daemon marked `afterQueued`:
   * the send left the queue and was then turned away, so it never ran whether or not the refusal is
   * retry-safe. Unlike `wasQueued` it is not sticky, so a later refusal of a re-used id clears it.
   */
  rejectedAfterQueued?: true
  /** Output or a turn boundary settled this notice; this never grants retry permission. */
  uncertainResolved?: true
  updatedAt: number
}

export type InputDeliveryMap = Record<string, InputDeliveryRecord>

export const MAX_INPUT_DELIVERY_RECORDS = 128

/** Only this acknowledgement proves that the provider did not start the input. */
export function isRetrySafeNotDispatched(record: InputDeliveryRecord | undefined): boolean {
  return record?.status === 'rejected'
    && record.delivery === 'not_dispatched'
    && record.retrySafe === true
}

/**
 * #9844 / #9972 — the daemon REFUSED this input and it is not safe to retry: its bubble reads
 * "Not sent". Not for a retry-safe refusal (the bubble goes and the draft returns), nor an ack
 * about a different payload (`payload_mismatch`: the id was re-used), nor an id the daemon had
 * already admitted (`admitted` is kept across later acks of the same id). One predicate for the
 * live `input_ack` and for re-applying the mark after a history replay.
 */
export function isRefusedNotSent(record: InputDeliveryRecord | undefined): boolean {
  if (record?.status !== 'rejected' || record.delivery !== 'not_dispatched' || record.reason === 'payload_mismatch') return false
  // #10088: a send the daemon queued and then turned away retry-safe never ran.
  if (record.wasQueued === true && record.retrySafe === true) return true
  // #10095: so did one the daemon says was rejected after leaving the queue, retry-safe or not, which
  // matches the history mark `input-handlers.js` writes. (A plain non-retry-safe refusal after an
  // admission stays what #9844 made it: a re-used id.)
  if (record.rejectedAfterQueued === true) return true
  return record.retrySafe !== true && record.admitted !== true
}

/**
 * #10088 — may this client offer to put a "Not sent" bubble's text back in the composer? Only
 * for a send of its OWN that the daemon queued and then turned away retry-safe: its delivery
 * record says so. A bubble marked for any other reason (interrupted, start_failed, a #9844
 * refusal that is not retry-safe) or one with no local record (a peer's, a replayed one) gets
 * no Edit: the person did not hand this client a recoverable send.
 */
export function canRestoreNotSent(record: InputDeliveryRecord | undefined): boolean {
  return isRefusedNotSent(record) && record?.wasQueued === true && record.retrySafe === true
}

/** The ids of a session's delivery records that {@link canRestoreNotSent} accepts. */
export function restorableNotSentIds(records: InputDeliveryMap | undefined): Set<string> {
  const ids = new Set<string>()
  for (const [id, record] of Object.entries(records ?? {})) if (canRestoreNotSent(record)) ids.add(id)
  return ids
}

/** Final uncertainty needs a visible warning, except for a deliberate Stop. */
export function isDeliveryUncertain(record: InputDeliveryRecord | undefined): boolean {
  return record?.status === 'uncertain' && record.delivery === 'unknown'
    && record.uncertainResolved !== true
    && record.reason !== 'admission_pending' && record.reason !== 'stopped_before_ack'
}

export function uncertainDeliveryIds(records: InputDeliveryMap | undefined): Set<string> {
  return new Set(Object.entries(records ?? {}).filter(([, record]) => isDeliveryUncertain(record)).map(([id]) => id))
}

export const UNCERTAIN_DELIVERY_NOTICE = 'May not have been delivered. Check for a reply before sending it again.'

/** A non-allocating check for the stream-delta hot path. */
export function hasUnresolvedUncertainDeliveries(records: InputDeliveryMap | undefined): boolean {
  for (const id in records) {
    const record = records[id]!
    if (record.status === 'uncertain' && record.delivery === 'unknown' && !record.uncertainResolved) return true
  }
  return false
}

/**
 * A provisional send earns resolution only from its own client id or output located
 * after it. Unseen output can belong to an older turn opening another response item.
 * Final uncertainty can also settle at a turn boundary or authoritative idle snapshot.
 * The acknowledgement and retry safety remain unchanged.
 */
export function resolveUncertainDeliveries(
  records: InputDeliveryMap | undefined,
  messages: ReadonlyArray<{ id: string; type: string }>,
  event: Record<string, unknown>,
  pendingClientMessageId?: string | null,
  queuedIds?: ReadonlySet<string>,
): InputDeliveryMap | undefined {
  if (!hasUnresolvedUncertainDeliveries(records)) return records
  const correlated = typeof event.clientMessageId === 'string' ? event.clientMessageId : undefined
  const eventIndex = typeof event.messageId === 'string' ? messages.findIndex(m => m.id === event.messageId) : -1
  const precedesId = (event.thinkingPrecedes as { messageId?: unknown } | null)?.messageId
  const precedesIndex = typeof precedesId === 'string' ? messages.findIndex(m => m.id === precedesId) : -1
  // Thinking belongs before the named response, even when its own row was appended later.
  const locatedIndex = precedesIndex >= 0 ? precedesIndex : eventIndex
  let boundary = correlated ? messages.findIndex(m => m.id === correlated) : locatedIndex
  if (correlated && boundary < 0) return records
  if (boundary < 0) boundary = messages.length - 1
  const finalOnly = event.type === 'history_replay_end' || event.type === 'session_activity'
  let next = records!
  for (let i = 0; i <= boundary; i++) {
    const m = messages[i]!
    const record = records![m.id]
    if (m.type !== 'user_input' || !record || record.status !== 'uncertain' || record.delivery !== 'unknown'
      || record.uncertainResolved || queuedIds?.has(m.id)) continue
    const tiedToSend = correlated === m.id || locatedIndex > i
    if (record.reason === 'admission_pending' && (finalOnly || !tiedToSend)) continue
    // A trailing idle event may belong to the previous turn; the idle activity
    // snapshot, unlike this event, states that the session has no running turn.
    if (event.type === 'agent_idle' && m.id === pendingClientMessageId && !tiedToSend) continue
    if (next === records) next = { ...records }
    next[m.id] = { ...record, uncertainResolved: true }
  }
  return next
}

/** Reconcile only after the replay's authoritative transcript has replaced its old prefix. */
export function resolveUncertainDeliveriesFromHistory(
  records: InputDeliveryMap | undefined,
  messages: ReadonlyArray<{ id: string; type: string }>,
): InputDeliveryMap | undefined {
  if (!hasUnresolvedUncertainDeliveries(records)) return records
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]!
    if (row.type === 'response' || row.type === 'error' || row.type === 'result') {
      return resolveUncertainDeliveries(records, messages, { type: 'history_replay_end', messageId: row.id })
    }
  }
  return records
}

function bounded(records: InputDeliveryMap): InputDeliveryMap {
  const entries = Object.entries(records)
  if (entries.length <= MAX_INPUT_DELIVERY_RECORDS) return records
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
  return Object.fromEntries(entries.slice(entries.length - MAX_INPUT_DELIVERY_RECORDS))
}

/** A successful socket write remains uncertain until input_ack arrives. */
export function beginInputDelivery(
  current: InputDeliveryMap | undefined,
  clientMessageId: string,
  context?: InputContextEnvelope,
  now = Date.now(),
  sessionId: string | null = null,
): InputDeliveryMap {
  const records = current ?? {}
  return bounded({
    ...records,
    [clientMessageId]: {
      clientMessageId,
      sessionId,
      status: 'uncertain',
      reason: 'admission_pending',
      delivery: 'unknown',
      retrySafe: false,
      pendingContextItemIds: context?.items.filter((item) => item.lifetime === 'one_turn').map((item) => item.id) ?? [],
      updatedAt: now,
    },
  })
}

/** Late/duplicate acknowledgements resolve only their correlated request. */
export function applyInputAcknowledgement(current: InputDeliveryMap | undefined, value: unknown): InputDeliveryMap {
  const records = current ?? {}
  const parsed = ServerInputAckSchema.safeParse(value)
  if (!parsed.success) return records
  const ack = parsed.data
  const held = records[ack.clientMessageId]
  const positive = ack.status === 'accepted' || ack.status === 'queued' || ack.status === 'duplicate'
  if (held?.attempt !== undefined && ((ack.attempt === undefined && positive)
    || (ack.attempt !== undefined && ack.attempt < held.attempt))) return records
  if (ack.attempt !== undefined && ack.attempt === held?.attempt
    && isRefusedNotSent(held) && ack.status !== 'rejected') return records
  // A refusal of a retransmission cannot undo established admission or advance
  // its identity, which would hide a later duplicate of the original admission.
  // A retry-safe refused send is different: a resend must replace that outcome.
  const heldAdmitted = held?.admitted === true || held?.status === 'accepted'
    || held?.status === 'queued' || held?.status === 'duplicate'
  if (!positive && ack.attempt !== held?.attempt && heldAdmitted
    && !isRefusedNotSent(held) && !isRetrySafeNotDispatched(held)) return records
  // A downgraded daemon's attempt-less non-positive ack still replaces the old
  // refusal: uncertainty must remove the offer to resend a possibly delivered input.
  const previous = ack.attempt !== held?.attempt ? undefined : held
  const provesContextAdmission = ack.delivery === 'dispatch_started' || ack.delivery === 'queued'
  const acceptedIds = provesContextAdmission &&
    (ack.status === 'accepted' || ack.status === 'queued' || ack.status === 'duplicate')
    ? new Set(ack.context?.acceptedItemIds ?? [])
    : new Set<string>()
  const admitted = previous?.admitted === true
    || ack.status === 'accepted' || ack.status === 'queued' || ack.status === 'duplicate'
  // `afterQueued` is the daemon saying this final ack follows a `queued` one, so the flag
  // survives the record of that `queued` ack having been evicted.
  const wasQueued = previous?.wasQueued === true || ack.delivery === 'queued' || ack.afterQueued === true
  return bounded({
    ...records,
    [ack.clientMessageId]: {
      clientMessageId: ack.clientMessageId,
      ...(ack.attempt !== undefined ? { attempt: ack.attempt } : {}),
      sessionId: ack.sessionId,
      status: ack.status,
      delivery: ack.delivery,
      retrySafe: ack.retrySafe,
      pendingContextItemIds: (held?.pendingContextItemIds ?? []).filter((id) => !acceptedIds.has(id)),
      ...(ack.acceptedAt === undefined ? {} : { acceptedAt: ack.acceptedAt }),
      ...(ack.retentionExpiresAt === undefined ? {} : { retentionExpiresAt: ack.retentionExpiresAt }),
      ...(ack.reason === undefined ? {} : { reason: ack.reason }),
      ...(ack.message === undefined ? {} : { message: ack.message }),
      // A provisional resolution is kept only after the resolver tied output to this send.
      ...(previous?.uncertainResolved ? { uncertainResolved: true as const } : {}),
      ...(admitted ? { admitted: true as const } : {}),
      ...(wasQueued ? { wasQueued: true as const } : {}),
      ...(ack.status === 'rejected' && ack.afterQueued === true ? { rejectedAfterQueued: true as const } : {}),
      updatedAt: Date.now(),
    },
  })
}

/** Cancellation/user removal consumes one-shot context without a server retry. */
export function cancelInputDelivery(current: InputDeliveryMap | undefined, clientMessageId: string): InputDeliveryMap {
  const records = current ?? {}
  const previous = records[clientMessageId]
  if (!previous) return records
  return {
    ...records,
    [clientMessageId]: {
      ...previous,
      status: 'cancelled',
      delivery: 'not_dispatched',
      retrySafe: false,
      pendingContextItemIds: [],
      updatedAt: Date.now(),
    },
  }
}

/**
 * An `input_conflict` session_error proves the server refused the send before
 * dispatch (busy with another device, or an evaluator lock). Not every conflict
 * path also emits a correlated `input_ack`, so the client resolves the pending
 * record itself: `uncertain` -> `rejected` / `not_dispatched` / retry-safe, the
 * same shape an ack would carry, so composer recovery treats both alike.
 * Only an unresolved (`uncertain`) record is touched: a conflict can never
 * downgrade an input the server already accepted, and an id with no record
 * (nothing sent from this client) changes nothing.
 */
export function rejectInputDeliveryForConflict(
  current: InputDeliveryMap | undefined,
  clientMessageId: string | null | undefined,
  message?: string,
  now = Date.now(),
): InputDeliveryMap {
  const records = current ?? {}
  if (!clientMessageId) return records
  const previous = records[clientMessageId]
  if (!previous || previous.status !== 'uncertain') return records
  return {
    ...records,
    [clientMessageId]: {
      ...previous,
      status: 'rejected',
      delivery: 'not_dispatched',
      retrySafe: true,
      reason: 'input_conflict',
      ...(message === undefined ? {} : { message }),
      updatedAt: now,
    },
  }
}
