/**
 * Lightweight credential ping for the dashboard "Test" button (#3855).
 *
 * Resolves a credential via the env > store order and makes the smallest
 * possible authenticated call to the provider so the user gets inline
 * confirmation that a pasted key actually works — without spawning a session.
 *
 * The raw value is used only to build the outbound request and is NEVER
 * returned, logged, or surfaced. Results carry only { ok, error?, model?,
 * latencyMs? }. HTTP errors use status-based messages. Thrown errors are
 * redacted and shortened before they are returned.
 */
import { resolveCredential } from './credential-store.js'

const DEFAULT_TIMEOUT_MS = 10_000
const ANTHROPIC_PROBE_MODEL = 'claude-haiku-5-5'

/**
 * Pings the provider that owns `key`. Uses the global fetch (Node 18+).
 *
 * @param {string} key - one of the known credential keys
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetchImpl] - injectable for tests
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ ok: boolean, error?: string, model?: string, latencyMs?: number }>}
 */
export async function testCredential(key, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: 'fetch is not available in this runtime' }
  }

  const { value } = resolveCredential(key)
  if (!value) {
    return { ok: false, error: 'No credential configured (set it first, or export the env var).' }
  }

  const probe = PROBES[key]
  if (!probe) {
    return { ok: false, error: `Testing is not supported for ${key}.` }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  try {
    const result = await probe(value, fetchImpl, controller.signal)
    return { ...result, latencyMs: Date.now() - startedAt }
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, error: `Request timed out after ${timeoutMs}ms.`, latencyMs: Date.now() - startedAt }
    }
    const error = sanitizeError(err?.message || String(err), value)
    return { ok: false, error, latencyMs: Date.now() - startedAt }
  } finally {
    clearTimeout(timer)
  }
}

function sanitizeError(message, credential) {
  const s = String(message).replaceAll(credential, '[redacted]').replace(/\s+/g, ' ').trim()
  return s.length > 200 ? `${s.slice(0, 200)}…` : s
}

/**
 * Per-key probes. Each makes the minimal authenticated request and maps the
 * HTTP status to a friendly result. The model echoed back is the cheap model
 * used for the ping — surfaced so the user sees which endpoint answered.
 */
const PROBES = {
  ANTHROPIC_API_KEY: anthropicProbe,
  CLAUDE_CODE_OAUTH_TOKEN: claudeOauthProbe,
  GEMINI_API_KEY: geminiProbe,
  OPENAI_API_KEY: openaiProbe,
}

function anthropicProbe(value, fetchImpl, signal) {
  return anthropicMessagesProbe({ 'x-api-key': value }, fetchImpl, signal)
}

function claudeOauthProbe(value, fetchImpl, signal) {
  return anthropicMessagesProbe({ authorization: `Bearer ${value}` }, fetchImpl, signal)
}

async function anthropicMessagesProbe(authHeaders, fetchImpl, signal) {
  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal,
    headers: {
      ...authHeaders,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: ANTHROPIC_PROBE_MODEL,
      max_tokens: 1,
      // Haiku 5.5 defaults to adaptive thinking, which shares the output budget.
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: 'ping' }],
    }),
  })

  if (res.ok) return { ok: true, model: ANTHROPIC_PROBE_MODEL }
  if (res.status === 401 || res.status === 403) return { ok: false, error: `Authentication failed (HTTP ${res.status}).` }
  if (res.status === 404) return { ok: false, error: `Probe model ${ANTHROPIC_PROBE_MODEL} is unavailable (HTTP 404).` }
  if (res.status === 429) return { ok: false, error: 'Provider rate or usage limit reached (HTTP 429).' }
  if (res.status >= 400 && res.status < 500) {
    return { ok: false, error: `Provider rejected the credential test request (HTTP ${res.status}).` }
  }
  return { ok: false, error: `Provider error (HTTP ${res.status}).` }
}

async function geminiProbe(value, fetchImpl, signal) {
  // models.list is a cheap authenticated GET. The key goes in the header
  // (x-goog-api-key) rather than the query string so it never lands in logs.
  const res = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
    method: 'GET',
    signal,
    headers: { 'x-goog-api-key': value },
  })
  if (res.ok) return { ok: true, model: 'models.list' }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return { ok: false, error: `Authentication failed (HTTP ${res.status}).` }
  }
  return { ok: false, error: `Provider error (HTTP ${res.status}).` }
}

async function openaiProbe(value, fetchImpl, signal) {
  // GET /v1/models does not support a `limit` query param — passing one returns
  // 400 and would mis-report a valid key as failing (Copilot review). The auth
  // test is based on the response status, so the plain list endpoint suffices.
  const res = await fetchImpl('https://api.openai.com/v1/models', {
    method: 'GET',
    signal,
    headers: { authorization: `Bearer ${value}` },
  })
  if (res.ok) return { ok: true, model: 'models.list' }
  if (res.status === 401 || res.status === 403) return { ok: false, error: `Authentication failed (HTTP ${res.status}).` }
  return { ok: false, error: `Provider error (HTTP ${res.status}).` }
}
