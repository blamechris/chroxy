// #9529 — registry-only ingest: worktree-tagged events and
// `notifications.ingest.forward: false` update the external-session registry
// but never reach pushManager.send (Discord/push), and worktree-tagged events
// do not feed the per-project subagent counter / turn tracker.

import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { handleEventIngest } from '../src/event-ingest.js'
import { SubagentCounter } from '../src/subagent-counter.js'
import { TurnTracker } from '../src/turn-tracker.js'

const SECRET = 'registry-only-secret'
const TS = 1_750_000_000_000

describe('event ingest registry-only paths (#9529)', () => {
  let httpServer
  let url
  let mockServer
  let registry
  let sends

  async function start(config) {
    registry = []
    sends = []
    mockServer = {
      _ingestSecret: SECRET,
      _subagentCounter: new SubagentCounter(),
      _turnTracker: new TurnTracker(),
      ...(config ? { config } : {}),
      sessionManager: {
        recordExternalSessionEvent: (type, source, sessionId, info) => registry.push({ type, source, sessionId, info }),
      },
      pushManager: {
        hasConfiguredSinks: () => true,
        send: (category, title, body, data) => { sends.push({ category, data }); return Promise.resolve(true) },
      },
    }
    httpServer = createServer((req, res) => handleEventIngest(mockServer, req, res))
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    url = `http://127.0.0.1:${httpServer.address().port}/api/events`
  }

  beforeEach(() => start())
  afterEach(() => httpServer.close())

  async function post(event) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ source: 'claude-hooks', sessionId: 's1', ts: TS, ...event }),
    })
    return { status: res.status, body: await res.json() }
  }

  it('worktree-tagged event: registry updated, no send, counters untouched, registryOnly reply', async () => {
    const r = await post({ type: 'user_prompt_submit', data: { cwd: '/Users/x/Projects/chroxy', worktree: true } })
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, { ok: true, category: null, registryOnly: true })
    assert.equal(registry.length, 1)
    assert.equal(registry[0].type, 'user_prompt_submit')
    assert.equal(registry[0].info.project, 'chroxy')
    assert.equal(sends.length, 0)
    assert.equal(mockServer._turnTracker._entries.size, 0)
    assert.equal(mockServer._subagentCounter._entries.size, 0)
  })

  it('worktree-tagged notification passes notificationType to the registry', async () => {
    await post({ type: 'notification', data: { cwd: '/a/b', worktree: true, notificationType: 'permission_prompt' } })
    assert.equal(registry[0].info.notificationType, 'permission_prompt')
    assert.equal(sends.length, 0)
  })

  it('worktree-tagged event works even when the push pipeline is unavailable', async () => {
    mockServer.pushManager = undefined
    const r = await post({ type: 'stop', data: { worktree: true } })
    assert.equal(r.status, 200)
    assert.equal(registry.length, 1)
  })

  it('worktree-tagged subagent event keeps the full path', async () => {
    const r = await post({ type: 'subagent_start', data: { cwd: '/Users/x/Projects/chroxy', worktree: true } })
    assert.equal(r.status, 200)
    assert.equal(r.body.category, 'session_activity')
    assert.equal(sends.length, 1)
    assert.equal(registry.length, 1)
    assert.equal(mockServer._subagentCounter._entries.size, 1)
  })

  it('worktree: false (or absent) is the normal path', async () => {
    await post({ type: 'stop', data: { cwd: '/Users/x/Projects/chroxy', worktree: false } })
    await post({ type: 'stop', sessionId: 's2', data: { cwd: '/Users/x/Projects/chroxy' } })
    assert.equal(sends.length, 2)
  })

  it('default config forwards to push as today and passes notificationType', async () => {
    const r = await post({ type: 'notification', data: { cwd: '/a/b', notificationType: 'permission_prompt' } })
    assert.equal(r.body.category, 'activity_waiting')
    assert.equal(sends.length, 1)
    assert.equal(registry[0].info.notificationType, 'permission_prompt')
  })

  it('forward: true explicitly forwards', async () => {
    httpServer.close()
    await start({ notifications: { ingest: { forward: true } } })
    await post({ type: 'stop', data: { cwd: '/a/b' } })
    assert.equal(sends.length, 1)
  })

  async function postWave(extra) {
    mockServer._continuationProbe = async () => ({ ok: false, reason: 'stub' })
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({
        source: 'session-seed', sessionId: 'w1', type: 'wave_complete', ts: TS,
        data: { seedPath: '/tmp/seed.md', cwd: '/a/b', ...extra },
      }),
    })
    return { status: res.status, body: await res.json() }
  }

  it('wave_complete is recorded as a continuation and sent once, never registry-only', async () => {
    const r = await postWave({})
    assert.equal(r.status, 200)
    assert.equal(r.body.category, 'continuation')
    assert.notEqual(r.body.registryOnly, true)
    assert.equal(sends.length, 1)
    assert.equal(sends[0].category, 'continuation')
    assert.equal(mockServer._continuations.size, 1)
  })

  it('a worktree-flagged wave_complete is refused by the envelope schema (continuations carry paths only), so it can never be swallowed as registry-only', async () => {
    const r = await postWave({ worktree: true })
    assert.equal(r.status, 400)
    assert.equal(sends.length, 0)
    assert.equal(registry.length, 0)
  })

  describe('notifications.ingest.forward = false', () => {
    beforeEach(async () => {
      httpServer.close()
      await start({ notifications: { ingest: { forward: false } } })
    })

    it('records to the registry but never sends', async () => {
      for (const type of ['session_start', 'user_prompt_submit', 'notification', 'stop', 'subagent_start', 'session_end']) {
        const r = await post({ type, data: { cwd: '/a/b' } })
        assert.equal(r.status, 200)
        assert.deepEqual(r.body, { ok: true, category: null, registryOnly: true })
      }
      assert.equal(registry.length, 6)
      assert.equal(sends.length, 0)
    })

    it('still forwards wave_complete', async () => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          source: 'session-seed', sessionId: 'w1', type: 'wave_complete', ts: TS,
          data: { seedPath: '/tmp/seed.md', cwd: '/a/b' },
        }),
      })
      const body = await res.json()
      assert.notEqual(body.registryOnly, true)
    })
  })
})
