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
    await sleep(30)
    assert.equal(calls, 1, 'first write started')
    // Three more changes while the first write is held open.
    for (let i = 0; i < 3; i++) { counter++; p.schedulePersist(fn); await sleep(15) }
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
    await sleep(30)
    value = 'new' // arrives after the first snapshot was taken
    p.schedulePersist(fn)
    await sleep(15)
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

  it('orders the fs operations for crash safety: temp written fully, then rotate, then rename', async () => {
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops), _rename: (from, to) => {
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

  it('a failed async write does not wedge later writes', async () => {
    const p = make({ asyncWriteOptions: { _fs: makeFs(ops, { failWriteOn: 1 }) } })
    let calls = 0
    p.schedulePersist(() => { calls++; return p.writeStateAsync(stateOf(calls)) })
    await sleep(40)
    await p.whenIdle()
    p.schedulePersist(() => { calls++; return p.writeStateAsync(stateOf(calls)) })
    await sleep(40)
    await p.whenIdle()
    assert.equal(readV(file), 2)
  })

  it('event-loop block for one persist of 39 sessions x 1000 entries stays under budget', async () => {
    const text = 'x'.repeat(600)
    const big = { version: 1, timestamp: 1, sessions: Array.from({ length: 39 }, (_, i) => ({
      id: `s${i}`, name: `n${i}`, history: Array.from({ length: 1000 }, (_, j) => ({ type: 'message', content: text + j, messageId: `m${j}` })),
    })) }
    const measure = async (run) => {
      const h = monitorEventLoopDelay({ resolution: 1 })
      h.enable(); await sleep(30)
      await run()
      await sleep(30); h.disable()
      return h.max / 1e6
    }
    const syncMs = await measure(() => make().serializeState(big))
    const asyncMs = await measure(() => make().writeStateAsync(big))
    console.log(`event-loop max block: sync ${syncMs.toFixed(0)}ms -> async ${asyncMs.toFixed(0)}ms`)
    assert.ok(asyncMs < 100, `async persist blocked the loop ${asyncMs.toFixed(0)}ms (budget 100ms)`)
    assert.ok(asyncMs < syncMs, 'async must block less than the sync path')
  })
})
