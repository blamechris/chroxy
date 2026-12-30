import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { canonicalProjectForCwd } from '@chroxy/protocol/project'
import { canonicalPath, sameDir } from '../config-dir.js'
import { readBoundedJson, writeFileAtomic } from '../utils/small-file.js'
import { MAILBOX_NOTE_FILE, MAILBOX_NOTE_ID, resolveGmailSignalRoute, validateSessionSignalRelayConfig } from './session-signals-config.js'
import { privateSignalDirectory, publishSignalFile, signalLabel } from './session-signal-files.js'
import { createGmailSignalSender, GMAIL_SEND_INTERVAL_MS } from './gmail-session-signal.js'

const DELIVERY_INTERVAL_MS = 5_000
const MAILBOX_SCAN_INTERVAL_MS = 30_000
const MAILBOX_NOTES_PER_SCAN = 10
const MAX_RETRY_MS = 300_000
const EVENT_FILE = /^[a-f0-9]{64}\.json$/
const ROUTE_ID = /^[a-f0-9]{64}$/
const SESSION_ID = /^[a-f0-9]{32}$/
const STATES = new Set(['finished', 'blocked', 'needs-chris'])
const GMAIL_PRIORITY = { 'needs-chris': 0, blocked: 1, finished: 2, 'mailbox-note': 3 }
const MAIL_SUBJECT = '[Chroxy Session Signal]'
const OPAQUE_LABEL_TOKEN = /(?:^|[ .()])(?:[a-f0-9]{24,}|[a-z0-9_-]{32,})(?=$|[ .()])/i

function isBlocked(status) {
  return status?.state === 'blocked' || status?.state === 'stalled'
}

function gmailLabel(value, fallback) {
  const safe = signalLabel(value, null)
  return safe && !OPAQUE_LABEL_TOKEN.test(safe) ? safe.trimEnd() : fallback
}

function gmailLabels(projectName, sessionName, sessionId) {
  const project = gmailLabel(projectName, 'Project')
  const suffix = ` ${sessionId.slice(0, 8)}`
  const fallback = Array.from(project).slice(0, 80 - suffix.length).join('').trimEnd() + suffix
  return { project, sessionName: gmailLabel(sessionName, fallback) }
}

