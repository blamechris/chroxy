// #9928: the debounced state write runs off the event loop, with one write in
// flight, trailing coalescing, and the same crash-safety ordering as the sync path.
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { SessionStatePersistence } from '../src/session-state-persistence.js'
import { writeFileRestrictedAsync } from '../src/platform.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const stateOf = (v) => ({ version: 1, timestamp: Date.now(), sessions: [{ id: 's', name: 'n', history: [{ v }] }] })
const readV = (path) => JSON.parse(readFileSync(path, 'utf-8')).sessions[0].history[0].v

/** fs.promises stand-in whose writeFile can be held open, recording op order. */
function makeFs(ops, { gate = null, failWriteOn = null } = {}) {
  let writes = 0
  return {
    async writeFile(path, data, opts) {
      writes++
      ops.push(`writeFile:${path.endsWith('-async') || path.includes('.tmp') ? 'tmp' : 'dest'}`)
      if (gate && writes === 1) await gate.promise
      if (failWriteOn === writes) {
        // Simulate a crash mid-write: a truncated temp file, then the process "dies".
        await fs.promises.writeFile(path, String(data).slice(0, 5), opts)
        throw new Error('crash mid-write')
      }
      return fs.promises.writeFile(path, data, opts)
    },
    async chmod(path, mode) { ops.push('chmod:tmp'); return fs.promises.chmod(path, mode) },
    async unlink(path) { ops.push('unlink:tmp'); return fs.promises.unlink(path) },
  }
}
const waitFor = async (cond, label = 'condition', timeoutMs = 5000) => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(2)
  }
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

