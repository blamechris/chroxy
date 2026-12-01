// #9416: the Gemini response stream is bounded, and a truncated or unsuccessful
// generation is an error (or a refusal), never a successful turn.
//
// Everything is synthetic: a fake fetchFn and in-memory streams. No network, and no
// credential-shaped literals (the placeholder key is built at run time).
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { ReadableStream } from 'node:stream/web'
import http from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GeminiByokSession } from '../src/gemini-byok-session.js'
import { createAnthropicGeminiShimClient, GEMINI_STREAM_LIMITS } from '../src/anthropic-gemini-shim.js'
import { anthropicRequestToGemini } from '../src/anthropic-gemini-translate.js'
import { outcomeFromAnthropicStopReason } from '../src/turn-outcome.js'

const KEY = ['unit', 'test', 'key'].join('-')
const enc = new TextEncoder()
const MiB = 1024 * 1024

const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const textFrame = (text, extra = {}) => frame({ candidates: [{ content: { role: 'model', parts: [{ text }] }, ...extra }] })

/**
 * A web ReadableStream that yields `next(i)` until it returns null; counts pulls and records cancel.
 * It also ends itself after FLOOD_BYTES so a reader with no cap finishes (and fails the test) instead of
 * looping until the machine runs out of memory.
 */
const FLOOD_BYTES = 48 * 1024 * 1024
function generatedBody(next) {
  const state = { pulled: 0, cancelled: false }
  let i = 0
  let sent = 0
  const body = new ReadableStream({
    pull(controller) {
      const chunk = sent > FLOOD_BYTES ? null : next(i++)
      if (chunk === null) { controller.close(); return }
      sent += chunk.length
      state.pulled++
      controller.enqueue(typeof chunk === 'string' ? enc.encode(chunk) : chunk)
    },
    cancel() { state.cancelled = true },
  })
  return { body, state }
}

function bodyOf(chunks) {
  return generatedBody((i) => (i < chunks.length ? chunks[i] : null)).body
}

function clientFor(fetchFn, extra = {}) {
  return createAnthropicGeminiShimClient({ apiKey: KEY, fetchFn, ...extra })
}

/**
 * Fail (rather than hang) when a stream never settles: without this, a reader with no idle deadline
 * leaves the event loop empty and node:test cancels every remaining test in the file as "flake".
 * The watchdog timer is cleared on every path, so it never counts as a leaked deadline timer.
 */
function watchdog(promise, ms = 5000) {
  let timer
  const hung = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('stream never settled')), ms) })
  return Promise.race([promise, hung]).finally(() => clearTimeout(timer))
}

async function run(client) {
  const st = client.messages.stream({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] })
  const events = []
  return watchdog((async () => {
    for await (const e of st) events.push(e)
    return { events, final: await st.finalMessage() }
  })())
}

async function failure(client) {
  try {
    await run(client)
  } catch (err) {
    return err
  }
  return assert.fail('expected the stream to fail')
}

const okResponse = (body) => async () => ({ ok: true, status: 200, body })
const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length

