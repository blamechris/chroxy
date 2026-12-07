/**
 * The runner's build facts: the commit stamped into an installed package, the
 * installed package's version and the state file's schema version, all read
 * from disk; a development checkout and an unstamped install are refused. Each
 * guard has a mutant (an edit to a copy of `src`) that must fail its check.
 */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { SKIP_NO_SYMLINK } from '../helpers/symlink-support.js'
import { cleanupTmp } from '../freshness-core/helpers/harness.js'
import { COMMIT, REAL_RUNNER, cleanupVariants, install, must, mustKillRunner, tmp } from './helpers/runner-harness.js'

afterEach(() => cleanupTmp())
process.on('exit', cleanupVariants)

const proves = (name, check, mutants = {}, opts = {}) =>
  describe(name, opts, () => {
    it('holds on the real code', async () => {
      await check(REAL_RUNNER)
    })
    for (const [label, edits] of Object.entries(mutants)) it(`mutant "${label}" fails it`, () => mustKillRunner(check, label, edits))
  })

const edit = (file, from, to) => ({ file, from, to })
const B = 'freshness-runner/build-info.js'
const S = 'freshness-runner/stamp.js'
const messageOf = (fn) => {
  try {
    fn()
  } catch (e) {
    return String(e?.message)
  }
  return 'no error'
}
const codeOf = (fn) => {
  try {
    fn()
  } catch (e) {
    return e?.code ?? `threw ${e?.name}`
  }
  return 'no error'
}

proves(
  'a pinned install reports its commit and its daemon version as read from disk',
  (M) => {
    const i = install({ version: '0.11.10' })
    assert.deepEqual(must(() => M.readBuild(i.pkg)), { install: 'pinned', commit: COMMIT, daemon_version: '0.11.10' })
    // Read again after the files change: nothing is cached.
    fs.writeFileSync(path.join(i.pkg, 'package.json'), JSON.stringify({ name: '@chroxy/server', version: '0.12.0-rc.1' }))
    fs.writeFileSync(path.join(i.pkg, 'build-info.json'), JSON.stringify({ commit: 'f'.repeat(40) }))
    assert.deepEqual(must(() => M.readBuild(i.pkg)), { install: 'pinned', commit: 'f'.repeat(40), daemon_version: '0.12.0-rc.1' })
  },
  {
    'the version is a constant': [edit(B, 'daemon_version: pkg.version }', "daemon_version: '0.11.10' }")],
    'the commit comes from the package version': [edit(B, 'commit = info.commit', 'commit = pkg.version')],
  },
)

proves(
  'a development checkout is refused unless allowed, and then carries no commit',
  (M) => {
    const i = install({ stamp: false })
    assert.equal(codeOf(() => M.readBuild(i.checkout)), 'development_checkout')
    assert.deepEqual(must(() => M.readBuild(i.checkout, { allowCheckout: true })), { install: 'checkout', commit: null, daemon_version: '0.11.10' })
  },
  {
    'a checkout is accepted': [edit(B, "if (install === 'checkout' && !allowCheckout) {", 'if (false) {')],
    'a checkout is told from an install by its name': [edit(B, "if (tail.join('/') !== `node_modules/${DAEMON_PACKAGE_NAME}`) return { kind: 'checkout', git: null }", '')],
  },
)

proves(
  'an install that is not stamped, or whose stamp is not a full commit, is refused',
  (M) => {
    assert.equal(codeOf(() => M.readBuild(install({ stamp: false }).pkg)), 'unstamped')
    for (const bad of ['abc1234', 'G'.repeat(40), 'A'.repeat(40), `${COMMIT}0`, 5, null]) {
      const i = install({ stamp: bad })
      assert.equal(codeOf(() => M.readBuild(i.pkg)), 'bad_stamp', String(bad))
    }
    const garbled = install({ stamp: false })
    fs.writeFileSync(path.join(garbled.pkg, 'build-info.json'), '{ nope')
    assert.equal(codeOf(() => M.readBuild(garbled.pkg)), 'build_unreadable')
  },
  {
    'an unstamped install runs': [edit(B, "} else if (install === 'pinned') {", '} else if (false) {')],
    'a short commit is accepted': [edit(B, '/^[0-9a-f]{40}$/', '/^[0-9a-f]{4,40}$/')],
    'an upper-case commit is accepted': [edit(B, '/^[0-9a-f]{40}$/', '/^[0-9a-fA-F]{40}$/')],
    'a damaged stamp reads as none': [edit(B, "throw new BuildError('build_unreadable', `${what} is not a JSON object`)", 'return null')],
  },
)

