import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLAUDE_FALLBACK_MODELS,
  CLAUDE_PRICING_USD_PER_MTOK,
  CLAUDE_CLI_MODEL_ALIASES,
  CLAUDE_FAMILY_ID_RE,
  claudeGeneration,
  resolveClaudeAliasTarget,
  ONE_M_SUFFIX,
} from '../src/claude-model-catalog.js'

/**
 * #8701 drift guard — the static Claude ALIAS rows (`sonnet` / `opus` /
 * `fable` / `haiku`) must not be left behind when a newer generation lands.
 *
 * The alias rows carry a concrete `fullId` (`opus` -> `claude-opus-4-8`) that
 * is the id `resolveModelId('opus')` returns before discovery. The installed Claude Code resolves the alias
 * itself (observed: `opus` -> `claude-opus-5-5` on Claude Code 2.1.296), so a
 * row that names an older head prices an alias session as the
 * previous generation. Nothing noticed: every row was individually valid.
 *
 * What this pins, from the catalog alone:
 *   1. every alias row's fullId is a model the catalog can price (base entry,
 *      and a `[1m]` entry carrying a longContext block when the window is 1M);
 *   2. every alias row's fullId has a context window;
 *   3. what an alias NAME resolves to (resolveClaudeAliasTarget, which drives
 *      the `opus` / `sonnet` / ... pricing lookups) is DERIVED as the newest
 *      generation of the family, so it cannot go stale: this pins that the
 *      derived target is that newest generation and is priced;
 *   4. every `claude-<family>-...` id in the rows and the pricing keys parses
 *      under the family grammar (an id the grammar cannot read would be
 *      skipped by the ordering and could hide a newer generation), and an
 *      alias row that does not parse fails explicitly;
 *   5. each alias ROW names the NEWEST generation of its family that the catalog
 *      knows, unless ALIAS_HEAD_EXCEPTIONS records a deliberate, reasoned
 *      exception. An exception is itself pinned to the newest generation it
 *      was judged against: when a newer row lands the exception FAILS and the
 *      decision has to be made again, so an exception can never silently
 *      outlive the facts it was written for. An exception that is no longer
 *      needed (the alias caught up) also fails.
 */

// Deliberate exceptions. Every entry needs a reason a reviewer can check.
// `pinnedTo` is what the alias row names TODAY; `newest` is the newest family
// generation the exception was judged against.
const ALIAS_HEAD_EXCEPTIONS = Object.freeze({
  // The alias ROW is the id a roster chip, a saved session and a BYOK request
  // carry, and #8585 pinned it on purpose ("changing them would silently change
  // saved sessions and configured defaults"). Moving it would also collide with
  // the one-row-per-fullId roster (claude-current-models.test.js) and drop the
  // previous head's only pricing row. What an alias NAME prices as is
  // not the row: it is resolveClaudeAliasTarget, derived from the newest row of
  // the family and pinned by the 'alias names resolve to the newest generation'
  // test below. So the row stays pinned for the reason here, and the lookups
  // cannot go stale.
  sonnet: { pinnedTo: 'claude-sonnet-4-6', newest: 'claude-sonnet-5-5', reason: '#8585 pinned for saved sessions; lookups on the name `sonnet` follow resolveClaudeAliasTarget (#8701)' },
  // #9912 re-judged at Opus 5.6: still pinned until #9677 records the owner's
  // choice. Moving it changes what an API-key or pre-discovery `opus` session
  // runs; Opus 5.6 is offered as its own explicit row instead.
  opus: { pinnedTo: 'claude-opus-4-8', newest: 'claude-opus-5-6', reason: '#8585 pinned for saved sessions and BYOK requests; lookups on the name `opus` follow resolveClaudeAliasTarget (#8701); re-judged for Opus 5.6 in #9912, alias move left to #9677' },
  fable: { pinnedTo: 'claude-fable-5', newest: 'claude-fable-5-1', reason: '#8585 pinned for saved sessions; lookups on the name `fable` follow resolveClaudeAliasTarget (#8701)' },
  haiku: { pinnedTo: 'claude-haiku-4-5', newest: 'claude-haiku-5-5', reason: '#8585 pinned for saved sessions; lookups on the name `haiku` follow resolveClaudeAliasTarget (#8701)' },
})

