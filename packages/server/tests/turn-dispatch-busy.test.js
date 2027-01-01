import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { BaseSession } from '../src/base-session.js'
import { SessionManager } from '../src/session-manager.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { frameForPrincipalBroadcast } from '../src/principal-policy.js'
import { frameForBoundClient } from '../src/outgoing-policy.js'
import { principalClient } from './principal-test-helpers.js'

function boot(tc) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-busy-'))
  const mgr = new SessionManager({ skipPreflight: true, stateFilePath: join(dir, 'state.json') })
  const s = new BaseSession({ cwd: dir, skillsDir: dir, repoSkillsDir: null })
  s.destroy = () => { s._destroyPendingBackgroundShells(); s.removeAllListeners() }
  const entry = { session: s, name: 'Test', cwd: dir, provider: 'codex', _bootRestoring: true }
  mgr._sessions.set('sess-1', entry)
  mgr._wireSessionEvents('sess-1', s)
  const frames = []
  const events = []
  mgr.on('session_event', ({ event }) => events.push(event))
  const normalizer = new EventNormalizer()
  setupForwarding({ sessionManager: mgr, normalizer, cliSession: null,
    permissionSessionMap: new Map(), questionSessionMap: new Map(), devPreview: new EventEmitter(),
    broadcast: msg => frames.push(msg), broadcastToSession: (sessionId, msg) => frames.push({ sessionId, ...msg }),
  })
  tc.after(() => { mgr.destroyAll(); normalizer.destroy(); rmSync(dir, { recursive: true, force: true }) })
  return { s, mgr, entry, frames, events }
}
const busy = frames => frames.filter(f => f.type === 'agent_busy' || (f.type === 'session_activity' && f.isBusy))

for (const end of ['result', 'stopped', 'error']) {
  it(`dispatch busy is synchronous before ${end}, without stream_start or session_list`, async tc => {
    const h = boot(tc)
    h.s._isBusy = true
    assert.deepEqual(busy(h.frames), [
      { type: 'session_activity', sessionId: 'sess-1', isBusy: true, lastCost: null },
      { type: 'agent_busy', sessionId: 'sess-1' },
    ])
    assert.equal(h.entry._bootRestoring, false, 'a real dispatch ends boot restore')
    assert.equal(h.frames.some(f => f.type === 'session_list'), false)
    h.s._isBusy = false
    assert.equal(h.frames.length, 2, 'the false edge must add no idle frame')
    h.s.emit(end, end === 'error' ? { message: 'failed' } : {})
    assert.deepEqual(h.events, ['turn_state', end], 'dispatch precedes the terminal event on the same path')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(busy(h.frames).length, 2, 'no late busy after a terminal event')
  })
}
for (const teardown of ['manager', 'entry', 'session', 'replaced']) {
  it(`no busy forwarding during ${teardown} teardown`, tc => {
    const h = boot(tc)
    if (teardown === 'manager') h.mgr._destroying = true
    else if (teardown === 'entry') h.entry._destroying = true
    else if (teardown === 'session') h.s._destroying = true
    else h.mgr._sessions.delete('sess-1')
    h.s._isBusy = true
    assert.equal(busy(h.frames).length, 0)
    if (teardown === 'replaced') h.s.destroy()
  })
}
it('dispatch busy has the same principal policy projection as stream_start busy', tc => {
  const h = boot(tc)
  const client = principalClient()
  h.s._isBusy = true
  const dispatch = busy(h.frames)
  assert.equal(dispatch.length, 2)
  h.frames.length = 0
  h.s.emit('stream_start', { messageId: 'm1' })
  const stream = busy(h.frames)
  const project = frames => frames.map(f => frameForPrincipalBroadcast(client, f))
  // Principals use their dedicated journal, not ordinary broadcasts. Do not
  // widen that policy merely because the dispatch signal arrives earlier.
  assert.deepEqual(project(dispatch), [null, null])
  assert.deepEqual(project(dispatch), project(stream))
  assert.ok(dispatch.map(frameForBoundClient).every(Boolean), 'pairing-bound clients may receive the busy pair')
  assert.deepEqual(dispatch.map(frameForBoundClient), stream.map(frameForBoundClient))
  const other = principalClient({ principal: { constraints: { sessionIds: ['other'] } } })
  assert.deepEqual(dispatch.map(f => frameForPrincipalBroadcast(other, f)), [null, null])
})
