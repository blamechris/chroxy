import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createAnthropicGeminiShimClient } from '../src/anthropic-gemini-shim.js'
import { fetchGeminiModels, refreshGeminiModels, _resetGeminiModelsCacheForTest } from '../src/gemini-models.js'
import { getRegistryForProvider } from '../src/models.js'
import {
  GEMINI_KEY_HEADER_UNSAFE_MESSAGE,
  GEMINI_MALFORMED_JSON_MESSAGE,
  GEMINI_KEY_TOO_LONG_MESSAGE,
  GEMINI_DETAILS_WITHHELD_MESSAGE,
  normalizeGeminiKey,
  scrubGeminiKey,
  sanitizeGeminiError,
} from '../src/gemini-key-safety.js'
import { redactValue, redactBounded } from '../src/redaction.js'
import { addLogListener, removeLogListener, setLogLevel, getLogLevel } from '../src/logger.js'
import { ClaudeByokSession } from '../src/byok-session.js'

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

// True when any run of `n` consecutive characters of `key` appears in `text`.
function hasKeyRun(text, key, n = 8) {
  for (let i = 0; i + n <= key.length; i++) {
    if (text.includes(key.slice(i, i + n))) return true
  }
  return false
}

// Run `fn` with debug logging on and return every log line it produced.
async function captureLogs(fn) {
  const lines = []
  const listener = (entry) => lines.push(`${entry.component} ${entry.message}`)
  const prev = getLogLevel()
  setLogLevel('debug')
  addLogListener(listener)
  try {
    await fn()
  } finally {
    removeLogListener(listener)
    setLogLevel(prev)
  }
  return lines.join('\n')
}

const okSse = () => {
  const enc = new TextEncoder()
  const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }
  return { async *[Symbol.asyncIterator]() { yield enc.encode(`data: ${JSON.stringify(chunk)}\n\n`) } }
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

  it('model discovery makes no request with a header-unsafe key and logs no part of it', async () => {
    let calls = 0
    const fetchFn = async () => { calls++; return { ok: true, status: 200, json: async () => ({}) } }
    const logs = await captureLogs(async () => {
      assert.equal(await fetchGeminiModels({ apiKey: newlineKey, fetchFn }), null)
    })
    assert.equal(calls, 0)
    assert.ok(logs.includes('gemini-models'), 'the probe logged its refusal')
    assert.ok(!hasKeyRun(logs, newlineKey), 'no part of the key in the log')
  })

  it('model discovery scrubs an encoded key from a thrown fetch error before logging it', async () => {
    const fetchFn = async () => { throw new TypeError(`failed ${encodeURIComponent(encKey)} and ${encodeURIComponent(encKey).toLowerCase()}`) }
    const logs = await captureLogs(async () => {
      assert.equal(await fetchGeminiModels({ apiKey: encKey, fetchFn }), null)
    })
    assert.ok(logs.includes('probe failed'), 'the failure was logged')
    assert.ok(!hasKeyRun(logs, encKey), 'no part of the key in the log')
    assert.ok(!hasKeyRun(logs, encodeURIComponent(encKey)), 'no part of the encoded key in the log')
  })
})

// A key with characters encodeURIComponent and JSON.stringify both change.
const encKey = 'ab#c/' + 'k'.repeat(14) + '"q\\z'
const slashKey = 'custom/' + 'z'.repeat(16)

