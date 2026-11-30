/**
 * Native Gemini API provider (`gemini-byok`) — talks directly to Google's
 * Generative Language API (`v1beta` `streamGenerateContent?alt=sse`) using a
 * user-supplied `GEMINI_API_KEY` (or `GOOGLE_API_KEY`). No `gemini` CLI binary,
 * no OAuth, no `-y` auto-approve bypass — Chroxy IS the agent.
 *
 * Reuses `ClaudeByokSession`'s entire agent loop (streaming, built-in tools
 * Read/Write/Edit/Bash/Glob/Grep, PermissionManager + permission-floor.js,
 * MCP fleet, AGENTS.md project instruction projection, history rollback, cost
 * calculation, thinking bubbles) by swapping the BYOK subclass seams and
 * driving `createAnthropicGeminiShimClient` (`anthropic-gemini-shim.js` +
 * `anthropic-gemini-translate.js`).
 *
 * Key differences from the CLI `gemini` provider (`gemini-session.js`):
 *   - Full multi-turn conversation continuity with rollback on Stop/error.
 *   - Full `PermissionManager` + `permission-floor.js` gating on every tool call.
 *   - Unrestricted model selection (`getAllowedModels() => null`) + live
 *     `/v1beta/models` catalog discovery so new / preview models (including
 *     Gemini 4 Neon) work immediately with real `inputTokenLimit` context windows.
 *   - Preserves Gemini `thoughtSignature` across multi-turn function calls and
 *     streams `thought: true` parts as live `thinking` bubbles.
 *   - Supports programmatic `thinkingLevel` forwarding (model-aware: `thinkingBudget`
 *     for Gemini 2.5, `thinkingLevel` for Gemini 3+/4+, omitted on legacy 1.5/2.0).
 */

import { ClaudeByokSession } from './byok-session.js'
import { createAnthropicGeminiShimClient } from './anthropic-gemini-shim.js'
import { geminiThinkingRoster } from './anthropic-gemini-translate.js'
import { resolveGeminiApiKey } from './gemini-credentials.js'
import {
  GEMINI_API_FALLBACK_MODELS,
  GEMINI_PRICING_USD_PER_MTOK,
  resolveGeminiApiBaseUrl,
  refreshGeminiModels,
} from './gemini-models.js'
import { getRegistryForProvider } from './models.js'
import { BILLING_CLASSES } from './billing-class.js'
import { LEGACY_DEFAULT_THINKING_LEVEL } from '@chroxy/protocol'

const DEFAULT_GEMINI_API_MODEL = 'gemini-2.5-pro'
const GEMINI_DEPRECATED_SEED_IDS = Object.freeze(new Set())

export class GeminiByokSession extends ClaudeByokSession {
  // NOT Claude-family — rides ClaudeByokSession's agent loop with its own
  // Gemini model catalog and unrestricted model ids (`getAllowedModels() => null`).
  static claudeFamily = false

  // Explicit AgentConnectionRegistry API route isolation (`GEMINI_API_KEY`).
  static agentConnectionRoutes = ['api']
  static agentConnectionCredentialKey = 'GEMINI_API_KEY'

  static get displayLabel() {
    return 'Google Gemini (API key)'
  }

  static get dataDir() {
    // Pure HTTPS to generativelanguage.googleapis.com — no local CLI dir.
    return null
  }

  static get capabilities() {
    return {
      ...ClaudeByokSession.capabilities,
      // The `set_thinking_level` gate takes its roster from each model's registry
      // row (`getModelMetadata` below), so a model with no thinking control — and
      // Gemini 1.5 / 2.0 — refuses every level rather than sending one the API
      // would reject.
      thinkingLevel: true,
    }
  }

  /**
   * Connection readiness must use the SAME resolver, and so the same precedence,
   * as a direct session: `GEMINI_API_KEY`, then `GOOGLE_API_KEY`, then the stored
   * key and its legacy alias. The generic resolver knows only the one declared key
   * name. Never returns or logs the key beyond `value`, which the registry only
   * tests for presence.
   *
   * @returns {{ value: string|null, source: 'env' | 'store' | 'unset' }}
   */
  static resolveAgentConnectionCredential() {
    const resolved = resolveGeminiApiKey()
    if (!resolved.key) return { value: null, source: 'unset' }
    return { value: resolved.key, source: resolved.source === 'env' ? 'env' : 'store' }
  }

  static get preflight() {
    return {
      label: 'Gemini API',
      credentials: {
        envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
        hint: 'set GEMINI_API_KEY (or GOOGLE_API_KEY) or store GEMINI_API_KEY in ~/.chroxy/credentials.json (mode 0600)',
        optional: false,
      },
    }
  }

