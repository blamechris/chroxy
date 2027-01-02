import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { BaseSession } from '../src/base-session.js'
import { SessionManager } from '../src/session-manager.js'
import { registerProvider } from '../src/providers.js'
import { declareUnknownCustomization } from './helpers/provider-customization.js'
import { PrincipalJournal } from '../src/principal-journal.js'
import { WsServer } from '../src/ws-server.js'
import { collectSessionsSnapshot } from '../src/principal-sessions-snapshot.js'
import { collectPendingPermissions } from '../src/principal-pending-permissions.js'
import { frameForPrincipal, principalPolicyOptsFromCtx } from '../src/principal-policy.js'
import { principalClient } from './principal-test-helpers.js'
import { tempPrincipalDir, testPrincipalStore, insertPrincipal } from './helpers/principal-store-fixture.js'

class NameProvider extends BaseSession {
  static get capabilities() { return { resume: true } }
  start() {}
  sendMessage() {}
  interrupt() {}
  destroy() { this._destroyPendingBackgroundShells(); this.removeAllListeners() }
}
declareUnknownCustomization(NameProvider)
registerProvider('test-principal-names', NameProvider)
const cleanup = []
afterEach(() => { while (cleanup.length) cleanup.pop()() })

function fixture() {
  const d = tempPrincipalDir()
  cleanup.push(d.cleanup)
  const stateFilePath = join(d.dir, 'sessions.json')
  const manager = new SessionManager({ skipPreflight: true, stateFilePath, sessionNaming: 'legacy' })
  cleanup.push(() => manager.destroyAll())
  const id = manager.createSession({ cwd: d.dir, provider: 'test-principal-names' })
  const entry = manager.getSession(id)
  const client = principalClient({ principal: { constraints: { sessionIds: [id] }, scope: 'observe', tier: 'observe' } })
  const opts = principalPolicyOptsFromCtx({ sessions: { sessionManager: manager } })
  const snapshot = () => collectSessionsSnapshot({ sessionIds: [id], sessionManager: manager, evaluatorPending: () => false }).sessions[0]
  return { d, stateFilePath, manager, id, entry, client, opts, snapshot }
}

