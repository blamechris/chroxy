/**
 * Pending-permission derivation — the single source of truth for "which
 * sessions / messages have a live, unanswered permission prompt", shared by
 * both clients (#5759).
 *
 * Before this module the predicate lived in three places that all operated on
 * the same shared `ChatMessage`: the dashboard's `utils/pendingPermissions.ts`
 * (#5667/#5693) and two app copies (`SessionPicker.countLivePermissionPrompts`
 * and `usePermissionAnnouncer`, #5750). If the rule drifted on one side the two
 * clients would silently disagree on what counts as "waiting" — the exact
 * cross-client drift the 2026-06-13 audit flagged. The dashboard util now
 * re-exports from here; the app imports from here.
 *
 * A session/message counts as a *live permission prompt* iff it is a
 * `type: 'prompt'` message with a `requestId`, a future `expiresAt`, and no
 * `answered` decision:
 *   - `requestId` + `expiresAt` distinguish a *permission* prompt from an
 *     AskUserQuestion prompt (also `type:'prompt'` but carrying neither), so
 *     questions never trip the indicator.
 *   - `expiresAt > now` clears it once the prompt has timed out — the
 *     `permission_expired` / `permission_timeout` handlers clear the prompt's
 *     `options` but do NOT set `answered`, so without the expiry check an
 *     ignored prompt would leave the indicator stuck on.
 *   - `!answered` clears it the moment the user allows/denies.
 */
import type { ChatMessage } from './types'

/**
 * The decision tokens `ChatMessage.answered` carries when a USER actually
 * answered a permission prompt (#6222/#6223 — the field is an enum, never a
 * display label). Tallied verbatim today by the app's SettingsScreen and
 * PermissionHistoryScreen and by the dashboard's App.tsx.
 */
export const PERMISSION_DECISION_TOKENS = ['allow', 'allowAlways', 'allowSession', 'deny'] as const

export type PermissionDecisionToken = (typeof PERMISSION_DECISION_TOKENS)[number]

/**
 * True iff `answered` is a real user decision.
 *
 * `answered` being merely SET is not that, which is the trap #7380's first draft
 * fell into: `history_replay_end` stamps `answered: '(resolved)'` on unanswered
 * prompts, on the reasoning that anything in replayed history is over. That
 * placeholder is indistinguishable from a decision under an `!== undefined`
 * test — so a prompt the user never answered reads as answered, and any
 * behaviour gated that way misfires on it.
 *
 * #7410 narrowed that sweep twice — it now targets the session the frame is
 * REPLAYING rather than the active one, and it skips any prompt carrying a
 * `requestId` (permission prompts are transient server-side and can never be
 * replayed, so one present at replay-end is live). This guard is still
 * load-bearing: `user_question` prompts ARE replayed and are still stamped.
 *
 * Deliberately does NOT accept an arbitrary non-empty string: a future
 * placeholder would then quietly qualify too, which is the same bug again.
 */
export function isPermissionDecision(answered: string | undefined | null): boolean {
  return (PERMISSION_DECISION_TOKENS as readonly string[]).includes(answered ?? '')
}

/**
 * The recorded outcome a user's decision token stands for: any of the three
 * "allow" tokens is `allowed`, `deny` is `denied`, and anything else (no answer,
 * the `'(resolved)'` placeholder) is `null` -- not a decision, so no outcome.
 *
 * It is what lets a prompt a client answered LIVE read as the same transcript
 * line a replayed `permission_outcome` produces (#6630): the replay says
 * `allowed` / `denied`, the live card only ever held the token the user chose.
 */
export function permissionOutcomeFromDecision(
  answered: string | undefined | null,
): 'allowed' | 'denied' | null {
  if (!isPermissionDecision(answered)) return null
  return answered === 'deny' ? 'denied' : 'allowed'
}

