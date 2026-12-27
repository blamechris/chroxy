import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { BaseSession } from '../src/base-session.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { CliSession } from '../src/cli-session.js'
import { ClaudeByokSession } from '../src/byok-session.js'
import { APIUserAbortError } from '@anthropic-ai/sdk'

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
function wire({ output = true, stop = false, internalStop = false, result }) {
  const s = new BaseSession()
  s.on('error', () => {})
  const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
  let frame
  s.on('result', (d) => { frame = normalizer.normalize('result', d, ctx()).messages[0].msg })
  s._isBusy = true
  if (output) s.emit('stream_delta', { messageId: 'm', delta: 'hi' })
  if (stop) { s.markStopRequested(); s._noteTurnStopRequested() }
  // A scheduler / orchestration interrupt: the provider's interrupt() notes it, nobody pressed Stop.
  if (internalStop) s._noteTurnStopRequested()
  s.emit('result', result)
  return frame
}
const base = { cost: null, duration: 5, usage: null, sessionId: 's' }

describe('result wire shape for a Stop vs a stall (#10061)', () => {
  it('Codex-style stopped result after output, Stop requested and confirmed: endedByStop, no outcome', () => {
    const f = wire({ stop: true, result: { ...base, turnOutcome: 'stopped', stopRequested: true } })
    assert.equal(f.endedByStop, true)
    assert.equal(f.turnOutcome, undefined)
    assert.equal('stopRequested' in f, false)
  })
  it('SDK aborted result answering a Stop (it sets stopRequested on aborted_*): endedByStop', () => {
    const f = wire({ stop: true, result: { ...base, turnOutcome: 'stopped', interrupted: true, stopRequested: true } })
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

describe('real provider paths (#10061)', () => {
  it('a stopped result the provider did not confirm (scheduler / orchestration interrupt) has no endedByStop', () => {
    const f = wire({ stop: true, result: { ...base, turnOutcome: 'stopped', interrupted: true } })
    assert.equal('endedByStop' in f, false)
    assert.equal(f.turnOutcome, undefined, 'the chip is still suppressed for a requested Stop')
    assert.equal(f.interrupted, true)
  })

  it('claude-cli: _emitInterruptedTurnResult({ stopSignal }) after output, through its own _clearMessageState', () => {
    const s = new CliSession({ cwd: '/tmp' })
    s.on('error', () => {})
    const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
    let frame
    s.on('result', (d) => { frame = normalizer.normalize('result', d, ctx()).messages[0].msg })
    s._isBusy = true
    s._currentMessageId = 'm1'
    s.emit('stream_delta', { messageId: 'm1', delta: 'hi' })
    s.markStopRequested()
    s._noteTurnStopRequested()
    s._emitInterruptedTurnResult(5, 'user_stop', { stopSignal: true })
    assert.equal(s._stopRequestedThisTurn, false, 'the cleanup really did reset the flag first')
    assert.equal(frame.endedByStop, true)
    assert.equal(frame.turnOutcome, undefined)
    assert.equal('stopRequested' in frame, false)
  })

  it('claude-cli: the stall watchdog through the same funnel is interrupted, not endedByStop', () => {
    const s = new CliSession({ cwd: '/tmp' })
    s.on('error', () => {})
    const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
    let frame
    s.on('result', (d) => { frame = normalizer.normalize('result', d, ctx()).messages[0].msg })
    s._isBusy = true
    s._currentMessageId = 'm1'
    s.emit('stream_delta', { messageId: 'm1', delta: 'hi' })
    s._emitInterruptedTurnResult(5, 'stream_stall')
    assert.equal(frame.interrupted, true)
    assert.equal('endedByStop' in frame, false)
  })

  /** A BYOK turn that streams text, is Stopped, and whose stream then rejects with `err`. */
  async function byokFrame(err, { userStop = true } = {}) {
    const session = new ClaudeByokSession({ cwd: '/tmp' })
    session.setPermissionMode('auto')
    session._client = {
      messages: {
        stream: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } }
            if (userStop) session.markStopRequested()
            session.interrupt()
            throw err
          },
          async finalMessage() { throw err },
        }),
      },
    }
    const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
    const frames = []
    session.on('error', () => {})
    session.on('result', (d) => frames.push(normalizer.normalize('result', d, ctx()).messages[0].msg))
    await session.start()
    await session.sendMessage('go')
    await session.destroy()
    return frames
  }

  it('BYOK: a genuine abort racing the Stop is endedByStop', async () => {
    const frames = await byokFrame(new APIUserAbortError({ message: 'Request was aborted.' }))
    assert.equal(frames.length, 1)
    assert.equal(frames[0].endedByStop, true)
    assert.equal(frames[0].turnOutcome, undefined)
  })

  it('BYOK: a non-abort connection error racing the Stop is not endedByStop', async () => {
    const frames = await byokFrame(new Error('socket hang up'))
    assert.equal(frames.length, 1)
    assert.equal('endedByStop' in frames[0], false)
  })

  it('BYOK: a genuine abort from an interrupt nobody pressed Stop for (scheduler / orchestration) is not endedByStop', async () => {
    const frames = await byokFrame(new APIUserAbortError({ message: 'Request was aborted.' }), { userStop: false })
    assert.equal(frames.length, 1)
    assert.equal('endedByStop' in frames[0], false)
  })

  it('a confirmed stopped result from an internal interrupt (no user Stop) has no endedByStop', () => {
    const f = wire({ internalStop: true, result: { ...base, turnOutcome: 'stopped', interrupted: true, stopRequested: true } })
    assert.equal('endedByStop' in f, false)
    assert.equal(f.interrupted, true)
  })

  it('claude-cli: a confirmed interrupted result with no user Stop is not endedByStop', () => {
    const s = new CliSession({ cwd: '/tmp' })
    s.on('error', () => {})
    const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
    let frame
    s.on('result', (d) => { frame = normalizer.normalize('result', d, ctx()).messages[0].msg })
    s._isBusy = true
    s._currentMessageId = 'm1'
    s.emit('stream_delta', { messageId: 'm1', delta: 'hi' })
    s._noteTurnStopRequested()
    s._emitInterruptedTurnResult(5, 'user_stop', { stopSignal: true })
    assert.equal(frame.interrupted, true)
    assert.equal('endedByStop' in frame, false)
  })
})

