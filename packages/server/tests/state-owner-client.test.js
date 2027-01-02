import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireStateOwner, StateLockRefusal } from '../src/state-owner.js'
import { SessionStatePersistence } from '../src/session-state-persistence.js'

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

function fakeClock() {
  let now = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const timer = { at: now + ms, fn, unrefs: 0, unref() { this.unrefs++ } }
      timers.set(timer, timer)
      return timer
    },
    clearTimeout(timer) { timers.delete(timer) },
    async advance(ms) {
      const end = now + ms
      for (;;) {
        const next = [...timers.values()].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!next) break
        now = next.at
        timers.delete(next)
        next.fn()
        await flush()
        await new Promise(setImmediate)
      }
      now = end
      await flush()
    },
    timers,
    setNow(value) { now = value },
  }
}

function childFake() {
  const child = new EventEmitter()
  const handle = () => ({ refs: 0, unrefs: 0, ref() { this.refs++ }, unref() { this.unrefs++ } })
  Object.assign(child, handle(), { pid: 12345, connected: true, sent: [], kills: [], channel: handle(), stderr: Object.assign(new EventEmitter(), handle()) })
  child.send = (message, callback) => { child.sent.push(message); callback?.() }
  child.kill = signal => { child.kills.push(signal); return true }
  child.disconnect = () => { child.connected = false; child.emit('disconnect'); child.emit('exit', 0) }
  child.held = (fields = {}) => child.emit('message', { op: 'held', version: 1, supported: true, reason: 'test local filesystem', ...fields })
  child.ack = (seq, fields = {}) => child.emit('message', { op: 'ack', seq, result: 'published', durabilityUnconfirmed: null, ...fields })
  return child
}

function harness(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'state-owner-client-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const clock = fakeClock()
  const children = []
  const waiting = []
  const acquire = acquireStateOwner({
    dir, _nodeArgs: [], _now: clock.now, _setTimeout: clock.setTimeout, _clearTimeout: clock.clearTimeout,
    log: { warn() {}, error() {} }, onWaiting: item => waiting.push(item),
    _spawn: (...args) => { const child = childFake(); child.spawnArgs = args; children.push(child); return child },
    ...options,
  })
  return { dir, clock, children, waiting, acquire, child: children[0] }
}

async function acquired(t) {
  const h = harness(t)
  h.child.held()
  h.owner = await h.acquire
  return h
}

test('acquisition references child and channel, idle unreferences both and stderr', async t => {
  const h = harness(t)
  assert.equal(h.child.refs, 1)
  assert.equal(h.child.channel.refs, 1)
  assert.equal(h.child.stderr.unrefs, 1)
  h.child.held()
  const owner = await h.acquire
  assert.equal(h.child.unrefs, 1)
  assert.equal(h.child.channel.unrefs, 1)
  const write = owner.writer({ seq: 1, durable: true, bytes: 'x' })
  assert.equal(h.child.refs, 2)
  assert.equal(h.child.channel.refs, 2)
  assert.equal([...h.clock.timers.values()][0].unrefs, 1)
  h.child.ack(1)
  assert.equal((await write).result, 'published')
  assert.equal(h.child.unrefs, 2)
  assert.equal(h.child.channel.unrefs, 2)
  await owner.close()
})

test('silent acquisition kills at seven seconds and rejects after at most two more', async t => {
  const warnings = []
  const h = harness(t, { log: { warn: line => warnings.push(line) } })
  const channel = h.child.channel
  h.child.disconnect = () => { h.child.connected = false; delete h.child.channel }
  let error
  const finished = h.acquire.catch(value => { error = value })
  await h.clock.advance(6999)
  assert.equal(h.child.kills.length, 0)
  await h.clock.advance(1)
  assert.deepEqual(h.child.kills, ['SIGKILL'])
  assert.equal(error, undefined)
  await h.clock.advance(1999)
  assert.equal(error, undefined)
  await h.clock.advance(1)
  assert.ok(error, 'acquisition must finish within its bounded kill wait')
  await finished
  assert.ok(error instanceof StateLockRefusal)
  assert.equal(error.exitCode, 74)
  assert.ok(error.detail.includes('7 seconds'))
  assert.equal(h.clock.timers.size, 0)
  assert.equal(h.child.connected, false)
  assert.ok(h.child.unrefs > 0, 'unreaped child must not retain the parent')
  assert.ok(channel.unrefs > 0, 'unreaped IPC must not retain the parent')
  assert.ok(h.child.stderr.unrefs >= 2, 'unreaped stderr must not retain the parent')
  assert.deepEqual(warnings, ['state-keeper: helper was not reaped after SIGKILL'])
})

