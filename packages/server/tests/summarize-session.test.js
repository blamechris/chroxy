import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  flattenHistory,
  windowTranscript,
  buildSummaryPrompt,
  summarizeSession,
  defaultRunOneShot,
  MAX_SUMMARIZE_CHARS,
  HEAD_SAMPLE_CHARS,
} from '../src/summarize-session.js'

/**
 * #5547 — unit tests for the one-shot session summarizer's pure logic:
 * history flattening (reusing extractSearchableText), windowing/truncation,
 * prompt assembly, and the orchestration's error paths. The model call is
 * injected so no provider is needed.
 */

describe('flattenHistory leaves out a follow-up a Stop discarded (#9795)', () => {
  it('skips a marked user message and keeps the unmarked ones', () => {
    const out = flattenHistory([
      { type: 'user_input', content: 'sent question' },
      { type: 'user_input', content: 'discarded follow-up', notSentReason: 'interrupted' },
      { type: 'response', content: 'the answer' },
    ])
    assert.equal(out.includes('discarded follow-up'), false)
    assert.ok(out.includes('User: sent question'))
    assert.ok(out.includes('Assistant: the answer'))
  })

  it('any other reason (a restored "unknown", a later version\'s value) is skipped too; an unmarked message beside it is kept', () => {
    const out = flattenHistory([
      { type: 'user_input', content: 'sent question' },
      { type: 'user_input', content: 'restored-unknown text', notSentReason: 'unknown' },
      { type: 'user_input', content: 'later-version text', notSentReason: 'some-later-reason' },
      { type: 'response', content: 'the answer' },
    ])
    assert.equal(out.includes('restored-unknown text'), false)
    assert.equal(out.includes('later-version text'), false)
    assert.ok(out.includes('User: sent question'))
    assert.ok(out.includes('Assistant: the answer'))
  })
})

describe('flattenHistory', () => {
  for (const [label, fields] of [
    ['recorded kind', { messageId: 'opaque-1', kind: 'thinking' }],
    ['legacy numbered id', { messageId: 'turn-thinking-0' }],
    ['legacy unnumbered id', { messageId: 'turn-thinking' }],
  ]) {
    it(`omits reasoning by ${label} while keeping the surrounding conversation`, () => {
      const out = flattenHistory([
        { type: 'message', messageType: 'user_input', content: 'the question' },
        { type: 'message', messageType: 'response', content: 'reasoning fixture', ...fields },
        { type: 'message', messageType: 'response', content: 'the reply', messageId: 'reply-1' },
      ])
      assert.equal(out.includes('reasoning fixture'), false)
      assert.ok(out.includes('the question'))
      assert.ok(out.includes('the reply'))
    })
  }

  it('keeps replies and non-response entries with reasoning-like metadata', () => {
    for (const fields of [
      { messageType: 'response', messageId: 'reply-1' },
      { messageType: 'response', messageId: 'reply-2', kind: 'future-kind' },
      { messageType: 'response', messageId: 'turn-thinking-not-a-suffix' },
      { messageType: 'user_input', messageId: 'turn-thinking-0', kind: 'thinking' },
    ]) {
      assert.ok(flattenHistory([{ type: 'message', content: 'kept', ...fields }]).includes('kept'))
    }
  })

  it('flattens chroxy ring-buffer entries with role labels', () => {
    const history = [
      { type: 'user_input', content: 'add a feature' },
      { type: 'response', content: 'sure, here is the plan' },
      { type: 'tool_use', tool: 'Edit', content: 'editing file.js' },
    ]
    const out = flattenHistory(history)
    assert.match(out, /User: add a feature/)
    assert.match(out, /Assistant: sure, here is the plan/)
    assert.match(out, /Tool: \[Edit\] editing file\.js/)
  })

  it('reuses extractSearchableText for message-shaped (JSONL) entries', () => {
    // extractSearchableText reads entry.message.content — these come from the
    // JSONL enrichment path. flattenHistory must not re-derive this.
    const history = [
      { type: 'user', message: { content: 'hello from jsonl' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'reply block' }] } },
    ]
    const out = flattenHistory(history)
    assert.match(out, /hello from jsonl/)
    assert.match(out, /reply block/)
  })

  it('skips entries that flatten to empty text', () => {
    const history = [
      { type: 'user_input', content: 'kept' },
      { type: 'tool_use', tool: 'Read' }, // no content text -> still has [Read] label
      { type: 'response' },               // truly empty -> skipped
      null,
      'not an object',
    ]
    const out = flattenHistory(history)
    const lines = out.split('\n')
    assert.ok(lines.some(l => l.includes('kept')))
    // The empty 'response' and the non-objects produce no lines.
    assert.ok(!lines.some(l => l === 'Assistant: '))
  })

  it('returns empty string for non-array input', () => {
    assert.equal(flattenHistory(null), '')
    assert.equal(flattenHistory(undefined), '')
    assert.equal(flattenHistory({}), '')
  })
})

