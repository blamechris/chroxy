import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ExternalSessionEntrySchema, ServerExternalSessionsSnapshotSchema } from '../src/schemas/index.ts'

const entry = (status) => ({
  source: 'claude-hooks', sessionId: 's1', name: 'chroxy', project: 'chroxy', cwd: '/x/chroxy',
  status, subagents: 0, lastActivityTs: 1_800_000_000_000,
})

describe('external session entry status (#9529)', () => {
  for (const status of ['running', 'idle', 'waiting']) {
    it(`accepts ${status}`, () => {
      assert.equal(ExternalSessionEntrySchema.safeParse(entry(status)).success, true)
    })
  }

  it('rejects an unknown status', () => {
    assert.equal(ExternalSessionEntrySchema.safeParse(entry('blocked')).success, false)
  })

  it('a snapshot carrying a waiting entry is valid', () => {
    const snap = {
      type: 'external_sessions_snapshot',
      generatedAt: new Date(1_800_000_000_000).toISOString(),
      sessions: [entry('waiting')],
    }
    assert.equal(ServerExternalSessionsSnapshotSchema.safeParse(snap).success, true)
  })
})
