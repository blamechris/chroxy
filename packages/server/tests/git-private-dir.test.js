import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { emptyGitHooksDir, removeOwnWindowsHooksDir } from '../src/git-private-dir.js'

describe('Windows hooks directory cleanup (#10171)', () => {
  let root, config, savedConfig
  const options = { onWindows: true, stamp: () => {} }

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'chroxy-private-dir-')))
    config = mkdtempSync(join(root, 'config-'))
    savedConfig = process.env.CHROXY_CONFIG_DIR
    process.env.CHROXY_CONFIG_DIR = config
  })

  afterEach(() => {
    removeOwnWindowsHooksDir()
    if (savedConfig === undefined) delete process.env.CHROXY_CONFIG_DIR
    else process.env.CHROXY_CONFIG_DIR = savedConfig
    rmSync(root, { recursive: true, force: true })
  })

  it('registers exactly one exit handler across cached, recreated and explicitly removed folders', () => {
    const before = process.listenerCount('exit')
    assert.equal(process.listeners('exit').filter(listener => listener === removeOwnWindowsHooksDir).length, 0)
    let previous
    for (let i = 0; i < 4; i++) {
      const folder = emptyGitHooksDir(options)
      assert.equal(process.listenerCount('exit'), before + 1)
      assert.equal(process.listeners('exit').filter(listener => listener === removeOwnWindowsHooksDir).length, 1)
      assert.equal(emptyGitHooksDir(options), folder, 'an empty cached folder is reused')
      assert.equal(process.listenerCount('exit'), before + 1)
      if (previous) {
        assert.notEqual(folder, previous)
        assert.equal(existsSync(previous), false)
      }
      // Exercise both replacement of a changed cache and explicit cleanup.
      if (i % 2) removeOwnWindowsHooksDir()
      else writeFileSync(join(folder, 'changed'), 'recreate')
      previous = folder
    }
    assert.equal(process.listenerCount('exit'), before + 1)
  })

  for (const type of ['dir', 'junction']) {
    it(`unlinks a legacy ${type === 'dir' ? 'POSIX symlink' : 'Windows junction'} without deleting its target`, {
      skip: type === 'junction' ? process.platform !== 'win32' : process.platform === 'win32',
    }, t => {
      const target = join(root, 'other-hooks')
      mkdirSync(target)
      const sentinel = join(target, 'keep')
      writeFileSync(sentinel, 'other folder contents')
      const legacy = join(config, 'git-empty-hooks')
      try { symlinkSync(target, legacy, type) } catch (err) {
        if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) return t.skip(`Cannot create ${type}: ${err.code}`)
        throw err
      }
      assert.equal(lstatSync(legacy).isSymbolicLink(), true)

      const folder = emptyGitHooksDir(options)

      assert.notEqual(folder, legacy)
      assert.equal(dirname(folder), config)
      assert.equal(lstatSync(folder).isDirectory(), true)
      assert.equal(lstatSync(folder).isSymbolicLink(), false)
      assert.deepEqual(readdirSync(folder), [])
      assert.equal(existsSync(legacy), false, 'the legacy link is removed')
      assert.deepEqual(readdirSync(target), ['keep'])
      assert.equal(readFileSync(sentinel, 'utf8'), 'other folder contents')
      removeOwnWindowsHooksDir()
      assert.equal(existsSync(folder), false)
      assert.equal(readFileSync(sentinel, 'utf8'), 'other folder contents', 'cleanup also leaves the target alone')
    })
  }
})