/**
 * True iff the permission request `requestId` was ALREADY ANSWERED by a user —
 * the gate both clients apply when a `permission_expired` arrives for it (the
 * #2833 race, which #7375 made routine: `permission_expired` now fires whenever
 * a turn dies, not only on the five-minute timeout).
 *
 * #7388 — this is the ONE signal for that question. Before it the two clients
 * answered it from different state: the app from the prompt's own `answered`
 * token (#7380), the dashboard from its separate `resolvedPermissions` map.
 * Both were correct for the input each happened to see, which is exactly the
 * shape `docs/false-safety-guards.md` catalogues; and the dashboard's map is
 * additionally CAPPED (`capResolvedPermissions`, 1000 entries) while `answered`
 * lives on the message forever, so a long session could evict the entry and
 * start telling users an answered permission had "expired" again.
 *
 * Unified on `answered` because it is the cross-client token (#6222/#6223), it
 * is what `isLivePermissionPrompt` already keys on, and — unlike
 * `resolvedPermissions` — it is seedable by `FixtureInitialState`, so this path
 * can finally carry cross-client contract coverage.
 *
 * `isPermissionDecision`, NOT a defined-check: `history_replay_end` stamps the
 * placeholder `'(resolved)'` on unanswered prompts in the session it is
 * replaying (#7410; formerly the active one), and under `answered !== undefined`
 * a prompt nobody touched would read as answered — the inverse bug, caught in
 * #7380's first draft.
 *
 * Scans every session, not just the target one: the push-notification path
 * answers prompts in background sessions, which is why
 * `markPromptAnsweredByRequestId` walks all sessions too.
 *
 * `flatMessages` is OPTIONAL because only the dashboard has such a list: its
 * `markPromptAnsweredByRequestId` and its `permission_resolved` fallback both
 * stamp `answered` onto the top-level `messages` array, so omitting it there
 * would leave a real answered-prompt location unscanned. The app has no flat
 * list at all — its `addMessage` writes into the active session — so it passes
 * nothing rather than passing a field that does not exist.
 */
export function isPermissionRequestAnswered(
  sessionStates: Record<string, { messages: ChatMessage[] } | undefined> | undefined | null,
  requestId: string | null | undefined,
  flatMessages?: ChatMessage[] | null,
): boolean {
  if (!requestId) return false
  const answeredIn = (messages: ChatMessage[] | undefined | null): boolean =>
    !!messages?.some(
      (m) => m.requestId === requestId && m.type === 'prompt' && isPermissionDecision(m.answered),
    )
  if (answeredIn(flatMessages)) return true
  for (const id in sessionStates ?? {}) {
    if (answeredIn(sessionStates![id]?.messages)) return true
  }
  return false
}

/**
 * True iff the permission request `requestId` already has a TERMINAL OUTCOME
 * RECORD: a prompt message stamped with `permissionOutcome` (#8348/#8374) --
 * `allowed`, `denied`, `expired` or `stopped`, whether the live frames or a
 * replayed `permission_outcome` put it there.
 *
 * The gate for a late `permission_expired`. `isPermissionRequestAnswered` cannot
 * serve for the outcomes that carry no decision token (`stopped`, `expired`):
 * "answered" means a USER decision, and Stop is not one. Mobile sends Allow while
 * desktop presses Stop; Stop wins, and mobile then receives `permission_expired`
 * for its stale response. Without this the stopped card gained "(Expired -- this
 * permission was already handled or timed out)", text a replay then removes.
 *
 * Same scan shape as {@link isPermissionRequestAnswered} (every session, plus the
 * dashboard's flat list).
 */
export function hasPermissionOutcomeRecord(
  sessionStates: Record<string, { messages: ChatMessage[] } | undefined> | undefined | null,
  requestId: string | null | undefined,
  flatMessages?: ChatMessage[] | null,
): boolean {
  if (!requestId) return false
  const recordedIn = (messages: ChatMessage[] | undefined | null): boolean =>
    !!messages?.some(
      (m) => m.requestId === requestId && m.type === 'prompt' && !!m.permissionOutcome,
    )
  if (recordedIn(flatMessages)) return true
  for (const id in sessionStates ?? {}) {
    if (recordedIn(sessionStates![id]?.messages)) return true
  }
  return false
}

/** True iff `m` is a live, unanswered permission prompt (not an AskUserQuestion). */
export function isLivePermissionPrompt(m: ChatMessage, now: number): boolean {
  return (
    m.type === 'prompt' &&
    !!m.requestId &&
    !!m.expiresAt &&
    m.expiresAt > now &&
    !m.answered
  )
}