describe('gemini stream bounds (#9416)', () => {
  describe('size limits', () => {
    it('stops a stream that never sends a newline, before it grows past the line cap', async () => {
      const { body, state } = generatedBody(() => 'x'.repeat(64 * 1024))
      const err = await failure(clientFor(okResponse(body)))
      assert.equal(err.code, 'GEMINI_STREAM_TOO_LARGE')
      assert.ok(/line/.test(err.message))
      assert.equal(state.cancelled, true, 'the body is cancelled on overflow')
      assert.ok(state.pulled * 64 * 1024 < 4 * MiB, 'stopped reading shortly after the cap')
    })

    it('stops data: lines that never reach an event delimiter at the event cap', async () => {
      const line = `data: ${'y'.repeat(1000)}\n`
      const chunk = line.repeat(100) // ~100 KB, no blank line anywhere
      const { body, state } = generatedBody(() => chunk)
      const err = await failure(clientFor(okResponse(body)))
      assert.equal(err.code, 'GEMINI_STREAM_TOO_LARGE')
      assert.ok(/event/.test(err.message))
      assert.equal(state.cancelled, true)
      assert.ok(state.pulled * chunk.length < 6 * MiB)
    })

    it('rejects one huge data line before parsing it', async () => {
      const big = `data: {"candidates":[{"content":{"parts":[{"text":"${'z'.repeat(2 * MiB)}"}]}}]}\n\n`
      const err = await failure(clientFor(okResponse(bodyOf([big]))))
      assert.equal(err.code, 'GEMINI_STREAM_TOO_LARGE')
      assert.ok(/line/.test(err.message))
    })

    it('stops a stream of valid events once the total response cap is passed', async () => {
      const ev = textFrame('t'.repeat(512 * 1024)) // each event is well inside the line cap
      const { body, state } = generatedBody(() => ev)
      const err = await failure(clientFor(okResponse(body)))
      assert.equal(err.code, 'GEMINI_STREAM_TOO_LARGE')
      assert.ok(/response/.test(err.message))
      assert.equal(state.cancelled, true)
      const cap = GEMINI_STREAM_LIMITS.maxTotalBytes
      assert.ok(state.pulled * ev.length <= cap + 2 * ev.length, 'no more than one chunk past the cap was read')
    })

    it('reads only a bounded prefix of an error body, and cancels the rest', async () => {
      const { body, state } = generatedBody(() => 'e'.repeat(16 * 1024))
      const fetchFn = async () => ({ ok: false, status: 500, body })
      const err = await failure(clientFor(fetchFn))
      assert.equal(err.status, 500)
      assert.equal(state.cancelled, true)
      assert.ok(state.pulled * 16 * 1024 <= GEMINI_STREAM_LIMITS.maxErrorBodyBytes + 16 * 1024)
      assert.ok(err.message.length < 1000, 'the diagnostic stays short')
    })

    it('still builds a diagnostic from a small JSON error body', async () => {
      const fetchFn = async () => ({ ok: false, status: 429, body: bodyOf([JSON.stringify({ error: { message: 'quota used up' } })]) })
      const err = await failure(clientFor(fetchFn))
      assert.equal(err.status, 429)
      assert.ok(err.message.includes('quota used up'))
    })

    it('scans linearly: a long line arriving in tiny chunks is searched once, and arrives intact', async () => {
      const text = 'q'.repeat(900 * 1024)
      const payload = textFrame(text, { finishReason: 'STOP' })
      const chunks = []
      for (let i = 0; i < payload.length; i += 30) chunks.push(payload.slice(i, i + 30))
      // Count the work, not the time (#9436): total characters handed to a newline search. A scan that
      // only looks at each new chunk touches about payload.length characters; one that rescans the
      // accumulated line per chunk touches ~payload.length * chunks / 2, which no host speed can hide.
      // This wraps String.prototype.indexOf for the duration of the call only and counts newline
      // searches; the shim itself carries no test seam.
      const realIndexOf = String.prototype.indexOf
      let scanned = 0
      String.prototype.indexOf = function (needle, ...rest) {
        if (needle === '\n') scanned += this.length
        return realIndexOf.call(this, needle, ...rest)
      }
      let final
      try {
        ({ final } = await run(clientFor(okResponse(bodyOf(chunks)))))
      } finally {
        String.prototype.indexOf = realIndexOf
      }
      assert.equal(final.content[0].text === text, true)
      assert.ok(chunks.length > 10_000, 'the fixture must be many small chunks for the bound to mean anything')
      assert.ok(scanned >= payload.length / 2, `the newline scan was not observed (${scanned} chars): the counting hook no longer sees the shim's search`)
      assert.ok(scanned <= 4 * payload.length, `newline search touched ${scanned} chars for a ${payload.length}-char payload in ${chunks.length} chunks: not linear`)
    })

    it('parses many events delivered in one chunk', async () => {
      const n = 5000
      let all = ''
      for (let i = 0; i < n; i++) all += textFrame('a', i === n - 1 ? { finishReason: 'STOP' } : {})
      const { final } = await run(clientFor(okResponse(bodyOf([all]))))
      assert.equal(final.content[0].text.length, n)
    })
  })

  describe('inactivity deadline', () => {
    it('ends a stalled stream with a user-visible error, aborts the request and clears its timer', async () => {
      const before = timeouts()
      let requestSignal = null
      let cancelled = false
      const body = new ReadableStream({ pull() { return new Promise(() => {}) }, cancel() { cancelled = true } })
      const fetchFn = async (_url, init) => { requestSignal = init.signal; return { ok: true, status: 200, body } }
      const err = await failure(clientFor(fetchFn, { streamIdleTimeoutMs: 30 }))
      assert.equal(err.code, 'GEMINI_STREAM_STALLED')
      assert.equal(err.name, 'Error', 'not an abort: the daemon must report it, not swallow it as a Stop')
      assert.equal(requestSignal.aborted, true)
      assert.equal(cancelled, true)
      assert.equal(timeouts(), before, 'no deadline timer is left behind')
    })

    it('ends a request that never answers at all', async () => {
      const fetchFn = () => new Promise(() => {})
      const err = await failure(clientFor(fetchFn, { streamIdleTimeoutMs: 30 }))
      assert.equal(err.code, 'GEMINI_STREAM_STALLED')
    })

    it('does not trip while data keeps arriving, and leaves no timer after a clean stream', async () => {
      const before = timeouts()
      const chunks = [textFrame('a'), textFrame('b', { finishReason: 'STOP' })]
      const { body } = generatedBody((i) => (i < chunks.length ? chunks[i] : null))
      const { final } = await run(clientFor(okResponse(body), { streamIdleTimeoutMs: 60_000 }))
      assert.equal(final.content[0].text, 'ab')
      assert.equal(timeouts(), before)
    })

    it('leaves no timer after a failed stream either', async () => {
      const before = timeouts()
      const err = await failure(clientFor(okResponse(bodyOf([textFrame('cut short')])), { streamIdleTimeoutMs: 60_000 }))
      assert.equal(err.code, 'GEMINI_STREAM_TRUNCATED')
      assert.equal(timeouts(), before)
    })

    it('a user Stop is still an abort, not a stall', async () => {
      const ac = new AbortController()
      const body = new ReadableStream({
        start(controller) {
          ac.signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
        },
      })
      const client = clientFor(okResponse(body), { streamIdleTimeoutMs: 60_000 })
      const st = client.messages.stream({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, { signal: ac.signal })
      setTimeout(() => ac.abort(), 20)
      await assert.rejects(watchdog((async () => { for await (const _e of st) { /* consume */ } })()), (err) => err.name === 'AbortError')
    })
  })

  describe('truncated and unsuccessful generations', () => {
    it('partial text with no finishReason is an error, not an end_turn', async () => {
      const client = clientFor(okResponse(bodyOf([textFrame('half an ans')])))
      const st = client.messages.stream({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] })
      await assert.rejects(async () => { for await (const _e of st) { /* consume */ } }, (err) => err.code === 'GEMINI_STREAM_TRUNCATED')
      await assert.rejects(() => st.finalMessage(), (err) => err.code === 'GEMINI_STREAM_TRUNCATED')
    })

    it('a function call with no finishReason never becomes tool_use', async () => {
      const call = frame({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: { p: 1 } } }] } }] })
      const err = await failure(clientFor(okResponse(bodyOf([call]))))
      assert.equal(err.code, 'GEMINI_STREAM_TRUNCATED')
    })

    it('an empty body is truncated too', async () => {
      const err = await failure(clientFor(okResponse(bodyOf([]))))
      assert.equal(err.code, 'GEMINI_STREAM_TRUNCATED')
    })

    for (const reason of ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']) {
      it(`${reason} ends the turn as refused, naming the reason`, async () => {
        const { final, events } = await run(clientFor(okResponse(bodyOf([textFrame('', { finishReason: reason })]))))
        assert.equal(final.stop_reason, 'refusal')
        assert.equal(outcomeFromAnthropicStopReason(final.stop_reason), 'refused')
        const text = final.content.map((b) => b.text ?? '').join('')
        assert.ok(text.includes(reason), 'the message names the reason')
        assert.ok(events.some((e) => e.type === 'content_block_delta' && e.delta.text.includes(reason)), 'and it is streamed')
        assert.equal(events.at(-2).delta.stop_reason, 'refusal')
      })
    }

    for (const reason of ['MALFORMED_FUNCTION_CALL', 'OTHER', 'LANGUAGE']) {
      it(`${reason} is an error`, async () => {
        const err = await failure(clientFor(okResponse(bodyOf([textFrame('x', { finishReason: reason })]))))
        assert.equal(err.code, 'GEMINI_UNSUCCESSFUL_FINISH')
        assert.ok(err.message.includes(reason))
      })
    }

    it('an unfamiliar finishReason does not put upstream text into the message', async () => {
      const err = await failure(clientFor(okResponse(bodyOf([textFrame('x', { finishReason: 'not a reason <script>' })]))))
      assert.equal(err.code, 'GEMINI_UNSUCCESSFUL_FINISH')
      assert.equal(err.message.includes('script'), false)
    })

    it('a function call followed by an unsuccessful reason is not tool_use', async () => {
      const call = (extra) => frame({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: {} } }] }, ...extra }] })
      const err = await failure(clientFor(okResponse(bodyOf([call({ finishReason: 'MALFORMED_FUNCTION_CALL' })]))))
      assert.equal(err.code, 'GEMINI_UNSUCCESSFUL_FINISH')

      const { final } = await run(clientFor(okResponse(bodyOf([call({ finishReason: 'SAFETY' })]))))
      assert.equal(final.stop_reason, 'refusal')
      assert.equal(final.content.some((b) => b.type === 'tool_use'), false, 'the call is not kept for execution or replay')
    })

    it('a function call cut off by MAX_TOKENS is max_tokens, not tool_use', async () => {
      const call = frame({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: {} } }] }, finishReason: 'MAX_TOKENS' }] })
      const { final } = await run(clientFor(okResponse(bodyOf([call]))))
      assert.equal(final.stop_reason, 'max_tokens')
      assert.equal(final.content.some((b) => b.type === 'tool_use'), false)
    })

    it('a function call that finished with STOP is still tool_use', async () => {
      const call = frame({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: { p: 1 } } }] }, finishReason: 'STOP' }] })
      const { final } = await run(clientFor(okResponse(bodyOf([call]))))
      assert.equal(final.stop_reason, 'tool_use')
      assert.deepEqual(final.content[0].input, { p: 1 })
    })

    it('MAX_TOKENS text still maps to max_tokens', async () => {
      const { final } = await run(clientFor(okResponse(bodyOf([textFrame('long', { finishReason: 'MAX_TOKENS' })]))))
      assert.equal(final.stop_reason, 'max_tokens')
      assert.equal(final.content[0].text, 'long')
    })
  })

  describe('replayed history', () => {
    const contentsFor = (messages) => anthropicRequestToGemini({ model: 'gemini-4-neon', messages }).contents

    it('does not replay an assistant turn with no content', () => {
      for (const empty of ['', [{ type: 'text', text: '' }], [], [{ type: 'thinking', thinking: '' }]]) {
        const contents = contentsFor([
          { role: 'user', content: 'a' },
          { role: 'assistant', content: empty },
          { role: 'user', content: 'b' },
        ])
        assert.equal(contents.some((c) => c.role === 'model'), false, JSON.stringify(empty))
        assert.equal(contents.flatMap((c) => c.parts).some((p) => p.text === ''), false, JSON.stringify(empty))
        assert.deepEqual(contents.flatMap((c) => c.parts.map((p) => p.text)), ['a', 'b'])
      }
    })

    it('still replays an empty text block that carries a thought signature', () => {
      const contents = contentsFor([
        { role: 'user', content: 'a' },
        { role: 'assistant', content: [{ type: 'text', text: '', thoughtSignature: 'sig-1' }] },
        { role: 'user', content: 'b' },
      ])
      const model = contents.find((c) => c.role === 'model')
      assert.deepEqual(model.parts, [{ text: '', thoughtSignature: 'sig-1' }])
    })

    it('still replays a tool call and a signed thought', () => {
      const contents = contentsFor([
        { role: 'user', content: 'a' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig-t' }, { type: 'tool_use', id: 'c1', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
      ])
      const model = contents.find((c) => c.role === 'model')
      assert.equal(model.parts.length, 2)
      assert.equal(model.parts[0].thoughtSignature, 'sig-t')
      assert.equal(model.parts[1].functionCall.name, 'Read')
    })

    it('does not touch an empty USER turn (the API needs one to alternate)', () => {
      const contents = contentsFor([{ role: 'user', content: '' }])
      assert.equal(contents.length, 1)
    })
  })
})

