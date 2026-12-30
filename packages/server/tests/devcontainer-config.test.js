import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  parseDevContainer,
  validateMounts,
  sanitizeContainerEnv,
  extractMountSource,
} from '../src/devcontainer-config.js'

let tmpDir
let warnings
let infos

const captureLogger = {
  info: (m) => infos.push(m),
  warn: (m) => warnings.push(m),
  error: () => {},
}

// Model Linux descriptor opens without passing Linux-only flags to the host OS.
function linuxFs(target) {
  return {
    ...fs,
    constants: { ...fs.constants, O_PATH: undefined },
    openSync(path, flags) {
      return fs.openSync(path.startsWith('/proc/self/fd/') ? target : path,
        flags & ~0o10000000)
    },
    readlinkSync: () => realpathSync(target),
  }
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'chroxy-dc-cfg-'))
  warnings = []
  infos = []
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('parseDevContainer()', () => {
  it('returns {} when no devcontainer.json is present', () => {
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.deepEqual(config, {})
    assert.ok(infos.some(m => m.includes('No devcontainer.json found')))
  })

  it('prefers .devcontainer/devcontainer.json over .devcontainer.json sidecar', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({ image: 'A' }))
    writeFileSync(join(tmpDir, '.devcontainer.json'), JSON.stringify({ image: 'B' }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.image, 'A')
  })

  it('falls back to .devcontainer.json sidecar when .devcontainer dir is absent', () => {
    writeFileSync(join(tmpDir, '.devcontainer.json'), JSON.stringify({ image: 'sidecar' }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.image, 'sidecar')
  })

  it('returns {} on malformed JSON without throwing', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), '{ this is not json')
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.deepEqual(config, {})
    assert.ok(warnings.some(m => m.includes('Failed to parse')))
  })

  for (const sidecar of [false, true]) {
    it(`ignores a ${sidecar ? 'sidecar' : 'nested'} config file linked outside the project`, () => {
      const project = join(tmpDir, 'project')
      mkdirSync(join(project, '.devcontainer'), { recursive: true })
      const outside = join(tmpDir, 'config.json')
      writeFileSync(outside, JSON.stringify({ image: 'outside:latest' }))
      const path = sidecar ? join(project, '.devcontainer.json') : join(project, '.devcontainer', 'devcontainer.json')
      symlinkSync(outside, path)
      assert.deepEqual(parseDevContainer(project, { logger: captureLogger }), {})
      assert.ok(warnings.some(m => m.includes(path) && /outside.*project/.test(m)))
    })
  }

  it('reads an in-project config file symlink', () => {
    const path = join(tmpDir, 'config.json')
    writeFileSync(path, JSON.stringify({ image: 'node:22' }))
    symlinkSync(path, join(tmpDir, '.devcontainer.json'))
    assert.equal(parseDevContainer(tmpDir, { logger: captureLogger }).image, 'node:22')
  })

  it('confirms the Linux descriptor path before loading an in-project symlink', () => {
    const target = join(tmpDir, 'config.json')
    writeFileSync(target, JSON.stringify({ image: 'node:22' }))
    symlinkSync(target, join(tmpDir, '.devcontainer.json'))
    const links = []
    let openedFd
    const seam = linuxFs(target)
    const _fs = {
      ...seam,
      existsSync: path => path === '/proc/self/fd' || fs.existsSync(path),
      openSync(...args) { const fd = seam.openSync(...args); openedFd ??= fd; return fd },
      readlinkSync(path) { links.push(path); return realpathSync(target) },
    }
    assert.equal(parseDevContainer(tmpDir, { logger: captureLogger, _fs, _platform: 'linux' }).image, 'node:22')
    assert.equal(links.length, 1)
    assert.equal(typeof openedFd, 'number')
    assert.equal(links[0], '/proc/self/fd/' + openedFd)
    assert.deepEqual(warnings, [])
  })

  for (const location of ['outside', 'other-file', 'deleted']) {
    it(`ignores a Linux descriptor with a ${location} kernel path`, () => {
      const path = join(tmpDir, '.devcontainer.json')
      writeFileSync(path, JSON.stringify({ image: 'unused:latest' }))
      let reads = 0
      let closed = false
      const expected = realpathSync(path)
      const kernelPath = location === 'outside' ? join(realpathSync(tmpDir), '..', 'config.json')
        : location === 'deleted' ? `${expected} (deleted)` : join(realpathSync(tmpDir), 'other.json')
      const _fs = {
        ...linuxFs(path),
        existsSync: path => path === '/proc/self/fd' || fs.existsSync(path),
        readlinkSync: () => kernelPath,
        readSync(...args) { reads++; return fs.readSync(...args) },
        readFileSync(...args) { reads++; return fs.readFileSync(...args) },
        closeSync(fd) { closed = true; fs.closeSync(fd) },
      }
      assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs, _platform: 'linux' }), {})
      const reason = location === 'outside' ? 'resolves outside the project dir' : 'could not confirm location'
      assert.deepEqual(warnings, [`devcontainer.json ${path} ${reason} (ignored)`])
      assert.equal(reads, 0)
      assert.equal(closed, true)
    })
  }

  for (const code of ['EACCES', 'ENOENT']) {
    it(`ignores a Linux descriptor when readlink fails with ${code}`, () => {
      const path = join(tmpDir, '.devcontainer.json')
      writeFileSync(path, JSON.stringify({ image: 'unused:latest' }))
      let reads = 0
      let closed = false
      const _fs = {
        ...linuxFs(path),
        existsSync: path => path === '/proc/self/fd' || fs.existsSync(path),
        readlinkSync: () => { throw Object.assign(new Error('PRIVATE_ERROR_CONTENT'), { code }) },
        readSync(...args) { reads++; return fs.readSync(...args) },
        readFileSync(...args) { reads++; return fs.readFileSync(...args) },
        closeSync(fd) { closed = true; fs.closeSync(fd) },
      }
      assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs, _platform: 'linux' }), {})
      assert.deepEqual(warnings, [`devcontainer.json ${path} could not confirm location (ignored)`])
      assert.equal(reads, 0)
      assert.equal(closed, true)
    })
  }

  it('ignores the Linux config when proc is unavailable and always attempts readlink', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, JSON.stringify({ image: 'node:22' }))
    let linkCalls = 0
    let reads = 0
    const closed = []
    const _fs = {
      ...linuxFs(path),
      existsSync: path => path !== '/proc/self/fd' && fs.existsSync(path),
      readlinkSync() { linkCalls++; throw new Error('proc unavailable') },
      readSync(...args) { reads++; return fs.readSync(...args) },
      closeSync(fd) { closed.push(fd); fs.closeSync(fd) },
    }
    const options = { logger: captureLogger, _fs, _platform: 'linux' }
    for (let i = 0; i < 2; i++) assert.deepEqual(parseDevContainer(tmpDir, options), {})
    assert.equal(linkCalls, 2)
    assert.equal(reads, 0)
    assert.equal(closed.length, 2)
    assert.deepEqual(warnings, Array(2).fill(`devcontainer.json ${path} could not confirm location (ignored)`))
  })

  for (const explicitPathFlag of [false, true]) {
    it(`uses a checked Linux O_PATH descriptor before opening for reading (${explicitPathFlag ? 'constant' : 'numeric fallback'})`, () => {
      const path = join(tmpDir, '.devcontainer.json')
      writeFileSync(path, JSON.stringify({ image: 'node:22' }))
      const seam = linuxFs(path)
      const events = []
      const opened = []
      const closed = []
      const pathFlag = 0o10000000
      const _fs = {
        ...seam,
        constants: { ...seam.constants, O_PATH: explicitPathFlag ? pathFlag : undefined },
        openSync(path, flags) {
          const fd = seam.openSync(path, flags)
          events.push(['open', path, flags])
          opened.push(fd)
          return fd
        },
        fstatSync(fd) { events.push(['stat', fd]); return fs.fstatSync(fd) },
        readlinkSync(path) { events.push(['link', path]); return seam.readlinkSync(path) },
        readSync(...args) { events.push(['read', args[0]]); return fs.readSync(...args) },
        closeSync(fd) { closed.push(fd); fs.closeSync(fd) },
      }
      assert.equal(parseDevContainer(tmpDir, { logger: captureLogger, _fs, _platform: 'linux' }).image, 'node:22')
      assert.deepEqual(events, [
        ['open', realpathSync(path), pathFlag | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK],
        ['stat', opened[0]],
        ['link', '/proc/self/fd/' + opened[0]],
        ['open', '/proc/self/fd/' + opened[0], fs.constants.O_RDONLY | fs.constants.O_NONBLOCK],
        ['stat', opened[1]],
        ['read', opened[1]],
      ])
      assert.equal(opened.length, 2)
      assert.deepEqual(closed, [...opened].reverse())
      assert.deepEqual(warnings, [])
    })
  }

  for (const field of ['dev', 'ino']) {
    it(`ignores a Linux read descriptor with a different ${field} and closes both descriptors`, () => {
      const path = join(tmpDir, '.devcontainer.json')
      writeFileSync(path, JSON.stringify({ image: 'unused:latest' }))
      const seam = linuxFs(path)
      const opened = []
      const closed = []
      let reads = 0
      const _fs = {
        ...seam,
        openSync(...args) { const fd = seam.openSync(...args); opened.push(fd); return fd },
        fstatSync(fd) {
          const stat = fs.fstatSync(fd)
          if (fd === opened[1]) stat[field] = stat[field] === 1 ? 2 : 1
          return stat
        },
        readSync(...args) { reads++; return fs.readSync(...args) },
        closeSync(fd) { closed.push(fd); fs.closeSync(fd) },
      }
      assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs, _platform: 'linux' }), {})
      assert.equal(opened.length, 2)
      assert.equal(reads, 0)
      assert.deepEqual(closed, [...opened].reverse())
      assert.deepEqual(warnings, [`devcontainer.json ${path} could not confirm location (ignored)`])
    })
  }

  it('never opens a FIFO reached on the Linux descriptor path for reading', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, '{}')
    const seam = linuxFs(path)
    const opens = []
    const closed = []
    const _fs = {
      ...seam,
      openSync(path, flags) { opens.push([path, flags]); return seam.openSync(path, flags) },
      fstatSync: () => ({ isFile: () => false, isFIFO: () => true }),
      closeSync(fd) { closed.push(fd); fs.closeSync(fd) },
      readSync() { assert.fail('FIFO must not be read') },
    }
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs, _platform: 'linux' }), {})
    assert.deepEqual(opens, [[realpathSync(path), 0o10000000 | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK]])
    assert.equal(closed.length, 1)
    assert.deepEqual(warnings, [`devcontainer.json ${path} is not a regular file (ignored)`])
  })

  for (const platform of ['darwin', 'win32']) {
    it(`keeps existing containment checks without consulting proc on ${platform}`, () => {
      const path = join(tmpDir, '.devcontainer.json')
      writeFileSync(path, JSON.stringify({ image: 'node:22' }))
      let procLookups = 0
      let linkCalls = 0
      const _fs = {
        ...fs,
        existsSync(path) { if (path.startsWith('/proc/')) procLookups++; return fs.existsSync(path) },
        readlinkSync() { linkCalls++; throw new Error('unexpected readlink') },
      }
      const options = { logger: captureLogger, _fs, _platform: platform }
      assert.equal(parseDevContainer(tmpDir, options).image, 'node:22')
      const changed = { ..._fs, fstatSync(fd) { const stat = fs.fstatSync(fd); stat.ino = stat.ino === 1 ? 2 : 1; return stat } }
      assert.deepEqual(parseDevContainer(tmpDir, { ...options, _fs: changed }), {})
      assert.deepEqual(warnings, [`devcontainer.json ${path} could not confirm location (ignored)`])
      assert.equal(procLookups, 0)
      assert.equal(linkCalls, 0)
    })
  }

  it('rejects a FIFO before opening it', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, '{}')
    const fifoStat = { ...fs.statSync(path), isFile: () => false, isFIFO: () => true }
    let opens = 0
    const _fs = {
      ...fs,
      statSync: () => fifoStat,
      fstatSync: () => fifoStat,
      openSync(...args) { opens++; return fs.openSync(...args) },
    }
    assert.equal(_fs.statSync(path).isFIFO(), true)
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
    assert.deepEqual(warnings, [`devcontainer.json ${path} is not a regular file (ignored)`])
    assert.equal(opens, 0)
  })

  it('ignores an oversized descriptor without reading it and closes it', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, JSON.stringify({ image: 'unused:latest' }).padEnd(1024 * 1024 + 1))
    let reads = 0
    let closed = false
    const _fs = {
      ...fs,
      readSync(...args) { reads++; return fs.readSync(...args) },
      readFileSync(...args) { reads++; return fs.readFileSync(...args) },
      closeSync(fd) { closed = true; fs.closeSync(fd) },
    }
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
    assert.deepEqual(warnings, [`devcontainer.json ${path} exceeds the 1048576 byte limit (ignored)`])
    assert.equal(reads, 0)
    assert.equal(closed, true)
  })

  it('loads a config exactly at the byte limit using bounded partial descriptor reads', () => {
    const path = join(tmpDir, '.devcontainer.json')
    const limit = 1024 * 1024
    writeFileSync(path, JSON.stringify({ image: 'node:22' }).padEnd(limit))
    let bytes = 0
    let reads = 0
    const _fs = {
      ...fs,
      readFileSync() { assert.fail('config read must be bounded') },
      readSync(fd, buffer, offset, length, position) {
        assert.equal(typeof fd, 'number')
        assert.ok(bytes + length <= limit)
        const count = fs.readSync(fd, buffer, offset, Math.min(length, 65536), position)
        bytes += count
        reads++
        return count
      },
    }
    assert.equal(parseDevContainer(tmpDir, { logger: captureLogger, _fs }).image, 'node:22')
    assert.equal(bytes, limit)
    assert.equal(reads, 16)
    assert.deepEqual(warnings, [])
  })

  it('stops reading at the captured descriptor size if the file grows', () => {
    const path = join(tmpDir, '.devcontainer.json')
    const content = JSON.stringify({ image: 'node:22' })
    writeFileSync(path, content)
    let bytes = 0
    const _fs = {
      ...fs,
      fstatSync(fd) {
        const stat = fs.fstatSync(fd)
        fs.appendFileSync(path, ' '.repeat(1024 * 1024))
        return stat
      },
      readFileSync() { assert.fail('config read must be bounded') },
      readSync(fd, buffer, offset, length, position) {
        assert.ok(bytes + length <= Buffer.byteLength(content))
        const count = fs.readSync(fd, buffer, offset, length, position)
        bytes += count
        return count
      },
    }
    assert.equal(parseDevContainer(tmpDir, { logger: captureLogger, _fs }).image, 'node:22')
    assert.equal(bytes, Buffer.byteLength(content))
  })

  it('logs descriptor I/O errors as read failures without error content and closes it', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, '{}')
    let closed = false
    const failRead = () => { throw new Error('PRIVATE_ERROR_CONTENT') }
    const _fs = {
      ...fs,
      readSync: failRead,
      readFileSync: failRead,
      closeSync(fd) { closed = true; fs.closeSync(fd) },
    }
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
    assert.deepEqual(warnings, [`Failed to read ${path}`])
    assert.equal(closed, true)
  })

  for (const field of ['dev', 'ino']) {
    it(`ignores a config whose opened descriptor has a different ${field}`, () => {
      const path = join(tmpDir, '.devcontainer.json')
      writeFileSync(path, JSON.stringify({ image: 'descriptor-content:latest' }))
      const reads = []
      const closed = []
      const _fs = {
        ...fs,
        fstatSync(fd) {
          const stat = fs.fstatSync(fd)
          stat[field] = stat[field] === 1 ? 2 : 1
          return stat
        },
        readFileSync(...args) { reads.push(args[0]); return fs.readFileSync(...args) },
        readSync(...args) { reads.push(args[0]); return fs.readSync(...args) },
        closeSync(fd) { closed.push(fd); fs.closeSync(fd) },
      }
      assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
      assert.deepEqual(warnings, [`devcontainer.json ${path} could not confirm location (ignored)`])
      assert.deepEqual(reads, [])
      assert.equal(closed.length, 1)
    })
  }

  it('reads the checked descriptor once and closes it after a successful parse', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, JSON.stringify({ image: 'node:22' }))
    const opened = []
    const reads = []
    const closed = []
    const _fs = {
      ...fs,
      openSync(path, flags) {
        assert.equal(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR), fs.constants.O_RDONLY)
        const pathOnly = process.platform === 'linux' && opened.length === 0
        if (pathOnly) assert.ok(flags & 0o10000000, 'O_PATH required')
        const requiredFlags = pathOnly ? ['O_NOFOLLOW']
          : process.platform === 'linux' ? ['O_NONBLOCK'] : ['O_NOFOLLOW', 'O_NONBLOCK']
        for (const flag of requiredFlags) {
          if (fs.constants[flag]) assert.ok(flags & fs.constants[flag], `${flag} required`)
        }
        if (process.platform === 'linux' && !pathOnly) assert.equal(path, '/proc/self/fd/' + opened[0])
        const fd = fs.openSync(path, flags)
        opened.push(fd)
        return fd
      },
      readSync(...args) { reads.push(args[0]); return fs.readSync(...args) },
      readFileSync(...args) { reads.push(args[0]); return fs.readFileSync(...args) },
      closeSync(fd) { closed.push(fd); fs.closeSync(fd) },
    }
    assert.equal(parseDevContainer(tmpDir, { logger: captureLogger, _fs }).image, 'node:22')
    assert.equal(opened.length, process.platform === 'linux' ? 2 : 1)
    assert.deepEqual(reads, [opened.at(-1)])
    assert.deepEqual(closed, [...opened].reverse())
  })

  for (const field of ['dev', 'ino']) {
    it(`ignores a config whose canonical ${field} changes after opening`, () => {
      const path = join(tmpDir, '.devcontainer.json')
      writeFileSync(path, JSON.stringify({ image: 'unused:latest' }))
      let opened = false
      let closed = false
      const reads = []
      const _fs = {
        ...fs,
        openSync(...args) { opened = true; return fs.openSync(...args) },
        statSync(...args) {
          const stat = fs.statSync(...args)
          if (opened) stat[field] = stat[field] === 1 ? 2 : 1
          return stat
        },
        readFileSync(...args) { reads.push(args[0]); return fs.readFileSync(...args) },
        readSync(...args) { reads.push(args[0]); return fs.readSync(...args) },
        closeSync(fd) { closed = true; fs.closeSync(fd) },
      }
      assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
      assert.deepEqual(warnings, [`devcontainer.json ${path} could not confirm location (ignored)`])
      assert.deepEqual(reads, [])
      assert.equal(closed, true)
    })
  }

  it('ignores a config whose canonical path changes after opening', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, JSON.stringify({ image: 'unused:latest' }))
    let opened = false
    let closed = false
    const reads = []
    const _fs = {
      ...fs,
      openSync(...args) { opened = true; return fs.openSync(...args) },
      realpathSync(value) {
        return opened && value === path ? join(realpathSync(tmpDir), 'other.json') : realpathSync(value)
      },
      readFileSync(...args) { reads.push(args[0]); return fs.readFileSync(...args) },
      readSync(...args) { reads.push(args[0]); return fs.readSync(...args) },
      closeSync(fd) { closed = true; fs.closeSync(fd) },
    }
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
    assert.deepEqual(warnings, [`devcontainer.json ${path} could not confirm location (ignored)`])
    assert.deepEqual(reads, [])
    assert.equal(closed, true)
  })

  it('rejects a non-regular descriptor without reading it', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, JSON.stringify({ image: 'unused:latest' }))
    let closed = false
    const _fs = {
      ...fs,
      fstatSync: () => ({ isFile: () => false }),
      readFileSync: () => { assert.fail('non-regular config must not be read') },
      readSync: () => { assert.fail('non-regular config must not be read') },
      closeSync(fd) { closed = true; fs.closeSync(fd) },
    }
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
    assert.deepEqual(warnings, [`devcontainer.json ${path} is not a regular file (ignored)`])
    assert.equal(closed, true)
  })

  it('rejects a directory named devcontainer.json', () => {
    const path = join(tmpDir, '.devcontainer', 'devcontainer.json')
    mkdirSync(path, { recursive: true })
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger }), {})
    assert.deepEqual(warnings, [`devcontainer.json ${path} is not a regular file (ignored)`])
  })

  it('closes the config descriptor when parsing fails', () => {
    const path = join(tmpDir, '.devcontainer.json')
    writeFileSync(path, 'malformed JSON')
    const closed = []
    const _fs = { ...fs, closeSync(fd) { closed.push(fd); fs.closeSync(fd) } }
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger, _fs }), {})
    assert.equal(closed.length, process.platform === 'linux' ? 2 : 1)
    assert.deepEqual(warnings, [`Failed to parse ${realpathSync(path)}`])
  })

  it('logs the config path without including malformed JSON content', () => {
    const path = join(tmpDir, '.devcontainer.json')
    const content = 'CONFIG_CONTENT_6253 is not JSON'
    writeFileSync(path, content)
    assert.deepEqual(parseDevContainer(tmpDir, { logger: captureLogger }), {})
    assert.deepEqual(warnings, [`Failed to parse ${realpathSync(path)}`])
    assert.equal(warnings.some(m => m.includes('CONFIG_CONTENT_6253')), false)
  })

  it('keeps only supported fields and warns on unsupported ones', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      image: 'node:20',
      remoteUser: 'dev',
      postCreateCommand: 'npm install',
      forwardPorts: [3000, '8080:80'],
      mounts: ['source=/proj,target=/workspace,type=bind'],
      containerEnv: { LANG: 'en_US.UTF-8' },
      runArgs: ['--rm'],
      features: { 'ghcr.io/devcontainers/features/python': {} },
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.image, 'node:20')
    assert.equal(config.remoteUser, 'dev')
    assert.equal(config.postCreateCommand, 'npm install')
    assert.deepEqual(config.forwardPorts, [3000, '8080:80'])
    assert.deepEqual(config.mounts, ['source=/proj,target=/workspace,type=bind'])
    assert.deepEqual(config.containerEnv, { LANG: 'en_US.UTF-8' })
    assert.equal(config.runArgs, undefined)
    assert.equal(config.features, undefined)
    assert.equal(warnings.filter(m => m.includes('unsupported field')).length, 2)
  })

  it('drops empty-string fields and non-array mounts/forwardPorts', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      image: '   ',
      remoteUser: '',
      forwardPorts: 'not-an-array',
      mounts: 42,
      containerEnv: ['not', 'an', 'object'],
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.image, undefined)
    assert.equal(config.remoteUser, undefined)
    assert.equal(config.forwardPorts, undefined)
    assert.equal(config.mounts, undefined)
    assert.equal(config.containerEnv, undefined)
  })

  it('accepts a no-op logger when omitted (no throw)', () => {
    const config = parseDevContainer(tmpDir)
    assert.deepEqual(config, {})
  })

  // #5078 — build / dockerFile / dockerComposeFile
  it('does not warn on build / dockerFile / dockerComposeFile / service', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      build: { dockerfile: 'Dockerfile' },
      dockerComposeFile: 'docker-compose.yml',
      service: 'app',
    }))
    parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(warnings.filter(m => m.includes('unsupported field')).length, 0)
  })

  it('surfaces the devcontainer.json directory as config.dir', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({ image: 'node:22' }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.dir, join(tmpDir, '.devcontainer'))
  })

  it('parses build object with dockerfile / context / target / args', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      build: { dockerfile: 'Dockerfile.dev', context: '..', target: 'builder', args: { NODE_VERSION: '22', FLAG: true } },
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.deepEqual(config.build, {
      dockerfile: 'Dockerfile.dev',
      context: '..',
      target: 'builder',
      args: { NODE_VERSION: '22', FLAG: 'true' },
    })
  })

  it('parses legacy dockerFile string as build.dockerfile', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      dockerFile: 'Dockerfile',
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.deepEqual(config.build, { dockerfile: 'Dockerfile' })
  })

  it('explicit build object wins over legacy dockerFile', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      dockerFile: 'Legacy.Dockerfile',
      build: { dockerfile: 'New.Dockerfile' },
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.build.dockerfile, 'New.Dockerfile')
  })

  it('build object without a dockerfile defaults to "Dockerfile"', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      build: { context: '..' },
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.build.dockerfile, 'Dockerfile')
    assert.equal(config.build.context, '..')
  })

  it('drops non-scalar / invalid-key build.args with a warning', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      build: { dockerfile: 'Dockerfile', args: { GOOD: 'x', NESTED: { a: 1 }, 'BAD;KEY': 'y' } },
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.deepEqual(config.build.args, { GOOD: 'x' })
    assert.ok(warnings.some(m => m.includes('build.args')))
  })

  it('normalises dockerComposeFile string to a one-element array', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      dockerComposeFile: 'docker-compose.yml',
      service: 'web',
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.deepEqual(config.dockerComposeFile, ['docker-compose.yml'])
    assert.equal(config.service, 'web')
  })

  it('keeps dockerComposeFile array order and drops non-strings', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      dockerComposeFile: ['base.yml', '', 'override.yml', 42],
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.deepEqual(config.dockerComposeFile, ['base.yml', 'override.yml'])
  })

  it('drops dockerComposeFile when no usable string paths remain', () => {
    mkdirSync(join(tmpDir, '.devcontainer'), { recursive: true })
    writeFileSync(join(tmpDir, '.devcontainer', 'devcontainer.json'), JSON.stringify({
      dockerComposeFile: ['', '   '],
    }))
    const config = parseDevContainer(tmpDir, { logger: captureLogger })
    assert.equal(config.dockerComposeFile, undefined)
  })
})

