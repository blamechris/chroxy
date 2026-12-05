/**
 * POST /api/events — authenticated local event ingest (#5413 Phase 3).
 *
 * Lets chroxy become aware of Claude Code sessions it did NOT launch:
 * external hook emitters (Phase 4's packages/claude-hooks) POST normalized
 * events here, and they flow through the EXISTING notification pipeline
 * (PushManager.send → per-category rate limit → prefs → sink fan-out), so
 * the Discord status embed and Expo push both light up with zero new
 * delivery machinery.
 *
 * Auth — the "ingest secret", a fourth daemon-level token class (see
 * docs/security/bearer-token-authority.md §6):
 *   - External sessions have no per-session hook secret (chroxy never
 *     spawned them), and putting the PRIMARY token in every hook process's
 *     environment would grant full session authority to anything that can
 *     read a hook's env. So the endpoint accepts exactly one credential: a
 *     dedicated secret generated once and stored 0600 at
 *     `~/.chroxy/ingest-secret` (CHROXY_CONFIG_DIR honored), where the
 *     same-user hook emitters can read it.
 *   - Constant-time compared (safeTokenCompare), never logged, scoped to
 *     this single endpoint. The daemon may be tunnel-exposed, so this is
 *     bearer-gated exactly like POST /permission — possession of the
 *     secret is the boundary, not network position.
 *   - Fail closed: missing/invalid auth → 401 with no body detail; if the
 *     secret cannot be loaded or created, every request is rejected.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, openSync, writeSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'
import { readTrustedSecretFile } from './trusted-file-read.js'
import { safeTokenCompare } from './token-compare.js'
import { sendOversizeResponse } from './http-oversize.js'
import { writeFileRestricted } from './platform.js'
import { createLogger } from './logger.js'
import { RateLimiter, getRateLimitKey } from './rate-limiter.js'
import { SubagentCounter } from './subagent-counter.js'
import { TurnTracker } from './turn-tracker.js'
// The cap the external-session registry already enforces on `project` (#7104).
// Shared so the clamp at the derivation site below and the registry's own
// defence-in-depth clamp stay one number, not two that can drift.
import { MAX_EXTERNAL_PROJECT_CHARS } from './external-session-registry.js'
import { IngestEventSchema, DeclaredStatusInputSchema } from '@chroxy/protocol'
// deriveProjectFromCwd + the chroxy-worktree helpers moved to the shared,
// Zod-free @chroxy/protocol/project subpath (audit P2-2, #5850) so the hook
// (packages/claude-hooks/src/project.js) and this server fallback can't drift.
import { deriveProjectFromCwd } from '@chroxy/protocol/project'
import { configPath } from './config-dir.js'
import { recordContinuation } from './continuations.js'

const log = createLogger('ingest')

/** Body cap — matches POST /permission's MAX_BODY (ws-permissions.js). */
export const MAX_INGEST_BODY_BYTES = 65536

/**
 * Per-source rate limit, split into two independent class buckets (#5675).
 *
 * The original single per-source bucket (keyed `source:${source}`) caused a
 * priority inversion under parallel-subagent load: `post_tool_use` fires on
 * EVERY tool call with no client throttle (5-20/sec under heavy parallelism),
 * so it drained the shared 60/min bucket in seconds — and for the rest of the
 * minute the transition events that actually matter (`stop`, `subagent_stop`,
 * `notification`) got 429'd and dropped, leaving the Discord embed stale.
 *
 * The fix keys each bucket by `source:${source}:${class}` so a flood of
 * keepalives can no longer starve the must-deliver tokens:
 *   - KEEPALIVE (post_tool_use): small bucket, 60/min + 10 burst. Dropping
 *     under load is harmless — with the #5541 turn edges, user_prompt_submit
 *     already holds the embed in "working", so post_tool_use only freshens
 *     the detail line.
 *   - LIFECYCLE / must-deliver (session/subagent/notification/turn edges):
 *     generous bucket, 300/min + 60 burst. Naturally bounded by real
 *     transition rates even under heavy parallelism, so it never drops.
 *
 * PushManager's per-category limits are the second layer; Discord's own 429
 * handling is the third; the pre-auth per-IP ceiling below is the outer guard.
 */