/**
 * True iff `m` is an unanswered permission prompt whose expiry has already
 * landed — the mirror image of {@link isLivePermissionPrompt} with the
 * comparison flipped (#7365).
 *
 * Two distinct paths set a past `expiresAt` on an unanswered prompt, and this
 * predicate deliberately doesn't care which one fired:
 *   - the server's `permission_expired` frame stamps `expiresAt: Date.now()`
 *     on the stored message (message-handler.ts's `permission_expired` case,
 *     both clients) once it has confirmed the request timed out server-side;
 *   - the LOCAL countdown can cross zero first — `PermissionPrompt`'s own
 *     `remaining <= 0` check is computed from the same `expiresAt` against a
 *     ticking `now`, independent of whether the server's frame has arrived
 *     yet — so a caller re-evaluating this predicate on a live `now` (not
 *     just on message mutation) sees the same transition the countdown UI
 *     does, with no server round trip required.
 *
 * `!m.answered` (not {@link isPermissionDecision}) matches
 * `isLivePermissionPrompt`'s convention: permission prompts always carry a
 * `requestId`, and the `history_replay_end` sweep that stamps the
 * `'(resolved)'` placeholder explicitly skips any prompt with one (#7410) —
 * so a permission prompt's `answered` is either a real decision token or
 * unset, never the placeholder. If the prompt is later answered (the #2833
 * race — an in-flight decision resolves after the countdown/expiry already
 * fired), `answered` flips to a real token and this predicate stops matching
 * on the next evaluation, which is the correct self-heal: an expired
 * permission that got answered anyway did not, in the end, drop the tool
 * call.
 */
export function isExpiredUnansweredPermissionPrompt(m: ChatMessage, now: number): boolean {
  return (
    m.type === 'prompt' &&
    !!m.requestId &&
    // #8937: a record that SAYS it expired (`permissionOutcome: 'expired'`, set by a
    // live timeout/abort or built from a replayed `permission_outcome`) counts on
    // that alone. A replayed record is built with no `expiresAt` (it was never
    // pending), so the clock test below cannot see it -- the summary vanished on
    // reload. The clock test remains for the live card that expired locally.
    (m.permissionOutcome === 'expired' || (!!m.expiresAt && m.expiresAt <= now)) &&
    !m.answered &&
    // #8374: a prompt the user stopped was not dropped by the clock -- it has its
    // own record, and counting it as "expired" would tell the user a permission
    // timed out when they ended the turn themselves.
    m.permissionOutcome !== 'stopped'
  )
}

/** The first live, unanswered permission prompt in `messages`, or null. */
export function firstLivePermissionPrompt(messages: ChatMessage[], now: number): ChatMessage | null {
  for (const m of messages) {
    if (isLivePermissionPrompt(m, now)) return m
  }
  return null
}

/** All live, unanswered permission prompts in `messages`, in order. */
export function livePermissionPrompts(messages: ChatMessage[], now: number): ChatMessage[] {
  return messages.filter((m) => isLivePermissionPrompt(m, now))
}

/** Count of live, unanswered permission prompts in `messages`. */
export function countLivePermissionPrompts(messages: ChatMessage[], now: number): number {
  let count = 0
  for (const m of messages) {
    if (isLivePermissionPrompt(m, now)) count++
  }
  return count
}

/**
 * #5693 (PR-3) — count the live, unanswered permission prompts in EACH session.
 * Sessions with zero pending are omitted (so a `useShallow` selector re-renders
 * a tab only when its count changes). Does NOT early-exit — a session can hold
 * more than one pending permission (parallel SDK tool calls), and the count is
 * the point. Pending permissions are few, so the full scan is cheap.
 */
export function derivePendingPermissionCounts(
  sessionStates: Record<string, { messages: ChatMessage[] }>,
  now: number,
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const id in sessionStates) {
    const count = countLivePermissionPrompts(sessionStates[id]!.messages, now)
    if (count > 0) out[id] = count
  }
  return out
}

/**
 * #5667 — which sessions have at least one live unanswered permission prompt.
 * Thin boolean view over {@link derivePendingPermissionCounts}.
 */
export function derivePendingPermissionSessions(
  sessionStates: Record<string, { messages: ChatMessage[] }>,
  now: number,
): Record<string, true> {
  const counts = derivePendingPermissionCounts(sessionStates, now)
  const out: Record<string, true> = {}
  for (const id in counts) out[id] = true
  return out
}

