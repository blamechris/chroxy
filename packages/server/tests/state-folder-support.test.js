import assert from 'node:assert/strict'
import { test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyFolder } from '../src/state-folder-support.js'

const identityPath = async dir => dir

const mount = async () => `/dev/disk1 on / (apfs, local, read-only)
server:/vol on /Volumes/share (nfs, nosuid)
/dev/disk2 on /Volumes/share/local disk (hfs, local)
server:/other on /Volumes/space\\040disk (smbfs, nodev)
/dev/disk3 on /Volumes/nonlocal (apfs, nosuid)
server:/web on /Volumes/web (webdav, nosuid)
server:/afp on /Volumes/afp (afpfs, nosuid)`

for (const [dir, supported] of [
  ['/', true], ['/Users/test/state', true], ['/Volumes/share/file', false],
  ['/Volumes/share/local disk/state', true], ['/Volumes/share-other/file', true],
  ['/Volumes/space disk/state', false], ['/Volumes/nonlocal/file', 'unverified'],
  ['/Volumes/web/file', false], ['/Volumes/afp/file', false],
]) {
  test(`macOS recorded mount ${dir}`, async () => {
    assert.equal((await classifyFolder(dir, { platform: 'darwin', realpath: identityPath, mount })).supported, supported)
  })
}

test('macOS unknown filesystem and missing/malformed mount are unverified', async () => {
  for (const output of ['bad output', '/dev/x on /unrelated (apfs, local)', '/dev/x on / (fuse, local)']) {
    assert.equal((await classifyFolder('/state', { platform: 'darwin', realpath: identityPath, mount: async () => output })).supported, 'unverified')
  }
})

for (const [type, supported] of [
  [0xef53, true], [0x58465342, true], [0x9123683e, true], [0x2fc12fc1, true], [0xf2f52010, true], [0x01021994, true],
  [0x6969, false], [0xff534d42, false], [0xfe534d42, false],
  [0x794c7630, 'unverified'], [0x65735546, 'unverified'], [0x01021997, 'unverified'], [1234, 'unverified'],
]) {
  test(`Linux recorded statfs ${type.toString(16)}`, async () => {
    for (const value of [type, BigInt(type)]) {
      assert.equal((await classifyFolder('/state', { platform: 'linux', statfs: async dir => {
        assert.equal(dir, '/state')
        return { type: value }
      } })).supported, supported)
    }
  })
}

test('Windows UNC denied and local paths unverified', async () => {
  for (const dir of ['\\\\server\\share\\state', '//server/share/state']) assert.equal((await classifyFolder(dir, { platform: 'win32' })).supported, false)
  assert.equal((await classifyFolder('C:\\state', { platform: 'win32' })).supported, 'unverified')
})

test('unknown platform, failed probes and invalid probe answers are unverified', async () => {
  assert.equal((await classifyFolder('/state', { platform: 'unknown' })).supported, 'unverified')
  for (const platform of ['darwin', 'linux']) {
    for (const probe of [async () => { throw new Error('failed') }, async () => null]) {
      assert.equal((await classifyFolder('/state', { platform, realpath: identityPath, mount: probe, statfs: probe })).supported, 'unverified')
    }
  }
})

test('probe deadline includes command time and aborts command', { timeout: 1500 }, async () => {
  for (const platform of ['darwin', 'linux']) {
    let signal
    const probe = options => { signal = options.signal; return new Promise(() => {}) }
    const started = performance.now()
    const result = await classifyFolder('/state', { platform, timeoutMs: 20, realpath: identityPath, mount: probe, statfs: () => new Promise(() => {}) })
    assert.equal(result.supported, 'unverified')
    assert.ok(result.reason.includes('timed out'))
    assert.ok(performance.now() - started < 1000)
    if (platform === 'darwin') assert.equal(signal.aborted, true)
  }
})

test('real current folder completes within the production deadline', async () => {
  const start = performance.now()
  const result = await classifyFolder(process.cwd())
  assert.ok([true, false, 'unverified'].includes(result.supported))
  assert.equal(typeof result.reason, 'string')
  assert.ok(performance.now() - start < 2500)
  if (process.platform === 'darwin') assert.equal(result.supported, true)
})


test('caller cannot extend the two-second classification cap', { timeout: 3000 }, async () => {
  let commandLimit
  const start = performance.now()
  const result = await classifyFolder('/state', {
    platform: 'darwin', realpath: identityPath, timeoutMs: 60_000,
    mount: ({ timeoutMs }) => { commandLimit = timeoutMs; return new Promise(() => {}) },
  })
  assert.equal(commandLimit, 2000)
  assert.equal(result.supported, 'unverified')
  assert.ok(result.reason.includes('timed out'))
  assert.ok(performance.now() - start < 2500)
})


test('macOS symlink classifies the actual network target rather than its lexical mount', { skip: process.platform === 'win32' ? 'Recorded macOS mount paths require a POSIX host' : false }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'state-folder-symlink-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'network target')
  mkdirSync(target)
  const alias = join(dir, 'local alias')
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const recorded = `/dev/disk1 on / (apfs, local)\nserver:/state on ${realpathSync(target)} (nfs, nosuid)`
  return classifyFolder(alias, { platform: 'darwin', mount: async () => recorded }).then(result => {
    assert.equal(result.supported, false, 'network target must not inherit lexical root APFS support')
  })
})


test('macOS failed realpath is unverified even with a local recorded mount', async () => {
  const result = await classifyFolder('/state', {
    platform: 'darwin', mount,
    realpath: async () => { throw new Error('target unavailable') },
  })
  assert.equal(result.supported, 'unverified')
  assert.ok(result.reason.includes('failed'))
})

test('macOS realpath shares the classification deadline and aborts the mount command', { timeout: 1500 }, async () => {
  let signal
  const start = performance.now()
  const result = await classifyFolder('/state', {
    platform: 'darwin', timeoutMs: 20,
    realpath: () => new Promise(() => {}),
    mount: async options => { signal = options.signal; return '/dev/disk1 on / (apfs, local)' },
  })
  assert.equal(result.supported, 'unverified')
  assert.ok(result.reason.includes('timed out'))
  assert.equal(signal.aborted, true)
  assert.ok(performance.now() - start < 1000)
})
