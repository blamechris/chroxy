import assert from 'node:assert/strict'

/** Record provider calls, attempted writes and outcomes separately. Queuing is not a write. */
export function outcomeRecorder(session) {
  const attempts = []
  const writes = []
  let active = null
  const send = session.sendMessage.bind(session)
  session.sendMessage = (prompt, attachments, opts = {}) => {
    const attempt = { prompt, outcomes: [], pending: true }
    attempts.push(attempt)
    const previous = active
    active = attempt
    const options = { ...opts, onInputAdmission: (outcome) => {
      attempt.outcomes.push(outcome)
      opts.onInputAdmission?.(outcome)
    } }
    const done = () => { attempt.pending = false }
    try {
      const result = send(prompt, attachments, options)
      if (result?.then) result.then(done, done)
      else done()
      return result
    } catch (err) {
      done()
      throw err
    } finally {
      active = previous
    }
  }
  return {
    attempts, writes,
    get pending() { return attempts.some((a) => a.pending) },
    write(text) {
      const attempt = active ?? attempts.findLast((a) => a.pending)
      assert.ok(attempt, 'attempted write belongs to a provider call')
      const write = { text, attempt }
      writes.push(write)
      return write
    },
  }
}

/** Use provider-call lifetime, never the queue's dispatch-window counter. */
export function assertSeedInvariant({ mgr, session, recorder, sid = 's1' }) {
  if (session._outgoingQueue.length && !recorder.pending) {
    const held = mgr._continuationSeeds.get(sid)
    assert.ok(held ? held.claimed === false : recorder.writes.some((w) => w.attempt.outcomes.some((a) => ['accepted', 'uncertain'].includes(a.status))), 'waiting queue holds no seed claim and has not lost its seed')
  }
}

export function assertSeedOutcome(ctx, { kind = 'definite', seedText, acknowledgements } = {}) {
  const { mgr, recorder, sid = 's1' } = ctx
  assertSeedInvariant(ctx)
  assert.equal(mgr.continuationSeedClaimPending(sid), false, 'no seed claim remains pending')
  if (acknowledgements) {
    assert.ok(acknowledgements.length > 0, 'next input has an acknowledgement')
    assert.ok(!acknowledgements.some((a) => a.reason === 'continuation_seed_pending'), 'next input is not refused by a seed claim')
    assert.ok(acknowledgements.some((a) => ['accepted', 'queued'].includes(a.status)), 'next input is admitted')
  }
  const classified = recorder.writes.map((w) => ({ ...w, outcome: w.attempt.outcomes.find((a) => ['accepted', 'rejected', 'uncertain'].includes(a.status)) }))
  assert.ok(classified.every((w) => w.outcome), 'every attempted write has an explicit outcome')
  const seedWrites = classified.filter((w) => w.text.includes(seedText))
  const admitted = seedWrites.filter((w) => w.outcome.status === 'accepted')
  const uncertain = seedWrites.filter((w) => w.outcome.status === 'uncertain')
  const held = mgr._continuationSeeds.get(sid)
  assert.ok(held || admitted.length || uncertain.length, 'seed is still owed or consumed by a recorded admission, never dropped at TTL')
  if (kind === 'uncertain') {
    assert.equal(uncertain.length, 1, 'exactly one uncertain seed write')
    assert.equal(admitted.length, 0, 'uncertainty is not proof of delivery')
  } else {
    assert.equal(admitted.length, 1, 'complete seed text is in exactly one admitted write')
    assert.equal(uncertain.length, 0, 'definite case has no uncertain seed write')
  }
  const counted = kind === 'uncertain' ? uncertain : admitted
  assert.equal(counted.reduce((n, w) => n + w.text.split(seedText).length - 1, 0), 1, 'complete seed occurs exactly once in consumed writes')
  const consumedAt = classified.findIndex((w) => w.text.includes(seedText) && ['accepted', 'uncertain'].includes(w.outcome.status))
  assert.ok(consumedAt >= 0, 'a recorded admission consumed the complete seed')
  assert.ok(classified.slice(consumedAt + 1).every((w) => !w.text.includes(seedText)), 'every later write is plain')
  assert.equal(held, undefined, 'consumed seed is absent')
}
