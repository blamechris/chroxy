/**
 * Shared message dispatch table (epic #5556, sub-item 3, first slice).
 *
 * The mobile app and web dashboard each maintained a hand-copied `switch
 * (msg.type)` wrapping the SAME store-core handler functions with the SAME
 * glue. Every new wire message cost ~5 edits across 3 files, and the two
 * copies drifted (the static handler-coverage guard only asserts a case
 * EXISTS, not that behaviour matches).
 *
 * This module mirrors the server's `ws-message-handlers.js` registry pattern
 * on the client side: a `Record<msgType, handler>` where each entry is a pure
 * delegation into an existing store-core handler, driven through a thin,
 * platform-supplied {@link ClientStoreAdapter}. Cases where the two clients
 * genuinely diverge stay platform-local (in each client's own switch) and are
 * NOT registered here — they become VISIBLE as divergent by their absence.
 *
 * Migration is incremental: a client dispatches through {@link runDispatch}
 * first; a table MISS falls through to its existing switch unchanged. This
 * lets us migrate 5-10 pure-delegation cases per PR without a big-bang rewrite.
 *
 * --- Adapter design rationale ---
 *
 * The pure-delegation cases need only a tiny, platform-agnostic surface:
 *   - read the active session id (`getActiveSessionId`)
 *   - test whether a session exists locally (`hasSession`)
 *   - patch a specific session's state (`updateSession`)
 *   - patch the flat connection state (`setState`)
 *   - append a chat message (`addMessage`)
 *   - read the session list (`getSessions`)
 *
 * Both clients already expose exactly these (app: `updateSession` /
 * `getStore().setState` / `addMessage` / `get().sessions`; dashboard: the
 * `Handler = (msg, get, set, ctx)` map's `get`/`set`/`updateSession`). The
 * adapter is the narrowest interface that covers the migrated cases — it does
 * NOT leak either client's `ConnectionState`/`SessionState` shape into
 * store-core. The table is generic over the client's session-state type `S`
 * so `updateSession`'s updater stays correctly typed per platform.
 *
 * --- Typing against the protocol union ---
 *
 * Each entry's `msg` param is narrowed to that type's wire shape via
 * {@link DispatchMessageMap} — a local map from the migrated `type` literal to
 * its message shape (derived from the protocol's per-type schemas). There is
 * no single `ServerMessageSchema` discriminated union to infer from (the
 * server schemas are individual objects), and store-core deliberately keeps a
 * minimal `@chroxy/protocol` surface for mobile build size; the map gives the
 * same per-entry narrowing without pulling the whole protocol in.
 */

import { hasUnresolvedUncertainDeliveries, resolveUncertainDeliveries } from './input-delivery'
import { inputAttempt, applyAttemptState } from './input-attempt'
import type {
  ChatMessage,
  SessionInfo,
  AgentInfo,
  DevPreview,
  DevPreviewRequestState,
  PendingBackgroundShell,
  BusyReason,
  QueuedSessionMessage,
  SessionIntervention,
  ServerErrorCategory,
  SessionRole,
  WebTask,
  Checkpoint,
} from './types'
import { nextMessageId } from './utils'
import { DeclaredStatusSchema, ServerPrincipalCreatedSchema } from '@chroxy/protocol'
import {
  handleAvailablePermissionModes,
  handleSessionUpdated,
  handleAgentBusy,
  handleAgentIdle,
  handleSessionActivity,
  handlePermissionModeChanged,
  handleBudgetResumed,
  handleBudgetWarning,
  handlePlanReady,
  handleRateLimited,
  handleServerShutdown,
  handleBudgetResumeAck,
  handleConversationId,
  handlePermissionRulesUpdated,
  handleConfirmPermissionMode,
  // --- slice 2 (epic #5556) — next batch of byte-identical pure cases ---
  handleAgentSpawned,
  handleAgentCompleted,
  handleAgentEvent,
  handleBackgroundWorkChanged,
  parseBusyState,
  busyStateDiffers,
  handlePlanStarted,
  handleInactivityWarning,
  handleMcpServers,
  // --- inventory list-replacement cases (#5618 Batch 2) ---
  handleSlashCommands,
  handleAgentList,
  handleProviderList,
  // --- error-sink / session-status cases (#5618 Batch 3) ---
  handleSessionStopped,
  handleSessionRestoreFailed,
  handleSessionPersistFailed,
  // --- multi-client cases (#5618 Batch 4) ---
  handlePrimaryChanged,
  handleSessionRole,
  handleClientFocusChanged,
  // --- models / cost cases (#5618 Batch 5a) ---
  handleAvailableModels,
  handleCostUpdate,
  // --- connect-time burst / tunnel cases (#5618 Batch 5b) ---
  handleAuthBootstrap,
  handleTunnelUrlChanged,
  handleSessionUsage,
  handleSessionContext,
  handleStatuslineOutput,
  handleModelChangedPatch,
  handleThinkingLevelChangedPatch,
  handleSessionCostThresholdCrossed,
  handleDevPreview,
  handleDevPreviewStopped,
  handleWebFeatureStatus,
  handleWebTaskList,
  // notification_prefs (slice 2 reconcile — app dropped its inline copy)
  handleNotificationPrefs,
  // --- slice 3 (epic #5556) — file-ops / git wrapper cases (#5653) ---
  handleDirectoryListing,
  handleGitRepoCheckResult,
  handleFileListing,
  handleFileContent,
  handleWriteFileResult,
  handleDiffResult,
  handleGitStatusResult,
  handleGitBranchesResult,
  handleGitStageResult,
  handleGitCommitResult,
  // --- slice 4 (epic #5556) — web-task upsert (#5653 follow-on) ---
  handleWebTaskUpsert,
  applyWebTaskUpsert,
  // --- outgoing-message queue mirror (#5937, epic #5935 part ②) ---
  handleMessageQueued,
  clearBusyReasonTurnMarks,
  markAwaitingTurnStart,
  markOwnQueuedAwaitingTurnStart,
  retirePendingPlaceholder,
  holdsUnackedFakedTurn,
  handleMessageDequeued,
  handleOutgoingQueueSnapshot,
  type QueuedMessagesBuilder,
  // --- permission_outcome (#8348) — the durable record of a finished prompt ---
  handlePermissionOutcome,
  buildPermissionOutcomeMessage,
  // --- user_question (#5618) — byte-identical parse + append + notify ---
  handleUserQuestion,
  reviveHeldPrompt,
  OTHER_OPTION_VALUE,
  // --- multi_question_intervention (#5618) — byte-identical builder + append ---
  handleMultiQuestionIntervention,
  applyInterventionBuilder,
  // --- checkpoint cases (#5618 Batch 6) ---
  handleCheckpointCreated,
  handleCheckpointRestored,
  handleCheckpointFilesRestored,
  buildCheckpointRestoreNotice,
  findCheckpointName,
  stashPendingRestoreNotice,
  handleConversationsList,
  handleSearchResults,
  handleCheckpointList,
  resolveSessionId,
  type PermissionRule,
  type PendingPermissionConfirm,
  type NotificationPrefsState,
  type DirectoryListingPayload,
  type GitRepoCheckResultPayload,
  type FileListingPayload,
  type FileContentPayload,
  type WriteFileResultPayload,
  type DiffResultPayload,
  type GitStatusResultPayload,
  type GitBranchesResultPayload,
  type GitStageResultPayload,
  type GitCommitResultPayload,
} from './handlers'
// #6449 slice 1 — shared raw-output parse for the terminal-mirror cases. The
// './handlers' barrel doesn't re-export stream.ts, so import it directly.
import { finalizeThinkingStreams, handleRawOutput, handleToolInputBackfill } from './handlers/stream'
// #7420 — the replay window / live-arrival ledger the `user_question` case
// writes into and `history_replay_end`'s sweep reads.
// #7457/#7508 — `replayDedupCache` bounds the re-delivery supersede to the view
// a rebuild will actually keep, and `REPLAY_RESOLVED_PLACEHOLDER` is the ONE
// non-decision value of `answered` a re-delivery is allowed to clear.
import {
  noteLivePromptDuringReplay,
  wasPromptLiveDuringReplay,
  replayDedupCache,
  REPLAY_RESOLVED_PLACEHOLDER,
  QUESTION_INTERRUPTED_PLACEHOLDER,
  QUESTION_SUPERSEDED_PLACEHOLDER,
  isQuestionNoAnswerToken,
  noteTurnEnded,
} from './replay-reconcile'
// #7728 — available_models lands in a provider-keyed map, not one global slot.
import { mergeModelsByProvider, selectModelsForProvider, type ModelsByProvider } from './models-by-provider'
import {
  mergePermissionModesByProvider,
  type PermissionModesByProvider,
} from './permission-modes-by-provider'
import { applyInputAcknowledgement, cancelInputDelivery, isRetrySafeNotDispatched, isRefusedNotSent, type InputDeliveryMap } from './input-delivery'
import type { ProviderRuntimeInfo } from '@chroxy/protocol'
import { parseDevPreviewStatus } from './handlers/dev-preview'
import { markFollowUpNotSent, NOT_SENT_REFUSED } from './handlers/outgoing-queue'
import { findModelEntry } from './model-display'

// ---------------------------------------------------------------------------
// Client adapter
// ---------------------------------------------------------------------------

/**
 * The minimal session-state shape the migrated handlers read or write. Each
 * client's real session-state type (app `SessionState`, dashboard
 * `SessionState`) is a structural superset, so it satisfies this constraint
 * without store-core importing either client's type. The fields are exactly
 * those the current table touches:
 *   - `messages` — read+rewritten by `budget_resumed`
 *   - `conversationId` — written by `conversation_id`
 *   - `sessionRules` — written by `permission_rules_updated`
 *   - `isIdle` — written by `agent_busy`
 * No index signature: both clients' real `SessionState` carry these exact
 * fields (plus many more), so they satisfy the constraint structurally. A
 * future pure case that writes a NEW session field adds it here (and both
 * clients already have it).
 */
export interface DispatchSessionBase {
  messages: ChatMessage[]
  providerRuntimeInfo?: ProviderRuntimeInfo | null
  // `streamingMessageId` — read+cleared by message_queued's faked-fresh-turn
  // reconcile (#6291). Both clients' real `SessionState` carry it
  // (BaseSessionState).
  streamingMessageId?: string | null
  // `pendingClientMessageId` — read+cleared alongside streamingMessageId by the
  // faked-fresh-turn reconcile (#6302): the queued echo only retires the
  // optimistic turn when its clientMessageId matches this owner. Both clients'
  // real `SessionState` carry it (BaseSessionState).
  pendingClientMessageId?: string | null
  // `interruptedQueued` — #9069: follow-ups a local Stop cleared, read+rewritten
  // by message_dequeued{interrupted} when it writes the "Not sent" notice.
  interruptedQueued?: QueuedSessionMessage[]
  conversationId?: string | null
  sessionRules?: PermissionRule[]
  // #6771: durable per-project rules ("always allow / deny") applied to this
  // session, tagged `persist:'project'`. Distinct from `sessionRules` so a
  // client can render standing project grants without conflating them with the
  // session-scoped set. Both clients' real `SessionState` carry it.
  persistentRules?: PermissionRule[]
  isIdle?: boolean
  // `stoppedAt` / `stoppedCode` — the quiet "Session stopped." marker
  // (#4879). Written by session_stopped, cleared by claude_ready and by
  // agent_busy (#8558: a turn beginning ends the stopped state). Both clients'
  // real `SessionState` carry them.
  stoppedAt?: number | null
  stoppedCode?: number | null
  // --- slice 2 reads (epic #5556) ---
  // `activeAgents` — read+rewritten by agent_spawned / agent_completed
  // `pendingBackgroundShells` — read+rewritten by background_work_changed
  // `devPreviews` — read+rewritten by dev_preview / dev_preview_stopped
  // Both clients' real `SessionState` carry these exact arrays.
  activeAgents?: AgentInfo[]
  pendingBackgroundShells?: PendingBackgroundShell[]
  // #8302 — `busyReason` / `backgroundShellCount` — written by
  // background_work_changed (and seeded from session_list by the consumer).
  // Optional: absent until a #8302-aware server sends them.
  busyReason?: BusyReason | null
  backgroundShellCount?: number
  devPreviews?: DevPreview[]
  devPreviewRequests?: DevPreviewRequestState[]
  // --- outgoing-message queue mirror (#5937) ---
  // `queuedMessages` — read+rewritten by message_queued / message_dequeued.
  // Both clients' real `SessionState` carry this array (BaseSessionState).
  queuedMessages?: QueuedSessionMessage[]
  inputDeliveries?: InputDeliveryMap
  // --- reconciled divergent case (#5618) ---
  // `activeModel` — written by model_changed. Both clients' real `SessionState`
  // carry it (the dashboard also mirrors the active session's value to flat
  // top-level state via its adapter).
  activeModel?: string | null
  // --- multi_question_intervention (#5618) ---
  // `interventions` — read+rewritten by multi_question_intervention (dedup +
  // ring-cap). Both clients' real `SessionState` carry it (BaseSessionState).
  interventions?: SessionIntervention[]
  // --- multi-client cases (#5618 Batch 4) ---
  // `primaryClientId` — written by primary_changed / session_role.
  // `sessionRole` — written by session_role (this client's derived role).
  // Both clients' real `SessionState` carry these (multi-client presence, #5281).
  primaryClientId?: string | null
  sessionRole?: SessionRole | null
  // --- cost_update (#5618 Batch 5a) ---
  // `sessionCost` — written by cost_update (the per-session running cost).
  // Both clients' real `SessionState` carry it (BaseSessionState).
  sessionCost?: number | null
  // --- statusline_output (#6791) ---
  // `statusLine` — written by statusline_output (the user's own statusLine
  // script's rendered stdout). Both clients' real `SessionState` carry it
  // (BaseSessionState).
  statusLine?: string | null
}

/**
 * The session-notification event kinds the dispatch handlers may raise (#5618).
 * Deliberately the INTERSECTION both clients' `SessionNotification['eventType']`
 * accept — the app's union also has `'plan'`, the dashboard's does not — so a
 * value of this type is assignable to either client's real
 * `pushSessionNotification` without a cast. `user_question` only ever passes
 * `'question'`; widen this only to a kind BOTH clients accept.
 */
export type SessionNotificationEventType = 'permission' | 'question' | 'completed' | 'error'

/**
 * The minimal store surface a dispatch-table handler needs. Each client
 * supplies an implementation backed by its own Zustand store. Generic over the
 * client's session-state type `S` so {@link ClientStoreAdapter.updateSession}'s
 * updater is typed against the platform's real session shape.
 *
 * `Flat` is the flat (top-level) connection-state slice each client merges via
 * `setState`. Defaults to a loose record so a client can pass a precise type
 * (its `Partial<ConnectionState>`) or fall back to the structural default.
 */
