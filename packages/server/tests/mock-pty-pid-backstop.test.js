// #9432 — the central mock-PTY pid backstop (tests/_setup.mjs installs one per
// test process). These cases drive a PRIVATE instance through the same global
// seam ClaudeTuiSession.destroy() reads, so they never trip the process-wide one.
import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  PID_BACKSTOP_SYMBOL,
  MAX_REAL_PID,
  installMockPtyPidBackstop,
} from './helpers/mock-pty-pid-backstop.js'
import { PTY_PID_BACKSTOP_TAKE } from './_setup.mjs'

// Captured at module load, BEFORE any beforeEach below swaps in a private
// instance: this is the hook tests/_setup.mjs installed for the whole process.
const SETUP_INSTALLED_HOOK = globalThis[PID_BACKSTOP_SYMBOL]

describe('the backstop tests/_setup.mjs installs is live (#9432)', () => {
  it('registers the hook under the global symbol', () => {
    assert.equal(typeof SETUP_INSTALLED_HOOK, 'function',
      'tests/_setup.mjs must call installMockPtyPidBackstop(); without it no claude-tui test is covered')
  })

  it('detaches and records a live-looking pid when run through the ORIGINAL hook', () => {
    assert.equal(process.kill.mock, undefined, 'precondition: process.kill is not stubbed')
    const session = { _term: { pid: 9999 }, _ptyExited: false }
    SETUP_INSTALLED_HOOK(session)
    // Consume first so the process-wide afterEach does not fail this very test.
    const message = PTY_PID_BACKSTOP_TAKE('self-test')
    assert.equal(session._term, null, 'handle detached so no real timer is armed')
    assert.ok(/pid 9999 would reach the real destroy kill timer in "self-test"/.test(message), String(message))
  })
})

describe('central mock-PTY pid backstop (#9432)', () => {
  let saved
  let take
  beforeEach(() => {
    saved = globalThis[PID_BACKSTOP_SYMBOL]
    take = installMockPtyPidBackstop()
  })
  afterEach(() => {
    globalThis[PID_BACKSTOP_SYMBOL] = saved
  })

  const run = (pid) => {
    const session = { _term: { pid } }
    globalThis[PID_BACKSTOP_SYMBOL](session)
    return session
  }

  it('flags a live-looking pid and detaches the handle so no timer is armed', () => {
    const session = run(9999)
    assert.equal(session._term, null)
    const message = take('some test')
    assert.ok(/pid 9999 would reach the real destroy kill timer in "some test"/.test(message), message)
    assert.equal(take('later test'), null, 'a violation is reported once')
  })

  it('stays quiet for the pids the claude-tui files use on purpose', () => {
    for (const pid of [undefined, 2 ** 30, MAX_REAL_PID + 1, 2147483600, 2147483646]) {
      const session = run(pid)
      assert.equal(take('t'), null, `pid ${pid}`)
      assert.ok(session._term, `pid ${pid} handle left attached`)
    }
  })

  it('stays quiet for a PTY that already exited: destroy() arms no timer for it', () => {
    const session = { _ptyExited: true, _term: { pid: 9999 } }
    globalThis[PID_BACKSTOP_SYMBOL](session)
    assert.equal(take('t'), null)
    assert.ok(session._term)
  })

  it('stays quiet when the test stubs process.kill with mock.method', () => {
    const stub = mock.method(process, 'kill', () => true)
    try {
      const session = run(9999)
      assert.equal(take('t'), null)
      assert.ok(session._term)
    } finally {
      stub.mock.restore()
    }
  })
})
