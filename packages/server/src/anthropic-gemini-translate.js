/**
 * Pure translation between Anthropic Messages API shapes and Google Gemini
 * `v1beta` `generateContent` / `streamGenerateContent` REST shapes.
 *
 * `ClaudeByokSession` drives an `@anthropic-ai/sdk`-shaped client
 * (`client.messages.stream(...)`), consuming raw Anthropic SDK events
 * (`message_start` / `content_block_*` / `message_delta` / `message_stop`) and
 * reading `stream.finalMessage()`. To drive Google's Gemini API directly
 * without forking the BYOK agent loop, this module handles the pure,
 * side-effect-free request and stream translation; network I/O lives in
 * `anthropic-gemini-shim.js`.
 *
 * Key Gemini-specific behaviours preserved here (which an OpenAI-compat shim
 * drops):
 *   - `thought: true` parts stream as Anthropic `thinking_delta` blocks so
 *     Chroxy renders live thinking bubbles (`#6756`).
 *   - `thoughtSignature` on `functionCall`, `thought`, and `text` parts is
 *     preserved on assembled `finalMessage.content` blocks and round-tripped
 *     back into `contents` on subsequent tool rounds (required by Gemini
 *     thinking models during multi-turn tool use).
 *   - Model-aware `thinkingConfig`: Gemini 2.5 uses integer `thinkingBudget`,
 *     Gemini 3+/4+ uses `thinkingLevel`, and non-thinking Gemini 1.5/2.0 models
 *     omit `thinkingConfig` to avoid HTTP 400 rejections.
 *   - `usageMetadata.cachedContentTokenCount` maps onto
 *     `cache_read_input_tokens` and is subtracted from `input_tokens` so
 *     `computePromptCostUsd` never double-bills cached prompt tokens.
 */

import { randomUUID } from 'node:crypto'

// Strict allowlist of OpenAPI 3.0 Schema fields accepted by Gemini `v1beta`
// `FunctionDeclaration.parameters` protobuf JSON parsing.
const ALLOWED_SCALAR_SCHEMA_KEYS = new Set([
  'description',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'propertyOrdering',
])

const ALLOWED_GEMINI_FORMATS = new Set([
  'float',
  'double',
  'int32',
  'int64',
  'enum',
  'date-time',
])

const ALLOWED_GEMINI_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
])

/**
 * Normalize a JSON Schema (e.g. an Anthropic `input_schema` from built-in or
 * MCP tools) into the strict OpenAPI 3.0 subset accepted by Gemini
 * `functionDeclarations`. Pure and recursive; never mutates the input.
 *
 * Unlike a blacklist, an allowlist prevents unknown JSON Schema keywords
 * (`$ref`, `allOf`, `additionalProperties`, `not`, `if`/`then`, unsupported
 * `format` values) from causing Gemini HTTP 400 `Unknown name` rejections.
 *
 * @param {*} schema
 * @returns {object}
 */