describe('encoded forms of the key', () => {
  const lowerEscapes = (s) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())
  const mixedEscapes = (s) => { let i = 0; return s.replace(/%[0-9A-F]{2}/g, (m) => (i++ % 2 ? m.toLowerCase() : m)) }

  for (const [label, form] of [
    ['uppercase', (k) => encodeURIComponent(k)],
    ['lowercase', (k) => lowerEscapes(encodeURIComponent(k))],
    ['mixed-case', (k) => mixedEscapes(encodeURIComponent(k))],
  ]) {
    it(`removes ${label} percent escapes from an HTTP error body`, async () => {
      for (const key of [slashKey, encKey]) {
        const fetchFn = async () => ({ ok: false, status: 400, text: async () => `bad key ${form(key)}` })
        const err = await failure(createAnthropicGeminiShimClient({ apiKey: key, fetchFn }))
        assert.ok(!hasKeyRun(everyText(err), key.replace(/[^a-z]/g, '')), 'letters of the key must not survive')
        assert.ok(!everyText(err).toLowerCase().includes('%2f'), 'no escaped key remains')
      }
    })

    it(`removes ${label} percent escapes from a discovery diagnostic`, async () => {
      const fetchFn = async () => { throw new TypeError(`failed ${form(slashKey)}`) }
      const logs = await captureLogs(async () => { await fetchGeminiModels({ apiKey: slashKey, fetchFn }) })
      assert.ok(logs.includes('probe failed'))
      assert.ok(!logs.includes('zzzzzzzz'), 'key material in the log')
    })
  }

  it('removes the JSON-escaped form of a key holding a quote and a backslash', async () => {
    const jsonKey = 'jk' + 'n'.repeat(14) + '"\\'
    const fetchFn = async () => { throw new Error(`echo ${JSON.stringify(jsonKey)}`) }
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: jsonKey, fetchFn }))
    assert.ok(!everyText(err).includes('nnnnnnnn'), 'key material in the error')
  })

  it('scrubs a thrown plain object carrying the encoded key in error.message and the key in code', async () => {
    const fetchFn = async () => { throw { message: 'x', error: { message: encodeURIComponent(encKey), status: encKey }, code: encKey } }
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: encKey, fetchFn }))
    assert.ok(!hasKeyRun(everyText(err), 'k'.repeat(14)), 'key material in the error')
    assert.ok(!hasKeyRun(everyText(err), encodeURIComponent(encKey)), 'encoded key in the error')
  })

  it('scrubs a message holding the JSON.stringify content of the key', async () => {
    const fetchFn = async () => { throw new Error(`body ${JSON.stringify({ k: encKey })}`) }
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: encKey, fetchFn }))
    assert.ok(!hasKeyRun(everyText(err), 'k'.repeat(14)), 'key material in the error')
  })
})

describe('sanitizeGeminiError on its own', () => {
  it('scrubs error.message, error.status, code and name from an unscrubbed error', () => {
    const e = new Error('plain')
    e.code = `c-${oddKey}`
    e.status = 500
    e.error = { code: 500, status: `s-${oddKey}`, message: `m-${oddKey}` }
    const out = sanitizeGeminiError(e, oddKey)
    assert.equal(out.status, 500)
    assert.ok(!everyText(out).includes(oddKey), 'key in the sanitized error')
    assert.ok(out.error.message.includes('[REDACTED]'), 'error.message scrubbed')
    assert.ok(out.code.includes('[REDACTED]'), 'code scrubbed')
  })

  it('keeps an abort on the cause chain recognisable to the session', () => {
    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    const out = sanitizeGeminiError(new TypeError('terminated', { cause: abortErr }), plainKey)
    assert.ok(ClaudeByokSession._isGenuineAbort(out), 'abort must survive sanitization')
    assert.ok(!ClaudeByokSession._isGenuineAbort(sanitizeGeminiError(new TypeError('terminated'), plainKey)))
  })
})

describe('parse diagnostics', () => {
  const parseKey = 'gk' + 'm'.repeat(30) + '#k'

  it('replaces the JSON.parse diagnostic of a malformed SSE frame', async () => {
    const enc = new TextEncoder()
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      body: { async *[Symbol.asyncIterator]() { yield enc.encode(`data: ${parseKey} {not json\n\n`) } },
    })
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: parseKey, fetchFn }))
    assert.equal(err.message, GEMINI_MALFORMED_JSON_MESSAGE)
    assert.ok(!hasKeyRun(everyText(err), parseKey), 'no key run in the error')
  })

  it('replaces the Response.json() diagnostic in model discovery', async () => {
    const fetchFn = async () => new Response(`${parseKey} {not json`, { status: 200 })
    const logs = await captureLogs(async () => { assert.equal(await fetchGeminiModels({ apiKey: parseKey, fetchFn }), null) })
    assert.ok(logs.includes(GEMINI_MALFORMED_JSON_MESSAGE), 'fixed message logged')
    assert.ok(!hasKeyRun(logs, parseKey), 'no key run in the log')
  })
})