describe('windowTranscript', () => {
  it('passes short transcripts through untouched', () => {
    const text = 'a short transcript'
    const { text: out, truncated } = windowTranscript(text)
    assert.equal(out, text)
    assert.equal(truncated, false)
  })

  it('windows long transcripts to a head sample + recent tail', () => {
    // Build a transcript well over the cap with a distinctive head and tail.
    const head = 'HEAD_MARKER ' + 'x'.repeat(HEAD_SAMPLE_CHARS)
    const middle = 'm'.repeat(MAX_SUMMARIZE_CHARS)
    const tail = 'y'.repeat(5000) + ' TAIL_MARKER'
    const text = head + middle + tail
    const { text: out, truncated } = windowTranscript(text)
    assert.equal(truncated, true)
    assert.ok(out.length <= MAX_SUMMARIZE_CHARS, `windowed length ${out.length} must be <= ${MAX_SUMMARIZE_CHARS}`)
    assert.match(out, /HEAD_MARKER/, 'head sample preserved')
    assert.match(out, /TAIL_MARKER/, 'recent tail preserved')
    assert.match(out, /earlier conversation omitted/, 'truncation marker present')
  })

  it('honours custom maxChars/headChars', () => {
    const text = 'z'.repeat(1000)
    const { text: out, truncated } = windowTranscript(text, { maxChars: 100, headChars: 20 })
    assert.equal(truncated, true)
    assert.ok(out.length <= 100)
  })

  it('never exceeds maxChars even when the cap is smaller than head + marker', () => {
    // #5547 review: at a tiny cap the head sample + truncation marker alone can
    // exceed maxChars; the helper must still clamp the return to <= maxChars.
    const text = 'z'.repeat(1000)
    for (const maxChars of [1, 5, 10, 30, 56, 60]) {
      const { text: out, truncated } = windowTranscript(text, { maxChars, headChars: 8 })
      assert.equal(truncated, true)
      assert.ok(out.length <= maxChars, `windowed length ${out.length} must be <= ${maxChars}`)
    }
  })
})

describe('buildSummaryPrompt', () => {
  it('frames a continuation brief for the next session, not human prose', () => {
    const prompt = buildSummaryPrompt({ transcript: 'T', truncated: false, sessionName: 'My Work' })
    assert.match(prompt, /CONTINUATION BRIEF/)
    assert.match(prompt, /My Work/)
    assert.match(prompt, /Key file paths/)
    assert.match(prompt, /TRANSCRIPT START/)
    assert.match(prompt, /TRANSCRIPT END/)
    assert.ok(!/windowed/i.test(prompt), 'no truncation note when not truncated')
  })

  it('adds a truncation caveat when windowed', () => {
    const prompt = buildSummaryPrompt({ transcript: 'T', truncated: true })
    assert.match(prompt, /WINDOWED/)
  })
})

describe('summarizeSession orchestration', () => {
  const history = [
    { type: 'user_input', content: 'do the thing' },
    { type: 'response', content: 'done the thing' },
  ]

  it('sends only the conversation to the runner, excluding recorded and legacy reasoning', async () => {
    let receivedPrompt
    await summarizeSession({
      history: [
        { type: 'message', messageType: 'user_input', content: 'the question' },
        { type: 'message', messageType: 'response', content: 'recorded reasoning fixture', messageId: 'opaque-1', kind: 'thinking' },
        { type: 'message', messageType: 'response', content: 'legacy reasoning fixture', messageId: 'turn-thinking-0' },
        { type: 'message', messageType: 'response', content: 'the reply', messageId: 'reply-1' },
      ],
      runOneShot: async ({ prompt }) => { receivedPrompt = prompt; return 'brief' },
    })
    assert.equal(receivedPrompt.includes('reasoning fixture'), false)
    assert.ok(receivedPrompt.includes('the question'))
    assert.ok(receivedPrompt.includes('the reply'))
  })

  it('flattens, windows, prompts, and returns the injected runner output', async () => {
    let receivedPrompt = null
    let receivedModel = null
    const { summary, truncated } = await summarizeSession({
      history,
      model: 'claude-test-model',
      cwd: '/tmp/work',
      sessionName: 'Session A',
      runOneShot: async ({ prompt, model }) => {
        receivedPrompt = prompt
        receivedModel = model
        return '  ## Goal\nthe brief  '
      },
    })
    assert.equal(summary, '## Goal\nthe brief')
    assert.equal(truncated, false)
    assert.equal(receivedModel, 'claude-test-model')
    assert.match(receivedPrompt, /do the thing/)
    assert.match(receivedPrompt, /done the thing/)
  })

  it('forwards resolveExecutable to the runner (#8030)', async () => {
    let received
    const resolveExecutable = () => '/verified/claude'
    await summarizeSession({
      history,
      runOneShot: async (args) => { received = args.resolveExecutable; return 'brief' },
      resolveExecutable,
    })
    assert.equal(received, resolveExecutable, 'the exact resolveExecutable function must reach the runner')
  })

  it('throws empty-history when there is nothing readable', async () => {
    await assert.rejects(
      () => summarizeSession({ history: [], runOneShot: async () => 'unused' }),
      (err) => err.reason === 'empty-history',
    )
  })

  it('throws empty-summary when the runner returns blank', async () => {
    await assert.rejects(
      () => summarizeSession({ history, runOneShot: async () => '   ' }),
      (err) => err.reason === 'empty-summary',
    )
  })

  it('reports truncated:true for an over-cap history', async () => {
    const big = [{ type: 'user_input', content: 'q'.repeat(MAX_SUMMARIZE_CHARS + 50_000) }]
    const { truncated } = await summarizeSession({
      history: big,
      runOneShot: async () => 'brief',
    })
    assert.equal(truncated, true)
  })
})

