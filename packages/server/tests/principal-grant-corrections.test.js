import { it, afterEach, mock, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { PrincipalStore, buildPrincipalEntry, hashPrincipalToken, MAX_PRINCIPAL_STORE_BYTES, PRINCIPAL_RETENTION_MS } from '../src/principal-store.js'
import { principalAdminHandlers } from '../src/handlers/principal-admin-handlers.js'
import { removePrincipalTokenFile, writePrincipalTokenFile } from '../src/principal-token-file.js'
import { runAgentGrant, runAgentRevoke } from '../src/cli/agent-cmd.js'
import { writeDurableFile } from '../src/durable-write.js'
import { tempPrincipalDir } from './helpers/principal-store-fixture.js'
import { WsServer } from '../src/ws-server.js'
import { validatePrincipalDisplay } from '../src/principal-display.js'

describe('Watch POSIX grant corrections', { skip: process.platform === 'win32' }, () => {
const cleanups = []
afterEach(() => { mock.restoreAll(); syncBuiltinESMExports(); while (cleanups.length) cleanups.pop()() })
function fixture(options = {}) {
  const f = tempPrincipalDir()
  cleanups.push(f.cleanup)
  const store = new PrincipalStore({ path: f.path, brakes: { killSwitch: { isDisabled: () => false }, auditAvailable: () => true }, ...options })
  store.refresh()
  const sent = []
  const ctx = { services: { authRequired: true, principalStore: store, principalAuditor: { attempt: () => ({ ok: true }), outcome() {} } },
    sessions: { sessionManager: { getSession: () => ({}) } }, transport: { send: (_ws, msg) => sent.push(msg), broadcast() {} } }
  const client = { isPrimaryToken: true, _upgradeReq: { headers: {}, socket: { remoteAddress: '127.0.0.1' } } }
  const grant = (fields = {}) => principalAdminHandlers.principal_admin_grant({}, client, { label: 'codex', scope: 'observe', sessionIds: ['session'], ...fields }, ctx)
  return { ...f, store, sent, ctx, grant, tokenPath: join(f.dir, 'agents', 'codex.token') }
}
function entry(store, index, constraints = { sessionIds: ['session'] }) {
  return buildPrincipalEntry({ label: `agent${index}`, scope: 'observe', constraints }, {
    tokenHash: hashPrincipalToken(`test-token-${index}`), principalId: `p${index}`, now: store.nextStamp(),
  }).entry
}
function cliFixture(configDir) {
  const output = [], errors = [], requests = []
  const deps = { configDir, out: s => output.push(s), err: s => errors.push(s), stdin: { isTTY: true }, stdout: { isTTY: true },
    confirmLabel: async () => 'codex', connect: async () => ({ ok: true, close() {}, request: async (type, fields) => {
      requests.push({ type, ...fields }); return { ok: true, tokenFile: '/tmp/token', cwdRoots: fields.cwdRoots, expiresAt: Date.now() + 1000 }
    } }) }
  return { output, errors, requests, deps }
}

it('store byte admission reserves every revocation and prune frees retained space', () => {
  let now = Date.now()
  const f = fixture({ now: () => now })
  const constraints = { cwdRoots: Array.from({ length: 64 }, (_, i) => `/项目/${i}/${'界'.repeat(1000)}`) }
  const first = entry(f.store, 1, constraints)
  assert.equal(f.store.grant(first).ok, true)
  const before = fs.readFileSync(f.path, 'utf8')
  const second = entry(f.store, 2, constraints)
  assert.equal(f.store.validateGrant(second).code, 'STORE_FULL')
  assert.equal(f.store.grant(second).code, 'STORE_FULL')
  assert.equal(fs.readFileSync(f.path, 'utf8'), before)
  assert.equal(new PrincipalStore({ path: f.path }).list().health.ok, true)
  assert.equal(f.store.validate('test-token-1')?.label, 'agent1')
  now = first.expiresAt + PRINCIPAL_RETENTION_MS
  assert.equal(f.store.prune().removed, 1)
  assert.equal(f.store.grant(entry(f.store, 3, constraints)).ok, true)
  f.store.revoke({ principalId: 'p3' })
  assert.ok(fs.statSync(f.path).size <= MAX_PRINCIPAL_STORE_BYTES)
})
it('byte admission uses the persisted serializer and the longest revokedAt value', () => {
  const f = fixture(), records = []
  for (let i = 0; i < 120; i++) records.push(entry(f.store, i, { sessionIds: ['x'.repeat(1024)] }))
  const candidate = entry(f.store, 200)
  const serialize = entries => JSON.stringify({ version: 1, principals: entries }, null, 2) + '\n'
  while (Buffer.byteLength(serialize([...records, candidate].map(e => ({ ...e, revokedAt: Number.MAX_SAFE_INTEGER })))) < MAX_PRINCIPAL_STORE_BYTES) {
    records.push(entry(f.store, records.length, { sessionIds: ['x'.repeat(1024)] }))
  }
  assert.ok(records.length < 256)
  assert.ok(Buffer.byteLength(serialize([...records, candidate])) < MAX_PRINCIPAL_STORE_BYTES)
  fs.writeFileSync(f.path, serialize(records), { mode: 0o600 })
  assert.equal(f.store.validateGrant(candidate).code, 'STORE_FULL')
  f.ctx.services.principalAuditor.attempt = () => assert.fail('capacity must be checked before publication')
  f.grant()
  assert.equal(f.sent[0].code, 'STORE_FULL')
  assert.equal(fs.existsSync(f.tokenPath), false)
})
for (const failure of ['store', 'publication']) it(`failed ${failure} reports a retained token and tells the owner to revoke its label`, async () => {
  const f = fixture()
  if (failure === 'store') f.store.grant = () => ({ ok: false, code: 'STORE_WRITE_FAILED', message: 'The sign-in could not be confirmed on disk.' })
  const originalUnlink = fs.unlinkSync, originalSync = fs.fsyncSync
  mock.method(fs, 'unlinkSync', path => { if (String(path).endsWith('codex.token')) throw Object.assign(new Error('test'), { code: 'EACCES' }); return originalUnlink(path) })
  let syncs = 0
  if (failure === 'publication') mock.method(fs, 'fsyncSync', fd => { if (++syncs === 2) throw new Error('test'); return originalSync(fd) })
  syncBuiltinESMExports()
  f.grant()
  assert.equal(f.sent[0].ok, false)
  assert.equal(fs.existsSync(f.tokenPath), true)
  assert.ok(f.sent[0].message.includes('token file remains'))
  assert.ok(f.sent[0].message.includes('Delete codex.token from the agents folder'))
  assert.ok(!f.sent[0].message.includes('No token file was retained'))
  const c = cliFixture(f.dir)
  c.deps.connect = async () => ({ ok: true, close() {}, request: async () => f.sent[0] })
  await runAgentGrant({ label: 'codex', scope: 'observe', session: ['session'] }, c.deps)
  assert.ok(c.errors[0].includes('token file remains'))
  assert.ok(c.errors[0].includes('Delete codex.token from the agents folder'))
})
it('upkeep retries a failed grant rollback and removes it before restart', () => {
  let writes = 0
  const f = fixture({ writeDurable: (path, data) => {
    writes++
    if (writes === 1) { writeDurableFile(path, data); return { durable: false, unconfirmed: 'EIO' } }
    if (writes === 2) throw Object.assign(new Error('test'), { code: 'EIO' })
    return writeDurableFile(path, data)
  } })
  const e = entry(f.store, 1)
  assert.equal(f.store.grant(e).code, 'STORE_WRITE_FAILED')
  assert.equal(JSON.parse(fs.readFileSync(f.path, 'utf8')).principals.length, 1)
  assert.equal(f.store.validate('test-token-1'), null)
  assert.equal(f.store.prune().durable, true)
  assert.equal(writes, 3)
  assert.deepEqual(new PrincipalStore({ path: f.path }).list().principals, [])
})
for (const character of ['\n', '\u001b', '\u200b', '\u202e', '\u2066', '\u2028', '\ufe0f']) {
  for (const field of ['folder', 'session', 'config', 'canonical-folder', 'canonical-config']) it(`${field} refuses display character ${JSON.stringify(character)} before confirmation and publication`, async () => {
    const f = fixture(), c = cliFixture(f.dir), project = tempPrincipalDir()
    cleanups.push(project.cleanup)
    const folder = join(project.dir, `项目${field.includes('folder') ? character : ''}`)
    fs.mkdirSync(folder)
    const config = join(project.dir, `配置${field.includes('config') ? character : ''}`)
    fs.mkdirSync(config, { mode: 0o700 })
    const id = `会话${field === 'session' ? character : ''}`
    let folderPath = folder, configPath = config
    if (field === 'canonical-folder') { folderPath = join(project.dir, 'folder-link'); fs.symlinkSync(folder, folderPath) }
    if (field === 'canonical-config') { configPath = join(project.dir, 'config-link'); fs.symlinkSync(config, configPath) }
    c.deps.configDir = configPath
    c.deps.confirmLabel = () => assert.fail('invalid display must precede confirmation')
    const result = await runAgentGrant({ label: 'codex', scope: 'observe', cwd: [folderPath], session: [id] }, c.deps)
    assert.equal(result.ok, false)
    assert.ok(c.errors[0].includes('control or invisible'))
    assert.equal(c.output.length, 0)
    assert.equal(c.requests.length, 0)
    if (field.includes('config')) f.store._pathOpt = join(configPath, 'principals.json')
    f.grant({ cwdRoots: [folderPath], sessionIds: [id] })
    assert.equal(f.sent[0].code, 'INVALID_DISPLAY_CHARACTERS')
    assert.equal(fs.existsSync(f.tokenPath), false)
  })
}
for (const name of ['👩‍💻', '❤️', '🏳️‍🌈', '👩🏽‍💻', '1️⃣', 'می‌خواهم', 'پروژه‌ها', 'क्‍ष', 'ශ්‍රී ලංකා', 'my project', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', '\u0d28\u0d4d\u200d', '👩‍⚕️']) it(`accepts the ordinary name ${name}`, () => {
  assert.doesNotThrow(() => validatePrincipalDisplay(`/p/${name}/src`))
})
for (const name of ['project©\u200d©', 'project™\u200d™', 'project©\ufe0f', '🚀\u200d🚀', '🏴\u{e0067}', 'foo\u200dbar', 'foo\u200cbar', '\u200dfoo', 'می\u200c', 'می\u200c\u200cخ', '👩\u200d', 'foo\ufe0f', '1\ufe0f', '❤\ufe0f\ufe0f', 'a\u2800b', 'foo ', ' foo', 'foo\u00a0', 'foo\u3000', 'foo\u{1d159}']) it(`refuses the look-alike name ${JSON.stringify(name)}`, () => {
  assert.throws(() => validatePrincipalDisplay(`/p/${name}`), { code: 'INVALID_DISPLAY_CHARACTERS' })
  assert.throws(() => validatePrincipalDisplay(`/p/${name}/src`), { code: 'INVALID_DISPLAY_CHARACTERS' })
})
it('prints the exact token path and check command for a joined configuration path', async () => {
  const f = fixture(), c = cliFixture(f.dir), project = tempPrincipalDir()
  cleanups.push(project.cleanup)
  const config = join(project.dir, 'پروژه\u200cها 👩\u200d💻')
  fs.mkdirSync(config, { mode: 0o700 })
  c.deps.configDir = config
  const tokenFile = join(config, 'agents', 'codex.token')
  c.deps.connect = async () => ({ ok: true, close() {}, request: async () => ({ ok: true, tokenFile, cwdRoots: [], expiresAt: Date.now() + 1000 }) })
  const result = await runAgentGrant({ label: 'codex', scope: 'observe', session: ['s'] }, c.deps)
  assert.equal(result.tokenFile, tokenFile)
  assert.ok(c.output.includes(`Token file: ${result.tokenFile}`))
  assert.ok(c.output.includes(`Check this sign-in: chroxy agent check --token-file '${result.tokenFile}'`))
})
it('names a missing Chroxy folder, not a requested one', async () => {
  const f = fixture(), c = cliFixture(f.dir)
  c.deps.configDir = join(f.dir, 'absent')
  const result = await runAgentGrant({ label: 'codex', scope: 'observe', session: ['s'] }, c.deps)
  assert.equal(result.reason, 'CONFIG_FOLDER_MISSING')
  assert.ok(c.errors[0].includes('configuration folder is missing'))
})
it('ordinary non-English folders and session ids are displayed and granted unchanged', async () => {
  const f = fixture(), c = cliFixture(f.dir), project = tempPrincipalDir()
  cleanups.push(project.cleanup)
  const folder = join(project.dir, '项目 café العربية')
  fs.mkdirSync(folder)
  const canonical = fs.realpathSync.native(folder), id = '会话-é-العربية'
  assert.equal((await runAgentGrant({ label: 'codex', scope: 'observe', cwd: [canonical], session: [id] }, c.deps)).ok, true)
  assert.ok(c.output.includes(`  ${canonical}`))
  assert.ok(c.output.includes(`Sessions: ${id}`))
  f.grant({ cwdRoots: [canonical], sessionIds: [id] })
  assert.equal(f.sent[0].ok, true)
  assert.deepEqual(f.store.list().principals[0].constraints, { sessionIds: [id], cwdRoots: [canonical] })
})
it('CLI has a plain reason for every grant-handler code and parenthesizes filesystem codes', async () => {
  const sources = ['handlers/principal-admin-handlers.js', 'principal-store.js', 'principal-token-file.js']
    .map(path => fs.readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8'))
  sources[0] = sources[0].split('function handlePrincipalAdminList')[0]
  sources[1] = sources[1].slice(sources[1].indexOf('export function buildPrincipalEntry'), sources[1].indexOf('function describeRefusal')) +
    sources[1].slice(sources[1].indexOf('  validateGrant(raw)'), sources[1].indexOf('  reservesToken(token)'))
  sources.push(fs.readFileSync(new URL('../src/principal-display.js', import.meta.url), 'utf8'))
  const codes = new Set(sources.flatMap(src => [...src.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map(m => m[1])))
  for (const code of [...codes, 'EACCES', 'ENOSPC']) {
    const f = fixture(), c = cliFixture(f.dir)
    c.deps.connect = async () => ({ ok: true, close() {}, request: async () => ({ ok: false, code }) })
    await runAgentGrant({ label: 'codex', scope: 'observe', session: ['session'] }, c.deps)
    assert.ok(c.errors[0] && c.errors[0] !== 'Agent sign-in request refused.', code)
    if (code.startsWith('E')) assert.ok(c.errors[0].endsWith(`(${code})`), code)
  }
})
for (const state of ['removed', 'removed-sync-failed', 'absent', 'newer', 'failed']) it(`revoke distinguishes ${state} token files`, async () => {
  const f = fixture()
  f.grant()
  const principalId = f.sent[0].principalId
  if (state === 'absent') fs.rmSync(join(f.dir, 'agents'), { recursive: true })
  if (state === 'newer') fs.writeFileSync(f.tokenPath, `chroxy_principal_${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 })
  if (state === 'failed') {
    const unlink = fs.unlinkSync
    mock.method(fs, 'unlinkSync', path => { if (String(path).endsWith('codex.token')) throw new Error('test'); return unlink(path) })
    syncBuiltinESMExports()
  }
  if (state === 'removed-sync-failed') {
    const sync = fs.fsyncSync
    mock.method(fs, 'fsyncSync', fd => {
      if (fs.fstatSync(fd).isDirectory() && !fs.existsSync(f.tokenPath)) throw new Error('test directory sync')
      return sync(fd)
    })
    syncBuiltinESMExports()
  }
  const result = f.store.revoke({ principalId })
  assert.equal(result.tokenFileRemoval, state === 'newer' ? 'absent' : state === 'removed-sync-failed' ? 'removed' : state)
  assert.equal(result.tokenFileRemoved, state !== 'failed')
  const c = cliFixture(f.dir)
  c.deps.connect = async () => ({ ok: true, close() {}, request: async () => ({ ok: true, ...result }) })
  await runAgentRevoke(principalId, {}, c.deps)
  assert.equal(c.errors.some(s => s.includes('could not be removed')), state === 'failed')
  if (state.startsWith('removed')) assert.ok(c.output.includes('Token file removed.'))
  if (state === 'absent' || state === 'newer') assert.ok(c.output.includes('No token file for this sign-in needed removal.'))
  if (state === 'newer') assert.equal(fs.existsSync(f.tokenPath), true)
})
it('removal returns nothing-to-remove for a missing agents folder and another sign-in', () => {
  const f = fixture(), e = entry(f.store, 1)
  assert.equal(removePrincipalTokenFile(f.dir, e), 'absent')
  const token = `chroxy_principal_${randomBytes(32).toString('base64url')}`
  writePrincipalTokenFile(f.dir, e.label, token, f.store)
  assert.equal(removePrincipalTokenFile(f.dir, e), 'absent')
})

it('no-sign-in reply skips a recognized owner token with the principal prefix', async () => {
  const ws = {}, sent = []
  const server = { clients: new Map([[ws, { authenticated: true, authDisabled: true }]]),
    _isTokenValid: token => token === 'chroxy_principal_owner', _send: (_ws, msg) => sent.push(msg) }
  await WsServer.prototype._handleMessage.call(server, ws, { type: 'auth', token: 'chroxy_principal_owner' })
  assert.deepEqual(sent, [])
  await WsServer.prototype._handleMessage.call(server, ws, { type: 'auth', token: 'chroxy_principal_other' })
  assert.deepEqual(sent, [{ type: 'auth_fail', reason: 'auth_disabled' }])
})

})
