/** Highest issued admission identity, including evidence from older state files. */
export function inputAttemptSequence(stored, history = []) {
  let sequence = Number.isSafeInteger(stored) && stored > 0 ? stored : 0
  for (const row of Array.isArray(history) ? history : []) {
    if (row?.type !== 'message' || row.messageType !== 'user_input') continue
    const attempt = Number.isSafeInteger(row.attempt) && row.attempt > 0 ? row.attempt : 1
    const superseded = Number.isSafeInteger(row.supersededByAttempt) && row.supersededByAttempt > 0 ? row.supersededByAttempt : 0
    sequence = Math.max(sequence, attempt, superseded)
  }
  return sequence
}

/** One bounded counter per session; gaps are harmless, reuse is not. */
export function allocateInputAttempt(session, history = [], persistReservation) {
  const previous = inputAttemptSequence(session._inputAttemptSeq, history)
  if (previous >= Number.MAX_SAFE_INTEGER) throw new RangeError('Input admission sequence exhausted')
  const next = session._inputAttemptSeq = previous + 1
  // Restore may allocate before persistence is available. Leave the reservation
  // untouched so the next live allocation still flushes before exposing its ack.
  if (persistReservation && next > (session._inputAttemptReservedThrough ?? 0)) {
    session._inputAttemptReservedThrough = Math.min(Number.MAX_SAFE_INTEGER, next + 63)
    persistReservation()
  }
  return next
}
