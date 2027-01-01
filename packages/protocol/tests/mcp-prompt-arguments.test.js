import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeMcpPromptArguments, formatMcpPromptArguments, mcpPromptArgumentMetadata, clipMcpPromptName, listMcpPromptArgumentNames } from '../src/mcp-prompt-arguments.ts'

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

  it('bounds the wire copy and preserves totals and colliding clipped names across both payload builders', () => {
    const raw = Array.from({ length: 2000 }, (_, i) => ({ name: `${'x'.repeat(500)}${i}`, required: i === 0 }))
    const metadata = mcpPromptArgumentMetadata(raw)
    assert.equal(metadata.arguments.length, 8)
    assert.equal(metadata.argumentCount, 2000)
    assert.ok(metadata.arguments.every((a) => a.name.length === 43))
    assert.deepEqual(mcpPromptArgumentMetadata(metadata.arguments, metadata.argumentCount), metadata)
    const hint = formatMcpPromptArguments(metadata.arguments, metadata.argumentCount)
    assert.ok(hint.endsWith(', and 1992 more'))
    assert.equal(hint.split('...').length - 1, 8)
    assert.equal(raw[0].name.length, 501, 'full invocation declarations stay untouched')
  })

  it('uses the refusal formatter for control and hidden characters', () => {
    assert.equal(formatMcpPromptArguments([{ name: 'file\n\u202e\u200b' }]), 'Arguments: file???')
  })

  it('keeps astral characters whole at the clipping boundary (#10198)', () => {
    assert.equal(clipMcpPromptName(`${'x'.repeat(38)}😀`), `${'x'.repeat(38)}😀`)
    assert.equal(clipMcpPromptName(`${'x'.repeat(38)}😀tail`), `${'x'.repeat(38)}😀...`)
    assert.equal(clipMcpPromptName(`${'x'.repeat(39)}😀tail`), `${'x'.repeat(39)}...`)
    assert.equal(clipMcpPromptName(`${'x'.repeat(40)}😀tail`), `${'x'.repeat(40)}...`)
    assert.equal(clipMcpPromptName('x😀tail', 2), 'x...')
  })

  it('keeps the same suffix when clipped labels pass through another formatter (#10246)', () => {
    for (const length of [38, 39, 40]) {
      const name = 'a'.repeat(length) + '😀more'
      const once = clipMcpPromptName(name)
      assert.equal(clipMcpPromptName(once), once)
    }
    assert.equal(clipMcpPromptName(clipMcpPromptName('x😀more', 2), 2), 'x...')
  })

  it('preserves literal dots and replaces hidden characters even in a suffix-shaped label', () => {
    const prefix = 'a'.repeat(39)
    assert.equal(clipMcpPromptName('report.txt...'), 'report.txt...')
    assert.equal(clipMcpPromptName(prefix + '...'), prefix + '...')
    assert.equal(clipMcpPromptName(prefix + '.txt'), prefix + '....')
    assert.equal(clipMcpPromptName('a'.repeat(38) + '\n...'), 'a'.repeat(38) + '?...')
  })

  it('shares intact clipping across picker text, wire metadata and refusal names (#10198)', () => {
    const name = `${'x'.repeat(39)}😀tail`
    const clipped = `${'x'.repeat(39)}...`
    const raw = [{ name, required: true }]
    const metadata = mcpPromptArgumentMetadata(raw)
    assert.deepEqual(metadata, {
      arguments: [{ name: clipped, required: true }], argumentCount: 1,
    })
    assert.equal(formatMcpPromptArguments(metadata.arguments, metadata.argumentCount), `Arguments: ${clipped} (required)`)
    assert.deepEqual(mcpPromptArgumentMetadata(metadata.arguments, metadata.argumentCount), metadata)
    assert.equal(formatMcpPromptArguments(raw), `Arguments: ${clipped} (required)`)
    assert.equal(listMcpPromptArgumentNames([name], ', '), clipped)
    assert.equal(raw[0].name, name, 'full invocation declarations stay untouched')
  })

  it('preserves ordinary refusal names byte-for-byte', () => {
    const names = ['file', 'focus', 'x'.repeat(40), 'y'.repeat(41), 'café', '文件', 'line\n', 'last', 'omitted']
    const expected = `file, focus, ${'x'.repeat(40)}, ${'y'.repeat(40)}..., café, 文件, line?, last, and 1 more`
    assert.equal(listMcpPromptArgumentNames(names, ', '), expected)
  })
})
