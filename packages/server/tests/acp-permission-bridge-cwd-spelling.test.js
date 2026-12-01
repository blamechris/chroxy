import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

import { mapAcpToolCallToPermissionInput } from '../src/acp-permission-bridge.js'

// The session cwd has more than one canonical spelling on a Windows runner whose temp directory
// is an 8.3 short path: `realpathSync` keeps `SERVIC~1`, `realpathSync.native` expands it to
// `ServiceProfiles`. A benign target must be judged inside the cwd whichever spelling it is
// written in; only a target under neither spelling is outside. The canonicalisers are injected, so
// this runs the same on every host (nothing here exists on disk: the component walk appends
// the missing tail). Every path is built with the host's own path functions from a virtual
// root, so a drive letter or separator is native wherever this runs.
const ROOT = resolve(sep, 'virt')
const SHORT = join(ROOT, 'SERVIC~1', 'proj')
const LONG = join(ROOT, 'ServiceProfiles', 'proj')
const rel = (...parts) => parts.join(sep)

describe('outside-cwd containment across the cwd\'s canonical spellings', () => {
  const outside = (path, realpathFns) =>
    mapAcpToolCallToPermissionInput({ kind: 'edit', locations: [{ path }] }, { cwd: SHORT, realpathFns }).requirePrompt

  const BOTH = [() => SHORT, () => LONG]

  it('a relative target and an absolute one in either spelling are inside', () => {
    for (const path of [rel('src', 'a.js'), join(SHORT, 'x.txt'), join(LONG, 'x.txt'), join(LONG, 'deep', 'er', 'x.txt')]) {
      assert.equal(outside(path, BOTH), false, path)
    }
  })

  it('a real outside target is still outside, however it is spelled', () => {
    for (const path of [
      rel('..', 'escape.txt'),
      join(ROOT, 'other', 'x'),
      rel(LONG, '..', 'other', 'x'), // the `..` survives to the walk
      `${LONG}X${sep}y`, // a sibling that merely shares the prefix
      `${SHORT}X${sep}y`,
    ]) {
      assert.equal(outside(path, BOTH), true, path)
    }
  })

  it('with only one spelling available, the other spelling is judged outside (the mismatch this guards)', () => {
    assert.equal(outside(join(LONG, 'x.txt'), [() => SHORT]), true)
    assert.equal(outside(join(SHORT, 'x.txt'), [() => LONG]), false, 'the raw cwd spelling is always accepted')
  })

  it('a cwd no canonicaliser can resolve is never treated as containing anything canonical', () => {
    assert.equal(outside(rel('src', 'a.js'), [() => { throw new Error('ENOENT') }]), true)
  })
})

describe('the production default canonicalisers', () => {
  const make = () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-acp-spelling-')))
    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  }
  const map = (dir, path) => mapAcpToolCallToPermissionInput({ kind: 'edit', locations: [{ path }] }, { cwd: dir })

  it('uses realpathSync.native: a target written in the spelling it returns is inside', (t) => {
    const { dir, cleanup } = make()
    try {
      const alias = join(ROOT, 'alias-of-cwd')
      let nativeCalls = 0
      t.mock.method(realpathSync, 'native', () => { nativeCalls++; return alias })
      assert.equal(map(dir, join(alias, 'x.txt')).requirePrompt, false, 'the native spelling must be accepted')
      assert.ok(nativeCalls > 0, 'realpathSync.native was never asked')
      assert.equal(map(dir, join(ROOT, 'unrelated', 'x.txt')).requirePrompt, true)
    } finally { cleanup() }
  })

  it('uses realpathSync too: with the native one unavailable an in-cwd target is still inside', (t) => {
    const { dir, cleanup } = make()
    try {
      t.mock.method(realpathSync, 'native', () => { throw new Error('native unavailable') })
      assert.equal(map(dir, join('src', 'a.js')).requirePrompt, false, 'realpathSync must still canonicalise the cwd')
    } finally { cleanup() }
  })
})
