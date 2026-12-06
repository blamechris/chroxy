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

// storeBinding with one of dev/ino at the given value and the other held at a small
// value (dev 7, ino 42). Computed on the code at f2b4ee6e3 (before #9351), whose plain
// statSync these fakes answer with Number(id): so the base digest of 2^53+1 equals that
// of 2^53, and is deliberately not recorded here.
const P = 2n ** 53n
const BOUNDARY_GOLDEN = [
  ['dev', 0n, 'd954ccba7f2d638f93d30f1938006740e6c0e195ee3661bf830b60a8dc1e78e7'],
  ['dev', P - 1n, '2b8e5bc57cf61f69165246188cd449272256022a95a7904cafbd027002637f66'],
  ['dev', P, '5efbc21eb5667fa6e49e9d5dafbe09ca8e51c03550f38c647dd8616547c29b6c'],
  ['dev', P + 2n, 'd8d166cc5b42f184762635cf4b55a34368362492f47e978d2f71991e004ab726'],
  ['ino', 0n, '0e915ffe4301be006998f28cdabdd0159f1ff97f969e48ddb4f7c06601dad9ce'],
  ['ino', P - 1n, '06fb52c29465bf87a37d18e77a1fd5ecf31ebff9efd8ad20aa1b7567711d86a4'],
  ['ino', P, '3849696eb5ef66c7f16410d84861ecea136cadcd6bbbdf336454d8525d36f202'],
  ['ino', P + 2n, '2439b758c5f3e430821a5e772e181207e35288b9ec0605e0f002f9a3a7c96d26'],
]
const storeBindingWith = (field, v) => {
  fakeFs({ [HOME]: { dev: 7n, ino: 42n, uid: 501, [field]: v }, [CWD]: { dev: 7n, ino: 42n, uid: 501 } })
  return bindNativeOwnership(OPTS).storeBinding
}

describe('every exactly representable file ID keeps its pre-change digest (#9351)', () => {
  for (const [field, v, golden] of BOUNDARY_GOLDEN) {
    it(`${field} = ${v} digests as before`, () => {
      assert.equal(storeBindingWith(field, v), golden)
    })
  }

  it('2^53+1 (not representable) no longer digests like 2^53, with which it collides as a Number', () => {
    for (const field of ['dev', 'ino']) {
      assert.notEqual(storeBindingWith(field, P + 1n), storeBindingWith(field, P), field)
    }
  })
})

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
