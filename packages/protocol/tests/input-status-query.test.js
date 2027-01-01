import { it } from 'node:test'
import assert from 'node:assert/strict'
import { ClientMessageSchema, InputStatusQuerySchema } from '../src/schemas/client.ts'
import { CLIENT_CAPABILITIES } from '../src/index.ts'

it('accepts a bounded input status query with optional attempts', () => {
  const query = { type: 'input_status_query', sessionId: 's1', requests: [{ clientMessageId: 'm1' }, { clientMessageId: 'm2', attempt: 2 }] }
  assert.deepEqual(ClientMessageSchema.parse(query), query)
  assert.ok(InputStatusQuerySchema.safeParse({ ...query, requests: Array.from({ length: 64 }, () => query.requests[0]) }).success)
  for (const requests of [[], Array.from({ length: 65 }, () => query.requests[0]), [{ clientMessageId: '' }], [{ clientMessageId: 'm1', attempt: 0 }], [{ clientMessageId: 'm1', attempt: 1.5 }], [{ clientMessageId: 'm1', attempt: Number.MAX_SAFE_INTEGER + 1 }]]) {
    assert.equal(InputStatusQuerySchema.safeParse({ ...query, requests }).success, false)
  }
  assert.equal(InputStatusQuerySchema.safeParse({ ...query, sessionId: '' }).success, false)
  assert.equal(InputStatusQuerySchema.safeParse({ ...query, sessionId: 's'.repeat(129) }).success, false)
  assert.ok(CLIENT_CAPABILITIES.mobile.includes('input_status_query_v1'))
  assert.ok(CLIENT_CAPABILITIES.desktop.includes('input_status_query_v1'))
})
