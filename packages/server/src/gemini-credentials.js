/**
 * Credential sourcing for the native Gemini API provider (`gemini-byok`).
 *
 * Resolution order:
 *   1. env.GEMINI_API_KEY
 *   2. env.GOOGLE_API_KEY
 *   3. Canonical cipher-aware credential store (`credential-store.js`,
 *      `~/.chroxy/credentials.json` mode 0600, O_NOFOLLOW-hardened):
 *      - `GEMINI_API_KEY` via `resolveStoredCredentialWithMeta`
 *      - legacy camelCase `geminiApiKey` via `readStoredField`
 *
 * Respects a caller-supplied `env` without falling back to ambient `process.env`.
 * Keys are never logged.
 */

import { maskApiKey } from './byok-credentials.js'
import { resolveStoredCredentialWithMeta, readStoredField } from './credential-store.js'
import { configPath } from './config-dir.js'

function credentialsFilePath() {
  return configPath('credentials.json')
}

/**
 * Resolve the Gemini API key for a `gemini-byok` session.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ key: string, source: 'env' | 'store' | 'file', envVar?: string } | { key: null, source: 'none', reason: string }}
 */
export function resolveGeminiApiKey(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : {}
  for (const envVar of ['GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    const val = safeEnv[envVar]
    if (typeof val === 'string' && val.trim().length > 0) {
      return { key: val.trim(), source: 'env', envVar }
    }
  }

  // Canonical encryption-aware + O_NOFOLLOW credential store lookup.
  const stored = resolveStoredCredentialWithMeta('GEMINI_API_KEY')
  if (stored.value) {
    return { key: stored.value, source: 'store' }
  }
  if (stored.error) {
    return { key: null, source: 'none', reason: stored.error }
  }

  // Only inspect the legacy camelCase alias when the store read cleanly without
  // finding `GEMINI_API_KEY`.
  if (stored.fileExists) {
    const legacy = readStoredField('geminiApiKey')
    if (legacy.value) {
      return { key: legacy.value, source: 'file' }
    }
    if (legacy.error) {
      return { key: null, source: 'none', reason: legacy.error }
    }
  }

  const credPath = credentialsFilePath()
  const reason = !stored.fileExists
    ? `GEMINI_API_KEY / GOOGLE_API_KEY not set and ${credPath} does not exist`
    : `GEMINI_API_KEY / GOOGLE_API_KEY not set and no Gemini credential is stored in ${credPath}`
  return { key: null, source: 'none', reason }
}

export { maskApiKey }
