import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { redactBounded, redactValue, sanitizeToolInput } from '../src/redaction.js'
import { redactSensitivePreservingEscapes } from '../src/logger.js'

const cases = [
  ['database URL', 'postgres://alice:demo-pass@db.example.test:5432/app?sslmode=require#part', 'postgres://alice:[REDACTED]@db.example.test:5432/app?sslmode=require#part'],
  ['short password', 'https://alice:x@example.test/path', 'https://alice:[REDACTED]@example.test/path'],
  ['encoded credentials', 'mysql://user%40team:p%40ss%3Aword@db.example.test/app', 'mysql://user%40team:[REDACTED]@db.example.test/app'],
  ['apostrophe in credentials', "postgres://o'brien:it's-demo@db.example.test/app", "postgres://o'brien:[REDACTED]@db.example.test/app"],
  ['at sign in password', 'https://alice:demo@pass@example.test/path', 'https://alice:[REDACTED]@example.test/path'],
  ['colon in password', 'redis://:demo:pass@localhost:6379/0', 'redis://:[REDACTED]@localhost:6379/0'],
  ['mixed-case compound scheme', 'Git+SSH://alice:demo-pass@[::1]:2222/repo', 'Git+SSH://alice:[REDACTED]@[::1]:2222/repo'],
  ['secret-sounding user name', 'https://password:demo-pass@example.test/path', 'https://password:[REDACTED]@example.test/path'],
  ['quoted URL', 'connect "https://alice:demo-pass@example.test/path" now', 'connect "https://alice:[REDACTED]@example.test/path" now'],
  ['multiple URLs', 'https://a:x@one.test https://b:y@two.test', 'https://a:[REDACTED]@one.test https://b:[REDACTED]@two.test'],
  ['at sign in user name', 'https://alice@team:demo-pass@example.test/path', 'https://alice@team:[REDACTED]@example.test/path'],
  ['at signs on both sides of the first colon', 'https://alice@team:demo@pass@example.test/path', 'https://alice@team:[REDACTED]@example.test/path'],
  ['scheme-relative reference', '//alice:demo-pass@example.test/path', '//alice:[REDACTED]@example.test/path'],
  ['scheme-relative at signs and colons', '//alice@team:demo:pass@word@example.test/path', '//alice@team:[REDACTED]@example.test/path'],
  ...[' ', '\n', '"', "'", '`', '(', '[', '{', '=', '<'].map(prefix => [
    `scheme-relative token after ${JSON.stringify(prefix)}`,
    `${prefix}//alice:demo-pass@example.test/path`,
    `${prefix}//alice:[REDACTED]@example.test/path`,
  ]),
]

const unchanged = [
  'https://alice@example.test/path',
  'ssh://git@example.test:2222/repo',
  'mailto:alice@example.test',
  'git@example.test:team/repo.git',
  'Contact alice@example.test for details.',
  'https://example.test/path/alice:demo-pass@other.test',
  'https://example.test?contact=alice:demo-pass@other.test',
  'https://example.test#alice:demo-pass@other.test',
  'https://alice:demo-pass no URL here@example.test',
  'https://alice:@example.test/path',
  '//alice:@example.test/path',
  '//alice@example.test/path',
  '//git@example.test:2222/repo',
  'a:b@c',
  'https://h//a:b@c',
  '/path//a:b@c',
  '// note: x@y',
  '//note: x@y',
  '//host/path/a:b@c',
  '//host?contact=a:b@c',
  '//host#a:b@c',
  ...['1', '-', '.', '+'].map(prefix => `${prefix}https://alice:demo-pass@example.test/path`),
  ...['/', '?', '#', '\\'].map(delimiter => `https://alice:demo${delimiter}pass@example.test/path`),
]

for (const [name, redact] of [['bounded', redactBounded], ['unbounded', redactValue]]) {
  describe(`URL user-info passwords: ${name} (#9819)`, () => {
    for (const [label, input, expected] of cases) {
      it(`masks only the password: ${label}`, () => {
        assert.equal(redact(input), expected)
      })
    }
    for (const input of unchanged) {
      it(`leaves non-password text unchanged: ${input}`, () => {
        assert.equal(redact(input), input)
      })
    }
  })
}

it('redacts before applying the bounded output cap', () => {
  assert.equal(redactBounded(cases[0][1], 27), cases[0][2].slice(0, 27))
})

it('sanitizes a URL under a benign tool-input key', () => {
  assert.deepEqual(sanitizeToolInput({ url: cases[0][1] }), { url: cases[0][2] })
})

it('the escape-aware logger masks only the password, preserving escape bytes', () => {
  assert.equal(
    redactSensitivePreservingEscapes('https://alice:demo\x1b[31m-pass@example.test/path'),
    'https://alice:XXXX\x1b[31mXXXXX@example.test/path',
  )
})

for (const prefix of ['https:', '']) {
  it(`the escape-aware logger handles raw user-name @ with ${prefix || 'scheme-relative'} URLs`, () => {
    assert.equal(
      redactSensitivePreservingEscapes(`${prefix}//alice@team:demo\x1b[31m-pass@example.test/path`),
      `${prefix}//alice@team:XXXX\x1b[31mXXXXX@example.test/path`,
    )
  })
}
