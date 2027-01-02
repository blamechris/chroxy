import { it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { PrincipalStore, buildPrincipalEntry, hashPrincipalToken, MAX_PRINCIPAL_TTL_MS } from '../src/principal-store.js'
import { tempPrincipalDir } from './helpers/principal-store-fixture.js'
import { writeDurableFile } from '../src/durable-write.js'
const fixtures = []
afterEach(() => { while (fixtures.length) fixtures.pop().cleanup() })
function fixture(writeDurable) {
  const f = tempPrincipalDir()
  fixtures.push(f)
  const store = new PrincipalStore({ path: f.path, writeDurable })
  store.refresh()
  return { ...f, store }
}
function entry(store, over = {}) {
  const result = buildPrincipalEntry({ label: 'codex', scope: 'observe', constraints: { sessionIds: ['one'] } }, {
    tokenHash: hashPrincipalToken('synthetic-store-only-token'), principalId: 'p1', now: store.nextStamp(),
  })
  assert.equal(result.ok, true)
  return { ...result.entry, ...over }
}
it('store admits only a validated Watch entry, with seven days by default', () => {
  const { store } = fixture()
  const e = entry(store)
  assert.equal(e.expiresAt - e.createdAt, MAX_PRINCIPAL_TTL_MS)
  assert.equal(store.grant(e).ok, true)
  assert.equal(store.validate('synthetic-store-only-token')?.label, 'codex')
})
for (const scope of ['steer', 'drive', 'answer', 'work', 'message', 'decline', 'unknown', null]) {
  it(`store independently refuses ${scope}`, () => {
    const { store, path } = fixture()
    const result = store.grant(entry(store, { scope, tier: scope }))
    assert.equal(result.ok, false)
    assert.equal(result.code, 'BAD_SCOPE')
    assert.equal(existsSync(path), false)
  })
}
it('store refuses duplicate or overlapping labels and ids before writing', () => {
  const { store, path } = fixture()
  const e = entry(store)
  assert.equal(store.grant(e).ok, true)
  const before = readFileSync(path, 'utf8')
  assert.equal(store.grant({ ...e, principalId: 'p2' }).code, 'LABEL_IN_USE')
  assert.equal(store.grant({ ...e, label: 'other' }).code, 'ID_IN_USE')
  assert.equal(readFileSync(path, 'utf8'), before)
})
for (const mode of ['throw', 'unconfirmed']) {
  it(`${mode} persistence rolls a grant back in memory and on disk, even after rename`, () => {
    let failed = false
    const f = fixture((path, data) => {
      const r = writeDurableFile(path, data)
      if (JSON.parse(data).principals.some((e) => e.principalId === 'p1') && !failed) {
        failed = true
        if (mode === 'throw') throw Object.assign(new Error('synthetic failure'), { code: 'EIO' })
        return { durable: false, unconfirmed: 'EIO' }
      }
      return r
    })
    const e = entry(f.store)
    assert.equal(f.store.grant(e).code, 'STORE_WRITE_FAILED')
    assert.equal(f.store.validate('synthetic-store-only-token'), null)
    assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).principals.length, 0)
    assert.equal(new PrincipalStore({ path: f.path }).validate('synthetic-store-only-token'), null)
  })
}
it('invalid store is never repaired by granting', () => {
  const f = fixture()
  writeFileSync(f.path, 'damaged', { mode: 0o600 })
  assert.equal(f.store.grant(entry(f.store)).code, 'STORE_INVALID')
  assert.equal(readFileSync(f.path, 'utf8'), 'damaged')
})

for (const brake of ['disabled', 'activity']) {
  it(`store independently refuses its ${brake} brake`, () => {
    const f = fixture()
    f.store.attachBrakes({ killSwitch: { isDisabled: () => brake === 'disabled' }, auditAvailable: () => brake !== 'activity' })
    assert.equal(f.store.grant(entry(f.store)).code, brake === 'disabled' ? 'AGENTS_DISABLED' : 'AUDIT_UNAVAILABLE')
    assert.equal(existsSync(f.path), false)
  })
}
