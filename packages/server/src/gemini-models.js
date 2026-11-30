/**
 * Gemini API model catalog, pricing table, base URL resolution, and live
 * `GET /v1beta/models` discovery for `gemini-byok`.
 *
 * Design constraints (mirroring `ollama-tags.js` and `model-discovery.js`):
 *   - ADVISORY discovery, UNRESTRICTED validation on `gemini-byok`: Google
 *     ships new / preview models (e.g. Gemini 4 Neon) faster than static tables
 *     update. `GeminiByokSession.getAllowedModels()` returns `null` so any
 *     model id works immediately; `/v1beta/models` populates the picker with
 *     the live catalog and real `inputTokenLimit` context windows.
 *   - NEVER FABRICATE context windows or pricing: unknown models report
 *     `contextWindow: null` (unless returned by `/v1beta/models`) and `null`
 *     pricing (unless overridden in `~/.chroxy/models.json`).
 *   - GRACEFUL FAILURE & NO RETRY STORM: bounded timeout, debug-level failure
 *     logging, 5-minute TTL cache (not latched when unauthenticated), and
 *     single-flight dedupe.
 */

import { getRegistryForProvider } from './models.js'
import { createLogger } from './logger.js'
import { DEFAULT_GEMINI_API_BASE_URL, normalizeGeminiBaseUrl } from './anthropic-gemini-shim.js'
import { geminiThinkingRoster } from './anthropic-gemini-translate.js'
import { resolveGeminiApiKey } from './gemini-credentials.js'
import { isHeaderSafeGeminiKey, normalizeGeminiKey, scrubGeminiKey, withoutParseDiagnostic } from './gemini-key-safety.js'

const log = createLogger('gemini-models')

export const GEMINI_MODELS_TIMEOUT_MS = 4000
export const GEMINI_MODELS_CACHE_TTL_MS = 5 * 60_000
const MAX_MODEL_PAGES = 5

// One `GET /models` answer is upstream-controlled and is parsed and PERSISTED, so
// every dimension of it is bounded before the catalog is built. A real page of 200
// models is a few hundred KB; these are far above that.
export const GEMINI_MODELS_LIMITS = Object.freeze({
  // Raw bytes of ONE page, checked as it is read (the reader is cancelled at the cap).
  maxResponseBytes: 2 * 1024 * 1024,
  // Rows retained across all pages.
  maxRows: 500,
  // Characters of a model id, a label and a page token. A row over the id cap is
  // dropped; a label over its cap falls back to the id; a page token over its cap
  // ends pagination.
  maxIdChars: 256,
  maxLabelChars: 256,
  maxPageTokenChars: 256,
})

const MODELS_TOO_LARGE = 'GEMINI_MODELS_TOO_LARGE'
const MODELS_NO_BODY = 'GEMINI_MODELS_NO_BODY'

function modelsError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

/**
 * Read one JSON page through a reader with a byte cap, then cancel it. The cap is
 * checked on each chunk BEFORE it is kept, so an oversize page is never held or
 * parsed. A response with no readable body is refused rather than read unbounded.
 */
async function readBoundedModelsJson(res, maxBytes) {
  const body = res?.body
  if (!body || typeof body.getReader !== 'function') {
    throw modelsError(MODELS_NO_BODY, 'Gemini models response has no readable body')
  }
  const reader = body.getReader()
  const parts = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value?.byteLength ?? 0
      if (size > maxBytes) throw modelsError(MODELS_TOO_LARGE, 'Gemini models response exceeded the size limit')
      parts.push(value)
    }
  } finally {
    try { await reader.cancel() } catch { /* already closed */ }
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(parts)))
  } catch (err) {
    throw withoutParseDiagnostic(err)
  }
}

// Curated seed catalog used before live `/v1beta/models` discovery completes
// (or when offline / unauthenticated). Google's `/v1beta/models` exposes only a
// boolean `thinking` flag, not a per-model list of effort levels, so each row's
// `reasoningLevels` comes from `geminiThinkingRoster` (per model FAMILY, in the
// translator that turns a level into a request) — for the seed here and, through
// `GeminiByokSession.getModelMetadata`, for every discovered row. The
// `set_thinking_level` gate reads the row, so a row without it offers nothing.
const seedRow = (id, label, contextWindow) => Object.freeze({
  id,
  label,
  fullId: id,
  contextWindow,
  ...(geminiThinkingRoster(id) || {}),
})

export const GEMINI_API_FALLBACK_MODELS = Object.freeze([
  seedRow('gemini-2.5-pro', 'Gemini 2.5 Pro', 1_048_576),
  seedRow('gemini-2.5-flash', 'Gemini 2.5 Flash', 1_048_576),
  seedRow('gemini-2.0-flash', 'Gemini 2.0 Flash', 1_048_576),
])

