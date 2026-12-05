// #9527: the daemon's own answer to "is this native conversation already open
// here?" — matched by Claude conversation id or Codex native thread id, live or
// parked. Exercised on the real methods with plain maps (no SessionManager
// construction, so no state file is touched).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SessionManager } from '../src/session-manager.js'

const { findConversationOwner, _findConversationOwner } = SessionManager.prototype

function fake({ sessions = [], parked = [] } = {}) {
  return { _sessions: new Map(sessions), _failedRestores: new Map(parked), _findConversationOwner, findConversationOwner }
}

describe('SessionManager.findConversationOwner (#9527)', () => {
  const CONV = '0a1b2c3d-0000-4000-8000-0000000000aa'

  it('finds a live session by its Claude conversation id', () => {
    const sm = fake({ sessions: [['s1', { name: 'One', session: { resumeSessionId: CONV } }]] })
    assert.deepEqual(sm.findConversationOwner(CONV), { sessionId: 's1', name: 'One', parked: false })
  })

  it('finds a live session by its Codex native thread id', () => {
    const sm = fake({ sessions: [['s2', { name: 'Two', session: { nativeResumeState: { threadId: CONV } } }]] })
    assert.equal(sm.findConversationOwner(CONV)?.sessionId, 's2')
  })

  it('matches any casing of the conversation or thread id', () => {
    const sm = fake({
      sessions: [['s1', { name: 'One', session: { resumeSessionId: CONV } }]],
      parked: [['s3', { saved: { name: 'Three', nativeResume: { threadId: CONV.replace('aa', 'bb').toUpperCase() } } }]],
    })
    assert.equal(sm.findConversationOwner(CONV.toUpperCase())?.sessionId, 's1')
    assert.equal(sm.findConversationOwner(CONV.replace('aa', 'bb'))?.sessionId, 's3')
  })

  it('finds a parked failed restore', () => {
    const sm = fake({ parked: [['s3', { saved: { name: 'Three', sdkSessionId: CONV } }]] })
    assert.deepEqual(sm.findConversationOwner(CONV), { sessionId: 's3', name: 'Three', parked: true })
  })

  it('does not match a session id that happens to equal the conversation id of nobody', () => {
    const sm = fake({ sessions: [['s4', { name: 'Four', session: { resumeSessionId: 'other' } }]] })
    assert.equal(sm.findConversationOwner(CONV), null)
  })

  it('returns null for a non-string or empty id', () => {
    const sm = fake({ sessions: [['s5', { name: 'Five', session: { resumeSessionId: '' } }]] })
    assert.equal(sm.findConversationOwner(''), null)
    assert.equal(sm.findConversationOwner(undefined), null)
  })
})
