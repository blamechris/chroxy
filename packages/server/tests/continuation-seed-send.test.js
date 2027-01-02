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
  it('a provider that queues the seeded text itself (claim still held) consumes the seed', async () => {
    const store = seedStore()
    await sendWithContinuationSeed({
      sessionManager: store.sessionManager,
      sessionId: 's1',
      session: { sendMessage: (_p, _a, opts) => { opts.onInputAdmission({ status: 'queued', delivery: 'queued' }) } },
      text: 'hi',
      buildText: (item) => (item ? 'seeded hi' : 'hi'),
    })
    assert.deepEqual(store.settles, [['t1', true]], 'consumed, never returned to be sent again')
  })

  it('a flush\'s release returns only the claim that flush took', async () => {
    const store = seedStore()
    let seed = null
    let admit = null
    await sendWithContinuationSeed({
      sessionManager: store.sessionManager,
      sessionId: 's1',
      // A provider that holds the input and flushes it later (the shared queue).
      session: { sendMessage: (_p, _a, opts) => { seed = opts.continuationSeed; admit = opts.onInputAdmission; seed.release(); return undefined } },
      text: 'hi',
      buildText: (item) => (item ? 'seeded hi' : 'hi'),
    })
    assert.deepEqual(store.settles, [['t1', false]], 'the send-time claim was returned when it queued')
    const firstFlush = await seed.attach() // claims t2
    admit({ status: 'rejected', delivery: 'not_dispatched' }) // t2 returned by its refusal
    await seed.attach() // a later flush claims t3
    firstFlush.release() // the first flush's late no-outcome release
    assert.deepEqual(store.settles, [['t1', false], ['t2', false]], 't3 is left to its own send')
  })

  // #10119 (mutation M13): the two guards on the first send's no-outcome release. Each
  // covers a different path, so each has its own test.
  it('inner guard: an async send that releases, lets a flush claim, then settles with no outcome leaves the flush\'s claim alone', async () => {
    const store = seedStore()
    // `sendMessage` returns a promise while its claim is STILL held (no release before the
    // return), so the promise handler is registered; the flush then claims and the promise
    // settles: the handler's own `heldClaim === firstClaim` check is what protects t2.
    let seed = null
    let finish
    const pending = new Promise((resolve) => { finish = resolve })
    await sendWithContinuationSeed({
      sessionManager: store.sessionManager,
      sessionId: 's1',
      session: { sendMessage: (_p, _a, opts) => { seed = opts.continuationSeed; return pending } },
      text: 'hi',
      buildText: (item) => (item ? 'seeded hi' : 'hi'),
    })
    seed.release() // t1 returned after the return, so the call's handler is registered
    assert.deepEqual(store.settles, [['t1', false]])
    const flush = await seed.attach() // claims t2
    assert.equal(flush.prompt, 'seeded hi')
    finish(undefined)
    await pending
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(store.settles, [['t1', false]], 'the flush\'s claim t2 is left to its own send')
  })

  it('inner guard (async body): release, attach, then resolve with no outcome', async () => {
    const store = seedStore()
    await sendWithContinuationSeed({
      sessionManager: store.sessionManager,
      sessionId: 's1',
      session: {
        sendMessage: async (_p, _a, opts) => {
          await null
          opts.continuationSeed.release() // t1 returned
          await opts.continuationSeed.attach() // the flush claims t2
          // resolves with no outcome
        },
      },
      text: 'hi',
      buildText: (item) => (item ? 'seeded hi' : 'hi'),
    })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(store.settles, [['t1', false]], 't2 is not returned by the first send')
  })

  it('outer guard: a synchronous send that releases, attaches, then returns nothing leaves the flush\'s claim alone', async () => {
    const store = seedStore()
    await sendWithContinuationSeed({
      sessionManager: store.sessionManager,
      sessionId: 's1',
      session: {
        sendMessage: async (_p, _a, opts) => {
          opts.continuationSeed.release() // t1 returned
          await opts.continuationSeed.attach() // the flush claims t2
          return undefined
        },
      },
      text: 'hi',
      buildText: (item) => (item ? 'seeded hi' : 'hi'),
    })
    assert.deepEqual(store.settles, [['t1', false]], 't2 is not returned by the first send')
  })
})
