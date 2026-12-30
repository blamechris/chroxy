import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { EventEmitter } from 'events'
import { SessionManager } from '../src/session-manager.js'
import { ClaudeByokSession } from '../src/byok-session.js'
import { DockerByokSession } from '../src/docker-byok-session.js'
import { PushNotificationHandler } from '../src/server-cli/push-notification-handler.js'
import { addLogListener, removeLogListener, createLogger } from '../src/logger.js'

const tmpDir = mkdtempSync(join(tmpdir(), 'sm-byok-fwd-'))
after(() => rmSync(tmpDir, { recursive: true, force: true }))

let n = 0
function makeManager() {
  return new SessionManager({
    skipPreflight: true,
    maxSessions: 5,
    stateFilePath: join(tmpDir, `state-${++n}.json`),
  })
}

function wire(mgr, session, provider) {
  mgr._sessions.set('s1', { session, name: 'S1', cwd: '/tmp', provider })
  const frames = []
  mgr.on('session_event', (e) => frames.push(e))
  mgr._wireSessionEvents('s1', session)
  return frames
}

describe('BYOK MCP prompt refusals (#9771, #9769)', () => {
  const prompts = [
    { name: 'mcp__stub__summary' },
    { name: 'mcp__stub__review', arguments: [{ name: 'file', required: true }, { name: 'focus' }] },
  ]
  for (const [label, command, serverFails, expectedLevel] of [
    ['no-argument prompt with trailing text', '/mcp__stub__summary some text', false, 'warn'],
    ['missing required argument', '/mcp__stub__review focus=perf', false, 'warn'],
    ['bad argument syntax', '/mcp__stub__review file="unterminated', false, 'warn'],
    ['MCP server failure', '/mcp__stub__summary', true, 'error'],
  ]) {
    it(`${label}: logs once at ${expectedLevel} and leaves the session usable`, async () => {
      const mgr = makeManager()
      const session = new ClaudeByokSession({ cwd: tmpDir })
      const calls = []
      session._mcpFleet = {
        prompts,
        getPrompt: async (...args) => {
          calls.push(args)
          throw new Error('MCP server unreachable')
        },
      }
      session._processReady = true
      let streams = 0
      session._client = { messages: { stream: () => { streams += 1; throw new Error('unexpected model dispatch') } } }
      const frames = wire(mgr, session, 'byok')
      const pushes = []
      new PushNotificationHandler({
        sessionManager: mgr,
        pushManager: { hasConfiguredSinks: () => true, send: (...args) => pushes.push(args) },
        logger: createLogger('prompt-test-push'),
      }).start()
      const logs = []
      const listener = (entry) => logs.push(entry)
      addLogListener(listener)
      try {
        await session.sendMessage(command)
        const promptLogs = logs.filter((entry) => entry.message.includes('MCP prompt /mcp__stub__'))
        assert.equal(promptLogs.length, 1, 'manager and notification handler must not both log the refusal')
        assert.equal(promptLogs[0].level, expectedLevel)
        assert.equal(calls.length, serverFails ? 1 : 0, 'input errors must not reach MCP')
        assert.equal(streams, 0, 'a refused prompt must not reach the model')
        assert.equal(session.isRunning, false)
        const errors = frames.filter((frame) => frame.event === 'error')
        assert.equal(errors.length, 1, 'client still receives one error')
        assert.equal(pushes.length, 1, 'existing error notification is preserved')
        if (label.startsWith('no-argument')) assert.ok(errors[0].data.message.includes('takes no arguments'))
        // A corrected command with no trailing text still resolves as before.
        session._mcpFleet.getPrompt = async (name, args) => {
          assert.equal(name, 'mcp__stub__summary')
          assert.equal(args, undefined)
          return { messages: [{ role: 'user', content: { type: 'text', text: 'summary prompt' } }] }
        }
        assert.equal(await session._resolveMcpPromptToText(session._matchMcpPromptCommand('/mcp__stub__summary  \t')), 'summary prompt')
      } finally {
        removeLogListener(listener)
        session._mcpFleet = null
        mgr.destroyAll()
      }
    })
  }
})

// #8574: tool_start / tool_result are PROXIED events (recorded to history AND
// forwarded). A provider that also lists them in `customEvents` got a second
// listener from the transient loop, so every frame reached the client twice
// with distinct seq numbers.
describe('#8574 — a byok tool call reaches the client exactly once', () => {
  for (const [label, make] of [
    ['ClaudeByokSession', () => new ClaudeByokSession({ cwd: '/tmp' })],
    ['DockerByokSession', () => Object.create(DockerByokSession.prototype)],
  ]) {
    it(`${label}: one session_event per tool_start and per tool_result`, () => {
      const mgr = makeManager()
      const real = make()
      // DockerByokSession needs a container; only its class (customEvents) matters
      // to the wiring, so wire a plain emitter carrying that class.
      const session = real instanceof EventEmitter ? real : Object.assign(new EventEmitter(), { constructor: DockerByokSession })
      const frames = wire(mgr, session, 'byok')

      session.emit('tool_start', { messageId: 'm1', toolUseId: 't1', tool: 'Read', input: {} })
      session.emit('tool_result', { toolUseId: 't1', result: 'ok', truncated: false })

      assert.equal(frames.filter((f) => f.event === 'tool_start').length, 1, 'tool_start forwarded once')
      assert.equal(frames.filter((f) => f.event === 'tool_result').length, 1, 'tool_result forwarded once')
    })
  }

  it('still forwards the byok-only transient events (tool_input_delta, agent_event)', () => {
    const mgr = makeManager()
    const session = new ClaudeByokSession({ cwd: '/tmp' })
    const frames = wire(mgr, session, 'byok')
    session.emit('tool_input_delta', { toolUseId: 't1', partialJson: '{}' })
    session.emit('agent_event', { toolUseId: 't1', type: 'tool_start', payload: {} })
    assert.equal(frames.filter((f) => f.event === 'tool_input_delta').length, 1)
    assert.equal(frames.filter((f) => f.event === 'agent_event').length, 1)
  })

  // Regression pin only: this passes on the unfixed code too (the transient
  // listener never recorded history). The discriminating tests are the
  // forwarding-count ones above.
  it('regression pin (not discriminating): the one tool_start is recorded to history exactly once', () => {
    const mgr = makeManager()
    const session = new ClaudeByokSession({ cwd: '/tmp' })
    wire(mgr, session, 'byok')
    session.emit('tool_start', { messageId: 'm1', toolUseId: 't1', tool: 'Read', input: {} })
    const hist = mgr.getHistory('s1').filter((h) => h.type === 'tool_start' || h.messageType === 'tool_start')
    assert.equal(hist.length, 1, 'history holds a single tool_start entry')
  })

  // A third-party provider registered through registerProvider() is not covered
  // by the in-repo overlap guard, so the wiring defends itself: it drops the
  // overlap (and says so) instead of double-forwarding.
  it('an externally registered provider listing a proxied event in customEvents is not double-forwarded', () => {
    const mgr = makeManager()
    class Sloppy extends EventEmitter {
      static get customEvents() { return ['tool_start', 'tool_result', 'my_event'] }
    }
    const session = new Sloppy()
    const frames = wire(mgr, session, 'sloppy')
    session.emit('tool_start', { messageId: 'm1', toolUseId: 't1', tool: 'Read', input: {} })
    session.emit('my_event', { a: 1 })
    assert.equal(frames.filter((f) => f.event === 'tool_start').length, 1)
    assert.equal(frames.filter((f) => f.event === 'my_event').length, 1, 'non-overlapping custom events still forward')
  })
})
