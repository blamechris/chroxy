import { describe, it, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync, unlinkSync, rmSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHttpHandler } from '../src/http-routes.js'
import { recordContinuation, listContinuations, createContinuationProbe, CONTINUATION_TTL_MS, BASELINE_MAX_WAIT_MS } from '../src/continuations.js'
import { PushManager } from '../src/push.js'
import { WsServer } from '../src/ws-server.js'
import { recordTimerArms } from './test-helpers.js'

const INGEST = 'fixture-ingest-credential'
const PRIMARY = 'fixture-primary-credential'

// Same fingerprint the isolated worker computes, but in-process, so state
// transitions do not depend on a child spawn finishing inside the 1 s production
// deadline (it can miss it on a loaded runner, reading as 'metadata timeout').
const inProcessProbe = async (entries) => {
  const results = {}
  for (const { id, seedPath, cwd } of entries) {
    try {
      const seed = statSync(seedPath)
      results[id] = seed.isFile() && statSync(cwd).isDirectory()
        ? `${seed.dev}:${seed.ino}:${seed.size}:${seed.mtimeMs}:${seed.ctimeMs}` : null
    } catch { results[id] = null }
  }
  return results
}

it('initial metadata failure stays unavailable across replacement and replay until a newer announcement', async () => {
  const server = {}
  const ts = Date.now()
  const event = { source: 'session-seed', type: 'wave_complete', ts, data: { seedPath: '/vault/NEXT-demo.md', cwd: '/projects/demo' } }
  const initial = recordContinuation(server, event, ts, async () => null)
  await server._continuationRefresh
  assert.equal(initial.opportunity.fingerprint, null)
  assert.equal(initial.opportunity.baselineFailed, true)
  let laterProbes = 0
  const replacementProbe = async () => { laterProbes++; return { [initial.opportunity.id]: 'replacement-file' } }
  assert.equal((await listContinuations(server, ts, replacementProbe))[0].available, false)
  assert.equal(laterProbes, 0, 'a failed baseline must never adopt later metadata')
  assert.equal(recordContinuation(server, event, ts, replacementProbe).duplicate, true)
  assert.equal((await listContinuations(server, ts, replacementProbe))[0].unavailable, 'metadata timeout')
  assert.equal(laterProbes, 0, 'same-ts replay cannot revive an initial failure')
  assert.equal(recordContinuation(server, { ...event, ts: ts + 1 }, ts + 1, replacementProbe).duplicate, false)
  await server._continuationRefresh
  assert.equal((await listContinuations(server, ts + 1, replacementProbe))[0].available, true)
  assert.equal(server._continuations.get(initial.opportunity.id).fingerprint, 'replacement-file')
})

it('an established metadata baseline recovers from timeout only when the original fingerprint matches', async () => {
  const server = {}
  const ts = Date.now()
  const event = { source: 'session-seed', type: 'wave_complete', ts, data: { seedPath: '/vault/NEXT-demo.md', cwd: '/projects/demo' } }
  const initial = recordContinuation(server, event, ts, async (entries) => ({ [entries[0].id]: 'original-file' }))
  await server._continuationRefresh
  assert.equal((await listContinuations(server, ts, async () => null))[0].unavailable, 'metadata timeout')
  assert.equal((await listContinuations(server, ts, async () => ({ [initial.opportunity.id]: 'original-file' })))[0].available, true)
  assert.equal((await listContinuations(server, ts, async () => ({ [initial.opportunity.id]: 'replacement-file' })))[0].unavailable, 'changed')
})

// Fails legibly ('unbounded') instead of hanging when a list request is not bounded.
async function listWithin(ms, list) {
  let guard
  try {
    return await Promise.race([list(), new Promise((resolve) => { guard = setTimeout(() => resolve('unbounded'), ms) })])
  } finally { clearTimeout(guard) }
}

const announce = (seedPath, ts, cwd = '/projects/demo') => ({ source: 'session-seed', type: 'wave_complete', ts, data: { seedPath, cwd } })

