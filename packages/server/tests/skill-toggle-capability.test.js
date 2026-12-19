import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BaseSession } from '../src/base-session.js'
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

// The expectation is WRITTEN BY HAND, per class. It is deliberately not derived
// from the code under test: `supportsRuntimeSkillToggle()` reads the advertised
// capability, so comparing the two would stay green if a subclass dropped its
// parent's capabilities spread. A new session class fails the discovery check
// below until someone decides here whether it can honour a toggle on the next turn.
const EXPECTED_SKILL_TOGGLE = {
  // Rebuild the system prompt on every turn from _buildSystemPrompt(): true.
  SdkSession: true,
  DockerSdkSession: true,
  ClaudeByokSession: true,
  DockerByokSession: true,
  DeepSeekSession: true,
  OllamaSession: true,
  GeminiByokSession: true,
  AnthropicCompatibleSession: true,
  OpenAiCompatibleSession: true,
  // Snapshot the skills text at session start (or have no system prompt): false.
  BaseSession: false,
  JsonlSubprocessSession: false,
  CliSession: false,
  DockerSession: false,
  ClaudeTuiSession: false,
  ClaudeChannelSession: false,
  CodexSession: false,
  CodexAppServerSession: false,
  GeminiSession: false,
  GeminiAcpSession: false,
  AcpSession: false,
  UserShellSession: false,
}

// Minimal fixture configs for classes that only a factory makes. A factory
// found in a session module with no fixture here fails the test loudly.
const FACTORY_FIXTURES = {
  createAnthropicCompatibleSessionClass: { id: 'fixture-anthropic', baseUrl: 'http://127.0.0.1:1', defaultModel: 'fixture-model' },
  createOpenAiCompatibleSessionClass: { id: 'fixture-openai', baseUrl: 'http://127.0.0.1:1', defaultModel: 'fixture-model' },
  createAcpSessionClass: { id: 'fixture-acp', command: 'fixture-agent' },
}

function walkSessionFiles(dir) {
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) out.push(...walkSessionFiles(full))
    else if (ent.isFile() && ent.name.endsWith('-session.js')) out.push(full)
  }
  return out.sort()
}

async function discoverSessionClasses() {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const found = new Map()
  const isSession = (v) => typeof v === 'function' && (v === BaseSession || v.prototype instanceof BaseSession)
  for (const file of walkSessionFiles(srcDir)) {
    const mod = await import(pathToFileURL(file).href)
    for (const [exportName, value] of Object.entries(mod)) {
      if (isSession(value)) {
        found.set(value.name, value)
      } else if (typeof value === 'function' && /^create\w*SessionClass$/.test(exportName)) {
        const fixture = FACTORY_FIXTURES[exportName]
        assert.ok(fixture, `${basename(file)} exports factory ${exportName}: add a fixture config to FACTORY_FIXTURES`)
        const made = value(fixture)
        assert.ok(isSession(made), `${exportName} must return a BaseSession subclass`)
        found.set(made.name, made)
      }
    }
  }
  return found
}

describe('skill toggle: advertised capability and daemon gate (#9826)', () => {
  it('every session class is decided in the table, both directions', async () => {
    const found = await discoverSessionClasses()
    assert.ok(found.size > 0, 'discovery must find session classes')
    const discovered = [...found.keys()].sort()
    const expected = Object.keys(EXPECTED_SKILL_TOGGLE).sort()
    assert.deepEqual(
      discovered.filter((n) => !expected.includes(n)),
      [],
      'a session class is not in EXPECTED_SKILL_TOGGLE: decide whether it can honour a toggle next turn',
    )
    assert.deepEqual(
      expected.filter((n) => !discovered.includes(n)),
      [],
      'EXPECTED_SKILL_TOGGLE lists a class that was not discovered',
    )
  })

  it('advertised skillToggle and supportsRuntimeSkillToggle() both equal the table, per class', async () => {
    const found = await discoverSessionClasses()
    assert.ok(found.size > 0, 'discovery must find session classes')
    const wrong = []
    for (const [name, Cls] of found) {
      const want = EXPECTED_SKILL_TOGGLE[name]
      if (typeof want !== 'boolean') continue // reported by the roster test
      const advertised = Cls.capabilities?.skillToggle === true
      // Read the gate off the class without constructing a session (some
      // providers need binaries or credentials to construct).
      const gate = Object.create(Cls.prototype).supportsRuntimeSkillToggle()
      if (advertised !== want || gate !== want) wrong.push(`${name}: want=${want} advertised=${advertised} gate=${gate}`)
    }
    assert.deepEqual(wrong, [], 'skill toggle capability/gate disagree with the hand-written table')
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
