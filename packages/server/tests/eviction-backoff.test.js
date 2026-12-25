/**
 * #9924 — per-device memory of backpressure evictions, with decay.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EvictionBackoff, evictionBackoffKey } from '../src/eviction-backoff.js'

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

  it('records nothing for a missing or unusable key', () => {
    const b = new EvictionBackoff()
    assert.equal(b.recordEviction(undefined), 0)
    assert.equal(b.recordEviction(null), 0)
    assert.equal(b.recordEviction(''), 0)
    assert.equal(b.recordEviction('x'.repeat(321)), 0)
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

describe('#9924 evictionBackoffKey — scoped to the credential, not just the device id', () => {
  const base = { authenticated: true, deviceInfo: { deviceId: 'phone-1' } }

  it('two credentials reporting the same device id get different keys', () => {
    const a = evictionBackoffKey({ ...base, pairingCredential: 'pairing-token-a' })
    const b = evictionBackoffKey({ ...base, pairingCredential: 'pairing-token-b' })
    const primary = evictionBackoffKey({ ...base, isPrimaryToken: true })
    const principal = evictionBackoffKey({ ...base, principal: { principalId: 'agent-7' } })
    assert.ok(a && b && primary && principal)
    assert.equal(new Set([a, b, primary, principal]).size, 4)
    assert.equal(a, evictionBackoffKey({ ...base, pairingCredential: 'pairing-token-a' }), 'stable for one credential')
  })

  it('one credential cannot degrade another\'s bootstrap by reporting its device id', () => {
    const backoff = new EvictionBackoff()
    backoff.recordEviction(evictionBackoffKey({ ...base, pairingCredential: 'attacker' }))
    assert.equal(backoff.strikes(evictionBackoffKey({ ...base, isPrimaryToken: true })), 0)
    assert.equal(backoff.strikes(evictionBackoffKey({ ...base, pairingCredential: 'attacker' })), 1)
  })

  it('a client whose credential cannot be told apart gets no key (R11)', () => {
    // Neither primary, pairing nor principal (auth disabled, loopback bypass): a
    // shared class would let one such client degrade another by its device id.
    assert.equal(evictionBackoffKey({ ...base }), null)
    const backoff = new EvictionBackoff()
    assert.equal(backoff.recordEviction(evictionBackoffKey({ ...base })), 0, 'nothing recorded')
  })

  it('never carries the credential itself', () => {
    const key = evictionBackoffKey({ ...base, pairingCredential: 'secret-pairing-token-value' })
    assert.ok(!key.includes('secret-pairing-token-value'))
  })

  it('is null (nothing recorded or reduced) without authentication or a usable device id', () => {
    assert.equal(evictionBackoffKey({ ...base, authenticated: false, isPrimaryToken: true }), null)
    assert.equal(evictionBackoffKey({ authenticated: true, isPrimaryToken: true, deviceInfo: null }), null)
    assert.equal(evictionBackoffKey({ authenticated: true, isPrimaryToken: true, deviceInfo: { deviceId: '' } }), null)
    assert.equal(evictionBackoffKey({ authenticated: true, isPrimaryToken: true, deviceInfo: { deviceId: 'x'.repeat(257) } }), null)
    assert.equal(evictionBackoffKey(null), null)
  })
})
