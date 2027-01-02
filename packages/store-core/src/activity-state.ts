/**
 * Control Room activity reducer — STATE (mutation) layer (#5162, epic #5159).
 *
 * The platform-agnostic per-session "activity tree" state plus the pure
 * reducers that maintain it from the `activity_snapshot` + `activity_delta`
 * wire contract (#5161). The query/selector layer lives in
 * `activity-selectors.ts`; `activity-reducer.ts` re-exports both as the stable
 * public entry point so consumers import from one place.
 *
 * Wire contract recap (see `@chroxy/protocol` `schemas/server.ts`):
 *   - `activity_snapshot` carries the FULL current entry list for a session.
 *     Applying it REPLACES that session's activity state (canonical resync).
 *   - `activity_delta` carries the FULL entry on every op (`started` / `updated`
 *     / `ended`) — never a partial patch — so each delta is self-healing: the
 *     reducer is a pure upsert-by-id and a dropped earlier delta is recovered by
 *     the next one. `op` is advisory; correctness comes from `entry`.
 *
 * State shape is normalized (`byId`) plus a flat `order` array recording
 * first-seen insertion order, so the selector can reconstruct a deterministically
 * ordered tree from `id` / `parentId` without depending on wire order (which the
 * protocol explicitly says consumers MUST NOT rely on).
 */

import { isExplicitNoDecision } from '@chroxy/protocol'
import type {
  ActivityEntry,
  DeclaredStatus,
  DecisionActivityState,
  ServerActivitySnapshotMessage,
  ServerActivityDeltaMessage,
} from '@chroxy/protocol'
import { emptyRecord, hasKey } from './activity-internal'
import type { ChatMessage } from './types'

/**
 * Default retention cap for ended (terminal) entries kept per session. Running /
 * blocked entries are never pruned — they're the live tree. Once an entry
 * reaches `done` / `failed` it becomes a candidate for pruning; we keep only the
 * `MAX_TERMINAL_ENTRIES_PER_SESSION` most-recently-ended ones (by `endedAt`,
 * tie-broken by insertion order) so a long-lived session's tree doesn't grow
 * unbounded as work completes. A child whose parent was pruned re-roots
 * gracefully (the selector treats an unknown `parentId` as top-level), matching
 * the protocol's "unknown parentId → top-level, never drop" rule.
 */
export const MAX_TERMINAL_ENTRIES_PER_SESSION = 50

/** One session's normalized activity state. */
export interface SessionActivityState {
  /** Terminal evidence for held prompt objects, independent of tree eviction. */
  readonly endedPrompts?: Pick<WeakSet<ChatMessage>, 'has'>
  /** Retained even when the cleared decision entry is absent or pruned. */
  readonly decisionEndedAt?: number
  /** Entries keyed by `ActivityEntry.id`. */
  readonly byId: Readonly<Record<string, ActivityEntry>>
  /**
   * First-seen insertion order of ids. Used as the stable ordering key for the
   * selector's tree (and tie-breaker for terminal pruning) so the rendered tree
   * is deterministic regardless of wire-arrival order. Pruned ids are removed.
   */
  readonly order: readonly string[]
}

/** The full reducer state: one `SessionActivityState` per session id. */
export interface ActivityState {
  readonly bySession: Readonly<Record<string, SessionActivityState>>
}

const EMPTY_SESSION: SessionActivityState = Object.freeze({
  byId: Object.freeze(emptyRecord<ActivityEntry>()),
  order: Object.freeze([]),
})

/** Fresh, empty reducer state. */
export function createEmptyActivityState(): ActivityState {
  return { bySession: emptyRecord<SessionActivityState>() }
}

function isTerminal(entry: ActivityEntry): boolean {
  return entry.status === 'done' || entry.status === 'failed'
}

