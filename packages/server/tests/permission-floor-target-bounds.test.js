import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs, { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { SKIP_NO_SYMLINK } from './helpers/symlink-support.js'
import {
  isFlooredTarget, FLOOR_MAX_TARGET_BYTES, FLOOR_MAX_TARGET_COMPONENTS, FLOOR_MAX_CALL_TARGETS, FLOOR_MAX_CALL_COMPONENTS,
  FLOOR_MAX_NAME_LENGTH, FLOOR_MAX_CALL_CANONICAL,
  FLOOR_MAX_CALL_WALK, FLOOR_MAX_CALL_BYTES,
} from '../src/permission-floor.js'

/**
 * The permission floor bounds the work it does per target: a path-tool target
 * longer than FLOOR_MAX_TARGET_BYTES (UTF-8) or with more than
 * FLOOR_MAX_TARGET_COMPONENTS components floors (a prompt, never a deny)
 * before any resolution or walk. Real paths sit far below both (see
 * docs/security/permission-floor.md §1), so these are positive controls too.
 */

const CWD = '/work/project'
const floored = (tool, file_path) => isFlooredTarget(tool, { file_path }, CWD)

// The filesystem calls the floor makes while `fn` runs, by function. The floor
// imports these by name, so the counting wrappers reach it through
// syncBuiltinESMExports. A count, unlike a duration, is the same on every runner.
const FS_CALLS = ['realpathSync', 'lstatSync', 'readlinkSync']
const countFsCalls = (fn) => {
  const calls = Object.fromEntries(FS_CALLS.map((name) => [name, 0]))
  // The path each realpath call was given, in order.
  const realpaths = []
  const originals = FS_CALLS.map((name) => fs[name])
  FS_CALLS.forEach((name, k) => {
    fs[name] = function (...args) {
      calls[name]++
      if (name === 'realpathSync') realpaths.push(String(args[0]))
      return originals[k].apply(this, args)
    }
  })
  syncBuiltinESMExports()
  try {
    const value = fn()
    return { value, calls, realpaths, total: FS_CALLS.reduce((sum, name) => sum + calls[name], 0) }
  } finally {
    FS_CALLS.forEach((name, k) => { fs[name] = originals[k] })
    syncBuiltinESMExports()
  }
}

// The times a name was Unicode-normalized while `fn` runs. The floor does that
// once per distinct non-ASCII name in a call (the canonical-name memo), so the
// count is the number of names folded, whatever the number of targets.
const countNormalizes = (fn) => {
  const original = String.prototype.normalize
  let normalizes = 0
  String.prototype.normalize = function (...args) { normalizes++; return original.apply(this, args) }
  try {
    const value = fn()
    return { value, normalizes }
  } finally {
    String.prototype.normalize = original
  }
}

// Both counts of one call: names folded and filesystem calls made.
const measure = (fn) => {
  const { value, total, calls } = countFsCalls(() => countNormalizes(fn))
  return { value: value.value, normalizes: value.normalizes, total, calls }
}

// The filesystem work of a call grows linearly with its targets: a third run
// gives the cost of one more target, and the many-target call stays within 10%
// (plus a few calls of slack) of the first call plus that cost per extra target.
// A walk that grows with the targets already walked (or re-resolves the base
// per component) overshoots by orders of magnitude, not by the 10%.
// `maxPerTarget` also caps that cost in absolute terms (about one call per path component walked), so a
// walk repeated a fixed number of times per target fails too.
const assertLinearFsCalls = (run, one, many, maxPerTarget) => {
  const three = run(3)
  const perTarget = (three.total - one.total) / 2
  const extraTargets = (FLOOR_MAX_CALL_TARGETS - 1) - 1
  const allowed = one.total + perTarget * extraTargets * 1.1 + 10
  assert.ok(perTarget <= maxPerTarget, `${perTarget} filesystem calls per further target, more than ${maxPerTarget}`)
  assert.ok(many.total <= allowed, `${many.total} filesystem calls for ${FLOOR_MAX_CALL_TARGETS - 1} targets; ${one.total} for one, ${perTarget} per further target`)
}

// Under the component bound but over the byte bound: 250-byte names.
const longNames = (count) => 'zz/' + ('n'.repeat(250) + '/').repeat(count) + 'f'

describe('floor: a target over the size bounds floors', () => {
  it('more components than the bound floors, on both floors', () => {
    const target = 'a/'.repeat(FLOOR_MAX_TARGET_COMPONENTS + 10)
    assert.equal(floored('Write', target), true)
    assert.equal(floored('Read', target), true)
  })

  it('`\\`-separated components count too', () => {
    // On win32 `\\` is the separator, so the component bound is what floors this;
    // on POSIX a target holding `\\` floors anyway.
    assert.equal(floored('Write', 'a\\'.repeat(FLOOR_MAX_TARGET_COMPONENTS + 10)), true)
  })

  it('more bytes than the bound floors, with few components', () => {
    const target = longNames(Math.ceil(FLOOR_MAX_TARGET_BYTES / 251) + 1)
    assert.ok(Buffer.byteLength(target) > FLOOR_MAX_TARGET_BYTES, 'premise: over the byte bound')
    assert.ok(target.split('/').length < FLOOR_MAX_TARGET_COMPONENTS, 'premise: under the component bound')
    assert.equal(floored('Read', target), true)
  })

  it('the byte bound counts UTF-8 bytes, not characters', () => {
    const target = 'zz/' + ('\u00E9'.repeat(100) + '/').repeat(21) + 'f'
    assert.ok(target.length <= FLOOR_MAX_TARGET_BYTES, 'premise: within the bound in characters')
    assert.ok(Buffer.byteLength(target) > FLOOR_MAX_TARGET_BYTES, 'premise: over it in UTF-8 bytes')
    assert.equal(floored('Read', target), true)
  })

  it('every path field and changes[] member is bounded', () => {
    const big = 'a/'.repeat(FLOOR_MAX_TARGET_COMPONENTS + 10)
    assert.equal(isFlooredTarget('Grep', { path: big, pattern: 'x' }, CWD), true)
    assert.equal(isFlooredTarget('NotebookEdit', { notebook_path: big }, CWD), true)
    assert.equal(isFlooredTarget('apply_patch', { file_path: CWD, changes: [{ path: 'src/a.js', kind: 'update' }, { path: big, kind: 'update' }] }, CWD), true)
  })

  it('a large over-bound target is floored before any filesystem call', () => {
    // Over the bound the verdict is decided on the target's size alone, so a
    // huge target costs no resolution and no walk.
    for (const target of ['a/'.repeat(32_000), 'a/../'.repeat(16_000) + 'x', longNames(4_000)]) {
      const { value, calls, total } = countFsCalls(() => floored('Write', target))
      assert.equal(value, true)
      assert.equal(total, 0, `filesystem calls for a ${target.length}-character target: ${JSON.stringify(calls)}`)
    }
    // Control: a target within the bounds is resolved, so the counter sees calls.
    assert.ok(countFsCalls(() => floored('Write', 'a/b.js')).total > 0, 'premise: a target within the bound is walked')
  })
})

describe('floor: one call\'s targets share a budget', () => {
  const patch = (paths) => ({ file_path: CWD, changes: paths.map((path) => ({ path, kind: 'update' })) })

  it('more targets than FLOOR_MAX_CALL_TARGETS floors', () => {
    const paths = Array.from({ length: FLOOR_MAX_CALL_TARGETS + 1 }, (_, i) => `src/f${i}.js`)
    assert.equal(isFlooredTarget('apply_patch', patch(paths), CWD), true)
  })

  it('more components in total than FLOOR_MAX_CALL_COMPONENTS floors', () => {
    const each = FLOOR_MAX_TARGET_COMPONENTS - 6
    const count = Math.floor(FLOOR_MAX_CALL_COMPONENTS / each) + 1
    assert.ok(count <= FLOOR_MAX_CALL_TARGETS, 'premise: under the target-count budget')
    const paths = Array.from({ length: count }, (_, i) => 'd/'.repeat(each - 1) + `f${i}.js`)
    assert.equal(isFlooredTarget('apply_patch', patch(paths), CWD), true)
  })

  it('changes[] members count toward the target budget whatever they hold', () => {
    const changes = Array.from({ length: FLOOR_MAX_CALL_TARGETS + 1 }, () => null)
    assert.equal(isFlooredTarget('apply_patch', { file_path: CWD, changes }, CWD), true)
  })

  it('the flat path fields count toward the component budget too', () => {
    const each = FLOOR_MAX_TARGET_COMPONENTS - 6
    const inChanges = Math.floor(FLOOR_MAX_CALL_COMPONENTS / each)
    const paths = Array.from({ length: inChanges }, (_, i) => 'd/'.repeat(each - 1) + `f${i}.js`)
    const flat = 'e/'.repeat(each - 1) + 'g.js'
    assert.ok(inChanges * each <= FLOOR_MAX_CALL_COMPONENTS, 'premise: changes[] alone is within the budget')
    assert.equal(isFlooredTarget('apply_patch', { file_path: flat, changes: paths.map((path) => ({ path, kind: 'update' })) }, CWD), true)
  })

  it('more UTF-8 bytes in total than FLOOR_MAX_CALL_BYTES floors', () => {
    // Each target is within its own bounds; 249-byte names of a 3-byte character.
    const name = '\uFDFA'.repeat(83)
    const each = 'zz/' + Array.from({ length: 15 }, () => name).join('/') + '/f'
    const count = Math.floor(FLOOR_MAX_CALL_BYTES / Buffer.byteLength(each)) + 1
    assert.ok(Buffer.byteLength(each) <= FLOOR_MAX_TARGET_BYTES, 'premise: each target is within the byte bound')
    assert.equal(isFlooredTarget('Read', { path: 'src', changes: Array.from({ length: count }, () => ({ path: each })) }, CWD), true)
  })

  it('exactly the call budgets are not floored', () => {
    // FLOOR_MAX_CALL_TARGETS targets, a path field among them.
    const targets = Array.from({ length: FLOOR_MAX_CALL_TARGETS - 1 }, (_, i) => ({ path: `src/f${i}.js`, kind: 'update' }))
    assert.equal(isFlooredTarget('apply_patch', { file_path: 'src', changes: targets }, CWD), false)
    // FLOOR_MAX_CALL_COMPONENTS components across the call.
    const each = FLOOR_MAX_TARGET_COMPONENTS
    const paths = Array.from({ length: FLOOR_MAX_CALL_COMPONENTS / each }, (_, i) => 'd/'.repeat(each - 1) + `f${i}`)
    assert.equal(isFlooredTarget('apply_patch', { changes: paths.map((path) => ({ path, kind: 'update' })) }, CWD), false)
    // FLOOR_MAX_CALL_BYTES bytes across the call.
    // 4096-byte targets of 255-byte names (a name the filesystem accepts).
    const names = ('b'.repeat(255) + '/').repeat(16)
    const big = Array.from({ length: FLOOR_MAX_CALL_BYTES / 4096 }, (_, i) => names.slice(0, 4096 - 5) + `/f${String(i).padStart(3, '0')}`)
    assert.equal(big.reduce((sum, p) => sum + Buffer.byteLength(p), 0), FLOOR_MAX_CALL_BYTES)
    assert.equal(isFlooredTarget('Read', { changes: big.map((path) => ({ path })) }, CWD), false)
  })

  it(`a name longer than FLOOR_MAX_NAME_LENGTH (${FLOOR_MAX_NAME_LENGTH}) characters floors, on both floors`, () => {
    const over = `src/${'n'.repeat(FLOOR_MAX_NAME_LENGTH + 1)}`
    assert.equal(floored('Write', over), true)
    assert.equal(floored('Read', over), true)
    const at = `src/${'n'.repeat(FLOOR_MAX_NAME_LENGTH)}`
    assert.equal(floored('Write', at), false)
    assert.equal(floored('Read', at), false)
  })

  it('the name bound counts UTF-16 code units, for non-ASCII names too', () => {
    // A 2-byte character, and an astral one (two code units each).
    for (const [ch, units] of [['\u00E9', 1], ['\u{1F600}', 2]]) {
      const over = `src/${ch.repeat(Math.floor(FLOOR_MAX_NAME_LENGTH / units) + 1)}`
      const at = `src/${ch.repeat(Math.floor(FLOOR_MAX_NAME_LENGTH / units))}`
      assert.equal(floored('Write', over), true)
      assert.equal(floored('Read', over), true)
      assert.equal(floored('Write', at), false)
      assert.equal(floored('Read', at), false)
    }
  })

  it('the canonical budget counts UTF-16 code units', () => {
    // 128-unit names: three digits, 62 astral characters, one letter.
    const names = Array.from({ length: FLOOR_MAX_CALL_CANONICAL / 128 }, (_, i) => String(i).padStart(3, '0') + '\u{1F600}'.repeat(62) + 'a')
    assert.ok(names.every((name) => name.length === 128), 'premise: 128 code units each')
    assert.equal(isFlooredTarget('apply_patch', patch(names), CWD), false, 'exactly the budget')
    assert.equal(isFlooredTarget('apply_patch', patch([...names, '\u00E9']), CWD), true)
  })

  it(`more than FLOOR_MAX_CALL_CANONICAL (${FLOOR_MAX_CALL_CANONICAL}) characters of distinct non-ASCII names floors`, () => {
    // 128-character names of a 2-byte character, distinct, filling the budget exactly.
    const names = Array.from({ length: FLOOR_MAX_CALL_CANONICAL / 128 }, (_, i) => String(i).padStart(3, '0') + '\u00E9'.repeat(125))
    const call = (paths) => isFlooredTarget('apply_patch', patch(paths), CWD)
    assert.equal(call(names), false, 'exactly the budget')
    // The second call repeats the first call's names: each call counts its own.
    assert.equal(call([...names, '\u00E9']), true)
    assert.equal(isFlooredTarget('Read', { changes: [...names, '\u00E9'].map((path) => ({ path })) }, CWD), true)
  })

  it('ASCII names do not count toward FLOOR_MAX_CALL_CANONICAL', () => {
    const names = Array.from({ length: 1000 }, (_, i) => String(i).padStart(4, '0') + 'a'.repeat(100))
    assert.ok(names.join('').length > FLOOR_MAX_CALL_CANONICAL, 'premise: more characters than the budget')
    assert.equal(isFlooredTarget('apply_patch', patch(names), CWD), false)
  })

  it('a very large changes[] is floored before any filesystem call', () => {
    const paths = Array.from({ length: 40_000 }, (_, i) => `src/f${i}.js`)
    const { value, calls, total } = countFsCalls(() => isFlooredTarget('apply_patch', patch(paths), CWD))
    assert.equal(value, true)
    assert.equal(total, 0, `filesystem calls for ${paths.length} targets: ${JSON.stringify(calls)}`)
    // Control: within the target budget the same paths are walked.
    const within = paths.slice(0, FLOOR_MAX_CALL_TARGETS - 1)
    assert.ok(countFsCalls(() => isFlooredTarget('apply_patch', patch(within), CWD)).total > 0, 'premise: targets within the budget are walked')
  })

  it('positive control: a thousand-file patch of absolute paths is not floored', () => {
    // About 170 bytes each, 170 KB in all: a checkout under a home directory.
    const cwd = '/Users/developer/work/some-organisation/some-project-checkout'
    const paths = Array.from({ length: 1000 }, (_, i) => `${cwd}/packages/dashboard/src/components/settings/provider-configuration/provider-configuration-panel-${i}.test.tsx`)
    assert.equal(isFlooredTarget('apply_patch', { file_path: cwd, changes: paths.map((path) => ({ path, kind: 'update' })) }, cwd), false)
  })

  it('positive control: a large but ordinary patch is not floored', () => {
    const paths = Array.from({ length: 300 }, (_, i) => `packages/server/src/module-${i}/index.js`)
    assert.equal(isFlooredTarget('apply_patch', patch(paths), CWD), false)
  })
})

describe('floor: one call\'s filesystem work is bounded', () => {
  let root

  before(() => {
    // native: expands the 8.3 short names of a Windows runner's tmpdir, which the floor floors
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-floor-call-')))
  })

  after(() => {
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('many targets under a deep, missing cwd resolve the cwd once', () => {
    // Resolving the missing cwd costs a realpath per component up to `root`.
    // Done once per call, the targets add a few calls each; done per target,
    // FLOOR_MAX_CALL_TARGETS times as many.
    const depth = 255
    const cwd = join(root, ...Array.from({ length: depth }, () => 'm'))
    const changes = Array.from({ length: FLOOR_MAX_CALL_TARGETS - 1 }, (_, i) => ({ path: `f${i}.js`, kind: 'update' }))
    const call = (targets) => countFsCalls(() => isFlooredTarget('apply_patch', { file_path: 'a.js', changes: targets }, cwd))
    const { value, realpaths, total } = call(changes)
    assert.equal(value, false)
    // Under `root`: one realpath per missing component, and one for `root`, which
    // exists. Per target it would be FLOOR_MAX_CALL_TARGETS times `depth`.
    const underRoot = realpaths.filter((p) => p === root || p.startsWith(root + sep)).length
    assert.ok(underRoot >= depth + 1 && underRoot <= depth + 1 + 4,
      `the cwd is resolved once per call (${underRoot} realpath calls under it)`)
    // Elsewhere: the protected directories, resolved once per call. How many
    // calls that takes depends on which of them exist on the host (a missing one
    // is resolved through its ancestors), so it is compared with a one-target
    // call rather than with a fixed number.
    const elsewhere = realpaths.length - underRoot
    const one = call(changes.slice(0, 1))
    const oneUnderRoot = one.realpaths.filter((p) => p === root || p.startsWith(root + sep)).length
    assert.equal(elsewhere, one.realpaths.length - oneUnderRoot, 'the protected directories are resolved once per call')
    assert.ok(elsewhere <= 64, `${elsewhere} realpath calls for the protected directories`)
    assert.ok(total <= realpaths.length + 4 * FLOOR_MAX_CALL_TARGETS, `${total} filesystem calls for ${FLOOR_MAX_CALL_TARGETS} targets`)
  })

  it('one component walked past FLOOR_MAX_CALL_WALK floors', () => {
    // A trailing `/` is one more walked component, though not a counted one.
    const each = FLOOR_MAX_TARGET_COMPONENTS
    const paths = Array.from({ length: FLOOR_MAX_CALL_WALK / each }, (_, i) => 'd/'.repeat(each - 1) + `f${i}` + (i === 0 ? '/' : ''))
    assert.equal(isFlooredTarget('apply_patch', { changes: paths.map((path) => ({ path, kind: 'update' })) }, '/work/project'), true)
    paths[0] = paths[0].slice(0, -1)
    assert.equal(isFlooredTarget('apply_patch', { changes: paths.map((path) => ({ path, kind: 'update' })) }, '/work/project'), false, 'exactly the walk budget')
  })

  it('a call over the component budget is floored before any target is walked', () => {
    // Every component is a real directory, so walking the targets would cost a
    // stat each; over the budget, none is walked.
    const each = FLOOR_MAX_TARGET_COMPONENTS
    mkdirSync(join(root, ...Array.from({ length: each - 1 }, () => 'd')), { recursive: true })
    const count = Math.floor(FLOOR_MAX_CALL_COMPONENTS / each) + 1
    const changes = Array.from({ length: count }, (_, i) => ({ path: 'd/'.repeat(each - 1) + `f${i}`, kind: 'update' }))
    const { value, calls, total } = countFsCalls(() => isFlooredTarget('apply_patch', { changes }, root))
    assert.equal(value, true)
    assert.equal(total, 0, `filesystem calls: ${JSON.stringify(calls)}`)
    // Control: one of the same targets, within the budget, is walked.
    assert.ok(countFsCalls(() => isFlooredTarget('apply_patch', { changes: changes.slice(0, 1) }, root)).total > 0, 'premise: a walked target is counted')
  })

  it('many targets resolving through one long real directory fold its names once', { skip: SKIP_NO_SYMLINK }, () => {
    const dir = join(root, ...Array.from({ length: 3 }, (_, k) => `${k}` + '\uFDFA'.repeat(80)))
    mkdirSync(dir, { recursive: true })
    symlinkSync(dir, join(root, 'L'))
    const run = (n) => {
      const changes = Array.from({ length: n }, (_, i) => ({ path: `L/x${i}`, kind: 'update' }))
      return measure(() => isFlooredTarget('Read', { path: 'L', changes }, root))
    }
    // The three long names are folded once each, however many targets walk them.
    const one = run(1)
    const many = run(FLOOR_MAX_CALL_TARGETS - 1)
    assert.equal(many.value, false)
    assert.ok(one.normalizes >= 3, `premise: a walk folds the directory's names (${one.normalizes})`)
    assert.equal(many.normalizes, one.normalizes, `${many.normalizes} folds for ${FLOOR_MAX_CALL_TARGETS - 1} targets, ${one.normalizes} for one`)
    // Per target: lstat + readlink of `L`, one lstat per component of the real
    // directory, lstat of `xN` (= components + 2 today). Two calls of slack keep
    // an innocent extra stat from reading as a regression; walking a target
    // twice costs another `components + 2` and still fails.
    assertLinearFsCalls(run, one, many, dir.split(sep).length + 4)
  })

  it('many targets above a long cwd fold its names once', () => {
    const cwd = join(root, ...Array.from({ length: 4 }, (_, k) => `${k}` + '\uFDFA'.repeat(70)))
    mkdirSync(cwd, { recursive: true })
    const run = (n) => {
      const changes = Array.from({ length: n }, (_, i) => ({ path: `../x${i}`, kind: 'update' }))
      return measure(() => isFlooredTarget('apply_patch', { file_path: cwd, changes }, cwd))
    }
    const one = run(1)
    const many = run(FLOOR_MAX_CALL_TARGETS - 1)
    assert.equal(many.value, false)
    assert.ok(one.normalizes >= 3, `premise: a walk folds the cwd's names (${one.normalizes})`)
    assert.equal(many.normalizes, one.normalizes, `${many.normalizes} folds for ${FLOOR_MAX_CALL_TARGETS - 1} targets, ${one.normalizes} for one`)
    // `../xN` from the cwd: `..` is consumed lexically (no stat), so the two calls
    // are the lstat of `xN` and `_hasOtherHardLinks`'s lstat of the resolved
    // target, which runs because `apply_patch` writes. A read-only tool would cost
    // one call per target, so this cap is tied to the tool above.
    assertLinearFsCalls(run, one, many, 2)
  })

  it('a long name a target resolves to floors', { skip: SKIP_NO_SYMLINK }, () => {
    symlinkSync('m/' + 'x'.repeat(FLOOR_MAX_NAME_LENGTH + 1), join(root, 'long-over'))
    symlinkSync('m/' + 'x'.repeat(FLOOR_MAX_NAME_LENGTH), join(root, 'long-at'))
    assert.equal(isFlooredTarget('Read', { path: 'long-over/f' }, root), true)
    assert.equal(isFlooredTarget('Read', { path: 'long-at/f' }, root), false)
  })

  it('the names targets resolve to count toward FLOOR_MAX_CALL_CANONICAL', { skip: SKIP_NO_SYMLINK }, () => {
    // Each link adds a distinct 253-character non-ASCII name the targets' text does not hold.
    const per = 253
    const count = Math.floor(FLOOR_MAX_CALL_CANONICAL / per) + 1
    mkdirSync(join(root, 'links'))
    for (let i = 0; i < count; i++) symlinkSync('m/' + String(i).padStart(3, '0') + '\u00E9'.repeat(per - 3), join(root, 'links', `s${i}`))
    const read = (n) => isFlooredTarget('Read', { changes: Array.from({ length: n }, (_, i) => ({ path: `links/s${i}/f` })) }, root)
    assert.equal(read(count - 1), false, 'within the budget')
    assert.equal(read(count), true)
  })

  it('a name repeated across one call\'s targets is compared in canonical form each time', () => {
    const git = '.\uFF47\uFF49\uFF54'
    assert.equal(isFlooredTarget('Read', { path: `a/${git}` }, CWD), false)
    assert.equal(isFlooredTarget('Read', { path: `a/${git}`, changes: [{ path: `b/${git}/config` }] }, CWD), true)
  })

  it(`targets whose links together walk more than FLOOR_MAX_CALL_WALK (${FLOOR_MAX_CALL_WALK}) components floor`, { skip: SKIP_NO_SYMLINK }, () => {
    // Each link adds 360 components; every target stays within its own walk bound.
    mkdirSync(join(root, 'end'), { recursive: true })
    symlinkSync('end/' + 'q/../'.repeat(180) + 'z', join(root, 'hop'))
    const count = Math.ceil(FLOOR_MAX_CALL_WALK / 360) + 1
    const changes = Array.from({ length: count }, (_, i) => ({ path: `hop/f${i}.js`, kind: 'update' }))
    assert.equal(isFlooredTarget('apply_patch', { file_path: root, changes: changes.slice(0, 2) }, root), false, 'premise: two targets are fine')
    assert.equal(isFlooredTarget('apply_patch', { file_path: root, changes }, root), true)
  })
})

describe('floor: targets within the size bounds are judged as before', () => {
  it('a realistic deep dependency path is not floored', () => {
    const target = 'node_modules/.pnpm/@babel+plugin-transform-modules-commonjs@7.24.1_@babel+core@7.24.4/node_modules/' +
      '@babel/plugin-transform-modules-commonjs/lib/src/main/kotlin/com/example/very/deep/package/name/' +
      'with/many/levels/of/nesting/that/real/projects/use/index.js'
    assert.equal(floored('Write', target), false)
    assert.equal(floored('Read', target), false)
  })

  it('exactly the component bound is not floored', () => {
    const target = 'a/'.repeat(FLOOR_MAX_TARGET_COMPONENTS - 1) + 'b'
    assert.equal(target.split('/').length, FLOOR_MAX_TARGET_COMPONENTS)
    assert.equal(floored('Read', target), false)
  })

  it('exactly the byte bound is not floored', () => {
    // Of names a filesystem accepts.
    const head = 'zz/' + ('n'.repeat(FLOOR_MAX_NAME_LENGTH) + '/').repeat(15)
    const target = head + 'n'.repeat(FLOOR_MAX_TARGET_BYTES - head.length)
    assert.equal(Buffer.byteLength(target), FLOOR_MAX_TARGET_BYTES)
    assert.equal(floored('Read', target), false)
  })
})
