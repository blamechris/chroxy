import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLAUDE_FALLBACK_MODELS,
  CLAUDE_PRICING_USD_PER_MTOK,
  CLAUDE_CLI_MODEL_ALIASES,
  ONE_M_SUFFIX,
} from '../src/claude-model-catalog.js'

/**
 * #8701 drift guard — the static Claude ALIAS rows (`sonnet` / `opus` /
 * `fable` / `haiku`) must not be left behind when a newer generation lands.
 *
 * The alias rows carry a concrete `fullId` (`opus` -> `claude-opus-4-8`) that
 * keys `resolvePricingKey('opus')`, `resolveModelId('opus')` before discovery
 * and the cold-start window. The installed Claude Code resolves the alias
 * itself (observed: `opus` -> `claude-opus-5-5` on Claude Code 2.1.296), so a
 * row that names an older head prices and sizes an alias session as the
 * previous generation. Nothing noticed: every row was individually valid.
 *
 * What this pins, from the catalog alone:
 *   1. every alias row's fullId is a model the catalog can price (base entry,
 *      and a `[1m]` entry carrying a longContext block when the window is 1M);
 *   2. every alias row's fullId has a context window;
 *   3. each alias names the NEWEST generation of its family that the catalog
 *      knows, unless ALIAS_HEAD_EXCEPTIONS records a deliberate, reasoned
 *      exception. An exception is itself pinned to the newest generation it
 *      was judged against: when a newer row lands the exception FAILS and the
 *      decision has to be made again, so an exception can never silently
 *      outlive the facts it was written for. An exception that is no longer
 *      needed (the alias caught up) also fails.
 */

const FAMILY_RE = /^claude-(sonnet|opus|fable|haiku)-(\d{1,2})(?:-(\d{1,2}))?$/

// Deliberate exceptions. Every entry needs a reason a reviewer can check.
// `pinnedTo` is what the alias row names TODAY; `newest` is the newest family
// generation the exception was judged against.
const ALIAS_HEAD_EXCEPTIONS = Object.freeze({
  // #8585 added the current generation as ADDITIONAL rows and kept the four
  // alias rows on their previous heads on purpose ("changing them would
  // silently change saved sessions and configured defaults"). Re-pointing an
  // alias at a head that already has its own row also collides with the
  // catalog's one-row-per-fullId roster (claude-current-models.test.js) and
  // would drop the previous head's pricing, which sessions pinned to it still
  // use. That needs an owner-level design (#8701), not a one-row edit, so the
  // four aliases are recorded here rather than silently passing.
  sonnet: { pinnedTo: 'claude-sonnet-4-6', newest: 'claude-sonnet-5-5', reason: '#8585 pinned; Claude Code resolution of `sonnet` unverified for >=2.1.280 (#8701)' },
  opus: { pinnedTo: 'claude-opus-4-8', newest: 'claude-opus-5-5', reason: '#8585 pinned; Claude Code >=2.1.280 resolves `opus` to claude-opus-5-5 (#8701), row move needs the owner design above' },
  fable: { pinnedTo: 'claude-fable-5', newest: 'claude-fable-5-1', reason: '#8585 pinned; Claude Code resolution of `fable` unverified (#8701)' },
  haiku: { pinnedTo: 'claude-haiku-4-5', newest: 'claude-haiku-5-5', reason: '#8585 pinned; Claude Code resolution of `haiku` unverified for >=2.1.280 (#8701)' },
})

function generation(fullId) {
  const m = FAMILY_RE.exec(fullId)
  if (!m) return null
  return { family: m[1], rank: Number(m[2]) * 100 + Number(m[3] ?? 0) }
}

function newestByFamily(rows, pricing) {
  const ids = new Set(rows.map(m => m.fullId))
  for (const key of Object.keys(pricing)) ids.add(key.endsWith(ONE_M_SUFFIX) ? key.slice(0, -ONE_M_SUFFIX.length) : key)
  const newest = new Map()
  for (const fullId of ids) {
    const g = generation(fullId)
    if (!g) continue
    const cur = newest.get(g.family)
    if (!cur || g.rank > cur.rank) newest.set(g.family, { rank: g.rank, fullId })
  }
  return newest
}

