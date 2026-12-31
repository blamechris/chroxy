/**
 * Shared world and drive helpers for the investigation suites. Importing this
 * module registers no tests; each test file calls proves and owns its cleanup.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { FIXTURE_CAPS, MIN, REAL, T0, crashAsFailure, mustKill, rig } from './harness.js'

export const proves = (name, check, mutants = {}) =>
  describe(name, () => {
    it('holds on the real code', async () => {
      await check(REAL)
    })
    for (const [label, edits] of Object.entries(mutants)) it(`mutant "${label}" fails it`, () => mustKill(check, label, edits))
  })

export const edit = (file, from, to) => ({ file, from, to })
export const SOURCE = 'fx'
export const PLAIN = Object.freeze({ native_in_read: false, activity_read: false, scope: false, can_confirm_gone: true, report_time_basis: 'authored_at' })
export const NATIVE = FIXTURE_CAPS
export const ACTIVITY = Object.freeze({ ...PLAIN, activity_read: true })
export const NO_GONE = Object.freeze({ ...PLAIN, can_confirm_gone: false })
export const at = (k) => T0 + k * 30 * MIN
export const running = (extra = {}) => ({ state: 'running', last_report_at: T0, ...extra })

/**
 * A fixture world: sessions whose answers a test sets, and a log of every
 * call the reconciler made on the adapter. A session's `rereads` is a script
 * for the reads after the first one at the same time (the investigation's):
 * 'error', 'blocked' or 'ok'.
 */
export function makeWorld(sessions = {}) {
  const w = { up: true, s: {}, log: [], seen: new Map(), members: new Set() }
  for (const [id, x] of Object.entries(sessions)) w.s[id] = { listed: true, ...x }
  return w
}

export function makeAdapter(w) {
  return {
    source: SOURCE,
    list() {
      w.log.push({ call: 'list' })
      if (!w.up) return null
      return Object.keys(w.s)
        .filter((id) => w.s[id].listed && !w.s[id].hidden)
        .map((id) => ({ session: { source: SOURCE, native_id: id, incarnation: null }, scope: null }))
    },
    read(session, now) {
      const id = session.native_id
      w.log.push({ call: 'read', id, now })
      const x = w.s[id]
      const key = `${id}@${now}`
      const n = w.seen.get(key) ?? 0
      w.seen.set(key, n + 1)
      if (!x || !x.listed) return { listed: false, outcome: 'no_report' }
      let mode = x.fail ? 'error' : 'ok'
      if (n > 0 && x.rereads?.length) mode = x.rereads.shift()
      if (mode === 'error') return { outcome: 'error', error_code: 'timeout' }
      if (mode === 'blocked') return { outcome: 'blocked', not_read_reason: 'access_needed' }
      if (x.report) return { outcome: 'ok', report: { declared_via: 'marker', ...x.report }, ...(x.native ? { native: x.native } : {}) }
      return { outcome: 'no_report', ...(x.native ? { native: x.native } : {}) }
    },
  }
}

/** Run ticks of `fx` at `times` over the world; `hook(i, time, world)` runs before each tick. */
export function drive(M, { caps = PLAIN, w, times, hook, config = {} }) {
  const r = rig(M)
  const adapter = makeAdapter(w)
  let rec
  const ticks = []
  try {
    rec = r.open({ now: times[0], adapters: [adapter], config: M.coreConfig({ sources: { [SOURCE]: caps }, ...config }) })
    for (const [i, time] of times.entries()) {
      hook?.(i, time, w)
      ticks.push(rec.tick({ source: SOURCE, slotStart: time, now: time }))
    }
  } catch (err) {
    // The core refusing to deliver is the property the read-only check asserts: a send reaching it is a failure of that check, not a crash.
    if (/the reconciler core cannot deliver/.test(err?.message)) assert.fail(`the core was asked to deliver: ${err.message}`)
    throw crashAsFailure('a tick', err)
  } finally {
    rec?.close()
  }
  const closes = r.kinds('investigation', (x) => x.body.phase === 'close')
  return { r, w, ticks, closes, bodies: closes.map((x) => x.body) }
}

export const klass = (b) => `${b.trigger === 'recheck' ? 'R' : b.cycle}:${b.classification}`
export const rungNames = (b) => b.rungs.map((x) => (x.retry ? `${x.rung}+retry` : x.rung))
export const forSession = (res, id) => res.closes.filter((c) => c.session?.native_id === id).map((c) => c.body)
export const readsOf = (w, id, now) => w.log.filter((l) => l.call === 'read' && l.id === id && l.now === now).length

export const perTick = (res) => {
  const m = new Map()
  for (const c of res.closes) m.set(c.refs.tick, [...(m.get(c.refs.tick) ?? []), c.body])
  return m
}
