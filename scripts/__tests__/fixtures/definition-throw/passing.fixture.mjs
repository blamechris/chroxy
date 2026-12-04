// Fixture (#7739): an ordinary passing run, the control for the definition-time guard.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
describe('a suite', () => { it('passes', () => { assert.equal(1, 1) }) })
