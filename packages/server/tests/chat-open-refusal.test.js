import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileReadErrorCode } from '@chroxy/protocol'
import { CONFIG_DIR_REFUSAL } from '../src/ws-file-ops/common.js'
import { WsServer } from '../src/ws-server.js'
import { createFileOps } from '../src/ws-file-ops/index.js'
import { ServerFileContentSchema, ServerRateLimitedSchema, ServerErrorEnvelopeSchema } from '@chroxy/protocol/schemas'

// Exercise the real admission pipeline without a listener or live user state.
function admission({ allowed = true, principal = false } = {}) {
  const sent = []
  const ws = {}
  const server = Object.create(WsServer.prototype)
  server.clients = new Map([[ws, { id: 'test', authenticated: true, boundSessionId: null, ...(principal ? { principal: { id: 'test-principal' } } : {}) }]])
  server._principalState = () => 'live'
  server._authCtx = { clients: server.clients }
  server._rateLimiter = { check: () => ({ allowed, retryAfterMs: 1000 }) }
  server._principalRateLimiter = server._rateLimiter
  server._send = (_, frame) => sent.push(frame)
  server._handlerCtx = {
    transport: { send: (_, frame) => sent.push(frame) },
    sessions: { sessionManager: null },
  }
  return { sent, send: msg => server._handleMessage(ws, msg) }
}

describe('chat-open refusal correlation (#9749)', () => {
  it('schema rejection echoes the read request id on its only error', async () => {
    const { sent, send } = admission()
    await send({ type: 'read_file', path: 42, requestId: 'chat-open-1' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].code, 'INVALID_MESSAGE')
    assert.equal(sent[0].requestId, 'chat-open-1')
    assert.ok(ServerErrorEnvelopeSchema.safeParse(sent[0]).success)
  })

  it('rate limiting echoes the read request id on its only reply', async () => {
    const { sent, send } = admission({ allowed: false })
    await send({ type: 'read_file', path: 'a.ts', requestId: 'chat-open-2' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'rate_limited')
    assert.equal(sent[0].requestId, 'chat-open-2')
    const parsed = ServerRateLimitedSchema.parse(sent[0])
    assert.equal(parsed.requestId, 'chat-open-2')
  })

  it('policy refusal already carries the read request id', async () => {
    // The policy's existing correlated reply uses the same dashboard error path.
    const { sent, send } = admission({ principal: true })
    await send({ type: 'read_file', path: 'a.ts', requestId: 'chat-open-3' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'session_error')
    assert.equal(sent[0].requestId, 'chat-open-3')
  })

  it('does not echo invalid ids or attach file correlation to other operations', async () => {
    for (const msg of [
      { type: 'read_file', path: 42, requestId: 'x'.repeat(201) },
      { type: 'read_file', path: 42, requestId: 42 },
      { type: 'unsupported', requestId: 'other' },
    ]) {
      const { sent, send } = admission()
      await send(msg)
      assert.equal(sent.length, 1)
      assert.equal(sent[0].requestId, undefined)
    }
  })
})

describe('file-read refusal reason contract (#9749)', () => {
  it('the config-directory refusal keeps the generic access-denied reason', () => {
    assert.equal(fileReadErrorCode(CONFIG_DIR_REFUSAL), 'access_denied')
  })

  it('real missing, directory and boundary replies carry the dashboard reason codes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chat-open-'))
    try {
      await mkdir(join(root, 'folder'))
      const sent = []
      const ops = createFileOps((_, frame) => sent.push(frame))
      for (const [path, code] of [
        ['missing.txt', 'not_found'],
        ['folder', 'is_directory'],
        [join(root, '..', 'outside-missing.txt'), 'outside_project'],
        ['missing.txt/child', 'not_found'],
      ]) {
        sent.length = 0
        await ops.readFile({}, path, root, 'chat-open-4')
        assert.equal(sent.length, 1)
        assert.equal(sent[0].requestId, 'chat-open-4')
        assert.equal(sent[0].errorCode, code)
        assert.equal(ServerFileContentSchema.parse(sent[0]).errorCode, code)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
