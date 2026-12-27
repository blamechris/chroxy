import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveOpenedFilePath } from '../src/utils/opened-file-path.js'
import { readRegularInstructionFile } from '../src/instruction-policy.js'
import { _openNoFollowImpl } from '../src/ws-file-ops/open-nofollow.js'

const root = 'C:\\Repo'
const parent = `${root}\\nested`
const expectedPath = `${parent}\\AGENTS.md`

function fixture(overrides = {}) {
  const calls = []
  return {
    calls,
    options: {
      platform: 'win32',
      runProbe: async (...args) => {
        calls.push(args)
        return { stdout: expectedPath, stderr: '' }
      },
      spawnProcess: () => assert.fail('the injected probe must be used'),
      ...overrides,
    },
  }
}

function readerFixture(options, onRead = () => {}) {
  const state = { reads: 0, probes: 0, closed: false }
  return {
    state,
    readOptions: {
      instructionRoot: root,
      platform: 'win32',
      openFile: async () => ({
        fd: 7,
        stat: async () => ({ isFile: () => true, size: 4 }),
        read: async buffer => {
          if (++state.reads !== 1) return { bytesRead: 0 }
          buffer.write('safe')
          onRead()
          return { bytesRead: 4 }
        },
        close: async () => { state.closed = true },
      }),
      resolveOpenedPath: (fd, context) => {
        state.probes++
        assert.deepEqual(context, { instructionRoot: root, expectedPath, platform: 'win32' })
        return resolveOpenedFilePath(fd, { ...options, ...context })
      },
    },
  }
}