describe('validateMounts()', () => {
  it('returns undefined for null/empty input', () => {
    assert.equal(validateMounts(undefined, '/proj'), undefined)
    assert.equal(validateMounts([], '/proj'), undefined)
  })

  for (const boolean of ['readonly', 'ro']) {
    it(`keeps long-form mounts starting with bare ${boolean}`, () => {
      const mount = `${boolean},type=bind,source=${tmpDir},target=/data`
      const expected = `type=bind,source=${realpathSync(tmpDir)},target=/data,readonly=true`
      assert.deepEqual(validateMounts([mount], tmpDir), [expected])
      assert.deepEqual(validateMounts([mount], tmpDir, { longForm: true, rootOnly: true }), [expected])
      assert.equal(extractMountSource(mount), tmpDir)
    })
  }

  it('limits root-only mounts to the canonical project root', () => {
    mkdirSync(join(tmpDir, 'data'))
    writeFileSync(join(tmpDir, 'file.txt'), 'data')
    symlinkSync(join(tmpDir, 'data'), join(tmpDir, 'data-link'), 'dir')
    const mounts = [
      `type=bind,source=${tmpDir}/data,target=/data`,
      `${tmpDir}/file.txt:/file:ro`,
      `type=bind,source=${tmpDir}/data-link,target=/link`,
    ]
    assert.equal(validateMounts(mounts, tmpDir, { rootOnly: true, logger: captureLogger }), undefined)
    assert.equal(warnings.length, mounts.length)
    assert.ok(warnings.every(message => message.includes('source must be the project root')))
  })

  it('keeps canonical root aliases and options for root-only mounts', () => {
    symlinkSync(tmpDir, join(tmpDir, 'root-link'), 'dir')
    const project = realpathSync(tmpDir)
    assert.deepEqual(validateMounts([
      `src=${tmpDir}/root-link,dst=/data,type=bind,ro,consistency=cached,bind-propagation=rprivate`,
      `${tmpDir}/.:/other:rw,delegated,rslave`,
    ], tmpDir, { rootOnly: true, longForm: true }), [
      `type=bind,source=${project},target=/data,readonly=true,consistency=cached,bind-propagation=rprivate`,
      `type=bind,source=${project},target=/other,readonly=false,consistency=delegated,bind-propagation=rslave`,
    ])
  })

  it('keeps mounts whose source is inside cwd', () => {
    mkdirSync(join(tmpDir, 'sub'))
    const result = validateMounts([
      `source=${tmpDir}/sub,target=/workspace/sub,type=bind`,
    ], tmpDir, { logger: captureLogger })
    assert.equal(result.length, 1)
  })

  it('rejects mounts whose source escapes cwd', () => {
    const result = validateMounts([
      'source=/etc/shadow,target=/workspace/shadow,type=bind',
      `source=${tmpDir}/../sibling,target=/workspace/sibling,type=bind`,
    ], tmpDir, { logger: captureLogger })
    assert.equal(result, undefined)
    assert.equal(warnings.length, 2)
    assert.ok(warnings.every(m => m.includes('outside project dir')))
  })

  it('handles short-form `source:target` syntax', () => {
    mkdirSync(join(tmpDir, 'local'))
    const result = validateMounts([
      `${tmpDir}/local:/workspace/local`,
    ], tmpDir, { logger: captureLogger })
    assert.equal(result.length, 1)
  })

  it('logs and skips unparseable mount strings', () => {
    const result = validateMounts(['not-a-mount-string'], tmpDir, { logger: captureLogger })
    assert.equal(result, undefined)
    assert.ok(warnings.some(m => m.includes('unparseable')))
  })

  it('normalises a relative cwd before containment check — fix from PR #5070 review', () => {
    mkdirSync(join(tmpDir, 'sub'))
    // Pass a cwd that's already absolute but with a trailing `.` —
    // pre-fix, the raw string comparison `cwd + '/'` would mismatch
    // because resolve() of the source strips the `.`. Now both sides
    // run through resolve() so the comparison stays consistent.
    const result = validateMounts(
      [`source=${tmpDir}/sub,target=/workspace/sub,type=bind`],
      `${tmpDir}/.`,
      { logger: captureLogger },
    )
    assert.equal(result?.length, 1, `expected the mount to be accepted, warnings: ${warnings.join('; ')}`)
  })

  for (const [rule, fields] of [
    ['source aliases', 'source={cwd},src={outside},target=/w,type=bind'],
    ['duplicate source', 'source={cwd},source={cwd},target=/w,type=bind'],
    ['target aliases', 'source={cwd},target=/w,dst=/other,type=bind'],
    ['destination aliases', 'source={cwd},dst=/w,destination=/other,type=bind'],
    ['readonly aliases', 'source={cwd},target=/w,type=bind,readonly,ro'],
    ['duplicate type', 'source={cwd},target=/w,type=bind,type=bind'],
    ['volume options', 'source={cwd},target=/w,type=volume,volume-opt=device={outside}'],
    ['volume type', 'source={cwd},target=/w,type=volume'],
    ['tmpfs type', 'source={cwd},target=/w,type=tmpfs'],
    ['missing type', 'source={cwd},target=/w'],
    ['unknown option', 'source={cwd},target=/w,type=bind,unknown=value'],
    ['key case', 'source={cwd},target=/w,type=bind,Source={outside}'],
    ['relative target', 'source={cwd},target=workspace,type=bind'],
    ['empty target', 'source={cwd},target=,type=bind'],
    ['invalid readonly', 'source={cwd},target=/w,type=bind,readonly=maybe'],
    ['invalid consistency', 'source={cwd},target=/w,type=bind,consistency=other'],
    ['invalid propagation', 'source={cwd},target=/w,type=bind,bind-propagation=other'],
    ['bare quote', 'source="{cwd}",target=/w,type=bind'],
    ['unclosed quote', '"source={cwd},target=/w,type=bind'],
    ['empty field', 'source={cwd},target=/w,type=bind,'],
    ['multiple records', 'source={cwd},target=/w,type=bind\nsource={cwd}'],
  ]) {
    it(`rejects mounts with ${rule} and reports the mount`, () => {
      const mount = fields.replaceAll('{cwd}', tmpDir).replaceAll('{outside}', tmpdir())
      assert.equal(validateMounts([mount], tmpDir, { logger: captureLogger }), undefined)
      assert.equal(warnings.length, 1)
      assert.ok(warnings[0].includes(mount))
      assert.ok(/mount rejected \([^)]+\)/.test(warnings[0]))
    })
  }

  it('rejects a source symlink resolving outside the project', () => {
    const project = join(tmpDir, 'project')
    const outside = join(tmpDir, 'outside')
    mkdirSync(project)
    mkdirSync(outside)
    symlinkSync(outside, join(project, 'link'), 'dir')
    assert.equal(validateMounts([
      `type=bind,source=${project}/link,target=/w`,
    ], project, { logger: captureLogger }), undefined)
    assert.ok(warnings[0].includes('outside project dir'))
  })

  it('rebuilds a source symlink inside the project with its canonical path', () => {
    mkdirSync(join(tmpDir, 'data'))
    symlinkSync(join(tmpDir, 'data'), join(tmpDir, 'link'), 'dir')
    assert.deepEqual(validateMounts([
      `dst=/w,src=${tmpDir}/link,type=bind,ro,consistency=cached,bind-propagation=rprivate`,
    ], tmpDir), [
      `type=bind,source=${realpathSync(join(tmpDir, 'data'))},target=/w,readonly=true,consistency=cached,bind-propagation=rprivate`,
    ])
  })

  it('canonicalises the project directory as well as the source', () => {
    mkdirSync(join(tmpDir, 'project'))
    symlinkSync(join(tmpDir, 'project'), join(tmpDir, 'alias'), 'dir')
    assert.deepEqual(validateMounts([
      `type=bind,source=${tmpDir}/project,target=/w`,
    ], join(tmpDir, 'alias')), [
      `type=bind,source=${realpathSync(join(tmpDir, 'project'))},target=/w`,
    ])
  })

  it('requires an existing bind source', () => {
    const mount = `type=bind,source=${tmpDir}/missing,target=/w`
    assert.equal(validateMounts([mount], tmpDir, { logger: captureLogger }), undefined)
    assert.ok(warnings[0].includes('source must exist'))
  })

  it('rebuilds a plain bind in a fixed field order', () => {
    assert.deepEqual(validateMounts([
      `target=/w,source=${tmpDir}/.,type=bind,readonly=false`,
    ], tmpDir), [`type=bind,source=${realpathSync(tmpDir)},target=/w,readonly=false`])
  })

  it('accepts Docker CSV quoted fields and quotes rebuilt comma and quote values', () => {
    // Windows file names cannot hold a double quote.
    const source = join(tmpDir, process.platform === 'win32' ? 'data,set' : 'data,"set')
    mkdirSync(source)
    const field = `source=${source}`.replaceAll('"', '""')
    assert.deepEqual(validateMounts([
      `type=bind,"${field}","target=/w,data"`,
    ], tmpDir), [`type=bind,"source=${realpathSync(source).replaceAll('"', '""')}","target=/w,data"`])
  })

  it('normalises short-form options and canonicalises the source', () => {
    symlinkSync(tmpDir, join(tmpDir, 'link'), 'dir')
    assert.deepEqual(validateMounts([
      `${tmpDir}/link:/w:ro,cached,rprivate`,
    ], tmpDir, { longForm: true }), [
      `type=bind,source=${realpathSync(tmpDir)},target=/w,readonly=true,consistency=cached,bind-propagation=rprivate`,
    ])
  })

  for (const options of ['ro,rw', 'ro,ro', 'cached,delegated', 'shared,rprivate', 'unknown', 'ro:extra']) {
    it(`rejects short-form options ${options}`, () => {
      assert.equal(validateMounts([`${tmpDir}:/w:${options}`], tmpDir), undefined)
    })
  }
})

