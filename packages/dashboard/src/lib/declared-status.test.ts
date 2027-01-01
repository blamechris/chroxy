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
  pickDeclaredStatus,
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
  it('uses the last event when it is later than the declaration, boundary inclusive at exactly 10 minutes', () => {
    expect(DECLARED_RUNNING_STALE_MS).toBe(600_000)
    const s = status('running', { updatedAt: NOW - 60 * MIN })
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
  it('reserves the ellipsis without splitting a character in flattened text (#10368)', () => {
    expect(boundText('a\nb😀x', 5)).toBe('a b…')
    expect(boundText('a\nb😀', 5)).toBe('a b😀')
  })

  it('flattens control characters and caps length', () => {
    expect(boundText('a\nb\t c\u0000d')).toBe('a b c d')
    expect(boundText('abcdef', 4)).toBe('abc…')
    expect(boundText('abcd', 4)).toBe('abcd')
  })
})

describe('staleness is judged only for a session that is not working', () => {
  const running = status('running', { updatedAt: NOW - 30 * MIN })

  it('working with old client and server times: not stale, no last-event age', () => {
    const v = describeDeclaredStatus(running, { serverAt: NOW - 11 * MIN, clientAt: NOW - 11 * MIN, working: true }, NOW)!
    expect(v.stale).toBe(false)
    expect(v.ring).toBe('running')
    expect(v.lastEventAgo).toBeNull()
    expect(v.tooltip).toBe('RUNNING \u00b7 "doing the thing" \u00b7 declared 30 min ago')
  })

  it('working with a fresh client time: not stale, no last-event age', () => {
    const v = describeDeclaredStatus(running, { serverAt: NOW - 15 * MIN, clientAt: NOW - 1 * MIN, working: true }, NOW)!
    expect(v.stale).toBe(false)
    expect(v.lastEventAgo).toBeNull()
  })

  it('working with no times at all: not stale', () => {
    expect(isDeclaredRunningStale(running, { working: true }, NOW)).toBe(false)
    expect(lastKnownEventAt({ working: true })).toBeNull()
  })

  it('not working: stale exactly at 10 minutes on the later time, not one millisecond earlier', () => {
    expect(isDeclaredRunningStale(running, { serverAt: NOW - 60 * MIN, clientAt: NOW - 10 * MIN }, NOW)).toBe(true)
    expect(isDeclaredRunningStale(running, { serverAt: NOW - 60 * MIN, clientAt: NOW - (10 * MIN - 1) }, NOW)).toBe(false)
  })

  it('not working: the later of the two times is the age shown, either way round', () => {
    const a = describeDeclaredStatus(running, { serverAt: NOW - 2 * MIN, clientAt: NOW - 9 * MIN }, NOW)!
    const b = describeDeclaredStatus(running, { serverAt: NOW - 9 * MIN, clientAt: NOW - 2 * MIN }, NOW)!
    expect(a.lastEventAgo).toBe('2 min ago')
    expect(b.lastEventAgo).toBe('2 min ago')
  })

  it('not working, neither time known, declaration 10 minutes old: stale', () => {
    const v = describeDeclaredStatus(status('running', { updatedAt: NOW - 10 * MIN }), {}, NOW)!
    expect(v.stale).toBe(true)
    expect(v.lastEventAgo).toBeNull()
  })
})

describe('boundText bidirectional controls', () => {
  it('replaces direction marks, embeddings, overrides and isolates with spaces', () => {
    const marks = ['\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069']
    for (const m of marks) expect(boundText(`a${m}b`)).toBe('a b')
  })
})

