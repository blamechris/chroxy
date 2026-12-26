import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isConfigDirOrDirectChild, isConfigDirOrDirectChildSync, configDirRuleSync } from '../src/ws-file-ops/common.js'
import { SKIP_NO_SYMLINK } from './helpers/symlink-support.js'

// The synchronous form of the config-directory rule must give the asynchronous
// form's answer for every kind of path. Runs in a temp tree with
// CHROXY_CONFIG_DIR relocated into it.
describe('isConfigDirOrDirectChildSync', () => {
  let root, cfg, savedEnv
  before(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-cfgsync-')))
    cfg = join(root, 'state', 'chroxy')
    mkdirSync(join(cfg, 'worktrees', 'w1'), { recursive: true })
    mkdirSync(join(cfg, 'archive'), { recursive: true })
    mkdirSync(join(root, 'state', 'chroxy-other'), { recursive: true })
    writeFileSync(join(cfg, 'info.json'), '{}\n')
    writeFileSync(join(cfg, 'plain-file'), '')
    writeFileSync(join(cfg, 'worktrees', 'w1', 'app.js'), '')
    writeFileSync(join(root, 'notes.txt'), '')
    savedEnv = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = cfg
  })
  after(() => {
    if (savedEnv === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedEnv
    rmSync(root, { recursive: true, force: true })
  })

  it('answers as isConfigDirOrDirectChild does for files, missing names, subtrees and siblings', async () => {
    const paths = [
      cfg, join(cfg, 'info.json'), join(cfg, 'absent.json'),
      join(cfg, 'archive', 'index.json'), join(cfg, 'archive', 'nested', 'x'),
      join(cfg, 'worktrees', 'w1', 'app.js'), join(cfg, 'worktrees', 'w1', 'new', 'deep.js'),
      join(cfg, 'new-top', 'x.json'), join(cfg, 'plain-file', 'x'),
      join(root, 'state', 'chroxy-other', 'x'), join(root, 'notes.txt'), join(root, 'absent', 'x'),
    ]
    for (const p of paths) {
      assert.equal(isConfigDirOrDirectChildSync(p), await isConfigDirOrDirectChild(p), p)
    }
    assert.equal(isConfigDirOrDirectChildSync(join(cfg, 'info.json')), true)
    assert.equal(isConfigDirOrDirectChildSync(join(root, 'notes.txt')), false)
  })

  it('answers as isConfigDirOrDirectChild does through links, a dangling one included', { skip: SKIP_NO_SYMLINK }, async () => {
    symlinkSync(join(cfg, 'info.json'), join(root, 'alias.json'))
    symlinkSync(join(cfg, 'absent-target.json'), join(root, 'dangling.json'))
    symlinkSync(cfg, join(root, 'cfg-link'))
    const paths = [join(root, 'alias.json'), join(root, 'dangling.json'), join(root, 'cfg-link', 'info.json'), join(root, 'cfg-link', 'absent.json'), join(root, 'cfg-link', 'worktrees', 'w1', 'app.js')]
    for (const p of paths) {
      assert.equal(isConfigDirOrDirectChildSync(p), await isConfigDirOrDirectChild(p), p)
    }
    assert.equal(isConfigDirOrDirectChildSync(join(root, 'dangling.json')), true)
  })

  it('answers as isConfigDirOrDirectChild does for a logs directory that is a symlink elsewhere, and fails closed on a looped one', { skip: SKIP_NO_SYMLINK }, async () => {
    const linkedCfg = join(root, 'linked-cfg')
    const target = join(root, 'shared-logs')
    mkdirSync(linkedCfg, { recursive: true })
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'service-out.log'), '')
    symlinkSync(target, join(linkedCfg, 'logs'))
    const loopCfg = join(root, 'loop-logs-cfg')
    mkdirSync(loopCfg, { recursive: true })
    symlinkSync(join(loopCfg, 'logs'), join(loopCfg, 'logs'))
    try {
      process.env.CHROXY_CONFIG_DIR = linkedCfg
      for (const p of [join(target, 'service-out.log'), join(target, 'absent.log'), join(linkedCfg, 'logs', 'service-out.log'), join(root, 'notes.txt')]) {
        assert.equal(isConfigDirOrDirectChildSync(p), await isConfigDirOrDirectChild(p), p)
      }
      assert.equal(configDirRuleSync(join(target, 'service-out.log')), 'protected')
      assert.equal(configDirRuleSync(join(root, 'notes.txt')), 'open')
      process.env.CHROXY_CONFIG_DIR = loopCfg
      assert.equal(configDirRuleSync(join(root, 'notes.txt')), 'unresolvable')
      assert.equal(await isConfigDirOrDirectChild(join(root, 'notes.txt')), true)
    } finally {
      process.env.CHROXY_CONFIG_DIR = cfg
    }
  })

  it('fails closed when the config root cannot be resolved', { skip: SKIP_NO_SYMLINK }, () => {
    const loop = join(root, 'cfg-loop')
    symlinkSync(loop, loop)
    process.env.CHROXY_CONFIG_DIR = loop
    try {
      assert.equal(isConfigDirOrDirectChildSync(join(root, 'notes.txt')), true)
      assert.equal(configDirRuleSync(join(root, 'notes.txt')), 'unresolvable')
    } finally {
      process.env.CHROXY_CONFIG_DIR = cfg
    }
  })
})
