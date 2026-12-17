/**
 * Prompt evaluator (#3068, Step 1 of the ladder).
 *
 * Single-shot Claude call that evaluates a user's draft message and returns
 * one of three verdicts:
 *
 *   - 'forward'  — the draft is clear, send as-is
 *   - 'rewrite'  — the draft is vague; here's a sharpened version
 *   - 'clarify'  — the draft is ambiguous in a way only the user can resolve
 *
 * This is the on-demand variant invoked from the dashboard "Evaluate" button.
 * The auto-intercept-every-message variant proposed in the original issue is
 * deliberately deferred until we measure whether the manual variant actually
 * gets used (Step 2 of the ladder).
 *
 * Auth: reads ANTHROPIC_API_KEY from the environment. We don't try to share
 * Claude Code's OAuth credentials here — a Step 1.5 follow-up can add that
 * if missing-key turns out to be the dominant friction point.
 */
import { isSafeRegexSource } from './utils/safe-regex.js'
import { boundedRegex } from './utils/bounded-regex.js'
import { requireStoredAnthropicKey } from './utils/claude-api-key-route.js'
import Anthropic from '@anthropic-ai/sdk'
import { createLogger } from './logger.js'

const log = createLogger('prompt-evaluator')

// Stable default; user can override via CHROXY_EVALUATOR_MODEL. We default to
// opus because the evaluator's job is to catch things a cheaper session model
// would miss — using a less capable evaluator defeats the point of the feature.
// Kept in sync with the canonical Opus id used elsewhere in the server
// (see packages/server/src/models.js — `claude-opus-4-8`).
const DEFAULT_MODEL = 'claude-opus-4-8'

// Cap the response so a runaway evaluator can't burn the whole context window
// on its 'reasoning' field.
const MAX_OUTPUT_TOKENS = 1024

// #3651 — deadline for the Anthropic round-trip. The auto-evaluator hook
// (#3186) awaits `evaluateDraft` on the user_input hot path; without a cap
// a hung promise (network partition, slow upstream, 503 with no body) would
// block the user's input indefinitely. 30s is long enough for an Opus
// extended-thinking call, short enough to keep the dashboard usable. Operators
// can override via CHROXY_EVALUATOR_TIMEOUT_MS or per-call `timeoutMs`.
const DEFAULT_TIMEOUT_MS = 30_000

const SYSTEM_PROMPT = `You are a prompt evaluator. A user is about to send the draft below to a coding assistant. Your job is to decide ONE of three outcomes:

1. "forward"  — The draft is clear and well-specified. The assistant has enough to act.
2. "rewrite"  — The draft is vague, under-specified, or would clearly produce a better result if sharpened. Provide a tightened rewrite.
3. "clarify"  — The draft is ambiguous in a way only the user can resolve (e.g. multiple valid interpretations, missing critical context). Provide a focused clarifying question.

Be conservative. Prefer "forward" unless there is a real improvement to be made — most everyday prompts ("yes do it", "fix that bug", "go ahead") are fine as-is. Reserve "rewrite" for cases where you can materially improve the chance of a good answer. Reserve "clarify" for genuine ambiguity, not for asking the user to write more.

You MUST reply with a single JSON object and nothing else. No prose before or after. Schema:

{
  "verdict": "forward" | "rewrite" | "clarify",
  "rewritten": string | null,
  "clarification": string | null,
  "reasoning": string
}

Rules:
- "rewritten" MUST be a non-empty string when verdict is "rewrite", and null otherwise.
- "clarification" MUST be a non-empty, single-question string when verdict is "clarify", and null otherwise.
- "reasoning" is always a 1-2 sentence explanation of your decision, addressed to the user.`

const VALID_VERDICTS = new Set(['forward', 'rewrite', 'clarify'])

