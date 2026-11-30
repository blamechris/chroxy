import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { GeminiSession } from '../src/gemini-session.js'
import { GeminiAcpSession } from '../src/gemini-acp-session.js'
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
      assert.equal(listed.capabilities.permissionFloor, true)
    }
  })

  it('builds =-joined --model args and delegates auth/dataDir to GeminiSession', () => {
    const sk = mkdtempSync(join(tmpdir(), 'chroxy-gemini-acp-'))
    try {
      const session = new GeminiAcpSession({ cwd: tmpdir(), model: 'gemini-4-neon', skillsDir: sk, repoSkillsDir: null })
      const cfg = session._getSpawnConfig()
      assert.deepEqual(cfg.args, ['--acp', '--model=gemini-4-neon'])
      assert.equal(GeminiAcpSession.dataDir, GeminiSession.dataDir)
      assert.equal(GeminiAcpSession.apiKeyEnv, GeminiSession.apiKeyEnv)
      session.destroy()
    } finally {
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
      _binaryPath: process.execPath,
      _acpArgs: [FIXTURE],
    })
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
