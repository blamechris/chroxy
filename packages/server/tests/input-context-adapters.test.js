import { after, afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SdkSession } from '../src/sdk-session.js'
import { ClaudeTuiSession } from '../src/claude-tui-session.js'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { GeminiSession } from '../src/gemini-session.js'
import { ClaudeByokSession } from '../src/byok-session.js'
import { createAcpSessionClass } from '../src/acp-session.js'
import { OUTGOING_QUEUE_MAX } from '../src/base-session.js'
import { InputSchema } from '@chroxy/protocol/schemas'
import { buildInputMessage } from '@chroxy/protocol'
import { inputHandlers } from '../src/handlers/input-handlers.js'
import { createSpy, nsCtx, waitFor } from './test-helpers.js'
import { pinTmpDaemonBase } from './helpers/pin-tmp-daemon-base.js'

const root = mkdtempSync(join(tmpdir(), 'chroxy-context-adapters-'))
after(() => rmSync(root, { recursive: true, force: true }))

function contextMessage(clientMessageId) {
  return InputSchema.parse(buildInputMessage({
    input: 'compare',
    clientMessageId,
    sessionId: 's1',
    context: {
      version: 1,
      items: [{
        id: 'context-1', kind: 'text', provenance: { source: 'clipboard' },
        mediaType: 'text/plain', sizeBytes: 8, lifetime: 'one_turn',
        content: { type: 'text', text: 'selected' },
      }],
    },
  }))
}

async function dispatchTo(session, msg, { primaryClientId = null } = {}) {
  const sent = []
  const recordUserInput = createSpy()
  const inputDedupRecords = new Map()
  const sessions = new Map([['s1', { session, cwd: root, name: 'S' }]])
  const ctx = nsCtx({
    send: createSpy((_ws, value) => sent.push(value)),
    broadcast: createSpy(), broadcastToSession: createSpy(), updatePrimary: createSpy(),
    getPrimary: () => primaryClientId,
    sessionManager: {
      getSession: (id) => sessions.get(id), isBudgetPaused: () => false,
      recordUserInput, touchActivity: () => {}, getHistoryCount: () => 0,
    },
    checkpointManager: { createCheckpoint: async () => {} },
    inputDedupRecords,
  })
  const client = { id: 'client-1', activeSessionId: 's1' }
  await inputHandlers.input({}, client, msg, ctx)
  return { sent, recordUserInput, inputDedupRecords, ctx, client }
}