describe('stall reporting, line endings and idle timing (#9416 review)', () => {
  // A real loopback server on an ephemeral port and the real fetch: aborting a real
  // request errors its body stream, which a fake body cannot reproduce.
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/prehdr/')) return // never answers
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(textFrame('first'))
    // ...then silence: headers and one frame arrived, nothing after.
  })
  server.on('connection', (sock) => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)) })
  const listening = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  after(async () => {
    for (const sock of sockets) sock.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  const clientAt = async (prefix, extra = {}) => {
    await listening
    return createAnthropicGeminiShimClient({ apiKey: KEY, baseURL: `http://127.0.0.1:${server.address().port}/${prefix}/v1beta`, ...extra })
  }

  it('a stall after the headers is reported as a stall, not as an abort', async () => {
    const err = await failure(await clientAt('mid', { streamIdleTimeoutMs: 150 }))
    assert.equal(err.code, 'GEMINI_STREAM_STALLED')
    assert.notEqual(err.name, 'AbortError')
  })

  it('a stall before the headers is reported as a stall', async () => {
    const err = await failure(await clientAt('prehdr', { streamIdleTimeoutMs: 150 }))
    assert.equal(err.code, 'GEMINI_STREAM_STALLED')
    assert.notEqual(err.name, 'AbortError')
  })

  it('a user Stop during that same stall is still an abort', async () => {
    const client = await clientAt('mid', { streamIdleTimeoutMs: 60_000 })
    const ac = new AbortController()
    const st = client.messages.stream({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, { signal: ac.signal })
    setTimeout(() => ac.abort(), 100)
    await assert.rejects(watchdog((async () => { for await (const _e of st) { /* consume */ } })()), (err) => err.name === 'AbortError')
  })

  it('a user Stop aborts the request itself (the request signal follows the user signal)', async () => {
    let requestSignal = null
    const fetchFn = async (_url, init) => { requestSignal = init.signal; return { ok: true, status: 200, body: bodyOf([textFrame('a', { finishReason: 'STOP' })]) } }
    const ac = new AbortController()
    const st = createAnthropicGeminiShimClient({ apiKey: KEY, fetchFn }).messages.stream(
      { model: 'gemini-4-neon', messages: [{ role: 'user', content: 'hi' }] }, { signal: ac.signal })
    const consume = (async () => { for await (const _e of st) { /* consume */ } })()
    await consume
    // the signal handed to fetch was combined with the user's: aborting the user's reaches it
    ac.abort()
    assert.equal(requestSignal.aborted, true)
  })

  it('reads CRLF line endings, including a CR and LF split across chunks', async () => {
    const a = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'one ' }] } }] })
    const b = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'two' }] }, finishReason: 'STOP' }] })
    const chunks = [`data: ${a}\r`, '\n\r', '\n', `data: ${b}\r\n\r\n`]
    const { final } = await run(clientFor(okResponse(bodyOf(chunks))))
    assert.equal(final.content[0].text, 'one two')
  })

  it('reads a final data line that ends in a bare CR with no LF', async () => {
    const b = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'x' }] }, finishReason: 'STOP' }] })
    const { final } = await run(clientFor(okResponse(bodyOf([`data: ${b}\r`]))))
    assert.equal(final.content[0].text, 'x')
  })

  it('keeps a multibyte character that is split across chunks', async () => {
    const text = 'héllo 😀 wörld 日本'
    const bytes = enc.encode(textFrame(text, { finishReason: 'STOP' }))
    const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte)) // one byte per chunk
    const { final } = await run(clientFor(okResponse(bodyOf(chunks))))
    assert.equal(final.content[0].text, text)
  })

  it('the deadline is an IDLE deadline: a stream that keeps delivering for longer than it does not stall', async () => {
    const frames = []
    for (let i = 0; i < 12; i++) frames.push(textFrame('.', i === 11 ? { finishReason: 'STOP' } : {}))
    let i = 0
    const body = new ReadableStream({
      async pull(controller) {
        if (i >= frames.length) { controller.close(); return }
        await new Promise((r) => setTimeout(r, 40))
        controller.enqueue(enc.encode(frames[i++]))
      },
    })
    const started = Date.now()
    const { final } = await run(clientFor(okResponse(body), { streamIdleTimeoutMs: 150 }))
    assert.ok(Date.now() - started > 150, 'the stream outlived the idle limit')
    assert.equal(final.content[0].text, '.'.repeat(12))
  })

  describe('a tool call the turn will not run', () => {
    const call = (extra) => frame({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: { p: 1 } } }] }, ...extra }] })
    const announced = (events) => events.some((e) => e.type === 'content_block_start' && e.content_block.type === 'tool_use')

    it('is never announced on MAX_TOKENS, so no tool row is opened that nothing closes', async () => {
      const { events, final } = await run(clientFor(okResponse(bodyOf([call({ finishReason: 'MAX_TOKENS' })]))))
      assert.equal(announced(events), false)
      assert.equal(final.stop_reason, 'max_tokens')
    })

    it('is never announced on a refusal', async () => {
      const { events } = await run(clientFor(okResponse(bodyOf([call({ finishReason: 'SAFETY' })]))))
      assert.equal(announced(events), false)
    })

    it('is announced, with its input, when the turn will run it', async () => {
      const { events } = await run(clientFor(okResponse(bodyOf([call({ finishReason: 'STOP' })]))))
      assert.equal(announced(events), true)
      assert.ok(events.some((e) => e.type === 'content_block_delta' && e.delta.type === 'input_json_delta'))
    })

    it('a MAX_TOKENS turn with no text gets a visible notice; one with text does not', async () => {
      const none = await run(clientFor(okResponse(bodyOf([call({ finishReason: 'MAX_TOKENS' })]))))
      assert.ok(none.final.content.some((b) => b.type === 'text' && b.text.includes('token limit')))
      assert.ok(none.events.some((e) => e.type === 'content_block_delta' && e.delta.text?.includes('token limit')))
      const some = await run(clientFor(okResponse(bodyOf([textFrame('partial answer', { finishReason: 'MAX_TOKENS' })]))))
      assert.deepEqual(some.final.content, [{ type: 'text', text: 'partial answer' }])
    })

    it('a session turn cut off on a call opens no tool row and ends truncated', async () => {
      const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'chroxy-gemini-cwd-')))
      const session = new GeminiByokSession({ cwd: workDir, model: 'gemini-4-neon', permissionMode: 'auto', loadProjectInstructions: false })
      session._client = clientFor(okResponse(bodyOf([call({ finishReason: 'MAX_TOKENS' })])))
      const seen = []
      for (const name of ['tool_start', 'tool_result', 'result']) session.on(name, (d) => seen.push({ name, ...d }))
      try {
        await session.start()
        await session.sendMessage('go')
        assert.equal(seen.some((e) => e.name === 'tool_start' || e.name === 'tool_result'), false)
        assert.equal(seen.find((e) => e.name === 'result').turnOutcome, 'truncated')
        assert.equal(session._history.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use')), false)
      } finally {
        session.destroy()
        rmSync(workDir, { recursive: true, force: true })
      }
    })
  })
})

