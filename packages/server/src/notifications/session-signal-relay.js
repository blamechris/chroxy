import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { redactBounded } from '../redaction.js'
import { readBoundedJson, writeFileAtomic } from '../utils/small-file.js'
import { SIGNAL_LABEL, validateSessionSignalsConfig } from './session-signals-config.js'

const DELIVERY_INTERVAL_MS = 5_000
const MAX_RETRY_MS = 300_000
const EVENT_FILE = /^[a-f0-9]{64}\.json$/
const SESSION_ID = /^[a-f0-9]{32}$/
const STATES = new Set(['finished', 'blocked', 'needs-chris'])
const MAIL_SUBJECT = '[Chroxy Session Signal]'

function isBlocked(status) {
  return status?.state === 'blocked' || status?.state === 'stalled'
}

function signalLabel(value, fallback) {
  return typeof value === 'string' && SIGNAL_LABEL.test(value) && redactBounded(value) === value
    ? value
    : fallback
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))) {
    throw new Error('Signal directory must be owned by the daemon user and protected from other writers')
  }
}

// Publish each destination under its stable event ID. The link makes the
// complete file visible at once and a retry cannot overwrite it.
function publish(path, value) {
  try {
    writeFileAtomic(path, JSON.stringify(value) + '\n', { exclusive: true, flush: true })
    return true
  } catch (err) {
    if (err.code !== 'EEXIST' || !lstatSync(path).isFile()) throw err
    return false
  }
}

function readJob(path) {
  const record = readBoundedJson(path)
  if (record.state === 'none') return null
  if (record.state !== 'ok') throw new Error('Outbox entry could not be read')
  const { payload, push, attempts, retryAt, indy, claude } = record.value
  if (!payload || typeof payload.sessionId !== 'string' || !SESSION_ID.test(payload.sessionId) || !STATES.has(payload.state) ||
      typeof payload.time !== 'string' || !Number.isFinite(Date.parse(payload.time)) ||
      !Number.isSafeInteger(attempts) || attempts < 0 || !Number.isFinite(retryAt)) {
    throw new Error('Outbox entry has invalid signal metadata')
  }
  // Rebuild the payload when reopening the outbox. Never forward unknown fields,
  // even if they were added to a file on disk.
  return {
    payload: {
      sessionName: signalLabel(payload.sessionName, `Session ${payload.sessionId.slice(0, 8)}`),
      folder: signalLabel(payload.folder, 'Folder withheld'),
      state: payload.state,
      time: new Date(payload.time).toISOString(),
      sessionId: payload.sessionId,
    },
    push: push === true && payload.state === 'needs-chris',
    attempts,
    retryAt,
    indy: indy === true,
    claude: claude === true,
  }
}

/**
 * A local outbox worker. Live session events enqueue synchronously. The worker
 * can restart and retry a destination independently using that same event ID.
 */