/**
 * The soonest FUTURE `expiresAt` among live pending permission prompts across
 * all sessions, or null when none can still expire (#9485). Display-only: lets a
 * client arm ONE timer for the moment a count derived from
 * {@link isLivePermissionPrompt} changes with no store update. Uses the same
 * predicate, so it can never disagree with the count about what is live.
 */
export function earliestPendingPermissionExpiry(
  sessionStates: Record<string, { messages: ChatMessage[] }>,
  now: number,
): number | null {
  let earliest: number | null = null
  for (const id in sessionStates) {
    for (const m of sessionStates[id]!.messages) {
      if (isLivePermissionPrompt(m, now) && (earliest === null || m.expiresAt! < earliest)) {
        earliest = m.expiresAt!
      }
    }
  }
  return earliest
}

/** Total live pending permissions across all sessions. */
export function totalPendingPermissions(counts: Record<string, number>): number {
  let total = 0
  for (const id in counts) total += counts[id]!
  return total
}

/**
 * #5693 (PR-3) — pick the next session (in visual tab order) that has a pending
 * permission, scanning cyclically AFTER the active tab so repeated "jump to
 * pending" clicks cycle through every waiting session. Returns null when none
 * are pending. If the active tab is the only one pending, returns it (a no-op
 * focus). If `activeSessionId` isn't in the list, scans from the start.
 */
export function selectNextPendingSession(
  orderedSessionIds: string[],
  counts: Record<string, number>,
  activeSessionId: string | null,
): string | null {
  const hasPending = (id: string) => (counts[id] ?? 0) > 0
  const n = orderedSessionIds.length
  if (n === 0 || !orderedSessionIds.some(hasPending)) return null
  const activeIndex = activeSessionId ? orderedSessionIds.indexOf(activeSessionId) : -1
  const from = activeIndex < 0 ? -1 : activeIndex
  for (let step = 1; step <= n; step++) {
    const id = orderedSessionIds[(from + step + n) % n]!
    if (hasPending(id)) return id
  }
  return null
}

/**
 * #6859 (IDE P3.3 follow-up of #6857/#6544) — viewer↔pending-write
 * correlation, hoisted out of two byte-identical copies in the dashboard's and
 * app's `ViewerPreWriteReview.tsx`. Safety-relevant for the same reason
 * `isLivePermissionPrompt` above lives here (#5759): a divergence in the match
 * logic could correlate the WRONG pending write to the file open in the
 * viewer — approving one file's write believing it's another's.
 *
 * `isReviewableTool` (which tools have a per-hunk diff review) stays owned by
 * each client's local `PreWriteDiffReview.tsx` — it's a presentation concern,
 * not a correlation one — so `findPendingWriteForFile` takes it as an injected
 * predicate rather than pulling `TOOL_DIFF` in here too.
 */

/**
 * Tolerant path match between a permission's `file_path` and the viewer's open
 * file. Claude passes an ABSOLUTE `file_path` for Write/Edit; the viewer's
 * selection is absolute (a file-tree click) OR workspace-relative (a symbol
 * jump), so compare tolerantly — an exact match, or one path tail-matching the
 * other. Both nulls => no match (nothing to correlate).
 */
export function pathMatchesViewer(filePath: string | null | undefined, viewed: string | null): boolean {
  if (!filePath || !viewed) return false
  const a = filePath.replace(/\\/g, '/')
  const b = viewed.replace(/\\/g, '/')
  if (a === b) return true
  const tail = (p: string) => p.replace(/^\.?\//, '')
  return a.endsWith('/' + tail(b)) || b.endsWith('/' + tail(a))
}

/**
 * The first live, reviewable (Write/Edit) permission whose target `file_path`
 * matches the file open in the viewer — or null. Pure so it's unit-testable
 * without a store. `now` gates the expiry inside `isLivePermissionPrompt`.
 */
export function findPendingWriteForFile(
  messages: ChatMessage[],
  viewed: string | null,
  now: number,
  isReviewableTool: (tool: string) => boolean,
): ChatMessage | null {
  if (!viewed) return null
  for (const m of messages) {
    if (!isLivePermissionPrompt(m, now)) continue
    if (!m.tool || !isReviewableTool(m.tool)) continue
    const fp = m.toolInput && typeof m.toolInput.file_path === 'string' ? (m.toolInput.file_path as string) : null
    if (pathMatchesViewer(fp, viewed)) return m
  }
  return null
}
