/**
 * #10116: the one bounded retry routine for a daemon wake a continued session could not
 * take yet (seed-wake-retry.js), shared by the CI watcher's parked wakes and the mailbox's
 * owed nudges. Driven with fake timers.
 */
import { describe, it, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  createSeedWakeRetry,
  SEED_WAKE_RETRY_GIVE_UP_MS,
} from '../src/seed-wake-retry.js'
import { isSeedRefusal } from '../src/continuation-seed-send.js'

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 }))
afterEach(() => mock.timers.reset())
/** Advance the fake clock a second at a time (one big tick shows the final time to every timer). */
const advance = (ms) => { for (let t = 0; t < ms; t += 1000) mock.timers.tick(1000) }

/** A retry whose attempts are recorded (as seconds since start) and answer `results` in turn. */
function retryWith(results = []) {
  const at = []
  const gaveUp = []
  const start = Date.now()
  const retry = createSeedWakeRetry({
    attempt: () => { at.push((Date.now() - start) / 1000); return results.shift() ?? 'wait' },
    onGiveUp: () => gaveUp.push((Date.now() - start) / 1000),
  })
  return { retry, at, gaveUp }
}

describe('seed-wake-retry (#10116)', () => {
  it('backs off 15 s, 30 s, 60 s, then every 5 minutes, and gives up at 30 minutes', () => {
    const { retry, at, gaveUp } = retryWith()
    retry.start()
    advance(SEED_WAKE_RETRY_GIVE_UP_MS + 60_000)
    assert.deepEqual(at, [15, 45, 105, 405, 705, 1005, 1305, 1605, 1800])
    assert.deepEqual(gaveUp, [1800], 'gave up once, at 30 minutes')
    assert.equal(retry.finished, true)
  })

  it('stops after an attempt reports done; no give-up', () => {
    const { retry, at, gaveUp } = retryWith(['wait', 'done'])
    retry.start()
    advance(SEED_WAKE_RETRY_GIVE_UP_MS)
    assert.deepEqual(at, [15, 45])
    assert.deepEqual(gaveUp, [])
  })

  it('poke attempts at once and re-arms the backoff from there', () => {
    const { retry, at } = retryWith()
    retry.start()
    advance(5_000)
    retry.poke()
    assert.deepEqual(at, [5])
    advance(30_000)
    assert.deepEqual(at, [5, 35], 'the next step of the backoff, counted from the poke')
  })

  it('cancel clears the timer: no attempt and no give-up afterwards', () => {
    const { retry, at, gaveUp } = retryWith()
    retry.start()
    retry.cancel()
    retry.poke()
    advance(SEED_WAKE_RETRY_GIVE_UP_MS * 2)
    assert.deepEqual(at, [])
    assert.deepEqual(gaveUp, [])
  })

  it('a throwing attempt counts as wait', () => {
    let n = 0
    const retry = createSeedWakeRetry({ attempt: () => { if (++n === 1) throw new Error('boom'); return 'done' } })
    retry.start()
    advance(15_000)
    assert.equal(retry.finished, false)
    advance(30_000)
    assert.equal(n, 2)
    assert.equal(retry.finished, true)
  })

  it('parks a wake for every seed refusal, including an attach that failed at a queued flush', () => {
    const refused = (reason) => isSeedRefusal({ status: 'rejected', delivery: 'not_dispatched', reason })
    assert.equal(refused('continuation_seed_pending'), true)
    assert.equal(refused('continuation_seed_unpersisted'), true)
    assert.equal(refused('continuation_seed_unavailable'), true)
    assert.equal(refused('busy'), false)
    assert.equal(isSeedRefusal({ status: 'accepted', reason: 'continuation_seed_pending' }), false)
  })
})
