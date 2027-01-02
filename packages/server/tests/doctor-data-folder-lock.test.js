import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { checkDataFolderLock, runDoctorChecks } from '../src/doctor.js'
import { classifyFolder } from '../src/state-folder-support.js'

function setContainer(t, value) {
  const previous = process.env.CHROXY_IN_CONTAINER
  process.env.CHROXY_IN_CONTAINER = value
  t.after(() => {
    if (previous === undefined) delete process.env.CHROXY_IN_CONTAINER
    else process.env.CHROXY_IN_CONTAINER = previous
  })
}

for (const supported of [true, false, 'unverified']) test(`doctor data folder lock reports ${supported}`, async t => {
  setContainer(t, '')
  const result = await checkDataFolderLock({ dir: '/state', classify: async (dir, opts) => {
    assert.equal(dir, '/state')
    assert.equal(opts.timeoutMs, 2000)
    return { supported, reason: 'recorded reason' }
  } })
  assert.deepEqual(result, { name: 'Data folder lock support', status: supported === true ? 'pass' : 'warn', message: 'recorded reason' })
})

test('doctor classifies a missing folder through its existing parent, creating nothing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-folder-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const missing = join(dir, 'not-created', 'state')
  const result = await checkDataFolderLock({ dir: missing })
  assert.equal(result.name, 'Data folder lock support')
  assert.equal(result.status, (await checkDataFolderLock({ dir })).status)
  assert.deepEqual(readdirSync(dir), [])
})

for (const platform of ['darwin', 'linux']) test(`missing ${platform} folder uses the nearest existing parent`, async t => {
  const dir = platform === 'darwin' ? '/doctor-parent' : mkdtempSync(join(tmpdir(), 'doctor-parent-'))
  if (platform !== 'darwin') t.after(() => rmSync(dir, { recursive: true, force: true }))
  const existing = platform === 'darwin' ? '/doctor-parent/parent' : join(dir, 'parent')
  if (platform !== 'darwin') mkdirSync(existing)
  const missing = platform === 'darwin' ? '/doctor-parent/parent/one/two' : join(existing, 'one', 'two')
  const calls = []
  const probe = async target => {
    calls.push(target)
    if (target !== existing) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return platform === 'darwin' ? existing : { type: 0xef53 }
  }
  const result = await classifyFolder(missing, { platform, realpath: probe, statfs: probe,
    mount: async () => `/dev/disk1 on ${existing} (apfs, local)` })
  assert.equal(result.supported, true)
  assert.deepEqual(calls, [missing, dirname(missing), existing])
  if (platform !== 'darwin') assert.deepEqual(readdirSync(existing), [])
})

test('missing-parent lookup shares the classification deadline', { timeout: 1500 }, async () => {
  const result = await classifyFolder('/missing/state', { platform: 'linux', timeoutMs: 20,
    statfs: async dir => {
      if (dir === '/missing/state') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return new Promise(() => {})
    } })
  assert.equal(result.supported, 'unverified')
  assert.ok(result.reason.includes('timed out'))
})

test('doctor includes exactly one data folder lock check with its reason', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-folder-row-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  setContainer(t, '')
  let calls = 0
  const result = await runDoctorChecks({
    includeDataFolderLock: true,
    configFilePath: join(dir, 'missing.json'), providers: ['unknown-test-provider'],
    runtimeDeps: { probe: () => ({ ok: true }) },
    detectStranded: () => ({ source: dir, target: dir, relocated: false, stranded: [], highConsequence: [], unreadable: null }),
    folderDeps: { dir, classify: async () => { calls++; return { supported: false, reason: 'Network filesystem (nfs)' } } },
  })
  assert.equal(calls, 1)
  assert.deepEqual(result.checks.filter(c => c.name === 'Data folder lock support'), [
    { name: 'Data folder lock support', status: 'warn', message: 'Network filesystem (nfs)' },
  ])
})

test('folder classification arms a deadline of at most two seconds', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'doctor-folder-deadline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let expire, limit
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { expire = fn; limit = ms; return 1 })
  t.mock.method(globalThis, 'clearTimeout', () => {})
  const pending = classifyFolder(dir, { platform: 'linux', statfs: () => new Promise(() => {}) })
  assert.equal(limit, 2000)
  expire()
  assert.equal((await pending).supported, 'unverified')
})

for (const marker of ['1', 'true']) test(`doctor warns about local folder lock support inside container ${marker}`, async t => {
  setContainer(t, marker)
  const row = await checkDataFolderLock({ dir: '/state', classify: async () => ({ supported: true, reason: 'Local filesystem (apfs)' }) })
  assert.deepEqual(row, { name: 'Data folder lock support', status: 'warn', message: "Local filesystem (apfs). Chroxy is running in a container, so it can't tell whether locking works on the host's disk." })
})
