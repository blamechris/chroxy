import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rememberSessionGitBoundary, listIsolatedRoots, assertHostGitAllowed } from '../src/session-isolation.js'
import { runCli } from './cli/__helpers/spawn-cli.js'

describe('isolation release CLI (#10172)', () => {
  let root, project, child, previousConfig
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-cli-isolation-')))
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

  it('explains exact release and the recursive default in help', async () => {
    const result = await cli(['--help'])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.includes('--only'), result.stdout)
    assert.ok(result.stdout.includes('at or beneath'), result.stdout)
    assert.ok(result.stdout.includes('leaving descendants registered'), result.stdout)
  })
})
