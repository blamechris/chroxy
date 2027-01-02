import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, promises as fsPromises } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStatePersistence } from '../src/session-state-persistence.js'
import { createStateFileWriter } from '../src/state-file-writer.js'

const state = (value) => ({ sessions: [{ value }] })
const barrier = () => {
  let resolve
  const promise = new Promise((answer) => { resolve = answer })
  return { promise, resolve }
}
const ack = (request) => ({ seq: request.seq, result: 'published', durabilityUnconfirmed: null })

function heldWriter() {
  const requests = []
  const gates = []
  return {
    requests, gates,
    writer(request) {
      requests.push(request)
      const gate = barrier()
      gates.push(gate)
      return gate.promise
    },
    release(index) { gates[index].resolve(ack(requests[index])) },
  }
}

describe('acknowledged state write queue', { timeout: 5000 }, () => {
  it('publishes synchronously by default and keeps done out of the JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-queue-'))
    try {
      const file = join(dir, 'state.json')
      const persistence = new SessionStatePersistence({ stateFilePath: file })
      const snapshot = state(1)
      assert.equal(persistence.serializeState(snapshot), snapshot)
      assert.equal(JSON.parse(readFileSync(file)).sessions[0].value, 1)
      assert.equal(Object.keys(snapshot).includes('done'), false)
      assert.equal((await snapshot.done).result, 'published')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('publishes final bytes before returning while an older async write is held', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-final-'))
    const gate = barrier()
    let earlier
    let persistence
    try {
      const file = join(dir, 'state.json')
      persistence = new SessionStatePersistence({ stateFilePath: file, asyncWriteOptions: { _fs: {
        ...fsPromises,
        async writeFile(...args) { await gate.promise; return fsPromises.writeFile(...args) },
      } } })
      earlier = persistence.writeStateAsync(state('old'))
      const final = persistence.serializeState(state('final'), { durable: true, final: true })
      assert.equal(JSON.parse(readFileSync(file)).sessions[0].value, 'final')
      assert.equal((await final.done).result, 'published')
      gate.resolve()
      assert.equal((await earlier).written, false)
      await persistence.whenIdle()
      assert.equal(JSON.parse(readFileSync(file)).sessions[0].value, 'final')
    } finally {
      gate.resolve()
      await earlier
      await persistence?.whenIdle()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the old async slot occupied after a synchronous write overtakes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-slot-'))
    const gate = barrier()
    let writes = 0
    const persistence = new SessionStatePersistence({ stateFilePath: join(dir, 'state.json'), asyncWriteOptions: { _fs: {
      ...fsPromises,
      async writeFile(...args) { writes++; await gate.promise; return fsPromises.writeFile(...args) },
    } } })
    const earlier = persistence.writeStateAsync(state('old'))
    try {
      persistence.serializeState(state('sync'))
      const later = persistence.writeStateAsync(state('new'))
      assert.equal(writes, 1, 'two async writes must never share the async temp')
      gate.resolve()
      assert.equal((await earlier).written, false)
      assert.equal((await later).written, true)
      await persistence.whenIdle()
      assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'))).sessions[0].value, 'new')
    } finally {
      gate.resolve()
      await earlier
      await persistence.whenIdle()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('logs and schedules retry after an ignored async done rejects', async (t) => {
    const gate = barrier()
    const errors = []
    const infos = []
    t.mock.method(console, 'error', (line) => errors.push(line))
    t.mock.method(console, 'log', (line) => infos.push(line))
    let calls = 0
    const persistence = new SessionStatePersistence({ writer: (request) => {
      calls++
      return calls === 1 ? gate.promise.then(() => { throw new Error('barrier write failed') }) : ack(request)
    } })
    const retries = []
    t.mock.method(persistence, 'schedulePersist', (fn) => retries.push(fn))
    const retry = () => persistence.serializeState(state('retried'))
    persistence.persistNow(retry)
    gate.resolve()
    await persistence.whenIdle()
    assert.equal(errors.some((line) => line.includes('barrier write failed')), true)
    assert.deepEqual(retries, [retry])
    retries[0]()
    await persistence.whenIdle()
    assert.equal(calls, 2)
    assert.equal(infos.some((line) => /Serialized 1 session\(s\).*bytes, .*ms, sync/.test(line)), true)
  })

  it('coalesces pending work, rebuilds when sent and inherits every durability request', async () => {
    const held = heldWriter()
    const persistence = new SessionStatePersistence({ writer: held.writer })
    const first = persistence.serializeState(state(1))
    let current = 2
    let rebuilds = 0
    const rebuild = () => { rebuilds++; return state(current) }
    const second = persistence.serializeState(state(2), { durable: true, rebuild })
    const third = persistence.serializeState(state(3), { rebuild })
    current = 4
    assert.equal(held.requests.length, 1)
    assert.equal(rebuilds, 0)
    assert.equal(persistence._pending.bytes, undefined, 'pending metadata holds no serialized payload')
    assert.equal(persistence._pending.waiters.length, 2)
    held.release(0)
    await first.done
    assert.equal(held.requests.length, 2)
    assert.equal(rebuilds, 1)
    assert.equal(held.requests[1].durable, true)
    assert.equal(JSON.parse(held.requests[1].bytes).sessions[0].value, 4)
    held.release(1)
    assert.equal((await second.done).result, 'published')
    assert.equal((await third.done).result, 'published')
    await persistence.whenIdle()
    assert.equal(held.requests.length, 2)
  })

  it('refuses lower and equal sequences in both the queue and writer', async () => {
    const requests = []
    const persistence = new SessionStatePersistence({ writer: (request) => { requests.push(request); return ack(request) } })
    await persistence.serializeState(state(2), { seq: 2 }).done
    assert.equal((await persistence.serializeState(state(1), { seq: 1 }).done).result, 'superseded')
    assert.equal((await persistence.serializeState(state(2), { seq: 2 }).done).result, 'superseded')
    assert.equal(requests.length, 1)
    const dir = mkdtempSync(join(tmpdir(), 'state-seq-'))
    try {
      const file = join(dir, 'state.json')
      const writer = createStateFileWriter({ stateFilePath: file, stampAcl: () => {} })
      assert.equal(writer({ seq: 2, bytes: 'new' }).result, 'published')
      assert.equal(writer({ seq: 1, bytes: 'old' }).result, 'superseded')
      assert.equal(writer({ seq: 2, bytes: 'old' }).result, 'superseded')
      assert.equal(readFileSync(file, 'utf8'), 'new')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('expires only the caller and keeps the transport slot occupied until a late ack', async () => {
    let now = 0
    const timers = []
    const held = heldWriter()
    const persistence = new SessionStatePersistence({
      writer: held.writer, now: () => now, ackTimeoutMs: 30_000,
      setTimeoutFn: (callback) => { timers.push(callback); return callback }, clearTimeoutFn: () => {},
    })
    const first = persistence.serializeState(state(1))
    now = 30_000
    timers[0]()
    const expired = await first.done
    assert.equal(expired.result, 'unconfirmed')
    const second = persistence.serializeState(state(2))
    assert.equal(held.requests.length, 1, 'expiry did not free the flight')
    held.release(0)
    await persistence._inFlight
    assert.equal(held.requests.length, 2)
    assert.equal(await first.done, expired, 'late ack cannot replace the returned answer')
    held.release(1)
    assert.equal((await second.done).result, 'published')
  })

  it('rejects an overdue ack even before the delayed timeout callback runs', async () => {
    let now = 0
    const held = heldWriter()
    const persistence = new SessionStatePersistence({ writer: held.writer, now: () => now })
    const snapshot = persistence.serializeState(state(1))
    now = 30_001
    held.release(0)
    assert.equal((await snapshot.done).result, 'unconfirmed')
    await persistence.whenIdle()
  })

  it('freezes final bytes, preserves them across cancellation and refuses later writes', async () => {
    const held = heldWriter()
    const persistence = new SessionStatePersistence({ writer: held.writer })
    const first = persistence.serializeState(state(1))
    const snapshot = state(2)
    const final = persistence.serializeState(snapshot, { durable: true, final: true, rebuild: () => { throw new Error('final must never rebuild') } })
    snapshot.sessions[0].value = 'destroyed'
    persistence.destroy()
    assert.equal((await persistence.serializeState(state(3)).done).result, 'superseded')
    held.release(0)
    await first.done
    assert.equal(held.requests.length, 2)
    assert.equal(held.requests[1].durable, true)
    assert.equal(JSON.parse(held.requests[1].bytes).sessions[0].value, 2)
    held.release(1)
    assert.equal((await final.done).result, 'published')
    await persistence.whenIdle()
    persistence.persistNow(() => persistence.serializeState(state(4)))
    assert.equal(held.requests.length, 2)
  })

  it('returns false for failure or unconfirmed durability without rejecting done', async () => {
    const persistence = new SessionStatePersistence({ writer: (request) => ({ ...ack(request), durabilityUnconfirmed: 'directory sync failed' }) })
    assert.equal(await persistence.flushPersistAsync(() => persistence.serializeState(state(1), { durable: true }), { durable: true }), false)
    const failed = new SessionStatePersistence({ writer: () => Promise.reject(new Error('write failed')) })
    assert.equal(await failed.flushPersistAsync(() => failed.serializeState(state(2))), false)
  })
})
