import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SdkSession } from '../src/sdk-session.js'
import { ClaudeByokSession } from '../src/byok-session.js'
import { CodexAppServerSession } from '../src/codex-app-server-session.js'
import { freeformAnswerText } from '../src/utils/freeform-answer.js'

// #9531: the WS handler passes an Other answer's typed text as the 4th `opts`
// argument. Each session that delegates to PermissionManager must pass it on,
// or the agent receives the label "Other".
describe('respondToQuestion forwards opts to the permission manager (#9531)', () => {
  for (const [name, Cls] of [['SdkSession', SdkSession], ['ClaudeByokSession', ClaudeByokSession], ['CodexAppServerSession', CodexAppServerSession]]) {
    it(`${name} passes opts through`, () => {
      const calls = []
      const fake = { _permissions: { respondToQuestion: (...args) => { calls.push(args); return undefined } } }
      const opts = { freeformText: 'Kiwi7' }
      Cls.prototype.respondToQuestion.call(fake, 'Other', undefined, 'ask-1', opts)
      assert.equal(calls.length, 1)
      assert.deepEqual(calls[0], ['Other', undefined, 'ask-1', opts])
    })
  }
})

describe('freeformAnswerText', () => {
  it('prefers non-empty typed text', () => {
    assert.equal(freeformAnswerText('Other', { freeformText: 'Kiwi7' }), 'Kiwi7')
  })
  it('falls back to the answer for empty, missing or non-string typed text', () => {
    assert.equal(freeformAnswerText('Apple', { freeformText: '' }), 'Apple')
    assert.equal(freeformAnswerText('Apple', undefined), 'Apple')
    assert.equal(freeformAnswerText('Apple', { freeformText: 42 }), 'Apple')
  })
})
