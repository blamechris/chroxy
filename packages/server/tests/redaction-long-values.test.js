import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { redactValue, sanitizeToolInput } from '../src/redaction.js'
import { redactSensitivePreservingEscapes } from '../src/logger.js'

/**
 * #9396: a quoted value under a secret-sounding key is redacted up to its closing quote
 * whatever its length (a JSON service-account `private_key` is about 1700 characters), and
 * a PEM private-key block is redacted with or without a key name in front of it.
 *
 * Every credential-shaped fixture is BUILT here at run time, from a seeded generator and
 * pieces of a marker, and never written as a literal: GitHub secret scanning has tripped on
 * a synthetic literal before.
 */

const dashes = (label) => ['-----', label, '-----'].join('')
const BEGIN = (label = 'PRIVATE KEY') => dashes(`BEGIN ${label}`)
const END = (label = 'PRIVATE KEY') => dashes(`END ${label}`)

// Base64-ish filler. A seeded generator, so a failure reproduces; every line differs, so a
// line that survives is recognisable by its first 16 characters.
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function filler(lines, width = 64, seed = 12345) {
  let x = seed
  const out = []
  for (let i = 0; i < lines; i++) {
    let line = ''
    for (let j = 0; j < width; j++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0
      line += ALPHABET[(x >>> 16) % 64]
    }
    out.push(line)
  }
  return out
}
const BODY_LINES = filler(26) // 26 x 64 = 1664 characters, as a service-account key
const probes = (lines) => lines.map((l) => l.slice(0, 16))
const assertNoBody = (out, lines = BODY_LINES) => {
  const leaked = probes(lines).filter((p) => out.includes(p))
  assert.ok(leaked.length === 0, `${leaked.length} body lines survive: ${out.slice(0, 80)}`)
}

const pem = (nl, { label, lines = BODY_LINES, end = true } = {}) =>
  [BEGIN(label), ...lines, ...(end ? [END(label)] : [])].join(nl) + (end ? nl : '')

// A quoted value that holds spaces, so the unquoted fallback (which stops at a space) cannot take it.
const SPACED_LINES = BODY_LINES.map((l) => `${l.slice(0, 32)} ${l.slice(32)}`)
const SPACED = SPACED_LINES.join(' ')

describe('a quoted value is redacted up to its closing quote, whatever its length (#9396)', () => {
  const forms = {
    'double quotes': (v) => `private_key: "${v}"`,
    'a $-quoted string': (v) => `private_key=$'${v}'`,
    'single quotes': (v) => `private_key='${v}'`,
    'escaped quotes (JSON inside a string)': (v) => `{\\"private_key\\":\\"${v}\\"}`,
  }
  for (const [name, build] of Object.entries(forms)) {
    for (const [size, lines] of [['1700 characters', SPACED_LINES], ['20000 characters', filler(300).map((l) => `${l.slice(0, 32)} ${l.slice(32)}`)]]) {
      it(`${name}, ${size}: the whole value goes, and the text after it stays`, () => {
        const out = redactValue(`before ${build(lines.join(' '))} after`)
        assertNoBody(out, lines)
        assert.ok(out.includes('[REDACTED]'))
        assert.ok(out.startsWith('before '), out.slice(0, 40))
        assert.ok(out.endsWith(' after') || out.endsWith('after'), out.slice(-40))
      })
    }
  }

  it('the JSON service-account shape, with the PEM block escaped inside the value', () => {
    const json = `{"type": "service_account", "private_key": "${pem('\\n')}", "client_email": "svc@example.test"}`
    const out = redactValue(json)
    assertNoBody(out)
    assert.ok(out.includes('"client_email": "svc@example.test"'), out)
  })

  it('a value that holds escaped quotes is read to its real closing quote', () => {
    // The input holds an escaped quote every 8 characters: a reader that stopped at the first of
    // them would leave `cd \\" ab` in the output. The exact output is the assertion.
    assert.equal(redactValue(`password="${'ab \\" cd '.repeat(300)}" kept`), 'password= [REDACTED] kept')
  })

  it('a value with no closing quote at the end of the input is redacted to the end', () => {
    for (const open of ['password="', "password='", "password=$'", 'password=\\"']) {
      const out = redactValue(`${open}${SPACED}`)
      assertNoBody(out, SPACED_LINES)
      assert.ok(out.endsWith('[REDACTED]'), `${open}: ${out.slice(-30)}`)
    }
  })

  it('a lone backslash at the end of the input does not defeat the end-of-input rule', () => {
    for (const open of ['password="', "password='", "password=$'", 'password=\\"']) {
      const out = redactValue(`${open}${'qz '.repeat(500)}\\`)
      assert.ok(!out.includes('qz'), `${open}: ${out.slice(0, 40)}`)
      assert.ok(out.endsWith('[REDACTED]'), `${open}: ${out.slice(-30)}`)
      const kept = redactSensitivePreservingEscapes(`${open}${'qz '.repeat(500)}\\`)
      assert.ok(!kept.includes('qz'), `logger, ${open}: ${kept.slice(0, 40)}`)
    }
  })

  it('a line break still ends a quoted value (the single-line rule)', () => {
    for (const open of ['password="', "password='", "password=$'", 'password=\\"']) {
      const out = redactValue(`${open}${'ab '.repeat(500)}\nthe next line is kept`)
      assert.ok(out.endsWith('\nthe next line is kept'), `${open}: ${out.slice(-40)}`)
    }
  })

  it('short quoted values and look-alikes behave as before', () => {
    assert.equal(redactValue('password="hunter two" x'), 'password= [REDACTED] x')
    assert.equal(redactValue("secret='a b' x"), 'secret= [REDACTED] x')
    assert.equal(redactValue('token=abcdefgh1234 x'), 'token= [REDACTED] x')
    assert.equal(redactValue('password="" x'), 'password="" x')
    assert.equal(redactValue('tokens are fine'), 'tokens are fine')
  })

  it('reaches the same result through sanitizeToolInput', () => {
    const out = sanitizeToolInput({ command: `echo '{"private_key": "${SPACED}"}' done` })
    assertNoBody(out.command ?? out.summary, SPACED_LINES)
  })
})

