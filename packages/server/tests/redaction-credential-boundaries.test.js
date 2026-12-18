import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeToolInput, redactValue } from '../src/redaction.js'
import { buildDenyMessage } from '../src/permission-manager.js'

// Synthetic shapes only (#8416).
const github = 'ghp_' + 'A1b2C3d4'.repeat(4) + 'E5f6'
const openaiProj = 'sk-proj-' + 'Q'.repeat(44)
const openai = 'sk-' + 'R'.repeat(44)
const anthropic = 'sk-ant-api03-' + 'S'.repeat(44)
const google = 'AIza' + 'T'.repeat(35)
const discord = 'https://discord.com/api/webhooks/123456789/' + 'U'.repeat(40)
const awsValue = 'syntheticAwsSecret0123456789ABCDEFGHIJKLM'

const credentials = { github, openaiProj, openai, anthropic, google, discord }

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
  // Fixed-length shapes: the match ends exactly where the token does, so the text around it is untouched.
  const fixed = { github, google }
  // Variable-length shapes: the character class holds `_` and (but for sk-) `-`, so the match
  // runs on through the identifier characters that follow and masks them too.
  const variable = { openaiProj, openai, anthropic, openrouter }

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

  it('masks only the fixed token length when a longer run follows', () => {
    assert.equal(redactValue(github + 'Z9'), '[REDACTED]Z9')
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
    assert.equal(redactValue(lead + github), lead + '[REDACTED]')
  })

  it('masks an OpenRouter key that follows a classic prefix and 35 alphanumerics', () => {
    const openrouterKey = ['sk', 'or', 'v1'].join('-') + '-' + 'c'.repeat(64)
    const lead = 'ghp_' + alnum(35)
    assert.equal(lead.length, 39)
    assert.equal(redactValue(lead + openrouterKey), lead + '[REDACTED]')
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

  it('KNOWN LIMIT: two shapes only the unbounded entries match, glued, leave the second body readable', () => {
    // A Google prefix + 33 alphanumerics + a whole classic token + `_x`: the token is followed by an
    // identifier character, so only the unbounded entries match. The Google one runs first and takes
    // 39 characters (its own 37 and the first two of the token), so the classic entry finds no token
    // left and the rest stays readable. A change that masks all of it should update this test.
    const lead = 'AIza' + alnum(33)
    const out = redactValue(lead + github + '_x')
    assert.ok(out.startsWith('[REDACTED]'), out.slice(0, 20))
    assert.equal(out, '[REDACTED]' + (github + '_x').slice(2))
  })
})