export function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object' }
  }

  const out = {}
  let nullable = Boolean(schema.nullable)

  // Handle `const` → single-element string `enum` (Gemini Schema.enum requires
  // `type: 'string'` and string elements).
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    out.type = 'string'
    out.enum = [String(schema.const)]
  }

  // Handle `type: ['string', 'null']` → `type: 'string', nullable: true`.
  if (!out.type) {
    if (Array.isArray(schema.type)) {
      const nonNull = schema.type.filter((t) => t !== 'null' && ALLOWED_GEMINI_TYPES.has(t))
      if (schema.type.includes('null')) nullable = true
      if (nonNull.length > 0) out.type = nonNull[0]
    } else if (typeof schema.type === 'string' && ALLOWED_GEMINI_TYPES.has(schema.type)) {
      out.type = schema.type
    }
  }

  // Handle simple `anyOf` / `oneOf` nullable unions (`[{ type: 'string' }, { type: 'null' }]`).
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null
  if (union && !out.type) {
    const nonNullBranches = union.filter((b) => b && typeof b === 'object' && b.type !== 'null')
    if (nonNullBranches.length < union.length) nullable = true
    if (nonNullBranches.length === 1) {
      Object.assign(out, sanitizeSchemaForGemini(nonNullBranches[0]))
    } else if (nonNullBranches.length > 1) {
      out.anyOf = nonNullBranches.map((b) => sanitizeSchemaForGemini(b))
    }
  }

  if (typeof schema.format === 'string' && ALLOWED_GEMINI_FORMATS.has(schema.format)) {
    out.format = schema.format
  }

  for (const key of ALLOWED_SCALAR_SCHEMA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) continue
    const val = schema[key]
    if (val === undefined || val === null) continue
    out[key] = val
  }

  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    const props = {}
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      props[propName] = sanitizeSchemaForGemini(propSchema)
    }
    if (Object.keys(props).length > 0) {
      out.properties = props
      if (!out.type) out.type = 'object'
    }
  }

  if (schema.items && typeof schema.items === 'object') {
    out.items = Array.isArray(schema.items)
      ? sanitizeSchemaForGemini(schema.items[0])
      : sanitizeSchemaForGemini(schema.items)
    if (!out.type) out.type = 'array'
  }

  if (Array.isArray(schema.required) && out.properties) {
    const propKeys = new Set(Object.keys(out.properties))
    const req = schema.required.filter((k) => typeof k === 'string' && propKeys.has(k))
    if (req.length > 0) out.required = req
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    // Gemini `Schema.enum` requires `type: 'string'` and string elements.
    out.type = 'string'
    out.enum = schema.enum.map((v) => String(v))
  }

  if (nullable) out.nullable = true
  return out
}

/**
 * Extract plain string text from an Anthropic `tool_result.content` field
 * (which may be a string or an array of content blocks).
 */
function toolResultContentToString(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : ''))
      .join('')
  }
  return ''
}

/**
 * Build a `tool_use_id → tool_name` lookup across the Anthropic message history
 * so Gemini `functionResponse` parts carry the matching function name.
 */
function buildToolNameIndex(messages) {
  const index = new Map()
  for (const msg of messages || []) {
    if (!Array.isArray(msg?.content)) continue
    for (const block of msg.content) {
      if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        index.set(block.id, block.name)
      }
    }
  }
  return index
}

/**
 * Convert a single Anthropic message into a Gemini `Content` object
 * (`{ role: 'user' | 'model', parts: [...] }`).
 */
function anthropicMessageToGemini(msg, toolNames) {
  const role = msg.role === 'assistant' ? 'model' : 'user'
  const { content } = msg

  if (typeof content === 'string') {
    return { role, parts: [{ text: content }] }
  }
  if (!Array.isArray(content)) {
    return { role, parts: [{ text: '' }] }
  }

  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue

    if (block.type === 'thinking') {
      const part = { thought: true, text: typeof block.thinking === 'string' ? block.thinking : '' }
      if (typeof block.signature === 'string' && block.signature.length > 0) {
        part.thoughtSignature = block.signature
      }
      parts.push(part)
    } else if (block.type === 'text') {
      const part = { text: typeof block.text === 'string' ? block.text : '' }
      if (typeof block.thoughtSignature === 'string' && block.thoughtSignature.length > 0) {
        part.thoughtSignature = block.thoughtSignature
      }
      parts.push(part)
    } else if (block.type === 'image' && block.source?.type === 'base64') {
      parts.push({
        inlineData: {
          mimeType: block.source.media_type || 'image/png',
          data: block.source.data || '',
        },
      })
    } else if (block.type === 'tool_use') {
      const fnCall = {
        name: block.name || 'unknown',
        args: block.input && typeof block.input === 'object' && !Array.isArray(block.input) ? block.input : {},
      }
      if (typeof block.id === 'string' && block.id.length > 0) {
        fnCall.id = block.id
      }
      const part = { functionCall: fnCall }
      if (typeof block.thoughtSignature === 'string' && block.thoughtSignature.length > 0) {
        part.thoughtSignature = block.thoughtSignature
      }
      parts.push(part)
    } else if (block.type === 'tool_result') {
      const name = (typeof block.tool_use_id === 'string' && toolNames.get(block.tool_use_id)) || block.name || 'unknown'
      const text = toolResultContentToString(block.content)
      const fnResp = {
        name,
        response: block.is_error ? { error: text } : { result: text },
      }
      if (typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0) {
        fnResp.id = block.tool_use_id
      }
      parts.push({ functionResponse: fnResp })
    }
  }

  if (parts.length === 0) {
    parts.push({ text: '' })
  }
  return { role, parts }
}

