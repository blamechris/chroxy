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

import { createHash, randomUUID } from 'node:crypto'
import { LEGACY_DEFAULT_THINKING_LEVEL } from '@chroxy/protocol'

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
 * Safe stand-in for a schema Gemini cannot express (`{}`, boolean schemas,
 * a missing `items`). Gemini's OpenAPI subset has no "any" type, so offer the
 * three scalar types rather than collapsing to `string`, which would
 * advertise numbers and booleans as text.
 */
function untypedSchemaDefault() {
  return { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] }
}

function appendDescription(out, extra) {
  out.description = typeof out.description === 'string' && out.description.length > 0
    ? `${out.description} ${extra}`
    : extra
}

function scalarTypeOf(values) {
  if (values.every((v) => typeof v === 'boolean')) return 'boolean'
  if (values.every((v) => typeof v === 'number' && Number.isInteger(v))) return 'integer'
  if (values.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'number'
  return null
}

/**
 * Normalize a JSON Schema (e.g. an Anthropic `input_schema` from built-in or
 * MCP tools) into the strict OpenAPI 3.0 subset accepted by Gemini
 * `functionDeclarations`. Pure and recursive; never mutates the input.
 *
 * Unlike a blacklist, an allowlist prevents unknown JSON Schema keywords
 * (`$ref`, `allOf`, `additionalProperties`, `not`, `if`/`then`, unsupported
 * `format` values) from causing Gemini HTTP 400 `Unknown name` rejections.
 *
 * Types are never rewritten: Gemini's `Schema.enum` is string-only, so a
 * numeric or boolean `enum` / `const` keeps its `integer` / `number` /
 * `boolean` type and the allowed values move into `description`. (This repo
 * has no confirmed contract for `parametersJsonSchema`, so the OpenAPI-subset
 * `parameters` path is kept.)
 *
 * @param {*} schema
 * @returns {object}
 */
export function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object' }
  }
  const out = sanitizeNode(schema)
  if (out.type === 'object') return out
  // A root parameters schema must be an OBJECT. A typeless or non-object root
  // (`{}`, `{ description }`) keeps only the object-compatible fields.
  const root = { type: 'object' }
  for (const key of ['description', 'properties', 'required']) {
    if (out[key] !== undefined) root[key] = out[key]
  }
  return root
}

function sanitizeChild(schema) {
  // Boolean / non-object nested schemas mean "anything" (or "nothing"); use the
  // safe default rather than an empty object schema.
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return untypedSchemaDefault()
  return sanitizeNode(schema)
}

function sanitizeNode(schema) {
  const out = {}
  let nullable = Boolean(schema.nullable)
  const notes = []

  // `const`: a string stays a one-element string `enum`; a number or boolean
  // keeps its type and is described, since `Schema.enum` is string-only.
  if (Object.prototype.hasOwnProperty.call(schema, 'const') && schema.const !== null && schema.const !== undefined) {
    const c = schema.const
    if (typeof c === 'string') {
      out.type = 'string'
      out.enum = [c]
    } else if (scalarTypeOf([c])) {
      out.type = scalarTypeOf([c])
      notes.push(`Must be exactly ${JSON.stringify(c)}.`)
    }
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
      Object.assign(out, sanitizeNode(nonNullBranches[0]))
    } else if (nonNullBranches.length > 1) {
      out.anyOf = nonNullBranches.map((b) => sanitizeNode(b))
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
      props[propName] = sanitizeChild(propSchema)
    }
    if (Object.keys(props).length > 0) {
      out.properties = props
      if (!out.type) out.type = 'object'
    }
  }

  if (schema.items && typeof schema.items === 'object') {
    out.items = Array.isArray(schema.items) ? sanitizeChild(schema.items[0]) : sanitizeChild(schema.items)
    if (!out.type) out.type = 'array'
  } else if (out.type === 'array') {
    out.items = untypedSchemaDefault()
  }

  if (Array.isArray(schema.required) && out.properties) {
    const propKeys = new Set(Object.keys(out.properties))
    const req = schema.required.filter((k) => typeof k === 'string' && propKeys.has(k))
    if (req.length > 0) out.required = req
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const nonNull = schema.enum.filter((v) => v !== null)
    if (nonNull.length < schema.enum.length) nullable = true
    if (nonNull.length > 0 && nonNull.every((v) => typeof v === 'string')) {
      out.type = 'string'
      out.enum = nonNull
    } else if (nonNull.length > 0) {
      // Non-string enum: keep the underlying type, drop the (string-only) enum.
      const t = scalarTypeOf(nonNull)
      if (t && !out.type) out.type = t
      notes.push(`Allowed values: ${nonNull.map((v) => JSON.stringify(v)).join(', ')}.`)
    }
  }

  // Never emit a typeless schema: Gemini rejects `{}` properties.
  if (!out.type && !out.anyOf) {
    const fallback = untypedSchemaDefault()
    out.anyOf = fallback.anyOf
  }

  for (const note of notes) appendDescription(out, note)
  if (nullable) out.nullable = true
  return out
}