it('an announcement excluded from an already-running batch cannot acquire its baseline from that batch, and gets its own probe', async () => {
  const server = {}
  const ts = Date.now()
  const calls = []
  let finish
  const probe = (entries, opts) => {
    calls.push({ ids: entries.map((entry) => entry.id), baseline: opts?.baseline })
    if (calls.length === 1) return new Promise((resolve) => { finish = resolve })
    return Promise.resolve({ [entries[0].id]: 'second-original' })
  }
  const first = recordContinuation(server, announce('/vault/NEXT-one.md', ts), ts, probe)
  const second = recordContinuation(server, announce('/vault/NEXT-two.md', ts), ts, probe)
  assert.notEqual(second.opportunity.baselineFailed, true, 'overlap must not fail the baseline at once')
  assert.equal(second.opportunity.unavailable, 'checking metadata')
  finish({ [first.opportunity.id]: 'first-file', [second.opportunity.id]: 'replacement-file' })
  await server._continuationRefresh
  assert.deepEqual(calls.map((call) => call.ids), [[first.opportunity.id], [second.opportunity.id]], 'second probe starts after the first resolves')
  assert.ok(calls.every((call) => call.baseline === true))
  assert.equal(second.opportunity.fingerprint, 'second-original', 'the replacement fingerprint from the first batch is never adopted')
  const result = await listContinuations(server, ts, async () => ({ [first.opportunity.id]: 'first-file', [second.opportunity.id]: 'second-original' }))
  assert.deepEqual(result.map((item) => item.available), [true, true])
})

it('a list refresh never adopts a baseline for a pending entry', async () => {
  const server = {}
  const ts = Date.now()
  let finish
  const { opportunity } = recordContinuation(server, announce('/vault/NEXT-pending.md', ts), ts, () => new Promise((resolve) => { finish = resolve }))
  server._continuationListWaitMs = 20
  let probed = 0
  const result = await listWithin(3000, () => listContinuations(server, ts, async (entries) => { probed++; return Object.fromEntries(entries.map((entry) => [entry.id, 'replacement'])) }))
  assert.notEqual(result, 'unbounded')
  assert.equal(probed, 0)
  assert.equal(opportunity.fingerprint, undefined)
  assert.deepEqual([result[0].available, result[0].unavailable], [false, 'checking metadata'])
  finish({ [opportunity.id]: 'original' })
  await server._continuationRefresh
  assert.equal(opportunity.fingerprint, 'original')
})

it('a list refresh excludes an entry that has no baseline, even with no baseline work running', async () => {
  const server = {}
  const ts = Date.now()
  server._continuations = new Map([['pending', { id: 'pending', seedPath: '/vault/NEXT-x.md', cwd: '/projects/demo', ts, receivedAt: ts, fingerprint: undefined, unavailable: 'checking metadata' }]])
  const probed = []
  const result = await listContinuations(server, ts, async (entries) => { probed.push(...entries.map((entry) => entry.id)); return { pending: 'replacement' } })
  assert.deepEqual(probed, [], 'a list request must not probe, so it cannot adopt, a baseline-pending entry')
  assert.equal(server._continuations.get('pending').fingerprint, undefined)
  assert.equal(result[0].available, false)
})

it('a queued announcement older than the staleness bound fails closed without a probe', async () => {
  const server = {}
  const ts = Date.now()
  let probes = 0
  const stale = recordContinuation(server, announce('/vault/NEXT-stale.md', ts), ts - BASELINE_MAX_WAIT_MS - 1000, async () => { probes++; return {} })
  await server._continuationRefresh
  assert.equal(probes, 0, 'no probe for an entry past the bound')
  assert.equal(stale.opportunity.baselineFailed, true)
  assert.equal(stale.opportunity.unavailable, 'metadata timeout')
  const fresh = recordContinuation(server, announce('/vault/NEXT-fresh.md', ts), ts, async (entries) => { probes++; return { [entries[0].id]: 'fresh' } })
  await server._continuationRefresh
  assert.equal(probes, 1, 'positive control: a young entry is probed')
  assert.equal(fresh.opportunity.fingerprint, 'fresh')
})

