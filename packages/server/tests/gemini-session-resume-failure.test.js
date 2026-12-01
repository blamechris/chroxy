import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GeminiSession } from '../src/gemini-session.js'

// A fake `gemini` that is a local node script (never the real CLI). It is run the way the other
// Gemini tests run theirs: the binary is `process.execPath` and the script path is the first
// argument, so nothing depends on a shebang, an executable bit or a `.cmd` shim (none of which
// a Windows runner honours for a bare script). It logs its argv, and acts
// on a `MODE:` marker in the prompt:
//   NOINIT_FAIL  exits 3 right away without ever sending `init` (the CLI refused the id)
//   INIT_FAIL    sends `init` with the id it was given plus a message, then exits 1 (a 429)
//   GATED_FAIL   like NOINIT_FAIL, but only once a gate file exists (so a Stop can be armed first)
//   OK           init, a result, exit 0
const FAKE = (dir) => `const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(join(dir, 'argv.log'))}, JSON.stringify(args) + '\\n')
const prompt = (args.find((a) => a.startsWith('--prompt=')) || '')
const resume = (args.find((a) => a.startsWith('--resume=')) || '').slice('--resume='.length)
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
if (prompt.includes('MODE:NOINIT_FAIL')) { process.stderr.write('Error resuming session\\n'); process.exit(3) }
if (prompt.includes('MODE:INIT_FAIL')) {
  out({ type: 'init', session_id: resume || 'fresh-session' })
  out({ type: 'message', role: 'assistant', content: 'partial', delta: true })
  process.stderr.write('429 quota exceeded\\n')
  process.exit(1)
}
if (prompt.includes('MODE:GATED_FAIL')) {
  const wait = () => { if (fs.existsSync(${JSON.stringify(join(dir, 'gate'))})) process.exit(1); else setTimeout(wait, 10) }
  wait()
} else {
  out({ type: 'init', session_id: resume || 'fresh-session' })
  out({ type: 'result', status: 'success', stats: { input_tokens: 1, output_tokens: 1 } })
}
`

