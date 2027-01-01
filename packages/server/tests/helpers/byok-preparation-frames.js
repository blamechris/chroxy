// Real BYOK → SessionManager → normalizer → wire, without opening a server.
// Shared by the server regression and dashboard's watching-client regression.
import { mkdtempSync, rmSync } from 'node:fs'
import { RM_RETRY } from '../test-helpers.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { ClaudeByokSession } from '../../src/byok-session.js'
import { SessionManager } from '../../src/session-manager.js'
import { setupForwarding } from '../../src/ws-forwarding.js'
import { EventNormalizer } from '../../src/event-normalizer.js'

export async function byokPreparationFrames({ secondSend = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'byok-prep-frames-'))
  const manager = new SessionManager({ skipPreflight: true, stateFilePath: join(dir, 'state.json') })
  const session = new ClaudeByokSession({ cwd: dir, skillsDir: dir, repoSkillsDir: null })
  // Teardown waits for context refreshes: they run git with cwd = dir, and
  // Windows cannot remove a directory in use as a process cwd.
  const contextReads = []
  const getSessionContext = manager.getSessionContext.bind(manager)
  manager.getSessionContext = (...args) => {
    const read = getSessionContext(...args)
    contextReads.push(read.catch(() => {}))
    return read
  }
  const normalizer = new EventNormalizer()
  const frames = []
  const events = []
  const expansion = Promise.withResolvers()
  const tick = () => new Promise(resolve => setImmediate(resolve))
  session._processReady = true
  session._client = { messages: { stream() { throw new Error('refused input must never dispatch') } } }
  session._matchMcpPromptCommand = () => ({ prefixedName: 'mcp__stub__slow' })
  session._resolveMcpPromptToText = () => expansion.promise
  manager._sessions.set('s1', { session, name: 'Test', cwd: dir, provider: 'claude-byok' })
  manager._wireSessionEvents('s1', session)
  manager.on('session_event', e => events.push(e.event))
  const preview = new EventEmitter()
  preview.closeSession = () => {}
  setupForwarding({ sessionManager: manager, normalizer, cliSession: null,
    permissionSessionMap: new Map(), questionSessionMap: new Map(), devPreview: preview,
    broadcast: msg => frames.push(msg), broadcastToSession: (id, msg) => frames.push(msg),
  })
  try {
    const pending = session.sendMessage('/mcp__stub__slow', undefined, { admitAtFlush: () => false })
    if (secondSend) await session.sendMessage('second input')
    await tick() // the error list reports busy while prompts/get is pending
    const pendingFrames = frames.length
    expansion.resolve('expanded')
    await pending
    await tick()
    return { frames, events, pendingFrames, isRunning: session.isRunning }
  } finally {
    expansion.resolve('expanded')
    await session.destroy()
    manager._sessions.clear()
    manager.destroyAll()
    normalizer.destroy()
    await Promise.all(contextReads)
    rmSync(dir, RM_RETRY)
  }
}