// Minimum length (after trim) for a draft to be worth evaluating. Below this
// the message is almost certainly a continuation/ack ("y", "go ahead", "do it
// please") that won't benefit from an evaluator round-trip.
const SKIP_MIN_LENGTH = 20

// Default continuation/ack pattern. Matches single-word affirmatives and a few
// common short phrases ("looks good", "sounds good", "run it"). Anchored to
// the full string so substantive messages that happen to start with "yes" or
// "ok" still get evaluated.
const DEFAULT_SKIP_PATTERN = /^(y|n|yes|no|go|continue|run it|ok|okay|sure|sounds good|looks good|do it)\.?$/i

/**
 * Decide whether a draft message is too trivial to be worth running through
 * `evaluateDraft`. The auto-evaluator hook (sibling sub-task) consults this
 * before paying for an Anthropic round-trip.
 *
 * Returns `true` to SKIP evaluation (forward the message as-is).
 *
 * Skip rules:
 *   - Non-string or empty (after trim) — nothing to evaluate
 *   - Length (after trim) < SKIP_MIN_LENGTH (20)
 *   - Matches the default continuation regex, OR a session-supplied
 *     `promptEvaluatorSkipPattern` regex source
 *
 * @param {unknown} message - The draft user message
 * @param {object} [config]
 * @param {string} [config.promptEvaluatorSkipPattern] - Per-session regex
 *   source string to OR with the default pattern. Malformed sources are
 *   logged and ignored — the default pattern still applies.
 * @returns {boolean} true if the message should skip the evaluator
 */
export function shouldSkipEvaluator(message, config = {}) {
  // Default rules only. A configured custom pattern is NOT run here: that would
  // run an arbitrary backtracking pattern on the event loop. Use
  // shouldSkipEvaluatorAsync for the full decision.
  void config
  if (typeof message !== 'string') return true
  const trimmed = message.trim()
  if (!trimmed) return true
  if (trimmed.length < SKIP_MIN_LENGTH) return true

  if (DEFAULT_SKIP_PATTERN.test(trimmed)) return true

  return false
}

/**
 * The full skip decision: the default rules (synchronous), then the configured
 * custom pattern, run through the bounded matcher (utils/bounded-regex.js): in a
 * worker, with a per-match deadline and a cap on the tested text. A pattern that
 * runs out its deadline counts as NO MATCH, so the message is evaluated normally,
 * which is the conservative outcome (nothing is skipped on the strength of a
 * match that was never found). A malformed or pre-filter-refused pattern is
 * ignored the same way.
 *
 * @param {unknown} message
 * @param {{ promptEvaluatorSkipPattern?: string }} [config]
 * @param {{ test(source: string, text: string, key?: string): Promise<boolean> }} [matcher] test seam
 * @param {string} [key] caller identity for the matcher's per-caller queue bound
 * @returns {Promise<boolean>} true if the message should skip the evaluator
 */
export async function shouldSkipEvaluatorAsync(message, config = {}, matcher = boundedRegex, key = '') {
  if (shouldSkipEvaluator(message)) return true
  const customSource = config?.promptEvaluatorSkipPattern
  if (typeof customSource === 'string' && customSource.length > 0) {
    // Validated and cached on the main thread (one warning per bad source); the
    // match itself runs in the worker.
    if (_compileSkipPattern(customSource) === null) return false
    return matcher.test(customSource, message.trim(), key)
  }
  return false
}

// Compiled-regex cache keyed by source string. Avoids recompiling on every
// `shouldSkipEvaluatorAsync` call (the auto-evaluator hook runs this on the
// `user_input` hot path). Stores `null` for invalid sources so we don't
// re-warn on every message either.
//
// Bounded by SKIP_PATTERN_CACHE_MAX so a session that flips through many
// distinct patterns can't grow the cache unboundedly. LRU-ish eviction:
// when full we drop the oldest insertion (Map preserves insertion order).
const SKIP_PATTERN_CACHE_MAX = 64
const _skipPatternCache = new Map()