  /**
   * Resolve runtime auth state for the dashboard and `chroxy doctor`.
   *
   * @param {NodeJS.ProcessEnv} env
   * @param {{ cachedResolveCredentialFile?: Function }} helpers
   */
  static resolveAuth(env, helpers) {
    const credSpec = this.preflight.credentials
    const envVars = credSpec.envVars
    const hint = credSpec.hint
    const safeEnv = env && typeof env === 'object' ? env : {}
    let matchedVar = null
    let matchedVal = null
    for (const v of envVars) {
      if (typeof safeEnv[v] === 'string' && safeEnv[v].trim().length > 0) {
        matchedVar = v
        matchedVal = safeEnv[v].trim()
        break
      }
    }
    // Include the matched env var name in the cache key so switching between
    // GEMINI_API_KEY and GOOGLE_API_KEY with the same key value never returns
    // a stale `envVar` field.
    const cacheKey = matchedVar ? `${matchedVar}:${matchedVal}` : undefined
    const resolved = typeof helpers?.cachedResolveCredentialFile === 'function'
      ? helpers.cachedResolveCredentialFile(
        'gemini-byok',
        cacheKey,
        () => resolveGeminiApiKey(safeEnv),
        'GEMINI_API_KEY / GOOGLE_API_KEY',
      )
      : resolveGeminiApiKey(safeEnv)

    if (resolved?.key) {
      const sourceLabel = resolved.source === 'env'
        ? `${resolved.envVar || 'GEMINI_API_KEY'} set`
        : resolved.source === 'store'
          ? 'GEMINI_API_KEY in the credential store'
          : 'legacy geminiApiKey in ~/.chroxy/credentials.json'
      // `source` is the closed wire enum ('env' | 'oauth' | 'none'), where 'env'
      // means "an API key" whichever way it was found. WHERE the key came from is
      // said by `envVar` (null unless an env var supplied it) and `detail`.
      return {
        ready: true,
        source: 'env',
        envVar: resolved.source === 'env' ? (resolved.envVar || 'GEMINI_API_KEY') : null,
        envVars,
        hint: '',
        detail: `Google Gemini API (${sourceLabel} — per-token billing)`,
        billingClass: BILLING_CLASSES.API_KEY,
      }
    }
    return {
      ready: false,
      source: 'none',
      envVar: null,
      envVars,
      hint,
      detail: `Google Gemini API (${resolved?.reason || hint})`,
      billingClass: BILLING_CLASSES.API_KEY,
    }
  }

  static getFallbackModels() {
    return GEMINI_API_FALLBACK_MODELS
  }

  /**
   * Deprecation roster for in-repo seed models (#7731 / #7788). Any seed id
   * dropped by Google's live `/v1beta/models` catalog must be recorded here
   * (or removed from `GEMINI_API_FALLBACK_MODELS`) so the seed cannot silently
   * rot behind live discovery.
   */
  static get deprecatedSeedModelIds() {
    return GEMINI_DEPRECATED_SEED_IDS
  }

  static getAllowedModels() {
    // Unrestricted: any model id accepted by Google's Gemini API (including new
    // or preview releases like Gemini 4 Neon) passes through verbatim.
    return null
  }

  static getModelMetadata(modelId) {
    if (typeof modelId !== 'string' || modelId.length === 0) return null
    // The thinking roster is per model family and applies to a discovered id as
    // much as a seeded one; absent (not empty) for a model with no thinking control.
    const roster = geminiThinkingRoster(modelId)
    const hit = GEMINI_API_FALLBACK_MODELS.find((m) => m.id === modelId || m.fullId === modelId)
    if (hit) {
      return {
        id: hit.id,
        label: hit.label,
        fullId: hit.fullId,
        contextWindow: hit.contextWindow,
        ...(roster || {}),
      }
    }
    // Never fabricate a context window for an unknown model id; live
    // `/v1beta/models` discovery supplies the real `inputTokenLimit`.
    return { id: modelId, label: modelId, fullId: modelId, contextWindow: null, ...(roster || {}) }
  }

  /**
   * Dynamic model discovery hook — `ws-history` and `start()` invoke this
   * (fire-and-forget) to populate the picker from `GET /v1beta/models`.
   */
  static refreshModels(opts) {
    return refreshGeminiModels({ providerName: 'gemini-byok', ...opts })
  }

  constructor(opts = {}) {
    // Spread-forward every BaseSession + BYOK opt and force `provider: 'gemini-byok'`.
    super({ ...opts, provider: 'gemini-byok' })
    this._thinkingLevel = typeof opts.thinkingLevel === 'string' && opts.thinkingLevel.length > 0
      ? opts.thinkingLevel
      : null
  }

  get thinkingLevel() {
    return this._thinkingLevel
  }

  /**
   * Set the active thinking level for subsequent turns (model-defined effort
   * string, or `null` to let the model decide).
   *
   * @param {string|null} level
   */
  setThinkingLevel(level) {
    // `default` is the roster's "model decides" entry: no override of our own.
    this._thinkingLevel = typeof level === 'string' && level.length > 0 && level !== LEGACY_DEFAULT_THINKING_LEVEL
      ? level
      : null
  }

  /**
   * Reset active `thinkingLevel` when switching models so a level configured
   * for a thinking-capable model does not leak onto a non-thinking model.
   */
  _onModelChanged() {
    if (this._thinkingLevel !== null) {
      this._thinkingLevel = null
      this.emit('thinking_level_changed', { level: null })
    }
  }

  async start() {
    await super.start()
    if (!this._processReady || this._destroying) return
    refreshGeminiModels({ providerName: 'gemini-byok' })
      .then((models) => {
        if (!this._destroying && Array.isArray(models) && models.length > 0) {
          this.emit('models_updated', { models })
        }
      })
      .catch(() => {})
  }

  // --- ClaudeByokSession seam overrides ---

  get _defaultModel() {
    const envDefault = process.env.CHROXY_GEMINI_DEFAULT_MODEL
    if (typeof envDefault === 'string' && envDefault.trim().length > 0) {
      return envDefault.trim()
    }
    return DEFAULT_GEMINI_API_MODEL
  }

  _resolveCredentials() {
    return resolveGeminiApiKey()
  }

  _buildClient(apiKey) {
    return createAnthropicGeminiShimClient({
      baseURL: resolveGeminiApiBaseUrl(),
      apiKey,
    })
  }

  _buildStreamParams(params) {
    if (!this._thinkingLevel) return params
    return {
      ...params,
      thinking: { thinkingLevel: this._thinkingLevel },
    }
  }

  _getPricing(model) {
    if (typeof model !== 'string' || model.length === 0) return null
    const fromOverlay = getRegistryForProvider(this._provider).getOverlayPricing(model)
    if (fromOverlay) return fromOverlay
    return GEMINI_PRICING_USD_PER_MTOK[model] || null
  }
}
