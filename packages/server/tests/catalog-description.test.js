import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
const BOM = String.fromCharCode(0xFEFF)
import { descriptionFromHead, parseAgentFile, DESCRIPTION_MAX_CHARS } from '../src/ws-file-ops/catalog-description.js'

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

describe('parseAgentFile (#6777)', () => {
  const tableCases = [
    ['tools as a comma-separated scalar', hdr('name: a', 'tools: Read, Grep, Glob'), { tools: ['Read', 'Grep', 'Glob'] }],
    ['tools as a block list', hdr('tools:', '  - Read', '  - "Bash(git log:*)"', "  - 'Grep'", 'model: sonnet'), { tools: ['Read', 'Bash(git log:*)', 'Grep'], model: 'sonnet' }],
    ['tools as a flow list', hdr('tools: [Read, Write]'), { tools: ['Read', 'Write'] }],
    ['tools with each item quoted', hdr('tools: "Read", \'Grep\''), { tools: ['Read', 'Grep'] }],
    ['tools as a double-quoted flow list', hdr('tools: ["Read", "Write"]'), { tools: ['Read', 'Write'] }],
    ['tools as a single-quoted flow list', hdr("tools: ['Read', 'Write']"), { tools: ['Read', 'Write'] }],
    ['tools as a mixed flow list', hdr('tools: ["Read", \'Write\', Grep]'), { tools: ['Read', 'Write', 'Grep'] }],
    ['a comma inside parentheses stays in one entry', hdr('tools: Read, Bash(git log:*, git diff:*), Grep'), { tools: ['Read', 'Bash(git log:*, git diff:*)', 'Grep'] }],
    ['a comma inside parentheses in a flow list', hdr('tools: [Bash(a, b), "Read"]'), { tools: ['Bash(a, b)', 'Read'] }],
    ['tools wholly quoted', hdr('tools: "Read, Grep"'), { tools: ['Read', 'Grep'] }],
    ['tools key without entries inherits (absent)', hdr('tools:', 'model: opus'), { model: 'opus' }],
    ['empty tools list inherits (absent)', hdr('tools: []'), {}],
    ['model quoted', hdr('model: "claude-opus-4"'), { model: 'claude-opus-4' }],
    ['model with a block indicator is absent', hdr('model: >', '  sonnet'), {}],
    ['empty model is absent', hdr('model:'), {}],
    ['unknown keys are ignored', hdr('color: red', 'tools: Read', 'permissionMode: plan', 'skills: x'), { tools: ['Read'] }],
    ['a nested tools key is not the header\'s', hdr('meta:', '  tools: Bash', '  model: haiku'), {}],
    ['no tools and no model', hdr('name: a', 'description: d'), {}],
  ]
  // splitList table (#6777 correction 2): quotes, parentheses, and malformed text.
  const splitCases = [
    ['flow list, double quotes', '["Read", "Write"]', ['Read', 'Write']],
    ['flow list, single quotes', "['Read', 'Write']", ['Read', 'Write']],
    ['flow list, mixed quotes', '["Read", \'Write\', Grep]', ['Read', 'Write', 'Grep']],
    ['flow list, bare', '[Read, Write]', ['Read', 'Write']],
    ['scalar list', 'Read, Write', ['Read', 'Write']],
    ['wholly quoted scalar', '"Read, Write"', ['Read', 'Write']],
    ['parenthesised commas, then another tool', 'Bash(git log:*, git diff:*), Read', ['Bash(git log:*, git diff:*)', 'Read']],
    ['parenthesised commas in a flow list', '[Bash(a, b), "Read"]', ['Bash(a, b)', 'Read']],
    ['empty flow list', '[]', undefined],
    ['a single item', 'Read', ['Read']],
    // Flow items follow YAML scalar rules: one unquote, no reparsing of their content.
    ['a quoted item holding a comma (flow list)', '["Read, Write"]', ['Read, Write']],
    ['a quoted item holding a comma (single quotes)', "['Read, Write']", ['Read, Write']],
    ['a quoted comma item next to another', '["a, b", "c"]', ['a, b', 'c']],
    ['a quoted item holding a parenthesised comma', '["Bash(a, b)", "Read"]', ['Bash(a, b)', 'Read']],
    ['an unclosed parenthesis falls back to a plain split', 'Bash(a, Read', ['Bash(a', 'Read']],
    ['an unclosed quote loses no tool name', '["Read, Write]', ['"Read', 'Write']],
    ['unbracketed double-quoted items', '"Read", "Write"', ['Read', 'Write']],
    ['unbracketed single-quoted items', "'Read', 'Write'", ['Read', 'Write']],
    ['nested single quotes are literal content', '["\'Read, Write\'"]', ["'Read, Write'"]],
    ['nested double quotes are literal content', `['"Read, Write"']`, ['"Read, Write"']],
    ['an escaped double quote does not close a scalar', String.raw`"a\"b, c", d`, ['a"b, c', 'd']],
    ['an escaped double quote in a flow list', String.raw`["a\"b, c", d]`, ['a"b, c', 'd']],
    ['an escaped backslash before a closing quote', String.raw`["a\\", c]`, ['a\\', 'c']],
    ['an escaped backslash then an escaped quote', String.raw`["a\\\"b, c", d]`, ['a\\"b, c', 'd']],
    ['doubled single quotes escape a quote', "['a'', b', c]", ["a', b", 'c']],
    ['backslashes are literal inside single quotes', String.raw`['a\', c]`, ['a\\', 'c']],
    // Malformed input keeps the plain-comma recovery, but quote-only fragments are junk.
    ['a stray double quote is omitted', '"a","', ['a']],
    ['a stray single quote is omitted', "'a','", ['a']],
    ['a stray quote in a flow list is omitted', '["a", "]', ['a']],
    ['only stray quotes has no tools', `", '`, undefined],
    ['blank and empty flow scalars are omitted', `["", ' ', , Read, "\\t"]`, ['Read']],
    ['blank quoted scalar has no tools', '"  "', undefined],
  ]
  it('tools list: hostile long inputs neither throw nor take long', () => {
    const N = 64000
    const LONG_BLANK_THEN_QUOTES = 'x,' + ' '.repeat(300000) + 'a"'.repeat(170000)
    const inputs = [
      '"'.repeat(N),
      '[' + '"'.repeat(N) + ']',
      '"\''.repeat(30000),
      // Sizes: 300000 spaces then 170000 `a"` make a per-character `slice().trim()` scan take many seconds, past the bound.
      LONG_BLANK_THEN_QUOTES,
      ','.repeat(N),
      '('.repeat(N),
      ')'.repeat(N),
    ]
    const t0 = Date.now()
    for (const value of inputs) {
      const tools = parseAgentFile(hdr('tools: ' + value)).tools
      assert.ok(tools === undefined || Array.isArray(tools), 'array or undefined')
      if (value === LONG_BLANK_THEN_QUOTES) {
        assert.ok(Array.isArray(tools) && tools.length === 2 && tools[0] === 'x' && tools[1] === 'a"'.repeat(170000), 'the long input gives x, then the run as one item')
      }
      assert.ok(tools === undefined || tools.every(t => t.trim() !== ''), 'no empty or blank tools')
    }
    assert.ok(Date.now() - t0 < 5000, 'the long-input group finishes within 5 seconds')
  })

  for (const [name, value, expected] of splitCases) {
    it(`tools list: ${name}`, () => {
      const tools = parseAgentFile(hdr('tools: ' + value)).tools
      assert.deepEqual(tools, expected)
      assert.ok(tools === undefined || tools.every(t => t.trim() !== ''), 'no empty or blank tools')
    })
  }

  for (const [name, input, expected] of tableCases) {
    it(name, () => {
      const parsed = parseAgentFile(input)
      assert.deepEqual(parsed.tools, expected.tools)
      assert.equal(parsed.model, expected.model)
    })
  }

  it('returns the full header description, not cut at the list length', () => {
    const long = 'word '.repeat(100).trim()
    const parsed = parseAgentFile(hdr('description: ' + long))
    assert.equal(parsed.description, long)
    assert.ok(long.length > DESCRIPTION_MAX_CHARS)
  })

  it('returns the body after the header with line endings normalised', () => {
    const parsed = parseAgentFile('---\r\nname: a\r\ntools: Read\r\n---\r\n\r\nYou review code.\r\nBe brief.\r\n')
    assert.equal(parsed.body, 'You review code.\nBe brief.\n')
    assert.deepEqual(parsed.tools, ['Read'])
  })

  it('reads a header that follows a byte-order mark', () => {
    const parsed = parseAgentFile(BOM + hdr('description: d', 'tools: Read', 'model: haiku') + 'Body\n')
    assert.deepEqual(parsed, { description: 'd', tools: ['Read'], model: 'haiku', body: 'Body\n' })
  })

  it('treats a file with no header as all body, with no tools and no model', () => {
    const text = '# Title\n\ntools: Read\nmodel: haiku\n'
    const parsed = parseAgentFile(text)
    assert.equal(parsed.body, text)
    assert.equal(parsed.tools, undefined)
    assert.equal(parsed.model, undefined)
  })

  it('treats a header that is never closed as all body with no tools and no model, and does not throw', () => {
    const text = '---\nname: a\ntools: Read\nmodel: haiku\nBody that is part of nothing\n'
    const parsed = parseAgentFile(text)
    assert.equal(parsed.body, text)
    assert.equal(parsed.tools, undefined)
    assert.equal(parsed.model, undefined)
    assert.equal(parsed.description, '')
  })

  it('gives an empty result for an empty file', () => {
    assert.deepEqual(parseAgentFile(''), { description: '', body: '' })
  })

  it('does not throw on odd input', () => {
    for (const text of ['---', '---\n', '---\n---', '---\ntools:\n- \n---\n', '\u0000\u0000', 'tools: [', '---\ntools: "\n---\nx']) {
      assert.doesNotThrow(() => parseAgentFile(text), JSON.stringify(text))
    }
  })

  it('agrees with descriptionFromHead on every description case', () => {
    for (const [, input, expected] of [
      ['a', hdr('description: Reviews code'), 'Reviews code'],
      ['b', '# T\n\nAfter\n', 'After'],
      ['c', '---\nname: a\n', ''],
    ]) {
      assert.equal(parseAgentFile(input).description, expected)
      assert.equal(descriptionFromHead(input), expected)
    }
  })
})