describe('a PEM private-key block is redacted (#9396)', () => {
  const labels = ['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'DSA PRIVATE KEY']

  for (const label of labels) {
    it(`bare, ${label}: real newlines`, () => {
      const out = redactValue(`cat key\n${pem('\n', { label })}done`)
      assertNoBody(out)
      assert.ok(out.startsWith('cat key\n[REDACTED]'), out.slice(0, 40))
      assert.ok(out.endsWith('\ndone'), out.slice(-20))
    })
  }

  it('bare: the newline-escaped single-line form', () => {
    const out = redactValue(`echo "${pem('\\n')}" > key`)
    assertNoBody(out)
    assert.ok(out.endsWith('" > key') || out.endsWith('> key'), out.slice(-20))
  })

  it('bare: a PGP block', () => {
    const out = redactValue(`${BEGIN('PGP PRIVATE KEY BLOCK')}\n${BODY_LINES.join('\n')}\n${END('PGP PRIVATE KEY BLOCK')}\nok`)
    assertNoBody(out)
    assert.ok(out.endsWith('\nok'))
  })

  it('bare: an encrypted legacy block keeps no header line either', () => {
    const header = ['Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,00112233445566778899AABBCCDDEEFF', '']
    const out = redactValue(`${BEGIN('RSA PRIVATE KEY')}\n${header.join('\n')}\n${BODY_LINES.join('\n')}\n${END('RSA PRIVATE KEY')}\nok`)
    assertNoBody(out)
    assert.ok(!out.includes('DEK-Info') && !out.includes('AES-128-CBC'), out)
    assert.ok(out.endsWith('\nok'))
  })

  it('bare: a PGP armor header that holds two dashes does not end the body', () => {
    const out = redactValue(`${BEGIN('PGP PRIVATE KEY BLOCK')}\nComment: backup -- keep private\n\n${BODY_LINES.join('\n')}\n${END('PGP PRIVATE KEY BLOCK')}\nok`)
    assertNoBody(out)
    assert.ok(!out.includes('keep private'), out)
    assert.ok(out.endsWith('\nok'))
  })

  it('bare: runs of one to four dashes inside the headers or the body do not end it', () => {
    for (let n = 1; n <= 4; n++) {
      const run = '-'.repeat(n)
      const out = redactValue(`${BEGIN('RSA PRIVATE KEY')}\nDEK-Info: AES ${run} CBC\n\n${BODY_LINES.slice(0, 13).join('\n')}\nxy${run}z\n${BODY_LINES.slice(13).join('\n')}\n${END('RSA PRIVATE KEY')}\nok`)
      assertNoBody(out)
      assert.ok(!out.includes('CBC'), `${n} dashes: ${out}`)
      assert.ok(out.endsWith('\nok'), `${n} dashes: ${out.slice(-20)}`)
    }
  })

  it('bare: two dashes inside a PKCS#8 or RSA block headers, after a key name too', () => {
    for (const label of ['PRIVATE KEY', 'RSA PRIVATE KEY']) {
      const text = `${BEGIN(label)}\nX-Note: a -- b\n\n${BODY_LINES.join('\n')}\n${END(label)}\nok`
      assertNoBody(redactValue(text))
      assertNoBody(redactValue(`private_key: ${text}`))
    }
  })

  it('bare: a run of five or six dashes inside an armor header does not end the body', () => {
    for (const run of ['-----', '------', '--------']) {
      const out = redactValue(`${BEGIN('PGP PRIVATE KEY BLOCK')}\nComment: backup ${run} keep private\n\n${BODY_LINES.join('\n')}\n${END('PGP PRIVATE KEY BLOCK')}\nok`)
      assertNoBody(out)
      assert.ok(!out.includes('keep private'), `${run}: ${out}`)
      assert.ok(out.endsWith('\nok'), `${run}: ${out.slice(-20)}`)
    }
  })

  it('bare: a six-dash run before END gives its first dash to the body and ends at the second', () => {
    const out = redactValue(`${BEGIN()}\n${BODY_LINES.join('\n')}\n-${END()}\nok`)
    assertNoBody(out)
    assert.ok(out.endsWith('\nok'), out.slice(-20))
    assert.ok(!out.includes('END PRIVATE'), out)
  })

  it('bare: an END line of another label ends the match, and what follows it is kept', () => {
    const certLines = filler(3, 64, 777)
    const cert = `${BEGIN('CERTIFICATE')}\n${certLines.join('\n')}\n${END('CERTIFICATE')}`
    const out = redactValue(`${BEGIN()}\n${BODY_LINES.join('\n')}\n${cert}\nok`)
    assertNoBody(out)
    assert.ok(out.endsWith(`${END('CERTIFICATE')}\nok`), out.slice(-60))
    assert.ok(out.includes(certLines[0]), 'what follows the key is not swallowed')
  })

  it('bare: a label with digits (SSH2, SM2) is a private-key label', () => {
    for (const label of ['SSH2 ENCRYPTED PRIVATE KEY', 'SM2 PRIVATE KEY']) {
      const out = redactValue(`${pem('\n', { label })}done`)
      assertNoBody(out)
      assert.ok(out.endsWith('\ndone'), `${label}: ${out.slice(-20)}`)
    }
  })

  it('bare: a block flattened onto one line with spaces (an env var) is redacted', () => {
    const flat = BODY_LINES.join(' ')
    const out = redactValue(`export KEY="${BEGIN()} ${flat} ${END()}" after`)
    assertNoBody(out)
    const bare = redactValue(`${BEGIN()} ${flat} ${END()} after`)
    assertNoBody(bare)
    assert.ok(bare.endsWith(' after'), bare.slice(-20))
    assertNoBody(redactValue(`private_key=${BEGIN()} ${flat} ${END()}\nnext`))
  })

  it('bare: a block with a doubly escaped newline after BEGIN, and a truncated block, are redacted', () => {
    assertNoBody(redactValue(`${BEGIN()}\\\\n${BODY_LINES.join('\\\\n')}\\\\n${END()}`))
    assertNoBody(redactValue(`${BEGIN()}\n${BODY_LINES.slice(0, 3).join('\n')}`), BODY_LINES.slice(0, 3))
  })

  it('a BEGIN marker quoted in code or docs is left alone, with the text after it', () => {
    const code = `if (k.includes('${BEGIN()}')) { return skip(k) }`
    assert.equal(redactValue(code), code)
    const markdown = `Start a key with \`${BEGIN()}\` and end it with \`${END()}\`, then continue.`
    assert.equal(redactValue(markdown), markdown)
    const quoted = `grep "${BEGIN()}" keys.txt && echo done`
    assert.equal(redactValue(quoted), quoted)
  })

  it('a BEGIN marker at the very end of the input is replaced on its own, and the text before it is kept', () => {
    // It matches with an empty body: the marker is not a secret, and a body that followed it was discarded
    // with the tail at a scan-window cut.
    assert.equal(redactValue(`the file starts with ${BEGIN()}`), 'the file starts with [REDACTED]')
  })

  it('every separator after the BEGIN marker redacts the body: escaped CRLF, \\u000a, tabs, and the doubly escaped forms', () => {
    const lines = BODY_LINES
    const forms = {
      'real CRLF': '\r\n',
      'escaped CRLF': '\\r\\n',
      'doubly escaped CRLF': '\\\\r\\\\n',
      'escaped LF': '\\n',
      'doubly escaped LF': '\\\\n',
      'unicode LF': '\\u000a',
      'unicode CRLF': '\\u000d\\u000a',
      'escaped tab': '\\t',
      'real tab': '\t',
      'space': ' ',
    }
    for (const [name, sep] of Object.entries(forms)) {
      const out = redactValue(`{"k":"${BEGIN()}${sep}${lines.join(sep)}${sep}${END()}${sep}"} tail`)
      assertNoBody(out)
      assert.ok(out.endsWith('} tail') || out.endsWith('tail'), `${name}: ${out.slice(-30)}`)
    }
  })

  it('a BEGIN marker followed by a quote or a backtick is left alone, with the text after it', () => {
    for (const q of ["'", '"', '`']) {
      const text = `see ${q}${BEGIN()}${q} in the docs, then continue`
      assert.equal(redactValue(text), text, JSON.stringify(q))
    }
  })

  it('bare: a block with no END line is redacted to where it stops', () => {
    const out = redactValue(`${pem('\n', { end: false })}\n`)
    assertNoBody(out)
    const cut = redactValue(`${BEGIN()}\n${BODY_LINES.join('\n')}`)
    assertNoBody(cut)
  })

  it('bare: two blocks, and text between them', () => {
    const other = filler(8, 64, 999)
    const out = redactValue(`${pem('\n')}between\n${pem('\n', { lines: other })}`)
    assertNoBody(out)
    assertNoBody(out, other)
    assert.ok(out.includes('between'), out)
  })

  it('after a key name: real newlines, unquoted', () => {
    for (const key of ['private_key: ', 'private_key=', 'PRIVATE_KEY = ']) {
      const out = redactValue(`${key}${pem('\n')}after`)
      assertNoBody(out)
      assert.ok(out.endsWith('\nafter'), `${key}: ${out.slice(-20)}`)
    }
  })

  it('after a key name: opening quote, real newlines inside the value', () => {
    const out = redactValue(`"private_key": "${pem('\n')}" after`)
    assertNoBody(out)
    assert.ok(out.endsWith('" after') || out.endsWith(' after'), out.slice(-20))
  })

  it('after a key name: the escaped form inside an already-quoted value', () => {
    const out = redactValue(`private_key="${pem('\\n')}" after`)
    assertNoBody(out)
    assert.ok(out.endsWith(' after'))
  })

  it('leaves a certificate, and a label that is not a private key, alone', () => {
    const cert = `${BEGIN('CERTIFICATE')}\n${BODY_LINES.slice(0, 4).join('\n')}\n${END('CERTIFICATE')}\n`
    assert.equal(redactValue(cert), cert)
    const pub = `${BEGIN('PUBLIC KEY')}\n${BODY_LINES.slice(0, 4).join('\n')}\n${END('PUBLIC KEY')}\n`
    assert.equal(redactValue(pub), pub)
  })

  it('matches a label of 40 characters and no longer one (the label run is bounded)', () => {
    const at40 = `${'A'.repeat(39)} `
    assert.ok(redactValue(`${BEGIN(`${at40}PRIVATE KEY`)}\n${BODY_LINES[0]}\n`).includes('[REDACTED]'))
    const out = redactValue(`${BEGIN(`${'A'.repeat(60)} PRIVATE KEY`)}\n${BODY_LINES[0]}\n`)
    assert.ok(out.includes(BODY_LINES[0].slice(0, 16)), 'a 60-character label is not a PEM label')
  })

  it('reaches the same result through sanitizeToolInput', () => {
    const out = sanitizeToolInput({ command: `printf '%s' '${pem('\n')}' | ssh-add -` })
    assertNoBody(out.command ?? out.summary)
  })
})

describe('the logger redacts both shapes too (#9396)', () => {
  it('the escape-aware pass masks a long quoted value', () => {
    const line = `{\\"private_key\\":\\"${SPACED}\\"} tail`
    const out = redactSensitivePreservingEscapes(line)
    assertNoBody(out, SPACED_LINES)
    assert.ok(out.endsWith('} tail'), out.slice(-20))
  })

  it('the escape-aware pass masks a bare PEM block, real newlines and escaped', () => {
    assertNoBody(redactSensitivePreservingEscapes(`x ${pem('\n')} y`))
    assertNoBody(redactSensitivePreservingEscapes(`x "${pem('\\n')}" y`))
  })

  it('the escape-aware pass keeps its length', () => {
    const line = `x ${pem('\n')} y`
    assert.equal(redactSensitivePreservingEscapes(line).length, line.length)
  })
})
