import { it } from 'node:test'
import assert from 'node:assert/strict'
import { ServerFailedRestoreActionResultSchema, ServerFailedRestoresListSchema } from '../dist/schemas/server/session.js'

it('round-trips parked archive refusal reasons and rejects unknown reasons', () => {
  const result = { type: 'failed_restore_action_result', action: 'discard', ok: false, count: 0, kept: 1 }
  for (const reason of ['archive_full', 'archive_busy', 'archive_copy_mismatch', 'archive_record_too_large']) {
    assert.equal(ServerFailedRestoreActionResultSchema.parse({ ...result, reason }).reason, reason)
  }
  assert.equal(ServerFailedRestoreActionResultSchema.safeParse({ ...result, reason: 'unknown' }).success, false)
})


it('accepts a legacy action envelope and strips a benign extra field', async () => {
  const { FailedRestoreActionSchema } = await import('../dist/schemas/client.js')
  const request = { type: 'failed_restore_action', action: 'discard', sessionId: 'parked', requestId: 'request-1' }
  assert.deepEqual(FailedRestoreActionSchema.parse({ ...request, clientVersion: 'legacy' }), request)
})


it('round-trips optional startup provenance on failed-restore roster entries', () => {
  const row = { sessionId: 'parked', name: 'Parked', provider: 'codex', errorCode: 'RESTORE_FAILED', errorMessage: 'fixture' }
  const roster = restores => ({ type: 'failed_restores_list', generatedAt: 'now', restores })
  for (const fromStartup of [true, false, undefined]) {
    const entry = fromStartup === undefined ? row : { ...row, fromStartup }
    assert.deepEqual(ServerFailedRestoresListSchema.parse(roster([entry])).restores, [entry])
  }
  assert.equal(ServerFailedRestoresListSchema.safeParse(roster([{ ...row, fromStartup: 'true' }])).success, false)
})

it('round-trips optional worktree ownership on failed-restore roster entries', () => {
  const row = { sessionId: 'parked', name: 'Parked', provider: 'codex', errorCode: 'RESTORE_FAILED', errorMessage: 'fixture' }
  const roster = restores => ({ type: 'failed_restores_list', generatedAt: 'now', restores })
  for (const worktreeBacked of [true, false, undefined]) {
    const entry = worktreeBacked === undefined ? row : { ...row, worktreeBacked }
    assert.deepEqual(ServerFailedRestoresListSchema.parse(roster([entry])).restores, [entry])
  }
  assert.equal(ServerFailedRestoresListSchema.safeParse(roster([{ ...row, worktreeBacked: 'true' }])).success, false)
})

it('accepts optional automatic capacity evidence and omits it for older roster entries', () => {
  const row = { sessionId: 'parked', name: 'Parked', provider: 'codex', errorCode: 'RESTORE_FAILED', errorMessage: 'fixture' }
  const roster = entry => ({ type: 'failed_restores_list', generatedAt: 'now', restores: [entry] })
  const withReason = { ...row, automaticArchiveReason: 'archive_full' }
  assert.deepEqual(ServerFailedRestoresListSchema.parse(roster(withReason)).restores, [withReason])
  assert.deepEqual(ServerFailedRestoresListSchema.parse(roster(row)).restores, [row])
  for (const automaticArchiveReason of ['archive_busy', 'archive_record_too_large', 'failed', 'unknown', null]) {
    assert.equal(ServerFailedRestoresListSchema.safeParse(roster({ ...row, automaticArchiveReason })).success, false)
  }
})
