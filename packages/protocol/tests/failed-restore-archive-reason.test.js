import { it } from 'node:test'
import assert from 'node:assert/strict'
import { ServerFailedRestoreActionResultSchema } from '../dist/schemas/server/session.js'

it('round-trips both parked archive refusal reasons and rejects unknown reasons', () => {
  const result = { type: 'failed_restore_action_result', action: 'discard', ok: false, count: 0, kept: 1 }
  for (const reason of ['archive_full', 'archive_record_too_large']) {
    assert.equal(ServerFailedRestoreActionResultSchema.parse({ ...result, reason }).reason, reason)
  }
  assert.equal(ServerFailedRestoreActionResultSchema.safeParse({ ...result, reason: 'unknown' }).success, false)
})