/**
 * Compile a user-supplied regex source, with caching for the hot path.
 * Returns null for invalid sources so the caller falls back to the default
 * pattern only. The warning log is intentionally GENERIC — the regex source
 * is user-supplied config and `log.warn` is fanned out to paired WS clients
 * via `log_entry` events, so echoing the raw source / the SDK's error
 * message would create a config-leak channel.
 */
function _compileSkipPattern(source) {
  if (_skipPatternCache.has(source)) return _skipPatternCache.get(source)
  let compiled = null
  try {
    // Pre-filtered before it is accepted (utils/safe-regex.js). The pattern is
    // never RUN here: matching happens in a bounded worker (utils/bounded-regex.js).
    if (!isSafeRegexSource(source)) throw new Error('unsafe pattern')
    compiled = new RegExp(source, 'i')
  } catch {
    log.warn('Invalid promptEvaluatorSkipPattern (rejected source); falling back to default skip pattern only')
  }
  if (_skipPatternCache.size >= SKIP_PATTERN_CACHE_MAX) {
    // Evict the oldest entry — Map iteration order is insertion order.
    const oldestKey = _skipPatternCache.keys().next().value
    _skipPatternCache.delete(oldestKey)
  }
  _skipPatternCache.set(source, compiled)
  return compiled
}

/**
 * Reset the compiled-pattern cache. Test-only — production code should
 * never need this. Exported so tests can isolate one another.
 */
export function _resetSkipPatternCache() {
  _skipPatternCache.clear()
}

/**
 * Evaluate a draft user message.
 *
 * @param {object} args
 * @param {string} args.draft - The user's draft message (required, non-empty)
 * @param {string} [args.cwd] - Session cwd, included in the user prompt for context
 * @param {string} [args.model] - Anthropic model id (default: claude-opus-4-8
 *   or value of CHROXY_EVALUATOR_MODEL)
 * @param {string} [args.apiKey] - Anthropic API key (default: ANTHROPIC_API_KEY env)
 * @param {boolean} [args.storedApiKey] - #9747: the draft belongs to a session on
 *   the stored Anthropic key: use that key on Anthropic's own API, or throw.
 * @param {object} [args.client] - Test seam: pre-built Anthropic client (skips
 *   construction). Used by tests to inject a stub.
 * @param {number} [args.timeoutMs] - Deadline for the Anthropic round-trip
 *   (default: CHROXY_EVALUATOR_TIMEOUT_MS env or 30000). On expiry the call
 *   aborts and `evaluateDraft` rejects with code 'EVALUATOR_TIMEOUT'. The
 *   handler treats this the same as 'EVALUATOR_API_ERROR' (fail-open: forward
 *   the original draft). See #3651.
 * @returns {Promise<{
 *   verdict: 'forward' | 'rewrite' | 'clarify',
 *   rewritten: string | null,
 *   clarification: string | null,
 *   reasoning: string,
 * }>}
 */