describe('stream pins (#9427)', () => {
  const callPart = (id, name, args) => ({ functionCall: { id, name, args } })
  const partsFrame = (parts, extra = {}) => frame({ candidates: [{ content: { role: 'model', parts }, ...extra }] })

  it('releases held tool events in order: per index start, then delta, then stop, indexes matching the final content', async () => {
    const chunks = [
      partsFrame([{ text: 'one' }]),
      partsFrame([callPart('a', 'Read', { p: 'A' })]),
      partsFrame([{ text: 'two' }]),
      partsFrame([callPart('b', 'Read', { p: 'B' })], { finishReason: 'STOP' }),
    ]
    const { events, final } = await run(clientFor(okResponse(bodyOf(chunks))))
    assert.equal(final.stop_reason, 'tool_use')
    const kinds = (index) => events.filter((e) => e.index === index).map((e) => e.type)
    const toolIdx = final.content.flatMap((b, i) => (b.type === 'tool_use' ? [i] : []))
    assert.equal(toolIdx.length, 2)
    for (const i of toolIdx) {
      const start = events.find((e) => e.index === i && e.type === 'content_block_start')
      const delta = events.find((e) => e.index === i && e.type === 'content_block_delta')
      const stop = events.find((e) => e.index === i && e.type === 'content_block_stop')
      assert.ok(start, `no start event for index ${i}`)
      assert.ok(delta, `no delta event for index ${i}`)
      assert.ok(stop, `no stop event for index ${i}`)
      assert.deepEqual(kinds(i), ['content_block_start', 'content_block_delta', 'content_block_stop'], `block ${i}`)
      assert.equal(start.content_block.id, final.content[i].id)
      assert.deepEqual(JSON.parse(delta.delta.partial_json), final.content[i].input)
    }
    // the two calls are released one after the other, in the order they were made
    const pos = (i) => events.findIndex((e) => e.index === i && e.type === 'content_block_start')
    assert.ok(pos(toolIdx[0]) < pos(toolIdx[1]))
    assert.deepEqual(final.content.map((b) => b.type), ['text', 'tool_use', 'text', 'tool_use'])
  })

  it('a final data line with no newline is read without its trailing CR, at the event-size limit', async () => {
    const json = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'x' }] }, finishReason: 'STOP' }] })
    // dataChars counts the value plus one; the CR would be one more and cross the limit.
    const { final } = await run(clientFor(okResponse(bodyOf([`data: ${json}\r`])), { streamLimits: { maxEventChars: json.length + 1 } }))
    assert.equal(final.content[0].text, 'x')
  })

  it('a MAX_TOKENS turn with an empty (signature-only) text part and a call gets the token-limit notice', async () => {
    const chunks = [partsFrame([{ text: '', thoughtSignature: 'sig' }, callPart('c1', 'Read', {})], { finishReason: 'MAX_TOKENS' })]
    const { final } = await run(clientFor(okResponse(bodyOf(chunks))))
    assert.equal(final.stop_reason, 'max_tokens')
    assert.ok(final.content.some((b) => b.type === 'text' && b.text.includes('Response cut off at the token limit.')), JSON.stringify(final.content))
  })
})