// Stop and timeout can end a question without a separate answer frame. Bind
// that evidence at dispatch, even with no UI mounted. A live re-delivery
// creates a fresh prompt object (even when it keeps the old id and timestamp).
// Never retain the transcript or mutate a previous store snapshot.
function rememberEndedPrompts(
  previous: SessionActivityState | undefined,
  entries: readonly ActivityEntry[],
  messages: readonly ChatMessage[] | undefined,
): SessionActivityState['endedPrompts'] {
  const held = previous?.endedPrompts
  if (!messages) return held
  let ended: Set<string> | undefined
  for (const e of entries) {
    if (e.kind !== 'tool' || !e.id.startsWith('blocked:') || !isTerminal(e)) continue
    const prior = previous?.byId[e.id]
    if (prior && isTerminal(prior) && prior.startedAt >= e.startedAt) continue
    const id = e.id.slice('blocked:'.length)
    if (id) (ended ??= new Set()).add(id)
  }
  if (!ended) return held
  const cards = messages.filter(m => m.type === 'prompt')
  // The activity id alone cannot distinguish a permission from a question
  // when both use the same key. In that case trust their own resolution data.
  const requests = new Set(cards.map(m => m.requestId))
  for (const m of cards) {
    if (!m.requestId && m.toolUseId && requests.has(m.toolUseId)) ended.delete(m.toolUseId)
  }
  const retired = new WeakSet<ChatMessage>()
  for (const m of cards) {
    const id = m.requestId || m.toolUseId
    if (held?.has(m) || (id && ended.has(id))) retired.add(m)
  }
  return retired
}

/**
 * Decide whether `incoming` should replace `existing` for the same id.
 *
 * Pure upsert would let a delayed/duplicate non-terminal `updated` arriving
 * AFTER an `ended` un-terminate the entry. Guard against that:
 *   - An already-terminal entry is NOT overwritten by a non-terminal incoming
 *     entry (a stale `running`/`blocked` after `done`/`failed`). The terminal
 *     state wins — the entry stays ended.
 *   - Two terminal entries: keep the later one (by `endedAt`); a duplicate /
 *     out-of-order terminal with an older `endedAt` is ignored. Equal `endedAt`
 *     takes the incoming (last-writer-wins for an identical terminal restate).
 *   - Otherwise (no existing, or a forward non-terminal→non-terminal /
 *     non-terminal→terminal transition) the incoming entry wins.
 */
function shouldReplace(existing: ActivityEntry | undefined, incoming: ActivityEntry): boolean {
  if (existing === undefined) return true

  // Only this stable id is reused. A newer lifetime may follow explicit clear;
  // delayed updates/ends from an older lifetime must not overwrite it.
  const isSessionDecision = existing.kind === 'decision' && incoming.kind === 'decision' && incoming.id === 'decision:session'
  if (isSessionDecision && incoming.startedAt < existing.startedAt) return false

  const existingTerminal = isTerminal(existing)
  const incomingTerminal = isTerminal(incoming)

  if (existingTerminal && !incomingTerminal) {
    if (isSessionDecision && incoming.startedAt > (existing.endedAt ?? 0)) return true
    // Stale non-terminal update after the entry already ended — ignore it.
    return false
  }

  if (existingTerminal && incomingTerminal) {
    // Both terminal: keep whichever ended later; ignore an older duplicate.
    const existingEnd = existing.endedAt ?? 0
    const incomingEnd = incoming.endedAt ?? 0
    return incomingEnd >= existingEnd
  }

  // existing is non-terminal: any incoming (newer running/blocked, or the
  // terminal transition) wins.
  return true
}

function removeSessionDecision(session: SessionActivityState): SessionActivityState {
  const byId = emptyRecord<ActivityEntry>()
  Object.assign(byId, session.byId)
  delete byId['decision:session']
  return { ...session, byId, order: session.order.filter((id) => id !== 'decision:session') }
}

function isNoDecisionEntry(entry: ActivityEntry) {
  return entry.id === 'decision:session' && entry.kind === 'decision' &&
    !isTerminal(entry) && isExplicitNoDecision(entry.label)
}

/**
 * Upsert `entry` into a session state, applying the {@link shouldReplace} guard
 * and the terminal-retention prune. Returns the same reference on a no-op.
 */
