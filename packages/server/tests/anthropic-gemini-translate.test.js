import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  sanitizeSchemaForGemini,
  anthropicRequestToGemini,
  mapGeminiFinishReason,
  mapGeminiUsage,
  createGeminiStreamTranslator,
} from '../src/anthropic-gemini-translate.js'

describe('anthropic-gemini-translate', () => {
  describe('sanitizeSchemaForGemini', () => {
    it('strips unsupported JSON Schema keywords and normalizes nullable unions', () => {
      const input = {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        title: 'ToolInput',
        properties: {
          path: { type: 'string', description: 'File path', examples: ['/tmp/a'] },
          mode: { const: 'read' },
          limit: { type: ['integer', 'null'] },
          tag: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          nested: {
            type: 'array',
            items: { type: 'object', additionalProperties: false, properties: { k: { type: 'string' } } },
          },
        },
        required: ['path'],
      }

      const out = sanitizeSchemaForGemini(input)
      assert.equal(out.$schema, undefined)
      assert.equal(out.additionalProperties, undefined)
      assert.equal(out.title, undefined)
      assert.equal(out.properties.path.examples, undefined)
      assert.deepEqual(out.properties.mode, { enum: ['read'], type: 'string' })
      assert.deepEqual(out.properties.limit, { type: 'integer', nullable: true })
      assert.deepEqual(out.properties.tag, { type: 'string', nullable: true })
      assert.equal(out.properties.nested.items.additionalProperties, undefined)
      assert.deepEqual(out.required, ['path'])
    })

    it('drops arbitrary unknown JSON Schema keywords and unsupported formats via strict allowlist', () => {
      const out = sanitizeSchemaForGemini({
        type: 'object',
        $ref: '#/defs/Foo',
        allOf: [{ type: 'object' }],
        not: { type: 'null' },
        properties: {
          url: { type: 'string', format: 'uri', minLength: 1 },
          createdAt: { type: 'string', format: 'date-time' },
          priority: { type: 'integer', enum: [1, 2, 3] },
        },
        required: ['url', 'nonexistent'],
      })

      assert.equal(out.$ref, undefined)
      assert.equal(out.allOf, undefined)
      assert.equal(out.not, undefined)
      assert.equal(out.properties.url.format, undefined)
      assert.equal(out.properties.url.minLength, 1)
      assert.equal(out.properties.createdAt.format, 'date-time')
      // Gemini Schema.enum is string-only: a numeric enum keeps its type and is
      // described rather than stringified (#9417)
      assert.deepEqual(out.properties.priority, { type: 'integer', description: 'Allowed values: 1, 2, 3.' })
      // Required filters out keys absent from properties
      assert.deepEqual(out.required, ['url'])
    })

    it('omits parameters on parameterless object tools so Gemini v1beta does not reject empty properties', () => {
      const out = anthropicRequestToGemini({
        model: 'gemini-4-neon',
        tools: [{ name: 'GetTime', description: 'Return current time', input_schema: { type: 'object', properties: {} } }],
        messages: [{ role: 'user', content: 'What time is it?' }],
      })
      assert.equal(out.tools[0].functionDeclarations[0].name, 'GetTime')
      assert.equal(Object.prototype.hasOwnProperty.call(out.tools[0].functionDeclarations[0], 'parameters'), false)
    })
  })

  describe('anthropicRequestToGemini', () => {
    it('translates system prompt, messages, tools, tool_choice, and generationConfig', () => {
      const out = anthropicRequestToGemini({
        model: 'gemini-4-neon',
        system: 'You are concise.',
        max_tokens: 4096,
        temperature: 0.2,
        thinking: { thinkingLevel: 'high' },
        tools: [
          {
            name: 'Read',
            description: 'Read a file',
            input_schema: {
              type: 'object',
              additionalProperties: false,
              properties: { file_path: { type: 'string' } },
              required: ['file_path'],
            },
          },
        ],
        tool_choice: { type: 'tool', name: 'Read' },
        messages: [
          { role: 'user', content: 'Inspect README.md' },
        ],
      })

      assert.deepEqual(out.systemInstruction, { parts: [{ text: 'You are concise.' }] })
      assert.deepEqual(out.contents, [{ role: 'user', parts: [{ text: 'Inspect README.md' }] }])
      assert.equal(out.tools.length, 1)
      assert.equal(out.tools[0].functionDeclarations[0].name, 'Read')
      assert.equal(out.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined)
      assert.deepEqual(out.toolConfig, {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['Read'] },
      })
      assert.deepEqual(out.generationConfig, {
        maxOutputTokens: 4096,
        temperature: 0.2,
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
      })
    })

    it('round-trips thoughtSignature across multi-turn function calls and correlates tool_result names', () => {
      const out = anthropicRequestToGemini({
        messages: [
          { role: 'user', content: 'Check package.json' },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'I should read package.json', signature: 'sig-think-1' },
              { type: 'tool_use', id: 'call-1', name: 'Read', input: { file_path: 'package.json' }, thoughtSignature: 'sig-tool-1' },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'call-1', content: '{"name":"chroxy"}' },
              { type: 'text', text: 'Summarize the name.' },
            ],
          },
        ],
      })

      assert.equal(out.contents.length, 3)
      assert.equal(out.contents[1].role, 'model')
      assert.deepEqual(out.contents[1].parts, [
        { thought: true, text: 'I should read package.json', thoughtSignature: 'sig-think-1' },
        { functionCall: { id: 'call-1', name: 'Read', args: { file_path: 'package.json' } }, thoughtSignature: 'sig-tool-1' },
      ])
      assert.equal(out.contents[2].role, 'user')
      assert.deepEqual(out.contents[2].parts, [
        { functionResponse: { id: 'call-1', name: 'Read', response: { result: '{"name":"chroxy"}' } } },
        { text: 'Summarize the name.' },
      ])
    })

    it('translates image blocks to inlineData and merges adjacent same-role turns', () => {
      const out = anthropicRequestToGemini({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            ],
          },
          { role: 'user', content: 'What is in this screenshot?' },
        ],
      })

      assert.equal(out.contents.length, 1)
      assert.deepEqual(out.contents[0], {
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
          { text: 'What is in this screenshot?' },
        ],
      })
    })

    it('maps thinkingConfig by model generation (2.5 uses thinkingBudget, 3+/4+ uses thinkingLevel, 2.0 omits)', () => {
      const disabled = anthropicRequestToGemini({
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'disabled' },
      })
      assert.deepEqual(disabled.generationConfig.thinkingConfig, { thinkingBudget: 0 })

      const budgeted = anthropicRequestToGemini({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'enabled', budget_tokens: 8192 },
      })
      assert.deepEqual(budgeted.generationConfig.thinkingConfig, {
        includeThoughts: true,
        thinkingBudget: 8192,
      })

      const v25Level = anthropicRequestToGemini({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { thinkingLevel: 'high' },
      })
      assert.deepEqual(v25Level.generationConfig.thinkingConfig, {
        includeThoughts: true,
        thinkingBudget: 24576,
      })

      const v20Omit = anthropicRequestToGemini({
        model: 'gemini-2.0-flash',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { thinkingLevel: 'high' },
      })
      assert.equal(v20Omit.generationConfig, undefined)
    })
  })

  describe('usage and finishReason mapping', () => {
    it('subtracts cachedContentTokenCount from input_tokens and includes thoughtsTokenCount in output_tokens', () => {
      assert.deepEqual(
        mapGeminiUsage({
          promptTokenCount: 1000,
          cachedContentTokenCount: 400,
          candidatesTokenCount: 250,
          thoughtsTokenCount: 150,
        }),
        {
          input_tokens: 600,
          output_tokens: 400,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 0,
        },
      )
    })

    it('maps finish reasons cleanly', () => {
      assert.equal(mapGeminiFinishReason('STOP'), 'end_turn')
      assert.equal(mapGeminiFinishReason('MAX_TOKENS'), 'max_tokens')
      // declined-to-answer reasons are refusals, not a stop sequence (#9416)
      for (const r of ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']) {
        assert.equal(mapGeminiFinishReason(r), 'refusal', r)
      }
      // anything else is not a success and is not guessed at
      for (const r of ['MALFORMED_FUNCTION_CALL', 'OTHER', 'SOMETHING_NEW']) {
        assert.equal(mapGeminiFinishReason(r), null, r)
      }
      assert.equal(mapGeminiFinishReason(undefined), null)
    })
  })

  describe('createGeminiStreamTranslator', () => {
    it('streams thinking deltas, text deltas, tool calls, and preserves thoughtSignature on finalMessage', () => {
      const tr = createGeminiStreamTranslator({ model: 'gemini-4-neon' })
      const events = []

      events.push(...tr.push({
        responseId: 'resp-1',
        modelVersion: 'gemini-4-neon',
        candidates: [{
          content: {
            role: 'model',
            parts: [{ thought: true, text: 'Plan: ', thoughtSignature: 'sig-t' }],
          },
        }],
      }))

      events.push(...tr.push({
        candidates: [{
          content: {
            role: 'model',
            parts: [{ thought: true, text: 'read file' }],
          },
        }],
      }))

      events.push(...tr.push({
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { text: 'Let me check.' },
              {
                functionCall: { id: 'fc-1', name: 'Read', args: { file_path: 'AGENTS.md' } },
                thoughtSignature: 'sig-fc-1',
              },
            ],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: {
          promptTokenCount: 500,
          cachedContentTokenCount: 100,
          candidatesTokenCount: 40,
          thoughtsTokenCount: 60,
        },
      }))

      const { events: tail, finalMessage } = tr.finish()
      events.push(...tail)

      assert.equal(events[0].type, 'message_start')
      assert.ok(events.some((e) => e.type === 'content_block_delta' && e.delta?.type === 'thinking_delta' && e.delta.thinking === 'Plan: '))
      assert.ok(events.some((e) => e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text === 'Let me check.'))
      assert.ok(events.some((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use' && e.content_block.name === 'Read'))

      // Even though Gemini sent finishReason='STOP', presence of functionCall sets stop_reason='tool_use'.
      assert.equal(finalMessage.stop_reason, 'tool_use')
      assert.equal(finalMessage.model, 'gemini-4-neon')
      assert.deepEqual(finalMessage.usage, {
        input_tokens: 400,
        output_tokens: 100,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 0,
      })
      assert.deepEqual(finalMessage.content, [
        // signed and unsigned thought parts keep their own boundaries (#9417)
        { type: 'thinking', thinking: 'Plan: ', signature: 'sig-t' },
        { type: 'thinking', thinking: 'read file' },
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 'fc-1', name: 'Read', input: { file_path: 'AGENTS.md' }, thoughtSignature: 'sig-fc-1' },
      ])
    })

    it('treats a stream that ends with no finishReason as truncated, not as a successful end_turn (#9416)', () => {
      // Was: an empty stream finished as a successful end_turn with empty content.
      const tr = createGeminiStreamTranslator({ model: 'gemini-2.5-pro' })
      assert.throws(() => tr.finish(), (err) => err.code === 'GEMINI_STREAM_TRUNCATED')
    })

    it('generates collision-free synthetic tool call IDs across separate streams when functionCall.id is omitted', () => {
      const tr1 = createGeminiStreamTranslator({ model: 'gemini-4-neon' })
      tr1.push({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'Read', args: { file_path: 'a.txt' } } }] }, finishReason: 'STOP' }] })
      const m1 = tr1.finish().finalMessage

      const tr2 = createGeminiStreamTranslator({ model: 'gemini-4-neon' })
      tr2.push({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'Grep', args: { pattern: 'foo' } } }] }, finishReason: 'STOP' }] })
      const m2 = tr2.finish().finalMessage

      assert.notEqual(m1.content[0].id, m2.content[0].id)
      assert.ok(m1.content[0].id.startsWith('gemini-call-'))
      assert.ok(m2.content[0].id.startsWith('gemini-call-'))
    })
  })
})
