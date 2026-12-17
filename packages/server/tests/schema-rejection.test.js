import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ClientMessageSchema } from '../src/ws-schemas.js'
import {
  describeSchemaRejection,
  MAX_REJECTION_ISSUES,
  MAX_REJECTION_MESSAGE_LENGTH,
} from '../src/utils/schema-rejection.js'

describe('describeSchemaRejection (#9785)', () => {
  it('joins the field name and the schema message', () => {
    assert.equal(
      describeSchemaRejection([{ path: ['name'], message: 'Too big: expected string to have <=200 characters', code: 'too_big' }]),
      'name: Too big: expected string to have <=200 characters',
    )
  })

  it('names nested fields and array positions', () => {
    const out = describeSchemaRejection([{ path: ['items', 2, 'id'], message: 'bad', code: 'custom' }])
    assert.equal(out, 'items[2].id: bad')
  })

  it('uses at most three issues and says how many more there were', () => {
    const issues = Array.from({ length: 5 }, (_, i) => ({ path: [`f${i}`], message: 'bad', code: 'custom' }))
    const out = describeSchemaRejection(issues)
    assert.equal(MAX_REJECTION_ISSUES, 3)
    assert.ok(out.includes('f2') && !out.includes('f3'), out)
    assert.ok(out.endsWith('and 2 more'), out)
  })

  it('is cut to the bound', () => {
    const out = describeSchemaRejection([{ path: ['a'], message: 'm'.repeat(2000), code: 'custom' }])
    assert.equal(out.length, MAX_REJECTION_MESSAGE_LENGTH)
  })

  it('never carries a key the client invented: unknown keys and non-identifier path segments', () => {
    const key = ['client', 'chosen', 'key'].join('-')
    const out = describeSchemaRejection([
      { path: [], code: 'unrecognized_keys', message: `Unrecognized key: "${key}"` },
      { path: ['map', key], code: 'invalid_key', message: `Invalid key ${key}` },
    ])
    assert.ok(!out.includes(key), out)
  })

  it('has a sentence when there are no issues', () => {
    assert.equal(describeSchemaRejection([]), 'Message failed validation')
  })

  it('with the real schema, a duplicate context item id names context.items and stays within the cap', () => {
    const item = {
      id: 'dup-1', kind: 'text', mediaType: 'text/plain', sizeBytes: 1, lifetime: 'one_turn',
      provenance: { source: 'other' }, content: { type: 'text', text: 'x' },
    }
    const parsed = ClientMessageSchema.safeParse({
      type: 'input', data: 'hi', clientMessageId: 'm1', context: { version: 1, items: [item, item] },
    })
    assert.equal(parsed.success, false)
    const out = describeSchemaRejection(parsed.error.issues)
    assert.ok(out.startsWith('context.items: '), out)
    assert.ok(out.length <= MAX_REJECTION_MESSAGE_LENGTH)
  })
})
