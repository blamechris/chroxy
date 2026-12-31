/** The many-session cycle budget scenario has its own per-file timeout budget. */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { REAL, cleanupTmp, cleanupVariants, mustKill } from './helpers/harness.js'
import { at, drive, edit, forSession, makeWorld, perTick, running } from './helpers/investigation-world.js'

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
  'bounds: many stale sessions are investigated at most the budget per tick, one per session, two cycles per onset, first cycles first',
  (M) => {
    const N = 24
    const BUDGET = 2
    const ids = Array.from({ length: N }, (_, i) => `s${String(i).padStart(2, '0')}`)
    const w = makeWorld(Object.fromEntries(ids.map((id) => [id, { report: running() }])))
    const times = Array.from({ length: 30 }, (_, i) => at(i + 2))
    const res = drive(M, { w, times, config: { investigation_budget_per_tick: BUDGET } })

    for (const [tick, bodies] of perTick(res)) {
      assert.ok(bodies.length <= BUDGET, `tick ${tick} ran ${bodies.length} investigations, over the budget of ${BUDGET}`)
    }
    const perSession = new Map()
    for (const c of res.closes) {
      const key = `${c.session.native_id}|${c.refs.tick}`
      perSession.set(key, (perSession.get(key) ?? 0) + 1)
    }
    assert.ok([...perSession.values()].every((n) => n === 1), 'one investigation per session per tick')
    for (const id of ids) assert.deepEqual(forSession(res, id).map((b) => b.cycle), [1, 2], `${id}: two cycles, no third`)

    const cycles = res.bodies.map((b) => b.cycle)
    const firstSecond = cycles.indexOf(2)
    assert.equal(cycles.slice(0, firstSecond).filter((c) => c === 1).length, N, 'every first cycle ran before any second')
    assert.equal(res.bodies.length, 2 * N)
    const lastTick = res.ticks[res.ticks.length - 1].tickId
    assert.equal(perTick(res).get(lastTick)?.length ?? 0, 0, 'quiet once every session has had its cycles')

    // The reads: every session once per tick, plus each investigation's own.
    for (const time of times) {
      const reads = w.log.filter((l) => l.call === 'read' && l.now === time).length
      assert.ok(reads <= N + BUDGET, `reads at ${time}: ${reads}`)
    }
  },
  {
    'no budget': [edit('investigation.js', 'cycleBudget: Math.max(0, cfg.investigation_budget_per_tick - usedCycles),', 'cycleBudget: Infinity,')],
    'one over the budget': [edit('policy.js', '.slice(0, cycleBudget)', '.slice(0, cycleBudget + 1)')],
    'second cycles are not behind first': [edit('policy.js', '.sort((a, b) => a.cycle - b.cycle || a.onsetSeq - b.onsetSeq || cmpStr(a.key, b.key))', '.sort((a, b) => a.onsetSeq - b.onsetSeq || cmpStr(a.key, b.key))')],
    'a third cycle': [edit('policy.js', 'maxCycles: 2,', 'maxCycles: 3,')],
  },
)
