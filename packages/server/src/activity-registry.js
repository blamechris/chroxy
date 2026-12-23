/**
 * #5160 — per-session activity registry (Control Room phase 1).
 *
 * A thin UNIFYING layer over the in-flight signals BaseSession already
 * emits. It does NOT track anything the session doesn't already know — it
 * maps the existing lifecycle events into the `ActivityEntry` wire shape
 * (#5161, `@chroxy/protocol`) and produces the two activity-tree messages
 * the WS layer forwards verbatim, via two distinct mechanisms:
 *
 *   - `activity_delta { sessionId, schemaVersion, op, entry }` — EMITTED (as
 *     an `activity_delta` event on the owning session) on every change. `op`
 *     is `started` / `updated` / `ended`; the FULL entry rides every op so
 *     the downstream reducer (#5162) is a pure upsert-by-id and self-heals a
 *     dropped delta.
 *   - `activity_snapshot { sessionId, schemaVersion, entries }` — the full
 *     current tree. NOT emitted as an event; it is BUILT on demand via
 *     `getSnapshotMessage()` (surfaced as `BaseSession.getActivitySnapshot()`)
 *     and sent to a fresh subscriber / on resync by `ws-history.sendSessionInfo`,
 *     mirroring the `background_work_changed` full-snapshot philosophy so a
 *     late joiner never reconciles deltas against a separate snapshot.
 *
 * The signals it unifies (all already emitted by BaseSession / providers):
 *   - `tool_start` / `tool_result`     → long-running tool calls (#4628)
 *   - `agent_spawned` / `agent_completed` → Task subagents (#5016/#5060)
 *   - `background_work_changed`        → backgrounded Bash shells (#4307)
 *   - `permission_request` / `user_question` / `permission_resolved`
 *                                      → the `blocked` status (waiting on
 *                                        the user)
 *
 * Dedup note: a `Task` tool fires BOTH `tool_start` (kind `tool`) AND
 * `agent_spawned` (kind `agent`) on the SAME toolUseId. The registry treats
 * `agent_spawned` as authoritative and upgrades the `tool` node to an
 * `agent` node in place (same id) rather than carrying two nodes for one
 * unit of work. The matching `tool_result` (or `agent_completed`) then
 * terminates the agent node.
 *
 * Lifetime: one registry per session, owned by BaseSession. It holds NO
 * timers and NO external refs; `reset()` (turn-end) and `clear()` (destroy)
 * end transient work. The session decision survives reset and is rehydrated
 * from SessionManager declaredStatus; other underlying signals are all
 * transient/in-memory (see #4307/#4417). A restart reconstructs only the
 * durable decision; OS-level work remains owned by the provider.
 */

import { ACTIVITY_SCHEMA_VERSION, isExplicitNoDecision, wasStoppedByUser, wasTurnTerminated } from '@chroxy/protocol'

// Prefix for shell entry ids so a shell token (e.g. `brk57kt6pm`) can never
// collide with a tool_use id in the flat entry map.
const SHELL_ID_PREFIX = 'shell:'
// Prefix for permission / question (blocked) entry ids — keyed by the
// permission requestId or the AskUserQuestion synthetic toolUseId.
const BLOCKED_ID_PREFIX = 'blocked:'

/**
 * @typedef {import('@chroxy/protocol').ActivityEntry} ActivityEntry
 */

export class ActivityRegistry {
  /**
   * @param {object} opts
   * @param {string} opts.sessionId — the session this registry tracks. Carried
   *   on every emitted message. May be empty at construction (SDK sessions
   *   learn their id on `init`); `setSessionId` updates it later.
   * @param {(event: string, payload: object) => void} opts.emit — bound emitter
   *   (the owning session's `this.emit`). Kept as an injected function so the
   *   registry is unit-testable without a real session.
   */
  constructor({ sessionId = '', emit } = {}) {
    if (typeof emit !== 'function') {
      throw new TypeError('ActivityRegistry requires an emit function')
    }
    this._sessionId = typeof sessionId === 'string' ? sessionId : ''
    this._emit = emit
    /** @type {Map<string, ActivityEntry>} */
    this._entries = new Map()
    // #7340: ids of `agent` nodes that OUTLIVE their turn (a confirmed-
    // backgrounded subagent). Kept beside the entries, not on them, because an
    // `ActivityEntry` is the wire shape and this is server-side bookkeeping.
    // See `setAgentOutlivesTurn`.
    this._outlivesTurn = new Set()
    this._decisionEndedAt = 0
  }