proves(
  'only the daemon package, with a version, is accepted',
  (M) => {
    assert.equal(codeOf(() => M.readBuild(install({ name: '@chroxy/other' }).pkg)), 'not_daemon_package')
    assert.equal(codeOf(() => M.readBuild(install({ version: 'latest' }).pkg)), 'bad_version')
    assert.equal(codeOf(() => M.readBuild(path.join(tmp(), 'nothing'))), 'not_daemon_package')
  },
  {
    'any package is accepted': [edit(B, 'pkg.name !== DAEMON_PACKAGE_NAME', 'false')],
    'any version string is accepted': [edit(B, "typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)", 'false')],
  },
)

proves(
  'a link from node_modules to a checkout is a checkout',
  (M) => {
    const i = install({ stamp: COMMIT })
    fs.writeFileSync(path.join(i.checkout, 'build-info.json'), JSON.stringify({ commit: COMMIT }))
    const linked = path.join(i.root, 'linked', 'node_modules', '@chroxy', 'server')
    fs.mkdirSync(path.dirname(linked), { recursive: true })
    fs.symlinkSync(i.checkout, linked, 'dir')
    assert.equal(codeOf(() => M.readBuild(linked)), 'development_checkout')
  },
  { 'the link is not resolved': [edit(B, 'const real = fs.realpathSync(packageRoot)', 'const real = packageRoot')] },
  { skip: SKIP_NO_SYMLINK },
)

proves(
  'only a path ending in node_modules/@chroxy/server, with no .git at or above it, is a pinned install',
  (M) => {
    const i = install()
    // A checkout that happens to live below a node_modules directory.
    const cached = path.join(i.root, 'node_modules', '.cache', 'clone', 'packages', 'server')
    fs.mkdirSync(cached, { recursive: true })
    fs.writeFileSync(path.join(cached, 'package.json'), JSON.stringify({ name: '@chroxy/server', version: '0.11.10' }))
    fs.writeFileSync(path.join(cached, 'build-info.json'), JSON.stringify({ commit: COMMIT }))
    assert.equal(codeOf(() => M.readBuild(cached)), 'development_checkout')
    assert.equal(must(() => M.readBuild(i.pkg)).install, 'pinned')
    // A git entry above the install makes it a checkout.
    fs.mkdirSync(path.join(i.root, '.git'))
    assert.equal(codeOf(() => M.readBuild(i.pkg)), 'development_checkout')
    assert.equal(must(() => M.readBuild(i.pkg, { allowCheckout: true })).install, 'checkout')
  },
  {
    'any node_modules segment will do': [edit(B, "if (tail.join('/') !== `node_modules/${DAEMON_PACKAGE_NAME}`) return { kind: 'checkout', git: null }", "if (!real.split(path.sep).includes('node_modules')) return { kind: 'checkout', git: null }")],
    'a git entry above is ignored': [edit(B, "return git !== null ? { kind: 'checkout', git } : { kind: 'pinned', git: null }", "return { kind: 'pinned', git: null }")],
    'a git entry is only looked for at the package': [edit(B, 'if (path.dirname(cur) === cur) return null', 'return null')],
  },
)

