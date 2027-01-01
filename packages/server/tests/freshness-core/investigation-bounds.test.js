/** The remaining investigation bounds; the two slowest scenarios live in separate files. */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { REAL, cleanupTmp, cleanupVariants, mustKill } from './helpers/harness.js'
import { NATIVE, at, drive, edit, makeWorld, perTick, readsOf, running } from './helpers/investigation-world.js'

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
  'bounds: a source whose every session fails is one investigation and its reads do not grow with the sessions',
  (M) => {
    const N = 24
    const w = makeWorld(Object.fromEntries(Array.from({ length: N }, (_, i) => [`e${i}`, { fail: true }])))
    const times = [at(1), at(2), at(3), at(4)]
    const res = drive(M, { w, times })
    assert.deepEqual(res.bodies.map((b) => [b.source_level, b.cycle, b.classification]), [[true, 1, 'source_unreachable']], 'one, and none after an unreachable verdict')
    for (const time of times) {
      const reads = w.log.filter((l) => l.call === 'read' && l.now === time).length
      assert.ok(reads <= N + 2, `reads at ${time}: ${reads}`)
    }
  },
  { 'each session is investigated too': [edit('investigation.js', "if (trigger === 'repeated_error' && srcHeld) return", '')] },
)

proves(
  'bounds: a session with two candidates in one tick is investigated once, by the higher-priority trigger',
  (M) => {
    // Tick 1: both sessions are stale and working, so each closes a first cycle. Tick 2: `a` drops
    // out of the listing (a dropped_from_list candidate) while its closed `working_unreported`
    // investigation of the same report still makes it due for a recheck: two candidates for `a`.
    const w = makeWorld({ a: { report: running(), native: { turn_in_flight: true } }, b: { report: running(), native: { turn_in_flight: true } } })
    const res = drive(M, {
      caps: NATIVE,
      w,
      times: [at(2), at(3), at(4)],
      hook: (i, time, world) => {
        if (i === 1) world.s.a.listed = false
      },
    })
    const tick2 = res.ticks[1].tickId
    const ofA = res.closes.filter((c) => c.session.native_id === 'a' && c.refs.tick === tick2)
    assert.deepEqual(ofA.map((c) => [c.body.trigger, c.body.classification]), [['dropped_from_list', 'gone']], 'one investigation of the session in the tick, the higher-priority trigger')
    const perSession = new Map()
    for (const c of res.closes) perSession.set(`${c.session.native_id}|${c.refs.tick}`, (perSession.get(`${c.session.native_id}|${c.refs.tick}`) ?? 0) + 1)
    assert.ok([...perSession.values()].every((n) => n === 1), 'never two in one tick')
    assert.deepEqual(res.closes.filter((c) => c.session.native_id === 'b' && c.refs.tick === tick2).map((c) => c.body.trigger), ['recheck'], 'the other session is unaffected')
  },
  {
    'no dedupe, every candidate runs': [edit('policy.js', 'if (!cur || c.priority < cur.priority) best.set(c.key, c)', 'best.set(`${c.key}|${c.priority}`, c)')],
    'the lower-priority candidate wins': [edit('policy.js', 'if (!cur || c.priority < cur.priority) best.set(c.key, c)', 'if (!cur || c.priority > cur.priority) best.set(c.key, c)')],
  },
)

proves(
  'bounds: rechecks whose source carries native state in its read take no budget, and add two investigation records and no read per session per tick',
  (M) => {
    const N = 10
    const RECHECK_BUDGET = 2
    // A free recheck reuses the tick's own read, so it writes exactly an open and a close record
    // of its investigation and no check of its own: this is the ledger growth per working
    // session per tick, once its first cycle is done.
    const FREE_RECHECK_RECORDS = 2
    const ids = Array.from({ length: N }, (_, i) => `f${String(i).padStart(2, '0')}`)
    const w = makeWorld(Object.fromEntries(ids.map((id) => [id, { report: running(), native: { turn_in_flight: true } }])))
    const times = Array.from({ length: 10 }, (_, i) => at(i + 2))
    const res = drive(M, { caps: NATIVE, w, times, config: { investigation_budget_per_tick: 3, recheck_budget_per_tick: RECHECK_BUDGET } })

    assert.ok(N > RECHECK_BUDGET, 'more working sessions than the recheck budget')
    const last = res.ticks[res.ticks.length - 1].tickId
    const lastBodies = perTick(res).get(last) ?? []
    assert.equal(lastBodies.length, N, 'every working session is rechecked at the tick, beyond the budget')
    assert.ok(lastBodies.every((b) => b.trigger === 'recheck' && b.rungs[0].outcome === 'tick_read'), 'each on the tick read')
    const inLast = res.r.records().filter((x) => x.refs?.tick === last)
    assert.equal(inLast.filter((x) => x.kind === 'investigation').length, FREE_RECHECK_RECORDS * N, 'two investigation records per working session')
    assert.equal(inLast.filter((x) => x.kind === 'check' && x.body.trigger === 'investigation').length, 0, 'no read of their own')
    assert.equal(readsOf(w, 'f00', times[times.length - 1]), 1, 'the tick read alone')
    assert.ok([...perTick(res).values()].some((b) => b.filter((x) => x.trigger === 'recheck').length > RECHECK_BUDGET), 'more rechecks in one tick than the budget')
  },
  {
    'a source with native state in its read is not free': [edit('investigation.js', 'needsRead: !caps.native_in_read, lastInvestigatedAt: last.at', 'needsRead: true, lastInvestigatedAt: last.at')],
    'free rechecks draw on the recheck budget': [edit('policy.js', 'return [...cycles, ...free, ...paid]', 'return [...cycles, ...free.slice(0, recheckBudget), ...paid]')],
  },
)