const INGEST_WINDOW_MS = 60_000
const INGEST_MAX_EVENTS = 60
const INGEST_BURST = 10
const INGEST_LIFECYCLE_MAX_EVENTS = 300
const INGEST_LIFECYCLE_BURST = 60

/**
 * Event classes for the split per-source rate limit (#5675). KEEPALIVE is the
 * single droppable type; everything else is a meaningful transition. Unknown
 * types default to 'lifecycle' (fail safe — a new/unrecognized type must never
 * be silently dropped into the small keepalive bucket).
 */
const KEEPALIVE_EVENT_TYPES = new Set(['post_tool_use'])

/**
 * Classify an ingest event type for rate limiting. Exported for unit testing.
 * Anything not in the keepalive set — including unknown, new, or
 * undefined/empty types — classifies as 'lifecycle' (fail-safe: never
 * silently route a meaningful event into the droppable keepalive bucket).
 * @param {string | undefined} type
 * @returns {'keepalive' | 'lifecycle'}
 */
export function ingestEventClass(type) {
  return KEEPALIVE_EVENT_TYPES.has(type) ? 'keepalive' : 'lifecycle'
}

/**
 * Pre-auth per-IP ceiling (#5432 review S1/S2): the per-source buckets
 * above are keyed on a caller-chosen string, so a secret-holder rotating
 * `source` per request would otherwise mint a fresh bucket every time.
 * The per-IP limit is the hard total — sized above the per-source limit
 * because one machine legitimately runs several emitting sessions.
 */
const INGEST_IP_MAX_EVENTS = 240
const INGEST_IP_BURST = 30

/**
 * Event type → notification category + default title/body. Categories ride
 * the existing PushManager machinery (RATE_LIMITS in push.js) and map onto
 * Discord embed states via STATE_FOR_CATEGORY in discord-webhook-sink.js:
 *
 *   session_start  → session_online   (embed: online — DELETE old + fresh POST,
 *                                      the bash original's SessionStart)
 *   session_end    → session_offline  (embed: offline — routine PATCH)
 *   subagent_*     → session_activity (embed: online — routine PATCH, throttled;
 *                                      counting moves server-side in Phase 4)
 *   post_tool_use  → session_activity
 *   notification   → activity_waiting (existing category: input/approval needed —
 *                                      ping-worthy, like the bash Notification arm)
 *                    EXCEPT data.notificationType === 'idle_prompt' (#5439
 *                    GAP A) → activity_update (embed: idle — 🦀 ready ping
 *                    with idle→idle dedup, the bash idle_prompt arm)
 */
export const INGEST_CATEGORY_FOR_TYPE = {
  wave_complete: { category: 'continuation', title: 'Wave complete', body: 'Next session ready — continue from seed' },
  session_start: { category: 'session_online', title: 'Session online', body: 'External session started' },
  session_end: { category: 'session_offline', title: 'Session offline', body: 'External session ended' },
  subagent_start: { category: 'session_activity', title: 'Subagent started', body: 'A subagent is running' },
  subagent_stop: { category: 'session_activity', title: 'Subagent finished', body: 'A subagent completed' },
  notification: { category: 'activity_waiting', title: 'Input needed', body: 'Claude is waiting' },
  post_tool_use: { category: 'session_activity', title: 'Tool activity', body: 'Tool use completed' },
  // #5541 turn edges. user_prompt_submit is the authoritative turn START:
  // session_activity (online embed) so the embed flips off "Ready for input"
  // immediately, and it sets turn-in-flight for the (source, sessionId) so
  // the sink's GAP C idle-hold no longer applies. stop is the authoritative
  // turn END: activity_update (idle embed, 🦀 "Ready for input") — Stop fires
  // immediately, where Claude Code's idle Notification only fires after ~60s,
  // and it clears turn-in-flight. The existing idle→idle dedup in the sink
  // absorbs the later idle Notification.
  user_prompt_submit: { category: 'session_activity', title: 'Turn started', body: 'User submitted a prompt' },
  stop: { category: 'activity_update', title: 'Ready for input', body: 'Claude is waiting for input' },
}

