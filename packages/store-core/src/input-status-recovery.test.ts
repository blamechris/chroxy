import { describe, expect, it } from 'vitest'
import { InputStatusRecovery } from './input-status-recovery'
import { beginInputDelivery } from './input-delivery'

describe('input status recovery', () => {
  it('queries pending admissions in bounded batches once per connection and held session', () => {
    const recovery = new InputStatusRecovery()
    const records = Object.fromEntries(Array.from({ length: 130 }, (_, i) => {
      const id = `m${i}`
      return [id, { ...beginInputDelivery({}, id, undefined, 1, 's')[id]!, ...(i === 0 ? { attempt: 2 } : {}) }]
    }))
    const states = { s: { inputDeliveries: records }, other: { inputDeliveries: records } }
    expect(recovery.queries(['s'], states)).toEqual([])
    recovery.authenticate({ inputStatusQuery: true })
    const queries = recovery.queries(['s', 'missing'], states)
    expect(queries.map(q => q.requests.length)).toEqual([64, 64, 2])
    expect(queries[0]!.requests[0]).toEqual({ clientMessageId: 'm0', attempt: 2 })
    expect(queries.every(q => q.sessionId === 's' && q.type === 'input_status_query')).toBe(true)
    expect(recovery.queries(['s'], states)).toEqual([])
    recovery.authenticate({ inputStatusQuery: true })
    expect(recovery.queries(['s'], states)).toHaveLength(3)
    recovery.authenticate({})
    expect(recovery.queries(['s'], states)).toEqual([])
  })

  it('includes queued and held records but excludes final, resolved and foreign records', () => {
    const base = beginInputDelivery({}, 'pending', undefined, 1, 's').pending!
    const records = {
      pending: base,
      queued: { ...base, clientMessageId: 'queued', status: 'queued' as const, delivery: 'queued' as const },
      held: { ...base, clientMessageId: 'held', status: 'accepted' as const, delivery: 'evaluation_held' as const },
      accepted: { ...base, clientMessageId: 'accepted', status: 'accepted' as const, delivery: 'dispatch_started' as const },
      rejected: { ...base, clientMessageId: 'rejected', status: 'rejected' as const },
      resolved: { ...base, clientMessageId: 'resolved', uncertainResolved: true as const },
      foreign: { ...base, clientMessageId: 'foreign', sessionId: 'other' },
    }
    const recovery = new InputStatusRecovery()
    recovery.authenticate({ inputStatusQuery: true })
    expect(recovery.queries(['s'], { s: { inputDeliveries: records } })[0]!.requests)
      .toEqual(['pending', 'queued', 'held'].map(clientMessageId => ({ clientMessageId })))
  })
})

it('requires this connection roster before history fallback and ignores malformed rosters', () => {
  const recovery = new InputStatusRecovery()
  const states = { s: { inputDeliveries: beginInputDelivery({}, 'm', undefined, 1, 's') } }
  recovery.afterFrame({ type: 'auth_ok', capabilities: { inputStatusQuery: true } }, states)
  expect(recovery.afterFrame({ type: 'history_replay_end', sessionId: 's' }, states)).toEqual([])
  expect(recovery.afterFrame({ type: 'session_list' }, states)).toEqual([])
  // A roster can arrive before local session state is available. History is
  // the second recovery boundary, once that same held session exists locally.
  expect(recovery.afterFrame({ type: 'session_list', sessions: [{ sessionId: 's' }] }, {})).toEqual([])
  expect(recovery.afterFrame({ type: 'history_replay_end', sessionId: 's' }, states)).toEqual([
    { type: 'input_status_query', sessionId: 's', requests: [{ clientMessageId: 'm' }] },
  ])
  recovery.afterFrame({ type: 'auth_ok', capabilities: { inputStatusQuery: true } }, states)
  expect(recovery.afterFrame({ type: 'history_replay_end', sessionId: 's' }, states)).toEqual([])
})