// DISPOSITION (#9501): BACKSTOP. The probe stays unresolved until `finish(null)`, which runs only
// after list has returned, so list answering at all is the proof it did not wait on the probe. The
// 3000 ms race in listWithin is the hang backstop; the extra `< 3000` ms assertion only added host speed.
it('list returns within its bounded wait while a baseline probe is slow, reading checking metadata', async () => {
  const server = { _continuationListWaitMs: 100 }
  const ts = Date.now()
  let finish
  recordContinuation(server, announce('/vault/NEXT-slow.md', ts), ts, () => new Promise((resolve) => { finish = resolve }))
  const result = await listWithin(3000, () => listContinuations(server, ts))
  finish(null) // always release the probe, so a failing run cannot hang the process
  await server._continuationRefresh
  assert.notEqual(result, 'unbounded', 'list is bounded by its wait, not by the baseline deadline')
  assert.deepEqual([result[0].available, result[0].unavailable], [false, 'checking metadata'])
})

it('a partial probe result fails the baseline closed once, without another probe', async () => {
  const server = {}
  const ts = Date.now()
  let calls = 0
  // Bounded so that a regression ends legibly instead of spinning the loop.
  const { opportunity } = recordContinuation(server, announce('/vault/NEXT-partial.md', ts), ts, async () => (++calls > 3 ? null : {}))
  await server._continuationRefresh
  assert.equal(calls, 1)
  assert.equal(opportunity.baselineFailed, true)
  assert.equal(opportunity.unavailable, 'metadata timeout')
})

it('the baseline budget seam is honoured: a 1 ms budget fails a pending entry closed without a probe', async () => {
  const server = { _continuationBaselineMaxWaitMs: 1 }
  const ts = Date.now()
  let probes = 0
  const { opportunity } = recordContinuation(server, announce('/vault/NEXT-seam-budget.md', ts), ts, async () => { probes++; return {} })
  await server._continuationRefresh
  assert.equal(probes, 0)
  assert.equal(opportunity.baselineFailed, true)
  assert.equal(opportunity.unavailable, 'metadata timeout')
})

it('pins the production 10 s bound with literal ages: 4.9 s old + 5 s deadline is probed, 5.1 s old fails closed', async () => {
  // Literals on purpose: fixtures derived from BASELINE_MAX_WAIT_MS scale with a
  // mutated constant and cannot notice it. Plain servers, no budget seam.
  const T = Date.parse('2026-11-30T00:00:00Z')
  const clock = mock.method(Date, 'now', () => T)
  try {
    const run = async (ageMs) => {
      const server = {}
      const calls = []
      const probe = async (entries) => { calls.push(entries.length); return { [entries[0].id]: 'file' } }
      probe.baselineTimeoutMs = 5000
      const { opportunity } = recordContinuation(server, announce(`/vault/NEXT-age-${ageMs}.md`, T), T - ageMs, probe)
      await server._continuationRefresh
      return { opportunity, calls }
    }
    const young = await run(4900)
    assert.equal(young.calls.length, 1, '4.9 s + 5 s <= 10 s is probed')
    assert.equal(young.opportunity.fingerprint, 'file')
    const old = await run(5100)
    assert.equal(old.calls.length, 0, '5.1 s + 5 s > 10 s is not probed')
    assert.equal(old.opportunity.baselineFailed, true)
    assert.equal(old.opportunity.unavailable, 'metadata timeout')
  } finally { clock.mock.restore() }
})

it('an entry whose remaining budget is shorter than the baseline deadline fails closed without a probe', async () => {
  const server = {}
  const ts = Date.now()
  let probes = 0
  const { opportunity } = recordContinuation(server, announce('/vault/NEXT-late.md', ts), ts - BASELINE_MAX_WAIT_MS + 100, async () => { probes++; return {} })
  await server._continuationRefresh
  assert.equal(probes, 0)
  assert.equal(opportunity.baselineFailed, true)
  assert.equal(opportunity.unavailable, 'metadata timeout')
})

