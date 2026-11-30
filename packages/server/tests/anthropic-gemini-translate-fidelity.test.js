import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createAnthropicGeminiShimClient } from '../src/anthropic-gemini-shim.js'
import {
  sanitizeSchemaForGemini,
  anthropicRequestToGemini,
  createGeminiStreamTranslator,
} from '../src/anthropic-gemini-translate.js'

// Minimal validator for the JSON Schema subset the tests use.
function validate(schema, value) {
  if (schema.enum && !schema.enum.includes(value)) return false
  if ('const' in schema && schema.const !== value) return false
  switch (schema.type) {
    case 'integer': return Number.isInteger(value)
    case 'number': return typeof value === 'number'
    case 'boolean': return typeof value === 'boolean'
    case 'string': return typeof value === 'string'
    case 'object':
      return value !== null && typeof value === 'object'
        && Object.entries(schema.properties || {}).every(([k, sub]) => !(k in value) || validate(sub, value[k]))
    default: return true
  }
}

// Fold a Gemini part stream through the translator.
function stream(chunksOfParts, opts = {}) {
  const tr = createGeminiStreamTranslator({ model: 'gemini-3-pro', ...opts })
  // A stream that never reports a terminal finishReason is an error (#9416), so the
  // last chunk carries one.
  chunksOfParts.forEach((parts, i) => {
    const last = i === chunksOfParts.length - 1
    tr.push({ candidates: [{ content: { role: 'model', parts }, ...(last ? { finishReason: 'STOP' } : {}) }] })
  })
  return tr.finish().finalMessage
}

const GEMINI_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/