describe('async state persistence (#9928)', () => {
  let dir, file, ops
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'state-async-')); file = join(dir, 'session-state.json'); ops = [] })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const make = (extra = {}) => new SessionStatePersistence({ stateFilePath: file, persistDebounceMs: 5, persistMaxWaitMs: 50, ...extra })

  it('writes compact JSON (not pretty-printed)', async () => {
    const p = make()
    await p.writeStateAsync(stateOf(1))
    assert.ok(!readFileSync(file, 'utf-8').includes('\n'))
    assert.equal(readV(file), 1)
  })

  it('keeps only one write in flight and coalesces later changes into one trailing write', async () => {
    const gate = deferred()
    let concurrent = 0, maxConcurrent = 0, calls = 0
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops, { gate }) } })
    let counter = 1
    const fn = async () => {
      calls++
      concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent)
      try { return await p.writeStateAsync(stateOf(counter)) } finally { concurrent-- }
    }
    p.schedulePersist(fn)
    await waitFor(() => calls === 1, 'first write to start')
    // Three more changes while the first write is held open; each one's debounce
    // timer must fire (observed via the trailing slot) before the next is added.
    for (let i = 0; i < 3; i++) {
      counter++
      const before = p._trailingFn
      p.schedulePersist(fn)
      await waitFor(() => p._persistTimer === null && p._trailingFn !== null && (i > 0 || p._trailingFn !== before), 'debounce to fire into trailing slot')
    }
    assert.equal(calls, 1, 'no second write while one is in flight')
    gate.resolve()
    await p.whenIdle()
    assert.equal(calls, 2, 'the mid-flight changes coalesced into exactly one trailing write')
    assert.equal(maxConcurrent, 1)
    assert.equal(readV(file), counter, 'trailing write carries the latest state')
  })

  it('does not lose a change that arrives mid-write', async () => {
    const gate = deferred()
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops, { gate }) } })
    let value = 'old'
    const fn = () => p.writeStateAsync(stateOf(value))
    p.schedulePersist(fn)
    await waitFor(() => ops.includes('writeFile:tmp'), 'first write to start')
    value = 'new' // arrives after the first snapshot was taken
    p.schedulePersist(fn)
    await waitFor(() => p._persistTimer === null && p._trailingFn !== null, 'trailing write to be queued')
    gate.resolve()
    await p.whenIdle()
    assert.equal(readV(file), 'new')
  })

  it('flushPersist (shutdown) completes synchronously and supersedes an in-flight async write', async () => {
    const gate = deferred()
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops, { gate }) } })
    const inflight = p.writeStateAsync(stateOf('stale'))
    p.schedulePersist(() => p.writeStateAsync(stateOf('queued')))
    assert.equal(p.flushPersist(() => p.serializeState(stateOf('final'))), true)
    assert.equal(readV(file), 'final', 'flush is on disk before flushPersist returns')
    gate.resolve()
    const result = await inflight
    assert.equal(result.written, false, 'the stale async write refused to publish')
    await p.whenIdle()
    assert.equal(readV(file), 'final', 'nothing rolled the final flush back')
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp')), [], 'no temp file left behind')
  })

  it('orders the fs operations for crash safety (POSIX): temp written fully, then rotate, then rename', async () => {
    const p = make({ isWindowsOverride: false, asyncWriteOptions: { _fs: makeFs(ops), _rename: (from, to) => {
      ops.push(`rename:${to === file ? 'dest' : 'other'}`)
      // At the moment of publishing, the old generation is preserved in .bak and the temp is complete.
      assert.equal(readV(file + '.bak'), 'old')
      assert.equal(readV(from), 'new')
      fs.renameSync(from, to)
    } } })
    p.serializeState(stateOf('old'))
    await p.writeStateAsync(stateOf('new'))
    assert.deepEqual(ops, ['writeFile:tmp', 'chmod:tmp', 'rename:dest'])
    assert.equal(readV(file), 'new')
  })

  it('orders the fs operations on the Windows branch: empty temp, ACL stamp, data, rename (no chmod)', async () => {
    const p = make({ isWindowsOverride: true, asyncWriteOptions: { _isWindowsOverride: true, _fs: makeFs(ops),
      _stampAcl: () => ops.push('acl'),
      _rename: (from, to) => { ops.push('rename:dest'); fs.renameSync(from, to) } } })
    await p.writeStateAsync(stateOf('new'))
    assert.deepEqual(ops, ['writeFile:tmp', 'acl', 'writeFile:tmp', 'rename:dest'])
    assert.equal(readV(file), 'new')
  })

  it('removes the temp when beforeCommit throws, and rethrows', async () => {
    await assert.rejects(
      writeFileRestrictedAsync(file, 'data', { tmpSuffix: '.tmp-x-async', beforeCommit: () => { throw new Error('hook boom') } }),
      /hook boom/,
    )
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp')), [])
    assert.equal(existsSync(file), false)
  })

  it('re-arms a debounced persist when a synchronous write fails after invalidating the in-flight one', async () => {
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops) } })
    let runs = 0
    p.schedulePersist(() => { runs++; return p.writeStateAsync(stateOf('x')) })
    await waitFor(() => runs === 1, 'first persist')
    await p.whenIdle()
    fs.mkdirSync(file + '.tmp-' + process.pid) // make the sync temp path unwritable (a directory)
    assert.throws(() => p.serializeState(stateOf('y')))
    rmSync(file + '.tmp-' + process.pid, { recursive: true, force: true })
    await waitFor(() => runs === 2, 're-armed persist')
    await p.whenIdle()
    assert.equal(readV(file), 'x')
  })

  it('an overtaken async writer removes its own temp without touching another writer', async () => {
    const mine = `${file}.tmp-${process.pid}-async`
    const other = `${file}.tmp-${process.pid + 1}-async`
    const barrier = Promise.withResolvers()
    const entered = Promise.withResolvers()
    fs.writeFileSync(other, 'x')
    const p = make({ asyncWriteOptions: { _fs: {
      ...fs.promises,
      async writeFile(...args) { entered.resolve(); await barrier.promise; return fs.promises.writeFile(...args) },
    } } })
    const earlier = p.writeStateAsync(stateOf('old'))
    await entered.promise
    p.serializeState(stateOf('final'), { final: true })
    barrier.resolve()
    assert.equal((await earlier).written, false)
    await p.whenIdle()
    assert.equal(existsSync(mine), false)
    assert.equal(existsSync(other), true)
    assert.equal(readV(file), 'final')
  })

  it('restoreState sweeps temps of dead pids (sync and async), keeping live, own and unrelated files', () => {
    const dead = 999991, live = 999992
    const mk = (n) => { fs.writeFileSync(join(dir, n), 'partial'); return join(dir, n) }
    const deadAsync = mk(`session-state.json.tmp-${dead}-async`)
    const deadSync = mk(`session-state.json.tmp-${dead}`)
    const liveAsync = mk(`session-state.json.tmp-${live}-async`)
    const own = mk(`session-state.json.tmp-${process.pid}-async`)
    const unrelated = mk('other.json.tmp-999991-async')
    const odd = mk('session-state.json.tmp-notapid-async')
    const p = make()
    p.sweepStaleTemps((pid) => pid === live)
    assert.equal(existsSync(deadAsync), false)
    assert.equal(existsSync(deadSync), false)
    for (const keep of [liveAsync, own, unrelated, odd]) assert.equal(existsSync(keep), true, keep)
    // restoreState itself triggers the sweep (real liveness check; the pid is far above any live one).
    mk(`session-state.json.tmp-2147483646-async`)
    make().restoreState()
    assert.equal(existsSync(join(dir, 'session-state.json.tmp-2147483646-async')), false)
  })

  it('a crash mid temp-write leaves the old complete file and cleans the temp', async () => {
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops, { failWriteOn: 1 }) } })
    p.serializeState(stateOf('old'))
    await assert.rejects(p.writeStateAsync(stateOf('new')), /crash mid-write/)
    assert.equal(readV(file), 'old')
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp')), [])
  })

  it('a crash between rotate and rename leaves a restorable previous generation', async () => {
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops), _rename: () => { throw new Error('crash at rename') } } })
    p.serializeState(stateOf('old'))
    await assert.rejects(p.writeStateAsync(stateOf('new')), /crash at rename/)
    // Main may be missing (rotated); restoreState falls back to .bak holding the old generation.
    const restored = make().restoreState()
    assert.equal(restored.sessions[0].history[0].v, 'old')
  })

  it('a failed async write retries and does not wedge later writes', async () => {
    const gate = deferred()
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops, { gate, failWriteOn: 1 }) } })
    let calls = 0
    const serialize = () => { calls++; return p.writeStateAsync(stateOf(calls)) }
    p.persistNow(serialize)
    gate.resolve()
    await p.whenIdle()
    await waitFor(() => calls === 2, 'automatic retry')
    await p.whenIdle()
    assert.equal(readV(file), 2, 'retry published the next snapshot')
    p.persistNow(serialize)
    await p.whenIdle()
    assert.equal(readV(file), 3, 'later writes still publish')
    assert.equal(calls, 3)
  })

  it('a 39 x 1000 entry persist yields to the event loop between stringify and commit', async () => {
    const text = 'x'.repeat(600)
    const big = { version: 1, timestamp: Date.now(), sessions: Array.from({ length: 39 }, (_, i) => ({
      id: `s${i}`, name: `n${i}`, history: Array.from({ length: 1000 }, (_, j) => ({ type: 'message', content: text + j, messageId: `m${j}` })),
    })) }
    // Structural: while the temp write is held open, unrelated event-loop work (a
    // timer and a microtask-free macrotask) must run, i.e. nothing blocks the loop
    // between the synchronous stringify and the synchronous commit.
    const gate = deferred()
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops, { gate }) } })
    const persist = p.writeStateAsync(big)
    let ticks = 0
    const timer = setInterval(() => { ticks++ }, 1)
    await waitFor(() => ticks >= 3, 'event-loop ticks during a pending write')
    clearInterval(timer)
    assert.equal(existsSync(file), false, 'nothing published while the write is pending')
    gate.resolve()
    assert.equal((await persist).written, true)
    // Measured numbers are informational only (noisy; not a pass/fail threshold).
    const h = monitorEventLoopDelay({ resolution: 1 })
    const measure = async (run) => { h.reset(); h.enable(); await sleep(20); await run(); await sleep(20); h.disable(); return h.max / 1e6 }
    const syncMs = await measure(() => make().serializeState(big))
    const asyncMs = await measure(() => make().writeStateAsync(big))
    console.log(`event-loop max block (informational): sync ${syncMs.toFixed(0)}ms -> async ${asyncMs.toFixed(0)}ms`)
  })
})