export interface ClientStoreAdapter<S extends DispatchSessionBase, Flat = Record<string, unknown>> {
  /** Active session id, or null when none is selected. */
  getActiveSessionId(): string | null
  /** True when a session with this id exists in the client's local store. */
  hasSession(sessionId: string): boolean
  /**
   * Shallow-merge a partial patch into a specific session's state. The updater
   * receives the current session and returns the fields to merge. No-ops when
   * the session does not exist (matches both clients' `updateSession`).
   */
  updateSession(sessionId: string, updater: (session: S) => Partial<S>): void
  /** Shallow-merge a patch into the flat connection state. */
  setState(patch: Flat): void
  /**
   * Functional flat-state update (#5556 slice 4). The updater receives the
   * current flat state and returns the partial patch to shallow-merge. Needed
   * by the read-modify-write cases (`web_task_created` / `web_task_updated`),
   * whose upsert filters the existing `webTasks` list before appending — the
   * plain `setState(patch)` form cannot read prior state. Both clients back
   * this with their Zustand `set((state) => patch)`, which is byte-identical to
   * the inline `set((state) => …)` the migrated cases used.
   */
  updateState(updater: (flat: Flat) => Flat): void
  /** Append a chat message via the client's own add-message path. */
  addMessage(message: ChatMessage): void
  /**
   * Append raw bytes to the client's terminal view (#6449 slice 1). Backs the
   * terminal-mirror cases (`raw` / `raw_background` / `terminal_output`). Both
   * clients expose an `appendTerminalData(data)` store action; the APP impl ALSO
   * mirrors into its secondary `useTerminalStore` — a platform side-effect folded
   * into the adapter, in the same spirit as the push-store mirror in
   * {@link ClientStoreAdapter.pushSessionNotification}.
   */
  appendTerminalData(data: string): void
  /**
   * Surface a transient alert/toast to the user (#5618). Both clients back this
   * with their own alert primitive (the app's React-Native `Alert.alert`, the
   * dashboard's `_adapters.alert.alert`). Used by `budget_warning` and other
   * notice-bearing types whose body is otherwise byte-identical across clients.
   */
  alert(title: string, message: string): void
  /** Read the current session list (for `session_updated`). */
  getSessions(): SessionInfo[]
  /**
   * Read the current flat checkpoint list (#5618 Batch 6). `checkpoint_created`
   * is a read-modify-write (append to the existing list), so the dispatch
   * handler needs the prior array — mirrors the inline `get().checkpoints` both
   * clients read before this migration. Both back it with their flat connection
   * state's `checkpoints` field.
   */
  getCheckpoints(): Checkpoint[]
  /**
   * Push a per-session notification for a BACKGROUND session event (#5618).
   * Used by the `user_question` case to surface a question raised in a session
   * that is not the active one. Each client backs this with its own
   * `pushSessionNotification` — both dedup by `(sessionId, eventType)` and
   * early-return when the target IS the active session; the APP additionally
   * mirrors the row into its mobile push-notification store. That extra
   * side-effect is platform-specific and lives in the app's impl, exactly like
   * the app's `activityState` derivation — it is OUTSIDE the shared store-state
   * contract, so the dispatch handler stays platform-agnostic.
   */
  pushSessionNotification(sessionId: string, eventType: SessionNotificationEventType, message: string): void
  /**
   * Resolve a one-shot imperative callback by name (#5653). Used by the
   * file-ops / git wrapper cases, whose only effect is to invoke a callback the
   * UI registered out-of-band with the parsed payload — there is NO store
   * mutation. Returns the registered callback, or null when none is set.
   *
   * OPTIONAL: a client that does NOT plug an imperative-callback registry into
   * the table (e.g. the dashboard, which reads its callbacks straight off the
   * Zustand store) simply omits this. When it is absent, the file-ops / git
   * dispatch handlers DECLINE (return `false`) so {@link runDispatch} falls
   * through to that client's own switch — keeping migration per-client and
   * behaviour-preserving for clients that have not opted in.
   *
   * The payload type is the union of all parsed file-ops / git payloads; the
   * caller (which knows the concrete callback signature for `name`) narrows it.
   */
  getCallback?(name: DispatchCallbackName): ((payload: DispatchCallbackPayload) => void) | null | undefined
  /**
   * Mirror a server-wide inventory list into a SECONDARY client store (#5618
   * Batch 2). The mobile app keeps a separate `useConversationStore` that also
   * tracks the slash-command / custom-agent lists for its composer UI; after the
   * `slash_commands` / `agent_list` dispatch handlers write the list into flat
   * connection state, they call this to keep the secondary store in sync —
   * exactly the app's prior inline
   * `useConversationStore.getState().setSlashCommands(...)` / `setCustomAgents(...)`.
   *
   * OPTIONAL: a client without a secondary inventory store (the dashboard) omits
   * it; the dispatch handler then performs only the flat-state write. This is a
   * platform-specific side-effect OUTSIDE the shared store-state contract, in the
   * same spirit as the app's extra push-store mirror in
   * {@link ClientStoreAdapter.pushSessionNotification}.
   */
  syncSecondaryInventory?(kind: 'slashCommands' | 'customAgents', list: unknown[]): void
  /**
   * Apply a no-session FALLBACK patch to the FLAT connection state (#5618). When a
   * session-targeted message (`agent_idle`, `permission_mode_changed`, …) arrives for
   * a session that isn't in `sessionStates`, the DASHBOARD writes the patch into its
   * flat state — its UI reads flat fields directly (`streamingMessageId`/`isIdle` for
   * the stop button, App.tsx isStreaming; `permissionMode` for the mode pill) and its
   * pre-bootstrap `sendInput` writes flat `pending`, so without this an abnormal
   * broadcast leaves that flat UI stale (#5760). The APP has no flat mirror for these
   * (it derives them from the active session) and OMITS this hook — a faithful
   * per-client preservation of the prior switch behaviour, like {@link syncSecondaryInventory}.
   */
  applyNoSessionFallback?(patch: Flat): void
  /**
   * Clear the APP's pending permission-mode optimistic-revert tracker for a session
   * (#5618). On a `permission_mode_changed` broadcast the app drops any in-flight
   * optimistic revert for `sessionId` so a late rejection can't undo the confirmed
   * mode; the DASHBOARD has no equivalent per-session tracker and OMITS this hook.
   * A null sessionId is a no-op.
   */
  clearPendingPermissionModeRequests?(sessionId: string | null): void
  /**
   * Surface the APP's `plan_ready` session notification (#5618). On `plan_ready`
   * the app pushes a 'plan' background-session notification ("Plan ready for
   * approval"); the DASHBOARD has no equivalent surface and OMITS this hook.
   */
  notifyPlanReady?(sessionId: string): void
  /**
   * Apply the APP's `server_shutdown` notification side-effect (#5618). After the
   * shared shutdown patch is written to flat state, the app mirrors it into its
   * mobile notification store (`setShutdown`); the DASHBOARD omits this hook.
   */
  applyShutdownNotification?(payload: { shutdownReason: 'restart' | 'shutdown' | 'crash'; restartEtaMs: number; restartingSince: number }): void
  /**
   * Auto-switch to the session a checkpoint restore created (#5618). BOTH clients
   * switch, so this is required (not optional) — the only divergence is the options:
   * the APP passes `{ serverNotify: false, haptic: false }` (the server already
   * re-homed this client, and an auto-switch shouldn't buzz), the DASHBOARD passes
   * none. Each client backs it with its store's `switchSession`.
   */
  switchToRestoredSession(sessionId: string): void
  /**
   * Apply the APP's `conversations_list` extras (#5618): clear the app-only
   * `conversationHistoryError` flag and mirror the list into its secondary
   * `useConversationStore`. The DASHBOARD has neither and OMITS this hook (the
   * shared `conversationHistory` / `conversationHistoryLoading` write is enough).
   */
  applyConversationsListExtras?(conversations: unknown[]): void
  /**
   * Read the current flat `searchQuery` (#5618). `search_results` needs it for the
   * staleness gate — a late response for an older query is dropped. Both clients
   * back it with their flat connection state's `searchQuery`.
   */
  getSearchQuery(): string | null
  /**
   * Apply the APP's `search_results` extras (#5618): clear the app-only `searchError`
   * flag and mirror the results into its secondary `useConversationStore`. The
   * DASHBOARD has neither and OMITS this hook (the shared `searchResults` /
   * `searchLoading` write is enough).
   */
  applySearchResultsExtras?(results: unknown[]): void
  /**
   * Mirror checkpoint changes into a SECONDARY client store (#5618 Batch 6).
   * The mobile app keeps a separate `useConversationStore` whose checkpoint list
   * powers its timeline UI; after the `checkpoint_created` / `checkpoint_list`
   * dispatch handlers write the flat connection-state list, they call this to
   * keep that store in sync — exactly the app's prior inline
   * `useConversationStore.getState().addCheckpoint(...)` (append) /
   * `setCheckpoints(...)` (replace). The `kind` discriminates which call.
   *
   * OPTIONAL: a client without a secondary checkpoint store (the dashboard)
   * omits it; the dispatch handler then performs only the flat-state write. A
   * platform-specific side-effect OUTSIDE the shared store-state contract, in
   * the same spirit as {@link ClientStoreAdapter.syncSecondaryInventory}.
   */
  syncSecondaryCheckpoints?(
    op: { kind: 'append'; checkpoint: Checkpoint } | { kind: 'replace'; checkpoints: Checkpoint[] },
  ): void
  /**
   * Map/validate the raw `provider_list` element array before it is written to
   * flat state (#5618 Batch 2). The mobile app tightens each entry (drops
   * non-object / nameless entries, copies only `name`/`capabilities`/`auth`) via
   * its `mapProviderList`; the dashboard trusts the server payload and writes it
   * verbatim.
   *
   * OPTIONAL: when omitted, the raw array is written unchanged (the dashboard's
   * prior `set({ availableProviders: providers as ProviderInfo[] })`). When
   * present, the returned array is written instead (the app's prior
   * `set({ availableProviders: mapProviderList(providers) })`). For the
   * well-formed payloads the server actually sends, the two are field-identical;
   * the hook only diverges on malformed input, preserving each client's existing
   * robustness behaviour.
   */
  mapProviderList?(providers: unknown[]): unknown[]
  /**
   * Surface a recoverable server-side error to the user (#5618 Batch 3). Used by
   * the `session_restore_failed` / `session_persist_failed` cases, whose ONLY
   * effect is to surface the error — there is no shared store mutation. Each
   * client renders it its own way: the app builds a structured `ServerError`
   * (ring-capped flat `serverErrors` list + mobile `useNotificationStore`); the
   * dashboard calls its connection-store `addServerError(message)` (string
   * banner, which builds its own envelope). The shared handler passes the
   * already-constructed human-readable `message` plus structured metadata; a
   * client uses whatever subset it needs (the dashboard ignores `opts`).
   *
   * OPTIONAL — and DECLINE-capable: when a client's adapter does NOT supply it,
   * the restore/persist dispatch handlers return `false` so {@link runDispatch}
   * falls through to that client's own switch (matching the
   * imperative-callback / `getCallback` pattern — the error-sink IS the whole
   * effect, so a client that hasn't wired it must keep handling the case
   * locally). Both real clients supply it, so both OWN these cases.
   */
  addServerError?(
    message: string,
    opts?: { category?: ServerErrorCategory; sessionId?: string; recoverable?: boolean; errorCode?: string },
  ): void
  /**
   * Surface a low-priority INFO notification (#5618 Batch 3). Used by
   * `session_stopped` for the dashboard's "Session stopped." info toast
   * (`addInfoNotification`). The app deliberately shows NO toast here (#4879 —
   * the inline session banner carries the signal), so it OMITS this hook.
   *
   * OPTIONAL and out-of-contract: unlike `addServerError`, `session_stopped`
   * ALSO performs a shared session patch (`stoppedAt`/`stoppedCode`), so its
   * handler always OWNS the message and never declines — it just skips the toast
   * when the hook is absent. This is a platform-specific side-effect like
   * {@link ClientStoreAdapter.pushSessionNotification}.
   */
  addInfoNotification?(message: string): void
  /**
   * Read THIS client's own client id (#5618 Batch 4) — learned from `auth_ok`.
   * Used by session_role (to derive this client's role) and client_focus_changed
   * (to ignore self-focus events). The app reads it from its dedicated
   * `useMultiClientStore`; the dashboard from flat state — the SOLE divergence
   * these cases had, now hidden behind this accessor.
   *
   * OPTIONAL and DECLINE-capable: the session_role / client_focus_changed
   * handlers return `false` when it is absent so a client that hasn't wired the
   * multi-client accessors falls through to its own switch. Both real clients
   * supply it, so both own those cases.
   */
  getMyClientId?(): string | null
  /**
   * Read the "follow mode" flag (#5618 Batch 4) — when on, this client
   * auto-switches to whatever session another client focuses. Used only by
   * client_focus_changed. App: `useMultiClientStore`; dashboard: flat state.
   * OPTIONAL/DECLINE-capable (see {@link ClientStoreAdapter.getMyClientId}).
   */
  getFollowMode?(): boolean
  /**
   * Switch the active session (#5618 Batch 4) — the client's own
   * session-switch action, invoked by client_focus_changed's follow-mode
   * auto-switch. Both clients back it with their store's `switchSession`.
   * OPTIONAL/DECLINE-capable (see {@link ClientStoreAdapter.getMyClientId}).
   */
  switchSession?(sessionId: string): void
  /**
   * Mirror the primary client id into a SECONDARY client store (#5618 Batch 4).
   * The app keeps a dedicated `useMultiClientStore` whose `primaryClientId` the
   * presence UI reads; primary_changed updates it in addition to the shared
   * session/flat write. The dashboard has no such store and OMITS this hook.
   * A platform-specific side-effect OUTSIDE the shared store-state contract,
   * like {@link ClientStoreAdapter.pushSessionNotification}; primary_changed
   * always OWNS the message (it never declines — the shared write applies
   * regardless).
   */
  setPrimaryClientId?(clientId: string | null): void
  /**
   * Mirror a cost update into the client's flat state + cost store (#5618 Batch 5a).
   * `cost_update`'s shared effect is the per-session `sessionCost` patch; the app
   * ADDITIONALLY writes flat `totalCost`/`costBudget` and dual-writes the
   * `useCostStore`. The dashboard does neither. A platform-specific side-effect
   * OUTSIDE the shared store-state contract; cost_update always OWNS the message
   * (the session patch applies regardless), so it never declines.
   */
  setCostUpdate?(totalCost: number | null, budget: number | null): void
  /**
   * Repoint the client's persisted tunnel endpoint after a quick-tunnel URL
   * rotation (#5618 Batch 5b). Used by `tunnel_url_changed` and the
   * `auth_bootstrap` connect-time burst. The STORAGE is platform-local (mobile:
   * the SecureStore-backed `SavedConnection.tunnelUrl`; dashboard: the
   * localStorage server-registry entry's wsUrl), so each client wraps its own
   * apply — the dashboard additionally consults `previousUrl` to match the right
   * entry; the app ignores it.
   *
   * OPTIONAL: `tunnel_url_changed`'s ONLY effect is this apply, so that handler
   * DECLINES when the hook is absent (the file-ops / getCallback pattern).
   * `auth_bootstrap` calls it best-effort (optional-chained) and still OWNS the
   * message via its shared list writes.
   */
  applyRotatedTunnelUrl?(url: string, previousUrl: string | null): void
  /**
   * Apply the server's resolved default provider (#8151 C3) — e.g. a Docker
   * image's `ENV CHROXY_PROVIDER=claude-sdk` overriding the protocol's
   * `DEFAULT_PROVIDER` constant every client bakes in. Carried
   * on `provider_list` and the `auth_bootstrap` connect-time burst as an
   * optional `defaultProvider` field; both dispatch handlers call this
   * best-effort (optional-chained), only when the server actually sent a
   * non-null value.
   *
   * The STORAGE and "did the user already choose explicitly?" check are
   * platform-local, so — like {@link applyRotatedTunnelUrl} — this stays a
   * hook rather than a shared write: the adapter decides whether an
   * explicit user choice should win.
   *
   * OPTIONAL: when omitted, a client keeps using its own hardcoded
   * DEFAULT_PROVIDER fallback, exactly as before this field existed. The
   * dashboard implements it (a `chroxy_default_provider` localStorage key
   * gates the apply — see message-handler.ts). Mobile stores it as
   * connection-scoped display metadata (#8188): its Default chip uses the
   * advertisement for capability notes, with DEFAULT_PROVIDER as the
   * older-daemon fallback. It is not a persisted preference and is cleared
   * on connect/transport teardown. Mobile session creation still omits
   * `provider`, leaving actual default resolution entirely to the server.
   */
  applyServerDefaultProvider?(name: string): void
}

/**
 * Names of the imperative callbacks the file-ops / git dispatch cases invoke
 * (#5653). Mirrors the app's `CallbackName` union for the migrated subset;
 * `terminalWrite` is NOT here because the terminal case is not table-migrated.
 */
export type DispatchCallbackName =
  | 'directoryListing'
  | 'gitRepoCheck'
  | 'fileBrowser'
  | 'fileContent'
  | 'fileWrite'
  | 'diff'
  | 'gitStatus'
  | 'gitBranches'
  | 'gitStage'
  | 'gitCommit'

/**
 * Union of the parsed payloads the file-ops / git callbacks receive. Each
 * dispatch handler invokes its callback with exactly the payload the prior
 * inline `case` arm passed (entries cast to the concrete `DirectoryEntry[]` /
 * `FileEntry[]` happens client-side via the registered callback's own type).
 */
export type DispatchCallbackPayload =
  | DirectoryListingPayload
  | GitRepoCheckResultPayload
  | FileListingPayload
  | FileContentPayload
  | WriteFileResultPayload
  | DiffResultPayload
  | GitStatusResultPayload
  | GitBranchesResultPayload
  | GitStageResultPayload
  | GitCommitResultPayload

// ---------------------------------------------------------------------------
// Per-entry message shapes (protocol-derived narrowing)
// ---------------------------------------------------------------------------

/**
 * Wire shapes for the migrated message types, keyed by `type`. Each entry's
 * handler narrows its `msg` param to the corresponding shape. Mirrors the
 * protocol's per-type server schemas; fields not consumed by the pure handler
 * are intentionally omitted.
 */