describe('GeminiSession --resume after a failed resumed turn', () => {
  const cleanups = []
  afterEach(() => { while (cleanups.length) cleanups.pop()() })

  const makeSession = () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-gemini-resume-fail-'))
    const script = join(dir, 'gemini-fake.cjs')
    writeFileSync(script, FAKE(dir))
    // The real `_buildArgs` (it owns the --resume logic), run by node against the fake script.
    class FakeCliGemini extends GeminiSession {
      _buildArgs(text) { return [script, ...super._buildArgs(text)] }
    }
    const session = new FakeCliGemini({ cwd: dir, skillsDir: dir, repoSkillsDir: null, spawnPreflight: () => process.execPath })
    session._processReady = true // start() would demand credentials; no real CLI is involved
    const events = { error: [], result: [], stopped: [] }
    for (const name of Object.keys(events)) session.on(name, (e) => events[name].push(e))
    cleanups.push(() => { session.destroy(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
    // The resume argument each spawned turn actually received, from the fake CLI's own log.
    const spawns = () => (existsSync(join(dir, 'argv.log'))
      ? readFileSync(join(dir, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).find((a) => a.startsWith('--resume=')) ?? null)
      : [])
    return { session, dir, events, spawns }
  }
  const once = (s, event) => new Promise((resolve) => s.once(event, resolve))

  it('a resumed turn that exits non-zero without init forgets the id: one error, one result, later turns spawn without --resume', async () => {
    const { session, events, spawns } = makeSession()
    session._resumeSessionId = 'bad-session'
    const first = once(session, 'result')
    await session.sendMessage('MODE:NOINIT_FAIL', [])
    await first
    assert.equal(events.error.length, 1)
    assert.match(events.error[0].message, /exited with code 3/)
    assert.equal(events.result.length, 1)
    assert.equal(session._resumeSessionId, null)
    const second = once(session, 'result')
    await session.sendMessage('MODE:OK', [])
    await second
    assert.deepEqual(spawns(), ['--resume=bad-session', null])
    assert.equal(session._resumeSessionId, 'fresh-session')
  })

  it('a resumed turn that sent init and then failed keeps the conversation', async () => {
    const { session, events, spawns } = makeSession()
    session._resumeSessionId = 'keep-me'
    const first = once(session, 'result')
    await session.sendMessage('MODE:INIT_FAIL', [])
    await first
    assert.equal(events.error.length, 1)
    assert.match(events.error[0].message, /429 quota exceeded/)
    assert.equal(events.result.length, 1)
    assert.equal(session._resumeSessionId, 'keep-me')
    const second = once(session, 'result')
    await session.sendMessage('MODE:OK', [])
    await second
    assert.deepEqual(spawns(), ['--resume=keep-me', '--resume=keep-me'])
  })

  it('a user Stop leaves the id alone', async () => {
    const { session, dir, events } = makeSession()
    session._resumeSessionId = 'stop-me-not'
    await session.sendMessage('MODE:GATED_FAIL', [])
    session.markIntentionalStop()
    // Both outcomes are emitted by the same child-close handler, so a broken stop flag fails
    // here at once (the child exiting non-zero is reported as an error) instead of hanging.
    const outcome = Promise.race([once(session, 'stopped').then(() => 'stopped'), once(session, 'error').then(() => 'error')])
    writeFileSync(join(dir, 'gate'), '')
    assert.equal(await outcome, 'stopped', 'a user Stop was reported as a failed turn')
    assert.equal(events.error.length, 0)
    assert.equal(session._resumeSessionId, 'stop-me-not')
  })

  it('a successful resumed turn keeps the id', async () => {
    const { session, spawns } = makeSession()
    session._resumeSessionId = 'good-session'
    const done = once(session, 'result')
    await session.sendMessage('MODE:OK', [])
    await done
    assert.equal(session._resumeSessionId, 'good-session')
    assert.deepEqual(spawns(), ['--resume=good-session'])
  })

  it('a failed turn that was not resumed leaves a later-stored id alone', async () => {
    const { session, events } = makeSession()
    const first = once(session, 'result')
    await session.sendMessage('MODE:NOINIT_FAIL', [])
    await first
    assert.equal(events.error.length, 1)
    session._resumeSessionId = 'later'
    session._onTurnFailed(1, {})
    assert.equal(session._resumeSessionId, 'later')
  })
})

describe('GeminiSession stores and surfaces only plain-token session ids', () => {
  const INVALID = ['a b', 'x;rm -rf', '$(id)', 'a/b', 'é', 'a'.repeat(257), 'a\nb', '']
  const feed = (session, event) => {
    const results = []
    session.on('result', (r) => results.push(r))
    const ctx = { messageId: 'm', didStreamStart: false, didEmitResult: false }
    session._processJsonlLine(event, ctx)
    return results
  }
  const makeBare = () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-gemini-id-'))
    const session = new GeminiSession({ cwd: dir, skillsDir: dir, repoSkillsDir: null })
    return { session, cleanup: () => { session.destroy(); rmSync(dir, { recursive: true, force: true }) } }
  }

  it('an init event with an invalid id is not stored; a valid one is', () => {
    const { session, cleanup } = makeBare()
    try {
      for (const id of INVALID) {
        feed(session, { type: 'init', session_id: id })
        assert.equal(session._resumeSessionId ?? null, null, JSON.stringify(id.slice(0, 20)))
      }
      feed(session, { type: 'init', session_id: ' ok-id_1.2:3 ' })
      assert.equal(session._resumeSessionId, 'ok-id_1.2:3')
      feed(session, { type: 'init', session_id: 'bad id' })
      assert.equal(session._resumeSessionId, 'ok-id_1.2:3', 'an invalid id never replaces a stored one')
    } finally { cleanup() }
  })

  it('a result event with an invalid id neither stores it nor surfaces it as result.sessionId', () => {
    const { session, cleanup } = makeBare()
    try {
      for (const id of INVALID) {
        const results = feed(session, { type: 'result', status: 'success', session_id: id, stats: { input_tokens: 1, output_tokens: 1 } })
        assert.equal(results.at(-1).sessionId, null, JSON.stringify(id.slice(0, 20)))
        assert.equal(session._resumeSessionId ?? null, null)
      }
      session._resumeSessionId = 'kept-id'
      const kept = feed(session, { type: 'result', status: 'success', session_id: 'x y', stats: {} })
      assert.equal(kept.at(-1).sessionId, 'kept-id')
      assert.equal(session._resumeSessionId, 'kept-id')
      const valid = feed(session, { type: 'result', status: 'success', session_id: 'new-id', stats: {} })
      assert.equal(valid.at(-1).sessionId, 'new-id')
      assert.equal(session._resumeSessionId, 'new-id')
    } finally { cleanup() }
  })
})

