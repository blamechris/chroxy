/**
 * #9924 — per-device memory of backpressure evictions, with decay.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EvictionBackoff } from '../src/eviction-backoff.js'

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

describe('#9924 EvictionBackoff', () => {
  it('counts evictions per device', () => {
    const c = clock()
    const b = new EvictionBackoff({ now: c.now })
    assert.equal(b.strikes('phone'), 0)
    assert.equal(b.recordEviction('phone'), 1)
    assert.equal(b.recordEviction('phone'), 2)
    assert.equal(b.strikes('phone'), 2)
    assert.equal(b.strikes('laptop'), 0, 'another device is unaffected')
  })

  it('forgets a device once decayMs passes without another eviction', () => {
    const c = clock()
    const b = new EvictionBackoff({ now: c.now, decayMs: 60_000 })
    b.recordEviction('phone')
    c.advance(59_999)
    assert.equal(b.strikes('phone'), 1)
    b.recordEviction('phone')
    c.advance(59_999)
    assert.equal(b.strikes('phone'), 2, 'a new eviction restarts the decay window')
    c.advance(1)
    assert.equal(b.strikes('phone'), 0)
  })

  it('records nothing for a missing or unusable device id', () => {
    const b = new EvictionBackoff()
    assert.equal(b.recordEviction(undefined), 0)
    assert.equal(b.recordEviction(null), 0)
    assert.equal(b.recordEviction(''), 0)
    assert.equal(b.recordEviction('x'.repeat(257)), 0)
    assert.equal(b.strikes(undefined), 0)
  })

  it('is bounded: the least recently evicted device is forgotten first', () => {
    const b = new EvictionBackoff({ maxDevices: 3 })
    for (const d of ['a', 'b', 'c']) b.recordEviction(d)
    b.recordEviction('a')
    b.recordEviction('d')
    assert.equal(b.strikes('b'), 0, 'b was the least recently evicted')
    assert.equal(b.strikes('a'), 2)
    assert.equal(b.strikes('c'), 1)
    assert.equal(b.strikes('d'), 1)
  })
})
