/** A running total is comparable only within one provider conversation. */
export function runningCostStep(previous, current) {
  const fresh = current.sessionId && previous?.sessionId && current.sessionId !== previous.sessionId
  const before = fresh ? 0 : previous?.cost ?? 0
  // A rounding step must not move the baseline backwards.
  if (current.cost < before && before - current.cost <= Number.EPSILON * before) {
    return { delta: 0, carried: before, baseline: { ...current, cost: before } }
  }
  const carried = current.cost < before ? 0 : before
  return { delta: current.cost - carried, carried, baseline: current }
}

/**
 * Keep only live SDK queries and their nearest priced neighbours. A query
 * may outlive its timeout by many turns, so retaining all later results
 * until it exits would make this grow with the length of the conversation.
 */
export class SdkTurnCosts {
  _turns = new Map()

  begin(seq, previous) {
    this._turns.set(seq, { previous })
  }

  observe({ turnSeq, sessionId, cost, usage }) {
    const turn = this._turns.get(turnSeq)
    if (turn) turn.raw = { sessionId, cost, usage }
  }

  end(seq) {
    this._turns.delete(seq)
  }

  /**
   * When a result is delivered, include earlier observations still waiting
   * for decoration. Each is charged once. Its own eventual result reuses the
   * delta for history and forwarding without counting the tokens again.
   */
  settle(seq, account) {
    const delivered = this._turns.get(seq)
    if (!delivered?.raw) return null
    for (const [id, turn] of this._turns) {
      if (id > seq) break
      if (!turn.raw || turn.delta !== undefined) continue
      const { sessionId, cost, usage } = turn.raw
      const { previous, next } = turn
      const { delta, baseline } = runningCostStep(previous, { seq: id, sessionId, cost })
      turn.delta = delta
      if (next) {
        // The raw observation itself arrived late. Replace the already
        // charged previous -> next step with previous -> this -> next.
        // Within a rising segment this adds zero. A reset or ID change can
        // expose spend that the direct step could not see.
        // Compare what was subtracted from the same next total, so a
        // covered decimal amount cancels exactly (e.g. 0.1 within 0.5).
        const direct = runningCostStep(previous, next).carried
        const onward = runningCostStep(baseline, next).carried
        turn.delta = Math.max(0, delta - (onward - direct))
      }
      // Only unresolved queries between the two neighbours gain a new
      // neighbour. In particular, if B has finished and C has started,
      // inserting late A before B must leave C's snapshot of B intact.
      for (const [otherId, other] of this._turns) {
        if (other.delta !== undefined) continue
        if (otherId < id && (!other.next || other.next.seq > id)) other.next = baseline
        if (otherId > id && (!next || otherId < next.seq)) other.previous = baseline
      }
      account({ cost: turn.delta, usage }, next ? null : baseline)
    }
    return delivered.delta
  }
}
