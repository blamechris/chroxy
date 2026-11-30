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

const GEMINI_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Validate and normalize a Gemini API base URL. Rejects non-http(s) schemes,
 * embedded credentials (`user:pass@`), and query strings/fragments so an env
 * override cannot smuggle secrets or redirect to arbitrary schemes. Plain `http:`
 * is accepted for loopback hosts only.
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
  // The API key travels in a header: plain http is allowed only to this machine.
  if (parsed.protocol === 'http:' && !GEMINI_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Gemini API base URL must use https unless it points at a loopback host (localhost, 127.0.0.1 or [::1])')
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

// Stream bounds. A real Gemini event is a few KB (a long answer chunk, at most a
// few hundred KB with a large tool argument or inline image); these are far above
// that and far below anything that threatens the daemon's memory. Each is checked
// BEFORE the bytes are concatenated or parsed.
export const GEMINI_STREAM_LIMITS = Object.freeze({
  // One SSE line (UTF-16 code units). An upstream that never sends a newline would
  // otherwise grow the pending buffer without bound.
  maxLineChars: 1024 * 1024,
  // All `data:` lines of one event, before the blank-line delimiter (UTF-16 code
  // units). Bounds an upstream that sends `data:` lines but never ends the event.
  maxEventChars: 4 * 1024 * 1024,
  // Raw bytes of the whole response. Generous for the longest legitimate answer.
  maxTotalBytes: 32 * 1024 * 1024,
  // Bytes read of a non-2xx body: only a short diagnostic is built from it.
  maxErrorBodyBytes: 64 * 1024,
})

// No bytes for this long ends the turn. Gemini can think for a while before the
// first token, but not for two minutes without sending anything.
export const GEMINI_STREAM_IDLE_TIMEOUT_MS = 120_000

export const GEMINI_STREAM_TOO_LARGE = 'GEMINI_STREAM_TOO_LARGE'
export const GEMINI_STREAM_STALLED = 'GEMINI_STREAM_STALLED'

function streamError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

const tooLarge = (what) => streamError(GEMINI_STREAM_TOO_LARGE, `Gemini response stream exceeded the ${what} size limit`)
const stalled = () => streamError(GEMINI_STREAM_STALLED, 'Gemini stream stalled: no data was received within the idle limit')

/**
 * Race `promise` against an idle deadline. The timer is cleared on every exit
 * path; on expiry `onStall` runs (it aborts the request) and the race rejects.
 */
function withIdleDeadline(promise, idleMs, onStall) {
  let timer
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      // Reject BEFORE aborting: with a real fetch the abort errors the body stream
      // synchronously, and that AbortError must not win the race (it would read as a
      // user Stop). The stall flag in the caller backs this up.
      reject(stalled())
      onStall()
    }, idleMs)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/**
 * Uniform chunk reader over a web `ReadableStream` (getReader) or any async
 * iterable of chunks. `cancel()` never waits on a read that is still pending.
 */
function openChunkReader(body) {
  if (typeof body?.getReader === 'function') {
    const reader = body.getReader()
    return {
      next: () => reader.read(),
      cancel: async () => { try { await reader.cancel() } catch { /* already closed */ } },
    }
  }
  const it = body[Symbol.asyncIterator]()
  return {
    next: () => it.next(),
    cancel: async () => {
      if (typeof body.cancel === 'function') {
        await body.cancel().catch(() => {})
      } else if (typeof it.return === 'function') {
        // Queued behind a pending read on a generator: never awaited.
        Promise.resolve(it.return()).catch(() => {})
      }
    },
  }
}

const chunkBytes = (chunk) => (typeof chunk === 'string' ? Buffer.byteLength(chunk) : (chunk?.byteLength ?? 0))

/**
 * Parse a `ReadableStream<Uint8Array>` (or async iterable of chunks) carrying
 * Server-Sent Events into JSON-parsed `data:` payloads.
 *
 * Follows the SSE spec: strips at most ONE leading space after `data:`,
 * checks `signal?.aborted`, and cancels the underlying stream in `finally`
 * on abort or early exit so connections do not leak.
 *
 * Bounded: see GEMINI_STREAM_LIMITS (checked before concatenation / parsing) and
 * the idle deadline. The line scan is linear: only the new chunk is searched for
 * a newline, never the accumulated buffer.
 */
