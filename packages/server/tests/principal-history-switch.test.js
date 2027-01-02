import { afterEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PrincipalKillSwitch, MAX_KILL_SWITCH_LABELS } from '../src/principal-kill-switch.js'
import { writeDurableFile } from '../src/durable-write.js'
import { fakeClock, insertPrincipal, tempPrincipalDir, testPrincipalStore } from './helpers/principal-store-fixture.js'

const dirs = []
afterEach(() => { while (dirs.length) dirs.pop().cleanup() })
function fixture() {
  const d = tempPrincipalDir()
  dirs.push(d)
  const clock = fakeClock()
  const path = join(d.dir, 'disabled.json')
  const sw = new PrincipalKillSwitch({ path, now: clock.now })
  const store = testPrincipalStore(d.path, { now: clock.now, brakes: { killSwitch: sw, auditAvailable: () => true } })
  const doc = () => JSON.parse(readFileSync(path, 'utf8'))
  return { d, clock, path, sw, store, doc }
}

it('a main-format switch file loads without history fields, and a label change preserves its other readers', () => {
  const f = fixture()
  insertPrincipal(f.store)
  f.clock.advance(10)
  writeFileSync(f.path, JSON.stringify({ version: 1, all: false, labels: [], updatedAt: f.clock.now() }), { mode: 0o600 })
  f.sw.load()
  assert.equal(f.sw.health().ok, true)
  const before = f.store.historyReaders()
  f.clock.advance(10)
  f.sw.disable({ label: 'other' })
  f.sw.enable({ label: 'other' })
  assert.deepEqual(f.store.historyReaders(), before)
  const sw = new PrincipalKillSwitch({ path: f.path, now: f.clock.now })
  const store = testPrincipalStore(f.d.path, { now: f.clock.now, brakes: { killSwitch: sw, auditAvailable: () => true } })
  assert.deepEqual(store.historyReaders(), before)
})

it('upkeep retires enabled label history only after the last stored grant is durably removed', () => {
  const f = fixture()
  insertPrincipal(f.store, { ttlMs: 100 })
  f.clock.advance(10)
  f.sw.disable({ label: 'supervisor' })
  f.sw.enable({ label: 'supervisor' })
  f.clock.advance(100)
  insertPrincipal(f.store, { principalId: 'new', ttlMs: 3 * 24 * 60 * 60 * 1000 })
  const key = f.store.historyReaders()[0].key
  f.store.prune()
  assert.equal(f.doc().historyLabels.length, 1, 'the earlier stored record still needs its boundary')
  f.clock.advance(24 * 60 * 60 * 1000)
  f.store._writeDurable = () => { throw new Error('unavailable') }
  f.store.prune()
  assert.equal(f.doc().historyLabels.length, 1, 'an unconfirmed store removal retains the boundary')
  f.store._writeDurable = writeDurableFile
  f.store.prune()
  assert.equal(f.doc().historyLabels.length, 1, 'a newer grant still uses this label')
  assert.equal(f.store.historyReaders()[0].key, key, 'reuse retains the live reader key')
  f.clock.advance(3 * 24 * 60 * 60 * 1000)
  f.store.prune()
  assert.deepEqual(f.doc().historyLabels, [])
})

it('label history stays bounded across on/off cycles and upkeep recovers capacity without dropping disabled labels', () => {
  const f = fixture()
  const label = (i) => `l${i}`.padEnd(32, 'x')
  for (let i = 0; i < MAX_KILL_SWITCH_LABELS; i++) {
    assert.equal(f.sw.disable({ label: label(i) }).ok, true)
    assert.equal(f.sw.enable({ label: label(i) }).ok, true)
  }
  assert.equal(f.doc().historyLabels.length, MAX_KILL_SWITCH_LABELS)
  assert.equal(new PrincipalKillSwitch({ path: f.path, now: f.clock.now }).health().ok, true)
  const before = f.sw.historyWindow(label(0))
  assert.equal(f.sw.disable({ label: 'overflow' }).ok, true)
  assert.equal(f.sw.isDisabled('overflow'), true)
  assert.equal(f.doc().historyLabels.length, MAX_KILL_SWITCH_LABELS)
  assert.ok(f.doc().historyFloor.since >= before.since)
  assert.notEqual(f.sw.historyWindow(label(0)).labelGeneration, before.labelGeneration)
  assert.equal(f.sw.enable({ label: 'overflow' }).ok, true)
  f.sw.disable({ label: label(0) })
  f.store.prune()
  assert.deepEqual(f.doc().historyLabels.map((r) => r.label), [label(0)])
  assert.equal(f.sw.isDisabled(label(0)), true)
  assert.equal(new PrincipalKillSwitch({ path: f.path, now: f.clock.now }).health().ok, true)
})

it('same-clock label changes still create a new window', () => {
  const f = fixture()
  insertPrincipal(f.store)
  const before = f.store.historyReaders()[0]
  f.sw.disable({ label: 'supervisor' })
  f.sw.enable({ label: 'supervisor' })
  assert.notEqual(f.store.historyReaders()[0].key, before.key)
})

for (const bad of [
  { historySince: -1, historyLabels: [] },
  { historySince: 0, historyLabels: 'bad' },
  { historySince: 0, historyLabels: [{ label: 'x', generation: '', since: 1 }] },
  { historySince: 0, historyLabels: [{ label: 'x', generation: 'g', since: null }] },
  { historySince: 0, historyLabels: Array.from({ length: 257 }, (_, i) => ({ label: `l${i}`, generation: 'g', since: 1 })) },
  { historySince: 0, historyLabels: [{ label: 'x', generation: 'g', since: 1 }, { label: 'x', generation: 'h', since: 2 }] },
]) {
  it(`malformed history metadata fails closed (${JSON.stringify(bad).slice(0, 85)})`, () => {
    const f = fixture()
    writeFileSync(f.path, JSON.stringify({ version: 1, all: false, labels: [], generation: 'g', updatedAt: 1, ...bad }), { mode: 0o600 })
    const sw = new PrincipalKillSwitch({ path: f.path, now: f.clock.now })
    assert.equal(sw.health().ok, false)
    assert.equal(sw.isDisabled('any'), true)
  })
}


for (const history of [{}, { historySince: 0, generation: 'g', historyLabels: [] }, { historySince: 0 }, { historyLabels: [] }]) {
  for (const floor of [null, false, [], { since: -1, generation: 'g' }, { since: 1, generation: '' }]) {
    it(`malformed historyFloor fails closed independently (${JSON.stringify(history)}, ${JSON.stringify(floor)})`, () => {
      const f = fixture()
      writeFileSync(f.path, JSON.stringify({ version: 1, all: false, labels: [], ...history, historyFloor: floor }), { mode: 0o600 })
      const sw = new PrincipalKillSwitch({ path: f.path, now: f.clock.now })
      assert.equal(sw.health().ok, false)
      assert.equal(sw.isDisabled('any'), true)
    })
  }
}
