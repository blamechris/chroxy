import { readFileSync, mkdirSync, watch as fsWatch } from 'fs'
import { basename, dirname } from 'path'
import { MODEL_ENTRY_METADATA_KEYS, DEFAULT_PROVIDER } from '@chroxy/protocol'
import { writeFileRestricted } from './platform.js'
import { createLogger } from './logger.js'
import { configPath } from './config-dir.js'
import {
  DEFAULT_CONTEXT_WINDOW,
  ONE_M_SUFFIX,
  resolveClaudeContextWindow,
  claudeDeriveId,
  CLAUDE_FALLBACK_MODELS as FALLBACK_MODELS,
  CLAUDE_PRICING_USD_PER_MTOK,
  resolvePricingKey,
} from './claude-model-catalog.js'

const log = createLogger('models')

// Chroxy's default for new Claude sessions; upstream defaults remain explicit
// picker choices and restored null overrides keep their original semantics.
export const CLAUDE_NEW_SESSION_DEFAULT_MODEL = 'claude-sonnet-5-5'

// Claude model catalog (roster, pricing, context-window heuristic) moved to
// claude-model-catalog.js (#6201 OCP) so this generic registry/overlay/cost
// module no longer OWNS the Claude data — it consumes it. Re-exported under the
// original names so every existing importer + test is unaffected. The
// module-level pricing path (resolveModelPricing) and the createModelsRegistry
// drift-guard read the imported CLAUDE_PRICING_USD_PER_MTOK / resolvePricingKey.
export { DEFAULT_CONTEXT_WINDOW, ONE_M_SUFFIX, resolveClaudeContextWindow, claudeDeriveId, FALLBACK_MODELS }

// fullIds chroxy disallows regardless of source (the Agent SDK's supportedModels()
// push, the disk cache, and a user models-overlay.json). Keyed on the FULL id (not a
// short alias) so a precise model is dropped without false-positiving an overlay/SDK
// entry that merely reuses the alias; the `[1m]` variant is matched too.
//
// The Set is EMPTY on purpose. #6219 banned claude-fable-5 as a preview; it is now GA
// (fleet doctrine skill-templates#236 scopes it to HIGH-tier orchestration with a
// spend ceiling — allowed, not banned), so it was removed from the ban. The plumbing
// (isDisallowedModelId + its call sites + the #6232 dangling-default guard) is retained
// for a future disallow — do NOT delete it as dead code.
export const DISALLOWED_MODEL_IDS = Object.freeze(new Set())

// Schema version stamped into every cache payload `saveCache()` writes (#7776
// re-review). A payload WITHOUT this marker was written by a build that still
// unioned the static seed into `activeModels` on every registry, so on a
// registry that REPLACES its seed the file holds rows the picker must no longer
// offer — see the one-time migration in `loadCache()`. Bump it only for a
// change that needs another such migration; the loader treats "marker >= this"
// as current and anything else as legacy.
export const MODELS_CACHE_SCHEMA_VERSION = 2

/**
 * True when a model id resolves to a disallowed fullId, normalising the same id
 * shapes the rest of this module supports: a trailing `[1m]` long-context suffix
 * and/or a trailing `-YYYYMMDD` date stamp (the SDK's `Model` enum surfaces dated
 * forms like `claude-fable-5-20251201`). So `claude-fable-5`, `claude-fable-5[1m]`,
 * `claude-fable-5-20251201`, and `claude-fable-5-20251201[1m]` all match.
 */
export function isDisallowedModelId(id) {
  if (typeof id !== 'string') return false
  let base = id.endsWith('[1m]') ? id.slice(0, -'[1m]'.length) : id
  base = base.replace(/-\d{8}$/, '') // strip a trailing YYYYMMDD date stamp
  return DISALLOWED_MODEL_IDS.has(base)
}

// deepFreezePricing, FALLBACK_MODELS, CLAUDE_PRICING_USD_PER_MTOK and
// resolvePricingKey now live in claude-model-catalog.js (#6201 OCP) — imported
// above. resolveModelPricing() below layers the operator overlay + registry
// resolution on top of the catalog's static base lookup.

/**
 * Returns the pricing rates for a model (USD per million tokens), or null
 * if pricing is unknown. Callers that can't compute cost should still
 * function — emit `cost: 0` and log a warn so the gap is visible without
 * blocking the turn.
 *
 * Accepts short ids ('sonnet'), full ids ('claude-sonnet-4-6'), and the
 * `[1m]` long-context suffix. The returned entry's top-level rates are
 * the base (≤200K input) tier. `[1m]` variants additionally carry a
 * `longContext` block with premium rates that `computePromptCostUsd`
 * selects when the turn's total input exceeds the threshold (#4087).
 * The selection happens inside computePromptCostUsd — callers should
 * pass usage to that helper rather than reaching into `.longContext`
 * directly.
 */
export function getModelPricing(modelId) {
  return resolveModelPricing(modelId, defaultOverlay)
}

/**
 * Resolve pricing for a model id with an optional overlay consulted first.
 * Precedence: overlay pricing (matched on the resolved full id) > static
 * CLAUDE_PRICING_USD_PER_MTOK > null. A missing overlay pricing block does
 * NOT shadow the static table (we only short-circuit when the overlay
 * actually carries a `pricing` object), and an absent match everywhere
 * yields null — never 0.
 *
 * @param {string} modelId
 * @param {Map} [overlay] - fullId → overlay entry map (see loadModelsOverlayResult)
 * @returns {object|null}
 */
// #6381 — pure overlay-pricing lookup against a fullId-keyed overlay map. Tries
// the id verbatim, then the `resolveId`-resolved full id (so an operator can key
// the overlay on a short alias OR a full id). Returns the matched entry's pricing
// or null. Reused by resolveModelPricing (Claude path, with the static fallback)
// and the per-provider registry's getOverlayPricing (overlay only) so non-Claude
// providers can be re-priced via the overlay with no release.
function lookupOverlayPricing(modelId, overlay, resolveId) {
  if (!(overlay instanceof Map) || overlay.size === 0 || typeof modelId !== 'string' || modelId.length === 0) return null
  const candidates = new Set([modelId])
  const resolved = typeof resolveId === 'function' ? resolveId(modelId) : null
  if (typeof resolved === 'string' && resolved.length > 0) candidates.add(resolved)
  for (const candidate of candidates) {
    const entry = overlay.get(candidate)
    if (entry && entry.pricing) return entry.pricing
  }
  return null
}

function resolveModelPricing(modelId, overlay) {
  const fromOverlay = lookupOverlayPricing(modelId, overlay, (id) => defaultRegistry.resolveModelId(id))
  if (fromOverlay) return fromOverlay
  const key = resolvePricingKey(modelId)
  // Coalesce a resolved-but-absent key (e.g. a short alias that resolves to a
  // full id with no pricing row because we don't ship unverified pricing) to null, not
  // undefined, so the documented "rates or null" contract holds and callers
  // that branch on `=== null` work.
  return (key && CLAUDE_PRICING_USD_PER_MTOK[key]) || null
}

// DeepSeek pricing now lives on its provider class (#6201 OCP) —
// see DEEPSEEK_PRICING_USD_PER_MTOK + _getPricing in deepseek-session.js.

/**
 * Compute USD cost for a single turn's usage object as returned by the
 * Anthropic SDK (`{ input_tokens, output_tokens, cache_creation_input_tokens,
 * cache_read_input_tokens }`).
 *
 * Returns `null` — NOT 0 — when pricing is unknown OR usage is missing OR the
 * computed cost isn't finite (#5630). A `null` means "cost unknown", which is
 * semantically distinct from a genuine `$0.00` turn — it lets the per-turn
 * wire `cost` carry an honest "unknown" instead of a misleading `0`. Callers
 * that accumulate a turn total MUST skip a `null` (it is not addable) — see
 * byok-session.js's `turnCostKnown` guard. Never throws, never returns NaN.
 * Cache-read tokens are NOT also billed at the input rate; the SDK already
 * excludes them from `input_tokens`.
 *
 * #4087 — long-context premium: when the pricing entry has a
 * `longContext` block AND the turn's total input (input + cache reads +
 * cache writes) exceeds the threshold, ALL tokens in the turn are
 * charged at the premium rate. The threshold-crossing applies to the
 * whole turn, not just over-threshold tokens — matches Anthropic's
 * public pricing-table format.
 *
 * @returns {number|null} Finite USD cost, or `null` when cost is unknown.
 */
export function computePromptCostUsd(usage, pricing) {
  if (!pricing || !usage) return null
  const inputTokens = Number(usage.input_tokens) || 0
  const outputTokens = Number(usage.output_tokens) || 0
  const cacheReadTokens = Number(usage.cache_read_input_tokens) || 0
  const cacheWriteTokens = Number(usage.cache_creation_input_tokens) || 0
  // Select rates for the whole prompt. A model may tier its base ID too
  // (Haiku 5.5), so the pricing entry, rather than an ID suffix, decides.
  let rates = pricing
  if (pricing.longContext) {
    const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens
    if (totalInput > pricing.longContext.thresholdInputTokens) {
      rates = pricing.longContext
    }
  }
  const cost =
      inputTokens      * rates.input      / 1_000_000
    + outputTokens     * rates.output     / 1_000_000
    + cacheReadTokens  * rates.cacheRead  / 1_000_000
    + cacheWriteTokens * rates.cacheWrite / 1_000_000
  return Number.isFinite(cost) ? cost : null
}

function getDefaultCachePath() {
  return configPath('models-cache.json')
}

/**
 * User-extensible overlay path. Mirrors getDefaultCachePath's config-dir
 * resolution EXACTLY (CHROXY_CONFIG_DIR || ~/.chroxy) so the overlay file
 * lives next to the cache. The overlay lets operators surface a brand-new
 * model id, override a label/contextWindow, or supply pricing for a model
 * the static table doesn't carry — all without a code change.
 */
function getDefaultOverlayPath() {
  return configPath('models.json')
}

/**
 * Load and normalise the user overlay from disk (boot-only — not hot-reload;
 * that's a deferred follow-up). The file is an object keyed by full model id:
 *
 *   {
 *     "claude-fable-5": {
 *       "shortId": "fable",            // optional
 *       "label": "Fable",              // optional
 *       "fullId": "claude-fable-5",    // optional (defaults to the key)
 *       "contextWindow": 200000,       // optional
 *       "pricing": {                   // optional
 *         "input": 10, "output": 50, "cacheRead": 1, "cacheWrite": 12.5
 *       }
 *     }
 *   }
 *
 * Parses defensively: a missing file yields an empty overlay; malformed JSON
 * (or a non-object root) logs a warn and yields an empty overlay. NEVER throws
 * on boot. Returns a Map keyed by fullId for O(1) lookup; each value carries a
 * normalised `{ fullId, shortId, label, contextWindow, pricing }` where any
 * absent field is left undefined (NOT defaulted to 0/null) so downstream
 * precedence can distinguish "overlay said nothing" from "overlay said X".
 *
 * @param {string} [path]
 * @returns {Map<string, {fullId:string, shortId?:string, label?:string, contextWindow?:number, pricing?:object}>}
 */
/**
 * #5932 — load the overlay with an explicit MALFORMED-vs-EMPTY signal so a
 * hot-reload can keep the last-good set when the file becomes malformed
 * (rather than silently dropping every overlaid model). Returns
 * `{ ok, overlay }`:
 *   - absent file        → `{ ok: true,  overlay: <empty> }` (legit "no overrides";
 *     a reload of an absent/deleted file CLEARS the overlay — an explicit
 *     operator action, distinct from a parse failure)
 *   - malformed JSON      → `{ ok: false, overlay: <empty> }`  (keep last-good on reload)
 *   - non-object JSON root → `{ ok: false, overlay: <empty> }`
 *   - valid object        → `{ ok: true,  overlay: <normalised> }`
 *
 * NEVER throws. Boot + reload call this directly to get both the default
 * (Claude) overlay and the per-provider slices (#6377).
 *
 * @param {string} [path]
 * @returns {{ ok: boolean, overlay: Map<string, object>, byProvider: Map<string, Map<string, object>> }}
 */
function loadModelsOverlayResult(path = getDefaultOverlayPath()) {
  // `overlay` is the DEFAULT (Claude) registry overlay — entries with no
  // `provider` field (or a Claude provider name), for backward compatibility.
  // `byProvider` (#6377) routes entries that carry `provider: "<name>"` to that
  // non-Claude provider's own registry: Map<providerName, Map<fullId, entry>>.
  const overlay = new Map()
  const byProvider = new Map()
  let raw
  try {
    raw = readFileSync(path, 'utf-8')
  } catch (err) {
    // A genuinely-absent file (ENOENT) is the common case AND a legitimate
    // operator action — empty overlay, `ok: true` so a reload of a deleted file
    // clears the overlay (no log; absence is normal). Any OTHER read error
    // (EACCES, EBUSY, EISDIR, transient IO) is NOT an intentional clear — return
    // `ok: false` + warn so a hot-reload keeps the LAST-GOOD set instead of
    // silently wiping the operator's overlay on a transient fault (Copilot #5945).
    if (err?.code === 'ENOENT') return { ok: true, overlay, byProvider }
    log.warn(`loadModelsOverlay: cannot read ${path}: ${err?.code || ''} ${err?.message || err} — keeping last-good overlay`.replace(/\s+/g, ' ').trim())
    return { ok: false, overlay, byProvider }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    log.warn(`loadModelsOverlay: malformed JSON in ${path}: ${err?.message || err} — ignoring overlay`)
    return { ok: false, overlay, byProvider }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log.warn(`loadModelsOverlay: ${path} is not a JSON object keyed by model id — ignoring overlay`)
    return { ok: false, overlay, byProvider }
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof key !== 'string' || key.length === 0) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const fullId = typeof value.fullId === 'string' && value.fullId.length > 0 ? value.fullId : key
    const entry = { fullId }
    if (typeof value.shortId === 'string' && value.shortId.length > 0) entry.shortId = value.shortId
    if (typeof value.label === 'string' && value.label.length > 0) entry.label = value.label
    if (Number.isFinite(value.contextWindow) && value.contextWindow > 0) entry.contextWindow = value.contextWindow
    if (value.pricing && typeof value.pricing === 'object' && !Array.isArray(value.pricing)) {
      entry.pricing = value.pricing
    }
    // #6377: route by an optional `provider` field. Routing is by PRESENCE, not
    // by classifying the name — this runs at module-init (before providers may
    // have registered), so a registry lookup here would be unreliable. Absent
    // `provider` → the default Claude registry overlay (backward-compatible, the
    // common case). A `provider` name → that provider's own registry overlay,
    // applied by getRegistryForProvider (which returns the default registry for
    // Claude names, so tagging a Claude model is a documented no-op — omit it).
    // The routing field is NOT copied into the entry.
    const provider = typeof value.provider === 'string' && value.provider.length > 0 ? value.provider : null
    if (provider) {
      let providerMap = byProvider.get(provider)
      if (!providerMap) { providerMap = new Map(); byProvider.set(provider, providerMap) }
      providerMap.set(fullId, entry)
    } else {
      overlay.set(fullId, entry)
    }
  }
  return { ok: true, overlay, byProvider }
}

// Module-level overlay, loaded at boot and HOT-RELOADABLE (#5932). The default
// Claude registry and the module-level getModelPricing() consult this; both
// read it dynamically (getModelPricing at call time; the registry via
// applyOverlay), so reassigning it in reloadModelsOverlay() takes effect without
// a restart. Per-provider registries take their own overlay via the
// createModelsRegistry hook.
const _bootOverlayResult = loadModelsOverlayResult()
let defaultOverlay = _bootOverlayResult.overlay
// #6377: per-provider overlays — entries tagged `provider: "<name>"` keyed by
// provider name. Threaded into each non-Claude registry by
// getRegistryForProvider and re-folded across cached registries on hot-reload.
let providerOverlays = _bootOverlayResult.byProvider