describe('pickDeclaredStatus', () => {
  const row = status('running', { summary: 'row', updatedAt: NOW - 5 * MIN })
  const live = status('blocked', { summary: 'live', updatedAt: NOW - 1 * MIN })
  it('returns the row when only the row exists', () => {
    expect(pickDeclaredStatus(row, undefined)).toBe(row)
    expect(pickDeclaredStatus(row, null)).toBe(row)
  })
  it('returns the live state when only it exists', () => {
    expect(pickDeclaredStatus(undefined, live)).toBe(live)
    expect(pickDeclaredStatus(null, live)).toBe(live)
  })
  it('returns the later one when both exist, either way round', () => {
    expect(pickDeclaredStatus(row, live)).toBe(live)
    expect(pickDeclaredStatus(live, row)).toBe(live)
  })
  it('keeps the row on equal times', () => {
    expect(pickDeclaredStatus(row, { ...row })).toBe(row)
  })
  it('returns undefined when neither exists', () => {
    expect(pickDeclaredStatus(undefined, undefined)).toBeUndefined()
    expect(pickDeclaredStatus(null, null)).toBeUndefined()
  })
})

describe('a declaration counts as a sign of life', () => {
  const MS = 1000
  it('last event 30 min ago, declared just now: not stale, both ages reported', () => {
    const v = describeDeclaredStatus(status('running', { updatedAt: NOW }), { serverAt: NOW - 30 * MIN }, NOW)!
    expect(v.stale).toBe(false)
    expect(v.ring).toBe('running')
    expect(v.tooltip).toBe('RUNNING \u00b7 "doing the thing" \u00b7 declared just now \u00b7 last event 30 min ago')
  })

  it('the same session 9 min 59 s after the declaration is not stale; at exactly 10 min it is', () => {
    const declaredAt = NOW - (10 * MIN - 1 * MS)
    expect(isDeclaredRunningStale(status('running', { updatedAt: declaredAt }), { serverAt: declaredAt - 30 * MIN }, NOW)).toBe(false)
    expect(isDeclaredRunningStale(status('running', { updatedAt: NOW - 10 * MIN }), { serverAt: NOW - 40 * MIN }, NOW)).toBe(true)
  })

  it('declared 30 min ago, last event just now: not stale', () => {
    expect(isDeclaredRunningStale(status('running', { updatedAt: NOW - 30 * MIN }), { serverAt: NOW }, NOW)).toBe(false)
  })

  it('no known event, declared 10 min ago: stale', () => {
    expect(isDeclaredRunningStale(status('running', { updatedAt: NOW - 10 * MIN }), {}, NOW)).toBe(true)
  })

  it('working is never stale, whatever the times', () => {
    expect(isDeclaredRunningStale(status('running', { updatedAt: NOW - 90 * MIN }), { serverAt: NOW - 90 * MIN, clientAt: NOW - 90 * MIN, working: true }, NOW)).toBe(false)
  })
})

describe('background work stopped with the last turn (#9808)', () => {
  it('replaces a declared running mark on a session that is not working', () => {
    const v = describeDeclaredStatus(status('running'), { serverAt: NOW - MIN, backgroundStopped: true }, NOW)!
    expect(v.ring).toBe('background-stopped')
    expect(v.label).toBe('BACKGROUND WORK STOPPED')
    expect(v.tooltip.startsWith('BACKGROUND WORK STOPPED with the turn (declared RUNNING)')).toBe(true)
    expect(v.stale).toBe(false)
  })

  it('wins over the stale reading, which would say the session went quiet', () => {
    const v = describeDeclaredStatus(status('running'), { serverAt: NOW - 30 * MIN, clientAt: NOW - 30 * MIN, backgroundStopped: true }, NOW)!
    expect(v.ring).toBe('background-stopped')
  })

  it('is not drawn for a session that is working (a new turn has started)', () => {
    const v = describeDeclaredStatus(status('running'), { serverAt: NOW, working: true, backgroundStopped: true }, NOW)!
    expect(v.ring).toBe('running')
  })

  it('changes nothing for a declared state other than running, or without the flag', () => {
    expect(describeDeclaredStatus(status('blocked'), { serverAt: NOW, backgroundStopped: true }, NOW)!.ring).toBe('blocked')
    expect(describeDeclaredStatus(status('running'), { serverAt: NOW - MIN }, NOW)!.ring).toBe('running')
  })
})