export async function evaluateDraft({ draft, cwd, model, apiKey, storedApiKey = false, client, timeoutMs } = {}) {
  if (typeof draft !== 'string' || !draft.trim()) {
    throw new Error('evaluateDraft: draft must be a non-empty string')
  }

  const resolvedKey = storedApiKey ? requireStoredAnthropicKey() : apiKey || process.env.ANTHROPIC_API_KEY
  if (!client && !resolvedKey) {
    const err = new Error(
      'ANTHROPIC_API_KEY is not set. The prompt evaluator needs an Anthropic API key — set ANTHROPIC_API_KEY in the chroxy server environment to use this feature.',
    )
    err.code = 'EVALUATOR_NO_API_KEY'
    throw err
  }

  const anthropic = client || new Anthropic({
    apiKey: resolvedKey,
    // Not the bearer token or endpoint the daemon's environment may carry.
    ...(storedApiKey ? { authToken: null, baseURL: 'https://api.anthropic.com' } : {}),
  })
  const resolvedModel = model || process.env.CHROXY_EVALUATOR_MODEL || DEFAULT_MODEL

  const userMessage = cwd
    ? `Session cwd: ${cwd}\n\nDraft message:\n${draft}`
    : `Draft message:\n${draft}`

  const resolvedTimeoutMs = _resolveTimeoutMs(timeoutMs)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), resolvedTimeoutMs)

  let response
  try {
    response = await anthropic.messages.create(
      {
        model: resolvedModel,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userMessage }],
      },
      { signal: controller.signal },
    )
  } catch (err) {
    // #3651 — distinguish a timeout-driven abort from an upstream API error.
    // `controller.signal.aborted` is true iff our setTimeout fired (we never
    // abort for any other reason in this function), so it's the most
    // reliable signal even if the SDK surfaces the rejection without an
    // AbortError name. EVALUATOR_TIMEOUT bypasses the API-error sanitizer
    // because there is no upstream status to surface. The auto-evaluator
    // handler treats it the same as EVALUATOR_API_ERROR (fail-open: forward
    // original draft) — see input-handlers.js fail-open catch.
    if (controller.signal.aborted) {
      const timeoutErr = new Error(`Evaluator request timed out after ${resolvedTimeoutMs}ms`)
      timeoutErr.code = 'EVALUATOR_TIMEOUT'
      timeoutErr.cause = err
      log.warn(`Anthropic API call timed out after ${resolvedTimeoutMs}ms`)
      throw timeoutErr
    }
    // Log the sanitized bucket only — `log.warn` is fanned out to paired WS
    // clients as `log_entry` events (see addLogListener in ws-server.js), so
    // the raw upstream message is just as much of a leak channel as the
    // `evaluate_draft_result.error.message` payload we already sanitize.
    const sanitized = _sanitizeApiError(err)
    log.warn(`Anthropic API call failed: ${sanitized}`)
    const wrapped = new Error(sanitized)
    wrapped.code = 'EVALUATOR_API_ERROR'
    // #3100: surface the upstream HTTP status so the WS handler (and
    // dashboard) can branch on auth vs rate-limit vs 5xx without parsing
    // the sanitized message string. Only set when the SDK gave us a real
    // numeric status — network errors and timeouts leave it undefined.
    if (typeof err?.status === 'number') {
      wrapped.status = err.status
    }
    wrapped.cause = err
    throw wrapped
  } finally {
    // Clear the timer regardless of outcome so we never leak a pending
    // setTimeout into the event loop. clearTimeout is a no-op if the timer
    // already fired (the abort path above) or hasn't fired (fast-path).
    clearTimeout(timer)
  }

  const text = _extractText(response)
  return _parseEvaluatorResponse(text)
}

/**
 * Resolve the timeout in milliseconds for a single evaluator call.
 *
 * Precedence: explicit `timeoutMs` arg > `CHROXY_EVALUATOR_TIMEOUT_MS` env >
 * `DEFAULT_TIMEOUT_MS`. Non-numeric, non-positive, or oversized values are
 * rejected and fall through to the next source — we never want a 0/negative
 * deadline to silently turn into "abort instantly", and Node `setTimeout`
 * clamps delays above the i32 ceiling (`MAX_SAFE_TIMEOUT`, ~24.8 days) down
 * to 1ms, which would turn a misconfigured "very large" timeout into a near-
 * immediate abort. Reject oversized values rather than silently clamping —
 * the operator gets the default (and a misconfigured env var doesn't
 * silently break the feature).
 */
const MAX_SAFE_TIMEOUT_MS = 2_147_483_647
function _resolveTimeoutMs(arg) {
  if (typeof arg === 'number' && Number.isFinite(arg) && arg > 0 && arg <= MAX_SAFE_TIMEOUT_MS) return arg
  const envSource = process.env.CHROXY_EVALUATOR_TIMEOUT_MS
  if (typeof envSource === 'string' && envSource.length > 0) {
    const parsed = Number.parseInt(envSource, 10)
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_SAFE_TIMEOUT_MS) return parsed
  }
  return DEFAULT_TIMEOUT_MS
}

