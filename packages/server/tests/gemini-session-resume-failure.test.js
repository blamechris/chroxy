import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GeminiSession } from '../src/gemini-session.js'

// A fake `gemini` that is a local script (never the real CLI): it refuses a resumed
// turn whose id contains "bad" (exit 3, as a CLI rejecting an unknown session would),
// and otherwise answers one turn and exits 0.
const FAKE = (nodePath) => `#!${nodePath}
const args = process.argv.slice(2)
const resume = args.find((a) => a.startsWith('--resume='))
if (resume && resume.includes('bad')) { process.stderr.write('Error resuming session\\n'); process.exit(3) }
process.stdout.write(JSON.stringify({ type: 'init', session_id: 'fresh-session' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 1, output_tokens: 1 } }) + '\\n')
`

describe('GeminiSession --resume after a failed resumed turn', () => {
  const cleanups = []
  afterEach(() => { while (cleanups.length) cleanups.pop()() })

  const makeSession = () => {
    const dir = mkdtempSync(join(tmpdir(), 'chroxy-gemini-resume-fail-'))
    const bin = join(dir, 'gemini-fake')
    writeFileSync(bin, FAKE(process.execPath))
    chmodSync(bin, 0o755)
    const session = new GeminiSession({ cwd: dir, skillsDir: dir, repoSkillsDir: null, spawnPreflight: () => bin })
    cleanups.push(() => { session.destroy(); rmSync(dir, { recursive: true, force: true }) })
    return session
  }
  const once = (s, event) => new Promise((resolve) => s.once(event, resolve))
  const resumeArgs = (s) => s._buildArgs('q').filter((a) => a.startsWith('--resume'))

  it('forgets the id when a resumed turn exits non-zero, so later turns spawn without --resume', async () => {
    const session = makeSession()
    session._processReady = true // start() would demand credentials; no real CLI is involved
    session._resumeSessionId = 'bad-session'
    assert.deepEqual(resumeArgs(session), ['--resume=bad-session'])
    const failed = once(session, 'error')
    await session.sendMessage('hello', [])
    const err = await failed
    assert.match(err.message, /exited with code 3/)
    assert.equal(session._resumeSessionId, null)
    assert.deepEqual(resumeArgs(session), [])
    // The next turn runs, and its init stores a fresh id.
    await new Promise((r) => setImmediate(r))
    const done = once(session, 'result')
    await session.sendMessage('again', [])
    await done
    assert.equal(session._resumeSessionId, 'fresh-session')
  })

  it('keeps the id when a resumed turn succeeds', async () => {
    const session = makeSession()
    session._processReady = true // start() would demand credentials; no real CLI is involved
    session._resumeSessionId = 'good-session'
    const done = once(session, 'result')
    await session.sendMessage('hello', [])
    await done
    assert.notEqual(session._resumeSessionId, null)
    assert.equal(session._lastTurnResumed, true)
  })

  it('a failed turn that was not resumed leaves a later-stored id alone', () => {
    const session = makeSession()
    session._buildArgs('q')
    session._resumeSessionId = 'later'
    session._onTurnFailed(1)
    assert.equal(session._resumeSessionId, 'later')
  })
})