test('wrong held version and supported value refuse and reap before returning', async t => {
  for (const fields of [{ version: 2 }, { supported: 'yes' }]) {
    const h = harness(t)
    const result = h.acquire.catch(error => error)
    h.child.held(fields)
    assert.deepEqual(h.child.kills, ['SIGKILL'])
    h.child.emit('exit', 0)
    const error = await result
    assert.equal(error.kind, 'error')
    assert.ok(error.detail.includes('protocol'))
    assert.equal(h.clock.timers.size, 0)
  }
})

test('send callback failures and synchronous throws settle writes without losing the owner', async t => {
  const h = await acquired(t)
  for (const throwing of [false, true]) {
    h.child.send = (_message, callback) => {
      if (throwing) throw new Error('send failed')
      callback(new Error('send failed'))
    }
    let answer
    const write = h.owner.writer({ seq: throwing ? 2 : 1, durable: true, bytes: 'x' }).then(ack => { answer = ack })
    await flush()
    assert.ok(answer, 'send failure must settle the request')
    await write
    assert.equal(answer.error, 'send-failed')
    assert.equal(h.owner.status().lost, false)
    assert.equal(h.clock.timers.size, 0)
  }
  await h.owner.close()
})

test('loss sets status before callbacks, settles all waiters once and never starts another keeper', async t => {
  const h = await acquired(t)
  let losses = 0
  const callbackStatuses = []
  h.owner.onLost(() => {
    losses++
    callbackStatuses.push(h.owner.status())
  })
  const first = h.owner.writer({ seq: 1, durable: true, bytes: 'a' }).then(ack => {
    assert.equal(h.owner.status().lost, true)
    return ack
  })
  const second = h.owner.writer({ seq: 2, durable: true, bytes: 'b' })
  h.child.emit('message', { op: 'lost', reason: 'test loss' })
  h.child.emit('disconnect')
  h.child.emit('exit', 1)
  h.child.emit('message', { op: 'lost', reason: 'again' })
  assert.equal((await first).error, 'owner-lost')
  assert.equal((await second).error, 'owner-lost')
  assert.equal(losses, 1)
  assert.equal(callbackStatuses[0].lost, true, 'lost flag must precede loss callbacks')
  assert.equal(callbackStatuses[0].held, false)
  let lateReason
  h.owner.onLost(reason => { lateReason = reason })
  assert.equal(lateReason, 'test loss')
  let refused
  const afterLoss = h.owner.writer({ seq: 3, bytes: 'c' }).then(ack => { refused = ack })
  await flush()
  assert.ok(refused, 'lost owner must refuse a later write immediately')
  await afterLoss
  assert.equal(refused.error, 'owner-lost')
  assert.equal(h.children.length, 1)
  assert.equal(h.child.sent.length, 2)
  assert.equal(h.clock.timers.size, 0)
})

test('acks match strict sequence and discard identities travel as decimal strings', async t => {
  const h = await acquired(t)
  let settled = false
  const write = h.owner.writer({ seq: 1, durable: true, bytes: 'x' }).then(ack => { settled = true; return ack })
  h.child.ack(999)
  await flush()
  assert.equal(settled, false)
  h.child.ack('1')
  await flush()
  assert.equal(settled, false, 'string sequence must not match numeric sequence')
  h.child.ack(1)
  assert.equal((await write).seq, 1)
  const identity = { dev: 12n, ino: 9007199254740993n, size: 20n, mtimeNs: 1234567890123456789n }
  const discarded = h.owner.discardCorruptMain(identity)
  const message = h.child.sent.at(-1)
  assert.equal(message.op, 'discardCorruptMain')
  for (const key of Object.keys(identity)) assert.equal(message[key], String(identity[key]))
  h.child.emit('message', { op: 'ack', id: message.id, result: 'published' })
  assert.equal((await discarded).result, 'published')
  await h.owner.close()
})