describe('malformed UTF-16 and whitespace in the key', () => {
  for (const [label, bad] of [['lone high surrogate', 'invalid-' + String.fromCharCode(0xd800)], ['lone low surrogate', 'invalid-' + String.fromCharCode(0xdc00)]]) {
    it(`keeps the fixed refusal for a ${label}`, async () => {
      let calls = 0
      const fetchFn = async () => { calls++; return { ok: true, status: 200, body: [] } }
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: bad, fetchFn }))
      assert.equal(calls, 0)
      assert.equal(err.code, 'GEMINI_KEY_HEADER_UNSAFE')
      assert.equal(err.message, GEMINI_KEY_HEADER_UNSAFE_MESSAGE)
    })
  }

  it('sends an untrimmed key the way fetch would, trimmed', async () => {
    let sent = null
    const fetchFn = async (_url, init) => { sent = init.headers['x-goog-api-key']; return { ok: true, status: 200, body: okSse() } }
    const client = createAnthropicGeminiShimClient({ apiKey: ' \t\r\n' + plainKey + '\r\n ', fetchFn })
    for await (const _ev of client.messages.stream(params)) { /* consume */ }
    assert.equal(sent, plainKey)
  })

  it('refuses a key with an inner CR or LF and a key that is only whitespace', async () => {
    for (const bad of ['ab\rcd', 'ab\ncd', ' \r\n ']) {
      let calls = 0
      const fetchFn = async () => { calls++; return { ok: true, status: 200, body: [] } }
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: bad, fetchFn }))
      assert.equal(calls, 0)
      assert.equal(err.message, GEMINI_KEY_HEADER_UNSAFE_MESSAGE)
    }
  })

  it('scrubs both the raw and the trimmed form of an untrimmed key', async () => {
    const raw = plainKey + '\r\n'
    const fetchFn = async () => ({ ok: false, status: 401, text: async () => `echo ${plainKey} and ${JSON.stringify(raw)}` })
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: raw, fetchFn }))
    assert.ok(!hasKeyRun(everyText(err), plainKey), 'key material in the error')
  })

  it('model discovery sends the trimmed key', async () => {
    let sent = null
    const fetchFn = async (_u, init) => { sent = init.headers['x-goog-api-key']; return { ok: true, status: 200, json: async () => ({ models: [] }) } }
    await fetchGeminiModels({ apiKey: plainKey + '\n', fetchFn })
    assert.equal(sent, plainKey)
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

  it('keeps short words readable and masks the 35 key characters of a longer run (#9130)', () => {
    for (const s of ['AIzawa', 'AIza' + 'F'.repeat(34)]) {
      assert.equal(redactValue(s), s)
    }
    assert.equal(redactValue('AIza' + 'F'.repeat(40)), '[REDACTED]' + 'F'.repeat(5))
  })
})

