// #5969 (epic #5422 phase 4): ExternalSessionRegistry — a point-in-time view
// of LIVE external Claude Code sessions, derived from the /api/events stream
// (no client state), for the Control Room mission-control read-only section.
//
// Pins:
//   - status derives from turn-in-flight: user_prompt_submit → running,
//     stop / session_end → not running
//   - subagent_start/stop arithmetic per (source, sessionId), floored at 0
//   - session_end removes the entry; project/cwd latest-non-empty-wins
//   - getSessions() shape (name fallback, sort newest-first), keys isolated
//     across sources AND sessions
//   - stale entries expire after the TTL (lazy sweep, injected clock)
//   - hard cap: oldest-touched evicted first, size stays bounded
//   - events without a sessionId are ignored

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  ExternalSessionRegistry,
  EXTERNAL_SESSION_TTL_MS,
  EXTERNAL_SESSION_MAX_ENTRIES,
} from '../src/external-session-registry.js'

function makeClock(start = 1_000_000) {
  let now = start
  return { now: () => now, advance: (ms) => { now += ms } }
}

describe('ExternalSessionRegistry', () => {
  it('surfaces a session_start as an idle read-only entry', () => {
    const r = new ExternalSessionRegistry()
    r.record('session_start', 'cli', 's1', { project: 'chroxy', cwd: '/home/me/chroxy' })
    const sessions = r.getSessions()
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].sessionId, 's1')
    assert.equal(sessions[0].name, 'chroxy')
    assert.equal(sessions[0].cwd, '/home/me/chroxy')
    assert.equal(sessions[0].status, 'idle')
    assert.equal(sessions[0].subagents, 0)
  })

  it('flips status running on user_prompt_submit and back to idle on stop', () => {
    const r = new ExternalSessionRegistry()
    r.record('session_start', 'cli', 's1', {})
    r.record('user_prompt_submit', 'cli', 's1', {})
    assert.equal(r.getSessions()[0].status, 'running')
    r.record('stop', 'cli', 's1', {})
    assert.equal(r.getSessions()[0].status, 'idle')
  })

  it('counts subagents floored at 0', () => {
    const r = new ExternalSessionRegistry()
    r.record('subagent_start', 'cli', 's1', {})
    r.record('subagent_start', 'cli', 's1', {})
    assert.equal(r.getSessions()[0].subagents, 2)
    r.record('subagent_stop', 'cli', 's1', {})
    assert.equal(r.getSessions()[0].subagents, 1)
    r.record('subagent_stop', 'cli', 's1', {})
    r.record('subagent_stop', 'cli', 's1', {}) // extra stop after restart
    assert.equal(r.getSessions()[0].subagents, 0)
  })

  it('session_end removes the entry', () => {
    const r = new ExternalSessionRegistry()
    r.record('session_start', 'cli', 's1', {})
    assert.equal(r.size, 1)
    r.record('session_end', 'cli', 's1', {})
    assert.equal(r.size, 0)
    assert.deepEqual(r.getSessions(), [])
  })

  it('keeps project/cwd as latest-non-empty-wins', () => {
    const r = new ExternalSessionRegistry()
    r.record('session_start', 'cli', 's1', { project: 'p1', cwd: '/a' })
    r.record('user_prompt_submit', 'cli', 's1', {}) // no project/cwd → keep
    let s = r.getSessions()[0]
    assert.equal(s.project, 'p1')
    assert.equal(s.cwd, '/a')
    r.record('stop', 'cli', 's1', { project: 'p2' }) // newer project wins
    s = r.getSessions()[0]
    assert.equal(s.project, 'p2')
    assert.equal(s.cwd, '/a')
  })

  it('derives a name from cwd basename, then a short id, when project is absent', () => {
    const r = new ExternalSessionRegistry()
    r.record('session_start', 'cli', 'abcdef0123456789', { cwd: '/home/me/widget-app' })
    assert.equal(r.getSessions()[0].name, 'widget-app')
    r.record('session_start', 'cli', 'zyxwvu9876543210', {})
    const byId = r.getSessions().find((s) => s.sessionId === 'zyxwvu9876543210')
    assert.equal(byId.name, 'external:zyxwvu98')
  })

  it('isolates keys across sources AND sessions', () => {
    const r = new ExternalSessionRegistry()
    r.record('subagent_start', 'cli', 's1', {})
    r.record('subagent_start', 'vscode', 's1', {}) // same sessionId, other source
    r.record('subagent_start', 'cli', 's2', {})
    assert.equal(r.size, 3)
  })

  it('sorts getSessions newest-activity first', () => {
    const clock = makeClock()
    const r = new ExternalSessionRegistry({ now: clock.now })
    r.record('session_start', 'cli', 'old', {})
    clock.advance(5000)
    r.record('session_start', 'cli', 'new', {})
    const ids = r.getSessions().map((s) => s.sessionId)
    assert.deepEqual(ids, ['new', 'old'])
  })

  it('expires stale entries after the TTL (lazy sweep)', () => {
    const clock = makeClock()
    const r = new ExternalSessionRegistry({ now: clock.now })
    r.record('session_start', 'cli', 's1', {})
    clock.advance(EXTERNAL_SESSION_TTL_MS + 1)
    assert.deepEqual(r.getSessions(), [])
  })

  it('caps tracked entries, evicting oldest-touched first', () => {
    const r = new ExternalSessionRegistry({ maxEntries: 3 })
    r.record('session_start', 'cli', 'a', {})
    r.record('session_start', 'cli', 'b', {})
    r.record('session_start', 'cli', 'c', {})
    r.record('session_start', 'cli', 'd', {}) // evicts 'a'
    const ids = r.getSessions().map((s) => s.sessionId).sort()
    assert.deepEqual(ids, ['b', 'c', 'd'])
    assert.ok(r.size <= 3)
  })

  it('ignores events without a sessionId', () => {
    const r = new ExternalSessionRegistry()
    assert.equal(r.record('session_start', 'cli', '', {}), false)
    assert.equal(r.record('session_start', 'cli', undefined, {}), false)
    assert.equal(r.size, 0)
  })

  it('exports sane defaults', () => {
    assert.equal(EXTERNAL_SESSION_TTL_MS, 2 * 60 * 60 * 1000)
    assert.equal(EXTERNAL_SESSION_MAX_ENTRIES, 1000)
  })
})

