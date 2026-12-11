import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
const BOM = String.fromCharCode(0xFEFF)
import { descriptionFromHead, DESCRIPTION_MAX_CHARS } from '../src/ws-file-ops/catalog-description.js'

const hdr = (...lines) => ['---', ...lines, '---', ''].join('\n')

describe('descriptionFromHead', () => {
  const cases = [
    ['plain value', hdr('name: a', 'description: Reviews code'), 'Reviews code'],
    ['single-quoted', hdr("description: 'Reviews: code'"), 'Reviews: code'],
    ['double-quoted with escapes', hdr('description: "Line one\\nline \\"two\\"\\tend"'), 'Line one line "two" end'],
    ['folded block', hdr('description: >', '  first part', '  second part', 'name: a'), 'first part second part'],
    ['literal block with chomp', hdr('description: |-', '  first', '', '  second'), 'first second'],
    ['empty value followed by indented lines', hdr('description:', '  wrapped', '  value'), 'wrapped value'],
    ['header without a description falls to the body line', hdr('name: a') + '# Title\n\nBody line here\n', 'Body line here'],
    ['blank block value falls to the body line', hdr('description: >', 'name: a') + 'Body\n', 'Body'],
    ['unclosed header', '---\nname: a\ndescription: nope\n', ''],
    ['no header', 'First line\nsecond\n', 'First line'],
    ['no header, first line is a heading', '# Title\n\nAfter the title\n', 'After the title'],
    ['leading blank lines before a header', '\n\n' + hdr('description: ok'), 'ok'],
    ['description only in the body', hdr('name: a') + 'description: in body\n', 'description: in body'],
    ['nested description is ignored', hdr('meta:', '  description: nested', 'name: a') + 'Real body\n', 'Real body'],
    ['CRLF endings', '---\r\nname: a\r\ndescription: crlf value\r\n---\r\nbody\r\n', 'crlf value'],
    ['header closed with dots', '---\nname: a\n...\nBody\n', 'Body'],
    ['empty file', '', ''],
    ['byte-order mark before the header', BOM + hdr('description: with bom'), 'with bom'],
    ['byte-order mark, no header', BOM + 'First line\n', 'First line'],
    ['indented rule as the first line is not a description', '  ---\nreal line\n', 'real line'],
    ['header without a description, body starts with a rule', hdr('name: a') + '---\nAfter the rule\n', 'After the rule'],
    ['a longer rule is skipped too', hdr('name: a') + '----\nAfter\n', 'After'],
    ['no header, only a rule', '----\n', ''],
    ['header value of only dashes falls to the body line', '---\ndescription: -----\n---\nfall\n', 'fall'],
    ['quoted header value of only dashes falls to the body line', '---\ndescription: "---"\n---\nfall\n', 'fall'],
    ['block header value of only dashes falls to the body line', '---\ndescription: |\n  -----\n---\nfall\n', 'fall'],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => {
      assert.equal(descriptionFromHead(input), expected)
    })
  }

  it('never returns the header delimiter', () => {
    assert.notEqual(descriptionFromHead(hdr('name: a', 'tools: x')), '---')
  })

  it('cuts to the maximum length', () => {
    const out = descriptionFromHead(hdr(`description: ${'x'.repeat(500)}`))
    assert.equal(out.length, DESCRIPTION_MAX_CHARS)
    assert.equal(descriptionFromHead('y'.repeat(500)).length, DESCRIPTION_MAX_CHARS)
  })

  it('handles a header of several thousand lines promptly', () => {
    const many = Array.from({ length: 5000 }, (_, i) => `key${i}: value ${i}`)
    const start = Date.now()
    const out = descriptionFromHead(hdr(...many, 'description: late'))
    assert.equal(out, 'late')
    assert.ok(Date.now() - start < 1000, 'returned promptly')
    assert.equal(descriptionFromHead('---\n' + many.join('\n')), '')
  })
})