export interface DispatchMessageMap {
  provider_runtime_info: {
    type: 'provider_runtime_info'
    sessionId: string
  } & ProviderRuntimeInfo
  available_permission_modes: {
    type: 'available_permission_modes'
    modes?: unknown[]
    /** #8224 — the provider whose roster this is. Absent from an older daemon. */
    provider?: unknown
  }
  session_updated: {
    type: 'session_updated'
    sessionId: string
    name: string
  }
  agent_busy: {
    type: 'agent_busy'
    sessionId?: string
  }
  agent_idle: {
    type: 'agent_idle'
    sessionId?: string
  }
  session_activity: {
    type: 'session_activity'
    sessionId?: string
    isBusy?: boolean
    lastCost?: number | null
  }
  permission_mode_changed: {
    type: 'permission_mode_changed'
    sessionId?: string
    mode?: string | null
  }
  principal_created: {
    type: 'principal_created'
    label: string
    scope: 'observe'
    cwdCount: number
    sessionCount: number
    expiresAt: number
  }
  budget_warning: {
    type: 'budget_warning'
    sessionId?: string
    message?: string
  }
  plan_ready: {
    type: 'plan_ready'
    sessionId?: string
    allowedPrompts?: unknown[]
  }
  rate_limited: {
    type: 'rate_limited'
    message?: string
    retryAfterMs?: number
  }
  server_shutdown: {
    type: 'server_shutdown'
    reason?: string
    restartEtaMs?: number
  }
  conversations_list: {
    type: 'conversations_list'
    conversations?: unknown[]
  }
  checkpoint_restored: {
    type: 'checkpoint_restored'
    // #6808: names the checkpoint in the post-restore notice (looked up in the
    // client's own checkpoint list; the wire `name` is the new session's name).
    checkpointId?: string
    newSessionId?: string
    // #6766: true when only files were restored (conversation NOT branched).
    filesOnly?: boolean
    // #6767: selective-restore mode the server ran. 'files' omits newSessionId
    // (current session kept — no switch); 'conversation'/'both' carry it.
    mode?: 'files' | 'conversation' | 'both'
    // #6827: the rewound session's name ('conversation'/'both') or the
    // CHECKPOINT's name ('files' — used in the files-restored confirmation).
    name?: string
  }
  search_results: {
    type: 'search_results'
    query?: string
    results?: unknown[]
  }
  budget_resumed: {
    type: 'budget_resumed'
    sessionId?: string
  }
  budget_resume_ack: {
    type: 'budget_resume_ack'
    sessionId?: string
    // Required, matching ServerBudgetResumeAckSchema — the server always sends it.
    wasPaused: boolean
  }
  conversation_id: {
    type: 'conversation_id'
    sessionId?: string
    conversationId?: string
  }
  // #8415: reconcile-only -- fills the input of a held tool card (ServerToolInputBackfillSchema).
  tool_input_backfill: {
    type: 'tool_input_backfill'
    sessionId: string
    messageId: string
    toolUseId?: string
    input: Record<string, unknown>
  }
  permission_rules_updated: {
    type: 'permission_rules_updated'
    sessionId?: string
    rules?: unknown[]
    // #6771: durable per-project rules ("always allow / deny").
    persistentRules?: unknown[]
  }
  confirm_permission_mode: {
    type: 'confirm_permission_mode'
    mode?: string
    warning?: string
  }
  // --- slice 2 (epic #5556) ---
  agent_spawned: {
    type: 'agent_spawned'
    sessionId?: string
    toolUseId?: string
    description?: string
    startedAt?: number
  }
  agent_completed: {
    type: 'agent_completed'
    sessionId?: string
    toolUseId?: string
  }
  agent_event: {
    type: 'agent_event'
    sessionId?: string
    parentToolUseId?: string
    eventType?: string
    payload?: unknown
  }
  background_work_changed: {
    type: 'background_work_changed'
    sessionId?: string
    pending?: unknown[]
  }
  plan_started: {
    type: 'plan_started'
    sessionId?: string
  }
  inactivity_warning: {
    type: 'inactivity_warning'
    sessionId?: string
    idleMs?: number
    prefab?: string
  }
  mcp_servers: {
    type: 'mcp_servers'
    sessionId?: string
    servers?: unknown[]
  }
  // --- inventory list-replacement cases (#5618 Batch 2) ---
  // slash_commands / agent_list carry the broadcast-guard `sessionId`; the
  // parser drops the message when it targets a non-active session. Element shape
  // is validated downstream (the cast stays at the flat-state write).
  slash_commands: {
    type: 'slash_commands'
    sessionId?: string
    commands?: unknown[]
  }
  agent_list: {
    type: 'agent_list'
    sessionId?: string
    agents?: unknown[]
  }
  provider_list: {
    type: 'provider_list'
    providers?: unknown[]
  }
  // --- error-sink / session-status cases (#5618 Batch 3) ---
  // The parsers read the raw fields; the map only needs `type` (+ the optional
  // wire fields the handlers narrow themselves).
  session_stopped: {
    type: 'session_stopped'
    sessionId?: string
    code?: number
  }
  session_restore_failed: {
    type: 'session_restore_failed'
    sessionId?: string
    name?: string
  }
  session_persist_failed: {
    type: 'session_persist_failed'
    sessionId?: string
    name?: string
  }
  // --- multi-client cases (#5618 Batch 4) ---
  primary_changed: {
    type: 'primary_changed'
    sessionId?: string
    // null on the wire when the session is unclaimed (handlePrimaryChanged
    // parses it via parseRawStringField → string | null).
    clientId?: string | null
  }
  session_role: {
    type: 'session_role'
    sessionId?: string
    // null when the session is unclaimed (handleSessionRole derives 'unclaimed').
    primaryClientId?: string | null
  }
  client_focus_changed: {
    type: 'client_focus_changed'
    clientId?: string
    sessionId?: string
  }
  // --- models / cost cases (#5618 Batch 5a) ---
  available_models: {
    type: 'available_models'
    models?: unknown[]
    defaultModel?: string
    // dashboard-only: which provider the list is for (parsed at the call site).
    provider?: string
  }
  cost_update: {
    type: 'cost_update'
    sessionId?: string
    sessionCost?: number
    // app-only flat/cost-store mirror fields (parsed at the call site).
    totalCost?: number
    budget?: number
  }
  // --- connect-time burst / tunnel cases (#5618 Batch 5b) ---
  // The handlers parse the raw fields defensively; the map only needs `type`
  // (+ the optional wire fields each parser reads).
  tunnel_url_changed: {
    type: 'tunnel_url_changed'
    url?: string
    previousUrl?: string
  }
  auth_bootstrap: {
    type: 'auth_bootstrap'
    sessionToken?: string
    credentialConfirmation?: boolean
    sessionId?: string
    providers?: unknown[]
    slashCommands?: unknown[]
    agents?: unknown[]
    tunnelUrl?: string
  }
  session_status: {
    type: 'session_status'
    sessionId?: string
    declaredStatus?: unknown
  }
  session_usage: {
    type: 'session_usage'
    sessionId?: string
    cumulativeUsage?: Record<string, unknown>
  }
  session_context: {
    type: 'session_context'
    sessionId?: string
    gitBranch?: unknown
    gitDirty?: unknown
    gitAhead?: unknown
    projectName?: unknown
  }
  statusline_output: {
    type: 'statusline_output'
    sessionId?: string
    text?: string
    active?: boolean
    truncated?: boolean
  }
  model_changed: {
    type: 'model_changed'
    sessionId?: string
    model?: string
  }
  thinking_level_changed: {
    type: 'thinking_level_changed'
    sessionId?: string
    level?: string
    effective?: string | null
  }
  session_cost_threshold_crossed: {
    type: 'session_cost_threshold_crossed'
    sessionId?: string
    costUsd?: number
    thresholdUsd?: number
  }
  dev_preview: {
    type: 'dev_preview'
    sessionId?: string
    port?: number
    url?: string
  }
  dev_preview_status: {
    type: 'dev_preview_status'
    sessionId?: string
    requestId: string
    port?: number
    state: DevPreviewRequestState['state']
    reason?: string
  }
  dev_preview_stopped: {
    type: 'dev_preview_stopped'
    sessionId?: string
    port?: number
  }
  web_feature_status: {
    type: 'web_feature_status'
    available?: unknown
    remote?: unknown
    teleport?: unknown
  }
  web_task_list: {
    type: 'web_task_list'
    tasks?: unknown[]
  }
  notification_prefs: {
    type: 'notification_prefs'
    prefs?: unknown
  }
  // --- slice 3 (epic #5556) — file-ops / git wrapper cases (#5653) ---
  // These all carry the raw fields the corresponding `handle*` parser reads;
  // the parser does the per-field narrowing, so the map only needs `type`.
  directory_listing: { type: 'directory_listing' }
  git_repo_check_result: { type: 'git_repo_check_result' }
  file_listing: { type: 'file_listing' }
  file_content: { type: 'file_content' }
  write_file_result: { type: 'write_file_result' }
  diff_result: { type: 'diff_result' }
  git_status_result: { type: 'git_status_result' }
  git_branches_result: { type: 'git_branches_result' }
  git_stage_result: { type: 'git_stage_result' }
  git_unstage_result: { type: 'git_unstage_result' }
  git_commit_result: { type: 'git_commit_result' }
  // --- slice 4 (epic #5556) — web-task upsert ---
  // Both carry a single `task` payload; `handleWebTaskUpsert` validates it and
  // the dispatch handler filter-and-appends against the flat `webTasks` list.
  web_task_created: { type: 'web_task_created'; task?: unknown }
  web_task_updated: { type: 'web_task_updated'; task?: unknown }
  // --- outgoing-message queue mirror (#5937, epic #5935 part ②) ---
  // Field optionality mirrors the protocol wire contract exactly
  // (ServerMessageQueuedSchema / ServerMessageDequeuedSchema in
  // packages/protocol/src/schemas/server.ts): the server ALWAYS emits
  // sessionId/text/queueLength/reason, so they are required here to catch
  // producer/normalizer drift at compile time; only clientMessageId is
  // genuinely optional (echoed only when the sender supplied one). The pure
  // handlers still re-validate defensively at runtime.
  message_queued: {
    type: 'message_queued'
    attempt?: number
    sessionId: string
    origin?: 'user' | 'daemon'
    clientMessageId?: string
    text: string
    queueLength: number
  }
  message_dequeued: {
    type: 'message_dequeued'
    attempt?: number
    sessionId: string
    origin?: 'user' | 'daemon'
    clientMessageId?: string
    queueLength: number
    // #5943 adds 'cancelled' (per-item cancel via cancel_queued) alongside the
    // slice-① 'flush'/'interrupted'. Mirrors ServerMessageDequeuedSchema.reason.
    reason: 'flush' | 'interrupted' | 'cancelled'
  }
  // #9734 — what the queue holds now, sent on subscribe (the live deltas above are
  // never replayed). Mirrors ServerOutgoingQueueSnapshotSchema.
  outgoing_queue_snapshot: {
    type: 'outgoing_queue_snapshot'
    attempts?: Record<string, number>
    sessionId: string
    daemonClientMessageIds?: string[]
    queuedClientMessageIds: string[]
    queueLength: number
    recentlyDequeued: { clientMessageId: string; origin?: 'user' | 'daemon'; reason: 'flush' | 'interrupted' | 'cancelled' }[]
  }
  input_ack: {
    type: 'input_ack'
    attempt?: number
    sessionId: string
    clientMessageId: string
    status: 'accepted' | 'queued' | 'duplicate' | 'rejected' | 'expired' | 'uncertain'
    delivery: 'dispatch_started' | 'queued' | 'evaluation_held' | 'not_dispatched' | 'unknown'
    retrySafe: boolean
    acceptedAt?: number
    retentionExpiresAt?: number
    dedupScope: 'process'
    afterQueued?: true
    reason?: string
    message?: string
    context?: unknown
  }
  // --- user_question (#5618) — the question payload the shared parser reads ---
  user_question: {
    type: 'user_question'
    sessionId?: string
    toolUseId?: string
    questions?: unknown[]
    // #4613 — `handleUserQuestion` honours a wire `timestamp` (when a finite
    // number) for history-replay ordering, falling back to append-time
    // Date.now(). Documented here so the message shape matches the parser.
    timestamp?: number
    // #7420 — `replayHistory` stamps every entry it replays with the session's
    // monotonic history seq (ws-history.js); a LIVE broadcast never carries
    // one. It is the only thing that separates a replayed AskUserQuestion from
    // a live one, so the dispatcher reads it to decide liveness. Not a new wire
    // field: the same value already drives `recordHistorySeq`.
    historySeq?: number
    // #8336 — set on a REPLAYED question whose tool was in flight when the
    // daemon shut down (see `handleUserQuestion`). Never on a live frame.
    interrupted?: boolean
    // #9072 — a permission prompt for this call is on its way; read by
    // `handleUserQuestion`. Live frames only.
    awaitingPermission?: boolean
  }
  // --- permission_outcome (#8348) ---
  // How a permission prompt ended, recorded by the server in history and
  // delivered ONLY inside a replay (the live permission_* frames are transient).
  // `historySeq` is stamped by the replay like every entry; it is not read here.
  permission_outcome: {
    type: 'permission_outcome'
    sessionId?: string
    requestId?: string
    tool?: string
    description?: string
    outcome?: string
    // #8503 — the sanitized tool input the prompt was shown with.
    input?: Record<string, unknown>
    // #8503 — which allow the user chose on an `allowed` outcome.
    decision?: string
    timestamp?: number
    historySeq?: number
  }
  // --- multi_question_intervention (#5618) — the deny-event the builder reads ---
  multi_question_intervention: {
    type: 'multi_question_intervention'
    sessionId?: string
    toolUseId?: string
    questionCount?: number
    reason?: string
    timestamp?: number
  }
  // --- checkpoint cases (#5618 Batch 6) ---
  // Both carry the broadcast-guard `sessionId`; the active-session gate +
  // payload validation live in handleCheckpointCreated / handleCheckpointList.
  checkpoint_created: {
    type: 'checkpoint_created'
    sessionId?: string
    checkpoint?: unknown
  }
  checkpoint_list: {
    type: 'checkpoint_list'
    sessionId?: string
    checkpoints?: unknown[]
  }
  // #6449 slice 1 — terminal-mirror pass-through cases (wire-shape optionality:
  // raw_background carries no sessionId; the handlers guard defensively anyway).
  raw: {
    type: 'raw'
    sessionId?: string
    data?: string
  }
  raw_background: {
    type: 'raw_background'
    data?: string
  }
  terminal_output: {
    type: 'terminal_output'
    sessionId?: string
    data?: string
  }
}

/** Union of message types this table currently handles. */
export type DispatchMessageType = keyof DispatchMessageMap

/**
 * A single dispatch-table entry: a pure delegation into a store-core handler.
 *
 * Returns `void` (handled — the common case) or `false` to DECLINE, signalling
 * {@link runDispatch} to fall through to the caller's own switch. Only the
 * file-ops / git wrapper cases (#5653) decline — they need the client's
 * imperative-callback registry via {@link ClientStoreAdapter.getCallback}, and
 * a client that does not supply one (e.g. the dashboard) must keep handling
 * those types in its local switch.
 */
export type DispatchHandler<K extends DispatchMessageType, S extends DispatchSessionBase> = (
  msg: DispatchMessageMap[K],
  adapter: ClientStoreAdapter<S>,
) => void | false

/** The full dispatch table — every migrated type maps to its handler. */
export type DispatchTable<S extends DispatchSessionBase> = {
  [K in DispatchMessageType]: DispatchHandler<K, S>
}

// ---------------------------------------------------------------------------
// Handlers — one pure delegation per migrated case
//
// Each was byte-for-byte identical between the app and dashboard switches
// (see the PR body's per-case diff verdicts). model_changed (#5618) was
// RECONCILED into the table — its only divergence was a stray-unknown-session
// edge fallback (app → active session; dashboard → flat write), now a clean
// no-op; every known-target case (incl. the dashboard's flat mirror) is
// preserved. Genuinely-divergent cases still left out:
// (permission_mode_changed, agent_idle — carry a dashboard
// flat-state fallback the app lacks; budget_warning/exceeded — platform alert
// APIs; primary_changed, client_joined/left/focus_changed — the app's
// dedicated multi-client store; permission_expired — divergent notification
// lifecycle + the dashboard's #2833 already-resolved branch) are deliberately
// NOT here — they stay platform-local and visible as such. available_models
// LEFT that list in #7728: its divergence was the dashboard-only
// `availableModelsProvider` tag, and keying the roster by provider in shared
// state removed the difference rather than papering over it.
// ---------------------------------------------------------------------------

/**
 * `available_permission_modes` — replace the roster of the provider that sent it
 * inside the shared `permissionModesByProvider` map when the payload parses
 * (#8224; it used to replace one flat list, so a roster for a provider other
 * than the ACTIVE session's — or a stale one nobody refreshed — decided what the
 * mode picker offered). A payload that does not parse is a no-op that preserves
 * every existing roster.
 */
function dispatchAvailablePermissionModes<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['available_permission_modes'],
  adapter: ClientStoreAdapter<S>,
): void {
  const modes = handleAvailablePermissionModes(msg as Record<string, unknown>)
  if (!modes) return
  adapter.updateState((flat) => {
    const previous = (flat as { permissionModesByProvider?: PermissionModesByProvider })
      .permissionModesByProvider
    return {
      permissionModesByProvider: mergePermissionModesByProvider(previous, msg.provider, modes),
    } as unknown as typeof flat
  })
}

/** `session_updated` — rename the matching session in the list. */
function dispatchSessionUpdated<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['session_updated'],
  adapter: ClientStoreAdapter<S>,
): void {
  const updated = handleSessionUpdated(msg as Record<string, unknown>, adapter.getSessions())
  if (updated) {
    adapter.setState({ sessions: updated } as Record<string, SessionInfo[]>)
  }
}

/**
 * `model_changed` — set the session's live `activeModel` AND mirror the model
 * onto its session-list entry (#8962). The session tab chip renders the list
 * entry's `model`, which only `session_list` otherwise refreshed, so the chip
 * kept the old model until a reload. Unknown sessions and a null model (the
 * provider-default marker) leave the list untouched.
 */
function dispatchModelChanged<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['model_changed'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { sessionId, patch } = handleModelChangedPatch(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (!sessionId || !adapter.hasSession(sessionId)) return
  adapter.updateSession(sessionId, () => patch as Partial<S>)
  const model = (patch as { activeModel: string | null }).activeModel
  if (!model) return
  const sessions = adapter.getSessions()
  const entry = sessions.find((s) => s.sessionId === sessionId)
  if (!entry) return
  // The wire carries the SHORT id (`haiku`); `session_list` entries carry the
  // FULL id (`claude-haiku-4-5`). Keep the list in the session_list shape by
  // resolving through the provider roster, and leave the entry untouched when
  // the roster cannot resolve it rather than write a different shape.
  adapter.updateState((flat) => {
    const roster = selectModelsForProvider(
      (flat as { modelsByProvider?: ModelsByProvider }).modelsByProvider,
      entry.provider ?? null,
    ).models
    // Same lookup the labels use (exact id first, then fullId). A roster row with
    // no separate fullId (e.g. a codex/gemini model) is its own full id.
    const row = findModelEntry(roster, model)
    const fullId = row ? (row.fullId || row.id) : undefined
    if (!fullId || fullId === entry.model) return {}
    return {
      sessions: sessions.map((s) => (s.sessionId === sessionId ? { ...s, model: fullId } : s)),
    }
  })
}

/** `agent_busy` — flip the target session to non-idle when it exists locally. */
function dispatchAgentBusy<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['agent_busy'],
  adapter: ClientStoreAdapter<S>,
): void {
  const targetId = resolveSessionId(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (targetId && adapter.hasSession(targetId)) {
    adapter.updateSession(targetId, (ss) => {
      const patch: Partial<DispatchSessionBase> = { ...handleAgentBusy() }
      // #8302: a turn is starting, so the model is working — whatever the last
      // snapshot said ('background-shells', or a positive null while idle). The
      // server's own snapshot (it pushes a session_list on every turn start)
      // overwrites this; until then the indicator must read "Working", not
      // "Waiting on N background shells". `undefined` means the server never
      // sent a reason: that stays unknown, we do not invent one.
      if (ss.busyReason !== undefined && ss.busyReason !== 'turn') patch.busyReason = 'turn'
      // #9912: a real turn is running, so a 'turn' this client wrote for a queued
      // send is no longer its own to put back (`clearBusyReasonTurnMarks`).
      const unmarked = clearBusyReasonTurnMarks(ss.queuedMessages)
      if (unmarked !== ss.queuedMessages) patch.queuedMessages = unmarked
      // #8558: a turn beginning ends the "Session stopped." state. `claude_ready`
      // used to be the only thing that cleared it, but a provider that keeps its
      // process across a Stop (claude-tui) sends `claude_ready` only on start,
      // respawn and model change -- so the strip would have outlived every later
      // turn. `agent_busy` is what every provider's `stream_start` is paired with.
      // Only touched when set, so a session that was never stopped gains no fields.
      if (ss.stoppedAt != null || ss.stoppedCode != null) {
        patch.stoppedAt = null
        patch.stoppedCode = null
      }
      return patch as Partial<S>
    })
  }
}

/**
 * `agent_idle` — flip the target session to idle (#5618). Byte-identical to the
 * prior switch case for a SEEDED session: `updateSession(target, () => handleAgentIdle())`
 * ({ isIdle, streamingMessageId: null, activeTools: [] }). The no-session FALLBACK
 * (the dashboard mirrors the patch into flat state; the app no-ops) is preserved
 * per-client via the optional {@link ClientStoreAdapter.applyNoSessionFallback} hook
 * Open thinking bubbles also close at this boundary (#9822).
 */
function dispatchAgentIdle<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['agent_idle'],
  adapter: ClientStoreAdapter<S>,
): void {
  const targetId = resolveSessionId(msg as Record<string, unknown>, adapter.getActiveSessionId())
  const idlePatch = handleAgentIdle()
  noteTurnEnded(targetId, 'agent_idle') // #8965: streams whose stream_end was missed are over
  if (targetId && adapter.hasSession(targetId)) {
    adapter.updateSession(targetId, (ss) => {
      // #10113: an idle that arrives before the daemon has acknowledged the pending send is the
      // stopped turn's, not this one's: the faked turn survives it whole. Otherwise an idle with no
      // stream_start leaves no placeholder or owner behind.
      if (holdsUnackedFakedTurn(ss)) {
        const { streamingMessageId: _kept, ...rest } = idlePatch
        return rest as unknown as Partial<S>
      }
      const retired = retirePendingPlaceholder(ss)
      return {
        ...(idlePatch as unknown as Partial<S>),
        ...(retired as unknown as Partial<S> | null),
        messages: finalizeThinkingStreams(retired?.messages ?? ss.messages),
      }
    })
  } else {
    adapter.applyNoSessionFallback?.(idlePatch as unknown as Record<string, unknown>)
  }
}

