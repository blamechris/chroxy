import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { createStateLockReceipt, readStateLockWaiting } from '../src/state-lock-receipt.js'

const commit = 'a'.repeat(40)

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'state-receipt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, `state-lock-waiting.${process.pid}.json`)
  const lifecycle = new EventEmitter()
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now })
  const options = { dir, commit, lifecycle }
  return { dir, file, lifecycle, now, options, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) }
}

test('contended receipt starts at five seconds, refreshes at thirty and changes kind immediately', t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, kind: 'contended' })
  t.after(receipt.remove)
  t.mock.timers.tick(4999)
  assert.equal(fs.existsSync(f.file), false)
  t.mock.timers.tick(1)
  const first = f.read()
  assert.equal(first.pid, process.pid)
  assert.equal(first.commit, commit)
  assert.equal(first.kind, 'contended')
  assert.equal(first.startedAt, new Date(f.now).toISOString())
  assert.equal(first.updatedAt, new Date(f.now + 5000).toISOString())
  assert.ok(/^[a-f0-9-]{36}$/.test(first.instance))
  assert.ok(fs.statSync(f.file).size < 4096)
  t.mock.timers.tick(30000)
  const refreshed = f.read()
  assert.equal(refreshed.updatedAt, new Date(f.now + 35000).toISOString())
  assert.equal(refreshed.instance, first.instance)
  assert.equal(refreshed.startedAt, first.startedAt)
  t.mock.timers.tick(1)
  receipt.update('error')
  assert.equal(f.read().kind, 'error')
  assert.equal(f.read().updatedAt, new Date(f.now + 35001).toISOString())
  receipt.remove()
  t.mock.timers.tick(60000)
  assert.equal(fs.existsSync(f.file), false)
  assert.equal(f.lifecycle.listenerCount('exit'), 0)
})

for (const kind of ['unsupported', 'error']) test(`${kind} receipt is immediate; null commit remains visible to status`, t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, commit: null, kind })
  t.after(receipt.remove)
  assert.equal(f.read().commit, null)
  assert.deepEqual(readStateLockWaiting(f.dir), { pid: process.pid, kind, since: new Date(f.now).toISOString() })
  f.lifecycle.emit('exit')
  t.mock.timers.tick(60000)
  assert.equal(fs.existsSync(f.file), false)
})

test('kind change before the first contended receipt cancels its delay; removal prevents later writes', t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, kind: 'contended' })
  receipt.update('unsupported')
  assert.equal(f.read().kind, 'unsupported')
  receipt.remove()
  receipt.update('error')
  t.mock.timers.tick(60000)
  assert.equal(fs.existsSync(f.file), false)
  assert.equal(f.lifecycle.listenerCount('exit'), 0)
})

test('start sweeps only receipts whose filename PID is proven dead', t => {
  const f = fixture(t)
  for (const name of ['state-lock-waiting.123.json', 'state-lock-waiting.124.json', 'state-lock-waiting.125.json', 'state-lock-waiting.bad.json']) fs.writeFileSync(join(f.dir, name), '{}')
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error', probe: pid => pid === 123 ? 'dead' : pid === 124 ? 'unverified' : 'alive' })
  t.after(receipt.remove)
  assert.equal(fs.existsSync(join(f.dir, 'state-lock-waiting.123.json')), false)
  for (const name of ['state-lock-waiting.124.json', 'state-lock-waiting.125.json', 'state-lock-waiting.bad.json']) assert.equal(fs.existsSync(join(f.dir, name)), true)
})

test('write failures log once, keep refreshing and never stop the wait', t => {
  const f = fixture(t)
  let calls = 0
  const logs = []
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error', files: { ...fs, openSync() { calls++; throw new Error('unwritable') } }, log: { warn: m => logs.push(m) } })
  t.after(receipt.remove)
  t.mock.timers.tick(30000)
  receipt.update('unsupported')
  assert.equal(calls, 3)
  assert.equal(logs.length, 1)
})

for (const bad of ['dead', 'stale', 'future', 'future-start', 'order', 'pid', 'commit', 'kind', 'date', 'instance', 'json', 'oversized', 'directory']) test(`reader ignores ${bad} receipts`, t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error' })
  t.after(receipt.remove)
  const r = f.read()
  if (bad === 'stale') r.updatedAt = r.startedAt = new Date(f.now - 90000).toISOString()
  if (bad === 'future') r.updatedAt = new Date(f.now + 1).toISOString()
  if (bad === 'future-start') r.startedAt = new Date(f.now + 1).toISOString()
  if (bad === 'order') r.updatedAt = new Date(f.now - 1).toISOString()
  if (bad === 'pid') r.pid++
  if (bad === 'commit') r.commit = 'bad'
  if (bad === 'kind') r.kind = 'bad'
  if (bad === 'date') r.startedAt = '2027-01-01'
  if (bad === 'instance') r.instance = ''
  fs.writeFileSync(f.file, bad === 'json' ? '{' : bad === 'oversized' ? JSON.stringify(r) + ' '.repeat(4097) : JSON.stringify(r))
  if (bad === 'directory') { fs.unlinkSync(f.file); fs.mkdirSync(f.file) }
  const probe = () => bad === 'dead' ? 'dead' : 'alive'
  assert.equal(readStateLockWaiting(f.dir, { probe }), null)
})