  /**
   * Update the session id (SDK sessions only learn it on `init`). Existing
   * entries are unaffected; only future emitted messages carry the new id.
   * @param {string} sessionId
   */
  setSessionId(sessionId) {
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      this._sessionId = sessionId
    }
  }

  /**
   * Current entries as a plain array (flat list; the tree is reconstructed
   * client-side from `parentId`). Returned in insertion order so the most
   * recently started work sorts last, but consumers MUST NOT depend on order.
   * @returns {ActivityEntry[]}
   */
  getEntries() {
    return Array.from(this._entries.values()).map((e) => ({ ...e }))
  }

  /**
   * #5269: a single entry by id (a defensive copy), or null. Used by the
   * control-action path to map an `activityId` from the client back to a
   * tracked node so it can decide whether/how the node is cancellable.
   * @param {string} id
   * @returns {ActivityEntry|null}
   */
  getEntry(id) {
    const entry = this._entries.get(id)
    return entry ? { ...entry } : null
  }

  /**
   * Build the `activity_snapshot` message for a fresh subscriber / resync.
   * Always returns a valid message (empty `entries` is the legitimate
   * "no in-flight activity" state, never omitted).
   * @returns {{ type: 'activity_snapshot', sessionId: string, schemaVersion: number, entries: ActivityEntry[] }}
   */
  getSnapshotMessage() {
    return {
      type: 'activity_snapshot',
      sessionId: this._sessionId,
      schemaVersion: ACTIVITY_SCHEMA_VERSION,
      entries: this.getEntries(),
    }
  }

  // --- signal handlers ------------------------------------------------------

  /**
   * A tool_use began streaming. Creates a `running` `tool` node unless the
   * id is already an `agent` node (a Task — `agent_spawned` is authoritative
   * and may land before or after `tool_start` depending on the provider).
   * @param {{ toolUseId?: string, tool?: string }} data
   */
  onToolStart(data) {
    const toolUseId = data?.toolUseId
    if (!isNonEmptyString(toolUseId)) return
    const existing = this._entries.get(toolUseId)
    // Already an agent node for this id → the Task signal wins, leave it.
    if (existing && existing.kind === 'agent') return
    const label = isNonEmptyString(data.tool) ? data.tool : ''
    this._upsert({
      id: toolUseId,
      kind: 'tool',
      label,
      status: 'running',
      startedAt: Date.now(),
      outputRef: { kind: 'tool_use', id: toolUseId },
    })
  }

  /**
   * A tool_use returned a result. Terminates the matching node (tool OR the
   * upgraded agent node sharing the toolUseId). `isError` → `failed`, else
   * `done`; a call a turn termination cut off (`terminatedReason`, #9816) carries
   * the reason: `done` for a person's Stop, `failed` for any other termination. Unknown ids are a no-op (e.g. a result for a tool whose start we
   * never saw).
   * @param {{ toolUseId?: string, isError?: boolean }} data
   */
  onToolResult(data) {
    const toolUseId = data?.toolUseId
    if (!isNonEmptyString(toolUseId)) return
    // If this id is an agent node, drain its child tools first so the tree
    // never strands a child beneath a terminated parent.
    const existing = this._entries.get(toolUseId)
    if (existing && existing.kind === 'agent') {
      // #7340: ...unless it outlives its turn. A backgrounded subagent's
      // tool_result reports that the task STARTED, not that it finished, so
      // ending the node here would retire a subagent that is still running.
      // `agent_completed` (from the provider's `task_notification`) is its
      // only terminal signal — and its children are still running too, so
      // they are not drained either.
      if (this._outlivesTurn.has(toolUseId)) return
      this._endChildrenOf(toolUseId)
    }
    this._end(toolUseId, toolResultStatus(data), terminationExtra(data))
  }

  /**
   * A Task subagent was spawned. Authoritative for the toolUseId: if a `tool`
   * node already exists for it (the Task's own tool_start), upgrade it to an
   * `agent` node in place; otherwise create a fresh `agent` node.
   * @param {{ toolUseId?: string, description?: string, startedAt?: number }} data
   */
  /**
   * #7340: mark (or unmark) an agent node as one that OUTLIVES ITS TURN.
   *
   * A confirmed-backgrounded subagent keeps running after the turn that
   * spawned it ends, so two things that normally terminate an `agent` node
   * must not: the turn-end `reset()` sweep, and `onToolResult`. The second is
   * the one that actually bites — a backgrounded `Agent` returns its
   * tool_result the moment the task STARTS ("task started in background"), so
   * without this the node was ended within milliseconds of being created,
   * `cancelActivity` answered `not-found` for the entire time the subagent
   * ran, and the Control Room tree disagreed with the badge list. `#4307`
   * gives backgrounded shells the same standing via `kind === 'shell'`.
   *
   * The registry does NOT derive this — it is TOLD, by the one place that
   * decides it (`BaseSession._trackAgent`, off the provider's own
   * `task_started`). A second derivation here is how the two would drift.
   *
   * Held beside the entries rather than on them: an `ActivityEntry` is the
   * wire shape, and this is server-side bookkeeping that must not leak into
   * `activity_delta` / `activity_snapshot`.
   *
   * Cleared by `onAgentCompleted` (the agent's real terminal signal) and by
   * `clear()`, so a completed agent stops being exempt from anything.
   *
   * @param {string} toolUseId
   * @param {boolean} outlives
   */
  setAgentOutlivesTurn(toolUseId, outlives) {
    if (!isNonEmptyString(toolUseId)) return
    if (outlives) this._outlivesTurn.add(toolUseId)
    else this._outlivesTurn.delete(toolUseId)
  }

  onAgentSpawned(data) {
    const toolUseId = data?.toolUseId
    if (!isNonEmptyString(toolUseId)) return
    const existing = this._entries.get(toolUseId)
    // Preserve the original start time if the tool_start landed first.
    const startedAt = sanitizeTimestamp(data.startedAt)
      ?? existing?.startedAt
      ?? Date.now()
    this._upsert({
      id: toolUseId,
      kind: 'agent',
      label: isNonEmptyString(data.description) ? data.description : (existing?.label ?? ''),
      status: 'running',
      startedAt,
      outputRef: { kind: 'tool_use', id: toolUseId },
    })
  }

  /**
   * A Task subagent finished. Terminates the agent node as `done` (the
   * subagent's own failure surfaces separately via the Task tool_result;
   * `agent_completed` is the lifecycle-clear signal, not an error signal).
   * @param {{ toolUseId?: string }} data
   */
  onAgentCompleted(data) {
    const toolUseId = data?.toolUseId
    if (!isNonEmptyString(toolUseId)) return
    // #7340: the agent's real terminal signal — it no longer outlives anything.
    this._outlivesTurn.delete(toolUseId)
    // End any child tool nodes still open under this agent first, so the
    // tree drains leaf-up and no orphaned child outlives its parent.
    this._endChildrenOf(toolUseId)
    this._end(toolUseId, 'done')
  }

  /**
   * #5016 — a Task subagent's intermediate wire event, relayed by the parent
   * under `agent_event` and tagged with the parent's `parentToolUseId`. This
   * is the session→agent→tool hierarchy signal: a child `tool_start` /
   * `tool_result` nested inside the parent agent. We surface only the
   * tool lifecycle (the structural nodes); `stream_delta` / `tool_input_delta`
   * are output noise, not activity nodes.
   *
   * Child ids are namespaced by the parent (`<parentId>::<childToolUseId>`)
   * so two subagents running the same tool can't collide, and a child node
   * is dropped if its parent agent isn't (or is no longer) tracked — a child
   * tool only makes sense under a live agent.
   *
   * @param {{ parentToolUseId?: string, type?: string, payload?: object }} data
   */
  onAgentEvent(data) {
    const parentId = data?.parentToolUseId
    if (!isNonEmptyString(parentId)) return
    const childType = data?.type
    const payload = (data?.payload && typeof data.payload === 'object') ? data.payload : {}
    if (childType === 'tool_start') {
      const childToolUseId = payload.toolUseId
      if (!isNonEmptyString(childToolUseId)) return
      // Only nest under a parent agent we're actually tracking — a child
      // tool with no live parent would be an orphan in the tree.
      if (!this._entries.has(parentId)) return
      const id = childActivityId(parentId, childToolUseId)
      this._upsert({
        id,
        kind: 'tool',
        label: isNonEmptyString(payload.tool) ? payload.tool : '',
        status: 'running',
        startedAt: Date.now(),
        parentId,
        outputRef: { kind: 'tool_use', id: childToolUseId },
      })
    } else if (childType === 'tool_result') {
      const childToolUseId = payload.toolUseId
      if (!isNonEmptyString(childToolUseId)) return
      this._end(childActivityId(parentId, childToolUseId), toolResultStatus(payload), terminationExtra(payload))
    }
  }

  /**
   * Reconcile backgrounded-shell entries against the full pending snapshot
   * BaseSession emits on `background_work_changed`. Adds entries for newly
   * pending shells (started delta) and ends entries for shells no longer
   * pending (ended/done delta). The snapshot is authoritative — this is a
   * set-reconciliation, not an incremental diff, so a dropped event self-heals
   * on the next snapshot.
   * @param {{ pending?: Array<{ shellId?: string, startedAt?: number, command?: string }> }} data
   */
  onBackgroundWorkChanged(data) {
    const pending = Array.isArray(data?.pending) ? data.pending : []
    const seen = new Set()
    for (const shell of pending) {
      const shellId = shell?.shellId
      if (!isNonEmptyString(shellId)) continue
      const id = SHELL_ID_PREFIX + shellId
      seen.add(id)
      if (this._entries.has(id)) continue // already tracked; preserve startedAt
      this._upsert({
        id,
        kind: 'shell',
        label: isNonEmptyString(shell.command) ? shell.command : '',
        status: 'running',
        startedAt: sanitizeTimestamp(shell.startedAt) ?? Date.now(),
        outputRef: { kind: 'shell', id: shellId },
      })
    }
    // End any shell entry that's no longer in the pending snapshot.
    for (const [id, entry] of this._entries) {
      if (entry.kind !== 'shell') continue
      if (seen.has(id)) continue
      this._end(id, 'done')
    }
  }

  /**
   * A tool is blocked waiting on a user permission decision. Creates a
   * `blocked` node keyed by the requestId so the Control Room can flag
   * "needs attention" without inferring it from elapsed time. Resolved via
   * `onPermissionResolved`.
   * @param {{ requestId?: string, tool?: string, description?: string }} data
   */
  onPermissionRequest(data) {
    const requestId = data?.requestId
    if (!isNonEmptyString(requestId)) return
    const label = isNonEmptyString(data.description)
      ? data.description
      : (isNonEmptyString(data.tool) ? data.tool : '')
    this._upsert({
      id: BLOCKED_ID_PREFIX + requestId,
      kind: 'tool',
      label,
      status: 'blocked',
      startedAt: Date.now(),
    })
  }

  /**
   * An AskUserQuestion is blocked waiting on the user. Same `blocked` model
   * as a permission request, keyed by the synthetic question toolUseId.
   * @param {{ toolUseId?: string }} data
   */
  onUserQuestion(data) {
    const toolUseId = data?.toolUseId
    if (!isNonEmptyString(toolUseId)) return
    this._upsert({
      id: BLOCKED_ID_PREFIX + toolUseId,
      kind: 'tool',
      label: 'Waiting for your answer',
      status: 'blocked',
      startedAt: Date.now(),
    })
  }

  /**
   * A pending permission / question was resolved (approved, denied, timed
   * out, or aborted). Ends the matching blocked node. A `deny`/`timeout`/
   * `aborted` resolution is `failed`; an approval is `done` (the subsequent
   * tool_start, if any, creates its own running node). The payload carries
   * EITHER `requestId` (permission) OR `toolUseId` (question).
   * @param {{ requestId?: string, toolUseId?: string, decision?: string, reason?: string }} data
   */
  onPermissionResolved(data) {
    const key = isNonEmptyString(data?.requestId)
      ? data.requestId
      : (isNonEmptyString(data?.toolUseId) ? data.toolUseId : null)
    if (!key) return
    const denied = data?.decision === 'deny'
      || data?.reason === 'timeout'
      || data?.reason === 'aborted'
      || data?.reason === 'stopped'
    this._end(BLOCKED_ID_PREFIX + key, denied ? 'failed' : 'done')
  }

  /**
   * A pending permission request EXPIRED (session hard-timeout force-cleared
   * it). Ends the blocked node as `failed` — an expired request is an
   * abandoned one, the same terminal class as a deny/timeout. Without this the
   * node would only clear via the turn-end `reset()` sweep and be misreported
   * as `done`.
   * @param {{ requestId?: string }} data
   */
  onPermissionExpired(data) {
    const requestId = data?.requestId
    if (!isNonEmptyString(requestId)) return
    this._end(BLOCKED_ID_PREFIX + requestId, 'failed')
  }

  getDecisionState() {
    const startedAt = this._entries.get('decision:session')?.startedAt
    if (startedAt === undefined && this._decisionEndedAt === 0) return undefined
    return { ...(startedAt !== undefined ? { startedAt } : {}), endedAt: this._decisionEndedAt }
  }

  restoreDecisionState(status, state) {
    const timestamp = (value) => Number.isSafeInteger(value) && value >= 0
    this._decisionEndedAt = timestamp(state?.endedAt) ? state.endedAt : 0
    const startedAt = timestamp(state?.startedAt) && state.startedAt > this._decisionEndedAt ? state.startedAt : undefined
    // Fence off the old false lifetime for clients that saw it before restart.
    if (startedAt !== undefined && isExplicitNoDecision(status?.decision)) this._decisionEndedAt = startedAt
    this.onDeclaredStatus(status, startedAt)
  }

  /** One durable, session-level decision; permission/question ids stay separate. */
  onDeclaredStatus(status, restoredStartedAt) {
    const id = 'decision:session'
    if (!status?.decision || isExplicitNoDecision(status.decision)) {
      this._end(id, 'done')
      return
    }
    const existing = this._entries.get(id)
    if (existing?.label === status.decision) return
    this._upsert({
      id,
      kind: 'decision',
      label: status.decision,
      status: 'blocked',
      startedAt: existing?.startedAt ?? restoredStartedAt ?? Math.max(status.updatedAt, this._decisionEndedAt + 1),
    })
  }

  // --- lifecycle ------------------------------------------------------------

  /**
   * Turn-end reconciliation. Ends any non-shell entry still marked
   * `running`/`blocked` as `done` — at turn end the model has stopped, so a
   * lingering tool/agent/blocked node is an orphan (mirrors BaseSession's
   * `_sweepUnresolvedToolStarts`). Shell entries SURVIVE turn-end on purpose
   * (#4307: a backgrounded shell outlives the turn that spawned it; it clears
   * via `onBackgroundWorkChanged`).
   *
   * #7340 extends that carve-out to agents marked by `setAgentOutlivesTurn` —
   * a confirmed-backgrounded `Agent`, which outlives its turn for exactly the
   * reason a backgrounded shell does.
   *
   * It reads the marks rather than taking a set from the caller, and the
   * ordering in `BaseSession._clearMessageState` is what keeps the two
   * surfaces identical: `_completeAgents` runs FIRST, and every agent it
   * completes emits `agent_completed`, which clears that agent's mark. So by
   * the time this runs, exactly the agents that survived the badge sweep are
   * still marked. On a provider-death path `_completeAgents` drains all of
   * them, no marks remain, and this is pre-#7340 behaviour exactly.
   *
   * A marked agent's CHILD tool nodes are spared with it. `onAgentEvent` nests
   * a subagent's own `tool_start`s under the parent's id, and a child of a
   * still-running parent is not an orphan — ending it would drain the live
   * subagent's subtree and leave a running `Agent` node with every step under
   * it falsely marked done. Terminating the parent later still drains them:
   * `onAgentCompleted` calls `_endChildrenOf` first.
   */
  reset() {
    // Snapshot the ids first so `_end`'s delete-while-iterate is safe even if
    // a delta listener re-enters the registry.
    const toEnd = []
    for (const [id, entry] of this._entries) {
      if (entry.kind === 'shell' || entry.kind === 'decision') continue
      if (this._outlivesTurn.has(id) || (entry.parentId && this._outlivesTurn.has(entry.parentId))) continue
      toEnd.push(id)
    }
    for (const id of toEnd) {
      this._end(id, 'done')
    }
  }

  /**
   * Session destroy. Ends EVERY remaining entry (including shells — the
   * session is gone, so nothing is still in flight) and empties the map.
   */
  clear() {
    // #7340: drop the outlives-turn marks first, so `_end` terminates every
    // node including a backgrounded agent's — the session is gone, nothing is
    // still in flight, and a surviving mark would leak into a reused registry.
    this._outlivesTurn.clear()
    for (const id of Array.from(this._entries.keys())) {
      this._end(id, 'done')
    }
    this._entries.clear()
  }

  // --- internals ------------------------------------------------------------

  /**
   * Insert or replace an entry and emit the matching delta. A brand-new id
   * emits `op: 'started'`; an existing id emits `op: 'updated'`. The full
   * entry rides the delta so the downstream reducer is a pure upsert-by-id.
   * @param {ActivityEntry} entry
   * @private
   */
  _upsert(entry) {
    const op = this._entries.has(entry.id) ? 'updated' : 'started'
    this._entries.set(entry.id, entry)
    this._emitDelta(op, entry)
  }

  /**
   * Terminate an entry by id with the given terminal status, set `endedAt`,
   * emit an `ended` delta, and drop it from the map. No-op for an unknown id
   * or an already-terminated entry.
   * @param {string} id
   * @param {'done'|'failed'} status
   * @param {{ terminatedReason?: string }} [extra] #9816: carried onto the ended
   *   entry (only the reason of a call a turn termination cut off)
   * @private
   */
  _end(id, status, extra) {
    const existing = this._entries.get(id)
    if (!existing) return
    // endedAt must be >= startedAt (schema invariant); clamp against a
    // clock that ticked backwards between start and end.
    const endedAt = Math.max(Date.now(), existing.startedAt)
    const ended = { ...existing, ...extra, status, endedAt }
    if (existing.kind === 'decision') this._decisionEndedAt = endedAt
    // Drop it BEFORE emitting so a re-entrant handler observing the emit
    // can't double-end the same node.
    this._entries.delete(id)
    this._emitDelta('ended', ended)
  }

  /**
   * End every entry whose `parentId` matches the given id (one level — child
   * tools don't themselves have children today). Snapshot the keys first so
   * the delete-during-iterate inside `_end` is safe.
   * @param {string} parentId
   * @private
   */
  _endChildrenOf(parentId) {
    const children = []
    for (const [id, entry] of this._entries) {
      if (entry.parentId === parentId) children.push(id)
    }
    for (const id of children) {
      this._end(id, 'done')
    }
  }

  /**
   * Emit one `activity_delta`. Carries the session id + schema version so the
   * WS layer forwards it verbatim.
   * @param {'started'|'updated'|'ended'} op
   * @param {ActivityEntry} entry
   * @private
   */
  _emitDelta(op, entry) {
    this._emit('activity_delta', {
      sessionId: this._sessionId,
      schemaVersion: ACTIVITY_SCHEMA_VERSION,
      op,
      entry,
    })
  }
}