// ---------------------------------------------------------------------------
// Function-name aliasing
// ---------------------------------------------------------------------------

// Gemini function names: start with a letter or underscore, then only
// [A-Za-z0-9_.:-], at most 64 characters.
const GEMINI_FN_NAME_MAX = 64
const GEMINI_FN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/
const ALIAS_HASH_LEN = 8

function hashSuffix(original, salt) {
  return createHash('sha256').update(salt ? `${salt}\0${original}` : original).digest('hex').slice(0, ALIAS_HASH_LEN)
}

/**
 * Build a per-request tool-name aliaser. Names that already satisfy Gemini's
 * rules map to themselves; others get `<sanitised prefix>_<hash8>`, stable
 * across requests and guaranteed distinct from every other name in the request.
 *
 * @param {Iterable<string>} names
 * @returns {{ alias: (name: string) => string, reverse: Map<string, string> }}
 */
function createToolNameAliaser(names) {
  const forward = new Map()
  const reverse = new Map()
  const used = new Set()
  const list = [...new Set([...names].filter((n) => typeof n === 'string' && n.length > 0))]
  for (const n of list) {
    if (GEMINI_FN_NAME_RE.test(n)) {
      forward.set(n, n)
      used.add(n)
    }
  }
  for (const n of list) {
    if (forward.has(n)) continue
    let base = n.replace(/[^A-Za-z0-9_.:-]/g, '_')
    if (!/^[A-Za-z_]/.test(base)) base = `_${base}`
    base = base.slice(0, GEMINI_FN_NAME_MAX - ALIAS_HASH_LEN - 1)
    let salt = ''
    let candidate = `${base}_${hashSuffix(n, salt)}`
    for (let i = 1; used.has(candidate); i++) {
      salt = String(i)
      candidate = `${base}_${hashSuffix(n, salt)}`
    }
    forward.set(n, candidate)
    reverse.set(candidate, n)
    used.add(candidate)
  }
  return {
    alias: (name) => (typeof name === 'string' && forward.has(name) ? forward.get(name) : name),
    reverse,
  }
}

function collectToolNames(params) {
  const names = []
  for (const t of Array.isArray(params.tools) ? params.tools : []) {
    if (typeof t?.name === 'string') names.push(t.name)
  }
  for (const msg of Array.isArray(params.messages) ? params.messages : []) {
    if (!Array.isArray(msg?.content)) continue
    for (const b of msg.content) {
      if (b?.type === 'tool_use' && typeof b.name === 'string') names.push(b.name)
      if (b?.type === 'tool_result' && typeof b.name === 'string') names.push(b.name)
    }
  }
  if (typeof params.tool_choice?.name === 'string') names.push(params.tool_choice.name)
  return names
}

/**
 * Extract plain string text from an Anthropic `tool_result.content` field
 * (which may be a string or an array of content blocks). Image blocks cannot be
 * carried inside a `functionResponse` here, so they become a text placeholder
 * that tells the model an image was omitted rather than vanishing silently.
 */