/**
 * Per-provider cache path resolver (#4413). Non-Claude providers
 * (codex, gemini, …) persist learned context-window ratchets to their own
 * disk file so a server restart doesn't lose state and the default Claude
 * cache (`models-cache.json`) stays untouched.
 *
 * The provider name is sanitised to a filename-safe slug so an unexpected
 * `providerName` value can't escape the config dir via path metacharacters.
 *
 * @param {string} providerName
 * @returns {string}
 */
function getProviderCachePath(providerName) {
  const safe = String(providerName).replace(/[^a-zA-Z0-9_-]/g, '_')
  return configPath(`models-cache.${safe}.json`)
}

/**
 * Canonical JSON stringifier — sorts object keys recursively so equivalent
 * data produces an identical string regardless of construction order.
 *
 * Used by the registry's snapshotString() to dedupe saveCache() writes. The
 * JS spec guarantees insertion-order key iteration, but relying on that to
 * compare payloads is fragile: any future refactor that builds model objects
 * via `{...m, contextWindow}` spreads or object-rest patterns could silently
 * shuffle keys and defeat the snapshot equality check. Sorting keys makes
 * the snapshot invariant to construction order.
 *
 * Semantics match `JSON.stringify` for the cases that matter:
 *   - undefined / function / symbol values: dropped from objects,
 *     coerced to null inside arrays (same as JSON.stringify)
 *   - sparse array holes: serialized as null (same as JSON.stringify)
 *   - `toJSON()`: honored on any object that defines it
 *   - circular structures: throw (same as JSON.stringify)
 *
 * Implementation: normalize to a key-sorted plain-object/array tree first,
 * then hand to `JSON.stringify`. This avoids emitting invalid JSON like
 * `{"k":undefined}` while still guaranteeing canonical ordering.
 *
 * Exported for tests.
 */
export function canonicalStringify(value) {
  const seen = new Set()

  function normalize(current, key, inArray) {
    if (current && typeof current === 'object' && typeof current.toJSON === 'function') {
      current = current.toJSON(key)
    }
    if (current === undefined || typeof current === 'function' || typeof current === 'symbol') {
      return inArray ? null : undefined
    }
    if (!current || typeof current !== 'object') {
      return current
    }
    if (seen.has(current)) {
      throw new TypeError('Converting circular structure to JSON')
    }
    seen.add(current)
    try {
      if (Array.isArray(current)) {
        const out = new Array(current.length)
        for (let i = 0; i < current.length; i += 1) {
          out[i] = normalize(current[i], String(i), true)
        }
        return out
      }
      const out = {}
      const keys = Object.keys(current).sort()
      for (const childKey of keys) {
        const childValue = normalize(current[childKey], childKey, false)
        if (childValue !== undefined) {
          out[childKey] = childValue
        }
      }
      return out
    } finally {
      seen.delete(current)
    }
  }

  return JSON.stringify(normalize(value, '', false))
}

/**
 * Derive a human-readable label from a stripped model ID.
 * E.g. "opus-4-5-20251101" → "Opus 4.5", "sonnet-4-20250514" → "Sonnet 4",
 * "opus-4-7[1m]" → "Opus 4.7 (1M)"
 */
function humanizeModelId(id) {
  const oneM = id.endsWith(ONE_M_SUFFIX)
  let clean = oneM ? id.slice(0, -ONE_M_SUFFIX.length) : id
  clean = clean.replace(/-\d{8,}$/, '')
  const parts = clean.split('-')
  if (parts.length === 0) return id
  const family = parts[0].charAt(0).toUpperCase() + parts[0].slice(1)
  const version = parts.slice(1).join('.')
  const base = version ? `${family} ${version}` : family
  return oneM ? `${base} (1M)` : base
}

/**
 * Copy the optional `available_models` metadata (#7723) onto a registry entry,
 * taking each key from the FIRST source that carries a usable value.
 *
 * The key roster is `MODEL_ENTRY_METADATA_KEYS` from `@chroxy/protocol` — the
 * same list the wire schema declares — so a field added to the entry schema is
 * carried by every construction site THAT CALLS THIS HELPER without a second
 * list to keep in sync. That is not every entry literal in this file:
 * `computeFallbackModels()` builds the overlay and base rows as bare
 * `{id,label,fullId,contextWindow}` literals and does NOT route through here,
 * because an overlay row's metadata (a `provenance: 'manual'` in particular)
 * is a producer decision that belongs with the stamping work, not with this
 * plumbing. Adding a roster key does NOT make those two literals carry it.
 *
 * Nothing is synthesized: a source that never supplies a key leaves the
 * key ABSENT, so an entry with none of these fields stays byte-identical to
 * what it was before this change (and to what older clients already parse).
 *
 * @param {Object} entry - mutated in place and returned
 * @param {...(Object|null|undefined)} sources - highest precedence first
 */
function withModelMetadata(entry, ...sources) {
  for (const key of MODEL_ENTRY_METADATA_KEYS) {
    for (const source of sources) {
      const value = source?.[key]
      if (value === undefined || value === null) continue
      entry[key] = value
      break
    }
  }
  return entry
}

/**
 * The caller-supplied context window from an `updateModels()` / cache entry,
 * or `undefined` when it is absent or unusable (#7723).
 *
 * `undefined` (not `null`) so the caller can keep chaining with `??` — a
 * provider that means "window unknown, never fabricate" says so through its
 * own `getModelMetadata()`, which is consulted further down the chain.
 */
function usableContextWindow(source) {
  const cw = source?.contextWindow
  return typeof cw === 'number' && Number.isFinite(cw) && cw > 0 ? cw : undefined
}

/**
 * #7810 — validate the cache file's `learnedContextWindows` field on read.
 * Each value must be the same shape `updateContextWindow` itself is willing
 * to STORE into the map (a finite positive integer): this reader cannot
 * trust that every byte on disk went through a well-behaved write path (a
 * hand-edit, an older/corrupted build, a partial write), so it re-validates
 * independently rather than passing the parsed value straight through — #7771
 * found `updateContextWindow`'s input guard once admitted NaN (now closed with
 * `Number.isFinite`), which is exactly the kind of value this map must not
 * resurrect from disk. A missing/absent field (an old-format cache
 * written before this key existed) and a non-object value both yield an
 * empty map rather than throwing — loadCache() must keep working with the
 * map absent.
 *
 * @param {unknown} raw - `parsed.learnedContextWindows` from a cache file.
 * @returns {Map<string, number>}
 */
function parseLearnedContextWindows(raw) {
  const out = new Map()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [fullId, value] of Object.entries(raw)) {
    if (typeof fullId !== 'string' || fullId.length === 0) continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) continue
    out.set(fullId, value)
  }
  return out
}

/**
 * Factory function that creates an isolated models registry.
 * Each instance has its own mutable state, preventing test pollution.
 *
 * Accepts optional provider-specific hooks so non-Claude providers (Codex,
 * Gemini, …) can drive their own fallback list, ID derivation and context-
 * window heuristic without the registry hard-coding Claude conventions. When
 * no hooks are supplied the registry defaults to the Claude behaviour so all
 * existing callers (sdk-session, server-cli, test suites) keep working.
 *
 * @param {Object} [hooks]
 * @param {ReadonlyArray<Object>} [hooks.fallbackModels] - Provider's minimal
 *   fallback list. Defaults to Claude's `FALLBACK_MODELS`.
 * @param {(fullId:string) => string} [hooks.deriveId] - Maps an SDK `fullId`
 *   to the registry's short id. Defaults to Claude's `claude-` strip.
 * @param {(fullId:string) => number} [hooks.resolveContextWindow] -
 *   Heuristic context-window resolver. Defaults to the Claude one.
 * @param {(fullId:string) => (Object|null)} [hooks.getModelMetadata] -
 *   Optional provider lookup that can return `{id,label,fullId,contextWindow}`
 *   for a known model fullId. When present it is consulted first during
 *   `updateModels()` to reuse provider-authoritative metadata.
 * @param {() => string} [hooks.cachePath] - Resolver for the disk cache path
 *   used by `loadCache()` / `saveCache()` when no explicit path is passed.
 *   Lazy so the path is re-read from `CHROXY_CONFIG_DIR` after env edits in
 *   tests. Defaults to the shared Claude cache at
 *   `~/.chroxy/models-cache.json`. Non-Claude providers should supply a
 *   provider-scoped path (e.g. `~/.chroxy/models-cache.codex.json`) so the
 *   default Claude cache stays untouched by per-provider learn-loops (#4413).
 * @param {boolean} [hooks.unionsStaticFallbacks] - Opt in to the #3075 union
 *   of this registry's STATIC seed on a NON-Claude registry: wherever a roster
 *   is learned from the provider — `updateModels()`, `loadCache()`, and
 *   `applyOverlay()`'s cache-warmed branch, all three via
 *   `unionableSeedRows()` (#7776) — seed rows that roster omitted are merged
 *   back. Default
 *   false off the Claude registry (#7761) — for a provider whose refresh IS
 *   its own roster the union means a retired model never disappears. Set it
 *   only where the seed is a RECOMMENDATION list rather than a roster claim
 *   (ollama: models worth pulling that this machine has not pulled yet).
 * @param {boolean} [hooks.hasDiscoverySeam] - Whether this provider can ever
 *   RE-PUBLISH a roster (a static `refreshModels`, or an `updateModels` caller).
 *   Defaults to true, which is the #7761 behaviour: the refresh is the roster
 *   and it REPLACES the static seed. Pass false for a provider with no such
 *   seam (gemini, deepseek) — its cache can only ever be a snapshot of this
 *   repo's own static table, so the seed keeps unioning at all three sites and
 *   a statically-added row still reaches the picker on an install that already
 *   has a cache file.
 * @param {Map} [hooks.overlay] - User-extensible overlay (fullId → entry; see
 *   loadModelsOverlayResult). Overlay entries SEED the registry like a
 *   FALLBACK_MODELS row, so a brand-new model id appears with no code change
 *   and survives loadCache(). The default Claude registry gets
 *   the module-level `defaultOverlay`; pass `new Map()` to opt out.
 */
