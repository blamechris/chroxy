/** A daemon admission identity, independent of history sequence or delivery order. */
export function inputAttempt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

type AttemptState = { attempt?: number; notSent?: string; notSentUnattributed?: boolean }

/** Same-attempt positive evidence cannot disprove an explicit not-sent outcome. */
export function applyAttemptState<T extends AttemptState>(held: T, attempt: number, notSent?: string): T {
  if (held.attempt !== undefined && attempt < held.attempt) return held
  if (attempt === held.attempt && (notSent === undefined
    || (notSent === held.notSent && held.notSentUnattributed !== true))) return held
  return { ...held, attempt, notSent, notSentUnattributed: false }
}
