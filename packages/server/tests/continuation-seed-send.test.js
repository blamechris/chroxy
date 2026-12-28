/**
 * #10116: two settle rules of `sendWithContinuationSeed`, driven directly with a stand-in
 * seed store, for paths no in-tree provider takes today.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { sendWithContinuationSeed } from '../src/continuation-seed-send.js'

/** A seed store that hands out numbered claims and records every settle. */
function seedStore() {
  let n = 0
  const settles = []
  return {
    settles,
    sessionManager: {
      claimContinuationSeed: () => ({ token: `t${++n}`, item: { kind: 'seed' } }),
      settleContinuationSeed: (_id, token, consumed) => settles.push([token, consumed]),
    },
  }
}

describe('sendWithContinuationSeed settle rules (#10116)', () => {
  it('a provider that queues the seeded text itself (claim still held) consumes the seed', () => {
    const store = seedStore()
    sendWithContinuationSeed({
      sessionManager: store.sessionManager,
      sessionId: 's1',
      session: { sendMessage: (_p, _a, opts) => { opts.onInputAdmission({ status: 'queued', delivery: 'queued' }) } },
      text: 'hi',
      buildText: (item) => (item ? 'seeded hi' : 'hi'),
    })
    assert.deepEqual(store.settles, [['t1', true]], 'consumed, never returned to be sent again')
  })

  it('a flush\'s release returns only the claim that flush took', () => {
    const store = seedStore()
    let seed = null
    let admit = null
    sendWithContinuationSeed({
      sessionManager: store.sessionManager,
      sessionId: 's1',
      // A provider that holds the input and flushes it later (the shared queue).
      session: { sendMessage: (_p, _a, opts) => { seed = opts.continuationSeed; admit = opts.onInputAdmission; seed.release(); return undefined } },
      text: 'hi',
      buildText: (item) => (item ? 'seeded hi' : 'hi'),
    })
    assert.deepEqual(store.settles, [['t1', false]], 'the send-time claim was returned when it queued')
    const firstFlush = seed.attach() // claims t2
    admit({ status: 'rejected', delivery: 'not_dispatched' }) // t2 returned by its refusal
    seed.attach() // a later flush claims t3
    firstFlush.release() // the first flush's late no-outcome release
    assert.deepEqual(store.settles, [['t1', false], ['t2', false]], 't3 is left to its own send')
  })
})