/** Run a turn that ends with only a `stopped` event (no `result`); return its wire frame. */
function stoppedWire({ userStop = false, internalStop = false, payload }) {
  const s = new BaseSession()
  s.on('error', () => {})
  const normalizer = new EventNormalizer({ flushIntervalMs: 10 })
  let frame
  s.on('stopped', (d) => { frame = normalizer.normalize('stopped', d, ctx()).messages[0].msg })
  s._isBusy = true
  s.emit('stream_delta', { messageId: 'm', delta: 'hi' })
  if (userStop) { s.markStopRequested(); s._noteTurnStopRequested() }
  if (internalStop) s._noteTurnStopRequested()
  s.emit('stopped', payload)
  return frame
}

describe('session_stopped wire shape for a Stop vs another interrupt (#10076)', () => {
  it('a confirmed stopped after output, user Stop: session_stopped with endedByStop', () => {
    const f = stoppedWire({ userStop: true, payload: { stopRequested: true } })
    assert.equal(f.type, 'session_stopped')
    assert.equal(f.endedByStop, true)
    assert.equal('stopRequested' in f, false)
  })
  it('a confirmed stopped from a scheduler / watchdog interrupt (no user Stop): no endedByStop', () => {
    const f = stoppedWire({ internalStop: true, payload: { stopRequested: true } })
    assert.equal(f.type, 'session_stopped')
    assert.equal('endedByStop' in f, false)
  })
  it('a user Stop the provider did not confirm (no stopRequested): no endedByStop', () => {
    const f = stoppedWire({ userStop: true, payload: {} })
    assert.equal('endedByStop' in f, false)
  })
  it('endedByStop is forwarded only when exactly true', () => {
    const n = new EventNormalizer({ flushIntervalMs: 10 })
    const f = n.normalize('stopped', { endedByStop: 'yes' }, ctx()).messages[0].msg
    assert.equal('endedByStop' in f, false)
  })
})