/**
 * `session_activity` — re-derive the target session's `isIdle` from the server's
 * authoritative `isBusy` (#4639, lifted to the shared table by #7518).
 *
 * Lifted rather than copied: this was DASHBOARD-LOCAL, and the mobile app's
 * having no counterpart was a live false negative. `sessionManager.isSessionBusy`
 * — the `isRunning` the #7484 JSONL replay heal is gated on — is the SAME value
 * this ping publishes, so the guard is only correct on a client that consumes the
 * ping. The app consumed nothing, so a session holding an un-polled
 * `Bash(run_in_background: true)` shell kept a stale tool chip until the shell was
 * polled, the session died, or the 4h hard quiesce reaped it (#7507 / #7518).
 *
 * Byte-identical to the dashboard's prior `case 'session_activity'`:
 *  - explicit `sessionId` only — NO `resolveSessionId` active-session fallback
 *    (see {@link handleSessionActivity});
 *  - `hasSession` gate, so an unknown session is a no-op and `session_list` stays
 *    the sole seeder — and therefore NO `applyNoSessionFallback`, unlike
 *    `agent_idle`: the dashboard never mirrored this ping into flat state for an
 *    unseeded session, and its flat `isIdle` for the ACTIVE session still updates
 *    through its own `updateSession` mirror;
 *  - a no-op short-circuit when neither the idle state nor open thinking
 *    bubbles change, which both clients' `updateSession` treats as "no write,
 *    no re-render".
 */
function dispatchSessionActivity<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['session_activity'],
  adapter: ClientStoreAdapter<S>,
): void {
  const parsed = handleSessionActivity(msg as Record<string, unknown>)
  if (!parsed) return
  if (!adapter.hasSession(parsed.sessionId)) return
  if (parsed.isIdle) noteTurnEnded(parsed.sessionId) // #8965: an idle resync, outside any replay window
  adapter.updateSession(parsed.sessionId, (ss) => {
    const messages = parsed.isIdle ? finalizeThinkingStreams(ss.messages) : ss.messages
    return (ss.isIdle === parsed.isIdle && messages === ss.messages
      ? {}
      : { isIdle: parsed.isIdle, messages }) as Partial<S>
  })
}

/**
 * `permission_mode_changed` — apply the new permission mode to the target session
 * (#5618). Reconciliation of the two prior switch cases:
 *  - **Session resolution = targetId-direct** (Decision A): apply when the target is
 *    local, else the dashboard's flat fallback via {@link ClientStoreAdapter.applyNoSessionFallback}.
 *    This drops the APP's prior `effectiveId` retry-to-active-session, which only
 *    diverged when the target wasn't in `sessionStates` — unreachable in normal use
 *    (`session_list` seeds a shell for every session) and a latent multi-client bug
 *    when it did fire (it applied another session's broadcast to the active one).
 *  - **clearPending** (app-only optimistic-revert tracker) is preserved via
 *    {@link ClientStoreAdapter.clearPendingPermissionModeRequests} — the app implements
 *    it, the dashboard omits it. Keyed on `targetId` (the session the broadcast is
 *    *for*), matching the app's prior multi-client-safe clear.
 *  - **`pendingPermissionConfirm: null`** (both clients) via `setState`.
 */
function dispatchPermissionModeChanged<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['permission_mode_changed'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { mode } = handlePermissionModeChanged(msg as Record<string, unknown>)
  const targetId = resolveSessionId(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (targetId && adapter.hasSession(targetId)) {
    adapter.updateSession(targetId, () => ({ permissionMode: mode }) as unknown as Partial<S>)
  } else {
    adapter.applyNoSessionFallback?.({ permissionMode: mode })
  }
  // Guard on targetId (matches the app's prior `if (targetId)`): never clear the
  // tracker with a null key — clearing the app's pending entries is keyed on the
  // session the broadcast is *for*.
  if (targetId) {
    adapter.clearPendingPermissionModeRequests?.(targetId)
  }
  adapter.setState({ pendingPermissionConfirm: null })
}

/** `budget_resumed` — append the "budget resumed" system message. */
function dispatchBudgetResumed<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['budget_resumed'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { systemMessage } = handleBudgetResumed()
  const targetId = resolveSessionId(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (targetId && adapter.hasSession(targetId)) {
    adapter.updateSession(
      targetId,
      (ss) =>
        ({
          messages: [...ss.messages, systemMessage],
        } as Partial<S>),
    )
  } else {
    adapter.addMessage(systemMessage)
  }
}

/** A daemon-wide owner notice, kept out of session conversations. */
function dispatchPrincipalCreated<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['principal_created'],
  adapter: ClientStoreAdapter<S>,
): void {
  const parsed = ServerPrincipalCreatedSchema.safeParse(msg)
  if (!parsed.success) return
  const { label, cwdCount, sessionCount, expiresAt } = parsed.data
  const folders = `${cwdCount} ${cwdCount === 1 ? 'folder' : 'folders'}`
  const sessions = sessionCount > 0 ? `, ${sessionCount} ${sessionCount === 1 ? 'session' : 'sessions'}` : ''
  const message = `New agent sign-in: ${label}, Watch, ${folders}${sessions}, until ${new Date(expiresAt).toLocaleString()}`
  if (adapter.addInfoNotification) adapter.addInfoNotification(message)
  else adapter.alert('New agent sign-in', message)
}

/**
 * `budget_warning` (#5618) — alert the user and append a system message to the
 * target session (or the flat add-message path when it isn't local). Byte-identical
 * across clients except the alert primitive, which is the required `adapter.alert`.
 */
function dispatchBudgetWarning<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['budget_warning'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { warningMessage, systemMessage } = handleBudgetWarning(msg as Record<string, unknown>)
  adapter.alert('Budget Warning', warningMessage)
  const targetId = resolveSessionId(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (targetId && adapter.hasSession(targetId)) {
    adapter.updateSession(targetId, (ss) => ({ messages: [...ss.messages, systemMessage] } as Partial<S>))
  } else {
    adapter.addMessage(systemMessage)
  }
}

/**
 * `rate_limited` (#6334, #5618) — surface the server-side throttle as a brief
 * system notice on the ACTIVE session (or the flat add-message path). Byte-identical
 * across both clients.
 */
function dispatchRateLimited<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['rate_limited'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { chatMessage } = handleRateLimited(msg as Record<string, unknown>)
  const activeId = adapter.getActiveSessionId()
  if (activeId && adapter.hasSession(activeId)) {
    adapter.updateSession(activeId, (ss) => ({ messages: [...ss.messages, chatMessage] } as Partial<S>))
  } else {
    adapter.addMessage(chatMessage)
  }
}

/**
 * `plan_ready` (#5618) — flip the target session into plan-pending. The APP also
 * raises a 'plan' background-session notification via the optional
 * {@link ClientStoreAdapter.notifyPlanReady} hook (the dashboard omits it).
 */
function dispatchPlanReady<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['plan_ready'],
  adapter: ClientStoreAdapter<S>,
): void {
  const planReady = handlePlanReady(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (planReady.sessionId && adapter.hasSession(planReady.sessionId)) {
    adapter.updateSession(planReady.sessionId, () => planReady.patch as unknown as Partial<S>)
  }
  if (planReady.sessionId) {
    adapter.notifyPlanReady?.(planReady.sessionId)
  }
}

/**
 * `server_shutdown` (#5618) — write the shared shutdown patch to flat state. The
 * APP additionally mirrors it into its mobile notification store via the optional
 * {@link ClientStoreAdapter.applyShutdownNotification} hook (the dashboard omits it).
 */
function dispatchServerShutdown<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['server_shutdown'],
  adapter: ClientStoreAdapter<S>,
): void {
  const payload = handleServerShutdown(msg as Record<string, unknown>)
  adapter.setState(payload as unknown as Record<string, unknown>)
  adapter.applyShutdownNotification?.(payload)
}

/**
 * `conversations_list` (#5618) — replace the flat conversation-history list. Both
 * clients write `conversationHistory` + `conversationHistoryLoading: false`
 * identically; the APP's extra error-clear + secondary-store mirror ride the
 * optional {@link ClientStoreAdapter.applyConversationsListExtras} hook.
 */
function dispatchConversationsList<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['conversations_list'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { conversations } = handleConversationsList(msg as Record<string, unknown>)
  adapter.setState({ conversationHistory: conversations, conversationHistoryLoading: false })
  adapter.applyConversationsListExtras?.(conversations)
}

/**
 * `checkpoint_restored` (#5618) — the server created a new session at the restored
 * checkpoint and re-homed this client onto it; auto-switch to it. Both clients
 * switch via the required {@link ClientStoreAdapter.switchToRestoredSession} hook
 * (the app passes its no-notify/no-haptic options, the dashboard plain).
 *
 * #6767/#6827: a 'files'-mode restore keeps the CURRENT session — no
 * `newSessionId`, so the re-home path is a no-op. Confirm the revert visibly
 * instead with a `system` message on the active session's transcript (the
 * `budget_resumed` pattern; byte-identical across both clients) so a files-only
 * rewind is never silent.
 */
function dispatchCheckpointRestored<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['checkpoint_restored'],
  adapter: ClientStoreAdapter<S>,
): void {
  const restored = handleCheckpointRestored(msg as Record<string, unknown>)
  if (restored) {
    // #6808: say what the restore actually did. The notice is parked for the NEW
    // session and appended by each client after that session's history replay ends
    // (a full-history replay would wipe anything appended now). Built before the
    // switch because the checkpoint list it names the checkpoint from belongs to
    // the session being left.
    stashPendingRestoreNotice(
      restored.newSessionId,
      buildCheckpointRestoreNotice(
        restored,
        findCheckpointName(adapter.getCheckpoints(), msg.checkpointId),
      ),
    )
    adapter.switchToRestoredSession(restored.newSessionId)
    return
  }
  const filesRestored = handleCheckpointFilesRestored(msg as Record<string, unknown>)
  if (!filesRestored) return
  const activeId = adapter.getActiveSessionId()
  if (activeId && adapter.hasSession(activeId)) {
    adapter.updateSession(
      activeId,
      (ss) => ({ messages: [...ss.messages, filesRestored.systemMessage] } as Partial<S>),
    )
  } else {
    adapter.addMessage(filesRestored.systemMessage)
  }
}

/**
 * `search_results` (#5618) — apply conversation-search results, dropping a stale
 * response for an older query (the staleness gate reads the live `searchQuery` via
 * the adapter). Both clients write the flat `searchResults` + `searchLoading: false`
 * identically; the APP's extra `searchError` clear + secondary-store mirror ride the
 * optional {@link ClientStoreAdapter.applySearchResultsExtras} hook.
 */
function dispatchSearchResults<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['search_results'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { results, shouldApply } = handleSearchResults(msg as Record<string, unknown>, adapter.getSearchQuery())
  if (!shouldApply) return
  adapter.setState({ searchResults: results, searchLoading: false })
  adapter.applySearchResultsExtras?.(results)
}

/**
 * `budget_resume_ack` (#5752) — acknowledge an actioned `resume_budget`. A
 * no-op when the session was actually paused (the accompanying `budget_resumed`
 * broadcast already showed the "resumed" note); appends a quiet "nothing to
 * resume" note otherwise, so the resume control is never silently dead.
 */
function dispatchBudgetResumeAck<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['budget_resume_ack'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { systemMessage } = handleBudgetResumeAck(msg as Record<string, unknown>)
  if (!systemMessage) return
  const targetId = resolveSessionId(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (targetId && adapter.hasSession(targetId)) {
    adapter.updateSession(
      targetId,
      (ss) =>
        ({
          messages: [...ss.messages, systemMessage],
        } as Partial<S>),
    )
  } else {
    adapter.addMessage(systemMessage)
  }
}

/** `conversation_id` — stamp the conversation id onto its (explicit) session. */
function dispatchConversationId<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['conversation_id'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { sessionId, conversationId } = handleConversationId(msg as Record<string, unknown>)
  // Intentionally does NOT fall back to activeSessionId — a missing sessionId
  // skips the patch entirely (matches both clients' prior inline behaviour).
  if (sessionId && adapter.hasSession(sessionId)) {
    adapter.updateSession(sessionId, () => ({ conversationId } as Partial<S>))
  }
}

/**
 * `tool_input_backfill` (#8415) -- give a held tool card the input a delta replay
 * could not carry. The patch is computed INSIDE the updater, against the live
 * session object, so the identity match in the reconcile holds. No card, no
 * running tool and no terminal line is ever produced.
 */
function dispatchToolInputBackfill<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['tool_input_backfill'],
  adapter: ClientStoreAdapter<S>,
): void {
  const sessionId = resolveSessionId(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (!sessionId || !adapter.hasSession(sessionId)) return
  adapter.updateSession(sessionId, (ss) => handleToolInputBackfill(msg as Record<string, unknown>, ss) as Partial<S>)
}

function dispatchProviderRuntimeInfo<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['provider_runtime_info'],
  adapter: ClientStoreAdapter<S>,
): void {
  if (!adapter.hasSession(msg.sessionId)) return
  const { type: _type, sessionId, ...providerRuntimeInfo } = msg
  adapter.updateSession(sessionId, () => ({ providerRuntimeInfo } as Partial<S>))
}

/** `permission_rules_updated` — replace the target session's rule set. */
function dispatchPermissionRulesUpdated<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['permission_rules_updated'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { sessionId: explicitId, rules, persistentRules } = handlePermissionRulesUpdated(
    msg as Record<string, unknown>,
  )
  const rulesSessionId = explicitId || adapter.getActiveSessionId()
  if (rulesSessionId && adapter.hasSession(rulesSessionId)) {
    adapter.updateSession(
      rulesSessionId,
      // #6771: persistentRules is a distinct field so a client can render
      // durable project grants alongside session rules without conflating them.
      () => ({ sessionRules: rules, persistentRules } as Partial<S>),
    )
  }
}

/** `confirm_permission_mode` — store the pending mode-change confirmation. */
function dispatchConfirmPermissionMode<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['confirm_permission_mode'],
  adapter: ClientStoreAdapter<S>,
): void {
  const pending = handleConfirmPermissionMode(msg as Record<string, unknown>)
  if (pending) {
    adapter.setState({
      pendingPermissionConfirm: pending,
    } as Record<string, PendingPermissionConfirm>)
  }
}

// ---------------------------------------------------------------------------
// Slice 2 — next batch of byte-identical pure-delegation cases (epic #5556)
//
// Each below was diffed app-vs-dashboard and was byte-identical in BOTH
// switches (modulo comment text). The builder-pattern cases resolve a
// `{ sessionId, applyTo }` builder, then patch the target session only when it
// exists locally — none of them carry a flat-`messages`/flat-state fallback in
// either client, which is exactly why they were safe to share (the divergent
// cases that DO have a dashboard flat fallback stay platform-local).
//
// `notification_prefs` is the one slice-2 RECONCILE: the dashboard already
// routed through `handleNotificationPrefs`; the app hand-maintained a
// byte-identical inline Zod parse (same `ServerNotificationPrefsSchema`, same
// `bypassCategories` conditional spread, same warn-on-invalid). Unifying both
// on the shared handler kills that drift — behaviour is preserved for the app
// (the #4542/#4544 source-shape contract is the schema, which is unchanged).
// ---------------------------------------------------------------------------

/** `agent_spawned` — add the spawned background-agent entry to its session. */
function dispatchAgentSpawned<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['agent_spawned'],
  adapter: ClientStoreAdapter<S>,
): void {
  const builder = handleAgentSpawned(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (builder.sessionId && adapter.hasSession(builder.sessionId)) {
    adapter.updateSession(builder.sessionId, (ss) => {
      const next = builder.applyTo(ss.activeAgents ?? [])
      return next === ss.activeAgents ? ({} as Partial<S>) : ({ activeAgents: next } as Partial<S>)
    })
  }
}

/** `agent_completed` — remove the completed background-agent entry. */
function dispatchAgentCompleted<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['agent_completed'],
  adapter: ClientStoreAdapter<S>,
): void {
  const builder = handleAgentCompleted(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (builder.sessionId && adapter.hasSession(builder.sessionId)) {
    adapter.updateSession(builder.sessionId, (ss) => {
      const next = builder.applyTo(ss.activeAgents ?? [])
      return next === ss.activeAgents ? ({} as Partial<S>) : ({ activeAgents: next } as Partial<S>)
    })
  }
}

/** `agent_event` — append a nested child event to the parent Task bubble. */
function dispatchAgentEvent<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['agent_event'],
  adapter: ClientStoreAdapter<S>,
): void {
  const builder = handleAgentEvent(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (builder.sessionId && adapter.hasSession(builder.sessionId)) {
    adapter.updateSession(builder.sessionId, (ss) => {
      const next = builder.applyTo(ss.messages)
      return next === ss.messages ? ({} as Partial<S>) : ({ messages: next } as Partial<S>)
    })
  }
}

/**
 * `background_work_changed` — replace the session's pending-shells snapshot and,
 * when the message carries them (#8302), the busy reason + shell count. Each
 * half is skipped on its own no-op, so a message that changes only the reason
 * (a shell hidden by the advisory sweep, `pending` unchanged) still lands.
 */
function dispatchBackgroundWorkChanged<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['background_work_changed'],
  adapter: ClientStoreAdapter<S>,
): void {
  const builder = handleBackgroundWorkChanged(
    msg as Record<string, unknown>,
    adapter.getActiveSessionId(),
  )
  const busy = parseBusyState(msg as Record<string, unknown>)
  if (builder.sessionId && adapter.hasSession(builder.sessionId)) {
    adapter.updateSession(builder.sessionId, (ss) => {
      const patch: Partial<DispatchSessionBase> = {}
      const next = builder.applyTo(ss.pendingBackgroundShells ?? [])
      if (next !== ss.pendingBackgroundShells) patch.pendingBackgroundShells = next
      if (busy && busyStateDiffers(ss, busy)) Object.assign(patch, busy)
      // #9912: the daemon says a turn is running (see `clearBusyReasonTurnMarks`).
      if (busy?.busyReason === 'turn') {
        const unmarked = clearBusyReasonTurnMarks(ss.queuedMessages)
        if (unmarked !== ss.queuedMessages) patch.queuedMessages = unmarked
      }
      return patch as Partial<S>
    })
  }
}