describe('extractMountSource()', () => {
  it('parses long-form source=...,target=...,type=bind', () => {
    assert.equal(
      extractMountSource('source=/proj/sub,target=/workspace/sub,type=bind'),
      '/proj/sub',
    )
  })

  it('parses short-form source:target', () => {
    assert.equal(extractMountSource('/proj/sub:/workspace/sub'), '/proj/sub')
  })

  it('parses short-form with mount options', () => {
    assert.equal(extractMountSource('/proj/sub:/workspace/sub:ro'), '/proj/sub')
  })

  it('returns null for invalid input', () => {
    assert.equal(extractMountSource('just-a-string'), null)
  })

  it('parses Windows drive-letter paths (forward slash) — fix from PR #5070 review', () => {
    // Without the drive-letter handling, the plain split-on-`:` would
    // return `C` as the source and tank validation.
    assert.equal(extractMountSource('C:/proj/sub:/workspace/sub'), 'C:/proj/sub')
  })

  it('parses Windows drive-letter paths (back slash) — fix from PR #5070 review', () => {
    assert.equal(extractMountSource('C:\\proj\\sub:/workspace/sub'), 'C:\\proj\\sub')
  })

  it('parses Windows drive-letter paths with mount options', () => {
    assert.equal(extractMountSource('D:/data:/workspace/data:ro'), 'D:/data')
  })

  it('returns null for a Windows path that has no target separator', () => {
    // `C:\proj` alone has the drive-letter colon but no source/target
    // boundary — there's nothing to extract.
    assert.equal(extractMountSource('C:\\proj'), null)
  })
})

