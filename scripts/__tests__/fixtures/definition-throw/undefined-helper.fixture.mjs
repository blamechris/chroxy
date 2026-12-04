// Fixture for assert-test-count.test.mjs (#7739). NOT a real test. The describe
// body throws at definition time for a reason that is NOT a missing hook import:
// it calls a helper that does not exist.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

describe('suite that runs fine', () => {
  it('passes', () => { assert.equal(1, 1) })
})

describe('suite whose body calls an undefined helper', () => {
  const rows = buildRowsThatDoNotExist()
  it('never runs', () => { assert.equal(rows.length, 0) })
})
