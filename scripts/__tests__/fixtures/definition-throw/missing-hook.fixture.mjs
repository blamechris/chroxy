// Fixture for assert-test-count.test.mjs (#7739). NOT a real test: it is
// deliberately broken and is only ever run as a child of that harness.
// `beforeEach` is used but never imported, so the describe body throws at
// DEFINITION time and its two tests are never registered.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

describe('suite that runs fine', () => {
  it('passes', () => { assert.equal(1, 1) })
})

describe('suite whose BODY throws at definition time', () => {
  beforeEach(() => {})
  it('would have caught a real bug, but never runs', () => {
    assert.equal('this assertion', 'never executes')
  })
  it('neither does this one', () => { assert.fail('never reached') })
})