/**
 * Merge adjacent Gemini contents that share the same role. Gemini requires
 * strictly alternating `user` / `model` turns in `contents`.
 */
function mergeAdjacentRoles(contents) {
  const merged = []
  for (const item of contents) {
    const prev = merged[merged.length - 1]
    if (prev && prev.role === item.role) {
      prev.parts.push(...item.parts)
    } else {
      merged.push({ role: item.role, parts: [...item.parts] })
    }
  }
  return merged
}

/**
 * Translate Anthropic `tool_choice` to Gemini `toolConfig.functionCallingConfig`.
 */
function mapToolChoice(tc) {
  if (!tc || typeof tc !== 'object') return undefined
  if (tc.type === 'auto') return { functionCallingConfig: { mode: 'AUTO' } }
  if (tc.type === 'any') return { functionCallingConfig: { mode: 'ANY' } }
  if (tc.type === 'none') return { functionCallingConfig: { mode: 'NONE' } }
  if (tc.type === 'tool' && typeof tc.name === 'string') {
    return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [tc.name] } }
  }
  return undefined
}

/**
 * Map a symbolic thinking effort token to an integer token budget for Gemini
 * 2.5 models (which accept `thinkingBudget` and reject `thinkingLevel`).
 */
function thinkingLevelToGemini25Budget(level) {
  const normalized = level.toLowerCase()
  switch (normalized) {
    case 'none':
      return 0
    case 'minimal':
      return 1024
    case 'low':
      return 2048
    case 'medium':
      return 8192
    case 'high':
      return 24576
    case 'max':
      return 32768
    default:
      return 8192
  }
}

/**
 * Translate Anthropic/Chroxy `thinking` config onto Gemini `thinkingConfig`,
 * accounting for model-generation API differences:
 *   - Gemini 1.5 / 2.0 (non-thinking) → omit `thinkingConfig` (prevents HTTP 400)
 *   - Gemini 2.5 → translate effort levels to integer `thinkingBudget`
 *   - Gemini 3+ / 4+ / preview → send `thinkingLevel` directly
 *
 * Accepts:
 *   - `{ thinkingLevel: string }` (model-defined effort token)
 *   - `{ type: 'enabled', budget_tokens: number }`
 *   - `{ type: 'disabled' }`
 */
