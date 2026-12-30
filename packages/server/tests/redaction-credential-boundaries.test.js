import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeToolInput, redactValue, API_KEY_PATTERNS, SENSITIVE_PATTERNS, JWT_PATTERN } from '../src/redaction.js'
import { buildDenyMessage } from '../src/permission-manager.js'
import { redactSensitivePreservingEscapes } from '../src/logger.js'

// Synthetic shapes only (#8416).
const github = 'ghp_' + 'A1b2C3d4'.repeat(4) + 'E5f6'
const openaiProj = 'sk-proj-' + 'Q'.repeat(44)
const openai = 'sk-' + 'R'.repeat(44)
const anthropic = 'sk-ant-api03-' + 'S'.repeat(44)
const google = 'AIza' + 'T'.repeat(35)
const discord = 'https://discord.com/api/webhooks/123456789/' + 'U'.repeat(40)
const awsValue = 'syntheticAwsSecret0123456789ABCDEFGHIJKLM'

const credentials = { github, openaiProj, openai, anthropic, google, discord }
const jwt = 'eyJ' + 'h'.repeat(10) + '.' + 'p'.repeat(10) + '.' + 's'.repeat(10)
const openrouter = ['sk', 'or', 'v1'].join('-') + '-' + 'V'.repeat(64)
const pem = ['-----', 'BEGIN PRIVATE KEY', '-----', '\n', 'demo'.repeat(8), '\n', '-----', 'END PRIVATE KEY', '-----'].join('')
const shapes = { ...credentials, jwt, openrouter, pem }

describe('glued credential shapes', () => {
  it('the pair table covers every API pattern', () => {
    for (const pattern of API_KEY_PATTERNS) {
      assert.ok(Object.values(shapes).some((value) => {
        pattern.lastIndex = 0
        return pattern.test(value)
      }), `no pair fixture for ${pattern.source ?? 'JWT'}`)
      pattern.lastIndex = 0
    }
  })

  for (const [leftName, left] of Object.entries(shapes)) {
    for (const [rightName, right] of Object.entries(shapes)) {
      it(`masks ${leftName} followed directly by ${rightName}`, () => {
        assert.equal(redactValue(left + right), '[REDACTED]')
        assert.equal(sanitizeToolInput({ command: left + right }).command, '[REDACTED]')
        assert.equal(redactSensitivePreservingEscapes(left + '\x1b[0m' + right), 'X'.repeat(left.length) + '\x1b[0m' + 'X'.repeat(right.length))
      })
    }
  }

  it('masks the same pairs when the API pattern list is reversed', () => {
    API_KEY_PATTERNS.reverse()
    try {
      for (const left of Object.values(shapes)) {
        for (const right of Object.values(shapes)) assert.equal(redactValue(left + right), '[REDACTED]')
      }
    } finally {
      API_KEY_PATTERNS.reverse()
    }
  })

  it('merges JWTs that start within a preceding payload', () => {
    const run = 'eyJ' + 'a'.repeat(8)
    const text = [run, run, 'b'.repeat(8), 'c'.repeat(8)].join('.')
    assert.equal(redactValue(text), '[REDACTED]')
  })

  it('merges a Google-shaped prefix and a whole OpenRouter key', () => {
    assert.equal(redactValue('AIza' + 'a'.repeat(30) + openrouter), '[REDACTED]')
  })

  it('keeps masking a quoted assignment exposed by the Bearer pass', () => {
    assert.equal(redactValue('Bearer xpassword="password="__'), 'Bearer xpassword= [REDACTED]')
  })
})

