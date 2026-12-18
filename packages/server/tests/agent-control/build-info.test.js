/**
 * Staleness verdict + build identity (build-info.js): pure unit tests.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { computeStaleness, describeAdapter, getAdapterBuildInfo, stalenessWarning } from '../../src/agent-control/build-info.js'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

describe('computeStaleness', () => {
  it('behind: adapter has a lower semver than the daemon', () => {
    assert.equal(computeStaleness({ serverVersion: '0.11.9', commit: A }, { serverVersion: '0.11.12', serverCommit: B }), 'behind')
    assert.equal(computeStaleness({ serverVersion: '0.9.99' }, { serverVersion: '0.11.0' }), 'behind')
    assert.equal(computeStaleness({ serverVersion: '1.0.0-rc.1' }, { serverVersion: '1.0.0' }), 'behind')
  })

  it('ahead: adapter is newer than the daemon', () => {
    assert.equal(computeStaleness({ serverVersion: '0.12.0' }, { serverVersion: '0.11.12' }), 'ahead')
  })

  it('differs: same version, both commits are real SHAs and unequal', () => {
    assert.equal(computeStaleness({ serverVersion: '0.11.12', commit: A }, { serverVersion: '0.11.12', serverCommit: B }), 'differs')
  })

  it('current: same version and same commit (a short SHA is a prefix match)', () => {
    assert.equal(computeStaleness({ serverVersion: '0.11.12', commit: A }, { serverVersion: '0.11.12', serverCommit: A }), 'current')
    assert.equal(computeStaleness({ serverVersion: '0.11.12', commit: A }, { serverVersion: '0.11.12', serverCommit: A.slice(0, 8) }), 'current')
  })

  it("current: a daemon commit of the string 'unknown' (or missing) cannot make versions differ", () => {
    assert.equal(computeStaleness({ serverVersion: '0.11.12', commit: A }, { serverVersion: '0.11.12', serverCommit: 'unknown' }), 'current')
    assert.equal(computeStaleness({ serverVersion: '0.11.12', commit: A }, { serverVersion: '0.11.12', serverCommit: null }), 'current')
    assert.equal(computeStaleness({ serverVersion: '0.11.12', commit: null }, { serverVersion: '0.11.12', serverCommit: B }), 'current')
  })

  it('unknown: the adapter has no build identity (an unstamped bundle)', () => {
    assert.equal(computeStaleness({ serverVersion: null, commit: null }, { serverVersion: '0.11.12', serverCommit: B }), 'unknown')
    assert.equal(computeStaleness(null, { serverVersion: '0.11.12' }), 'unknown')
  })

  it('unknown: malformed versions on either side', () => {
    assert.equal(computeStaleness({ serverVersion: 'banana' }, { serverVersion: '0.11.12' }), 'unknown')
    assert.equal(computeStaleness({ serverVersion: '0.11' }, { serverVersion: '0.11.12' }), 'unknown')
    assert.equal(computeStaleness({ serverVersion: '0.11.12' }, { serverVersion: 'not-a-version' }), 'unknown')
    assert.equal(computeStaleness({ serverVersion: '0.11.12' }, { serverVersion: null }), 'unknown')
    assert.equal(computeStaleness({ serverVersion: '0.11.12' }, null), 'unknown')
  })
})

describe('getAdapterBuildInfo / describeAdapter', () => {
  it('from a source checkout reports the package version, no commit, source=checkout', () => {
    const info = getAdapterBuildInfo()
    assert.equal(info.source, 'checkout')
    assert.equal(info.commit, null)
    assert.match(info.serverVersion, /^\d+\.\d+\.\d+/)
  })

  it('describeAdapter carries exactly serverVersion, commit, source, staleness', () => {
    const d = describeAdapter({ serverVersion: '0.11.9', commit: A, source: 'bundle' }, { serverVersion: '0.11.12' })
    assert.deepEqual(d, { serverVersion: '0.11.9', commit: A, source: 'bundle', staleness: 'behind' })
  })
})

describe('stalenessWarning', () => {
  const daemon = { serverVersion: '0.11.12', serverCommit: B }
  it('warns for behind / differs / unknown, naming the rebuild script', () => {
    const behind = stalenessWarning(describeAdapter({ serverVersion: '0.11.9', commit: A, source: 'bundle' }, daemon), daemon)
    assert.match(behind, /^WARNING: this agent-control build \(0\.11\.9, a{12}\) is behind the daemon it connected to \(0\.11\.12\)\./)
    assert.match(behind, /scripts\/build-agent-control-bundle\.mjs/)
    assert.match(stalenessWarning(describeAdapter({ serverVersion: '0.11.12', commit: A, source: 'bundle' }, daemon), daemon), /different commit/)
    assert.match(stalenessWarning(describeAdapter({ serverVersion: null, commit: null, source: 'unknown' }, daemon), daemon), /no recorded build identity/)
  })

  it('is silent for current and ahead', () => {
    assert.equal(stalenessWarning(describeAdapter({ serverVersion: '0.11.12', commit: B, source: 'bundle' }, daemon), daemon), null)
    assert.equal(stalenessWarning(describeAdapter({ serverVersion: '0.12.0', commit: A, source: 'bundle' }, daemon), daemon), null)
  })
})

describe('stalenessWarning wording for unknown', () => {
  it('blames the adapter when it has no build identity', () => {
    const adapter = describeAdapter({ serverVersion: null, commit: null, source: 'unknown' }, { serverVersion: '0.11.12' })
    const line = stalenessWarning(adapter, { serverVersion: '0.11.12' })
    assert.match(line, /has no recorded build identity/)
    assert.ok(!/daemon .*did not report/.test(line))
  })

  it('blames the daemon when it reports no or a malformed version', () => {
    for (const daemon of [{ serverVersion: null }, { serverVersion: 'nope' }, null]) {
      const adapter = describeAdapter({ serverVersion: '0.11.12', commit: null, source: 'bundle' }, daemon)
      assert.equal(adapter.staleness, 'unknown')
      const line = stalenessWarning(adapter, daemon)
      assert.match(line, /daemon .*did not report a comparable version/)
      assert.ok(!/no recorded build identity/.test(line))
    }
  })

  it('is total: odd inputs never throw', () => {
    assert.doesNotThrow(() => stalenessWarning({ staleness: 'unknown' }, undefined))
    assert.equal(stalenessWarning({ staleness: 'current' }, null), null)
  })
})
