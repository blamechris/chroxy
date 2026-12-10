import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createPermissionHookManager } from '../src/permission-hook.js'
import { buildClaudeCliArgs } from '../src/cli-session.js'

// #8704: a daemon relocated with CHROXY_CONFIG_DIR (a preview or test daemon)
// must never edit the user-global Claude settings. HOME is pointed at a temp
// dir, so nothing here can touch the real ~/.claude.
describe('permission hook scope under CHROXY_CONFIG_DIR (#8704)', () => {
  let root
  let home
  let cfg
  let userSettings
  const saved = {}
  const KEYS = ['HOME', 'USERPROFILE', 'CHROXY_CONFIG_DIR', 'CLAUDE_CONFIG_DIR']

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-8704-')))
    home = join(root, 'home')
    cfg = join(root, 'chroxy-preview')
    mkdirSync(join(home, '.claude'), { recursive: true })
    mkdirSync(cfg, { recursive: true })
    userSettings = join(home, '.claude', 'settings.json')
    for (const k of KEYS) saved[k] = process.env[k]
    process.env.HOME = home
    process.env.USERPROFILE = home
    delete process.env.CLAUDE_CONFIG_DIR
  })

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    rmSync(root, { recursive: true, force: true })
  })

  const userBytes = '{\n  "modelSettings": { "keep": true }\n}\n'

  it('leaves the user settings file byte-identical across register and destroy', async () => {
    writeFileSync(userSettings, userBytes)
    process.env.CHROXY_CONFIG_DIR = cfg
    const manager = createPermissionHookManager(new EventEmitter())
    await manager.register()
    assert.equal(readFileSync(userSettings, 'utf-8'), userBytes)
    await manager.destroy()
    assert.equal(readFileSync(userSettings, 'utf-8'), userBytes)
  })

  it('does not create a user settings file that did not exist', async () => {
    process.env.CHROXY_CONFIG_DIR = cfg
    const manager = createPermissionHookManager(new EventEmitter())
    await manager.register()
    await manager.destroy()
    assert.equal(existsSync(userSettings), false)
  })

  it('registers the hook in a per-daemon file inside the config dir and leaves it on destroy', async () => {
    process.env.CHROXY_CONFIG_DIR = cfg
    const manager = createPermissionHookManager(new EventEmitter())
    assert.equal(manager.scopedSettingsPath, join(cfg, 'claude-cli-hook-settings.json'))
    await manager.register()
    const written = JSON.parse(readFileSync(manager.scopedSettingsPath, 'utf-8'))
    assert.equal(written.hooks.PreToolUse.length, 1)
    assert.equal(written.hooks.PreToolUse[0]._chroxy, true)
    await manager.destroy()
    const after = JSON.parse(readFileSync(manager.scopedSettingsPath, 'utf-8'))
    assert.equal(after.hooks.PreToolUse.length, 1)
  })

  it('writes the scoped file before register() resolves (sync prepare) so claude can load it at spawn', () => {
    process.env.CHROXY_CONFIG_DIR = cfg
    const manager = createPermissionHookManager(new EventEmitter())
    manager.prepareScopedSettings()
    assert.equal(existsSync(manager.scopedSettingsPath), true)
  })

  it('keeps the user-level registration for the default (non-relocated) daemon', async () => {
    delete process.env.CHROXY_CONFIG_DIR
    writeFileSync(userSettings, userBytes)
    const manager = createPermissionHookManager(new EventEmitter())
    assert.equal(manager.scopedSettingsPath, null)
    await manager.register()
    const written = JSON.parse(readFileSync(userSettings, 'utf-8'))
    assert.equal(written.hooks.PreToolUse.length, 1)
    await manager.destroy()
  })

  it('an explicit settingsPath (test seam) is honoured even when relocated', async () => {
    process.env.CHROXY_CONFIG_DIR = cfg
    const explicit = join(root, 'explicit.json')
    const manager = createPermissionHookManager(new EventEmitter(), { settingsPath: explicit })
    assert.equal(manager.scopedSettingsPath, null)
    await manager.register()
    assert.equal(existsSync(explicit), true)
    await manager.destroy()
  })

  it('buildClaudeCliArgs passes --settings <file> only when given a scoped path', () => {
    const withPath = buildClaudeCliArgs({ permissionMode: 'approve', hookSettingsPath: '/x/y.json' })
    const i = withPath.indexOf('--settings')
    assert.ok(i >= 0)
    assert.equal(withPath[i + 1], '/x/y.json')
    assert.equal(buildClaudeCliArgs({ permissionMode: 'approve' }).includes('--settings'), false)
  })
})