// The pure decision, separated so the test can be shown red on a catalog
// that is stale and on one that has grown a newer generation.
function aliasHeadProblems({ rows, pricing, exceptions }) {
  const problems = []
  const newest = newestByFamily(rows, pricing)
  const aliasRows = rows.filter(m => CLAUDE_CLI_MODEL_ALIASES.has(m.id) && FAMILY_RE.test(m.fullId))
  if (aliasRows.length === 0) problems.push('no alias rows found (the guard would pass vacuously)')
  for (const row of aliasRows) {
    const g = generation(row.fullId)
    const head = newest.get(g.family)
    if (!pricing[row.fullId]) problems.push(`${row.id}: ${row.fullId} has no pricing entry`)
    if (!Number.isInteger(row.contextWindow) || row.contextWindow <= 0) problems.push(`${row.id}: ${row.fullId} has no context window`)
    if (row.contextWindow >= 1_000_000) {
      const oneM = pricing[`${row.fullId}${ONE_M_SUFFIX}`]
      if (!oneM || !oneM.longContext) problems.push(`${row.id}: ${row.fullId} is a 1M model without a [1m] pricing entry carrying longContext`)
    }
    const exception = exceptions[row.id]
    if (row.fullId === head.fullId) {
      if (exception) problems.push(`${row.id}: stale exception, the alias already names the newest ${g.family} (${head.fullId})`)
      continue
    }
    if (!exception) {
      problems.push(`${row.id}: names ${row.fullId} but the catalog has a newer ${g.family} generation ${head.fullId}`)
    } else if (exception.pinnedTo !== row.fullId || exception.newest !== head.fullId) {
      problems.push(`${row.id}: exception is out of date (judged ${exception.pinnedTo} vs ${exception.newest}, catalog now ${row.fullId} vs ${head.fullId}); decide again`)
    }
  }
  return problems
}

describe('#8701 alias rows follow the newest catalog generation', () => {
  it('the guard finds the alias rows (not vacuous)', () => {
    const aliasIds = CLAUDE_FALLBACK_MODELS.filter(m => CLAUDE_CLI_MODEL_ALIASES.has(m.id) && FAMILY_RE.test(m.fullId)).map(m => m.id).sort()
    assert.deepEqual(aliasIds, ['fable', 'haiku', 'opus', 'sonnet'])
    assert.ok(newestByFamily(CLAUDE_FALLBACK_MODELS, CLAUDE_PRICING_USD_PER_MTOK).size >= 4, 'every family has a newest generation')
  })

  it('no alias row is stale without a recorded, current exception', () => {
    const problems = aliasHeadProblems({
      rows: CLAUDE_FALLBACK_MODELS,
      pricing: CLAUDE_PRICING_USD_PER_MTOK,
      exceptions: ALIAS_HEAD_EXCEPTIONS,
    })
    assert.ok(problems.length === 0, problems.join('\n'))
  })

  it('every exception carries a reason', () => {
    for (const [alias, e] of Object.entries(ALIAS_HEAD_EXCEPTIONS)) {
      assert.ok(typeof e.reason === 'string' && e.reason.length > 20, `${alias} needs a reason`)
    }
  })

  it('detects a stale alias with no exception (the #8701 shape)', () => {
    const problems = aliasHeadProblems({ rows: CLAUDE_FALLBACK_MODELS, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: {} })
    assert.ok(problems.some(p => p.startsWith('opus: names claude-opus-4-8')), problems.join('\n'))
    assert.equal(problems.length, 4)
  })

  it('a newer generation landing invalidates the exception that was judged without it', () => {
    const rows = [...CLAUDE_FALLBACK_MODELS, { id: 'opus-5-6', label: 'Opus 5.6', fullId: 'claude-opus-5-6', contextWindow: 1_000_000 }]
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.startsWith('opus: exception is out of date')), problems.join('\n'))
  })

  it('an alias that caught up must drop its exception', () => {
    const rows = CLAUDE_FALLBACK_MODELS.map(m => (m.id === 'opus' ? { ...m, fullId: 'claude-opus-5-5' } : m))
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.startsWith('opus: stale exception')), problems.join('\n'))
  })

  it('an alias row without pricing or a 1M [1m] longContext entry is reported', () => {
    const rows = CLAUDE_FALLBACK_MODELS.map(m => (m.id === 'opus' ? { ...m, fullId: 'claude-opus-9-9' } : m))
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.includes('claude-opus-9-9 has no pricing entry')), problems.join('\n'))
  })
})
