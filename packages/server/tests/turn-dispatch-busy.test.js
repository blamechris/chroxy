import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { ClaudeByokSession } from '../src/byok-session.js'
import { BaseSession } from '../src/base-session.js'
import { SessionManager } from '../src/session-manager.js'
import { setupForwarding } from '../src/ws-forwarding.js'
import { EventNormalizer } from '../src/event-normalizer.js'
import { frameForPrincipalBroadcast } from '../src/principal-policy.js'
import { frameForBoundClient } from '../src/outgoing-policy.js'
import { principalClient } from './principal-test-helpers.js'
import { RM_RETRY } from './test-helpers.js'

function boot(tc, Session = BaseSession) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-busy-'))
  const mgr = new SessionManager({ skipPreflight: true, stateFilePath: join(dir, 'state.json') })
  const s = new Session({ cwd: dir, skillsDir: dir, repoSkillsDir: null })
  // A result refreshes session context, which runs git with cwd = dir. Windows
  // cannot remove a directory that a running process uses as its cwd, so the
  // teardown waits for those reads instead of racing them.
  const contextReads = []
  const getSessionContext = mgr.getSessionContext.bind(mgr)
  mgr.getSessionContext = (...args) => {
    const read = getSessionContext(...args)
    contextReads.push(read.catch(() => {}))
    return read
  }
  if (Session === BaseSession) s.destroy = () => { s._destroyPendingBackgroundShells(); s.removeAllListeners() }
  const entry = { session: s, name: 'Test', cwd: dir, provider: 'codex', _bootRestoring: true }
  mgr._sessions.set('sess-1', entry)
  mgr._wireSessionEvents('sess-1', s)
  const frames = []
  const events = []
  mgr.on('session_event', ({ event }) => events.push(event))
  const normalizer = new EventNormalizer()
  setupForwarding({ sessionManager: mgr, normalizer, cliSession: null,
    permissionSessionMap: new Map(), questionSessionMap: new Map(), devPreview: Object.assign(new EventEmitter(), { closeSession: () => {} }),
    broadcast: msg => frames.push(msg), broadcastToSession: (sessionId, msg) => frames.push({ sessionId, ...msg }),
  })
  tc.after(async () => {
    mgr.destroyAll()
    normalizer.destroy()
    await Promise.all(contextReads)
    rmSync(dir, RM_RETRY)
  })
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
    assert.deepEqual(h.events, ['turn_state', 'turn_state', end], 'dispatch precedes the terminal event on the same path')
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

const tick = () => new Promise(resolve => setImmediate(resolve))
it('BYOK preparation refusal refreshes the true idle state for every watching client', async tc => {
  const h = boot(tc, ClaudeByokSession)
  h.s._processReady = true
  h.s._client = {}
  h.s._matchMcpPromptCommand = () => ({ prefixedName: 'mcp__stub__test' })
  h.s._resolveMcpPromptToText = async () => 'expanded'
  const admissions = []
  await h.s.sendMessage('/mcp__stub__test', undefined, {
    admitAtFlush: () => false, onInputAdmission: a => admissions.push(a),
  })
  await tick()
  assert.equal(h.s._isBusy, false)
  assert.equal(admissions.at(-1).status, 'rejected')
  const lists = h.frames.filter(f => f.type === 'session_list')
  assert.equal(lists.length, 1, 'silent busy clear must publish idle')
  assert.equal(lists[0].sessions.find(s => s.sessionId === 'sess-1').isBusy, false)
  assert.deepEqual(h.events, ['turn_state', 'turn_state'])
})

for (const end of ['result', 'stopped', 'error']) {
  for (const clearFirst of [false, true]) {
    it(`${end} (busy clear first=${clearFirst}) has byte-identical frames with and without dispatch`, async tc => {
      const run = async dispatch => {
        const h = boot(tc)
        h.s._isBusy = true
        h.frames.length = 0
        if (!dispatch) {
          // Control: legacy terminal forwarding with no outstanding dispatch edge.
          // The prior end settles that edge; discard its frames and queued list.
          h.s.emit('error', { message: 'prior' })
          await tick()
          h.frames.length = 0
        }
        if (clearFirst) h.s._isBusy = false
        h.s.emit(end, end === 'error' ? { message: 'failed', timestamp: 123 } : {})
        if (!clearFirst) h.s._isBusy = false
        await tick()
        return h.frames.map(f => f.type === 'session_list'
          ? { type: f.type, sessions: f.sessions.map(({ sessionId, isBusy }) => ({ sessionId, isBusy })) }
          : f)
      }
      assert.deepEqual(await run(true), await run(false))
    })
  }
}

for (const teardown of ['manager', 'entry', 'session', 'replaced']) {
  it(`silent busy clear does not forward during ${teardown} teardown`, async tc => {
    const h = boot(tc)
    h.s._isBusy = true
    h.frames.length = 0
    if (teardown === 'manager') h.mgr._destroying = true
    else if (teardown === 'entry') h.entry._destroying = true
    else if (teardown === 'session') h.s._destroying = true
    else h.mgr._sessions.delete('sess-1')
    h.s._isBusy = false
    await tick()
    assert.equal(h.frames.length, 0)
    if (teardown === 'replaced') h.s.destroy()
  })
}

it('a silent clear queued before removal does not publish after teardown', async tc => {
  const h = boot(tc)
  h.s._isBusy = true
  h.frames.length = 0
  h.s._isBusy = false
  h.mgr._sessions.delete('sess-1')
  await tick()
  assert.equal(h.frames.length, 0)
  h.s.destroy()
})

// D1 (D5 control): an unrelated error must not consume the silent exit refresh.
for (const secondSend of [false, true]) {
  it(`pending BYOK preparation refusal publishes idle after nonterminal error=${secondSend}`, async () => {
    const { byokPreparationFrames } = await import('./helpers/byok-preparation-frames.js')
    const h = await byokPreparationFrames({ secondSend })
    assert.equal(h.isRunning, false)
    const lists = h.frames.filter(f => f.type === 'session_list')
    assert.equal(lists.length, secondSend ? 2 : 1)
    if (secondSend) {
      assert.equal(lists[0].sessions[0].isBusy, true, 'nonterminal Already processing error cannot end preparation')
      assert.equal(h.events.filter(e => e === 'error').length, 1)
    }
    assert.equal(lists.at(-1).sessions[0].isBusy, false, 'silent refusal must refresh watching clients to idle')
    assert.equal(h.frames.slice(h.pendingFrames).filter(f => f.type === 'session_list').length, 1)
  })
}