/**
 * `message_queued` / `message_dequeued` (#5937) — reconcile / remove the
 * dequeued entry in the session's `queuedMessages`. Same builder-on-a-list shape
 * as `background_work_changed`: apply against the current array, and skip the
 * write (referential equality) when the builder returned the same array (a
 * duplicate `message_queued` or an unknown-id `message_dequeued`).
 */
function dispatchQueuedMessages<S extends DispatchSessionBase>(
  handle: (
    msg: Record<string, unknown>,
    activeSessionId: string | null,
  ) => QueuedMessagesBuilder | null,
): (msg: Record<string, unknown>, adapter: ClientStoreAdapter<S>) => void {
  return (msg, adapter) => {
    const builder = handle(msg, adapter.getActiveSessionId())
    if (builder && builder.sessionId && adapter.hasSession(builder.sessionId)) {
      adapter.updateSession(builder.sessionId, (ss) => {
        const attempt = inputAttempt(msg.attempt)
        const known = ss.messages.find((m) => m.id === msg.clientMessageId && m.type === 'user_input')?.attempt
        if (attempt !== undefined && known !== undefined && attempt < known) return {} as Partial<S>
        const next = builder.applyTo(ss.queuedMessages ?? []).queuedMessages
        // Compare against the ORIGINAL field (mirrors dispatchBackgroundWorkChanged):
        // when the builder returned the same array AND the field already held it,
        // skip the write so React's referential check elides a re-render. When the
        // field was undefined, `next` is a fresh array (!== undefined) → write.
        const patch: Partial<S> =
          next === ss.queuedMessages ? ({} as Partial<S>) : ({ queuedMessages: next } as Partial<S>)
        if (msg.type === 'message_queued' && attempt !== undefined) {
          const messages = ss.messages.map((m) => m.type === 'user_input' && m.id === msg.clientMessageId
            ? applyAttemptState(m, attempt) : m)
          if (messages.some((m, i) => m !== ss.messages[i])) (patch as { messages?: ChatMessage[] }).messages = messages
        }
        // #6291 — in the SAME update, retire a client-faked optimistic "working"
        // turn (streamingMessageId: 'pending' + 'thinking' bubble) when this
        // message_queued confirms the send the server actually queued. This makes
        // the spinner→badge swap happen in one step immediately instead of waiting
        // for the client's 5s stream-stall safety net.
        // #6302 — thread the pending-turn OWNER so the reconcile fires only for
        // this client's own optimistic send (queued echo's clientMessageId ===
        // pendingClientMessageId), not another client's broadcast queued send.
        const turnPatch = builder.reconcileFakedFreshTurn?.({
          streamingMessageId: ss.streamingMessageId ?? null,
          messages: ss.messages,
          pendingClientMessageId: ss.pendingClientMessageId ?? null,
        })
        // #9069 — a Stop's per-item dequeue extends one coalesced "Not sent" notice.
        // Read the queue BEFORE applyTo removed the entry (ss is the pre-update state).
        const discard = builder.discardNotice?.(
          {
            queuedMessages: ss.queuedMessages ?? [],
            interruptedQueued: ss.interruptedQueued ?? [],
            messages: ss.messages,
          },
          Date.now(),
        )
        if (discard) {
          ;(patch as { messages?: ChatMessage[] }).messages = discard.messages
          ;(patch as { interruptedQueued?: QueuedSessionMessage[] }).interruptedQueued =
            discard.interruptedQueued
        }
        if (builder.cancelDeliveryFor) {
          const cancelled = cancelInputDelivery(ss.inputDeliveries, builder.cancelDeliveryFor)
          if (cancelled !== ss.inputDeliveries) {
            ;(patch as { inputDeliveries?: InputDeliveryMap }).inputDeliveries = cancelled
          }
        }
        if (builder.reconcileMessages) {
          const held = (patch as { messages?: ChatMessage[] }).messages ?? ss.messages
          const cleared = builder.reconcileMessages(held, [...(ss.queuedMessages ?? []), ...(ss.interruptedQueued ?? [])])
          if (cleared !== held) (patch as { messages?: ChatMessage[] }).messages = cleared
        }
        // #9825 — a follow-up the daemon still holds whose bubble the page holds (a rebuilt
        // transcript replays the bubble, not the queue) gets its queue entry back. Runs after
        // the marks above: a bubble marked "Not sent" is never restored.
        if (builder.restoreQueued) {
          const queue = (patch as { queuedMessages?: QueuedSessionMessage[] }).queuedMessages ?? ss.queuedMessages ?? []
          const restoredQueue = builder.restoreQueued(
            queue,
            (patch as { messages?: ChatMessage[] }).messages ?? ss.messages,
          )
          if (restoredQueue !== queue) (patch as { queuedMessages?: QueuedSessionMessage[] }).queuedMessages = restoredQueue
        }
        // #10113 — this client's own pending turn was retired by the queue echo: remember on
        // the entry that it waits for the CLI to start, so its flush re-arms the indicator.
        if (turnPatch?.retiredForQueuedId) {
          const queue = (patch as { queuedMessages?: QueuedSessionMessage[] }).queuedMessages ?? ss.queuedMessages ?? []
          const marked = markAwaitingTurnStart(queue, turnPatch.retiredForQueuedId)
          if (marked !== queue) (patch as { queuedMessages?: QueuedSessionMessage[] }).queuedMessages = marked
        }
        // #10113 — the flush of that entry: re-arm the pending turn until stream_start.
        const rearm = builder.rearmPendingTurn?.({
          streamingMessageId: ss.streamingMessageId ?? null,
          messages: ss.messages,
          pendingClientMessageId: ss.pendingClientMessageId ?? null,
          queuedMessages: ss.queuedMessages ?? [],
        })
        if (rearm) {
          Object.assign(patch, {
            streamingMessageId: rearm.streamingMessageId,
            pendingClientMessageId: rearm.pendingClientMessageId,
            messages: rearm.messages,
          })
        }
        if (turnPatch) {
          if ('streamingMessageId' in turnPatch) {
            ;(patch as { streamingMessageId?: string | null }).streamingMessageId =
              turnPatch.streamingMessageId
          }
          if ('pendingClientMessageId' in turnPatch) {
            ;(patch as { pendingClientMessageId?: string | null }).pendingClientMessageId =
              turnPatch.pendingClientMessageId
          }
          if (turnPatch.messages) {
            ;(patch as { messages?: ChatMessage[] }).messages = turnPatch.messages
          }
        }
        return patch
      })
    }
  }
}

/**
 * Factory (audit P2-10) for the `{sessionId, patch} → hasSession → updateSession`
 * dispatchers that were byte-identical modulo handler name (plan_started,
 * mcp_servers, session_usage, session_context). A missed copy silently misroutes
 * a session patch, so the shape lives here once. `handle` parses the wire message
 * (with the active-session fallback) and returns the target id + patch; the
 * dispatcher applies it only when the session exists.
 * `session_cost_threshold_crossed` stays a one-off (no active-session fallback,
 * different cast) and `inactivity_warning` stays separate (nullable result).
 */
function sessionPatchDispatcher<S extends DispatchSessionBase>(
  handle: (msg: Record<string, unknown>, activeSessionId: string | null) => { sessionId: string | null; patch: unknown },
): (msg: Record<string, unknown>, adapter: ClientStoreAdapter<S>) => void {
  return (msg, adapter) => {
    const { sessionId, patch } = handle(msg, adapter.getActiveSessionId())
    if (sessionId && adapter.hasSession(sessionId)) {
      adapter.updateSession(sessionId, () => patch as Partial<S>)
    }
  }
}

/** `inactivity_warning` — stamp the soft check-in prompt onto its session. */
function dispatchInactivityWarning<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['inactivity_warning'],
  adapter: ClientStoreAdapter<S>,
): void {
  const warning = handleInactivityWarning(
    msg as Record<string, unknown>,
    adapter.getActiveSessionId(),
  )
  if (warning && warning.sessionId && adapter.hasSession(warning.sessionId)) {
    adapter.updateSession(warning.sessionId, () => warning.patch as Partial<S>)
  }
}

/** `session_cost_threshold_crossed` — store the one-shot cost-warning banner. */
function dispatchSessionCostThresholdCrossed<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['session_cost_threshold_crossed'],
  adapter: ClientStoreAdapter<S>,
): void {
  // Explicit sessionId only — no active-session fallback (matches both clients).
  const { sessionId, patch } = handleSessionCostThresholdCrossed(msg as Record<string, unknown>)
  if (sessionId && adapter.hasSession(sessionId)) {
    adapter.updateSession(sessionId, () => patch as unknown as Partial<S>)
  }
}

/** `dev_preview` — add/replace a dev-preview entry (deduped by port). */
function dispatchDevPreview<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['dev_preview'],
  adapter: ClientStoreAdapter<S>,
): void {
  const builder = handleDevPreview(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (builder.sessionId && adapter.hasSession(builder.sessionId)) {
    adapter.updateSession(builder.sessionId, (ss) => builder.applyTo(ss.devPreviews ?? []) as Partial<S>)
  }
}

/** `dev_preview_stopped` — remove the dev-preview entry matching `port`. */
function dispatchDevPreviewStopped<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['dev_preview_stopped'],
  adapter: ClientStoreAdapter<S>,
): void {
  const builder = handleDevPreviewStopped(
    msg as Record<string, unknown>,
    adapter.getActiveSessionId(),
  )
  if (builder.sessionId && adapter.hasSession(builder.sessionId)) {
    adapter.updateSession(builder.sessionId, (ss) => builder.applyTo(ss.devPreviews ?? []) as Partial<S>)
  }
}

/** `web_feature_status` — replace the flat Claude-Code-Web availability flags. */
function dispatchWebFeatureStatus<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['web_feature_status'],
  adapter: ClientStoreAdapter<S>,
): void {
  adapter.setState(
    handleWebFeatureStatus(msg as Record<string, unknown>) as unknown as Record<string, unknown>,
  )
}

/** `web_task_list` — replace the flat web-task list. */
function dispatchWebTaskList<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['web_task_list'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { tasks } = handleWebTaskList(msg as Record<string, unknown>)
  adapter.setState({ webTasks: tasks as WebTask[] } as Record<string, WebTask[]>)
}

// ---------------------------------------------------------------------------
// Inventory list-replacement cases (#5618 Batch 2)
//
// slash_commands / agent_list / provider_list each replace a single flat
// connection-state list. They share the base flat-state write across both
// clients; the only divergences are platform-specific side-effects handled by
// the OPTIONAL adapter hooks above (the app mirrors slash/agent lists into its
// secondary `useConversationStore`, and tightens provider elements via
// `mapProviderList`). With both hooks omitted, the dashboard's prior verbatim
// behaviour is preserved exactly.
// ---------------------------------------------------------------------------

/** `slash_commands` — replace the flat slash-command list (broadcast-guarded). */
function dispatchSlashCommands<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['slash_commands'],
  adapter: ClientStoreAdapter<S>,
): void {
  const result = handleSlashCommands(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (!result) return
  adapter.setState({ slashCommands: result.commands } as Record<string, unknown[]>)
  adapter.syncSecondaryInventory?.('slashCommands', result.commands)
}

/** `agent_list` — replace the flat custom-agent list (broadcast-guarded). */
function dispatchAgentList<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['agent_list'],
  adapter: ClientStoreAdapter<S>,
): void {
  const result = handleAgentList(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (!result) return
  adapter.setState({ customAgents: result.agents } as Record<string, unknown[]>)
  adapter.syncSecondaryInventory?.('customAgents', result.agents)
}

/** `provider_list` — replace the flat provider list (server-wide; app tightens). */
function dispatchProviderList<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['provider_list'],
  adapter: ClientStoreAdapter<S>,
): void {
  const result = handleProviderList(msg as Record<string, unknown>)
  if (!result) return
  const providers = adapter.mapProviderList
    ? adapter.mapProviderList(result.providers)
    : result.providers
  adapter.setState({ availableProviders: providers } as Record<string, unknown[]>)
  // #8151 (C3) — best-effort: absent on an older server, and the adapter
  // itself decides whether an explicit user choice outranks it.
  if (result.defaultProvider) adapter.applyServerDefaultProvider?.(result.defaultProvider)
}

// ---------------------------------------------------------------------------
// Error-sink / session-status cases (#5618 Batch 3)
//
// session_restore_failed / session_persist_failed surface a recoverable error
// via the `addServerError` hook (their ONLY effect — no shared store mutation),
// so they DECLINE when the adapter has no `addServerError` (matching the
// file-ops / git `getCallback` pattern). session_stopped performs a shared
// session patch (`stoppedAt`/`stoppedCode`) and ALSO fires the dashboard's
// optional info toast, so it always OWNS the message.
// ---------------------------------------------------------------------------

/** `session_restore_failed` — surface the failure (app structured / dashboard banner). */
function dispatchSessionRestoreFailed<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['session_restore_failed'],
  adapter: ClientStoreAdapter<S>,
): void | false {
  if (!adapter.addServerError) return false
  const r = handleSessionRestoreFailed(msg as Record<string, unknown>)
  adapter.addServerError(r.systemMessage.content, {
    category: 'session',
    recoverable: true,
    ...(r.sessionId ? { sessionId: r.sessionId } : {}),
    ...(r.errorCode ? { errorCode: r.errorCode } : {}),
  })
  // eslint-disable-next-line no-console
  console.warn('[session_restore_failed]', {
    sessionId: r.sessionId,
    name: r.name,
    provider: r.provider,
    cwd: r.cwd,
    model: r.model,
    permissionMode: r.permissionMode,
    errorCode: r.errorCode,
    errorMessage: r.errorMessage,
    historyLength: r.historyLength,
  })
}

/** `session_persist_failed` — surface the "change not saved" error (#5714/#5701). */
function dispatchSessionPersistFailed<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['session_persist_failed'],
  adapter: ClientStoreAdapter<S>,
): void | false {
  if (!adapter.addServerError) return false
  const r = handleSessionPersistFailed(msg as Record<string, unknown>)
  adapter.addServerError(r.message, {
    category: 'session',
    recoverable: true,
    ...(r.sessionId ? { sessionId: r.sessionId } : {}),
  })
  // eslint-disable-next-line no-console
  console.warn('[session_persist_failed]', { sessionId: r.sessionId, name: r.name })
}

/** `session_stopped` — set stoppedAt/stoppedCode + optional dashboard info toast. */
function dispatchSessionStopped<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['session_stopped'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { sessionId, patch } = handleSessionStopped(
    msg as Record<string, unknown>,
    adapter.getActiveSessionId(),
  )
  if (sessionId && adapter.hasSession(sessionId)) {
    adapter.updateSession(sessionId, (ss) => {
      // #10113 — the Stop is acknowledged (some providers' process is gone, others stay alive): a faked turn that is
      // over (a re-armed one, or one the daemon acknowledged) has nothing left to wait for. One whose send is not yet acknowledged may be
      // outlived by this very frame (the Stop's own), so it is left for the send's echo to find.
      const retired = retirePendingPlaceholder(ss)
      // #10121 — follow-ups of this client's own still held wait for the next turn to start: a send made
      // while Stop was settling was queued as an ordinary follow-up and gets its indicator at flush.
      const marked = markOwnQueuedAwaitingTurnStart(ss.queuedMessages, ss.inputDeliveries)
      return {
        ...patch,
        ...retired,
        // #9822 — an agent can exit without closing its thinking stream or emitting a result.
        messages: finalizeThinkingStreams(retired?.messages ?? ss.messages),
        ...(marked !== ss.queuedMessages ? { queuedMessages: marked } : {}),
      } as unknown as Partial<S>
    })
  }
  // Dashboard-only info toast (#4878). The app omits the hook (#4879 — the
  // inline session banner already carries the signal). Computed identically to
  // the dashboard's prior inline message; fires regardless of session existence,
  // matching the dashboard's prior unconditional `addInfoNotification`.
  const code = (patch as { stoppedCode?: number | null }).stoppedCode
  const message = code != null && code !== 0 ? `Session stopped. (exit ${code})` : 'Session stopped.'
  adapter.addInfoNotification?.(message)
}

// ---------------------------------------------------------------------------
// Multi-client cases (#5618 Batch 4)
//
// primary_changed / session_role / client_focus_changed differed between the
// clients ONLY in where the multi-client state lives (the app's dedicated
// `useMultiClientStore` vs the dashboard's flat store) — the mutations were
// identical. The `getMyClientId` / `getFollowMode` / `switchSession` accessors
// hide that, so all three are now fully shared. primary_changed additionally
// mirrors into the app's secondary store via the optional `setPrimaryClientId`
// hook (out-of-contract). session_role / client_focus_changed DECLINE when the
// multi-client accessors are absent (a client that hasn't opted in keeps its
// local switch).
// ---------------------------------------------------------------------------

/** `primary_changed` — update the per-session / flat primary pointer (+ app mirror). */
function dispatchPrimaryChanged<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['primary_changed'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { sessionId, primaryClientId } = handlePrimaryChanged(msg as Record<string, unknown>)
  // App mirrors the raw pointer into its multi-client presence store first
  // (matches the prior inline order); the dashboard omits this hook.
  adapter.setPrimaryClientId?.(primaryClientId)
  if (sessionId && adapter.hasSession(sessionId)) {
    adapter.updateSession(sessionId, () => ({ primaryClientId } as Partial<S>))
  } else if (!sessionId || sessionId === 'default') {
    adapter.setState({ primaryClientId } as Record<string, unknown>)
  }
}

/** `session_role` — store this client's derived role + primary on the session. */
function dispatchSessionRole<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['session_role'],
  adapter: ClientStoreAdapter<S>,
): void | false {
  if (!adapter.getMyClientId) return false
  const role = handleSessionRole(msg as Record<string, unknown>, adapter.getMyClientId())
  if (role.sessionId && adapter.hasSession(role.sessionId)) {
    adapter.updateSession(
      role.sessionId,
      () => ({ sessionRole: role.role, primaryClientId: role.primaryClientId } as Partial<S>),
    )
  }
}

/** `client_focus_changed` — follow-mode auto-switch to another client's session. */
function dispatchClientFocusChanged<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['client_focus_changed'],
  adapter: ClientStoreAdapter<S>,
): void | false {
  if (!adapter.getFollowMode || !adapter.getMyClientId || !adapter.switchSession) return false
  const focus = handleClientFocusChanged(msg as Record<string, unknown>)
  if (!focus) return
  if (
    adapter.getFollowMode() &&
    focus.clientId !== adapter.getMyClientId() &&
    focus.sessionId !== adapter.getActiveSessionId() &&
    adapter.hasSession(focus.sessionId)
  ) {
    adapter.switchSession(focus.sessionId)
  }
}

