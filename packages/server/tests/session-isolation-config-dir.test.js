import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import * as isolation from '../src/session-isolation.js'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

class ConfigBoundaryProvider extends EventEmitter {
  static capabilities = { nativeSandbox: true }
  constructor(opts) { super(); this.cwd = opts.cwd; this.opts = opts }
  getCodexSandbox() { return this.opts.codexSandbox || 'workspace-write' }
  start() { throw new Error('Refused sessions must never start') }
  destroy() {}
  sendMessage() {}
  interrupt() {}
  setModel() { return false }
  setPermissionMode() { return false }
}
declareUnknownCustomization(ConfigBoundaryProvider)
registerProvider('test-config-boundary', ConfigBoundaryProvider)

describe('isolated session folders containing the config directory (#10172)', () => {
  let root, parent, config, project, previousConfig, manager
  const registry = () => join(config, 'isolated-git-roots.json')
  const lock = () => `${registry()}.lock`
  const remember = (cwd, extra = {}, options) => isolation.rememberSessionGitBoundary({ cwd, sandbox: true, ...extra }, options)
  const refused = folder => err => {
    assert.equal(err.code, 'ISOLATED_ROOT_CONTAINS_CONFIG')
    assert.equal(err.code, isolation.ISOLATED_ROOT_CONTAINS_CONFIG)
    assert.ok(err.message.includes(JSON.stringify(folder)), 'message names the refused folder')
    assert.ok(err.message.includes('Open the session in the project folder instead'))
    return true
  }

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-isolation-config-')))
    parent = join(root, 'home')
    mkdirSync(parent)
    config = mkdtempSync(join(parent, 'config-'))
    project = join(root, 'project')
    mkdirSync(project)
    previousConfig = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = config
  })
  afterEach(() => {
    manager?.destroyAll()
    manager = null
    if (previousConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = previousConfig
    rmSync(root, { recursive: true, force: true })
  })

  for (const kind of ['parent', 'ancestor', 'config', 'symlink', 'environmentCwd', 'savedEnvironmentCwd', 'worktreePath']) {
    for (const existing of [false, true]) {
      it(`refuses ${kind} before changing an ${existing ? 'existing' : 'absent'} registry`, () => {
        if (existing) remember(project)
        const before = existing ? readFileSync(registry(), 'utf8') : null
        let folder = kind === 'ancestor' ? root : kind === 'config' ? config : parent
        if (kind === 'symlink') {
          folder = join(root, 'home-alias')
          symlinkSync(parent, folder, process.platform === 'win32' ? 'junction' : 'dir')
        }
        const extra = kind === 'worktreePath' ? { worktreePath: folder }
          : kind === 'savedEnvironmentCwd' ? { environmentCwd: folder } : {}
        const options = kind === 'environmentCwd' ? { environmentCwd: folder } : undefined
        const cwd = ['environmentCwd', 'savedEnvironmentCwd', 'worktreePath'].includes(kind) ? project : folder

        assert.throws(() => remember(cwd, extra, options), refused(folder))

        assert.equal(existsSync(lock()), false, 'no registry lock left behind')
        assert.equal(existsSync(registry()), existing)
        if (existing) assert.equal(readFileSync(registry(), 'utf8'), before, 'registry is unchanged')
      })
    }
  }

  it('refuses before attempting to take an existing registry lock', () => {
    writeFileSync(lock(), 'held lock')
    assert.throws(() => remember(parent), refused(parent))
    assert.equal(readFileSync(lock(), 'utf8'), 'held lock')
    assert.equal(existsSync(registry()), false)
  })

  it('checks the canonical config directory through a symlink and missing tail', () => {
    const alias = join(root, 'config-parent-alias')
    symlinkSync(parent, alias, process.platform === 'win32' ? 'junction' : 'dir')
    process.env.CHROXY_CONFIG_DIR = join(alias, 'not-created', 'config')
    assert.throws(() => remember(parent), refused(parent))
    assert.equal(existsSync(join(parent, 'not-created')), false, 'refusal writes nothing')
  })

  for (const relativePath of [false, true]) {
    it(`refuses ${relativePath ? 'a relative' : 'an absolute'} symlink followed by .. into the config ancestor`, { skip: process.platform === 'win32' && 'POSIX symlink/.. resolution' }, () => {
      const target = join(parent, 'project')
      mkdirSync(target)
      const alias = join(project, 'link')
      symlinkSync(target, alias, 'dir')
      const folder = `${relativePath ? relative(process.cwd(), alias) : alias}${sep}..`
      assert.equal(realpathSync.native(folder), parent, 'the OS resolves .. after following the symlink')

      assert.throws(() => remember(folder), refused(folder))
      assert.equal(existsSync(registry()), false)
      assert.equal(existsSync(lock()), false)
    })
  }

  it('records the real project target of a normal symlink', { skip: process.platform === 'win32' && 'POSIX directory symlink' }, () => {
    const alias = join(root, 'project-alias')
    symlinkSync(project, alias, 'dir')
    remember(alias)
    assert.ok(isolation.listIsolatedRoots().some(record => record.path === realpathSync.native(project)))
    assert.throws(() => isolation.assertHostGitAllowed(project), /isolated sessions/)
  })

  it('records a missing tail beneath the physical parent of a symlink', { skip: process.platform === 'win32' && 'POSIX symlink/.. resolution' }, () => {
    const target = join(project, 'target')
    mkdirSync(target)
    const aliases = join(root, 'aliases')
    mkdirSync(aliases)
    const alias = join(aliases, 'link')
    symlinkSync(target, alias, 'dir')
    remember(`${alias}${sep}..${sep}not-created${sep}nested`)
    assert.ok(isolation.listIsolatedRoots().some(record => record.path === join(project, 'not-created', 'nested')))
    assert.equal(existsSync(join(project, 'not-created')), false)
  })

  for (const missing of [false, true]) {
    it(`refuses a config ancestor with native case when config ${missing ? 'has a missing tail' : 'exists'}`, { skip: process.platform === 'win32' && 'POSIX case-insensitive volume probe' }, t => {
      const caseParent = join(root, 'HOME')
      if (!existsSync(caseParent)) return t.skip('Temporary volume is case-sensitive (HOME does not resolve to home)')
      process.env.CHROXY_CONFIG_DIR = missing ? join(caseParent, 'not-created', 'config') : join(caseParent, basename(config))

      assert.throws(() => remember(parent), refused(parent))
      assert.equal(existsSync(registry()), false)
      assert.equal(existsSync(lock()), false)
    })
  }

  it('keeps host git refused for a legacy root containing differently cased config', { skip: process.platform === 'win32' && 'POSIX case-insensitive volume probe' }, t => {
    const caseParent = join(root, 'HOME')
    if (!existsSync(caseParent)) return t.skip('Temporary volume is case-sensitive (HOME does not resolve to home)')
    writeFileSync(registry(), JSON.stringify({ version: 1, roots: [{ path: parent, commonDir: null, gitDir: null }] }))
    process.env.CHROXY_CONFIG_DIR = join(caseParent, basename(config))

    assert.throws(() => isolation.assertHostGitAllowed(project), /config directory is inside an isolated root/)
  })

  it('still records a project folder whose name shares the config parent prefix', () => {
    const sibling = `${parent}-project`
    mkdirSync(sibling)
    remember(sibling)
    assert.deepEqual(isolation.listIsolatedRoots().map(root => root.path), [sibling])
    assert.throws(() => isolation.assertHostGitAllowed(sibling), /isolated sessions/)
    assert.doesNotThrow(() => isolation.assertHostGitAllowed(project))
  })

  function makeManager() {
    manager = new SessionManager({
      skipPreflight: true,
      stateFilePath: join(root, 'state.json'),
      providerType: 'test-config-boundary',
      defaultCwd: project,
    })
  }

  it('fails native-sandbox session creation without storing or starting it', () => {
    makeManager()
    assert.throws(() => manager.createSession({ name: 'Home', cwd: parent, codexSandbox: 'workspace-write' }), refused(parent))
    assert.equal(manager._sessions.size, 0)
    assert.equal(manager._failedRestores.size, 0)
    assert.equal(manager.serializeState().sessions.length, 0)
    assert.equal(existsSync(registry()), false)
  })

  for (const ageDays of [0, 3]) {
    it(`parks a ${ageDays ? 'stale' : 'fresh'} saved isolated session on restore without registering its folder`, () => {
      const saved = {
        id: 'a'.repeat(32), name: 'Saved home', cwd: parent,
        provider: 'test-config-boundary', codexSandbox: 'workspace-write',
        lastActivityAt: Date.now() - ageDays * 24 * 60 * 60 * 1000, history: [{ type: 'response', content: 'Preserved' }],
      }
      writeFileSync(join(root, 'state.json'), JSON.stringify({ version: 1, timestamp: Date.now(), sessions: [saved] }))
      makeManager()
      const failures = []
      manager.on('session_restore_failed', event => failures.push(event))

      assert.equal(manager.restoreState(), null)

      assert.equal(manager._sessions.size, 0)
      assert.equal(manager._failedRestores.size, 1)
      assert.equal(failures.length, 1, 'failed restore is visible to clients')
      assert.equal(failures[0].errorCode, 'ISOLATED_ROOT_CONTAINS_CONFIG')
      assert.ok(failures[0].errorMessage.includes('Open the session in the project folder instead'))
      const parked = manager.serializeState().sessions[0]
      assert.equal(parked.id, saved.id)
      assert.equal(parked.failedRestore.code, 'ISOLATED_ROOT_CONTAINS_CONFIG')
      assert.equal(parked.history[0].content, 'Preserved')
      const persisted = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')).sessions[0]
      assert.equal(persisted.failedRestore.code, 'ISOLATED_ROOT_CONTAINS_CONFIG')
      assert.equal(persisted.history[0].content, 'Preserved', 'history is retained on disk')
      assert.equal(manager._sessionArchive.list().length, 0, 'refused sessions are parked, not archived')
      assert.equal(existsSync(registry()), false, 'snapshot pre-registration and failed-restore registration both refuse')
      assert.equal(existsSync(lock()), false)
      assert.throws(() => manager._attemptRestoreOne(saved, true), refused(parent))
      assert.equal(existsSync(registry()), false, 'single-session retry also refuses')
    })
  }

  it('parks a stale isolated session for any snapshot registration error', t => {
    const saved = {
      id: 'b'.repeat(32), name: 'Saved project', cwd: project,
      provider: 'test-config-boundary', codexSandbox: 'workspace-write',
      lastActivityAt: Date.now() - 3 * 24 * 60 * 60 * 1000,
      history: [{ type: 'response', content: 'Keep this history too' }],
    }
    writeFileSync(join(root, 'state.json'), JSON.stringify({ version: 1, timestamp: Date.now(), sessions: [saved] }))
    makeManager()
    t.mock.method(manager, '_rememberGitBoundary', () => {
      throw Object.assign(new Error('Registry unavailable'), { code: 'TEST_REGISTRATION_ERROR' })
    })
    const failures = []
    manager.on('session_restore_failed', event => failures.push(event))

    assert.equal(manager.restoreState(), null)

    assert.equal(manager._sessions.size, 0)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].errorCode, 'TEST_REGISTRATION_ERROR')
    const parked = manager.serializeState().sessions[0]
    assert.equal(parked.id, saved.id)
    assert.equal(parked.failedRestore.code, 'TEST_REGISTRATION_ERROR')
    assert.equal(parked.history[0].content, 'Keep this history too')
    assert.equal(manager._sessionArchive.list().length, 0)
    assert.equal(existsSync(registry()), false)
  })
})
