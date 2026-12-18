import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ActivityEntrySchema,
  ServerActivityDeltaSchema,
  TURN_TERMINATION_REASONS,
  wasTurnTerminated,
} from '../src/index.ts'

describe('wasTurnTerminated (#9816)', () => {
  it('is true for every known reason and for a reason a newer server adds', () => {
    for (const reason of TURN_TERMINATION_REASONS) assert.equal(wasTurnTerminated(reason), true, reason)
    assert.equal(wasTurnTerminated('a_reason_added_by_a_newer_server'), true)
  })

  it('is false for an absent, empty or non-string value', () => {
    for (const value of [undefined, null, '', 0, false, {}, []]) assert.equal(wasTurnTerminated(value), false)
  })
})

describe('ActivityEntrySchema terminatedReason (#9816)', () => {
  const ended = { id: 't1', kind: 'tool', label: 'Bash', status: 'done', startedAt: 1, endedAt: 2 }

  it('accepts a done entry with a reason and keeps it', () => {
    const parsed = ActivityEntrySchema.safeParse({ ...ended, terminatedReason: 'user_stop' })
    assert.equal(parsed.success, true)
    assert.equal(parsed.data.terminatedReason, 'user_stop')
  })

  it('still accepts an entry without one', () => {
    assert.equal(ActivityEntrySchema.safeParse(ended).success, true)
  })

  it('refuses an empty reason', () => {
    assert.equal(ActivityEntrySchema.safeParse({ ...ended, terminatedReason: '' }).success, false)
  })

  it('the status enum did not grow: an ended delta for a stopped call carries done', () => {
    const msg = { type: 'activity_delta', sessionId: 's', schemaVersion: 1, op: 'ended', entry: { ...ended, terminatedReason: 'user_stop' } }
    assert.equal(ServerActivityDeltaSchema.safeParse(msg).success, true)
    assert.equal(ServerActivityDeltaSchema.safeParse({ ...msg, entry: { ...ended, status: 'stopped' } }).success, false)
  })
})