describe('credential shapes at identifier offsets', () => {
  for (const [name, value] of Object.entries(shapes)) {
    for (const prefix of ['', '__', 'x', '7']) {
      it(`masks ${name} after ${JSON.stringify(prefix)}`, () => {
        assert.equal(redactValue(prefix + value), prefix + '[REDACTED]')
      })
    }
  }

  it('keeps dotted identifiers without the header marker or minimum segment lengths', () => {
    for (const value of ['prefix__module.component.method', 'prefix__eyJshort.payload.signature', 'eyJ' + 'a'.repeat(8) + '.short.signature']) {
      assert.equal(redactValue(value), value)
    }
  })

  // URL user-info is the other leading check. Retain its URL grammar: a letter may extend the
  // scheme, but a leading digit or underscore makes it invalid. Scheme-relative URLs still need
  // a token boundary so path-internal double slashes remain ordinary paths (#9819).
  for (const prefix of ['', '__', 'x', '7']) {
    it(`retains URL user-info boundary rules after ${JSON.stringify(prefix)}`, () => {
      const url = 'https://demo:demo-pass@host.test/'
      assert.equal(redactValue(prefix + url), prefix === '' || prefix === 'x' ? prefix + 'https://demo:[REDACTED]@host.test/' : prefix + url)
      const relative = '//demo:demo-pass@host.test/'
      assert.equal(redactValue(prefix + relative), prefix === '' ? '//demo:[REDACTED]@host.test/' : prefix + relative)
    })
  }
})

describe('credentials not preceded by a word boundary (#8416)', () => {
  for (const [name, token] of Object.entries(credentials)) {
    for (const [form, build] of [
      ['after a word character', (t) => 'x' + t],
      ['after a literal backslash-n', (t) => 'echo -e "x\\n' + t + '"'],
      ['after a digit run', (t) => '12345' + t],
    ]) {
      it(`masks ${name} ${form}`, () => {
        const out = redactValue(build(token))
        assert.ok(out.includes('[REDACTED]'), `not masked: ${out.slice(0, 60)}`)
        assert.ok(!out.includes(token.slice(-24)), 'credential tail survived')
        assert.ok(!sanitizeToolInput({ command: build(token) }).command.includes(token.slice(-24)), 'survived sanitizeToolInput')
      })
    }
  }

  it('still keeps short look-alikes readable', () => {
    for (const s of ['xghp_placeholder', 'task-sk-short', 'disk-usage', 'AIzawa', 'https://discord.com/api/webhooks/1/abc']) {
      assert.equal(redactValue(s), s)
    }
  })
})

describe('access_token and x-api-key key names (#8416)', () => {
  for (const key of ['access_token', 'ACCESS_TOKEN', 'x-api-key', 'X-Api-Key']) {
    it(`masks a plain value under ${key}, root and nested`, () => {
      const out = sanitizeToolInput({ [key]: 'plainvalue', nested: { [key]: 'plainvalue' }, list: [{ [key]: 'plainvalue' }] })
      assert.equal(out[key], '[REDACTED]')
      assert.equal(out.nested[key], '[REDACTED]')
      assert.equal(out.list[0][key], '[REDACTED]')
    })
  }
})

describe('ANSI-C quoted assignment (#8416)', () => {
  it('masks AWS_SECRET_ACCESS_KEY=$\'...\'', () => {
    const out = redactValue(`AWS_SECRET_ACCESS_KEY=$'${awsValue}' echo ready`)
    assert.ok(!out.includes(awsValue.slice(-20)), out)
    assert.equal(out, 'AWS_SECRET_ACCESS_KEY= [REDACTED] echo ready')
  })
  it('masks an ANSI-C value holding an escaped quote and spaces', () => {
    const out = redactValue("AWS_SECRET_ACCESS_KEY=$'abc\\'def ghi' tail")
    assert.equal(out, 'AWS_SECRET_ACCESS_KEY= [REDACTED] tail')
  })
})

