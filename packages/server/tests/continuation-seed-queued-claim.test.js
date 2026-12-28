/**
 * #10088 — a continuation claim stays held past its TTL while its send is still queued,
 * but only while the queue can actually drain, and never past an absolute cap.
 * Real SessionManager and real CliSession (never started).
 */
import { describe, it, beforeEach, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/session-manager.js'
import { CliSession } from '../src/cli-session.js'
import { BaseSession } from '../src/base-session.js'
import { buildContinuationSeed } from '../src/archive-continuation.js'

const tmp = mkdtempSync(join(tmpdir(), 'seed-queued-claim-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const TTL = 2 * 60 * 1000

describe('queued continuation claim (#10088)', () => {
  let mgr, session
  beforeEach(() => {
    mgr = new SessionManager({ skipPreflight: true, maxSessions: 3, stateFilePath: join(tmp, `s-${Math.random().toString(36).slice(2)}.json`) })
    session = new CliSession({ cwd: '/tmp' })
    mgr._sessions.set('s1', { session, name: 'S', cwd: '/tmp' })
    const seed = buildContinuationSeed([{ type: 'message', messageType: 'user_input', content: 'archived' }])
    mgr._continuationSeeds.set('s1', { seed: { ...seed, name: 'Old', archivedAt: 1 }, claimed: false, claimedAt: 0 })
    // The first input: claimed, then parked in the CLI startup queue.
    assert.ok(mgr.claimContinuationSeed('s1', 'u1').token)
    session._pendingQueue.push({ prompt: 'p', attachments: [], options: { clientMessageId: 'u1' } })
  })
  afterEach(() => { session._child = null; try { session.destroy() } catch {} })

  const age = (ms) => { mgr._continuationSeeds.get('s1').claimedAt = Date.now() - ms }

  it('control: parked behind a start that is coming, a claim past its TTL stays held', () => {
    age(TTL + 1000)
    assert.deepEqual(mgr.claimContinuationSeed('s1', 'u2'), { busy: true })
  })

  it('a Stop while the first input is parked: past the TTL the claim expires and the next input is admitted', () => {
    session._stoppedByUser = true
    age(TTL + 1000)
    const next = mgr.claimContinuationSeed('s1', 'u2')
    assert.notDeepEqual(next, { busy: true })
    assert.equal(next, null, 'counted consumed: the parked message carries the seed in its text, once')
  })

  it('a spawn refusal while parked: the same', () => {
    session._spawnRefusal = Object.assign(new Error('refused'), { code: 'turn_refused' })
    age(TTL + 1000)
    assert.equal(mgr.claimContinuationSeed('s1', 'u2'), null)
  })

  it('the absolute cap: a claim older than 10x the TTL expires even while its send is queued', () => {
    age(10 * TTL + 1000)
    mgr._continuationSeeds.get('s1').firstClaimedAt = Date.now() - 10 * TTL - 1000
    assert.equal(mgr.claimContinuationSeed('s1', 'u2'), null)
  })

  it('a refresh does not move the cap: a claim just refreshed, but older than the cap, is expired', () => {
    mgr._continuationSeeds.get('s1').firstClaimedAt = Date.now() - 10 * TTL - 1000
    mgr.refreshContinuationSeedClaim('s1', mgr._continuationSeeds.get('s1').token)
    assert.ok(Date.now() - mgr._continuationSeeds.get('s1').claimedAt < 1000, 'zero time since the refresh')
    assert.equal(mgr.claimContinuationSeed('s1', 'u2'), null)
  })

  it('a Stop within the TTL (right after the refresh at queued): the next input is admitted at once', () => {
    mgr.refreshContinuationSeedClaim('s1', mgr._continuationSeeds.get('s1').token)
    session._stoppedByUser = true
    age(5000)
    assert.equal(session.strandsQueuedInput('u1'), true)
    assert.equal(mgr.claimContinuationSeed('s1', 'u2'), null)
  })

  it('a spawn refusal within the TTL: the same', () => {
    session._spawnRefusal = Object.assign(new Error('refused'), { code: 'turn_refused' })
    age(5000)
    assert.equal(mgr.claimContinuationSeed('s1', 'u2'), null)
  })

  it('a crash whose respawn is refused with the first input in the outgoing queue: the next input is admitted', () => {
    session._pendingQueue.length = 0
    session.enqueueOutgoingMessage({ prompt: 'p', attachments: [], sendOptions: { clientMessageId: 'u1' } })
    assert.equal(session._child, null)
    // A live-looking start is coming: held.
    age(5000)
    assert.equal(session.strandsQueuedInput('u1'), false)
    session._spawnRefusal = Object.assign(new Error('refused'), { code: 'turn_refused' })
    assert.equal(session.strandsQueuedInput('u1'), true)
    assert.equal(mgr.claimContinuationSeed('s1', 'u2'), null)
  })

  it('a live child will drain its outgoing queue: never stranded', () => {
    session._pendingQueue.length = 0
    session.enqueueOutgoingMessage({ prompt: 'p', attachments: [], sendOptions: { clientMessageId: 'u1' } })
    session._spawnRefusal = Object.assign(new Error('refused'), { code: 'turn_refused' })
    session._child = {}
    assert.equal(session.strandsQueuedInput('u1'), false)
  })

  it('a destroyed session holds nothing, and a base session never strands', () => {
    session._destroying = true
    assert.equal(session.holdsQueuedInput('u1'), false)
    assert.equal(session.strandsQueuedInput('u1'), true)
    assert.equal(new BaseSession({ cwd: '/tmp' }).strandsQueuedInput('u1'), false)
    session._destroying = false
  })
})