it('a list cannot re-verify an established entry while baseline work holds the worker, so it reports checking metadata', async () => {
  const server = { _continuationListWaitMs: 50 }
  const ts = Date.now()
  const a = recordContinuation(server, announce('/vault/NEXT-a.md', ts), ts, async (entries) => ({ [entries[0].id]: 'a-file' }))
  await server._continuationRefresh
  let finish
  recordContinuation(server, announce('/vault/NEXT-b.md', ts), ts, () => new Promise((resolve) => { finish = resolve }))
  let listProbes = 0
  const listProbe = async () => { listProbes++; return { [a.opportunity.id]: 'a-file' } }
  const during = await listWithin(3000, () => listContinuations(server, ts, listProbe))
  assert.notEqual(during, 'unbounded')
  const item = during.find((entry) => entry.id === a.opportunity.id)
  assert.deepEqual([item.available, item.unavailable], [false, 'checking metadata'], 'must not keep reading available')
  assert.equal(a.opportunity.unavailable, null, 'response only: stored state is untouched')
  assert.equal(listProbes, 0)
  finish(null)
  await server._continuationRefresh
  assert.equal((await listContinuations(server, ts, listProbe)).find((entry) => entry.id === a.opportunity.id).available, true, 're-verifies normally once the worker is free')
  assert.equal(listProbes, 1)
})

// DISPOSITION (#9501): BACKSTOP. The first probe never answers, so `await server._continuationRefresh`
// returns only if the batch budget closed it; `baselineFailed`, the slot wait and the released refresh
// slot are asserted. The old `< 3000` ms bound only added host speed; the timeout is a hang backstop.
it('a probe that never answers fails its batch closed inside the budget, ends the loop, and a later announcement still gets its own baseline', { timeout: 60_000 }, async () => {
  const server = {}
  const ts = Date.now()
  const waits = []
  let calls = 0
  const probe = (entries, opts) => {
    waits.push(opts.waitMs)
    return ++calls === 1 ? new Promise(() => {}) : Promise.resolve({ [entries[0].id]: 'later-file' })
  }
  probe.baselineTimeoutMs = 50
  const stuck = recordContinuation(server, announce('/vault/NEXT-stuck.md', ts), Date.now() - (BASELINE_MAX_WAIT_MS - 50 - 100), probe)
  await server._continuationRefresh
  assert.ok(waits[0] > 0 && waits[0] <= 100, `slot wait is the remaining budget, got ${waits[0]}`)
  assert.equal(stuck.opportunity.baselineFailed, true)
  assert.equal(server._continuationRefresh, null, 'the loop no longer holds the refresh slot')
  const later = recordContinuation(server, announce('/vault/NEXT-later.md', ts), Date.now(), probe)
  await server._continuationRefresh
  assert.equal(later.opportunity.fingerprint, 'later-file')
  assert.equal(later.opportunity.baselineFailed, undefined)
})