test('wait mode reports refusal, waits thirty seconds then retries once', async t => {
  const h = harness(t, { mode: 'wait' })
  h.child.emit('message', { op: 'refused', kind: 'error', detail: 'test open failure' })
  h.child.emit('exit', 1)
  await flush()
  assert.deepEqual(h.waiting, [{ kind: 'error', detail: 'test open failure' }])
  await h.clock.advance(29999)
  assert.equal(h.children.length, 1)
  await h.clock.advance(1)
  assert.equal(h.children.length, 2)
  h.children[1].held()
  const owner = await h.acquire
  await owner.close()
})

test('waiting pulses keep acquisition alive until held', async t => {
  const h = harness(t, { mode: 'wait' })
  h.child.emit('message', { op: 'waiting', kind: 'contended', detail: 'busy' })
  for (let i = 0; i < 8; i++) {
    await h.clock.advance(30000)
    h.child.emit('message', { op: 'waiting', kind: 'contended', detail: 'busy' })
  }
  assert.deepEqual(h.child.kills, [])
  assert.equal(h.children.length, 1)
  assert.equal(h.waiting.length, 9)
  assert.ok(h.waiting.every(item => item.kind === 'contended' && item.detail === 'busy'))
  h.child.held()
  await (await h.acquire).close()
})

test('unanswered write becomes owner-lost at monotonic 120 seconds', async t => {
  const h = await acquired(t)
  let settled = false
  const pending = h.owner.writer({ seq: 1, bytes: 'x' }).then(ack => { settled = true; return ack })
  await h.clock.advance(119999)
  assert.equal(settled, false)
  assert.equal(h.owner.status().lost, false)
  await h.clock.advance(1)
  assert.equal(settled, true, '120-second deadline must settle pending writes')
  assert.equal((await pending).error, 'owner-lost')
  assert.deepEqual(h.child.kills, ['SIGKILL'])
  assert.equal(h.owner.status().lost, true)
})

test('an early acknowledgement tick rearms within the monotonic remainder', async t => {
  const h = await acquired(t)
  const pending = h.owner.writer({ seq: 1, bytes: 'x' })
  const timer = [...h.clock.timers.values()][0]
  h.clock.clearTimeout(timer)
  h.clock.setNow(10000)
  timer.fn()
  assert.equal(h.owner.status().lost, false)
  const rearmed = [...h.clock.timers.values()][0]
  assert.equal(rearmed.at, 11000)
  assert.equal(rearmed.unrefs, 1)
  h.child.ack(1)
  await pending
  await h.owner.close()
})

test('B1 durable callers share a pending owner write and thirty-second unconfirmed retains slot', async t => {
  const h = await acquired(t)
  const persistence = new SessionStatePersistence({
    stateFilePath: join(h.dir, 'session-state.json'), writer: h.owner.writer,
    now: h.clock.now, setTimeoutFn: h.clock.setTimeout, clearTimeoutFn: h.clock.clearTimeout,
  })
  const first = persistence.serializeState({ sessions: [], value: 'first' }, { durable: true })
  const second = persistence.serializeState({ sessions: [], value: 'second' }, { durable: true })
  const third = persistence.serializeState({ sessions: [], value: 'third' }, { durable: true })
  assert.equal(h.child.sent.length, 1)
  await h.clock.advance(30000)
  for (const snapshot of [first, second, third]) assert.equal((await snapshot.done).result, 'unconfirmed')
  assert.equal(h.child.sent.length, 1, 'unconfirmed must retain the active writer slot')
  assert.ok(persistence._inFlight)
  h.child.ack(1)
  await flush()
  assert.equal(h.child.sent.length, 2)
  const next = h.child.sent[1]
  assert.equal(next.seq, 3)
  assert.equal(next.durable, true)
  assert.equal(JSON.parse(Buffer.from(next.bytes).toString()).value, 'third')
  h.child.ack(3)
  await persistence.whenIdle()
  assert.equal(persistence._inFlight, null)
  await h.owner.close()
})