export function createModelsRegistry(hooks = {}) {
  const baseFallbackModels = hooks.fallbackModels ?? FALLBACK_MODELS
  const deriveIdFn = typeof hooks.deriveId === 'function' ? hooks.deriveId : claudeDeriveId
  const resolveContextWindowFn = typeof hooks.resolveContextWindow === 'function'
    ? hooks.resolveContextWindow
    : resolveClaudeContextWindow
  const cachePathFn = typeof hooks.cachePath === 'function' ? hooks.cachePath : getDefaultCachePath
  // #9513: `offered` is the registry's own marker; strip it from hook metadata once, here, so no call site can receive it.
  const getModelMetadataFn = typeof hooks.getModelMetadata === 'function'
    ? (fullId) => {
        const meta = hooks.getModelMetadata(fullId)
        if (meta === null || meta === undefined || typeof meta !== 'object') return meta
        const { offered: _hookOffered, ...rest } = meta
        return rest
      }
    : null
  const overlay = hooks.overlay instanceof Map ? hooks.overlay : new Map()
  // ONE discriminator for every rule in this registry whose PREMISE is a fact
  // about Claude rather than about "a model registry". Identity, not a name
  // check — the roster IS the thing each rule was written against, and a
  // provider that passes its own list is by construction not it.
  //
  // Claude partial-discovery reconciliation and `[1m]` synthesis use it.
  // Other providers publish replacement rosters, including on cache load.
  //
  //  - #7761 `updateModels()`'s #3075 union re-adds every static fallback row a
  //    refresh omitted. Its premise ("`supportedModels()` under-reports") is a
  //    Claude-SDK fact; against a provider whose catalogue IS the producer's
  //    own roster it silently converts REPLACE into UNION, so a model the
  //    provider retired never disappears.
  //  - #7747 the `<id>[1m]` variant synthesis mints a CLAUDE-CLI id convention.
  //    Nothing strips the suffix on a non-Claude send path, so the chip 400s at
  //    the provider the moment someone taps it.
  const isClaudeRegistry = baseFallbackModels === FALLBACK_MODELS
  // #7761 — the union is scoped to the STATIC seed, not to everything in
  // `fallbackModels`: `computeFallbackModels()` also folds in operator OVERLAY
  // rows, and an overlay entry is a deliberate user declaration ("this model
  // exists, offer it") rather than a possibly-stale vendor table. Those keep
  // riding the union on every registry — that is the `applyOverlay` → live-SDK
  // re-merge contract (#5932 AC2).
  const staticFallbackFullIds = new Set(baseFallbackModels.map((m) => m.fullId))
  // #7777 — …and an overlay entry that OVERRIDES a static row is such a
  // declaration too, which the id-set above cannot see on its own:
  // `computeFallbackModels()` merges an override IN PLACE and keeps the base
  // row's `fullId`, so the merged row is indistinguishable from the static it
  // decorates and was dropped with it. That silently disabled the one
  // documented escape hatch (`docs/guides/model-overlay.md`: "An existing id
  // has its label / contextWindow / shortId overridden") for exactly the ids it
  // exists for — an operator keeping a row the provider's refresh no longer
  // reports — and made the row FLICKER for a connected client: present in the
  // boot `applyModels(fallbackModels)` view, gone the moment the first refresh
  // landed.
  //
  // So the declared ids are tracked separately from the static seed. This does
  // NOT reopen #7761: that gate protects a provider-reported roster from THIS
  // REPO'S hand-maintained table (`baseFallbackModels`), and this set is
  // derived only from the operator's `models.json` — empty on every registry
  // whose operator wrote no overlay, which is the whole production surface
  // #7761 was filed about. `gpt-4o` comes back only when someone typed
  // `gpt-4o` into their own overlay. #7747 stays closed the same way: the
  // `[1m]` synthesis is gated on `isClaudeRegistry`, so an overlay-declared
  // `gpt-4.1` cannot mint `gpt-4.1[1m]` on the codex registry.
  //
  // Recomputed by `computeFallbackModels` (construction + every
  // `applyOverlay`), so removing the row from `models.json` removes the union
  // pass with it.
  //
  // A MAP, not a Set (`.has()` reads the same either way), keyed fullId → the
  // operator's own overlay entry. The union pass needs the entry itself: for an
  // id the provider is NOT reporting, `providerMeta` is this repo's static
  // table rather than a live value, and #5932's stated precedence — SDK live >
  // overlay > static heuristic — puts the operator ahead of it. Reading the
  // ENTRY (not the merged fallback row) keeps that precise: only fields the
  // operator actually supplied win, so a bare `{provider: "codex"}`
  // declaration still renders from the provider's metadata exactly as before.
  let overlayDeclaredFullIds = new Map()
  // …and one non-Claude provider OPTS BACK IN, because for it the seed is not
  // a vendor roster at all: ollama's is a list of RECOMMENDED models to pull,
  // so a machine with two models installed should still be offered the other
  // three (#5421, pinned in ollama-tags.test.js). Explicit, because #7761's
  // whole complaint is that the union was applied to registries whose premise
  // it did not fit — and a silent default is how that happened.
  //
  // …and so does every provider that has NO DISCOVERY SEAM at all (#7776
  // re-review). The gate's premise — "a non-Claude roster is what the provider
  // itself reported" — needs something that reports. `GeminiSession` and
  // `DeepSeekSession` declare no static `refreshModels`, nothing ever calls
  // `updateModels` on their registries, and `models-cache.gemini.json` is
  // therefore a snapshot of THIS REPO'S OWN static table plus learned context
  // windows, not a provider claim. REPLACE against that file means a row added
  // to `GEMINI_MODEL_METADATA` by a later release never reaches the picker on
  // an install that has the file, because no refresh will ever re-publish it —
  // while `GeminiSession.getAllowedModels()` still accepts it. Derived from the
  // seam (`hasDiscoverySeam`, wired from `typeof ProviderClass.refreshModels
  // === 'function'` at `getRegistryForProvider`), never from a list of provider
  // names, so a provider that GAINS a seam flips automatically.
  const hasDiscoverySeam = hooks.hasDiscoverySeam !== false
  const unionsStaticFallbacks = isClaudeRegistry
    || hooks.unionsStaticFallbacks === true
    || !hasDiscoverySeam
  // #6381: the CURRENT overlay (swapped by applyOverlay on hot-reload), retained
  // so getOverlayPricing() reflects live edits. The fallback rows don't carry
  // pricing, so pricing is read from this map directly.
  let currentOverlay = overlay

  // Fold overlay entries into the fallback set. An overlay entry for a fullId
  // NOT already in the base fallbacks seeds the registry exactly like a
  // FALLBACK_MODELS row would — so it appears in getModels(), resolves both
  // ways, lands in the allowlist, and is unioned into the loadCache prune
  // allowlist (its family survives boot). For an id already present in the
  // base fallbacks, the overlay's label/contextWindow override the static
  // heuristic (overlay > heuristic). Pricing is handled separately by
  // resolveModelPricing. SDK live values still win over both at
  // updateModels() time (the contextWindowOverrides / providerMeta lookups
  // are consulted ahead of the fallback row's contextWindow).
  //
  // #5932 — extracted so applyOverlay() can RE-fold a hot-reloaded overlay
  // without rebuilding the whole registry (which would discard SDK-learned
  // models + contextWindow overrides).
  function computeFallbackModels(overlayMap) {
    const overlayRows = []
    const overriddenBase = []
    const baseByFullId = new Map(baseFallbackModels.map((m) => [m.fullId, m]))
    // #7777 — every fullId this overlay declares, whatever it does with it:
    // seeds a new row, overrides a static row's label/window/shortId, or names
    // a static row while overriding nothing (a pricing-only entry). All three
    // are the operator asserting "this model exists, offer it", which is what
    // the union gate keys on. Rebuilt from scratch here rather than mutated, so
    // a reload that DROPS an entry drops its union pass.
    const declaredFullIds = new Map()
    for (const entry of overlayMap.values()) {
      // #6219 — an overlay must not reintroduce a disallowed model (e.g. fable).
      // A skipped row declares nothing, so it is recorded after this guard.
      if (isDisallowedModelId(entry.shortId) || isDisallowedModelId(entry.fullId)) continue
      declaredFullIds.set(entry.fullId, entry)
      const baseRow = baseByFullId.get(entry.fullId)
      if (baseRow) {
        // Override the base row's label/window/shortId from the overlay when
        // supplied. #7802 — SPREAD the base row first: `docs/guides/model-
        // overlay.md` documents the overlay's reach on an existing id as
        // exactly `label` / `contextWindow` / `shortId`, nothing else, so
        // every OTHER key the base row carried (`reasoningLevels`,
        // `defaultReasoningLevel`, `provenance`, and anything future
        // `MODEL_ENTRY_METADATA_KEYS` growth adds) must survive an override
        // untouched. A bare 4-key literal here silently dropped all of them —
        // for `reasoningLevels` specifically, that disabled the
        // `set_thinking_level` gate for a model the overlay only meant to
        // relabel.
        if (entry.label !== undefined || entry.contextWindow !== undefined || entry.shortId !== undefined) {
          baseByFullId.set(entry.fullId, Object.freeze({
            ...baseRow,
            id: entry.shortId ?? baseRow.id,
            label: entry.label ?? baseRow.label,
            fullId: baseRow.fullId,
            contextWindow: entry.contextWindow ?? baseRow.contextWindow,
          }))
        }
        continue
      }
      const shortId = entry.shortId ?? deriveIdFn(entry.fullId)
      overlayRows.push(Object.freeze({
        id: shortId,
        label: entry.label ?? humanizeModelId(shortId),
        fullId: entry.fullId,
        contextWindow: entry.contextWindow ?? resolveContextWindowFn(entry.fullId),
      }))
    }
    // Preserve base order, then append overlay-only rows.
    for (const m of baseFallbackModels) overriddenBase.push(baseByFullId.get(m.fullId))
    overlayDeclaredFullIds = declaredFullIds
    return overlayRows.length > 0 || overriddenBase.some((m, i) => m !== baseFallbackModels[i])
      ? Object.freeze([...overriddenBase, ...overlayRows])
      : baseFallbackModels
  }

  // #5932: `let` (was const) so applyOverlay() can swap in a re-folded set.
  let fallbackModels = computeFallbackModels(overlay)

  /**
   * The rows of `fallbackModels` that may be UNIONED back into a roster this
   * registry learned from the provider (a discovery refresh, or a cache file
   * written by one).
   *
   * #7761 gated that union at `updateModels`; #7776 is the same union written a
   * SECOND time at `loadCache`, and a third time as `applyOverlay`'s
   * cache-warmed re-seed. Two copies of one rule disagreeing is this repo's
   * "guard wired to only some of its callers" (#7262), and the gap was not
   * cosmetic: `loadCache` runs for every non-Claude provider at construction
   * (`getRegistryForProvider`), so the statics came back at boot and stayed
   * until the first successful refresh — indefinitely when the probe never
   * succeeds. One helper, three call sites, so a future change cannot fix one
   * and miss the others.
   *
   * The scoping is the STATIC seed only: operator OVERLAY rows are a deliberate
   * declaration and keep unioning on every registry (#5932 AC2) — including
   * (#7777) an overlay row that OVERRIDES a static id, which shares that row's
   * fullId and so needs `overlayDeclaredFullIds` to be told apart from the
   * undeclared static beside it.
   */
  function unionableSeedRows() {
    if (unionsStaticFallbacks) return fallbackModels
    return fallbackModels.filter((m) => !staticFallbackFullIds.has(m.fullId) || overlayDeclaredFullIds.has(m.fullId))
  }

  /**
   * The fullIds in the CURRENT roster that a PROVIDER put there — the `value`s
   * of the last `updateModels()` refresh, or the rows the last `loadCache()`
   * read off disk, in both cases taken BEFORE the seed union runs. Empty until
   * one of those two happens (CLI-only / pre-init), and cleared by
   * `resetModels()`.
   *
   * This is the provenance half of `isUnpersistableDeclaredRow()` below, and it
   * is deliberately a record of HOW a row got into `activeModels` rather than a
   * test on the id itself (#7799 round 2).
   */
  let providerReportedFullIds = new Set()
  // #8967 — the subset of provider-reported ids a LIVE answer reported in this
  // process. Unlike `providerReportedFullIds` it is never stamped by
  // `loadCache`, so it tells a live observation from a cache-warmed one.
  const liveReportedFullIds = new Set()
  // #8967 — optional source of model ids live sessions are using right now.
  let inUseModelsProvider = null
  function inUseModelFullIds() {
    const out = new Set()
    if (!inUseModelsProvider) return out
    try {
      for (const id of inUseModelsProvider() || []) {
        if (typeof id !== 'string' || !id) continue
        out.add(toFullIdMap.get(id) ?? id)
      }
    } catch (err) {
      log.warn(`in-use models provider threw (ignored): ${err?.message || err}`)
    }
    return out
  }
  // Resolve current declaration ownership structurally, including at load time
  // before synthesis. Removing an override restores the static base's authority.
  function declaringModelId(fullId) {
    if (overlayDeclaredFullIds.has(fullId)) return fullId
    if (isClaudeRegistry && fullId.endsWith(ONE_M_SUFFIX)) {
      const base = fullId.slice(0, -ONE_M_SUFFIX.length)
      if (overlayDeclaredFullIds.has(base)) return base
    }
    return null
  }

  /**
   * True for a row that is in the roster ONLY because the operator's overlay
   * declares its id — the union pass put it back, no provider reported it.
   * Such a row must never be PERSISTED.
   *
   * #7799 review — `saveCache()` writes `activeModels` under the CURRENT schema
   * marker, and `loadCache`'s one-time `migrateLegacyStaticSeed` pass can only
   * clear a payload written by an older build — so a declaration-only row that
   * reaches disk outlives the declaration that justified it: delete the entry
   * from `models.json`, restart, and the row is served forever from a cache no
   * code path can clean, with no declaration anywhere. That is #7761's exact
   * failure mode ("a retired model reached available_models forever, in every
   * process, with no path that could ever clear it") reached through the cache
   * file instead of the seed.
   *
   * Nothing is lost by leaving it out: the row is fully reconstructible at
   * boot, because `loadCache` runs the SAME union over `unionableSeedRows()`
   * and re-adds it whenever the declaration is still there. The inverse fix —
   * dropping declared ids on load — is wrong: it would also delete ids the
   * provider genuinely still reports, which the undeclared-static filter would
   * then refuse to re-add.
   *
   * #7799 ROUND 2 — the first cut of this keyed on IDENTITY (a static-seed id ∩
   * a declared id) rather than on provenance, and both halves of that were
   * wrong:
   *
   *  - It withheld rows the provider REPORTED. An operator with a `pricing`-only
   *    entry for an id the binary still serves lost the ratchet-learned context
   *    window (`utils/context-window-learn.js` calls `saveCache()` explicitly
   *    "so a server restart doesn't lose the learned window") and the live label
   *    on EVERY restart, and lost the model outright the moment the entry was
   *    deleted — `unionableSeedRows()` then filters the undeclared static, so
   *    nothing re-added a model the binary genuinely serves.
   *  - It withheld NOTHING for an overlay-only id, the guide's own headline
   *    shape, because such an id is not in `staticFallbackFullIds`. Declare
   *    `gpt-5.5`, refresh, delete the entry, restart: `loadCache` keeps every
   *    well-formed non-Claude row, so the picker still offered it — the very
   *    leak the guard was written to close, and the thing the docs assert does
   *    not happen.
   *
   * Provenance covers both: a reported row keeps being persisted with whatever
   * the provider (and the ratchet) taught it, and a declaration-only row is held
   * out whether its id is in the static seed or not.
   */
  function isUnpersistableDeclaredRow(fullId) {
    if (providerReportedFullIds.has(fullId)) return false
    const declaration = declaringModelId(fullId)
    return declaration !== null && !providerReportedFullIds.has(declaration)
  }

  /**
   * True for a row that must never be broadcast carrying `provenance`, and
   * the one place that strips it back off when a producer stamped it anyway.
   *
   * For a row that is genuinely part of this repo's own static seed (a
   * `baseFallbackModels` entry the operator never named), `provenance:
   * 'catalogued'` means "this repo's in-repo catalogue vouches for this
   * row", which is true, and stays. For a row that is in the roster ONLY
   * because the operator's overlay declares its fullId
   * (`isUnpersistableDeclaredRow`), no source may make that claim — since
   * #7802 keeps a static base row's own metadata alive under an overlay
   * label/window override, a declared-only row can carry that base row's
   * `provenance` stamp straight through (e.g. an overlay-declared override
   * of a retired provider id). Stripping leaves it ABSENT rather than
   * mislabeled; every OTHER metadata key (`reasoningLevels`, …) is
   * unaffected.
   *
   * #7888 round 3 — this used to be re-implemented (or forgotten) at each of
   * SIX places that could put a row into `activeModels`: the construction
   * initializer, `updateModels`'s and `loadCache`'s union loops (each via a
   * now-removed `unionRowMetadataSources` wrapper that stripped `provenance`
   * from the `withModelMetadata` SOURCES instead of the built row — same
   * outcome, different shape), `applyOverlay`'s cache-warmed and fully-cold
   * branches, and `resetModels()`. Three rounds of review fixed those one at
   * a time (#7806, then the cache-warmed branch, then the last three) — the
   * whack-a-mole shape the round-3 task exists to end. Every one of those
   * call sites now builds its array and hands it to `setActiveModels()`
   * below, which maps every row through this function before it is ever
   * assigned to `activeModels`; no call site maps through it directly
   * anymore, so a future one cannot forget to.
   */
  function stripUnpersistableProvenance(row) {
    if (row.provenance === undefined) return row
    if (!isUnpersistableDeclaredRow(row.fullId)) return row
    const { provenance: _provenance, ...rest } = row
    return Object.freeze(rest)
  }

  // Authoritative contextWindow values observed from SDK `modelUsage`,
  // keyed by fullId. These override the static resolveContextWindow()
  // heuristic and must survive subsequent updateModels() refreshes
  // (which otherwise rebuild every entry from the heuristic on every
  // SDK session init). Cleared on resetModels(). Declared here, ahead of
  // `setActiveModels`'s first call below, because `resolveDeclaredRowWindow`
  // (which that call reaches through `setActiveModels`) closes over it — a
  // `const`/`let` declared after that first call would still be in its
  // temporal dead zone when the closure runs.
  const contextWindowOverrides = new Map()

  // #9518 — what each row CAN do, as opposed to what it last measured: the
  // declared / provider / seed window with the learned override left out.
  // `[1m]` synthesis is gated on this, not on the row's current window,
  // because the SDK reports the 200K tier for a base model and learning it
  // must not remove the 1M choice. Registry-scoped (not per refresh) so a row
  // a partial refresh RETAINS keeps the capability its last live/seed pass
  // recorded, instead of falling back to a heuristic that can disagree with
  // the provider. Overwritten on every live/seed pass, pruned at the end of a
  // refresh to the rows that are still in the roster, cleared by
  // resetModels() and loadCache() so a departed row never decides anything.
  const capabilityWindows = new Map()

  // #7810 — ratchet-learned contextWindow values for DECLARATION-ONLY rows: a
  // fullId `isUnpersistableDeclaredRow()` excludes from `persistableModels()`
  // because the operator's overlay, not a provider report, is its only
  // justification for being in the roster. That row is rebuilt from the
  // overlay + heuristic on every boot (`unionableSeedRows()`, in both
  // `updateModels()` and `loadCache()`), which otherwise throws away a
  // window a live turn actually measured. Persisted under its OWN cache key
  // (`saveCacheImpl`), separate from `models`, so the row itself still
  // cannot outlive its declaration (`isUnpersistableDeclaredRow` is
  // unaffected) while the measured window survives a restart. Keyed by
  // fullId; `let` so `loadCache()` can replace it wholesale, the same way it
  // replaces `providerReportedFullIds`. Cleared on resetModels(). Same
  // TDZ reason as `contextWindowOverrides` above for living ahead of
  // `setActiveModels`'s first call.
  let learnedContextWindows = new Map()

  /**
   * #7810 round 2 — the ONE place a declaration-only row's contextWindow is
   * resolved to the precedence this feature documents: live override >
   * operator-declared > learned > heuristic. Folded into `setActiveModels`
   * (below) rather than left at each call site that can hand it a
   * declaration-only row, for the same reason #7888 round 3 made
   * `setActiveModels` the only place `activeModels` is assigned at all: a
   * rule copied to N call sites is a rule N-1 of them can drift from.
   *
   * Round 1 of THIS review (`withLiveOrLearnedWindow`, since removed) copied
   * the rule to two of `applyOverlay`'s branches and got the coverage right,
   * but not the precedence: it returned a declaration-only row UNCHANGED
   * whenever the operator had pinned an explicit `contextWindow`, which
   * skips the live override too, not just the learned map — inverting the
   * documented order. Reachable in production: a live turn ratchets a
   * declaration-only row via `updateContextWindow`, then `reloadModelsOverlay`
   * fires (e.g. an unrelated edit to `~/.chroxy/models.json`) against an
   * overlay entry that pins that SAME id — the pin silently overwrote the
   * more-recent live measurement for the rest of the process, no restart
   * required. Verified against the pre-round-2 code: declare `my-model`
   * unpinned, ratchet it to 272000 live, then hot-reload an overlay that
   * pins it to 50000 — the roster read back 50000, not 272000.
   *
   * The `??` chain here has no such special case: `contextWindowOverrides`
   * is consulted UNCONDITIONALLY first, exactly like the (already-correct)
   * `updateModels()` union-loop chain did before this round removed its now-
   * redundant copy. A row that is not declaration-only is returned
   * unchanged — a provider-reported row's override handling lives inline
   * where that row is built (the main `updateModels()` conversion loop),
   * unrelated to this map.
   */
  function resolveDeclaredRowWindow(row) {
    if (!isUnpersistableDeclaredRow(row.fullId)) {
      // #9562 — a row a provider (or the seed) supplies shows what it learned,
      // exactly as `updateModels` displays it. An overlay reload or cache-warm
      // rebuilds such a row at its seed/cached window; without this the learned
      // override stayed in the map under a window that disagreed with it, and
      // `updateContextWindow(<id>, <seed window>)` then read as a no-op, so the
      // next refresh resurrected the stale override.
      const learned = contextWindowOverrides.get(row.fullId)
      if (learned === undefined || learned === row.contextWindow) return row
      return { ...row, contextWindow: learned }
    }
    const resolved = contextWindowOverrides.get(row.fullId)
      ?? overlayDeclaredFullIds.get(row.fullId)?.contextWindow
      ?? learnedContextWindows.get(row.fullId)
      ?? row.contextWindow
    if (resolved === undefined || resolved === row.contextWindow) return row
    return { ...row, contextWindow: resolved }
  }

  /**
   * The ONLY assignment to `activeModels` (`updateContextWindow` included —
   * see below). Every row that becomes part of the active roster passes
   * through `stripUnpersistableProvenance` and `resolveDeclaredRowWindow`
   * here, once each, so neither invariant can be bypassed by a call site
   * that builds a models array correctly in every other respect but forgets
   * one of these two steps — the defect shape all three rounds of #7888
   * review found, and #7810 round 2 reopened one level down for the window
   * value specifically. Idempotent on a row that doesn't need adjusting, so
   * callers may pass an array that is already a mix of previously-active
   * rows (`updateContextWindow`) and freshly-built ones (`applyOverlay`'s
   * cache-warmed seed) without sorting them first.
   */
  function setActiveModels(models) {
    activeModels = models.map((m) => resolveDeclaredRowWindow(stripUnpersistableProvenance(m)))
  }

  let activeModels
  setActiveModels(fallbackModels)
  let defaultModelId = null
  let allowedModelIds = new Set()
  let toFullIdMap = new Map()
  let toShortIdMap = new Map()
  // #5932: the last SDK model list applied via updateModels(), retained so
  // applyOverlay() can RE-merge a hot-reloaded overlay with the live SDK data
  // (AC2) instead of reverting to the bare fallback view. Null until the first
  // SDK refresh (CLI-only / pre-init).
  let lastSdkModels = null
  // #5932 (PR #5945 review): the last list applied via loadCache(), retained so
  // an overlay reload in the CLI-only window (cache warmed, no SDK refresh yet)
  // preserves cache-warmed entries the new fallback doesn't cover (date-suffixed
  // ids past the family filter) — WITHOUT resurrecting overlay-only rows the
  // operator removed (those only ever live in fallbackModels, never here).
  let lastCacheModels = null
  // Snapshot of the last saved cache payload so saveCache() can skip
  // redundant writes. `null` forces the first save to always run.
  let lastSavedSnapshot = null

  // #4106: warn-once set for synthesized 1M variants that lack a matching
  // pricing entry. updateModels() can be called repeatedly across the
  // server lifetime (every SDK session init); without this guard, an
  // operator running with a new model family would see the same warn line
  // for every session. Cleared on resetModels().
  const pricingDriftWarned = new Set()

  // Seed lookups with FALLBACK_MODELS aliases so legacy short ids
  // (`sonnet`/`opus`/`haiku`) remain valid even after the SDK returns a
  // dynamic list whose derived short ids look different
  // (e.g. `sonnet-4-6`). Dynamic entries override on collision.
  function rebuildLookups(models) {
    allowedModelIds = new Set()
    toFullIdMap = new Map()
    toShortIdMap = new Map()

    const seed = (list) => {
      for (const m of list) {
        allowedModelIds.add(m.id)
        allowedModelIds.add(m.fullId)
        toFullIdMap.set(m.id, m.fullId)
        toFullIdMap.set(m.fullId, m.fullId)
        toShortIdMap.set(m.fullId, m.id)
        toShortIdMap.set(m.id, m.id)
      }
    }

    seed(fallbackModels)
    if (models !== fallbackModels) seed(models)
  }

  function applyModels(models, nextDefault) {
    // #6219 — strip disallowed models (fable) from ANY source funnelled through
    // here (SDK updateModels(), disk loadCache()), so they can't appear in
    // SDK/TUI modes. Skip the allocation when nothing is disallowed (the common
    // case). The CLI fallback is already clean (removed from MODEL_METADATA).
    const filtered = models.some((m) => isDisallowedModelId(m.id) || isDisallowedModelId(m.fullId))
      ? models.filter((m) => !isDisallowedModelId(m.id) && !isDisallowedModelId(m.fullId))
      : models
    // #7888 round 3 — the chokepoint: every write to `activeModels` this
    // registry makes (except `updateContextWindow`'s in-place window update,
    // which routes through the same function) funnels through here.
    setActiveModels(filtered)
    // #6219 review (#6232): never leave defaultModelId pointing at a model that
    // isn't in the active list — e.g. the SDK marked the now-filtered disallowed
    // model (fable) as "Default", so nextDefault is its short id which isn't in
    // `filtered`. A dangling default can't be resolved by the picker. When
    // nextDefault is absent from the filtered list, re-pick a stable family head
    // (opus → sonnet) else the first model (mirrors updateModels' fallback). Only
    // fires when filtering actually dropped the chosen default — a present
    // nextDefault (the common case + loadCache's own discard result) is kept.
    // Reads `filtered`, not `activeModels` — stripping `provenance` never
    // touches `id`/`fullId`, so the two are equivalent for this lookup, and
    // `filtered` is already in hand.
    if (isClaudeRegistry) {
      nextDefault = filtered.find(m => m.fullId === CLAUDE_NEW_SESSION_DEFAULT_MODEL)?.id ?? null
    }
    const defaultPresent =
      nextDefault != null && filtered.some((m) => m.id === nextDefault || m.fullId === nextDefault)
    if (nextDefault != null && !defaultPresent) {
      const preferred = filtered.find((m) => m.id === 'opus' || m.id === 'sonnet')
      defaultModelId = preferred?.id ?? filtered[0]?.id ?? null
    } else {
      defaultModelId = nextDefault
    }
    // Rebuilds from `activeModels` (the post-strip list) rather than
    // `filtered` so the lookup tables always mirror exactly what
    // `getModels()` serves, not a pre-chokepoint snapshot of it.
    rebuildLookups(activeModels)
  }

  /**
   * The rows `saveCacheImpl` actually writes — `activeModels` minus the ones
   * that are in the roster ONLY because the operator declared them
   * (`isUnpersistableDeclaredRow`).
   *
   * #7799 round 3 — this exists so the write-skip key and the payload are the
   * SAME list. Round 2 filtered the payload but kept hashing `activeModels`,
   * and the filter reads a second input (`providerReportedFullIds`) that moves
   * WITHOUT `activeModels` moving: warm the cache from a disk file that lacks a
   * declared id, let the union re-add it, then let the binary come back and
   * REPORT it with the same rendering in the same array position. The roster is
   * byte-identical, so `saveCacheImpl` returned `true` without writing — a
   * success report for work not done — and the now-provider-reported row stayed
   * off disk. Delete the entry ("it was only a re-price") and restart with the
   * binary unreachable and the model it serves is gone from the picker, which is
   * the very harm the withholding guard was written to prevent, reached from the
   * other side.
   */
  function persistableModels() {
    // #8967: `offered` is a runtime-only marker; it never reaches the cache.
    return activeModels
      .filter((m) => !isUnpersistableDeclaredRow(m.fullId))
      .map(({ offered: _offered, ...row }) => row)
  }

  /**
   * #7810 — learned entries whose direct declaration or synthesized-variant
   * base the overlay no longer declares are pruned here, so the map
   * cannot grow without bound across overlay edits and a deleted
   * declaration's learned window cannot resurrect the row it belonged to
   * (the same invariant `isUnpersistableDeclaredRow` upholds for the row
   * itself — see that function). Called from `saveCacheImpl` (so the prune
   * actually reaches disk) and from `loadCache` (so a file saved before the
   * declaration was removed doesn't reintroduce a stale entry in memory).
   */
  function prunedLearnedContextWindows() {
    for (const fullId of learnedContextWindows.keys()) {
      if (declaringModelId(fullId) === null) {
        learnedContextWindows.delete(fullId)
        // A measured declaration-only window must not survive removal through
        // the live ratchet map and reappear if the same declaration is re-added.
        if (!providerReportedFullIds.has(fullId)) contextWindowOverrides.delete(fullId)
      }
    }
    return learnedContextWindows
  }

  // Takes the lists so `saveCacheImpl` can hash the exact payload it writes.
  // #7810 — `learned` is part of the hash, not an afterthought: a ratchet on
  // a declaration-only row never changes `persistableModels()` (the row is
  // excluded from it by definition), so hashing `models`/`defaultModelId`
  // alone would make a save that ONLY updates the learned window compare
  // equal to the last save and get skipped by the `snapshot ===
  // lastSavedSnapshot` short-circuit below — the exact write-skip-key gap
  // #7799 round 3 found for `providerReportedFullIds`, reopened for this map.
  function snapshotString(models = persistableModels(), learned = prunedLearnedContextWindows()) {
    return canonicalStringify({ models, defaultModelId, learnedContextWindows: Object.fromEntries(learned) })
  }

  // Hoisted out of the returned method so loadCache() can heal the disk
  // file in the same pass when stale entries are pruned (#3162).
  function saveCacheImpl(path) {
    const persistable = persistableModels()
    const learned = prunedLearnedContextWindows()
    const snapshot = snapshotString(persistable, learned)
    if (snapshot === lastSavedSnapshot) return true

    try {
      mkdirSync(dirname(path), { recursive: true })
      // Pass a per-pid `tmpSuffix` so two concurrent processes
      // (test runner + main daemon, or two test workers) writing the
      // same cache do not race on the same intermediate `.tmp` file
      // (#4874). The suffix is honoured on both POSIX and Windows since
      // #4913 — writeFileRestricted now uses the same temp+rename
      // pattern on both platforms, so the per-pid hint protects every
      // host. writeFileRestricted handles atomic rename + cleanup
      // internally; no manual rename/unlink wrapper is needed here.
      writeFileRestricted(path, JSON.stringify({
        // #7776 re-review: the schema marker is what tells the next `loadCache`
        // this payload was written by a build whose `activeModels` no longer
        // carries the unioned static seed. Written on every registry (the
        // Claude loader ignores it) so there is exactly one save path.
        v: MODELS_CACHE_SCHEMA_VERSION,
        // …and the rows that are here ONLY because the operator declared them
        // are held OUT of that payload for the same reason the marker exists
        // (#7799 review — see `isUnpersistableDeclaredRow`): a declaration is
        // live operator state, and persisting a row that only exists because of
        // it is how the row outlives the declaration. A row the PROVIDER
        // reported is persisted as it always was, learned context window
        // included, whether or not an overlay entry also names its id.
        //
        // This is the same array the write-skip key above hashed (#7799 round
        // 3) — computed once, so the key cannot describe a different payload.
        models: persistable,
        // #7810 — ratchet-learned windows for the rows `models` just excluded.
        // Own key, separate from `models`, so the row itself stays out of the
        // roster payload (it must still not outlive its declaration) while
        // the measured window survives a restart. Same pruned map the
        // write-skip key hashed, converted to a plain object for JSON.
        learnedContextWindows: Object.fromEntries(learned),
        defaultModelId,
        savedAt: Date.now(),
      }, null, 2), { tmpSuffix: `.tmp-${process.pid}` })
      lastSavedSnapshot = snapshot
      return true
    } catch (err) {
      // Persisting the cache failed (permission denied, disk full, read-only
      // parent). The in-memory list stays live for this process, but will be
      // lost on restart — surface at warn level so operators can diagnose
      // from ~/.chroxy/logs/chroxy.log.
      log.warn(`saveCache: failed to persist models cache to ${path}: ${err?.code || ''} ${err?.message || err}`.trim())
      return false
    }
  }

  applyModels(fallbackModels, null)

  // #5932: captured in a const so applyOverlay() can re-run the full
  // updateModels() pipeline against a re-folded fallback set. Methods reference
  // `registry` only at call time (by which point it's assigned), so there is no
  // temporal-dead-zone hazard.
  const registry = {
    getModels() {
      return activeModels
    },

    /**
     * #5932 — apply a hot-reloaded overlay WITHOUT rebuilding the registry
     * (which would discard SDK-learned models + contextWindow overrides). Re-fold
     * the new overlay into the fallback set, then:
     *   - if SDK data was applied (lastSdkModels) → re-run updateModels() so the
     *     overlay (overlay-only rows + label/window overrides) re-merges with the
     *     live SDK list exactly as it did originally (AC2);
     *   - otherwise (CLI-only / pre-init) → the re-folded fallback IS the active
     *     list; re-apply it and rebuild lookups, preserving the current default.
     * Returns the new active model list.
     */
    applyOverlay(newOverlay) {
      const map = newOverlay instanceof Map ? newOverlay : new Map()
      currentOverlay = map // #6381: keep getOverlayPricing in sync with reloads
      fallbackModels = computeFallbackModels(map)
      prunedLearnedContextWindows()
      if (lastSdkModels) {
        registry.updateModels(lastSdkModels)
      } else if (lastCacheModels) {
        // Cache-warmed (loadCache) but no SDK refresh yet. PRESERVE every
        // cache entry (date-suffixed ids past the family filter, e.g.
        // `claude-sonnet-4-20250514`, AND — #7808 — any id the cache shares
        // with the re-folded fallback) and let the new fallback (base +
        // overlay overrides + overlay-only rows) contribute only the ids the
        // cache does NOT already carry. Preserve from the CACHE list, not
        // `activeModels`, so an overlay-only row the operator REMOVED still
        // drops (it lives in fallbackModels, never lastCacheModels).
        //
        // #7808 — the cache row must win outright for a shared fullId, not
        // merely by presence: `lastCacheModels` is what the provider itself
        // last reported (`loadCache` stamps `providerReportedFullIds` from
        // it), so a model the binary still serves must not have its live
        // label/window overwritten by an overlay decoration just because a
        // hot reload landed before the next refresh — the same precedence
        // `updateModels`/`loadCache` already hold, where a reported row is
        // never touched by the overlay at all (`docs/guides/model-
        // overlay.md`: "Where the provider does still report the model, its
        // own values win"). Before this fix the seed (which — #7777 — can
        // carry the OPERATOR's decoration for an id it overrides) was spread
        // first, so it won the collision and that decorated copy could reach
        // `saveCache()`.
        //
        // #7776 — the seed half of that list is the #3075 union's THIRD copy,
        // so it reads `unionableSeedRows()` like the other two: on a non-Claude
        // registry an overlay reload must not put back the statics that
        // `loadCache`/`updateModels` just declined to. Its contribution here is
        // now scoped the same way that union scopes its OWN additions: only ids
        // the reported roster (the cache, in this window) does not carry.
        //
        // #7806 (missed site) — an id only here because the operator declared
        // it must not go out `provenance: 'catalogued'` just because this
        // union pushes the built `fallbackModels` row straight through
        // instead of routing it via `withModelMetadata`. #7888 round 3 — no
        // longer stripped here: `applyModels` → `setActiveModels` strips
        // `provenance` from every row in `next` (cache-preserved rows
        // included — a no-op for them, since they're provider-reported)
        // before it is ever assigned to `activeModels`, so this array can be
        // built without worrying about which half needs it.
        const seed = unionableSeedRows()
        const cacheFullIds = new Set(lastCacheModels.map((m) => m.fullId))
        const seedOnly = seed.filter((m) => !cacheFullIds.has(m.fullId))
        const next = seedOnly.length > 0 ? Object.freeze([...lastCacheModels, ...seedOnly]) : lastCacheModels
        // #7810 round 2 — no per-site restoration call needed here any more:
        // `applyModels` → `setActiveModels` → `resolveDeclaredRowWindow` now
        // applies the live-override/learned-window precedence to every row
        // this branch hands it (cache-preserved rows included — a no-op for
        // them, since they're provider-reported), the same way `applyModels`
        // already strips `provenance` unconditionally.
        applyModels(next, defaultModelId)
      } else {
        // #7888 re-review — the fully-cold reload (no SDK data, no cache
        // warmed yet: first boot before `loadCache()` ever succeeds, or a
        // hot-reload racing the first refresh). Same construction-time gap as
        // the `activeModels` initializer: `fallbackModels` can carry a
        // declared-only override's stray `provenance` straight from the base
        // row it overrides, and this branch has no union to route it
        // through. #7888 round 3 — `applyModels` strips it now; no per-site
        // map needed here either.
        // #7810 round 2 — same reasoning for the window: `applyModels` now
        // restores it too, so `fallbackModels` can go straight through here
        // exactly like `provenance` does.
        applyModels(fallbackModels, defaultModelId)
      }
      return activeModels
    },

    /**
     * #8967 — register a function returning the model ids live sessions are
     * using; a cache-only row among them survives a live refresh.
     */
    setInUseModelsProvider(fn) {
      inUseModelsProvider = typeof fn === 'function' ? fn : null
    },

    updateModels(sdkModels) {
      if (!Array.isArray(sdkModels)) {
        log.debug(`updateModels: ignoring non-array input (got ${sdkModels === null ? 'null' : typeof sdkModels})`)
        return null
      }

      let nextDefault = null
      // Track total dropped count separately from the key-sample buffer so
      // the log reports "dropped N/M" correctly when more than 3 entries
      // are invalid (the sample is capped to avoid log bloat).
      let droppedCount = 0
      const droppedSample = []
      // #9562 — the window the CALLER reported per id (undefined when none),
      // before any learned override, for the overlay-replay snapshot below.
      const callerWindows = new Map()
      const converted = sdkModels
        .filter(m => {
          const ok = m && typeof m.value === 'string' && m.value.length > 0
          if (!ok) {
            droppedCount++
            if (droppedSample.length < 3) droppedSample.push(m)
          }
          return ok
        })
        .map(m => {
          const fullId = m.value
          // Prefer the provider's own metadata lookup when it recognises
          // the id — that keeps the short id / label / context window in
          // sync with whatever the provider exposes via `getAllowedModels()`
          // and `getFallbackModels()`. When the provider has no entry for
          // this id (new release, custom deploy, …) fall back to the
          // registry's deriveId/resolveContextWindow hooks.
          const providerMeta = getModelMetadataFn ? getModelMetadataFn(fullId) : null
          const derivedId = providerMeta?.id ?? deriveIdFn(fullId)
          let label = m.displayName || ''
          if (typeof m.displayName === 'string' && /^default\b/i.test(m.displayName)) {
            nextDefault = derivedId
            const match = label.match(/^Default\s*\((.+)\)$/)
            if (match) label = match[1]
          }
          if (fullId === 'default' && (!label || /^(?:default|recommended)$/i.test(label))) label = 'Provider default'
          if (!label || /^recommended$/i.test(label)) {
            label = providerMeta?.label || humanizeModelId(derivedId)
          }
          // Prefer an authoritative value observed from SDK modelUsage
          // over the static heuristic, so a learned contextWindow isn't
          // lost when _fetchSupportedModels() fires on every init.
          //
          // #7723 — the CALLER's `contextWindow` sits directly below the
          // learned override and ABOVE the provider's static table: it is
          // what the provider reported for this id on THIS refresh (live
          // discovery), so it beats a hand-maintained table row and the
          // heuristic.
          //
          // This is a PRECEDENCE CLARIFICATION, not a repair of a dropped
          // window on the live path: `refreshDiscoveredModels()` publishes
          // the catalogue through `applyCatalog` BEFORE it calls updateModels
          // (model-discovery.js), so the discovered window already reached
          // this chain one slot below, as `providerMeta.contextWindow`. What
          // the caller's key now additionally carries is (a) a window that
          // sink refuses — `applyCatalog` stores only `Number.isInteger`
          // values, so a fractional one became null and fell through to the
          // 200k default — and (b) any caller with no provider metadata hook
          // at all, which is the shape the follow-on stamping producers and
          // the cache-reload path feed.
          callerWindows.set(fullId, usableContextWindow(m))
          const reportedWindow = usableContextWindow(m)
            ?? providerMeta?.contextWindow
            ?? resolveContextWindowFn(fullId)
          capabilityWindows.set(fullId, reportedWindow)
          const contextWindow = contextWindowOverrides.get(fullId) ?? reportedWindow
          // #9513: `offered` is the registry's own runtime marker, never a
          // provider claim. Strip it from the live entry (and its metadata) so a
          // provider-supplied value cannot reach the wire; the retention loop
          // below is the only writer.
          const { offered: _liveOffered, ...entry } = withModelMetadata({ id: derivedId, label, fullId, contextWindow }, m, providerMeta)
          return entry
        })

      if (droppedCount > 0) {
        // Contract drift: SDK returned entries whose `value` was missing,
        // non-string, or empty. Log the accurate total count, plus a
        // keys-only sample of the first N offenders — entries may carry
        // provider metadata we don't want to leak to disk logs.
        const sample = droppedSample.map(m => {
          if (m === null) return 'null'
          if (typeof m !== 'object') return typeof m
          return `{${Object.keys(m).join(',')}}`
        }).join(', ')
        log.warn(`updateModels: dropped ${droppedCount}/${sdkModels.length} SDK entries with missing or invalid 'value' key (sample: ${sample})`)
      }

      if (converted.length === 0) {
        if (sdkModels.length > 0) {
          log.warn(`updateModels: SDK returned ${sdkModels.length} entries but none matched the expected {value,displayName,description} shape — keeping existing models`)
        }
        return converted
      }

      // #8260: Claude supportedModels() is a partial observation on EACH
      // session init, not a retirement signal. Keep previously reported targets
      // (including the cache-warmed boot), with fresh metadata winning by value.
      // Overlay-only rows are excluded: removing an operator declaration must
      // still remove that row. Other providers retain replacement semantics.
      //
      // #8967 — but a SUCCESSFUL live answer is authoritative over the disk
      // cache. Only rows a live answer reported earlier in THIS process
      // (`liveReportedFullIds`) ride out a partial observation; a row that is
      // only here because `loadCache` warmed it is dropped unless a live
      // session is still using it, in which case it stays selectable, marked
      // `offered: false`. Live rows lead, in the live answer's order.
      const fresh = new Map(converted.map(m => [m.fullId, m]))
      const reported = new Map(fresh)
      if (isClaudeRegistry) {
        const inUse = inUseModelFullIds()
        // `offered: false` means "in the roster ONLY because a session still
        // uses it". A row the roster would show anyway must never carry it:
        // a static-seed row (the #3075 union below re-adds it, and
        // `persistableModels` writes such rows to the cache, so `loadCache`
        // stamps them as provider-reported on the next boot), or a `[1m]`
        // variant of a base that is itself offered (the SDK never lists
        // variants, so the live answer cannot report it).
        const seedFullIds = new Set(unionableSeedRows().map(r => r.fullId))
        const isOffered = (fullId) =>
          fresh.has(fullId) || liveReportedFullIds.has(fullId) || seedFullIds.has(fullId)
        for (const m of activeModels) {
          // (holds for cache rows too: `loadCache` stamps them into providerReportedFullIds)
          if (fresh.has(m.fullId) || !providerReportedFullIds.has(m.fullId)) continue
          if (liveReportedFullIds.has(m.fullId)) {
            reported.set(m.fullId, m)
          } else if (inUse.has(m.fullId)) {
            if (seedFullIds.has(m.fullId)) continue // the union re-adds it, unmarked
            // A retained in-use [1m] variant of an offered base is deliberately
            // unmarked even when the base's live window is under 1M (so it would
            // not be re-synthesized): the CLI accepts [1m] of an offered base.
            if (m.fullId.endsWith(ONE_M_SUFFIX) && isOffered(m.fullId.slice(0, -ONE_M_SUFFIX.length))) {
              // Keep the row (pre-#8967 it was always retained while in use)
              // but clear any marker an earlier refresh left on it.
              const { offered: _offered, ...unmarked } = m
              reported.set(m.fullId, unmarked)
            } else {
              reported.set(m.fullId, { ...m, offered: false })
            }
          }
        }
        for (const fullId of fresh.keys()) liveReportedFullIds.add(fullId)
      }
      converted.splice(0, converted.length, ...reported.values())

      // Merge fallback entries that the SDK omitted so the picker stays
      // useful when the CLI under-reports (#3075 — observed on Opus 4.7,
      // where supportedModels() returned only the 4.6 family). Match on
      // fullId — fallback's id is a short alias (e.g. `opus`) that would
      // otherwise collide with a derived id of the same family.
      //
      // #7761 — the STATIC seed rides this union on the Claude registry, and
      // on a non-Claude one only where the provider opts in
      // (`unionsStaticFallbacks`). "supportedModels() under-reports" is a fact
      // about the Claude CLI; a provider whose `model/list` IS its own roster
      // does not under-report, and unioning its hand-maintained table back in
      // meant a retired model (`gpt-4o`, `o1`, …) reached `available_models`
      // forever, in every process, with no path that could ever clear it —
      // REPLACE held at `CodexSession.getFallbackModels()` and nowhere a client
      // could see. Operator overlay rows are NOT part of the seed and keep
      // unioning everywhere (see `staticFallbackFullIds`).
      //
      // That rationale ("a vendor table this repo hand-maintains") is the
      // codex/gemini one and is NOT why the config-driven family —
      // anthropicCompatible / openaiCompatible — replaces. Their seed is the
      // operator's own `models:` array, which is user input rather than a
      // possibly-stale table. REPLACE is still right there for a different
      // reason: a discovered catalogue already supersedes `models:` as the
      // validation allowlist, so keeping the two in sync at the picker is the
      // consistent answer, not an override of the operator. An operator who
      // wants a row that discovery does not report declares it in the model
      // OVERLAY — including by OVERRIDING an id already in the static seed,
      // which `computeFallbackModels` merges in place under the base row's own
      // fullId. That shape used to be dropped with the static it decorated
      // (#7777); `unionableSeedRows()` now reads `overlayDeclaredFullIds`, so
      // the row survives the gate — and (#7799 review) so do the operator's own
      // `label` / `contextWindow` / `shortId`, which is the whole of what
      // `docs/guides/model-overlay.md` promises. Membership alone would have
      // been a half fix: on every shipping non-Claude provider
      // (`getModelMetadata` is defined by codex, gemini, deepseek, ollama,
      // anthropic-compatible and acp) `providerMeta` used to win all three
      // back, so the row came back renamed and re-windowed from this repo's own
      // static table.
      const seenFullIds = new Set(converted.map(m => m.fullId))
      // #7799 round 2 — provenance, recorded BEFORE the union adds to it: these
      // are the ids the provider itself reported, and they stay persistable
      // however the overlay decorates them (`isUnpersistableDeclaredRow`).
      providerReportedFullIds = new Set(seenFullIds)
      for (const fb of unionableSeedRows()) {
        if (!seenFullIds.has(fb.fullId)) {
          // Re-derive the short id with the registry's hook so non-Claude
          // providers don't accidentally inherit Claude's `claude-` strip.
          //
          // The OPERATOR's entry outranks `providerMeta` here and only here:
          // this branch runs precisely when the provider did NOT report the id,
          // so `providerMeta` is the static table rather than a live answer, and
          // #5932's precedence (SDK live > overlay > static heuristic) has the
          // overlay ahead of it. Fields the operator did not supply are
          // `undefined` and fall straight through, so a bare declaration renders
          // exactly as it did.
          //
          // #7810 round 2 — this row's `contextWindow` only needs to reach the
          // operator-declared/heuristic tier here: `declared?.contextWindow`
          // falling through to the static/heuristic fallback. A live override
          // and a ratchet-learned value both outrank that, but neither is
          // read here any more — `applyModels` → `setActiveModels` →
          // `resolveDeclaredRowWindow` applies that full precedence (live
          // override > operator-declared > learned > heuristic) to every
          // declaration-only row on its way into `activeModels`, once, so
          // this construction site only has to get its OWN tier right.
          const declared = overlayDeclaredFullIds.get(fb.fullId)
          const providerMeta = getModelMetadataFn ? getModelMetadataFn(fb.fullId) : null
          const id = declared?.shortId ?? providerMeta?.id ?? deriveIdFn(fb.fullId)
          const label = declared?.label || providerMeta?.label || humanizeModelId(id)
          const seedWindow = declared?.contextWindow
            ?? providerMeta?.contextWindow
            ?? fb.contextWindow
            ?? resolveContextWindowFn(fb.fullId)
          capabilityWindows.set(fb.fullId, seedWindow)
          // #9518 — a window a live turn learned for this row outranks the seed
          // value, in use or not. `[1m]` synthesis reads `capabilityWindows`,
          // so the learned 200K tier no longer costs the base its 1M variant.
          const contextWindow = contextWindowOverrides.get(fb.fullId) ?? seedWindow
          // #7806 — a declared-only row (the operator's overlay is its ONLY
          // justification for being here) must not inherit `provenance` from
          // either source. #7888 round 3 — no longer stripped inline here:
          // `providerMeta`/`fb` pass through `withModelMetadata` as-is, and
          // `applyModels` → `setActiveModels` strips `provenance` off the
          // built row below, once, for every row this function returns.
          converted.push(withModelMetadata(
            { id, label, fullId: fb.fullId, contextWindow },
            providerMeta,
            fb,
          ))
          seenFullIds.add(fb.fullId)
        }
      }

      // Synthesize 1M-context variants for any model with a >=1M context
      // window that doesn't already have an explicit `[1m]` entry. The CLI
      // accepts `claude-*[1m]` as a separate model id (verified against the
      // claude binary), so the picker should surface it as a distinct chip
      // even though `supportedModels()` doesn't list it (#3075).
      //
      // #7747 — CLAUDE REGISTRY ONLY. `[1m]` is a Claude-CLI id convention and
      // nothing on a non-Claude send path strips the suffix before the id goes
      // upstream, so every synthesized chip was a 400/404 waiting for a tap:
      // `gemini-2.5-pro[1m]` off gemini's own 2M static table, an OpenRouter
      // `meta-llama/llama-4-scout[1m]` whose hardcoded 1_000_000 UNDERSTATES
      // the real window 10x beside a correct base row, and `gpt-4.1[1m]` off
      // the union this same commit scoped (#7761). The synthesized row also
      // inherits the base entry's whole metadata roster, so after #7736 it
      // would carry a `provenance` it did not earn — a row the SERVER invented,
      // labelled as provider truth. The loop and the `claude-` pricing warn
      // below it finally agree about who this block is for.
      //
      // Pricing-table drift guard (#4106): the day Anthropic ships a 1M
      // variant of Sonnet/Haiku/any-future-model, `updateModels` will
      // synthesize the `[1m]` chip here, but if the pricing table at the
      // top of this file doesn't carry a matching entry with a
      // `longContext` block, `resolvePricingKey` falls back to the base
      // family entry and silently undercounts >200K turns by whatever the
      // premium ratio is. Warn-once per variant so an operator notices
      // before the bills lie. Forward-compat only — no current breakage.
      const variants = []
      // #9518 — long-context capability, not the last measured window. A row
      // that learned a window (override) is judged by what its provider / seed
      // declares; a row with none is judged by its own window as before.
      const isLongContextCapable = (m) => {
        if (m.contextWindow >= 1_000_000) return true
        if (!contextWindowOverrides.has(m.fullId)) return false
        // No entry means no live/seed pass has recorded what this row can do
        // (a cache-only row): judge it by its own sub-1M window, as main does,
        // never by a heuristic that can disagree with the provider.
        return capabilityWindows.get(m.fullId) >= 1_000_000
      }
      if (isClaudeRegistry) {
        for (const m of converted) {
          if (!m.fullId || m.fullId.endsWith(ONE_M_SUFFIX)) continue
          if (!isLongContextCapable(m)) continue
          const variantFullId = `${m.fullId}${ONE_M_SUFFIX}`
          if (seenFullIds.has(variantFullId)) continue
          const variantId = `${m.id}${ONE_M_SUFFIX}`
          // Consult the metadata hook first so a registry that supplies one
          // gets its authoritative label instead of the humanizeModelId
          // mangling (#4441 follow-up to #4438). `getRegistryForProvider`
          // wires that hook for NON-Claude providers only, and those no longer
          // reach this loop — so the branch is forward-compat for a Claude
          // registry constructed with a hook of its own, and keeps the
          // synthesis path consistent with the five other call sites.
          const providerMeta = getModelMetadataFn ? getModelMetadataFn(variantFullId) : null
          // #7723: the synthesized variant is the SAME model at a longer window,
          // so it inherits the base entry's metadata when the provider has none
          // of its own for the variant id.
          variants.push(withModelMetadata({
            id: variantId,
            label: providerMeta?.label || humanizeModelId(variantId),
            fullId: variantFullId,
            contextWindow: contextWindowOverrides.get(variantFullId)
              ?? learnedContextWindows.get(variantFullId)
              ?? 1_000_000,
          }, providerMeta, m))
          seenFullIds.add(variantFullId)
          // Drift detection (#4106 + #4116). Two failure modes both lose
          // the premium tier in different ways:
          //   (1) No `[1m]` entry at all → resolvePricingKey may return null
          //       (cost=0) or fall back to the base family entry (no
          //       longContext block) depending on the family.
          //   (2) `[1m]` entry exists but lacks `longContext` → premium
          //       block silently absent; >200K turns billed at base rates.
          // Both produce undercounting; warn for either. Gate to `claude-*`
          // so an OVERLAY-seeded row on this registry — the one remaining way
          // a non-`claude-` id reaches here — doesn't get a Claude-pricing nag.
          if (variantFullId.startsWith('claude-')) {
            const entry = CLAUDE_PRICING_USD_PER_MTOK[variantFullId]
            if ((!entry || !entry.longContext) && !pricingDriftWarned.has(variantFullId)) {
              const reason = entry
                ? `no longContext premium block; >200K turns will bill at base rates`
                : `no entry in CLAUDE_PRICING_USD_PER_MTOK; cost may be 0 or fall back to base`
              log.warn(`pricing-table drift: synthesized 1M variant ${variantFullId} ${reason}. Add an explicit entry (with longContext) in packages/server/src/claude-model-catalog.js.`)
              pricingDriftWarned.add(variantFullId)
            }
          }
        }
      }
      converted.push(...variants)

      // #5631 — robustness: the `/^default\b/i` displayName regex is the only
      // path that sets nextDefault. If the SDK ever drops or renames the
      // "Default (…)" marker, nextDefault stays null and the registry has no
      // default model at all. Pick a deterministic fallback so drift is
      // visible and the picker still has a sensible default: prefer a stable
      // family present in FALLBACK_MODELS (opus, then sonnet) — matched by the
      // fallback row's fullId so SDK-derived ids like `opus-4-8` (not the
      // short alias `opus`) still match — else the first converted entry.
      // Warn so the regex miss surfaces in logs.
      if (nextDefault === null && converted.length > 0) {
        let picked = isClaudeRegistry && reported.has(toFullIdMap.get(defaultModelId)) ? defaultModelId : null
        for (const preferredShortId of picked ? [] : ['opus', 'sonnet']) {
          const fb = fallbackModels.find((m) => m.id === preferredShortId)
          if (!fb) continue
          const match = converted.find((m) => m.fullId === fb.fullId)
          if (match) { picked = match.id; break }
        }
        if (!picked) picked = converted[0].id
        nextDefault = picked
        log.warn(`updateModels: no SDK entry matched the /^default\\b/i displayName regex — falling back to '${picked}' as the default model. The SDK's "Default (…)" marker may have changed shape.`)
      }

      // Keep provider observations for overlay reloads. Claude retains its
      // reconciled provider rows (never declaration-only rows); other providers
      // retain the raw replacement snapshot. Re-derive against the new overlay.
      // #9562 — the replay must hand `updateModels` what the provider REPORTED,
      // not the window the row displays: a learned override is already in
      // `m.contextWindow`, and replaying it would record the learned 200K as the
      // row's capability and drop its [1m] variant. A fresh row's reported
      // window is `callerWindows`; a retained live row keeps what the previous
      // snapshot held. Undefined stays undefined (the key is omitted), so a row
      // the provider gave no window replays with none and resolves the same chain.
      const previousReported = new Map(
        (isClaudeRegistry && Array.isArray(lastSdkModels) ? lastSdkModels : []).map(r => [r.fullId, r.contextWindow]),
      )
      lastSdkModels = isClaudeRegistry
        // #8967: only LIVE-reported rows are replayed by applyOverlay; a kept
        // in-use cache row must not be laundered into a live observation.
        ? converted.filter(m => providerReportedFullIds.has(m.fullId) && liveReportedFullIds.has(m.fullId)).map(m => {
          const { contextWindow: _displayed, ...rest } = m
          const reported = callerWindows.has(m.fullId) ? callerWindows.get(m.fullId) : previousReported.get(m.fullId)
          return {
            ...rest,
            ...(reported === undefined ? {} : { contextWindow: reported }),
            value: m.fullId, displayName: m.id === nextDefault ? `Default (${m.label})` : m.label,
          }
        })
        : sdkModels
      for (const fullId of [...capabilityWindows.keys()]) {
        if (!converted.some(m => m.fullId === fullId)) capabilityWindows.delete(fullId)
      }
      applyModels(converted, nextDefault)
      return converted
    },

    /**
     * Replace the contextWindow for an existing entry when the SDK reports
     * an authoritative value (via `SDKResultSuccess.modelUsage`). Matches
     * on `fullId` or short `id`. No-op if the model isn't in the registry
     * or the reported value already matches.
     */
    updateContextWindow(modelId, contextWindow) {
      if (typeof modelId !== 'string' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
        return false
      }
      let changed = false
      // #7888 round 3 — routed through `setActiveModels` (the chokepoint)
      // rather than assigning `activeModels` directly, so this is not a
      // seventh place that could reintroduce the whack-a-mole bug if it were
      // ever rewritten to build rows a different way. A no-op in practice
      // today: every row already came from `setActiveModels`, so none of
      // them carry unpersistable `provenance` to begin with, and
      // `{ ...m, contextWindow }` doesn't add any.
      const updated = activeModels.map(m => {
        if ((m.id === modelId || m.fullId === modelId) && m.contextWindow !== contextWindow) {
          changed = true
          // Persist the authoritative value so a later updateModels()
          // refresh doesn't revert us to the static heuristic.
          contextWindowOverrides.set(m.fullId, contextWindow)
          // #7810 — a declaration-only row (nothing here but the operator's
          // overlay justifies its presence) is withheld from the persisted
          // cache entirely (`isUnpersistableDeclaredRow`), so without this a
          // ratchet learned here would be thrown away on every restart.
          // Record it under its own key so `saveCache`/`loadCache` can carry
          // the window without the row. Re-validated with the same
          // finite-positive-integer check the read side enforces — the guard
          // above rejects non-finite values (#7771), and this persistence
          // path must still not write a value it would refuse to load back.
          if (isUnpersistableDeclaredRow(m.fullId) && Number.isInteger(contextWindow) && contextWindow > 0) {
            learnedContextWindows.set(m.fullId, contextWindow)
          }
          return { ...m, contextWindow }
        }
        return m
      })
      setActiveModels(updated)
      return changed
    },

    resetModels() {
      contextWindowOverrides.clear()
      capabilityWindows.clear()
      // #7810: the declaration-only counterpart of contextWindowOverrides —
      // a reset forgets everything learned, this map included.
      learnedContextWindows.clear()
      pricingDriftWarned.clear()
      // #5932: drop the retained SDK + cache lists too, so a reset truly returns
      // to the bare fallback view (a later applyOverlay won't re-merge stale
      // SDK/cache data).
      lastSdkModels = null
      lastCacheModels = null
      // #7799 round 2: and the provenance record with them — a reset has
      // nothing a provider reported, so every declared row is declaration-only
      // again until the next refresh or cache load.
      providerReportedFullIds = new Set()
      liveReportedFullIds.clear()
      // #7888 re-review — the line above is exactly what makes an overlay
      // override of a base row declaration-only again: without a strip
      // between here and `activeModels`, a row that HAD lost `provenance`
      // (an earlier construction/applyOverlay/union pass stripped it)
      // reacquires the base row's stamp straight from `fallbackModels`,
      // which never had it stripped in the first place. #7888 round 3 —
      // `applyModels` now strips unconditionally (`setActiveModels`), so
      // this call can pass `fallbackModels` straight through; the ordering
      // that makes it correct is that `providerReportedFullIds` was already
      // cleared above, before `applyModels` runs.
      applyModels(fallbackModels, null)
      lastSavedSnapshot = null
    },

    getDefaultModelId() {
      return defaultModelId
    },

    resolveModelId(model) {
      return toFullIdMap.get(model) || model
    },

    // #6381: this registry's overlay pricing for a model id (or null). Lets a
    // non-Claude provider honor `pricing` from a `provider`-tagged ~/.chroxy/
    // models.json entry — re-pricing a model with no release. Overlay only; the
    // provider's own static table is the caller's fallback.
    getOverlayPricing(model) {
      return lookupOverlayPricing(model, currentOverlay, (id) => toFullIdMap.get(id) || id)
    },

    toShortModelId(model) {
      return toShortIdMap.get(model) || model
    },

    getAllowedModelIds() {
      return allowedModelIds
    },

    /**
     * Load a previously cached model list from disk. Returns true on success.
     * Silently returns false if the cache is absent, malformed, or empty.
     * Missing `label` and `contextWindow` fields are re-derived so that
     * older or hand-edited cache files don't leave the picker with empty
     * labels or a default context window.
     */
    loadCache(path = cachePathFn()) {
      try {
        const raw = readFileSync(path, 'utf-8')
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return false

        // #7810 — hydrate the ratchet-learned windows for declaration-only
        // rows BEFORE the union loop below runs (it reads this map). Absent
        // on an old-format payload written before this key existed —
        // `parseLearnedContextWindows` returns an empty map for that,
        // exactly like a missing/corrupt value in any one entry. Replaces
        // (not merges) the in-memory map, the same way `providerReportedFullIds`
        // is replaced below — the disk file is the source of truth for what a
        // PREVIOUS boot learned. Pruned immediately against the CURRENT
        // overlay so a file saved before a declaration was removed can't
        // reintroduce a stale entry into memory (`saveCache` prunes on write,
        // but a file from an older build, or one edited by hand, may not
        // have been).
        learnedContextWindows = parseLearnedContextWindows(parsed.learnedContextWindows)
        const learnedCountBeforePrune = learnedContextWindows.size
        prunedLearnedContextWindows()
        const learnedWasPruned = learnedContextWindows.size < learnedCountBeforePrune

        // #8260: a release-pinned static table is not evidence that Claude
        // stopped accepting a discovered target. Preserve well-formed cached
        // aliases, pinned versions and dates across reconnect/restart. Resetting
        // the registry/cache explicitly clears observations; partial discovery
        // never retires them. Non-Claude migration rules below are unchanged.

        // #7776 re-review (the critical) — a payload written by a PRE-FIX
        // build holds `discovered ∪ statics` in `models`, because that is what
        // `activeModels` was and `saveCache()` persists `activeModels` (written
        // in production by the context-window ratchet, codex-session.js:794 →
        // context-window-learn.js:138). Gating the union closed the re-ADD; the
        // rows were already on disk, so on a registry that REPLACES they were
        // served at boot and until the first successful refresh — indefinitely
        // when the probe never succeeds, which is the whole reason `loadCache`
        // was in scope. Once #7766 lands the catalog-backed validator REJECTS
        // them, so each is an offered chip that 400s.
        //
        // So: on a legacy payload, drop the static seed alongside the `[1m]`
        // filter below. One-time — the heal-on-prune rewrite at the bottom of
        // this function persists the result with the current marker, so there
        // is no second code path and no second pass. A discovered row whose id
        // COINCIDES with a static is dropped too (a pre-fix payload cannot tell
        // the two apart); the next refresh re-publishes it, and until then it is
        // absent rather than offered-and-rejected.
        //
        // Scoped to registries that REPLACE: where the seed still unions
        // (Claude, ollama's recommendation list, a provider with no discovery
        // seam) the rows are legitimate and the union would re-add them anyway.
        const payloadSchemaVersion = typeof parsed.v === 'number' ? parsed.v : 0
        const migrateLegacyStaticSeed = !isClaudeRegistry
          && !unionsStaticFallbacks
          && payloadSchemaVersion < MODELS_CACHE_SCHEMA_VERSION

        const valid = parsed.models.filter(m =>
          m && typeof m.id === 'string' && m.id.trim() !== ''
            && typeof m.fullId === 'string' && m.fullId.trim() !== '',
        )
        const models = valid
          .filter(m => {
            // #7723: non-Claude registries keep every well-formed cached entry
            // — their ids carry no family/minor grammar for this filter to
            // read, so applying it would delete exactly the discovered models
            // the cache exists to remember.
            //
            // …with ONE exclusion (#7776/#7747). `saveCache()` persists
            // `activeModels`, which on a pre-fix build included the synthesized
            // `[1m]` rows, so a cache written before this change already holds
            // `gpt-4.1[1m]` / `gemini-2.5-pro[1m]` on disk. The synthesis is now
            // Claude-only, but the row is re-served verbatim from that file at
            // every boot — so the chip #7747 removed would come back for exactly
            // the installs that hit the bug. `[1m]` is a Claude-CLI id
            // convention and no non-Claude send path strips the suffix, so the
            // id is a 400/404 wherever it appears here: drop it on load. A
            // provider that genuinely ships an id ending in `[1m]` will
            // re-publish it through discovery, which does not route here.
            if (!isClaudeRegistry) {
              if (m.fullId.endsWith(ONE_M_SUFFIX)) return false
              // …and the static seed on a legacy payload (see above).
              if (migrateLegacyStaticSeed && staticFallbackFullIds.has(m.fullId)) return false
              return true
            }
            return true
          })
          .map(cachedEntry => {
            // #8967: `offered` is a runtime-only marker (see `persistableModels`);
            // a hand-edited or future-version cache row must not boot marked.
            const { offered: _cachedOffered, ...m } = cachedEntry
            // #4434: when the cached label is missing/empty (older cache
            // files, or operators hand-editing the on-disk cache that
            // landed in #4413), prefer the provider's own metadata label
            // before falling back to `humanizeModelId`. The humanize
            // helper assumes Claude-style ids ("opus-4-7" → "Opus 4.7")
            // and mangles non-Claude ids ("gpt-5-codex" → "Gpt 5.codex").
            // Mirrors the post-filter merge step below which already
            // consults `getModelMetadataFn` for the same reason.
            const providerMeta = getModelMetadataFn ? getModelMetadataFn(m.fullId) : null
            // #7723: the cached entry's own metadata wins over the provider's
            // static table — the cache is what the provider REPORTED, the
            // table is what the repo happens to know.
            return withModelMetadata({
              id: m.id,
              fullId: m.fullId,
              label: typeof m.label === 'string' && m.label.length > 0
                ? m.label
                : (providerMeta?.label || humanizeModelId(m.id)),
              contextWindow: Number.isFinite(m.contextWindow) && m.contextWindow > 0
                ? m.contextWindow
                : resolveContextWindowFn(m.fullId),
            }, m, providerMeta)
          })

        const droppedStaleCount = valid.length - models.length
        if (droppedStaleCount > 0) {
          const droppedReason = isClaudeRegistry
            ? 'invalid identity'
            : (migrateLegacyStaticSeed
              ? 'carrying the Claude-only [1m] id convention or a pre-#7776 static-seed row (one-time cache migration)'
              : 'carrying the Claude-only [1m] id convention')
          log.info(`loadCache: dropped ${droppedStaleCount} cache entr${droppedStaleCount === 1 ? 'y' : 'ies'} ${droppedReason}`)
        }

        if (models.length === 0) {
          if (valid.length > 0) {
            log.warn(`loadCache: all ${valid.length} cached entries are stale; falling back to FALLBACK_MODELS`)
          }
          return false
        }

        // Merge in any seed entries the filtered cache doesn't cover so the
        // picker always has the canonical aliases (on the Claude registry:
        // sonnet/opus/haiku) even when the cache was mostly stale. The `[1m]`
        // variant synthesis that updateModels() does is intentionally NOT
        // repeated here — variants are already in the saved cache for SDK
        // users, and CLI-only users would not have a working SDK call to
        // populate them anyway.
        //
        // #7776 — this is the SAME #3075 union as `updateModels`, and #7761
        // gated only that copy. All three read `unionableSeedRows()` now.
        //
        // The direction the gate encodes here, stated rather than assumed: the
        // seed is dropped on top of a cache for a provider that CAN re-publish
        // a roster — the cache is then what discovery last reported, and
        // re-seeding the statics restores exactly what #7761 removed, at boot,
        // for the whole window before the first successful refresh. It is KEPT
        // for a provider with no discovery seam, where the cache can only ever
        // be a snapshot of this repo's own static table and nothing will ever
        // re-publish a newly-added static row (`hasDiscoverySeam`), and for one
        // whose seed is a recommendation list rather than a roster claim
        // (`unionsStaticFallbacks`, ollama). Both are read through
        // `unionableSeedRows()`; neither is a provider-name check.
        // Retain only rows actually read from disk. The seed union below must
        // never turn a construction-time overlay declaration into an observation.
        const cachedModels = [...models]
        const seenFullIds = new Set(cachedModels.map(m => m.fullId))
        // #7799 round 2 — same provenance record as the `updateModels` copy,
        // taken BEFORE the union: a cache file is what a provider reported, so
        // the rows read off disk carry provider provenance and the ones this
        // loop appends do not. `applyOverlay`'s cache-warmed branch deliberately
        // leaves this alone — re-folding an overlay does not change what the
        // provider once said.
        providerReportedFullIds = new Set(seenFullIds)
        for (const fb of unionableSeedRows()) {
          if (!seenFullIds.has(fb.fullId)) {
            // Same operator-outranks-static-table precedence as the
            // `updateModels` copy of this union (#7799 review) — the two must
            // agree or a row changes label/window depending on whether the
            // roster came from a refresh or from disk.
            const declared = overlayDeclaredFullIds.get(fb.fullId)
            const providerMeta = getModelMetadataFn ? getModelMetadataFn(fb.fullId) : null
            const id = declared?.shortId ?? providerMeta?.id ?? deriveIdFn(fb.fullId)
            const label = declared?.label || providerMeta?.label || humanizeModelId(id)
            // #7810 round 2 — same operator-declared/heuristic tier as the
            // `updateModels` copy of this union; the learned-window and live-
            // override tiers above it are no longer read here — see the
            // comment on `resolveDeclaredRowWindow`, which `applyModels` runs
            // over this array's rows (and the ones this function reads off
            // disk unfiltered) before any of them reach `activeModels`.
            const contextWindow = declared?.contextWindow
              ?? providerMeta?.contextWindow ?? fb.contextWindow ?? resolveContextWindowFn(fb.fullId)
            // #7806 — same declared-only provenance rule as the `updateModels`
            // copy of this union. #7888 round 3 — same removal too: the
            // strip happens once, in `applyModels` → `setActiveModels`, over
            // whatever this function returns.
            models.push(withModelMetadata(
              { id, fullId: fb.fullId, label, contextWindow },
              providerMeta,
              fb,
            ))
            seenFullIds.add(fb.fullId)
          }
        }

        // Drop the cached default if it points to a filtered-out entry —
        // otherwise resolveModelId would map a stale short id to the same
        // retired fullId on the first set_model call.
        let nextDefault = parsed.defaultModelId || null
        const defaultDiscarded = nextDefault && !models.some(m => m.id === nextDefault || m.fullId === nextDefault)
        if (defaultDiscarded) nextDefault = null

        applyModels(models, nextDefault)
        // #9518 — the roster was just replaced, so what earlier passes recorded
        // is stale. Cleared only here, on the success path: a missing, empty or
        // corrupt file returns false above and leaves the roster (and so what
        // it can do) untouched.
        capabilityWindows.clear()
        // #5932: remember the cache-applied list so an overlay reload in the
        // CLI-only window (no SDK refresh yet) preserves these entries.
        lastCacheModels = cachedModels
        // Treat the loaded state as the last-saved baseline so subsequent
        // saveCache() calls only hit disk when the registry actually drifts.
        // Since #7799 round 3 the baseline is taken over the PERSISTABLE rows —
        // the same list `saveCacheImpl` writes — so "the snapshot matches" means
        // "the payload would be identical", which it did not while the key was
        // hashed over `activeModels` and the payload was filtered.
        lastSavedSnapshot = snapshotString()

        // Heal the disk file when we pruned anything. Without this the
        // CLI-only/offline path would re-filter the same stale entries on
        // every startup since updateModels() never runs to overwrite them.
        // #7810 — `learnedWasPruned` joins the same heal trigger: the
        // baseline snapshot just taken above already reflects the PRUNED
        // in-memory map (a declaration removed since this file was written),
        // so without forcing a write here `saveCacheImpl`'s own
        // snapshot-matches-baseline skip would never let the stale entry
        // actually leave the file — every future load would re-prune the
        // same dead entry from memory without it ever going away on disk.
        if (droppedStaleCount > 0 || defaultDiscarded || learnedWasPruned) {
          // Force a write by clearing the snapshot baseline (saveCacheImpl
          // skips when snapshot matches lastSavedSnapshot).
          lastSavedSnapshot = null
          saveCacheImpl(path)
        }

        return true
      } catch {
        return false
      }
    },

    /**
     * Persist the current model list to disk. Returns true on success
     * OR when there was nothing to persist (idempotent no-op); returns
     * false only if the write was attempted and failed.
     *
     * Skips disk IO when the (models, defaultModelId) snapshot matches the
     * last successful save — `_fetchSupportedModels()` fires on every SDK
     * session init, which would otherwise write ~2 KB on every user message.
     *
     * Writes go through a temp file + rename so a crash mid-write can't
     * leave a truncated cache, and permissions are locked down via
     * writeFileRestricted (0600).
     */
    saveCache(path = cachePathFn()) {
      return saveCacheImpl(path)
    },
  }

  return registry
}