describe('redact before clipping (#8416)', () => {
  it('buildDenyMessage masks a credential straddling the 2000-character cap', () => {
    for (const cut of [4, 10, 20, 30]) {
      const pad = 'y'.repeat(2000 - cut)
      const text = pad + github
      const out = buildDenyMessage(text)
      assert.ok(!out.includes(github.slice(0, cut)), `fragment of ${cut} chars survived`)
    }
  })

  it('the _truncated summary carries no part of a credential straddling its cap', () => {
    const maxChars = 300
    // the value is redacted before the object is serialized, so the clip never sees raw text
    const big = sanitizeToolInput({ a: 'k'.repeat(maxChars - 20) + ' ' + github, b: 'x'.repeat(400) }, { maxChars })
    assert.equal(big._truncated, true)
    assert.ok(big.summary.includes('[REDACTED]'), 'value was redacted before the clip')
    assert.ok(!big.summary.includes('ghp_'), 'no fragment of the credential')
  })
})

describe('key-name prefixes and x-api-key in text (#8416)', () => {
  for (const input of [
    'MY_AWS_SECRET_ACCESS_KEY=' + awsValue, 'TF_VAR_AWS_SECRET_ACCESS_KEY=' + awsValue, 'MY_TOKEN=plainvalue1',
  ]) {
    it(`masks the value of ${input.slice(0, 28)}`, () => {
      const out = redactValue(input)
      assert.ok(!out.includes(input.slice(-12)), out)
      assert.ok(out.endsWith('[REDACTED]'), out)
    })
  }
  for (const [input, expected] of [
    ['curl -H "x-api-key: plainvalue1" https://x.test', 'curl -H "x-api-key: [REDACTED] https://x.test'],
    ['{"x-api-key":"plainvalue1"}', '{"x-api-key": [REDACTED]}'],
    ['{\"x-api-key\":\"plain value 1\"}', '{\"x-api-key\": [REDACTED]}'],
    ['X-Api-Key=plainvalue1 next', 'X-Api-Key= [REDACTED] next'],
  ]) {
    it(`masks x-api-key text ${JSON.stringify(input).slice(0, 40)}`, () => {
      assert.equal(redactValue(input), expected)
      assert.ok(!sanitizeToolInput({ command: input }).command.includes('plain'), 'survived sanitizeToolInput')
    })
  }
})

describe('prefix-glued credential shapes are masked on purpose (#8416)', () => {
  // Conservative: no leading boundary, so a word ending in sk- followed by 40+ alphanumerics is
  // masked (and edited-input refuses an edit of such text, fail-closed). A future change is deliberate.
  for (const word of ['task-', 'disk-', 'risk-']) {
    it(`masks ${word} followed by 40 alphanumerics`, () => {
      assert.equal(redactValue(word + 'a'.repeat(40)), word.slice(0, -3) + '[REDACTED]')
    })
    it(`keeps ${word} followed by a short identifier`, () => {
      assert.equal(redactValue(word + 'a'.repeat(39)), word + 'a'.repeat(39))
    })
  }
})

