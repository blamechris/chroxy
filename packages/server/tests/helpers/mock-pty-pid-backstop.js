// #9429 backstop. ClaudeTuiSession.destroy() arms a REAL escalation timer for
// any positive-integer PTY pid: it later probes the pid with signal 0 and, if
// that succeeds, SIGKILLs the whole process group. A mock PTY handle carrying a
// numeric pid that can name a live process (123, 4242, 9999, ...) therefore
// signals an unrelated process on a busy host. Use `pid: undefined`, or
// `2 ** 30` when a pid is needed to build a session-file path.

// Linux's largest default pid_max; macOS tops out at 99999. Anything at or below
// this can name a live process.
export const MAX_REAL_PID = 4194304

function failureMessage(pid, testName) {
  return `mock PTY pid ${pid} would reach the real destroy kill timer in "${testName}"; use pid undefined or 2 ** 30 (#9429)`
}

// Call from an afterEach BEFORE destroying `session`. Returns a failure message
// when the session's PTY pid could reach the real kill timer (and detaches the
// PTY so the teardown that follows cannot arm it), else null. A test that stubs
// process.kill with mock.method is exempt: nothing real can be signalled.
// The caller runs its cleanup first, then fails with the returned message.
export function mockPtyPidBackstop(session, testName) {
  const pid = session?._term?.pid
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_REAL_PID) return null
  // Deliberately broad (#9432 asks for it): ANY mock.method on process.kill exempts
  // the call. A test that stubs process.kill for another reason and still hands
  // destroy() a live-looking pid arms a real escalation timer; the #9288
  // foreign-signal guard remains the backstop for that case.
  if (process.kill.mock) return null
  session._term = null
  return failureMessage(pid, testName)
}

// #9432 — central install. tests/_setup.mjs calls this once per test process, so
// EVERY file that destroys a ClaudeTuiSession is covered with no per-file
// opt-in (and no roster of files to keep in sync). It registers the function
// that `ClaudeTuiSession.destroy()` looks up under a global symbol just before
// it would arm the escalation timer (a no-op in production: nothing registers
// it). The hook detaches an offending mock handle so no timer is armed, and
// records the violation; the returned `afterEach` function fails the test that
// caused it. Nothing here imports `node:fs` (#7262).
export const PID_BACKSTOP_SYMBOL = Symbol.for('chroxy.testPtyPidBackstop')

export function installMockPtyPidBackstop() {
  const violations = []
  globalThis[PID_BACKSTOP_SYMBOL] = (session) => {
    // destroy() arms the timer only for a PTY it believes is still alive
    // (`!_ptyExited`); an exited one never reaches process.kill, so it is safe.
    if (session?._ptyExited) return
    const pid = session?._term?.pid
    const message = mockPtyPidBackstop(session, '\u0000')
    if (message) violations.push(pid)
  }
  // Returns the failure for the test that just ran (or null), clearing state.
  return function takeViolation(testName) {
    if (violations.length === 0) return null
    const pid = violations[0]
    violations.length = 0
    return failureMessage(pid, testName)
  }
}