// Default instance — preserves backward compatibility for all existing imports.
// Seeded with the boot-loaded user overlay so an operator-supplied model id
// appears in the picker / allowlist and survives the loadCache prune.
const defaultRegistry = createModelsRegistry({ overlay: defaultOverlay })

/**
 * #7722 — a stable signature for ONE provider's overlay slice, used to decide
 * whether a reload actually moved that provider's registry. Three
 * normalisations, each for one way an edit-free save can look like an edit:
 *
 *   - the `.sort()` on entries: a Map iterates in insertion order, which is the
 *     file's ROW order, so moving two lines in models.json would otherwise read
 *     as a change;
 *   - `canonicalStringify` rather than `JSON.stringify`: every row is rebuilt as
 *     a fixed-shape object by `loadModelsOverlayResult`, EXCEPT `pricing`, which
 *     is copied through verbatim from `JSON.parse` and so carries the file's key
 *     order;
 *   - the empty/absent short-circuit: a provider mentioned by neither overlay
 *     must compare equal to itself, not read as changed.
 *
 * @param {Map<string, object>|undefined} slice
 * @returns {string}
 */
function overlaySliceSignature(slice) {
  if (!slice || slice.size === 0) return '[]'
  const rows = [...slice.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return canonicalStringify(rows)
}

/**
 * #5932 — hot-reload the user model overlay (`~/.chroxy/models.json`) into the
 * DEFAULT (Claude) registry + the module-level pricing path, without a daemon
 * restart. Re-reads the file, re-folds it into the registry (re-merging with
 * any live SDK model list — AC2), and swaps the module-level `defaultOverlay`
 * so `getModelPricing()` picks up new/changed pricing.
 *
 * Safety (AC3): a MALFORMED overlay is rejected — the registry + pricing keep
 * the LAST GOOD set and the call returns `{ reloaded: false, reason }`. A
 * deleted/absent file legitimately CLEARS the overlay (an explicit operator
 * action). Never throws.
 *
 * #7722: the result also carries `providers` — one `{ provider, models,
 * defaultModelId }` snapshot per NON-Claude registry whose overlay slice this
 * reload actually CHANGED — so the caller can emit a provider-tagged
 * `available_models` broadcast for each instead of labelling every roster
 * `claude-sdk`. A registry the save did not move is absent, not empty.
 *
 * @param {string} [path]
 * @returns {{ reloaded: boolean, reason?: string, models?: object[], defaultModelId?: string|null, providers?: {provider: string, models: object[], defaultModelId: string|null}[] }}
 */
export function reloadModelsOverlay(path = getDefaultOverlayPath()) {
  const result = loadModelsOverlayResult(path)
  if (!result.ok) {
    // Malformed — keep the last-good registry + pricing untouched.
    return { reloaded: false, reason: 'malformed' }
  }
  defaultOverlay = result.overlay
  defaultRegistry.applyOverlay(result.overlay)
  // #7722: the provider registries whose roster this reload actually CHANGED.
  // A reload can only move a provider registry through its overlay SLICE — the
  // fallback list and the on-disk cache are untouched here — so the changed set
  // is exactly the names whose slice differs between the PREVIOUS
  // `providerOverlays` and the NEW `result.byProvider`: a name added, a name
  // that lost all its rows, or a row edited in place. Read BEFORE
  // `providerOverlays` is reassigned below, so the previous slices are still
  // readable.
  //
  // An already-built registry whose slice did NOT move is deliberately absent:
  // re-broadcasting a byte-identical roster is pure wire cost, and a
  // config-driven / anthropic-compatible registry seeds its fallback list from
  // catalogMeta (hundreds of rows) over a tunnel that may be on a cellular link.
  const changed = []
  for (const name of new Set([...providerOverlays.keys(), ...result.byProvider.keys()])) {
    const before = overlaySliceSignature(providerOverlays.get(name))
    const after = overlaySliceSignature(result.byProvider.get(name))
    if (before === after) continue
    changed.push(name)
  }
  // #6377: re-fold the per-provider slices into every ALREADY-BUILT non-Claude
  // registry. A provider whose registry hasn't been built yet needs no re-fold
  // here — `getRegistryForProvider` seeds a fresh registry from
  // `providerOverlays` on first build. #7722 made that first build happen
  // EAGERLY for a CHANGED provider: the snapshot loop below calls
  // `getRegistryForProvider(name)` so the reload can report that provider's
  // roster, which for an overlay-tagged provider moves the build — the
  // `registry.loadCache()` disk read included — off the first session and onto
  // the reload. Providers the overlay never mentions stay lazy. A provider that
  // lost all its overlay entries gets an empty Map → its overlay-only rows drop.
  providerOverlays = result.byProvider
  for (const [name, registry] of providerRegistryCache) {
    registry.applyOverlay(providerOverlays.get(name) ?? new Map())
  }
  // #7722: snapshot each changed provider's roster. A Claude-family / unknown /
  // unregistered name resolves to the DEFAULT registry and is skipped, so a
  // mistyped `provider` field can never broadcast the Claude roster under that
  // tag, and a Claude-tagged row (a documented no-op) can't produce a duplicate
  // of the default broadcast the caller already sends.
  //
  // Wrapped because the docstring above promises this function NEVER THROWS and
  // `watchModelsOverlay`'s `fire()` only try/catches `onReload`, not the reload
  // itself — it runs from a setTimeout, where a throw is an unhandled exception.
  // `getRegistryForProvider` executes provider-class code (`getFallbackModels()`,
  // `getModelMetadata`) that a reload never used to reach; every shipping
  // implementation is pure, so this only ever costs a warn line.
  const providers = []
  for (const name of changed) {
    try {
      if (usesDefaultModelsRegistry(name)) continue
      const registry = getRegistryForProvider(name)
      providers.push({
        provider: name,
        models: registry.getModels(),
        defaultModelId: registry.getDefaultModelId(),
      })
    } catch (err) {
      log.warn(`reloadModelsOverlay: roster snapshot for provider "${name}" failed: ${err?.message || err}`)
    }
  }
  return {
    reloaded: true,
    models: defaultRegistry.getModels(),
    defaultModelId: defaultRegistry.getDefaultModelId(),
    providers,
  }
}

/**
 * #5932 — watch the overlay file for edits and hot-reload on change. Watches the
 * containing DIRECTORY (not the file inode) so an editor's atomic
 * write-temp-then-rename still fires, filters to the overlay filename, and
 * debounces the burst of events a single save emits. On a successful reload the
 * `onReload({ models, defaultModelId, providers })` callback fires — the caller
 * broadcasts one provider-tagged `available_models` per roster (#7722). A
 * malformed save is ignored (last-good kept, no callback).
 *
 * Returns a `{ close() }` handle; call it on daemon shutdown. Never throws — a
 * watch that can't be established (e.g. unsupported FS) logs a warn and returns
 * an inert handle (boot-only behavior, unchanged).
 *
 * `watchFactory` is injectable for tests (defaults to `fs.watch`); it must
 * return a watcher with `.close()` and accept `(dir, listener)`.
 *
 * @param {{ path?: string, onReload?: (r: object) => void, debounceMs?: number, watchFactory?: Function }} [opts]
 * @returns {{ close: () => void }}
 */
export function watchModelsOverlay({ path = getDefaultOverlayPath(), onReload, debounceMs = 200, watchFactory } = {}) {
  const dir = dirname(path)
  const file = basename(path)
  let timer = null
  let closed = false

  const fire = () => {
    timer = null
    if (closed) return
    const result = reloadModelsOverlay(path)
    if (result.reloaded && typeof onReload === 'function') {
      try { onReload(result) } catch (err) { log.warn(`watchModelsOverlay: onReload threw: ${err?.message || err}`) }
    }
  }
  const trigger = () => {
    if (closed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(fire, debounceMs)
  }

  let watcher
  try {
    const factory = typeof watchFactory === 'function' ? watchFactory : (d, listener) => fsWatch(d, listener)
    watcher = factory(dir, (_eventType, changed) => {
      // Directory watch fires for every entry; only react to our file. A null
      // filename (some platforms) is treated as "maybe ours" → reload.
      if (changed == null || basename(String(changed)) === file) trigger()
    })
    if (watcher && typeof watcher.on === 'function') {
      watcher.on('error', (err) => log.warn(`watchModelsOverlay: watcher error: ${err?.message || err}`))
    }
  } catch (err) {
    log.warn(`watchModelsOverlay: could not watch ${dir}: ${err?.message || err} — overlay edits need a restart`)
    return { close() {} }
  }

  return {
    close() {
      closed = true
      if (timer) { clearTimeout(timer); timer = null }
      try { watcher?.close?.() } catch { /* already closed */ }
    },
  }
}

/**
 * #5932 — test hook: restore the module-level default overlay + registry to a
 * known state so a test that exercises reloadModelsOverlay() doesn't leak global
 * mutations into sibling tests. Pass a Map to seed a specific overlay, or omit
 * for an empty one.
 */
export function _resetModelsOverlayForTests(overlay = new Map(), byProvider = new Map()) {
  defaultOverlay = overlay instanceof Map ? overlay : new Map()
  defaultRegistry.applyOverlay(defaultOverlay)
  // #6377: reset the per-provider overlays + re-fold any cached provider
  // registries so a test can't leak provider-overlay state into siblings.
  providerOverlays = byProvider instanceof Map ? byProvider : new Map()
  for (const [name, registry] of providerRegistryCache) {
    registry.applyOverlay(providerOverlays.get(name) ?? new Map())
  }
}

/**
 * Per-provider registries. Providers that expose static
 * `getFallbackModels()` and `getModelMetadata(id)` get a dedicated, isolated
 * registry so a Codex or Gemini session never sees Claude-only models. The
 * cache is lazy and keyed by provider name.
 *
 * The default Claude providers (`claude-sdk`, `claude-cli`, any docker alias
 * thereof) continue to share the module-level `defaultRegistry` so that the
 * existing cache-warming path (`loadModelsCache`) and the live
 * `updateModels()` feed from the Agent SDK still have one source of truth.
 */
const providerRegistryCache = new Map()

/**
 * True when the given provider is a Claude-family provider (and so shares the
 * default models registry, which is fed by the Agent SDK's live
 * `supportedModels()` push). Non-Claude providers (Codex, Gemini, custom) have
 * their own static allowlists and should be validated strictly.
 *
 * Used by `SessionManager.createSession` (#3403) to decide whether an unknown
 * initial model should be a hard rejection or a soft fall-back to the provider
 * default — Claude's allowlist is a moving target driven by a stale dashboard
 * `defaultModel` (e.g. `opus-4-6` after `opus-4-7` ships) so a hard error breaks
 * otherwise-valid session creation.
 *
 * #5858: membership is the SINGLE `static claudeFamily = true` flag on the
 * provider class (inherited by docker-* subclasses), not a hand-maintained name
 * literal that drifted from the registry (#5855). When the class isn't passed,
 * it is resolved via the `nameToProviderClass` map (populated for every provider
 * at registration). Docker-* resolve once `registerDockerProvider()` has run —
 * which is always before a docker session is created; `getRegistryForProvider`
 * is unaffected pre-registration because its unknown-name branch also returns
 * the default registry.
 *
 * @param {string|undefined|null} providerName
 * @param {Function} [ProviderClass] - optional provider class for the name
 * @returns {boolean}
 */
export function isClaudeProvider(providerName, ProviderClass = null) {
  // A passed class is AUTHORITATIVE: trust its boolean flag, so an explicit
  // `static claudeFamily = false` opts out even when the name would otherwise
  // resolve to a Claude class (name/class can only disagree on a caller bug,
  // but the class the caller handed us is the ground truth).
  if (ProviderClass && typeof ProviderClass.claudeFamily === 'boolean') {
    return ProviderClass.claudeFamily
  }
  // No class (or no flag on it) — resolve the class by name via the registry.
  if (typeof providerName === 'string') {
    const resolved = nameToProviderClass.get(providerName)
    if (resolved && resolved.claudeFamily === true) {
      return true
    }
  }
  return false
}

// Populated by providers.js at module load so models.js can resolve a
// provider name to its ProviderClass without creating a circular import.
// Keeping this module-local + async-free keeps `getRegistryForProvider()`
// synchronous for the ws-history.js hot path (post-auth handshake).
const nameToProviderClass = new Map()

/**
 * Called by providers.js after `registerProvider(name, ProviderClass)` so
 * models.js can build a per-provider registry on demand. Noop for Claude
 * providers — they share the default registry.
 *
 * @param {string} providerName
 * @param {Function} ProviderClass
 */
export function registerProviderRegistry(providerName, ProviderClass) {
  if (!providerName || typeof providerName !== 'string') return
  if (typeof ProviderClass !== 'function') return
  nameToProviderClass.set(providerName, ProviderClass)
  // Purge any previously-cached registry so a re-registration picks up
  // the new class (useful for tests and hot-reload).
  providerRegistryCache.delete(providerName)
}

/**
 * Undo `registerProviderRegistry` for a provider that is being disconnected
 * (#9579): drops the name→class mapping and any registry built from it, so the
 * picker no longer offers the provider's models.
 *
 * @param {string} providerName
 * @returns {boolean} true when a registration was removed
 */
export function unregisterProviderRegistry(providerName) {
  if (typeof providerName !== 'string' || providerName.length === 0) return false
  providerRegistryCache.delete(providerName)
  return nameToProviderClass.delete(providerName)
}

/**
 * Test helper (#4413). Drops the cached provider registries so the next
 * `getRegistryForProvider()` call rebuilds — and re-runs `loadCache()` —
 * from disk. Used by the persistence test suite to simulate "server
 * restart": save → wipe in-memory state → re-read.
 *
 * Not exported via the public API surface beyond tests; the name leads
 * with an underscore to signal that.
 *
 * @param {string} [providerName] - When provided, drop only that provider's
 *   cached registry; when omitted, drop all of them.
 */
export function _resetProviderRegistryCacheForTests(providerName) {
  if (typeof providerName === 'string' && providerName.length > 0) {
    providerRegistryCache.delete(providerName)
    return
  }
  providerRegistryCache.clear()
}

/**
 * Test helper (#7722 review). Undoes `registerProviderRegistry(name, Class)`:
 * drops the name→class mapping AND any registry already built from it, so a
 * test that registers a throwaway provider class (e.g. one that throws on
 * purpose) leaves no module state behind for the next test.
 *
 * `_resetProviderRegistryCacheForTests()` is NOT enough on its own — it clears
 * `providerRegistryCache` only, so the name stays resolvable via
 * `nameToProviderClass` and keeps rebuilding the same registry.
 *
 * @param {string} providerName
 * @returns {boolean} true when a registration was actually removed
 */
export function _unregisterProviderRegistryForTests(providerName) {
  if (typeof providerName !== 'string' || providerName.length === 0) return false
  providerRegistryCache.delete(providerName)
  return nameToProviderClass.delete(providerName)
}

/**
 * Lazily create and cache a provider-scoped registry.
 *
 * Claude providers (including docker-based variants) share the module-level
 * default registry so the live SDK feed keeps updating a single source of
 * truth. Non-Claude providers get their own registry driven by
 * `ProviderClass.getFallbackModels()` and `ProviderClass.getModelMetadata()`.
 *
 * Unknown or unregistered provider names fall back to the Claude registry
 * (safe default — matches the legacy global behaviour).
 *
 * @param {string} providerName
 * @returns {ReturnType<typeof createModelsRegistry>}
 */
export function getRegistryForProvider(providerName) {
  if (!providerName || isClaudeProvider(providerName)) {
    return defaultRegistry
  }

  const cached = providerRegistryCache.get(providerName)
  if (cached) return cached

  const ProviderClass = nameToProviderClass.get(providerName)
  if (!ProviderClass || typeof ProviderClass.getFallbackModels !== 'function') {
    return defaultRegistry
  }

  const registry = createModelsRegistry({
    fallbackModels: ProviderClass.getFallbackModels(),
    getModelMetadata: typeof ProviderClass.getModelMetadata === 'function'
      ? (id) => ProviderClass.getModelMetadata(id)
      : null,
    // Non-Claude providers typically use opaque full ids (no prefix to
    // strip) — identity is the safest default. Providers can override via
    // `getModelMetadata()` when they want a different short id.
    deriveId: (fullId) => fullId,
    // #7761: a non-Claude refresh REPLACES the static seed unless the provider
    // declares that seed to be a recommendation list (ollama).
    unionsStaticFallbacks: ProviderClass.staticModelsAreRecommendations === true,
    // #7776 re-review: …and REPLACE needs something that can re-publish. A
    // provider with no static `refreshModels` (gemini, deepseek) never has
    // `updateModels` called on its registry, so its cache is a snapshot of this
    // repo's own static table — the seed must keep unioning there or a
    // statically-added model never reaches the picker on an install that has a
    // cache file. Derived from the seam, not from a provider-name list.
    hasDiscoverySeam: typeof ProviderClass.refreshModels === 'function',
    resolveContextWindow: (fullId) => {
      const meta = typeof ProviderClass.getModelMetadata === 'function'
        ? ProviderClass.getModelMetadata(fullId)
        : null
      // #5421: preserve an EXPLICIT null — providers like ollama return
      // `contextWindow: null` to say "window unknown, never fabricate"
      // (#5418), and substituting DEFAULT_CONTEXT_WINDOW here would pin a
      // made-up 200k chip on every discovered local model. Only fall back
      // to the default when the provider has no metadata entry at all.
      if (meta && 'contextWindow' in meta) return meta.contextWindow
      return DEFAULT_CONTEXT_WINDOW
    },
    // #4413: provider-scoped cache path. Lazy resolver so tests that mutate
    // `CHROXY_CONFIG_DIR` after registry creation still hit the temp dir.
    cachePath: () => getProviderCachePath(providerName),
    // #6377: this provider's slice of the user overlay (entries tagged
    // `provider: "<name>"`) — seeds new models + overrides labels/windows just
    // like the Claude registry's overlay. Empty Map when the operator supplied
    // none. Re-folded on hot-reload (reloadModelsOverlay).
    overlay: providerOverlays.get(providerName) ?? new Map(),
  })
  // #4413: hydrate the registry from its own cache file before serving the
  // first getModels() call. A miss (no file, malformed, all-stale) is a
  // silent no-op so cold-boot semantics are unchanged. This restores any
  // previously-learned context-window ratchet (gpt-5/gpt-5-codex 400k →
  // 550k after a series of large turns) so the dashboard meter is honest
  // immediately, not only after the next over-budget turn.
  try {
    registry.loadCache()
  } catch (err) {
    log.warn(`getRegistryForProvider(${providerName}): loadCache threw unexpectedly: ${err?.message || err}`)
  }
  providerRegistryCache.set(providerName, registry)
  return registry
}

/**
 * #7722 — true when `providerName`'s models come from the DEFAULT (Claude)
 * registry: a Claude-family provider, an unknown/unregistered name, a provider
 * class with no `getFallbackModels()`, and `null`/`undefined` (no active
 * session) all land there. The SINGLE derivation of that question — the overlay
 * reload uses it to decide which rosters are worth reporting separately, and
 * `server-cli.js` uses it to decide which clients an overlay-reload broadcast
 * reaches. Two copies of this predicate would be free to disagree about exactly
 * the edge cases (unregistered names, docker-* subclasses) it exists for.
 *
 * @param {string|null|undefined} providerName
 * @returns {boolean}
 */
export function usesDefaultModelsRegistry(providerName) {
  return getRegistryForProvider(providerName) === defaultRegistry
}

/**
 * #7759 — the provider name an `available_models` roster is TAGGED with, given
 * the session's own provider (which may be absent) and this daemon's resolved
 * default.
 *
 * Never null. Every `available_models` sender used to fall back to
 * `provider: null` when it had no session to read a provider off — a post-auth
 * connect with no active session, the legacy single-session bootstrap on a ctx
 * with no billing canary, a session entry that carries no provider — and
 * `getRegistryForProvider(null)` answers those with the CLAUDE default
 * registry. The client files a null tag in its UNTAGGED bucket
 * (`store-core/models-by-provider.ts`), whose docstring means "a pre-provider
 * daemon that tags nothing"; a MODERN daemon writing there makes that bucket
 * lie, and while it is the only roster in play the client serves it to a
 * session of any provider — Claude chips in a codex session, with `set_model`
 * live on tap.
 *
 * The caller must resolve its registry from THIS name, not from the raw
 * session provider: the tag has to name the registry that actually produced
 * the rows, or producer and consumer are answering different questions about
 * the same message. Do NOT substitute a hardcoded Claude name for the absent
 * case (`ws-forwarding.js` uses `'claude-sdk'`): `claude-sdk`, `claude-cli`,
 * `claude-byok` and `claude-tui` share ONE registry but are four distinct
 * bucket keys, so a single Claude name tags a roster that the other three
 * cannot look up. The daemon's own default is the one concrete name that is
 * also a TRUE statement about which registry answered.
 *
 * @param {string|null|undefined} sessionProvider - the session's provider, or
 *   null/absent when there is no session (or it reports none).
 * @param {string|null|undefined} defaultProvider - this daemon's resolved
 *   default (`billingCanary.defaultProvider` / `config.provider`, both of which
 *   are `config.provider || DEFAULT_PROVIDER`). Floored to DEFAULT_PROVIDER so
 *   a ctx that carries neither still yields a concrete name.
 * @returns {string}
 */
export function resolveRosterProvider(sessionProvider, defaultProvider) {
  const fromSession = typeof sessionProvider === 'string' ? sessionProvider.trim() : ''
  if (fromSession) return fromSession
  const fromDefault = typeof defaultProvider === 'string' ? defaultProvider.trim() : ''
  if (fromDefault) return fromDefault
  return DEFAULT_PROVIDER
}

/**
 * #7784 — ONE roster row for a model, from the ROSTER THE CLIENT WAS SENT.
 *
 * `available_models` is `getRegistryForProvider(entry.provider).getModels()`
 * tagged with that provider name, at both send sites in `ws-history.js`, and
 * the dashboard picks a row out of it by `fullId === active || id === active`
 * (the #5628 dual match: a session's model arrives as either form). This
 * function is that same expression on those same rows, so a server-side
 * consumer asking "what does the active model advertise?" reads the row the
 * operator is actually looking at.
 *
 * That matters because the alternative — calling
 * `ProviderClass.getModelMetadata(id)` — is a SECOND source with its own
 * refresh timing, and the two provably disagree: after codex's `model/list`
 * answers with zero rows the catalog records the empty answer while nothing is
 * broadcast for it (`refreshDiscoveredModels` never calls `updateModels([])`),
 * so the registry keeps serving the previously discovered rows — levels and all
 * — while `getModelMetadata` for those same ids returns null. The picker then
 * offered the stale row's efforts and the gate refused every one of them
 * (#7784, and `codex-model-catalog.js`'s own header documents the state).
 *
 * A provider whose class has no `getFallbackModels()` lands on the DEFAULT
 * registry, and this function reads it rather than answering null — deliberately,
 * because that is the roster the client was SENT for that provider (the send
 * sites tag whatever registry answered). Deviating here would re-create the
 * divergence this function exists to remove; that the fallback is the Claude
 * roster is `getRegistryForProvider`'s documented behaviour and a separate
 * question.
 *
 * @param {string|null|undefined} providerName
 * @param {string|null|undefined} modelId - short id or full id
 * @returns {Object|null} the roster row, or null when the roster has no such model
 */
export function getRosterModelRow(providerName, modelId) {
  if (typeof modelId !== 'string' || modelId.length === 0) return null
  const rows = getRegistryForProvider(providerName).getModels()
  if (!Array.isArray(rows)) return null
  for (const row of rows) {
    if (row?.fullId === modelId || row?.id === modelId) return row
  }
  return null
}

/**
 * #7784 — does `LEGACY_THINKING_LEVELS` stand in for a model row that
 * advertises no reasoning levels on this provider?
 *
 * The ONE derivation of that question. It is `isClaudeProvider`, because the
 * legacy triple is the Claude family's real roster and nobody else's — handing
 * it to a provider that simply has not advertised its own levels yet lets a
 * level no model offered ride out as if one had (#7782). It lives here rather
 * than at either consumer because BOTH need the same answer: the server's
 * `set_thinking_level` gate asks it directly, and `listProviders()` ships it to
 * clients as the `thinkingLevelLegacyFallback` capability so the picker resolves
 * its options from the same fact instead of always taking the fallback.
 *
 * @param {string|null|undefined} providerName
 * @param {Function} [ProviderClass] - optional resolved class (authoritative)
 * @returns {boolean}
 */
export function thinkingLevelLegacyFallbackApplies(providerName, ProviderClass = null) {
  return isClaudeProvider(providerName, ProviderClass)
}

// Accept both short ids and full model IDs in set_model.
// Proxy delegates to the default registry's live Set so mutations
// (from updateModels/resetModels) are always reflected.
export const ALLOWED_MODEL_IDS = new Proxy(new Set(), {
  get(_, prop) {
    const target = defaultRegistry.getAllowedModelIds()
    const value = Reflect.get(target, prop, target)
    return typeof value === 'function' ? value.bind(target) : value
  },
})

export function getModels() {
  return defaultRegistry.getModels()
}

export function updateModels(sdkModels) {
  return defaultRegistry.updateModels(sdkModels)
}

/** #8967 — see the registry method; wired by the daemon to its SessionManager. */
export function setInUseModelsProvider(fn) {
  return defaultRegistry.setInUseModelsProvider(fn)
}

export function updateContextWindow(modelId, contextWindow) {
  return defaultRegistry.updateContextWindow(modelId, contextWindow)
}

export function resetModels() {
  defaultRegistry.resetModels()
}

export function resolveModelId(model) {
  return defaultRegistry.resolveModelId(model)
}

export function toShortModelId(model) {
  return defaultRegistry.toShortModelId(model)
}

export function getDefaultModelId() {
  return defaultRegistry.getDefaultModelId()
}

export function loadModelsCache(path) {
  return defaultRegistry.loadCache(path)
}

export function saveModelsCache(path) {
  return defaultRegistry.saveCache(path)
}
