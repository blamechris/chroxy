import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession } from '../src/base-session.js'
import { EventNormalizer } from '../src/event-normalizer.js'

/**
 * #10076 -- a user Stop that ends a turn AFTER output with only a `stopped` event
 * (SDK AbortError, ACP `cancelled`, jsonl child exit) is answered with one synthesized
 * `result` (`interrupted` + `endedByStop`, no chip) emitted before the `stopped`.
 * Drives the real BaseSession.emit() and the real normalizer.
 */
function ctx() {
  return { sessionId: 's', mode: 'multi', getSessionEntry: () => ({ session: {}, name: 'n', cwd: '/tmp', provider: 'claude-sdk' }) }
}

/** Collect the wire frames of every `result` / `stopped` the session emits, in order. */
function run({ output = true, userStop = false, internalStop = false, providerResult = false, stopped = { stopRequested: true } }) {
  const s = new BaseSession()
  s.on('error', () => {})
  const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
  const frames = []
  for (const ev of ['result', 'stopped']) {
    s.on(ev, (d) => { for (const m of normalizer.normalize(ev, d, ctx()).messages) frames.push(m.msg) })
  }
  s._isBusy = true
  if (output) s.emit('stream_delta', { messageId: 'm', delta: 'hi' })
  if (userStop) { s.markStopRequested(); s._noteTurnStopRequested() }
  if (internalStop) s._noteTurnStopRequested()
  if (providerResult) s.emit('result', { cost: 0.01, duration: 5, usage: null, sessionId: 's' })
  s.emit('stopped', stopped)
  return { s, frames: frames.filter((f) => f.type === 'result' || f.type === 'session_stopped') }
}

describe('a user Stop after output with no result of its own (#10076)', () => {
  it('SDK AbortError shape: one synthesized result (interrupted, endedByStop, no outcome), then session_stopped', () => {
    const { frames } = run({ userStop: true })
    assert.deepEqual(frames.map((f) => f.type), ['result', 'session_stopped'])
    assert.equal(frames[0].endedByStop, true)
    assert.equal(frames[0].interrupted, true)
    assert.equal(frames[0].turnOutcome, undefined)
    assert.equal('stopRequested' in frames[0], false)
    assert.equal('endedByStop' in frames[1], false, 'session_stopped itself carries nothing new')
  })
  it('a scheduler / watchdog stop (Stop not armed by the user): no result', () => {
    const { frames } = run({ internalStop: true })
    assert.deepEqual(frames.map((f) => f.type), ['session_stopped'])
  })
  it('a stopped the provider did not confirm (no stopRequested): no result', () => {
    const { frames } = run({ userStop: true, stopped: {} })
    assert.deepEqual(frames.map((f) => f.type), ['session_stopped'])
  })
  it('the provider already sent its result (jsonl / gemini): no second result', () => {
    const { frames } = run({ userStop: true, providerResult: true })
    assert.deepEqual(frames.map((f) => f.type), ['result', 'session_stopped'])
    assert.equal('endedByStop' in frames[0], false)
  })
  it('a Stop before any output stays stopped_before_output only', () => {
    const { frames } = run({ output: false, userStop: true })
    assert.deepEqual(frames.map((f) => f.type), ['result', 'session_stopped'])
    assert.equal(frames[0].turnOutcome, 'stopped_before_output')
    assert.equal('endedByStop' in frames[0], false)
  })
  it('flags the marker emitted so jsonl does not add its fallback result', () => {
    const { s } = run({ userStop: true })
    assert.equal(s._stopMarkerEmitted, true)
  })
  it('a new turn starts clean: a later stop is synthesized again', () => {
    const { s } = run({ userStop: true })
    s._isBusy = false
    s._isBusy = true
    s.emit('stream_delta', { messageId: 'm2', delta: 'hi' })
    s.markStopRequested()
    const results = []
    s.on('result', (d) => results.push(d))
    s.emit('stopped', { stopRequested: true })
    assert.equal(results.length, 1)
  })
})
