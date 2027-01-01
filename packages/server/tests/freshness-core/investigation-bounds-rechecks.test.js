/** The paid-recheck budget scenario has its own per-file timeout budget. */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { REAL, cleanupTmp, cleanupVariants, mustKill } from './helpers/harness.js'
import { ACTIVITY, at, drive, edit, makeWorld, perTick, running } from './helpers/investigation-world.js'

afterEach(() => cleanupTmp())
process.on('exit', cleanupVariants)

const proves = (name, check, mutants = {}) =>
  describe(name, () => {
    it('holds on the real code', async () => {
      await check(REAL)
    })
    for (const [label, edits] of Object.entries(mutants)) it(`mutant "${label}" fails it`, () => mustKill(check, label, edits))
  })

proves(
  'bounds: rechecks that need their own read draw on their own budget, never on the cycles, and all get a turn',
  (M) => {
    const N = 10
    const ids = Array.from({ length: N }, (_, i) => `w${String(i).padStart(2, '0')}`)
    const w = makeWorld(Object.fromEntries(ids.map((id) => [id, { report: running(), native: { turn_in_flight: true } }])))
    const times = Array.from({ length: 16 }, (_, i) => at(i + 2))
    const res = drive(M, { caps: ACTIVITY, w, times, config: { investigation_budget_per_tick: 3, recheck_budget_per_tick: 2 } })

    for (const [tick, bodies] of perTick(res)) {
      const cycles = bodies.filter((b) => b.trigger !== 'recheck').length
      const rechecks = bodies.filter((b) => b.trigger === 'recheck').length
      assert.ok(cycles <= 3, `tick ${tick}: ${cycles} cycles`)
      assert.ok(rechecks <= 2, `tick ${tick}: ${rechecks} rechecks that read`)
    }
    // Reads: each session once, a cycle's re-read and activity read, a recheck's activity read.
    for (const time of times) {
      const reads = w.log.filter((l) => l.call === 'read' && l.now === time).length
      assert.ok(reads <= N + 3 * 2 + 2, `reads at ${time}: ${reads}`)
    }
    const rechecked = new Set(res.closes.filter((c) => c.body.trigger === 'recheck').map((c) => c.session.native_id))
    assert.equal(rechecked.size, N, 'every working session is rechecked')
    assert.equal(res.bodies.filter((b) => b.trigger !== 'recheck').length, N, 'one cycle each; a working session needs no second')
  },
  {
    'no recheck budget': [edit('policy.js', '.slice(0, recheckBudget)', '.slice(0, recheckBudget + 100)')],
    'the same sessions win every tick': [edit('policy.js', '.sort((a, b) => (a.lastInvestigatedAt ?? 0) - (b.lastInvestigatedAt ?? 0) || cmpStr(a.key, b.key))', '.sort((a, b) => cmpStr(a.key, b.key))')],
    'rechecks are not counted against the tick': [edit('investigation.js', 'recheckBudget: Math.max(0, cfg.recheck_budget_per_tick - usedPaid),', 'recheckBudget: Infinity,')],
  },
)