/**
 * Map an Anthropic SDK / network error to a sanitized, client-safe message.
 *
 * The raw `err.message` from `@anthropic-ai/sdk` can leak internals — request
 * IDs, account/billing hints, IPs, model identifiers — that we don't want to
 * fan out to every paired WS client. We bucket on `err.status` (the SDK's
 * `APIError` exposes it) and fall back to a generic string. The original
 * error is attached to `wrapped.cause` for in-process propagation; the
 * server logger is string-only and doesn't auto-stringify causes, so
 * `wrapped.cause` is NOT visible in `log_entry` broadcasts.
 */
function _sanitizeApiError(err) {
  const status = typeof err?.status === 'number' ? err.status : null
  if (status === 401 || status === 403) {
    return 'Evaluator authentication failed (check ANTHROPIC_API_KEY)'
  }
  if (status === 429) {
    return 'Evaluator rate limited'
  }
  if (status !== null && status >= 500 && status < 600) {
    return 'Evaluator service unavailable'
  }
  if (status === null) {
    return 'Evaluator network error'
  }
  return 'Evaluator API call failed'
}

/**
 * Extract the assistant text from a messages.create response.
 * The SDK returns content as an array of typed blocks; we want the first text block.
 */
function _extractText(response) {
  const blocks = Array.isArray(response?.content) ? response.content : []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text
  }
  return ''
}

/**
 * Parse and validate the model's JSON response.
 * Throws EVALUATOR_BAD_RESPONSE if the response isn't usable so the handler
 * can surface a specific error to the client instead of silently 'forward'-ing.
 */
function _parseEvaluatorResponse(text) {
  const trimmed = (text || '').trim()
  if (!trimmed) {
    const err = new Error('Evaluator returned an empty response')
    err.code = 'EVALUATOR_BAD_RESPONSE'
    throw err
  }

  // Models occasionally wrap the JSON in ```json fences despite instructions.
  // Strip the most common wrapper before parsing.
  const unwrapped = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')

  let parsed
  try {
    parsed = JSON.parse(unwrapped)
  } catch (err) {
    const wrapped = new Error(`Evaluator returned invalid JSON: ${err.message}`)
    wrapped.code = 'EVALUATOR_BAD_RESPONSE'
    throw wrapped
  }

  if (!parsed || typeof parsed !== 'object') {
    const err = new Error('Evaluator response was not a JSON object')
    err.code = 'EVALUATOR_BAD_RESPONSE'
    throw err
  }

  const verdict = parsed.verdict
  if (!VALID_VERDICTS.has(verdict)) {
    const err = new Error(`Evaluator returned an unknown verdict: ${JSON.stringify(verdict)}`)
    err.code = 'EVALUATOR_BAD_RESPONSE'
    throw err
  }

  const rewritten = typeof parsed.rewritten === 'string' && parsed.rewritten.trim()
    ? parsed.rewritten.trim()
    : null
  const clarification = typeof parsed.clarification === 'string' && parsed.clarification.trim()
    ? parsed.clarification.trim()
    : null
  const reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning.trim() : ''

  if (verdict === 'rewrite' && !rewritten) {
    const err = new Error('Evaluator verdict was "rewrite" but no rewritten text was provided')
    err.code = 'EVALUATOR_BAD_RESPONSE'
    throw err
  }
  if (verdict === 'clarify' && !clarification) {
    const err = new Error('Evaluator verdict was "clarify" but no clarification question was provided')
    err.code = 'EVALUATOR_BAD_RESPONSE'
    throw err
  }

  return { verdict, rewritten, clarification, reasoning }
}
