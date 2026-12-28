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
   * #10088: the daemon acknowledged this id as queued at some point (`queued`, or a `duplicate`
   * of a queued send), kept for the rest of the record's life. A retry-safe rejection that
   * follows is a send turned away AFTER it left the composer for good, so the bubble stays,
   * marked not sent, instead of vanishing with nothing to offer.
   */
  wasQueued?: true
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
  // #10088: a send the daemon queued and then turned away retry-safe never ran. (A refusal that
  // is not retry-safe stays what #9844 made it: after an admission it is a re-used id.)
  if (record.wasQueued === true && record.retrySafe === true) return true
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

/** The newest queued records that are protected from eviction (a send that may still be turned away). */
const PROTECTED_QUEUED_RECORDS = MAX_INPUT_DELIVERY_RECORDS / 2

function bounded(records: InputDeliveryMap, keep?: string): InputDeliveryMap {
  const entries = Object.entries(records)
  if (entries.length <= MAX_INPUT_DELIVERY_RECORDS) return records
  // #10088: a send still waiting in the daemon's queue keeps its record (its later rejection needs
  // `wasQueued`), but many records stay `queued` forever (a cancel, a lost final ack, an older
  // daemon), so the protection is capped to the newest half of the bound. Queued records beyond
  // those go first (oldest first), then settled ones, so settled records keep room; the record
  // being written is never evicted. The bound holds whatever the reason a record is stale.
  const oldestFirst = (a: [string, InputDeliveryRecord], b: [string, InputDeliveryRecord]) => a[1].updatedAt - b[1].updatedAt
  const candidates = entries.filter(([id]) => id !== keep)
  const queued = candidates.filter(([, r]) => r.delivery === 'queued').sort(oldestFirst)
  const settled = candidates.filter(([, r]) => r.delivery !== 'queued').sort(oldestFirst)
  const unprotected = queued.slice(0, Math.max(0, queued.length - PROTECTED_QUEUED_RECORDS))
  const protectedQueued = queued.slice(unprotected.length)
  const evict = entries.length - MAX_INPUT_DELIVERY_RECORDS
  const order = [...unprotected, ...settled, ...protectedQueued]
  const evicted = new Set(order.slice(0, evict).map(([id]) => id))
  return Object.fromEntries(entries.filter(([id]) => !evicted.has(id)))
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
      delivery: 'unknown',
      retrySafe: false,
      pendingContextItemIds: context?.items.filter((item) => item.lifetime === 'one_turn').map((item) => item.id) ?? [],
      updatedAt: now,
    },
  }, clientMessageId)
}

/** Late/duplicate acknowledgements resolve only their correlated request. */
export function applyInputAcknowledgement(current: InputDeliveryMap | undefined, value: unknown): InputDeliveryMap {
  const records = current ?? {}
  const parsed = ServerInputAckSchema.safeParse(value)
  if (!parsed.success) return records
  const ack = parsed.data
  const previous = records[ack.clientMessageId]
  const provesContextAdmission = ack.delivery === 'dispatch_started' || ack.delivery === 'queued'
  const acceptedIds = provesContextAdmission &&
    (ack.status === 'accepted' || ack.status === 'queued' || ack.status === 'duplicate')
    ? new Set(ack.context?.acceptedItemIds ?? [])
    : new Set<string>()
  const admitted = previous?.admitted === true
    || ack.status === 'accepted' || ack.status === 'queued' || ack.status === 'duplicate'
  const wasQueued = previous?.wasQueued === true || ack.delivery === 'queued'
  return bounded({
    ...records,
    [ack.clientMessageId]: {
      clientMessageId: ack.clientMessageId,
      sessionId: ack.sessionId,
      status: ack.status,
      delivery: ack.delivery,
      retrySafe: ack.retrySafe,
      pendingContextItemIds: (previous?.pendingContextItemIds ?? []).filter((id) => !acceptedIds.has(id)),
      ...(ack.acceptedAt === undefined ? {} : { acceptedAt: ack.acceptedAt }),
      ...(ack.retentionExpiresAt === undefined ? {} : { retentionExpiresAt: ack.retentionExpiresAt }),
      ...(ack.reason === undefined ? {} : { reason: ack.reason }),
      ...(ack.message === undefined ? {} : { message: ack.message }),
      ...(admitted ? { admitted: true as const } : {}),
      ...(wasQueued ? { wasQueued: true as const } : {}),
      updatedAt: Date.now(),
    },
  }, ack.clientMessageId)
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
