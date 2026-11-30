/**
 * Credential sourcing for the native Gemini API provider (`gemini-byok`).
 *
 * Resolution order:
 *   1. process.env.GEMINI_API_KEY
 *   2. process.env.GOOGLE_API_KEY
 *   3. Credential store (`GEMINI_API_KEY` via `resolveCredential`, which supports
 *      encrypted-at-rest keychain storage as well as plaintext mode-0600
 *      `~/.chroxy/credentials.json`)
 *   4. Legacy camelCase field `geminiApiKey` in `~/.chroxy/credentials.json`
 *      (mode 0600 enforced, matching `byok-credentials.js` / `deepseek-credentials.js`)
 *
 * Keys are never logged.
 */

import { maskApiKey } from './byok-credentials.js'
import { readCredentialJsonField } from './credentials-file.js'
import { resolveCredential } from './credential-store.js'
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
  for (const envVar of ['GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    const val = env[envVar]
    if (typeof val === 'string' && val.trim().length > 0) {
      return { key: val.trim(), source: 'env', envVar }
    }
  }

  // Check the canonical credential store (`GEMINI_API_KEY`, supporting OS
  // keychain encryption when enabled as well as mode-0600 credentials.json).
  try {
    const stored = resolveCredential('GEMINI_API_KEY', { env })
    if (stored?.value) {
      return {
        key: stored.value,
        source: stored.source === 'env' ? 'env' : 'store',
        ...(stored.source === 'env' ? { envVar: 'GEMINI_API_KEY' } : {}),
      }
    }
  } catch {
    // Fall through to legacy credentials.json camelCase check below.
  }

  const credPath = credentialsFilePath()
  const camelResult = readCredentialJsonField(credPath, 'geminiApiKey')
  if (camelResult.key !== null) {
    return { key: camelResult.key, source: 'file' }
  }

  const reason = camelResult.code === 'enoent'
    ? `GEMINI_API_KEY / GOOGLE_API_KEY not set and ${credPath} does not exist`
    : camelResult.reason
  return { key: null, source: 'none', reason }
}

export { maskApiKey }