describe('sanitizeContainerEnv()', () => {
  it('returns undefined for null/empty input', () => {
    assert.equal(sanitizeContainerEnv(undefined), undefined)
    assert.equal(sanitizeContainerEnv(null), undefined)
    assert.equal(sanitizeContainerEnv({}), undefined)
  })

  it('keeps POSIX-valid env keys', () => {
    const result = sanitizeContainerEnv({
      LANG: 'C',
      NODE_OPTIONS: '--max-old-space-size=2048',
      _PRIVATE: '1',
    })
    assert.deepEqual({ ...result }, {
      LANG: 'C',
      NODE_OPTIONS: '--max-old-space-size=2048',
      _PRIVATE: '1',
    })
  })

  it('drops keys with shell-dangerous characters', () => {
    const result = sanitizeContainerEnv({
      'BAD;KEY': 'evil',
      'BAD KEY': 'evil',
      'BAD$KEY': 'evil',
      'GOOD_KEY': 'fine',
    }, { logger: captureLogger })
    assert.deepEqual({ ...result }, { GOOD_KEY: 'fine' })
    assert.equal(warnings.length, 3)
  })

  it('drops keys starting with a digit', () => {
    const result = sanitizeContainerEnv({ '1KEY': 'no', VALID_KEY: 'yes' }, { logger: captureLogger })
    assert.deepEqual({ ...result }, { VALID_KEY: 'yes' })
  })
})
