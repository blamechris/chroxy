import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  TURN_OUTCOMES,
  isTurnOutcome,
  isMarkedTurnOutcome,
  describeTurnOutcome,
  turnCompletionNoticeText,
} from '../src/turn-outcome.ts'
import { ServerResultSchema } from '../src/schemas/server/stream.ts'

/**
 * #7326 -- how a TURN ended, as the `result` frame says it, and the wording both
 * clients show for the three outcomes that deserve a marker.
 */

describe('ServerResultSchema.turnOutcome (#7326)', () => {
  it('is optional: an older server that never sends it still parses, and the key stays absent', () => {
    const r = ServerResultSchema.safeParse({ type: 'result', cost: 0.01 })
    assert.ok(r.success)
    assert.equal('turnOutcome' in r.data, false)
  })

  for (const outcome of TURN_OUTCOMES) {
    it(`carries "${outcome}" through the parse (a stripped field would silently revert the UI to "finished")`, () => {
      const r = ServerResultSchema.safeParse({ type: 'result', turnOutcome: outcome, timestamp: 1700000000000 })
      assert.ok(r.success)
      assert.equal(r.data.turnOutcome, outcome)
      assert.equal(r.data.timestamp, 1700000000000)
    })
  }

  it('rejects a value outside the closed vocabulary', () => {
    assert.equal(ServerResultSchema.safeParse({ type: 'result', turnOutcome: 'max_tokens' }).success, false)
    assert.equal(ServerResultSchema.safeParse({ type: 'result', turnOutcome: '' }).success, false)
    assert.equal(ServerResultSchema.safeParse({ type: 'result', turnOutcome: null }).success, false)
  })
})

describe('turn outcome vocabulary (#7326)', () => {
  it('is exactly the six values that are a wire contract', () => {
    assert.deepEqual([...TURN_OUTCOMES], ['completed', 'truncated', 'refused', 'stopped', 'interrupted', 'stopped_before_output'])
  })

  it('isTurnOutcome accepts the six and nothing else', () => {
    for (const v of TURN_OUTCOMES) assert.ok(isTurnOutcome(v), v)
    for (const v of ['end_turn', 'refusal', 'cancelled', 'Truncated', '', null, undefined, 3, {}]) {
      assert.equal(isTurnOutcome(v), false, String(v))
    }
  })

  it('isMarkedTurnOutcome excludes completed: a finished turn gets no marker', () => {
    assert.equal(isMarkedTurnOutcome('completed'), false)
    for (const v of ['truncated', 'refused', 'stopped', 'interrupted', 'stopped_before_output']) assert.ok(isMarkedTurnOutcome(v), v)
    assert.equal(isMarkedTurnOutcome('something-newer'), false)
  })

  it('describeTurnOutcome words each marked outcome, and returns null for the rest', () => {
    assert.equal(describeTurnOutcome('truncated').label, 'Reply cut off')
    assert.equal(describeTurnOutcome('refused').label, 'The model declined')
    assert.equal(describeTurnOutcome('stopped').label, 'Stopped')
    assert.equal(describeTurnOutcome('interrupted').label, 'Interrupted: connection lost')
    assert.equal(describeTurnOutcome('stopped_before_output').label, 'Stopped before a reply')
    for (const marked of ['truncated', 'refused', 'stopped', 'stopped_before_output']) {
      assert.ok(describeTurnOutcome(marked).detail.length > 0, `${marked}: a sentence for the tooltip`)
    }
    assert.equal(describeTurnOutcome('completed'), null)
    assert.equal(describeTurnOutcome(undefined), null)
    assert.equal(describeTurnOutcome('newer-server-value'), null)
  })
})

describe('turnCompletionNoticeText (#10061)', () => {
  it('words each outcome', () => {
    assert.equal(turnCompletionNoticeText('completed'), 'Task completed')
    assert.equal(turnCompletionNoticeText('stopped'), 'Task stopped')
    assert.equal(turnCompletionNoticeText('interrupted'), 'Task interrupted')
    assert.equal(turnCompletionNoticeText('refused'), 'Request refused')
    assert.equal(turnCompletionNoticeText('truncated'), 'Response cut off')
  })
  it('raises nothing for stopped_before_output', () => {
    assert.equal(turnCompletionNoticeText('stopped_before_output', true), null)
  })
  it('reads the interrupted flag only when no outcome is given', () => {
    assert.equal(turnCompletionNoticeText(undefined, true), 'Task interrupted')
    assert.equal(turnCompletionNoticeText(undefined, false), 'Task completed')
    assert.equal(turnCompletionNoticeText('refused', true), 'Request refused')
  })
  it('endedByStop says stopped, below an explicit outcome and above interrupted', () => {
    assert.equal(turnCompletionNoticeText(undefined, true, true), 'Task stopped')
    assert.equal(turnCompletionNoticeText(undefined, undefined, true), 'Task stopped')
    assert.equal(turnCompletionNoticeText('refused', true, true), 'Request refused')
    assert.equal(turnCompletionNoticeText('stopped_before_output', true, true), null)
  })
  it('falls back to completed for unknown outcomes', () => {
    assert.equal(turnCompletionNoticeText('paused_for_review'), 'Task completed')
  })
  it('the result schema accepts the interrupted flag', () => {
    const r = ServerResultSchema.safeParse({ type: 'result', cost: null, duration: 1, usage: null, interrupted: true, endedByStop: true })
    assert.equal(r.success, true)
  })
})
