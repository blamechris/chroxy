// Real persistence/provider plumbing for preview-daemon.test.sh. The caller
// supplies an isolated HOME/config root; no vendor CLI is ever started.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { once, EventEmitter } from 'node:events'
import { SessionManager } from '../../packages/server/src/session-manager.js'
import { registerAcpProviders } from '../../packages/server/src/acp-session.js'

export function serializedFixture(smoke, output) {
  const manager = new SessionManager({ stateFilePath: output, skipPreflight: true })
  const id = 'a'.repeat(32), now = Date.now()
  // Exercise every optional serializer branch, with inert launch contracts.
  const session = Object.assign(new EventEmitter(), {
    permissionMode: 'approve', model: null, resumeSessionId: null,
    conversationPersisted: true, _messageCounter: 7, _inputAttemptSeq: 2,
    _inputAttemptReservedThrough: 10, getCodexSandbox: () => 'workspace-write',
    getDecisionActivityState: () => ({ endedAt: 0 }),
    getQueuedFollowUps: () => [{ id: 'queued', text: 'follow up' }],
    getDisabledMcpServers: () => ['parked'], destroy() {},
  })
  manager._sessions.set(id, {
    session, cwd: smoke + '/fixture', provider: 'claude-sdk', name: 'Preview saved',
    nameOrigin: 'user', createdAt: now, permissionModeFallback: { effective: 'approve', saved: 'plan' },
    declaredStatus: { state: 'idle', summary: 'Saved', updatedAt: now, source: 'api' },
    metadata: { scheduledTaskId: 'preview-task' }, turnInFlight: true,
    cumulativeUsage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0,
      cacheCreationTokens: 0, costUsd: -0.01, turnsBilled: 1, costApproximate: true },
    billingByConversation: { preview: { source: null, billingClass: null, monthlyAmbiguous: false } },
  })
  manager._history.setHistory(id, [{ type: 'message', messageType: 'response', content: 'kept' }])
  manager._history.restoreSeqReservation(id, 100)
  manager._continuationSeeds.set(id, { seed: { text: 'Earlier turn', messagesIncluded: 1,
    messagesTotal: 1, bytes: 12, name: null, archivedAt: now }, claimed: true })
  const saved = manager._serializeSessionEntry(id, manager.getSession(id))
  manager._failedRestores.set('parked', { saved, error: Error('fixture'), failureId: 'fixture', acknowledged: true })
  manager.serializeState()
  manager.destroyAll()
}

// A stub HTTP daemon using the REAL SessionManager and the real keyless ACP
// smoke provider. Requests only drive fixture sessions and a scripted turn.
export async function serveSessions(cfg, track) {
  registerAcpProviders(cfg)
  const manager = new SessionManager({ stateFilePath: path.join(process.env.CHROXY_CONFIG_DIR, 'session-state.json'),
    defaultCwd: cfg.cwd, providerType: 'smoke-acp', skipPreflight: true,
    backgroundStopFollowup: false })
  manager.on('session_start_settled', ({ sessionId }) => {
    const child = manager.getSession(sessionId)?.session._child
    if (child) track(child.pid)
  })
  manager.restoreState()
  const server = http.createServer(async (req, res) => {
    try {
      let value = { status: 'ok' }
      if (req.url === '/create') value = { id: manager.createSession({ provider: 'smoke-acp', cwd: cfg.cwd }) }
      if (req.url === '/turn') {
        const entry = [...manager._sessions.values()][0]
        assert.equal(entry.provider, 'smoke-acp')
        const finished = once(entry.session, 'result', { signal: AbortSignal.timeout(10000) })
        await entry.session.sendMessage('Preview restart smoke')
        await finished
        manager.serializeState()
      }
      if (req.url === '/history') value = manager.getHistory([...manager._sessions.keys()][0])
      if (req.url === '/archive') {
        manager.destroySession([...manager._sessions.keys()][0])
        manager._sessionArchive.drainSync()
        value = manager._sessionArchive.list()
        assert.equal(value.length, 1)
      }
      if (req.url === '/restore') {
        const [archive] = manager._sessionArchive.list()
        value = await manager.restoreArchivedSession(archive.archiveId, 'new_thread')
        assert.equal(value.ok, true, JSON.stringify(value))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    } catch (error) {
      res.writeHead(500)
      res.end(String(error.stack))
    }
  }).listen(cfg.port, cfg.host)
  process.on('SIGTERM', async () => {
    const children = [...manager._sessions.values()].map(e => e.session._child).filter(Boolean)
    const exited = children.map(child => once(child, 'exit', { signal: AbortSignal.timeout(5000) }))
    manager.destroyAll()
    await Promise.all(exited)
    server.close(() => process.exit(0))
  })
}

if (process.argv[2] === 'fixture') serializedFixture(process.argv[3], process.argv[4])
