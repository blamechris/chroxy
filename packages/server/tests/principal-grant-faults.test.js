import { it, afterEach, describe } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync, symlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { principalAdminHandlers } from '../src/handlers/principal-admin-handlers.js'
import { PrincipalStore } from '../src/principal-store.js'
import { writeDurableFile } from '../src/durable-write.js'
import { tempPrincipalDir } from './helpers/principal-store-fixture.js'
import { readPrincipalTokenFile } from '../src/principal-token-file.js'
describe('Watch POSIX files', { skip: process.platform === 'win32' }, () => {
const cleanups = []
afterEach(() => { while (cleanups.length) cleanups.pop()() })
function fixture({ writeDurable = writeDurableFile, attempt = true } = {}) {
  const f = tempPrincipalDir()
  cleanups.push(f.cleanup)
  const store = new PrincipalStore({ path: f.path, writeDurable, brakes: { killSwitch: { isDisabled: () => false }, auditAvailable: () => true } })
  store.refresh()
  const events = [], sent = [], notices = [], filters = []
  const ctx = {
    sessions: { sessionManager: { getSession: id => id === 's' ? {} : null } },
    services: { authRequired: true, principalStore: store, principalAuditor: {
      attempt: () => { events.push('attempt'); return { ok: attempt } },
      outcome: (_p, _d, result, code) => { events.push([result, code]) },
    } },
    transport: { send: (_ws, msg) => sent.push(msg), broadcast: (msg, filter) => { notices.push(msg); filters.push(filter) } },
  }
  const client = { isPrimaryToken: true, boundSessionId: null, _upgradeReq: { headers: {}, socket: { remoteAddress: '127.0.0.1' } } }
  const grant = fields => principalAdminHandlers.principal_admin_grant({}, client, { type: 'principal_admin_grant', requestId: 'g', label: 'codex', scope: 'observe', sessionIds: ['s'], ...fields }, ctx)
  return { ...f, store, grant, ctx, events, sent, notices, filters, tokenPath: join(f.dir, 'agents', 'codex.token') }
}
it('activity must succeed before any token or store write', () => {
  const f = fixture({ attempt: false, writeDurable: () => { throw new Error('should not write') } })
  f.grant()
  assert.equal(f.sent[0].code, 'AUDIT_UNAVAILABLE')
  assert.equal(existsSync(f.tokenPath), false)
  assert.equal(existsSync(f.path), false)
  assert.equal(f.notices.length, 0)
  assert.deepEqual(f.events, ['attempt', ['failed', 'AUDIT_UNAVAILABLE']])
})
for (const mode of ['throw', 'unconfirmed']) {
  it(`store ${mode} after token publication rolls back both artifacts and replies failure`, () => {
    let tokenWasPublished = false, writes = 0, f
    f = fixture({ writeDurable: (path, data) => {
      writes++
      if (JSON.parse(data).principals.length) {
        tokenWasPublished = readPrincipalTokenFile(f.tokenPath).ok
        writeDurableFile(path, data)
        if (mode === 'throw') throw Object.assign(new Error('simulated storage failure'), { code: 'EIO' })
        return { durable: false, unconfirmed: 'EIO' }
      }
      return writeDurableFile(path, data)
    } })
    f.grant()
    assert.equal(tokenWasPublished, true, 'token file precedes the durable store write')
    assert.equal(writes, 2, 'one failed commit and one rollback write')
    assert.equal(f.sent[0].ok, false)
    assert.equal(f.sent[0].code, 'STORE_WRITE_FAILED')
    assert.equal(existsSync(f.tokenPath), false)
    assert.deepEqual(f.store.list().principals, [])
    assert.deepEqual(new PrincipalStore({ path: f.path }).list().principals, [])
    assert.equal(f.notices.length, 0)
    assert.deepEqual(f.events, ['attempt', ['failed', 'STORE_WRITE_FAILED']])
  })
}
it('two simultaneous requests have exactly one winner and the loser never replaces its file', async () => {
  const f = fixture()
  await Promise.all([Promise.resolve().then(() => f.grant()), Promise.resolve().then(() => f.grant())])
  assert.equal(f.sent.filter(r => r.ok).length, 1)
  assert.equal(f.sent.filter(r => r.code === 'LABEL_IN_USE').length, 1)
  assert.equal(f.store.list().principals.length, 1)
  const credential = readPrincipalTokenFile(f.tokenPath)
  assert.equal(credential.ok, true)
  assert.equal(f.store.validate(credential.token)?.principalId, f.sent.find(r => r.ok).principalId)
  assert.equal(f.notices.length, 1)
  assert.equal(JSON.stringify({ sent: f.sent, notices: f.notices, events: f.events }).includes(credential.token), false)
})
it('a damaged store receives a static failure without token publication', () => {
  const f = fixture()
  writeFileSync(f.path, 'damaged', { mode: 0o600 })
  f.grant()
  assert.equal(f.sent.pop().code, 'STORE_INVALID')
  assert.equal(readFileSync(f.path, 'utf8'), 'damaged')
  assert.equal(existsSync(f.tokenPath), false)
})
it('a malformed stored entry prevents creation even when other records can still be read', () => {
  const f = fixture()
  writeFileSync(f.path, JSON.stringify({ version: 1, principals: [{ principalId: 'broken' }] }), { mode: 0o600 })
  f.grant()
  assert.equal(f.sent[0].code, 'STORE_INVALID')
  assert.equal(existsSync(f.tokenPath), false)
  assert.deepEqual(f.events, [['failed', 'STORE_INVALID']], 'damaged entries are refused before the attempt or file publication')
})

it('announcement recipient predicate admits only unbound owner credential classes', () => {
  const f = fixture()
  f.grant()
  const filter = f.filters[0]
  assert.equal(typeof filter, 'function')
  assert.equal(filter({ isPrimaryToken: true }), true)
  assert.equal(filter({ pairingCredential: { tokenId: 'whole-host' } }), true)
  for (const c of [{}, { isPrimaryToken: true, boundSessionId: 's' }, { pairingCredential: {}, boundSessionId: 's' }, { principal: {}, isPrimaryToken: true }, { boundSessionId: '' , isPrimaryToken: true }]) {
    assert.equal(filter(c), false)
  }
})

for (const fields of [{ label: 'Upper' }, { sessionIds: [] }, { sessionIds: [''] }, { ttlMs: 0 }, { ttlMs: 7 * 86400000 + 1 }]) {
  it('server rejects invalid label, bounds or lifetime before activity admission', () => {
    const f = fixture()
    f.grant(fields)
    assert.equal(f.sent[0].ok, false)
    assert.ok(['BAD_LABEL', 'BAD_CONSTRAINTS', 'BAD_TTL', 'TTL_TOO_LONG'].includes(f.sent[0].code))
    assert.equal(existsSync(f.tokenPath), false)
    assert.equal(existsSync(f.path), false)
    assert.equal(f.events.includes('attempt'), false)
  })
}

it('the server independently refuses a forged owner stamp when sign-in is disabled', () => {
  const f = fixture()
  f.ctx.services.authRequired = false
  f.grant()
  assert.equal(f.sent[0].code, 'AUTH_DISABLED')
  assert.equal(existsSync(f.tokenPath), false)
  assert.equal(f.events.includes('attempt'), false)
})
it('the server refuses Windows before reading its store', () => {
  const f = fixture()
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(f.ctx.services, 'principalStore', { get() { assert.fail('Windows must refuse before store access') } })
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try { f.grant() } finally { Object.defineProperty(process, 'platform', platform) }
  assert.equal(f.sent[0].code, 'WINDOWS_UNSUPPORTED')
})
for (const brake of ['disabled', 'activity']) {
  it(`the server independently refuses its ${brake} brake before store admission`, () => {
    const f = fixture()
    if (brake === 'disabled') f.store.brakes.killSwitch.isDisabled = () => true
    else f.store.brakes.auditAvailable = () => false
    f.store.validateGrant = () => { assert.fail('brake must precede store admission') }
    f.grant()
    assert.equal(f.sent[0].code, brake === 'disabled' ? 'AGENTS_DISABLED' : 'AUDIT_UNAVAILABLE')
    assert.equal(existsSync(f.tokenPath), false)
    assert.equal(f.events.includes('attempt'), false)
  })
}

it('only the confirmed native path can be granted and success returns that path', () => {
  const f = fixture()
  const project = tempPrincipalDir()
  cleanups.push(project.cleanup)
  const folder = join(project.dir, 'project'), alias = join(project.dir, 'alias')
  mkdirSync(folder)
  symlinkSync(folder, alias)
  f.grant({ cwdRoots: [alias], sessionIds: [] })
  assert.equal(f.sent.at(-1).code, 'FOLDER_CHANGED')
  assert.equal(existsSync(f.tokenPath), false)
  f.grant({ cwdRoots: [realpathSync.native(folder)], sessionIds: [] })
  assert.equal(f.sent.at(-1).ok, true)
  assert.deepEqual(f.sent.at(-1).cwdRoots, [realpathSync.native(folder)])
})
it('unknown session ids are quoted and printable and create nothing', () => {
  const f = fixture()
  f.grant({ sessionIds: ['absent\u001b[31m\n"id'] })
  assert.equal(f.sent[0].code, 'SESSION_NOT_FOUND')
  assert.equal(f.sent[0].message, 'No session has the id "absent\\"id".')
  assert.equal(existsSync(f.tokenPath), false)
  assert.equal(existsSync(f.path), false)
})
it('grant removes only expired temporary files before admission', () => {
  const f = fixture()
  mkdirSync(join(f.dir, 'agents'), { mode: 0o700 })
  const old = join(f.dir, 'agents', `codex.token.123.${'a'.repeat(24)}.tmp`)
  writeFileSync(old, '', { mode: 0o600 })
  const date = new Date(Date.now() - 660_000)
  utimesSync(old, date, date)
  f.grant()
  assert.equal(existsSync(old), false)
  assert.equal(f.sent[0].ok, true)
})
it('revoke reports when a matching token file cannot be removed', () => {
  const f = fixture()
  f.grant()
  writeFileSync(f.tokenPath, 'different file')
  principalAdminHandlers.principal_admin_revoke({}, { isPrimaryToken: true, _upgradeReq: { headers: {}, socket: { remoteAddress: '127.0.0.1' } } }, { label: 'codex' }, f.ctx)
  assert.equal(f.sent.at(-1).ok, true)
  assert.equal(f.sent.at(-1).tokenFileRemoved, false)
  assert.equal(readFileSync(f.tokenPath, 'utf8'), 'different file')
})

})
