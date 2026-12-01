import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { mapAcpToolCallToPermissionInput } from '../src/acp-permission-bridge.js'

// The session cwd has more than one canonical spelling on a Windows runner whose temp directory
// is an 8.3 short path: `realpathSync` keeps `SERVIC~1`, `realpathSync.native` expands it to
// `ServiceProfiles`. A benign target must be judged inside the cwd whichever spelling it is
// written in; only a target under neither spelling is outside. The canonicalisers are injected, so
// this runs the same on every host (nothing here exists on disk: the component walk appends
// the missing tail).
describe('outside-cwd containment across the cwd\'s canonical spellings', () => {
  const SHORT = '/virt/SERVIC~1/proj'
  const LONG = '/virt/ServiceProfiles/proj'
  const outside = (path, realpathFns) =>
    mapAcpToolCallToPermissionInput({ kind: 'edit', locations: [{ path }] }, { cwd: SHORT, realpathFns }).requirePrompt

  const BOTH = [() => SHORT, () => LONG]

  it('a relative target and an absolute one in either spelling are inside', () => {
    for (const path of ['src/a.js', `${SHORT}/x.txt`, `${LONG}/x.txt`, `${LONG}/deep/er/x.txt`]) {
      assert.equal(outside(path, BOTH), false, path)
    }
  })

  it('a real outside target is still outside, however it is spelled', () => {
    for (const path of ['../escape.txt', '/virt/other/x', `${LONG}/../other/x`, '/virt/ServiceProfiles/projX/y', '/virt/SERVIC~1/projX/y']) {
      assert.equal(outside(path, BOTH), true, path)
    }
  })

  it('with only one spelling available, the other spelling is judged outside (the mismatch this guards)', () => {
    assert.equal(outside(`${LONG}/x.txt`, [() => SHORT]), true)
    assert.equal(outside(`${SHORT}/x.txt`, [() => LONG]), false, 'the raw cwd spelling is always accepted')
  })

  it('a cwd no canonicaliser can resolve is never treated as containing anything canonical', () => {
    assert.equal(outside('src/a.js', [() => { throw new Error('ENOENT') }]), true)
  })
})
