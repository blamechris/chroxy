/**
 * #6975 — `mcp_resource_read`: read ONE MCP resource a session offers, for the
 * dashboard `@`-picker to attach.
 *
 * Three layers: the pure read (`readListedMcpResource`) against fake sessions, the
 * WS handler (capability, own-session authority, reply shape), and the whole path
 * through a real BYOK session and the repository's stub MCP server.
 */
import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { MCP_RESOURCE_TEXT_MAX_CHARS, CLIENT_CAPABILITIES } from '@chroxy/protocol'
import { McpResourceReadSchema, ServerMcpResourceContentSchema } from '@chroxy/protocol/schemas'
import { readListedMcpResource, cleanServerText } from '../src/mcp-resource-read.js'
import { fileHandlers } from '../src/handlers/file-handlers.js'
import { ClaudeByokSession } from '../src/byok-session.js'
import { recordTrust } from '../src/byok-mcp-trust.js'
import { nsCtx } from './test-helpers.js'

const __sandboxConfigDir = process.env.CHROXY_CONFIG_DIR
const __dirname = dirname(fileURLToPath(import.meta.url))
const STUB = join(__dirname, 'fixtures', 'mcp-stub.mjs')

const LISTED = [
  { uri: 'file:///notes.md', name: 'Notes', server: 'stub', mimeType: 'text/markdown' },
  { uri: 'db://table/users', name: 'Users table', server: 'stub' },
  { uri: 'file:///notes.md', name: 'Other notes', server: 'other' },
]

function fakeSession({ read, listed = LISTED } = {}) {
  const readMcpResource = mock.fn(read ?? (async (server, uri) => ({ contents: [{ uri, mimeType: 'text/plain', text: `BODY:${server}:${uri}` }] })))
  return { getMcpResources: () => listed, readMcpResource }
}