// ---------------------------------------------------------------------------
// Models / cost cases (#5618 Batch 5a)
//
// available_models replaces the roster of the provider that BROADCAST it inside
// the shared `modelsByProvider` map (#7728 — it used to replace one global list,
// so the last broadcast on a mixed-provider machine hid or mis-populated every
// other session's picker). cost_update applies the shared per-session `sessionCost`
// patch (+ the app's flat/cost-store mirror via `setCostUpdate`). Both ALWAYS
// own the message — the optional hook only carries the platform-specific extra,
// never gates ownership.
// ---------------------------------------------------------------------------

/** `available_models` — replace that provider's roster (skip entirely if not an array). */
function dispatchAvailableModels<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['available_models'],
  adapter: ClientStoreAdapter<S>,
): void {
  // Both clients guard on Array.isArray BEFORE writing — a non-array payload is a
  // no-op that PRESERVES the existing rosters (NOT a clobber to []).
  if (!Array.isArray(msg.models)) return
  const { models, defaultModelId } = handleAvailableModels(msg as Record<string, unknown>)
  // #7728 — read-modify-write: every OTHER provider's roster survives. The
  // provider tag is parsed inside `mergeModelsByProvider` (untagged broadcasts
  // land in their own bucket, which is not the same as an empty roster), so
  // neither client needs a per-client hook for it any more.
  adapter.updateState((flat) => {
    const previous = (flat as { modelsByProvider?: ModelsByProvider }).modelsByProvider
    return {
      modelsByProvider: mergeModelsByProvider(previous, (msg as Record<string, unknown>).provider, {
        models,
        defaultModelId,
      }),
    } as unknown as typeof flat
  })
}

/** `cost_update` — per-session sessionCost patch (+ app flat/cost-store mirror). */
function dispatchCostUpdate<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['cost_update'],
  adapter: ClientStoreAdapter<S>,
): void {
  const result = handleCostUpdate(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (result.sessionId && adapter.hasSession(result.sessionId)) {
    adapter.updateSession(result.sessionId, () => result.patch as Partial<S>)
  }
  // App-only: flat totalCost/costBudget + the useCostStore dual-write.
  const totalCost = typeof msg.totalCost === 'number' ? msg.totalCost : null
  const budget = typeof msg.budget === 'number' ? msg.budget : null
  adapter.setCostUpdate?.(totalCost, budget)
}

// ---------------------------------------------------------------------------
// Connect-time burst / tunnel cases (#5618 Batch 5b)
//
// tunnel_url_changed's ONLY effect is repointing the persisted tunnel endpoint
// (platform-local storage) — so it DECLINES without `applyRotatedTunnelUrl`.
// auth_bootstrap folds the connect-time provider/slash/agent lists into one
// frame; it reuses the Batch 2 `mapProviderList` / `syncSecondaryInventory` hooks
// and applies the tunnel URL best-effort, so it always OWNS the message via its
// shared flat writes.
// ---------------------------------------------------------------------------

/** `tunnel_url_changed` — repoint the persisted tunnel endpoint (platform-local apply). */
function dispatchTunnelUrlChanged<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['tunnel_url_changed'],
  adapter: ClientStoreAdapter<S>,
): void | false {
  if (!adapter.applyRotatedTunnelUrl) return false
  const rotated = handleTunnelUrlChanged(msg as Record<string, unknown>)
  if (rotated) adapter.applyRotatedTunnelUrl(rotated.url, rotated.previousUrl)
}

/** `auth_bootstrap` — connect-time burst: tunnel URL + provider/slash/agent lists. */
function dispatchAuthBootstrap<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['auth_bootstrap'],
  adapter: ClientStoreAdapter<S>,
): void {
  const boot = handleAuthBootstrap(msg as Record<string, unknown>)
  if (boot.credentialConfirmation) return
  // Re-learn a tunnel URL that may have rotated while offline. Applied BEFORE the
  // session-scope guard so a stale-session burst still refreshes the URL.
  if (boot.tunnelUrl) adapter.applyRotatedTunnelUrl?.(boot.tunnelUrl, null)
  // Providers — server-wide, no session guard. The app tightens elements via
  // mapProviderList; the dashboard writes verbatim (the Batch 2 divergence).
  const providers = adapter.mapProviderList ? adapter.mapProviderList(boot.providers) : boot.providers
  adapter.setState({ availableProviders: providers } as Record<string, unknown>)
  // #8151 (C3) — same best-effort apply as dispatchProviderList; this is the
  // connect-time fast path most clients actually learn the default from.
  if (boot.defaultProvider) adapter.applyServerDefaultProvider?.(boot.defaultProvider)
  // Slash commands + agents are scoped to the connect-time active session: skip
  // them (but keep providers) when a session switch already moved off the burst's
  // sessionId — the post-switch flow re-requests them.
  const activeId = adapter.getActiveSessionId()
  if (boot.sessionId && activeId && boot.sessionId !== activeId) return
  adapter.setState({ slashCommands: boot.slashCommands } as Record<string, unknown>)
  adapter.syncSecondaryInventory?.('slashCommands', boot.slashCommands)
  adapter.setState({ customAgents: boot.agents } as Record<string, unknown>)
  adapter.syncSecondaryInventory?.('customAgents', boot.agents)
}

/**
 * `notification_prefs` — validate + store the notification-prefs snapshot.
 * Slice-2 RECONCILE: both clients now share `handleNotificationPrefs`. A failed
 * parse logs a warning and leaves existing state untouched (prior behaviour on
 * both sides). The dashboard already did exactly this; the app's previously
 * inline Zod parse was byte-identical and is now retired.
 */
function dispatchNotificationPrefs<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['notification_prefs'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { notificationPrefs, issues } = handleNotificationPrefs(msg as Record<string, unknown>)
  if (!notificationPrefs) {
    // eslint-disable-next-line no-console
    console.warn('notification_prefs: invalid payload from server', issues)
    return
  }
  adapter.setState({ notificationPrefs } as Record<string, NotificationPrefsState>)
}

// ---------------------------------------------------------------------------
// Slice 3 — file-ops / git wrapper cases (epic #5556, #5653)
//
// Each was the SAME `getCallback(name) → shared*(msg) → cb(payload)` shape in
// the app switch: parse the wire message with an existing store-core handler,
// then invoke a one-shot imperative callback the UI registered out-of-band.
// There is NO store mutation — the only effect is the callback invocation — so
// these route through `adapter.getCallback` instead of the session/flat-state
// methods the other cases use.
//
// Each handler DECLINES (returns `false`) when the adapter has no
// `getCallback`, so a client that has not opted its imperative-callback
// registry into the table (the dashboard) falls through to its own switch
// unchanged. A client that DID opt in (the app) always OWNS the message: it
// invokes the callback when one is registered and no-ops otherwise — exactly
// the prior inline `if (cb) cb(...)` behaviour.
// ---------------------------------------------------------------------------

/**
 * Resolve the imperative callback for `name` through the adapter. Returns the
 * special `DECLINE` sentinel when the adapter does not implement `getCallback`
 * at all (client not opted in), or the (possibly null) callback otherwise.
 */
const DECLINE = Symbol('dispatch-decline')

function resolveCallback<S extends DispatchSessionBase>(
  adapter: ClientStoreAdapter<S>,
  name: DispatchCallbackName,
): ((payload: DispatchCallbackPayload) => void) | null | undefined | typeof DECLINE {
  if (typeof adapter.getCallback !== 'function') return DECLINE
  return adapter.getCallback(name)
}

/**
 * Factory (audit P2-10) for the file-ops / git DECLINE handlers, which were an
 * identical `resolveCallback(name) → cb === DECLINE ? false : cb(transform(msg))`
 * template (six bare + three payload-reshaping variants). The `cb === DECLINE`
 * guard is the load-bearing part — a copy that forgot it would silently take
 * ownership of a message on a client (e.g. the dashboard) that never registered
 * the callback, so it lives here once. `transform` parses the wire message into
 * the callback payload (identity-ish for the bare cases, a reshape for diff /
 * git-status / git-branches).
 */
function callbackDispatcher<S extends DispatchSessionBase>(
  name: DispatchCallbackName,
  transform: (msg: Record<string, unknown>) => DispatchCallbackPayload,
): (msg: Record<string, unknown>, adapter: ClientStoreAdapter<S>) => void | false {
  return (msg, adapter) => {
    const cb = resolveCallback(adapter, name)
    if (cb === DECLINE) return false
    if (cb) cb(transform(msg))
  }
}

// ---------------------------------------------------------------------------
// Slice 4 — web-task upsert (epic #5556)
//
// `web_task_created` and `web_task_updated` were BYTE-IDENTICAL in both the app
// and dashboard switches: validate the `task` payload via `handleWebTaskUpsert`,
// then filter the flat `webTasks` list by `taskId` and append the new task. The
// only reason they were not in slices 1-3 is the read-modify-write upsert needs
// to read the prior `webTasks` list — hence the new `adapter.updateState`
// functional-flat-update primitive (both clients back it with their Zustand
// `set((state) => …)`, which is exactly what the inline cases used). A malformed
// payload (`task: null`) is a no-op on both clients — same guard as before.
// ---------------------------------------------------------------------------

/** `web_task_created` / `web_task_updated` — upsert the task into the flat list. */
function dispatchWebTaskUpsert<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['web_task_created'] | DispatchMessageMap['web_task_updated'],
  adapter: ClientStoreAdapter<S>,
): void {
  const { task } = handleWebTaskUpsert(msg as Record<string, unknown>)
  if (!task) return
  adapter.updateState((flat) => {
    const existing = (flat as { webTasks?: WebTask[] }).webTasks ?? []
    return { webTasks: applyWebTaskUpsert(existing, task) } as unknown as typeof flat
  })
}

/**
 * `checkpoint_created` (#5618 Batch 6) — append the new checkpoint to the
 * active-session list. Byte-identical between the clients' switches modulo the
 * app's extra mirror into its `useConversationStore` (abstracted behind
 * `syncSecondaryCheckpoints`, which the dashboard omits). Reads the prior list
 * via `getCheckpoints()` and only writes on a non-null handler result — matching
 * each client's prior `if (next) { set(...) }` guard (no no-op state churn).
 */
function dispatchCheckpointCreated<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['checkpoint_created'],
  adapter: ClientStoreAdapter<S>,
): void {
  const next = handleCheckpointCreated(
    msg as Record<string, unknown>,
    adapter.getCheckpoints(),
    adapter.getActiveSessionId(),
  )
  if (!next) return
  adapter.setState({ checkpoints: next } as Record<string, Checkpoint[]>)
  adapter.syncSecondaryCheckpoints?.({ kind: 'append', checkpoint: msg.checkpoint as Checkpoint })
}

/**
 * `checkpoint_list` (#5618 Batch 6) — replace the active-session checkpoint list
 * with the server array. Pure flat write (no prior state needed); the app also
 * mirrors the replacement into its secondary store via `syncSecondaryCheckpoints`.
 */
