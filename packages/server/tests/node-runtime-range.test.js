import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { NODE_RANGE_TEXT, parseNodeVersion, compareNodeVersions, satisfiesNodeRange } from '../src/node-runtime-range.js'

const cases = JSON.parse(readFileSync(new URL('./fixtures/node-range-cases.json', import.meta.url)))

describe('Node.js runtime range', () => {
  it('uses the shared range', () => assert.equal(NODE_RANGE_TEXT, cases.range))
  for (const { version, ok } of cases.satisfies) {
    it(`${JSON.stringify(version)} ${ok ? 'satisfies' : 'does not satisfy'} the range`, () => {
      assert.equal(satisfiesNodeRange(version), ok)
    })
  }
  for (const [a, b] of cases.ascending) {
    it(`sorts ${a} before ${b} numerically`, () => {
      assert.equal(compareNodeVersions(a, b), -1)
      assert.equal(compareNodeVersions(b, a), 1)
    })
  }
  it('parses exactly three numeric parts and trims surrounding whitespace', () => {
    assert.deepEqual(parseNodeVersion(' \tv22.13.0\n'), [22, 13, 0])
    for (const value of [null, 22, {}, '22.13.0+build', '22.13.0-rc.1', '9007199254740992.0.0']) {
      assert.equal(parseNodeVersion(value), null)
    }
    assert.equal(compareNodeVersions('22.13.0', 'v22.13.0'), 0)
    assert.equal(compareNodeVersions([22, 13, 0], [22, 13, 1]), -1)
    assert.throws(() => compareNodeVersions('bad', '22.13.0'), TypeError)
  })
})