describe('fail closed and key length cap', () => {
  // Header-safe, and big enough that a pattern built from it is "too large".
  const hugeKey = 'AuditSynthetic' + 'qz/'.repeat(7000)
  const longKey = 'k'.repeat(1025)

  it('refuses a key over 1024 characters with a fixed message, before any request', async () => {
    for (const key of [hugeKey, longKey]) {
      let calls = 0
      const fetchFn = async () => { calls++; return { ok: true, status: 200, body: [] } }
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: key, fetchFn }))
      assert.equal(calls, 0)
      assert.equal(err.code, 'GEMINI_KEY_TOO_LONG')
      assert.equal(err.message, GEMINI_KEY_TOO_LONG_MESSAGE)
      assert.ok(!hasKeyRun(everyText(err), key), 'no key material in the error')
      const logs = await captureLogs(async () => { assert.equal(await fetchGeminiModels({ apiKey: key, fetchFn }), null) })
      assert.equal(calls, 0)
      assert.ok(!hasKeyRun(logs, key), 'no key material in the log')
    }
  })

  it('accepts a key of exactly 1024 characters', async () => {
    let sent = null
    const fetchFn = async (_u, init) => { sent = init.headers['x-goog-api-key']; return { ok: true, status: 200, body: okSse() } }
    const key = 'k'.repeat(1024)
    for await (const _ev of createAnthropicGeminiShimClient({ apiKey: key, fetchFn }).messages.stream(params)) { /* consume */ }
    assert.equal(sent, key)
  })

  it('scrubGeminiKey returns fixed text, not the thrown message, when a matcher cannot be built', () => {
    const out = scrubGeminiKey(`transport failed for ${hugeKey}`, hugeKey)
    assert.equal(out, GEMINI_DETAILS_WITHHELD_MESSAGE)
  })

  it('sanitizeGeminiError never throws and carries no key-derived text when scrubbing fails', () => {
    const e = new TypeError(`failed ${hugeKey}`)
    e.status = 502
    const out = sanitizeGeminiError(e, hugeKey)
    assert.ok(!hasKeyRun(everyText(out), hugeKey, 12), 'no key-derived text')
    assert.ok(everyText(out).length < 2000, 'bounded')
  })

  it('sanitizeGeminiError returns fixed text when reading the error itself throws', () => {
    const hostile = { get message() { throw new Error(`reading failed ${oddKey}`) } }
    let out
    assert.doesNotThrow(() => { out = sanitizeGeminiError(hostile, oddKey) })
    assert.equal(out.message, GEMINI_DETAILS_WITHHELD_MESSAGE)
  })

  it('sanitizeGeminiError returns fixed text when a code getter throws a key-bearing error', () => {
    const hostile = { message: 'x', get code() { throw new Error(`leak ${oddKey}`) } }
    let out
    assert.doesNotThrow(() => { out = sanitizeGeminiError(hostile, oddKey) })
    assert.equal(out.message, GEMINI_DETAILS_WITHHELD_MESSAGE)
    assert.ok(!everyText(out).includes(oddKey), 'no key material')
  })

  it('a fetch error object with a throwing code getter reaches the caller withheld', async () => {
    const fetchFn = async () => { throw { message: 'x', get code() { throw new Error(`leak ${oddKey}`) } } }
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: oddKey, fetchFn }))
    assert.equal(err.message, GEMINI_DETAILS_WITHHELD_MESSAGE)
    assert.ok(!everyText(err).includes(oddKey), 'no key material')
  })

  it('forced matcher failure yields only fixed text at the client-error boundary', async () => {
    const orig = Buffer.from
    const m = mock.method(Buffer, 'from', (...a) => { if (a[1] === 'latin1') throw new Error(`forced ${String(a[0])}`); return orig(...a) })
    try {
      const fetchFn = async () => { throw new TypeError(`transport ${oddKey}`) }
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: oddKey, fetchFn }))
      assert.equal(err.message, GEMINI_DETAILS_WITHHELD_MESSAGE)
      assert.ok(!hasKeyRun(everyText(err), oddKey), 'no key material')
    } finally {
      m.mock.restore()
    }
  })

  it('forced matcher failure yields only fixed text at the logger boundary', async () => {
    const orig = Buffer.from
    const m = mock.method(Buffer, 'from', (...a) => { if (a[1] === 'latin1') throw new Error(`forced ${String(a[0])}`); return orig(...a) })
    try {
      const fetchFn = async () => { throw new TypeError(`transport ${oddKey}`) }
      const logs = await captureLogs(async () => { await fetchGeminiModels({ apiKey: oddKey, fetchFn }) })
      assert.ok(logs.includes(GEMINI_DETAILS_WITHHELD_MESSAGE), 'fixed text logged')
      assert.ok(!hasKeyRun(logs, oddKey), 'no key material in the log')
    } finally {
      m.mock.restore()
    }
  })

  it('the refreshGeminiModels catch logs fixed text, never the error message', async () => {
    _resetGeminiModelsCacheForTest()
    const registry = getRegistryForProvider('gemini-byok')
    const realUpdate = registry.updateModels
    registry.updateModels = () => { const e = new Error(`registry failed ${oddKey}`); e.status = 500; throw e }
    try {
      const fetchFn = async () => new Response(JSON.stringify({ models: [{ name: 'models/gemini-audit-x', displayName: 'Audit X', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1000 }] }), { status: 200 })
      const logs = await captureLogs(async () => {
        await refreshGeminiModels({ apiKey: oddKey, fetchFn, force: true })
      })
      assert.ok(logs.includes('refreshGeminiModels(gemini-byok) failed; details withheld'), `catch not reached: ${logs.slice(0, 200)}`)
      assert.ok(!hasKeyRun(logs, oddKey), 'no key material in the log')
      assert.ok(logs.includes('(HTTP 500)'), 'safe status kept')
    } finally {
      registry.updateModels = realUpdate
      _resetGeminiModelsCacheForTest()
    }
  })
})