describe('continuation probe deadlines and slot', () => {
  let dir
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null })
  // First run (no marker file) blocks; later runs sleep `sleepMs` then answer.
  // `slowFirstStartMs` makes the FIRST spawn dawdle before it does anything, as a
  // slow Windows process start can: a deadline shorter than that kills it before
  // it ever reaches the marker write (#9441).
  function workerAt(sleepMs, { slowFirstStartMs = 0 } = {}) {
    dir = mkdtempSync(join(tmpdir(), 'continuation-probe-'))
    const marker = join(dir, 'marker')
    const worker = join(dir, 'worker.cjs')
    writeFileSync(worker, `const fs = require('fs')
if (${slowFirstStartMs} > 0 && !fs.existsSync(${JSON.stringify(marker + '.slow')})) {
  fs.writeFileSync(${JSON.stringify(marker + '.slow')}, '1')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${slowFirstStartMs})
}
process.stdin.resume()
process.stdin.on('end', () => {
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, '1'); sleep(20000) }
  sleep(${sleepMs})
  process.stdout.write('{"x":"y"}')
})`)
    return worker
  }
  it('baseline calls get the longer deadline; refresh calls get the short one', async () => {
    const worker = workerAt(600)
    writeFileSync(join(dir, 'marker'), '1')
    const probe = createContinuationProbe({ workerPath: worker, timeoutMs: 200, baselineTimeoutMs: 20_000 })
    assert.equal(await probe([{ id: 'x', seedPath: '/a', cwd: '/b' }]), null, 'refresh deadline expires before the 600 ms worker answers')
    assert.deepEqual(await probe([{ id: 'x', seedPath: '/a', cwd: '/b' }], { baseline: true }), { x: 'y' }, 'baseline deadline outlasts it')
  })
  it('a baseline call gives up on a slot that stays held, instead of waiting for the child', { timeout: 10_000 }, async () => {
    const worker = workerAt(0)
    const probe = createContinuationProbe({ workerPath: worker, timeoutMs: 1500 })
    const entries = [{ id: 'x', seedPath: '/a', cwd: '/b' }]
    const holder = probe(entries) // first child blocks until its 1.5 s deadline kills it
    let holderSettled = false
    holder.then(() => { holderSettled = true })
    assert.equal(await probe(entries, { baseline: true, waitMs: 150 }), null)
    // Structural (#7041): the held child is still running when the bounded call
    // returns, so it returned at its own bound, not when the child closed.
    assert.equal(holderSettled, false, 'returned at its own bound, not when the child closed')
    assert.equal(await holder, null)
  })
  // Hold the slot with a child that blocked and was then killed at its deadline.
  // A child killed before it started never wrote the marker, so the NEXT spawn
  // would block instead of answering and the follow-up could only time out
  // (the Windows failure in #9441). Retry until the marker proves a started,
  // blocked child was the one killed. A refresh call made while the previous
  // (killed) child still holds the slot returns null at once, so pause between
  // attempts; the wait is bounded by time.
  async function holdSlotWithKilledChild(probe, entries) {
    // Bounded by wall-clock time: while a killed child still holds the slot every
    // attempt returns null at once, so an attempt count would only measure how
    // slow the host is at closing a killed process.
    const startedAt = Date.now()
    let attempts = 0
    while (Date.now() - startedAt < 15_000) {
      attempts++
      assert.equal(await probe(entries), null, 'a blocked or not-yet-started child is killed at its deadline')
      if (existsSync(join(dir, 'marker'))) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail(`no spawned child started and blocked in ${Date.now() - startedAt} ms (${attempts} attempts)`)
  }
  for (const [label, opts] of [['', {}], [' (first spawn starts slower than the deadline)', { slowFirstStartMs: 600 }]]) {
    it(`after a timeout kill a follow-up baseline call waits for the slot instead of getting null${label}`, { timeout: 40_000 }, async () => {
      const worker = workerAt(0, opts)
      const probe = createContinuationProbe({ workerPath: worker, timeoutMs: 300 })
      const entries = [{ id: 'x', seedPath: '/a', cwd: '/b' }]
      await holdSlotWithKilledChild(probe, entries)
      assert.equal(await probe(entries), null, 'positive control: a refresh call made while the slot is held still returns null at once')
      const next = await probe(entries, { baseline: true })
      assert.deepEqual(next, { x: 'y' })
    })
  }
})

