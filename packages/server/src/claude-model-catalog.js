// Claude provider family's model catalog (#6201 OCP).
//
// Extracted VERBATIM from models.js so the generic models registry / overlay /
// cost engine in models.js no longer OWNS the Claude model roster — it merely
// consumes it. This is the inversion the #6201 audit wanted: adding a new
// Claude-family model is now a single-row edit HERE (MODEL_METADATA), not an
// edit to models.js's central tables. DeepSeek (#6365) was the first slice of
// the same move; this is the Claude slice.
//
// This module is a PURE LEAF: it imports nothing from models.js or any session
// class, so models.js can import it without a circular dependency, and all five
// Claude session classes (SdkSession / CliSession / ClaudeTuiSession /
// ClaudeChannelSession / ClaudeByokSession) can share one source of truth for
// their `getFallbackModels()` / `getModelMetadata()` statics — which were
// byte-identical copies before this consolidation.
//
// models.js re-exports DEFAULT_CONTEXT_WINDOW, ONE_M_SUFFIX, FALLBACK_MODELS,
// resolveClaudeContextWindow and claudeDeriveId under their original names, so
// every existing importer (and the test suites) is unaffected.

/** Default context window for unknown models. Also the floor of the Claude
 *  context-window heuristic below, and the generic registry fallback in
 *  models.js for providers that report no window. */
export const DEFAULT_CONTEXT_WINDOW = 200_000

/** Suffix the Claude CLI uses to mark the explicit 1M-context variant */
export const ONE_M_SUFFIX = '[1m]'