test('B1 durable pending callers receive the single latest publication acknowledgement', async t => {
  const h = await acquired(t)
  const persistence = new SessionStatePersistence({
    stateFilePath: join(h.dir, 'session-state.json'), writer: h.owner.writer,
    now: h.clock.now, setTimeoutFn: h.clock.setTimeout, clearTimeoutFn: h.clock.clearTimeout,
  })
  const first = persistence.serializeState({ sessions: [], value: 'first' }, { durable: true })
  const second = persistence.serializeState({ sessions: [], value: 'second' }, { durable: true })
  const third = persistence.serializeState({ sessions: [], value: 'third' }, { durable: false })
  h.child.ack(1)
  assert.equal((await first.done).result, 'published')
  await flush()
  assert.equal(h.child.sent.length, 2)
  assert.equal(h.child.sent[1].seq, 3)
  assert.equal(h.child.sent[1].durable, true, 'coalesced durable waiter must retain durable publication')
  h.child.ack(3)
  for (const state of [second, third]) {
    const ack = await state.done
    assert.equal(ack.result, 'published')
    assert.equal(ack.seq, 3)
  }
  await persistence.whenIdle()
  await h.owner.close()
})

test('close rejects work arriving during drain and completes the accepted write', async t => {
  const h = await acquired(t)
  const accepted = h.owner.writer({ seq: 1, durable: true, bytes: 'accepted' })
  const close = h.owner.close()
  assert.equal(h.owner.close(), close, 'concurrent close must share its completion')
  let refused
  h.owner.writer({ seq: 2, durable: true, bytes: 'late' }).then(ack => { refused = ack })
  await flush()
  assert.ok(refused, 'closing must reject new work synchronously')
  assert.equal(refused.error, 'owner-lost')
  assert.equal(h.child.sent.length, 1)
  assert.equal(h.child.connected, true, 'accepted write must finish before disconnect')
  h.child.ack(1)
  assert.equal((await accepted).result, 'published')
  await close
  assert.equal(h.child.connected, false)
  assert.equal(h.clock.timers.size, 0)
})

test('keeper loss during close drain settles accepted work and completes close', async t => {
  const h = await acquired(t)
  let answer
  const write = h.owner.writer({ seq: 1, durable: true, bytes: 'accepted' }).then(ack => { answer = ack })
  let closed = false
  const close = h.owner.close().then(() => { closed = true })
  h.child.emit('message', { op: 'lost', reason: 'during-drain' })
  h.child.emit('exit', 1)
  await flush()
  assert.ok(answer, 'loss must settle pending work even when close is draining')
  assert.equal(answer.error, 'owner-lost')
  assert.equal(h.owner.status().lost, true)
  assert.equal(closed, true)
  await write
  await close
  assert.equal(h.clock.timers.size, 0)
})

test('close without an exit event kills at two seconds and unreferences by four seconds', async t => {
  const h = await acquired(t)
  h.child.disconnect = () => { h.child.connected = false; h.child.emit('disconnect') }
  const priorChildUnrefs = h.child.unrefs
  const priorChannelUnrefs = h.child.channel.unrefs
  let closed = false
  const close = h.owner.close().then(() => { closed = true })
  await flush()
  await h.clock.advance(1999)
  assert.equal(closed, false)
  assert.deepEqual(h.child.kills, [])
  await h.clock.advance(1)
  assert.deepEqual(h.child.kills, ['SIGKILL'])
  assert.equal(closed, false)
  await h.clock.advance(1999)
  assert.equal(closed, false)
  await h.clock.advance(1)
  assert.equal(closed, true, 'close must finish after its bounded post-kill wait')
  await close
  assert.ok(h.child.unrefs > priorChildUnrefs)
  assert.ok(h.child.channel.unrefs > priorChannelUnrefs)
  assert.equal(h.clock.timers.size, 0)
})

test('held folder support logs once for unverified or network folders and remains held', async t => {
  for (const supported of [true, 'unverified', false]) {
    const info = []
    const warnings = []
    const h = harness(t, { log: { info: line => info.push(line), warn: line => warnings.push(line), error() {} } })
    h.child.held({ supported, reason: 'recorded folder class' })
    const owner = await h.acquire
    h.child.held({ supported, reason: 'repeated held message' })
    assert.deepEqual(info, supported === 'unverified' ? ['Data folder lock support is unverified: recorded folder class'] : [])
    assert.deepEqual(warnings, supported === false ? ["This data folder is on a network drive, where Chroxy can't reliably stop a second server. Run only one Chroxy server on it."] : [])
    assert.equal(owner.status().held, true)
    assert.equal(owner.status().supported, supported)
    assert.equal(owner.status().reason, 'recorded folder class')
    await owner.close()
  }
})