// #7103 — see the matching block in turn-tracker.test.js. The registry's key is
// built the same way and carries the same aliasing hazard; its own header even
// notes the key space is attacker-influenced via `sessionId`.
describe('ExternalSessionRegistry - composite key is unambiguous (#7103)', () => {
  it('does not alias two (source, sessionId) pairs that share a separator-joined key', () => {
    const r = new ExternalSessionRegistry()
    const NUL = String.fromCharCode(0)
    r.record('session_start', `a${NUL}b`, 'c', {})
    r.record('session_start', 'a', `b${NUL}c`, {})
    assert.equal(r.size, 2, 'two distinct pairs must occupy two entries')
  })

  it('does not alias pairs that collide on the replacement encoding either', () => {
    const r = new ExternalSessionRegistry()
    r.record('session_start', 'a|1:b', 'c', {})
    r.record('session_start', 'a', '1:b|c', {})
    r.record('session_start', 'a|1', 'b|c', {})
    assert.equal(r.size, 3)
  })

  it('keeps session_end scoped to the exact pair', () => {
    const r = new ExternalSessionRegistry()
    const NUL = String.fromCharCode(0)
    r.record('session_start', `a${NUL}b`, 'c', {})
    r.record('session_start', 'a', `b${NUL}c`, {})
    r.record('session_end', 'a', `b${NUL}c`, {})
    assert.equal(r.size, 1, 'ending one session must not evict the other')
    assert.equal(r.getSessions()[0].source, `a${NUL}b`)
  })
})

