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
    this._binaryOverride = typeof opts._binaryPath === 'string' && opts._binaryPath.length > 0
      ? opts._binaryPath
      : null
    this._argsOverride = Array.isArray(opts._acpArgs) ? [...opts._acpArgs] : null
  }

  /**
   * Resolve the `gemini` binary freshly at start time (never frozen at module
   * load, #6708) and pass `--acp` plus `=`-joined `--model=<id>` when set
   * (`#7342` argv safety).
   */
  _getSpawnConfig() {
    const command = this._binaryOverride || this._verifiedBinary || GeminiSession.resolvedBinary
    if (this._argsOverride) {
      return { command, args: this._argsOverride }
    }
    const args = ['--acp']
    if (typeof this.model === 'string' && this.model.trim().length > 0) {
      args.push(`--model=${this.model.trim()}`)
    }
    return { command, args }
  }

  _buildChildEnv() {
    return buildSpawnEnv('gemini')
  }
}
