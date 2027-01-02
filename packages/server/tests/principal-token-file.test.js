import { it, afterEach, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, chmodSync, statSync, readdirSync, existsSync, fsyncSync, renameSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { PrincipalStore, buildPrincipalEntry, hashPrincipalToken } from '../src/principal-store.js'
import { readPrincipalTokenFile, validatePrincipalFolders, inspectPrincipalTokenTarget, writePrincipalTokenFile, removePrincipalTokenFile } from '../src/principal-token-file.js'
describe('Watch POSIX files', { skip: process.platform === 'win32' }, () => {
const dirs = []
afterEach(() => { for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'chroxy-grant-files-'))
  dirs.push(root)
  const config = join(root, 'config')
  mkdirSync(config, { mode: 0o700 })
  const store = new PrincipalStore({ path: join(config, 'principals.json') })
  store.refresh()
  const token = 'chroxy_principal_' + randomBytes(32).toString('base64url')
  const entry = buildPrincipalEntry({ label: 'codex', scope: 'observe', constraints: { sessionIds: ['s'] } }, { tokenHash: hashPrincipalToken(token), principalId: 'p1', now: store.now() }).entry
  return { root, config, store, token, entry, path: join(config, 'agents', 'codex.token') }
}
it('publishes only an owner-only file in an owner-only folder and a hash-only store', () => {
  const f = fixture()
  const path = writePrincipalTokenFile(f.config, 'codex', f.token, f.store)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(join(f.config, 'agents')).mode & 0o777, 0o700)
  assert.equal(readPrincipalTokenFile(path).ok, true)
  assert.equal(f.store.validate(f.token), null, 'file publication alone is dead')
  assert.equal(f.store.grant(f.entry).ok, true)
  assert.equal(f.store.validate(f.token)?.label, 'codex')
  assert.equal(readFileSync(f.store.path, 'utf8').includes(f.token), false)
  assert.deepEqual(readdirSync(join(f.config, 'agents')), ['codex.token'])
})
it('a crash after file publication leaves a dead replaceable file', () => {
  const f = fixture()
  writePrincipalTokenFile(f.config, 'codex', f.token, f.store)
  const restarted = new PrincipalStore({ path: f.store.path })
  assert.equal(restarted.validate(f.token), null)
  const next = 'chroxy_principal_' + randomBytes(32).toString('base64url')
  writePrincipalTokenFile(f.config, 'codex', next, restarted)
  assert.equal(readPrincipalTokenFile(f.path).token === next, true)
})
it('a live token file, including disabled sign-ins, is never replaced', () => {
  const f = fixture()
  writePrincipalTokenFile(f.config, 'codex', f.token, f.store)
  assert.equal(f.store.grant(f.entry).ok, true)
  f.store.attachBrakes({ killSwitch: { isDisabled: () => true }, auditAvailable: () => true })
  assert.throws(() => inspectPrincipalTokenTarget(f.config, 'codex', f.store), { code: 'TOKEN_FILE_IN_USE' })
  assert.equal(readPrincipalTokenFile(f.path).token === f.token, true)
})
for (const kind of ['non-token', 'symlink', 'dangling', 'directory', 'wide-file', 'wide-dir', 'linked-dir', 'foreign-dir', 'foreign-config', 'shared-config']) {
  it(`refuses ${kind} without touching its target`, async (t) => {
    const f = fixture()
    const agents = join(f.config, 'agents')
    const outside = join(f.root, 'outside')
    writeFileSync(outside, 'unrelated-data', { mode: 0o600 })
    if (kind !== 'linked-dir') mkdirSync(agents, { mode: 0o700 })
    if (kind === 'non-token') writeFileSync(f.path, 'not-a-token', { mode: 0o600 })
    if (kind === 'symlink') symlinkSync(outside, f.path)
    if (kind === 'dangling') symlinkSync(join(f.root, 'missing'), f.path)
    if (kind === 'directory') mkdirSync(f.path)
    if (kind === 'wide-file') writeFileSync(f.path, f.token, { mode: 0o644 })
    if (kind === 'wide-dir') chmodSync(agents, 0o755)
    if (kind === 'shared-config') chmodSync(f.config, 0o770)
    if (kind === 'linked-dir') symlinkSync(f.root, agents)
    if (kind === 'foreign-dir' || kind === 'foreign-config') {
      // Owner mismatch through the filesystem seam: no chown privilege required.
      const fs = await import('node:fs')
      const { syncBuiltinESMExports } = await import('node:module')
      const original = fs.default.lstatSync
      const target = kind === 'foreign-dir' ? agents : f.config
      t.mock.method(fs.default, 'lstatSync', (path, ...args) => {
        const stat = original(path, ...args)
        return path === target ? new Proxy(stat, { get: (obj, key) => key === 'uid' ? process.getuid() + 1 : Reflect.get(obj, key) }) : stat
      })
      syncBuiltinESMExports()
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    }
    assert.throws(() => inspectPrincipalTokenTarget(f.config, 'codex', f.store))
    assert.equal(removePrincipalTokenFile(f.config, f.entry), false)
    assert.equal(readFileSync(outside, 'utf8'), 'unrelated-data')
    assert.equal(f.store.hasEntries(), false)
  })
}
for (const phase of ['file-sync', 'rename', 'dir-sync']) {
  it(`a ${phase} failure retains no token or temporary file`, () => {
    const f = fixture()
    let syncs = 0
    assert.throws(() => writePrincipalTokenFile(f.config, 'codex', f.token, f.store, {
      sync: fd => { syncs++; if ((phase === 'file-sync' && syncs === 1) || (phase === 'dir-sync' && syncs === 2)) throw new Error('simulated'); fsyncSync(fd) },
      rename: (...args) => { if (phase === 'rename') throw new Error('simulated'); renameSync(...args) },
    }), { code: 'TOKEN_FILE_WRITE_FAILED' })
    assert.equal(existsSync(f.path), false)
    assert.deepEqual(readdirSync(join(f.config, 'agents')), [])
    assert.equal(f.store.validate(f.token), null)
  })
}
it('revoke and final cleanup remove only the exact sign-in file; disable retains it', () => {
  const f = fixture()
  writePrincipalTokenFile(f.config, 'codex', f.token, f.store)
  f.store.grant(f.entry)
  assert.equal(removePrincipalTokenFile(f.config, { ...f.entry, tokenHash: '0'.repeat(64) }), false)
  assert.equal(existsSync(f.path), true)
  f.store.revoke({ principalId: f.entry.principalId })
  assert.equal(existsSync(f.path), false)
  const next = 'chroxy_principal_' + randomBytes(32).toString('base64url')
  writePrincipalTokenFile(f.config, 'codex', next, f.store)
  f.store.revoke({ principalId: f.entry.principalId })
  assert.equal(readPrincipalTokenFile(f.path).token === next, true, 'old revoke cannot remove a reused label')
  const old = { ...f.entry, principalId: 'expired', tokenHash: hashPrincipalToken(next), createdAt: f.store.now() - 8 * 86400000, expiresAt: f.store.now() - 2 * 86400000 }
  const doc = JSON.parse(readFileSync(f.store.path, 'utf8'))
  doc.principals.push(old)
  writeFileSync(f.store.path, JSON.stringify(doc), { mode: 0o600 })
  assert.equal(f.store.prune().removed, 1)
  assert.equal(existsSync(f.path), false)
})
it('canonical folder checks refuse symlink aliases and separator-aware config overlap', () => {
  const f = fixture()
  const project = join(f.root, 'project')
  mkdirSync(project)
  symlinkSync(project, join(f.root, 'alias'))
  const roots = validatePrincipalFolders([project, join(f.root, 'alias')], { configDir: f.config, homeDir: join(f.root, 'home') })
  assert.equal(roots.length, 1)
  assert.throws(() => validatePrincipalFolders([f.root], { configDir: f.config, homeDir: join(f.root, 'home') }), { code: 'FOLDER_TOO_BROAD' })
  assert.throws(() => validatePrincipalFolders([f.config], { configDir: f.config, homeDir: join(f.root, 'home') }), { code: 'FOLDER_CONFIG' })
  assert.deepEqual(validatePrincipalFolders([], { configDir: f.config }), [])
})

it('reading a link to a valid token is refused, and removal does not follow it', () => {
  const f = fixture()
  mkdirSync(join(f.config, 'agents'), { mode: 0o700 })
  const target = join(f.root, 'valid-token')
  writeFileSync(target, f.token, { mode: 0o600 })
  symlinkSync(target, f.path)
  assert.equal(readPrincipalTokenFile(f.path).ok, false)
  assert.equal(removePrincipalTokenFile(f.config, f.entry), false)
  assert.equal(readFileSync(target, 'utf8') === f.token, true)
})

it('exclusive temporary creation leaves a preexisting colliding file untouched', () => {
  const f = fixture()
  let collided
  assert.throws(() => writePrincipalTokenFile(f.config, 'codex', f.token, f.store, {
    open: (path, flags, mode) => {
      collided = path
      writeFileSync(path, 'preexisting', { mode: 0o644 })
      return openSync(path, flags, mode)
    },
  }), { code: 'TOKEN_FILE_WRITE_FAILED' })
  assert.equal(readFileSync(collided, 'utf8'), 'preexisting')
  assert.equal(existsSync(f.path), false)
})

})