function dispatchCheckpointList<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['checkpoint_list'],
  adapter: ClientStoreAdapter<S>,
): void {
  const next = handleCheckpointList(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (!next) return
  adapter.setState({ checkpoints: next } as Record<string, Checkpoint[]>)
  adapter.syncSecondaryCheckpoints?.({ kind: 'replace', checkpoints: next })
}

/**
 * What a person sees of a question form: each question's text, its option
 * labels and whether it is multi-select. The synthetic "Other" sentinel the
 * normalizer appends is left out, so a card built before it existed (or by a
 * client that dropped it) still matches.
 */
function questionSignature(questions: unknown): string | null {
  if (!Array.isArray(questions)) return null
  return JSON.stringify(
    questions.map((q) => {
      const qq = (q ?? {}) as { question?: unknown; options?: unknown; multiSelect?: unknown }
      const options = Array.isArray(qq.options) ? qq.options : []
      return [
        qq.question,
        options
          .filter((o) => (o as { value?: unknown })?.value !== OTHER_OPTION_VALUE)
          .map((o) => (o as { label?: unknown })?.label),
        qq.multiSelect === true,
      ]
    }),
  )
}

/** Do two prompts ask the same thing? See {@link questionSignature}. */
function sameQuestions(a: unknown, b: unknown): boolean {
  const sa = questionSignature(a)
  return sa !== null && sa === questionSignature(b)
}

/**
 * `user_question` (#5618) — append the question prompt to its (resolved)
 * session, falling back to the global log, then raise a background-session
 * notification. Byte-identical between the two clients' switches: both parsed
 * via the shared `handleUserQuestion`, appended the prompt, and called
 * `pushSessionNotification(sessionId, 'question', questionText)`. The only
 * divergence was inside each client's own `pushSessionNotification` (the app
 * also hits its mobile push-notification store) — abstracted behind the
 * adapter method, so this handler stays platform-agnostic.
 */
function dispatchUserQuestion<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['user_question'],
  adapter: ClientStoreAdapter<S>,
): void {
  const parsed = handleUserQuestion(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (!parsed) return
  const { sessionId, chatMessage, questionText } = parsed
  // #7420 — a `user_question` that arrives while its session's replay window is
  // open is either an entry the replay itself delivered or a LIVE question that
  // raced it, and the two build byte-identical ChatMessages (no `requestId`, no
  // `expiresAt`). The wire frame is the only place they differ — `historySeq`
  // is stamped by `replayHistory` and absent from every live broadcast — and
  // this is the last point at which it is still in hand, so record the verdict
  // now. Both server replay paths map `_seq` onto the wire — `replayHistory`
  // always did, and #7454 (PR #7458) closed the `request_full_history` gap
  // where its replayed questions read as live here (the benign direction:
  // left unstamped, never falsely resolved). `history_replay_end`'s sweep then skips the live ones instead of
  // stamping them '(resolved)' and destroying the answer path for that turn.
  const seq = (msg as { historySeq?: unknown }).historySeq
  const deliveredByReplay = typeof seq === 'number' && Number.isFinite(seq)
  // #7457 — a LIVE frame carrying a `toolUseId` we already hold a prompt for is
  // a RE-DELIVERY of that same question, not a second one, and it SUPERSEDES the
  // copy held: `answered` cleared (it may have been stamped '(resolved)' by the
  // replay-end sweep moments ago), id and timestamp kept so the bubble neither
  // moves nor re-ages. Exactly the merge `handlePermissionRequest` has always
  // done for a re-sent `permission_request`, keyed on `toolUseId` because that
  // is what a question carries instead of a `requestId`.
  //
  // Its producer is the server's `resendPendingQuestions` (ws-history.js), which
  // re-asserts every still-blocked question after each replay's
  // `history_replay_end`; a stuck model re-emitting the same AskUserQuestion
  // payload (the pre-#4668 failure mode) collapses the same way.
  //
  // That live branch is kept apart from the replayed one below (#8336), and
  // both search only the view a rebuild will KEEP (`replayDedupCache`, #7508):
  // during a full rebuild the pre-replay prefix is sliced off at
  // `history_replay_end` (`messages.slice(base)`), so a copy matched there would
  // be written into the part of the array about to be discarded and the
  // question would vanish from the transcript entirely.
  const toolUseId = chatMessage.toolUseId
  // #8336 — a REPLAYED frame for a question this client already holds is the
  // same question, delivered again. That happens on any cursor-honoured delta
  // replay: the client got the question LIVE (no `historySeq`, so no cursor
  // advance), reconnects, and the server replays everything past the cursor --
  // the question included. Both used to be appended, so the transcript showed
  // the card twice (and the sweep then stamped both). It now collapses onto
  // the held bubble exactly as a live re-send does, with the rules below
  // differing only in what the replayed copy is ALLOWED to change.
  const hasToolUseId = typeof toolUseId === 'string' && toolUseId.length > 0
  // The id the ledger must name is the one that SURVIVES this dispatch: on a
  // supersede the freshly minted `chatMessage.id` is discarded, and recording it
  // would protect a message that is not in the array while leaving the revived
  // one stampable by the sweep.
  //
  // #7509 F4 — a LIVE supersede revives EVERY copy it matches, so more than one id
  // can survive; the ledger below names all of them.
  let survivingIds: string[] = [chatMessage.id]
  // #7509 F6 — whether this dispatch added a NEW prompt. A supersede (or a replayed
  // copy collapsing onto the held one) is a correction of a question the person
  // was already told about, so only an append raises the notification.
  let appended = true
  if (sessionId && adapter.hasSession(sessionId)) {
    adapter.updateSession(sessionId, (ss) => {
      // #7508 F2 — search only the view a rebuild will KEEP. During a full
      // rebuild `reconcileReplayEnd` swaps in `messages.slice(base)`, so a
      // supersede that matched a held copy in the pre-baseline PREFIX would
      // write into a message nobody keeps — and because the merge replaces the
      // append, the prompt is then neither stamped nor duplicated but GONE. The
      // paragraph above argued exactly that hazard for the replayed direction
      // and guarded only it; the live direction has it too, whenever the held
      // copy sits in the prefix (a provider re-emitting the same
      // `AskUserQuestion` payload gets there without any replay overlap, and
      // nothing heals it). `main` appends in that case and keeps the prompt, so
      // this is #7420's live-racer guarantee, not a new corner.
      //
      // `replayDedupCache` is the primitive that already computes this view, for
      // this reason — "so a replayed entry isn't suppressed by an id in the
      // discarded prefix" — and it returns the whole array when no rebuild is in
      // progress, which is the ordinary reconnect.
      //
      // It is also what makes the REPLAYED merge (#8336) safe where #7457's
      // original "a replayed frame always appends" was not: in a full rebuild a
      // held copy in the prefix is invisible to this search, so the replayed
      // copy appends into the kept tail as it always did; only a copy the swap
      // will keep (the tail, or the whole array on a delta replay) is merged.
      const searchable = replayDedupCache(sessionId, ss.messages)
      // The view is either the array itself or a tail slice of it, so the
      // difference in length IS the offset back into `ss.messages`.
      const offset = ss.messages.length - searchable.length
      // Identity. A LIVE re-send is matched on `toolUseId` alone (#7457: the
      // same id IS the same question, and a re-emitting model may reword it).
      // A REPLAYED copy must also carry the same questions (#8336): a replay is
      // a rebuild of the whole history, where two DIFFERENT questions that
      // happen to share an id would otherwise collapse into the first and the
      // second would vanish. The server mints `ask-<uuid>-<n>-<ms>` per
      // PermissionManager and providers mint their own tool ids, so a clash is
      // not expected -- but a dropped question is silent and unrecoverable,
      // while one extra card is not, so the replayed branch pays for the check.
      //
      // #7509 F4 — every match, not the first: a delta replay can leave two copies
      // of one question (`user_question` frames bypass `isReplayDuplicate`), and a
      // live re-delivery must not revive one and leave a stale '(resolved)' twin.
      // The permission path has always mapped over every copy carrying the id.
      const matches: number[] = []
      if (hasToolUseId) {
        searchable.forEach((m, i) => {
          if (
            m.type === 'prompt' &&
            m.toolUseId === toolUseId &&
            (!deliveredByReplay || sameQuestions(m.questions, chatMessage.questions))
          ) {
            matches.push(i + offset)
          }
        })
      }
      if (matches.length === 0) return { messages: [...ss.messages, chatMessage] } as Partial<S>
      appended = false
      if (deliveredByReplay) {
        // A replayed copy only ever adjusts the first held bubble (see below).
        const idx = matches[0] as number
        const held = ss.messages[idx] as ChatMessage
        survivingIds = [held.id]
        const heldAnswered = held.answered
        // The held bubble stays as it is — its id, its age, and above all its
        // `answered`, which may be a real decision the replay knows nothing of.
        // The one thing a replayed copy may add is the server's verdict that the
        // question was cut off, and only over a bubble that carries no decision
        // (unanswered, or the sweep's placeholder).
        //
        // Not over a bubble the live ledger vouches for (#7420): a copy that
        // arrived LIVE inside this replay window is evidence the question is
        // pending, and a replayed "interrupted" is older than that. The
        // post-replay `resendPendingQuestions` frame would repair it, but the
        // answer controls would be gone until it landed.
        //
        // #8470: the same goes for the other verdict the server records on a
        // question -- a newer question replaced it ("superseded").
        const verdict = chatMessage.answered
        if (
          (verdict === QUESTION_INTERRUPTED_PLACEHOLDER || verdict === QUESTION_SUPERSEDED_PLACEHOLDER) &&
          (heldAnswered === undefined || heldAnswered === REPLAY_RESOLVED_PLACEHOLDER) &&
          !wasPromptLiveDuringReplay(sessionId, held.id)
        ) {
          const next = ss.messages.slice()
          next[idx] = { ...held, answered: verdict }
          return { messages: next } as Partial<S>
        }
        return {} as Partial<S>
      }
      // A LIVE re-delivery of a question we hold (#7457) SUPERSEDES it: the
      // `answered` the replay-end sweep may have stamped is cleared, id and
      // timestamp kept so the bubble neither moves nor re-ages. Exactly the
      // merge `handlePermissionRequest` has always done for a re-sent
      // `permission_request`, keyed on `toolUseId` because that is what a
      // question carries instead of a `requestId`. Its producer is the server's
      // `resendPendingQuestions` (ws-history.js), which re-asserts every
      // still-blocked question after each replay's `history_replay_end`; a stuck
      // model re-emitting the same AskUserQuestion payload (the pre-#4668
      // failure mode) collapses the same way.
      const next = ss.messages.slice()
      // #7508 F3 — `answered` is a decision TOKEN with exactly one non-decision
      // value (#6222/#6223), and since #8336 more ("interrupted", and since #8470
      // "superseded" and "not delivered"). Clearing
      // the sweep's placeholder IS #7457's fix; clearing a REAL decision is not.
      // A second device can answer after the server's pending-set read and
      // before this frame lands, and nothing on the wire un-sticks a prompt
      // revived on top of that answer — the question variant of
      // `permission_resolved` emits no message (bar #8470's superseded case,
      // which is never an answer), only a route-map delete, and the
      // late second answer is dropped as an unmapped toolUseId. So carry a real
      // token across, and clear only the placeholder. A LIVE frame proves the
      // question is pending again, which is why it may also clear "interrupted".
      //
      // #7509 F5 — through `reviveHeldPrompt`, the merge the permission path
      // shares: held copy as the base, the re-sent frame refreshing what it names,
      // id/timestamp always the held ones. Each copy decides `keepAnswered` for
      // itself, so a real answer on one twin survives next to a revived sibling.
      survivingIds = []
      for (const idx of matches) {
        const held = ss.messages[idx] as ChatMessage
        survivingIds.push(held.id)
        const heldAnswered = held.answered
        const keepAnswered =
          heldAnswered !== undefined &&
          heldAnswered !== REPLAY_RESOLVED_PLACEHOLDER &&
          !isQuestionNoAnswerToken(heldAnswered)
        const revived = reviveHeldPrompt(held, chatMessage, { keepAnswered })
        // #7509 N1 — `answeredAnswers` is keyed by question TEXT. The held-base
        // merge carries it across with the kept answer, but a re-send that rewords
        // (or reshapes) the questions leaves a map no question matches, and the
        // multi-question chip then renders blank labels. The flat `answered`
        // summary stays truthful, so drop only the map -- which is what the old
        // replace-with-the-fresh-message did.
        if (keepAnswered && revived.answeredAnswers && !sameQuestions(held.questions, chatMessage.questions)) {
          delete revived.answeredAnswers
        }
        next[idx] = revived
      }
      return { messages: next } as Partial<S>
    })
  } else {
    adapter.addMessage(chatMessage)
  }
  // Recorded AFTER the write so the surviving id is known, and still recorded
  // for a session the store holds nothing for — `noteLivePromptDuringReplay`
  // reads no store state, so only the statement order moved.
  if (!deliveredByReplay) {
    for (const id of survivingIds) noteLivePromptDuringReplay(sessionId, id)
  }
  // #8336 (and #8470, a superseded one) — an ended question is a correction, not a new question: it
  // arrives replayed (in place, or as the tail copy that carries the verdict past
  // a delta cursor) for a question the person was already told about, and nothing
  // is waiting on them. Notifying "has a question" for it, on a session they are
  // not looking at, is a false alarm that fires again on every such replay.
  //
  // #7509 F6 — and a supersede is the same kind of correction: the server re-asserts
  // every pending question after EVERY replay, so a flapping connection would
  // otherwise re-raise the ping once per pending question per reconnect.
  if (appended && sessionId && !isQuestionNoAnswerToken(chatMessage.answered)) {
    adapter.pushSessionNotification(sessionId, 'question', questionText)
  }
}

const ALLOW_TOKENS: readonly string[] = ['allow', 'allowAlways', 'allowSession']

/**
 * #8348: bring a card the client already holds into line with the server's
 * recorded outcome, keeping the card's identity (id, position, timestamp, tool
 * input).
 *
 * The result always carries `permissionOutcome` (what makes the renderers show a
 * finished-prompt record and the stale-request guard ignore a late
 * `permission_request`), the clean `"<tool>: <description>"` content (dropping
 * the "(Expired ...)" note a live expiry appended), and NO actionable fields
 * (`options`). Then, by outcome:
 *
 *   - `allowed` / `denied`: `answered` is the decision. A more specific allow
 *     the user chose (`allowSession`, `allowAlways`) is kept; anything else,
 *     including a card that merely ran out its own countdown, takes the token the
 *     server journaled (#8503), or the plain `allow` for an entry that has none. `answeredAt` is kept when the card had one.
 *   - `expired` / `stopped` (#8374): no decision was made, so `answered` is
 *     cleared, and with it a deny the client inferred from a timeout or a Stop.
 *     A countdown still running is closed (`expiresAt` moves to now); one that
 *     already ended keeps its time.
 *
 * Returns `held` itself when it already is exactly that, so a repeat delivery
 * does not rewrite the message.
 */
function reconcileHeldPermissionCard(held: ChatMessage, record: ChatMessage, now: number): ChatMessage {
  const outcome = record.permissionOutcome!
  const base: ChatMessage = {
    ...held,
    content: record.content,
    ...(record.tool ? { tool: record.tool } : {}),
    permissionOutcome: outcome,
    options: undefined,
    // #8357: a held card that never learned its pairing id takes it from the record.
    ...(record.permissionToolUseId ? { permissionToolUseId: record.permissionToolUseId } : {}),
  }
  if (outcome === 'expired' || outcome === 'stopped') {
    base.answered = undefined
    base.answeredAt = undefined
    if (held.expiresAt !== undefined) base.expiresAt = Math.min(held.expiresAt, now)
  } else {
    base.answered =
      outcome === 'allowed'
        ? (held.answered && ALLOW_TOKENS.includes(held.answered) ? held.answered : (record.answered ?? 'allow'))
        : 'deny'
    base.answeredAt = held.answeredAt ?? now
  }
  const same =
    held.permissionOutcome === base.permissionOutcome &&
    held.content === base.content &&
    held.tool === base.tool &&
    held.permissionToolUseId === base.permissionToolUseId &&
    held.options === undefined &&
    held.answered === base.answered &&
    held.expiresAt === base.expiresAt
  return same ? held : base
}

/**
 * `permission_outcome` (#8348) — the server's durable record of how a permission
 * prompt ended, replayed so a session switch or a reload can still show it.
 *
 * `permission_request` / `permission_resolved` / `permission_expired` are
 * transient: a full-rebuild replay swaps in a message list built from history
 * alone, so a prompt that had already expired or been answered used to vanish
 * from the transcript — taking with it the only trace of a tool call the agent
 * asked for and did not get. This entry is what the replay carries instead.
 *
 * It becomes a compact record (a `prompt` message that is never pending: no
 * options, no `expiresAt`), with two rules about prompts the client ALREADY holds:
 *
 *   - NEVER TWO FOR ONE `requestId`. The search runs over `replayDedupCache`, the
 *     view a rebuild will KEEP (#7508): in a delta replay that is everything, so a
 *     card the client watched live collapses the outcome into itself; in a full
 *     rebuild it is the appended tail only, so the live card in the discarded
 *     prefix does not suppress the outcome that has to replace it.
 *   - THE RECORDED OUTCOME IS AUTHORITATIVE. What a held card says is only what
 *     the client inferred from the live frames, and that can be wrong: an
 *     in-process provider resolves a TIMED-OUT or stopped prompt as a deny, so
 *     the card was stamped `answered: 'deny'` for a prompt nobody refused; a card
 *     that ran out its own countdown never learned that the user had answered it
 *     from another device. Every matched card is therefore reconciled with the
 *     outcome (see {@link reconcileHeldPermissionCard}), whatever it held, and
 *     stamped with it, so the stale-request guard in the clients' `permission_request`
 *     handlers recognises it as finished.
 *
 * No notification, unlike a live prompt: this is history, not an event.
 */
function dispatchPermissionOutcome<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['permission_outcome'],
  adapter: ClientStoreAdapter<S>,
): void {
  const payload = handlePermissionOutcome(msg as Record<string, unknown>)
  if (!payload) return
  const sessionId = payload.sessionId ?? adapter.getActiveSessionId()
  const record = buildPermissionOutcomeMessage(payload)
  if (!sessionId || !adapter.hasSession(sessionId)) {
    adapter.addMessage(record)
    return
  }
  adapter.updateSession(sessionId, (ss) => {
    const searchable = replayDedupCache(sessionId, ss.messages)
    // The view is either the array itself or a tail slice of it, so the
    // difference in length IS the offset back into `ss.messages`.
    const offset = ss.messages.length - searchable.length
    const found = searchable.findIndex((m) => m.type === 'prompt' && m.requestId === payload.requestId)
    if (found === -1) return { messages: [...ss.messages, record] } as Partial<S>
    const idx = found + offset
    const held = ss.messages[idx]!
    const reconciled = reconcileHeldPermissionCard(held, record, Date.now())
    if (reconciled === held) return {} as Partial<S>
    const next = ss.messages.slice()
    next[idx] = reconciled
    return { messages: next } as Partial<S>
  })
}

/**
 * `multi_question_intervention` (#5618/#4653) — chroxy's permission-hook denied a
 * multi-question AskUserQuestion; append a {@link SessionIntervention} so the
 * session-header/footer counter ticks, and on the FIRST intervention per session
 * push a one-time system ChatMessage explaining the interception. Byte-identical
 * between the two clients' switches (only a local var name + comment wording
 * differed): both built the dedup-by-toolUseId, ring-capped builder via the
 * shared `handleMultiQuestionIntervention`, ran `applyInterventionBuilder`, and
 * skipped the write on a reference-equal (dedup'd repeat) result. The
 * reference-equality skip is expressed as a `{}` no-op patch inside the updater
 * (the same idiom the agent_* handlers use) so a stuck-model re-emit doesn't
 * re-render the counter.
 */
function dispatchMultiQuestionIntervention<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['multi_question_intervention'],
  adapter: ClientStoreAdapter<S>,
): void {
  const builder = handleMultiQuestionIntervention(msg as Record<string, unknown>, adapter.getActiveSessionId())
  if (!builder) return
  const targetId = builder.sessionId
  if (!targetId || !adapter.hasSession(targetId)) return
  adapter.updateSession(targetId, (ss) => {
    const current = ss.interventions ?? []
    const { interventions: nextInterventions, isFirst } = applyInterventionBuilder(builder, current)
    // Dedup'd repeat — nothing changed; return a no-op patch so React doesn't
    // re-render the intervention counter on every stuck-model re-emit.
    if (nextInterventions === current) return {} as Partial<S>
    if (isFirst) {
      return {
        interventions: nextInterventions,
        messages: [
          ...ss.messages,
          {
            id: nextMessageId('system'),
            type: 'system',
            content:
              'chroxy intercepted a multi-question form and asked the agent to break it into single questions.',
            timestamp: Date.now(),
          },
        ],
      } as Partial<S>
    }
    return { interventions: nextInterventions } as Partial<S>
  })
}

// ---------------------------------------------------------------------------
// Table + runner
// ---------------------------------------------------------------------------

/**
 * Build the shared dispatch table bound to a client's session-state type `S`.
 *
 * Returns a fresh, fully-typed table. Generic over `S` so each client gets an
 * `updateSession` updater typed against its own session shape; the underlying
 * handlers are shared and identical.
 */
// ---------------------------------------------------------------------------
// slice 1 (#6449) — terminal-mirror pass-through (raw / raw_background /
// terminal_output). All three are verbatim writes to the client's terminal view
// via the single `appendTerminalData` adapter primitive; their both-clients
// equivalence is gated by the #6345 SWITCH_FIXTURES the contract harness drives.
// ---------------------------------------------------------------------------

/** `raw` — claude-tui headless output → terminal view (verbatim pass-through). */
function dispatchRaw<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['raw'],
  adapter: ClientStoreAdapter<S>,
): void {
  adapter.appendTerminalData(handleRawOutput(msg as Record<string, unknown>).data)
}

/** `raw_background` — background-agent output → terminal view (verbatim pass-through). */
function dispatchRawBackground<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['raw_background'],
  adapter: ClientStoreAdapter<S>,
): void {
  adapter.appendTerminalData(handleRawOutput(msg as Record<string, unknown>).data)
}

/**
 * `terminal_output` — live PTY mirror for the ACTIVE session. Replicates both
 * clients' guard exactly: drop a frame whose `data` isn't a string, or whose
 * `sessionId` is missing / not the active session (a stale frame arriving across
 * a session switch must not bleed into the new session's terminal). OWNS the
 * message either way — the prior switch `break`/`return`ed without falling through.
 */
function dispatchTerminalOutput<S extends DispatchSessionBase>(
  msg: DispatchMessageMap['terminal_output'],
  adapter: ClientStoreAdapter<S>,
): void {
  const m = msg as Record<string, unknown>
  if (typeof m.data !== 'string') return
  if (typeof m.sessionId !== 'string' || m.sessionId !== adapter.getActiveSessionId()) return
  adapter.appendTerminalData(m.data)
}

