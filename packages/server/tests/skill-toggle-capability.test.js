import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getProvider, getRegisteredProviderNames } from '../src/providers.js'
import { ClaudeByokSession } from '../src/byok-session.js'
import { CliSession } from '../src/cli-session.js'
import { settingsHandlers } from '../src/handlers/settings-handlers.js'
import { createSpy, nsCtx } from './test-helpers.js'

// #9826 — the Skills panel gates its checkboxes on the ADVERTISED
// `capabilities.skillToggle`; the WS handler gates the toggle on
// `supportsRuntimeSkillToggle()`. They were two sources and disagreed for the
// BYOK family (advertised true, refused false). One source now: the class's
// advertised capability.

const __sandboxConfigDir = process.env.CHROXY_CONFIG_DIR

function fakeStream(text) {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text } }
    },
    async finalMessage() {
      return {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }
    },
  }
}

function makeCtx(sessions) {
  const sent = []
  const sessionBroadcasts = []
  return nsCtx({
    send: createSpy((_ws, msg) => {
      sent.push(msg)
      if (_ws && typeof _ws.send === 'function') _ws.send(JSON.stringify(msg))
    }),
    broadcast: createSpy(() => {}),
    broadcastToSession: createSpy((sessionId, msg) => { sessionBroadcasts.push({ sessionId, msg }) }),
    sessionManager: { getSession: createSpy((id) => sessions.get(id)) },
    permissionSessionMap: new Map(),
    permissionAudit: null,
    pendingPermissions: new Map(),
    permissions: null,
    _sent: sent,
    _sessionBroadcasts: sessionBroadcasts,
  })
}

function makeWs() {
  const messages = []
  return {
    readyState: 1,
    send: createSpy((raw) => { messages.push(JSON.parse(raw)) }),
    _messages: messages,
  }
}

describe('skill toggle: advertised capability and daemon gate are one source (#9826)', () => {
  it('every registered provider class agrees with its advertised skillToggle', () => {
    const names = getRegisteredProviderNames()
    assert.ok(names.length > 0, 'the registry must enumerate at least one provider')
    const classes = new Map()
    for (const name of names) classes.set(name, getProvider(name))
    assert.ok(classes.size > 0, 'the derived class list must be non-empty')

    const disagreements = []
    let advertisingTrue = 0
    for (const [name, Cls] of classes) {
      const advertised = Cls.capabilities?.skillToggle === true
      if (advertised) advertisingTrue += 1
      // Read the gate off the class without constructing a session (some
      // providers need binaries or credentials to construct).
      const instance = Object.create(Cls.prototype)
      const accepts = instance.supportsRuntimeSkillToggle()
      if (accepts !== advertised) disagreements.push(`${name}: advertised=${advertised} gate=${accepts}`)
    }
    assert.deepEqual(disagreements, [], 'advertised skillToggle and supportsRuntimeSkillToggle() must agree')
    assert.ok(advertisingTrue > 0, 'at least the SDK and BYOK providers advertise skillToggle')
  })

  it('a provider that advertises false refuses and one that advertises true accepts', () => {
    const cli = Object.create(CliSession.prototype)
    assert.equal(CliSession.capabilities.skillToggle === true, false)
    assert.equal(cli.supportsRuntimeSkillToggle(), false)
    const byok = Object.create(ClaudeByokSession.prototype)
    assert.equal(ClaudeByokSession.capabilities.skillToggle, true)
    assert.equal(byok.supportsRuntimeSkillToggle(), true)
  })
})

