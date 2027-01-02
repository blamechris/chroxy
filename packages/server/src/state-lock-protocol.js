const PROTOCOL_PATH = 'packages/server/state-lock-protocol'

// git accepts an argv array and returns stdout, throwing on any failed command.
export function checkRollbackTarget({ fromSha, toSha, git }) {
  const readProtocol = (sha) => {
    const entry = git(['ls-tree', '--full-tree', '--name-only', sha, '--', PROTOCOL_PATH]).trim()
    return entry ? git(['show', `${sha}:${PROTOCOL_PATH}`]).trim() : null
  }
  try {
    const from = readProtocol(fromSha)
    if (from === null) return { ok: true }
    return from === readProtocol(toSha)
      ? { ok: true }
      : { ok: false, reason: 'target-predates-lock' }
  } catch {
    return { ok: false, reason: 'cannot-tell' }
  }
}