// #7986 — defaultRunOneShot must point the SDK at the installed `claude`
// binary via pathToClaudeCodeExecutable (the SDK no longer ships/resolves its
// own bundled platform binary and throws query() if this is unset). Both the
// SDK's `query` and the binary resolver are injectable seams so this asserts
// the built options without module-mocking @anthropic-ai/claude-agent-sdk.
describe('defaultRunOneShot — pathToClaudeCodeExecutable (#7986)', () => {
  function fakeStream(text = 'brief') {
    return (async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text }] } }
    })()
  }

  it('sets options.pathToClaudeCodeExecutable from the injected resolveExecutable seam', async () => {
    const captured = []
    const queryFn = (args) => { captured.push(args); return fakeStream() }
    const resolveExecutable = () => '/fake/resolved/claude'

    const result = await defaultRunOneShot({ prompt: 'summarize this', queryFn, resolveExecutable })

    assert.equal(result, 'brief')
    assert.equal(captured.length, 1)
    assert.equal(captured[0].options.pathToClaudeCodeExecutable, '/fake/resolved/claude')
  })

  // #8030: the unverified `resolveClaudeBinary()` default is REMOVED —
  // resolveExecutable is now a required, verified binary-gate call. This
  // replaces the old "defaults resolveExecutable to resolveClaudeBinary()"
  // test; that fallback behaviour is intentionally gone.
  it('throws when resolveExecutable is not supplied — queryFn is never called (#8030)', async () => {
    const captured = []
    const queryFn = (args) => { captured.push(args); return fakeStream() }

    await assert.rejects(
      () => defaultRunOneShot({ prompt: 'summarize this', queryFn }),
      (err) => {
        assert.ok(/resolveExecutable/.test(err.message), `expected a resolveExecutable-naming error, got: ${err.message}`)
        assert.ok(/#8030/.test(err.message), `expected the error to name #8030, got: ${err.message}`)
        return true
      },
    )
    assert.equal(captured.length, 0, 'queryFn must never be invoked when the spawn gate is missing')
  })

  it('propagates a resolveExecutable throw — queryFn is never called (#8030)', async () => {
    const captured = []
    const queryFn = (args) => { captured.push(args); return fakeStream() }
    const resolveExecutable = () => {
      const err = new Error('binary hash changed since it was pinned')
      err.code = 'PROVIDER_BINARY_PROVENANCE'
      throw err
    }

    await assert.rejects(
      () => defaultRunOneShot({ prompt: 'summarize this', queryFn, resolveExecutable }),
      (err) => err.code === 'PROVIDER_BINARY_PROVENANCE',
    )
    assert.equal(captured.length, 0, 'queryFn must never be invoked when the gate throws')
  })

  it('refuses an empty or missing gate result before queryFn — the SDK would fall back to its bundled binary (#8030 review)', async () => {
    for (const bad of ['', undefined, null]) {
      let queryCalls = 0
      const queryFn = () => { queryCalls += 1; return fakeStream() }
      await assert.rejects(
        () => defaultRunOneShot({ prompt: 'summarize this', queryFn, resolveExecutable: () => bad }),
        (err) => err.code === 'PROVIDER_BINARY_UNVERIFIED',
      )
      assert.equal(queryCalls, 0, `queryFn must never run for a gate result of ${JSON.stringify(bad)}`)
    }
  })

  it('still sets model/cwd/maxTurns/tools alongside pathToClaudeCodeExecutable', async () => {
    const captured = []
    const queryFn = (args) => { captured.push(args); return fakeStream() }

    await defaultRunOneShot({
      prompt: 'summarize this',
      model: 'claude-cheap',
      cwd: '/tmp/proj',
      queryFn,
      resolveExecutable: () => '/fake/claude',
    })

    const { options } = captured[0]
    assert.equal(options.pathToClaudeCodeExecutable, '/fake/claude')
    assert.equal(options.model, 'claude-cheap')
    assert.equal(options.cwd, '/tmp/proj')
    assert.equal(options.maxTurns, 1)
    assert.deepEqual(options.tools, { type: 'preset', preset: 'empty' })
  })
})
