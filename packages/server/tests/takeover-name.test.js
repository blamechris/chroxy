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