describe('selected context reaches concrete Claude/Codex adapters (#7822)', () => {
  // #8352 — delivering an image to the Codex adapter materialises it under
  // `CodexAppServerSession.ATTACH_BASE`, a tmpdir base a live daemon uses. Pin
  // it per test; `_setup.mjs` throws CHROXY_TEST_SANDBOX on the real one.
  let unpinAttachBase
  beforeEach(() => { unpinAttachBase = pinTmpDaemonBase(CodexAppServerSession, 'ATTACH_BASE') })
  afterEach(() => { if (unpinAttachBase) unpinAttachBase(); unpinAttachBase = null })

  it('preserves identical text, provenance, media type, and image bytes', async () => {
    const bytes = Buffer.from('context-image-bytes')
    const context = {
      version: 1,
      items: [
        {
          id: 'ocr-1', kind: 'text', provenance: { source: 'ocr', label: 'Window selection' },
          mediaType: 'text/plain', sizeBytes: 8, lifetime: 'one_turn',
          content: { type: 'text', text: 'selected' },
        },
        {
          id: 'image-1', kind: 'image', provenance: { source: 'device', label: 'Screen region' },
          mediaType: 'image/png', sizeBytes: bytes.length, lifetime: 'one_turn',
          content: { type: 'base64', data: bytes.toString('base64') },
        },
      ],
    }
    function deliver(session, sessionId, clientMessageId) {
      const sessions = new Map([[sessionId, { session, cwd: root, name: sessionId }]])
      const ctx = nsCtx({
        send: createSpy(), broadcast: createSpy(), broadcastToSession: createSpy(),
        updatePrimary: createSpy(), getPrimary: () => null,
        sessionManager: {
          getSession: (id) => sessions.get(id), isBudgetPaused: () => false,
          recordUserInput: () => {}, touchActivity: () => {}, getHistoryCount: () => 0,
        },
        checkpointManager: { createCheckpoint: async () => {} },
        inputDedupRecords: new Map(),
      })
      const wire = InputSchema.parse(buildInputMessage({
        input: 'compare', clientMessageId, sessionId, context,
      }))
      return inputHandlers.input({}, { id: `client-${sessionId}`, activeSessionId: sessionId }, wire, ctx)
    }

    const claude = new SdkSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    claude._processReady = true
    let claudeArgs
    claude._callQuery = (args) => {
      claudeArgs = args
      return (async function* () {
        yield { type: 'result', session_id: 'claude-1', total_cost_usd: 0, duration_ms: 0, usage: {} }
      })()
    }
    await deliver(claude, 'claude-session', 'claude-request')

    const codex = new CodexAppServerSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    codex._processReady = true
    codex._threadId = 'thread-1'
    let codexParams
    codex._client = { request: async (_method, params) => { codexParams = params; return { turn: { id: 'turn-1' } } } }
    await deliver(codex, 'codex-session', 'codex-request')

    // #8300: SdkSession hands query() a streaming input — an async iterable
    // whose first item is the prompt's user message — so the content blocks
    // are read off that message rather than off `prompt` directly.
    const { value: claudeUserMessage } = await claudeArgs.prompt[Symbol.asyncIterator]().next()
    const claudeContent = claudeUserMessage.message.content
    const claudeText = claudeContent.find((item) => item.type === 'text').text
    const claudeImage = claudeContent.find((item) => item.type === 'image')
    const codexText = codexParams.input.find((item) => item.type === 'text').text
    const codexImage = codexParams.input.find((item) => item.type === 'localImage')
    assert.equal(claudeText, codexText, 'both adapters receive one canonical provenance-bearing prompt')
    assert.ok(claudeText.includes('source="ocr"') && claudeText.includes('source="device"'))
    assert.equal(claudeImage.source.media_type, 'image/png')
    assert.deepEqual(Buffer.from(claudeImage.source.data, 'base64'), bytes)
    assert.deepEqual(readFileSync(codexImage.path), bytes)

    // The fixture's async generator does not implement the SDK query object's
    // optional interrupt method; clear it before exercising normal teardown.
    claude._query = null
    claude.destroy()
    await codex.destroy()
  })

  it('rejects context when a real SDK session queue is full instead of claiming queued admission', async () => {
    const session = new SdkSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._isBusy = true
    const errors = []
    session.on('error', (error) => errors.push(error))
    for (let i = 0; i < OUTGOING_QUEUE_MAX; i++) {
      assert.equal(session.enqueueOutgoingMessage({ prompt: `queued-${i}` }), true)
    }

    const { sent, recordUserInput, inputDedupRecords } = await dispatchTo(session, contextMessage('sdk-full-queue'), {
      primaryClientId: 'client-1',
    })
    const ack = sent.filter((value) => value.type === 'input_ack').at(-1)
    assert.equal(session.outgoingQueueLength, OUTGOING_QUEUE_MAX)
    assert.equal(errors.at(-1)?.code, 'queue_full')
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.reason, 'queue_full')
    assert.equal(ack.retrySafe, true)
    assert.equal(ack.context, undefined, 'discarded context must not be described as accepted')
    assert.equal(recordUserInput.callCount, 0, 'discarded input must not create a history entry')
    assert.equal(inputDedupRecords.has('s1'), false, 'known rejection must not suppress a safe retry')
    session.destroy()
  })

  it('rejects context when a real TUI session is busy instead of inventing an outgoing queue', async () => {
    const session = new ClaudeTuiSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._processReady = true
    session._term = { write() {}, kill() {} }
    session._isBusy = true
    const errors = []
    session.on('error', (error) => errors.push(error))

    const { sent, recordUserInput, inputDedupRecords } = await dispatchTo(session, contextMessage('tui-busy'), {
      primaryClientId: 'client-1',
    })
    const ack = sent.filter((value) => value.type === 'input_ack').at(-1)
    assert.match(errors.at(-1)?.message, /Already processing/)
    assert.equal(session.outgoingQueueLength, 0)
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.reason, 'busy')
    assert.equal(ack.retrySafe, true)
    assert.equal(ack.context, undefined, 'rejected context must remain pending on the client')
    assert.equal(recordUserInput.callCount, 0, 'rejected input must not create a history entry')
    assert.equal(inputDedupRecords.has('s1'), false, 'known rejection must remain retryable')
    await session.destroy()
  })

  it('rejects context when a real TUI session is not runnable without recording history', async () => {
    const session = new ClaudeTuiSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    const errors = []
    session.on('error', (error) => errors.push(error))

    const { sent, recordUserInput, inputDedupRecords } = await dispatchTo(session, contextMessage('tui-not-runnable'))
    const ack = sent.filter((value) => value.type === 'input_ack').at(-1)
    assert.match(errors.at(-1)?.message, /not started|no longer alive/i)
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.reason, 'not_runnable')
    assert.equal(ack.context, undefined)
    assert.equal(recordUserInput.callCount, 0)
    assert.equal(inputDedupRecords.has('s1'), false)
    await session.destroy()
  })

  it('rejects image context on a real attachment-unsupported adapter without recording history', async () => {
    const session = new GeminiSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._processReady = true
    const errors = []
    session.on('error', (error) => errors.push(error))
    const msg = contextMessage('unsupported-attachment')
    msg.context.items = [{
      id: 'image-1', kind: 'image', provenance: { source: 'device' },
      mediaType: 'image/png', sizeBytes: 3, lifetime: 'one_turn',
      content: { type: 'base64', data: 'YWJj' },
    }]

    const { sent, recordUserInput, inputDedupRecords } = await dispatchTo(session, msg)
    const ack = sent.filter((value) => value.type === 'input_ack').at(-1)
    // #9695: the input handler refuses before the provider is asked.
    assert.equal(errors.length, 0)
    assert.match(sent.find((value) => value.type === 'session_error')?.message, /does not support attachments/i)
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.reason, 'unsupported_attachments')
    assert.equal(ack.context, undefined)
    assert.equal(recordUserInput.callCount, 0)
    assert.equal(inputDedupRecords.has('s1'), false)
    session.destroy()
  })

  it('waits for the JSONL child spawn event before accepting context', async () => {
    class SpawnedGeminiSession extends GeminiSession {
      static get resolvedBinary() { return process.execPath }
      _buildArgs() { return ['-e', 'setTimeout(() => {}, 1000)'] }
      _buildChildEnv() { return process.env }
    }
    const session = new SpawnedGeminiSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._processReady = true
    session.on('error', () => {})

    const { sent, recordUserInput } = await dispatchTo(session, contextMessage('jsonl-spawned'))
    assert.equal(sent.at(-1).status, 'uncertain', 'spawn return alone must not acknowledge admission')
    await waitFor(() => sent.some((value) => value.type === 'input_ack' && value.status === 'accepted'), {
      label: 'JSONL spawn admission',
    })
    const ack = sent.at(-1)
    assert.equal(ack.delivery, 'dispatch_started')
    assert.deepEqual(ack.context?.acceptedItemIds, ['context-1'])
    assert.equal(recordUserInput.callCount, 1)
    await session.destroy()
  })

  it('rejects an asynchronously missing JSONL executable and allows the same id to retry', async () => {
    class MissingGeminiSession extends GeminiSession {
      static get resolvedBinary() { return join(root, 'definitely-missing-gemini') }
      _buildArgs() { return [] }
      _buildChildEnv() { return process.env }
      sendMessage(...args) {
        this.sendAttempts = (this.sendAttempts || 0) + 1
        return super.sendMessage(...args)
      }
    }
    const session = new MissingGeminiSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._processReady = true
    session.on('error', () => {})
    const msg = contextMessage('jsonl-missing')

    const result = await dispatchTo(session, msg)
    await waitFor(() => session._process === null && session._isBusy === false, {
      label: 'first JSONL launch failure cleanup',
    })
    let ack = result.sent.at(-1)
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.reason, 'spawn_failed')
    assert.equal(ack.retrySafe, true)
    assert.equal(ack.context, undefined)
    assert.equal(result.recordUserInput.callCount, 0, 'failed launch must not create history')
    assert.equal(result.inputDedupRecords.has('s1'), false, 'failed launch must release the reservation')

    await inputHandlers.input({}, result.client, msg, result.ctx)
    await waitFor(() => session.sendAttempts === 2 && session._process === null && session._isBusy === false, {
      label: 'same-id JSONL launch retry cleanup',
    })
    ack = result.sent.at(-1)
    assert.equal(ack.status, 'rejected', 'retry must not be suppressed as a duplicate')
    assert.equal(session.sendAttempts, 2)
    assert.equal(result.recordUserInput.callCount, 0)
    await session.destroy()
  })

  it('rejects image context on a persistent attachment-unsupported adapter without recording history', async () => {
    const AcpSession = createAcpSessionClass({
      id: 'context-acp-fixture', label: 'Context fixture', command: process.execPath, args: [], env: {},
    })
    const session = new AcpSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._processReady = true
    session._connection = {}
    const errors = []
    session.on('error', (error) => errors.push(error))
    const msg = contextMessage('unsupported-acp-attachment')
    msg.context.items = [{
      id: 'image-1', kind: 'image', provenance: { source: 'device' },
      mediaType: 'image/png', sizeBytes: 3, lifetime: 'one_turn',
      content: { type: 'base64', data: 'YWJj' },
    }]

    const { sent, recordUserInput, inputDedupRecords } = await dispatchTo(session, msg)
    const ack = sent.filter((value) => value.type === 'input_ack').at(-1)
    // #9695: the input handler refuses before the provider is asked.
    assert.equal(errors.length, 0)
    assert.match(sent.find((value) => value.type === 'session_error')?.message, /does not support attachments/i)
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.delivery, 'not_dispatched')
    assert.equal(ack.reason, 'unsupported_attachments')
    assert.equal(ack.context, undefined)
    assert.equal(recordUserInput.callCount, 0)
    assert.equal(inputDedupRecords.has('s1'), false)
    await session.destroy()
  })
})