/**
 * #5439 GAP A: the hooks' Notification emitter forwards the matcher
 * discriminator as data.notificationType. `idle_prompt` is the bash
 * original's highest-volume ping ("ready for input") and must ride the
 * activity_update category — the Discord sink maps it to the `idle` embed
 * state (project color, idle→idle dedup). `permission_prompt` (and any
 * payload without the discriminator) keeps the activity_waiting default
 * above (permission embed, always re-pings).
 */
export const INGEST_IDLE_PROMPT_MAPPING = {
  category: 'activity_update',
  title: 'Ready for input',
  body: 'Claude is waiting for input',
}

/** Default on-disk location for the ingest secret (0600, same-user reads). */
export function defaultIngestSecretPath() {
  return configPath('ingest-secret')
}

// Synchronous millisecond sleep (Atomics.wait on a throwaway SharedArrayBuffer) —
// used only in the rare ingest-secret create race, to yield the CPU so a concurrent
// winner's writeSync can land before we re-read its (briefly 0-byte) file.
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // SharedArrayBuffer/Atomics unavailable — skip the backoff; the retry loop's
    // own syscall overhead still spaces the reads.
  }
}

/**
 * #7246 / #7893 — enforce the 0600 mode + owner-uid boundary on the on-disk
 * ingest secret before it is ever trusted, matching the read-path precedent
 * `session-tokens.json` (`session-token-store.js`) and `credentials.json`
 * (`credential-store.js`) already hold: `ingest-secret` set 0600 at
 * exclusive create but never re-checked it on read, so a file widened later
 * (a restore that drops modes, a filesystem that can't express POSIX modes,
 * an operator `chmod`) was read and trusted regardless. This refuses rather
 * than silently repairs — a silently-rewritten mode gives the operator no
 * signal anything was ever wrong, and every sibling credential store in
 * this codebase refuses.
 *
 * #7893: the mode/owner check and the read itself go through
 * `readTrustedSecretFile` (trusted-file-read.js) — ONE `open(O_NOFOLLOW)` +
 * `fstat(fd)` + read from that same fd, never a `statSync(path)` followed by
 * a separate `readFileSync(path)`. The old two-step form left a window for
 * a process with write access to `~/.chroxy` to rename a different file (or
 * a symlink) over the path between the check and the read; a symlink is now
 * refused outright (ELOOP), never followed regardless of what its target's
 * mode is.
 *
 * Ways an existing file can fail to be trustworthy, each fail-CLOSED
 * (thrown, never a fall-through to "use the secret" or "mint a new one over
 * it" — a wrong mode is an operator problem to fix, not ours to paper over):
 *   - the mode is not exactly 0600 (POSIX only — win32 mode bits don't
 *     reflect NTFS ACLs, matches the #4144 carve-out every sibling store
 *     uses)
 *   - the file is owned by a uid other than the one this process runs as
 *     (POSIX only). Unprivileged, a symlink (or bind-mount) into another
 *     user's 0600 file already can't be READ — the OS refuses it. Running
 *     privileged (root), that protection disappears, so this check restores
 *     it explicitly.
 *   - the path is (or becomes) a symlink, or the open cannot otherwise be
 *     proven symlink-free (ELOOP from trusted-file-read.js)
 *   - the open/fstat itself fails for a reason other than "the file is
 *     gone" (permission denied on a path component, …) — an ENOENT is
 *     treated as "absent" by the caller (falls through to create-new); any
 *     other failure is refused rather than assumed absent.
 *
 * Returns `null` only for the absent case (caller falls through to the
 * create-new-secret path); returns the trimmed secret string when the file
 * is present, 0600, same-uid-owned, and symlink-free (or the POSIX-only
 * checks don't apply — win32).
 */
