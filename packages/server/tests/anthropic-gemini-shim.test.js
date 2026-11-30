import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildGeminiStreamUrl,
  normalizeGeminiModelPathId,
  createAnthropicGeminiShimClient,
} from '../src/anthropic-gemini-shim.js'

// Credential-shaped fixtures are assembled at run time, never written as one literal.
const fakeKey = (tag) => ['AI', 'za-', tag].join('')

function sseStreamFromChunks(chunks) {
  const encoder = new TextEncoder()
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) {
        yield encoder.encode(c)
      }
    },
  }
}

describe('anthropic-gemini-shim', () => {
  it('normalizes model paths and builds stream URL without leaking api keys in query string', () => {
    assert.equal(normalizeGeminiModelPathId('models/gemini-4-neon'), 'gemini-4-neon')
    assert.equal(normalizeGeminiModelPathId('gemini-2.5-pro'), 'gemini-2.5-pro')
    const url = buildGeminiStreamUrl('https://generativelanguage.googleapis.com/v1beta/', 'models/gemini-4-neon')
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse')
    assert.throws(() => buildGeminiStreamUrl('https://example.com/v1beta', ''), /non-empty model id/)
  })

  it('streams SSE chunks into Anthropic SDK events and assembles finalMessage', async () => {
    let capturedUrl = null
    let capturedInit = null
    const fetchFn = async (url, init) => {
      capturedUrl = url
      capturedInit = init
      return {
        ok: true,
        status: 200,
        body: sseStreamFromChunks([
          'data: {"responseId":"r1","modelVersion":"gemini-4-neon","candidates":[{"content":{"role":"model","parts":[{"text":"Hello "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Neon!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":5}}\n\n',
        ]),
      }
    }

    const client = createAnthropicGeminiShimClient({
      apiKey: fakeKey('secret-test-key'),
      fetchFn,
    })

    const stream = client.messages.stream({
      model: 'gemini-4-neon',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'Say hi' }],
    })

    const received = []
    for await (const ev of stream) {
      received.push(ev)
    }
    const final = await stream.finalMessage()

    assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse')
    assert.equal(capturedInit.headers['x-goog-api-key'], fakeKey('secret-test-key'))
    assert.equal(capturedUrl.includes('AIza'), false, 'API key must never appear in request URL')
    assert.ok(received.some((e) => e.type === 'content_block_delta' && e.delta.text === 'Hello '))
    assert.ok(received.some((e) => e.type === 'content_block_delta' && e.delta.text === 'Neon!'))
    assert.equal(final.stop_reason, 'end_turn')
    assert.deepEqual(final.content, [{ type: 'text', text: 'Hello Neon!' }])
    assert.equal(final.usage.input_tokens, 12)
    assert.equal(final.usage.output_tokens, 5)
  })

  it('surfaces Gemini HTTP error detail with status code', async () => {
    const fetchFn = async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message: 'API key not valid.' } }),
    })

    const client = createAnthropicGeminiShimClient({ apiKey: 'bad-key', fetchFn })
    const stream = client.messages.stream({
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'hi' }],
    })

    await assert.rejects(async () => {
      for await (const _ev of stream) { /* consume */ }
    }, (err) => {
      assert.equal(err.status, 401)
      assert.ok(err.message.includes('API key not valid.'))
      return true
    })
  })

  it('throws on mid-stream HTTP 200 SSE error payloads and rethrows from finalMessage()', async () => {
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      body: sseStreamFromChunks([
        'data: {"error":{"code":500,"message":"Internal backend fault","status":"INTERNAL"}}\n\n',
      ]),
    })

    const client = createAnthropicGeminiShimClient({ apiKey: fakeKey('key'), fetchFn })
    const stream = client.messages.stream({
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'hi' }],
    })

    await assert.rejects(async () => {
      for await (const _ev of stream) { /* consume */ }
    }, (err) => {
      assert.equal(err.status, 500)
      assert.ok(err.message.includes('Internal backend fault'))
      return true
    })
    await assert.rejects(() => stream.finalMessage(), /Internal backend fault/)
  })

  it('throws when promptFeedback.blockReason arrives with zero candidates', async () => {
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      body: sseStreamFromChunks([
        'data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n',
      ]),
    })

    const client = createAnthropicGeminiShimClient({ apiKey: fakeKey('key'), fetchFn })
    const stream = client.messages.stream({
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'hi' }],
    })

    await assert.rejects(async () => {
      for await (const _ev of stream) { /* consume */ }
    }, /prompt blocked \(SAFETY\)/)
  })

  it('cancels the response body on abort and rejects invalid base URLs', async () => {
    let cancelled = false
    const ac = new AbortController()
    const body = {
      async cancel() { cancelled = true },
      async *[Symbol.asyncIterator]() {
        yield new TextEncoder().encode('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"partial"}]}}]}\n\n')
        ac.abort()
        yield new TextEncoder().encode('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"more"}]}}]}\n\n')
      },
    }
    const fetchFn = async () => ({ ok: true, status: 200, body })
    const client = createAnthropicGeminiShimClient({ apiKey: fakeKey('key'), fetchFn })
    const stream = client.messages.stream(
      { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] },
      { signal: ac.signal },
    )
    await assert.rejects(async () => {
      for await (const _ev of stream) { /* consume */ }
    }, (err) => err.name === 'AbortError')
    assert.equal(cancelled, true)

    assert.throws(() => buildGeminiStreamUrl('https://user:pass@proxy.invalid/v1beta', 'gemini-4-neon'), /embedded credentials/)
    assert.throws(() => buildGeminiStreamUrl('file:///etc/passwd', 'gemini-4-neon'), /scheme/)
    assert.throws(() => buildGeminiStreamUrl('https://proxy.invalid/v1beta?', 'gemini-4-neon'), /query string or fragment/)
    assert.throws(() => buildGeminiStreamUrl('https://proxy.invalid/v1beta#', 'gemini-4-neon'), /query string or fragment/)
  })

  it('redacts secrets spanning the 300-char boundary in non-JSON HTTP error bodies', async () => {
    const padding = 'x'.repeat(285)
    // Assemble dynamically (matching redaction-credential-boundaries.test.js) so
    // static secret scanners never flag a contiguous synthetic Google API key literal.
    const token = 'AIza' + 'T'.repeat(35)
    const fetchFn = async () => ({
      ok: false,
      status: 502,
      text: async () => `${padding} key=${token} trailing`,
    })

    const client = createAnthropicGeminiShimClient({ apiKey: fakeKey('key'), fetchFn })
    const stream = client.messages.stream({
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'hi' }],
    })

    await assert.rejects(async () => {
      for await (const _ev of stream) { /* consume */ }
    }, (err) => {
      assert.equal(err.status, 502)
      assert.equal(err.message.includes('AIzaTTTT'), false, 'partial secret prefix must not leak')
      return true
    })
  })
})