describe('seed continuation HTTP flow', () => {
  let http, root, server
  afterEach(async () => {
    http?.closeAllConnections()
    if (http) await new Promise((resolve) => http.close(resolve))
    if (root) rmSync(root, { recursive: true, force: true })
  })
  // `probe` is installed through the server's test injection point. Omit it to
  // keep the real child-process probe, given load-tolerant deadlines (the
  // baseline one must fit inside BASELINE_MAX_WAIT_MS or the entry fails closed).
  async function setup(probe = createContinuationProbe({ timeoutMs: 30_000, baselineTimeoutMs: 8000 })) {
    root = mkdtempSync(join(tmpdir(), 'continuation-'))
    const seedPath = join(root, 'NEXT-demo.md')
    writeFileSync(seedPath, 'PRIVATE CONTENT MUST NEVER BE RETURNED')
    const sends = []
    server = {
      _ingestSecret: INGEST,
      authRequired: true,
      _isTokenValid: (token) => [PRIMARY, 'fixture-session-bound'].includes(token),
      _pairingManager: { isSessionTokenValid: (token) => token === 'fixture-session-bound' },
      pushManager: { send: (...args) => { sends.push(args); return Promise.resolve(true) } },
      _validatePrimaryBearerAuth: WsServer.prototype._validatePrimaryBearerAuth,
      _continuationProbe: probe,
      _continuationListWaitMs: 30_000,
      // Test injection point: a generous queue, so a second announcement on a slow
      // host cannot hit the production 10 s bound (the cliff behind #9401's flake).
      _continuationBaselineMaxWaitMs: 30_000,
    }
    http = createServer(createHttpHandler(server))
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const base = `http://127.0.0.1:${http.address().port}`
    const event = { source: 'session-seed', type: 'wave_complete', ts: Date.now(), data: { seedPath, cwd: root } }
    return {
      event, sends,
      post: (body = event, token = INGEST) => fetch(`${base}/api/events`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }),
      get: (token = PRIMARY) => fetch(`${base}/api/continuations`, { headers: { Authorization: `Bearer ${token}` } }),
    }
  }
  it('announces once and returns paths only to the primary reader', async () => {
    const { event, sends, post, get } = await setup()
    assert.equal((await post(event, PRIMARY)).status, 401)
    assert.equal((await get(INGEST)).status, 403)
    assert.equal((await get('fixture-session-bound')).status, 403)
    assert.equal((await post()).status, 200)
    assert.equal((await post()).status, 200)
    const response = await get()
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const { continuations } = await response.json()
    assert.equal(continuations.length, 1)
    assert.equal(continuations[0].available, true)
    assert.equal(continuations[0].seedPath, event.data.seedPath)
    assert.equal(continuations[0].cwd, root)
    assert.equal(JSON.stringify(continuations).includes('PRIVATE CONTENT'), false)
    assert.equal(sends.length, 1)
    assert.equal(sends[0][0], 'continuation')
    assert.equal(sends[0][4], 'continuation')
    assert.deepEqual(sends[0][3], event.data)
  })
  it('rejects wrong source, absent/relative/control/oversized paths and seed content', async () => {
    const { event, post, sends } = await setup()
    for (const body of [
      { ...event, source: 'other' }, { ...event, type: 'stop' }, { ...event, data: {} },
      ...['relative.md', '/bad\npath', 'x'.repeat(4097)].map((seedPath) => ({ ...event, data: { ...event.data, seedPath } })),
      { ...event, data: { ...event.data, seedContent: 'must not be accepted' } },
    ]) assert.equal((await post(body)).status, 400)
    assert.equal(sends.length, 0)
  })
  it('marks changed/deleted/expired seeds unavailable; retries never adopt replacements', async () => {
    const { event, post, get } = await setup(inProcessProbe)
    await post()
    await (await get()).json()
    writeFileSync(event.data.seedPath, 'replacement content with different size')
    await post()
    assert.equal((await (await get()).json()).continuations[0].unavailable, 'changed')
    assert.equal((await listContinuations(server, event.ts + CONTINUATION_TTL_MS + 1))[0].unavailable, 'expired')
    unlinkSync(event.data.seedPath)
    assert.equal((await (await get()).json()).continuations[0].unavailable, 'missing')
  })
  it('retains missing paths as manual fallback and bounds daemon memory', async () => {
    const { event, post, get } = await setup()
    unlinkSync(event.data.seedPath)
    await post()
    assert.equal((await (await get()).json()).continuations[0].available, false)
    for (let i = 0; i < 60; i++) recordContinuation(server, { ...event, data: { ...event.data, seedPath: join(root, `${i}.md`) } })
    assert.equal((await listContinuations(server)).length, 50)
  })
  it('isolates slow metadata with a deadline and concurrency bound while HTTP and timers stay responsive', async (t) => {
    const { event, post, get } = await setup()
    await post()
    await (await get()).json()
    const slowWorker = join(root, 'slow-worker.cjs')
    writeFileSync(slowWorker, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000)')
    const arms = recordTimerArms(t)
    const probe = createContinuationProbe({ workerPath: slowWorker, timeoutMs: 150 })
    const pending = listContinuations(server, Date.now(), probe)
    assert.equal(await probe([{ id: 'second', ...event.data }]), null, 'only one child can be active')
    let timerFired = false
    const timer = setTimeout(() => { timerFired = true }, 0)
    assert.equal((await get('fixture-denied')).status, 403, 'daemon HTTP responds during stalled stat')
    const result = await pending
    clearTimeout(timer)
    assert.equal(timerFired, true, 'main event loop runs while child is blocked')
    // Structural (#7041), not a clock: the 150 ms deadline timer is the one that
    // was armed and fired. A child left to run its 10 s stall would not fire it.
    assert.ok(arms.some((a) => a.ms === 150 && a.fired), 'the 150 ms child deadline fired')
    assert.equal(result[0].unavailable, 'metadata timeout')
    const expiredResult = await listContinuations(server, event.ts + CONTINUATION_TTL_MS + 1,
      () => { assert.fail('expired seeds and cwd must never be probed') })
    assert.equal(expiredResult[0].unavailable, 'expired')
  })
})