// Opus gained a 1M context window at 4.6. `[major, minor]` of the first opus
// release with a 1M window — opus at or above this (and any future opus major)
// is treated as 1M; unknown non-Opus windows default to 200k. Known catalog
// windows are resolved before this heuristic. The
// SDK's authoritative modelUsage.contextWindow overrides this after turn 1, so a
// wrong cold-start guess only ever surfaces for the first turn.
const OPUS_ONE_M_MIN_VERSION = Object.freeze([4, 6])
// Matches an opus version token: `opus-<major>` with an OPTIONAL `-<minor>` /
// `.<minor>`, e.g. `claude-opus-4-8`, `claude-opus-4.8`, `claude-opus-5` (major
// only), or `claude-opus-4-7-20251201` (versioned + dated). Both major and minor
// are 1–2 digits NOT followed by another digit, so:
//   - a DATED base id like `claude-opus-4-20250514` (opus 4.0, dated — 200k) does
//     NOT read the date as a minor (the optional group fails → major-only 4.0);
//   - a `claude-3-opus-20240229` id does NOT read the 8-digit date as a major
//     (the major is capped at 2 digits + lookahead → no match → default).
const OPUS_VERSION_RE = /opus-(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?/

/**
 * Static context-window heuristic used at cold start before the SDK reports.
 * Known catalog windows take precedence, including date-pinned forms. Opus
 * 4.6+ has 1M (matched by family + version, so new minors/majors inherit it
 * without a code change); unknown non-Opus models have 200k. Any id carrying the
 * explicit `[1m]` CLI suffix is a 1M-context variant regardless of the base
 * model. The SDK sends authoritative values in
 * `SDKResultSuccess.modelUsage[*].contextWindow` after each turn — registries
 * opportunistically correct themselves via `updateContextWindow()` so wrong
 * guesses only surface for the first turn.
 *
 * Exported so Claude providers (SdkSession/CliSession) can reuse it in
 * their `getModelMetadata()` implementations.
 */
export function resolveClaudeContextWindow(fullId) {
  if (typeof fullId !== 'string') return DEFAULT_CONTEXT_WINDOW
  if (fullId.endsWith(ONE_M_SUFFIX)) return 1_000_000
  const headId = fullId.replace(/-\d{8,}$/, '')
  const knownWindow = MODEL_METADATA.find(m => m.fullId === headId)?.contextWindow
  if (knownWindow !== undefined) return knownWindow
  const m = OPUS_VERSION_RE.exec(fullId)
  if (m) {
    const major = Number(m[1])
    const minor = m[2] === undefined ? null : Number(m[2])
    const [minMajor, minMinor] = OPUS_ONE_M_MIN_VERSION
    // A future major (opus 5+) is 1M with or without a minor; opus 4 needs an
    // explicit minor >= 6 (bare `opus-4` is 4.0 → 200k, not assumed 4.6).
    if (major > minMajor) return 1_000_000
    if (major === minMajor && minor !== null && minor >= minMinor) return 1_000_000
  }
  return DEFAULT_CONTEXT_WINDOW
}


/**
 * A versioned Claude family head: `claude-<family>-<major>[-<minor>]`, both
 * parts 1-2 digits, no date suffix. The one grammar every generation ordering
 * here and in the alias drift guard uses, so a new id shape cannot be parsed
 * differently by the two (#8701).
 */
// Used only at call time (claudeGeneration -> resolveClaudeAliasTarget ->
// resolvePricingKey). Nothing evaluated while this module loads reaches it:
// CLAUDE_FALLBACK_MODELS is built from resolveClaudeContextWindow, which does not
// use the alias functions. A future caller that runs at module load must sit
// below MODEL_METADATA and this constant.
export const CLAUDE_FAMILY_ID_RE = /^claude-(sonnet|opus|fable|haiku)-(\d{1,2})(?:-(\d{1,2}))?$/

/** `{ family, rank }` of a versioned family head, or null when it is not one. */
export function claudeGeneration(fullId) {
  if (typeof fullId !== 'string') return null
  const m = CLAUDE_FAMILY_ID_RE.exec(fullId)
  return m ? { family: m[1], rank: Number(m[2]) * 100 + Number(m[3] ?? 0) } : null
}

/**
 * What a bare family alias (`sonnet` / `opus` / `fable` / `haiku`) resolves to:
 * the NEWEST generation of that family among the catalog rows (#8701). This is
 * DERIVED, not a second hand-kept constant, so landing a newer row moves every
 * alias PRICING lookup with it. Context windows deliberately do NOT use it: a
 * bare alias keeps the heuristic's answer until the provider reports the real
 * model's window. The alias ROW itself keeps
 * its pinned `fullId` (it is the id a roster chip and a BYOK request carry, and
 * #8585 pinned it for saved sessions); only lookups keyed on the alias NAME
 * follow the target. Null for anything that is not a family alias.
 * @param {string} alias
 * @returns {string|null} a catalog fullId
 */
export function resolveClaudeAliasTarget(alias) {
  if (typeof alias !== 'string') return null
  let best = null
  for (const row of MODEL_METADATA) {
    const g = claudeGeneration(row.fullId)
    if (!g || g.family !== alias) continue
    if (!best || g.rank > best.rank) best = { rank: g.rank, fullId: row.fullId }
  }
  return best ? best.fullId : null
}

/**
 * The model to price a turn as. A session started on an alias (or on nothing)
 * ran whatever the provider resolved it to, and the provider reports that; a
 * session pinned to a full id is priced as that id. So the REPORTED model wins
 * only when the requested one is unset or a bare alias (#8701).
 * @param {string|null|undefined} requested
 * @param {string|null|undefined} reported
 * @returns {string|null|undefined}
 */
export function resolveBilledModelId(requested, reported) {
  const reportedOk = typeof reported === 'string' && reported.length > 0
  if (!reportedOk) return requested
  if (typeof requested !== 'string' || requested.length === 0) return reported
  const base = requested.endsWith(ONE_M_SUFFIX) ? requested.slice(0, -ONE_M_SUFFIX.length) : requested
  return resolveClaudeAliasTarget(base) ? reported : requested
}

/**
 * Default Claude ID converter: strips the `claude-` prefix to produce the
 * short id while keeping the full id as-is. Exported so provider classes
 * can compose it in their own `getModelMetadata()`.
 */
export function claudeDeriveId(fullId) {
  return typeof fullId === 'string' && fullId.startsWith('claude-') ? fullId.slice(7) : fullId
}

// Single source of truth for Claude model metadata (#5930 / #5631 DRY core).
// Each row describes one known Claude model family head; the two scattered
// data tables below — CLAUDE_FALLBACK_MODELS (cold-start / SDK-merge seed) and
// CLAUDE_PRICING_USD_PER_MTOK (per-fullId billing rates) — are DERIVED from
// this array, so adding a model is a single-row edit instead of edits in
// several hand-synced places. The regex/string heuristics
// (resolveClaudeContextWindow, humanizeModelId) intentionally stay separate:
// they are the graceful-degradation path for models NOT in this table.
//
// Per-row fields:
//   shortId, label, fullId — the CLAUDE_FALLBACK_MODELS triple. The fullIds are
//     versioned family heads WITHOUT a date suffix (e.g. `claude-opus-4-7`, not
//     `claude-opus-4-7-20251201`): the short aliases (sonnet/opus/haiku) resolve
//     to the latest version in the claude CLI, and the SDK's supportedModels()
//     is the source of truth for concrete date-pinned identifiers. These rows
//     also seed the merge step in updateModels() so a stale/minimal SDK response
//     still surfaces the newer chip in the picker (#3075).
//   contextWindow — OPTIONAL. When set it overrides the cold-start heuristic
//     for that known model (symmetric with the on-disk overlay in
//     computeFallbackModels); when absent it is
//     derived via resolveClaudeContextWindow(fullId), so the derivation is
//     byte-identical to the prior CLAUDE_FALLBACK_MODELS literals.
//   pricing — base Anthropic rates in USD per million tokens
//     {input, output, cacheRead, cacheWrite}. ABSENT (a model shipped
//     without verified pricing) emits NO pricing key, so resolveModelPricing
//     returns null — never $0 — for it.
//   oneM — the `[1m]` long-context variant's rates, including the `longContext`
//     premium block (#4087). ABSENT emits no `<fullId>[1m]` pricing key. Kept a
//     sibling of `pricing` so a [1m] form can carry distinct base rates.
//
// Cache-write rates are the 5-minute ephemeral tier (the default; chroxy
// doesn't opt into the pricier 1-hour tier). Source: Anthropic public pricing
// page — keep rates in sync on every model change; wrong numbers mislead
// cumulative-cost displays (#4054). The models.test.js snapshot pins the
// derived tables to literals, so any rate drift OR derivation regression fails
// loudly.
const MODEL_METADATA = Object.freeze([
  Object.freeze({
    shortId: 'sonnet', label: 'Sonnet', fullId: 'claude-sonnet-4-6',
    pricing: { input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 3.75 },
  }),
  Object.freeze({
    shortId: 'opus', label: 'Opus', fullId: 'claude-opus-4-8',
    pricing: { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25 },
    // Opus 4.8 bills FLAT — no >200K premium. 1M context window at standard
    // API pricing (no long-context premium). Like Fable, this is a 1M model
    // so updateModels synthesizes a `claude-opus-4-8[1m]` chip; ship an explicit
    // `oneM` block whose `longContext` equals the base rates to keep [1m] cost
    // correct AND carry the `longContext` key the #4106 drift guard requires.
    // Source: https://platform.claude.com/docs/en/about-claude/pricing (2026-09-29)
    oneM: {
      input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25,
      longContext: {
        thresholdInputTokens: 200_000,
        input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25,
      },
    },
  }),
  // Fable (claude-fable-5) — GA and selectable (re-enabled after #6219, which
  // banned it as a preview). 1M context (set explicitly; the fullId does not
  // match the opus-version heuristic, which would wrongly default it to 200k).
  // Rates: Anthropic API reference ($10/$50 in/out); cache at the standard
  // 0.1x read / 1.25x write. Fable bills FLAT — no >200K premium (Opus 4.8 is
  // flat too since #7434) — but it IS a 1M model, so updateModels synthesizes a `claude-fable-5[1m]`
  // chip. Ship an explicit `oneM` block whose `longContext` equals the base rates:
  // it keeps [1m] cost correct AND carries the `longContext` key the #4106 drift
  // guard (models.js) requires, so the guard does not falsely warn "bills may lie"
  // for a model whose bills do not lie. If Anthropic ever adds a Fable >200K
  // premium, raise the longContext rates here.
  Object.freeze({
    shortId: 'fable', label: 'Fable', fullId: 'claude-fable-5',
    contextWindow: 1_000_000,
    pricing: { input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 12.50 },
    oneM: {
      input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 12.50,
      longContext: {
        thresholdInputTokens: 200_000,
        input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 12.50,
      },
    },
  }),
  Object.freeze({
    shortId: 'haiku', label: 'Haiku', fullId: 'claude-haiku-4-5',
    pricing: { input: 1.00, output: 5.00, cacheRead: 0.10, cacheWrite: 1.25 },
  }),
  // Current models are additional explicit choices (#8585). Keep the existing
  // family aliases above pinned: changing them would silently change saved
  // sessions and configured defaults. Chroxy's fresh-session default is
  // selected separately in models.js; upstream choices remain in the roster.
  // Model IDs/windows: https://platform.claude.com/docs/en/models/overview
  // Rates: https://platform.claude.com/docs/en/about-claude/pricing (2026-10-12)
  Object.freeze({
    shortId: 'sonnet-5-5', label: 'Sonnet 5.5', fullId: 'claude-sonnet-5-5',
    contextWindow: 1_000_000,
    pricing: { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50 },
    oneM: {
      input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50,
      longContext: {
        thresholdInputTokens: 200_000,
        input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50,
      },
    },
  }),
  Object.freeze({
    shortId: 'opus-5-5', label: 'Opus 5.5', fullId: 'claude-opus-5-5',
    contextWindow: 1_000_000,
    pricing: { input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00 },
    oneM: {
      input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00,
      longContext: {
        thresholdInputTokens: 200_000,
        input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00,
      },
    },
  }),
  // Opus 5.6 (#9912): same rates as Opus 5.5 (cache reads at 0.05x base), 1M
  // context billed flat. A separate row, so `opus-5-5` sessions stay on 5.5.
  // Source: https://platform.claude.com/docs/en/about-claude/pricing (2026-12-23)
  Object.freeze({
    shortId: 'opus-5-6', label: 'Opus 5.6', fullId: 'claude-opus-5-6',
    contextWindow: 1_000_000,
    pricing: { input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00 },
    oneM: {
      input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00,
      longContext: {
        thresholdInputTokens: 200_000,
        input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00,
      },
    },
  }),
  Object.freeze({
    shortId: 'fable-5-1', label: 'Fable 5.1', fullId: 'claude-fable-5-1',
    contextWindow: 1_000_000,
    pricing: { input: 10.00, output: 50.00, cacheRead: 0.25, cacheWrite: 12.50 },
    oneM: {
      input: 10.00, output: 50.00, cacheRead: 0.25, cacheWrite: 12.50,
      longContext: {
        thresholdInputTokens: 200_000,
        input: 10.00, output: 50.00, cacheRead: 0.25, cacheWrite: 12.50,
      },
    },
  }),
  Object.freeze({
    shortId: 'haiku-5-5', label: 'Haiku 5.5', fullId: 'claude-haiku-5-5',
    contextWindow: 1_000_000,
    // Haiku's prompt-length tier applies to the base ID too. The threshold
    // counts all input categories, including cache reads and writes.
    pricing: {
      input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125,
      longContext: {
        thresholdInputTokens: 100_000,
        input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 0.625,
      },
    },
    oneM: {
      input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125,
      longContext: {
        thresholdInputTokens: 100_000,
        input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 0.625,
      },
    },
  }),
])

// Freeze a pricing block (incl. the nested longContext premium) IN PLACE so the
// derived CLAUDE_PRICING_USD_PER_MTOK keeps the deep-frozen contract callers
// relied on when the rates were hand-authored as Object.freeze literals. The
// derived table deliberately shares object identity with its MODEL_METADATA
// source row (both are frozen + read-only) — do NOT defensively deep-clone here,
// that would just reintroduce the two-copies-can-drift problem this consolidation
// removes.
function deepFreezePricing(rates) {
  if (rates && typeof rates === 'object') {
    for (const v of Object.values(rates)) {
      if (v && typeof v === 'object') Object.freeze(v)
    }
    Object.freeze(rates)
  }
  return rates
}

// Minimal fallback used only when the SDK has never responded and no disk cache
// exists. Derived from MODEL_METADATA (source order preserved). Deep-frozen so
// callers of getModels() can't mutate the module-level constant via the
// returned array reference.
//
// Re-exported by models.js under the original name `FALLBACK_MODELS`.
export const CLAUDE_FALLBACK_MODELS = Object.freeze(
  MODEL_METADATA.map((m) => Object.freeze({
    id: m.shortId,
    label: m.label,
    fullId: m.fullId,
    contextWindow: m.contextWindow ?? resolveClaudeContextWindow(m.fullId),
  })),
)

// Public Anthropic pricing in USD per million tokens, derived from
// MODEL_METADATA: each row's `pricing` becomes the base `<fullId>` entry and
// each `oneM` becomes the `<fullId>[1m]` long-context entry (#4087).
// `computePromptCostUsd` selects between base and longContext rates based on
// the turn's total input tokens.
export const CLAUDE_PRICING_USD_PER_MTOK = Object.freeze(
  MODEL_METADATA.reduce((table, m) => {
    if (m.pricing) table[m.fullId] = deepFreezePricing(m.pricing)
    if (m.oneM) table[`${m.fullId}${ONE_M_SUFFIX}`] = deepFreezePricing(m.oneM)
    return table
  }, {}),
)

// Short-id → fullId so callers can pass either form. The fallback set is
// the canonical mapping; new short aliases get picked up automatically.
//
// `[1m]` long-context variant (#4087): try the model id verbatim FIRST
// so an explicit `claude-opus-4-7[1m]` entry — with its longContext
// premium block — wins over the suffix-stripped fallback.
//
// Also normalises dated full IDs back to the family head: the Anthropic
// SDK's `Model` enum returns forms like `claude-opus-4-7-20251201`, which
// users may pin for reproducibility (#4084). The pricing table is keyed
// on family heads (`claude-opus-4-7`), so a regex strip of the trailing
// 8+-digit date suffix lets the lookup succeed for either form.
//
// [1m] re-attach after fallback (#4105 + #4107): when the input ended
// with `[1m]` and a non-verbatim match resolves to a family head, try
// `${head}[1m]` first so the explicit premium entry wins over the base.
// Otherwise short-form `opus[1m]` and dated-form `*-YYYYMMDD[1m]` would
// silently route to base rates and undercount >200K turns.
export function resolvePricingKey(modelId) {
  if (typeof modelId !== 'string' || modelId.length === 0) return null
  if (CLAUDE_PRICING_USD_PER_MTOK[modelId]) return modelId
  const had1m = modelId.endsWith(ONE_M_SUFFIX)
  const stripped = had1m ? modelId.slice(0, -ONE_M_SUFFIX.length) : modelId
  // When the input carried [1m] AND a non-verbatim resolution lands on a
  // family head with an explicit [1m] entry, prefer the [1m] entry so the
  // longContext premium block is reachable.
  const preferOneM = (key) => {
    if (had1m) {
      const oneMKey = `${key}${ONE_M_SUFFIX}`
      if (CLAUDE_PRICING_USD_PER_MTOK[oneMKey]) return oneMKey
    }
    return key
  }
  if (CLAUDE_PRICING_USD_PER_MTOK[stripped]) return preferOneM(stripped)
  // Dated full id? Strip the 8-digit date suffix and retry against the
  // pricing table. The strip applies unconditionally; safety comes from
  // the table itself — only `claude-*` keys exist, so a short-form like
  // `opus-4-7-20251201` strips to `opus-4-7`, misses the table, and
  // falls through to the CLAUDE_FALLBACK_MODELS short-id lookup (which expects
  // the un-stripped id).
  const dateStripped = stripped.replace(/-\d{8,}$/, '')
  if (CLAUDE_PRICING_USD_PER_MTOK[dateStripped]) return preferOneM(dateStripped)
  // A bare family alias prices as the generation it resolves to (#8701), not as
  // the pinned head its roster row carries.
  // Only when the target is actually priced: an alias must never become
  // unpriced because a newer row landed without rates; it then falls through to
  // the pinned row's rates below.
  const aliasTarget = resolveClaudeAliasTarget(stripped)
  if (aliasTarget && CLAUDE_PRICING_USD_PER_MTOK[aliasTarget]) return preferOneM(aliasTarget)
  const fallback = CLAUDE_FALLBACK_MODELS.find((m) => m.id === stripped)
  return fallback ? preferOneM(fallback.fullId) : null
}

// Short aliases the claude CLI resolves itself (the family heads of the roster
// plus its meta aliases). They go to `--model` untouched: the catalog's
// fallback rows share these ids (`haiku`), but the CLI's alias is the LATEST
// version, not the catalog's pinned full id.
export const CLAUDE_CLI_MODEL_ALIASES = Object.freeze(
  new Set(['default', 'best', 'sonnet', 'opus', 'haiku', 'fable', 'opusplan']),
)

/**
 * The id to hand the `claude` CLI for a requested model (#8934). The roster's
 * short ids (`haiku-5-5`, from claudeDeriveId) are Chroxy's own spelling; the
 * CLI accepts only aliases and full ids and rejects the rest. A short id is
 * therefore resolved through the catalog's short-to-full mapping
 * (resolvePricingKey), never by prefixing `claude-`. Aliases (with or without
 * `[1m]`), `claude-*` full ids and anything the catalog does not know pass
 * through unchanged: the CLI is the judge of those, and a guessed id would be
 * worse than the CLI's own error.
 * @param {string} modelId
 * @returns {string}
 */
export function resolveClaudeCliModelId(modelId) {
  if (typeof modelId !== 'string' || modelId.length === 0) return modelId
  const base = modelId.endsWith(ONE_M_SUFFIX) ? modelId.slice(0, -ONE_M_SUFFIX.length) : modelId
  if (CLAUDE_CLI_MODEL_ALIASES.has(base) || base.startsWith('claude-')) return modelId
  return resolvePricingKey(modelId) ?? modelId
}

/**
 * Claude-style model metadata: strip the `claude-` prefix for the short id,
 * reuse the shared context-window heuristic. The single source of truth for
 * every Claude provider class's `static getModelMetadata()` — these were
 * byte-identical copies across SdkSession / CliSession / ClaudeTuiSession /
 * ClaudeChannelSession / ClaudeByokSession before #6201 consolidated them here.
 *
 * Called with the full model id as returned by the SDK (e.g. 'claude-sonnet-4-6').
 * Short alias resolution is intentionally left to the caller — the registry
 * always has the fullId available.
 *
 * @param {string} modelId - Full model id (e.g. 'claude-sonnet-4-6').
 * @returns {{id:string,label:string,fullId:string,contextWindow:number,description:string}|null}
 */
export function claudeModelMetadata(modelId) {
  if (typeof modelId !== 'string' || modelId.length === 0) return null
  const fullId = modelId
  const id = claudeDeriveId(fullId)
  return {
    id,
    label: id,
    fullId,
    contextWindow: resolveClaudeContextWindow(fullId),
    description: '',
  }
}
