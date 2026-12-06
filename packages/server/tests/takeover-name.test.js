import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { deriveTakeoverName, firstPromptOf, TAKEOVER_NAME_MAX } from '../src/takeover-name.js'

describe('deriveTakeoverName', () => {
  it('prefers the client name, then prompt, then preview, then folder', () => {
    assert.equal(deriveTakeoverName({ explicit: ' Mine ', firstPrompt: 'p', preview: 'v', cwd: '/a/b' }), 'Mine')
    assert.equal(deriveTakeoverName({ firstPrompt: 'Fix the tabs', preview: 'v', cwd: '/a/b' }), 'Fix the tabs')
    assert.equal(deriveTakeoverName({ preview: 'Thread title', cwd: '/a/b' }), 'Thread title')
    assert.equal(deriveTakeoverName({ cwd: '/Users/x/Projects/chroxy/' }), 'chroxy')
  })

  it('falls back to Resumed only when nothing identifies the conversation', () => {
    assert.equal(deriveTakeoverName({}), 'Resumed')
    assert.equal(deriveTakeoverName({ firstPrompt: '   ', cwd: '' }), 'Resumed')
  })

  it('two taken-over conversations in different folders or with different prompts differ', () => {
    const a = deriveTakeoverName({ firstPrompt: 'Audit the daemon' })
    const b = deriveTakeoverName({ firstPrompt: 'Polish the app' })
    assert.notEqual(a, b)
    assert.notEqual(deriveTakeoverName({ cwd: '/p/one' }), deriveTakeoverName({ cwd: '/p/two' }))
  })

  it('flattens whitespace and bounds the length', () => {
    const name = deriveTakeoverName({ firstPrompt: `line one\n\nline   two ${'x'.repeat(200)}` })
    assert.ok(!/\s{2}|\n/.test(name))
    assert.ok(name.length <= TAKEOVER_NAME_MAX)
    assert.ok(name.endsWith('…'))
  })
})

describe('deriveTakeoverName edge cases', () => {
  it('uses a client-chosen name as sent, however long', () => {
    const long = 'x'.repeat(120)
    assert.equal(deriveTakeoverName({ explicit: ` ${long} `, firstPrompt: 'p' }), long)
  })

  it('strips control characters from derived names', () => {
    assert.equal(deriveTakeoverName({ firstPrompt: 'a\u001b[31mred\u0007b' }), 'a [31mred b')
  })

  it('never splits a surrogate pair when truncating', () => {
    const name = deriveTakeoverName({ firstPrompt: '\u{1F600}'.repeat(60) })
    assert.ok(!/[\ud800-\udbff]$/.test(name.slice(0, -1)))
    assert.equal(Array.from(name).length, TAKEOVER_NAME_MAX)
  })

  it('takes the last segment of a Windows or POSIX folder', () => {
    assert.equal(deriveTakeoverName({ cwd: 'C:\\Users\\x\\proj\\' }), 'proj')
    assert.equal(deriveTakeoverName({ cwd: '/a/b/c' }), 'c')
  })

  it('uses the thread preview when there is no prompt', () => {
    assert.equal(deriveTakeoverName({ preview: 'Codex thread title', cwd: '/a/b' }), 'Codex thread title')
  })
})

describe('firstPromptOf', () => {
  it('returns the first user_input and ignores responses', () => {
    const entries = [
      { type: 'response', content: 'hi' },
      { type: 'user_input', content: 'first' },
      { type: 'user_input', content: 'second' },
    ]
    assert.equal(firstPromptOf(entries), 'first')
    assert.equal(firstPromptOf([]), null)
    assert.equal(firstPromptOf(undefined), null)
  })
})