function toolResultContentToString(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b
        if (typeof b?.text === 'string') return b.text
        if (b?.type === 'image') {
          const mime = typeof b.source?.media_type === 'string' && b.source.media_type.length > 0
            ? b.source.media_type
            : 'unknown type'
          return `[image omitted: ${mime}]`
        }
        return ''
      })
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
function anthropicMessageToGemini(msg, toolNames, aliasName) {
  const role = msg.role === 'assistant' ? 'model' : 'user'
  const { content } = msg

  // An assistant turn with nothing in it is not replayed (Gemini rejects an empty
  // text part, and the turn carries no signal for the model); null drops it.
  if (typeof content === 'string') {
    if (role === 'model' && content.length === 0) return null
    return { role, parts: [{ text: content }] }
  }
  if (!Array.isArray(content)) {
    return role === 'model' ? null : { role, parts: [{ text: '' }] }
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
        name: aliasName(block.name || 'unknown'),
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
      const name = aliasName((typeof block.tool_use_id === 'string' && toolNames.get(block.tool_use_id)) || block.name || 'unknown')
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

  // Only a turn with NO content at all is dropped. An empty text block that carries
  // a thoughtSignature (#9417) has content: the signature must replay.
  if (role === 'model' && !parts.some(partHasContent)) return null
  if (parts.length === 0) {
    parts.push({ text: '' })
  }
  return { role, parts }
}

function partHasContent(part) {
  return Boolean(
    part.thoughtSignature
    || part.functionCall
    || part.functionResponse
    || part.inlineData
    || (typeof part.text === 'string' && part.text.length > 0),
  )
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
function mapToolChoice(tc, aliasName = (n) => n) {
  if (!tc || typeof tc !== 'object') return undefined
  if (tc.type === 'auto') return { functionCallingConfig: { mode: 'AUTO' } }
  if (tc.type === 'any') return { functionCallingConfig: { mode: 'ANY' } }
  if (tc.type === 'none') return { functionCallingConfig: { mode: 'NONE' } }
  if (tc.type === 'tool' && typeof tc.name === 'string') {
    return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [aliasName(tc.name)] } }
  }
  return undefined
}

// Gemini 2.5 takes an integer `thinkingBudget` and rejects `thinkingLevel`. This
// table is the level -> budget LOOKUP (unquoted keys, read with a fallback), not a
// roster: which levels a model OFFERS is `geminiThinkingRoster` below.
const GEMINI_25_THINKING_BUDGETS = Object.freeze({
  none: 0,
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 24576,
  max: 32768,
})

// The levels each model family offers, as the keys of a support map. Unquoted
// keys on purpose: `scripts/lint-thinking-level-roster.sh` allows exactly one
// literal roster (the protocol's legacy fallback), and these are per-family
// facts that move with Google's releases.
const GEMINI_25_OFFERED = Object.freeze({ low: true, medium: true, high: true })
const GEMINI_3_PRO_OFFERED = Object.freeze({ low: true, high: true })
// Gemini 3.1 Pro (and later 3.x Pro minors) adds `medium`.
const GEMINI_3_1_PRO_OFFERED = Object.freeze({ low: true, medium: true, high: true })
const GEMINI_3_FLASH_OFFERED = Object.freeze({ minimal: true, low: true, medium: true, high: true })