function newestByFamily(rows, pricing) {
  const ids = new Set(rows.map(m => m.fullId))
  for (const key of Object.keys(pricing)) ids.add(key.endsWith(ONE_M_SUFFIX) ? key.slice(0, -ONE_M_SUFFIX.length) : key)
  const newest = new Map()
  for (const fullId of ids) {
    const g = claudeGeneration(fullId)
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
  // Every id that names a Claude family must parse, or the ordering below skips
  // it and a newer generation can hide behind a shape the grammar cannot read
  // (e.g. a dated `claude-opus-5-6-20261201`).
  const FAMILY_PREFIX_RE = /^claude-(sonnet|opus|fable|haiku)-/
  const named = new Set(rows.map(m => m.fullId))
  for (const key of Object.keys(pricing)) named.add(key.endsWith(ONE_M_SUFFIX) ? key.slice(0, -ONE_M_SUFFIX.length) : key)
  for (const id of named) {
    if (FAMILY_PREFIX_RE.test(id) && !CLAUDE_FAMILY_ID_RE.test(id)) problems.push(`${id}: names a Claude family but does not match the family id grammar, so the generation ordering would skip it`)
  }
  // An alias row is picked by its id alone, so one whose fullId cannot be
  // parsed is reported rather than dropping out of the per-row checks.
  const aliasRows = rows.filter(m => CLAUDE_CLI_MODEL_ALIASES.has(m.id) && FAMILY_PREFIX_RE.test(m.fullId))
  if (aliasRows.length === 0) problems.push('no alias rows found (the guard would pass vacuously)')
  for (const row of aliasRows) {
    const g = claudeGeneration(row.fullId)
    if (!g) {
      problems.push(`${row.id}: alias row fullId ${row.fullId} does not match the family id grammar`)
      continue
    }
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
    const aliasIds = CLAUDE_FALLBACK_MODELS.filter(m => CLAUDE_CLI_MODEL_ALIASES.has(m.id) && CLAUDE_FAMILY_ID_RE.test(m.fullId)).map(m => m.id).sort()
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
    const rows = [...CLAUDE_FALLBACK_MODELS, { id: 'opus-5-7', label: 'Opus 5.7', fullId: 'claude-opus-5-7', contextWindow: 1_000_000 }]
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.startsWith('opus: exception is out of date')), problems.join('\n'))
  })

  it('an alias that caught up must drop its exception', () => {
    const rows = CLAUDE_FALLBACK_MODELS.map(m => (m.id === 'opus' ? { ...m, fullId: 'claude-opus-5-6' } : m))
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.startsWith('opus: stale exception')), problems.join('\n'))
  })

  it('an alias row without pricing or a 1M [1m] longContext entry is reported', () => {
    const rows = CLAUDE_FALLBACK_MODELS.map(m => (m.id === 'opus' ? { ...m, fullId: 'claude-opus-9-9' } : m))
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.includes('claude-opus-9-9 has no pricing entry')), problems.join('\n'))
  })

  it('alias names resolve to the newest generation of their family, and it is priced', () => {
    // Hand-written from the roster, not derived from resolveClaudeAliasTarget.
    const expected = {
      sonnet: 'claude-sonnet-5-5',
      opus: 'claude-opus-5-6',
      fable: 'claude-fable-5-1',
      haiku: 'claude-haiku-5-5',
    }
    const newest = newestByFamily(CLAUDE_FALLBACK_MODELS, CLAUDE_PRICING_USD_PER_MTOK)
    for (const [alias, fullId] of Object.entries(expected)) {
      assert.equal(resolveClaudeAliasTarget(alias), fullId, alias)
      assert.equal(newest.get(alias).fullId, fullId, `${alias}: the newest catalog generation`)
      assert.ok(CLAUDE_PRICING_USD_PER_MTOK[fullId], `${alias}: target ${fullId} has pricing`)
    }
    assert.equal(resolveClaudeAliasTarget('opus-5-5'), null, 'a roster short id is not a family alias')
    assert.equal(resolveClaudeAliasTarget('claude-opus-5-5'), null, 'a full id is not a family alias')
    assert.equal(resolveClaudeAliasTarget(undefined), null)
  })

  it('an id the family grammar cannot parse fails explicitly (a dated row hides a newer generation)', () => {
    const rows = [...CLAUDE_FALLBACK_MODELS, { id: 'opus-5-6-d', label: 'Opus 5.6', fullId: 'claude-opus-5-6-20261201', contextWindow: 1_000_000 }]
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.startsWith('claude-opus-5-6-20261201: names a Claude family but does not match')), problems.join('\n'))
  })

  it('a pricing key the family grammar cannot parse fails explicitly, with or without [1m]', () => {
    const pricing = { ...CLAUDE_PRICING_USD_PER_MTOK, 'claude-sonnet-5-6-20261201[1m]': CLAUDE_PRICING_USD_PER_MTOK['claude-sonnet-5-5[1m]'] }
    const problems = aliasHeadProblems({ rows: CLAUDE_FALLBACK_MODELS, pricing, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.startsWith('claude-sonnet-5-6-20261201: names a Claude family')), problems.join('\n'))
  })

  it('an alias row that does not parse fails explicitly instead of dropping out', () => {
    const rows = CLAUDE_FALLBACK_MODELS.map(m => (m.id === 'opus' ? { ...m, fullId: 'claude-opus-4-8-20251201' } : m))
    const problems = aliasHeadProblems({ rows, pricing: CLAUDE_PRICING_USD_PER_MTOK, exceptions: ALIAS_HEAD_EXCEPTIONS })
    assert.ok(problems.some(p => p.startsWith('opus: alias row fullId claude-opus-4-8-20251201 does not match')), problems.join('\n'))
  })
})
