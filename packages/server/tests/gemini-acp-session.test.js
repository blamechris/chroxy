import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { GeminiSession } from '../src/gemini-session.js'
import { GeminiAcpSession, setGeminiAcpSpawnOverrideForTest } from '../src/gemini-acp-session.js'
import { RESOLVED_BY } from '../src/permission-resolved-by.js'
import { getProvider, resolveProviderLabel, listProviders } from '../src/providers.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(__dirname, 'fixtures', 'fake-acp-agent.js')

describe('GeminiAcpSession and CHROXY_GEMINI_ACP opt-in', () => {
  let savedFlag

  beforeEach(() => {
    savedFlag = process.env.CHROXY_GEMINI_ACP
    delete process.env.CHROXY_GEMINI_ACP
  })

  afterEach(() => {
    setGeminiAcpSpawnOverrideForTest(null)
    if (savedFlag === undefined) delete process.env.CHROXY_GEMINI_ACP
    else process.env.CHROXY_GEMINI_ACP = savedFlag
  })

  it('defaults gemini to GeminiSession and swaps to GeminiAcpSession when CHROXY_GEMINI_ACP=1', () => {
    assert.equal(getProvider('gemini'), GeminiSession)
    assert.equal(resolveProviderLabel('gemini'), 'Google Gemini')

    for (const val of ['1', 'true', 'YES', 'on']) {
      process.env.CHROXY_GEMINI_ACP = val
      assert.equal(getProvider('gemini'), GeminiAcpSession)
      assert.equal(resolveProviderLabel('gemini'), 'Google Gemini (ACP)')
      const listed = listProviders().find((p) => p.name === 'gemini')
      assert.equal(listed.capabilities.permissions, true)
      assert.equal(listed.capabilities.inProcessPermissions, true)
      assert.equal(listed.capabilities.permissionFloor, false)
      assert.equal(listed.capabilities.autoPermissionMode, true)
      assert.equal(listed.capabilities.denyReason, false)
    }
  })

  it('enforces _spawnPreflight binary provenance gate (#8035), builds =-joined --model args, and delegates auth/dataDir to GeminiSession', () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-acp-'))
    let preflightCalls = 0
    try {
      const session = new GeminiAcpSession({
        cwd: tmpdir(),
        model: 'gemini-4-neon',
        skillsDir: sk,
        repoSkillsDir: null,
        spawnPreflight: () => {
          preflightCalls += 1
          return '/opt/verified/bin/gemini'
        },
      })
      const cfg = session._getSpawnConfig()
      assert.equal(preflightCalls, 1, '_getSpawnConfig must enforce _spawnPreflight via _gatedSpawnBinary')
      assert.equal(cfg.command, '/opt/verified/bin/gemini')
      assert.deepEqual(cfg.args, ['--acp', '--approval-mode=default', '--model=gemini-4-neon'])
      assert.equal(GeminiAcpSession.dataDir, GeminiSession.dataDir)
      assert.equal(GeminiAcpSession.apiKeyEnv, GeminiSession.apiKeyEnv)

      // Exposes persistent permission rule accessors (#6829 parity) and rejects stray between-turn permission RPCs
      assert.deepEqual(session.getPersistentPermissionRules(), [])
      session.setPersistentPermissionRules([{ tool: 'Edit', decision: 'allow' }])
      assert.equal(session.getPersistentPermissionRules().length, 1)

      session.destroy()
    } finally {
      rmSync(sk, { recursive: true, force: true })
    }
  })

  it('spawns with the approval mode pinned as ONE argv element, before any model flag', () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-acp-argv-'))
    try {
      for (const model of [undefined, 'gemini-4-neon']) {
        const session = new GeminiAcpSession({ cwd: tmpdir(), model, skillsDir: sk, repoSkillsDir: null, spawnPreflight: () => '/opt/verified/bin/gemini' })
        const { args } = session._getSpawnConfig()
        assert.ok(args.includes('--approval-mode=default'), 'a user\'s yolo default must not let the agent skip session/request_permission')
        assert.equal(args.includes('--approval-mode'), false, 'never a separate flag/value pair')
        assert.equal(args[0], '--acp')
        session.destroy()
      }
    } finally {
      rmSync(sk, { recursive: true, force: true })
    }
  })

  it('ignores _binaryPath / _acpArgs in session opts: production opts cannot bypass the binary gate', () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-acp-seam-'))
    try {
      let gated = 0
      const session = new GeminiAcpSession({
        cwd: tmpdir(),
        skillsDir: sk,
        repoSkillsDir: null,
        spawnPreflight: () => { gated += 1; return '/opt/verified/bin/gemini' },
        _binaryPath: '/tmp/not-gemini',
        _acpArgs: ['--yolo'],
      })
      const cfg = session._getSpawnConfig()
      assert.equal(gated, 1)
      assert.equal(cfg.command, '/opt/verified/bin/gemini')
      assert.deepEqual(cfg.args, ['--acp', '--approval-mode=default'])
      session.destroy()
    } finally {
      rmSync(sk, { recursive: true, force: true })
    }
  })

  it('fails closed on stray between-turn permission RPCs and forwards resolvedBy through respondToPermission', async () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-acp-perm-'))
    const session = new GeminiAcpSession({
      cwd: tmpdir(),
      skillsDir: sk,
      repoSkillsDir: null,
      resultTimeoutMs: 5000,
      permissionMode: 'approve',
    })
    setGeminiAcpSpawnOverrideForTest({ command: process.execPath, args: [FIXTURE] })
    try {
      // Between turns (!this._activeTurn), stray RPCs fail closed immediately.
      const stray = await session._handlePermissionRequest({
        params: {
          toolCall: { toolCallId: 'stray-1', kind: 'edit', locations: [{ path: 'README.md' }] },
          options: [{ optionId: 'allow-once', kind: 'allow_once' }],
        },
      })
      assert.deepEqual(stray, { outcome: { outcome: 'cancelled' } })

      await session.start()
      const resolvedEvents = []
      session.on('permission_resolved', (ev) => resolvedEvents.push(ev))
      session.on('permission_request', (req) => {
        session.respondToPermission(req.requestId, 'allow', undefined, undefined, 'session', RESOLVED_BY.user)
      })
      const done = new Promise((resolve) => session.once('result', resolve))
      await session.sendMessage('WITH_PERMISSION', [])
      await done

      assert.equal(resolvedEvents.length, 1)
      assert.deepEqual(resolvedEvents[0].resolvedBy, RESOLVED_BY.user)
    } finally {
      await session.destroy()
      rmSync(sk, { recursive: true, force: true })
    }
  })

  it('runs persistent multi-turn conversation and PermissionManager floor over ACP fixture', async () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-acp-rt-'))
    const session = new GeminiAcpSession({
      cwd: tmpdir(),
      skillsDir: sk,
      repoSkillsDir: null,
      resultTimeoutMs: 5000,
      permissionMode: 'auto',
    })
    setGeminiAcpSpawnOverrideForTest({ command: process.execPath, args: [FIXTURE] })
    try {
      await session.start()
      const pid = session._child.pid
      assert.ok(Number.isInteger(pid) && pid > 0)

      // Turn 1: normal reply
      const r1 = new Promise((resolve) => session.once('result', resolve))
      await session.sendMessage('hello', [])
      await r1

      // Turn 2 on SAME pid: protected .env file still prompts under auto mode
      const permReqs = []
      const deltas = []
      session.on('stream_delta', (d) => { if (!d.thinking) deltas.push(d.delta) })
      session.on('permission_request', (req) => {
        permReqs.push(req)
        session.respondToPermission(req.requestId, 'deny')
      })
      const r2 = new Promise((resolve) => session.once('result', resolve))
      await session.sendMessage('WITH_PROTECTED_PERMISSION', [])
      await r2

      assert.equal(session._child.pid, pid, 'persistent ACP child must stay alive across turns')
      assert.equal(permReqs.length, 1)
      assert.equal(permReqs[0].floored, true)
      assert.equal(deltas.join(''), 'PERMISSION_RESULT:reject-once')
    } finally {
      await session.destroy()
      rmSync(sk, { recursive: true, force: true })
    }
  })
})