function mapThinkingConfig(thinking, model) {
  if (!thinking || typeof thinking !== 'object') return undefined

  const modelId = typeof model === 'string' ? model.trim().replace(/^models\//, '') : ''
  // Legacy Gemini 1.5 and 2.0 (non-thinking) models reject thinkingConfig.
  if (/^gemini-(?:1\.5|2\.0)(?:-|$)/i.test(modelId) && !/thinking/i.test(modelId)) {
    return undefined
  }

  if (thinking.type === 'disabled') {
    return { thinkingBudget: 0 }
  }

  const cfg = { includeThoughts: true }
  if (typeof thinking.thinkingLevel === 'string' && thinking.thinkingLevel.length > 0) {
    // Gemini 2.5 uses integer `thinkingBudget` rather than `thinkingLevel`.
    if (/^gemini-2\.5(?:-|$)/i.test(modelId)) {
      cfg.thinkingBudget = thinkingLevelToGemini25Budget(thinking.thinkingLevel)
      return cfg
    }
    cfg.thinkingLevel = thinking.thinkingLevel.toUpperCase()
    return cfg
  }
  if (typeof thinking.budget_tokens === 'number' && Number.isFinite(thinking.budget_tokens) && thinking.budget_tokens >= 0) {
    cfg.thinkingBudget = Math.floor(thinking.budget_tokens)
    return cfg
  }
  if (thinking.type === 'enabled' || thinking.type === 'adaptive') {
    return cfg
  }
  return undefined
}

/**
 * Translate Anthropic `messages.stream` params into a Gemini `generateContent`
 * request body.
 *
 * @param {object} [params]
 * @returns {object}
 */
export function anthropicRequestToGemini(params = {}) {
  const toolNames = buildToolNameIndex(params.messages)
  const rawContents = (params.messages || []).map((m) => anthropicMessageToGemini(m, toolNames))
  const out = {
    contents: mergeAdjacentRoles(rawContents),
  }

  // System instruction: Anthropic passes a string or array of text blocks.
  if (typeof params.system === 'string' && params.system.length > 0) {
    out.systemInstruction = { parts: [{ text: params.system }] }
  } else if (Array.isArray(params.system)) {
    const sysText = params.system
      .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
      .map((b) => b.text)
      .join('\n\n')
    if (sysText.length > 0) {
      out.systemInstruction = { parts: [{ text: sysText }] }
    }
  }

  if (Array.isArray(params.tools) && params.tools.length > 0) {
    out.tools = [
      {
        functionDeclarations: params.tools.map((t) => {
          const decl = {
            name: t.name,
            description: t.description || '',
          }
          if (t.input_schema) {
            const sanitized = sanitizeSchemaForGemini(t.input_schema)
            // Gemini `v1beta` rejects `OBJECT` parameter schemas with zero
            // properties; omit `parameters` altogether for parameterless tools.
            const isEmptyObject = sanitized.type === 'object'
              && (!sanitized.properties || Object.keys(sanitized.properties).length === 0)
            if (!isEmptyObject) {
              decl.parameters = sanitized
            }
          }
          return decl
        }),
      },
    ]
  }

  const toolConfig = mapToolChoice(params.tool_choice)
  if (toolConfig) out.toolConfig = toolConfig

  const generationConfig = {}
  if (typeof params.max_tokens === 'number' && Number.isFinite(params.max_tokens) && params.max_tokens > 0) {
    generationConfig.maxOutputTokens = params.max_tokens
  }
  if (typeof params.temperature === 'number' && Number.isFinite(params.temperature)) {
    generationConfig.temperature = params.temperature
  }
  const thinkingConfig = mapThinkingConfig(params.thinking, params.model)
  if (thinkingConfig) {
    generationConfig.thinkingConfig = thinkingConfig
  }
  if (Object.keys(generationConfig).length > 0) {
    out.generationConfig = generationConfig
  }

  return out
}

// ---------------------------------------------------------------------------
// Response: Gemini SSE JSON chunks → Anthropic SDK event sequence
// ---------------------------------------------------------------------------

/**
 * Map a Gemini `finishReason` onto an Anthropic `stop_reason`.
 */
export function mapGeminiFinishReason(reason) {
  switch (reason) {
    case 'STOP':
      return 'end_turn'
    case 'MAX_TOKENS':
      return 'max_tokens'
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'stop_sequence'
    default:
      return reason ? 'end_turn' : null
  }
}

function finiteNonNeg(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * Map Gemini `usageMetadata` onto Anthropic's usage shape.
 *
 * Gemini's `promptTokenCount` INCLUDES `cachedContentTokenCount`. Anthropic's
 * `input_tokens` excludes `cache_read_input_tokens` (and `computePromptCostUsd`
 * charges them at separate rates), so subtract cached tokens from `input_tokens`.
 * Thinking tokens (`thoughtsTokenCount`) are billed as output tokens by Google.
 */
export function mapGeminiUsage(usageMetadata) {
  if (!usageMetadata || typeof usageMetadata !== 'object') {
    return {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }
  }
  const promptTokens = finiteNonNeg(usageMetadata.promptTokenCount)
  const cachedTokens = finiteNonNeg(usageMetadata.cachedContentTokenCount)
  const candidateTokens = finiteNonNeg(usageMetadata.candidatesTokenCount)
  const thoughtTokens = finiteNonNeg(usageMetadata.thoughtsTokenCount)
  return {
    input_tokens: Math.max(0, promptTokens - cachedTokens),
    output_tokens: candidateTokens + thoughtTokens,
    cache_read_input_tokens: cachedTokens,
    cache_creation_input_tokens: 0,
  }
}

/**
 * Stateful (I/O-free) fold of a Gemini `streamGenerateContent` SSE chunk stream
 * into the Anthropic SDK event sequence consumed by `ClaudeByokSession`, plus
 * the assembled `finalMessage`.
 *
 * @param {{ model?: string, makeToolCallId?: () => string }} [opts]
 */
export function createGeminiStreamTranslator(opts = {}) {
  let started = false
  let nextBlockIndex = 0
  let activeTextBlock = null // { index, text, thoughtSignature }
  let activeThinkingBlock = null // { index, thinking, signature }
  let pendingLeadingSignature = null
  const blocks = [] // assembled content blocks in emission order
  let hasToolCalls = false
  let finishReason = null
  let usageMetadata = null
  let model = opts.model ?? null
  let responseId = null
  const makeToolCallId = typeof opts.makeToolCallId === 'function'
    ? opts.makeToolCallId
    : () => `gemini-call-${randomUUID()}`

  function ensureStarted(chunk) {
    if (started) return []
    started = true
    if (typeof chunk?.modelVersion === 'string' && chunk.modelVersion.length > 0) {
      model = chunk.modelVersion
    }
    if (typeof chunk?.responseId === 'string' && chunk.responseId.length > 0) {
      responseId = chunk.responseId
    } else {
      responseId = `gemini-msg-${randomUUID()}`
    }
    return [
      {
        type: 'message_start',
        message: {
          id: responseId,
          model,
          role: 'assistant',
          content: [],
          usage: mapGeminiUsage(null),
        },
      },
    ]
  }

  function closeThinkingBlock() {
    if (!activeThinkingBlock) return []
    const ev = [{ type: 'content_block_stop', index: activeThinkingBlock.index }]
    activeThinkingBlock = null
    return ev
  }

  function closeTextBlock() {
    if (!activeTextBlock) return []
    const ev = [{ type: 'content_block_stop', index: activeTextBlock.index }]
    activeTextBlock = null
    return ev
  }

  function push(chunk) {
    const events = []
    if (!chunk || typeof chunk !== 'object') return events

    events.push(...ensureStarted(chunk))

    if (chunk.usageMetadata && typeof chunk.usageMetadata === 'object') {
      usageMetadata = usageMetadata ? { ...usageMetadata, ...chunk.usageMetadata } : { ...chunk.usageMetadata }
    }

    const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined
    if (!candidate) return events

    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : []
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue

      // 1. Thinking part (`thought: true`)
      if (part.thought === true) {
        events.push(...closeTextBlock())
        const deltaText = typeof part.text === 'string' ? part.text : ''
        if (!activeThinkingBlock) {
          activeThinkingBlock = {
            index: nextBlockIndex++,
            thinking: '',
            signature: pendingLeadingSignature,
          }
          pendingLeadingSignature = null
          blocks.push({ type: 'thinking', ref: activeThinkingBlock })
          events.push({
            type: 'content_block_start',
            index: activeThinkingBlock.index,
            content_block: { type: 'thinking', thinking: '' },
          })
        }
        if (deltaText.length > 0) {
          activeThinkingBlock.thinking += deltaText
          events.push({
            type: 'content_block_delta',
            index: activeThinkingBlock.index,
            delta: { type: 'thinking_delta', thinking: deltaText },
          })
        }
        if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
          activeThinkingBlock.signature = part.thoughtSignature
        }
        continue
      }

      // 2. Function call part
      if (part.functionCall && typeof part.functionCall === 'object') {
        events.push(...closeThinkingBlock())
        events.push(...closeTextBlock())
        hasToolCalls = true
        const fc = part.functionCall
        const id = typeof fc.id === 'string' && fc.id.length > 0
          ? fc.id
          : makeToolCallId()
        const name = typeof fc.name === 'string' && fc.name.length > 0 ? fc.name : 'unknown'
        const input = fc.args && typeof fc.args === 'object' && !Array.isArray(fc.args) ? fc.args : {}
        const blockIndex = nextBlockIndex++
        const sig = typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
          ? part.thoughtSignature
          : pendingLeadingSignature
        pendingLeadingSignature = null
        const toolEntry = {
          index: blockIndex,
          id,
          name,
          input,
          thoughtSignature: sig || null,
        }
        blocks.push({ type: 'tool_use', ref: toolEntry })
        events.push({
          type: 'content_block_start',
          index: blockIndex,
          content_block: { type: 'tool_use', id, name, input: {} },
        })
        const partialJson = JSON.stringify(input)
        if (partialJson.length > 0) {
          events.push({
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: partialJson },
          })
        }
        events.push({ type: 'content_block_stop', index: blockIndex })
        continue
      }

      // 3. Regular assistant text part (or signature-only part)
      if (typeof part.text === 'string' || typeof part.thoughtSignature === 'string') {
        events.push(...closeThinkingBlock())
        const deltaText = typeof part.text === 'string' ? part.text : ''
        if (deltaText.length > 0) {
          if (!activeTextBlock) {
            activeTextBlock = {
              index: nextBlockIndex++,
              text: '',
              thoughtSignature: pendingLeadingSignature,
            }
            pendingLeadingSignature = null
            blocks.push({ type: 'text', ref: activeTextBlock })
            events.push({
              type: 'content_block_start',
              index: activeTextBlock.index,
              content_block: { type: 'text', text: '' },
            })
          }
          activeTextBlock.text += deltaText
          events.push({
            type: 'content_block_delta',
            index: activeTextBlock.index,
            delta: { type: 'text_delta', text: deltaText },
          })
        }
        if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
          if (activeTextBlock) {
            activeTextBlock.thoughtSignature = part.thoughtSignature
          } else if (blocks.length > 0) {
            const last = blocks[blocks.length - 1]
            if (last.type === 'thinking') last.ref.signature = part.thoughtSignature
            else last.ref.thoughtSignature = part.thoughtSignature
          } else {
            pendingLeadingSignature = part.thoughtSignature
          }
        }
      }
    }

    if (typeof candidate.finishReason === 'string' && candidate.finishReason.length > 0) {
      finishReason = candidate.finishReason
    }

    return events
  }

  function finish() {
    const events = []
    if (!started) {
      events.push(...ensureStarted({}))
    }
    events.push(...closeThinkingBlock())
    events.push(...closeTextBlock())

    const finalUsage = mapGeminiUsage(usageMetadata)
    // Gemini sends finishReason='STOP' even when the turn ends with functionCalls.
    // The BYOK loop decides whether to execute tools from `stop_reason === 'tool_use'`.
    const effectiveStopReason = hasToolCalls
      ? 'tool_use'
      : (mapGeminiFinishReason(finishReason) ?? 'end_turn')

    events.push({
      type: 'message_delta',
      delta: { stop_reason: effectiveStopReason },
      usage: finalUsage,
    })
    events.push({ type: 'message_stop' })

    const content = blocks.map((b) => {
      if (b.type === 'thinking') {
        return {
          type: 'thinking',
          thinking: b.ref.thinking,
          ...(b.ref.signature ? { signature: b.ref.signature } : {}),
        }
      }
      if (b.type === 'tool_use') {
        return {
          type: 'tool_use',
          id: b.ref.id,
          name: b.ref.name,
          input: b.ref.input,
          ...(b.ref.thoughtSignature ? { thoughtSignature: b.ref.thoughtSignature } : {}),
        }
      }
      return {
        type: 'text',
        text: b.ref.text,
        ...(b.ref.thoughtSignature ? { thoughtSignature: b.ref.thoughtSignature } : {}),
      }
    })

    const finalMessage = {
      id: responseId,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: effectiveStopReason,
      stop_sequence: null,
      usage: finalUsage,
    }
    return { events, finalMessage }
  }

  return { push, finish }
}
