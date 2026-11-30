/**
 * Persistent Gemini CLI driver over ACP (`gemini --acp`).
 *
 * Mirrors `CodexAppServerSession` (#6605/#6616): instead of spawning a fresh
 * one-shot `gemini --prompt=<text> -y` subprocess on every turn (no memory,
 * `-y` bypassing every permission prompt), this driver spawns `gemini --acp`
 * once per session over stdio JSON-RPC using `AcpSession` + the `#7320`
 * `PermissionManager` bridge.
 *
 * Selected by `providers.js#getProvider('gemini')` when `CHROXY_GEMINI_ACP=1`
 * (or `true`/`yes`/`on`). Otherwise `gemini` continues to resolve to the legacy
 * one-shot `GeminiSession`.
 *
 * Reuses:
 *   - `createAcpSessionClass` for persistent ND-JSON ACP lifecycle, streaming,
 *     tool tracking, `session/cancel` interrupt, and `#7320` `PermissionManager`
 *     + `permission-floor.js` gating.
 *   - `GeminiSession` statics for `resolvedBinary` (fresh per start, #6708),
 *     `binaryCandidates`, `preflight`, `resolveAuth`, `hasAlternativeCredentials`,
 *     `dataDir`, `getFallbackModels`, `getAllowedModels`, and `getModelMetadata`
 *     — so both `gemini login` OAuth and `GEMINI_API_KEY`/`GOOGLE_API_KEY` work
 *     identically with zero duplicated auth logic.
 */

import { createAcpSessionClass } from './acp-session.js'
import { GeminiSession } from './gemini-session.js'
import { buildSpawnEnv } from './utils/spawn-env.js'
import { GEMINI_ACP_CUSTOMIZATION } from './provider-customization.js'

const BaseGeminiAcpSession = createAcpSessionClass({
  id: 'gemini',
  label: 'Google Gemini (ACP)',
  command: 'gemini',
  args: ['--acp'],
  env: {},
})

// Test-only spawn seam. It is a module-level hook set by a test through
// `setGeminiAcpSpawnOverrideForTest`, never read from session opts, so nothing
// in `session-manager`'s providerOpts (or any other production opts) can reach
// it: a configured session always spawns the provenance-gated `gemini` binary.
let _spawnOverrideForTest = null

/**
 * @param {{ command: string, args: string[] }|null} override  `null` clears it
 */
export function setGeminiAcpSpawnOverrideForTest(override) {
  _spawnOverrideForTest = override
    ? { command: String(override.command), args: [...override.args] }
    : null
}

export class GeminiAcpSession extends BaseGeminiAcpSession {
  static get customizationDescriptor() {
    return GEMINI_ACP_CUSTOMIZATION
  }

  static get providerName() {
    return 'gemini'
  }

  static get displayLabel() {
    return 'Google Gemini (ACP)'
  }

  static get binaryCandidates() {
    return GeminiSession.binaryCandidates
  }

  static get resolvedBinary() {
    return GeminiSession.resolvedBinary
  }

  static get dataDir() {
    return GeminiSession.dataDir
  }

  static get apiKeyEnv() {
    return GeminiSession.apiKeyEnv
  }

  static hasAlternativeCredentials() {
    return GeminiSession.hasAlternativeCredentials()
  }

  static get preflight() {
    return GeminiSession.preflight
  }

  static resolveAuth(env, helpers) {
    return GeminiSession.resolveAuth(env, helpers)
  }

  static getFallbackModels() {
    return GeminiSession.getFallbackModels()
  }

  static getAllowedModels() {
    return GeminiSession.getAllowedModels()
  }

  static getModelMetadata(modelId) {
    return GeminiSession.getModelMetadata(modelId)
  }

  static get capabilities() {
    return {
      ...BaseGeminiAcpSession.capabilities,
      modelSwitch: false,
    }
  }

  constructor(opts = {}) {
    super({ ...opts, provider: opts.provider || 'gemini' })
  }

  /**
   * Resolve the `gemini` binary freshly at start time (never frozen at module
   * load, #6708) and pass `--acp` plus `=`-joined `--model=<id>` when set
   * (`#7342` argv safety). `--approval-mode=default` is always passed so the
   * agent asks for every approval instead of following a configured `yolo`.
   */
  _getSpawnConfig() {
    if (_spawnOverrideForTest) return { command: _spawnOverrideForTest.command, args: [..._spawnOverrideForTest.args] }
    const command = this._gatedSpawnBinary('gemini')
    // Pin the agent's own approval mode as ONE argv element: a user's `yolo`
    // (or `auto_edit`) default in the gemini settings would otherwise make the
    // agent skip `session/request_permission` altogether, bypassing Chroxy.
    const args = ['--acp', '--approval-mode=default']
    if (typeof this.model === 'string' && this.model.trim().length > 0) {
      args.push(`--model=${this.model.trim()}`)
    }
    return { command, args }
  }

  _buildChildEnv() {
    return buildSpawnEnv('gemini')
  }
}