function upsertEntry(
  session: SessionActivityState,
  entry: ActivityEntry,
  maxTerminal: number,
): SessionActivityState {
  const decision = entry.id === 'decision:session' && entry.kind === 'decision'
  if (decision && !isTerminal(entry) && entry.startedAt <= (session.decisionEndedAt ?? -1)) return session
  const existing = session.byId[entry.id]
  if (isNoDecisionEntry(entry)) {
    return existing && !isTerminal(existing) && existing.startedAt <= entry.startedAt
      ? removeSessionDecision(session)
      : session
  }
  if (!shouldReplace(existing, entry)) return session

  const byId = emptyRecord<ActivityEntry>()
  Object.assign(byId, session.byId)
  byId[entry.id] = entry
  const order = existing === undefined ? [...session.order, entry.id] : session.order

  const decisionEndedAt = decision && isTerminal(entry)
    ? Math.max(session.decisionEndedAt ?? 0, entry.endedAt ?? 0)
    : session.decisionEndedAt
  return pruneTerminal({ ...session, byId, order, ...(decisionEndedAt !== undefined ? { decisionEndedAt } : {}) }, maxTerminal)
}

/**
 * Enforce the terminal-retention rule: keep at most `maxTerminal` ended entries
 * per session, evicting the oldest-ended first. Running / blocked entries are
 * always kept. A negative / non-finite `maxTerminal` disables pruning. Returns
 * the SAME reference if nothing was pruned.
 */
function pruneTerminal(session: SessionActivityState, maxTerminal: number): SessionActivityState {
  if (!Number.isFinite(maxTerminal) || maxTerminal < 0) return session

  const terminalIds: string[] = []
  for (const id of session.order) {
    const e = session.byId[id]
    if (e !== undefined && isTerminal(e)) terminalIds.push(id)
  }
  if (terminalIds.length <= maxTerminal) return session

  // Oldest-ended-first ordering. `endedAt` is guaranteed present on terminal
  // entries by the protocol schema; fall back to insertion order on ties.
  const orderIndex = new Map(session.order.map((id, idx) => [id, idx]))
  const sorted = [...terminalIds].sort((a, b) => {
    const ea = session.byId[a]!.endedAt ?? 0
    const eb = session.byId[b]!.endedAt ?? 0
    if (ea !== eb) return ea - eb
    return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0)
  })

  const evictCount = terminalIds.length - maxTerminal
  const evicted = new Set(sorted.slice(0, evictCount))

  const byId = emptyRecord<ActivityEntry>()
  for (const id of session.order) {
    if (!evicted.has(id)) byId[id] = session.byId[id]!
  }
  const order = session.order.filter((id) => !evicted.has(id))

  return { ...session, byId, order }
}

/**
 * Apply an `activity_snapshot`: REPLACE the target session's activity state with
 * the snapshot's entries (normalized by id, first-seen order = wire order, then
 * pruned to the retention cap). Other sessions are untouched.
 *
 * Duplicate ids within one snapshot resolve last-writer-wins (a malformed
 * server snapshot shouldn't crash the reducer).
 */
