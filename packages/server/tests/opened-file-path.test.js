import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { lstat, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveOpenedFilePath } from '../src/utils/opened-file-path.js'
import { readRegularInstructionFile } from '../src/instruction-policy.js'

const root = 'C:\\Repo'
const parent = `${root}\\nested`
const expectedPath = `${parent}\\AGENTS.md`
const fileIndex = 9007199254740993n

function stat(ino = fileIndex, { directory = false, link = false, ...fields } = {}) {
  return {
    dev: 42n, ino,
    isFile: () => !directory && !link,
    isDirectory: () => directory && !link,
    isSymbolicLink: () => link,
    ...fields,
  }
}

function fixture(overrides = {}) {
  const calls = []
  const stats = new Map([
    [root, stat(10n, { directory: true })],
    [parent, stat(11n, { directory: true })],
    [expectedPath, stat()],
  ])
  return {
    calls, stats,
    options: {
      platform: 'win32', instructionRoot: root, expectedPath,
      fstatFile: async (fd, options) => {
        assert.equal(fd, 7)
        assert.deepEqual(options, { bigint: true })
        calls.push('fstat')
        return stat()
      },
      lstatFile: async (path, options) => {
        assert.deepEqual(options, { bigint: true })
        calls.push(path)
        assert.ok(stats.has(path), `unexpected component ${path}`)
        return stats.get(path)
      },
      realpathFile: async path => path,
      // An old helper returning the expected path must not mask a stat refusal.
      runProbe: async () => {
        calls.push('helper')
        return { stdout: expectedPath, stderr: '' }
      },
      spawnProcess: () => assert.fail('Windows verification must not spawn a process'),
      ...overrides,
    },
  }
}