// Published Gemini API pricing (USD per MTok) for known GA models.
// Unknown / preview models (including Gemini 4 Neon until rates are finalized)
// resolve to `null` (honest unknown cost) unless overridden via
// `~/.chroxy/models.json` (`provider: "gemini-byok"`).
export const GEMINI_PRICING_USD_PER_MTOK = Object.freeze({
  'gemini-2.5-pro': Object.freeze({
    input: 1.25,
    output: 10.0,
    cacheRead: 0.31,
    cacheWrite: 0,
    longContext: Object.freeze({
      thresholdInputTokens: 200_000,
      input: 2.50,
      output: 15.0,
      cacheRead: 0.625,
      cacheWrite: 0,
    }),
  }),
  'gemini-2.5-flash': Object.freeze({
    input: 0.30,
    output: 2.50,
    cacheRead: 0.03,
    cacheWrite: 0,
  }),
  'gemini-2.0-flash': Object.freeze({
    input: 0.10,
    output: 0.40,
    cacheRead: 0.025,
    cacheWrite: 0,
  }),
})

/**
 * Resolve and validate the Gemini API base URL.
 *
 * Resolution order:
 *   1. CHROXY_GEMINI_BASE_URL
 *   2. GEMINI_API_BASE_URL
 *   3. https://generativelanguage.googleapis.com/v1beta
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveGeminiApiBaseUrl(env = process.env) {
  for (const key of ['CHROXY_GEMINI_BASE_URL', 'GEMINI_API_BASE_URL']) {
    if (typeof env[key] === 'string' && env[key].trim().length > 0) {
      return normalizeGeminiBaseUrl(env[key])
    }
  }
  return DEFAULT_GEMINI_API_BASE_URL
}

/**
 * Build the `GET /v1beta/models` URL from a resolved base URL, with optional
 * pagination token.
 *
 * @param {string} baseUrl
 * @param {string|null} [pageToken]
 * @returns {string}
 */