// #9695: a provider that cannot take attachments refuses before the evaluator,
// the checkpoint and any history entry, once, and a reconnect resend is not a
// second answer.
describe('attachments to a provider that cannot take them (#9695)', () => {
  const doc = { type: 'document', mediaType: 'application/pdf', data: 'JVBERi0=', name: 'a.pdf' }

  async function send(session, { evaluator, prompt = 'summarise the attached document', attachments = [doc], id = 'doc-1', extra = {}, provider, resumeSessionId } = {}) {
    const sent = []
    const recordUserInput = createSpy()
    const createCheckpoint = createSpy(async () => {})
    const evaluateDraft = createSpy(evaluator || (async () => ({ verdict: 'rewrite', rewritten: 'rewritten', reasoning: '' })))
    session.promptEvaluator = true
    if (resumeSessionId) session.resumeSessionId = resumeSessionId
    const sessions = new Map([['s1', { session, cwd: root, name: 'S', ...(provider ? { provider } : {}) }]])
    const inputDedupRecords = new Map()
    const ctx = nsCtx({
      send: createSpy((_ws, value) => sent.push(value)),
      broadcast: createSpy(), broadcastToSession: createSpy(), updatePrimary: createSpy(),
      getPrimary: () => null,
      sessionManager: {
        getSession: (sid) => sessions.get(sid), isBudgetPaused: () => false,
        recordUserInput, touchActivity: () => {}, getHistoryCount: () => 0,
      },
      checkpointManager: { createCheckpoint },
      inputDedupRecords,
      evaluateDraft,
    })
    const client = { id: 'client-1', activeSessionId: 's1', clientCapabilities: new Set(['input_context_v1']) }
    const msg = InputSchema.parse(buildInputMessage({
      input: prompt, clientMessageId: id, sessionId: 's1', attachments, ...extra,
    }))
    await inputHandlers.input({}, client, msg, ctx)
    return { sent, recordUserInput, createCheckpoint, evaluateDraft, inputDedupRecords, ctx, client, msg }
  }

  for (const [label, prompt, attachments] of [
    ['a document alone', '', [doc]],
    ['a document with text', 'summarise the attached document', [doc]],
  ]) {
    it(`refuses ${label} with evaluation on: one rejection, no provider call, no history`, async () => {
      const session = new ClaudeByokSession({ cwd: root })
      session._processReady = true
      session._client = { messages: { stream: () => { throw new Error('provider must not be called') } } }
      session.on('error', () => {})
      const result = await send(session, { prompt, attachments, resumeSessionId: 'resume-1' })
      const acks = result.sent.filter((v) => v.type === 'input_ack')
      assert.equal(acks.length, 1)
      assert.equal(acks[0].status, 'rejected')
      assert.equal(acks[0].delivery, 'not_dispatched')
      assert.equal(acks[0].retrySafe, true)
      assert.equal(acks[0].reason, 'unsupported_attachments')
      assert.equal(acks[0].message, 'This provider does not support attachments.')
      assert.equal(result.evaluateDraft.callCount, 0, 'refused before the evaluator')
      assert.equal(result.createCheckpoint.callCount, 0, 'refused before the checkpoint (session is checkpoint-eligible)')
      assert.equal(result.recordUserInput.callCount, 0)
      assert.equal(session._history.length, 0)
      assert.equal(result.inputDedupRecords.has('s1'), false, 'reservation released so the id can be resent')
      // A resend of the same id after reconnect is refused again, once, not answered.
      await inputHandlers.input({}, result.client, result.msg, result.ctx)
      const acksAfter = result.sent.filter((v) => v.type === 'input_ack')
      assert.equal(acksAfter.length, 2)
      assert.equal(acksAfter[1].reason, 'unsupported_attachments')
      assert.equal(result.recordUserInput.callCount, 0)
      assert.equal(session._history.length, 0)
      await session.destroy()
    })
  }

  it('refuses a provider-capability false attachment send on a Gemini exec session before evaluation', async () => {
    const session = new GeminiSession({ cwd: root, skillsDir: root, repoSkillsDir: null })
    session._processReady = true
    session.on('error', () => {})
    const result = await send(session, { id: 'doc-gemini', resumeSessionId: 'resume-1' })
    const ack = result.sent.filter((v) => v.type === 'input_ack').at(-1)
    assert.equal(ack.reason, 'unsupported_attachments')
    assert.equal(result.evaluateDraft.callCount, 0)
    assert.equal(result.recordUserInput.callCount, 0)
    session.destroy()
  })

  it('still evaluates and runs a text-only send to the same provider, and checkpoints it', async () => {
    const session = new ClaudeByokSession({ cwd: root })
    session._processReady = true
    session.on('error', () => {})
    session.sendMessage = createSpy(async () => {})
    const result = await send(session, { attachments: [], id: 'text-only', resumeSessionId: 'resume-1', evaluator: async () => ({ verdict: 'forward', reasoning: '' }) })
    assert.equal(result.createCheckpoint.callCount, 1, 'positive control: the fixture is checkpoint-eligible')
    assert.equal(result.evaluateDraft.callCount, 1)
    assert.equal(session.sendMessage.callCount, 1)
    assert.equal(result.sent.some((v) => v.reason === 'unsupported_attachments'), false)
  })

  // The registry name on the entry wins over the session's own class. A stub
  // session (no flagged constructor) proves the name lookup refuses by itself.
  it("refuses attachments when the entry's provider name resolves to a flagged class ('gemini')", async () => {
    const session = { sendMessage: createSpy(async () => {}), on() {}, off() {}, destroy() {} }
    const result = await send(session, { id: 'doc-by-name', provider: 'gemini' })
    const ack = result.sent.filter((v) => v.type === 'input_ack').at(-1)
    assert.equal(ack.status, 'rejected')
    assert.equal(ack.reason, 'unsupported_attachments')
    assert.equal(session.sendMessage.callCount, 0)
  })

  it("does not refuse attachments for provider 'codex' (app-server class) even if the session class is flagged", async () => {
    const session = new ClaudeByokSession({ cwd: root })
    session._processReady = true
    session.on('error', () => {})
    session.sendMessage = createSpy(async () => {})
    const result = await send(session, {
      id: 'doc-codex', provider: 'codex', evaluator: async () => ({ verdict: 'forward', reasoning: '' }),
    })
    assert.equal(result.sent.some((v) => v.reason === 'unsupported_attachments'), false)
    assert.equal(session.sendMessage.callCount, 1, 'dispatched to the session')
  })
})