test('a long timer gap grants a fresh acknowledgement period and consumes a waiting ack', async t => {
  for (const gap of [60000, 119500, 121000, 300000]) for (const answerWaiting of [false, true]) {
    const h = await acquired(t)
    const pending = h.owner.writer({ seq: 1, bytes: 'after sleep' })
    const timer = [...h.clock.timers.values()][0]
    h.clock.clearTimeout(timer)
    h.clock.setNow(gap)
    timer.fn()
    if (answerWaiting) h.child.ack(1)
    await new Promise(setImmediate)
    assert.equal(h.owner.status().lost, false, 'sleep must not look like a lost keeper')
    assert.deepEqual(h.child.kills, [])
    if (answerWaiting) {
      assert.equal((await pending).result, 'published')
      assert.equal(h.clock.timers.size, 0)
    } else {
      await h.clock.advance(119999)
      assert.equal(h.owner.status().lost, false)
      await h.clock.advance(1)
      assert.equal((await pending).error, 'owner-lost')
      assert.equal(h.owner.status().lost, true)
      h.child.emit('exit', 0)
    }
    await h.owner.close()
  }
})

test('repeated pauses cannot keep a stuck keeper alive', async t => {
  // Each cycle runs for `counted` ms and then pauses for six seconds.
  const stall = async (h, counted, cycles) => {
    for (let i = 0; i < cycles && h.child.kills.length === 0; i++) {
      await h.clock.advance(counted)
      const timer = [...h.clock.timers.values()][0]
      if (!timer || h.child.kills.length) break
      h.clock.clearTimeout(timer)
      h.clock.setNow(h.clock.now() + 6000)
      timer.fn()
      await new Promise(setImmediate)
    }
  }
  for (const counted of [0, 6000]) {
    const h = harness(t)
    h.child.kill = signal => { h.child.kills.push(signal); h.child.emit('exit', 1) }
    const refused = assert.rejects(h.acquire, error => error.kind === 'error')
    await stall(h, counted, 10)
    assert.deepEqual(h.child.kills, ['SIGKILL'], 'acquisition')
    await refused
  }
  for (const counted of [0, 119000]) {
    const h = await acquired(t)
    const pending = h.owner.writer({ seq: 1, bytes: 'x' })
    await stall(h, counted, 130)
    assert.deepEqual(h.child.kills, ['SIGKILL'], 'write')
    assert.equal((await pending).error, 'owner-lost')
    h.child.emit('exit', 0)
    await h.owner.close()
  }
})

test('an ack waiting in the deadline turn is read before declaring the keeper lost', async t => {
  const h = await acquired(t)
  const pending = h.owner.writer({ seq: 1, bytes: 'x' })
  await h.clock.advance(119000)
  const timer = [...h.clock.timers.values()][0]
  h.clock.clearTimeout(timer)
  h.clock.setNow(120000)
  timer.fn()
  h.child.ack(1)
  await new Promise(setImmediate)
  assert.equal((await pending).result, 'published')
  assert.equal(h.owner.status().lost, false)
  assert.deepEqual(h.child.kills, [])
  await h.owner.close()
})

test('acquisition reads a queued answer before its deadline and resets after a pause', async t => {
  for (const mode of ['once', 'wait']) for (const paused of [false, true]) {
    const h = harness(t, { mode })
    if (!paused) await h.clock.advance(6000)
    const timer = [...h.clock.timers.values()][0]
    h.clock.clearTimeout(timer)
    h.clock.setNow(paused ? 7500 : 7000)
    timer.fn()
    if (paused) {
      await new Promise(setImmediate)
      assert.deepEqual(h.child.kills, [], 'a delayed timer must grant a fresh period')
      await h.clock.advance(6999)
      assert.deepEqual(h.child.kills, [])
    }
    h.child.held()
    await new Promise(setImmediate)
    assert.deepEqual(h.child.kills, [], 'a queued answer must settle before the timeout')
    const owner = await h.acquire
    assert.equal(owner.status().held, true)
    assert.deepEqual(h.child.kills, [])
    assert.equal(h.clock.timers.size, 0)
    await owner.close()
  }
})

