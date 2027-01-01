import { it } from 'node:test'
import assert from 'node:assert/strict'
import { ServerResultSchema } from '../dist/schemas/index.js'

it('result attempt is optional and bounded to positive safe integers', () => {
  assert.equal(ServerResultSchema.safeParse({ type: 'result' }).success, true)
  for (const attempt of [1, 12, Number.MAX_SAFE_INTEGER]) {
    const parsed = ServerResultSchema.parse({ type: 'result', attempt })
    assert.equal(parsed.attempt, attempt)
  }
  for (const attempt of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '12', null]) {
    assert.equal(ServerResultSchema.safeParse({ type: 'result', attempt }).success, false)
  }
})
