import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createAnthropicGeminiShimClient } from '../src/anthropic-gemini-shim.js'
import { fetchGeminiModels } from '../src/gemini-models.js'
import { GEMINI_KEY_HEADER_UNSAFE_MESSAGE } from '../src/gemini-key-safety.js'
import { redactValue, redactBounded } from '../src/redaction.js'

// Credential-shaped values are built at run time so no key-shaped literal is committed.
const dashKey = 'AIza' + 'A'.repeat(34) + '-'
const plainKey = 'AIza' + 'B'.repeat(35)
// Not Google-shaped, so only the exact-value removal can mask it.
const oddKey = 'gk' + 'q'.repeat(12) + '#k'
const newlineKey = 'AIza' + 'C'.repeat(35) + '\n' + 'trailing' + 'D'.repeat(8)

const params = { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }

async function failure(client) {
  try {
    for await (const _ev of client.messages.stream(params)) { /* consume */ }
  } catch (err) {
    return err
  }
  assert.fail('expected the stream to throw')
}

function everyText(err) {
  return [err.message, err.stack, err.name, String(err.code ?? ''), JSON.stringify(err.error ?? {}), String(err.cause?.message ?? '')].join('\n')
}

describe('gemini key stays out of error text', () => {
  it('refuses a newline-containing credential with a fixed message and makes no request', async () => {
    let calls = 0
    const fetchFn = async () => { calls++; return { ok: true, status: 200, body: [] } }
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: newlineKey, fetchFn }))
    assert.equal(calls, 0, 'no request may be made')
    assert.equal(err.message, GEMINI_KEY_HEADER_UNSAFE_MESSAGE)
    assert.ok(!everyText(err).includes(newlineKey.split('\n')[1]), 'no part of the value in the error')
    assert.ok(!everyText(err).includes(newlineKey.slice(0, 20)), 'no part of the value in the error')
  })

  it('refuses other control characters', async () => {
    for (const bad of ['AIza\rzz', 'AIza\u0000zz', 'AIza\u007fzz', 'AIzaĀzz']) {
      let calls = 0
      const fetchFn = async () => { calls++; return { ok: true, status: 200, body: [] } }
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: bad, fetchFn }))
      assert.equal(calls, 0)
      assert.equal(err.message, GEMINI_KEY_HEADER_UNSAFE_MESSAGE)
    }
  })

  for (const [label, key] of [['a key ending in -', dashKey], ['an ordinary key', plainKey], ['a non-Google-shaped key', oddKey]]) {
    it(`removes ${label} from an HTTP error body that echoes it`, async () => {
      const fetchFn = async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: { message: `API key ${key} was rejected (${key})` } }),
      })
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: key, fetchFn }))
      assert.equal(err.status, 403)
      assert.ok(!everyText(err).includes(key), 'key must not be in the error')
      assert.ok(err.message.includes('[REDACTED]'), 'marker expected')
    })

    it(`removes ${label} from a thrown fetch error`, async () => {
      const fetchFn = async () => {
        const e = new TypeError(`Headers.append: "${key}" is an invalid header value.`)
        e.cause = new Error(`inner ${key}`)
        throw e
      }
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: key, fetchFn }))
      assert.ok(!everyText(err).includes(key), 'key must not be in the error')
      assert.equal(err.cause, undefined, 'original cause is not carried')
    })

    it(`removes ${label} from a mid-stream error frame`, async () => {
      const enc = new TextEncoder()
      const fetchFn = async () => ({
        ok: true,
        status: 200,
        body: { async *[Symbol.asyncIterator]() { yield enc.encode(`data: ${JSON.stringify({ error: { code: 429, status: 'X', message: `quota for ${key}` } })}\n\n`) } },
      })
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: key, fetchFn }))
      assert.equal(err.status, 429)
      assert.ok(!everyText(err).includes(key), 'key must not be in the error')
    })
  }

  it('removes the key from a prompt-block error', async () => {
    const enc = new TextEncoder()
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      body: { async *[Symbol.asyncIterator]() { yield enc.encode(`data: ${JSON.stringify({ promptFeedback: { blockReason: oddKey } })}\n\n`) } },
    })
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: oddKey, fetchFn }))
    assert.equal(err.status, 400)
    assert.ok(!everyText(err).includes(oddKey), 'key must not be in the error')
  })

  it('removes the key when a long body is clipped at the 300-char boundary', async () => {
    const fetchFn = async () => ({ ok: false, status: 500, text: async () => 'x'.repeat(290) + oddKey })
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: oddKey, fetchFn }))
    assert.ok(!err.message.includes(oddKey.slice(0, 5)), 'no key prefix may survive the clip')
  })

  it('keeps an abort recognisable as an abort and keeps the error name', async () => {
    const fetchFn = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e }
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: plainKey, fetchFn }))
    assert.equal(err.name, 'AbortError')
  })

  it('model discovery makes no request with a header-unsafe key and names no part of it', async () => {
    let calls = 0
    const fetchFn = async () => { calls++; return { ok: true, status: 200, json: async () => ({}) } }
    assert.equal(await fetchGeminiModels({ apiKey: newlineKey, fetchFn }), null)
    assert.equal(calls, 0)
  })
})

describe('Google key redaction pattern', () => {
  it('masks a key whose last character is - or _', () => {
    for (const key of [dashKey, 'AIza' + 'E'.repeat(34) + '_']) {
      for (const text of [key, `key=${key}`, `bad ${key}.`, `"${key}"`, `${key} next`]) {
        const out = redactValue(text)
        assert.ok(!out.includes(key.slice(4, 30)), `not masked: ${out}`)
      }
      assert.ok(!redactBounded(`echo ${key}`, 300).includes(key.slice(4, 30)), 'redactBounded must mask it')
    }
  })

  it('still does not match into a longer alphanumeric run or short words', () => {
    for (const s of ['AIzawa', 'AIzawa' + 'x'.repeat(40), 'AIza' + 'F'.repeat(40)]) {
      assert.equal(redactValue(s), s)
    }
  })
})