describe('Windows opened-file identity', () => {
  it('uses bigint descriptor identity and every component without a helper', async () => {
    const { options, calls } = fixture()
    assert.equal(await resolveOpenedFilePath(7, options), expectedPath)
    assert.equal(calls.includes('helper'), false)
    assert.ok(calls.includes('fstat'))
    for (const path of [root, parent, expectedPath]) {
      assert.equal(calls.filter(call => call === path).length, 2, `${path} must be rechecked`)
    }
  })

  for (const fields of [{ ino: fileIndex + 1n }, { dev: 43n }]) {
    it(`refuses a different ${Object.keys(fields)[0]} at the expected path`, async () => {
      const { options, stats } = fixture()
      stats.set(expectedPath, stat(fileIndex, fields))
      await assert.rejects(resolveOpenedFilePath(7, options), /identity mismatch/)
    })
  }

  it('keeps the existing path-escape diagnostic when the descriptor names another file', async () => {
    const { options, stats } = fixture()
    stats.set(expectedPath, stat(fileIndex + 1n))
    await assert.rejects(resolveOpenedFilePath(7, options), /opened outside its verified instruction path/)
  })

  it('accepts a hard link with the same descriptor and path identity', async () => {
    const { options, stats } = fixture({ fstatFile: async () => stat(fileIndex, { nlink: 2n }) })
    stats.set(expectedPath, stat(fileIndex, { nlink: 2n }))
    assert.equal(await resolveOpenedFilePath(7, options), expectedPath)
  })

  for (const side of ['descriptor', 'path', 'parent', 'root']) {
    for (const ino of [0n, undefined, Number(fileIndex)]) {
      it(`refuses unreliable ${side} identity (${String(ino)})`, async () => {
        const { options, stats } = fixture()
        const bad = stat(fileIndex, { ino, directory: side === 'parent' || side === 'root' })
        if (side === 'descriptor') options.fstatFile = async () => bad
        else stats.set(side === 'path' ? expectedPath : side === 'parent' ? parent : root, bad)
        await assert.rejects(resolveOpenedFilePath(7, options), /unreliable.*identity/)
      })
    }
  }

  it('refuses missing volume identity', async () => {
    const { options } = fixture({ fstatFile: async () => stat(fileIndex, { dev: undefined }) })
    await assert.rejects(resolveOpenedFilePath(7, options), /unreliable.*identity/)
  })

  for (const path of [root, parent, expectedPath]) {
    it(`refuses a symlink or junction at ${path}`, async () => {
      const { options, stats } = fixture()
      stats.set(path, stat(11n, { link: true }))
      await assert.rejects(resolveOpenedFilePath(7, options), /symlink or junction/)
    })
  }

  it('refuses a parent changed while checking the path', async () => {
    const { options, stats } = fixture()
    const lstat = options.lstatFile
    options.lstatFile = async (...args) => {
      const result = await lstat(...args)
      if (args[0] === expectedPath) stats.set(parent, stat(12n, { directory: true }))
      return result
    }
    await assert.rejects(resolveOpenedFilePath(7, options), /component changed/)
  })

  it('refuses a non-symlink reparse escape reported by native realpath', async () => {
    const { options } = fixture({ realpathFile: async () => 'D:\\Outside\\AGENTS.md' })
    await assert.rejects(resolveOpenedFilePath(7, options), /resolved outside|reparse/)
  })

  for (const operation of ['fstatFile', 'lstatFile', 'realpathFile']) {
    it(`fails closed with the ${operation} error reason`, async () => {
      const { options } = fixture({
        [operation]: async () => { throw Object.assign(new Error('fixture stat unavailable'), { code: 'ENOTSUP' }) },
      })
      await assert.rejects(resolveOpenedFilePath(7, options), /ENOTSUP.*fixture stat unavailable/)
    })
  }

  for (const context of [{ instructionRoot: undefined }, { expectedPath: undefined }, { expectedPath: 'D:\\Other\\AGENTS.md' }]) {
    it(`refuses invalid verification context ${JSON.stringify(context)}`, async () => {
      const { options } = fixture(context)
      await assert.rejects(resolveOpenedFilePath(7, options), /root|expected path/)
    })
  }

  it('passes verification context through the reader and rechecks after reading', async () => {
    const { options, stats } = fixture()
    let reads = 0
    let closed = false
    await assert.rejects(readRegularInstructionFile(expectedPath, {
      instructionRoot: root,
      platform: 'win32',
      openFile: async () => ({
        fd: 7,
        stat: async () => ({ isFile: () => true, size: 4 }),
        read: async buffer => {
          if (++reads !== 1) return { bytesRead: 0 }
          buffer.write('safe')
          stats.set(expectedPath, stat(fileIndex + 1n))
          return { bytesRead: 4 }
        },
        close: async () => { closed = true },
      }),
      resolveOpenedPath: (fd, context) => {
        assert.deepEqual(context, { instructionRoot: root, expectedPath, platform: 'win32' })
        return resolveOpenedFilePath(fd, { ...options, ...context })
      },
    }), /identity mismatch/)
    assert.equal(reads, 2)
    assert.equal(closed, true)
  })

  it('reads a matching Windows source through the reader without a helper', async () => {
    const { options, calls } = fixture()
    let reads = 0
    let probes = 0
    let closed = false
    assert.equal(await readRegularInstructionFile(expectedPath, {
      instructionRoot: root,
      platform: 'win32',
      openFile: async () => ({
        fd: 7,
        stat: async () => ({ isFile: () => true, size: 4 }),
        read: async buffer => {
          if (++reads !== 1) return { bytesRead: 0 }
          buffer.write('safe')
          return { bytesRead: 4 }
        },
        close: async () => { closed = true },
      }),
      resolveOpenedPath: (fd, context) => {
        probes++
        assert.deepEqual(context, { instructionRoot: root, expectedPath, platform: 'win32' })
        return resolveOpenedFilePath(fd, { ...options, ...context })
      },
    }), 'safe')
    assert.equal(probes, 2)
    assert.equal(closed, true)
    assert.equal(calls.includes('helper'), false)
  })

  it('recognizes and refuses an actual Windows junction component', {
    skip: process.platform !== 'win32' ? 'requires Windows junction and lstat semantics' : false,
  }, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'chroxy-opened-junction-')))
    let handle
    try {
      const target = join(directory, 'target')
      const junction = join(directory, 'junction')
      await mkdir(target)
      await writeFile(join(target, 'AGENTS.md'), 'safe')
      await symlink(target, junction, 'junction')
      assert.equal((await lstat(junction)).isSymbolicLink(), true)
      handle = await open(join(target, 'AGENTS.md'), 'r')
      await assert.rejects(resolveOpenedFilePath(handle.fd, {
        instructionRoot: directory,
        expectedPath: join(junction, 'AGENTS.md'),
      }), /symlink or junction/)
    } finally {
      await handle?.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('bounded opened-file helper diagnostics', () => {
  it('includes bounded collected stderr in a timeout', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => { child.emit('close', null, 'SIGTERM') }
    const pending = resolveOpenedFilePath(7, { platform: 'darwin', spawnProcess: () => child })
    const rejection = assert.rejects(pending, err => {
      assert.match(err.message, /timed out.*helper diagnostic/s)
      assert.ok(err.message.length < 2000, 'diagnostic must be truncated')
      return true
    })
    child.stderr.emit('data', `helper diagnostic ${'x'.repeat(4000)}`)
    t.mock.timers.tick(5000)
    await rejection
  })
})
