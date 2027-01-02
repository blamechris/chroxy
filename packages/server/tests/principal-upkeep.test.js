import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import * as principalStore from '../src/principal-store.js'
const { PrincipalStore, PRINCIPAL_RETENTION_MS } = principalStore
import { writeDurableFile } from '../src/durable-write.js'
import { fakeClock, insertPrincipal, tempPrincipalDir, testPrincipalStore } from './helpers/principal-store-fixture.js'

const dirs = []
afterEach(() => { while (dirs.length) dirs.pop().cleanup(); mock.timers.reset() })
const fresh = () => { const d = tempPrincipalDir(); dirs.push(d); return d }
const records = (path) => JSON.parse(readFileSync(path, 'utf8')).principals

// This duration is part of the operator contract, independent of the exported constant.
const DAY = 24 * 60 * 60 * 1000

describe('principal store upkeep', () => {
  it('an expired label is reusable, with the live record retained on reload', () => {
    const d = fresh()
    const clock = fakeClock()
    const store = testPrincipalStore(d.path, { now: clock.now })
    const old = insertPrincipal(store, { ttlMs: 100 })
    clock.advance(100)
    const live = insertPrincipal(store, { principalId: 'pr-2', label: old.entry.label })
    assert.equal(store.validate(old.token), null)
    assert.equal(store.validate(live.token)?.principalId, 'pr-2')
    assert.throws(() => insertPrincipal(store, { principalId: 'pr-3', label: old.entry.label }), /duplicate live label/)
  })

  it('load keeps a live record beside an expired record of the same label in either order', () => {
    const d = fresh()
    const clock = fakeClock()
    const store = testPrincipalStore(d.path, { now: clock.now })
    const a = insertPrincipal(store, { label: 'one', ttlMs: 100 })
    const b = insertPrincipal(store, { principalId: 'pr-2', label: 'two', ttlMs: 200 })
    clock.advance(100)
    for (const entries of [[a.entry, { ...b.entry, label: 'one', createdAt: a.entry.expiresAt }], [{ ...b.entry, label: 'one', createdAt: a.entry.expiresAt }, a.entry]]) {
      writeFileSync(d.path, JSON.stringify({ version: 1, principals: entries }), { mode: 0o600 })
      assert.equal(store.validate(b.token)?.principalId, 'pr-2')
    }
    assert.equal(store.revoke({ label: 'one' }).principalId, 'pr-2')
    assert.equal(store.validate(a.token), null)
  })

  it('clears expired records after one day, with a fresh read before its synchronous write', () => {
    const d = fresh()
    const clock = fakeClock()
    const store = testPrincipalStore(d.path, { now: clock.now })
    const expired = insertPrincipal(store, { ttlMs: 100 })
    clock.advance(100 + DAY - 1)
    assert.equal(store.prune().removed, 0)
    // Another store publishes a new record after this store's last read.
    const other = testPrincipalStore(d.path, { now: clock.now })
    const live = insertPrincipal(other, { principalId: 'pr-2', label: 'two' })
    clock.advance(1)
    assert.equal(store.prune().removed, 1)
    assert.deepEqual(records(d.path).map((r) => r.principalId), ['pr-2'])
    assert.equal(store.validate(expired.token), null)
    assert.ok(store.validate(live.token))
  })

  it('retains a revoke until its absolute expiry and the one-day retention have both passed', () => {
    const d = fresh()
    const clock = fakeClock()
    const store = testPrincipalStore(d.path, { now: clock.now })
    const dead = insertPrincipal(store, { ttlMs: 3 * DAY })
    store.revoke({ principalId: 'pr-1' })
    clock.advance(DAY)
    assert.equal(store.prune().removed, 0)
    assert.equal(store.state('pr-1'), 'revoked')
    clock.advance(2 * DAY)
    assert.equal(store.prune().removed, 1)
    assert.equal(store._revokedInMemory.size, 0)
    assert.equal(store.validate(dead.token), null)
    assert.equal(new PrincipalStore({ path: d.path, now: clock.now }).validate(dead.token), null)
  })

  it('failed upkeep retains memory revocation and can be retried', () => {
    const d = fresh()
    const clock = fakeClock()
    let fail = false
    const store = testPrincipalStore(d.path, { now: clock.now, writeDurable: (p, text) => {
      if (fail) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
      return writeDurableFile(p, text)
    } })
    const dead = insertPrincipal(store, { ttlMs: 100 })
    store.revoke({ principalId: 'pr-1' })
    clock.advance(DAY + 1)
    fail = true
    assert.equal(store.prune().durable, false)
    assert.equal(store._revokedInMemory.has('pr-1'), true)
    assert.equal(store.validate(dead.token), null)
    fail = false
    assert.equal(store.prune().removed, 1)
    assert.equal(store._revokedInMemory.size, 0)
  })

  it('upkeep runs once a minute without a client and stops at shutdown', () => {
    const d = fresh()
    const clock = fakeClock()
    mock.timers.enable({ apis: ['Date', 'setInterval'], now: clock.t })
    const store = testPrincipalStore(d.path, { now: () => Date.now() })
    insertPrincipal(store, { ttlMs: 100 })
    assert.equal(PRINCIPAL_RETENTION_MS, DAY)
    store.startUpkeep()
    assert.equal(records(d.path).length, 1)
    mock.timers.tick(DAY + 60_000)
    assert.equal(records(d.path).length, 0)
    store.close()
    assert.equal(store._upkeepTimer, null)
    assert.equal(store.listenerCount('change'), 0)
  })
  it('retires memory tombstones after a store clear and the original token expiry', () => {
    const d = fresh()
    const clock = fakeClock()
    const store = testPrincipalStore(d.path, { now: clock.now })
    const dead = insertPrincipal(store, { ttlMs: 100 })
    store.revoke({ principalId: 'pr-1' })
    writeFileSync(d.path, JSON.stringify({ version: 1, principals: [] }), { mode: 0o600 })
    store.prune()
    assert.equal(store._revokedInMemory.has('pr-1'), true)
    clock.advance(DAY + 100)
    store.prune()
    assert.equal(store._revokedInMemory.size, 0)
    writeFileSync(d.path, JSON.stringify({ version: 1, principals: [dead.entry] }), { mode: 0o600 })
    assert.equal(store.validate(dead.token), null)
  })

})
