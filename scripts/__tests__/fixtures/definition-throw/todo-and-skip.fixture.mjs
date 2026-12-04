// Fixture (#7739): a failing TODO test and a skipped test. `not ok ... # TODO`
// is a sanctioned, non-failing outcome and must not trip the guard.
import { it } from 'node:test'
import assert from 'node:assert/strict'
it('passes', () => {})
it('is a known failure', { todo: true }, () => { assert.equal(1, 2) })
it('is skipped', { skip: true }, () => { assert.equal(1, 2) })
