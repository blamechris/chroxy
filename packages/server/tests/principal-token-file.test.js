import { it, afterEach, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, chmodSync, statSync, realpathSync, renameSync, utimesSync, lutimesSync, lstatSync, readdirSync, existsSync, fsyncSync, linkSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { PrincipalStore, buildPrincipalEntry, hashPrincipalToken } from '../src/principal-store.js'
import { readPrincipalTokenFile, validatePrincipalFolders, inspectPrincipalTokenTarget, writePrincipalTokenFile, removePrincipalTokenFile, cleanupPrincipalTokenTemps } from '../src/principal-token-file.js'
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
      const target = realpathSync.native(kind === 'foreign-dir' ? agents : f.config)
      t.mock.method(fs.default, 'lstatSync', (path, ...args) => {
        const stat = original(path, ...args)
        return path === target ? new Proxy(stat, { get: (obj, key) => key === 'uid' ? process.getuid() + 1 : Reflect.get(obj, key) }) : stat
      })
      syncBuiltinESMExports()
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    }
    assert.throws(() => inspectPrincipalTokenTarget(f.config, 'codex', f.store))
    assert.equal(removePrincipalTokenFile(f.config, f.entry), 'failed')
    assert.equal(readFileSync(outside, 'utf8'), 'unrelated-data')
    assert.equal(f.store.hasEntries(), false)
  })
}
for (const phase of ['file-sync', 'link', 'dir-sync']) {
  it(`a ${phase} failure retains no token or temporary file`, () => {
    const f = fixture()
    let syncs = 0
    assert.throws(() => writePrincipalTokenFile(f.config, 'codex', f.token, f.store, {
      sync: fd => { syncs++; if ((phase === 'file-sync' && syncs === 1) || (phase === 'dir-sync' && syncs === 2)) throw new Error('simulated'); fsyncSync(fd) },
      link: (...args) => { if (phase === 'link') throw new Error('simulated'); linkSync(...args) },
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
  assert.equal(removePrincipalTokenFile(f.config, { ...f.entry, tokenHash: '0'.repeat(64) }), 'absent')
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
  mkdirSync(join(f.root, 'home'))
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
  assert.equal(removePrincipalTokenFile(f.config, f.entry), 'failed')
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

for (const mask of [0o222, 0o377]) it(`sets exact file and directory modes under umask ${mask.toString(8)}`, () => {
  const f = fixture()
  const original = process.umask(mask)
  try { assert.doesNotThrow(() => writePrincipalTokenFile(f.config, 'codex', f.token, f.store), 'publication succeeds under the selected umask') } finally { process.umask(original) }
  assert.equal(statSync(f.path).mode & 0o777, 0o600)
  assert.equal(statSync(join(f.config, 'agents')).mode & 0o777, 0o700)
  assert.equal(readPrincipalTokenFile(f.path).ok, true)
})
it('exclusive publication preserves a file arriving at the final path', () => {
  const f = fixture()
  assert.throws(() => writePrincipalTokenFile(f.config, 'codex', f.token, f.store, {
    link: (source, target) => {
      writeFileSync(target, 'another file', { mode: 0o600 })
      linkSync(source, target)
    },
  }), { code: 'TOKEN_FILE_WRITE_FAILED' })
  assert.equal(existsSync(f.path), true, 'the arriving file remains at its path')
  assert.equal(readFileSync(f.path, 'utf8'), 'another file')
  assert.deepEqual(readdirSync(join(f.config, 'agents')), ['codex.token'])
})
it('removal checks the identity returned by the open file read', async t => {
  const f = fixture()
  writePrincipalTokenFile(f.config, 'codex', f.token, f.store)
  const fs = await import('node:fs')
  const { syncBuiltinESMExports } = await import('node:module')
  const original = fs.default.readFileSync
  t.mock.method(fs.default, 'readFileSync', (fd, ...args) => {
    const content = original(fd, ...args)
    if (typeof fd === 'number' && String(content).trim() === f.token) {
      renameSync(f.path, `${f.path}.old`)
      writeFileSync(f.path, 'replacement', { mode: 0o600 })
    }
    return content
  })
  syncBuiltinESMExports()
  try {
    assert.equal(removePrincipalTokenFile(f.config, f.entry), 'failed')
    assert.equal(original(f.path, 'utf8'), 'replacement')
  } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})
it('old temporary files are removed at startup and before a grant; other entries remain', () => {
  const f = fixture()
  const agents = join(f.config, 'agents')
  mkdirSync(agents, { mode: 0o700 })
  const name = `codex.token.123.${'a'.repeat(24)}.tmp`
  const old = join(agents, name)
  const recent = join(agents, `codex.token.123.${'b'.repeat(24)}.tmp`)
  const unrelated = join(agents, 'other.tmp')
  const directory = join(agents, `codex.token.123.${'c'.repeat(24)}.tmp`)
  const link = join(agents, `codex.token.123.${'d'.repeat(24)}.tmp`)
  for (const path of [old, recent, unrelated]) writeFileSync(path, '', { mode: 0o600 })
  mkdirSync(directory)
  symlinkSync(unrelated, link)
  const before = new Date(Date.now() - 660_000)
  for (const path of [old, unrelated, directory]) utimesSync(path, before, before)
  lutimesSync(link, before, before)
  f.store.startUpkeep()
  f.store.close()
  assert.equal(existsSync(old), false)
  for (const path of [recent, unrelated, directory, link]) assert.equal(existsSync(path), true)
  writeFileSync(old, '', { mode: 0o600 }); utimesSync(old, before, before)
  cleanupPrincipalTokenTemps(f.config)
  assert.equal(existsSync(old), false)
  assert.equal(lstatSync(link).isSymbolicLink(), true)
})
it('folder admission uses native paths and supports a linked config root', () => {
  const f = fixture()
  mkdirSync(join(f.root, 'home'))
  mkdirSync(join(f.root, 'project'))
  symlinkSync(f.config, join(f.root, 'config-link'))
  assert.deepEqual(validatePrincipalFolders([join(f.root, 'project')], { configDir: join(f.root, 'config-link'), homeDir: join(f.root, 'home') }), [realpathSync.native(join(f.root, 'project'))])
  assert.doesNotThrow(() => writePrincipalTokenFile(join(f.root, 'config-link'), 'codex', f.token, f.store))
  assert.equal(readPrincipalTokenFile(f.path).ok, true)
  assert.equal(removePrincipalTokenFile(join(f.root, 'config-link'), f.entry), 'removed')
})
it('folder admission refuses an unreadable identity', async t => {
  const f = fixture()
  const home = join(f.root, 'home'), project = join(f.root, 'project')
  mkdirSync(home); mkdirSync(project)
  const fs = await import('node:fs')
  const { syncBuiltinESMExports } = await import('node:module')
  const original = fs.default.statSync
  t.mock.method(fs.default, 'statSync', (path, ...args) => {
    if (path === realpathSync.native(home)) throw Object.assign(new Error('unreadable'), { code: 'EACCES' })
    return original(path, ...args)
  })
  syncBuiltinESMExports()
  try { assert.throws(() => validatePrincipalFolders([project], { configDir: f.config, homeDir: home }), { code: 'FOLDER_MISSING' }) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})
it('case aliases and macOS data-volume aliases obey folder identity rules', t => {
  const f = fixture()
  const home = join(f.root, 'Home'), config = f.config
  mkdirSync(home)
  const lower = home.toLowerCase()
  if (!existsSync(lower)) return t.skip('case-sensitive filesystem')
  const options = { homeDir: home, configDir: config }
  for (const path of [lower, f.root.toUpperCase()]) assert.throws(() => validatePrincipalFolders([path], options), { code: 'FOLDER_TOO_BROAD' })
  assert.throws(() => validatePrincipalFolders([config.toUpperCase()], options), { code: 'FOLDER_CONFIG' })
  if (process.platform === 'darwin') {
    const realHome = realpathSync.native(home)
    for (const path of ['/System/Volumes/Data', `/System/Volumes/Data${realHome}`]) {
      assert.equal(existsSync(path), true)
      assert.throws(() => validatePrincipalFolders([path], options), { code: 'FOLDER_TOO_BROAD' })
    }
  }
})

it('temporary cleanup retains a regular file owned by another uid', async t => {
  const f = fixture()
  const agents = join(f.config, 'agents')
  mkdirSync(agents, { mode: 0o700 })
  const path = realpathSync.native(join(agents, '.')) + `/codex.token.123.${'e'.repeat(24)}.tmp`
  writeFileSync(path, 'retained', { mode: 0o600 })
  const before = new Date(Date.now() - 660_000)
  utimesSync(path, before, before)
  const fs = await import('node:fs')
  const { syncBuiltinESMExports } = await import('node:module')
  const original = fs.default.lstatSync
  t.mock.method(fs.default, 'lstatSync', (p, ...args) => {
    const stat = original(p, ...args)
    return p === path ? new Proxy(stat, { get: (obj, key) => key === 'uid' ? BigInt(process.getuid() + 1) : Reflect.get(obj, key) }) : stat
  })
  syncBuiltinESMExports()
  try { cleanupPrincipalTokenTemps(f.config); assert.equal(existsSync(path), true) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})
it('publication checks exact mode on the opened file before making it visible', async t => {
  const f = fixture()
  const fs = await import('node:fs')
  const { syncBuiltinESMExports } = await import('node:module')
  const original = fs.default.fchmodSync
  t.mock.method(fs.default, 'fchmodSync', (fd, mode) => original(fd, mode === 0o600 ? 0o644 : mode))
  syncBuiltinESMExports()
  try {
    assert.throws(() => writePrincipalTokenFile(f.config, 'codex', f.token, f.store), { code: 'TOKEN_FILE_WRITE_FAILED' })
    assert.equal(existsSync(f.path), false)
  } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

})
