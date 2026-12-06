/**
 * The mutation harness counts a mutant as killed only when the check fails its OWN assertion (#9313). A mutant
 * whose edit merely makes the code throw (a TypeError from a broken edit) used to pass as killed, because
 * `must()`, `rig().ticks()` and `xrig().tick()` turned any throw into an AssertionError. They now mark what they
 * convert (`crashed`), and `mustKill` / `mustKillTree` reject a marked error as a survivor. Shown both ways here.
 */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { REAL, cleanupTmp, cleanupVariants, crashAsFailure, crashKills, expectKilled, must, mustKill, rig, xrig } from './helpers/harness.js'

afterEach(() => cleanupTmp())
process.on('exit', cleanupVariants)

const crashing = () => {
  throw new TypeError('boom')
}
const harmless = [{ file: 'config.js', from: 'owner_name: null,', to: 'owner_name: null,\n  harness_strictness_probe: 1,' }]

describe('a crash is not a kill', () => {
  it('a check whose only failure is a TypeError converted by must() is a survivor', async () => {
    await assert.rejects(
      () => mustKill(() => must(crashing, 'the step'), 'a crashing mutant', harmless),
      (e) => e instanceof assert.AssertionError && /"a crashing mutant" mutant survived \(crash only\)/.test(e.message) && /TypeError: boom/.test(e.message),
    )
  })

  it('the same holds for the tick wrappers: a throw inside ticks() and tick() is marked', async () => {
    const r = rig(REAL)
    r.open = crashing
    const x = xrig(REAL)
    x.open = crashing
    for (const run of [() => r.ticks([0]), () => x.tick(0)]) {
      const err = await Promise.resolve().then(run).then(() => null, (e) => e)
      assert.ok(err instanceof assert.AssertionError && err.crashed === true && /TypeError: boom/.test(err.message), 'the converted crash is a marked assertion error')
    }
  })

  it('a raw non-assertion throw from the check is a survivor too', async () => {
    await assert.rejects(
      () => expectKilled(crashing, REAL, 'a raw throw'),
      (e) => e instanceof assert.AssertionError && /survived \(crash only\): the check threw TypeError: boom/.test(e.message),
    )
  })

  it('a check that passes on the mutant is a survivor', async () => {
    await assert.rejects(() => expectKilled(() => {}, REAL, 'a passing check'), (e) => e instanceof assert.AssertionError && /"a passing check" mutant survived$/.test(e.message))
  })

  it('a real assertion still counts as a kill, through mustKill and through must()', async () => {
    await mustKill(() => assert.equal(1, 2), 'a failed assertion', harmless)
    await mustKill(() => must(() => assert.equal(1, 2), 'the step'), 'an assertion inside must()', harmless)
    await expectKilled(() => assert.fail('x'), REAL, 'assert.fail')
  })

  it('crashKills is the explicit opt-in for a mutant whose throw is the property', async () => {
    await expectKilled(() => must(crashing), REAL, 'an opted-in crash', { crashKills: 'the throw is the property under test' })
    await assert.rejects(() => expectKilled(() => must(crashing), REAL, 'a crash without the opt-in'), /survived \(crash only\)/)
  })

  it('crashKills tags an edit list with its reason, and mustKill honours the tag only on that list', async () => {
    assert.throws(() => crashKills('', harmless), /needs a reason/)
    await mustKill(() => must(crashing), 'a tagged crash', crashKills('the throw is the property', harmless))
    await assert.rejects(() => mustKill(() => must(crashing), 'an untagged crash', harmless), /survived \(crash only\)/)
  })

  it('crashAsFailure leaves a real assertion unmarked and marks anything else', () => {
    const real = new assert.AssertionError({ message: 'm' })
    assert.equal(crashAsFailure('x', real), real)
    assert.ok(!real.crashed)
    const marked = crashAsFailure('the step', new RangeError('r'))
    assert.ok(marked instanceof assert.AssertionError && marked.crashed === true && /the step threw RangeError: r/.test(marked.message))
  })
})