describe('gemini translate fidelity (#9417)', () => {
  describe('argument types survive', () => {
    const tool = {
      name: 'Retry',
      description: 'd',
      input_schema: {
        type: 'object',
        properties: {
          retries: { type: 'integer', enum: [0, 1, 2] },
          dryRun: { const: true },
          level: { type: 'string', enum: ['a', 'b'] },
          ratio: { type: 'number', const: 0.5 },
        },
        required: ['retries'],
      },
    }

    it('keeps integer/number/boolean types and does not stringify enum or const', () => {
      const props = sanitizeSchemaForGemini(tool.input_schema).properties
      assert.equal(props.retries.type, 'integer')
      assert.equal(props.retries.enum, undefined)
      assert.ok(props.retries.description.includes('0, 1, 2'))
      assert.equal(props.dryRun.type, 'boolean')
      assert.equal(props.dryRun.enum, undefined)
      assert.equal(props.ratio.type, 'number')
      assert.deepEqual(props.level, { type: 'string', enum: ['a', 'b'] })
    })

    it('a Gemini call built from the advertised schema validates against the original tool schema', () => {
      const body = anthropicRequestToGemini({ model: 'gemini-3-pro', tools: [tool], messages: [{ role: 'user', content: 'x' }] })
      const advertised = body.tools[0].functionDeclarations[0].parameters
      // A conforming Gemini call follows the ADVERTISED types.
      const args = {}
      for (const [k, sub] of Object.entries(advertised.properties)) {
        args[k] = { integer: 1, number: 0.5, boolean: true, string: 'a' }[sub.type]
      }
      const msg = stream([[{ functionCall: { id: 'c1', name: 'Retry', args } }]]).content[0]
      assert.equal(typeof msg.input.retries, 'number')
      assert.equal(typeof msg.input.dryRun, 'boolean')
      assert.ok(validate(tool.input_schema, msg.input))
      // original schema accepts the typed values (enum members, const)
      assert.ok(validate({ type: 'integer', enum: [0, 1, 2] }, msg.input.retries))
      assert.ok(validate({ const: true, type: 'boolean' }, msg.input.dryRun))
    })
  })

  describe('schema defaults', () => {
    it('gives untyped properties, array-without-items and boolean schemas a safe type', () => {
      const out = sanitizeSchemaForGemini({
        type: 'object',
        properties: { any: {}, list: { type: 'array' }, yes: true, nested: { type: 'array', items: {} } },
      })
      const hasType = (s) => typeof s.type === 'string' || Array.isArray(s.anyOf)
      assert.ok(hasType(out.properties.any))
      assert.ok(hasType(out.properties.yes))
      assert.equal(out.properties.list.type, 'array')
      assert.ok(hasType(out.properties.list.items))
      assert.ok(hasType(out.properties.nested.items))
      // a boolean schema is no longer an object schema
      assert.notEqual(out.properties.yes.type, 'object')
    })
  })

  describe('root parameters schema stays an object', () => {
    it('forces an object root for {}, a description-only root and a typeless root with properties', () => {
      const cases = {
        empty: {},
        described: { description: 'x' },
        props: { properties: { a: { type: 'string' } }, required: ['a'], description: 'd' },
      }
      for (const [label, input_schema] of Object.entries(cases)) {
        const root = sanitizeSchemaForGemini(input_schema)
        assert.equal(root.type, 'object', label)
        assert.equal(root.anyOf, undefined, label)
        const body = anthropicRequestToGemini({
          model: 'gemini-3-pro',
          tools: [{ name: 'T', description: 'd', input_schema }],
          messages: [{ role: 'user', content: 'x' }],
        })
        const params = body.tools[0].functionDeclarations[0].parameters
        // parameterless tools omit `parameters`; any that is sent must be an object
        assert.ok(params === undefined || params.type === 'object', label)
      }
      const withProps = sanitizeSchemaForGemini(cases.props)
      assert.deepEqual(withProps.properties, { a: { type: 'string' } })
      assert.deepEqual(withProps.required, ['a'])
      assert.equal(withProps.description, 'd')
      assert.equal(sanitizeSchemaForGemini(cases.described).description, 'x')
      // nested untyped properties keep the anyOf default
      assert.ok(Array.isArray(sanitizeSchemaForGemini({ type: 'object', properties: { p: {} } }).properties.p.anyOf))
    })
  })

  describe('tool name aliasing', () => {
    const long = `mcp__${'server'.repeat(8)}__${'tool'.repeat(8)}`
    const tools = [
      { name: long, description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } },
      { name: 'bad name!', description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } },
      { name: '1st', description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } },
      { name: `${long}X`, description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } },
    ]
    const messages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name: long, input: { a: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' }] },
    ]

    it('aliases invalid names to unique valid ones and uses them in history and tool_choice', () => {
      const body = anthropicRequestToGemini({ model: 'gemini-3-pro', tools, messages, tool_choice: { type: 'tool', name: long } })
      const names = body.tools[0].functionDeclarations.map((d) => d.name)
      assert.ok(names.every((n) => GEMINI_NAME_RE.test(n)))
      assert.equal(new Set(names).size, names.length)
      const call = body.contents[1].parts[0].functionCall.name
      const resp = body.contents[2].parts[0].functionResponse.name
      assert.equal(call, names[0])
      assert.equal(resp, names[0])
      assert.deepEqual(body.toolConfig.functionCallingConfig.allowedFunctionNames, [names[0]])
      // stable across requests
      const again = anthropicRequestToGemini({ model: 'gemini-3-pro', tools, messages })
      assert.deepEqual(again.tools[0].functionDeclarations.map((d) => d.name), names)
      // never leaked onto the wire
      assert.equal(JSON.stringify(body).includes('toolNameAliases'), false)
    })

    it('maps a returned alias back to the original name only through the map it is given', () => {
      const body = anthropicRequestToGemini({ model: 'gemini-3-pro', tools, messages })
      const alias = body.tools[0].functionDeclarations[0].name
      assert.notEqual(alias, long)
      const parts = [[{ functionCall: { id: 'c', name: alias, args: {} } }]]
      assert.equal(stream(parts, { toolNameMap: body.toolNameAliases }).content[0].name, long)
      // no shared state: without the request's map the alias is left alone
      assert.equal(stream(parts).content[0].name, alias)
    })
  })

  describe('tool name alias map', () => {
    it('exposes a reverse map and avoids colliding with a real tool that already has the alias name', () => {
      const long = `mcp__${'x'.repeat(80)}`
      const mk = (name) => ({ name, description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } })
      const first = anthropicRequestToGemini({ model: 'gemini-3-pro', tools: [mk(long)], messages: [{ role: 'user', content: 'x' }] })
      const alias = first.tools[0].functionDeclarations[0].name
      assert.equal(first.toolNameAliases.get(alias), long)
      // a genuine tool literally named like that alias must keep its name; the long one moves
      const second = anthropicRequestToGemini({ model: 'gemini-3-pro', tools: [mk(long), mk(alias)], messages: [{ role: 'user', content: 'x' }] })
      const names = second.tools[0].functionDeclarations.map((d) => d.name)
      assert.equal(names[1], alias)
      assert.notEqual(names[0], alias)
      assert.ok(GEMINI_NAME_RE.test(names[0]))
      assert.equal(second.toolNameAliases.get(names[0]), long)
    })
  })

  describe('tool-result images', () => {
    it('does not silently drop an image: the response says it was omitted', () => {
      const body = anthropicRequestToGemini({
        model: 'gemini-3-pro',
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name: 'Shot', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: [
            { type: 'text', text: 'captured ' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ] }] },
        ],
      })
      const result = body.contents[1].parts[0].functionResponse.response.result
      assert.equal(result, 'captured [image omitted: image/png]')
    })

    it('an image-only result is not an empty string', () => {
      const body = anthropicRequestToGemini({
        model: 'gemini-3-pro',
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name: 'Shot', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
          ] }] },
        ],
      })
      assert.ok(body.contents[1].parts[0].functionResponse.response.result.includes('image/jpeg'))
    })
  })

  describe('thought signatures', () => {
    it('a trailing signature-only part never replaces the function call own signature', () => {
      const msg = stream([[
        { functionCall: { id: 'c1', name: 'Read', args: {} }, thoughtSignature: 'sig-call' },
        { text: '', thoughtSignature: 'sig-trailing' },
      ]])
      const call = msg.content.find((b) => b.type === 'tool_use')
      assert.equal(call.thoughtSignature, 'sig-call')
      assert.ok(msg.content.some((b) => b.type === 'text' && b.thoughtSignature === 'sig-trailing'))
    })

    it('keeps adjacent signed text and thinking parts separate', () => {
      const msg = stream([
        [{ text: 'one ', thoughtSignature: 'sig-1' }, { text: 'two', thoughtSignature: 'sig-2' }],
        [{ thought: true, text: 'a', thoughtSignature: 'sig-a' }, { thought: true, text: 'b', thoughtSignature: 'sig-b' }],
      ])
      assert.deepEqual(msg.content, [
        { type: 'text', text: 'one ', thoughtSignature: 'sig-1' },
        { type: 'text', text: 'two', thoughtSignature: 'sig-2' },
        { type: 'thinking', thinking: 'a', signature: 'sig-a' },
        { type: 'thinking', thinking: 'b', signature: 'sig-b' },
      ])
    })

    it('does not fold an unsigned part into a following signed part', () => {
      const msg = stream([[{ text: 'plain ' }, { text: 'signed', thoughtSignature: 'sig-s' }]])
      assert.deepEqual(msg.content, [
        { type: 'text', text: 'plain ' },
        { type: 'text', text: 'signed', thoughtSignature: 'sig-s' },
      ])
    })

    it('keeps an unsigned thought and a text part after a signed one on their own blocks', () => {
      const msg = stream([[
        { thought: true, text: 'u' },
        { thought: true, text: 's', thoughtSignature: 'sig-s' },
        { thought: true, text: 'after' },
        { text: 'signed', thoughtSignature: 'sig-x' },
        { text: 'tail' },
      ]])
      assert.deepEqual(msg.content, [
        { type: 'thinking', thinking: 'u' },
        { type: 'thinking', thinking: 's', signature: 'sig-s' },
        { type: 'thinking', thinking: 'after' },
        { type: 'text', text: 'signed', thoughtSignature: 'sig-x' },
        { type: 'text', text: 'tail' },
      ])
    })

    it('round-trips Gemini parts (including signature-only) back to the same parts', () => {
      const original = [
        { thought: true, text: 'a', thoughtSignature: 'sig-a' },
        { thought: true, text: 'b', thoughtSignature: 'sig-b' },
        { text: 'hello', thoughtSignature: 'sig-h' },
        { text: 'world', thoughtSignature: 'sig-w' },
        { functionCall: { id: 'c1', name: 'Read', args: { p: 1 } }, thoughtSignature: 'sig-call' },
        { text: '', thoughtSignature: 'sig-only' },
      ]
      const msg = stream([original])
      const body = anthropicRequestToGemini({ model: 'gemini-3-pro', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: msg.content }] })
      assert.deepEqual(body.contents[1].parts, original)
    })
  })

  describe('alias map travels with the request', () => {
    it('two translators with different maps do not bleed into each other', () => {
      const long = `mcp__${'q'.repeat(80)}`
      const req = anthropicRequestToGemini({
        model: 'gemini-3-pro',
        tools: [{ name: long, description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } }],
        messages: [{ role: 'user', content: 'x' }],
      })
      const alias = req.tools[0].functionDeclarations[0].name
      const parts = [[{ functionCall: { id: 'c', name: alias, args: {} } }]]
      const a = stream(parts, { toolNameMap: req.toolNameAliases })
      const b = stream(parts, { toolNameMap: new Map([[alias, 'other_original']]) })
      const c = stream(parts)
      assert.equal(a.content[0].name, long)
      assert.equal(b.content[0].name, 'other_original')
      assert.equal(c.content[0].name, alias)
    })

    it('shim sends the alias on the wire and streams the tool_use back under the original name', async () => {
      const long = `mcp__${'srv'.repeat(12)}__${'tool'.repeat(8)}`
      const enc = new TextEncoder()
      let sent = null
      const fetchFn = async (_url, init) => {
        sent = JSON.parse(init.body)
        const alias = sent.tools[0].functionDeclarations[0].name
        const chunk = { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: alias, args: {} } }] }, finishReason: 'STOP' }] }
        return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield enc.encode(`data: ${JSON.stringify(chunk)}\n\n`) } } }
      }
      const client = createAnthropicGeminiShimClient({ apiKey: 'unit-test-key', fetchFn })
      const run = async (name) => {
        const st = client.messages.stream({
          model: 'gemini-3-pro',
          messages: [{ role: 'user', content: 'go' }],
          tools: [{ name, description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' } } } }],
        })
        const events = []
        for await (const e of st) events.push(e)
        return { final: await st.finalMessage(), events }
      }
      const { final, events } = await run(long)
      assert.ok(GEMINI_NAME_RE.test(sent.tools[0].functionDeclarations[0].name))
      assert.notEqual(sent.tools[0].functionDeclarations[0].name, long)
      assert.equal(final.content[0].name, long)
      assert.ok(events.some((e) => e.type === 'content_block_start' && e.content_block.name === long))
      // a second, different request through the same client is independent
      const other = await run('bad name!')
      assert.equal(other.final.content[0].name, 'bad name!')
    })
  })
})