// #9529 — `waiting` status (blocked on a permission prompt).
describe('ExternalSessionRegistry waiting status (#9529)', () => {
  const status = (r) => r.getSessions()[0].status

  it('a permission_prompt notification sets waiting, winning over running', () => {
    const r = new ExternalSessionRegistry()
    r.record('user_prompt_submit', 'cli', 's1')
    assert.equal(status(r), 'running')
    r.record('notification', 'cli', 's1', { notificationType: 'permission_prompt' })
    assert.equal(status(r), 'waiting')
  })

  it('a notification with no notificationType sets waiting', () => {
    const r = new ExternalSessionRegistry()
    r.record('notification', 'cli', 's1', {})
    assert.equal(status(r), 'waiting')
  })

  it('waiting wins over idle (no turn in flight)', () => {
    const r = new ExternalSessionRegistry()
    r.record('session_start', 'cli', 's1')
    r.record('notification', 'cli', 's1', { notificationType: 'permission_prompt' })
    assert.equal(status(r), 'waiting')
  })

  for (const [clearer, meta, expected] of [
    ['post_tool_use', {}, 'running'],
    ['user_prompt_submit', {}, 'running'],
    ['stop', {}, 'idle'],
    ['notification', { notificationType: 'idle_prompt' }, 'running'],
  ]) {
    it(`${clearer}${meta.notificationType ? ` (${meta.notificationType})` : ''} clears waiting`, () => {
      const r = new ExternalSessionRegistry()
      r.record('user_prompt_submit', 'cli', 's1')
      r.record('notification', 'cli', 's1', { notificationType: 'permission_prompt' })
      assert.equal(status(r), 'waiting')
      r.record(clearer, 'cli', 's1', meta)
      assert.equal(status(r), expected)
    })
  }

  it('subagent events do NOT clear waiting', () => {
    const r = new ExternalSessionRegistry()
    r.record('notification', 'cli', 's1', {})
    r.record('subagent_start', 'cli', 's1')
    assert.equal(status(r), 'waiting')
    r.record('subagent_stop', 'cli', 's1')
    assert.equal(status(r), 'waiting')
  })

  it('an unrelated notificationType neither sets nor clears waiting', () => {
    const r = new ExternalSessionRegistry()
    r.record('notification', 'cli', 's1', { notificationType: 'auth_success' })
    assert.equal(status(r), 'idle')
    r.record('notification', 'cli', 's1', {})
    r.record('notification', 'cli', 's1', { notificationType: 'auth_success' })
    assert.equal(status(r), 'waiting')
  })

  it('session_end removes a waiting entry', () => {
    const r = new ExternalSessionRegistry()
    r.record('notification', 'cli', 's1', {})
    r.record('session_end', 'cli', 's1')
    assert.equal(r.getSessions().length, 0)
  })

  it('waiting is per (source, sessionId)', () => {
    const r = new ExternalSessionRegistry()
    r.record('notification', 'a', 's1', {})
    r.record('session_start', 'b', 's1')
    const by = Object.fromEntries(r.getSessions().map((s) => [s.source, s.status]))
    assert.deepEqual(by, { a: 'waiting', b: 'idle' })
  })
})

describe('ExternalSessionRegistry.dropBySessionId (#9529)', () => {
  it('removes matching entries across sources and leaves others', () => {
    const r = new ExternalSessionRegistry()
    r.record('stop', 'a', 's1')
    r.record('stop', 'b', 's1')
    r.record('stop', 'a', 's2')
    assert.equal(r.dropBySessionId('s1'), 2)
    assert.deepEqual(r.getSessions().map((s) => s.sessionId), ['s2'])
    assert.equal(r.dropBySessionId('nope'), 0)
  })
})