function mailboxIdentity(path) {
  const absolute = canonicalPath(path, realpathSync.native)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function containsDirectory(parent, path) {
  let current = path
  for (;;) {
    if (sameDir(parent, current)) return true
    const ancestor = dirname(current)
    if (ancestor === current) return false
    current = ancestor
  }
}

function pathOverlaps(a, b) {
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b.startsWith(a.endsWith(sep) ? a : a + sep) ||
    containsDirectory(a, b) || containsDirectory(b, a)
}

function routeId(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function compareMailAge(a, b) {
  return a.job.payload.time.localeCompare(b.job.payload.time) ||
    a.job.queuedAt - b.job.queuedAt || a.key.localeCompare(b.key)
}

function mailType(job) {
  return job.payload.eventType ?? job.payload.state
}

function mailIdentity({ key, job }) {
  return job.payload.eventType === 'mailbox-note' ? key : job.payload.sessionId
}

function readJob(path) {
  const record = readBoundedJson(path)
  if (record.state === 'none') return null
  if (record.state !== 'ok') throw new Error('Outbox entry could not be read')
  const { payload, push, attempts, retryAt, indy, indyRoute, claude, gmail, gmailRoute, gmailRetryAt, agents,
    emailLabels, queuedAt } = record.value
  if (!payload || typeof payload.time !== 'string' || !Number.isFinite(Date.parse(payload.time)) ||
      !Number.isSafeInteger(attempts) || attempts < 0 || !Number.isFinite(retryAt)) {
    throw new Error('Outbox entry has invalid signal metadata')
  }
  if (payload.eventType === 'mailbox-note') {
    if (typeof payload.noteId !== 'string' || !MAILBOX_NOTE_ID.test(payload.noteId) ||
        typeof gmailRoute !== 'string' || !ROUTE_ID.test(gmailRoute)) {
      throw new Error('Outbox entry has invalid mailbox note metadata')
    }
    return {
      payload: {
        eventType: 'mailbox-note', noteId: payload.noteId,
        sender: signalLabel(payload.sender, 'Sender withheld'),
        folder: signalLabel(payload.folder, 'Folder withheld'),
        time: new Date(payload.time).toISOString(),
      },
      push: false, indy: true, agents: {}, gmail: true, gmailRoute, claude: claude === true,
      attempts, retryAt, gmailRetryAt: Number.isFinite(gmailRetryAt) ? gmailRetryAt : 0,
      queuedAt: Number.isSafeInteger(queuedAt) ? queuedAt : Date.parse(payload.time),
    }
  }
  if (typeof payload.sessionId !== 'string' || !SESSION_ID.test(payload.sessionId) || !STATES.has(payload.state)) {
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
    indyRoute: typeof indyRoute === 'string' && ROUTE_ID.test(indyRoute) ? indyRoute : null,
    claude: claude === true,
    gmail: gmail === true,
    gmailRoute: typeof gmailRoute === 'string' && ROUTE_ID.test(gmailRoute) ? gmailRoute : null,
    gmailRetryAt: Number.isFinite(gmailRetryAt) ? gmailRetryAt : 0,
    queuedAt: Number.isSafeInteger(queuedAt) ? queuedAt : Date.parse(payload.time),
    // Legacy jobs have no provenance for their stored folder or session title.
    emailLabels: gmail ? gmailLabels(emailLabels?.project, emailLabels?.sessionName, payload.sessionId) : undefined,
    agents: Object.fromEntries(Object.entries(agents ?? {}).slice(0, 32).filter(([id]) => ROUTE_ID.test(id))
      .map(([id, delivered]) => [id, delivered === true])),
  }
}

/**
 * A local outbox worker. Live session events enqueue synchronously. The worker
 * can restart and retry a destination independently using that same event ID.
 */
export function startSessionSignalRelay({ config, directory, sessionManager, getPushManager, logger, now = Date.now, makeGmailSender = createGmailSignalSender }) {
  if (config?.enabled !== true || validateSessionSignalRelayConfig(config)) return null

  const pending = join(directory, 'outbox')
  const completed = join(directory, 'completed')
  const pushClaims = join(directory, 'push-attempts')
  const indyMailbox = resolve(config.indyMailboxDir ?? join(directory, 'codex-indy'))
  const claudeSpool = join(directory, 'claude-mail')
  const gmailState = join(directory, 'gmail')
  const mailboxNotes = join(directory, 'mailbox-notes')
  const mailboxes = [indyMailbox, ...(config.agentMailboxDirs ?? []).map(path => resolve(path))]
  const statePaths = [pending, completed, pushClaims, claudeSpool, gmailState, mailboxNotes]
  const gmailEnabled = config.claudeDelivery === 'gmail'

  function overlapsRelayState(identity) {
    return sameDir(identity, directory) || statePaths.some(path => pathOverlaps(mailboxIdentity(path), identity))
  }
  function mailboxOverlaps(mailbox, index) {
    const identity = mailboxIdentity(mailbox)
    return overlapsRelayState(identity) ||
      mailboxes.some((other, otherIndex) => index !== otherIndex && pathOverlaps(identity, mailboxIdentity(other)))
  }
  function reportOverlap() {
    logger.warn('Session signal relay disabled because direct mailbox directories overlap each other or relay state')
    return null
  }
  if (mailboxes.some(mailboxOverlaps)) return reportOverlap()
  try {
    for (const path of [directory, pending, completed, pushClaims]) privateSignalDirectory(path)
  } catch {
    logger.warn('Session signal relay could not open its private outbox')
    return null
  }
  for (const path of [claudeSpool, gmailState]) {
    try {
      privateSignalDirectory(path)
    } catch {
      logger.warn('Claude relay state could not be prepared for delivery')
    }
  }
  // Newly created state can reveal case aliases that were not yet resolvable.
  if (mailboxes.some(mailboxOverlaps)) return reportOverlap()

  function publishDirectSignal(index, expectedRoute, key, payload) {
    const mailbox = mailboxes[index]
    if (routeId(mailboxIdentity(mailbox)) !== expectedRoute) throw new Error('Direct mailbox identity changed')
    privateSignalDirectory(mailbox)
    if (routeId(mailboxIdentity(mailbox)) !== expectedRoute || mailboxOverlaps(mailbox, index)) {
      throw new Error('Direct mailbox identity changed or overlaps relay state')
    }
    publishSignalFile(join(mailbox, key), payload)
  }

  const shareNames = new Set(config.shareSessionNames)
  const indyRoute = routeId(mailboxIdentity(indyMailbox))
  const agentMailboxes = new Map(mailboxes.slice(1).map((path, index) => [routeId(mailboxIdentity(path)), index + 1]))
  const gmailRoute = resolveGmailSignalRoute(config)
  const gmailRouteId = gmailRoute && routeId(gmailRoute)
  const sendGmail = gmailEnabled && gmailRoute ? makeGmailSender({
    directory, now, gmailSender: gmailRoute.sender, gmailRecipient: gmailRoute.recipient,
  }) : null
  if (gmailEnabled && !gmailRoute) logger.warn('Claude Gmail delivery requires an explicit sender and recipient')
  const providerIncidents = new WeakMap()
  // Only blockers observed by this relay can be current. The outbox still
  // retries them while the incident is live.
  const liveBlocks = new Map()
  const relayStartedAt = now()
  const activeMail = new Map()
  let lastQueuedAt = relayStartedAt
  let immediate
  let gmailDraining = false
  let gmailQueueChanged = false
  let stopped = false
  let nextGmailWarningAt = 0
  const watchedMailboxes = sendGmail ? [...new Set(config.watchedMailboxDirs ?? [])].map(path => ({
    path: resolve(path), nextWarningAt: 0, disabled: false,
  })) : []
  const nextMailboxScanAt = new Map()
  const mailboxDirectoryIds = new Map()

  function disableOverlappingWatch(watch) {
    if (!overlapsRelayState(mailboxIdentity(watch.path))) return false
    watch.disabled = true
    logger.warn('Mailbox note watcher disabled because its directory overlaps relay state')
    return true
  }

  function scanMailboxes() {
    for (const watch of watchedMailboxes) {
      if (watch.disabled) continue
      try {
        const identity = mailboxIdentity(watch.path)
        // Multiple configured spellings of one folder share its scan limit.
        if (now() < (nextMailboxScanAt.get(identity) ?? 0)) continue
        nextMailboxScanAt.set(identity, now() + MAILBOX_SCAN_INTERVAL_MS)
        if (disableOverlappingWatch(watch)) continue
        privateSignalDirectory(mailboxNotes)
        // Creation can reveal an alias on a case-insensitive filesystem.
        if (disableOverlappingWatch(watch)) continue
        const resolvedDirectory = statSync(identity, { bigint: true })
        const directoryId = `${resolvedDirectory.dev}:${resolvedDirectory.ino}`
        const before = statSync(watch.path, { bigint: true })
        if (!before.isDirectory() || `${before.dev}:${before.ino}` !== directoryId ||
            (mailboxDirectoryIds.has(identity) && mailboxDirectoryIds.get(identity) !== directoryId)) {
          throw new Error('Mailbox directory identity changed')
        }
        mailboxDirectoryIds.set(identity, directoryId)
        const baseline = join(mailboxNotes, `${routeId(identity)}.baseline.json`)
        const baselining = !existsSync(baseline)
        // Never open a note. Collect metadata before recording a successful
        // baseline, so an unreadable folder cannot establish a partial one.
        const notes = []
        for (const file of readdirSync(watch.path)) {
          if (!MAILBOX_NOTE_FILE.test(file)) continue
          let stat
          try {
            stat = lstatSync(join(watch.path, file))
          } catch (err) {
            if (err.code === 'ENOENT') continue
            throw err
          }
          if (stat.isFile()) notes.push({ file, time: stat.mtime.toISOString(), mtime: stat.mtimeMs })
        }
        // Resolve and stat again before committing any baseline, receipts or jobs.
        // The configured path (including any parent symlink) is mutable.
        const after = statSync(watch.path, { bigint: true })
        if (disableOverlappingWatch(watch)) continue
        if (!after.isDirectory() || `${after.dev}:${after.ino}` !== directoryId || mailboxIdentity(watch.path) !== identity) {
          throw new Error('Mailbox directory identity changed during scan')
        }
        let queued = 0
        notes.sort((a, b) => a.mtime - b.mtime || a.file.localeCompare(b.file))
        for (const { file, time } of notes) {
          const key = `${routeId([identity, file])}.json`
          const receipt = join(mailboxNotes, key)
          if (existsSync(receipt)) continue
          if (!baselining && !existsSync(join(completed, key))) {
            if (queued >= MAILBOX_NOTES_PER_SCAN) continue
            const noteId = file.slice(0, -5)
            const payload = {
              eventType: 'mailbox-note', noteId,
              sender: signalLabel(noteId.slice(0, -14), 'Sender withheld'),
              folder: signalLabel(basename(watch.path), 'Folder withheld'), time,
            }
            // Publish the durable job BEFORE its seen receipt. A crash between
            // these writes retries the same exclusive outbox key. Email is at
            // most once: an interrupted, unconfirmed Gmail request is not
            // retried to avoid duplicates, so a note may receive no email.
            publishSignalFile(join(pending, key), {
              payload, gmail: true, gmailRoute: gmailRouteId, claude: false,
              queuedAt: lastQueuedAt = Math.max(lastQueuedAt + 1, now()),
              attempts: 0, retryAt: 0, gmailRetryAt: 0,
            })
            queued++
          }
          publishSignalFile(receipt, {})
        }
        if (baselining) publishSignalFile(baseline, {})
      } catch {
        if (now() >= watch.nextWarningAt) {
          watch.nextWarningAt = now() + MAX_RETRY_MS
          logger.warn('Mailbox note watcher could not scan its directory or save progress; pending retry')
        }
      }
    }
  }
  function requestDrain() {
    if (!stopped && !immediate) immediate = setImmediate(() => { immediate = null; drain() }).unref()
  }

  const enqueue = (sessionId, entry, state, source, { time = now(), push = false, terminalFailure = false, skipGmail = false } = {}) => {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || !entry || !Number.isFinite(time)) return
    try {
      const key = createHash('sha256').update(JSON.stringify([sessionId, state, source])).digest('hex') + '.json'
      if (existsSync(join(completed, key))) return
      const cwd = entry.worktreeRepoDir || entry.cwd
      const folder = typeof cwd === 'string' ? basename(cwd) : null
      const fallbackName = `Session ${sessionId.slice(0, 8)}`
      const payload = {
        sessionName: signalLabel(shareNames.has(entry.name) ? entry.name : null, fallbackName),
        folder: signalLabel(folder, 'Folder withheld'),
        state,
        time: new Date(time).toISOString(),
        sessionId,
      }
      const chosenName = entry.nameOrigin === 'explicit' || entry.nameOrigin === 'project' ? entry.name : null
      const emailLabels = gmailRouteId && gmailEnabled
        ? gmailLabels(canonicalProjectForCwd(cwd)?.label, chosenName, sessionId)
        : undefined
      const queuedAt = lastQueuedAt = Math.max(lastQueuedAt + 1, now())
      const job = {
        payload, push, indyRoute, gmail: gmailEnabled, gmailRoute: gmailEnabled ? gmailRouteId : null,
        claude: skipGmail && gmailEnabled,
        emailLabels, queuedAt,
        agents: Object.fromEntries([...agentMailboxes.keys()].map(id => [id, false])), attempts: 0, retryAt: 0,
      }
      const published = publishSignalFile(join(pending, key), job)
      if (state === 'blocked' && (published || (terminalFailure && liveBlocks.has(key)))) {
        liveBlocks.set(key, {
          sessionId, kind: terminalFailure ? 'terminal-failure' : source[0], incident: source[1], entry: new WeakRef(entry),
        })
      }
      if (published && sendGmail && gmailDraining && !skipGmail) {
        gmailQueueChanged = true
        const active = activeMail.get(sessionId)
        if (active && compareMailAge({ key, job }, active) > 0) active.superseded = true
        for (const candidate of activeMail.values()) {
          if (GMAIL_PRIORITY[mailType(candidate.job)] > GMAIL_PRIORITY[state]) candidate.deferred = true
        }
      }
      requestDrain()
    } catch {
      logger.warn('Session signal could not be saved to the outbox')
    }
  }

  const onPermission = ({ sessionId, requestId, toolUseId }, push = false) => {
    const id = toolUseId || requestId
    const entry = sessionManager.getSession(sessionId)
    if (typeof id !== 'string' || !id || entry?._bootRestoring) return
    enqueue(sessionId, entry, 'needs-chris', ['intervention', id], { push })
  }

  const onProviderStopped = (sessionId, entry, options) => {
    if (!entry) return
    let incident = providerIncidents.get(entry)
    if (!incident) {
      incident = randomUUID()
      providerIncidents.set(entry, incident)
    }
    enqueue(sessionId, entry, 'blocked', ['provider-stopped', incident], options)
  }

  function clearBlocks(sessionId, matches) {
    for (const [key, block] of liveBlocks) {
      if (block.sessionId === sessionId && (!matches || matches(block))) {
        liveBlocks.delete(key)
      }
    }
  }

  const onSessionEvent = ({ sessionId, event, data, previousDeclaredStatus: previous, liveDeclaration }) => {
    const entry = sessionManager.getSession(sessionId)
    if (event === 'session_status') {
      const status = data?.declaredStatus
      const time = status?.updatedAt
      if (!entry || liveDeclaration !== true || !Number.isFinite(time) || time < relayStartedAt) return
      if (status.decision || !isBlocked(status)) clearBlocks(sessionId, block => block.kind === 'declaration')
      const source = ['declaration', time, previous?.updatedAt]
      const newDecision = Boolean(status.decision && status.decision !== previous?.decision)
      if (newDecision) {
        enqueue(sessionId, entry, 'needs-chris', source, { time, push: true })
      }
      if (status.state === 'done' && previous?.state !== 'done') {
        // One declaration can introduce a decision and mark the work done.
        // Its urgent notice wins the single Gmail copy of that declaration.
        enqueue(sessionId, entry, 'finished', source, { time, skipGmail: newDecision })
      } else if (!status.decision && isBlocked(status) && (!isBlocked(previous) || previous.decision)) {
        enqueue(sessionId, entry, 'blocked', source, { time })
      }
    } else if (entry?._bootRestoring) {
      return
    } else if (event === 'user_question' || event === 'multi_question_intervention') {
      // Claude TUI follows a multi-question intervention with the ordinary
      // question event and its existing push, using the same tool-use ID.
      if (data?.awaitingPermission !== true) onPermission({ sessionId, toolUseId: data?.toolUseId })
    } else if (event === 'agent_event' && data?.type === 'permission_request') {
      // BYOK child and descendant prompts are routed to the parent session
      // and have no top-level permission push.
      onPermission({ sessionId, requestId: data.payload?.requestId }, true)
    } else if (event === 'respawn_exhausted' || (event === 'error' && data?.recoverable === false)) {
      // Startup failures have dedicated events. A provider can emit an error
      // for queued input before the manager settles and announces the failure.
      if (event === 'respawn_exhausted' || !entry?._starting) {
        onProviderStopped(sessionId, entry, { terminalFailure: event === 'respawn_exhausted' })
      }
    } else if (event === 'ready') {
      // The SDK reports ready on routine query startup too. Only a ready
      // following a provider outage invalidates the outstanding blockers.
      if (providerIncidents.delete(entry)) clearBlocks(sessionId)
    }
  }

  const onRestoreFailed = (entry, failureId, details) => {
    if (details?.replayed) return
    clearBlocks(entry.sessionId, block => block.kind === 'restore-failed' && block.incident !== failureId)
    enqueue(entry.sessionId, { ...entry, ...details }, 'blocked', ['restore-failed', failureId])
  }
  const onStartFailed = (entry) =>
    onProviderStopped(entry.sessionId, sessionManager.getSession(entry.sessionId) ?? entry, { terminalFailure: true })
  const onSessionCreated = ({ sessionId }) => {
    const entry = sessionManager.getSession(sessionId)
    clearBlocks(sessionId, block => block.entry.deref() !== entry)
  }
  // Restart from the dashboard creates a new ID and then destroys the old one.
  // A failed start or exhausted respawn also destroys its entry, but that
  // failure is itself the notice.
  const onSessionDestroyed = ({ sessionId }) =>
    clearBlocks(sessionId, block => block.kind !== 'terminal-failure')
  const onProviderRestarting = ({ sessionId }) => {
    providerIncidents.delete(sessionManager.getSession(sessionId))
    clearBlocks(sessionId)
  }

  function drain() {
    if (stopped) return
    scanMailboxes()
    try {
      const keys = readdirSync(pending).filter(key => EVENT_FILE.test(key))
      for (const key of keys) {
        if (stopped) break
        try {
          deliverLocal(key)
        } catch {
          logger.warn('Session signal outbox entry could not be processed')
        }
      }
      if (sendGmail && !gmailDraining && !stopped) drainGmail(keys)
    } catch {
      logger.warn('Session signal outbox could not be read')
    }
  }

  function localDelivered(key, job) {
    return job.indy && Object.values(job.agents).every(Boolean) && (job.gmail || job.claude) &&
      (!job.push || existsSync(join(pushClaims, key)))
  }

  function isCurrent(key, job) {
    return !stopped && (job.payload.state !== 'blocked' || liveBlocks.has(key))
  }

  function finishJob(key) {
    // Keep only an empty receipt for deduplication after restart.
    publishSignalFile(join(completed, key), {})
    unlinkSync(join(pending, key))
    liveBlocks.delete(key)
  }

  function saveProgress(key, job) {
    const path = join(pending, key)
    if (job.claude && localDelivered(key, job)) {
      finishJob(key)
      return
    }
    writeFileAtomic(path, JSON.stringify(job) + '\n', { flush: true })
  }

  function deliverLocal(key) {
    const path = join(pending, key)
    const receipt = join(completed, key)
    if (existsSync(receipt)) {
      unlinkSync(path)
      return
    }
    const job = readJob(path)
    if (!job) return
    if (!isCurrent(key, job)) {
      // Keep a queued Gmail blocker long enough to supersede older email for
      // the same session, while withholding the expired blocker itself.
      if (sendGmail && job.gmail && !job.claude && job.gmailRoute === gmailRouteId) return
      return finishJob(key)
    }
    if (job.retryAt > now()) return
    const payload = job.payload
    let directProgress = false

    // Existing permission/question pushes send their own actionable alert.
    // Supplemental pushes have no provider idempotency key. Claim before
    // sending so a lost response or daemon restart cannot buzz twice.
    const pushManager = job.push ? getPushManager() : null
    const pushClaim = join(pushClaims, key)
    if (!existsSync(pushClaim) && pushManager?.hasConfiguredSinks() && publishSignalFile(pushClaim, {})) {
      Promise.resolve().then(() => pushManager.send('activity_waiting', 'Input needed', 'A Chroxy session needs your input', {
        sessionId: payload.sessionId,
        sessionName: payload.sessionName,
        state: 'waiting',
      })).then(ok => {
        if (!ok) logger.warn('Session signal push did not confirm delivery')
      }).catch(() => logger.warn('Session signal push did not confirm delivery'))
    }

    if (!job.indy) {
      try {
        if (job.indyRoute === indyRoute) publishDirectSignal(0, indyRoute, key, payload)
        job.indy = true
        directProgress = true
      } catch {
        logger.warn('Indy session signal pending retry')
      }
    }
    for (const [id, delivered] of Object.entries(job.agents)) {
      if (delivered) continue
      try {
        const index = agentMailboxes.get(id)
        if (index !== undefined) publishDirectSignal(index, id, key, payload)
        job.agents[id] = true
        directProgress = true
      } catch {
        logger.warn('Agent session signal pending retry')
      }
    }
    if (!job.claude && !job.gmail) {
      try {
        privateSignalDirectory(claudeSpool)
        publishSignalFile(join(claudeSpool, key), { subject: MAIL_SUBJECT, body: JSON.stringify(payload) })
        job.claude = true
      } catch {
        logger.warn('Claude mail stub pending retry')
      }
    } else if (!job.claude && (!job.gmailRoute || (gmailRouteId && job.gmailRoute !== gmailRouteId))) {
      // A queued email is valid only for the route selected at enqueue time.
      // Legacy Gmail jobs did not record their destination.
      job.claude = true
    }
    if (!localDelivered(key, job)) {
      job.attempts += 1
      job.retryAt = now() + Math.min(MAX_RETRY_MS, DELIVERY_INTERVAL_MS * 2 ** (job.attempts - 1))
      saveProgress(key, job)
    } else if (directProgress || job.claude) {
      saveProgress(key, job)
    }
  }

  async function drainGmail(keys) {
    gmailDraining = true
    try {
      const queued = []
      for (const key of keys) {
        try {
          const job = readJob(join(pending, key))
          if (job?.gmail && !job.claude && job.gmailRoute === gmailRouteId) queued.push({ key, job })
        } catch {
          logger.warn('Gmail signal outbox entry could not be processed')
        }
      }
      // Coalesce session mail before sending, retaining each mailbox note.
      // Persist earlier session jobs as Gmail-settled while preserving any
      // pending local deliveries and push.
      const retryCoalescing = new Set()
      for (const candidate of queued.sort((a, b) => compareMailAge(b, a))) {
        const { key, job } = candidate
        const identity = mailIdentity(candidate)
        if (!activeMail.has(identity)) {
          activeMail.set(identity, candidate)
          continue
        }
        try {
          if (isCurrent(key, job)) {
            job.claude = true
            saveProgress(key, job)
          } else {
            finishJob(key)
          }
        } catch {
          // Keep the newer job in the outbox until older jobs are settled.
          retryCoalescing.add(identity)
          logger.warn('Gmail signal outbox entry could not be processed')
        }
      }
      // Retire stale blockers before awaiting any network operation. If an
      // older email could not be settled, preserve its newer tombstone.
      for (const [identity, candidate] of activeMail) {
        if (retryCoalescing.has(identity)) {
          activeMail.delete(identity)
          continue
        }
        if (isCurrent(candidate.key, candidate.job)) continue
        activeMail.delete(identity)
        try {
          finishJob(candidate.key)
        } catch {
          logger.warn('Gmail signal outbox entry could not be processed')
        }
      }
      const candidates = [...activeMail.values()].sort((a, b) =>
        GMAIL_PRIORITY[mailType(a.job)] - GMAIL_PRIORITY[mailType(b.job)] || compareMailAge(a, b))
      let slotUsed = false
      for (const candidate of candidates) {
        if (stopped) break
        // Session jobs keep their existing handling; notes wait untouched once
        // this drain has observed a consumed slot or the shared cooldown.
        if (slotUsed && mailType(candidate.job) === 'mailbox-note') break
        try {
          const outcome = await deliverGmail(candidate)
          if (['accepted', 'rejected', 'unconfirmed', 'rate-limited'].includes(outcome)) slotUsed = true
        } catch {
          logger.warn('Gmail signal outbox entry could not be processed')
        }
      }
    } finally {
      activeMail.clear()
      gmailDraining = false
      if (gmailQueueChanged) {
        gmailQueueChanged = false
        requestDrain()
      }
    }
  }

  function canSendMail(candidate, at = now()) {
    if (candidate.superseded || candidate.deferred || !isCurrent(candidate.key, candidate.job)) return false
    const rank = GMAIL_PRIORITY[mailType(candidate.job)]
    for (const other of activeMail.values()) {
      if (other.waitingForRetry && !other.job.claude && !other.superseded && !other.deferred &&
          other.job.gmailRetryAt <= at &&
          GMAIL_PRIORITY[mailType(other.job)] < rank && isCurrent(other.key, other.job)) {
        // An urgent retry became eligible during the scan or credential
        // refresh. Re-select at the same window boundary as the sender.
        gmailQueueChanged = true
        return false
      }
    }
    return true
  }

  async function deliverGmail(candidate) {
    const { key } = candidate
    const path = join(pending, key)
    const receipt = join(completed, key)
    if (existsSync(receipt)) return
    const job = readJob(path)
    if (!job?.gmail || job.claude || job.gmailRoute !== gmailRouteId) return
    candidate.job = job
    if (!isCurrent(key, job)) return finishJob(key)
    if (candidate.superseded) {
      job.claude = true
      return saveProgress(key, job)
    }
    const at = now()
    if (job.gmailRetryAt > at) {
      candidate.waitingForRetry = true
      return job.payload.eventType === 'mailbox-note' ? 'rate-limited' : undefined
    }
    if (!canSendMail(candidate, at)) return
    const { payload } = job
    const result = await sendGmail(key.slice(0, -'.json'.length), payload.eventType === 'mailbox-note' ? payload : {
      ...job.emailLabels,
      state: payload.state,
      time: payload.time,
    }, { isCurrent: (at) => canSendMail(candidate, at) })
    if (stopped || existsSync(receipt)) return
    // Local delivery may have advanced while Gmail was waiting on the network.
    const current = readJob(path)
    if (!current || current.claude || current.gmailRoute !== job.gmailRoute) return
    if (!isCurrent(key, current)) return finishJob(key)
    const retryAt = result.retryAt ?? 0
    const wasSettled = current.claude
    const previousRetryAt = current.gmailRetryAt
    current.gmailRetryAt = retryAt
    current.claude = candidate.superseded || ['accepted', 'previously-accepted', 'unconfirmed'].includes(result.outcome)
    candidate.waitingForRetry = result.outcome === 'rate-limited' && Number.isFinite(result.retryAt) && result.retryAt > 0
    candidate.job = current
    if (current.payload.eventType !== 'mailbox-note' || current.claude !== wasSettled || retryAt !== previousRetryAt) {
      saveProgress(key, current)
    }
    if (result.outcome === 'unconfirmed') {
      logger.warn('Gmail signal acceptance could not be confirmed; check its delivery receipt before resending')
    } else if (['credential-unavailable', 'rejected'].includes(result.outcome) && now() >= nextGmailWarningAt) {
      nextGmailWarningAt = now() + GMAIL_SEND_INTERVAL_MS
      logger.warn('Gmail signal delivery is pending a usable send-only grant or Gmail acceptance')
    }
    return result.outcome
  }

  sessionManager.on('session_event', onSessionEvent)
  sessionManager.on('session_permission_raised', onPermission)
  sessionManager.on('session_restore_failed', onRestoreFailed)
  sessionManager.on('session_create_failed', onStartFailed)
  sessionManager.on('session_created', onSessionCreated)
  sessionManager.on('session_destroyed', onSessionDestroyed)
  sessionManager.on('session_provider_restarting', onProviderRestarting)
  const timer = setInterval(drain, DELIVERY_INTERVAL_MS).unref()
  requestDrain()

  return {
    stop() {
      stopped = true
      clearInterval(timer)
      clearImmediate(immediate)
      sessionManager.off('session_event', onSessionEvent)
      sessionManager.off('session_permission_raised', onPermission)
      sessionManager.off('session_restore_failed', onRestoreFailed)
      sessionManager.off('session_create_failed', onStartFailed)
      sessionManager.off('session_created', onSessionCreated)
      sessionManager.off('session_destroyed', onSessionDestroyed)
      sessionManager.off('session_provider_restarting', onProviderRestarting)
      liveBlocks.clear()
    },
  }
}
