// #9529 — `notifications.ingest.forward` config validation (warn-only).
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { validateConfig } from '../src/config.js'

const warn = (cfg) => validateConfig(cfg).warnings.filter((w) => w.includes('notifications.ingest'))

describe('notifications.ingest config validation (#9529)', () => {
  it('accepts forward true/false and an absent block', () => {
    assert.deepEqual(warn({ notifications: { ingest: { forward: true } } }), [])
    assert.deepEqual(warn({ notifications: { ingest: { forward: false } } }), [])
    assert.deepEqual(warn({ notifications: {} }), [])
  })

  it('warns (non-fatal wording) on a non-boolean forward', () => {
    const ws = warn({ notifications: { ingest: { forward: 'no' } } })
    assert.equal(ws.length, 1)
    assert.match(ws[0], /^Invalid value for 'notifications\.ingest\.forward': expected a boolean/)
  })

  it('warns on an unknown key and on a non-object block', () => {
    assert.equal(warn({ notifications: { ingest: { forwrd: false } } }).length, 1)
    assert.equal(warn({ notifications: { ingest: true } }).length, 1)
  })

  it('does not disturb the discord block validation', () => {
    const ws = validateConfig({ notifications: { discord: { botName: '' }, ingest: { forward: false } } }).warnings
    assert.ok(ws.some((w) => w.includes('notifications.discord.botName')))
  })
})