describe('GeminiSession --resume id validation', () => {
  it('passes back only a plain token as --resume, never an agent-supplied value that could be read as anything else', () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-resume-'))
    const session = new GeminiSession({ cwd: tmpdir(), skillsDir: sk, repoSkillsDir: null })
    try {
      const resumeArgs = (id) => {
        session._processJsonlLine({ type: 'init', session_id: id }, { messageId: 'm', didStreamStart: false, didEmitResult: false })
        return session._buildArgs('q').filter((a) => a.startsWith('--resume'))
      }
      assert.deepEqual(resumeArgs('abc-123_x.y:z'), ['--resume=abc-123_x.y:z'])
      for (const bad of ['a b', 'a\nb', 'x;rm', '$(id)', 'a/b', 'é', 'a'.repeat(257)]) {
        // An invalid id is never stored, so the last valid one is what a later turn resumes.
        assert.deepEqual(resumeArgs(bad), ['--resume=abc-123_x.y:z'], `${JSON.stringify(bad.slice(0, 20))} must be ignored`)
      }
    } finally {
      session.destroy()
      rmSync(sk, { recursive: true, force: true })
    }
  })
})

describe('GeminiSession stream-json continuity and thought streaming', () => {
  it('captures session_id from init event, passes --resume=<id>, streams thought events, and reads stats fallback', () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-cli-up-'))
    const session = new GeminiSession({ cwd: tmpdir(), skillsDir: sk, repoSkillsDir: null })
    const events = []
    session.on('stream_start', (d) => events.push(['stream_start', d]))
    session.on('stream_delta', (d) => events.push(['stream_delta', d]))
    session.on('stream_end', (d) => events.push(['stream_end', d]))
    session.on('result', (d) => events.push(['result', d]))

    try {
      const ctx = { messageId: 'm1', didStreamStart: false, didEmitResult: false }
      session._processJsonlLine({ type: 'init', session_id: 'gem-sess-42' }, ctx)
      session._processJsonlLine({ type: 'thought', content: 'Checking repo' }, ctx)
      session._processJsonlLine({ type: 'message', role: 'assistant', content: 'Done', delta: true }, ctx)
      session._processJsonlLine({ type: 'result', status: 'success', stats: { input_tokens: 55, output_tokens: 12 } }, ctx)

      assert.ok(events.some(([t, d]) => t === 'stream_start' && d.thinking === true))
      assert.ok(events.some(([t, d]) => t === 'stream_delta' && d.thinking === true && d.delta === 'Checking repo'))
      assert.ok(events.some(([t, d]) => t === 'stream_end' && d.thinking === true))
      const res = events.find(([t]) => t === 'result')[1]
      assert.equal(res.sessionId, 'gem-sess-42')
      assert.deepEqual(res.usage, { input_tokens: 55, output_tokens: 12 })

      // Subsequent turn passes =-joined --resume=<session_id>
      const args = session._buildArgs('next question')
      assert.ok(args.includes('--resume=gem-sess-42'))
    } finally {
      session.destroy()
      rmSync(sk, { recursive: true, force: true })
    }
  })
})