describe('Windows opened-file identity', () => {
  it('queries the inherited descriptor without pathname or inode observations', async () => {
    const { options, calls } = fixture({
      fstatFile: () => assert.fail('must not use dev/ino identity'),
      lstatFile: () => assert.fail('must not walk pathname components'),
      realpathFile: () => assert.fail('must not resolve the expected pathname'),
    })
    assert.equal(await resolveOpenedFilePath(7, options), expectedPath)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0][2].stdio, [7, 'pipe', 'pipe'])
  })

  for (const actualPath of ['C:\\Repo\\nested\\OTHER.md', 'D:\\Outside\\AGENTS.md']) {
    it(`refuses a descriptor naming a different file: ${actualPath}`, async () => {
      const { options } = fixture({ runProbe: async () => ({ stdout: actualPath }) })
      const { state, readOptions } = readerFixture(options)
      await assert.rejects(readRegularInstructionFile(expectedPath, readOptions), /opened outside its verified instruction path/)
      assert.equal(state.reads, 0)
      assert.equal(state.closed, true)
    })
  }

  it('accepts a hard link when the queried descriptor path is the expected in-root path', async () => {
    const { options } = fixture()
    const { state, readOptions } = readerFixture(options)
    assert.equal(await readRegularInstructionFile(expectedPath, readOptions), 'safe')
    assert.equal(state.probes, 2)
    assert.equal(state.closed, true)
  })

  for (const stdout of ['', undefined, null, 0, 'AGENTS.md', '..\\outside', 'C:relative']) {
    it(`refuses an unavailable or unsupported descriptor path: ${JSON.stringify(stdout)}`, async () => {
      const { options } = fixture({ runProbe: async () => ({ stdout }) })
      const { state, readOptions } = readerFixture(options)
      await assert.rejects(readRegularInstructionFile(expectedPath, readOptions), /opened-file identity.*(empty|non-absolute) path/)
      assert.equal(state.reads, 0)
      assert.equal(state.closed, true)
    })
  }

  for (const side of ['descriptor', 'path']) {
    it(`retains the shared no-follow refusal for file index 0 on the ${side}`, async () => {
      const { options } = fixture()
      const { state, readOptions } = readerFixture(options)
      readOptions.openFile = () => _openNoFollowImpl(expectedPath, 0, undefined, {
        platform: 'win32', hasONoFollow: false,
        lstat: async () => ({ dev: 1n, ino: side === 'path' ? 0n : 1n, isSymbolicLink: () => false }),
        fstat: async () => ({ dev: 1n, ino: side === 'descriptor' ? 0n : 1n }),
        open: async () => ({ close: async () => { state.closed = true } }),
        log: { warn() {} },
      })
      await assert.rejects(readRegularInstructionFile(expectedPath, readOptions), /no usable file index/)
      assert.equal(state.reads, 0)
      assert.equal(state.probes, 0)
      assert.equal(state.closed, true)
    })
  }

  for (const component of ['root', 'parent', 'leaf']) {
    for (const type of ['symlink', 'junction']) {
      it(`refuses a ${type} ${component} redirect reported by the descriptor query`, async () => {
        const { options } = fixture({ runProbe: async () => ({ stdout: 'D:\\Outside\\AGENTS.md' }) })
        const { state, readOptions } = readerFixture(options)
        await assert.rejects(readRegularInstructionFile(expectedPath, readOptions), /opened outside its verified instruction path/)
        assert.equal(state.reads, 0)
        assert.equal(state.closed, true)
      })
    }
  }

  it('refuses the off-root descriptor even when all pathname observations would see a restored parent', async () => {
    const { options } = fixture({
      runProbe: async () => ({ stdout: 'D:\\Outside\\AGENTS.md' }),
      realpathFile: async () => expectedPath,
      fstatFile: () => assert.fail('a matching legacy file index cannot prove containment'),
      lstatFile: () => assert.fail('restored parent observations cannot prove containment'),
    })
    const { state, readOptions } = readerFixture(options)
    await assert.rejects(readRegularInstructionFile(expectedPath, readOptions), /opened outside its verified instruction path/)
    assert.equal(state.closed, true)
  })

  for (const code of ['ENOTSUP', 'EACCES', 'ENOENT']) {
    it(`fails closed with the helper error reason (${code})`, async () => {
      const { options } = fixture({ runProbe: async () => { throw new Error(`${code}: fixture query unavailable`) } })
      const { state, readOptions } = readerFixture(options)
      await assert.rejects(readRegularInstructionFile(expectedPath, readOptions), new RegExp(`${code}: fixture query unavailable`))
      assert.equal(state.reads, 0)
      assert.equal(state.closed, true)
    })
  }

  for (const fd of [-1, 0.5, NaN]) {
    it(`refuses an invalid descriptor ${fd} before querying it`, async () => {
      const { options, calls } = fixture()
      await assert.rejects(resolveOpenedFilePath(fd, options), /descriptor must be a non-negative safe integer/)
      assert.equal(calls.length, 0)
    })
  }

  it('passes verification context through the reader and rechecks after reading', async () => {
    let finalPath = expectedPath
    const { options } = fixture({ runProbe: async () => ({ stdout: finalPath }) })
    const { state, readOptions } = readerFixture(options, () => { finalPath = 'D:\\Outside\\AGENTS.md' })
    await assert.rejects(readRegularInstructionFile(expectedPath, readOptions), /opened outside its verified instruction path/)
    assert.equal(state.reads, 2)
    assert.equal(state.probes, 2)
    assert.equal(state.closed, true)
  })

  it('reads a matching Windows source only after both descriptor queries succeed', async () => {
    const { options, calls } = fixture()
    const { state, readOptions } = readerFixture(options)
    assert.equal(await readRegularInstructionFile(expectedPath, readOptions), 'safe')
    assert.equal(state.probes, 2)
    assert.equal(state.closed, true)
    assert.equal(calls.length, 2)
    for (const call of calls) assert.deepEqual(call[2].stdio, [7, 'pipe', 'pipe'])
  })

  it('recognizes and refuses an actual Windows junction component through the real descriptor probe', {
    skip: process.platform !== 'win32' ? 'requires Windows junction and handle-query semantics' : false,
  }, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'chroxy-opened-junction-')))
    try {
      const target = join(directory, 'target')
      const junction = join(directory, 'junction')
      await mkdir(target)
      await writeFile(join(target, 'AGENTS.md'), 'safe')
      await symlink(target, junction, 'junction')
      assert.equal((await lstat(junction)).isSymbolicLink(), true)
      await assert.rejects(readRegularInstructionFile(join(junction, 'AGENTS.md'), {
        instructionRoot: directory,
      }), /opened outside its verified instruction path/)
    } finally {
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


describe('Windows descriptor helper', () => {
  it('retains Unicode and exact entry points when applying the SetLastError import attribute', async () => {
    const { options } = fixture({
      runProbe: async (command, args) => {
        const script = args.at(-1)
        for (const field of ['SetLastError', 'CharSet', 'ExactSpelling']) {
          assert.ok(script.includes(`$attribute.GetField('${field}')`), `missing DllImport ${field}`)
        }
        return { stdout: expectedPath }
      },
    })
    assert.equal(await resolveOpenedFilePath(7, options), expectedPath)
  })

  it('emits P/Invoke in memory and passes only the descriptor and a restricted environment', async () => {
    let probes = 0
    const { options } = fixture({
      systemRoot: 'C:\\Windows',
      windowsEnv: { TEMP: 'C:\\Temp', TMP: 'C:\\Tmp', USERPROFILE: 'C:\\Users\\runner', PATH: 'C:\\untrusted', API_KEY: 'fixture' },
      runProbe: async (command, args, opts, spawn, timeout) => {
        probes++
        assert.equal(command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
        assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
        const script = args.at(-1)
        for (const text of ['DefineDynamicAssembly', 'DefineDynamicModule', 'DefinePInvokeMethod', 'CreateType', 'GetStdHandle', 'GetFinalPathNameByHandleW', 'Unicode', 'SetLastError', 'FullLanguage', 'Constrained Language Mode']) {
          assert.ok(script.includes(text), `missing ${text}`)
        }
        assert.ok(!/Add-Type|csc(?:\.exe)?|TypeDefinition/i.test(script), 'must not compile C#')
        assert.deepEqual(opts.stdio, [7, 'pipe', 'pipe'])
        assert.equal(opts.windowsHide, true)
        assert.deepEqual(opts.env, {
          SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows',
          TEMP: 'C:\\Temp', TMP: 'C:\\Tmp', USERPROFILE: 'C:\\Users\\runner',
          PATH: 'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        })
        assert.equal(spawn, options.spawnProcess)
        assert.equal(timeout, 20000)
        return { stdout: '\\\\?\\C:\\Repo\\nested\\AGENTS.md', stderr: '' }
      },
    })
    assert.equal(await resolveOpenedFilePath(7, options), expectedPath)
    assert.equal(probes, 1)
  })

  it('keeps the Windows helper alive beyond 5 seconds and includes truncated stderr at 20 seconds', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    let killed = false
    child.kill = () => { killed = true; child.emit('close', null, 'SIGTERM') }
    const { options } = fixture({ runProbe: undefined, spawnProcess: () => child })
    const pending = resolveOpenedFilePath(7, options)
    const rejection = assert.rejects(pending, err => {
      assert.match(err.message, /timed out.*Windows diagnostic/s)
      assert.ok(err.message.length < 2000)
      return true
    })
    child.stderr.emit('data', `Windows diagnostic ${'x'.repeat(4000)}`)
    t.mock.timers.tick(5000)
    assert.equal(killed, false)
    t.mock.timers.tick(15000)
    await rejection
    assert.equal(killed, true)
  })

  it('refuses a failed helper with its Constrained Language Mode reason', async () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    const { options } = fixture({ runProbe: undefined, spawnProcess: () => child })
    const pending = resolveOpenedFilePath(7, options)
    const rejection = assert.rejects(pending, /Constrained Language Mode.*FullLanguage/)
    child.stdout.emit('data', expectedPath)
    child.stderr.emit('data', 'Constrained Language Mode: opened-file query requires FullLanguage')
    child.emit('close', 1, null)
    await rejection
  })
})


describe('Windows descriptor helper failure paths', () => {
  for (const mode of ['throw', 'error', 'exit', 'signal', 'stdout bound', 'stderr bound', 'pipes']) {
    it(`fails closed on helper ${mode}`, async () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => { child.emit('close', null, 'SIGTERM') }
      if (mode === 'pipes') child.stdout = null
      const pending = resolveOpenedFilePath(7, {
        platform: 'win32',
        spawnProcess: () => {
          if (mode === 'throw') throw new Error('fixture start failure')
          return child
        },
      })
      const pattern = {
        throw: /fixture start failure/, error: /fixture process failure/,
        exit: /unsuccessfully.*fixture exit reason/, signal: /SIGTERM.*fixture exit reason/,
        'stdout bound': /output exceeded its bound/, 'stderr bound': /output exceeded its bound/,
        pipes: /pipes were unavailable/,
      }[mode]
      const rejection = assert.rejects(pending, pattern)
      if (mode === 'error') child.emit('error', new Error('fixture process failure'))
      if (mode === 'exit' || mode === 'signal') {
        child.stderr.emit('data', 'fixture exit reason')
        child.stdout.emit('data', expectedPath)
        child.emit('close', mode === 'exit' ? 1 : null, mode === 'signal' ? 'SIGTERM' : null)
      }
      if (mode.endsWith('bound')) child[mode.split(' ')[0]].emit('data', 'x'.repeat(65537))
      if (mode === 'pipes') child.emit('close', null, 'SIGTERM')
      await rejection
    })
  }

  it('uses system defaults without inheriting arbitrary environment keys', async () => {
    let probes = 0
    assert.equal(await resolveOpenedFilePath(7, {
      platform: 'win32', windowsEnv: { WINDIR: 'D:\\Windows', PSModulePath: 'untrusted', API_KEY: 'fixture' },
      runProbe: async (command, args, { env }) => {
        probes++
        assert.equal(command, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
        assert.deepEqual(env, {
          SystemRoot: 'D:\\Windows', WINDIR: 'D:\\Windows',
          TEMP: 'D:\\Windows\\Temp', TMP: 'D:\\Windows\\Temp',
          USERPROFILE: 'D:\\Windows\\System32\\config\\systemprofile',
          PATH: 'D:\\Windows\\System32;D:\\Windows;D:\\Windows\\System32\\WindowsPowerShell\\v1.0',
        })
        return { stdout: '\\\\?\\UNC\\server\\share\\AGENTS.md' }
      },
    }), '\\\\server\\share\\AGENTS.md')
    assert.equal(probes, 1)
  })

  it('fails closed under actual Windows Constrained Language Mode with a clear reason', {
    skip: process.platform !== 'win32' ? 'requires Windows PowerShell' : false,
  }, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'chroxy-opened-clm-')))
    try {
      const path = join(directory, 'AGENTS.md')
      await writeFile(path, 'safe')
      await assert.rejects(readRegularInstructionFile(path, {
        instructionRoot: directory,
        resolveOpenedPath: (fd, context) => resolveOpenedFilePath(fd, {
          ...context,
          spawnProcess: (command, args, options) => spawn(command, [
            ...args.slice(0, -1),
            "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage';\n" + args.at(-1),
          ], options),
        }),
      }), /requires FullLanguage.*Constrained Language Mode/s)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
