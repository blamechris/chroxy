import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeMcpPromptArguments, formatMcpPromptArguments } from '../src/mcp-prompt-arguments.ts'

describe('MCP prompt picker arguments (#9770)', () => {
  it('omits invalid declarations, strips extra fields and merges duplicate required flags', () => {
    assert.deepEqual(normalizeMcpPromptArguments([
      null, {}, { name: ' ' }, { name: 3 },
      { name: 'file', description: 'not sent', required: false },
      { name: 'file', required: true }, { name: 'focus', required: 'yes' },
    ]), [{ name: 'file', required: true }, { name: 'focus', required: false }])
  })

  it('handles missing and empty metadata from older daemons', () => {
    for (const value of [undefined, null, {}, []]) assert.equal(formatMcpPromptArguments(value), '')
  })

  it('clips names at 40 characters and lists at eight, with an exact remaining count', () => {
    const args = Array.from({ length: 1000 }, (_, i) => ({ name: `${i}${'x'.repeat(100)}`, required: i === 0 }))
    const hint = formatMcpPromptArguments(args)
    assert.ok(hint.startsWith(`Arguments: 0${'x'.repeat(39)}... (required), 1${'x'.repeat(39)}...`))
    assert.ok(hint.endsWith(', and 992 more'))
    assert.ok(hint.length < 400)
    assert.equal(formatMcpPromptArguments(args.slice(0, 8)).includes('more'), false)
    assert.equal(formatMcpPromptArguments([{ name: 'x'.repeat(40) }]), `Arguments: ${'x'.repeat(40)}`)
  })

  it('uses the refusal formatter for control and hidden characters', () => {
    assert.equal(formatMcpPromptArguments([{ name: 'file\n\u202e\u200b' }]), 'Arguments: file???')
  })
})