export function applyActivitySnapshot(
  state: ActivityState,
  message: ServerActivitySnapshotMessage,
  maxTerminal: number = MAX_TERMINAL_ENTRIES_PER_SESSION,
  messages?: readonly ChatMessage[],
): ActivityState {
  const byId = emptyRecord<ActivityEntry>()
  const order: string[] = []
  for (const entry of message.entries) {
    if (!hasKey(byId, entry.id)) order.push(entry.id)
    byId[entry.id] = entry
  }

  // A full work snapshot must not erase the durable clear fence learned from
  // a roster snapshot or decision delta (including after terminal pruning).
  const previous = state.bySession[message.sessionId]
  const previousFence = previous?.decisionEndedAt
  const endedPrompts = rememberEndedPrompts(previous, Object.values(byId), messages)
  const decision = byId['decision:session']
  const decisionEndedAt = decision?.kind === 'decision' && isTerminal(decision)
    ? Math.max(previousFence ?? 0, decision.endedAt ?? 0)
    : previousFence
  const staleDecision = decision?.kind === 'decision' && !isTerminal(decision) &&
    (isNoDecisionEntry(decision) || decision.startedAt <= (decisionEndedAt ?? -1))
  if (staleDecision) delete byId['decision:session']
  const session = pruneTerminal({
    byId,
    ...(endedPrompts && { endedPrompts }),
    order: staleDecision ? order.filter((id) => id !== 'decision:session') : order,
    ...(decisionEndedAt !== undefined ? { decisionEndedAt } : {}),
  }, maxTerminal)
  const bySession = emptyRecord<SessionActivityState>()
  Object.assign(bySession, state.bySession)
  bySession[message.sessionId] = session
  return { bySession }
}

/**
 * Apply an `activity_delta`: upsert the carried entry into its session by id.
 * `op` is advisory — the FULL entry drives the result, so a `started` for a
 * known id, an `updated` for an unknown id, and a re-sent `ended` all converge.
 * Out-of-order / duplicate deltas are idempotent via {@link shouldReplace}.
 * Returns the SAME state reference if the upsert was a no-op.
 */
export function applyActivityDelta(
  state: ActivityState,
  message: ServerActivityDeltaMessage,
  maxTerminal: number = MAX_TERMINAL_ENTRIES_PER_SESSION,
  messages?: readonly ChatMessage[],
): ActivityState {
  const current = state.bySession[message.sessionId] ?? EMPTY_SESSION
  const next = upsertEntry(current, message.entry, maxTerminal)
  if (next === current) return state
  const bySession = emptyRecord<SessionActivityState>()
  Object.assign(bySession, state.bySession)
  const endedPrompts = rememberEndedPrompts(current, [message.entry], messages)
  bySession[message.sessionId] = endedPrompts === current.endedPrompts ? next : { ...next, endedPrompts }
  return { bySession }
}

/**
 * Drop a session's activity state entirely (e.g. on session close / unsubscribe).
 * Returns the SAME state reference if the session wasn't present.
 */
export function clearSessionActivity(state: ActivityState, sessionId: string): ActivityState {
  if (!hasKey(state.bySession, sessionId)) return state
  const bySession = emptyRecord<SessionActivityState>()
  Object.assign(bySession, state.bySession)
  delete bySession[sessionId]
  return { bySession }
}

/** Reconcile only the server-authored session decision from a visible roster.
 * Other activity kinds and newer lifetimes remain untouched. */
export function reconcileSessionDecision(
  state: ActivityState,
  sessionId: string,
  lifetime: DecisionActivityState,
  status?: DeclaredStatus,
): ActivityState {
  const current = state.bySession[sessionId] ?? EMPTY_SESSION
  const cleared = isExplicitNoDecision(status?.decision)
  const fence = Math.max(current.decisionEndedAt ?? 0, lifetime.endedAt)
  let next = current.decisionEndedAt === fence ? current : { ...current, decisionEndedAt: fence }
  const existing = next.byId['decision:session']
  // An older daemon can change the decision text without advancing startedAt.
  // Hide its no-decision note without inventing an ended lifetime for that id.
  if (existing?.kind === 'decision' && (existing.startedAt <= fence ||
      (cleared && lifetime.startedAt === existing.startedAt && !isTerminal(existing)))) {
    next = removeSessionDecision(next)
  }
  if (!cleared && lifetime.startedAt !== undefined && lifetime.startedAt > fence && status?.decision) {
    next = upsertEntry(next, { id: 'decision:session', kind: 'decision', label: status.decision, status: 'blocked', startedAt: lifetime.startedAt }, MAX_TERMINAL_ENTRIES_PER_SESSION)
  }
  if (next === current) return state
  const bySession = emptyRecord<SessionActivityState>()
  Object.assign(bySession, state.bySession)
  bySession[sessionId] = next
  return { bySession }
}
