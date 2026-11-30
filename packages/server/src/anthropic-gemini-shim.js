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
 * Build the streaming endpoint URL for a Gemini model.
 *
 * @param {string} baseURL
 * @param {string} model
 * @returns {string}
 */
export function buildGeminiStreamUrl(baseURL, model) {
  const root = (typeof baseURL === 'string' && baseURL.trim().length > 0
    ? baseURL.trim()
    : DEFAULT_GEMINI_API_BASE_URL
  ).replace(/\/+$/, '')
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
 * Supports multi-line `data:` blocks terminated by a blank line (`\n\n` or
 * `\r\n\r\n`) as well as single-line payloads flushed on EOF.
 */
async function* readSseJsonEvents(body) {
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []

  function flushEvent() {
    if (dataLines.length === 0) return null
    const raw = dataLines.join('\n').trim()
    dataLines = []
    if (!raw || raw === '[DONE]') return null
    return JSON.parse(raw)
  }

  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (line === '') {
        const parsed = flushEvent()
        if (parsed !== null) yield parsed
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
  }

  // Flush decoder remainder and any trailing event without a final blank line.
  buffer += decoder.decode()
  if (buffer.length > 0) {
    for (const line of buffer.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
  }
  const trailing = flushEvent()
  if (trailing !== null) yield trailing
}

/**
 * Extract a concise, safe error message from a non-2xx Gemini API response.
 */
async function buildGeminiHttpError(res) {
  let detail = ''
  try {
    const text = await res.text()
    if (text) {
      try {
        const parsed = JSON.parse(text)
        const msg = parsed?.error?.message || parsed?.[0]?.error?.message
        if (typeof msg === 'string' && msg.length > 0) detail = msg
      } catch {
        detail = text.slice(0, 300)
      }
    }
  } catch {
    // Ignore body read failures; status code alone is still actionable.
  }
  const status = res?.status ?? 'unknown'
  const err = new Error(detail ? `Gemini API error (HTTP ${status}): ${detail}` : `Gemini API error (HTTP ${status})`)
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
  const translator = createGeminiStreamTranslator({ model })
  let finalMessage = null

  async function* iterate() {
    const url = buildGeminiStreamUrl(cfg.baseURL, params?.model)
    const body = anthropicRequestToGemini(params)

    const res = await cfg.fetchFn(url, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'accept': 'text/event-stream',
        'x-goog-api-key': cfg.apiKey,
      },
      body: JSON.stringify(body),
    })

    if (!res?.ok) {
      throw await buildGeminiHttpError(res)
    }

    if (res.body) {
      for await (const chunk of readSseJsonEvents(res.body)) {
        for (const event of translator.push(chunk)) yield event
      }
    }

    const { events, finalMessage: assembled } = translator.finish()
    finalMessage = assembled
    for (const event of events) yield event
  }

  const iterable = iterate()

  return {
    [Symbol.asyncIterator]() {
      return iterable
    },
    async finalMessage() {
      if (finalMessage === null) {
        for await (const _event of iterable) { /* drain */ }
      }
      return finalMessage
    },
  }
}
