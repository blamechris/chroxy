import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { RESTORE_START_CONCURRENCY } from '../src/restore-start-pacer.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'

// Boot restore registers every saved session at once but starts the providers
// only RESTORE_START_CONCURRENCY at a time, in saved order.

let ctorCount = 0
let inflight = 0
let maxInflight = 0
let started = []
let settleStart = []
let failIdx = new Set()
let sentTo = []

class PacedProvider extends EventEmitter {
  constructor(opts) {
    super()
    this.cwd = opts.cwd
    this.isRunning = false
    this.idx = ctorCount++
    this.began = false
  }
  static get capabilities() { return { resume: true } }
  start() {
    this.began = true
    started.push(this.idx)
    inflight++
    maxInflight = Math.max(maxInflight, inflight)
    return new Promise((resolve, reject) => {
      settleStart[this.idx] = () => {
        inflight--
        if (failIdx.has(this.idx)) reject(new Error(`boom ${this.idx}`))
        else resolve()
      }
    })
  }
  destroy() {}
  sendMessage(text) { sentTo.push({ idx: this.idx, began: this.began, text }) }
  interrupt() {}
  setModel() {}
  setPermissionMode() {}
}
declareUnknownCustomization(PacedProvider)

const PROVIDER = 'test-paced-restore'
before(() => { registerProvider(PROVIDER, PacedProvider) })

const dirs = []
const managers = []
afterEach(() => {
  for (const m of managers.splice(0)) { try { m.destroyAll() } catch { /* ignore */ } }
})
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const tick = () => new Promise((r) => setImmediate(r))

function makeSm(dir) {
  const sm = new SessionManager({
    skipPreflight: true,
    defaultCwd: dir,
    stateFilePath: join(dir, 'state.json'),
    providerType: PROVIDER,
  })
  managers.push(sm)
  return sm
}

/** Save n sessions, then return a fresh manager that has restored them. */
async function restoreN(n) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sm-paced-')))
  dirs.push(dir)
  ctorCount = 0; inflight = 0; maxInflight = 0; started = []; settleStart = []; failIdx = new Set(); sentTo = []
  const first = makeSm(dir)
  for (let i = 0; i < n; i++) first.createSession({ provider: PROVIDER })
  // Complete the first manager's own starts so its state is durable.
  for (const s of settleStart.splice(0)) s?.()
  await tick()
  first.serializeState({ durable: true })
  first.destroyAll()
  ctorCount = 0; inflight = 0; maxInflight = 0; started = []; settleStart = []
  const sm = makeSm(dir)
  sm.restoreState()
  return sm
}

describe('paced boot restore starts', () => {
  it('never has more than the bound in start() at once, starts all in saved order', async () => {
    const sm = await restoreN(10)
    assert.equal(sm.listSessions().length, 10, 'every session is registered immediately')
    assert.deepEqual(started, [0, 1, 2, 3].slice(0, RESTORE_START_CONCURRENCY))
    for (let guard = 0; guard < 50 && started.length < 10; guard++) {
      settleStart[started[started.length - 1] - (RESTORE_START_CONCURRENCY - 1)]?.()
      await tick()
      assert.ok(maxInflight <= RESTORE_START_CONCURRENCY, `maxInflight ${maxInflight}`)
    }
    for (const s of settleStart) s?.()
    await tick()
    assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    assert.ok(maxInflight <= RESTORE_START_CONCURRENCY, `maxInflight ${maxInflight}`)
    assert.equal(maxInflight, RESTORE_START_CONCURRENCY)
  })

  it('a failing start parks only that entry and the rest continue', async () => {
    const sm = await restoreN(8)
    failIdx.add(2)
    for (let guard = 0; guard < 100 && started.length < 8; guard++) {
      for (const [i, s] of settleStart.entries()) { if (s) { settleStart[i] = null; s() } }
      await tick()
    }
    for (const [i, s] of settleStart.entries()) { if (s) { settleStart[i] = null; s() } }
    await tick(); await tick()
    assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7])
    assert.equal(sm._failedRestores.size, 1, 'only the failing entry is parked')
    const [, parked] = [...sm._failedRestores][0]
    assert.match(String(parked.error?.message), /boom 2/)
    assert.equal(sm._sessions.size, 7)
  })

  it('a message to a session whose start is still queued starts it and is not silently lost', async () => {
    const sm = await restoreN(8)
    assert.equal(started.length, RESTORE_START_CONCURRENCY)
    const queuedEntry = [...sm._sessions.values()].find((e) => !e.session.began)
    assert.ok(queuedEntry, 'a session is still waiting for a slot')
    const id = [...sm._sessions.entries()].find(([, e]) => e === queuedEntry)[0]
    assert.equal(sm.promoteQueuedStart(id), true)
    assert.equal(queuedEntry.session.began, true, 'started on demand, once')
    assert.equal(sm.promoteQueuedStart(id), false, 'a second promote does not start it again')
    queuedEntry.session.sendMessage('hello')
    assert.equal(sentTo.length, 1)
    assert.equal(sentTo[0].text, 'hello')
    for (let i = 0; i < 40; i++) {
      for (const [k, s] of settleStart.entries()) { if (s) { settleStart[k] = null; s() } }
      await tick()
    }
    assert.equal(started.length, 8)
    assert.equal(new Set(started).size, 8, 'no session started twice')
  })

  it('with no more sessions than the bound, every start begins synchronously as before', async () => {
    await restoreN(RESTORE_START_CONCURRENCY)
    assert.equal(started.length, RESTORE_START_CONCURRENCY)
  })
})