proves(
  'a different existing stamp is replaced only with force, the same one is left alone',
  (M) => {
    const i = install({ stamp: false })
    const other = 'b'.repeat(40)
    must(() => M.stampBuild(i.pkg, COMMIT))
    assert.doesNotThrow(() => M.stampBuild(i.pkg, COMMIT), 'the same commit again is not a change')
    assert.equal(codeOf(() => M.stampBuild(i.pkg, other)), 'already_stamped')
    assert.equal(must(() => M.readBuild(i.pkg)).commit, COMMIT)
    must(() => M.stampBuild(i.pkg, other, { force: true }))
    assert.equal(must(() => M.readBuild(i.pkg)).commit, other)
    fs.writeFileSync(path.join(i.pkg, 'build-info.json'), '{ nope')
    assert.equal(codeOf(() => M.stampBuild(i.pkg, COMMIT)), 'already_stamped')
    assert.deepEqual(fs.readdirSync(i.pkg).sort(), ['build-info.json', 'package.json'], 'no temp file is left')
  },
  {
    'a different stamp is overwritten': [edit(S, 'if (!force) throw', 'if (false) throw')],
    'force is ignored': [edit(S, "{ force = false } = {}", '{ force = true } = {}')],
    'the same commit is refused': [edit(S, 'if (existing === commit) return file', '')],
  },
)

proves(
  'the state file schema version is its version integer, or null',
  (M) => {
    const f = path.join(tmp(), 'session-state.json')
    const at = (text) => {
      fs.writeFileSync(f, text)
      return M.readStateSchemaVersion(f)
    }
    assert.equal(at('{"version":1,"sessions":[]}'), 1)
    assert.equal(at('{"version":7}'), 7)
    for (const bad of ['{"version":"1"}', '{"version":1.5}', '{"sessions":[]}', '[1]', 'null', '{ nope']) assert.equal(at(bad), null, bad)
    assert.equal(M.readStateSchemaVersion(path.join(tmp(), 'missing.json')), null)
  },
  {
    'a string version is accepted': [edit(B, 'Number.isSafeInteger(doc.version) ? doc.version : null', "doc.version !== undefined ? doc.version : null")],
    'the version is a constant': [edit(B, 'Number.isSafeInteger(doc.version) ? doc.version : null', '1')],
  },
)

proves(
  'a stamp is written only to an installed daemon package, for a full commit',
  (M) => {
    const i = install({ stamp: false })
    must(() => M.stampBuild(i.pkg, COMMIT))
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(i.pkg, 'build-info.json'), 'utf8')), { commit: COMMIT })
    assert.deepEqual(must(() => M.readBuild(i.pkg)), { install: 'pinned', commit: COMMIT, daemon_version: '0.11.10' })
    assert.equal(codeOf(() => M.stampBuild(i.pkg, 'abc')), 'bad_commit')
    assert.equal(codeOf(() => M.stampBuild(i.checkout, COMMIT)), 'development_checkout')
    assert.equal(fs.existsSync(path.join(i.checkout, 'build-info.json')), false)
    assert.equal(codeOf(() => M.stampBuild(install({ name: 'x' }).pkg, COMMIT)), 'not_daemon_package')
  },
  {
    'a checkout is stamped': [edit(S, "if (kind !== 'pinned') throw", 'if (false) throw')],
    'any commit is stamped': [edit(S, 'if (!isCommit(commit)) throw', 'if (false) throw')],
    'any package is stamped': [edit(S, 'if (pkg?.name !== DAEMON_PACKAGE_NAME) throw', 'if (false) throw')],
  },
)

proves(
  'a refusal for a pin under a git-managed ancestor names the .git that caused it, from readBuild and from stampBuild',
  (M) => {
    const i = install({ stamp: false })
    const git = path.join(i.root, '.git')
    fs.mkdirSync(git)
    for (const msg of [messageOf(() => M.readBuild(i.pkg)), messageOf(() => M.stampBuild(i.pkg, COMMIT))]) {
      assert.ok(msg.includes(`(${git})`), msg)
      assert.ok(msg.includes('install it outside any git tree'), msg)
    }
    assert.equal(codeOf(() => M.readBuild(i.pkg)), 'development_checkout')
    assert.equal(codeOf(() => M.stampBuild(i.pkg, COMMIT)), 'development_checkout')
    // Nothing above the package is git: the refusal makes no claim about a .git.
    assert.ok(!messageOf(() => M.readBuild(install({ stamp: false }).checkout)).includes('.git'))
  },
  {
    'the readBuild refusal does not name it': [edit(B, 'throw checkoutRefusal(git, ', "throw new BuildError('development_checkout', ")],
    'the stamp refusal does not name it': [edit(S, 'throw checkoutRefusal(git, ', "throw new BuildError('development_checkout', ")],
  },
)