describe('credentials followed by an identifier character are masked (#9130)', () => {
  const openrouter = ['sk', 'or', 'v1'].join('-') + '-' + 'V'.repeat(40)
  // Fixed-length shape: the match ends exactly where the token does, so surrounding text is untouched.
  const fixed = { google }
  // Variable-length shapes: the character class holds `_` and (but for sk-) `-`, so the match
  // runs on through the identifier characters that follow and masks them too.
  const variable = { github, openaiProj, openai, anthropic, openrouter }

  const contexts = [
    ['between double underscores', 'mcp__', '__tool'],
    ['at the start of a string', '', ' rest'],
    ['at the end of a string', 'lead ', ''],
    ['followed by an underscore', 'a ', '_x'],
    ['followed by a letter', 'a ', 'q'],
    ['followed by a digit', 'a ', '7'],
  ]

  for (const [name, token] of Object.entries(fixed)) {
    for (const [form, before, after] of contexts) {
      it(`masks ${name} ${form}, leaving the surrounding text alone`, () => {
        assert.equal(redactValue(before + token + after), before + '[REDACTED]' + after)
        assert.ok(!sanitizeToolInput({ command: before + token + after }).command.includes(token.slice(-24)), 'survived sanitizeToolInput')
      })
    }
  }

  for (const [name, token] of Object.entries(variable)) {
    for (const [form, before, after] of contexts) {
      it(`masks ${name} ${form}`, () => {
        const out = redactValue(before + token + after)
        assert.ok(out.includes('[REDACTED]'), `not masked: ${out.slice(0, 60)}`)
        assert.ok(!out.includes(token.slice(-24)), 'credential tail survived')
        assert.ok(out.startsWith(before), 'text before the token was changed')
      })
    }
  }

  it('masks a longer classic-token run and the fixed Google length', () => {
    assert.equal(redactValue(github + 'Z9'), '[REDACTED]')
    assert.equal(redactValue(google + 'Z9'), '[REDACTED]Z9')
  })

  it('keeps ordinary identifiers readable', () => {
    const ids = [
      'mcp__server__tool', 'ghp_', 'ghp_' + 'a'.repeat(35), 'ghp_' + 'a'.repeat(35) + '_tool', 'ghp_placeholder_name',
      'AIza', 'AIzawa', 'AIza' + 'a'.repeat(34), 'AIza' + 'a'.repeat(34) + ' tail', 'AIza_not_a_key',
      'sk_live_name', 'task_ghp', 'my_AIza_helper', 'getGhpToken_v2',
    ]
    for (const s of ids) assert.equal(redactValue(s), s)
  })
})

describe('a credential next to a look-alike prefix stays masked (#9130)', () => {
  const alnum = (n, c = 'k') => c.repeat(n)
  const jwtHead = 'eyJ' + 'h'.repeat(10) + '.' + 'p'.repeat(10) + '.'

  it('masks a classic token that follows a Google prefix and 33 alphanumerics', () => {
    const lead = 'AIza' + alnum(33)
    assert.equal(lead.length, 37)
    assert.equal(redactValue(lead + github), '[REDACTED]')
  })

  it('masks an OpenRouter key that follows a classic prefix and 35 alphanumerics', () => {
    const openrouterKey = ['sk', 'or', 'v1'].join('-') + '-' + 'c'.repeat(64)
    const lead = 'ghp_' + alnum(35)
    assert.equal(lead.length, 39)
    assert.equal(redactValue(lead + openrouterKey), '[REDACTED]')
  })

  it('masks a whole JWT whose signature holds a Google prefix and 35 class characters', () => {
    const jwt = jwtHead + 'AIza' + 'g'.repeat(35) + 'more_and-more'
    assert.equal(redactValue(jwt), '[REDACTED]')
    assert.equal(redactValue('t=' + jwt + ' end'), 't=[REDACTED] end')
  })

  it('masks a Discord webhook URL whose token holds a Google prefix and 35 class characters', () => {
    const url = 'https://discord.com/api/webhooks/123456789/' + 'w'.repeat(5) + 'AIza' + 'g'.repeat(35) + 'tail'
    assert.equal(redactValue(url), '[REDACTED]')
    assert.equal(redactValue('see ' + url + ' now'), 'see [REDACTED] now')
  })

  it('merges a Google-shaped prefix with a following classic token', () => {
    const lead = 'AIza' + alnum(33)
    const out = redactValue(lead + github + '_x')
    assert.ok(out.startsWith('[REDACTED]'), out.slice(0, 20))
    assert.equal(out, '[REDACTED]_x')
  })
})