it('both entry points default to server._continuationProbe when no probe argument is passed', async () => {
  const server = {}
  const ts = Date.now()
  const calls = []
  server._continuationProbe = async (entries) => { calls.push(entries.map((entry) => entry.id)); return { [entries[0].id]: 'seam-file' } }
  const event = { source: 'session-seed', type: 'wave_complete', ts, data: { seedPath: '/vault/NEXT-seam.md', cwd: '/projects/demo' } }
  const { opportunity } = recordContinuation(server, event)
  await server._continuationRefresh
  assert.equal(calls.length, 1, 'recordContinuation must use the injected probe')
  assert.equal(opportunity.fingerprint, 'seam-file')
  assert.equal((await listContinuations(server))[0].available, true)
  assert.equal(calls.length, 2, 'listContinuations must use the injected probe')
})

it('continuation category can be muted and respects quiet hours by default', async () => {
  const root = mkdtempSync(join(tmpdir(), 'continuation-prefs-'))
  const originalFetch = globalThis.fetch
  const deliveries = []
  const manager = new PushManager({ storagePath: join(root, 'tokens.json'), now: () => Date.parse('2026-10-01T23:00:00Z'), discord: { resolveWebhookUrl: () => null } })
  try {
    manager.registerToken('ExponentPushToken[continuation-fixture]')
    globalThis.fetch = async (...args) => { deliveries.push(args); return { ok: true, json: async () => ({ data: [] }) } }
    manager.setPrefs({ categories: { continuation: false } })
    assert.equal(manager.getPrefs().categories.continuation, false)
    await manager.send('continuation', 'Wave complete', 'ready', {}, 'continuation')
    assert.equal(deliveries.length, 0)
    manager.setPrefs({ categories: { continuation: true }, quietHours: { start: '22:00', end: '07:00', timezone: 'UTC' } })
    await manager.send('continuation', 'Wave complete', 'ready', {}, 'continuation')
    assert.equal(deliveries.length, 0)
    manager.setPrefs({ quietHours: null })
    await manager.send('continuation', 'Wave complete', 'ready', {}, 'continuation')
    assert.equal(deliveries.length, 1, 'positive control: unmuted continuation delivers')
  } finally { globalThis.fetch = originalFetch; manager.destroy(); rmSync(root, { recursive: true, force: true }) }
})