test('a waiting keeper that stops answering is replaced after 120 counted seconds', async t => {
  const warnings = []
  const h = harness(t, { mode: 'wait', log: { warn: line => warnings.push(line) } })
  h.child.kill = signal => { h.child.kills.push(signal); h.child.emit('exit', 1) }
  h.child.emit('message', { op: 'waiting', kind: 'contended' })
  await h.clock.advance(119999)
  assert.deepEqual(h.child.kills, [])
  await h.clock.advance(1)
  assert.deepEqual(h.child.kills, ['SIGKILL'])
  assert.deepEqual(warnings, ['state-keeper: waiting helper stopped answering; restarting it'])
  assert.equal(h.waiting.at(-1).kind, 'error')
  await h.clock.advance(30000)
  assert.equal(h.children.length, 2, 'waiting must resume with a new keeper')
  h.children[1].held()
  await (await h.acquire).close()
  assert.equal(h.clock.timers.size, 0)
})

test('waiting deadlines ignore pauses and read a pulse queued at the deadline', async t => {
  for (const gap of [60000, 119500, 121000]) {
    const h = harness(t, { mode: 'wait' })
    h.child.emit('message', { op: 'waiting', kind: 'contended' })
    const timer = [...h.clock.timers.values()][0]
    h.clock.clearTimeout(timer)
    h.clock.setNow(gap)
    timer.fn()
    await h.clock.advance(119000)
    const last = [...h.clock.timers.values()][0]
    h.clock.clearTimeout(last)
    h.clock.setNow(h.clock.now() + 1000)
    last.fn()
    h.child.emit('message', { op: 'waiting', kind: 'contended' })
    await new Promise(setImmediate)
    assert.deepEqual(h.child.kills, [], 'a pause or pending pulse must not kill the keeper')
    h.child.held()
    await (await h.acquire).close()
    assert.equal(h.clock.timers.size, 0)
  }
})

test('a failed spawn with no pid refuses immediately without a kill wait or warning', async t => {
  const warnings = []
  const h = harness(t, { log: { warn: line => warnings.push(line) } })
  delete h.child.pid
  let refusal
  const result = h.acquire.catch(error => { refusal = error })
  h.child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }))
  await flush()
  assert.ok(refusal instanceof StateLockRefusal, 'spawn failure must finish without advancing time')
  await result
  assert.equal(refusal.kind, 'error')
  assert.equal(refusal.detail, 'ENOENT')
  assert.equal(refusal.exitCode, 74)
  assert.deepEqual(h.child.kills, [])
  assert.deepEqual(warnings, [])
  assert.equal(h.clock.timers.size, 0)
})

test('folder creation errors retry in wait mode and once refuses immediately', async t => {
  for (const mode of ['once', 'wait']) {
    const base = mkdtempSync(join(tmpdir(), 'state-owner-folder-'))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const blocked = join(base, 'blocked')
    writeFileSync(blocked, 'not a folder')
    const h = harness(t, { dir: join(blocked, 'data'), mode })
    if (mode === 'once') {
      assert.equal(h.children.length, 0, 'a bad folder must refuse before spawning')
      await assert.rejects(h.acquire, error => error.kind === 'error')
      assert.equal(h.children.length, 0)
      continue
    }
    assert.equal(h.waiting[0].kind, 'error')
    rmSync(blocked)
    await h.clock.advance(30000)
    assert.equal(h.children.length, 1)
    assert.equal(existsSync(join(blocked, 'data')), true)
    h.children[0].held()
    await (await h.acquire).close()
  }
})

test('a folder deleted between wait retries is recreated', async t => {
  const h = harness(t, { mode: 'wait' })
  h.child.emit('message', { op: 'refused', kind: 'error', detail: 'folder removed' })
  h.child.emit('exit', 1)
  await flush()
  rmSync(h.dir, { recursive: true })
  await h.clock.advance(30000)
  assert.equal(existsSync(h.dir), true, 'retry must recreate its cwd before spawning')
  assert.equal(h.children.length, 2)
  h.children[1].held()
  await (await h.acquire).close()
})
