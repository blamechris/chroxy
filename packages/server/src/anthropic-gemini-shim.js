/**
 * Thin network glue for the native Gemini API provider (`gemini-byok`).
 *
 * Mirrors `anthropic-openai-shim.js`: exposes the minimal Anthropic-SDK-shaped
 * client surface `{ messages: { stream(params, opts) } }` that `ClaudeByokSession`
 * drives, backed by Google's native `v1beta` `streamGenerateContent?alt=sse`
 * endpoint over Node 22's built-in `fetch` (zero extra npm dependencies).
 *
 * Auth rides in the `x-goog-api-key` header — NEVER in the URL query string —
 * so the key cannot leak into logs, proxies, or error messages.
 *
 * All request/response shape translation lives in `anthropic-gemini-translate.js`.
 */

import { anthropicRequestToGemini, createGeminiStreamTranslator } from './anthropic-gemini-translate.js'
import { assertHeaderSafeGeminiKey, normalizeGeminiKey, sanitizeGeminiError, scrubGeminiKey, withoutParseDiagnostic } from './gemini-key-safety.js'

export const DEFAULT_GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

/**
 * Strip a leading `models/` prefix if present so callers can pass either
 * `gemini-2.5-pro` or `models/gemini-2.5-pro`.
 *
 * @param {string} model
 * @returns {string}
 */
export function normalizeGeminiModelPathId(model) {
  if (typeof model !== 'string') return ''
  return model.trim().replace(/^models\//, '')
}

/**
 * Validate and normalize a Gemini API base URL. Rejects non-http(s) schemes,
 * embedded credentials (`user:pass@`), and query strings/fragments so an env
 * override cannot smuggle secrets or redirect to arbitrary schemes.
 *
 * @param {string} [baseURL]
 * @returns {string}
 */
export function normalizeGeminiBaseUrl(baseURL) {
  const raw = typeof baseURL === 'string' && baseURL.trim().length > 0
    ? baseURL.trim()
    : DEFAULT_GEMINI_API_BASE_URL
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('Invalid Gemini API base URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Invalid Gemini API base URL scheme: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('Gemini API base URL must not contain embedded credentials')
  }
  if (parsed.search || parsed.hash || raw.includes('?') || raw.includes('#')) {
    throw new Error('Gemini API base URL must not contain a query string or fragment')
  }
  return raw.replace(/\/+$/, '')
}

/**
 * Build the streaming endpoint URL for a Gemini model.
 *
 * @param {string} baseURL
 * @param {string} model
 * @returns {string}
 */
export function buildGeminiStreamUrl(baseURL, model) {
  const root = normalizeGeminiBaseUrl(baseURL)
  const modelId = normalizeGeminiModelPathId(model)
  if (!modelId) {
    throw new Error('Gemini API request requires a non-empty model id')
  }
  return `${root}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`
}

/**
 * Parse a `ReadableStream<Uint8Array>` (or async iterable of chunks) carrying
 * Server-Sent Events into JSON-parsed `data:` payloads.
 *
 * Follows the SSE spec: strips at most ONE leading space after `data:`,
 * checks `signal?.aborted`, and cancels the underlying stream in `finally`
 * on abort or early exit so connections do not leak.
 */
async function* readSseJsonEvents(body, signal) {
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []

  function flushEvent() {
    if (dataLines.length === 0) return null
    const raw = dataLines.join('\n').trim()
    dataLines = []
    if (!raw || raw === '[DONE]') return null
    try {
      return JSON.parse(raw)
    } catch (err) {
      throw withoutParseDiagnostic(err)
    }
  }

  function extractDataLine(line) {
    // SSE spec: remove a single leading U+0020 SPACE after `data:`, if present.
    return line.startsWith('data: ') ? line.slice(6) : line.slice(5)
  }

  try {
    for await (const chunk of body) {
      if (signal?.aborted) {
        const abortErr = new Error('The operation was aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        if (line === '') {
          const parsed = flushEvent()
          if (parsed !== null) yield parsed
        } else if (line.startsWith('data:')) {
          dataLines.push(extractDataLine(line))
        }
      }
    }

    buffer += decoder.decode()
    if (buffer.length > 0) {
      for (const line of buffer.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(extractDataLine(line))
        }
      }
    }
    const trailing = flushEvent()
    if (trailing !== null) yield trailing
  } finally {
    if (typeof body?.cancel === 'function') {
      await body.cancel().catch(() => {})
    }
  }
}

/**
 * Build a structured upstream error from a mid-stream Gemini `{ error }` frame.
 */