describe('skill toggle on a BYOK session (#9826)', () => {
  let tmpHome
  let skillsDir
  let originalHome
  let originalApiKey

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'chroxy-skill-toggle-9826-'))
    skillsDir = join(tmpHome, 'skills')
    originalHome = process.env.HOME
    originalApiKey = process.env.ANTHROPIC_API_KEY
    process.env.HOME = tmpHome
    process.env.CHROXY_CONFIG_DIR = join(tmpHome, '.chroxy')
    process.env.ANTHROPIC_API_KEY = ['sk', 'ant', 'fixture'].join('-')
  })

  afterEach(() => {
    if (originalHome) process.env.HOME = originalHome
    else delete process.env.HOME
    process.env.CHROXY_CONFIG_DIR = __sandboxConfigDir
    if (originalApiKey) process.env.ANTHROPIC_API_KEY = originalApiKey
    else delete process.env.ANTHROPIC_API_KEY
    rmSync(tmpHome, { recursive: true, force: true })
  })

  async function makeSession() {
    // `activation: manual` skills stay off until toggled.
    mkdirSync(skillsDir, { recursive: true })
    writeFileSync(
      join(skillsDir, 'toggled-skill.md'),
      '---\nactivation: manual\n---\n\nTOGGLED_SKILL_MARKER_9826 body\n',
    )
    const session = new ClaudeByokSession({ cwd: tmpHome, skillsDir, repoSkillsDir: null })
    const systems = []
    session._client = {
      messages: {
        stream: ({ system }) => {
          systems.push(system || '')
          return fakeStream('ok')
        },
      },
    }
    await session.start()
    return { session, systems }
  }

  it('activating a manual skill puts it in the NEXT turn system prompt; deactivating removes it', async () => {
    const { session, systems } = await makeSession()
    await session.sendMessage('one')
    assert.equal(systems.length, 1)
    assert.ok(!systems[0].includes('TOGGLED_SKILL_MARKER_9826'), 'manual skill is off by default')

    assert.equal(session.activateSkill('toggled-skill'), true)
    await session.sendMessage('two')
    assert.equal(systems.length, 2)
    assert.ok(systems[1].includes('TOGGLED_SKILL_MARKER_9826'), 'activated skill reaches the next turn system prompt')

    assert.equal(session.deactivateSkill('toggled-skill'), true)
    await session.sendMessage('three')
    assert.equal(systems.length, 3)
    assert.ok(!systems[2].includes('TOGGLED_SKILL_MARKER_9826'), 'deactivated skill leaves the next turn system prompt')
    await session.destroy()
  })

  it('the handler accepts a toggle on a BYOK session', async () => {
    const { session } = await makeSession()
    const sessions = new Map([['s1', { session, name: 'S', cwd: tmpHome, provider: 'claude-byok' }]])
    const ctx = makeCtx(sessions)
    const ws = makeWs()

    settingsHandlers.skill_activate(ws, { id: 'c1', activeSessionId: 's1' }, { skillName: 'toggled-skill' }, ctx)

    assert.equal(ws._messages.find(m => m.code === 'SKILL_TOGGLE_UNSUPPORTED'), undefined)
    assert.equal(ctx._sessionBroadcasts.length, 1)
    assert.equal(ctx._sessionBroadcasts[0].msg.type, 'skill_activated')
    assert.deepEqual(session.getActiveManualSkills(), ['toggled-skill'])

    settingsHandlers.skill_deactivate(ws, { id: 'c1', activeSessionId: 's1' }, { skillName: 'toggled-skill' }, ctx)
    assert.equal(ctx._sessionBroadcasts[1].msg.type, 'skill_deactivated')
    assert.deepEqual(session.getActiveManualSkills(), [])
    await session.destroy()
  })

  it('the handler still refuses on a provider that advertises skillToggle false', () => {
    const session = new CliSession({ cwd: tmpHome, skillsDir: tmpHome, repoSkillsDir: null })
    const calls = []
    session.activateSkill = (n) => { calls.push(n); return true }
    const sessions = new Map([['s1', { session, name: 'S', cwd: tmpHome, provider: 'claude-cli' }]])
    const ctx = makeCtx(sessions)
    const ws = makeWs()

    settingsHandlers.skill_activate(ws, { id: 'c1', activeSessionId: 's1' }, { skillName: 'x', requestId: 'r1' }, ctx)

    assert.deepEqual(calls, [], 'activateSkill must not run when the provider advertises false')
    const err = ws._messages.find(m => m.code === 'SKILL_TOGGLE_UNSUPPORTED')
    assert.ok(err, 'SKILL_TOGGLE_UNSUPPORTED sent')
    assert.equal(err.requestId, 'r1', 'the refusal echoes the request id so a client can pair it to the skill')
    assert.equal(ctx._sessionBroadcasts.length, 0)
  })
})
