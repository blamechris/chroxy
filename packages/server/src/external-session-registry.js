/**
 * External-session registry (#5969, epic #5422 phase 4).
 *
 * The `POST /api/events` ingest (#5413) makes the daemon aware of Claude Code
 * sessions it did NOT launch — plain `claude` runs whose @chroxy/claude-hooks
 * emitters POST SessionStart/UserPromptSubmit/SubagentStart/Stop/SessionEnd.
 * That epic scoped those events to the notification pipeline only; this small
 * in-memory aggregate keeps a point-in-time picture of the LIVE external
 * sessions so the Control Room mission-control view can render them as
 * READ-ONLY entries alongside daemon-managed ones.
 *
 * Fidelity is whatever the hook stream provides — there is no PTY/control
 * handle for a session chroxy didn't launch, so entries carry only:
 *   - project / cwd (for grouping + display; latest non-empty wins)
 *   - status — 'waiting' while the session is blocked on a permission prompt
 *     (a `notification` event whose notificationType is 'permission_prompt' or
 *     absent; wins over running/idle; cleared by post_tool_use,
 *     user_prompt_submit, stop, or an 'idle_prompt' notification — subagent
 *     events do NOT clear it), else 'running' while a turn is in flight
 *     (user_prompt_submit until stop/session_end), else 'idle'. External
 *     sessions can't surface 'failed' (no respawn signal crosses the hook wire).
 *   - subagents — active count, folded from subagent_start/subagent_stop
 *     exactly like {@link SubagentCounter} (floored at 0; stops can outnumber
 *     starts after a daemon restart)
 *   - lastActivityTs — the newest event's `ts` (or arrival time)
 *
 * Lifecycle mirrors SubagentCounter so abandoned sessions can't pin memory:
 *   - session_end → entry removed (the session is gone)
 *   - stale-entry expiry — entries untouched for ttlMs are swept lazily on
 *     access (a crashed CLI that never sent session_end ages out)
 *   - hard cap on entries — oldest-touched evicted first (the key space is
 *     attacker-influenced via sessionId, so it stays bounded even though the
 *     ingest route is bearer-gated and rate-limited)
 *
 * Events without a sessionId are ignored — there is nothing to key on.
 *
 * Known limit: ANY post_tool_use clears 'waiting', so a denied prompt (no tool
 * runs) stays 'waiting' until the session's next event.
 */

import { compositeKey } from './utils/composite-key.js'

/** Default time-to-live for an untouched entry. */
export const EXTERNAL_SESSION_TTL_MS = 2 * 60 * 60 * 1000 // 2h

/** Hard ceiling on tracked (source, sessionId) entries. */
export const EXTERNAL_SESSION_MAX_ENTRIES = 1000

/** Minimum interval between lazy sweeps (avoids a full scan per event). */
const SWEEP_INTERVAL_MS = 60 * 1000

/**
 * #7086 — cap for `project` and the derived display `name`, matching the
 * INBOUND cap the ingest envelope already enforces on an explicit
 * `project` (`IngestEventSchema`: `z.string().min(1).max(256)`).
 *
 * Every other field arrives pre-validated: `source` (<=64, charset-restricted),
 * `sessionId` (<=256) and `data.cwd` (<=4096) are checked by
 * `IngestEventSchema.safeParse` before the sole caller reaches us
 * (`event-ingest.js` -> `SessionManager.recordExternalSessionEvent`).
 *
 * `project` is the exception because it is DERIVED, not taken from the
 * envelope: `event.project || deriveProjectFromCwd(data.cwd)`. The explicit
 * branch is capped at 256; the derived branch is a path basename, so a
 * wire-legal 4096-char `cwd` yields a project of nearly 4096 — a value this
 * server's own inbound contract would have refused. (The path need not exist
 * on disk, so NAME_MAX does not bound it: the emitting session may be on
 * another machine, or the directory since deleted.)
 *
 * Clamping HERE rather than only at the schema keeps the two boundaries
 * honest in the same direction, and is what makes the outbound `.max(256)`
 * safe to add: capping the schema alone would have made an over-long project
 * reject the WHOLE `external_sessions_snapshot`, blanking the mission-control
 * panel for every session in it, not just the offending one.
 */
export const MAX_EXTERNAL_PROJECT_CHARS = 256

/** Wire caps for the pre-validated identity fields (see MAX_EXTERNAL_PROJECT_CHARS). */
export const MAX_EXTERNAL_SOURCE_CHARS = 64
export const MAX_EXTERNAL_SESSION_ID_CHARS = 256

/** Clamp a string to `max` chars; pass through null/non-strings unchanged. */
function clampChars(value, max) {
  return typeof value === 'string' && value.length > max ? value.slice(0, max) : value
}

