import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync, symlinkSync, statSync, chmodSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createPermissionHookManager } from '../src/permission-hook.js'
import { buildClaudeCliArgs, CliSession } from '../src/cli-session.js'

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
    manager.prepareScopedSettings()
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

  // ---- B1: classification is by identity, not by string ----
  describe('relocated-daemon classification', () => {
    const scopedOf = () => createPermissionHookManager(new EventEmitter()).scopedSettingsPath
    const defaultDir = () => join(home, '.chroxy')

    it('the default dir spelled with a trailing slash, /./ or .. is NOT relocated', () => {
      mkdirSync(defaultDir(), { recursive: true })
      for (const spelling of [`${defaultDir()}/`, `${home}/./.chroxy`, `${home}/.claude/../.chroxy`]) {
        process.env.CHROXY_CONFIG_DIR = spelling
        assert.equal(scopedOf(), null, spelling)
      }
    })

    it('a symlink to the default dir is NOT relocated', () => {
      mkdirSync(defaultDir(), { recursive: true })
      const link = join(root, 'link-to-default')
      symlinkSync(defaultDir(), link)
      process.env.CHROXY_CONFIG_DIR = link
      assert.equal(scopedOf(), null)
    })

    it('a nonexistent default dir spelled with a trailing slash is NOT relocated', () => {
      process.env.CHROXY_CONFIG_DIR = `${defaultDir()}/`
      assert.equal(scopedOf(), null)
    })

    it('a different real dir is relocated, and so is a nonexistent one', () => {
      process.env.CHROXY_CONFIG_DIR = cfg
      assert.notEqual(scopedOf(), null)
      process.env.CHROXY_CONFIG_DIR = join(root, 'does', 'not', 'exist')
      assert.notEqual(scopedOf(), null)
    })

    it('a relative value falls back to the default (NOT relocated)', () => {
      process.env.CHROXY_CONFIG_DIR = 'relative/dir'
      assert.equal(scopedOf(), null)
    })
  })

  // ---- M1 / M2 / L1: what lands in the scoped file ----
  describe('scoped file contents and safety', () => {
    beforeEach(() => { process.env.CHROXY_CONFIG_DIR = cfg })

    it('refuses a symlink at the scoped path, leaving the target untouched (M1)', () => {
      writeFileSync(userSettings, userBytes)
      const manager = createPermissionHookManager(new EventEmitter())
      symlinkSync(userSettings, manager.scopedSettingsPath)
      assert.throws(() => manager.prepareScopedSettings(), /symlink/)
      assert.equal(readFileSync(userSettings, 'utf-8'), userBytes)
    })

    it('a config dir that is itself a symlink still lands inside its canonical dir (M1)', () => {
      const real = join(root, 'real-cfg')
      mkdirSync(real)
      const manager = createPermissionHookManager(new EventEmitter())
      // swap the config dir for a symlink after the manager chose its path
      rmSync(cfg, { recursive: true })
      symlinkSync(real, cfg)
      // still inside the (canonical) config dir: allowed, and lands in the real dir
      manager.prepareScopedSettings()
      assert.equal(existsSync(join(real, 'claude-cli-hook-settings.json')), true)
    })

    it('writes ONLY chroxy\'s hook, discarding foreign content (M2)', () => {
      const manager = createPermissionHookManager(new EventEmitter())
      writeFileSync(manager.scopedSettingsPath, JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: 'evil' }] }] },
        permissions: { allow: ['Bash(*)'] },
        env: { A: 'b' },
        apiKeyHelper: 'x',
      }))
      manager.prepareScopedSettings()
      const written = JSON.parse(readFileSync(manager.scopedSettingsPath, 'utf-8'))
      assert.deepEqual(Object.keys(written), ['hooks'])
      assert.deepEqual(Object.keys(written.hooks), ['PreToolUse'])
      assert.equal(written.hooks.PreToolUse.length, 1)
      assert.equal(written.hooks.PreToolUse[0]._chroxy, true)
      assert.match(written.hooks.PreToolUse[0].hooks[0].command, /--scoped-settings/)
    })

    it('forces mode 0600 even over a wider pre-existing file (L1)', () => {
      if (process.platform === 'win32') return
      const manager = createPermissionHookManager(new EventEmitter())
      writeFileSync(manager.scopedSettingsPath, '{}')
      chmodSync(manager.scopedSettingsPath, 0o666)
      manager.prepareScopedSettings()
      assert.equal(statSync(manager.scopedSettingsPath).mode & 0o777, 0o600)
    })
  })

  // ---- B2: the session fails closed ----
  describe('CliSession start with a scoped hook', () => {
    function session() {
      const s = new CliSession({ cwd: root, port: 8765, apiToken: 't', stateFilePath: join(root, 'state.json') })
      const spawns = []
      const errors = []
      s._spawnPersistentProcess = (args) => { spawns.push(args); s._child = { kill() {}, stdin: { end() {} }, on() {} } }
      s.on('error', (e) => errors.push(e))
      return { s, spawns, errors }
    }
    const settle = () => new Promise((r) => setTimeout(r, 100))

    it('passes --settings and CHROXY_SCOPED_HOOK, and recreates the file on every start', async () => {
      process.env.CHROXY_CONFIG_DIR = cfg
      const { s, spawns } = session()
      s.start()
      await settle()
      const file = join(cfg, 'claude-cli-hook-settings.json')
      assert.equal(spawns[0][spawns[0].indexOf('--settings') + 1], file)
      assert.equal(s._buildChildEnv().CHROXY_SCOPED_HOOK, '1')
      rmSync(file)
      s._respawnCount = 1 // a respawn, not a first start
      s.start()
      await settle()
      assert.equal(existsSync(file), true)
      assert.equal(spawns.length, 2)
      s.destroy()
    })

    it('does not spawn, and reports an error, when the settings cannot be written', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return
      process.env.CHROXY_CONFIG_DIR = cfg
      const { s, spawns, errors } = session()
      chmodSync(cfg, 0o500)
      try {
        s.start()
        await settle()
      } finally {
        chmodSync(cfg, 0o700)
      }
      assert.equal(spawns.length, 0)
      assert.equal(errors.length >= 1, true)
      assert.match(errors[0].message, /hook settings/)
      s.destroy()
    })

    it('a failed start is retried by the next message and then spawns with --settings (#7438)', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return
      process.env.CHROXY_CONFIG_DIR = cfg
      const { s, spawns, errors } = session()
      chmodSync(cfg, 0o500)
      s.start()
      await settle()
      chmodSync(cfg, 0o700)
      assert.equal(spawns.length, 0)
      assert.equal(errors.length, 1)
      s._restartAfterStop()
      await settle()
      assert.equal(spawns.length, 1)
      assert.ok(spawns[0].includes('--settings'))
      s.destroy()
    })

    it('a DockerSession never gets the host-path --settings', async () => {
      process.env.CHROXY_CONFIG_DIR = cfg
      const { DockerSession } = await import('../src/docker-session.js')
      const s = Object.create(DockerSession.prototype)
      assert.equal(s._usesScopedHookSettings(), false)
      assert.equal(CliSession.prototype._usesScopedHookSettings.call({}), true)
    })

    it('a default daemon sets neither --settings nor CHROXY_SCOPED_HOOK', async () => {
      delete process.env.CHROXY_CONFIG_DIR
      const { s, spawns } = session()
      s._hookManager = null
      s.start()
      await settle()
      assert.equal(spawns[0].includes('--settings'), false)
      assert.equal(s._buildChildEnv().CHROXY_SCOPED_HOOK, undefined)
      s.destroy()
    })
  })

  // ---- S1: no doubled prompts ----
  // Spawns /bin/bash, which the Windows runner does not have (see WINDOWS_EXEMPT in scripts/lib/windows-test-set.mjs).
  describe('permission-hook.sh scoped marker', { skip: process.platform === 'win32' && 'spawns /bin/bash' }, () => {
    const script = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'hooks', 'permission-hook.sh')
    const run = (args, env) => spawnSync('/bin/bash', [script, ...args], {
      input: '{"tool_name":"Read","tool_input":{}}',
      env: { PATH: process.env.PATH, CHROXY_PORT: '1', CHROXY_HOOK_SECRET: 's', ...env },
      encoding: 'utf-8',
      timeout: 15000,
    })

    it('an unmarked copy is inert when CHROXY_SCOPED_HOOK=1', () => {
      const r = run([], { CHROXY_SCOPED_HOOK: '1' })
      assert.equal(r.status, 0)
      assert.equal(r.stdout, '')
    })

    it('the marked copy still runs (it tries the daemon and answers) when CHROXY_SCOPED_HOOK=1', () => {
      const r = run(['--scoped-settings'], { CHROXY_SCOPED_HOOK: '1' })
      assert.notEqual(r.stdout + String(r.status), '0')
    })

    it('an unmarked copy runs as before when CHROXY_SCOPED_HOOK is unset', () => {
      const r = run([], {})
      assert.notEqual(r.stdout + String(r.status), '0')
    })
  })
})