async function* readSseJsonEvents(body, signal, { limits = GEMINI_STREAM_LIMITS, idleMs = GEMINI_STREAM_IDLE_TIMEOUT_MS, onStall = () => {} } = {}) {
  const decoder = new TextDecoder()
  const reader = openChunkReader(body)
  let pending = '' // the incomplete trailing line
  let dataLines = []
  let dataChars = 0
  let totalBytes = 0

  function flushEvent() {
    if (dataLines.length === 0) return null
    const raw = dataLines.join('\n').trim()
    dataLines = []
    dataChars = 0
    if (!raw || raw === '[DONE]') return null
    try {
      return JSON.parse(raw)
    } catch (err) {
      throw withoutParseDiagnostic(err)
    }
  }

  // Handle one complete line (terminator already removed); returns a parsed event or null.
  function processLine(line) {
    if (line.length > limits.maxLineChars) throw tooLarge('line')
    if (line === '') return flushEvent()
    if (line.startsWith('data:')) {
      // SSE spec: remove a single leading U+0020 SPACE after `data:`, if present.
      const value = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
      dataChars += value.length + 1
      if (dataChars > limits.maxEventChars) throw tooLarge('event')
      dataLines.push(value)
    }
    return null
  }

  try {
    for (;;) {
      const { done, value: chunk } = await withIdleDeadline(reader.next(), idleMs, onStall)
      if (done) break
      if (signal?.aborted) {
        const abortErr = new Error('The operation was aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      totalBytes += chunkBytes(chunk)
      if (totalBytes > limits.maxTotalBytes) throw tooLarge('response')
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })

      let pos = 0
      for (;;) {
        const nl = text.indexOf('\n', pos)
        if (nl === -1) {
          if (pending.length + (text.length - pos) > limits.maxLineChars) throw tooLarge('line')
          pending += text.slice(pos)
          break
        }
        // +1: a trailing CR is part of the terminator, not of the line.
        if (pending.length + (nl - pos) > limits.maxLineChars + 1) throw tooLarge('line')
        let line = pending + text.slice(pos, nl)
        pending = ''
        if (line.endsWith('\r')) line = line.slice(0, -1)
        const parsed = processLine(line)
        if (parsed !== null) yield parsed
        pos = nl + 1
      }
    }

    pending += decoder.decode()
    if (pending.length > limits.maxLineChars) throw tooLarge('line')
    if (pending.endsWith('\r')) pending = pending.slice(0, -1)
    if (pending.length > 0) processLine(pending)
    const trailing = flushEvent()
    if (trailing !== null) yield trailing
  } finally {
    await reader.cancel()
  }
}

/**
 * Read at most `maxErrorBodyBytes` of a non-2xx body as text. The rest is never
 * read: the stream is cancelled once the cap is reached (the body is only used to
 * build a short diagnostic).
 */
async function readBoundedErrorText(res, { limits, idleMs, onStall }) {
  const max = limits.maxErrorBodyBytes
  if (res?.body && (typeof res.body.getReader === 'function' || typeof res.body[Symbol.asyncIterator] === 'function')) {
    const reader = openChunkReader(res.body)
    const parts = []
    let size = 0
    try {
      while (size < max) {
        const { done, value } = await withIdleDeadline(reader.next(), idleMs, onStall)
        if (done) break
        const bytes = typeof value === 'string' ? Buffer.from(value) : value
        const room = max - size
        parts.push(bytes.byteLength > room ? bytes.subarray(0, room) : bytes)
        size += Math.min(bytes.byteLength, room)
      }
    } finally {
      await reader.cancel()
    }
    return new TextDecoder().decode(Buffer.concat(parts))
  }
  if (typeof res?.text === 'function') {
    return String(await res.text()).slice(0, max)
  }
  return ''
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
async function buildGeminiHttpError(res, apiKey, readOpts) {
  let detail = ''
  try {
    const text = await readBoundedErrorText(res, readOpts)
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
 * @param {{ baseURL?: string, apiKey: string, fetchFn?: typeof fetch, streamIdleTimeoutMs?: number, streamLimits?: Partial<typeof GEMINI_STREAM_LIMITS> }} cfg
 * @returns {{ messages: { stream: (params: object, opts?: { signal?: AbortSignal }) => object } }}
 */
export function createAnthropicGeminiShimClient({ baseURL = DEFAULT_GEMINI_API_BASE_URL, apiKey, fetchFn = fetch, streamIdleTimeoutMs = GEMINI_STREAM_IDLE_TIMEOUT_MS, streamLimits = {} }) {
  const limits = { ...GEMINI_STREAM_LIMITS, ...streamLimits }
  return {
    messages: {
      stream(params = {}, opts = {}) {
        return createGeminiShimStream({ baseURL, apiKey, fetchFn, idleMs: streamIdleTimeoutMs, limits }, params, opts)
      },
    },
  }
}

function createGeminiShimStream(cfg, params, opts) {
  const userSignal = opts?.signal
  // The request is also aborted by our own idle deadline, so fetch gets a signal that
  // follows either; `signal` (the user's Stop) keeps its own meaning everywhere else.
  const stallController = new AbortController()
  const signal = userSignal
  const requestSignal = userSignal ? AbortSignal.any([userSignal, stallController.signal]) : stallController.signal
  let didStall = false
  const onStall = () => {
    didStall = true
    stallController.abort()
  }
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

      const res = await withIdleDeadline(Promise.resolve(cfg.fetchFn(url, {
        method: 'POST',
        // A misconfigured endpoint fails loudly; the key header is never replayed to a redirect target.
        redirect: 'error',
        signal: requestSignal,
        headers: {
          'content-type': 'application/json',
          'accept': 'text/event-stream',
          'x-goog-api-key': normalizeGeminiKey(cfg.apiKey),
        },
        body: JSON.stringify(body),
      })), cfg.idleMs, onStall)

      if (!res?.ok) {
        throw await buildGeminiHttpError(res, cfg.apiKey, { limits: cfg.limits, idleMs: cfg.idleMs, onStall })
      }

      let sawCandidate = false
      let blockReason = null

      if (res.body) {
        for await (const chunk of readSseJsonEvents(res.body, signal, { limits: cfg.limits, idleMs: cfg.idleMs, onStall })) {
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
      // Our own idle abort can surface as the request's AbortError (the body stream is
      // errored by the abort). It was a stall, not a Stop, unless the user also aborted.
      if (didStall && !userSignal?.aborted) err = stalled()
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
