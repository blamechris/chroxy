import type { InputDeliveryMap } from './input-delivery'

interface StatusQuery extends Record<string, unknown> {
  type: 'input_status_query'
  sessionId: string
  requests: { clientMessageId: string; attempt?: number }[]
}

/** Connection-local recovery of acknowledgements; never resubmits input. */
export class InputStatusRecovery {
  private supported = false
  private queried = new Set<string>()
  private heldSessionIds = new Set<string>()

  authenticate(capabilities: unknown): void {
    this.supported = !!capabilities && typeof capabilities === 'object'
      && (capabilities as Record<string, unknown>).inputStatusQuery === true
    this.queried.clear()
    this.heldSessionIds.clear()
  }

  /** History is a fallback only after this connection has supplied its roster. */
  afterFrame(frame: Record<string, unknown>, states: Record<string, { inputDeliveries?: InputDeliveryMap }>): StatusQuery[] {
    if (frame.type === 'auth_ok') this.authenticate(frame.capabilities)
    if (frame.type === 'session_list' && Array.isArray(frame.sessions)) {
      this.heldSessionIds = new Set(frame.sessions.flatMap(entry =>
        entry && typeof entry === 'object' && typeof entry.sessionId === 'string' ? [entry.sessionId] : []))
      return this.queries([...this.heldSessionIds], states)
    }
    if (frame.type === 'history_replay_end') {
      return this.queries([...this.heldSessionIds], states)
    }
    return []
  }

  queries(heldSessionIds: readonly string[], states: Record<string, { inputDeliveries?: InputDeliveryMap }>): StatusQuery[] {
    if (!this.supported) return []
    const queries: StatusQuery[] = []
    for (const sessionId of heldSessionIds) {
      const state = states[sessionId]
      if (!state || this.queried.has(sessionId)) continue
      this.queried.add(sessionId)
      const requests = Object.values(state.inputDeliveries ?? {})
        .filter(record => record.sessionId === sessionId && record.uncertainResolved !== true
          && (record.status === 'uncertain' || ((record.status === 'accepted' || record.status === 'queued' || record.status === 'duplicate')
            && (record.delivery === 'queued' || record.delivery === 'evaluation_held'))))
        .map(record => ({ clientMessageId: record.clientMessageId,
          ...(record.attempt === undefined ? {} : { attempt: record.attempt }) }))
      for (let offset = 0; offset < requests.length; offset += 64) {
        queries.push({ type: 'input_status_query', sessionId, requests: requests.slice(offset, offset + 64) })
      }
    }
    return queries
  }
}
