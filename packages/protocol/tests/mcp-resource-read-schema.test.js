import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { McpResourceReadSchema, ServerMcpResourceContentSchema, MCP_RESOURCE_READ_ERROR_CODES } from '../src/schemas/index.ts'
import { CLIENT_CAPABILITIES, MCP_RESOURCE_TEXT_MAX_CHARS } from '../src/index.ts'

// #6975: read one MCP resource a session offers, for the dashboard @-picker.
const okReq = (v) => McpResourceReadSchema.safeParse(v).success
const okRep = (v) => ServerMcpResourceContentSchema.safeParse(v).success
const REQ = { type: 'mcp_resource_read', server: 'stub', uri: 'file:///notes.md', requestId: 'r1' }
const REP = { type: 'mcp_resource_content', requestId: 'r1', server: 'stub', uri: 'file:///notes.md', text: 'body', error: null }

describe('mcp_resource_read request schema', () => {
  it('accepts a server, a uri and a requestId, with or without a sessionId', () => {
    assert.equal(okReq(REQ), true)
    assert.equal(okReq({ ...REQ, sessionId: 's1' }), true)
  })
  it('requires a non-empty server, uri and requestId', () => {
    for (const key of ['server', 'uri', 'requestId']) {
      assert.equal(okReq({ ...REQ, [key]: '' }), false, `empty ${key}`)
      const { [key]: _gone, ...rest } = REQ
      assert.equal(okReq(rest), false, `missing ${key}`)
    }
  })
  it('bounds the fields', () => {
    assert.equal(okReq({ ...REQ, server: 's'.repeat(257) }), false)
    assert.equal(okReq({ ...REQ, uri: 'u'.repeat(4097) }), false)
    assert.equal(okReq({ ...REQ, requestId: 'r'.repeat(257) }), false)
    assert.equal(okReq({ ...REQ, uri: 'u'.repeat(4096) }), true)
  })
  it('rejects non-string fields', () => {
    assert.equal(okReq({ ...REQ, uri: 5 }), false)
    assert.equal(okReq({ ...REQ, server: null }), false)
  })
})

describe('mcp_resource_content reply schema', () => {
  it('accepts text with an optional type and binary count, and a refusal with a code', () => {
    assert.equal(okRep(REP), true)
    assert.equal(okRep({ ...REP, mimeType: 'text/markdown', omittedBinaryParts: 2, sessionId: 's1' }), true)
    assert.equal(okRep({ ...REP, text: null, error: 'too big', code: 'too_large' }), true)
  })
  it('knows exactly the documented refusal codes', () => {
    for (const code of MCP_RESOURCE_READ_ERROR_CODES) assert.equal(okRep({ ...REP, text: null, error: 'x', code }), true, code)
    assert.equal(okRep({ ...REP, text: null, error: 'x', code: 'nope' }), false)
    assert.deepEqual([...MCP_RESOURCE_READ_ERROR_CODES].sort(), [
      'binary', 'empty', 'not_listed', 'not_supported', 'read_failed', 'session_not_found', 'timeout', 'too_large',
    ])
  })
  it('requires text and error to be present (null when absent) and the echo fields', () => {
    const { text: _t, ...noText } = REP
    const { error: _e, ...noError } = REP
    assert.equal(okRep(noText), false)
    assert.equal(okRep(noError), false)
    for (const key of ['requestId', 'server', 'uri']) {
      const { [key]: _gone, ...rest } = REP
      assert.equal(okRep(rest), false, `missing ${key}`)
    }
  })
  it('rejects a negative or fractional binary count', () => {
    assert.equal(okRep({ ...REP, omittedBinaryParts: -1 }), false)
    assert.equal(okRep({ ...REP, omittedBinaryParts: 1.5 }), false)
  })
})

describe('mcp_resource_read capability and bound', () => {
  it('the dashboard advertises mcp_resource_read_v1; the mobile app, which has no picker, does not', () => {
    assert.ok(CLIENT_CAPABILITIES.desktop.includes('mcp_resource_read_v1'))
    assert.ok(!CLIENT_CAPABILITIES.mobile.includes('mcp_resource_read_v1'))
  })
  it('the text bound leaves room in one 100,000-character input message', () => {
    assert.equal(MCP_RESOURCE_TEXT_MAX_CHARS, 50_000)
  })
})
