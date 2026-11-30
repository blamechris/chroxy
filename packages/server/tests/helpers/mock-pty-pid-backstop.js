// #9429 backstop. ClaudeTuiSession.destroy() arms a REAL escalation timer for
// any positive-integer PTY pid: it later probes the pid with signal 0 and, if
// that succeeds, SIGKILLs the whole process group. A mock PTY handle carrying a
// numeric pid that can name a live process (123, 4242, 9999, ...) therefore
// signals an unrelated process on a busy host. Use `pid: undefined`, or
// `2 ** 30` when a pid is needed to build a session-file path.

// Linux's largest default pid_max; macOS tops out at 99999. Anything at or below
// this can name a live process.
export const MAX_REAL_PID = 4194304

// Call from an afterEach BEFORE destroying `session`. Returns a failure message
// when the session's PTY pid could reach the real kill timer (and detaches the
// PTY so the teardown that follows cannot arm it), else null. A test that stubs
// process.kill with mock.method is exempt: nothing real can be signalled.
// The caller runs its cleanup first, then fails with the returned message.
export function mockPtyPidBackstop(session, testName) {
  const pid = session?._term?.pid
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_REAL_PID) return null
  if (process.kill.mock) return null
  session._term = null
  return `mock PTY pid ${pid} would reach the real destroy kill timer in "${testName}"; use pid undefined or 2 ** 30 (#9429)`
}