test('reader refuses a symlink to an otherwise valid receipt', t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error' })
  t.after(receipt.remove)
  const target = join(f.dir, 'target.json')
  fs.renameSync(f.file, target)
  fs.symlinkSync(target, f.file)
  assert.equal(readStateLockWaiting(f.dir), null)
})

test('reader accepts a receipt just younger than ninety seconds and a missing directory', t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error' })
  t.after(receipt.remove)
  assert.equal(readStateLockWaiting(f.dir, { now: f.now + 89999 }).kind, 'error')
  assert.equal(readStateLockWaiting(join(f.dir, 'missing')), null)
})

test('real process exit removes its receipt', t => {
  const f = fixture(t)
  const module = new URL('../src/state-lock-receipt.js', import.meta.url).href
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createStateLockReceipt } from ${JSON.stringify(module)}
    import { existsSync } from 'node:fs'
    const [dir] = process.argv.slice(1)
    createStateLockReceipt({dir, kind:'error'})
    if (!existsSync(dir + '/state-lock-waiting.' + process.pid + '.json')) process.exit(2)
    process.exit(0)
  `, f.dir], { encoding: 'utf8', timeout: 5000, env: { ...process.env, HOME: f.dir, USERPROFILE: f.dir, CHROXY_CONFIG_DIR: f.dir } })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(fs.readdirSync(f.dir), [])
})

test('reader retains a waiter when the PID probe is denied', t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error' })
  t.after(receipt.remove)
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
  assert.deepEqual(readStateLockWaiting(f.dir), { pid: process.pid, kind: 'error', since: new Date(f.now).toISOString() })
})

test('reader prefers contended receipts, then the lowest numeric PID regardless of directory order', t => {
  const f = fixture(t)
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error' })
  t.after(receipt.remove)
  const record = f.read()
  const names = []
  for (const [pid, kind] of [[9, 'error'], [100, 'contended'], [20, 'contended'], [3, 'unsupported']]) {
    const name = `state-lock-waiting.${pid}.json`
    names.push(name)
    fs.writeFileSync(join(f.dir, name), JSON.stringify({ ...record, pid, kind }))
  }
  for (const order of [names, names.toReversed()]) {
    const deps = { probe: () => 'alive', files: { ...fs, readdirSync: () => order } }
    assert.equal(readStateLockWaiting(f.dir, deps).pid, 20)
    fs.writeFileSync(join(f.dir, names[1]), JSON.stringify({ ...record, pid: 100, kind: 'error' }))
    fs.writeFileSync(join(f.dir, names[2]), JSON.stringify({ ...record, pid: 20, kind: 'error' }))
    assert.equal(readStateLockWaiting(f.dir, deps).pid, 3)
    for (const pid of [100, 20]) fs.writeFileSync(join(f.dir, `state-lock-waiting.${pid}.json`), JSON.stringify({ ...record, pid, kind: 'contended' }))
  }
})

test('writer sweeps only exact atomic temporary names belonging to proven dead PIDs', t => {
  const f = fixture(t)
  const dead = ['state-lock-waiting.123.json', 'state-lock-waiting.123.json.tmp-0123456789abcdef']
  const kept = [
    'state-lock-waiting.124.json.tmp-0123456789abcdef', 'state-lock-waiting.125.json.tmp-0123456789abcdef',
    'state-lock-waiting.0123.json.tmp-0123456789abcdef', 'state-lock-waiting.0.json.tmp-0123456789abcdef',
    'state-lock-waiting.9007199254740992.json.tmp-0123456789abcdef',
    'state-lock-waiting.123.json.tmp-0123456789abcde', 'state-lock-waiting.123.json.tmp-0123456789abcdef0',
    'state-lock-waiting.123.json.tmp-0123456789abcdeg', 'state-lock-waiting.123.json.tmp-ABCDEF0123456789',
    'state-lock-waiting.123.json.tmp-0123456789abcdef.bak', 'other.123.json.tmp-0123456789abcdef',
  ]
  for (const name of [...dead, ...kept]) fs.writeFileSync(join(f.dir, name), '{}')
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error', probe: pid => pid === 123 ? 'dead' : pid === 124 ? 'unverified' : 'alive' })
  t.after(receipt.remove)
  for (const name of dead) assert.equal(fs.existsSync(join(f.dir, name)), false, name)
  for (const name of kept) assert.equal(fs.existsSync(join(f.dir, name)), true, name)
})

for (const action of ['refresh', 'kind change']) test(`backward clock on ${action} lowers the receipt start and keeps it lowered`, t => {
  const f = fixture(t)
  let time = f.now, refresh
  const receipt = createStateLockReceipt({ ...f.options, kind: 'error', now: () => time,
    setRefresh: fn => { refresh = fn }, clearRefresh: () => {} })
  t.after(receipt.remove)
  const initial = f.read()
  time -= 60000
  if (action === 'refresh') refresh()
  else receipt.update('unsupported')
  const adjusted = f.read()
  assert.equal(adjusted.startedAt, new Date(time).toISOString())
  assert.equal(adjusted.updatedAt, adjusted.startedAt)
  assert.equal(adjusted.instance, initial.instance)
  assert.ok(readStateLockWaiting(f.dir, { now: time }))
  time += 30000
  refresh()
  assert.equal(f.read().startedAt, adjusted.startedAt)
  assert.equal(f.read().updatedAt, new Date(time).toISOString())
  assert.ok(readStateLockWaiting(f.dir, { now: time }))
})