export function startSessionSignalRelay({ config, directory, sessionManager, getPushManager, logger, now = Date.now }) {
  if (config?.enabled !== true || validateSessionSignalsConfig(config)) return null

  const pending = join(directory, 'outbox')
  const completed = join(directory, 'completed')
  const pushClaims = join(directory, 'push-attempts')
  const indyMailbox = resolve(config.indyMailboxDir ?? join(directory, 'codex-indy'))
  const claudeSpool = join(directory, 'claude-mail')
  if ([directory, pending, completed, pushClaims, claudeSpool].some(path => resolve(path) === indyMailbox)) {
    logger.warn('Session signal relay disabled because the Indy directory overlaps its state')
    return null
  }
  try {
    for (const path of [directory, pending, completed, pushClaims]) privateDirectory(path)
  } catch {
    logger.warn('Session signal relay could not open its private outbox')
    return null
  }

  const shareNames = new Set(config.shareSessionNames)
  const providerIncidents = new WeakMap()
  let immediate
  const enqueue = (sessionId, entry, state, source, { time = now(), push = false } = {}) => {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || !entry || !Number.isFinite(time)) return
    try {
      const key = createHash('sha256').update(JSON.stringify([sessionId, state, source])).digest('hex') + '.json'
      if (existsSync(join(completed, key))) return
      const cwd = entry.worktreeRepoDir || entry.cwd
      const fallbackName = `Session ${sessionId.slice(0, 8)}`
      const payload = {
        sessionName: signalLabel(shareNames.has(entry.name) ? entry.name : null, fallbackName),
        folder: signalLabel(typeof cwd === 'string' ? basename(cwd) : null, 'Folder withheld'),
        state,
        time: new Date(time).toISOString(),
        sessionId,
      }
      publish(join(pending, key), { payload, push, attempts: 0, retryAt: 0 })
      if (!immediate) immediate = setImmediate(() => { immediate = null; drain() }).unref()
    } catch {
      logger.warn('Session signal could not be saved to the outbox')
    }
  }

  const onPermission = ({ sessionId, requestId, toolUseId }, push = false) => {
    const id = toolUseId || requestId
    if (typeof id !== 'string' || !id) return
    enqueue(sessionId, sessionManager.getSession(sessionId), 'needs-chris', ['intervention', id], { push })
  }

  const onProviderStopped = (sessionId, entry) => {
    if (!entry) return
    let incident = providerIncidents.get(entry)
    if (!incident) {
      incident = randomUUID()
      providerIncidents.set(entry, incident)
    }
    enqueue(sessionId, entry, 'blocked', ['provider-stopped', incident])
  }

  const onSessionEvent = ({ sessionId, event, data, previousDeclaredStatus: previous }) => {
    if (event === 'session_status') {
      const status = data?.declaredStatus
      const time = status?.updatedAt
      if (!Number.isFinite(time)) return
      const entry = sessionManager.getSession(sessionId)
      const source = ['declaration', time, previous?.updatedAt]
      if (status.decision && status.decision !== previous?.decision) {
        enqueue(sessionId, entry, 'needs-chris', source, { time, push: true })
      }
      if (status.state === 'done' && previous?.state !== 'done') {
        enqueue(sessionId, entry, 'finished', source, { time })
      } else if (!status.decision && isBlocked(status) && (!isBlocked(previous) || previous.decision)) {
        enqueue(sessionId, entry, 'blocked', source, { time })
      }
    } else if (event === 'user_question' || event === 'multi_question_intervention') {
      // Claude TUI follows a multi-question intervention with the ordinary
      // question event and its existing push, using the same tool-use ID.
      if (data?.awaitingPermission !== true) onPermission({ sessionId, toolUseId: data?.toolUseId })
    } else if (event === 'agent_event' && data?.type === 'permission_request') {
      // BYOK child and descendant prompts are routed to the parent session
      // and have no top-level permission push.
      onPermission({ sessionId, requestId: data.payload?.requestId }, true)
    } else if (event === 'respawn_exhausted' || (event === 'error' && data?.recoverable === false)) {
      const entry = sessionManager.getSession(sessionId)
      // Startup failures have dedicated events. A provider can emit an error
      // for queued input before the manager settles and announces the failure.
      if (event === 'respawn_exhausted' || !entry?._starting) onProviderStopped(sessionId, entry)
    } else if (event === 'ready') {
      providerIncidents.delete(sessionManager.getSession(sessionId))
    }
  }

  const onRestoreFailed = (entry, failureId) =>
    enqueue(entry.sessionId, entry, 'blocked', ['restore-failed', failureId])
  const onStartFailed = (entry) =>
    onProviderStopped(entry.sessionId, sessionManager.getSession(entry.sessionId) ?? entry)

  function drain() {
    try {
      for (const key of readdirSync(pending)) {
        if (!EVENT_FILE.test(key)) continue
        try {
          deliver(key)
        } catch {
          logger.warn('Session signal outbox entry could not be processed')
        }
      }
    } catch {
      logger.warn('Session signal outbox could not be read')
    }
  }

  function deliver(key) {
    const path = join(pending, key)
    const receipt = join(completed, key)
    if (existsSync(receipt)) {
      unlinkSync(path)
      return
    }
    const job = readJob(path)
    if (!job || job.retryAt > now()) return
    const payload = job.payload

    // Existing permission/question pushes send their own actionable alert.
    // Supplemental pushes have no provider idempotency key. Claim before
    // sending so a lost response or daemon restart cannot buzz twice.
    const pushManager = job.push ? getPushManager() : null
    const pushReady = !job.push || existsSync(join(pushClaims, key)) ||
      (pushManager?.hasConfiguredSinks() && sendPush())
    function sendPush() {
      if (publish(join(pushClaims, key), {})) {
        Promise.resolve(pushManager.send('activity_waiting', 'Input needed', 'A Chroxy session needs your input', {
          sessionId: payload.sessionId,
          sessionName: payload.sessionName,
          state: 'waiting',
        })).then(ok => {
          if (!ok) logger.warn('Session signal push did not confirm delivery')
        }).catch(() => logger.warn('Session signal push did not confirm delivery'))
      }
      return true
    }

    if (!job.indy) {
      try {
        privateDirectory(indyMailbox)
        publish(join(indyMailbox, key), payload)
        job.indy = true
      } catch {
        logger.warn('Indy session signal pending retry')
      }
    }
    if (!job.claude) {
      try {
        privateDirectory(claudeSpool)
        publish(join(claudeSpool, key), { subject: MAIL_SUBJECT, body: JSON.stringify(payload) })
        job.claude = true
      } catch {
        logger.warn('Claude mail stub pending retry')
      }
    }
    if (job.indy && job.claude && pushReady) {
      // Keep an empty receipt for deduplication after restart without keeping
      // a second copy of delivered session metadata.
      publish(receipt, {})
      unlinkSync(path)
      return
    }
    job.attempts += 1
    job.retryAt = now() + Math.min(MAX_RETRY_MS, DELIVERY_INTERVAL_MS * 2 ** (job.attempts - 1))
    writeFileAtomic(path, JSON.stringify(job) + '\n', { flush: true })
  }

  sessionManager.on('session_event', onSessionEvent)
  sessionManager.on('session_permission_raised', onPermission)
  sessionManager.on('session_restore_failed', onRestoreFailed)
  sessionManager.on('session_create_failed', onStartFailed)
  const timer = setInterval(drain, DELIVERY_INTERVAL_MS).unref()
  immediate = setImmediate(() => { immediate = null; drain() }).unref()

  return {
    stop() {
      clearInterval(timer)
      clearImmediate(immediate)
      sessionManager.off('session_event', onSessionEvent)
      sessionManager.off('session_permission_raised', onPermission)
      sessionManager.off('session_restore_failed', onRestoreFailed)
      sessionManager.off('session_create_failed', onStartFailed)
    },
  }
}
