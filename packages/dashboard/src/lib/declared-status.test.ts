/** Declared-status presentation helper (#8706). Expectations are hand-written. */
import { describe, it, expect } from 'vitest'
import type { DeclaredStatus } from '@chroxy/protocol'
import {
  DECLARED_RUNNING_STALE_MS,
  boundText,
  describeDeclaredStatus,
  formatAge,
  isDeclaredRunningStale,
  lastKnownEventAt,
} from './declared-status'

const NOW = 1_800_000_000_000
const MIN = 60_000

function status(state: DeclaredStatus['state'], extra: Partial<DeclaredStatus> = {}): DeclaredStatus {
  return { state, summary: 'doing the thing', updatedAt: NOW - 12 * MIN, source: 'api', ...extra }
}

describe('describeDeclaredStatus', () => {
  it('returns null when nothing is declared', () => {
    expect(describeDeclaredStatus(undefined, { serverAt: NOW }, NOW)).toBeNull()
    expect(describeDeclaredStatus(null, { serverAt: NOW }, NOW)).toBeNull()
  })

  const cases: Array<[DeclaredStatus['state'], string, string]> = [
    ['running', 'running', 'RUNNING'],
    ['idle', 'idle', 'IDLE'],
    ['blocked', 'blocked', 'BLOCKED'],
    ['stalled', 'stalled', 'STALLED'],
    ['done', 'done', 'DONE'],
    ['unknown', 'unknown', 'UNKNOWN'],
  ]
  for (const [state, ring, label] of cases) {
    it(`maps ${state} to ring ${ring}`, () => {
      const v = describeDeclaredStatus(status(state), { serverAt: NOW - 3 * MIN }, NOW)!
      expect(v.ring).toBe(ring)
      expect(v.label).toBe(label)
      expect(v.stale).toBe(false)
      expect(v.tooltip).toBe(`${label} · "doing the thing" · declared 12 min ago · last event 3 min ago`)
    })
  }

  it('omits the last-event part when lastActivityAt is unknown', () => {
    const v = describeDeclaredStatus(status('blocked'), {}, NOW)!
    expect(v.lastEventAgo).toBeNull()
    expect(v.tooltip).toBe('BLOCKED · "doing the thing" · declared 12 min ago')
  })

  it('marks a quiet running status stale and says so in the tooltip', () => {
    const v = describeDeclaredStatus(status('running'), { serverAt: NOW - 11 * MIN }, NOW)!
    expect(v.ring).toBe('stale')
    expect(v.stale).toBe(true)
    expect(v.tooltip).toBe('RUNNING (stale) · "doing the thing" · declared 12 min ago · last event 11 min ago')
  })

  it('carries a bounded next text', () => {
    const v = describeDeclaredStatus(status('running', { next: 'x'.repeat(1000) }), { serverAt: NOW }, NOW)!
    expect(v.next!.length).toBe(280)
    expect(v.next!.endsWith('…')).toBe(true)
  })
})

describe('isDeclaredRunningStale', () => {
  it('uses lastActivityAt when known, boundary inclusive at exactly 10 minutes', () => {
    expect(DECLARED_RUNNING_STALE_MS).toBe(600_000)
    const s = status('running', { updatedAt: NOW })
    expect(isDeclaredRunningStale(s, { serverAt: NOW - (10 * MIN - 1) }, NOW)).toBe(false)
    expect(isDeclaredRunningStale(s, { serverAt: NOW - 10 * MIN }, NOW)).toBe(true)
  })

  it('falls back to the declaration time when lastActivityAt is unknown', () => {
    expect(isDeclaredRunningStale(status('running', { updatedAt: NOW - (10 * MIN - 1) }), {}, NOW)).toBe(false)
    expect(isDeclaredRunningStale(status('running', { updatedAt: NOW - 10 * MIN }), {}, NOW)).toBe(true)
    expect(isDeclaredRunningStale(status('running', { updatedAt: NOW - 10 * MIN }), { serverAt: null, clientAt: null }, NOW)).toBe(true)
  })

  it('never applies to other states', () => {
    for (const state of ['idle', 'blocked', 'stalled', 'done', 'unknown'] as const) {
      expect(isDeclaredRunningStale(status(state, { updatedAt: NOW - 60 * MIN }), { serverAt: NOW - 60 * MIN }, NOW)).toBe(false)
    }
  })
})

describe('formatAge', () => {
  it('formats each range', () => {
    expect(formatAge(0)).toBe('just now')
    expect(formatAge(59_999)).toBe('just now')
    expect(formatAge(MIN)).toBe('1 min ago')
    expect(formatAge(59 * MIN + 59_000)).toBe('59 min ago')
    expect(formatAge(60 * MIN)).toBe('1 h ago')
    expect(formatAge(47 * 60 * MIN)).toBe('47 h ago')
    expect(formatAge(48 * 60 * MIN)).toBe('2 d ago')
    expect(formatAge(-5000)).toBe('just now')
  })
})

describe('boundText', () => {
  it('flattens control characters and caps length', () => {
    expect(boundText('a\nb\t c\u0000d')).toBe('a b c d')
    expect(boundText('abcdef', 4)).toBe('abc…')
    expect(boundText('abcd', 4)).toBe('abcd')
  })
})

describe('freshest evidence (client clock vs server clock)', () => {
  const running = status('running', { updatedAt: NOW - 30 * MIN })

  it('uses the larger of the server and client times: a recent client event beats an old list time', () => {
    const v = describeDeclaredStatus(running, { serverAt: NOW - 15 * MIN, clientAt: NOW - 1 * MIN, working: true }, NOW)!
    expect(v.stale).toBe(false)
    expect(v.ring).toBe('running')
    expect(v.lastEventAgo).toBe('1 min ago')
  })

  it('also takes the server time when it is the fresher one', () => {
    expect(lastKnownEventAt({ serverAt: NOW - 2 * MIN, clientAt: NOW - 9 * MIN })).toBe(NOW - 2 * MIN)
  })

  it('a working session this client has seen no event for is neither stale nor aged', () => {
    const v = describeDeclaredStatus(running, { serverAt: NOW - 15 * MIN, clientAt: null, working: true }, NOW)!
    expect(v.stale).toBe(false)
    expect(v.ring).toBe('running')
    expect(v.lastEventAgo).toBeNull()
    expect(v.tooltip).toBe('RUNNING \u00b7 "doing the thing" \u00b7 declared 30 min ago')
  })

  it('a working session this client DID watch go quiet for 10 minutes is stale', () => {
    const v = describeDeclaredStatus(running, { serverAt: NOW - 15 * MIN, clientAt: NOW - 10 * MIN, working: true }, NOW)!
    expect(v.stale).toBe(true)
    expect(v.lastEventAgo).toBe('10 min ago')
  })

  it('declared running, observed idle, both times 15 minutes old: stale', () => {
    const v = describeDeclaredStatus(running, { serverAt: NOW - 15 * MIN, clientAt: NOW - 15 * MIN, working: false }, NOW)!
    expect(v.stale).toBe(true)
    expect(v.lastEventAgo).toBe('15 min ago')
  })

  it('the 10 minute boundary is exact on the freshest time', () => {
    const at = (clientAt: number) => isDeclaredRunningStale(running, { serverAt: NOW - 60 * MIN, clientAt, working: false }, NOW)
    expect(at(NOW - (10 * MIN - 1))).toBe(false)
    expect(at(NOW - 10 * MIN)).toBe(true)
  })
})