function readIngestSecretFile(secretPath) {
  const result = readTrustedSecretFile(secretPath, { mode: 0o600, checkOwner: true })
  if (result.status === 'absent') return null
  if (result.status === 'ok') return result.content.trim()

  // status === 'refused'
  if (result.code === 'EMODE') {
    throw new Error(`${secretPath} has mode ${result.mode.toString(8).padStart(3, '0')}; refusing to read (must be 0600)`)
  }
  if (result.code === 'EOWNER') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    throw new Error(`${secretPath} is owned by uid ${result.uid} rather than uid ${uid}; refusing to read`)
  }
  if (result.code === 'ELOOP') {
    throw new Error(`${secretPath} failed the symlink/identity check; refusing to read (${result.cause.message})`)
  }
  throw new Error(`unable to stat ${secretPath}: ${result.cause ? result.cause.message : result.code}`)
}

/**
 * Read the ingest secret from disk, generating + persisting it (0600,
 * temp+rename via writeFileRestricted) when missing. Throws on I/O failure
 * — callers decide whether that's fatal (the route fails closed; startup
 * logs and carries on).
 */
export function loadOrCreateIngestSecret(secretPath = defaultIngestSecretPath()) {
  const existing = readIngestSecretFile(secretPath)
  if (existing !== null && existing.length > 0) return existing
  const secret = randomBytes(32).toString('base64url')
  mkdirSync(dirname(secretPath), { recursive: true })
  // Atomic exclusive-create ('ax' fails with EEXIST if the file already exists) so
  // two concurrent first-starts can't each write a DIFFERENT secret: the old
  // existsSync+write check-then-act let the LAST writer win, silently invalidating
  // the first process's secret (and the emitters that already authenticated with
  // it). With 'ax' the FIRST writer wins; a loser re-reads the winner's secret.
  let fd
  try {
    fd = openSync(secretPath, 'ax', 0o600)
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      // The file already exists — re-read the winner's secret. An EMPTY read means
      // EITHER a corrupt / crashed-mid-write file OR a concurrent winner that just
      // created the 0-byte file via its own 'ax' but hasn't flushed its writeSync
      // yet. Retry briefly (yielding the CPU so the winner can be scheduled) so its
      // write lands and BOTH processes converge on the winner's secret — overwriting
      // here would clobber the winner's inode and re-open the very split-secret race.
      // #7246/#7893: same trusted read as above — the winner created this file via
      // 'ax' with an explicit 0o600, but nothing stops a chmod or a symlink-replace
      // landing between its create and our read, so re-verify (TOCTOU-safe) rather
      // than assume a freshly-'ax'-created file is still what it was.
      for (let attempt = 0; attempt < 10; attempt++) {
        const raced = readIngestSecretFile(secretPath)
        if (raced !== null && raced.length > 0) return raced
        if (attempt < 9) sleepSync(5)
      }
      // Still empty after the retry window — genuinely corrupt (not a live winner);
      // recover via the legacy temp+rename overwrite.
      writeFileRestricted(secretPath, secret + '\n')
      return secret
    }
    throw err
  }
  try {
    writeSync(fd, secret + '\n')
  } finally {
    closeSync(fd)
  }
  return secret
}

/**
 * Startup helper: make sure the secret file exists BEFORE any hook tries to
 * read it (chicken-and-egg: emitters authenticate with the file's content).
 * Never throws — ingest is an optional surface; a failure here just means
 * the route rejects everything (fail closed) until the operator fixes the
 * config dir. Never logs the secret itself.
 */
export function ensureIngestSecret(secretPath = defaultIngestSecretPath()) {
  try {
    loadOrCreateIngestSecret(secretPath)
    return true
  } catch (err) {
    log.warn(`Could not provision ingest secret at ${secretPath}: ${err.message}`)
    return false
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders })
  res.end(JSON.stringify(body))
}

/** 401, fail closed: no body detail, nothing about WHY auth failed. */
function sendUnauthorized(res) {
  res.writeHead(401)
  res.end()
}

/**
 * Resolve the secret the route compares against. `server._ingestSecret` is
 * the test seam; otherwise load (and lazily create) from
 * `server._ingestSecretPath` / the default path, cached on the server
 * object so the fs probe doesn't run per event. Returns null on failure —
 * the caller MUST reject (fail closed).
 */
