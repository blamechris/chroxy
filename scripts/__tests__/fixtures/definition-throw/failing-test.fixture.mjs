// Fixture (#7739): an ordinary failing test, which the runner already reports as `# fail 1`.
import { it } from 'node:test'
import assert from 'node:assert/strict'
it('fails normally', () => { assert.equal(1, 2) })