describe('principal session names', () => {
  it('a newly generated default name has non-prompt provenance and shows', () => {
    const f = fixture()
    assert.equal(f.snapshot().name, f.entry.name)
  })

  it('prompt-derived names are neutral in the collector and outgoing roster, while a chosen name shows', () => {
    const f = fixture()
    f.manager.recordUserInput(f.id, 'Synthetic first prompt')
    assert.equal(f.entry.nameOrigin, 'prompt')
    assert.equal(f.snapshot().name, 'Session')
    const frame = () => frameForPrincipal(f.client, { type: 'principal_sessions_snapshot_result', sessions: [{ ...f.snapshot(), name: f.entry.name }] }, f.opts)
    assert.equal(frame().sessions[0].name, 'Session')
    f.manager.renameSession(f.id, 'Release work')
    assert.equal(f.snapshot().name, 'Release work')
    assert.equal(frame().sessions[0].name, 'Release work')
  })

  it('declared task and takeover names show to agents', () => {
    const f = fixture()
    const id = f.manager.createSession({ cwd: f.d.dir, provider: 'test-principal-names', name: 'Release work', nameOrigin: 'declared' })
    assert.equal(collectSessionsSnapshot({ sessionIds: [id], sessionManager: f.manager, evaluatorPending: () => false }).sessions[0].name, 'Release work')
  })

  it('a supplied name without provenance stays hidden', () => {
    const f = fixture()
    const id = f.manager.createSession({ cwd: f.d.dir, provider: 'test-principal-names', name: 'Synthetic prompt title' })
    assert.equal(collectSessionsSnapshot({ sessionIds: [id], sessionManager: f.manager, evaluatorPending: () => false }).sessions[0].name, 'Session')
  })

  it('a prompt-named successor stays hidden', () => {
    const f = fixture()
    f.manager.recordUserInput(f.id, 'Synthetic first prompt')
    const id = f.manager.createSession({ cwd: f.d.dir, provider: 'test-principal-names', successorOf: { name: f.entry.name, cwd: f.d.dir } })
    assert.equal(f.manager.getSession(id).name, 'Synthetic first prompt (continued)')
    assert.equal(collectSessionsSnapshot({ sessionIds: [id], sessionManager: f.manager, evaluatorPending: () => false }).sessions[0].name, 'Session')
  })

  it('project names show and missing or unrecognized provenance is neutral', () => {
    const f = fixture()
    f.entry.name = 'Project 42'
    f.entry.nameOrigin = 'project'
    assert.equal(f.snapshot().name, 'Project 42')
    for (const origin of [undefined, null, 'future']) {
      f.entry.nameOrigin = origin
      assert.equal(f.snapshot().name, 'Session')
    }
  })

  it('reuses persisted nameOrigin through real restore; old state loads with a neutral name', () => {
    const f = fixture()
    f.manager.recordUserInput(f.id, 'Synthetic first prompt')
    f.manager.serializeState()
    const doc = JSON.parse(readFileSync(f.stateFilePath, 'utf8'))
    assert.equal(doc.sessions[0].nameOrigin, 'prompt')
    const restore = (label) => {
      const path = join(f.d.dir, `${label}.json`)
      writeFileSync(path, JSON.stringify(doc))
      const manager = new SessionManager({ skipPreflight: true, stateFilePath: path })
      cleanup.push(() => manager.destroyAll())
      manager.restoreState()
      return collectSessionsSnapshot({ sessionIds: [f.id], sessionManager: manager, evaluatorPending: () => false }).sessions[0]
    }
    assert.equal(restore('prompt').name, 'Session')
    delete doc.sessions[0].nameOrigin
    assert.equal(restore('legacy').name, 'Session')
    doc.sessions[0].nameOrigin = 'explicit'
    doc.sessions[0].name = 'Chosen name'
    assert.equal(restore('explicit').name, 'Chosen name')
    doc.sessions[0].nameOrigin = 'declared'
    assert.equal(restore('declared').name, 'Chosen name')
    doc.sessions[0].nameOrigin = 'future'
    assert.equal(restore('unknown').name, 'Session')
  })

  it('journal recording, pages and replay frames use the current neutral or chosen session name', () => {
    const f = fixture()
    const store = testPrincipalStore(f.d.path)
    insertPrincipal(store, { scope: 'observe', constraints: { sessionIds: [f.id] } })
    const journal = new PrincipalJournal({ dir: join(f.d.dir, 'journal') })
    const server = new WsServer({ sessionManager: f.manager, principalStore: store, principalJournal: journal })
    cleanup.push(() => server.close())
    f.manager.recordUserInput(f.id, 'Synthetic first prompt')
    journal.record({ type: 'session_switched', sessionId: f.id, name: f.entry.name })
    const events = journal.readFrom(f.id, 0, 50, undefined, 'pr-1').events
    assert.equal(events[0].data.name, 'Session')
    const oldData = { name: 'Saved synthetic prompt', sessionName: 'Saved synthetic prompt' }
    const event = () => frameForPrincipal(f.client, { type: 'principal_event', sessionId: f.id, eventType: 'session_switched', data: oldData, replay: true }, f.opts)
    const page = () => frameForPrincipal(f.client, { type: 'principal_events_page', sessionId: f.id, events: [{ eventType: 'session_switched', data: oldData }] }, f.opts)
    assert.equal(event().data.name, 'Session')
    assert.equal(page().events[0].data.sessionName, 'Session')
    f.manager.renameSession(f.id, 'Chosen name')
    assert.equal(event().data.name, 'Chosen name')
    assert.equal(page().events[0].data.sessionName, 'Chosen name')
    assert.equal(oldData.name, 'Saved synthetic prompt')
  })

  it('pending prompts carry no session-name metadata', () => {
    const f = fixture()
    f.manager.recordUserInput(f.id, 'Synthetic first prompt')
    const pending = new Map([['r', { data: { tool: 'Read', floored: false, description: 'Read file', name: f.entry.name, sessionName: f.entry.name } }]])
    const snapshot = collectPendingPermissions({ sessionIds: [f.id], sessionManager: f.manager, pendingPermissions: pending, permissionSessionMap: new Map([['r', f.id]]) })
    const frame = frameForPrincipal(f.client, { type: 'principal_pending_permissions_result', permissions: snapshot.permissions.map((r) => ({ ...r, name: f.entry.name, sessionName: f.entry.name })) }, f.opts)
    assert.equal(JSON.stringify(frame).includes('Synthetic first prompt'), false)
  })
})