export function createDispatchTable<S extends DispatchSessionBase>(): DispatchTable<S> {
  return {
    available_permission_modes: dispatchAvailablePermissionModes,
    session_updated: dispatchSessionUpdated,
    agent_busy: dispatchAgentBusy,
    agent_idle: dispatchAgentIdle,
    session_activity: dispatchSessionActivity,
    permission_mode_changed: dispatchPermissionModeChanged,
    principal_created: dispatchPrincipalCreated,
    budget_warning: dispatchBudgetWarning,
    plan_ready: dispatchPlanReady,
    rate_limited: dispatchRateLimited,
    server_shutdown: dispatchServerShutdown,
    conversations_list: dispatchConversationsList,
    checkpoint_restored: dispatchCheckpointRestored,
    search_results: dispatchSearchResults,
    budget_resumed: dispatchBudgetResumed,
    budget_resume_ack: dispatchBudgetResumeAck,
    conversation_id: dispatchConversationId,
    tool_input_backfill: dispatchToolInputBackfill,
    provider_runtime_info: dispatchProviderRuntimeInfo,
    permission_rules_updated: dispatchPermissionRulesUpdated,
    confirm_permission_mode: dispatchConfirmPermissionMode,
    // --- slice 2 (epic #5556) ---
    agent_spawned: dispatchAgentSpawned,
    agent_completed: dispatchAgentCompleted,
    agent_event: dispatchAgentEvent,
    background_work_changed: dispatchBackgroundWorkChanged,
    plan_started: sessionPatchDispatcher<S>(handlePlanStarted),
    inactivity_warning: dispatchInactivityWarning,
    mcp_servers: sessionPatchDispatcher<S>(handleMcpServers),
    // --- inventory list-replacement cases (#5618 Batch 2) ---
    slash_commands: dispatchSlashCommands,
    agent_list: dispatchAgentList,
    provider_list: dispatchProviderList,
    // --- error-sink / session-status cases (#5618 Batch 3) ---
    session_stopped: dispatchSessionStopped,
    session_restore_failed: dispatchSessionRestoreFailed,
    session_persist_failed: dispatchSessionPersistFailed,
    // --- multi-client cases (#5618 Batch 4) ---
    primary_changed: dispatchPrimaryChanged,
    session_role: dispatchSessionRole,
    client_focus_changed: dispatchClientFocusChanged,
    // --- models / cost cases (#5618 Batch 5a) ---
    available_models: dispatchAvailableModels,
    cost_update: dispatchCostUpdate,
    // --- connect-time burst / tunnel cases (#5618 Batch 5b) ---
    tunnel_url_changed: dispatchTunnelUrlChanged,
    auth_bootstrap: dispatchAuthBootstrap,
    session_status: (msg, adapter) => {
      const parsed = DeclaredStatusSchema.safeParse(msg.declaredStatus)
      if (!parsed.success || !msg.sessionId || !adapter.hasSession(msg.sessionId)) return
      adapter.updateSession(msg.sessionId, (session) => ({ ...session, declaredStatus: parsed.data }))
    },
    session_usage: sessionPatchDispatcher<S>(handleSessionUsage),
    session_context: sessionPatchDispatcher<S>(handleSessionContext),
    statusline_output: sessionPatchDispatcher<S>(handleStatuslineOutput),
    model_changed: dispatchModelChanged,
    // #7807 — migrated from the dashboard's dashboard-local HANDLERS-map entry;
    // the app gains coverage via runDispatch for free.
    thinking_level_changed: sessionPatchDispatcher<S>(handleThinkingLevelChangedPatch),
    session_cost_threshold_crossed: dispatchSessionCostThresholdCrossed,
    dev_preview_status: (msg, adapter) => {
      if (!parseDevPreviewStatus(msg).success) return
      if (!msg.sessionId || !adapter.hasSession(msg.sessionId)) return
      adapter.updateSession(msg.sessionId, ss => {
        const port = msg.port ?? ss.devPreviewRequests?.find(r => r.requestId === msg.requestId)?.port
        if (port === undefined) return {}
        return { devPreviewRequests: [...(ss.devPreviewRequests ?? []).filter(r => r.port !== port), { requestId: msg.requestId, port, state: msg.state, reason: msg.reason }] } as Partial<S>
      })
    },
    dev_preview: dispatchDevPreview,
    dev_preview_stopped: dispatchDevPreviewStopped,
    web_feature_status: dispatchWebFeatureStatus,
    web_task_list: dispatchWebTaskList,
    notification_prefs: dispatchNotificationPrefs,
    // --- slice 3 (epic #5556) — file-ops / git wrapper cases (#5653) ---
    directory_listing: callbackDispatcher<S>('directoryListing', (msg) => handleDirectoryListing(msg)),
    git_repo_check_result: callbackDispatcher<S>('gitRepoCheck', (msg) => handleGitRepoCheckResult(msg)),
    file_listing: callbackDispatcher<S>('fileBrowser', (msg) => handleFileListing(msg)),
    file_content: callbackDispatcher<S>('fileContent', (msg) => handleFileContent(msg)),
    write_file_result: callbackDispatcher<S>('fileWrite', (msg) => handleWriteFileResult(msg)),
    diff_result: callbackDispatcher<S>('diff', (msg) => {
      const payload = handleDiffResult(msg)
      return { files: payload.files, error: payload.error }
    }),
    git_status_result: callbackDispatcher<S>('gitStatus', (msg) => {
      const payload = handleGitStatusResult(msg)
      return {
        branch: payload.branch,
        staged: payload.staged,
        unstaged: payload.unstaged,
        untracked: payload.untracked,
        untrackedOutsideCwd: payload.untrackedOutsideCwd,
        error: payload.error,
      }
    }),
    git_branches_result: callbackDispatcher<S>('gitBranches', (msg) => {
      const payload = handleGitBranchesResult(msg)
      return { branches: payload.branches, currentBranch: payload.currentBranch, error: payload.error }
    }),
    git_stage_result: callbackDispatcher<S>('gitStage', (msg) => handleGitStageResult(msg)),
    git_unstage_result: callbackDispatcher<S>('gitStage', (msg) => handleGitStageResult(msg)),
    git_commit_result: callbackDispatcher<S>('gitCommit', (msg) => handleGitCommitResult(msg)),
    // --- slice 4 (epic #5556) — web-task upsert ---
    web_task_created: dispatchWebTaskUpsert,
    web_task_updated: dispatchWebTaskUpsert,
    // --- outgoing-message queue mirror (#5937, epic #5935 part ②) ---
    message_queued: dispatchQueuedMessages<S>(handleMessageQueued),
    message_dequeued: dispatchQueuedMessages<S>(handleMessageDequeued),
    outgoing_queue_snapshot: dispatchQueuedMessages<S>(handleOutgoingQueueSnapshot),
    input_ack: (msg, adapter) => {
      if (!adapter.hasSession(msg.sessionId)) return
      adapter.updateSession(msg.sessionId, (session) => {
        const inputDeliveries = applyInputAcknowledgement(session.inputDeliveries ?? {}, msg)
        const priorDelivery = session.inputDeliveries?.[msg.clientMessageId]
        // A refused same-attempt outcome can ignore a delayed positive ack for
        // delivery state while still retiring the send's optimistic badge and busyReason.
        const sameRefusedAttempt = priorDelivery?.attempt !== undefined
          && msg.attempt === priorDelivery.attempt && isRefusedNotSent(priorDelivery)
        if (session.inputDeliveries && inputDeliveries === session.inputDeliveries && !sameRefusedAttempt) return {} as Partial<S>
        const delivery = inputDeliveries[msg.clientMessageId]
        const originalMessages = session.messages
        const attempt = inputAttempt(msg.attempt)
        const held = session.messages.find((m) => m.id === msg.clientMessageId && m.type === 'user_input')
        if (attempt !== undefined && held?.attempt !== undefined && attempt < held.attempt) return {} as Partial<S>
        const messages = attempt === undefined ? session.messages : session.messages.map((m) =>
          m.type === 'user_input' && m.id === msg.clientMessageId
            ? applyAttemptState(m, attempt, isRefusedNotSent(delivery) ? NOT_SENT_REFUSED : undefined) : m)
        session = { ...session, messages }
        // The busyReason the daemon reports for this session with no turn running.
        const busyReasonWithoutTurn = (session.backgroundShellCount ?? 0) > 0 ? 'background-shells' as const : null
        // #9912: the dashboard's queued path (taken while a background shell holds an
        // idle model busy) writes busyReason 'turn' for the turn it expects and sets no
        // 'pending' stream. An acknowledgement that the input was not dispatched means
        // no turn started for it: put back what the daemon reports with no turn
        // running, only when THIS send's entry is the one that wrote 'turn' and the
        // reason still reads 'turn'.
        const restoreBusyReasonForUnstartedSend = (entry: QueuedSessionMessage | undefined): Partial<S> => {
          if (entry?.busyReasonSetToTurn !== true || delivery?.delivery !== 'not_dispatched') return {}
          if (session.busyReason !== 'turn') return {}
          return { busyReason: busyReasonWithoutTurn } as Partial<S>
        }
        // #9912: accepted, and deliberately not dispatched (today only a typed
        // `/model <id>` the daemon applied to the session itself). No turn runs for
        // it, so no stream_start or agent_idle will ever retire the turn this
        // client faked when it sent it: retire it here. The user's message stays
        // (it was accepted). Only this client's own optimistic turn, and only while
        // it is still the faked one ('pending'), the same owner rule as the
        // message_queued reconcile (#6302): a live stream is never touched.
        // A retransmit of an applied `/model` is acknowledged `duplicate` with the same
        // delivery, and means the same thing.
        const acceptedNotDispatched = (delivery?.status === 'accepted' || delivery?.status === 'duplicate')
          && delivery.delivery === 'not_dispatched'
        if (
          acceptedNotDispatched
          && session.streamingMessageId === 'pending'
          && session.pendingClientMessageId === msg.clientMessageId
        ) {
          return {
            inputDeliveries,
            messages: session.messages.filter(message => message.id !== 'thinking'),
            streamingMessageId: null,
            pendingClientMessageId: null,
            // The sender wrote busyReason 'turn' for the turn it expected (dashboard,
            // #8302). No turn started, so put back what the daemon derives for a
            // session with no turn: 'background-shells' while it tracks a shell,
            // otherwise not busy. Left alone once the client has heard a turn is
            // running (isIdle false), and never invented where it was unknown.
            ...(session.busyReason === 'turn' && session.isIdle !== false
              ? { busyReason: busyReasonWithoutTurn }
              : {}),
          } as Partial<S>
        }
        if (!isRetrySafeNotDispatched(delivery)) {
          // #9844: a message the daemon REFUSED and that is not safe to retry keeps its text but must
          // not read as a delivered one when the person scrolls back: mark its bubble "not sent". Not
          // for an acknowledgement about a different payload (the id was re-used: `payload_mismatch`),
          // nor for an id the daemon had already admitted (accepted, queued or a duplicate of one).
          const refused = isRefusedNotSent(delivery)
          const markedMessages = refused
            ? markFollowUpNotSent(session.messages, msg.clientMessageId, NOT_SENT_REFUSED, attempt)
            : session.messages
          const refusedPatch = markedMessages === originalMessages ? {} : { messages: markedMessages }
          // #9800: an acknowledgement that says the daemon DISPATCHED the input (the session was
          // idle, so there was nothing to queue behind) or REFUSED it names a message the daemon
          // does not hold in its outgoing queue. A client that showed it as Queued on a guess that
          // a turn was running has no `message_queued` / `message_dequeued` coming for it: this
          // acknowledgement is the only word it gets, so the badge leaves with it. The message
          // itself stays in the transcript (the failure that follows is the daemon's own error row);
          // a refusal also marks it not sent (#9844). An entry the daemon DID queue is acknowledged `queued`; to a client
          // that advertises `queued_outcome_v1` its flush is acknowledged once more (#10088): `accepted` when it
          // ran, or a rejection when it was turned away, which marks the bubble not sent (below).
          const notQueued = delivery?.delivery === 'dispatch_started' || delivery?.delivery === 'not_dispatched'
          // Only a `pending` entry (the client's own guess) goes: a `confirmed` one is announced by the
          // daemon's `message_queued`, so only its `message_dequeued` or the snapshot may remove it (a
          // re-used id must not take the badge off a message the daemon really holds). The
          // afterQueued/wasQueued branch below removes every entry for the id too, but only after
          // its own `stillQueued` check returned early for a confirmed one, so only `pending`
          // entries reach that removal. The final fall-through (a retry-safe rejection with no
          // queued history) runs the same check (#10101): a `confirmed` entry means the daemon
          // still holds the message (reachable with a `message_queued` event but no `queued`
          // ack), so the rejection is ignored and the entry and its badge stay. All three
          // branches therefore drop only `pending` entries.
          const held = notQueued ? session.queuedMessages?.find(
            item => item.clientMessageId === msg.clientMessageId && item.status === 'pending') : undefined
          if (!held) return { inputDeliveries, ...refusedPatch } as Partial<S>
          return {
            inputDeliveries,
            ...refusedPatch,
            queuedMessages: session.queuedMessages?.filter(item => item.clientMessageId !== msg.clientMessageId),
            ...restoreBusyReasonForUnstartedSend(held),
          } as Partial<S>
        }
        const ownedPendingTurn = session.pendingClientMessageId === msg.clientMessageId
        const heldEntry = session.queuedMessages?.find(
          item => item.clientMessageId === msg.clientMessageId && item.status === 'pending')
        // #10088: a retry-safe rejection of a send the daemon had ACKNOWLEDGED AS QUEUED. The
        // composer let go of its draft at `queued`, so the bubble is the only copy of the text:
        // it stays, marked not sent, instead of being removed for a restore that has no snapshot.
        // Predicate: the record says the id was queued at some point (`wasQueued`, set by a
        // `queued` ack, or by the final ack's own `afterQueued` flag, and kept), and no confirmed queue entry still holds it
        // (a rejection naming a still-queued id, a re-used id refused, changes nothing).
        if (msg.afterQueued === true || delivery?.wasQueued === true) {
          const stillQueued = !!session.queuedMessages?.some(
            item => item.clientMessageId === msg.clientMessageId && item.status === 'confirmed')
          // The ack is ignored for state too: a saved rejected record would let a later replay mark it.
          if (stillQueued) return {} as Partial<S>
          const kept = markFollowUpNotSent(session.messages, msg.clientMessageId, NOT_SENT_REFUSED, attempt)
          return {
            inputDeliveries,
            messages: ownedPendingTurn ? kept.filter(message => message.id !== 'thinking') : kept,
            queuedMessages: session.queuedMessages?.filter(item => item.clientMessageId !== msg.clientMessageId),
            ...(ownedPendingTurn
              ? { streamingMessageId: null, pendingClientMessageId: null, isIdle: true }
              : {}),
            ...restoreBusyReasonForUnstartedSend(heldEntry),
          } as Partial<S>
        }
        // #10101: no queued history, but a confirmed entry (`message_queued` without a `queued` ack)
        // means the daemon still holds the message: same early return as above.
        if (session.queuedMessages?.some(
          item => item.clientMessageId === msg.clientMessageId && item.status === 'confirmed')) {
          return {} as Partial<S>
        }
        return {
          inputDeliveries,
          messages: session.messages.filter(message =>
            message.id !== msg.clientMessageId && (!ownedPendingTurn || message.id !== 'thinking')),
          queuedMessages: session.queuedMessages?.filter(item => item.clientMessageId !== msg.clientMessageId),
          ...(ownedPendingTurn
            ? { streamingMessageId: null, pendingClientMessageId: null, isIdle: true }
            : {}),
          ...restoreBusyReasonForUnstartedSend(heldEntry),
        } as Partial<S>
      })
    },
    // --- user_question (#5618) — byte-identical append + notify ---
    user_question: dispatchUserQuestion,
    // --- permission_outcome (#8348) — the durable record of a finished prompt ---
    permission_outcome: dispatchPermissionOutcome,
    // --- multi_question_intervention (#5618) — byte-identical builder + append ---
    multi_question_intervention: dispatchMultiQuestionIntervention,
    // --- checkpoint cases (#5618 Batch 6) ---
    checkpoint_created: dispatchCheckpointCreated,
    checkpoint_list: dispatchCheckpointList,
    // --- slice 1 (#6449) — terminal-mirror pass-through ---
    raw: dispatchRaw,
    raw_background: dispatchRawBackground,
    terminal_output: dispatchTerminalOutput,
  }
}

/** The message types the shared table currently owns (for coverage tooling). */
export const DISPATCH_TABLE_TYPES: readonly DispatchMessageType[] = [
  'available_permission_modes',
  'session_updated',
  'agent_busy',
  'agent_idle',
  // #7518 — lifted out of the dashboard's switch so both clients share one
  // isBusy → isIdle resync.
  'session_activity',
  'permission_mode_changed',
  'principal_created',
  'budget_warning',
  'plan_ready',
  'rate_limited',
  'server_shutdown',
  'conversations_list',
  'checkpoint_restored',
  'search_results',
  'budget_resumed',
  'budget_resume_ack',
  'conversation_id',
  'tool_input_backfill',
  'provider_runtime_info',
  'permission_rules_updated',
  'confirm_permission_mode',
  // --- slice 2 (epic #5556) ---
  'agent_spawned',
  'agent_completed',
  'agent_event',
  'background_work_changed',
  'plan_started',
  'inactivity_warning',
  'mcp_servers',
  // --- inventory list-replacement cases (#5618 Batch 2) ---
  'slash_commands',
  'agent_list',
  'provider_list',
  // --- error-sink / session-status cases (#5618 Batch 3) ---
  'session_stopped',
  'session_restore_failed',
  'session_persist_failed',
  // --- multi-client cases (#5618 Batch 4) ---
  'primary_changed',
  'session_role',
  'client_focus_changed',
  // --- models / cost cases (#5618 Batch 5a) ---
  'available_models',
  'cost_update',
  // --- connect-time burst / tunnel cases (#5618 Batch 5b) ---
  'tunnel_url_changed',
  'auth_bootstrap',
  'session_status',
  'session_usage',
  'session_context',
  'statusline_output',
  'session_cost_threshold_crossed',
  'dev_preview',
  'dev_preview_status',
  'dev_preview_stopped',
  'web_feature_status',
  'web_task_list',
  'notification_prefs',
  // --- slice 3 (epic #5556) — file-ops / git wrapper cases (#5653) ---
  'directory_listing',
  'git_repo_check_result',
  'file_listing',
  'file_content',
  'write_file_result',
  'diff_result',
  'git_status_result',
  'git_branches_result',
  'git_stage_result',
  'git_unstage_result',
  'git_commit_result',
  // --- slice 4 (epic #5556) — web-task upsert ---
  'web_task_created',
  'web_task_updated',
  // --- outgoing-message queue mirror (#5937, epic #5935 part ②) ---
  'message_queued',
  'message_dequeued',
  'outgoing_queue_snapshot',
  'input_ack',
  // --- reconciled divergent case (#5618) ---
  'model_changed',
  // --- reconciled divergent case (#7803/#7807) — dashboard had a local
  // HANDLERS-map entry, the app had a dangling unused import and no case at
  // all; migrating both into the shared table gives the app coverage for free
  // and removes the stale SYNTHETIC_TYPES / DASHBOARD_ONLY declarations.
  'thinking_level_changed',
  // --- user_question (#5618) — byte-identical append + notify ---
  'user_question',
  // --- permission_outcome (#8348) — the durable record of a finished prompt ---
  'permission_outcome',
  // --- multi_question_intervention (#5618) — byte-identical builder + append ---
  'multi_question_intervention',
  // --- checkpoint cases (#5618 Batch 6) ---
  'checkpoint_created',
  'checkpoint_list',
  // --- slice 1 (#6449) — terminal-mirror pass-through ---
  'raw',
  'raw_background',
  'terminal_output',
]

// Both events can resolve exact-id delivery on replay; results also require a matching
// dispatch attempt. Only results are persisted by the server.
const DELIVERY_RESOLUTION_EVENTS = new Set(['stream_start', 'result'])

/**
 * Run a message through the shared table.
 *
 * @returns `true` when the table owned (and handled) the message — the caller
 *   should stop. `false` on a table MISS, OR when the matched handler DECLINED
 *   (returned `false`, e.g. a file-ops / git case on a client whose adapter has
 *   no `getCallback`) — the caller falls through to its own switch, keeping
 *   incremental, per-client migration possible.
 */
export function runDispatch<S extends DispatchSessionBase>(
  table: DispatchTable<S>,
  msg: { type?: unknown } & Record<string, unknown>,
  adapter: ClientStoreAdapter<S>,
): boolean {
  const type = msg.type
  if (typeof type !== 'string') return false
  // Observe correlation even when rendering/cost bookkeeping belongs to a client.
  if (DELIVERY_RESOLUTION_EVENTS.has(type)) {
    const sessionId = resolveSessionId(msg, adapter.getActiveSessionId())
    if (sessionId && adapter.hasSession(sessionId)) {
      adapter.updateSession(sessionId, ss => {
        if (!hasUnresolvedUncertainDeliveries(ss.inputDeliveries)) return {}
        const inputDeliveries = resolveUncertainDeliveries(ss.inputDeliveries, msg)
        return inputDeliveries === ss.inputDeliveries ? {} : { inputDeliveries } as Partial<S>
      })
    }
  }
  if (!Object.prototype.hasOwnProperty.call(table, type)) return false
  const handler = table[type as DispatchMessageType] as DispatchHandler<DispatchMessageType, S>
  // A handler returning `false` DECLINES — fall through to the caller's switch.
  return handler(msg as DispatchMessageMap[DispatchMessageType], adapter) !== false
}
