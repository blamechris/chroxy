import { it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { validateOutbound } from '../src/ws-outbound-schemas.js'
import { buildRetryAttemptFrames } from './retry-attempt-fixtures.js'

for (const refuseAgain of [false, true]) {
  it(`server frames identify each retry attempt (refuseAgain=${refuseAgain})`, async () => {
    const frames = await buildRetryAttemptFrames(refuseAgain)
    const path = new URL(`./fixtures/retry-attempt-${refuseAgain ? 'refused' : 'accepted'}.json`, import.meta.url)
    if (process.env.UPDATE_RETRY_FIXTURES === '1') writeFileSync(path, JSON.stringify(frames, null, 2) + '\n')
    for (const stage of Object.values(frames)) {
      for (const frame of [...stage.live, ...stage.history, ...stage.seqLessHistory, stage.snapshot]) {
        assert.deepEqual(validateOutbound(frame), { ok: true }, `valid ${frame.type} frame with declared fields`)
      }
    }
    const ack = frames.resent.live.filter((f) => f.type === 'input_ack').at(-1)
    assert.equal(ack.attempt, 3)
    const rows = frames.resent.history.filter((f) => f.messageId === 'b1')
    assert.deepEqual(rows.map((r) => r.attempt), [2, 3])
    assert.equal(rows[0].supersededByAttempt, 3)
    assert.equal(rows[1].notSentReason, refuseAgain ? 'refused' : undefined)
    assert.deepEqual(frames.resent.snapshot.droppedClientMessageIds ?? [], refuseAgain ? ['b1'] : [])
    if (refuseAgain) assert.equal(frames.resent.snapshot.attempts.b1, 3)
    for (const f of frames.refused.live.filter((f) => f.clientMessageId === 'b1')) assert.equal(f.attempt, 2)
    assert.deepEqual(frames, JSON.parse(readFileSync(path, 'utf8')), 'checked-in client fixtures match server-produced frames')
  })
}

it('attempt counters survive history trimming', async () => {
  const frames = await buildRetryAttemptFrames(false, (mgr) => mgr._history.setHistory('s1', []))
  assert.equal(frames.resent.live.find((f) => f.clientMessageId === 'b1').attempt, 3)
})

it('persisted history seeds an empty in-memory counter', async () => {
  const frames = await buildRetryAttemptFrames(false, (mgr, session) => {
    session._inputAttemptSeq = undefined
    const persisted = mgr.getHistory('s1').map((row) => mgr._history.truncateEntry(row))
    mgr._history.setHistory('s1', persisted)
  })
  assert.equal(frames.resent.live.find((f) => f.clientMessageId === 'b1').attempt, 3)
})