/** Model id without a leading `models/`, lower-cased and trimmed. */
function normalizeGeminiModelFamilyId(model) {
  return typeof model === 'string' ? model.trim().replace(/^models\//, '').toLowerCase() : ''
}

/** `2` for `gemini-2.5-pro`, `3` for `gemini-3-flash-preview`, null for anything else. */
function geminiMajorVersion(modelId) {
  const m = /^gemini-(\d+)(?:[.-]|$)/.exec(modelId)
  return m ? Number(m[1]) : null
}

const isGemini25 = (modelId) => /^gemini-2\.5(?:-|$)/.test(modelId)
const isGeminiFlashFamily = (modelId) => /-flash(?:-|$)/.test(modelId)

/**
 * The thinking levels a Gemini model offers, in the shape the model registry
 * carries them (`reasoningLevels` / `defaultReasoningLevel`), or `null` for a
 * model that takes no thinking control (Gemini 1.5 / 2.0, and any id this table
 * has no family for — it never guesses).
 *
 * `default` leads: no thinking override of our own, the model decides. Only the
 * remaining levels are per-family, and each one is a value `mapThinkingConfig`
 * turns into something the model accepts.
 *
 * @param {string} model
 * @returns {{ reasoningLevels: string[], defaultReasoningLevel: string } | null}
 */
export function geminiThinkingRoster(model) {
  const modelId = normalizeGeminiModelFamilyId(model)
  let offered = null
  if (isGemini25(modelId)) {
    offered = GEMINI_25_OFFERED
  } else if ((geminiMajorVersion(modelId) ?? 0) >= 3) {
    offered = isGeminiFlashFamily(modelId)
      ? GEMINI_3_FLASH_OFFERED
      : (/^gemini-3\.[1-9]/.test(modelId) ? GEMINI_3_1_PRO_OFFERED : GEMINI_3_PRO_OFFERED)
  }
  if (!offered) return null
  return {
    reasoningLevels: [LEGACY_DEFAULT_THINKING_LEVEL, ...Object.keys(offered)],
    defaultReasoningLevel: LEGACY_DEFAULT_THINKING_LEVEL,
  }
}

/**
 * Map a symbolic thinking effort token to an integer token budget for Gemini
 * 2.5 models (which accept `thinkingBudget` and reject `thinkingLevel`).
 */
function thinkingLevelToGemini25Budget(level) {
  return GEMINI_25_THINKING_BUDGETS[level.toLowerCase()] ?? GEMINI_25_THINKING_BUDGETS.medium
}

/**
 * Translate Anthropic/Chroxy `thinking` config onto Gemini `thinkingConfig`,
 * accounting for model-generation API differences:
 *   - Gemini 1.5 / 2.0 (non-thinking) → omit `thinkingConfig` (prevents HTTP 400)
 *   - Gemini 2.5 → translate effort levels to integer `thinkingBudget`
 *   - Gemini 3+ / 4+ / preview → send `thinkingLevel` directly
 *
 * `{ type: 'disabled' }` is model-aware too: a zero `thinkingBudget` is accepted
 * by Gemini 2.5 Flash only. 2.5 Pro cannot switch thinking off, and Gemini 3+
 * takes `thinkingLevel`, not a budget, so for those the config is omitted (the
 * model's own default) rather than sending a value the API rejects.
 *
 * Accepts:
 *   - `{ thinkingLevel: string }` (model-defined effort token)
 *   - `{ type: 'enabled', budget_tokens: number }`
 *   - `{ type: 'disabled' }`
 */
function mapThinkingConfig(thinking, model) {
  if (!thinking || typeof thinking !== 'object') return undefined

  const modelId = normalizeGeminiModelFamilyId(model)
  // Legacy Gemini 1.5 and 2.0 (non-thinking) models reject thinkingConfig.
  if (/^gemini-(?:1\.5|2\.0)(?:-|$)/.test(modelId) && !/thinking/.test(modelId)) {
    return undefined
  }

  if (thinking.type === 'disabled') {
    if (isGemini25(modelId)) {
      return /-pro(?:-|$)/.test(modelId) ? undefined : { thinkingBudget: 0 }
    }
    if ((geminiMajorVersion(modelId) ?? 0) >= 3) {
      return isGeminiFlashFamily(modelId) ? { thinkingLevel: 'MINIMAL' } : undefined
    }
    return undefined
  }

  const cfg = { includeThoughts: true }
  if (typeof thinking.thinkingLevel === 'string' && thinking.thinkingLevel.length > 0) {
    // Gemini 2.5 uses integer `thinkingBudget` rather than `thinkingLevel`.
    if (isGemini25(modelId)) {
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
  const aliaser = createToolNameAliaser(collectToolNames(params))
  const aliasName = aliaser.alias
  const rawContents = (params.messages || [])
    .map((m) => anthropicMessageToGemini(m, toolNames, aliasName))
    .filter((c) => c !== null)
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
            name: aliasName(t.name),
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

  const toolConfig = mapToolChoice(params.tool_choice, aliasName)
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

  // Non-enumerable so JSON.stringify(body) never sends it to Gemini.
  Object.defineProperty(out, 'toolNameAliases', { value: aliaser.reverse, enumerable: false })

  return out
}

// ---------------------------------------------------------------------------
// Response: Gemini SSE JSON chunks → Anthropic SDK event sequence
// ---------------------------------------------------------------------------

/** finishReasons where Gemini declined to answer; the turn ends as refused. */
const GEMINI_REFUSAL_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'])

export const GEMINI_STREAM_TRUNCATED = 'GEMINI_STREAM_TRUNCATED'
export const GEMINI_UNSUCCESSFUL_FINISH = 'GEMINI_UNSUCCESSFUL_FINISH'

/**
 * Map a Gemini `finishReason` onto an Anthropic `stop_reason`.
 *
 * `STOP` and `MAX_TOKENS` are the only successful endings. The declined-to-answer
 * reasons map to `refusal` (which `turn-outcome.js` reads as `refused`). Anything
 * else (`MALFORMED_FUNCTION_CALL`, `OTHER`, a reason this code has never seen)
 * returns `null`: it is not a success and is not guessed at.
 */
export function mapGeminiFinishReason(reason) {
  if (reason === 'STOP') return 'end_turn'
  if (reason === 'MAX_TOKENS') return 'max_tokens'
  if (GEMINI_REFUSAL_REASONS.has(reason)) return 'refusal'
  return null
}

// finishReason text is upstream-controlled: only a plain enum-shaped value is quoted.
const safeReasonLabel = (reason) => (typeof reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(reason) ? reason : 'an unrecognized reason')

function translatorError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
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
  // Tokens a tool (e.g. a built-in search) put into the prompt are billed as input
  // and are NOT part of `promptTokenCount`.
  const toolUsePromptTokens = finiteNonNeg(usageMetadata.toolUsePromptTokenCount)
  return {
    input_tokens: Math.max(0, promptTokens - cachedTokens) + toolUsePromptTokens,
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
  const blocks = [] // assembled content blocks in emission order
  let hasToolCalls = false
  // Tool-call events are held until the terminal reason is known: a call is only
  // announced to the client (which opens a tool row) if the turn will run it. A call
  // dropped on MAX_TOKENS or a refusal therefore never opens a row that nothing closes.
  const heldToolEvents = []
  let finishReason = null
  let usageMetadata = null
  let model = opts.model ?? null
  let responseId = null
  const toolNameMap = opts.toolNameMap instanceof Map ? opts.toolNameMap : null
  const restoreToolName = (n) => toolNameMap?.get(n) ?? n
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

      const partSig = typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
        ? part.thoughtSignature
        : null

      // 1. Thinking part (`thought: true`). A signed part keeps its own block
      // boundary: Gemini needs the signature back on the part that carried it,
      // so it is never merged into a neighbour.
      if (part.thought === true) {
        events.push(...closeTextBlock())
        const deltaText = typeof part.text === 'string' ? part.text : ''
        if (partSig && activeThinkingBlock) events.push(...closeThinkingBlock())
        if (!activeThinkingBlock) {
          activeThinkingBlock = { index: nextBlockIndex++, thinking: '', signature: null }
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
        if (partSig) {
          activeThinkingBlock.signature = partSig
          events.push(...closeThinkingBlock())
        }
        continue
      }

      // 2. Function call part. Its signature belongs to it alone; a later
      // signature-only part becomes its own block and never overwrites this one.
      if (part.functionCall && typeof part.functionCall === 'object') {
        events.push(...closeThinkingBlock())
        events.push(...closeTextBlock())
        hasToolCalls = true
        const fc = part.functionCall
        const id = typeof fc.id === 'string' && fc.id.length > 0
          ? fc.id
          : makeToolCallId()
        const name = typeof fc.name === 'string' && fc.name.length > 0 ? restoreToolName(fc.name) : 'unknown'
        const input = fc.args && typeof fc.args === 'object' && !Array.isArray(fc.args) ? fc.args : {}
        const blockIndex = nextBlockIndex++
        const toolEntry = {
          index: blockIndex,
          id,
          name,
          input,
          thoughtSignature: partSig,
        }
        blocks.push({ type: 'tool_use', ref: toolEntry })
        heldToolEvents.push({
          type: 'content_block_start',
          index: blockIndex,
          content_block: { type: 'tool_use', id, name, input: {} },
        })
        const partialJson = JSON.stringify(input)
        if (partialJson.length > 0) {
          heldToolEvents.push({
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: partialJson },
          })
        }
        heldToolEvents.push({ type: 'content_block_stop', index: blockIndex })
        continue
      }

      // 3. Regular assistant text part, or a signature-only part (kept as its
      // own empty-text block so the signature round-trips on its own part).
      if (typeof part.text === 'string' || partSig) {
        events.push(...closeThinkingBlock())
        const deltaText = typeof part.text === 'string' ? part.text : ''
        if (partSig && activeTextBlock) events.push(...closeTextBlock())
        if (!activeTextBlock && (deltaText.length > 0 || partSig)) {
          activeTextBlock = { index: nextBlockIndex++, text: '', thoughtSignature: null }
          blocks.push({ type: 'text', ref: activeTextBlock })
          events.push({
            type: 'content_block_start',
            index: activeTextBlock.index,
            content_block: { type: 'text', text: '' },
          })
        }
        if (deltaText.length > 0) {
          activeTextBlock.text += deltaText
          events.push({
            type: 'content_block_delta',
            index: activeTextBlock.index,
            delta: { type: 'text_delta', text: deltaText },
          })
        }
        if (partSig) {
          activeTextBlock.thoughtSignature = partSig
          events.push(...closeTextBlock())
        }
      }
    }

    if (typeof candidate.finishReason === 'string' && candidate.finishReason.length > 0) {
      finishReason = candidate.finishReason
    }

    return events
  }

  // A visible text block the model did not write (a refusal or cut-off notice).
  function noticeBlock(text) {
    const index = nextBlockIndex++
    blocks.push({ type: 'text', ref: { text } })
    return [
      { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index },
    ]
  }

  function finish() {
    if (finishReason === null) {
      // The stream ended with no terminal finishReason: it was cut short, so what
      // arrived is a partial generation, not a finished one.
      throw translatorError(GEMINI_STREAM_TRUNCATED, 'Gemini response ended before it finished (no finishReason); the reply is incomplete')
    }
    if (mapGeminiFinishReason(finishReason) === null) {
      throw translatorError(GEMINI_UNSUCCESSFUL_FINISH, `Gemini ended the response unsuccessfully (finishReason: ${safeReasonLabel(finishReason)})`)
    }
    const events = []
    if (!started) {
      events.push(...ensureStarted({}))
    }
    events.push(...closeThinkingBlock())
    events.push(...closeTextBlock())

    const finalUsage = mapGeminiUsage(usageMetadata)
    const mapped = mapGeminiFinishReason(finishReason)
    // Validate the terminal reason BEFORE choosing `tool_use`: a stream cut short, or
    // one that ended unsuccessfully, must never lead to tool execution.
    const toolsRunnable = mapped === 'end_turn'
    // Gemini sends finishReason='STOP' even when the turn ends with functionCalls.
    // The BYOK loop decides whether to execute tools from `stop_reason === 'tool_use'`.
    const effectiveStopReason = toolsRunnable && hasToolCalls ? 'tool_use' : mapped

    if (effectiveStopReason === 'tool_use') {
      events.push(...heldToolEvents)
    } else {
      // Held calls are dropped, never announced (see heldToolEvents).
      const hasText = blocks.some((b) => b.type === 'text' && b.ref.text.length > 0)
      if (mapped === 'refusal') {
        // Name the reason so the turn does not end as an empty completion.
        events.push(...noticeBlock(`Gemini declined to answer (finishReason: ${safeReasonLabel(finishReason)}).`))
      } else if (mapped === 'max_tokens' && !hasText) {
        events.push(...noticeBlock('Response cut off at the token limit.'))
      }
    }

    events.push({
      type: 'message_delta',
      delta: { stop_reason: effectiveStopReason },
      usage: finalUsage,
    })
    events.push({ type: 'message_stop' })

    // Function calls are kept only when the turn will run them. On max_tokens or a
    // refusal they are an incomplete generation, and a call with no result would be a
    // dangling functionCall in the next request.
    const content = blocks.filter((b) => b.type !== 'tool_use' || effectiveStopReason === 'tool_use').map((b) => {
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