function buildMidStreamGeminiError(errorObj, apiKey) {
  const rawMsg = typeof errorObj?.message === 'string' && errorObj.message.length > 0
    ? errorObj.message
    : 'Gemini stream error'
  const safeMsg = scrubGeminiKey(rawMsg, apiKey, 300)
  const code = Number.isInteger(errorObj?.code) ? errorObj.code : null
  const err = new Error(code ? `Gemini API error (HTTP ${code}): ${safeMsg}` : `Gemini API error: ${safeMsg}`)
  if (code) err.status = code
  err.error = {
    code: code ?? undefined,
    status: typeof errorObj?.status === 'string' ? errorObj.status : undefined,
    message: safeMsg,
  }
  return err
}

/**
 * Extract a concise, redacted error message from a non-2xx Gemini API response.
 */
async function buildGeminiHttpError(res, apiKey) {
  let detail = ''
  try {
    const text = await res.text()
    if (text) {
      try {
        const parsed = JSON.parse(text)
        const msg = parsed?.error?.message || parsed?.[0]?.error?.message
        if (typeof msg === 'string' && msg.length > 0) detail = msg
      } catch {
        detail = text
      }
    }
  } catch {
    // Ignore body read failures; status code alone is still actionable.
  }
  const safeDetail = detail ? scrubGeminiKey(detail, apiKey, 300) : ''
  const status = res?.status ?? 'unknown'
  const err = new Error(safeDetail ? `Gemini API error (HTTP ${status}): ${safeDetail}` : `Gemini API error (HTTP ${status})`)
  err.status = res?.status
  return err
}

/**
 * Build a minimal Anthropic-SDK-shaped client backed by the native Gemini API.
 *
 * @param {{ baseURL?: string, apiKey: string, fetchFn?: typeof fetch }} cfg
 * @returns {{ messages: { stream: (params: object, opts?: { signal?: AbortSignal }) => object } }}
 */
export function createAnthropicGeminiShimClient({ baseURL = DEFAULT_GEMINI_API_BASE_URL, apiKey, fetchFn = fetch }) {
  return {
    messages: {
      stream(params = {}, opts = {}) {
        return createGeminiShimStream({ baseURL, apiKey, fetchFn }, params, opts)
      },
    },
  }
}

function createGeminiShimStream(cfg, params, opts) {
  const signal = opts?.signal
  const model = normalizeGeminiModelPathId(params?.model || '')
  let finalMessage = null
  let streamError = null

  async function* iterate() {
    try {
      // Refuse a header-unsafe credential before any request: the runtime's own
      // rejection would quote the whole value.
      assertHeaderSafeGeminiKey(cfg.apiKey)
      const url = buildGeminiStreamUrl(cfg.baseURL, params?.model)
      const body = anthropicRequestToGemini(params)
      // The alias map travels with this request: calls come back under the
      // original tool names without any shared state.
      const translator = createGeminiStreamTranslator({ model, toolNameMap: body.toolNameAliases })

      const res = await cfg.fetchFn(url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          'accept': 'text/event-stream',
          'x-goog-api-key': normalizeGeminiKey(cfg.apiKey),
        },
        body: JSON.stringify(body),
      })

      if (!res?.ok) {
        throw await buildGeminiHttpError(res, cfg.apiKey)
      }

      let sawCandidate = false
      let blockReason = null

      if (res.body) {
        for await (const chunk of readSseJsonEvents(res.body, signal)) {
          if (chunk?.error && typeof chunk.error === 'object') {
            throw buildMidStreamGeminiError(chunk.error, cfg.apiKey)
          }
          if (Array.isArray(chunk?.candidates) && chunk.candidates.length > 0) {
            sawCandidate = true
          }
          if (typeof chunk?.promptFeedback?.blockReason === 'string' && chunk.promptFeedback.blockReason.length > 0) {
            blockReason = chunk.promptFeedback.blockReason
          }
          for (const event of translator.push(chunk)) yield event
        }
      }

      if (!sawCandidate && blockReason) {
        const err = new Error(`Gemini prompt blocked (${scrubGeminiKey(blockReason, cfg.apiKey, 100)})`)
        err.status = 400
        err.error = { code: 400, status: blockReason, message: err.message }
        throw err
      }

      const { events, finalMessage: assembled } = translator.finish()
      finalMessage = assembled
      for (const event of events) yield event
    } catch (err) {
      // Every error leaving the shim has the configured key removed by value.
      streamError = sanitizeGeminiError(err, cfg.apiKey)
      throw streamError
    }
  }

  const iterable = iterate()

  return {
    [Symbol.asyncIterator]() {
      return iterable
    },
    async finalMessage() {
      if (streamError) throw streamError
      if (finalMessage === null) {
        for await (const _event of iterable) { /* drain */ }
      }
      if (streamError) throw streamError
      return finalMessage
    },
  }
}