export function resolveIngestSecret(server) {
  if (typeof server._ingestSecret === 'string' && server._ingestSecret.length > 0) {
    return server._ingestSecret
  }
  if (typeof server._ingestSecretCached === 'string') return server._ingestSecretCached
  try {
    const secret = loadOrCreateIngestSecret(server._ingestSecretPath || defaultIngestSecretPath())
    server._ingestSecretCached = secret
    return secret
  } catch (err) {
    log.warn(`Ingest secret unavailable: ${err.message}`)
    return null
  }
}

/**
 * Handle POST /api/events. Order of gates:
 *   1. bearer auth against the ingest secret (constant-time; 401, no detail)
 *   2. body size cap (413) + defensive JSON parse (400)
 *   3. IngestEventSchema validation (400 with field-level messages)
 *   4. per-source rate limit (429 + Retry-After)
 *   5. map type → category, derive project, dispatch into PushManager
 *
 * Responds 200 as soon as the event is dispatched — delivery (Discord
 * retries etc.) is the pipeline's business; hook emitters must stay fast
 * and fail-silent (<100ms budget in Phase 4).
 */
export function handleEventIngest(server, req, res) {
  // Pre-auth per-IP limit (#5432 review S1/S2), mirroring POST /permission's
  // #3980 limiter: caps total throughput per client BEFORE auth (cheap 429s
  // for brute-force probing) and — crucially — bounds the post-auth abuse
  // where a secret-holder rotates `source` per request to mint a fresh
  // per-source bucket each time. Wider window than per-source (several
  // concurrent sessions emit through one IP) but a hard ceiling all the same.
  // getRateLimitKey prefers the forwarded client IP for loopback/tunneled
  // peers so one noisy client can't exhaust everyone's bucket, and falls
  // back to the kernel socket address for direct peers (unspoofable).
  if (!server._ingestIpRateLimiter) {
    server._ingestIpRateLimiter = new RateLimiter({
      windowMs: INGEST_WINDOW_MS,
      maxMessages: INGEST_IP_MAX_EVENTS,
      burst: INGEST_IP_BURST,
      name: 'ingest-ip',
    })
  }
  const clientIp = getRateLimitKey(req.socket?.remoteAddress || '', req)
  {
    const { allowed, retryAfterMs } = server._ingestIpRateLimiter.check(clientIp)
    if (!allowed) {
      log.warn(`Rate limited POST /api/events from ${clientIp}`)
      sendJson(res, 429, { error: 'rate limited', retryAfterMs }, {
        'Retry-After': Math.ceil(retryAfterMs / 1000),
      })
      return
    }
  }

  const secret = resolveIngestSecret(server)
  const authHeader = req.headers['authorization'] || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  // safeTokenCompare on every request (even when the secret failed to load,
  // via the null → '' coercion rejecting) — no early-exit timing oracle and
  // no raw token ever logged.
  if (!secret || !safeTokenCompare(token, secret)) {
    log.warn('Rejected POST /api/events: invalid or missing ingest auth')
    sendUnauthorized(res)
    return
  }

  // utf8 decoding so multi-byte chars split across TCP chunks reassemble
  // correctly, and the cap below counts BYTES (Buffer.byteLength), not
  // UTF-16 code units — body.length undercounts non-ASCII ~3x.
  req.setEncoding('utf8')
  let body = ''
  let bodyBytes = 0
  let oversized = false
  req.on('data', (chunk) => {
    if (oversized) return
    bodyBytes += Buffer.byteLength(chunk, 'utf8')
    if (bodyBytes > MAX_INGEST_BODY_BYTES) {
      oversized = true
      // #5433: respond BEFORE teardown — destroying the socket here would
      // suppress 'end' and the client would see a reset instead of the 413.
      // The helper stops consumption and closes the connection after the
      // response flushes. Cap checked BEFORE append: the violating chunk is
      // never buffered, so `body` never exceeds the cap in memory.
      sendOversizeResponse(req, res, { error: 'body too large' })
      return
    }
    body += chunk
  })
  req.on('end', () => {
    // #5313 pattern: this callback runs on a later tick, OUTSIDE the HTTP
    // dispatch try/catch (#5312) — wrap everything so a throw here can't
    // escape to uncaughtException and take the daemon down.
    try {
      // #5433: the 413 was already sent from the 'data' handler.
      if (oversized) return

      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        sendJson(res, 400, { error: 'invalid JSON' })
        return
      }

      const result = IngestEventSchema.safeParse(parsed)
      if (!result.success) {
        const details = result.error.issues
          .slice(0, 10)
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        sendJson(res, 400, { error: 'invalid event', details })
        return
      }
      const event = result.data

      // Per-source rate limit, split into two class buckets (#5675) so a
      // flood of `post_tool_use` keepalives can't starve the must-deliver
      // transition events. Both lazily constructed so http-routes' mock
      // servers get them for free.
      //
      // `_ingestRateLimiter` is the KEEPALIVE bucket — this preserves the
      // documented pre-seed knob: ws-server (and existing tests) pre-seed
      // `_ingestRateLimiter` for tighter keepalive knobs, and that path keeps
      // working. The generous lifecycle bucket is the second limiter alongside.
      const eventClass = ingestEventClass(event.type)
      let limiter
      if (eventClass === 'keepalive') {
        if (!server._ingestRateLimiter) {
          server._ingestRateLimiter = new RateLimiter({
            windowMs: INGEST_WINDOW_MS,
            maxMessages: INGEST_MAX_EVENTS,
            burst: INGEST_BURST,
            name: 'ingest-keepalive',
          })
        }
        limiter = server._ingestRateLimiter
      } else {
        if (!server._ingestLifecycleRateLimiter) {
          server._ingestLifecycleRateLimiter = new RateLimiter({
            windowMs: INGEST_WINDOW_MS,
            maxMessages: INGEST_LIFECYCLE_MAX_EVENTS,
            burst: INGEST_LIFECYCLE_BURST,
            name: 'ingest-lifecycle',
          })
        }
        limiter = server._ingestLifecycleRateLimiter
      }
      // Independent token pools per class — keyed by class so neither can
      // starve the other.
      const { allowed, retryAfterMs } = limiter.check(`source:${event.source}:${eventClass}`)
      if (!allowed) {
        log.warn(`Rate limited POST /api/events from source "${event.source}" (${eventClass})`)
        sendJson(res, 429, { error: 'rate limited', retryAfterMs }, {
          'Retry-After': Math.ceil(retryAfterMs / 1000),
        })
        return
      }

      if (event.type === 'status') {
        const parsed = DeclaredStatusInputSchema.safeParse(event.data)
        if (!event.sessionId || !parsed.success) {
          sendJson(res, 400, { error: 'invalid status or missing sessionId' })
          return
        }
        const entry = server.sessionManager?.getSession(event.sessionId)
        // Ingest is write-only; only an exact managed session id is accepted.
        if (!entry) {
          sendJson(res, 404, { error: 'session not found' })
          return
        }
        const status = server.sessionManager.setDeclaredStatus(event.sessionId, parsed.data, 'hook')
        sendJson(res, status ? 200 : 400, { ok: !!status })
        return
      }

      const pushManager = server.pushManager

      let mapping = INGEST_CATEGORY_FOR_TYPE[event.type]
      // Schema enum and this map are kept in lockstep; belt-and-braces only.
      if (!mapping) {
        sendJson(res, 400, { error: 'invalid event', details: [`type: unsupported type ${event.type}`] })
        return
      }

      // Explicit `project` wins; otherwise derive from data.cwd (git-root
      // walk). The Discord sink's _projectKey prefers data.project, so this
      // is what keys the per-project status embed.
      const data = event.data || {}

      // #7105: bound the derived project HERE, at the single site that mints
      // it, rather than per-consumer. An explicit `event.project` is already
      // wire-capped at 256 by IngestEventSchema, but the derived branch is a
      // path BASENAME off a `cwd` capped at 4096 — so the same field arrives ~16x
      // over its own inbound contract, and the path need not exist on disk, so
      // NAME_MAX does not bound it either. Four consumers read this value
      // (SubagentCounter, TurnTracker, recordExternalSessionEvent, and
      // pushManager.send → the Discord embed title); #7104 clamped exactly one,
      // from the inside. Clamping at the derivation site bounds all four and
      // leaves the registry's own clamp as defence-in-depth for callers that
      // bypass ingest validation.
      const derivedProject = event.project
        || (typeof data.cwd === 'string' ? deriveProjectFromCwd(data.cwd) : null)
      const project = typeof derivedProject === 'string' && derivedProject.length > MAX_EXTERNAL_PROJECT_CHARS
        ? derivedProject.slice(0, MAX_EXTERNAL_PROJECT_CHARS)
        : derivedProject

      // Registry-only events feed the external-session registry and nothing
      // else (no push/Discord): (a) worktree-tagged events (the hooks emit them
      // so Claude Code desktop sessions, which live under .claude/worktrees/,
      // show up) — except subagent events, which keep the full path so the
      // per-project embed still counts them; (b) every event but
      // wave_complete/status when `notifications.ingest.forward` is false.
      const isSubagentEvent = event.type === 'subagent_start' || event.type === 'subagent_stop'
      const worktreeOnly = data.worktree === true && !isSubagentEvent && event.type !== 'wave_complete'
      const forwardDisabled = server.config?.notifications?.ingest?.forward === false
      const registryOnly = event.type !== 'wave_complete' && (worktreeOnly || forwardDisabled)

      if (!registryOnly && (!pushManager || typeof pushManager.send !== 'function')) {
        sendJson(res, 503, { error: 'notification pipeline unavailable' })
        return
      }

      const registryMeta = {
        project,
        cwd: typeof data.cwd === 'string' ? data.cwd : null,
        ts: typeof event.ts === 'number' ? event.ts : undefined,
        ...(typeof data.notificationType === 'string' ? { notificationType: data.notificationType } : {}),
      }

      if (worktreeOnly) {
        // Must not touch the per-project counters/tracker (they key the
        // Discord embed): behave as if the event never arrived.
        server.sessionManager?.recordExternalSessionEvent?.(event.type, event.source, event.sessionId, registryMeta)
        sendJson(res, 200, { ok: true, category: null, registryOnly: true })
        return
      }

      if (event.type === 'wave_complete') {
        const { duplicate } = recordContinuation(server, event)
        if (!duplicate) {
          Promise.resolve(pushManager.send('continuation', mapping.title, mapping.body,
            { seedPath: data.seedPath, cwd: data.cwd }, 'continuation'))
            .catch(() => log.warn('Continuation notification delivery failed'))
        }
        sendJson(res, 200, { ok: true, category: 'continuation' })
        return
      }

      // #5439 GAP A: split the Notification hook by its discriminator —
      // idle prompts are "ready for input" (idle embed), not approvals.
      if (event.type === 'notification' && data.notificationType === 'idle_prompt') {
        mapping = INGEST_IDLE_PROMPT_MAPPING
      }
      // Server-side subagent counting (#5413 Phase 4): fold subagent_start/
      // subagent_stop into the per-(source, sessionId) aggregate (session_end
      // clears it), and surface the active count on every event so the
      // Discord embed's `data.subagents` field and the notification text can
      // use it. Lazily constructed like the rate limiters; tests can pre-seed
      // `_subagentCounter` for clock injection.
      //
      // #5463: the surfaced count is the PER-PROJECT total, not the event's
      // own session count. The embed is keyed per project, and several
      // sessions emit into one project (main session + worktree agents
      // remapped to the parent by the hooks' GAP B filter) — stamping each
      // event with its own session's count made the embed flip between
      // unrelated numbers, and a zero from session B falsely fired session
      // A's armed count→0 ready re-ping. `project` here is the post-remap
      // name (explicit envelope project wins over cwd derivation), i.e. the
      // same key _projectKey uses for the embed. Events without a project
      // fall back to the per-session count — the embed key falls back to
      // the sessionId in that case too, so the scopes still match.
      if (!server._subagentCounter) {
        server._subagentCounter = new SubagentCounter()
      }
      const counted = server._subagentCounter.record(event.type, event.source, event.sessionId, project)
      const activeSubagents = project
        ? server._subagentCounter.getProjectTotal(project)
        : (counted !== null
          ? counted
          : server._subagentCounter.getCount(event.source, event.sessionId))

      // #5541: turn-in-flight tracking, wired exactly like the subagent
      // counter above. user_prompt_submit sets it, stop/session_end clear it;
      // the per-project aggregate (anyTurnInFlight) rides every event as
      // `data.turnInFlight` so the Discord sink can rescope its GAP C
      // idle-hold (the embed must stay online while the main agent is busy,
      // even when its subagents are still running). A daemon restart empties
      // this in-memory map, so the flag defaults to false — today's behavior.
      if (!server._turnTracker) {
        server._turnTracker = new TurnTracker()
      }
      server._turnTracker.record(event.type, event.source, event.sessionId, project)
      const turnInFlight = project
        ? server._turnTracker.anyTurnInFlight(project)
        : (event.sessionId ? server._turnTracker.isInFlight(event.source, event.sessionId) : false)

      // #5969 (epic #5422 phase 4): keep a point-in-time view of LIVE external
      // sessions so the Control Room mission-control view can render them as
      // read-only entries. Per-(source, sessionId), unlike the per-project
      // counters above — mission control lists individual sessions. Pure
      // observability; the SessionManager helper swallows its own errors.
      server.sessionManager?.recordExternalSessionEvent?.(event.type, event.source, event.sessionId, registryMeta)

      if (registryOnly) {
        sendJson(res, 200, { ok: true, category: null, registryOnly: true })
        return
      }

      const title = typeof data.title === 'string' && data.title.length > 0 ? data.title : mapping.title
      let notifyBody = typeof data.message === 'string' && data.message.length > 0 ? data.message : mapping.body
      if (event.sessionId) {
        if (event.type === 'subagent_start' || event.type === 'subagent_stop') {
          notifyBody = `${notifyBody} (${activeSubagents} active)`
        } else if (activeSubagents > 0) {
          notifyBody = `${notifyBody} — ${activeSubagents} subagent${activeSubagents === 1 ? '' : 's'} active`
        }
      }

      // #7123: `data` may carry its own `project` key (schema-legal up to
      // 4096 chars — 16x the 256 cap `event.project` gets from
      // IngestEventSchema). The clamped/derived `project` above is the only
      // value that may reach the payload under that name; when it is absent
      // (no envelope project AND no derivable data.cwd), the raw
      // `data.project` must not leak through in its place via the spread
      // below — strip it here rather than relying on the conditional
      // override to always win.
      const { project: _rawDataProject, ...dataWithoutProject } = data

      // Fire-and-forget: the pipeline owns delivery (category rate limits,
      // prefs, sink retries). A hard sink failure is logged, not surfaced —
      // emitters can't act on it anyway.
      Promise.resolve(
        pushManager.send(mapping.category, title, notifyBody, {
          ...dataWithoutProject,
          source: event.source,
          external: true,
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          ...(project ? { project } : {}),
          // `subagents` is the key the Discord sink already renders
          // (discord-webhook-sink.js `data.subagents` → embed field).
          ...(event.sessionId ? { subagents: activeSubagents } : {}),
          // #5541: per-project turn-in-flight flag — the Discord sink reads
          // `data.turnInFlight` to decide whether GAP C's idle-hold applies.
          turnInFlight,
          ts: event.ts,
        })
      ).then((ok) => {
        if (ok === false) log.warn(`Ingest event ${event.type} from "${event.source}" failed sink delivery`)
      }).catch((err) => {
        log.warn(`Ingest event ${event.type} dispatch error: ${err?.message || err}`)
      })

      sendJson(res, 200, { ok: true, category: mapping.category, ...(project ? { project } : {}) })
    } catch (err) {
      log.error(`POST /api/events handler error: ${err?.stack || err}`)
      if (!res.headersSent) {
        try { sendJson(res, 500, { error: 'Internal server error' }) } catch { /* torn down */ }
      } else {
        try { res.end() } catch { /* already ended */ }
      }
    }
  })
}
