import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { agentNameForSession } from '../src/utils/agent-name.js'

// #9533: push text names the session's agent from its provider class.
describe('agentNameForSession (#9533)', () => {
  const entryFor = (label) => ({ session: new (class { static get displayLabel() { return label } })() })

  it('drops the trailing parenthetical from the runtime label', () => {
    assert.equal(agentNameForSession(entryFor('OpenAI Codex (app-server)')), 'OpenAI Codex')
    assert.equal(agentNameForSession(entryFor('Claude Code (SDK)')), 'Claude Code')
    assert.equal(agentNameForSession(entryFor('Claude (API key — BYOK)')), 'Claude')
    assert.equal(agentNameForSession(entryFor('Google Gemini')), 'Google Gemini')
  })

  it('falls back when there is no entry, no session or no usable label', () => {
    assert.equal(agentNameForSession(null), 'The agent')
    assert.equal(agentNameForSession({}), 'The agent')
    assert.equal(agentNameForSession(entryFor(undefined)), 'The agent')
    assert.equal(agentNameForSession(entryFor('(x)')), 'The agent')
    assert.equal(agentNameForSession(null, 'Claude'), 'Claude')
  })
})