describe('reflected encodings of the key', () => {
  const reflKey = 'gk' + 'Q'.repeat(12) + ' ' + 'r'.repeat(12) + '#t'
  const hexAll = (k, upper) => [...Buffer.from(k)].map((b) => '%' + (upper ? b.toString(16).toUpperCase() : b.toString(16)).padStart(2, '0')).join('')
  const uAll = (k, upper) => [...k].map((c) => '\\u' + (upper ? c.charCodeAt(0).toString(16).toUpperCase() : c.charCodeAt(0).toString(16)).padStart(4, '0')).join('')
  const forms = {
    base64: (k) => Buffer.from(k).toString('base64'),
    base64url: (k) => Buffer.from(k).toString('base64url'),
    'fully percent-encoded': (k) => hexAll(k, false),
    'fully percent-encoded (uppercase)': (k) => hexAll(k, true),
    'double percent-encoded': (k) => encodeURIComponent(hexAll(k, true)),
    'lowercase \\u escapes': (k) => uAll(k, false),
    'uppercase \\u escapes': (k) => uAll(k, true),
    'form-encoded with + for a space': (k) => encodeURIComponent(k).replace(/%20/g, '+'),
  }
  const leaks = (text, form) => hasKeyRun(text, reflKey) || hasKeyRun(text, form)

  for (const [label, build] of Object.entries(forms)) {
    const form = build(reflKey)
    it(`${label}: removed at the HTTP-error boundary`, async () => {
      const fetchFn = async () => ({ ok: false, status: 400, text: async () => `rejected ${form} please` })
      const err = await failure(createAnthropicGeminiShimClient({ apiKey: reflKey, fetchFn }))
      assert.ok(!leaks(everyText(err), form), `leaked: ${err.message.slice(0, 120)}`)
    })

    it(`${label}: removed at the discovery logger boundary`, async () => {
      const fetchFn = async () => { throw new TypeError(`rejected ${form} please`) }
      const logs = await captureLogs(async () => { await fetchGeminiModels({ apiKey: reflKey, fetchFn }) })
      assert.ok(logs.includes('probe failed'), 'failure logged')
      assert.ok(!leaks(logs, form), 'leaked into the log')
    })
  }

  it('leaves unrelated text alone', () => {
    assert.equal(scrubGeminiKey('quota exceeded for model gemini-x', reflKey), 'quota exceeded for model gemini-x')
  })
})

describe('key normalization', () => {
  it('trims without quadratic work on an interior whitespace run', () => {
    // Sized so a quadratic trim costs many seconds: the ceiling is a generous,
    // one-sided smoke check (#7041), not a tight budget a loaded runner could miss.
    const input = 'A' + ' '.repeat(200000) + 'B'
    const started = Date.now()
    assert.equal(normalizeGeminiKey(input), input)
    // DISPOSITION (#9501): CONTRACT. A quadratic trim returns the same string, only slower, so time
    // is the only observable. It costs many seconds at this size and the linear trim a few
    // milliseconds, so the one-sided 5 s ceiling holds ~1000x over a loaded host.
    assert.ok(Date.now() - started < 5000, 'must be linear')
    assert.equal(normalizeGeminiKey(' \t\r\n' + 'A B' + '\n\r\t '), 'A B')
    assert.equal(normalizeGeminiKey(' \r\n '), '')
  })

  it('scrubs the trimmed form of a whitespace-padded key echoed without the padding', async () => {
    const fetchFn = async () => ({ ok: false, status: 400, text: async () => `rejected ${oddKey}.` })
    const err = await failure(createAnthropicGeminiShimClient({ apiKey: '\t' + oddKey + '\n', fetchFn }))
    assert.ok(!everyText(err).includes(oddKey), 'trimmed key in the error')
  })
})
