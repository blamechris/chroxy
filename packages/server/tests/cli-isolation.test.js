import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rememberSessionGitBoundary, listIsolatedRoots, assertHostGitAllowed, missingRootIsSameFolder } from '../src/session-isolation.js'
import { runCli } from './cli/__helpers/spawn-cli.js'

describe('isolation release CLI (#10172)', () => {
  let root, project, child, previousConfig
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-cli-isolation-')))
    previousConfig = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = mkdtempSync(join(root, 'config-'))
    project = join(root, 'project')
    child = join(project, 'child')
    mkdirSync(child, { recursive: true })
    for (const cwd of [project, child]) rememberSessionGitBoundary({ cwd, sandbox: true })
  })
  afterEach(() => {
    if (previousConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = previousConfig
    rmSync(root, { recursive: true, force: true })
  })
  const cli = args => runCli(['isolation', 'release', ...args], {
    home: root, env: { CHROXY_CONFIG_DIR: process.env.CHROXY_CONFIG_DIR },
  })

  it('releases only the named registration and leaves descendants', async () => {
    const result = await cli(['--only', project])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes('Released 1 isolated repository registration'), result.stdout)
    assert.deepEqual(listIsolatedRoots().map(root => root.path), [child])
    assert.throws(() => assertHostGitAllowed(child), /isolated sessions/)
  })

  it('keeps default release recursive', async () => {
    const result = await cli([project])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes('Released 2 isolated repository registrations'), result.stdout)
    assert.deepEqual(listIsolatedRoots(), [])
    assert.doesNotThrow(() => assertHostGitAllowed(project))
  })

  for (const only of [true, false]) {
    it(`releases case-variant registrations with ${only ? '--only while keeping descendants' : 'the recursive default'}`, { skip: process.platform === 'win32' && 'POSIX case-insensitive volume probe' }, async t => {
      const variant = join(root, 'PROJECT')
      if (!existsSync(variant)) return t.skip('Temporary volume is case-sensitive (PROJECT does not resolve to project)')
      rememberSessionGitBoundary({ cwd: variant, sandbox: true })
      assert.ok(listIsolatedRoots().some(record => record.path === variant), 'case-variant spelling was recorded')

      const result = await cli(only ? ['--only', project] : [project])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(listIsolatedRoots().map(record => record.path), only ? [child] : [])
      if (only) assert.throws(() => assertHostGitAllowed(child), /isolated sessions/)
      else assert.doesNotThrow(() => assertHostGitAllowed(project))
    })
  }

  it('releases only a renamed folder by directory identity and keeps descendants', async () => {
    const moved = join(root, 'moved-project')
    renameSync(project, moved)
    const result = await cli(['--only', moved])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(listIsolatedRoots().map(record => record.path), [child])
    assert.throws(() => assertHostGitAllowed(join(moved, 'child')), /isolated sessions/)
  })

  // A missing record is released by identity only with proof it is the same folder:
  // a real inode and a matching creation time on both sides. Otherwise a reused inode
  // could belong to another folder, so the record is kept (host git stays refused).
  // Filesystems that report inode 0 or no creation time cannot be produced on a
  // developer volume, so the rule is checked against synthetic stat values.
  it('releases a missing registration by identity only with a real inode and matching creation time', () => {
    const record = { dev: '7', ino: '42', birthtimeNs: '1000' }
    const stat = { dev: 7n, ino: 42n, birthtimeNs: 1000n }
    assert.equal(missingRootIsSameFolder(record, stat), true, 'full identity match')
    assert.equal(missingRootIsSameFolder(record, { ...stat, birthtimeNs: 0n }), false, 'folder without a creation time')
    assert.equal(missingRootIsSameFolder({ ...record, birthtimeNs: null }, stat), false, 'record without a creation time')
    assert.equal(missingRootIsSameFolder({ ...record, ino: '0' }, { ...stat, ino: 0n }), false, 'inode 0 on both sides')
    assert.equal(missingRootIsSameFolder(record, { ...stat, birthtimeNs: 2000n }), false, 'different creation time')
    assert.equal(missingRootIsSameFolder(record, { ...stat, dev: 8n }), false, 'different device')
  })

  it('explains exact release and the recursive default in help', async () => {
    const result = await cli(['--help'])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes('--only'), result.stdout)
    assert.ok(result.stdout.includes('at or beneath'), result.stdout)
    assert.ok(result.stdout.includes('leaving descendants registered'), result.stdout)
  })
})