// A deliberately slow oracle: try every overlapping API start on these short generated inputs,
// mark source positions, add anything the old sequential passes masked, and render their union.
// Production must also handle very long inputs.
function referenceMask(text) {
  const mask = new Uint8Array(text.length)
  const spaces = new Set()
  const empty = new Set()
  for (const pattern of [...SENSITIVE_PATTERNS, ...API_KEY_PATTERNS]) {
    pattern.lastIndex = 0
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      let start = m.index
      const end = start + m[0].length
      if (SENSITIVE_PATTERNS.includes(pattern)) {
        if (m.groups?.urlPassword !== undefined) start = m.indices.groups.urlPassword[0]
        else {
          const sep = m[0].search(/[:=]/)
          if (sep >= 0) { start += sep + 1; spaces.add(start) }
          else if (m[0].startsWith('Bearer')) start += 'Bearer '.length
        }
      }
      mask.fill(1, start, end)
      if (start === end) empty.add(start)
      if (API_KEY_PATTERNS.includes(pattern)) pattern.lastIndex = m.index + 1
    }
  }
  for (const pos of legacyRemoved(text)) mask[pos] = 1
  let out = ''
  for (let i = 0; i <= text.length;) {
    if (empty.has(i) && !mask[i] && !mask[i - 1]) out += (spaces.has(i) ? ' ' : '') + '[REDACTED]'
    if (i === text.length) break
    if (!mask[i]) out += text[i++]
    else {
      out += (spaces.has(i) ? ' ' : '') + '[REDACTED]'
      while (mask[i]) i++
    }
  }
  return { mask, out }
}

// Track source positions through the old sequential replacements. Inserted markers have no
// source position, so the comparison checks readable characters rather than output lengths.
function legacyRemoved(text) {
  let positions = Array.from({ length: text.length }, (_, i) => i)
  const removed = new Set()
  const api = API_KEY_PATTERNS.map((p) => {
    if (p === JWT_PATTERN) return /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
    if (p.source.startsWith('ghp_')) return /ghp_[A-Za-z0-9]{36}\b/g
    if (p.source.startsWith('AIza')) return /AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_])/g
    return new RegExp(p.source, p.flags)
  })
  api.push(/AIza[A-Za-z0-9_-]{35}/g, /ghp_[A-Za-z0-9]{36}/g)
  for (const p of [...SENSITIVE_PATTERNS, ...api]) {
    const next = []
    let last = 0
    text = text.replace(p, (match, ...args) => {
      const groups = typeof args.at(-1) === 'object' ? args.pop() : undefined
      const offset = args.at(-2)
      let keep = 0
      let replacement = '[REDACTED]'
      if (SENSITIVE_PATTERNS.includes(p)) {
        if (groups?.urlPassword !== undefined) keep = match.length - groups.urlPassword.length
        else {
          const sep = match.search(/[:=]/)
          if (sep >= 0) { keep = sep + 1; replacement = ' [REDACTED]' }
          else if (match.startsWith('Bearer')) keep = 'Bearer '.length
        }
      }
      next.push(...positions.slice(last, offset + keep), ...Array(replacement.length).fill(null))
      for (const pos of positions.slice(offset + keep, offset + match.length)) if (pos !== null) removed.add(pos)
      last = offset + match.length
      return match.slice(0, keep) + replacement
    })
    next.push(...positions.slice(last))
    positions = next
  }
  return removed
}

it('matches the span union and leaves no additional source character readable over generated strings', () => {
  const atoms = [...Object.values(shapes), 'AIza' + 'a'.repeat(30), 'ghp_' + 'b'.repeat(35), ' ', '__', 'x', '7', '.', '-', 'token=', 'password="', '"', 'Bearer ', 'https://demo:abcdefgh@host.test/']
  let seed = 9812
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  let comparisons = 0
  for (let i = 0; i < 6000; i++) {
    let text = ''
    for (let j = 1 + Math.floor(next() * 8); j > 0; j--) text += atoms[Math.floor(next() * atoms.length)]
    const { mask, out } = referenceMask(text)
    assert.ok(redactValue(text) === out, `span union differs at generated case ${i}: ${JSON.stringify({ text, actual: redactValue(text), expected: out })}`)
    const old = legacyRemoved(text)
    if (old.size) comparisons++
    assert.ok([...old].every((pos) => mask[pos]), `more readable at generated case ${i}: ${JSON.stringify({ text, out, missing: [...old].filter((pos) => !mask[pos]) })}`)
  }
  assert.ok(comparisons > 4000, 'the generator exercises masking')
})