export function buildGeminiModelsUrl(baseUrl, pageToken = null) {
  const root = normalizeGeminiBaseUrl(baseUrl)
  const qs = pageToken
    ? `pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
    : 'pageSize=200'
  return `${root}/models?${qs}`
}

/**
 * Parse a Google Generative Language `GET /v1beta/models` response body into
 * normalized Chroxy model rows.
 *
 * Filters to models that support `generateContent` (excluding embedding,
 * imagen, aqa, and tts-only entries that cannot serve chat turns).
 *
 * @param {*} body
 * @returns {Array<{id:string, label:string, fullId:string, contextWindow:number|null}>|null}
 */
export function parseGeminiModelsResponse(body, { maxRows = GEMINI_MODELS_LIMITS.maxRows, alreadySeen = null } = {}) {
  const list = Array.isArray(body?.models) ? body.models : null
  if (!list) return null

  const seen = new Set()
  const models = []
  for (const m of list) {
    if (models.length >= maxRows) break
    if (!m || typeof m !== 'object') continue
    const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : null
    if (methods && !methods.includes('generateContent')) continue

    const rawName = typeof m.name === 'string' ? m.name.trim() : ''
    const id = rawName.replace(/^models\//, '')
    // An id an earlier page already supplied is not a new row and costs none of this page's allowance.
    if (!id || id.length > GEMINI_MODELS_LIMITS.maxIdChars || seen.has(id) || alreadySeen?.has(id)) continue
    seen.add(id)

    const displayName = typeof m.displayName === 'string' ? m.displayName.trim() : ''
    const label = displayName.length > 0 && displayName.length <= GEMINI_MODELS_LIMITS.maxLabelChars
      ? displayName
      : id
    const contextWindow = Number.isInteger(m.inputTokenLimit) && m.inputTokenLimit > 0
      ? m.inputTokenLimit
      : null

    models.push({ id, label, fullId: id, contextWindow })
  }

  return models.length > 0 ? models : null
}

/**
 * Fetch the live Gemini model list via `GET /v1beta/models` (following up to
 * `MAX_MODEL_PAGES` pagination pages) using the `x-goog-api-key` header.
 * Returns normalized rows or `null` on any failure.
 */
export async function fetchGeminiModels({
  apiKey,
  baseUrl,
  env = process.env,
  fetchFn = fetch,
  timeoutMs = GEMINI_MODELS_TIMEOUT_MS,
} = {}) {
  const key = typeof apiKey === 'string' && apiKey.length > 0
    ? apiKey
    : resolveGeminiApiKey(env).key
  if (!key) return null
  if (!isHeaderSafeGeminiKey(key)) {
    log.debug('gemini models probe skipped: API key is not usable (header-unsafe or too long)')
    return null
  }

  let resolvedBase
  try {
    resolvedBase = baseUrl ? normalizeGeminiBaseUrl(baseUrl) : resolveGeminiApiBaseUrl(env)
  } catch (err) {
    log.debug(`gemini models probe skipped: ${err?.message || err}`)
    return null
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const seen = new Set()
    const combined = []
    let pageToken = null

    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const url = buildGeminiModelsUrl(resolvedBase, pageToken)
      const res = await fetchFn(url, {
        method: 'GET',
        // A misconfigured endpoint fails loudly; the key header is never replayed to a redirect target.
        redirect: 'error',
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          'x-goog-api-key': normalizeGeminiKey(key),
        },
      })
      if (!res?.ok) {
        log.debug(`gemini models probe answered HTTP ${res?.status ?? 'no response'}`)
        return combined.length > 0 ? combined : null
      }
      const body = await readBoundedModelsJson(res, GEMINI_MODELS_LIMITS.maxResponseBytes)
      const parsed = parseGeminiModelsResponse(body, { maxRows: GEMINI_MODELS_LIMITS.maxRows - combined.length, alreadySeen: seen })
      if (parsed) {
        for (const m of parsed) {
          if (seen.has(m.id)) continue
          seen.add(m.id)
          combined.push(m)
        }
      }
      const next = typeof body?.nextPageToken === 'string' && body.nextPageToken.trim().length > 0
        && body.nextPageToken.trim().length <= GEMINI_MODELS_LIMITS.maxPageTokenChars
        ? body.nextPageToken.trim()
        : null
      if (!next || next === pageToken || combined.length >= GEMINI_MODELS_LIMITS.maxRows) break
      pageToken = next
    }

    return combined.length > 0 ? combined : null
  } catch (err) {
    log.debug(`gemini models probe failed (${err?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : scrubGeminiKey(err?.message || err, key)})`)
    return null
  } finally {
    clearTimeout(timer)
  }
}

// Per-provider TTL cache + single-flight dedupe (keyed by providerName so
// `gemini-byok` and any other caller stay isolated).
const _slots = new Map()

function slotFor(providerName) {
  let slot = _slots.get(providerName)
  if (!slot) {
    slot = { lastProbeAt: -Infinity, inflight: null, lastAppliedKey: null }
    _slots.set(providerName, slot)
  }
  return slot
}

/**
 * Refresh the `gemini-byok` (or specified provider) models registry from
 * Google's `/v1beta/models` endpoint.
 *
 * Returns the updated model list when the registry changed, or `null` when
 * unchanged, TTL-cached, unauthenticated, or unreachable. Does NOT latch the
 * 5-minute negative cache when no API key is configured, so saving a key in
 * Settings enables immediate discovery on the next probe. Never throws.
 */
export async function refreshGeminiModels({
  providerName = 'gemini-byok',
  apiKey,
  baseUrl,
  env = process.env,
  fetchFn = fetch,
  timeoutMs = GEMINI_MODELS_TIMEOUT_MS,
  force = false,
  now = Date.now,
} = {}) {
  const key = typeof apiKey === 'string' && apiKey.length > 0
    ? apiKey
    : resolveGeminiApiKey(env).key
  if (!key) return null

  const slot = slotFor(providerName)
  if (slot.inflight) return slot.inflight
  if (!force && now() - slot.lastProbeAt < GEMINI_MODELS_CACHE_TTL_MS) {
    return null
  }

  const run = (async () => {
    try {
      const discovered = await fetchGeminiModels({ apiKey: key, baseUrl, env, fetchFn, timeoutMs })
      slot.lastProbeAt = now()
      if (!discovered || discovered.length === 0) return null

      const appliedKey = discovered
        .map((m) => `${m.id}:${m.label}:${m.contextWindow ?? ''}`)
        .join('|')
      if (appliedKey === slot.lastAppliedKey) return null

      const registry = getRegistryForProvider(providerName)
      registry.updateModels(
        discovered.map((m) => ({
          value: m.id,
          displayName: m.label,
          contextWindow: m.contextWindow,
        })),
      )
      if (typeof registry.saveCache === 'function') {
        try { registry.saveCache() } catch { /* best-effort cache persist */ }
      }
      slot.lastAppliedKey = appliedKey
      return registry.getModels()
    } catch (err) {
      // Fixed text plus at most a safe status or code: the message can hold anything.
      const safe = Number.isInteger(err?.status)
        ? ` (HTTP ${err.status})`
        : (typeof err?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code) ? ` (${err.code})` : '')
      log.debug(`refreshGeminiModels(${providerName}) failed; details withheld${safe}`)
      slot.lastProbeAt = now()
      return null
    } finally {
      slot.inflight = null
    }
  })()

  slot.inflight = run
  return run
}

/**
 * Test-only hook: reset the discovery TTL cache.
 */
export function _resetGeminiModelsCacheForTest() {
  _slots.clear()
}