function basename(p) {
  if (typeof p !== 'string' || p.length === 0) return null
  const trimmed = p.replace(/[/\\]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const base = idx >= 0 ? trimmed.slice(idx + 1) : trimmed
  return base.length > 0 ? base : null
}

export class ExternalSessionRegistry {
  constructor({ ttlMs = EXTERNAL_SESSION_TTL_MS, maxEntries = EXTERNAL_SESSION_MAX_ENTRIES, now = Date.now } = {}) {
    this._ttlMs = ttlMs
    this._maxEntries = maxEntries
    this._now = now
    /** @type {Map<string, { source: string, sessionId: string, project: string|null, cwd: string|null, turnInFlight: boolean, awaitingPermission: boolean, subagents: number, lastActivityTs: number, touchedAt: number }>} */
    this._entries = new Map()
    this._lastSweepAt = 0
  }

  _key(source, sessionId) {
    // Length-prefixed, plain-ASCII encoding (#7103). The previous key was a
    // literal-NUL join: it hid this file from every NUL-sniffing code search,
    // and it aliased distinct pairs whenever a part contained the separator.
    return compositeKey(source, sessionId)
  }

  _sweep(force = false) {
    const now = this._now()
    if (!force && now - this._lastSweepAt < SWEEP_INTERVAL_MS) return
    this._lastSweepAt = now
    for (const [key, entry] of this._entries) {
      if (now - entry.touchedAt > this._ttlMs) this._entries.delete(key)
    }
  }

  _evictIfFull() {
    if (this._entries.size < this._maxEntries) return
    this._sweep(true)
    while (this._entries.size >= this._maxEntries) {
      // Map iteration is insertion-ordered; entries are re-inserted on touch,
      // so the first key is the least recently touched.
      const oldest = this._entries.keys().next().value
      this._entries.delete(oldest)
    }
  }

  /**
   * Fold one ingested event into the registry. No-ops (returns false) when the
   * event has no sessionId; otherwise updates/creates the entry and returns
   * true. `meta.project` / `meta.cwd` overwrite the entry's values only when
   * non-empty (latest wins). `meta.ts` (epoch ms) sets lastActivityTs. `meta.notificationType`
   * (string|undefined) discriminates a `notification` event.
   */
  record(type, source, sessionId, meta = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    this._sweep()
    const key = this._key(source, sessionId)
    if (type === 'session_end') {
      this._entries.delete(key)
      return true
    }
    const prev = this._entries.get(key)
    const now = this._now()
    // Clamped on the way IN so the bound also applies to retained memory: the
    // registry holds up to EXTERNAL_SESSION_MAX_ENTRIES entries, and the key
    // space is attacker-influenced (see the header note on eviction).
    const project = clampChars(
      typeof meta.project === 'string' && meta.project.length > 0 ? meta.project : (prev?.project ?? null),
      MAX_EXTERNAL_PROJECT_CHARS,
    )
    const cwd = typeof meta.cwd === 'string' && meta.cwd.length > 0 ? meta.cwd : (prev?.cwd ?? null)
    let turnInFlight = prev?.turnInFlight ?? false
    if (type === 'user_prompt_submit') turnInFlight = true
    else if (type === 'stop') turnInFlight = false
    let awaitingPermission = prev?.awaitingPermission ?? false
    if (type === 'notification') {
      const nt = meta.notificationType
      if (nt === 'idle_prompt') awaitingPermission = false
      else if (nt === 'permission_prompt' || nt === undefined || nt === null || nt === '') awaitingPermission = true
    } else if (type === 'post_tool_use' || type === 'user_prompt_submit' || type === 'stop') {
      awaitingPermission = false
    }
    let subagents = prev?.subagents ?? 0
    if (type === 'subagent_start') subagents += 1
    else if (type === 'subagent_stop') subagents = Math.max(0, subagents - 1)
    const lastActivityTs = typeof meta.ts === 'number' && Number.isFinite(meta.ts) ? meta.ts : now
    // Delete-then-set keeps Map order = least-recently-touched first.
    this._entries.delete(key)
    this._evictIfFull()
    this._entries.set(key, {
      source,
      sessionId,
      project,
      cwd,
      turnInFlight,
      awaitingPermission,
      subagents,
      lastActivityTs,
      touchedAt: now,
    })
    return true
  }

  /** Remove every entry (any source) whose sessionId matches. Returns the count removed. */
  dropBySessionId(sessionId) {
    let n = 0
    for (const [key, entry] of this._entries) {
      if (entry.sessionId === sessionId) { this._entries.delete(key); n++ }
    }
    return n
  }

  /**
   * Live external sessions, newest-activity first. Each is a plain object
   * shaped for the mission-control view's read-only section: a display `name`
   * (project → cwd basename → short sessionId), `status` ('running' | 'idle' | 'waiting'),
   * `cwd`, `subagents`, and `lastActivityTs`. Expired entries are dropped as
   * they're encountered.
   */
  getSessions() {
    this._sweep(true)
    const out = []
    for (const entry of this._entries.values()) {
      // `entry.project` is already clamped at record(); the basename fallback
      // is NOT — a 4096-char `cwd` can be a single component — so clamp the
      // resolved name rather than trusting the branch it came from.
      const name = clampChars(
        entry.project || basename(entry.cwd) || `external:${entry.sessionId.slice(0, 8)}`,
        MAX_EXTERNAL_PROJECT_CHARS,
      )
      out.push({
        // Clamped defensively. `source`/`sessionId` arrive pre-validated by
        // IngestEventSchema today, so these are no-ops on every current path —
        // but that is a CALLER-side invariant this module cannot enforce, and
        // the outbound `.max()` on them is load-bearing: one over-long value
        // rejects the whole `external_sessions_snapshot` array, blanking the
        // panel for every session in it. Relying on an unenforced invariant to
        // prevent exactly the failure this file exists to prevent is the gap
        // the #7086 review called out.
        source: clampChars(entry.source, MAX_EXTERNAL_SOURCE_CHARS),
        sessionId: clampChars(entry.sessionId, MAX_EXTERNAL_SESSION_ID_CHARS),
        name,
        project: entry.project,
        cwd: entry.cwd,
        status: entry.awaitingPermission ? 'waiting' : (entry.turnInFlight ? 'running' : 'idle'),
        subagents: entry.subagents,
        lastActivityTs: entry.lastActivityTs,
      })
    }
    out.sort((a, b) => b.lastActivityTs - a.lastActivityTs)
    return out
  }

  /** Number of tracked entries (tests + observability). */
  get size() {
    return this._entries.size
  }
}