describe('readListedMcpResource', () => {
  it('reads a listed resource through the session and returns its text and MIME type', async () => {
    const session = fakeSession()
    const r = await readListedMcpResource(session, { server: 'stub', uri: 'file:///notes.md' })
    assert.deepEqual(r, { ok: true, text: 'BODY:stub:file:///notes.md', mimeType: 'text/plain', omittedBinaryParts: 0 })
    assert.deepEqual(session.readMcpResource.mock.calls[0].arguments, ['stub', 'file:///notes.md', 30_000])
  })

  it('refuses a URI the session did not list, without calling any MCP server', async () => {
    const session = fakeSession()
    for (const target of [
      { server: 'stub', uri: 'file:///etc/passwd' },
      { server: 'stub', uri: 'file:///notes.md/' },
      { server: 'stub', uri: 'db://table/{name}' },
      { server: 'ghost', uri: 'file:///notes.md' },
      { server: 'other', uri: 'db://table/users' },
    ]) {
      const r = await readListedMcpResource(session, target)
      assert.equal(r.ok, false, JSON.stringify(target))
      assert.equal(r.code, 'not_listed', JSON.stringify(target))
    }
    assert.equal(session.readMcpResource.mock.callCount(), 0)
  })

  it('refuses a session that has no MCP resources', async () => {
    const r = await readListedMcpResource({}, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'not_supported')
  })

  it('refuses text over the bound, says so, and never cuts it; text at the bound passes', async () => {
    const over = 'x'.repeat(MCP_RESOURCE_TEXT_MAX_CHARS + 1)
    const tooBig = fakeSession({ read: async () => ({ contents: [{ uri: 'u', text: over }] }) })
    const r = await readListedMcpResource(tooBig, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'too_large')
    assert.ok(/too large/.test(r.error), r.error)
    assert.ok(r.error.includes(MCP_RESOURCE_TEXT_MAX_CHARS.toLocaleString('en-US')), r.error)
    assert.equal('text' in r, false)

    const exact = 'y'.repeat(MCP_RESOURCE_TEXT_MAX_CHARS)
    const atBound = fakeSession({ read: async () => ({ contents: [{ uri: 'u', text: exact }] }) })
    const ok = await readListedMcpResource(atBound, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(ok.ok, true)
    assert.equal(ok.text.length, MCP_RESOURCE_TEXT_MAX_CHARS)
  })

  it('counts parts toward the bound after joining several text parts', async () => {
    const half = 'z'.repeat(MCP_RESOURCE_TEXT_MAX_CHARS / 2)
    const session = fakeSession({ read: async () => ({ contents: [{ text: half }, { text: half }] }) })
    const r = await readListedMcpResource(session, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'too_large')
  })

  it('reports a binary-only resource as binary', async () => {
    const session = fakeSession({ read: async () => ({ contents: [{ uri: 'u', mimeType: 'image/png', blob: 'AAAA' }] }) })
    const r = await readListedMcpResource(session, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'binary')
    assert.ok(/binary resource and cannot be attached/.test(r.error), r.error)
  })

  it('joins text parts in order and leaves binary parts out, counting them', async () => {
    const session = fakeSession({
      read: async () => ({ contents: [{ text: 'first' }, { blob: 'AAAA' }, { text: 'second', mimeType: 'text/markdown' }, { blob: 'BBBB' }] }),
    })
    const r = await readListedMcpResource(session, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(r.ok, true)
    assert.equal(r.text, 'first\n\nsecond')
    assert.equal(r.omittedBinaryParts, 2)
    assert.equal('mimeType' in r, false, 'the text parts do not agree on one type')
  })

  it('refuses a result with no contents and a resource with only empty text', async () => {
    const none = fakeSession({ read: async () => ({}) })
    assert.equal((await readListedMcpResource(none, { server: 'stub', uri: 'file:///notes.md' })).code, 'read_failed')
    const empty = fakeSession({ read: async () => ({ contents: [{ text: '   \n' }] }) })
    assert.equal((await readListedMcpResource(empty, { server: 'stub', uri: 'file:///notes.md' })).code, 'empty')
    const nothing = fakeSession({ read: async () => ({ contents: [] }) })
    assert.equal((await readListedMcpResource(nothing, { server: 'stub', uri: 'file:///notes.md' })).code, 'empty')
  })

  it('turns a failed read into a refusal with a one-line reason, control characters removed', async () => {
    const session = fakeSession({ read: async () => { throw new Error('boom\u001b[31m\nsecond line') } })
    const r = await readListedMcpResource(session, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'read_failed')
    assert.ok(r.error.includes('boom'), r.error)
    assert.ok(!/[\u0000-\u001f\u007f]/.test(r.error), JSON.stringify(r.error))
  })

  it('turns a read that never answers into a timeout refusal within the bound', async () => {
    const session = fakeSession({ read: () => new Promise(() => {}) })
    const started = Date.now()
    const r = await readListedMcpResource(session, { server: 'stub', uri: 'file:///notes.md' }, { timeoutMs: 40 })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'timeout')
    assert.ok(Date.now() - started < 5000, 'the refusal must not wait for the read')
  })

  it('cleanServerText flattens control characters and bounds length', () => {
    assert.equal(cleanServerText('a\u0000b\r\nc\u202ed'), 'a b c d')
    assert.equal(cleanServerText('x'.repeat(1000)).length, 300)
    assert.equal(cleanServerText(42), '')
  })
})

describe('mcp_resource_read handler', () => {
  const WS = { readyState: 1 }
  const handler = fileHandlers.mcp_resource_read

  function setup({ session = fakeSession(), caps = ['mcp_resource_read_v1'], bound = null, activeSessionId = 's1' } = {}) {
    const sent = []
    const ctx = nsCtx({
      sessionManager: {
        getSession: (id) => (id === 's1' ? { session, cwd: '/tmp' } : id === 's2' ? { session: fakeSession(), cwd: '/tmp' } : null),
      },
      send: (_ws, payload) => sent.push(payload),
    })
    const client = { id: 'c1', activeSessionId, boundSessionId: bound, clientCapabilities: new Set(caps) }
    return { ctx, client, sent, session }
  }
  const msg = (extra = {}) => ({ type: 'mcp_resource_read', server: 'stub', uri: 'file:///notes.md', requestId: 'r1', ...extra })

  it('answers with the resource text, echoing the request', async () => {
    const { ctx, client, sent } = setup()
    await handler(WS, client, msg(), ctx)
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0], {
      type: 'mcp_resource_content', requestId: 'r1', server: 'stub', uri: 'file:///notes.md', sessionId: 's1',
      text: 'BODY:stub:file:///notes.md', mimeType: 'text/plain', error: null,
    })
    assert.equal(ServerMcpResourceContentSchema.safeParse(sent[0]).success, true)
  })

  it('refuses a URI the session did not list, with the reply type and no MCP call', async () => {
    const { ctx, client, sent, session } = setup()
    await handler(WS, client, msg({ uri: 'file:///secret' }), ctx)
    assert.equal(sent[0].type, 'mcp_resource_content')
    assert.equal(sent[0].text, null)
    assert.equal(sent[0].code, 'not_listed')
    assert.equal(session.readMcpResource.mock.callCount(), 0)
  })

  it('a client without the capability gets an error frame and never the reply type', async () => {
    const { ctx, client, sent, session } = setup({ caps: [] })
    await handler(WS, client, msg(), ctx)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'error')
    assert.equal(sent[0].code, 'MCP_RESOURCE_CLIENT_UNSUPPORTED')
    assert.equal(sent[0].requestId, 'r1')
    assert.equal(session.readMcpResource.mock.callCount(), 0)
  })

  it('a client bound to s1 reads through s1 only; naming s2 is refused like a missing session', async () => {
    const own = setup({ bound: 's1' })
    await handler(WS, own.client, msg(), own.ctx)
    assert.equal(own.sent[0].error, null)

    const other = setup({ bound: 's1' })
    await handler(WS, other.client, msg({ sessionId: 's2' }), other.ctx)
    assert.equal(other.sent.length, 1)
    assert.equal(other.sent[0].type, 'mcp_resource_content')
    assert.equal(other.sent[0].code, 'session_not_found')
    assert.equal(other.sent[0].text, null)
    assert.equal('sessionId' in other.sent[0], false)
    assert.equal(other.session.readMcpResource.mock.callCount(), 0)

    const missing = setup({ bound: 's1' })
    await handler(WS, missing.client, msg({ sessionId: 'nope' }), missing.ctx)
    assert.deepEqual({ ...missing.sent[0] }, { ...other.sent[0] }, 'no oracle between another session and a missing one')
  })

  it('refuses when there is no session', async () => {
    const { ctx, client, sent } = setup({ activeSessionId: null })
    await handler(WS, client, msg(), ctx)
    assert.equal(sent[0].code, 'session_not_found')
  })

  it('a session without MCP resources answers not_supported', async () => {
    const { ctx, client, sent } = setup({ session: {} })
    await handler(WS, client, msg(), ctx)
    assert.equal(sent[0].code, 'not_supported')
  })

  it('reports a failed read and a binary resource as refusals', async () => {
    const failing = setup({ session: fakeSession({ read: async () => { throw new Error('server said no') } }) })
    await handler(WS, failing.client, msg(), failing.ctx)
    assert.equal(failing.sent[0].code, 'read_failed')
    assert.ok(failing.sent[0].error.includes('server said no'))

    const blob = setup({ session: fakeSession({ read: async () => ({ contents: [{ blob: 'AAAA' }] }) }) })
    await handler(WS, blob.client, msg(), blob.ctx)
    assert.equal(blob.sent[0].code, 'binary')
  })

  it('the request and reply parse against their protocol schemas; the capability is advertised by the dashboard', () => {
    assert.equal(McpResourceReadSchema.safeParse(msg()).success, true)
    assert.ok(CLIENT_CAPABILITIES.desktop.includes('mcp_resource_read_v1'))
  })
})

