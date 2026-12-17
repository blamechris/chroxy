import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGENT_DETAIL_LIMITS,
  ClientMessageSchema,
  GetAgentDetailSchema,
  ServerAgentDetailSchema,
} from '../src/index.ts'

const L = AGENT_DETAIL_LIMITS

describe('GetAgentDetailSchema (#6777)', () => {
  const ok = { type: 'get_agent_detail', name: 'reviewer', source: 'project' }

  it('accepts a name and a source, with the optional session and nonce', () => {
    assert.equal(GetAgentDetailSchema.safeParse(ok).success, true)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, source: 'user', sessionId: 's1', requestId: 'r1' }).success, true)
  })

  it('is part of the client message union', () => {
    assert.equal(ClientMessageSchema.safeParse(ok).success, true)
  })

  it('refuses a missing or empty name, an unknown source and over-long values', () => {
    assert.equal(GetAgentDetailSchema.safeParse({ type: 'get_agent_detail', source: 'user' }).success, false)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, name: '' }).success, false)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, source: 'builtin' }).success, false)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, source: undefined }).success, false)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, name: 'a'.repeat(L.NAME + 1) }).success, false)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, name: 'a'.repeat(L.NAME) }).success, true)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, requestId: 'r'.repeat(201) }).success, false)
    assert.equal(GetAgentDetailSchema.safeParse({ ...ok, sessionId: 's'.repeat(257) }).success, false)
  })
})

describe('ServerAgentDetailSchema (#6777)', () => {
  const base = { type: 'agent_detail', name: 'reviewer', source: 'project' }
  const full = { ...base, description: 'Reviews code', tools: ['Read', 'Grep'], model: 'sonnet', body: 'You review.', truncated: false }

  it('accepts a full definition, a definition that inherits (no tools, no model) and a failure', () => {
    assert.equal(ServerAgentDetailSchema.safeParse(full).success, true)
    assert.equal(ServerAgentDetailSchema.safeParse({ ...base, description: '', body: '', truncated: false }).success, true)
    assert.equal(ServerAgentDetailSchema.safeParse({ ...base, error: 'not_found' }).success, true)
    assert.equal(ServerAgentDetailSchema.safeParse({ ...base, error: 'unreadable', requestId: 'r', sessionId: 's' }).success, true)
  })

  it('refuses an unknown error, an unknown source and a wrong type', () => {
    assert.equal(ServerAgentDetailSchema.safeParse({ ...base, error: 'denied' }).success, false)
    assert.equal(ServerAgentDetailSchema.safeParse({ ...full, source: 'other' }).success, false)
    assert.equal(ServerAgentDetailSchema.safeParse({ ...full, type: 'agent_list' }).success, false)
  })

  it('caps every string and the number of tools at the shared limits', () => {
    const at = (field, value) => ServerAgentDetailSchema.safeParse({ ...full, [field]: value }).success
    assert.equal(at('name', 'n'.repeat(L.NAME)), true)
    assert.equal(at('name', 'n'.repeat(L.NAME + 1)), false)
    assert.equal(at('description', 'd'.repeat(L.DESCRIPTION)), true)
    assert.equal(at('description', 'd'.repeat(L.DESCRIPTION + 1)), false)
    assert.equal(at('model', 'm'.repeat(L.MODEL)), true)
    assert.equal(at('model', 'm'.repeat(L.MODEL + 1)), false)
    assert.equal(at('body', 'b'.repeat(L.BODY)), true)
    assert.equal(at('body', 'b'.repeat(L.BODY + 1)), false)
    assert.equal(at('tools', ['t'.repeat(L.TOOL)]), true)
    assert.equal(at('tools', ['t'.repeat(L.TOOL + 1)]), false)
    assert.equal(at('tools', Array.from({ length: L.TOOLS }, () => 't')), true)
    assert.equal(at('tools', Array.from({ length: L.TOOLS + 1 }, () => 't')), false)
  })

  it('keeps the body cap below the 64 KiB head the agent list already reads', () => {
    assert.ok(L.BODY < 64 * 1024)
    assert.equal(L.BODY, 32 * 1024)
  })
})
