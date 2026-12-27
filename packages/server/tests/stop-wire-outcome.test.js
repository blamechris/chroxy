import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession } from '../src/base-session.js'
import { EventNormalizer } from '../src/event-normalizer.js'

/**
 * #10061 -- what the `result` frame says about HOW a turn ended, for the
 * clients' background notice. Drives the real BaseSession.emit() and the real
 * event normalizer: a Stop the user asked for is `endedByStop` (its chip stays
 * suppressed), a stall is `interrupted` alone.
 */
function ctx() {
  return { sessionId: 's', mode: 'multi', getSessionEntry: () => ({ session: {}, name: 'n', cwd: '/tmp', provider: 'claude-sdk' }) }
}

/** Run a turn, return the `result` wire frame the normalizer produces. */
function wire({ output = true, stop = false, result }) {
  const s = new BaseSession()
  s.on('error', () => {})
  const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
  let frame
  s.on('result', (d) => { frame = normalizer.normalize('result', d, ctx()).messages[0].msg })
  s._isBusy = true
  if (output) s.emit('stream_delta', { messageId: 'm', delta: 'hi' })
  if (stop) { s.markStopRequested(); s._noteTurnStopRequested() }
  s.emit('result', result)
  return frame
}
const base = { cost: null, duration: 5, usage: null, sessionId: 's' }

describe('result wire shape for a Stop vs a stall (#10061)', () => {
  it('Codex-style stopped result after output, Stop requested: endedByStop, no outcome', () => {
    const f = wire({ stop: true, result: { ...base, turnOutcome: 'stopped' } })
    assert.equal(f.endedByStop, true)
    assert.equal(f.turnOutcome, undefined)
    assert.equal('stopRequested' in f, false)
  })
  it('SDK aborted result answering a Stop (stopped, no stopRequested): endedByStop', () => {
    const f = wire({ stop: true, result: { ...base, turnOutcome: 'stopped', interrupted: true } })
    assert.equal(f.endedByStop, true)
    assert.equal(f.turnOutcome, undefined)
  })
  it('claude-cli synthetic Stop result after output: endedByStop', () => {
    const f = wire({ stop: true, result: { ...base, interrupted: true, stopRequested: true } })
    assert.equal(f.endedByStop, true)
    assert.equal(f.turnOutcome, undefined)
    assert.equal(f.interrupted, true)
    assert.equal('stopRequested' in f, false)
  })
  it('claude-cli stall watchdog result (no stopRequested): interrupted, not endedByStop', () => {
    const f = wire({ result: { ...base, interrupted: true } })
    assert.equal(f.interrupted, true)
    assert.equal('endedByStop' in f, false)
  })
  it('a stall during a requested Stop that did not say stopRequested is not endedByStop', () => {
    const f = wire({ stop: true, result: { ...base, interrupted: true } })
    assert.equal('endedByStop' in f, false)
  })
  it('a Stop before any output stays stopped_before_output and nothing more', () => {
    const f = wire({ output: false, stop: true, result: { ...base, interrupted: true, stopRequested: true } })
    assert.equal(f.turnOutcome, 'stopped_before_output')
    assert.equal('endedByStop' in f, false)
  })
  it('a provider stop that cancelled on its own (no Stop requested) keeps its outcome', () => {
    const f = wire({ result: { ...base, turnOutcome: 'stopped' } })
    assert.equal(f.turnOutcome, 'stopped')
    assert.equal('endedByStop' in f, false)
  })
})