proves(
  'a stamp whose rename fails leaves no temp file and reports the rename error',
  (M) => {
    const i = install({ stamp: false })
    const realRename = fs.renameSync
    const boom = Object.assign(new Error('rename refused'), { code: 'EXDEV' })
    fs.renameSync = () => {
      throw boom
    }
    let caught
    try {
      M.stampBuild(i.pkg, COMMIT)
    } catch (e) {
      caught = e
    } finally {
      fs.renameSync = realRename
    }
    assert.equal(caught, boom, 'the original error is reported')
    assert.deepEqual(fs.readdirSync(i.pkg), ['package.json'], 'the temp file is gone and no stamp was written')
    // A temp file that cannot be removed must not mask the rename error.
    const realUnlink = fs.unlinkSync
    fs.renameSync = () => {
      throw boom
    }
    fs.unlinkSync = () => {
      throw new Error('unlink refused')
    }
    caught = undefined
    try {
      M.stampBuild(i.pkg, COMMIT)
    } catch (e) {
      caught = e
    } finally {
      fs.renameSync = realRename
      fs.unlinkSync = realUnlink
    }
    assert.equal(caught, boom, 'the rename error survives a failed cleanup')
    for (const f of fs.readdirSync(i.pkg)) if (f.includes('.tmp-')) fs.unlinkSync(path.join(i.pkg, f))
  },
  {
    'the temp file is left behind': [edit(S, 'fs.unlinkSync(tmp)', 'void tmp')],
    'a failed cleanup replaces the rename error': [edit(S, '    } catch {\n      // best effort', '    } catch (e) {\n      throw e\n      // best effort')],
  },
)

proves(
  'a plain development checkout under a git tree gets the generic refusal, with no .git named',
  (M) => {
    const i = install({ stamp: false })
    fs.mkdirSync(path.join(i.root, '.git'))
    const generic = 'run a pinned install (see docs/guides/freshness-runner.md)'
    const read = messageOf(() => M.readBuild(i.checkout))
    const stamped = messageOf(() => M.stampBuild(i.checkout, COMMIT))
    assert.ok(read.includes(generic), read)
    assert.ok(stamped.includes('refusing to stamp a development checkout'), stamped)
    for (const msg of [read, stamped]) {
      assert.ok(!msg.includes('.git'), msg)
      assert.ok(!msg.includes('pinned install sits inside'), msg)
    }
    assert.equal(codeOf(() => M.readBuild(i.checkout)), 'development_checkout')
  },
  { 'a checkout is told it holds a pin': [edit(B, "if (tail.join('/') !== `node_modules/${DAEMON_PACKAGE_NAME}`) return { kind: 'checkout', git: null }", "if (tail.join('/') !== `node_modules/${DAEMON_PACKAGE_NAME}`) return { kind: 'checkout', git: findGitAtOrAbove(real) }")] },
)

proves(
  'the .git named is found from the real path of a linked pin, not the path passed',
  (M) => {
    const i = install({ stamp: false })
    const git = path.join(i.root, '.git')
    fs.mkdirSync(git)
    const outside = path.join(fs.realpathSync.native(tmp()), 'link')
    fs.symlinkSync(i.pkg, outside, 'dir')
    const msg = messageOf(() => M.readBuild(outside))
    assert.ok(msg.includes(`(${git})`), msg)
    assert.ok(messageOf(() => M.stampBuild(outside, COMMIT)).includes(`(${git})`))
  },
  { 'the unresolved path is walked': [edit(B, 'const git = findGitAtOrAbove(real)', 'const git = findGitAtOrAbove(packageRoot)')] },
  { skip: SKIP_NO_SYMLINK },
)
