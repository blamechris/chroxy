/**
 * The native-resume ownership binding digests a directory's (dev, ino, uid) and is
 * PERSISTED: a restore recomputes it and compares. So for every ID a Number holds
 * exactly the digest must be byte-for-byte what it always was (golden values below,
 * computed on the code before #9351), while two IDs that collide only as Numbers
 * must now digest differently. The fake stat hands back Number(id) for a plain stat
 * and the exact BigInt for `{ bigint: true }`.
 */

import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { bindNativeOwnership } from '../src/codex-native-resume.js'

const HOME = '/synthetic/native-home'
const CWD = '/synthetic/work-dir'
const OPTS = { cwd: CWD, codexHome: HOME, machineId: 'machine-a', ownerId: 'owner-a' }

afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
})

// Every path is its own realpath; every stat is a directory with `ids[path]`.
function fakeFs(ids) {
  mock.method(fs, 'realpathSync', (p) => p)
  mock.method(fs, 'statSync', (p, opts) => {
    const { dev, ino, uid } = ids[p]
    const out = opts?.bigint ? { dev, ino, uid: BigInt(uid) } : { dev: Number(dev), ino: Number(ino), uid }
    return { ...out, isDirectory: () => true }
  })
  syncBuiltinESMExports()
}

// Computed on the code at f2b4ee6e3 (before #9351), with these exact fake stats.
const GOLDEN = {
  store: '19c8bc332633e731400d356b195fe985999491cf36c4b04f9ffc22fe8635c164',
  cwd: '6faed46f4ee64ffd7f7a0d62cbb40c714fdd7165fc9a19e02621726d6cd814f6',
  host: '2e431b0529392d9efcd16d1ad9a4ee73e1d200d1fcafea4aff3a2a34b84109aa',
  zeroStore: '0e915ffe4301be006998f28cdabdd0159f1ff97f969e48ddb4f7c06601dad9ce',
}

describe('native ownership binding keeps its digest for exact IDs and separates colliding ones (#9351)', () => {
  it('is byte-identical to the pre-change digest for IDs a Number holds exactly', () => {
    fakeFs({ [HOME]: { dev: 16777234n, ino: 12345678n, uid: 501 }, [CWD]: { dev: 16777234n, ino: 9007199254740991n, uid: 501 } })
    const b = bindNativeOwnership(OPTS)
    assert.equal(b.storeBinding, GOLDEN.store)
    assert.equal(b.cwdBinding, GOLDEN.cwd)
    assert.equal(b.hostBinding, GOLDEN.host)
  })

  it('a no-inode filesystem (ino 0n) digests as 0, as before', () => {
    fakeFs({ [HOME]: { dev: 7n, ino: 0n, uid: 501 }, [CWD]: { dev: 7n, ino: 0n, uid: 501 } })
    const b = bindNativeOwnership(OPTS)
    assert.equal(b.storeBinding, GOLDEN.zeroStore)
  })

  it('digests two directories whose IDs collide only as Numbers differently', () => {
    const A = (1n << 60n) + 1n
    const B = (1n << 60n) + 2n
    fakeFs({ [HOME]: { dev: 1n, ino: A, uid: 501 }, [CWD]: { dev: 1n, ino: A, uid: 501 } })
    const a = bindNativeOwnership(OPTS)
    mock.restoreAll()
    fakeFs({ [HOME]: { dev: 1n, ino: B, uid: 501 }, [CWD]: { dev: 1n, ino: B, uid: 501 } })
    const b = bindNativeOwnership(OPTS)
    assert.notEqual(a.storeBinding, b.storeBinding)
    assert.notEqual(a.cwdBinding, b.cwdBinding)
  })
})
