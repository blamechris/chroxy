import { it } from 'node:test'
import assert from 'node:assert/strict'
import { ServerFailedRestoreActionResultSchema } from '../dist/schemas/server/session.js'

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