describe('mcp_resource_read through a real BYOK session and the stub MCP server', () => {
  const WS = { readyState: 1 }
  let tmpHome, originalApiKey, originalMcpTrustPath, originalHome

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'chroxy-mcp-read-test-'))
    originalApiKey = process.env.ANTHROPIC_API_KEY
    originalMcpTrustPath = process.env.CHROXY_MCP_TRUST_PATH
    originalHome = process.env.HOME
    process.env.HOME = tmpHome
    process.env.CHROXY_CONFIG_DIR = join(tmpHome, '.chroxy')
    process.env.ANTHROPIC_API_KEY = ['sk', 'ant', 'fixture', 'key'].join('-')
    process.env.CHROXY_MCP_TRUST_PATH = join(tmpHome, 'mcp-trust.json')
  })

  afterEach(() => {
    if (originalApiKey) process.env.ANTHROPIC_API_KEY = originalApiKey
    else delete process.env.ANTHROPIC_API_KEY
    if (originalMcpTrustPath) process.env.CHROXY_MCP_TRUST_PATH = originalMcpTrustPath
    else delete process.env.CHROXY_MCP_TRUST_PATH
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    process.env.CHROXY_CONFIG_DIR = __sandboxConfigDir
    rmSync(tmpHome, { recursive: true, force: true })
  })

  async function startSession(extraEnv = {}) {
    const env = { MCP_STUB_RESOURCES: JSON.stringify([{ uri: 'file:///notes.md', name: 'Notes' }]), ...extraEnv }
    recordTrust({ name: 'stub', command: process.execPath, args: [STUB], env }, process.env.CHROXY_MCP_TRUST_PATH)
    const configPath = join(tmpHome, '.claude.json')
    writeFileSync(configPath, JSON.stringify({ mcpServers: { stub: { command: process.execPath, args: [STUB], env } } }))
    const session = new ClaudeByokSession({ cwd: '/tmp', mcpConfigPath: configPath })
    session._client = { messages: { stream: () => ({ async *[Symbol.asyncIterator]() {}, async finalMessage() { return { stop_reason: 'end_turn', content: [], usage: {} } } }) } }
    try {
      await session.start()
    } catch (err) {
      // A start-up that rejects must not leave what it started running.
      await session.destroy().catch(() => {})
      throw err
    }
    return session
  }

  async function ask(session, uri = 'file:///notes.md') {
    const sent = []
    const ctx = nsCtx({ sessionManager: { getSession: () => ({ session, cwd: '/tmp' }) }, send: (_ws, p) => sent.push(p) })
    const client = { id: 'c1', activeSessionId: 's1', boundSessionId: null, clientCapabilities: new Set(['mcp_resource_read_v1']) }
    await fileHandlers.mcp_resource_read(WS, client, { type: 'mcp_resource_read', server: 'stub', uri, requestId: 'r1' }, ctx)
    assert.equal(sent.length, 1)
    return sent[0]
  }

  it('reads the listed resource from the stub server', async () => {
    const session = await startSession()
    try {
      const reply = await ask(session)
      assert.equal(reply.error, null)
      assert.equal(reply.text, 'CONTENT:file:///notes.md')
      assert.equal(reply.mimeType, 'text/plain')
    } finally {
      await session.destroy()
    }
  })

  it('refuses a URI the stub never listed, though the stub would have answered it', async () => {
    const session = await startSession()
    try {
      const reply = await ask(session, 'file:///not-listed')
      assert.equal(reply.code, 'not_listed')
      assert.equal(reply.text, null)
    } finally {
      await session.destroy()
    }
  })

  it('reports a binary resource and a server error from the stub', async () => {
    const blob = await startSession({ MCP_STUB_READ_RESULT: JSON.stringify({ contents: [{ uri: 'file:///notes.md', mimeType: 'image/png', blob: 'AAAA' }] }) })
    try {
      assert.equal((await ask(blob)).code, 'binary')
    } finally {
      await blob.destroy()
    }
    const failing = await startSession({ MCP_STUB_READ_ERROR: '1' })
    try {
      const reply = await ask(failing)
      assert.equal(reply.code, 'read_failed')
      assert.ok(reply.error.includes('resource unavailable'), reply.error)
    } finally {
      await failing.destroy()
    }
  })

  it('the read timeout reaches the fleet call, not only the outer race', async () => {
    const session = new ClaudeByokSession({ cwd: '/tmp' })
    let seen = 'unset'
    session.getMcpResources = () => [{ server: 'stub', uri: 'file:///notes.md' }]
    session._mcpFleet = {
      readResource: async (_server, _uri, timeoutMs) => {
        seen = timeoutMs
        return { contents: [{ text: 'hello' }] }
      },
    }
    const out = await readListedMcpResource(session, { server: 'stub', uri: 'file:///notes.md' })
    assert.equal(out.ok, true)
    assert.equal(seen, 30_000)
    await session.readMcpResource('stub', 'file:///notes.md', 1234)
    assert.equal(seen, 1234)
    session._mcpToolCallTimeoutMs = 7777
    await session.readMcpResource('stub', 'file:///notes.md')
    assert.equal(seen, 7777)
  })
})