/**
 * #9816: how a tool result ends its entry. The status follows who ended the
 * turn. A person's Stop (`wasStoppedByUser`, derived from the describer) ends
 * `done`: they stopped it on purpose, so it is not a failure. Any other
 * termination (a crash, a watchdog, a limit, a reason this build does not know)
 * ends `failed`, so the session rollup and the tray still count it; the
 * reason rides along. An error with no reason is a tool that ran and failed.
 * @param {{ isError?: boolean, terminatedReason?: unknown } | undefined} data
 * @returns {'done'|'failed'}
 */
function toolResultStatus(data) {
  if (wasTurnTerminated(data?.terminatedReason)) {
    return wasStoppedByUser(data.terminatedReason) ? 'done' : 'failed'
  }
  return data?.isError === true ? 'failed' : 'done'
}

/**
 * @param {{ terminatedReason?: unknown } | undefined} data
 * @returns {{ terminatedReason?: string }}
 */
function terminationExtra(data) {
  return wasTurnTerminated(data?.terminatedReason) ? { terminatedReason: data.terminatedReason } : {}
}

/**
 * Build a parent-namespaced child entry id so two subagents running the same
 * tool can't collide on a shared child toolUseId.
 * @param {string} parentId
 * @param {string} childToolUseId
 * @returns {string}
 */
function childActivityId(parentId, childToolUseId) {
  return `${parentId}::${childToolUseId}`
}

/**
 * @param {unknown} v
 * @returns {boolean}
 */
function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0
}

/**
 * Coerce a timestamp opt to a non-negative finite integer, or null when it's
 * not a usable number (so callers fall back to `Date.now()`).
 * @param {unknown} v
 * @returns {number | null}
 */
function sanitizeTimestamp(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null
  return Math.floor(v)
}
