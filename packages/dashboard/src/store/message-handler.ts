import { InputStatusRecovery } from '@chroxy/store-core';
import { routeDirectoryListing } from './directory-listing-requests';
import { retirePendingPlaceholder, holdsUnackedFakedTurn, markOwnQueuedOnInterruptedResult } from '@chroxy/store-core';
import { settleMcpResourceRead } from './mcp-resource-reads';
import { hasToolCallListeners, publishToolCall } from '../lib/tool-file-events';
import { cancelPermissionModeNotice, settlePermissionModeNotice } from './permission-mode-notice';
import { isWireMessage, getWsCloseMessage, WS_CLOSE_CREDENTIAL_INVALID, captureConnectionIdentity, connectionMatchesEndpoint, effectiveConnectionIdentity, CredentialSettlement, handleAuthBootstrap, type SettledCredential, wasTurnTerminated } from '@chroxy/store-core';
/**
 * WebSocket message handler — processes all incoming server messages.
 *
 * Extracted from connection.ts to reduce file size. This module contains:
 * - handleMessage() — the main message dispatch (~1100 lines)
 * - Module-level state (delta buffers, replay flags, heartbeat, message queue)
 * - Session update helpers (updateSession, updateActiveSession)
 *
 * Depends on the Zustand store via a late-bound reference (setStore) to
 * avoid circular imports.
 *
 * Ported from packages/app/src/store/message-handler.ts for the web dashboard.
 * Connection persistence uses @chroxy/store-core adapters for DI.
 */
import {
  consoleAlert, noopHaptic, noopPush, createStorageAdapter,
  utf16Prefix,
  resolveSessionId,
  isServerAssignedMessageId,
  handleUserInput as sharedUserInput,
  handleMessage as sharedMessageHandler,
  // #7603: shared release path for the container-lost state (see `case 'result'`).
  clearContainerLostPatch,
  // available_permission_modes / session_updated / confirm_permission_mode /
  // agent_busy / budget_resumed migrated to the shared dispatch table (#5556)
  handleClaudeReady as sharedClaudeReady,
  // thinking_level_changed migrated to the shared dispatch table (#7807;
  // runDispatch) — was a dashboard-local HANDLERS-map entry calling this same
  // shared parser by hand.
  handleBudgetExceeded as sharedBudgetExceeded,
  // plan_started / inactivity_warning / dev_preview / dev_preview_stopped
  // migrated to the shared dispatch table (#5556 slice 2)
  // #4653: chroxy-side multi-question deny intervention surfaced to the user
  handleToolStart as sharedToolStart,
  handleToolResult as sharedToolResult,
  handleToolInputDelta as sharedToolInputDelta,
  handleStreamStart as sharedStreamStart,
  sharedStreamDelta,
  moveEmptyResponseSlotToEnd,
  applyMessageReconcileToSession,
  handleStreamEnd as sharedStreamEnd,
  // #6756 — extended-thinking (reasoning) content stream.
  handleThinkingStreamStart as sharedThinkingStart,
  handleThinkingDelta as sharedThinkingDelta,
  handleThinkingStreamEnd as sharedThinkingEnd,
  finalizeThinkingStreams,
  // #8518 — the ordering hint: a late thinking block goes above the tool row /
  // answer it was thought before, not at the end.
  placeThinkingBubble,
  layoutReplayedRepliesAtReplayEnd,
  settleReplayedDiscardNoticesAtReplayEnd,
  handleAuthOk as sharedAuthOk,
  parseConnectedClients as sharedParseConnectedClients,
  handleAuthFail as sharedAuthFail,
  handleCredentialInvalidated as sharedCredentialInvalidated,
  shouldForgetOnAuthFail,
  classifyCredentialNotice,
  handleKeyExchangeOk as sharedKeyExchangeOk,
  decideKeyPinWithPairingIdentity,
  decodeEncryptionGate,
  handleServerMode as sharedServerMode,
  // checkpoint_created / checkpoint_list migrated to the shared dispatch table
  // (#5618 Batch 6); checkpoint_restored is not migrated in this batch — the
  // dashboard handles it via its HANDLERS map (handleCheckpointRestored), not
  // this switch, so no shared import is needed here.
  handleError as sharedError,
  handleSessionError as sharedSessionError,
  handleSessionCreateFailed as sharedSessionCreateFailed,
  planCreateFailure,
  stashCreateFailure,
  settleCreateFailures,
  handleLogEntry as sharedLogEntry,
  handleClientJoined as sharedClientJoined,
  handleClientLeft as sharedClientLeft,
  // conversation_id migrated to the shared dispatch table (#5556)
  handleHistoryReplayStart as sharedHistoryReplayStart,
  handleHistoryReplayEnd as sharedHistoryReplayEnd,
  // #5555.3 / #5555.4 — lastSeq cursor + no-blank-flash reconcile.
  recordHistorySeq,
  reconcileReplayStart,
  reconcileReplayEnd,
  restoreRefusedNotSent,
  noteTurnEnded,
  applyPendingRestoreNotice,
  settlePendingRestoreNotice,
  // #7456 — per-session teardown for the two paths that drop a session's store
  // state wholesale; without it this module's per-session entries outlive
  // everything they correspond to.
  dropReplaySessionState,
  // #7420 — the shared `history_replay_end` unanswered-prompt sweep. Both
  // clients carried byte-identical copies of the predicate through #7410/#7419;
  // it now has one implementation, which is also where the live-arrival ledger
  // that protects a racing AskUserQuestion is read.
  sweepUnansweredPromptsAtReplayEnd,
  replayDedupCache,
  getReplayWindowDepth,
  resetReplayReconcile,
  // #7519 — per-append provenance for the deferred swap. `beginReplayFrame` /
  // `endReplayFrame` scope one dispatched wire frame (the `historySeq` on it is
  // the replayed-vs-live discriminator, read inside store-core so the two
  // clients cannot drift on it); `noteReplayMessagesUpdate` observes every
  // session-messages write through `updateSession` below.
  beginReplayFrame,
  endReplayFrame,
  noteReplayMessagesUpdate,
  handlePermissionExpired as sharedPermissionExpired,
  // #7380 — one wording for the #2833 already-answered race, shared with the app
  // (which surfaces it as a transcript line, having no toast by design).
  PERMISSION_ALREADY_ANSWERED_NOTICE,
  // #7388 — one predicate for "was this permission already answered?", shared
  // with the app so the #2833 suppression cannot drift between the two clients.
  isPermissionRequestAnswered,
  hasPermissionOutcomeRecord,
  // permission_rules_updated migrated to the shared dispatch table (#5556)
  // #5454 — dashboard adopts the shared permission family + the remaining
  // both-sides duplicates
  handlePermissionRequest as sharedPermissionRequest,
  handlePermissionResolved as sharedPermissionResolved,
  applyPermissionResolved,
  // #7509 F5 — the one merge a re-sent prompt (permission or question) goes through.
  reviveHeldPrompt,
  // #8470 — a question that ended with no answer: replaced by a newer one
  // (permission_resolved, question variant) or answered into nothing (error).
  QUESTION_SUPERSEDED_REASON,
  QUESTION_ANSWERED_REASON,
  handleQuestionNotDelivered,
  endQuestionInSessions,
  answerQuestionInSessions,
  markQuestionAnswered,
  isQuestionAnswerConfirmed,
  markQuestionEnded,
  handlePermissionTimeout as sharedPermissionTimeout,
  handleTokenRotated as sharedTokenRotated,
  handlePairFail as sharedPairFail,
  // session_cost_threshold_crossed / notification_prefs migrated to the shared
  // dispatch table (#5556 slice 2)
  // #5454 — pure core of the #554 stream-split block (permission_request)
  resolvePermissionStreamSplit,
  handleDirectoryListing as sharedDirectoryListing,
  handleGitRepoCheckResult as sharedGitRepoCheckResult,
  handleFileListing as sharedFileListing,
  handleFileContent as sharedFileContent,
  buildSessionListPatches as sharedBuildSessionListPatches,
  reconcileSessionDecision,
  cumulativeUsageEquals as sharedCumulativeUsageEquals,
  busyStateDiffers as sharedBusyStateDiffers,
  clearBusyReasonTurnMarks,
  handleSessionTimeout as sharedSessionTimeout,
  handleSessionWarning as sharedSessionWarning,
  handleSessionSwitched as sharedSessionSwitched,
  handleFileList as sharedFileList,
  handleDiffResult as sharedDiffResult,
  handleGitStatusResult as sharedGitStatusResult,
  // #6780 — git branches (read-only listing) + stage/unstage/commit mutations.
  // Same parsers the app already uses; the dashboard just had no callers.
  handleGitBranchesResult as sharedGitBranchesResult,
  handleGitStageResult as sharedGitStageResult,
  handleGitCommitResult as sharedGitCommitResult,
  // agent_spawned / agent_completed / agent_event / background_work_changed
  // migrated to the shared dispatch table (#5556 slice 2)
  handleEnvironmentList as sharedEnvironmentList,
  handleEnvironmentError as sharedEnvironmentError,
  // mcp_servers / session_usage migrated to the shared dispatch table (#5556 slice 2)
  handleResultUsage as sharedResultUsage,
  handleResultQueueReconcile,
  // #7365 (review round 2) — stamp the position-independent turn-end marker
  // on `result`, live or replayed alike (see turn-boundaries.ts).
  markTurnBoundary,
  // #7326 — the chip for a truncated / refused / stopped turn, appended on the
  // same unconditional live-or-replayed `result` path (turn-outcome-marker.ts).
  appendTurnOutcomeMarker,
  isInterruptedResult,
  isStopTurnOutcome,
  handleServerError as sharedServerError,
  serverErrorEndsTurn,
  pendingTurnHasStarted,
  handleServerStatusLegacy as sharedServerStatusLegacy,
  // web_task_created / web_task_updated — migrated to the shared dispatch table
  // (#5556 slice 4); the dashboard no longer imports the upsert helper directly.
  handleWebTaskError as sharedWebTaskError,
  // web_task_list / web_feature_status migrated to the shared dispatch table
  // (#5556 slice 2)
  applyOrphanDeltas,
  isActivityEvent,
  // #5163 (epic #5159): Control Room activity reducer — snapshot replace +
  // self-healing delta upsert + terminal-retention prune. The dashboard
  // panel and future mobile parity both consume this one implementation.
  applyActivitySnapshot,
  applyActivityDelta,
  clearSessionActivity,
  // #5039: pre-formatted partial-cost sub-line used by the `case 'error'`
  // branch so the toast and the mobile Alert share copy.
  formatPartialCostLine,
  // #5515 (epic #5514): latency instrumentation primitives.
  RollingPercentiles,
  // #5556 (epic #5514): shared stateful EWMA RTT smoother.
  RttSmoother,
  // #6035: shared connection runtime — the heartbeat ping loop, pong-timeout
  // reaper, handshake-window timer, and pong RTT measurement. The dashboard
  // injects its wsSend / quality-write sink / owned RttSmoother / latency-log
  // hook; the timer mechanics are shared with the app. Constants aliased so the
  // local `HEARTBEAT_INTERVAL_MS` / `HANDSHAKE_TIMEOUT_MS` exports re-source them.
  createHeartbeatController,
  HEARTBEAT_INTERVAL_MS as SC_HEARTBEAT_INTERVAL_MS,
  HANDSHAKE_TIMEOUT_MS as SC_HANDSHAKE_TIMEOUT_MS,
  LATENCY_LOG_INTERVAL_MS as SC_LATENCY_LOG_INTERVAL_MS,
  // #5556 (epic #5514): shared delta-flusher wiring (accumulator + timer +
  // override) — the dashboard supplies only its `applyDeltas` store mutation.
  createDeltaFlusher,
  type DeltaFlusher,
  type PlatformAdapters, type StorageAdapter,
  // epic #5556, sub-item 3: shared client message dispatch table.
  // Pure-delegation cases that were byte-identical with the app route through
  // this table; a miss falls through to the HANDLERS map + switch unchanged.
  createDispatchTable,
  runDispatch,
  type ClientStoreAdapter,
  // #6691 (S-3): orchestration list/detail reducers — the handlers below are
  // thin wrappers over these (never reimplement the merge/seq logic here).
  upsertRunSummary,
  applyRunDelta,
  // #6861 — `#`-prefix quick-append ack: shared parser + confirmation formatter
  // (byte-identical wording with the mobile app).
  handleAppendMemoryResult as sharedAppendMemoryResult,
  formatMemoryAppendNotice,
  // #7728 — read a roster for ONE provider out of the provider-keyed map.
  selectModelsForProvider,
  // #8224 — file a permission-mode roster under the provider it describes.
  mergePermissionModesByProvider,
  // #9035 — a refused input resolves its delivery record so the composer restores it.
  rejectInputDeliveryForConflict,
  // Per-folder trust: shared with the mobile app.
  folderTrustEntryFromFrame,
  folderTrustNoticeFromReply,
  folderTrustNoticeAfterFrame,
  findFolderTrustReplySession,
  findFolderTrustErrorSession,
  FOLDER_TRUST_FALLBACK_ERROR,
} from '@chroxy/store-core'
import { PROTOCOL_VERSION, TRANSCRIPT_INACTIVITY_MS, StartupRestoreReportSchema, turnCompletionNoticeText } from '@chroxy/protocol'
import { MAX_SANE_DURATION_MS } from '@chroxy/protocol/schemas'
import { findConversation } from '../utils/findConversation';
import { transcriptUnsupportedMessage } from '../lib/conversation-provider'
import { clearTakeoverTimer } from './takeover-timer';
import type { ServerFailedRestoresListMessage, ServerFailedRestoreHistoryMessage, ServerArchivedSessionsListMessage, ServerArchivedSessionHistoryMessage, ServerDeleteArchivedSessionResultMessage, ServerRestoreArchivedSessionResultMessage, ServerSessionArchivePolicyResultMessage, ServerFolderTrustStateMessage, ServerFolderTrustResultMessage } from '@chroxy/protocol'
import { applyHistoryReply, pruneHistoryViews } from './history-views'
import { clearDaemonUpdateWatchdog } from './daemon-update-watchdog';
import { ServerAgentDetailSchema, ServerByokCredentialsStatusSchema, ServerCredentialsStatusSchema, ServerProviderConnectionSchema, ServerCredentialTestResultSchema, ServerActivitySnapshotSchema, ServerActivityDeltaSchema, ServerCancelActivityAckSchema, ServerHostStatusSnapshotSchema, ServerRunnerStatusSnapshotSchema, ServerContainersStatusSnapshotSchema, ServerContainersActionAckSchema, ServerRepoRuntimeConfigSnapshotSchema, ServerByokPoolStatusSnapshotSchema, ServerByokPoolActionAckSchema, ServerHostPruneStatusSnapshotSchema, ServerHostPruneActionAckSchema, ServerSimulatorStatusSnapshotSchema, ServerSimulatorActionAckSchema, ServerEmulatorStatusSnapshotSchema, ServerEmulatorActionAckSchema, ServerWslStatusSnapshotSchema, ServerWslActionAckSchema, ServerIntegrationStatusSnapshotSchema, ServerSkillsInventorySnapshotSchema, ServerMailboxStatusSnapshotSchema, ServerExternalSessionsSnapshotSchema, ServerRepoEventsSnapshotSchema, ServerRepoEventsDeltaSchema, ServerSessionPrStatusSchema, ServerSessionPrThreadsSchema, ServerGithubWebhookConfigSchema, ServerPermissionInputSchema, ServerPermissionAuditResultSchema, ServerIntegrationActionAckSchema, ServerSummarizeSessionResultSchema, ServerSessionPresetSnapshotSchema, ServerPairPendingSchema, ServerPairResolvedSchema, ServerBillingCanarySchema, BillingCanarySnapshotSchema, ServerSymbolsSnapshotSchema, ServerSymbolLocationSchema, ServerSearchResultsSchema, ServerReferencesResultSchema, ServerOrchestrationRunsSnapshotSchema, ServerOrchestrationRunSnapshotSchema, ServerOrchestrationRunDeltaSchema, ServerOrchestrationActionAckSchema, ServerGitCreatePrResultSchema, ServerMemoryStackResultSchema, ServerMcpResourceContentSchema, ServerScheduledTasksSchema, ServerDaemonUpdateStatusSchema, ServerDaemonUpdateConfirmRequiredSchema, ServerDaemonUpdateActionResultSchema } from '@chroxy/protocol/schemas'
import { resolveSummarizeRequest, rejectSummarizeRequest } from './summarizeRequests'
import { settleSchedulerRequest } from './scheduledTaskRequests'
import {
  createKeyPair,
  deriveSharedKey,
  deriveConnectionKey,
  generateConnectionSalt,
  DIRECTION_CLIENT,
  type EncryptionState,
  type KeyPair,
} from './crypto';
import { afterCreateConfirmed, afterRefusalFrame } from './create-failure';
import { filterThinking, nextMessageId, createEmptySessionPanels, emptyProviderConnection, isClaudeTuiSession } from './utils';
import { calculateCost } from '../lib/model-pricing';
import { CLIENT_ESTIMATED_COST_PROVIDERS } from '../lib/client-estimated-cost-providers';
import { unwrapToolResultText } from '../lib/tool-result-text';
import { compositeKey } from '../utils/compositeKey';
import type {
  BillingClass,
  ChatMessage,
  ConnectionContext,
  ConnectionState,
  DirectoryEntry,
  EnvironmentInfo,
  EvaluatorRewriteMeta,
  FileEntry,
  PendingCommunitySkill,
  PendingEvaluatorClarify,
  PermissionAuditEntry,
  QueuedMessage,
  SessionInfo,
  SessionNotification,
  SessionState,
  FilePickerItem,
  MCPResourceItem,
  McpServerOpResult,
} from './types';
import {
  createEmptyFlatSessionMirror,
  createEmptySessionState,
  pruneSessionKeyedMap,
  pruneSessionScopedKeySet,
  UPDATE_SESSION_MIRRORED_FIELDS,
} from './utils';
import { clearPersistedSession } from './persistence';

// ---------------------------------------------------------------------------
// Protocol version — bumped when the WS message set changes
// ---------------------------------------------------------------------------
export const CLIENT_PROTOCOL_VERSION = PROTOCOL_VERSION;

// ---------------------------------------------------------------------------
// Late-bound store reference — set once by connection.ts after store creation
// ---------------------------------------------------------------------------
type StoreApi = {
  getState: () => ConnectionState;
  setState: (s: Partial<ConnectionState> | ((state: ConnectionState) => Partial<ConnectionState>)) => void;
};
let _store: StoreApi | null = null;

export function setStore(store: StoreApi): void {
  _store = store;
}

function getStore(): StoreApi {
  if (!_store) throw new Error('Store not initialized — call setStore() first');
  return _store;
}

// ---------------------------------------------------------------------------
// Prompt evaluator pending requests (#3068)
// ---------------------------------------------------------------------------
//
// The evaluator round-trip is request→response with no streaming, so we keep
// a Map of pending entries keyed by requestId. Each entry carries the
// Promise's resolve + reject + the timeout handle so we can both:
//   - resolve when the matching `evaluate_draft_result` arrives, and
//   - reject on disconnect / explicit cancellation, clearing the timeout
//     so it doesn't fire after the request is gone.

import type { EvaluatorResultPayload } from './types';

interface PendingEvaluatorEntry {
  resolve: (result: EvaluatorResultPayload) => void;
  reject: (err: Error) => void;
  timeoutId: number;
}

const _evaluatorPending = new Map<string, PendingEvaluatorEntry>();

export function registerEvaluatorRequest(
  requestId: string,
  entry: PendingEvaluatorEntry,
): void {
  _evaluatorPending.set(requestId, entry);
}

export function cancelEvaluatorRequest(requestId: string): void {
  const entry = _evaluatorPending.get(requestId);
  if (entry) {
    window.clearTimeout(entry.timeoutId);
    _evaluatorPending.delete(requestId);
  }
}

/** @internal test seam. */
export function _testEvaluatorPendingSize(): number {
  return _evaluatorPending.size;
}

/**
 * Reject every in-flight evaluator request with the given reason and clear
 * their timeouts. Called from the connection store when the WebSocket closes
 * (or the user explicitly disconnects) so callers don't have to wait the
 * 60s timeout to learn the request will never complete (#3068 review).
 */
export function rejectAllEvaluatorRequests(reason: string): void {
  if (_evaluatorPending.size === 0) return;
  const err = new Error(reason);
  for (const entry of _evaluatorPending.values()) {
    window.clearTimeout(entry.timeoutId);
    entry.reject(err);
  }
  _evaluatorPending.clear();
}

// ---------------------------------------------------------------------------
// In-flight skill_trust_grant tracking (#3587)
// ---------------------------------------------------------------------------
//
// The `skill_trust_grant` request carries `{skillName, author, requestId}` but
// the server's INVALID_AUTHOR error response only echoes `{requestId, code,
// message, actualAuthor}` — there is no `skillName` on the wire. To offer a
// one-click "Try as <actualAuthor>" recovery from the resulting toast we
// remember the original request locally, keyed by `requestId`, and pair it up
// when the matching error arrives.
//
// Entries are cleared when a `skill_trust_grant_ok` ack lands, when an
// `error` with a matching `requestId` is processed, or via the cleanup
// helper invoked on disconnect. The map is bounded at TRUST_GRANT_PENDING_CAP
// (32) entries to defend against a buggy server that never replies — the
// oldest entry is evicted FIFO via JS Map insertion order when the cap is
// reached.

interface PendingTrustGrant {
  skillName: string;
  author: string;
}

const _pendingTrustGrants = new Map<string, PendingTrustGrant>();
const TRUST_GRANT_PENDING_CAP = 32;

export function registerTrustGrantRequest(
  requestId: string,
  entry: { skillName: string; author: string },
): void {
  // FIFO eviction when the cap is reached. Map iteration order is insertion
  // order in JS, so the first key is the oldest.
  if (_pendingTrustGrants.size >= TRUST_GRANT_PENDING_CAP) {
    const oldestKey = _pendingTrustGrants.keys().next().value;
    if (oldestKey !== undefined) _pendingTrustGrants.delete(oldestKey);
  }
  _pendingTrustGrants.set(requestId, { ...entry });
}

export function consumePendingTrustGrant(requestId: string): PendingTrustGrant | null {
  const entry = _pendingTrustGrants.get(requestId);
  if (!entry) return null;
  _pendingTrustGrants.delete(requestId);
  return entry;
}

// #9826: skill toggle requests in flight, requestId -> skill. The daemon's
// SKILL_TOGGLE_UNSUPPORTED error names no skill, so the client remembers which
// skill each request was for to show the refusal beside it. Bounded like the
// trust-grant map; cleared on WebSocket close.
const _pendingSkillToggles = new Map<string, { skillName: string; sessionId: string | null }>();
const SKILL_TOGGLE_PENDING_CAP = 32;

export function registerSkillToggleRequest(
  requestId: string,
  entry: { skillName: string; sessionId: string | null },
): void {
  if (_pendingSkillToggles.size >= SKILL_TOGGLE_PENDING_CAP) {
    const oldestKey = _pendingSkillToggles.keys().next().value;
    if (oldestKey !== undefined) _pendingSkillToggles.delete(oldestKey);
  }
  _pendingSkillToggles.set(requestId, { ...entry });
}

export function clearPendingSkillToggles(): void {
  _pendingSkillToggles.clear();
}

/** Test seam: how many skill toggle requests are awaiting an answer. */
export function _testSkillTogglePendingSize(): number {
  return _pendingSkillToggles.size;
}

// A toggle that succeeded will never produce an error: drop its pending entries.
function dropPendingSkillToggles(skillName: string, sessionId: string): void {
  for (const [requestId, entry] of _pendingSkillToggles) {
    if (entry.skillName === skillName && entry.sessionId === sessionId) _pendingSkillToggles.delete(requestId);
  }
}

/** Clear all pending trust-grant entries — called on WebSocket close. */
export function clearPendingTrustGrants(): void {
  _pendingTrustGrants.clear();
}

// #5711 (Gap 2, client half): set_model is applied OPTIMISTICALLY (the dropdown
// flips immediately), but the server may reject it (MODEL_NOT_APPLIED — e.g. a
// mid-turn change is a no-op server-side, fixed in #5696). Without a rollback
// the dashboard keeps showing a model the session never switched to. Remember
// the model we switched FROM, keyed by the set_model requestId the server
// echoes on its error, so the `error` handler can roll the optimistic update
// back. Consumed (deleted) on a matching error; otherwise cleared on disconnect
// or evicted by the bounded FIFO cap. A successful change is NOT cleared here —
// the server sends model_changed XOR error per requestId (#5711), so a success
// entry simply ages out via the cap and is never mis-consumed by a later error.
// (model_changed itself is handled by the shared store-core dispatch table since
// #5618 and only writes activeModel; it never touched this map.)
interface PendingModelRevert {
  sessionId: string | null;
  previousModel: string | null;
}

const _pendingModelReverts = new Map<string, PendingModelRevert>();
const MODEL_REVERT_PENDING_CAP = 16;

export function registerModelChangeRequest(requestId: string, entry: PendingModelRevert): void {
  if (_pendingModelReverts.size >= MODEL_REVERT_PENDING_CAP) {
    const oldestKey = _pendingModelReverts.keys().next().value;
    if (oldestKey !== undefined) _pendingModelReverts.delete(oldestKey);
  }
  _pendingModelReverts.set(requestId, { ...entry });
}

function consumePendingModelRevert(requestId: string): PendingModelRevert | null {
  const entry = _pendingModelReverts.get(requestId);
  if (!entry) return null;
  _pendingModelReverts.delete(requestId);
  return entry;
}

/** Clear all pending model reverts — called on WebSocket close. */
export function clearPendingModelReverts(): void {
  _pendingModelReverts.clear();
}

/** @internal test seam. */
export function _testModelRevertPendingSize(): number {
  return _pendingModelReverts.size;
}

// #5716 (sibling of #5711): set_permission_mode is also applied OPTIMISTICALLY
// (the dropdown flips immediately in setPermissionMode), but the server may
// reject it (PERMISSION_MODE_NOT_APPLIED — a mid-turn change or same-mode no-op
// is rejected server-side, settings-handlers.js). Without a rollback the
// dashboard keeps showing a permission mode the session never switched to —
// the most dangerous case being a phantom "auto"/bypass that the session never
// entered. Remember the mode we switched FROM, keyed by the set_permission_mode
// requestId the server echoes on its error, so the `error` handler can roll the
// optimistic update back. Cleared on the matching error or on disconnect — NOT
// on success: the server sends permission_mode_changed XOR error per requestId,
// so clearing on success would drop a second in-flight revert (the #5715 bug).
// Bounded FIFO like the model-revert map.
interface PendingPermissionModeRevert {
  sessionId: string | null;
  previousMode: string | null;
}

const _pendingPermissionModeReverts = new Map<string, PendingPermissionModeRevert>();
const PERMISSION_MODE_REVERT_PENDING_CAP = 16;

export function registerPermissionModeChangeRequest(requestId: string, entry: PendingPermissionModeRevert): void {
  if (_pendingPermissionModeReverts.size >= PERMISSION_MODE_REVERT_PENDING_CAP) {
    const oldestKey = _pendingPermissionModeReverts.keys().next().value;
    if (oldestKey !== undefined) _pendingPermissionModeReverts.delete(oldestKey);
  }
  _pendingPermissionModeReverts.set(requestId, { ...entry });
}

function consumePendingPermissionModeRevert(requestId: string): PendingPermissionModeRevert | null {
  const entry = _pendingPermissionModeReverts.get(requestId);
  if (!entry) return null;
  _pendingPermissionModeReverts.delete(requestId);
  return entry;
}

/** Clear all pending permission-mode reverts — called on WebSocket close. */
export function clearPendingPermissionModeReverts(): void {
  _pendingPermissionModeReverts.clear();
  cancelPermissionModeNotice();
}

/** @internal test seam. */
export function _testPermissionModeRevertPendingSize(): number {
  return _pendingPermissionModeReverts.size;
}

// #5731 T9 (sibling of #5711/#5716): set_thinking_level is also applied
// OPTIMISTICALLY (the dropdown flips immediately in setThinkingLevel) so it
// doesn't snap back before the server's thinking_level_changed broadcast lands.
// The server may reject it (THINKING_LEVEL_NOT_APPLIED — an invalid level, a
// provider without thinking-level control, or setThinkingLevel throwing), in
// which case the dropdown would otherwise stay on a level the session never
// entered. Remember the level we switched FROM, keyed by the set_thinking_level
// requestId the server echoes on its error, so the `error` handler can roll the
// optimistic update back. Cleared on the matching error or on disconnect — NOT
// on success (the server sends thinking_level_changed XOR error per requestId,
// so clearing on success would drop a second in-flight revert, the #5715 class).
// Bounded FIFO like the model/permission-mode revert maps.
interface PendingThinkingLevelRevert {
  sessionId: string | null;
  previousLevel: string | null;
  // #8700: the reported effective level the optimistic update cleared, restored
  // with the level on a rejection. Undefined when the session had no report to
  // clear (a provider that makes none), so the revert leaves the key alone.
  previousEffective?: string | null;
}

const _pendingThinkingLevelReverts = new Map<string, PendingThinkingLevelRevert>();
const THINKING_LEVEL_REVERT_PENDING_CAP = 16;

export function registerThinkingLevelChangeRequest(requestId: string, entry: PendingThinkingLevelRevert): void {
  if (_pendingThinkingLevelReverts.size >= THINKING_LEVEL_REVERT_PENDING_CAP) {
    const oldestKey = _pendingThinkingLevelReverts.keys().next().value;
    if (oldestKey !== undefined) _pendingThinkingLevelReverts.delete(oldestKey);
  }
  _pendingThinkingLevelReverts.set(requestId, { ...entry });
}

function consumePendingThinkingLevelRevert(requestId: string): PendingThinkingLevelRevert | null {
  const entry = _pendingThinkingLevelReverts.get(requestId);
  if (!entry) return null;
  _pendingThinkingLevelReverts.delete(requestId);
  return entry;
}

/** Clear all pending thinking-level reverts — called on WebSocket close. */
export function clearPendingThinkingLevelReverts(): void {
  _pendingThinkingLevelReverts.clear();
}

/** @internal test seam. */
/** #8700 test hook: a copy of the revert entry registered for `requestId`, or null. */
export function _testPendingThinkingLevelRevert(requestId: string): PendingThinkingLevelRevert | null {
  const entry = _pendingThinkingLevelReverts.get(requestId);
  return entry ? { ...entry } : null;
}

export function _testThinkingLevelRevertPendingSize(): number {
  return _pendingThinkingLevelReverts.size;
}

/** @internal Exposed for tests so they can inspect the in-flight map. */
export function _testTrustGrantPendingSize(): number {
  return _pendingTrustGrants.size;
}

// ---------------------------------------------------------------------------
// #6999 — in-flight add_mcp_server / remove_mcp_server tracking.
// ---------------------------------------------------------------------------
//
// A list describes the whole session. A blocked replacement can already be
// present, and a successful removal can leave the name unchanged. Daemons
// advertising mcpServerOpRequestIdV1 stamp a requester-only copy on either
// success. The add form / remove button settle once per requestId:
//   1. a matching `error` envelope arrives → the write was rejected
//      (validation, MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT, EXISTS,
//      TRUST_DENIED, UNSUPPORTED, NOT_FOUND, ...).
//   2. an `mcp_servers` message arrives that acknowledges the request →
//      success via its own stamp. Only legacy daemons need inference from
//      the session's list (name present for add, absent for remove).
//   3. neither arrives within MCP_SERVER_OP_TIMEOUT_MS → a bounded timeout,
//      mirroring the git one-shot pattern (#6953/#6954) so a hung request
//      can't leave a submit button's spinner stuck forever. A matching MCP
//      trust prompt extends this deadline through its remaining time (#9663).
//   4. the socket drops → clearPendingMcpServerOps fast-rejects every armed
//      op, mirroring clearGitOneshotCallbacks / clearPendingTrustGrants.
//
// A Map (not the git pattern's fixed state-slot keys) because a name+scope
// pair uniquely identifies a call and the UI naturally serializes submissions
// (the form/remove-button disables while a request is in flight), so the
// bounded FIFO cap below should never actually be hit in practice.

interface PendingMcpServerOp {
  op: 'add' | 'remove';
  name: string;
  sessionId: string | null;
  callback: (result: McpServerOpResult) => void;
  trustDeadlines: Map<string, number>;
}

const _pendingMcpServerOps = new Map<string, PendingMcpServerOp>();
const _mcpServerOpTimers = new Map<string, ReturnType<typeof setTimeout>>();
export const MCP_SERVER_OP_PENDING_CAP = 8;
export const MCP_SERVER_OP_TIMEOUT_MS = 15_000;
// permission-manager.js uses a private five-minute DEFAULT_TIMEOUT_MS. Match
// that default when older servers omit the optional remainingMs field.
const MCP_TRUST_WAIT_FALLBACK_MS = 300_000;
// Stay strictly below the signed-32-bit timer limit, including the reply window.
const MCP_SERVER_OP_MAX_TIMER_DELAY_MS = 2 ** 31 - 2;
export const MCP_SERVER_OP_TIMEOUT_MESSAGE =
  'No response from the daemon — check the server list below; the request may still complete.';
export const MCP_SERVER_OP_EVICTED_MESSAGE =
  'Too many MCP config requests in flight — this one stopped being tracked; check the server list below, as it may still have completed.';

function _clearMcpServerOpTimer(requestId: string): void {
  const timer = _mcpServerOpTimers.get(requestId);
  if (timer !== undefined) {
    clearTimeout(timer);
    _mcpServerOpTimers.delete(requestId);
  }
}

function _armMcpServerOpTimer(requestId: string): void {
  _clearMcpServerOpTimer(requestId);
  const pending = _pendingMcpServerOps.get(requestId);
  if (!pending) return;
  // The daemon is answering while it waits for consent. Keep the operation
  // alive until the prompt expires, plus a normal reply window. A lost
  // permission_resolved frame must still leave a bounded timeout.
  const now = Date.now();
  const deadline = Math.max(now, ...pending.trustDeadlines.values());
  const delay = Math.min(deadline - now + MCP_SERVER_OP_TIMEOUT_MS, MCP_SERVER_OP_MAX_TIMER_DELAY_MS);
  _mcpServerOpTimers.set(requestId, setTimeout(() => {
    _resolvePendingMcpServerOp(requestId, { ok: false, code: 'TIMEOUT', message: MCP_SERVER_OP_TIMEOUT_MESSAGE });
  }, delay));
}

function _updateMcpServerOpTrustWait(msg: Record<string, unknown>, sessionId: string | null): void {
  if (typeof msg.requestId !== 'string') return;
  for (const [requestId, pending] of _pendingMcpServerOps) {
    if (pending.sessionId !== sessionId) continue;
    if (msg.type === 'permission_request' && msg.tool === 'mcp_spawn') {
      const input = msg.input as { mcpServer?: { name?: unknown } } | null;
      if (input?.mcpServer?.name !== pending.name) continue;
      const remainingMs = typeof msg.remainingMs === 'number' && Number.isFinite(msg.remainingMs) && msg.remainingMs >= 0
        ? Math.min(msg.remainingMs, MAX_SANE_DURATION_MS)
        : MCP_TRUST_WAIT_FALLBACK_MS;
      pending.trustDeadlines.set(msg.requestId, Date.now() + remainingMs);
      _armMcpServerOpTimer(requestId);
    } else if ((msg.type === 'permission_resolved' || msg.type === 'permission_expired') && pending.trustDeadlines.delete(msg.requestId)) {
      _armMcpServerOpTimer(requestId);
    }
  }
}

/**
 * Arm a one-shot correlation for an `add_mcp_server` / `remove_mcp_server`
 * request. `callback` fires EXACTLY once, via whichever of the FOUR resolution
 * paths above happens first — error envelope, satisfying broadcast, timeout, or
 * socket drop.
 *
 * Bounded FIFO eviction (oldest first) defends a buggy caller that never lets a
 * prior request resolve; ordinary use never approaches the cap because the UI
 * serializes submissions. Eviction RESOLVES the evicted op with an error rather
 * than dropping it silently: the callback is what clears the caller's submit
 * spinner, so a dropped callback is a permanently stuck button — exactly the
 * stuck-flag class of bug #6939/#6954 fixed for the git one-shots. Unlike the
 * trust-grant / model-revert maps (whose entries are passive state slots with no
 * waiting caller), every entry here has a UI spinner blocked on it, so
 * "exactly once" has to survive eviction too.
 */
export function armMcpServerOpCallback(
  requestId: string,
  entry: { op: 'add' | 'remove'; name: string; sessionId: string | null },
  callback: (result: McpServerOpResult) => void,
): void {
  // Evict oldest-first until there is room. `evictBudget` bounds the loop by the
  // entries present on entry, so an eviction callback that synchronously arms a
  // replacement op (a retry) can't spin here forever.
  let evictBudget = _pendingMcpServerOps.size;
  while (_pendingMcpServerOps.size >= MCP_SERVER_OP_PENDING_CAP && evictBudget-- > 0) {
    const oldestKey = _pendingMcpServerOps.keys().next().value;
    if (oldestKey === undefined) break;
    _resolvePendingMcpServerOp(oldestKey, {
      ok: false,
      code: 'EVICTED',
      message: MCP_SERVER_OP_EVICTED_MESSAGE,
    });
  }
  _pendingMcpServerOps.set(requestId, { ...entry, callback, trustDeadlines: new Map() });
  _armMcpServerOpTimer(requestId);
}

function _resolvePendingMcpServerOp(requestId: string, result: McpServerOpResult): void {
  const pending = _pendingMcpServerOps.get(requestId);
  if (!pending) return;
  _clearMcpServerOpTimer(requestId);
  _pendingMcpServerOps.delete(requestId);
  pending.callback(result);
}

/**
 * Check a raw `mcp_servers` broadcast against every in-flight op for the
 * target session, resolving (ok: true) any whose expectation the new list now
 * satisfies. Reads directly off the WIRE payload — deliberately not the
 * already-applied store state — so this is safe to call before or after the
 * shared dispatch table's session-patch write, with an identical result.
 */
function _resolveMcpServerOpsFromBroadcast(sessionId: string | null, rawServers: unknown): void {
  if (_pendingMcpServerOps.size === 0) return;
  const names = new Set(
    Array.isArray(rawServers)
      ? rawServers
          .map((s) => (s && typeof s === 'object' ? (s as Record<string, unknown>).name : null))
          .filter((n): n is string => typeof n === 'string')
      : [],
  );
  for (const [requestId, pending] of _pendingMcpServerOps) {
    if (pending.sessionId !== sessionId) continue;
    const present = names.has(pending.name);
    const satisfied = pending.op === 'add' ? present : !present;
    if (satisfied) _resolvePendingMcpServerOp(requestId, { ok: true });
  }
}

/**
 * Fast-reject every still-armed MCP add/remove op on socket disconnect — a
 * dead socket means the daemon can never reply, so there is no reason to make
 * the caller wait out the full client-side timeout. Mirrors
 * clearGitOneshotCallbacks / clearPendingTrustGrants.
 */
export function clearPendingMcpServerOps(): void {
  for (const [requestId, pending] of _pendingMcpServerOps) {
    _clearMcpServerOpTimer(requestId);
    pending.callback({ ok: false, code: 'DISCONNECTED', message: MCP_SERVER_OP_TIMEOUT_MESSAGE });
  }
  _pendingMcpServerOps.clear();
}

/** @internal Exposed for tests so they can inspect the in-flight map. */
export function _testMcpServerOpPendingSize(): number {
  return _pendingMcpServerOps.size;
}

/**
 * Arm + send an `add_mcp_server` / `remove_mcp_server` request in one step
 * (#7029). Both hand-written call sites in connection.ts used to call
 * `armMcpServerOpCallback` and then `wsSend` without checking the latter's
 * return — so a send that failed the OPEN→CLOSING TOCTOU (#6283, `wsSend`
 * returns `false` when `socket.send` throws) left the one-shot armed for the
 * full `MCP_SERVER_OP_TIMEOUT_MS`, even though the daemon was never going to
 * see the request and the caller already knows it failed.
 *
 * Arms first — exactly what `armMcpServerOpCallback` did before, including
 * its FIFO eviction of the oldest entry when the map is at cap — then
 * attempts the send. When `wsSend` returns `false`, the JUST-armed entry is
 * resolved immediately through `_resolvePendingMcpServerOp`: the same
 * exactly-once path a broadcast or the timeout would use, so the timer is
 * cleared and the map entry deleted in the same step. No dangling pending
 * op, and the 15s timer can never fire a second callback afterwards.
 *
 * If `wsSend` THROWS instead (a serialization/encryption bug — #6283 keeps
 * those loud), the armed entry is resolved with `SEND_FAILED` through the
 * same path and the error is re-thrown, so a throw never leaves an op armed.
 *
 * A future sender should use this helper rather than hand-rolling
 * `armMcpServerOpCallback` + `wsSend` again.
 */
export function sendMcpServerOp(
  socket: WebSocket,
  requestId: string,
  entry: { op: 'add' | 'remove'; name: string; sessionId: string | null },
  payload: Record<string, unknown>,
  callback: (result: McpServerOpResult) => void,
): void {
  armMcpServerOpCallback(requestId, entry, callback);
  let sent: boolean;
  try {
    sent = wsSend(socket, payload);
  } catch (err) {
    // wsSend deliberately lets a JSON/crypto serialization bug THROW rather
    // than return false (#6283) — that is a real defect, not a transient send
    // failure. The op is already armed, so resolve it first (the caller's
    // spinner clears and no timer outlives a request that never went out),
    // then re-throw so the bug stays loud.
    _resolvePendingMcpServerOp(requestId, {
      ok: false,
      code: 'SEND_FAILED',
      message: 'The request could not be sent to the daemon.',
    });
    throw err;
  }
  if (!sent) {
    _resolvePendingMcpServerOp(requestId, {
      ok: false,
      code: 'NOT_CONNECTED',
      message: 'Not connected to the daemon.',
    });
  }
}

// ---------------------------------------------------------------------------
// E2E encryption state — reset on every new connection
// ---------------------------------------------------------------------------
let _encryptionState: EncryptionState | null = null;
let _pendingKeyPair: KeyPair | null = null;
let _pendingSalt: string | null = null;

// #5555 (auth_bootstrap) — set fresh from each auth_ok's
// `capabilities.authBootstrap`. When true, the server pushes an
// `auth_bootstrap` burst frame with the provider / slash-command / agent
// lists, so the connect-time list_* request round trip is skipped (in both the
// eager and discrete key-exchange paths). Defaults false (old server) and is
// overwritten on every connect, so it never goes stale across reconnects.
let _serverWillBootstrap = false;

/**
 * Send a JSON message over WebSocket, encrypting if E2E encryption is active.
 * Use this instead of raw `socket.send(JSON.stringify(...))`.
 *
 * Returns `true` when the frame was handed to `socket.send` without throwing,
 * `false` when the send threw. #6283: the caller checks `readyState === OPEN`,
 * but the socket can flip to CLOSING before this synchronous send and throw
 * `InvalidStateError` — a flaky-tunnel TOCTOU window. Swallowing the throw and
 * signalling failure lets delivery-critical callers (`sendInput`) fall back to
 * the offline queue instead of leaving a permanently 'sent'-looking bubble that
 * never reached the server. Mirrors the server-side sender (#5721, see
 * `packages/server/src/ws-client-sender.js`: catch → log → return false).
 * Most callers ignore the result (a closed socket was already a silent no-op).
 */
// #8407: one safety timer per environment id for the Environments panel's
// destroy-in-flight marker. Held here (next to the handler that clears the
// marker on the daemon's answer) so that a re-armed attempt CANCELS the previous
// attempt's timer instead of inheriting its deadline: plain Destroy at t=0,
// refusal, Force at t=20 must stay pending until t=50, not be cleared by the
// t=0 timer at t=30.
const environmentDestroyTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function cancelEnvironmentDestroyTimer(environmentId: string): void {
  const handle = environmentDestroyTimers.get(environmentId);
  if (handle === undefined) return;
  clearTimeout(handle);
  environmentDestroyTimers.delete(environmentId);
}

export function cancelAllEnvironmentDestroyTimers(): void {
  for (const handle of environmentDestroyTimers.values()) clearTimeout(handle);
  environmentDestroyTimers.clear();
}

export function armEnvironmentDestroyTimer(environmentId: string, ms: number, onExpire: () => void): void {
  cancelEnvironmentDestroyTimer(environmentId);
  environmentDestroyTimers.set(environmentId, setTimeout(() => {
    environmentDestroyTimers.delete(environmentId);
    onExpire();
  }, ms));
}

export function wsSend(socket: WebSocket, payload: Record<string, unknown>): boolean {
  // Serialize/encrypt OUTSIDE the try so a JSON/crypto bug still throws loudly
  // (it's a real defect, not a transient send failure) rather than being
  // swallowed, logged as a "send threw", and re-queued forever. The nonce is
  // consumed for THIS frame here but only advanced after a successful send. (#6283)
  const data = _encryptionState
    ? JSON.stringify(
        encrypt(
          JSON.stringify(payload),
          _encryptionState.sharedKey,
          _encryptionState.sendNonce,
          DIRECTION_CLIENT,
        ),
      )
    : JSON.stringify(payload);
  try {
    socket.send(data);
  } catch (err) {
    // #6283 — the socket flipped to CLOSING after the readyState check (flaky
    // tunnel TOCTOU). Don't advance sendNonce: the frame never went out, so the
    // next send must reuse this nonce (reconnect forces a fresh key exchange,
    // but a same-socket retry must not desync).
    console.warn('[wsSend] socket.send threw — frame not delivered:', err);
    return false;
  }
  if (_encryptionState) _encryptionState.sendNonce++;
  return true;
}

// #3671: edge-trigger memo for the dashboard's client_visible send. Initialised
// to true to match the server's per-connection default — a fresh socket sees
// `visible: true` server-side until we say otherwise. Reset on every fresh
// connect (auth_ok / key_exchange_ok) so the post-auth catch-up fires when
// the dashboard reconnects with the tab already hidden.
let _lastSentVisible: boolean = true;

export function resetClientVisibleMemo(): void {
  _lastSentVisible = true;
}

// #3677 (Copilot review): flip the module-level handshake flags from a
// test so we can assert the encryption-pending guard inside
// `sendClientVisible`. Resetting both to false leaves no observable trace
// for downstream tests in the same file. Cast via `unknown` because we only
// touch the truthy/null aspects of these flags here, not their actual
// crypto contents.
export function _testSetEncryptionHandshake(opts: { pending: boolean; established: boolean }): void {
  _pendingKeyPair = opts.pending
    ? ({ publicKey: 'mock-pub', secretKey: 'mock-sec' } as unknown as KeyPair)
    : null;
  _encryptionState = opts.established
    ? ({ sharedKey: new Uint8Array(32), sendNonce: 0, recvNonce: 0 } as unknown as EncryptionState)
    : null;
}

/**
 * Send the dashboard tab's foreground/background state to the server. The
 * server uses this to gate completion push notifications and other "is anyone
 * actually watching this session" decisions — without it, a dashboard tab
 * left open in the background would keep counting as an active viewer and
 * suppress pushes on mobile, defeating #3404.
 *
 * Mirrors the mobile app's `sendClientVisible` (packages/app/src/store/
 * message-handler.ts) including the encryption-pending guard so we don't
 * fire plaintext during the key-exchange handshake window.
 */
export function sendClientVisible(socket: WebSocket | null, visible: boolean): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  if (_lastSentVisible === visible) return;
  if (_pendingKeyPair !== null && _encryptionState === null) return;
  _lastSentVisible = visible;
  wsSend(socket, { type: 'client_visible', visible });
}

// Re-export encrypt for wsSend (import is used inside the function)
import { encrypt } from './crypto';
import { isOwnDaemonUrl, isServingDaemonEndpoint } from '../utils/daemon-origin';
import { detectStaleBundle, getClientBuildId, getClientVersion, handleStaleBundle } from '../utils/stale-bundle';

// ---------------------------------------------------------------------------
// Platform adapters — web dashboard uses console.warn + no-op haptics
// ---------------------------------------------------------------------------
const _storage: StorageAdapter = createStorageAdapter(localStorage)

const _adapters: PlatformAdapters = {
  alert: consoleAlert,
  haptic: noopHaptic,
  push: noopPush,
  storage: _storage,
}

// ---------------------------------------------------------------------------
// Connection context (set by connect(), read by handleMessage)
// ---------------------------------------------------------------------------
let _connectionContext: ConnectionContext | null = null;
const credentialSettlements = new WeakMap<ConnectionContext, CredentialSettlement>();

function applySettledCredential(ctx: ConnectionContext, credential: SettledCredential | null, rotation = false): void {
  if (!credential) return;
  clearHandshakeTimer();
  ctx.token = credential.token;
  const state = getStore().getState();
  const serverId = ctx.serverId;
  const entry = state.serverRegistry?.find(s => s.id === serverId);
  const shouldUpdate = credentialSettlements.get(ctx)?.paired || (entry && (entry.token !== credential.token || (credential.pin && entry.pinnedIdentityKey !== credential.pin)));
  if (serverId && serverId === state.activeServerId && shouldUpdate) {
    // #9046: an empty (--no-auth) token is never written, so there may be nothing left to patch.
    const patch = { ...(credential.token !== '' ? { token: credential.token } : {}), ...(credential.pin ? { pinnedIdentityKey: credential.pin } : {}) };
    if (Object.keys(patch).length > 0) state.updateServer(serverId, patch);
  }
  const savedUrl = rotation ? entry?.wsUrl ?? ctx.savedConnection?.url ?? ctx.url : ctx.url;
  ctx.savedConnection = { url: savedUrl, token: credential.token, ...(credential.pin ? { pinnedIdentityKey: credential.pin } : {}) };
  // #9046: an empty token is the `--no-auth` local connect; it must not replace a real saved token for this URL.
  if (credential.token !== '') saveConnection(savedUrl, credential.token);
  getStore().setState({ connectionPhase: 'connected', socket: ctx.socket, apiToken: credential.token, savedConnection: ctx.savedConnection, credentialRecoveryRequired: false });
}


export function setConnectionContext(ctx: ConnectionContext | null): void {
  _connectionContext = ctx;
}

export function getConnectionContext(): ConnectionContext | null {
  return _connectionContext;
}

function identityTargetFor(ctx: ConnectionContext) {
  if (!ctx.identityTarget) {
    const state = getStore().getState();
    const entry = state.serverRegistry?.find(s => s.id === (ctx.serverId === undefined ? state.activeServerId : ctx.serverId));
    const saved = entry ? { url: entry.wsUrl, token: entry.token, pinnedIdentityKey: entry.pinnedIdentityKey } : state.savedConnection;
    ctx.identityTarget = captureConnectionIdentity(ctx.url, saved, getPendingPairingIdentityKey());
  }
  return ctx.identityTarget;
}


// ---------------------------------------------------------------------------
// Encryption state accessors
// ---------------------------------------------------------------------------
export function getEncryptionState(): EncryptionState | null {
  return _encryptionState;
}

export function setEncryptionState(state: EncryptionState | null): void {
  _encryptionState = state;
}

export function getPendingKeyPair(): KeyPair | null {
  return _pendingKeyPair;
}

export function setPendingKeyPair(kp: KeyPair | null): void {
  _pendingKeyPair = kp;
}

// #5536 — the daemon's E2E identity public key captured from the trusted pairing
// URL (`idk=`) for THIS pairing attempt, not yet committed as the pin. The
// key-exchange handler verifies the server's signed exchange key against it and
// pins it (on the active registry entry) on first successful connect. Cleared
// once consumed so it never leaks into a later dial.
let _pendingPairingIdentityKey: string | null = null;

export function setPendingPairingIdentityKey(key: string | null): void {
  _pendingPairingIdentityKey = key;
}

export function getPendingPairingIdentityKey(): string | null {
  return _pendingPairingIdentityKey;
}

/**
 * #5555 (eager key exchange) — generate this connection's ephemeral X25519
 * keypair + per-connection salt and stash them so they can be sent WITH the
 * `auth` message (in `socket.onopen`). Returns the public key + salt to inline
 * into auth.
 *
 * The discrete `key_exchange_ok` / fallback handler reads the same module-level
 * `_pendingKeyPair` + `_pendingSalt`, so if the server omits `serverPublicKey`
 * from auth_ok (old server, encryption disabled, eager derivation failed) the
 * client still has everything it needs to fall back to the discrete handshake
 * without regenerating keys. Crypto is identical to the discrete path — only
 * the send timing changes.
 */
export function prepareEagerKeyExchange(): { publicKey: string; salt: string } {
  _pendingKeyPair = createKeyPair();
  _pendingSalt = generateConnectionSalt();
  return { publicKey: _pendingKeyPair.publicKey, salt: _pendingSalt };
}

// ---------------------------------------------------------------------------
// Connection attempt tracking
// ---------------------------------------------------------------------------
export let connectionAttemptId = 0;
export let disconnectedAttemptId = -1;
export let lastConnectedUrl: string | null = null;

// #5555.5 — consecutive close/error-path reconnect counter, used to index the
// RETRY_DELAYS backoff ladder so a flapping tunnel escalates its retry spacing
// (1s → 2s → 3s → 5s → 8s) instead of hammering the handshake at a fixed delay.
// Reset to 0 on `auth_ok` (a *successful* connect — proof the link is healthy),
// NOT on mere socket-open, so a socket that opens but never authenticates keeps
// climbing the ladder. Lives here (not a connect() closure) because the count
// must survive the connect() → drop → connect() cycle and be cleared from the
// auth_ok handler.
export let reconnectAttempt = 0;

export function bumpConnectionAttemptId(): number {
  return ++connectionAttemptId;
}

/** Advance the backoff ladder, returning the pre-increment attempt index. */
export function nextReconnectAttempt(): number {
  return reconnectAttempt++;
}

/** Reset the backoff ladder — called from the `auth_ok` handler on a clean connect. */
export function resetReconnectAttempt(): void {
  reconnectAttempt = 0;
}

/**
 * Forget the credential this connection used: that server entry's token (only if it
 * is still the token in use) and the saved connection (only if it is this one).
 */
function forgetCredential(ctx: ConnectionContext, get: () => ConnectionState): void {
  const state = get();
  const entry = ctx.serverId ? state.serverRegistry?.find((e) => e.id === ctx.serverId) : undefined;
  if (ctx.serverId && (!entry || entry.token === ctx.token)) state.updateServer(ctx.serverId, { token: '' });
  const saved = state.savedConnection;
  if (saved && saved.url === ctx.url && saved.token === ctx.token) state.clearSavedConnection();
  if (state.activeServerId === ctx.serverId && state.wsUrl === ctx.url && state.apiToken === ctx.token) {
    getStore().setState({ apiToken: null });
  }
  // The direct retry target and reconnect callbacks read the live context. Erase
  // both copies so they cannot fall back to the credential just forgotten.
  ctx.token = '';
  ctx.savedConnection = null;
}

export function setDisconnectedAttemptId(id: number): void {
  disconnectedAttemptId = id;
}

// A bare 4401 close (not authenticated evidence) stops reconnecting but erases
// nothing; it marks the token it ended on as suspect. Only the server's
// authenticated `credential_invalidated` notice, or an `auth_fail` of
// `invalid_token` for that same token on a later attempt, forgets it.
// Keyed per server so one server's drop or sign-in never touches another's.
const suspectCredentials = new Map<string, string>();
export function credentialKey(ctx: { serverId?: string | null; url: string }): string {
  return ctx.serverId ?? ctx.url;
}
export function markCredentialSuspect(key: string, token: string | null): void {
  if (token) suspectCredentials.set(key, token);
  else suspectCredentials.delete(key);
}
export function getSuspectCredential(key: string): string | null {
  return suspectCredentials.get(key) ?? null;
}

export function setLastConnectedUrl(url: string | null): void {
  lastConnectedUrl = url;
}

// ---------------------------------------------------------------------------
// History replay flags
// ---------------------------------------------------------------------------
// #4493 — per-session replay tracking. `replayHistory()` on the server chunks
// the replay over `setImmediate` (ws-history.js), which yields the event loop
// between chunks, so live broadcasts from OTHER sessions can interleave with
// session A's replay. A module-level boolean would gate all sessions on A's
// replay state and drop legitimate live activity for sessions B/C/etc. So the
// flag is per-session id and every gate is per-target.
//
// #7497 — and there is exactly ONE flag: the replay-window REFCOUNT in
// store-core, read through `isSessionReplaying` below. The `_replayingSessions`
// Set that used to live here was a SECOND answer to the same question, and the
// two disagreed in both directions — see that function's comment.

// #10074 -- sessions with a LIVE turn in flight. Survives `stream_end` (providers
// send it before `result`, and it clears `streamingMessageId`), so the background
// completion notice keys off this instead. Consumed once by the live `result`.
// Mirrors the app's `liveTurnSessions` (#10057).
const _liveTurnSessions = new Set<string>()

export function resetReplayFlags(): void {
  _liveTurnSessions.clear()
  // #7477 — the replay FLAG is the refcount (see `isSessionReplaying`), so
  // resetting the flags has to reset that or this clears nothing at all while
  // reading as a full reset. The one production caller (connection.ts's
  // disconnect) already runs `resetReplayReconcile({ clearCursors: true })` a
  // few statements later — `resetTranscriptFetchTracking()` sits between them
  // and touches only the transcript pending-map and its watchdog, no
  // replay-reconcile state — so this is a no-op there and closes the gap for
  // every test-hygiene caller that only knows about this function.
  // Cursors are deliberately NOT dropped here: they are what makes the next
  // reconnect a delta replay (#5555.3), and the hard-disconnect path asks for
  // them explicitly.
  resetReplayReconcile();
}

/**
 * Is a history replay in flight for this session — the ONE question every
 * replay-state gate in this file asks (#7477 review, #7497).
 *
 * There used to be a `_replayingSessions` Set beside this, and it carried
 * membership where a COUNT is needed: the server routinely has two
 * replays of one session in flight (`subscribe_sessions` + `switch_session`,
 * both forceFull), so the wire order is `start start end end`, and the FIRST
 * end deletes the id. Everything replay #2 still had to deliver then appended
 * with dedup switched off — and replay #2 is a forceFull from offset 0, so ALL
 * of it is a re-delivery of what replay #1 already appended.
 *
 * Before #7477 the damage was masked: `history_replay_end` swapped at replay
 * #2's baseline and discarded replay #1's tail, so duplicate-then-discard netted
 * to one copy. #7477 defers the swap to the last end and slices at the OUTER
 * baseline, so both copies survive into the store — a duplicated bubble and a
 * duplicate React key. Reproduced in both clients before this gate moved.
 *
 * `getReplayWindowDepth` is the refcount `reconcileReplayStart` /
 * `reconcileReplayEnd` already maintain (#7455), so this needs no fourth map
 * and inherits `resetReplayReconcile` (fresh auth, socket close/error) and
 * `dropReplaySessionState` (prune, timeout) teardown for free.
 *
 * #7494 moved the two DEDUP gates (`message`, `tool_start`) here; #7497 moved
 * the REST and deleted the Set, because two maps answering one question drift.
 * They had already drifted in BOTH directions:
 *
 *   - in the `start start end end` window above, the Set said "not replaying"
 *     while replay #2 was still streaming history — the #3758/#4466 activity
 *     bump reset "last activity Ns ago" and dismissed the "Agent quiet for 46m"
 *     chip on a REPLAYED event, the #6627 queue reconcile trimmed the live
 *     queue against a stale `queueLength`, and the #4889 continuation split
 *     invented a `-cont-` bubble that never existed in the turn;
 *
 *     (A fourth reader, the #4491 `activeTools` wipe in `case 'result'`, was
 *     on that list until #7515. It is gone: the server pairs every `result`
 *     with an ungated `agent_idle`, so the gate could not change the outcome
 *     — see the `case 'result'` comment. The three above are unaffected:
 *     `agent_idle` is not an ACTIVITY_EVENT_TYPE and touches neither
 *     `queuedMessages` nor the continuation split.)
 *   - after a `session_list` prune or a `session_timeout` the Set said
 *     "replaying" forever. `dropReplaySessionState` clears the refcount and
 *     cannot reach a client-local Set, and the `history_replay_end` that would
 *     have deleted the entry is never coming — the session is gone.
 *
 * The Set had no teardown of its own on either path, so keeping both maps meant
 * one more place they had to be kept in step. There is now one map.
 */
function isSessionReplaying(sessionId: string | null | undefined): boolean {
  return getReplayWindowDepth(sessionId) > 0;
}

// ---------------------------------------------------------------------------
// Read-only transcript viewer (#6863, epic #6765)
// ---------------------------------------------------------------------------
// The server's `request_conversation_transcript` handler (#6860) streams a
// CLOSED conversation's history back using the EXACT SAME `history_replay_start`
// / `message` / `history_replay_end` wire frames a live session's replay uses —
// the only difference is `sessionId` carries a conversationId with no matching
// entry in `sessionStates` (the conversation has no live session; nothing was
// spawned). Routing those frames through the switch below unmodified would
// silently misfile them: the `'message'` case falls back to
// `get().addMessage(newMsg)` — appending into whatever session IS currently
// active — whenever `sessionStates[targetId]` doesn't exist. A transcript fetch
// must never touch `sessionStates`, the replay dedup cache, or
// the replay window refcount, so a matching frame is diverted at the top of
// `handleMessage` into the dedicated `transcriptViewer` store slice instead
// (see the interception guard there and `applyTranscriptFrame` below).
//
// Membership in `_pendingTranscriptFetches` — NOT whether the id equals the
// store's CURRENTLY DISPLAYED `transcriptViewer.conversationId` — decides
// whether a frame gets diverted here at all. The viewer can move on to a
// DIFFERENT conversation (View A, close, View B) before A's fetch finishes;
// using only "currently displayed" as the interception key would let A's late
// frames fall through into the live-session switch once B is displayed.
// `applyTranscriptFrame` separately decides whether to apply a diverted frame
// to visible state (id matches the displayed viewer) or just discard it (a
// superseded fetch, or a fetch whose viewer has since been closed).
//
// ARMING LIFETIME — an id stays armed from the moment its request is sent
// until its OWN `history_replay_end` arrives (or the socket drops / an
// explicit reset). Closing the viewer, the watchdog firing, and Retry must
// NOT disarm it mid-stream: frames arriving after a disarm are not inert.
// A `message` frame would fall through the switch below to its flat
// `get().addMessage(...)` fallback, rendering transcript text as live chat.
//
// A late `history_replay_start` no longer wipes live transient state: #4909,
// #7340 and #7402 between them moved every slice of that case body off
// `activeSessionId` and onto the frame's own `replayTargetId`, which for a
// transcript id has no `sessionStates` entry, so the wipe block is skipped
// entirely. Do NOT read that as "late replay frames are now inert" — the two
// unconditional statements above the wipe still run on the frame's raw id, so
// a disarmed transcript stream would add a conversationId to
// the replay window (gating live-session replay logic on an id that is not
// a session) and hand it to `reconcileReplayStart` as a rebuild baseline.
//
// So: closing the viewer stops RENDERING, never INTERCEPTING.
//
// Arming is REFCOUNTED per id because Retry re-requests the SAME
// conversationId while stream 1 may still be on the wire — stream 1's
// `history_replay_end` must not disarm an id the retry still has an
// outstanding request for. The map is insertion-ordered and capped
// (`TRANSCRIPT_PENDING_CAP`) so a fetch that never sees an end frame (a
// server-side rejection, a mid-stream drop) can't accumulate unbounded.
//
// NAMESPACE DISJOINTNESS (invariant this interception relies on) — the
// interception key is the frame's `sessionId`, which carries a conversationId
// for a transcript fetch and a live session id for a replay. That is only
// safe because the two namespaces cannot collide: the server mints live
// session ids as 32-char hex (`session-manager.js` — `randomBytes(16)
// .toString('hex')`), while conversationIds are the dashed UUIDs it reads off
// disk. Two defensive checks keep a future id-format change failing SAFE
// (toward live state, the direction that can't corrupt a session) instead of
// silently cross-wiring: an id shaped like a live session id is never treated
// as a transcript id (`isTranscriptFramePending` below), and `handleMessage`
// additionally refuses to divert any frame whose sessionId HAS a live
// `sessionStates` entry.
const _pendingTranscriptFetches = new Map<string, number>();
const TRANSCRIPT_PENDING_CAP = 32;
/** Live session ids are 32-char hex; a conversationId never is. */
const LIVE_SESSION_ID_SHAPE = /^[0-9a-f]{32}$/i;

// Inactivity watchdog. `request_conversation_transcript` has no dedicated
// failure echo (a rejection arrives as a generic `session_error{message}`
// with no correlating id — a per-request correlation id / dedicated failure
// echo needs a protocol change, tracked in #7007), so a fetch that goes
// SILENT is surfaced as an error instead of spinning forever. It is an
// INACTIVITY timer, not a deadline: every diverted frame for the id re-arms
// it, so a healthy large transcript streaming for longer than the window is
// never mislabeled an error. Cleared on `history_replay_end` (success), on
// close, on a failed send, and on reset — no path leaves it armed (#6933).
//
// The window MUST outlast the server's back-pressure park (#7496): while the
// server waits for a congested socket to drain it emits nothing for the id, up
// to REPLAY_BACKPRESSURE_MAX_WAIT_MS, and then closes the socket (which resets
// this watchdog). At the old 15 s a 15-30 s park that went on to drain
// successfully raised a spurious "Timed out" against a healthy replay. The
// value is DERIVED from that ceiling in @chroxy/protocol, not restated here.
// A server-sent keepalive was rejected: it would queue behind the undrained
// bytes and reach this client only after the park had already ended.
// (`TRANSCRIPT_INACTIVITY_MS` is imported above.)
let _transcriptWatchdog: {
  conversationId: string;
  timer: ReturnType<typeof setTimeout>;
  onTimeout: (conversationId: string) => void;
} | null = null;

function armTranscriptWatchdog(conversationId: string, onTimeout: (conversationId: string) => void): void {
  clearTranscriptWatchdog();
  _transcriptWatchdog = {
    conversationId,
    onTimeout,
    timer: setTimeout(() => {
      _transcriptWatchdog = null;
      onTimeout(conversationId);
    }, TRANSCRIPT_INACTIVITY_MS),
  };
}

/**
 * Frame arrived for `conversationId` — restart its inactivity window. No-op
 * for any other id (a superseded fetch's frames must not keep the current
 * fetch's watchdog alive).
 */
function touchTranscriptWatchdog(conversationId: string): void {
  const current = _transcriptWatchdog;
  if (!current || current.conversationId !== conversationId) return;
  armTranscriptWatchdog(conversationId, current.onTimeout);
}

/**
 * Disarm the watchdog (optionally only if it belongs to `conversationId`).
 * Exported so connection.ts can stop it on close — which must stop the error
 * timer WITHOUT disarming interception.
 */
export function clearTranscriptWatchdog(conversationId?: string): void {
  if (!_transcriptWatchdog) return;
  if (conversationId && _transcriptWatchdog.conversationId !== conversationId) return;
  clearTimeout(_transcriptWatchdog.timer);
  _transcriptWatchdog = null;
}

/**
 * Start tracking a transcript fetch — call right before sending the request.
 * `onInactivityTimeout` (if given) fires when no frame for this id has
 * arrived for `TRANSCRIPT_INACTIVITY_MS`.
 */
export function beginTranscriptFetch(
  conversationId: string,
  onInactivityTimeout?: (conversationId: string) => void,
): void {
  const outstanding = _pendingTranscriptFetches.get(conversationId);
  _pendingTranscriptFetches.set(conversationId, (outstanding ?? 0) + 1);
  if (outstanding === undefined) {
    // Bounded: drop the oldest still-armed ids (insertion order) rather than
    // growing forever when a fetch never gets its end frame.
    while (_pendingTranscriptFetches.size > TRANSCRIPT_PENDING_CAP) {
      const oldest = _pendingTranscriptFetches.keys().next();
      if (oldest.done || oldest.value === conversationId) break;
      _pendingTranscriptFetches.delete(oldest.value);
    }
  }
  if (onInactivityTimeout) armTranscriptWatchdog(conversationId, onInactivityTimeout);
}

/**
 * One outstanding request for this id has concluded — its `history_replay_end`
 * arrived, or the send failed so nothing is coming. Refcounted: the id stays
 * armed while a retry's request is still outstanding.
 */
export function endTranscriptFetch(conversationId: string): void {
  const outstanding = _pendingTranscriptFetches.get(conversationId);
  if (outstanding === undefined) return;
  if (outstanding <= 1) _pendingTranscriptFetches.delete(conversationId);
  else _pendingTranscriptFetches.set(conversationId, outstanding - 1);
}

function isTranscriptFramePending(sessionId: string): boolean {
  // Shape check is defensive, not the discriminator — see the namespace
  // disjointness note above.
  if (LIVE_SESSION_ID_SHAPE.test(sessionId)) return false;
  return _pendingTranscriptFetches.has(sessionId);
}

/** Full reset — mirrors `resetReplayFlags` on a hard disconnect / socket drop. */
export function resetTranscriptFetchTracking(): void {
  _pendingTranscriptFetches.clear();
  clearTranscriptWatchdog();
}

/**
 * Apply a diverted `history_replay_start` / `message` / `history_replay_end`
 * frame to the `transcriptViewer` store slice — NEVER to `sessionStates`, the
 * replay dedup cache, or the replay window. See the `_pendingTranscriptIds`
 * doc above for why this is reached via the pending set, not the displayed
 * conversationId.
 */
function applyTranscriptFrame(msg: Record<string, unknown>, get: MsgGet, set: MsgSet): void {
  const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : null;
  if (sessionId) {
    if (msg.type === 'history_replay_end') {
      // The fetch completed — drop one outstanding request regardless of
      // whether it's still the displayed viewer (a superseded fetch's end
      // frame must also settle, or it would wedge `_pendingTranscriptFetches`
      // forever).
      endTranscriptFetch(sessionId);
      // Success clears the watchdog explicitly — unless a Retry has another
      // request for the same id still outstanding, in which case this end
      // frame is just activity and the window restarts for stream 2.
      if (_pendingTranscriptFetches.has(sessionId)) touchTranscriptWatchdog(sessionId);
      else clearTranscriptWatchdog(sessionId);
    } else {
      // Any frame is proof of life — restart the inactivity window so a
      // healthy large transcript is never mislabeled a timeout.
      touchTranscriptWatchdog(sessionId);
    }
  }

  const viewer = get().transcriptViewer;
  // Not the conversation currently displayed — a superseded fetch, a fetch
  // whose viewer the user has since CLOSED, or a malformed frame with no
  // sessionId. Swallow it here rather than falling through to the
  // live-session switch, but don't touch visible state. This is what makes
  // "keep intercepting after close" inert instead of merely quiet.
  if (!sessionId || viewer.conversationId !== sessionId) return;

  if (msg.type === 'history_replay_start') {
    set({ transcriptViewer: { ...viewer, status: 'loading', messages: [], error: null } });
    return;
  }
  if (msg.type === 'history_replay_end') {
    set({ transcriptViewer: { ...viewer, status: 'ready' } });
    return;
  }
  // msg.type === 'message' — reuse the same pure parser live messages use.
  // receivingHistoryReplay=true applies the same dedup-against-cache logic a
  // live replay gets; activeSessionId is irrelevant here (unused by the
  // parser) so null is passed.
  const result = sharedMessageHandler(msg, null, true, viewer.messages);
  if (!result.shouldDispatch) return;
  set({
    transcriptViewer: {
      ...viewer,
      messages: [...viewer.messages, result.chatMessage],
    },
  });
}

// ---------------------------------------------------------------------------
// Permission boundary message splitting (#554)
// ---------------------------------------------------------------------------
const _postPermissionSplits = new Set<string>();
const _deltaIdRemaps = new Map<string, string>();

export function clearPermissionSplits(): void {
  _postPermissionSplits.clear();
  _deltaIdRemaps.clear();
}

// ---------------------------------------------------------------------------
// Terminal write batching
// ---------------------------------------------------------------------------
let _pendingTerminalWrites = '';
let _terminalWriteTimer: ReturnType<typeof setTimeout> | null = null;

export function flushTerminalWrites(): void {
  _terminalWriteTimer = null;
  if (_pendingTerminalWrites.length === 0) return;
  const data = _pendingTerminalWrites;
  _pendingTerminalWrites = '';
  const cb = getStore().getState()._terminalWriteCallback;
  if (cb) cb(data);
}

export function appendPendingTerminalWrite(data: string): void {
  _pendingTerminalWrites += data;
  if (!_terminalWriteTimer) {
    _terminalWriteTimer = setTimeout(flushTerminalWrites, 50);
  }
}

export function clearTerminalWriteBatching(): void {
  if (_terminalWriteTimer) {
    clearTimeout(_terminalWriteTimer);
    _terminalWriteTimer = null;
  }
  _pendingTerminalWrites = '';
}

// ---------------------------------------------------------------------------
// Client-side heartbeat + handshake timeout
// ---------------------------------------------------------------------------
// #6035: the heartbeat ping loop, the pong-timeout reaper, the handshake-window
// timer, and the pong RTT measurement now live in the shared
// `createHeartbeatController` (store-core/connection-runtime), lifted from the
// byte-identical copy this file shared with the app's message-handler.ts. The
// dashboard injects only the genuinely platform-specific effects: its `wsSend`
// (E2E envelope), the quality-write sink (`getStore().setState`), the owned
// `_rttSmoother` (also read by the delta-flusher), and the latency-log hook
// that gates on the shared `_lastLatencyLogAt` throttle cursor.
//
// `_rttSmoother` stays declared here (not inside the controller) because the
// delta-flusher reads `_rttSmoother.value` for its adaptive interval (#5556).
const _rttSmoother = new RttSmoother();

// #5515 (epic #5514): latency instrumentation. `_deltaServerTs` records the
// server-stamped serverTs (and local recv time) of the OLDEST un-rendered
// delta per messageId; on flush we measure serverTs→render (token-to-render)
// and recv→render (client render cost) into the rolling p50/p95 buffers. See
// store-core/latency-stats for the clock discipline. Dev-only console readout,
// throttled so a streaming turn can't spam the log. `_lastLatencyLogAt` is the
// shared throttle cursor for BOTH the pong-split log (in the controller's
// onLatencyLog hook below) and recordLatencySamples (the delta path).
const _deltaServerTs = new Map<string, { serverTs: number; recvAt: number }>();
const _tokenToRender = new RollingPercentiles(200);
const _clientRender = new RollingPercentiles(200);
let _lastLatencyLogAt = 0;

const _heartbeat = createHeartbeatController({
  wsSend,
  rttSmoother: _rttSmoother,
  onPongQuality: (latencyMs, quality) => {
    getStore().setState({ latencyMs, connectionQuality: quality });
  },
  // The dashboard runs in the browser where WebSocket.OPEN === 1.
  openReadyState: WebSocket.OPEN,
  onLatencyLog: (line, pongRecvAt) => {
    if (pongRecvAt - _lastLatencyLogAt >= LATENCY_LOG_INTERVAL_MS) {
      _lastLatencyLogAt = pongRecvAt;
      console.log(line);
    }
  },
});

export const HEARTBEAT_INTERVAL_MS = SC_HEARTBEAT_INTERVAL_MS;
// #5721 (item 2) — client-side handshake timeout budget (re-exported from
// store-core so connection.ts and the tests can read it). The heartbeat does
// NOT start until `auth_ok` is processed, so the handshake window had no
// liveness coverage before this timer; it hands off to the reconnect ladder
// ("Handshake failed — reconnecting") instead of a silent stall.
export const HANDSHAKE_TIMEOUT_MS = SC_HANDSHAKE_TIMEOUT_MS;
const LATENCY_LOG_INTERVAL_MS = SC_LATENCY_LOG_INTERVAL_MS;

export function stopHeartbeat(): void {
  _heartbeat.stopHeartbeat();
}

export function startHeartbeat(socket: WebSocket): void {
  _heartbeat.startHeartbeat(socket);
}

export function armHandshakeTimer(onTimeout: () => void): void {
  _heartbeat.armHandshakeTimer(onTimeout);
}

export function clearHandshakeTimer(): void {
  _heartbeat.clearHandshakeTimer();
}

function _onPong(serverTs?: number): void {
  _heartbeat.handlePong(serverTs);
}

// ---------------------------------------------------------------------------
// Delta batching
// ---------------------------------------------------------------------------
// #5556 (epic #5514): the accumulator map + coalescing timer + adaptive window
// now live inside the shared `createDeltaFlusher`, sized off `_rttSmoother`. The
// dashboard supplies `applyDeltaBatch` — its store mutation, which (unlike the
// app) keeps a flat-`messages` fallback. The hot path writes into
// `deltaFlusher.pendingDeltas`; teardown goes through `deltaFlusher.clear()`.
const deltaFlusher: DeltaFlusher = createDeltaFlusher({
  getEwmaRtt: () => _rttSmoother.value,
  applyDeltas: applyDeltaBatch,
});
const pendingDeltas = deltaFlusher.pendingDeltas;

// #5516 (epic #5514): adaptive delta-flush interval (was a fixed 100ms).
// Production adapts to the current EWMA RTT via `resolveDeltaFlushMs`
// (16-33ms cheap → 100ms poor). Tests pin it with
// `setDeltaFlushIntervalOverride(N)`; `null` restores adaptive behavior.
// #5556: delegates to the flusher's own override.
export function setDeltaFlushIntervalOverride(ms: number | null): void {
  deltaFlusher.setIntervalOverride(ms);
}

// #5556: the store-mutation half of the old `flushPendingDeltas`. The shared
// flusher owns the accumulator/timer, snapshots+clears `pendingDeltas`, then
// hands us the batch. Dashboard-side this writes session state AND a flat-
// `messages` fallback (the app has only the former).
function applyDeltaBatch(updates: Map<string, { sessionId: string | null; delta: string }>): void {
  const state = getStore().getState();

  const bySession = new Map<string | null, Map<string, string>>();
  for (const [msgId, { sessionId, delta }] of updates) {
    if (!bySession.has(sessionId)) bySession.set(sessionId, new Map());
    bySession.get(sessionId)!.set(msgId, delta);
  }

  let newSessionStates = { ...state.sessionStates };
  let flatUpdated = false;

  for (const [sessionId, deltas] of bySession) {
    if (sessionId && newSessionStates[sessionId]) {
      const sessionState = newSessionStates[sessionId];
      const matched = new Set<string>();
      // Type guard: never apply deltas to non-response messages, even if id
      // matches. Defense against future server regressions that reintroduce
      // id collisions across tool_start and stream_start.
      const updatedMessages = sessionState.messages.map((m) => {
        const d = deltas.get(m.id);
        if (d && m.type === 'response') {
          matched.add(m.id);
          return { ...m, content: m.content + d };
        }
        return m;
      });
      // Safety net: create response messages for orphaned deltas (#2611,
      // canonical helper extracted in #3176).
      const finalMessages = updatedMessages;
      applyOrphanDeltas(finalMessages, deltas, matched, _deltaIdRemaps);
      newSessionStates = {
        ...newSessionStates,
        [sessionId]: { ...sessionState, messages: finalMessages },
      };
      if (sessionId === state.activeSessionId) {
        getStore().setState({ sessionStates: newSessionStates, messages: finalMessages });
        flatUpdated = true;
      }
    } else {
      getStore().setState((s) => {
        const matched2 = new Set<string>();
        const updated = s.messages.map((m) => {
          const d = deltas.get(m.id);
          if (d && m.type === 'response') {
            matched2.add(m.id);
            return { ...m, content: m.content + d };
          }
          return m;
        });
        // Safety net: create response messages for orphaned deltas (#2611,
        // canonical helper extracted in #3176).
        applyOrphanDeltas(updated, deltas, matched2, _deltaIdRemaps);
        return { messages: updated };
      });
      flatUpdated = true;
    }
  }

  if (!flatUpdated) {
    getStore().setState({ sessionStates: newSessionStates });
  }

  // #5515 (epic #5514): the store writes above are the render trigger; sample
  // latency for the ids we just flushed. See store-core/latency-stats for the
  // clock discipline (serverTs→render is approximate/wall-clock; recv→render is
  // the skew-free client render cost).
  recordLatencySamples(updates.keys());
}

// #5515: measure token-to-render for the flushed message ids into the rolling
// p50/p95 buffers and emit a throttled dev log. Each id's stamp is consumed
// once so the next flush window restamps.
function recordLatencySamples(messageIds: Iterable<string>): void {
  const now = Date.now();
  let sampled = false;
  for (const id of messageIds) {
    const stamp = _deltaServerTs.get(id);
    if (!stamp) continue;
    _deltaServerTs.delete(id);
    _tokenToRender.add(now - stamp.serverTs);
    _clientRender.add(now - stamp.recvAt);
    sampled = true;
  }
  if (!sampled) return;
  if (now - _lastLatencyLogAt < LATENCY_LOG_INTERVAL_MS) return;
  _lastLatencyLogAt = now;
  const ttr = _tokenToRender.summary();
  const cr = _clientRender.summary();
  console.log(
    `[latency] token→render(~approx, wall-clock) n=${ttr.count} p50=${ttr.p50}ms p95=${ttr.p95}ms | ` +
    `client-render n=${cr.count} p50=${cr.p50}ms p95=${cr.p95}ms`
  );
}

export function clearDeltaBuffers(): void {
  // #5556: the flusher cancels its timer and drops the accumulator (teardown,
  // not flush — these deltas belong to a connection that's going away).
  deltaFlusher.clear();
  // #5515: drop un-flushed latency stamps so they can't survive a reset.
  _deltaServerTs.clear();
}

// ---------------------------------------------------------------------------
// Message queue: buffer messages while disconnected, drain on reconnect
// ---------------------------------------------------------------------------
const QUEUE_TTLS: Record<string, number> = {
  input: 60_000,
  permission_response: 300_000,
  user_question_response: 60_000,
};
const QUEUE_MAX_SIZE = 10;
const QUEUE_EXCLUDED = new Set(['set_model', 'set_permission_mode', 'mode', 'resize']);

/**
 * #4148: server error codes whose envelopes are NON-fatal even when the
 * server forgot to set `fatal: false`. Routed to severity='warning'
 * (yellow toast) instead of the destructive red error treatment.
 * Hoisted to module scope so the 'error' case doesn't reallocate the
 * Set every message.
 */
const NON_FATAL_ERROR_CODES = new Set(['MAX_TOOL_ROUNDS_REACHED']);
const messageQueue: QueuedMessage[] = [];

export function enqueueMessage(type: string, payload: unknown): 'queued' | false {
  if (QUEUE_EXCLUDED.has(type)) return false;
  const maxAge = QUEUE_TTLS[type];
  if (!maxAge) return false;
  if (messageQueue.length >= QUEUE_MAX_SIZE) return false;
  messageQueue.push({ type, payload, queuedAt: Date.now(), maxAge });
  console.log(`[queue] Queued ${type} (${messageQueue.length}/${QUEUE_MAX_SIZE})`);
  return 'queued';
}

export function drainMessageQueue(socket: WebSocket): void {
  if (messageQueue.length === 0) return;
  const now = Date.now();
  const valid = messageQueue.filter((m) => now - m.queuedAt < m.maxAge && !isCancelledInput(m));
  messageQueue.length = 0;
  if (valid.length === 0) return;
  console.log(`[queue] Draining ${valid.length} queued message(s)`);
  for (const m of valid) {
    try {
      wsSend(socket, m.payload as Record<string, unknown>);
    } catch (err) {
      console.warn(`[queue] Failed to send queued ${m.type}:`, err);
    }
  }
}

/** #9955: the clientMessageId an `input` frame carries, if any. */
function inputFrameId(m: QueuedMessage): string | null {
  if (m.type !== 'input') return null;
  const id = (m.payload as { clientMessageId?: unknown } | null)?.clientMessageId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * #9955: true when the person cancelled this buffered input (its delivery record says
 * `cancelled`). A drain must never send it: the daemon would queue a message the page
 * already removed.
 */
function isCancelledInput(m: QueuedMessage): boolean {
  const id = inputFrameId(m);
  if (id === null) return false;
  const states = _store?.getState().sessionStates ?? {};
  return Object.values(states).some((ss) => ss?.inputDeliveries?.[id]?.status === 'cancelled');
}

/**
 * #9955: take the offline-buffered `input` frame for `clientMessageId` out of the buffer.
 * True when one was removed: the daemon never saw that message, so cancelling it is
 * purely local (no `cancel_queued` is needed and none of the daemon's snapshots speak
 * for it).
 */
export function removeBufferedInput(clientMessageId: string): boolean {
  const buf = messageQueue;
  const before = buf.length;
  const kept = buf.filter((m) => inputFrameId(m) !== clientMessageId);
  if (kept.length === before) return false;
  buf.length = 0;
  buf.push(...kept);
  return true;
}

export function clearMessageQueue(): void {
  messageQueue.length = 0;
}

/** @internal Exposed for testing only */
export const _testQueueInternals = {
  getQueue: () => messageQueue,
  enqueue: enqueueMessage,
  drain: drainMessageQueue,
  clear: () => { messageQueue.length = 0; },
};

// ---------------------------------------------------------------------------
// Session update helpers
// ---------------------------------------------------------------------------

/**
 * Update any session's state by ID. Syncs to flat state only when the target
 * session is the currently active session (so UI reads remain correct).
 */
export function updateSession(sessionId: string, updater: (session: SessionState) => Partial<SessionState>): void {
  const state = getStore().getState();
  if (!state.sessionStates[sessionId]) return;

  const current = state.sessionStates[sessionId];
  const patch = updater(current);
  if (Object.keys(patch).length === 0) return;
  // #7519 — the ONE funnel every session-messages write goes through, including
  // the shared dispatch table's (it reaches here via the store adapter). Hooking
  // the funnel rather than the ~dozen append sites is the same reasoning
  // `RebuildBaseline` states for re-deriving the cut instead of being notified
  // of a shrink: a hook wired per call site is correct only for the ones someone
  // remembered, and the next handler lands silently. Costs one Map lookup for a
  // session with no replay window open, which is nearly always.
  if (patch.messages) noteReplayMessagesUpdate(sessionId, current.messages, patch.messages);
  const updated = { ...current, ...patch };
  // React can observe busy → busy when an interruption, idle and the next
  // start arrive together. Use frame order, even for identical timestamps.
  // Only a new busy edge resets a Stop, never another busy ping or a replayed result.
  if (patch.lastTurnStoppedAt != null || patch.stoppedAt != null) {
    updated.notificationTurn = { stopped: true };
  } else if (current.isIdle !== false && updated.isIdle === false) {
    updated.notificationTurn = { stopped: false };
  }
  const newSessionStates = { ...state.sessionStates, [sessionId]: updated };

  if (sessionId === state.activeSessionId) {
    const flatPatch: Record<string, unknown> = { sessionStates: newSessionStates };
    // #7555 — ONE roster, shared with the three sites that RESET this mirror
    // (`forgetSession`, `_resetSessionMemory`, `auth_ok`'s non-reconnect
    // branch). This was ten hand-written `if ('x' in patch)` lines and the
    // resets carried none of them, so every field here survived a server switch
    // and described a session that no longer existed. #7550 converged exactly
    // one of the ten, at the consumer; the roster is the durable repair.
    for (const field of UPDATE_SESSION_MIRRORED_FIELDS) {
      if (field in patch) flatPatch[field] = patch[field];
    }
    getStore().setState(flatPatch);
  } else {
    getStore().setState({ sessionStates: newSessionStates });
  }
}

/** Helper to update the active session's state and sync to flat state */
export function updateActiveSession(updater: (session: SessionState) => Partial<SessionState>): void {
  const state = getStore().getState();
  const activeId = state.activeSessionId;
  if (activeId) updateSession(activeId, updater);
}

// ---------------------------------------------------------------------------
// Shared dispatch table (epic #5556, sub-item 3)
//
// Pure-delegation message cases that were byte-identical with the app's
// handler are owned by the store-core table. `handleMessage` runs the table
// first; a miss falls through to the HANDLERS map + switch below, so the
// remaining (and genuinely divergent) cases stay exactly where they were.
// ---------------------------------------------------------------------------

const _dispatchAdapter: ClientStoreAdapter<SessionState> = {
  getActiveSessionId: () => getStore().getState().activeSessionId,
  hasSession: (id) => !!getStore().getState().sessionStates[id],
  updateSession: (id, updater) => updateSession(id, updater),
  setState: (patch) => getStore().setState(patch as Partial<ConnectionState>),
  // #5556 slice 4 — functional flat-state update for the web-task upsert cases.
  // Mirrors the prior inline `set((state) => …)` exactly (Zustand merges the
  // returned partial). The loose record in/out is cast to the store's
  // ConnectionState shape, same as `setState` above.
  updateState: (updater) =>
    getStore().setState((state) =>
      updater(state as unknown as Record<string, unknown>) as Partial<ConnectionState>,
    ),
  addMessage: (m) => getStore().getState().addMessage(m),
  // #6449 slice 1 — terminal-mirror cases (raw/raw_background/terminal_output)
  // migrated to the shared dispatch table. The dashboard writes only the
  // connection store (no secondary terminal store, unlike the app).
  appendTerminalData: (data) => getStore().getState().appendTerminalData(data),
  // #5618 — budget_warning (and future notice types) surface a transient alert
  // via the dashboard's alert adapter.
  alert: (title, message) => _adapters.alert.alert(title, message),
  getSessions: () => getStore().getState().sessions,
  // #5618 Batch 6 — checkpoint_created reads the prior flat list to append.
  // The dashboard omits syncSecondaryCheckpoints (no secondary checkpoint store).
  getCheckpoints: () => getStore().getState().checkpoints,
  // #5618 — checkpoint_restored auto-switches. The dashboard has no
  // serverNotify/haptic concepts, so it passes none of the app's notify options
  // (the app supplies those via its own impl); it does pass #7475's `allowUnlisted`.
  // #7475 — the ONE explicit opt-out from switchSession's membership check. The
  // server has just created this session at the restored checkpoint and re-homed
  // this client onto it; `session_list` follows. Applying the default check here
  // would refuse every restore, so the restore path states its exemption rather
  // than inheriting one.
  switchToRestoredSession: (sessionId) =>
    void getStore().getState().switchSession(sessionId, { allowUnlisted: true }),
  // #5618 — search_results staleness gate reads the live flat searchQuery.
  getSearchQuery: () => getStore().getState().searchQuery,
  // #5618 — user_question raises a background-session notification via the
  // dashboard's own helper (dedup by (sessionId, eventType); no push store).
  pushSessionNotification: (sessionId, eventType, message) =>
    pushSessionNotification(sessionId, eventType, message),
  // #5618 — generic no-session fallback: mirror a session-targeted patch into FLAT
  // state (the dashboard UI reads flat streamingMessageId/isIdle/permissionMode; the
  // app omits this hook). Used by agent_idle and permission_mode_changed.
  applyNoSessionFallback: (patch) => getStore().setState(patch as Partial<ConnectionState>),
  // #5618 Batch 3 — error-sink for session_restore_failed / session_persist_failed.
  // The dashboard's connection-store addServerError builds its own envelope
  // (category 'general', id 'info', ring-capped serverErrors) from the message;
  // it ignores the structured opts (its prior behaviour took only the string).
  addServerError: (message) => getStore().getState().addServerError(message),
  // #5618 Batch 3 — session_stopped's info toast (#4878). The app omits this hook.
  addInfoNotification: (message) => getStore().getState().addInfoNotification(message),
  // #5618 Batch 4 — multi-client accessors for primary_changed / session_role /
  // client_focus_changed. The dashboard keeps presence state flat (the app uses
  // a dedicated useMultiClientStore); these accessors hide that divergence. The
  // dashboard has no secondary presence store, so it OMITS setPrimaryClientId.
  getMyClientId: () => getStore().getState().myClientId,
  getFollowMode: () => getStore().getState().followMode,
  // #7475 — follow-mode rides the DEFAULT (membership-checked) door. The shared
  // `dispatchClientFocusChanged` gates on `adapter.hasSession()`, which this
  // client backs with `sessionStates` — a map that outlives the session — so
  // follow-mode looked guarded while still being able to walk onto a session
  // this client no longer has a tab for.
  // #8875 — `allowStarting`: a peer already focused it, so follow-mode mirrors
  // that rather than being refused by the operator-door starting check.
  switchSession: (sessionId) => void getStore().getState().switchSession(sessionId, { allowStarting: true }),
  // #7728 — the dashboard-only `extendModelsPatch` hook is gone: the provider
  // tag is now part of the SHARED `modelsByProvider` write, so both clients key
  // rosters by provider instead of one of them tracking a tag the other ignored.
  // The dashboard still omits setCostUpdate (cost_update's flat/cost-store
  // mirror is app-only).
  // #5618 Batch 5b — repoint the localStorage server-registry entry after a
  // quick-tunnel rotation (tunnel_url_changed / auth_bootstrap). Consults
  // previousUrl to match the right entry (the app ignores it).
  applyRotatedTunnelUrl: (url, previousUrl) => {
    applyRotatedTunnelUrlDashboard(getStore().getState, url, previousUrl);
  },
  // #8151 (C3) — the server's resolved default provider (e.g. a Docker
  // image's ENV CHROXY_PROVIDER=claude-sdk) overrides the baked-in
  // DEFAULT_PROVIDER fallback (@chroxy/protocol) for the New Session picker's
  // initial selection — but ONLY when the user has not already made an
  // explicit choice (setDefaultProvider's persisted localStorage key). An
  // explicit choice must always win, and this is an in-memory-only apply:
  // it deliberately does NOT call setDefaultProvider / write localStorage,
  // since a server-supplied default is not the user's own choice and must
  // not stick if they later connect to a server with a different default.
  //
  // #8265: the daemon's value is always RECORDED (`serverDefaultProvider`, so
  // Settings can offer "Server default" and clearing an override has
  // something to fall back to). Whether it APPLIES is decided by the store's
  // own `defaultProviderSource`, the one classification migrateSessionDefaults
  // made — not by re-reading storage, where a legacy key whose removal failed
  // to write would still be present and would read as an override.
  applyServerDefaultProvider: (name) => {
    const userOverride = (getStore().getState() as ConnectionState).defaultProviderSource === 'user';
    getStore().setState((userOverride
      ? { serverDefaultProvider: name }
      : { serverDefaultProvider: name, defaultProvider: name, defaultProviderSource: 'server' }) as Partial<ConnectionState>);
  },
};

const _dispatchTable = createDispatchTable<SessionState>();

// ---------------------------------------------------------------------------
// Session notification helper
// ---------------------------------------------------------------------------

/**
 * Push a notification for a background session event.
 * Deduplicates by (sessionId, eventType) — replaces existing rather than stacking.
 */
function pushSessionNotification(
  sessionId: string,
  eventType: SessionNotification['eventType'],
  message: string,
  requestId?: string,
  extra?: { interrupted?: boolean },
): void {
  const state = getStore().getState();
  if (sessionId === state.activeSessionId) return;
  const sessionInfo = state.sessions.find((s) => s.sessionId === sessionId);
  const sessionName = sessionInfo?.name || sessionId;
  const notification: SessionNotification = {
    id: `${sessionId}-${eventType}-${Date.now()}`,
    sessionId,
    sessionName,
    eventType,
    message,
    timestamp: Date.now(),
    ...(requestId ? { requestId } : {}),
    ...(extra?.interrupted ? { interrupted: true } : {}),
  };
  getStore().setState((s) => {
    const filtered = s.sessionNotifications.filter(
      (n) => !(n.sessionId === sessionId && n.eventType === eventType),
    );
    return { sessionNotifications: [...filtered, notification] };
  });
}

// ---------------------------------------------------------------------------
// Connection persistence helpers — delegated to @chroxy/store-core adapter
// ---------------------------------------------------------------------------

export function saveConnection(url: string, token: string): void {
  _storage.saveConnection(url, token)
}

export function loadConnection(): { url: string; token: string } | null {
  return _storage.loadConnection() as { url: string; token: string } | null
}

/**
 * Wipe the persisted connection URL + token from localStorage.
 *
 * NOTE: Storage-only. This does NOT close the active WebSocket, reset in-memory
 * store state, or navigate the UI. Use the store-level `clearSavedConnection()`
 * for the full "forget this server" flow, or `disconnect()` to close the live
 * socket.
 */
export function clearSavedCredentials(): void {
  _storage.clearSavedCredentials()
}

/**
 * #5536 — verify the server's signed ephemeral exchange key against the pinned
 * (or pairing-time) E2E identity before keying off it. Shared by BOTH handshake
 * paths (eager auth_ok and discrete key_exchange_ok).
 *
 * The pinned identity lives on the ACTIVE registry entry (the dashboard's
 * per-server record). On REFUSE (server identity changed / MITM / pinned-but-
 * unsigned downgrade) it tears the socket down and writes a distinct, specific
 * error so the UI shows a "server identity changed" state — NOT a silent retry
 * loop. On CONNECT it pins the pairing-time identity onto the active entry on a
 * pin-on-first-use.
 *
 * @returns true to PROCEED with the handshake, false to ABORT (already refused).
 */
function verifyServerIdentityOrRefuse(
  ctx: ConnectionContext,
  exchangePublicKey: string,
  serverKeySig: string | null,
  // #5616 — identity-rotation continuity cert from the handshake (auth_ok /
  // key_exchange_ok). When the daemon rotated its identity, `newIdentityKey` is
  // its current key and `rotationCert` is the old-signed-new cert; a pinned
  // client whose pin no longer verifies chains forward instead of refusing.
  // Both null on un-rotated daemons / older servers (refusal path unchanged).
  newIdentityKey: string | null = null,
  rotationCert: string | null = null,
): boolean {
  const target = identityTargetFor(ctx);
  const decision = decideKeyPinWithPairingIdentity({
    ...target,
    exchangePublicKey,
    serverKeySig,
    newIdentityKey,
    rotationCert,
  });
  if (decision.action === 'refuse') {
    applyIdentityRefusal(ctx, decision.reason, decision.message);
    return false;
  }
  ctx.verifiedIdentityKey = effectiveConnectionIdentity(target, decision);
  setPendingPairingIdentityKey(null);
  return true;
}

/**
 * #5614/#5536 — apply the loud, terminal "server identity refused" effects.
 * Shared by the signature/unsigned mismatch path and the plaintext-downgrade
 * gate so both surface identically (no silent retry, no fall-through to an
 * unencrypted session). We do NOT remove the registry entry — the user re-pairs
 * to adopt the new identity (which overwrites the pin). userDisconnected stops
 * the auto-reconnect loop from immediately re-dialing a box we just refused.
 */
function applyIdentityRefusal(
  ctx: ConnectionContext,
  reason: string,
  message: string,
): void {
  console.error(`[crypto] Server identity verification failed (${reason}) — refusing connection`);
  try { ctx.socket.close(); } catch { /* already closing */ }
  getStore().setState({
    connectionPhase: 'disconnected',
    socket: null,
    connectionError: message,
    userDisconnected: true,
  });
  if (!ctx.silent) {
    _adapters.alert.alert('Server Identity Changed', message);
  }
  // Consume the pairing identity so a later dial doesn't reuse it.
  setPendingPairingIdentityKey(null);
}

/**
 * #5614 — the plaintext-downgrade gate, run at the TOP of the `auth_ok` handler
 * BEFORE the `encryption === 'required'` branch (where the pin check lives). If
 * this connection is pinned (committed pin or pairing-time identity) and the
 * server did not negotiate encryption, refuse — a MITM cannot otherwise be
 * stopped from forging a plaintext `auth_ok` that skips verification entirely.
 *
 * @returns true to PROCEED, false when the connection was refused (caller breaks).
 */
function enforceEncryptionGateOrRefuse(
  ctx: ConnectionContext,
  encryptionMode: string | null | undefined,
): boolean {
  const gate = decodeEncryptionGate({
    ...identityTargetFor(ctx),
    encryptionMode,
  });
  if (gate.action === 'refuse') {
    applyIdentityRefusal(ctx, gate.reason, gate.message);
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Map-based handler infrastructure
// ---------------------------------------------------------------------------

/**
 * Signature for a standalone message handler extracted from the switch statement.
 * Receives the raw message, store accessors, and the connection context.
 */
type MsgGet = () => ConnectionState;
type MsgSet = (s: Partial<ConnectionState> | ((state: ConnectionState) => Partial<ConnectionState>)) => void;
type Handler = (msg: Record<string, unknown>, get: MsgGet, set: MsgSet, ctx: ConnectionContext) => void;

// #9259 — `appendTerminalData` writes to the ACTIVE session's terminal whatever
// session the text belongs to, so the synthesized terminal text (stream deltas,
// the stream-end newline, the tool_start line, the tool_result preview) goes
// through here and is dropped when a session is on screen and the frame names
// a different one. A frame without a sessionId (or with an empty or non-string
// one) keeps its pre-multi-session meaning, the active session, exactly as the
// chat-side routing of the same frames resolves it. With no session active
// there is no session terminal to bleed into, so the flat-state write is kept.
// Same intent as terminal_output (dispatchTerminalOutput) and the `user_input`
// echo.
// #9262 — the frame's session (its sessionId, else the active one) is also
// dropped when it is claude-tui: its terminal is the live PTY mirror, and an
// injected line corrupts the TUI redraw. Same rule as the prompt and answer
// echoes in connection.ts.
function appendTerminalDataForSession(get: MsgGet, msg: Record<string, unknown>, data: string): void {
  const sessionId = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : null;
  const state = get();
  const activeId = state.activeSessionId;
  if (sessionId !== null && activeId !== null && sessionId !== activeId) return;
  if (isClaudeTuiSession(state.sessions, sessionId ?? activeId)) return;
  state.appendTerminalData(data);
}

// --- Extracted handler functions ---

function handlePong(msg: Record<string, unknown>, _get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  _onPong(typeof msg.serverTs === 'number' ? msg.serverTs : undefined);
}

// raw / raw_background / terminal_output — migrated to the shared dispatch table
// (#6449 slice 1; runDispatch handles them before the HANDLERS map, via the
// appendTerminalData adapter hook). terminal_output's active-session guard (drop
// a stale frame whose sessionId isn't the active session) now lives in
// dispatchTerminalOutput, byte-identical to the handler removed here.

// #5835 Phase 2: the server's authoritative live-PTY grid size for a session
// (sent on terminal_subscribe and on every primary-driven resize). Record it so
// the mirror renders at exactly this size, letterboxed. Same active-session +
// string-sessionId guard as terminal_output: the server only sends this for a
// session we're viewing, so an off-session/malformed frame is dropped.
function handleTerminalSize(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  // Positive integers only. The typeof check narrows for the setTerminalSize call
  // below; Number.isInteger then rejects NaN/Infinity/floats and > 0 keeps a
  // 0/negative grid out of term.resize. Matches the other numeric guards in this
  // file (the server sends sane clamped ints; defensive).
  if (typeof msg.cols !== 'number' || typeof msg.rows !== 'number') return;
  if (!Number.isInteger(msg.cols) || !Number.isInteger(msg.rows) || msg.cols <= 0 || msg.rows <= 0) return;
  if (typeof msg.sessionId !== 'string' || msg.sessionId !== get().activeSessionId) return;
  get().setTerminalSize(msg.sessionId, msg.cols, msg.rows);
}

function handleTokenRotated(msg: Record<string, unknown>, _get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  // Token parse shared via store-core (#5454); the URL-rewrite side effect
  // stays dashboard-specific.
  if (!credentialSettlements.get(_ctx)?.isSettled) return;
  const { token: newToken } = sharedTokenRotated(msg);
  if (newToken) {
    applySettledCredential(_ctx, credentialSettlements.get(_ctx)?.rotate(newToken) ?? null, true);
    console.log('[ws] Server token rotated — updating stored token');
    // The page URL's credential belongs to the daemon serving this page: a reload
    // and the "this machine" connection send it back to that origin. Only a
    // connection to that same endpoint (host, port and scheme of the page's own
    // origin, whether or not it is also a registry entry) updates it; any other
    // daemon's rotated token stays in that daemon's own records, updated above.
    if (isServingDaemonEndpoint(_ctx.url)) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('token', newToken);
        window.history.replaceState(null, '', url.toString());
      } catch { /* non-critical */ }
    }
  } else {
    console.log('[ws] Server token rotated — re-authentication required');
  }
}

/**
 * #5555 (sub-item 7) — repoint the active server-registry entry's `wsUrl` to a
 * rotated tunnel URL so the dashboard's reconnect path dials the new endpoint
 * instead of the dead one. localStorage-backed, so the fix survives a tab
 * refresh / process restart.
 *
 * Only mutates a NON-localhost registry entry (`activeServerId !== null`): the
 * same-origin "this machine" connection (`activeServerId === null`) dials
 * `window.location` and never the tunnel URL, so a rotation does not affect it.
 * The entry is updated only when its current `wsUrl` is a `wss://` URL — i.e. it
 * really is a tunnel endpoint, not a `ws://` LAN entry. When the server told us
 * the `previousUrl`, we additionally require the stored URL to match it, so we
 * never clobber an entry the operator pointed at a different host.
 *
 * @returns true when an entry was updated, false on a no-op.
 */
function applyRotatedTunnelUrlDashboard(
  get: MsgGet,
  newUrl: string,
  previousUrl: string | null,
): boolean {
  if (!newUrl || !/^wss:\/\//i.test(newUrl)) return false;
  const state = get();
  const activeServerId = state.activeServerId;
  if (!activeServerId) return false;
  const entry = state.serverRegistry.find((s) => s.id === activeServerId);
  if (!entry) return false;
  // Only repoint a tunnel (wss://) entry; never a ws:// LAN entry.
  if (!/^wss:\/\//i.test(entry.wsUrl)) return false;
  if (entry.wsUrl === newUrl) return false;
  // When the server told us the prior URL, require the stored URL to match it
  // so we don't repoint an entry the operator aimed at a different host.
  if (previousUrl && entry.wsUrl !== previousUrl) return false;
  try {
    state.updateServer(activeServerId, { wsUrl: newUrl });
    return true;
  } catch {
    // validateWsUrl rejected the new URL — leave the stored entry untouched.
    return false;
  }
}

// checkpoint_restored — migrated to the shared dispatch table (#5618; runDispatch).
// The auto-switch rides the required switchToRestoredSession adapter hook. Since
// #7475 the dashboard's impl passes `{ allowUnlisted: true }`: the restored
// session is created by the server and switched to BEFORE `session_list` reports
// it, so it is the one caller exempt from switchSession's membership check.

/**
 * Server emits pairing_refreshed whenever the pairing ID changes: after a
 * pairing ID is consumed, on periodic auto-rotation, or on an explicit
 * refresh() call (#2916). Increment the counter so App.tsx can auto-refresh
 * the QR code while the modal is open.
 */
function handlePairingRefreshed(_msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  set(state => ({ pairingRefreshedCount: (state.pairingRefreshedCount ?? 0) + 1 }));
}

/**
 * `file_list` (#6823) — the `@`-picker data source. Populates `filePickerFiles`
 * (project files) and `mcpResources` (resources from a BYOK session's connected
 * MCP servers). The shared `handleFileList` parser returns both arrays; element
 * shape is defensively re-mapped here to the concrete store types (older servers
 * omit `resources`, which parses to an empty array).
 */
function handleFileList(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const { files, resources } = sharedFileList(msg);
  // Surface a server-reported listing failure via the standard error toast
  // instead of silently rendering an empty picker (#6844 review note). The
  // (possibly empty) arrays still apply below so stale entries clear.
  if (typeof msg.error === 'string' && msg.error) get().addServerError(`File list failed: ${msg.error}`);
  const filePickerFiles: FilePickerItem[] = files
    .map((f) => f as Record<string, unknown>)
    .filter((f) => typeof f.path === 'string')
    .map((f) => ({
      path: f.path as string,
      type: 'file',
      size: typeof f.size === 'number' ? f.size : null,
    }));
  const mcpResources: MCPResourceItem[] = resources
    .map((r) => r as Record<string, unknown>)
    .filter((r) => typeof r.uri === 'string' && (r.uri as string).length > 0)
    .map((r) => ({
      uri: r.uri as string,
      name: typeof r.name === 'string' && r.name ? (r.name as string) : (r.uri as string),
      description: typeof r.description === 'string' ? (r.description as string) : undefined,
      mimeType: typeof r.mimeType === 'string' ? (r.mimeType as string) : undefined,
      server: typeof r.server === 'string' ? (r.server as string) : '',
    }));
  set({ filePickerFiles, mcpResources });
}

// web_feature_status + web_task_list migrated to the shared dispatch table
// (#5556 slice 2)

// conversations_list — migrated to the shared dispatch table (#5618; runDispatch).
// The dashboard has no conversationHistoryError / conversation-store mirror, so it
// omits the optional applyConversationsListExtras hook.

// #5618 — model_changed migrated to the shared store-core dispatch table
// (runDispatch handles it before the HANDLERS map / switch). Removed from here.
// The #5711 note (model_changed deliberately does NOT clear pending model-revert
// entries — server sends model_changed XOR error per requestId) still holds: the
// shared handler likewise only writes activeModel and never touches reverts.

// #7807 — thinking_level_changed migrated to the shared store-core dispatch
// table (runDispatch handles it before the HANDLERS map). Removed from here;
// the shared handleThinkingLevelChangedPatch does the same resolveSessionId +
// updateSession this used to do by hand, and the mobile app now gets it too.

// #3185: per-session promptEvaluator toggle changed. Update the
// `sessions` array entry for the affected session so the UI reflects
// the new toggle state immediately. Other clients on the same session
// receive the broadcast and stay in sync.
function handlePromptEvaluatorChanged(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const value = typeof msg.value === 'boolean' ? msg.value : null;
  if (value === null) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId) return;
  const sessions = get().sessions.map(s =>
    s.sessionId === targetId ? { ...s, promptEvaluator: value } : s,
  );
  _set({ sessions });
}

// #3805: per-session Chroxy context hint toggle changed. Mirrors
// handlePromptEvaluatorChanged — update the `sessions` array entry so
// every client bound to the session sees the new state immediately.
function handleChroxyContextHintChanged(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const value = typeof msg.value === 'boolean' ? msg.value : null;
  if (value === null) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId) return;
  const sessions = get().sessions.map(s =>
    s.sessionId === targetId ? { ...s, chroxyContextHint: value } : s,
  );
  _set({ sessions });
}

// #4660: server-broadcast confirmation that the per-session preamble
// landed (and what trimmed value it actually stored). Mirrors
// handleChroxyContextHintChanged — accept only string-typed payloads,
// fall back to no-op for malformed events instead of clobbering state.
function handleSessionPreambleChanged(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const value = typeof msg.value === 'string' ? msg.value : null;
  if (value === null) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId) return;
  const sessions = get().sessions.map(s =>
    s.sessionId === targetId ? { ...s, sessionPreamble: value } : s,
  );
  _set({ sessions });
}

// #3209: full skills list response. Replaces the cached list on the
// active (or message-targeted) session. Each entry carries `name`,
// `description`, `source`, `activation`, `active`. The dashboard
// SkillsPanel renders manual-skill toggles from this.
function handleSkillsList(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  if (!Array.isArray(msg.skills)) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  // Strip to the SessionSkillInfo shape — the server validates the
  // wire schema upstream, but a defensive copy keeps the store free
  // of any extra fields a future server might add.
  const skills = (msg.skills as Array<Record<string, unknown>>).map(s => {
    const source = s.source === 'global' || s.source === 'repo' ? s.source : undefined;
    const activation = s.activation === 'auto' || s.activation === 'manual' ? s.activation : undefined;
    const trustState = s.trustState === 'pending' || s.trustState === 'trusted' ? s.trustState : undefined;
    return {
      name: typeof s.name === 'string' ? s.name : '',
      description: typeof s.description === 'string' ? s.description : undefined,
      source: source as 'global' | 'repo' | undefined,
      activation: activation as 'auto' | 'manual' | undefined,
      active: typeof s.active === 'boolean' ? s.active : undefined,
      // #3205: optional audit metadata. The handler stays defensive
      // about types (older servers won't send these; future ones
      // might add fields the dashboard hasn't typed yet).
      version: typeof s.version === 'string' ? s.version : undefined,
      hashPrefix: typeof s.hashPrefix === 'string' ? s.hashPrefix : undefined,
      firstSeen: typeof s.firstSeen === 'string' ? s.firstSeen : undefined,
      lastVerified: typeof s.lastVerified === 'string' ? s.lastVerified : undefined,
      // #3298: community-skill trust fields. Only present on community skills;
      // absent (undefined) for global/repo skills.
      trustState: trustState as 'pending' | 'trusted' | undefined,
      communityAuthor: typeof s.communityAuthor === 'string' ? s.communityAuthor : undefined,
    };
  }).filter(s => s.name);
  updateSession(targetId, () => ({ skills }));
}

// #3205: skill content-hash mismatch event. The trust store detected
// that a skill's body changed since the recorded hash. Track the
// mismatched skill name on the affected session so the SkillsPanel
// can render a red-flag indicator. The wire payload also carries
// `oldHashPrefix` / `newHashPrefix` / `mode`, but the panel just
// needs the name list for the indicator UI.
function handleSkillChanged(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const skillName = typeof msg.skillName === 'string' ? msg.skillName : null;
  if (!skillName) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  updateSession(targetId, (state) => {
    const prev = Array.isArray(state.mismatchedSkillNames) ? state.mismatchedSkillNames : [];
    if (prev.includes(skillName)) return {};
    return { mismatchedSkillNames: [...prev, skillName] };
  });
}

// #3209: runtime manual-skill toggle broadcasts. Update the cached
// skills list for the affected session so the toggle UI re-renders.
// If we don't have a cached list yet (rare — list_skills hasn't been
// requested), the next list_skills response will be authoritative.
// #9826: drop one skill's refusal note. Returns a patch ({} when there is none
// to drop, so an ordinary toggle does not touch the field).
function withoutRefusedSkillToggle(state: SessionState, skillName: string): Partial<SessionState> {
  const refused = state.refusedSkillToggles;
  if (!refused || !(skillName in refused)) return {};
  const next = { ...refused };
  delete next[skillName];
  return { refusedSkillToggles: next };
}

function handleSkillActivated(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const skillName = typeof msg.skillName === 'string' ? msg.skillName : null;
  if (!skillName) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  dropPendingSkillToggles(skillName, targetId);
  updateSession(targetId, (state) => ({
    skills: (state.skills || []).map(s =>
      s.name === skillName ? { ...s, active: true } : s,
    ),
    ...withoutRefusedSkillToggle(state, skillName),
  }));
}

function handleSkillDeactivated(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const skillName = typeof msg.skillName === 'string' ? msg.skillName : null;
  if (!skillName) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  dropPendingSkillToggles(skillName, targetId);
  updateSession(targetId, (state) => ({
    skills: (state.skills || []).map(s =>
      s.name === skillName ? { ...s, active: false } : s,
    ),
    ...withoutRefusedSkillToggle(state, skillName),
  }));
}

// #3235: operator re-trusted a skill after a content-hash mismatch. The
// dashboard's job is to clear the SkillsPanel red-flag indicator (the
// `mismatchedSkillNames` entry from #3205) so the skill no longer
// appears as flagged. Pairs with `skill_changed` (the event that ADDED
// the name to that list).
function handleSkillTrustAccepted(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const skillName = typeof msg.skillName === 'string' ? msg.skillName : null;
  if (!skillName) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  updateSession(targetId, (state) => {
    const prev = Array.isArray(state.mismatchedSkillNames) ? state.mismatchedSkillNames : [];
    if (!prev.includes(skillName)) return {};
    return { mismatchedSkillNames: prev.filter((n) => n !== skillName) };
  });
}

// #3188: auto-evaluator rewrite broadcast (#3186 emit, #3208 schema).
// Push a `system` message into the targeted session's history with
// `evaluator` metadata so ChatView's renderMessage can render the
// rewrite-explanation banner. The system message is persisted in the
// per-session localStorage cache (`sessionMessagesKey` in
// packages/dashboard/src/store/persistence.ts), so reconnect/replay
// re-renders the banner from cache without re-firing the transient
// wire event. Dedup'd by `evaluatorIterationId`.
//
// Also clears any matching `pendingEvaluatorClarify` for the session: a
// rewrite verdict supersedes a stale clarify-pending entry the operator
// hadn't answered when the new round-trip kicked in.
function handleEvaluatorRewrite(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const evaluatorIterationId = typeof msg.evaluatorIterationId === 'string' ? msg.evaluatorIterationId : null;
  const originalDraft = typeof msg.originalDraft === 'string' ? msg.originalDraft : null;
  const rewritten = typeof msg.rewritten === 'string' ? msg.rewritten : null;
  if (!evaluatorIterationId || originalDraft === null || rewritten === null) return;
  const reasoning = typeof msg.reasoning === 'string' ? msg.reasoning : '';
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;

  const evaluatorMeta: EvaluatorRewriteMeta = {
    kind: 'rewrite',
    evaluatorIterationId,
    originalDraft,
    rewritten,
    reasoning,
  };

  updateSession(targetId, (state) => {
    // Dedup on `evaluatorIterationId` so a localStorage-cache replay
    // (or duplicate broadcast) doesn't double-insert the banner.
    const alreadyInserted = state.messages.some(
      (m) => m.type === 'system' && m.evaluator?.evaluatorIterationId === evaluatorIterationId,
    );
    if (alreadyInserted) {
      // Still clear any stale clarify-pending state — a new rewrite
      // verdict means the prior clarify question no longer applies.
      if (state.pendingEvaluatorClarify) return { pendingEvaluatorClarify: null };
      return {};
    }
    const systemMessage: ChatMessage = {
      id: `evaluator-rewrite-${evaluatorIterationId}`,
      type: 'system',
      content: 'Your message was rewritten to be clearer — see why',
      timestamp: Date.now(),
      evaluator: evaluatorMeta,
    };
    const patch: Partial<SessionState> = {
      messages: [...state.messages, systemMessage],
    };
    if (state.pendingEvaluatorClarify) {
      patch.pendingEvaluatorClarify = null;
    }
    return patch;
  });
}

// #3188: auto-evaluator clarify broadcast (#3186 emit, #3208 schema).
// Set `pendingEvaluatorClarify` on the targeted session so ChatView
// renders an inline prompt block showing the clarifying question + the
// `Iteration N/3` counter. Cleared on the next user_input echo for this
// session or when a follow-up rewrite verdict supersedes it.
//
// Transient — NOT persisted across reconnects. The server re-fires the
// event on the next user_input cycle, so a reconnect mid-clarify drops
// the inline prompt; the operator re-types and the next round-trip
// reproduces it. Dedup'd by `evaluatorIterationId` so a duplicate
// broadcast doesn't reset state to an older question.
function handleEvaluatorClarify(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const evaluatorIterationId = typeof msg.evaluatorIterationId === 'string' ? msg.evaluatorIterationId : null;
  const evaluatorIteration = typeof msg.evaluatorIteration === 'number' && Number.isInteger(msg.evaluatorIteration) && msg.evaluatorIteration >= 1
    ? msg.evaluatorIteration
    : null;
  const originalDraft = typeof msg.originalDraft === 'string' ? msg.originalDraft : null;
  const clarification = typeof msg.clarification === 'string' ? msg.clarification : null;
  if (!evaluatorIterationId || evaluatorIteration === null || originalDraft === null || clarification === null) return;
  const reasoning = typeof msg.reasoning === 'string' ? msg.reasoning : '';
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;

  const pending: PendingEvaluatorClarify = {
    ...(typeof msg.messageId === 'string' && msg.messageId ? { messageId: msg.messageId } : {}),
    ...(typeof msg.attempt === 'number' && Number.isSafeInteger(msg.attempt) && msg.attempt > 0 ? { attempt: msg.attempt } : {}),
    evaluatorIterationId,
    evaluatorIteration,
    originalDraft,
    clarification,
    reasoning,
  };

  updateSession(targetId, (state) => {
    // Dedup on `evaluatorIterationId` — a duplicate broadcast for the
    // same iteration must NOT clobber state (no-op).
    if (state.pendingEvaluatorClarify?.evaluatorIterationId === evaluatorIterationId) return {};
    return { pendingEvaluatorClarify: pending };
  });
}

// Missing identity or an evicted anchor cannot prove that the question was answered.
export function clarifyAnsweredInHistory(ss: SessionState): boolean {
  const pending = ss.pendingEvaluatorClarify;
  if (!pending?.messageId) return false;
  const held = ss.messages.findIndex((m) => m.type === 'user_input' && m.id === pending.messageId
    && (pending.attempt === undefined || m.attempt === pending.attempt));
  return held !== -1 && ss.messages.slice(held + 1).some(
    (m) => m.type === 'user_input' && !m.notSent && m.source !== 'daemon'
      && !isServerAssignedMessageId(m.id),
  );
}

// #3298: community skill is awaiting first-activation trust grant. Add
// an entry to `pendingCommunitySkills` on the active (or target) session
// so the SkillsPanel "Pending review" section renders a Trust button.
// Idempotent — duplicate events (e.g. two sessions loading the same
// community author) are collapsed so the list stays de-duped.
function handleSkillTrustRequest(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const skillName = typeof msg.skillName === 'string' ? msg.skillName : null;
  const author = typeof msg.author === 'string' ? msg.author : null;
  if (!skillName || !author) return;
  // #3310: capture optional description / path from the wire payload so
  // the SkillsPanel "Pending review" row can surface them for the operator.
  // Defensive typed — absent or non-string values become undefined so the
  // type matches PendingCommunitySkill's optional fields.
  const description = typeof msg.description === 'string' && msg.description ? msg.description : undefined;
  const path = typeof msg.path === 'string' && msg.path ? msg.path : undefined;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  updateSession(targetId, (state) => {
    const existing: PendingCommunitySkill[] = Array.isArray(state.pendingCommunitySkills)
      ? state.pendingCommunitySkills
      : [];
    if (existing.some(p => p.name === skillName && p.author === author)) return {};
    const entry: PendingCommunitySkill = { name: skillName, author };
    if (description !== undefined) entry.description = description;
    if (path !== undefined) entry.path = path;
    return { pendingCommunitySkills: [...existing, entry] };
  });
}

// #3298: community skill trust was granted (broadcast to all clients
// bound to the session). Remove the matching entry from
// `pendingCommunitySkills` so the "Pending review" row disappears. The
// server will also refresh skills_list to reflect the newly-trusted skill.
function handleSkillTrustGranted(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const skillName = typeof msg.skillName === 'string' ? msg.skillName : null;
  const author = typeof msg.author === 'string' ? msg.author : null;
  if (!skillName || !author) return;
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  updateSession(targetId, (state) => {
    const existing: PendingCommunitySkill[] = Array.isArray(state.pendingCommunitySkills)
      ? state.pendingCommunitySkills
      : [];
    return {
      pendingCommunitySkills: existing.filter(
        p => !(p.name === skillName && p.author === author),
      ),
    };
  });
}

// #3298: ack sent to the requesting client after a successful
// skill_trust_grant. The actual list update flows through
// skill_trust_granted (broadcast) and a subsequent skills_list refresh.
// #3588: clear the matching `pendingTrustGrants` entry so the
// SkillsPanel in-flight state (disabled Trust button + spinner) lifts.
// #3587: also consume the action-toast pending entry so the Map-based
// retry registry doesn't accumulate entries on the success path.
// Idempotent — if the broadcast clears the row before the ack arrives,
// the entry is already gone and this is a no-op.
function handleSkillTrustGrantOk(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const requestId = typeof msg.requestId === 'string' ? msg.requestId : null;
  if (!requestId) return;
  // #3587: consume the action-toast Map entry
  consumePendingTrustGrant(requestId);
  // #3588: clear per-session pendingTrustGrants list (SkillsPanel spinner)
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (!targetId || !get().sessionStates[targetId]) return;
  updateSession(targetId, (state) => {
    const existing = Array.isArray(state.pendingTrustGrants) ? state.pendingTrustGrants : [];
    const next = existing.filter(g => g.requestId !== requestId);
    if (next.length === existing.length) return {};
    return { pendingTrustGrants: next };
  });
}

// #3588: clear an in-flight `pendingTrustGrants` entry whose requestId
// matches the supplied error envelope. Searches every session's
// pendingTrustGrants list (the requestId is unique across sessions, but
// the error envelope may not always carry sessionId — we don't want a
// missing sessionId to leave the row stuck). Returns true when an entry
// was cleared so the caller can branch on it; otherwise the requestId
// belongs to some other handler's request and is ignored.
function clearPendingTrustGrantByRequestId(requestId: string, get: MsgGet): boolean {
  const sessionStates = get().sessionStates;
  let cleared = false;
  for (const sid of Object.keys(sessionStates)) {
    const ss = sessionStates[sid];
    if (!ss) continue;
    const existing = Array.isArray(ss.pendingTrustGrants) ? ss.pendingTrustGrants : [];
    const next = existing.filter(g => g.requestId !== requestId);
    if (next.length !== existing.length) {
      cleared = true;
      updateSession(sid, () => ({ pendingTrustGrants: next }));
    }
  }
  return cleared;
}

// permission_mode_changed — migrated to the shared dispatch table (#5618;
// runDispatch). The seeded-session path + the no-session FLAT fallback
// (set({ permissionMode })) are the shared dispatchPermissionModeChanged; the flat
// fallback is carried by the _dispatchAdapter.applyNoSessionFallback hook (the
// dashboard's UI reads flat permissionMode), and pendingPermissionConfirm is cleared
// via setState. The dashboard has no pending optimistic-revert tracker, so it omits
// the clearPendingPermissionModeRequests hook.

// available_permission_modes + session_updated migrated to the shared
// store-core dispatch table (#5556)

/**
 * #9649 — a coded `CONVERSATION_IN_USE` refusal. Returns true when handled (the
 * caller returns, no toast or alert); false to fall through to the generic path
 * (a conversation held by one of this daemon's own sessions, with no viewer open
 * on it — the sidebar already offers that session).
 */
function handleConversationInUse(msg: Record<string, unknown>, conversationId: string, get: MsgGet, set: MsgSet): boolean {
  const lowered = conversationId.toLowerCase();
  const text = typeof msg.message === 'string' && msg.message
    ? msg.message
    : 'This conversation is open in another app.';
  const viewer = get().transcriptViewer;
  if (viewer.conversationId && viewer.conversationId.toLowerCase() === lowered) {
    clearTakeoverTimer();
    set({ transcriptViewer: { ...viewer, takeoverPending: false, takeoverRefusal: text } });
    get().fetchConversationHistory();
    return true;
  }
  if (msg.inUseBy === 'chroxy') return false;
  // A viewer already open on a DIFFERENT conversation is not replaced (that would
  // drop its pending takeover): the refusal gets the generic handling instead.
  if (viewer.conversationId) return false;
  const listed = findConversation(get().conversationHistory, conversationId);
  get().requestConversationTranscript(
    listed?.conversationId ?? conversationId,
    listed?.cwd ?? undefined,
    listed?.provider ?? undefined,
  );
  const opened = get().transcriptViewer;
  set({ transcriptViewer: { ...opened, takeoverRefusal: text } });
  get().fetchConversationHistory();
  return true;
}

// #9740: record a refusal frame against the creates it can be about (see
// create-failure.ts for the rule). Never called for a client-side notice.
function noteCreateRefusal(get: MsgGet, set: MsgSet, msg: Record<string, unknown>, message: string, isError: boolean): void {
  const change = afterRefusalFrame(get(), msg, message, isError);
  if (change) set(change);
}

function handleSessionSwitched(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const switched = sharedSessionSwitched(msg);
  if (!switched) return;
  const { newSessionId: sessionId, conversationId: switchConvId } = switched;
  // #9649: the conversation the viewer shows is now a live session (its takeover,
  // or one started elsewhere), so the read-only view of it goes away whatever the
  // wait's state. Any other switch leaves the viewer alone.
  const viewerNow = get().transcriptViewer;
  if (
    viewerNow?.conversationId
    && switchConvId
    && viewerNow.conversationId.toLowerCase() === switchConvId.toLowerCase()
  ) {
    get().closeTranscriptViewer();
  }
  // #5553: a create-confirm may carry the resolved repo preset. When it carries
  // a SEED, stash it keyed by sessionId so App's create-confirm effect can stage
  // it EDITABLE into the new session's composer (never auto-sent — same path as
  // the #5547 summarize seed). The preamble is already folded server-side; only
  // the seed crosses into the composer.
  const presetRaw = (msg as { sessionPreset?: unknown }).sessionPreset;
  if (presetRaw && typeof presetRaw === 'object') {
    const seed = (presetRaw as { seed?: unknown }).seed;
    if (typeof seed === 'string' && seed.length > 0) {
      set({ pendingServerSeed: { ...get().pendingServerSeed, [sessionId]: seed } });
    }
  }
  // Per-id dedup runs on every history replay path (#2901), so we no longer
  // need a "pending-switch" hint to distinguish user-initiated session switches
  // from auth-triggered ones.
  // #8488 — reset the per-active-session panels only when this frame CHANGES the
  // active session. `switchSession` sets `activeSessionId` before it sends
  // `switch_session` (both branches) and has already reset the panels, so the
  // echo of the user's own switch arrives with an equal id and must not clear:
  // a `memory_read` / `query_permission_audit` fired right after the click may
  // already be answered. A server-started switch (create confirm, checkpoint
  // restore, the initial one after auth_ok) changes the id, so the old
  // session's panels are stale. Read before the `set` below overwrites it.
  const activeChanges = get().activeSessionId !== sessionId;
  set((state: ConnectionState) => {
    // Initialize session state if it doesn't exist
    const sessionStates = { ...state.sessionStates };
    if (!sessionStates[sessionId]) {
      sessionStates[sessionId] = createEmptySessionState();
    } else if (sessionStates[sessionId].tabIdleCheck) {
      // Opening the tab starts a normal foreground refresh. A check from
      // its last background visit must not settle against that refresh.
      sessionStates[sessionId] = { ...sessionStates[sessionId], tabIdleCheck: undefined };
    }
    // Update conversationId if provided
    if (switchConvId) {
      sessionStates[sessionId] = { ...sessionStates[sessionId], conversationId: switchConvId };
    }
    const ss = sessionStates[sessionId];
    return {
      // A create is confirmed only by its echoed request id and valid session id.
      // Publish alongside the active session, after its preset seed is available.
      ...(typeof msg.requestId === 'string' ? afterCreateConfirmed(state, msg.requestId, sessionId) : null),
      activeSessionId: sessionId,
      ...(activeChanges ? createEmptySessionPanels() : {}),
      sessionStates,
      // Sync flat state from the switched-to session
      messages: ss.messages,
      streamingMessageId: ss.streamingMessageId,
      claudeReady: ss.claudeReady,
      activeModel: ss.activeModel,
      permissionMode: ss.permissionMode,
      contextUsage: ss.contextUsage,
      contextOccupancy: ss.contextOccupancy,
      lastResultCost: ss.lastResultCost,
      lastResultDuration: ss.lastResultDuration,
      isIdle: ss.isIdle,
    };
  });
  // #6808 — a checkpoint restore parks "what this restore did" for the session it
  // opened. Show it now: that session's history is empty, so the server may send NO
  // replay (nothing would ever append it). It stays parked for the replay-end
  // re-append in case a full-history replay follows and wipes this.
  updateSession(sessionId, (ss) => {
    const withNotice = applyPendingRestoreNotice(sessionId, ss.messages);
    return withNotice ? { messages: withNotice as SessionState['messages'] } : {};
  });
  // Refresh slash commands (project commands may differ per session cwd)
  get().fetchSlashCommands();
  // Refresh agents (project agents may differ per session cwd)
  get().fetchCustomAgents();
}

function handleClaudeReady(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  // #5431: pass the wire message through — enriched ready carries
  // transcript-derived backgroundTasks / scheduledWakeup fields.
  const patch = sharedClaudeReady(msg);
  const targetId = resolveSessionId(msg, get().activeSessionId);
  if (targetId && get().sessionStates[targetId]) {
    updateSession(targetId, () => patch);
  } else {
    set(patch);
  }
  // Drain queued messages on reconnect
  const readySocket = get().socket;
  if (readySocket && readySocket.readyState === WebSocket.OPEN) {
    drainMessageQueue(readySocket);
  }
}

// #6861 — `#`-prefix quick-append ack. Append a system confirmation (or the
// error) to the active session transcript, naming the file it landed in.
// Byte-identical wording with the mobile app via formatMemoryAppendNotice.
function handleAppendMemoryResult(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const noticeMsg: ChatMessage = {
    id: nextMessageId('memory'),
    type: 'system',
    content: formatMemoryAppendNotice(sharedAppendMemoryResult(msg)),
    timestamp: Date.now(),
  };
  const activeId = get().activeSessionId;
  if (activeId && get().sessionStates[activeId]) {
    updateSession(activeId, (ss) => ({ messages: [...ss.messages, noticeMsg] }));
  } else {
    get().addMessage(noticeMsg);
  }
}

// agent_idle — migrated to the shared dispatch table (#5618; runDispatch handles
// it before this HANDLERS map). The seeded-session path is the shared
// dispatchAgentIdle; the dashboard's no-session FLAT fallback (its UI reads flat
// streamingMessageId/isIdle directly — App.tsx isStreaming — and sendInput writes
// flat 'pending', so without it an abnormal agent_idle leaves the stop button
// stuck) is preserved per-client via the _dispatchAdapter.applyAgentIdleFallback
// hook below.

// agent_busy migrated to the shared store-core dispatch table (#5556)

function handleStreamStart(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  // #6756 — a thinking stream_start opens a reasoning bubble on a distinct id.
  // Route to the thinking handler BEFORE the response-stream machinery (it does
  // NOT touch streamingMessageId — the turn's busy state stays owned by the
  // 'pending' sentinel / response stream).
  if (msg.thinking === true) {
    const thinkingTargetId = (msg.sessionId as string) || get().activeSessionId;
    if (thinkingTargetId && get().sessionStates[thinkingTargetId]) {
      updateSession(thinkingTargetId, (ss) => {
        const out = sharedThinkingStart(msg, get().activeSessionId, ss.messages);
        if (!out.isNewMessage || !out.newMessage) return {};
        return { messages: placeThinkingBubble(filterThinking(ss.messages), out.newMessage, out.precedes) };
      });
    }
    return;
  }
  const targetId = (msg.sessionId as string) || get().activeSessionId;
  if (targetId && get().sessionStates[targetId]) {
    updateSession(targetId, (ss) => {
      const out = sharedStreamStart(msg, get().activeSessionId, ss.messages);
      if (out.remap) {
        _deltaIdRemaps.set(out.remap.from, out.remap.to);
      }
      if (!out.isNewMessage) {
        // Reuse existing response message (reconnect replay dedup). #6302 — the
        // 'pending' sentinel is now adopted by a real stream id, so null the
        // faked-fresh-turn owner (owner is non-null only while 'pending').
        return { streamingMessageId: out.streamingMessageId, pendingClientMessageId: null };
      }
      return {
        streamingMessageId: out.streamingMessageId,
        // #6302 — real id adopts the turn; clear the faked-fresh-turn owner.
        pendingClientMessageId: null,
        messages: [...filterThinking(ss.messages), out.newMessage!],
      };
    });
  } else {
    set((state: ConnectionState) => {
      const out = sharedStreamStart(msg, get().activeSessionId, state.messages);
      if (out.remap) {
        _deltaIdRemaps.set(out.remap.from, out.remap.to);
      }
      if (!out.isNewMessage) {
        return { streamingMessageId: out.streamingMessageId };
      }
      return {
        streamingMessageId: out.streamingMessageId,
        messages: [...filterThinking(state.messages), out.newMessage!],
      };
    });
  }
}

function handleStreamDelta(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  // #6756 — a thinking stream_delta accumulates reasoning content onto the
  // thinking bubble (lazy-created if its stream_start was missed). Handled
  // separately from the response-stream coalescing hot path.
  if (msg.thinking === true) {
    const payload = sharedThinkingDelta(msg, get().activeSessionId);
    if (!payload) return;
    const thinkingTargetId = payload.sessionId;
    if (thinkingTargetId && get().sessionStates[thinkingTargetId]) {
      updateSession(thinkingTargetId, (ss) => {
        const next = payload.applyTo(ss.messages);
        return next === ss.messages ? {} : { messages: next };
      });
    }
    return;
  }
  // #5515 (epic #5514): record the server-stamped serverTs and local recv time
  // of the OLDEST un-rendered delta for this messageId so flushPendingDeltas
  // can measure token-to-render. First-write-wins until the next flush clears
  // it (mirrors the server's per-flush emit stamp).
  if (typeof msg.messageId === 'string') {
    const sTs = typeof msg.serverTs === 'number' ? msg.serverTs : null;
    if (sTs !== null && !_deltaServerTs.has(msg.messageId)) {
      _deltaServerTs.set(msg.messageId, { serverTs: sTs, recvAt: Date.now() });
    }
  }
  // #4981 — thin wrapper over `sharedStreamDelta`. The platform-neutral hot
  // path (post-permission split, single-hop defensive remap, post-tool
  // continuation split with the #4999/#5014 sentence gate and #4975 mid-word
  // peel, buffered append + 100ms flush) lives in store-core. The dashboard-
  // specific side effects stay here: the terminal-data write, the #4297
  // empty-response-slot reorder, and the flat-`messages` fallbacks (the app
  // has neither — see the StreamDeltaContext doc comment).
  sharedStreamDelta(msg, {
    activeSessionId: get().activeSessionId,
    pendingDeltas,
    deltaIdRemaps: _deltaIdRemaps,
    postPermissionSplits: _postPermissionSplits,

    getSessionMessages: (sessionId) =>
      sessionId && get().sessionStates[sessionId]
        ? get().sessionStates[sessionId]!.messages
        : null,
    getFlatMessages: () => get().messages,

    // Forward delta text to terminal view (synthesize raw output in CLI mode).
    // The shared fn already gates on `typeof msg.delta === 'string' && length`.
    appendTerminalDelta: (delta) => {
      appendTerminalDataForSession(get, msg, delta);
    },

    // #4297 — TUI fires stream_start at turn-start (#4010), creating an empty
    // response slot. Tool events that follow append AFTER the slot. If the
    // turn ends with a summary stream_delta, the text would otherwise
    // materialize at the early slot position — making claude's wrap-up appear
    // ABOVE the tool groups it summarized. On the first delta for an empty
    // response slot, move it to the current end of the messages array. We gate
    // on content === '' so a reconnect-replayed response (already populated)
    // is never shifted. The shared fn applies the not-split / not-remapped /
    // not-pending guard before calling this.
    reorderEmptyResponseSlot: (deltaId, capturedSessionId) => {
      const targetForReorder = (capturedSessionId && get().sessionStates[capturedSessionId])
        ? capturedSessionId
        : null;
      if (targetForReorder) {
        const moved = moveEmptyResponseSlotToEnd(get().sessionStates[targetForReorder]!.messages, deltaId);
        if (moved) updateSession(targetForReorder, () => ({ messages: moved }));
      } else {
        // Flat-messages fallback (pre-session bootstrap)
        const moved = moveEmptyResponseSlotToEnd(get().messages, deltaId);
        if (moved) set(() => ({ messages: moved }));
      }
    },

    // Append a fresh response slot + set streamingMessageId. A null target (or
    // a target without session state) routes to the flat-messages array —
    // mirroring the dashboard's original session-state-or-flat branches for
    // the permission split, defensive `-response` suffix, and `-cont-` split.
    appendResponseSlot: (targetSessionId, slot, opts) => {
      if (targetSessionId && get().sessionStates[targetSessionId]) {
        if (opts?.onlyIfAbsent
            && get().sessionStates[targetSessionId]!.messages.some((m) => m.id === slot.id)) {
          return;
        }
        updateSession(targetSessionId, (ss) => ({
          streamingMessageId: slot.id,
          messages: [...ss.messages, slot],
        }));
      } else {
        if (opts?.onlyIfAbsent && get().messages.some((m) => m.id === slot.id)) {
          return;
        }
        set((state: ConnectionState) => ({
          streamingMessageId: slot.id,
          messages: [...state.messages, slot],
        }));
      }
    },

    // Peel `count` trailing chars off the flushed content of the response slot
    // at `deltaId`. Null target routes to flat messages.
    peelSlotContent: (targetSessionId, deltaId, count) => {
      const updater = (ss: { messages: ChatMessage[] }) => ({
        messages: ss.messages.map((m) =>
          m.id === deltaId && m.type === 'response'
            ? { ...m, content: m.content.slice(0, m.content.length - count) }
            : m
        ),
      });
      if (targetSessionId && get().sessionStates[targetSessionId]) {
        updateSession(targetSessionId, updater);
      } else {
        set((s) => ({ messages: updater({ messages: s.messages }).messages }));
      }
    },

    // #5556 — arm the shared coalescing window (adaptive interval; was a fixed
    // 100ms). Memoized rows (step 1) make the tighter flush cheap: only the tail
    // re-renders. First-arm-wins inside the flusher.
    scheduleFlush: () => {
      deltaFlusher.schedule();
    },
  });
}

function handleStreamEnd(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  // #6756 — a thinking stream_end finalises the reasoning bubble's label
  // ("Thinking…" → "Thought") without touching the response stream state
  // (no delta flush, no streamingMessageId clear).
  if (msg.thinking === true) {
    const payload = sharedThinkingEnd(msg, get().activeSessionId);
    const thinkingTargetId = payload.sessionId;
    if (thinkingTargetId && get().sessionStates[thinkingTargetId]) {
      updateSession(thinkingTargetId, (ss) => {
        const next = payload.applyTo(ss.messages);
        return next === ss.messages ? {} : { messages: next };
      });
    }
    return;
  }
  // Flush any buffered deltas immediately before clearing streaming state
  deltaFlusher.flushNow();
  // Add newline separator after response ends for Output view readability
  appendTerminalDataForSession(get, msg, '\r\n');
  const out = sharedStreamEnd(msg, get().activeSessionId);
  // Clean up permission boundary split tracking. messageId is null for
  // malformed payloads (non-string msg.messageId) — skip cleanup in that case.
  if (out.messageId !== null) {
    _postPermissionSplits.delete(out.messageId);
    _deltaIdRemaps.delete(out.messageId);
  }
  const targetId = out.sessionId;
  if (targetId && get().sessionStates[targetId]) {
    // Force a new messages array reference so selectors detect the change,
    // even when flushPendingDeltas() was a no-op (timer already flushed).
    // #6756 — turn-boundary backstop: finalise any thinking bubble whose own
    // thinking stream_end was dropped so it can't be stuck on "Thinking…".
    updateSession(targetId, (ss) => ({
      streamingMessageId: null,
      messages: finalizeThinkingStreams([...ss.messages]),
    }));
  } else {
    set((s) => ({ streamingMessageId: null, messages: finalizeThinkingStreams([...s.messages]) }));
  }
}

function handleToolStart(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  // Forward tool invocation to terminal view (dashboard-only side effect).
  // Performed unconditionally and BEFORE sharedToolStart so a JSON.stringify
  // throw on a non-serialisable msg.input (circular ref) cannot suppress the
  // terminal preview write — matches the prior inline ordering.
  const toolName = typeof msg.tool === 'string' ? msg.tool : 'tool';
  appendTerminalDataForSession(get, msg, `\r\n\x1b[36m⏺ ${toolName}\x1b[0m\r\n`);
  const toolStartTargetId = typeof msg.sessionId === 'string' ? msg.sessionId : get().activeSessionId;
  const cached = (() => {
    const targetState = toolStartTargetId ? get().sessionStates[toolStartTargetId] : null;
    // #5555.4 — scope to the appended replay tail during a full rebuild (see
    // the `message` case for the rationale).
    return replayDedupCache(
      toolStartTargetId,
      targetState ? targetState.messages : get().messages,
    );
  })();
  // #4493 — per-session replay scoping. Dedup against the cached history
  // only when THIS message's session is currently replaying. #7477 — the
  // refcount, not the Set: see `isSessionReplaying`. The #2901 tool dedup is
  // exposed by the overlap window exactly as the `message` one is.
  const toolStartIsReplay = isSessionReplaying(toolStartTargetId);
  // #5555.3 — advance the cursor for replayed tool_start entries.
  if (toolStartIsReplay) recordHistorySeq(toolStartTargetId, (msg as { historySeq?: unknown }).historySeq);
  const result = sharedToolStart(msg, get().activeSessionId, toolStartIsReplay, cached);
  if (!result.shouldDispatch || !result.chatMessage) {
    // #8455: a replayed start for a card held without its input fills it in.
    const reconcile = result.reconcile;
    if (reconcile && result.sessionId && get().sessionStates[result.sessionId]) {
      updateSession(result.sessionId, (ss) => applyMessageReconcileToSession(ss, reconcile));
    }
    return;
  }
  const toolMsg = result.chatMessage;
  const targetId = result.sessionId;
  if (targetId && get().sessionStates[targetId]) {
    updateSession(targetId, (ss) => {
      const patch: Partial<SessionState> = {
        messages: [...ss.messages, toolMsg],
      };
      // If the turn opened with a tool (no preamble text → no stream_start
      // yet), streamingMessageId is still 'pending' from sendInput. The 5-
      // second safety timer in sendInput would clear it, hiding the stop
      // button for the rest of the tool execution. Bump it to the tool
      // bubble's id (already normalized by sharedToolStart — falls back to a
      // synthesized id when msg.messageId is missing) so the timer no-ops;
      // the next stream_start will overwrite with the response id.
      if (ss.streamingMessageId === 'pending') {
        patch.streamingMessageId = toolMsg.id;
        // #6302 — a tool-led turn just adopted the 'pending' sentinel with a real
        // id, so clear the faked-fresh-turn owner (it never queued).
        patch.pendingClientMessageId = null;
      }
      // #4308 — track the in-flight tool in activeTools[]. Same-reference
      // no-op (dedup by toolUseId) is honoured so a duplicate broadcast
      // doesn't churn state.
      const nextActiveTools = result.applyToActiveTools(ss.activeTools);
      if (nextActiveTools !== ss.activeTools) {
        patch.activeTools = nextActiveTools;
      }
      return patch;
    });
  } else {
    get().addMessage(toolMsg);
    // Same bump for the flat-state path (legacy / pre-session bootstrap).
    if (getStore().getState().streamingMessageId === 'pending') {
      getStore().setState({ streamingMessageId: toolMsg.id });
    }
  }
}

function handleToolInputDelta(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  // #4081: append the partialJson chunk to the matching tool_use
  // bubble's `toolInputPartial` accumulator. sharedToolInputDelta
  // validates the wire payload (toolUseId + partialJson string types),
  // resolves sessionId, and returns an `applyTo` that no-ops when no
  // matching tool_use is found (mirrors handleToolResult). Permission-
  // pending suppression lives on the server (#4080) — by the time a
  // delta reaches this handler the bubble is guaranteed to be the
  // live target.
  const result = sharedToolInputDelta(msg, get().activeSessionId);
  if (!result) return;
  const targetId = result.sessionId;
  if (targetId && get().sessionStates[targetId]) {
    updateSession(targetId, (ss: SessionState) => {
      const updated = result.applyTo(ss.messages);
      if (updated === ss.messages) return {};
      return { messages: updated };
    });
  } else {
    const updated = result.applyTo(get().messages);
    if (updated !== get().messages) {
      set({ messages: updated });
    }
  }
}

/**
 * #7314 — the structured input of a finished tool call, for follow mode. The
 * result frame's own input when it carries one (Claude SDK / CLI); else the
 * input the card was built with at `tool_start` (claude-tui, ACP, Codex,
 * Gemini); else what the card accumulated from `tool_input_delta` (BYOK and
 * Anthropic-compatible sessions, whose start and result frames carry none),
 * parsed here from the partial JSON text. `null` when none is a plain object.
 */
function toolInputForFollow(
  resultInput: unknown,
  card: { toolInput?: unknown; toolInputPartial?: string } | undefined,
): Record<string, unknown> | null {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  if (isObject(resultInput)) return resultInput;
  if (card && isObject(card.toolInput)) return card.toolInput;
  if (card && typeof card.toolInputPartial === 'string' && card.toolInputPartial) {
    try {
      const parsed: unknown = JSON.parse(card.toolInputPartial);
      if (isObject(parsed)) return parsed;
    } catch {
      // A truncated or incomplete accumulation names no file.
    }
  }
  return null;
}

function handleToolResult(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const result = sharedToolResult(msg, get().activeSessionId);
  if (!result) return;
  // Forward tool result to terminal view (dashboard-only side effect).
  // #5778: unwrap the result envelope first so the Output tab shows the
  // stdout/stderr text rather than the raw `{"stdout":...}` JSON.
  if (result.resultText) {
    const text = unwrapToolResultText(result.resultText);
    const preview = text.length > 500
      ? utf16Prefix(text, 500) + '...'
      : text;
    appendTerminalDataForSession(get, msg, `\x1b[2m${preview}\x1b[0m\r\n`);
  }
  const targetId = result.sessionId;
  // #7314 — IDE follow mode hears about a tool call ONLY here, once it has
  // finished: a call the person denied, one that failed (`isError`) or one cut
  // off by a stopped turn (`terminatedReason`) never moves the view, and a call
  // still waiting on a permission card has not reached this point. Never a
  // replayed result. A no-op unless something subscribed.
  if (
    hasToolCallListeners()
    && !isSessionReplaying(targetId)
    && msg.isError !== true
    && !wasTurnTerminated(msg.terminatedReason)
  ) {
    const card = targetId
      ? get().sessionStates[targetId]?.messages.find((m) => m.type === 'tool_use' && m.toolUseId === result.toolUseId)
      : undefined;
    const input = toolInputForFollow(msg.input, card);
    if (card?.tool && input) publishToolCall({ sessionId: targetId, toolUseId: result.toolUseId, tool: card.tool, input });
  }
  if (targetId && get().sessionStates[targetId]) {
    updateSession(targetId, (ss: SessionState) => {
      const updated = result.applyTo(ss.messages);
      // #4308 — drop the resolved entry from activeTools[]. Same-reference
      // no-op (tool not currently tracked) is honoured to skip the write.
      const nextActiveTools = result.applyToActiveTools(ss.activeTools);
      const patch: Partial<SessionState> = {};
      if (updated !== ss.messages) patch.messages = updated;
      if (nextActiveTools !== ss.activeTools) patch.activeTools = nextActiveTools;
      return patch;
    });
  } else {
    const updated = result.applyTo(get().messages);
    if (updated !== get().messages) {
      set({ messages: updated });
    }
  }
}

function handlePermissionRequest(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  // #5454: payload parse is shared via store-core (`handlePermissionRequest`)
  // — same handler the app uses. Dashboard-specific glue kept below:
  //   - flat-state fallbacks (`get().messages` / top-level `streamingMessageId`)
  //     for sessions not yet in `sessionStates`;
  //   - #2853 options trimming (allow/deny only — see comment below);
  //   - the simpler 4-arg `pushSessionNotification` (no input preview).
  const permPayload = sharedPermissionRequest(msg);
  // Skip malformed messages with missing/non-string requestId — matches the
  // app and the shared-handler contract. (Previously the dashboard would
  // insert a prompt with an `undefined` requestId and still run the stream
  // split; such a message is unanswerable, so drop it outright.)
  if (!permPayload.requestId) return;
  // #5693 containment: a permission MAPPED to a session must surface in THAT
  // session's transcript, never whatever tab is focused — and must not disturb
  // the focused tab's in-flight stream. Create the owning session's empty state
  // (tab-invisible — tabs come from `sessions`, not `sessionStates`) BEFORE the
  // #554 stream-split below, so the split reads the owning session's stream
  // (null for a freshly-created state) instead of falling back to the ACTIVE
  // session's `streamingMessageId` and clearing a different tab's stream.
  // Unmapped prompts (no wire sessionId) intentionally stay with the active
  // session (still answerable, not mislabeled — originSessionId stays undefined).
  const ownerSessionId = permPayload.sessionId;
  if (ownerSessionId && !get().sessionStates[ownerSessionId]) {
    set((state) => ({
      sessionStates: { ...state.sessionStates, [ownerSessionId]: createEmptySessionState() },
    }));
  }
  // Split streaming response at permission boundary (#554). The pure
  // split/remap-resolution core is shared via store-core (#5454); the side
  // effects below keep their original order.
  {
    const permTargetId = permPayload.sessionId || get().activeSessionId;
    const currentStreamId = permTargetId && get().sessionStates[permTargetId]
      ? get().sessionStates[permTargetId]!.streamingMessageId
      : get().streamingMessageId;
    const split = resolvePermissionStreamSplit(currentStreamId, _deltaIdRemaps);
    if (split) {
      deltaFlusher.flushNow();
      _postPermissionSplits.add(split.serverStreamId);
      if (permTargetId && get().sessionStates[permTargetId]) {
        updateSession(permTargetId, () => ({ streamingMessageId: null }));
      } else {
        set({ streamingMessageId: null });
      }
    }
  }
  const permRequestId = permPayload.requestId;
  // #2853: PermissionPrompt hardcodes its own buttons (Allow / Allow for Session
  // / Deny) and never reads this array; `sendPermissionResponse` only accepts
  // 'allow' | 'deny' | 'allowSession'. Keep only the wire-level allow/deny
  // options in the stored payload for history/debug inspection, without
  // advertising dashboard-only decisions ('allowSession') or unreachable ones
  // ('allowAlways') here. (Intentional divergence from the app, which builds
  // its options list dynamically — including the #3072 provider-capability
  // gate for 'Allow for Session' — because its prompt UI renders from it.)
  const newOptions = [
    { label: 'Allow', value: 'allow' },
    { label: 'Deny', value: 'deny' },
  ];
  const newExpiresAt = permPayload.remainingMs !== null ? Date.now() + permPayload.remainingMs : undefined;
  const permTargetId = permPayload.sessionId || get().activeSessionId;

  const targetMessages = permTargetId && get().sessionStates[permTargetId]
    ? get().sessionStates[permTargetId]!.messages
    : get().messages;
  const existingIdx = targetMessages.findIndex(
    (m) => m.requestId === permRequestId && m.type === 'prompt'
  );
  // #8348: a durable outcome record for this requestId means the prompt is OVER
  // (the server only records one once it has ended), so a request frame for it
  // is stale and must not turn the record back into a pending card — or raise a
  // notification for a prompt nobody can answer.
  if (existingIdx !== -1 && targetMessages[existingIdx]?.permissionOutcome) return;

  if (existingIdx !== -1) {
    const updater = (ss: { messages: ChatMessage[] }) => ({
      messages: ss.messages.map((m) =>
        m.requestId === permRequestId && m.type === 'prompt'
          ? reviveHeldPrompt(m, { answered: undefined, options: newOptions, expiresAt: newExpiresAt, floored: permPayload.floored ?? undefined, ...(permPayload.toolUseId ? { permissionToolUseId: permPayload.toolUseId } : {}) })
          : m
      ),
    });
    if (permTargetId && get().sessionStates[permTargetId]) {
      updateSession(permTargetId, updater);
    } else {
      set({ messages: updater({ messages: get().messages }).messages });
    }
  } else {
    const permMsg: ChatMessage = {
      id: nextMessageId('perm'),
      type: 'prompt',
      // Render only the tool name when description is missing; otherwise
      // combine `"<tool>: <description>"`. Fallback to a generic label when
      // neither is available. Fixes the "Tool: undefined" string that the
      // prior `${tool}: ${description}` template produced (#3122). The
      // string guards (#3122) and the array-rejecting input guard (#3123)
      // live in the shared parser.
      content: permPayload.tool
        ? (permPayload.description ? `${permPayload.tool}: ${permPayload.description}` : permPayload.tool)
        : (permPayload.description || 'Permission required'),
      tool: permPayload.tool ?? undefined,
      requestId: permRequestId,
      toolInput: permPayload.input ?? undefined,
      // #8357: pairs an AskUserQuestion permission with its question card.
      permissionToolUseId: permPayload.toolUseId ?? undefined,
      options: newOptions,
      expiresAt: newExpiresAt,
      timestamp: Date.now(),
      // #5667 — record the OWNING session (the wire sessionId), so the renderer
      // can label which session asked. Deliberately not `permTargetId`: that
      // falls back to the active session for unmapped/legacy requests, which
      // would mislabel them as the active session's own prompt. Undefined when
      // the request maps to no session (contract: originSessionId is the owner
      // or absent).
      originSessionId: permPayload.sessionId ?? undefined,
      // #7974 — the permission floor's verdict (#7971); only `true` renders a marker.
      floored: permPayload.floored ?? undefined,
    };
    if (permTargetId && get().sessionStates[permTargetId]) {
      updateSession(permTargetId, (ss) => ({
        messages: [...ss.messages, permMsg],
      }));
    } else {
      get().addMessage(permMsg);
    }
  }
  if (permTargetId) {
    const toolDesc = permPayload.tool ?? 'Permission needed';
    pushSessionNotification(permTargetId, 'permission', toolDesc, permRequestId);
  }
}

/**
 * #8470: end a question card without an answer, wherever it sits. Searches every
 * session state, then the flat `messages` (sessions not in `sessionStates`), and
 * reports whether any card changed so a caller can fall back to a toast.
 */
function endQuestionCard(toolUseId: string, kind: 'superseded' | 'notDelivered', get: MsgGet, set: MsgSet): boolean {
  const hit = endQuestionInSessions(get().sessionStates, toolUseId, kind);
  if (hit) {
    updateSession(hit.sessionId, () => ({ messages: hit.messages }));
    return true;
  }
  const flat = markQuestionEnded(get().messages, toolUseId, kind);
  if (flat) {
    set({ messages: flat });
    return true;
  }
  return false;
}

/**
 * #9582: mark a question card answered with the answer the server says landed,
 * wherever it sits: every session state, then the flat `messages`.
 */
function answerQuestionCard(
  toolUseId: string,
  payload: { answer: string | null; answers: Record<string, string | string[]> | null },
  sessionId: string | null,
  get: MsgGet,
  set: MsgSet,
): void {
  const now = Date.now();
  const hit = answerQuestionInSessions(get().sessionStates, toolUseId, payload, now, sessionId);
  if (hit) {
    updateSession(hit.sessionId, () => ({ messages: hit.messages }));
    return;
  }
  const flat = markQuestionAnswered(get().messages, toolUseId, payload, now);
  if (flat) set({ messages: flat });
}

function handlePermissionResolved(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  // Another client resolved this permission — dismiss the prompt on this client.
  // The permission_request may have been stored in ANY session state (whichever tab
  // was active when it arrived), so search all session states for the matching requestId.
  // #5454: payload parse shared via store-core (same handler the app uses);
  // the flat-messages fallback and #5008 mark-read banner draining below are
  // dashboard-specific.
  const resolved = sharedPermissionResolved(msg);
  const { requestId: resolvedRequestId } = resolved;
  // #8470: the question variant. Only a SUPERSEDED question is announced (nobody
  // answered it, so no round-trip will dismiss its card); it carries a toolUseId
  // and no requestId.
  if (!resolvedRequestId && resolved.toolUseId && resolved.reason === QUESTION_SUPERSEDED_REASON) {
    endQuestionCard(resolved.toolUseId, 'superseded', get, set);
    return;
  }
  // #9582: a question answered (on this client or another). Every client watching
  // the session marks its card answered with the answer that landed, so a second
  // device does not keep live buttons on a question nobody is asking any more.
  if (!resolvedRequestId && resolved.toolUseId && resolved.reason === QUESTION_ANSWERED_REASON) {
    answerQuestionCard(resolved.toolUseId, resolved, typeof msg.sessionId === 'string' ? msg.sessionId : null, get, set);
    return;
  }
  if (resolvedRequestId) {
    // #8374: a prompt Stop cancelled becomes a `stopped` record, not an answered
    // deny. Shared with the app, so the two cannot disagree.
    const updater = (ss: { messages: ChatMessage[] }) => ({
      messages: ss.messages.map((m) =>
        m.requestId === resolvedRequestId && m.type === 'prompt'
          ? applyPermissionResolved(m, resolved, Date.now())
          : m
      ),
    });
    // Search all session states for the permission prompt
    const states = get().sessionStates;
    let found = false;
    for (const sid of Object.keys(states)) {
      if (states[sid]?.messages.some((m) => m.requestId === resolvedRequestId)) {
        updateSession(sid, updater);
        found = true;
        break;
      }
    }
    // Also check flat messages (fallback for sessions not in sessionStates)
    if (!found) {
      set({ messages: updater({ messages: get().messages }).messages });
    }
    // #5008 — drain the banner stack (which filters by `readAt === undefined`)
    // without dropping the entry from `sessionNotifications`. Pre-#5008 we
    // hard-removed the row, which silently drained every resolved alert from
    // the NotificationsWidget's "durable history" view. Stamping `readAt`
    // instead keeps the row visible in the widget (read row treatment) while
    // the banner stack still vanishes.
    //
    // Idempotent — only stamp entries that have not already been acked, so a
    // server-driven resolution arriving after the operator already marked the
    // row read via the widget can't clobber the original ack timestamp.
    //
    // Hoist `Date.now()` out of the `.map(...)` so every matching row in this
    // mutation shares a single timestamp. Matches the existing pattern at
    // connection.ts:2167 (`switchReadStamp`) and connection.ts:2461
    // (`markAllSessionNotificationsRead`).
    const readStamp = Date.now();
    set((s) => ({
      sessionNotifications: (s.sessionNotifications ?? []).map((n) =>
        n.requestId === resolvedRequestId && n.readAt === undefined
          ? { ...n, readAt: readStamp }
          : n
      ),
    }));
    // #6559 — prune the pulled pre-write-diff input for this now-resolved prompt.
    // permissionInputs is append-only otherwise and grows unbounded over a long
    // session. Guard the copy-delete so a prompt that never pulled input (the
    // common case) doesn't churn a new object. Mirrors the app handler.
    set((s) => {
      if (!s.permissionInputs || !Object.prototype.hasOwnProperty.call(s.permissionInputs, resolvedRequestId)) return {};
      const next = { ...s.permissionInputs };
      delete next[resolvedRequestId];
      return { permissionInputs: next };
    });
  }
}

// budget_warning — migrated to the shared dispatch table (#5618; runDispatch).
// The alert rides the new adapter.alert primitive; routing is byte-identical.

function handleBudgetExceeded(msg: Record<string, unknown>, get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const { exceededMessage, systemMessage } = sharedBudgetExceeded(msg);
  const targetId = resolveSessionId(msg, get().activeSessionId);
  // Dashboard auto-resumes — append note to the system message
  const dashboardMsg: ChatMessage = {
    ...systemMessage,
    content: `${systemMessage.content}. Budget will auto-resume.`,
  };
  // Add system message BEFORE auto-resume so it's visible in the UI
  if (targetId && get().sessionStates[targetId]) {
    updateSession(targetId, (ss) => ({
      messages: [...ss.messages, dashboardMsg],
    }));
  } else {
    get().addMessage(dashboardMsg);
  }
  // Show toast notification
  _adapters.alert.alert('Budget Exceeded', `${exceededMessage}\n\nNew messages are paused.`);
  // Auto-resume budget
  const socket = get().socket;
  if (socket && targetId) {
    wsSend(socket, { type: 'resume_budget', sessionId: targetId });
  }
}

// budget_resumed migrated to the shared store-core dispatch table (#5556)

function handleServerError(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const { serverError, chatMessage: errorMsg } = sharedServerError(msg);
  // #9740: a handler throw during a create is answered with an id-less `server_error`.
  noteCreateRefusal(get, set, msg, serverError.message, true);
  set((state: ConnectionState) => ({
    serverErrors: [...state.serverErrors, serverError].slice(-10),
  }));
  const errSessionId = serverError.sessionId;
  const errTagged = !!(errSessionId && get().sessionStates[errSessionId]);
  const errTargetId = errTagged ? errSessionId : get().activeSessionId;
  const errTarget = errTargetId ? get().sessionStates[errTargetId] : undefined;
  if (errTargetId && errTarget) {
    // #9336: a sessionless informational error must not end a live turn.
    if (serverErrorEndsTurn(serverError, { tagged: errTagged, streamingMessageId: errTarget.streamingMessageId, turnStarted: pendingTurnHasStarted(errTarget.messages, errTarget.pendingClientMessageId) })) {
      updateSession(errTargetId, (ss) => ({
        messages: filterThinking(finalizeThinkingStreams([...ss.messages, errorMsg])),
        streamingMessageId: null,
        // #6302 — clear the pending-turn owner with the sentinel (parity with the
        // app's server_error clear) so a stale owner can't mis-gate a reconcile.
        pendingClientMessageId: null,
      }));
    } else {
      updateSession(errTargetId, (ss) => ({
        messages: [...ss.messages, errorMsg],
      }));
    }
  } else {
    set({ streamingMessageId: null });
    get().addMessage(errorMsg);
  }
  if (!serverError.recoverable) {
    _adapters.alert.alert('Server Error', serverError.message);
  }
}

// server_shutdown — migrated to the shared dispatch table (#5618; runDispatch).
// The dashboard has no shutdown notification, so it omits applyShutdownNotification.

/**
 * #5163 (epic #5159) — Control Room `activity_snapshot`: REPLACE the target
 * session's activity tree with the snapshot's entries via the store-core
 * reducer. Emitted on subscribe / resync so a late-joining or reconnecting
 * client reaches canonical state in one message.
 *
 * The wire shape is validated with the protocol Zod schema (same defensive
 * pattern as the credential-status handlers) so a malformed payload is dropped
 * rather than crashing the reducer. `applyActivityDelta`/`applyActivitySnapshot`
 * return the SAME state reference on a no-op, so the equality short-circuit
 * below skips a needless re-render.
 */
function handleActivitySnapshot(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerActivitySnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  const prev = get().activity;
  const messages = get().sessionStates[parsed.data.sessionId]?.messages ?? [];
  const next = applyActivitySnapshot(prev, parsed.data, undefined, messages);
  if (next === prev) return;
  set({ activity: next });
}

/**
 * #5163 (epic #5159) — Control Room `activity_delta`: upsert the carried entry
 * into its session by id. `op` is advisory — the full entry drives the result,
 * so a dropped earlier delta is self-healed by the next one. Validated +
 * no-op-short-circuited like the snapshot handler above.
 *
 * Copilot review: an `activity_delta` is a genuine live state change (a
 * background shell / subagent / tool started, progressed, or ended), so it
 * also counts as activity-bearing — bump `lastClientActivityAt` and clear any
 * outstanding `inactivityWarning` for the delta's session so the "Working… last
 * activity Ns ago" indicator and the inactivity chip don't go stale while only
 * Control Room traffic is flowing. Gated on `isSessionReplaying` exactly like
 * the dispatch-level bump (#4466 / #7497) so a session switch's history replay
 * doesn't reset the timestamp. NOTE: `activity_snapshot` deliberately does NOT bump —
 * it's a full-state resync emitted on subscribe / reconnect, not fresh work.
 */
function handleActivityDelta(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerActivityDeltaSchema.safeParse(msg);
  if (!parsed.success) return;
  const prev = get().activity;
  const messages = get().sessionStates[parsed.data.sessionId]?.messages ?? [];
  const next = applyActivityDelta(prev, parsed.data, undefined, messages);
  if (next === prev) return;
  set({ activity: next });

  // #5277: if a node we were cancelling just went terminal (whether from the
  // cancel itself or natural completion racing it), drop its pending state so
  // the id can't leak in cancellingActivityIds after the row is gone/finished.
  if (parsed.data.op === 'ended') {
    clearCancellingActivity(get, set, parsed.data.sessionId, parsed.data.entry.id);
  }

  const sessionId = parsed.data.sessionId;
  if (get().sessionStates[sessionId] && !isSessionReplaying(sessionId)) {
    updateSession(sessionId, (ss) => {
      const patch: Partial<SessionState> = { lastClientActivityAt: Date.now() };
      if (ss.inactivityWarning) patch.inactivityWarning = null;
      return patch;
    });
  }
}

/**
 * #5277 — Control Room `cancel_activity_ack`: positive confirmation that a
 * cancel_activity request was actioned. Clears the node's "cancelling" pending
 * state (the terminal activity_delta separately updates the tree itself).
 */
function handleCancelActivityAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerCancelActivityAckSchema.safeParse(msg);
  if (!parsed.success) return;
  clearCancellingActivity(get, set, parsed.data.sessionId, parsed.data.activityId);
}

/** #5277 — composite key: activity ids are only unique within a session. */
function cancelKey(sessionId: string | undefined, activityId: string | undefined): string | null {
  if (!sessionId || !activityId) return null;
  return `${sessionId}:${activityId}`;
}

/**
 * #5277 — drop one `${sessionId}:${activityId}` from the in-flight cancel set
 * (shared by the success ack, the CANCEL_ACTIVITY_FAILED session_error, and a
 * terminal activity_delta). No-op if absent.
 */
function clearCancellingActivity(get: MsgGet, set: MsgSet, sessionId: string | undefined, activityId: string | undefined): void {
  const key = cancelKey(sessionId, activityId);
  if (!key) return;
  const prev = get().cancellingActivityIds;
  if (!prev || !prev.has(key)) return;
  const next = new Set(prev);
  next.delete(key);
  set({ cancellingActivityIds: next });
}

/**
 * #5277 — drop ALL pending cancels for a session. Used when a session-level
 * error (SESSION_NOT_FOUND) means no cancel for that session can ever resolve,
 * so its nodes must not stay stuck "Cancelling…".
 *
 * #7483 (PR #7489 review) — this was a hand-rolled second implementation of
 * the same session-scoped prune the `session_list` block now performs, and the
 * two had already DIVERGED: this one matched `key.startsWith(`${sid}:`)` while
 * `pruneSessionScopedKeySet` splits on the FIRST `:`. They differ only for a
 * session id that itself contains a colon — `sid = "a:b"` and key `"a:b:tool"`
 * is dropped by the prefix form and kept by the split form. Unreachable today:
 * session ids are `randomBytes(16).toString('hex')` (server/session-manager.js),
 * so no id contains a `:`. This is therefore a single-implementation fold, NOT
 * a behaviour fix — for every id the daemon can mint, the old and new answers
 * are identical. The point is that the next divergence cannot happen.
 *
 * The `!prev` tolerance is #5277's and is kept as-is: unlike the roster prune
 * block, this path is reached from a `session_error` on partial mock fixtures
 * that predate the field.
 */
function clearCancellingForSession(get: MsgGet, set: MsgSet, sessionId: string | undefined): void {
  if (!sessionId) return;
  const prev = get().cancellingActivityIds;
  if (!prev) return;
  const next = pruneSessionScopedKeySet(prev, [sessionId]);
  // Same-reference return means "nothing matched" — don't set() and re-render.
  if (next !== prev) set({ cancellingActivityIds: next });
}

/**
 * #5175 (epic #5170) — Host/Repo Status Control Room `host_status_snapshot`:
 * REPLACE the stored survey with the carried snapshot and clear the in-flight
 * loading flag. The survey is a full picture (no delta stream), so each
 * snapshot wholesale-replaces the previous one — the Control Room section
 * re-renders the fleet table from `hostStatus`.
 *
 * The wire shape is validated with the protocol Zod schema (same defensive
 * pattern as the activity / credential-status handlers) so a malformed payload
 * is dropped rather than crashing the renderer. `hostStatusLoading` is cleared
 * even on a successful parse only — a malformed payload leaves the spinner up
 * so a buggy server doesn't make the Refresh button silently lie.
 */
function handleHostStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerHostStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ hostStatus: parsed.data, hostStatusLoading: false });
}

/**
 * #6471 (epic #6469) — opt-in IDE `symbols_snapshot`: REPLACE the stored
 * workspace symbol table with the carried snapshot and clear the in-flight
 * loading flag. Each snapshot is a full picture (no delta stream), so it
 * wholesale-replaces the previous one. The wire shape is Zod-validated (same
 * defensive pattern as the Control Room snapshots) so a malformed payload is
 * dropped rather than crashing the symbol panel (#6472). `symbolsLoading` is
 * cleared only on a successful parse so a buggy server can't make the Refresh
 * affordance silently lie. Dashboard-only for v1 (the mobile app has no symbol
 * surface yet).
 */
function handleSymbolsSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSymbolsSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  // #6476 — a whole-workspace scan (path === null) feeds the symbol-search modal;
  // a file-scoped scan feeds the per-file symbol panel (#6472). Route accordingly
  // so the two symbol surfaces never clobber each other's table. Clear BOTH loading
  // flags in either branch so a mis-routed request (e.g. a path-less requestSymbols)
  // can never leave the other surface's loading flag stuck on.
  if (parsed.data.path === null) {
    set({ workspaceSymbols: parsed.data, workspaceSymbolsLoading: false, symbolsLoading: false });
  } else {
    set({ symbols: parsed.data, symbolsLoading: false, workspaceSymbolsLoading: false });
  }
}

/**
 * #6867 (epic #6760) — dashboard memory panel: `memory_stack_result` REPLACES
 * the stored merged CLAUDE.md stack (global/project/local + recursively-
 * resolved @imports, server load order) and the auto-generated MEMORY.md
 * descriptor, clearing memoryStackLoading. The wire shape is Zod-validated
 * (same defensive pattern as host_status_snapshot / symbols_snapshot) so a
 * malformed payload is dropped rather than corrupting the panel's state —
 * memoryStackLoading is cleared only on a successful parse so a buggy server
 * can't make the Refresh affordance silently lie. The request-level `error`
 * (e.g. "Memory is not available in this mode") is stored separately from a
 * per-entry error so the panel can distinguish "nothing to show" from
 * "this one file failed". Dashboard-only for v1 — mobile parity is the
 * sibling slice #6870.
 *
 * #6996 review — requestMemoryRead() now stamps each `memory_read` with a
 * fresh requestId nonce and tracks it as `lastMemoryStackRequestId`. If this
 * reply echoes a requestId that doesn't match the latest one sent, it's a
 * superseded answer (e.g. a rapid session switch fired a second memory_read
 * before this one's reply landed) and is dropped without touching state —
 * mirrors FileBrowserPanel's #6502 read_file correlation. A reply that
 * doesn't echo a requestId at all (older server) falls through and is
 * applied as before.
 */
function handleMemoryStackResult(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerMemoryStackResultSchema.safeParse(msg);
  if (!parsed.success) return;
  if (parsed.data.requestId != null) {
    const latest = get().lastMemoryStackRequestId;
    if (latest != null && parsed.data.requestId !== latest) return;
  }
  set({
    memoryStackEntries: parsed.data.entries,
    memoryStackFile: parsed.data.memoryFile,
    memoryStackError: parsed.data.error,
    memoryStackLoading: false,
  });
}

/**
 * #6975 — `mcp_resource_content`: the answer to one `mcp_resource_read`. It settles
 * the wait registered under its echoed requestId (store/mcp-resource-reads.ts) and
 * nothing else: it writes no store state, so a reply nobody waits for (cancelled,
 * session closed, answered twice) changes nothing, and a reply naming another
 * session than the request was made for is dropped. A reply that fails the schema
 * settles its wait as a refusal rather than leaving the composer waiting. Dashboard-
 * only: the mobile app has no resource picker.
 */
function handleMcpResourceContent(msg: Record<string, unknown>, _get: MsgGet, _set: MsgSet, _ctx: ConnectionContext): void {
  const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
  if (!requestId) return;
  const parsed = ServerMcpResourceContentSchema.safeParse(msg);
  if (!parsed.success) {
    settleMcpResourceRead(requestId, undefined, { ok: false, error: 'The daemon sent an unreadable answer.', code: 'read_failed' });
    return;
  }
  const reply = parsed.data;
  // Success is exactly "text is a string AND error is null". Anything else (both
  // null, both set) is a refusal, so a malformed answer never attaches text.
  if (typeof reply.text !== 'string' || reply.error !== null) {
    settleMcpResourceRead(requestId, reply.sessionId, {
      ok: false,
      error: reply.error !== null && reply.text === null ? reply.error : 'The daemon sent an answer that cannot be used.',
      ...(reply.code ? { code: reply.code } : {}),
    });
    return;
  }
  // A success must say which session it is for: without that it cannot be checked
  // against the session the request was made for, so it is refused. (A refusal
  // without one is normal: `session_not_found` has no session to name.)
  if (typeof reply.sessionId !== 'string' || reply.sessionId === '') {
    settleMcpResourceRead(requestId, undefined, { ok: false, error: 'The daemon sent an answer that does not say which session it is for.', code: 'read_failed' });
    return;
  }
  settleMcpResourceRead(requestId, reply.sessionId, {
    ok: true,
    text: reply.text,
    ...(reply.mimeType ? { mimeType: reply.mimeType } : {}),
    omittedBinaryParts: reply.omittedBinaryParts ?? 0,
  });
}

/**
 * #6777 — `agent_detail`: the reply to the Agents tab's `get_agent_detail`. It is
 * applied only to the request still waiting: the reply's echoed requestId must be
 * the pending one's, and a reply that names a session must name the one the request
 * was made for and that is still active. Anything else (another agent opened since,
 * the dialog closed, the session switched, an older server that echoes nothing) is
 * dropped without touching state. The wire shape is Zod-validated; a malformed
 * reply is dropped and the dialog's own timeout reports the failure. Dashboard-only
 * for v1.
 */
function handleAgentDetail(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerAgentDetailSchema.safeParse(msg);
  if (!parsed.success) return;
  const reply = parsed.data;
  const pending = get().agentDetail;
  if (!pending || pending.status !== 'loading') return;
  if (reply.requestId !== pending.requestId) return;
  if (reply.name !== pending.name || reply.source !== pending.source) return;
  if (reply.sessionId != null && (reply.sessionId !== pending.sessionId || reply.sessionId !== get().activeSessionId)) return;
  if (reply.error) {
    set({ agentDetail: { ...pending, status: 'failed', error: reply.error } });
    return;
  }
  set({
    agentDetail: {
      ...pending,
      status: 'loaded',
      detail: {
        description: reply.description ?? '',
        ...(reply.tools ? { tools: reply.tools } : {}),
        ...(reply.model ? { model: reply.model } : {}),
        body: reply.body ?? '',
        truncated: reply.truncated === true,
      },
    },
  });
}

/**
 * Go-to-definition (#6475, epic #6469) — `symbol_location`: store the resolve
 * result (with a fresh nonce so a repeat resolve of the same symbol re-fires the
 * jump effect). FileBrowserPanel reacts to `symbolLocation`: on a hit it opens
 * the target file at the line; on a miss it shows a transient 'not found' pill.
 * The wire shape is Zod-validated (drop malformed payloads rather than crash).
 * Dashboard-only for v1 (the mobile app has no symbol surface yet).
 */
function handleSymbolLocation(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSymbolLocationSchema.safeParse(msg);
  if (!parsed.success) return;
  // Store only the fields the state shape declares — drop the wire `type` so
  // ConnectionState.symbolLocation can't drift or grow an accidental dependency.
  const { symbol, file, line, error } = parsed.data;
  const prev = get().symbolLocation;
  set({ symbolLocation: { symbol, file, line, error, nonce: (prev?.nonce ?? 0) + 1 } });
}

/**
 * Find-in-project (#6474, epic #6469) — `code_search_results`: REPLACE the stored
 * result set with the carried one and clear the in-flight loading flag. Each
 * reply is a full picture (no delta). Zod-validated so a malformed payload is
 * dropped rather than crashing the Cmd+Shift+F palette. Dashboard-only for v1.
 */
function handleSearchResults(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSearchResultsSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ codeSearchResults: parsed.data, codeSearchLoading: false });
}

/**
 * Find-all-references (#6477, epic #6469) — `references_result`: REPLACE the
 * stored result set with the carried one and clear the loading flag. Same
 * defensive Zod-validated pattern as code_search_results; drives the references
 * palette (opened by alt/ctrl+click). Dashboard-only for v1.
 */
function handleReferencesResult(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerReferencesResultSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ referencesResult: parsed.data, referencesLoading: false });
}

/**
 * #6772 — reply to a `query_permission_audit` pull: REPLACE the stored audit
 * history with the returned entries and clear the loading flag. Zod-validated —
 * a malformed payload is dropped rather than crashing the view — but a parse
 * failure STILL clears the loading flag and raises `permissionAuditError`
 * (PR #6836 review): this is a request/reply pair, so an early return that left
 * `permissionAuditLoading` latched would wedge the history button forever (no
 * later broadcast re-clears it, unlike the snapshot-style handlers). Drives the
 * SettingsPanel "Permission history" view. Dashboard-only for v1 (the mobile
 * PermissionHistory screen derives its summary from the chat transcript).
 */
function handlePermissionAuditResult(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerPermissionAuditResultSchema.safeParse(msg);
  if (!parsed.success) {
    set({ permissionAuditLoading: false, permissionAuditError: true });
    return;
  }
  set({ permissionAudit: parsed.data.entries as PermissionAuditEntry[], permissionAuditLoading: false, permissionAuditError: false });
}

/**
 * Mailbox (#5914 follow-up) — Control Room "Mailbox" tab `mailbox_status_snapshot`:
 * REPLACE the stored snapshot with the carried one and clear the in-flight
 * loading flag. Same defensive pattern as the host/runner snapshots — the wire
 * shape is Zod-validated so a malformed payload is dropped rather than crashing
 * the panel, and `mailboxStatusLoading` is cleared only on a successful parse so
 * a buggy server doesn't make Refresh silently lie.
 */
function handleMailboxStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerMailboxStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ mailboxStatus: parsed.data, mailboxStatusLoading: false });
}

/**
 * #5969 (epic #5422 phase 4) — mission-control external sessions
 * `external_sessions_snapshot`: REPLACE the stored snapshot with the carried
 * read-only external sessions and clear the in-flight loading flag. Same
 * defensive pattern as the mailbox/host snapshots — Zod-validated, so a
 * malformed payload is dropped rather than crashing the view, and the loading
 * flag clears only on a successful parse.
 */
function handleExternalSessionsSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerExternalSessionsSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ externalSessionsSnapshot: parsed.data, externalSessionsLoading: false });
}

/**
 * #5966 (epic #5422 phase 5) — Control Room repo-events pane
 * `repo_events_snapshot`: REPLACE the stored snapshot with the carried
 * GitHub-webhook events and clear the in-flight loading flag. Same defensive
 * pattern as the mailbox / external-session snapshots — Zod-validated, so a
 * malformed payload is dropped rather than crashing the pane, and the loading
 * flag clears only on a successful parse.
 */
function handleRepoEventsSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerRepoEventsSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ repoEventsSnapshot: parsed.data, repoEventsLoading: false });
}

/**
 * #7344 — `session_pr_status`: store the snapshot under ITS OWN session id and
 * clear that session's loading flag. Same Zod-validate-or-drop posture as the
 * survey snapshots above.
 *
 * The snapshot is filed under `parsed.data.sessionId`, not under the active
 * session: a reply can land after the user has switched tabs, and writing it to
 * whichever session happens to be active then would show one session's CI state
 * on another's chip. A snapshot with a null `sessionId` is dropped for the same
 * reason — there is no session it can be truthfully attributed to.
 */
function handleSessionPrStatus(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSessionPrStatusSchema.safeParse(msg);
  if (!parsed.success) return;
  const sessionId = parsed.data.sessionId;
  if (!sessionId) return;
  const loading = { ...get().sessionPrStatusLoading };
  delete loading[sessionId];
  set({
    sessionPrStatus: { ...get().sessionPrStatus, [sessionId]: parsed.data },
    sessionPrStatusLoading: loading,
  });
}

/**
 * #7430 — `session_pr_threads`: file the unresolved review-thread count under
 * ITS OWN session id and clear that session's loading flag. Same filed-by-id
 * and Zod-validate-or-drop posture as `session_pr_status` above, and for the
 * same reason: a reply can land after a tab switch, and a count attributed to
 * whichever session is active then would report one PR's threads on another's.
 *
 * A degraded reading is STORED, never dropped — the reason is the payload in
 * that case, and a consumer that received nothing would have to infer, which
 * next to a green CI chip means inferring zero.
 *
 * ## Keep-last-good (#7469 S1)
 *
 * But storing it WHOLESALE was wrong, and the reason is the reachable failure
 * set rather than an exotic one: `IN_PROGRESS` and `RATE_LIMITED` are ordinary
 * consequences of clicking twice, and a straight overwrite let either of them
 * ERASE a count the user was looking at, with nothing scheduled to repair it.
 *
 * So a degraded reply for a session that already has a COUNT keeps the count,
 * its `prNumber`, and — the part that makes this honest rather than a lie of
 * omission — its original `countedAt`, and takes only the new `reason`. The
 * formatter renders that pairing as the number PLUS a failed-refresh caveat, so
 * the user sees both how many threads were open and that the figure is not
 * fresh. Dropping the count would lose the only answer they have; dropping the
 * caveat would present a stale one as current.
 *
 * The retention is per session id, so one session's count can never be borrowed
 * for another's, and a fresh good reading always replaces wholesale.
 */
function handleSessionPrThreads(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSessionPrThreadsSchema.safeParse(msg);
  if (!parsed.success) return;
  const incoming = parsed.data;
  const sessionId = incoming.sessionId;
  if (!sessionId) return;
  const loading = { ...get().sessionPrThreadsLoading };
  delete loading[sessionId];
  const prior = get().sessionPrThreads[sessionId];
  const stored = (incoming.unresolvedCount === null && prior && prior.unresolvedCount !== null)
    // Keep the counted reading verbatim (count, totals, truncation, prNumber
    // and its own clock); carry over only this reply's correlation + failure.
    ? { ...prior, requestId: incoming.requestId, reason: incoming.reason }
    : incoming;
  set({
    sessionPrThreads: { ...get().sessionPrThreads, [sessionId]: stored },
    sessionPrThreadsLoading: loading,
  });
}

/**
 * #6536 (PR-2 of #5966) — live repo-events delta `repo_events_delta`: APPEND the
 * single carried event to the stored snapshot so the pane updates without a
 * Refresh. Same defensive Zod-validate-or-drop pattern as the snapshot. A delta
 * that arrives before the first survey (no snapshot yet) is IGNORED — the
 * survey on tab-open fetches the full store tail (which already includes this
 * event, pushed server-side before the broadcast), so nothing is lost. The
 * appended list is bounded to the store cap (200, mirrors REPO_EVENT_STORE_CAP)
 * and stays most-recent-last, matching the survey's ordering. The snapshot's
 * `generatedAt` is advanced to the delta's time so RepoEventsSection's eyebrow
 * date + "generated Nm ago" freshness line stay honest as events stream in
 * (otherwise a live-updating pane would read stale).
 */
function handleRepoEventsDelta(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerRepoEventsDeltaSchema.safeParse(msg);
  if (!parsed.success) return;
  const current = get().repoEventsSnapshot;
  if (!current) return; // no survey yet — tab-open survey fetches the full tail
  const events = [...current.events, parsed.data.event].slice(-200);
  set({ repoEventsSnapshot: { ...current, events, generatedAt: parsed.data.generatedAt } });
}

/**
 * #6540 (item 3 of #6536) — repo-events webhook-secret config `github_webhook_config`:
 * REPLACE the stored config (secret status + source, payload URL, delivery
 * readout — never the secret value) and clear the in-flight loading flag. Same
 * defensive Zod-validate-or-drop pattern as the repo-events snapshot — a
 * malformed payload is dropped rather than crashing the pane, and the loading
 * flag clears only on a successful parse.
 */
function handleGithubWebhookConfig(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerGithubWebhookConfigSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ githubWebhookConfig: parsed.data, githubWebhookConfigLoading: false });
}

/**
 * #6691 (S-3) — `orchestration_runs_snapshot`: the Runs-tab list survey.
 * REPLACES the held snapshot wholesale (survey posture; delta.run upserts rows
 * between surveys). The degraded `runs: [] + error` shape is schema-valid and
 * stored as-is (the section renders the error). Malformed → drop WITHOUT
 * clearing loading (matches the survey-family convention).
 */
function handleOrchestrationRunsSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerOrchestrationRunsSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ orchestrationRuns: parsed.data, orchestrationRunsLoading: false });
}

/**
 * #6871 — `scheduled_tasks`: the scheduled-task registry + scheduler gate state.
 *
 * REPLACES the held snapshot wholesale — the server re-emits it as the ack for
 * every accepted mutation, so there is no delta path that could drift from the
 * registry. The degraded `tasks: [] + error` shape is schema-valid and stored
 * as-is (the panel renders the error banner). Malformed → drop WITHOUT clearing
 * loading, matching the survey-family convention, so a garbage payload cannot
 * blank a good snapshot or present an empty list as "no scheduled tasks".
 *
 * The snapshot also doubles as the mutation ACK: when it echoes a `requestId`,
 * the matching pending entry is cleared and recorded as a success. That means a
 * mutation is only ever shown as applied once the SERVER has re-reported the
 * registry — never optimistically.
 */
function handleScheduledTasks(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerScheduledTasksSchema.safeParse(msg);
  if (!parsed.success) {
    // #6871 review: a snapshot the wire schema REJECTS must still release the
    // read. Dropping it silently (the survey-family convention) left
    // `scheduledTasksLoading` true forever, and that flag gates both recovery
    // paths: Refresh is `disabled={!connected || loading}` and the Control Room
    // survey effect bails on `if (loading) return`. So one wire-illegal task
    // bricked the tab with "Loading…" and no error, until a full page reload.
    //
    // Reachable without any hand-editing, because the store enforces no length
    // caps while the wire schema does — a 300-char `name` from the CLI was
    // enough. The server now clamps those fields, so this is the backstop for a
    // future schema mismatch (an older dashboard against a newer daemon).
    //
    // The previously-held snapshot is deliberately KEPT: a garbage payload must
    // not blank a good list or present an empty one as "no scheduled tasks".
    //
    // #6871 review round 2 (BLOCKING 1): this branch must FAIL the request, not
    // merely settle it. A `scheduled_tasks` snapshot is ALSO the mutation ack, so
    // an unparseable one is the ack for whatever pause/resume/delete/create/gate
    // toggle is in flight. Calling `settleSchedulerRequest` alone disarmed the
    // watchdog — the only thing that would ever have released the request — while
    // leaving the `scheduledTaskPendingActions` entry in place, and nothing else
    // recovers it (that map has no reconnect/disconnect reset, and
    // `failAllSchedulerRequests` can't help once the registry entry is gone). The
    // result was a PERMANENT "Working…" / "Saving…" button where the watchdog
    // would otherwise have given up after 30s: a bounded stall turned into an
    // unbounded one, in the very branch written to prevent stuck flags.
    const rawRequestId = typeof msg.requestId === 'string' ? msg.requestId : null;
    settleSchedulerRequest(rawRequestId);
    const schemaMismatchError =
      'The daemon sent a scheduled-task snapshot this client could not read (schema mismatch) — the list below may be out of date. Refresh to retry.';
    const failed: Partial<ConnectionState> = {
      scheduledTasksLoading: false,
      scheduledTasksError: schemaMismatchError,
    };
    // Release the in-flight mutation with a terminal FAILED verdict, mirroring the
    // success path below and the refusal path in the `session_error` branch. The
    // mutation may well have been applied server-side — we cannot tell, because
    // the ack is the thing we could not read — so the honest report is "this did
    // not verifiably apply", never silent success.
    if (rawRequestId && rawRequestId in get().scheduledTaskPendingActions) {
      const pending = { ...get().scheduledTaskPendingActions };
      delete pending[rawRequestId];
      failed.scheduledTaskPendingActions = pending;
      failed.scheduledTaskActionResults = {
        ...get().scheduledTaskActionResults,
        [rawRequestId]: {
          ok: false,
          error: `${schemaMismatchError} The change may or may not have been applied — refresh to check before retrying.`,
          at: Date.now(),
        },
      };
    }
    set(failed);
    return;
  }
  const requestId = parsed.data.requestId ?? null;
  // A reply landed — disarm its watchdog so it cannot later fail a settled request.
  settleSchedulerRequest(requestId);
  const next: Partial<ConnectionState> = {
    scheduledTasks: parsed.data,
    scheduledTasksLoading: false,
    scheduledTasksError: null,
  };
  if (requestId && requestId in get().scheduledTaskPendingActions) {
    const pending = { ...get().scheduledTaskPendingActions };
    delete pending[requestId];
    next.scheduledTaskPendingActions = pending;
    next.scheduledTaskActionResults = {
      ...get().scheduledTaskActionResults,
      [requestId]: { ok: true, error: null, at: Date.now() },
    };
  }
  set(next);
}

/**
 * #6691 (S-3) — `orchestration_run_snapshot`: one run's full detail (pull-only —
 * issued on selection or as the seq-gap resync). `run: null` is the degraded
 * not-found/unavailable reply: store the error per-run and clear loading.
 */
function handleOrchestrationRunSnapshot(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerOrchestrationRunSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  const { run, seq, error } = parsed.data;
  if (run) {
    const details = { ...get().orchestrationRunDetails, [run.runId]: { detail: run, seq } };
    const loading = new Set(get().orchestrationRunDetailLoading);
    loading.delete(run.runId);
    const stale = { ...get().orchestrationRunDetailStale };
    delete stale[run.runId];
    const errors = { ...get().orchestrationRunDetailErrors };
    delete errors[run.runId];
    set({ orchestrationRunDetails: details, orchestrationRunDetailLoading: loading, orchestrationRunDetailStale: stale, orchestrationRunDetailErrors: errors });
    return;
  }
  // degraded: no run — route back to the requesting run via the echoed
  // requestId (`detail:<runId>`, set by requestOrchestrationRunDetail): clear
  // ONLY that run's loading and record its error keyed by runId. A reply with
  // no parseable echo (foreign requester) falls back to clearing all in-flight
  // detail loading so nothing spins forever.
  const echoed = typeof parsed.data.requestId === 'string' && parsed.data.requestId.startsWith('detail:')
    ? parsed.data.requestId.slice('detail:'.length)
    : null;
  if (echoed) {
    const loading = new Set(get().orchestrationRunDetailLoading);
    loading.delete(echoed);
    const errors = { ...get().orchestrationRunDetailErrors };
    if (error) errors[echoed] = error;
    set({ orchestrationRunDetailLoading: loading, ...(error ? { orchestrationRunDetailErrors: errors } : {}) });
    return;
  }
  set({ orchestrationRunDetailLoading: new Set<string>() });
}

/**
 * #6691 (S-3) — `orchestration_run_delta`: live run update pushed to host-level
 * clients. Two independent applications:
 *  - list row: `delta.run` (a RunSummary) upserts into the held runs snapshot
 *    via the store-core reducer; a delta before the first survey with pending
 *    user gates triggers one list fetch (so the gate badge can appear).
 *  - held detail: applied via applyRunDelta under the strict seq===held+1
 *    contract; a gap marks the run stale and issues ONE resync re-request.
 */
function handleOrchestrationRunDelta(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerOrchestrationRunDeltaSchema.safeParse(msg);
  if (!parsed.success) return;
  const delta = parsed.data;

  // list row upsert (or a one-shot list fetch when nothing is held yet)
  const list = get().orchestrationRuns;
  if (list && delta.run) {
    set({ orchestrationRuns: { ...list, runs: upsertRunSummary(list.runs, delta.run), generatedAt: delta.generatedAt } });
  } else if (!list && delta.run && delta.run.pendingUserGates > 0 && !get().orchestrationRunsLoading) {
    // no survey yet but a gate needs the user — fetch the list so the badge shows
    get().requestOrchestrationRuns();
  }

  // held-detail application via the shared reducer
  const held = get().orchestrationRunDetails[delta.runId] ?? null;
  if (!held) return;
  const { held: next, resync } = applyRunDelta(held, delta);
  if (resync) {
    // seq gap: mark stale; issue exactly one re-request (the request action
    // no-ops into `false` when the socket is closed, and the loading Set guards
    // duplicate resyncs while one is already in flight)
    const stale = { ...get().orchestrationRunDetailStale, [delta.runId]: true };
    set({ orchestrationRunDetailStale: stale });
    if (!get().orchestrationRunDetailLoading.has(delta.runId)) {
      get().requestOrchestrationRunDetail(delta.runId);
    }
    return;
  }
  if (next && next !== held) {
    set({ orchestrationRunDetails: { ...get().orchestrationRunDetails, [delta.runId]: next } });
  }
}

/**
 * #6691 (S-3) — `orchestration_action_ack`: terminal success echo for a mutating
 * orchestration action (start/gate_response/cancel/annotate).
 * Clears the pending entry and records the result keyed by requestId. The
 * failure path arrives as `session_error{ORCHESTRATION_ACTION_FAILED}` instead.
 */
function handleOrchestrationActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerOrchestrationActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  const requestId = parsed.data.requestId ?? null;
  if (!requestId) return;
  const pending = { ...get().orchestrationPendingActions };
  delete pending[requestId];
  const results = { ...get().orchestrationActionResults, [requestId]: { ok: true, error: null, at: Date.now() } };
  set({ orchestrationPendingActions: pending, orchestrationActionResults: results });
}

/**
 * #6543 (IDE P3 feature B) — `permission_input`: store the pulled full (secret-
 * redacted) tool input keyed by requestId so the permission prompt can build a
 * per-hunk pre-write diff. Zod-validated (drop-on-malformed). Both `found:true`
 * (carries `input`/`tool`) and `found:false` (carries `error`) are stored — the
 * UI distinguishes "not fetched" (absent) from "unavailable" (found:false).
 */
function handlePermissionInput(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerPermissionInputSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ permissionInputs: { ...get().permissionInputs, [parsed.data.requestId]: parsed.data } });
}

/**
 * #5553 — per-repo session-preset snapshot. The reply to session_preset_get /
 * _set / _approve / _revoke. Store the resolved preset keyed by cwd so the
 * create-session modal can disclose "repo preset applies" and the per-repo
 * drawer can render/edit it. Validated with the protocol Zod schema; a
 * malformed payload is dropped rather than crashing the renderer. A null preset
 * (no preset for the repo) is stored explicitly so the modal can distinguish
 * "no preset" from "not yet fetched".
 */
function handleSessionPresetSnapshot(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSessionPresetSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  const { cwd, preset } = parsed.data;
  if (!cwd) return;
  const next = { ...get().sessionPresetSnapshots, [cwd]: preset };
  set({ sessionPresetSnapshots: next });
}

/**
 * #5510 (epic #5509) — a new device requested pairing; the daemon fanned the
 * request out to this host surface. Append it to `pendingPairRequests` (deduped
 * by requestId so a replay/reconnect can't double-stack the banner). Validated
 * with the protocol Zod schema; a malformed payload is dropped rather than
 * crashing the renderer. `deviceName` is attacker-controlled — stored as-is and
 * rendered as plain text (React escapes on render).
 */
function handlePairPending(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerPairPendingSchema.safeParse(msg);
  if (!parsed.success) return;
  const existing = get().pendingPairRequests;
  const next = existing.filter((p) => p.requestId !== parsed.data.requestId);
  next.push(parsed.data);
  set({ pendingPairRequests: next });
}

/**
 * #5510 — a pending pair request was resolved (approved/denied elsewhere, or it
 * expired). Drop it from the banner queue. The carried `reason` is informational
 * only; the surface simply retracts the entry.
 */
function handlePairResolved(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerPairResolvedSchema.safeParse(msg);
  if (!parsed.success) return;
  const next = get().pendingPairRequests.filter((p) => p.requestId !== parsed.data.requestId);
  set({ pendingPairRequests: next });
}

/**
 * #8331 — `daemon_update_status`: the daily daemon's queued update, last deploy
 * result and postpone, sent only to a strict-primary client (on auth and on every
 * change). REPLACES the held status wholesale. A malformed payload is dropped
 * without touching the held one: a frame this client cannot read must not blank a
 * good banner.
 */
function handleDaemonUpdateStatus(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerDaemonUpdateStatusSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ daemonUpdate: parsed.data });
}

/**
 * #8331 — restart-now met busy sessions and the server wrote NOTHING; it wants the
 * owner to see what would be interrupted. Opens the confirm dialog, but only for
 * the request this client has in flight: a stale or foreign frame must not pop a
 * dialog whose "Restart anyway" would act on a target nobody just chose.
 */
function handleDaemonUpdateConfirmRequired(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerDaemonUpdateConfirmRequiredSchema.safeParse(msg);
  if (!parsed.success) return;
  const inFlight = get().daemonUpdateAction;
  if (!inFlight || inFlight.requestId !== parsed.data.requestId) return;
  clearDaemonUpdateWatchdog();
  set({ daemonUpdateAction: null, daemonUpdateConfirm: parsed.data, daemonUpdateError: null });
}

// What each refusal code means to the person who clicked. The server's own
// `message` is the fallback for a code this client has not heard of.
const DAEMON_UPDATE_ERROR_TEXT: Record<string, string> = {
  NOT_AUTHORIZED: 'Only the owner\u2019s primary connection can update the daemon.',
  STALE_TARGET: 'That update is no longer the one waiting. The banner has been refreshed.',
  NO_PENDING_UPDATE: 'There is no update waiting any more.',
  APPLYING: 'The update is already being applied.',
  WRITE_FAILED: 'The daemon could not record the request. Try again.',
  UNAVAILABLE: 'This daemon does not support updating from the dashboard.',
};

/**
 * #8331 — the outcome of a `daemon_update_action`. Releases the in-flight request
 * (matching by requestId, so a late reply to an abandoned request cannot clear a
 * newer one), closes the confirm dialog on success, and turns a refusal into words.
 */
function handleDaemonUpdateActionResult(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerDaemonUpdateActionResultSchema.safeParse(msg);
  if (!parsed.success) return;
  const inFlight = get().daemonUpdateAction;
  if (!inFlight || inFlight.requestId !== parsed.data.requestId) return;
  clearDaemonUpdateWatchdog();
  if (parsed.data.ok) {
    set({ daemonUpdateAction: null, daemonUpdateConfirm: null, daemonUpdateError: null });
    return;
  }
  const code = parsed.data.code ?? '';
  const text = DAEMON_UPDATE_ERROR_TEXT[code] ?? parsed.data.message ?? `The daemon refused the request (${code || 'unknown'}).`;
  set({ daemonUpdateAction: null, daemonUpdateConfirm: null, daemonUpdateError: text });
}

/**
 * #5253 — self-hosted runner survey `runner_status_snapshot`: REPLACE the
 * stored runner survey and clear the loading flag. Same defensive,
 * full-replace, clear-loading-only-on-valid-parse contract as the host survey
 * handler above.
 */
function handleRunnerStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerRunnerStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ runnerStatus: parsed.data, runnerStatusLoading: false });
}

/**
 * #6133 (epic #5530) — containers & environments survey
 * `containers_status_snapshot`: REPLACE the stored survey and clear the loading
 * flag. Same defensive, full-replace, clear-loading-only-on-valid-parse contract
 * as the host/runner survey handlers above.
 */
function handleContainersStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerContainersStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ containersStatus: parsed.data, containersStatusLoading: false });
}

/**
 * #6139 (epic #5530) — per-repo runtime config survey
 * `repo_runtime_config_snapshot`: REPLACE the stored survey and clear the
 * loading flag. Same defensive, full-replace, clear-loading-only-on-valid-parse
 * contract as the host/runner/containers survey handlers above.
 */
function handleRepoRuntimeConfigSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerRepoRuntimeConfigSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ repoRuntimeConfig: parsed.data, repoRuntimeConfigLoading: false });
}

/**
 * #6135 (epic #5530) — BYOK pool survey `byok_pool_status_snapshot`: REPLACE the
 * stored snapshot and clear the loading flag. Same defensive, full-replace,
 * clear-loading-only-on-valid-parse contract as the sibling survey handlers.
 */
function handleByokPoolStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerByokPoolStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ byokPoolStatus: parsed.data, byokPoolStatusLoading: false });
}

/**
 * #6140 (epic #5530) — host prune survey `host_prune_status_snapshot`: REPLACE
 * the stored snapshot and clear the loading flag. Same defensive, full-replace,
 * clear-loading-only-on-valid-parse contract as the sibling survey handlers.
 */
function handleHostPruneStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerHostPruneStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ hostPruneStatus: parsed.data, hostPruneStatusLoading: false });
}

/**
 * #6136 (epic #5530) — iOS simulator survey `simulator_status_snapshot`: REPLACE
 * the stored snapshot and clear the loading flag. Same defensive, full-replace,
 * clear-loading-only-on-valid-parse contract as the sibling survey handlers.
 * `available:false` (off macOS / no xcrun) is a valid snapshot, not an error.
 */
function handleSimulatorStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSimulatorStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ simulatorStatus: parsed.data, simulatorStatusLoading: false });
}

/**
 * #6137 (epic #5530) — Android emulator survey `emulator_status_snapshot`:
 * REPLACE the stored snapshot and clear the loading flag. Same defensive,
 * full-replace, clear-loading-only-on-valid-parse contract as the iOS sibling.
 * `available:false` (no Android SDK) is a valid snapshot, not an error.
 */
function handleEmulatorStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerEmulatorStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ emulatorStatus: parsed.data, emulatorStatusLoading: false });
}

/**
 * #6138 (epic #5530) — WSL2 distro survey `wsl_status_snapshot`: REPLACE the
 * stored snapshot and clear the loading flag. Same defensive, full-replace,
 * clear-loading-only-on-valid-parse contract as the iOS/Android siblings.
 * `available:false` (off Windows / no wsl.exe) is a valid snapshot, not an error.
 */
function handleWslStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerWslStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ wslStatus: parsed.data, wslStatusLoading: false });
}

/**
 * #5499 (epic #5498) — Integrations survey `integration_status_snapshot`:
 * REPLACE the stored survey and clear the loading flag. Same defensive,
 * full-replace, clear-loading-only-on-valid-parse contract as the host and
 * runner survey handlers above.
 */
function handleIntegrationStatusSnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerIntegrationStatusSnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ integrationStatus: parsed.data, integrationStatusLoading: false });
}

/**
 * #5554 (epic #5159) — Skills inventory survey `skills_inventory_snapshot`:
 * REPLACE the stored inventory and clear the loading flag. Same defensive,
 * full-replace, clear-loading-only-on-valid-parse contract as the host /
 * runner / integration survey handlers above.
 */
function handleSkillsInventorySnapshot(msg: Record<string, unknown>, _get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSkillsInventorySnapshotSchema.safeParse(msg);
  if (!parsed.success) return;
  set({ skillsInventory: parsed.data, skillsInventoryLoading: false });
}

/**
 * #5500 — resolve one repo's pending Reindex state: drop the repoPath from
 * `reindexingRepoPaths` and record the outcome (ack counts or failure
 * message) in `reindexResults` for inline display. Shared by the success ack
 * and the INTEGRATION_ACTION_FAILED session_error — the same
 * clear-pending-on-either-outcome contract as the cancel_activity pair.
 */
function resolveReindex(
  get: MsgGet,
  set: MsgSet,
  repoPath: string,
  result: { counts: import('@chroxy/protocol').IntegrationActionCounts | null; error: string | null },
): void {
  const pending = new Set(get().reindexingRepoPaths);
  pending.delete(repoPath);
  set({
    reindexingRepoPaths: pending,
    reindexResults: { ...get().reindexResults, [repoPath]: { ...result, at: Date.now() } },
  });
}

/**
 * #5502 — same contract for the relay Re-run action, against its own bucket
 * (`relayRerunningRepoPaths` / `relayRerunResults`): a rerun outcome must
 * never clear, or be cleared by, a reindex on the same repoPath.
 */
function resolveRelayRerun(
  get: MsgGet,
  set: MsgSet,
  repoPath: string,
  result: { error: string | null },
): void {
  const pending = new Set(get().relayRerunningRepoPaths);
  pending.delete(repoPath);
  set({
    relayRerunningRepoPaths: pending,
    relayRerunResults: { ...get().relayRerunResults, [repoPath]: { ...result, at: Date.now() } },
  });
}

/**
 * #5500 — Reindex success ack: positive confirmation that the
 * `integration_action` repo_memory_reindex run completed, echoing the
 * request's repoPath (+ requestId) with the parsed index counts (`null` when
 * the server couldn't parse the CLI report — the row then shows a neutral
 * "reindexed" note and the next Refresh shows the cache truth). A malformed
 * ack is dropped (Zod safeParse) so the row keeps its honest pending state
 * rather than rendering a half-true breakdown.
 */
function handleIntegrationActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerIntegrationActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  // #5502: route by the echoed action — a relay re-run ack resolves the
  // rerun bucket, a reindex ack the reindex bucket. An unknown future
  // action's ack stays opaque (the protocol's forward-compat contract):
  // this client can't have pending state for an action it can't send, so
  // clearing either bucket would clobber the wrong row.
  if (parsed.data.action === 'repo_relay_rerun') {
    resolveRelayRerun(get, set, parsed.data.repoPath, { error: null });
    return;
  }
  if (parsed.data.action !== 'repo_memory_reindex') return;
  resolveReindex(get, set, parsed.data.repoPath, { counts: parsed.data.counts, error: null });
}

/**
 * #6134 (epic #5530) — resolve one environment's pending container action:
 * drop the environmentId from `containerActioningIds` and record the outcome
 * (resulting status, or a failure message) in `containerActionResults` for
 * inline display. Shared by the success ack and the CONTAINER_ACTION_FAILED
 * session_error — the same clear-pending-on-either-outcome contract as the
 * reindex / relay-rerun pairs.
 */
function resolveContainerAction(
  get: MsgGet,
  set: MsgSet,
  environmentId: string,
  result: { action: string; status: string | null; error: string | null; liveSessions?: boolean },
): void {
  const pending = new Set(get().containerActioningIds);
  pending.delete(environmentId);
  set({
    containerActioningIds: pending,
    containerActionResults: { ...get().containerActionResults, [environmentId]: { ...result, at: Date.now() } },
  });
}

/**
 * #6134 — container lifecycle action success ack: positive confirmation that
 * the `containers_action` stop / restart / destroy completed, echoing the
 * request's environmentId (+ action + resulting status). A malformed ack is
 * dropped (Zod safeParse) so the row keeps its honest pending state rather
 * than clearing on a half-true message.
 */
function handleContainersActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerContainersActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  resolveContainerAction(get, set, parsed.data.environmentId, {
    action: parsed.data.action,
    status: parsed.data.status ?? null,
    error: null,
  });
}

/**
 * #6135 slice 3 (epic #5530) — derive the pending/result TARGET id for a BYOK
 * pool action from its echoed `action` (+ `key` for recycle). Must match the id
 * `sendByokPoolAction` registers: 'drain' / 'recycle:<key>' / 'resize'. A
 * recycle with no key can't have a live pending entry, so it maps to the bare
 * action (a harmless no-op delete).
 */
function byokPoolActionTargetId(action: string, key: string | null | undefined): string {
  return action === 'recycle' && typeof key === 'string' && key.length > 0 ? `recycle:${key}` : action;
}

/**
 * #6135 slice 3 — resolve one BYOK pool action target's pending state: drop the
 * target id from `byokPoolActioningIds` and record the outcome (a human `note`,
 * or a failure message) in `byokPoolActionResults` for inline display. Shared by
 * the success ack and the BYOK_POOL_ACTION_FAILED session_error — the same
 * clear-pending-on-either-outcome contract as the container/reindex pairs.
 */
function resolveByokPoolAction(
  get: MsgGet,
  set: MsgSet,
  targetId: string,
  result: { action: string; note: string | null; error: string | null },
): void {
  const pending = new Set(get().byokPoolActioningIds);
  pending.delete(targetId);
  set({
    byokPoolActioningIds: pending,
    byokPoolActionResults: { ...get().byokPoolActionResults, [targetId]: { ...result, at: Date.now() } },
  });
}

/**
 * #6135 slice 3 — BYOK pool action success ack: positive confirmation that the
 * `byok_pool_action` drain / recycle / resize completed. Builds a human note
 * from the echoed result (drained/evicted counts, new limits) and clears the
 * matching target's pending state. A malformed ack is dropped (Zod safeParse) so
 * the row keeps its honest pending state rather than clearing on a half-true
 * message.
 */
function handleByokPoolActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerByokPoolActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  const { action, key, drained, evicted, limits } = parsed.data;
  let note: string;
  if (action === 'resize') {
    const caps = limits ? ` (caps now ${limits.maxPerKey}/key, ${limits.maxTotal} total)` : '';
    note = `Resized — evicted ${evicted ?? 0}${caps}`;
  } else {
    note = `${action === 'recycle' ? 'Recycled' : 'Drained'} — evicted ${drained ?? 0}`;
  }
  resolveByokPoolAction(get, set, byokPoolActionTargetId(action, key), { action, note, error: null });
}

/**
 * #6140 slice 2 (epic #5530) — resolve one host prune `kind`'s pending state:
 * drop it from `hostPruneActioningIds` and record the outcome in
 * `hostPruneActionResults`. Shared by the ack and the HOST_PRUNE_ACTION_FAILED
 * session_error.
 */
function resolveHostPruneAction(
  get: MsgGet,
  set: MsgSet,
  kind: string,
  result: { note: string | null; error: string | null },
): void {
  const pending = new Set(get().hostPruneActioningIds);
  pending.delete(kind);
  set({
    hostPruneActioningIds: pending,
    hostPruneActionResults: { ...get().hostPruneActionResults, [kind]: { kind, ...result, at: Date.now() } },
  });
}

/**
 * #6140 slice 2 — compact auto-unit byte format for the prune note, so it reads
 * consistently with the section's chips/tables (which use the same KiB/MiB/GiB
 * scaling) rather than always-MiB.
 */
function formatReclaimedBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 2 : 1)} ${units[i]}`;
}

/**
 * #6140 slice 2 — host prune success ack: builds a human note from removed counts
 * + reclaimed bytes (+ any per-resource failures) and clears the kind's pending
 * state. A malformed ack is dropped (Zod safeParse) so the row keeps its honest
 * pending state.
 */
function handleHostPruneActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerHostPruneActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  const { kind, removedContainers, removedImages, reclaimedBytes, failures } = parsed.data;
  let note = `Removed ${removedContainers} container${removedContainers === 1 ? '' : 's'}, ${removedImages} image${removedImages === 1 ? '' : 's'} (~${formatReclaimedBytes(reclaimedBytes)})`;
  if (failures.length > 0) note += ` — ${failures.length} failed`;
  resolveHostPruneAction(get, set, kind, { note, error: null });
}

/**
 * #6136 slice 3 (epic #5530) — resolve one simulator action target's pending
 * state: drop the `udid` from `simulatorActioningIds` and record the outcome in
 * `simulatorActionResults`. Shared by the success ack and the
 * SIMULATOR_ACTION_FAILED session_error.
 */
function resolveSimulatorAction(
  get: MsgGet,
  set: MsgSet,
  udid: string,
  result: { action: string; note: string | null; error: string | null },
): void {
  const pending = new Set(get().simulatorActioningIds);
  pending.delete(udid);
  set({
    simulatorActioningIds: pending,
    simulatorActionResults: { ...get().simulatorActionResults, [udid]: { ...result, at: Date.now() } },
  });
}

/**
 * #6136 slice 3 — simulator action success ack: builds a human note from the
 * echoed new state and clears the udid's pending state. A malformed ack is
 * dropped (Zod safeParse) so the row keeps its honest pending state.
 */
function handleSimulatorActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerSimulatorActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  const { action, udid, status } = parsed.data;
  // Append the echoed status only when it adds information — the happy path
  // (boot → "Booted", shutdown → "Shutdown") is implied by the action, so a
  // bare "Booted (Booted)" would be noise.
  const implied = action === 'boot' ? 'Booted' : 'Shutdown';
  const base = action === 'boot' ? 'Booted' : 'Shut down';
  const note = status && status !== implied ? `${base} (${status})` : base;
  resolveSimulatorAction(get, set, udid, { action, note, error: null });
}

/**
 * #6137 (epic #5530) — resolve one emulator action target's pending state: drop
 * the target (avd or serial) from `emulatorActioningIds` and record the outcome
 * in `emulatorActionResults`. Shared by the ack and the EMULATOR_ACTION_FAILED
 * session_error.
 */
function resolveEmulatorAction(
  get: MsgGet,
  set: MsgSet,
  targetId: string,
  result: { action: string; note: string | null; error: string | null },
): void {
  const pending = new Set(get().emulatorActioningIds);
  pending.delete(targetId);
  set({
    emulatorActioningIds: pending,
    emulatorActionResults: { ...get().emulatorActionResults, [targetId]: { ...result, at: Date.now() } },
  });
}

/**
 * #6137 — emulator action success ack: builds a human note ("Starting…" after a
 * boot, "Killed" after a kill) and clears the target's pending state. The target
 * id is the echoed avd (boot) or serial (kill). A malformed ack is dropped (Zod)
 * so the row keeps its honest pending state.
 */
function handleEmulatorActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerEmulatorActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  const { action, avd, serial, status } = parsed.data;
  const targetId = action === 'boot' ? avd : serial;
  if (!targetId) return;
  const note = action === 'boot' ? `Starting${status ? `… (${status})` : '…'}` : `Killed${status ? ` (${status})` : ''}`;
  resolveEmulatorAction(get, set, targetId, { action, note, error: null });
}

/**
 * #6138 (epic #5530) — resolve one WSL distro action target's pending state: drop
 * the distro name from `wslActioningIds` and record the outcome in
 * `wslActionResults`. Shared by the ack and the WSL_ACTION_FAILED session_error.
 */
function resolveWslAction(
  get: MsgGet,
  set: MsgSet,
  distro: string,
  result: { action: string; note: string | null; error: string | null },
): void {
  const pending = new Set(get().wslActioningIds);
  pending.delete(distro);
  set({
    wslActioningIds: pending,
    wslActionResults: { ...get().wslActionResults, [distro]: { ...result, at: Date.now() } },
  });
}

/**
 * #6138 — WSL action success ack: builds a human note ("Started" after a start,
 * "Terminated" after a terminate) and clears the distro's pending state. The
 * target id is the echoed distro name. A malformed ack is dropped (Zod) so the
 * row keeps its honest pending state.
 */
function handleWslActionAck(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerWslActionAckSchema.safeParse(msg);
  if (!parsed.success) return;
  const { action, distro, status } = parsed.data;
  if (!distro) return;
  // Append the echoed status only when it adds information — the happy path
  // (start → "running", terminate → "stopped") is implied by the action.
  const implied = action === 'start' ? 'running' : 'stopped';
  const base = action === 'start' ? 'Started' : 'Terminated';
  const note = status && status !== implied ? `${base} (${status})` : base;
  resolveWslAction(get, set, distro, { action, note, error: null });
}

/**
 * #5547: a `summarize_session_result` resolves the pending summarize promise
 * (keyed by the echoed requestId) so the awaiting create-session flow opens
 * with the brief seeded. The failure half (SUMMARIZE_FAILED) rejects the same
 * promise from the session_error branch below.
 */
function handleSummarizeSessionResult(msg: Record<string, unknown>): void {
  const parsed = ServerSummarizeSessionResultSchema.safeParse(msg);
  if (!parsed.success) return;
  const requestId = parsed.data.requestId;
  if (typeof requestId !== 'string' || !requestId) return;
  resolveSummarizeRequest(requestId, {
    summary: parsed.data.summary,
    truncated: Boolean(parsed.data.truncated),
  });
}

/**
 * #5821 — `billing_canary` broadcast. Validated via the shared schema (drop on
 * mismatch). Stores the snapshot; resets the per-connection dismissal ONLY when
 * the warning set changed (a new/cleared warning re-surfaces the banner) so an
 * unchanged re-broadcast doesn't un-dismiss what the user already dismissed.
 */
function handleBillingCanary(msg: Record<string, unknown>, get: MsgGet, set: MsgSet, _ctx: ConnectionContext): void {
  const parsed = ServerBillingCanarySchema.safeParse(msg);
  if (!parsed.success) return;
  const { eraStarted, defaultProvider, defaultBillingClass, warnings } = parsed.data;
  const snapshot = { eraStarted, defaultProvider, defaultBillingClass, warnings };
  const prev = get().billingCanary;
  // Signature over the FULL warning content (not just `code`): a reclassification
  // trip can emit multiple warnings sharing TUI_REPORTED_PROGRAMMATIC_COST but
  // differing in session/cost, and a code-only signature would mask that change
  // and leave a dismissed banner stale (#5829 / review). Serialize each warning's
  // identifying fields, order-independent.
  // #7103: the field join and the across-warnings join were LITERAL control
  // bytes (NUL and U+0001) written into this file. The NUL hid the dashboard's
  // central message switch from every NUL-sniffing code search — a sweep for
  // "every handler of X" silently skipped this file and concluded the handler
  // did not exist (#7086). compositeKey() is a length-prefixed plain-ASCII
  // encoding with the same collision-safety and no control characters, and
  // JSON.stringify keeps the sorted list unambiguous across warnings.
  const sig = (s: typeof snapshot | null) =>
    s
      ? JSON.stringify(
          s.warnings
            .map((w) => compositeKey(w.code, w.sessionId ?? '', w.costUsd ?? '', w.message))
            .sort(),
        )
      : '';
  const changed = sig(prev) !== sig(snapshot);
  set(changed ? { billingCanary: snapshot, billingBannerDismissed: false } : { billingCanary: snapshot });
}

/**
 * Map of message type → handler function for the simplest, most self-contained
 * cases. handleMessage() dispatches to this map first; unmatched types fall
 * through to the legacy switch statement below.
 */
const HANDLERS: Record<string, Handler> = {
  billing_canary: handleBillingCanary,
  pong: handlePong,
  // raw / raw_background / terminal_output — migrated to the shared dispatch
  // table (#6449 slice 1; runDispatch handles them before this HANDLERS map).
  terminal_size: handleTerminalSize,
  // #6823: `@`-picker data source (files + MCP resources). Not in the shared
  // store-core dispatch table, so it's handled here in the dashboard's map.
  file_list: handleFileList,
  token_rotated: handleTokenRotated,
  pairing_refreshed: handlePairingRefreshed,
  // checkpoint_restored — migrated to the shared dispatch table (#5618; runDispatch).
  // web_feature_status / web_task_list migrated to the shared dispatch table
  // (#5556 slice 2)
  // conversations_list — migrated to the shared dispatch table (#5618; runDispatch).
  // thinking_level_changed — migrated to the shared dispatch table (#7807; runDispatch).
  prompt_evaluator_changed: handlePromptEvaluatorChanged,
  chroxy_context_hint_changed: handleChroxyContextHintChanged,
  session_preamble_changed: handleSessionPreambleChanged,
  // #3188: auto-evaluator broadcast events (#3186 emit, #3208 schema)
  evaluator_rewrite: handleEvaluatorRewrite,
  evaluator_clarify: handleEvaluatorClarify,
  skills_list: handleSkillsList,
  skill_changed: handleSkillChanged,
  skill_activated: handleSkillActivated,
  skill_trust_accepted: handleSkillTrustAccepted,
  skill_deactivated: handleSkillDeactivated,
  skill_trust_request: handleSkillTrustRequest,
  skill_trust_granted: handleSkillTrustGranted,
  skill_trust_grant_ok: handleSkillTrustGrantOk,
  // permission_mode_changed — migrated to the shared dispatch table (#5618; runDispatch).
  // available_permission_modes / session_updated / agent_busy migrated to the
  // shared store-core dispatch table (#5556)
  session_switched: handleSessionSwitched,
  claude_ready: handleClaudeReady,
  // agent_idle — migrated to the shared dispatch table (#5618; runDispatch).
  stream_start: handleStreamStart,
  stream_delta: handleStreamDelta,
  stream_end: handleStreamEnd,
  // #6861 — `#`-prefix composer quick-append ack.
  append_memory_result: handleAppendMemoryResult,
  // #6867 (epic #6760) — dashboard memory panel: merged CLAUDE.md stack reply.
  memory_stack_result: handleMemoryStackResult,
  // #6975: the `@`-picker's MCP resource read.
  mcp_resource_content: handleMcpResourceContent,
  // #6777 — the Agents tab's agent detail dialog.
  agent_detail: handleAgentDetail,
  tool_start: handleToolStart,
  tool_input_delta: handleToolInputDelta,
  tool_result: handleToolResult,
  permission_request: handlePermissionRequest,
  permission_resolved: handlePermissionResolved,
  // budget_warning — migrated to the shared dispatch table (#5618; runDispatch).
  budget_exceeded: handleBudgetExceeded,
  // budget_resumed migrated to the shared store-core dispatch table (#5556)
  server_error: handleServerError,
  // server_shutdown — migrated to the shared dispatch table (#5618; runDispatch).
  // #5163 (epic #5159): Control Room live activity tree.
  activity_snapshot: handleActivitySnapshot,
  activity_delta: handleActivityDelta,
  // #5277: positive ack correlating a cancel_activity request to its outcome.
  cancel_activity_ack: handleCancelActivityAck,
  // #5510 (epic #5509): pairing-approval primitive — host-surface fan-out.
  pair_pending: handlePairPending,
  pair_resolved: handlePairResolved,
  // #6471 (epic #6469): opt-in IDE workspace symbol table snapshot.
  symbols_snapshot: handleSymbolsSnapshot,
  // #6475 (epic #6469): opt-in IDE go-to-definition result.
  symbol_location: handleSymbolLocation,
  // #6474 (epic #6469): opt-in IDE find-in-project results (distinct wire type
  // from the cross-session `search_results` handled by the shared dispatch table).
  code_search_results: handleSearchResults,
  // #6477 (epic #6469): opt-in IDE find-all-references result.
  references_result: handleReferencesResult,
  // #5175 (epic #5170): Host/Repo Status Control Room survey snapshot.
  host_status_snapshot: handleHostStatusSnapshot,
  // Mailbox (#5914 follow-up): Control Room "Mailbox" tab survey snapshot.
  mailbox_status_snapshot: handleMailboxStatusSnapshot,
  // #5969 (epic #5422 phase 4): mission-control external-session survey snapshot.
  external_sessions_snapshot: handleExternalSessionsSnapshot,
  // #5966 (epic #5422 phase 5): Control Room repo-events survey snapshot.
  repo_events_snapshot: handleRepoEventsSnapshot,
  // #7344: the session's pull-request / CI status (display slice).
  session_pr_status: handleSessionPrStatus,
  // #7430: the same session's unresolved review-thread count, on its own clock.
  session_pr_threads: handleSessionPrThreads,
  github_webhook_config: handleGithubWebhookConfig,
  // #6536 (PR-2 of #5966): live repo-events delta appended to the pane.
  repo_events_delta: handleRepoEventsDelta,
  // #6691 (S-3): orchestration Runs tab (dashboard-only v1) — list survey,
  // pull-only run detail, live run delta (store-core reducers), action ack.
  orchestration_runs_snapshot: handleOrchestrationRunsSnapshot,
  orchestration_run_snapshot: handleOrchestrationRunSnapshot,
  orchestration_run_delta: handleOrchestrationRunDelta,
  orchestration_action_ack: handleOrchestrationActionAck,
  // #6871: scheduled-task registry snapshot (also the mutation ack).
  scheduled_tasks: handleScheduledTasks,
  // #8331: daily-daemon update banner (strict-primary clients only).
  daemon_update_status: handleDaemonUpdateStatus,
  daemon_update_confirm_required: handleDaemonUpdateConfirmRequired,
  daemon_update_action_result: handleDaemonUpdateActionResult,
  // #6543 (IDE P3 feature B): pulled full redacted tool input for a pre-write diff.
  permission_input: handlePermissionInput,
  // #6772: reply to query_permission_audit — the SettingsPanel "Permission history" view.
  permission_audit_result: handlePermissionAuditResult,
  session_preset_snapshot: handleSessionPresetSnapshot,
  // #5253: self-hosted runner Control Room survey snapshot.
  runner_status_snapshot: handleRunnerStatusSnapshot,
  containers_status_snapshot: handleContainersStatusSnapshot,
  // #6139 (epic #5530): Control Room per-repo runtime config survey snapshot.
  repo_runtime_config_snapshot: handleRepoRuntimeConfigSnapshot,
  // #6135 (epic #5530): Control Room BYOK pool survey snapshot.
  byok_pool_status_snapshot: handleByokPoolStatusSnapshot,
  // #6140 (epic #5530): Control Room host prune survey snapshot.
  host_prune_status_snapshot: handleHostPruneStatusSnapshot,
  // #6136 (epic #5530): Control Room iOS simulator survey snapshot.
  simulator_status_snapshot: handleSimulatorStatusSnapshot,
  // #6137 (epic #5530): Control Room Android emulator survey snapshot.
  emulator_status_snapshot: handleEmulatorStatusSnapshot,
  // #6138 (epic #5530): Control Room WSL2 distro survey snapshot.
  wsl_status_snapshot: handleWslStatusSnapshot,
  // #5499 (epic #5498): Control Room Integrations survey snapshot.
  integration_status_snapshot: handleIntegrationStatusSnapshot,
  skills_inventory_snapshot: handleSkillsInventorySnapshot,
  // #5500: positive ack correlating an integration_action (repo-memory
  // Reindex) request to its outcome.
  integration_action_ack: handleIntegrationActionAck,
  // #6134 (epic #5530): positive ack correlating a containers_action (stop /
  // restart / destroy) request to its outcome.
  containers_action_ack: handleContainersActionAck,
  // #6135 (epic #5530): positive ack correlating a byok_pool_action (drain /
  // recycle / resize) request to its outcome.
  byok_pool_action_ack: handleByokPoolActionAck,
  // #6140 (epic #5530): positive ack correlating a host_prune_action to its outcome.
  host_prune_action_ack: handleHostPruneActionAck,
  // #6136 (epic #5530): positive ack correlating a simulator_action (boot /
  // shutdown) request to its outcome.
  simulator_action_ack: handleSimulatorActionAck,
  // #6137 (epic #5530): positive ack correlating an emulator_action (boot /
  // kill) request to its outcome.
  emulator_action_ack: handleEmulatorActionAck,
  // #6138 (epic #5530): positive ack correlating a wsl_action (start /
  // terminate) request to its outcome.
  wsl_action_ack: handleWslActionAck,
  // #5547: one-shot session-summary result; resolves the pending summarize
  // promise so the create-session flow can open with the brief seeded.
  summarize_session_result: handleSummarizeSessionResult,
};

// ---------------------------------------------------------------------------
// handleMessage — main message dispatch
// ---------------------------------------------------------------------------

// #10421: a restored tab can miss stream_end when it loses focus. An idle
// broadcast has no turn ID. Ask for a snapshot taken AFTER observing the
// conflict, with at most one outstanding check for that stream. The request
// neither subscribes nor replays history.
const TAB_IDLE_PREFIX = 'tab-idle';

function noteLiveTurn(id: string): void {
  _liveTurnSessions.add(id);
  // Even a reused message ID cannot inherit an earlier idle observation.
  if (getStore().getState().sessionStates[id]?.tabIdleCheck) {
    updateSession(id, () => ({ tabIdleCheck: undefined }));
  }
}

function checkBackgroundStreams(socket: WebSocket, ids: string[]): void {
  const state = getStore().getState();
  if (!state.activeSessionId || state.serverCapabilities?.sessionRosterRequestIdV1 !== true ||
      !socket || socket !== state.socket || socket.readyState !== WebSocket.OPEN) return;
  // One roster query covers every conflicting row in the same broadcast.
  let requestId: string | undefined;
  for (const id of ids) {
    const session = state.sessionStates[id];
    const streamId = session?.streamingMessageId;
    if (!streamId || streamId === 'pending' || !session.isIdle || id === state.activeSessionId || isSessionReplaying(id)) continue;
    const createdAt = state.sessions.find(row => row.sessionId === id)?.createdAt;
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) continue;
    const prior = session.tabIdleCheck;
    const retry = prior?.streamId === streamId && prior.attempt === connectionAttemptId;
    // Only a busy first answer permits one more check on a subsequent idle signal.
    if (retry && (prior.phase !== 'busy' || prior.createdAt !== createdAt)) continue;
    if (!requestId) {
      requestId = nextMessageId(TAB_IDLE_PREFIX);
      if (!wsSend(socket, { type: 'list_sessions', requestId })) return;
    }
    const tabIdleCheck: SessionState['tabIdleCheck'] = {
      streamId, requestId, createdAt, attempt: connectionAttemptId, phase: retry ? 'rechecking' : 'checking',
    };
    updateSession(id, () => ({ tabIdleCheck }));
  }
}

function confirmBackgroundIdle(socket: WebSocket, requestId: string, rows: unknown): void {
  const state = getStore().getState();
  if (socket !== state.socket || !Array.isArray(rows)) return;
  for (const [id, session] of Object.entries(state.sessionStates)) {
    const check = session.tabIdleCheck;
    if (!check || check.requestId !== requestId || check.attempt !== connectionAttemptId ||
        (check.phase !== 'checking' && check.phase !== 'rechecking')) continue;
    const row = rows.find(r => r?.sessionId === id);
    const matches = row?.createdAt === check.createdAt && id !== state.activeSessionId &&
      session.streamingMessageId === check.streamId && session.isIdle && !isSessionReplaying(id);
    const phase = matches && row.isBusy === false ? 'confirmed'
      : matches && row.isBusy === true && check.phase === 'checking' ? 'busy' : 'inconclusive';
    updateSession(id, () => ({ tabIdleCheck: { ...check, phase } }));
  }
}

/**
 * Handles a parsed WebSocket message. Extracted from the socket.onmessage
 * closure so it can be tested directly with raw JSON payloads.
 *
 * Reads/writes store via getStore().getState()/setState() and
 * module-level helpers (updateSession, updateActiveSession, nextMessageId, etc).
 * The few variables that were closured in connect() are accessed via _connectionContext.
 */
const inputStatusRecoveries = new WeakMap<WebSocket, InputStatusRecovery>();

export function handleMessage(raw: unknown, ctxOverride?: ConnectionContext, encryptedFrame = false): void {
  // A delayed check must never replace the roster or trigger input recovery.
  if (isWireMessage(raw) && raw.type === 'session_list' && typeof raw.requestId === 'string' &&
      raw.requestId.startsWith(TAB_IDLE_PREFIX + '-')) {
    const socket = (ctxOverride ?? _connectionContext)?.socket;
    if (socket) confirmBackgroundIdle(socket, raw.requestId, raw.sessions);
    return;
  }
  // #7519 — one dispatched frame, one provenance scope. Every append the frame
  // causes (through ANY handler, including ones added later) is recorded by
  // `updateSession`'s observation hook against this frame's `historySeq`, so the
  // deferred replay swap can put the replayed entries back in history order and
  // leave the live racers after them instead of returning the tail in whatever
  // order the two interleaved.
  //
  // The `finally` is load-bearing, not tidiness: a scope left open past the
  // dispatch would stamp REPLAYED on the next store-driven append, and the
  // nearest one is the optimistic bubble a user types mid-replay — the live
  // racer #7420/#7492 exist to protect.
  beginReplayFrame(raw);
  try {
    dispatchFrame(raw, ctxOverride, encryptedFrame);
    const ctx = ctxOverride ?? _connectionContext;
    if (ctx?.socket && isWireMessage(raw)) {
      if (raw.type === 'session_activity' && raw.isBusy === false && typeof raw.sessionId === 'string' &&
          raw.replayed !== true && typeof raw.historySeq !== 'number') {
        checkBackgroundStreams(ctx.socket, [raw.sessionId]);
      }
      let recovery = inputStatusRecoveries.get(ctx.socket);
      if (!recovery) {
        recovery = new InputStatusRecovery();
        inputStatusRecoveries.set(ctx.socket, recovery);
      }
      for (const query of recovery.afterFrame(raw, getStore().getState().sessionStates)) {
        wsSend(ctx.socket, query);
      }
    }
  } finally {
    endReplayFrame();
  }
}

function dispatchFrame(raw: unknown, ctxOverride?: ConnectionContext, encryptedFrame = false): void {
  const ctx = ctxOverride ?? _connectionContext;
  if (!ctx) return;
  if (!isWireMessage(raw)) return;
  const msg = raw;

  const get = () => getStore().getState();
  const set: (s: Partial<ConnectionState> | ((state: ConnectionState) => Partial<ConnectionState>)) => void =
    (s) => getStore().setState(s as ConnectionState);

  // #6863 — read-only transcript viewer interception. MUST run before the
  // activity-bump block, runDispatch, and the HANDLERS map/switch below —
  // every one of those keys off `sessionStates`, which a transcript's
  // conversationId never has an entry in. See `applyTranscriptFrame`'s doc
  // comment (near `_pendingTranscriptFetches`, above) for the full rationale,
  // including the id-namespace invariant the `!get().sessionStates[...]`
  // fail-safe below defends: a frame for a KNOWN LIVE session is never
  // diverted, whatever the pending set says.
  if (
    (msg.type === 'history_replay_start' || msg.type === 'message' || msg.type === 'history_replay_end') &&
    typeof msg.sessionId === 'string' &&
    isTranscriptFramePending(msg.sessionId) &&
    !get().sessionStates[msg.sessionId]
  ) {
    applyTranscriptFrame(msg, get, set);
    return;
  }

  // #3758 — bump lastClientActivityAt for activity-bearing events BEFORE
  // any per-case handler runs. Doing it here keeps the bump in one place
  // instead of threading it through every stream_*/tool_*/message handler.
  // Mirrors the logic in packages/app/src/store/message-handler.ts.
  //
  // #3899 — any activity event also dismisses an outstanding inactivity
  // warning: by definition the silence has ended, so the chip should
  // disappear without waiting for the user to dismiss it manually.
  //
  // #4466 — gate on the replay set. switch_session on the server replays
  // every past event in the target session through this handler, and a
  // replayed tool_start / message / result is NOT fresh activity. Without
  // this gate the act of switching tabs:
  //   1) bumps lastClientActivityAt to Date.now(), so "Working… last
  //      activity Ns ago" resets to 1s no matter how idle the session was;
  //   2) wipes inactivityWarning, so the "Agent quiet for 46m 32s · Status
  //      update?" chip disappears without the user ever seeing it again.
  // The live activity events that arrive after the LAST history_replay_end
  // closes the window still bump correctly — verified by the regression-guard
  // tests in message-handler.test.ts.
  //
  // #4493 — gate per target session id, not a module flag. `replayHistory()`
  // chunks over setImmediate, so live broadcasts from session B can interleave
  // with A's replay. A module-wide boolean would wrongly suppress B's live
  // activity bump for the duration of A's replay.
  //
  // #7497 — and per-session DEPTH, not membership: two forceFull replays of one
  // session overlap (`subscribe_sessions` + `switch_session`), and the Set this
  // used to read was deleted by the FIRST end. Replay #2's tail then bumped the
  // timestamp and dismissed the chip off REPLAYED events — #4466's own symptom,
  // in the interleave its gate did not cover.
  // #10074 -- mark a live turn for the completion notice. Replayed frames (stamped
  // `replayed`/`historySeq`) never mark; `result`/`stream_end`/`tool_result` end or
  // trail a turn rather than start one.
  if (msg.type !== 'result' && msg.type !== 'stream_end' && msg.type !== 'tool_result' &&
    typeof msg.historySeq !== 'number' && msg.replayed !== true && (
    isActivityEvent(msg.type) ||
    msg.type === 'agent_busy' ||
    (msg.type === 'session_activity' && msg.isBusy === true)
  )) {
    const liveId = (typeof msg.sessionId === 'string' && msg.sessionId) || get().activeSessionId;
    // Deliberately NOT gated on replay state or session existence (mirrors the app):
    // live frames interleave with a session's history replay, and the replay stamp
    // above already excludes replayed ones. The result handler gates on the session.
    if (liveId) noteLiveTurn(liveId);
  }
  // A client that connects mid-turn may see no live frame before the result (the
  // turn so far arrives as replay); the snapshot says the session is busy.
  if (msg.type === 'session_list' && Array.isArray(msg.sessions)) {
    for (const entry of msg.sessions as Array<Record<string, unknown>>) {
      if (entry && entry.isBusy === true && typeof entry.sessionId === 'string') {
        noteLiveTurn(entry.sessionId);
      }
    }
  }

  if (isActivityEvent(msg.type)) {
    const targetId = (typeof msg.sessionId === 'string' && msg.sessionId) || get().activeSessionId;
    if (targetId && get().sessionStates[targetId] && !isSessionReplaying(targetId)) {
      updateSession(targetId, (ss) => {
        const patch: Partial<SessionState> = { lastClientActivityAt: Date.now() };
        if (ss.inactivityWarning) patch.inactivityWarning = null;
        return patch;
      });
    }
  }

  if (msg.type === 'permission_request' || msg.type === 'permission_resolved' || msg.type === 'permission_expired') {
    _updateMcpServerOpTrustWait(msg, resolveSessionId(msg, get().activeSessionId));
  }

  // Resolve receipts before applying the full list as a session patch.
  if (msg.type === 'mcp_servers') {
    // The ordinary broadcast may already have settled the remove callback and
    // unmounted its row. Keep this requester-only caveat at panel level.
    const warning = (msg as { warning?: unknown }).warning;
    const sessionId = resolveSessionId(msg, get().activeSessionId);
    if (typeof warning === 'string' && warning.length > 0 && sessionId) {
      set({ mcpConfigWarnings: { ...get().mcpConfigWarnings, [sessionId]: warning } });
    }
    // Broadcasts, subscription snapshots and other requests' receipts can
    // all include the same row mid-operation. Still render every update.
    const requestId = (msg as { requestId?: unknown }).requestId;
    if (typeof requestId === 'string' && requestId.length > 0) {
      _resolvePendingMcpServerOp(requestId, { ok: true });
    } else if (get().serverCapabilities?.mcpServerOpRequestIdV1 !== true) {
      _resolveMcpServerOpsFromBroadcast(sessionId, (msg as { servers?: unknown }).servers);
    }
  }

  // #5556 — shared dispatch table first. A hit handles the message and
  // returns; a miss falls through to the dashboard's own HANDLERS map +
  // switch below, keeping migration incremental.
  if (msg.type === 'auth_bootstrap') {
    applySettledCredential(ctx, credentialSettlements.get(ctx)?.confirm(handleAuthBootstrap(msg).sessionToken, encryptedFrame) ?? null);
  }

  // The acknowledgment follows the mode broadcast and identifies exactly which
  // press succeeded. A broadcast alone could belong to another client.
  if (msg.type === 'session_action_ack' && typeof msg.requestId === 'string') {
    const sessionId = resolveSessionId(msg, get().activeSessionId);
    settlePermissionModeNotice({
      requestId: msg.requestId,
      frameSessionId: sessionId,
      viewedSessionId: get().activeSessionId,
      addInfoNotification: (m) => get().addInfoNotification(m),
      getInfoNotifications: () => get().infoNotifications ?? [],
      dismissInfoNotification: (id) => get().dismissInfoNotification(id),
    });
    return;
  }

  const newThreadPending = get().failedRestoreNewThreadPending;
  if (newThreadPending && msg.requestId === newThreadPending.requestId && ['error', 'server_error', 'session_error', 'rate_limited'].includes(msg.type)) {
    set({ failedRestoreNewThreadPending: null, failedRestoreNewThreadResult: {
      sourceSessionId: newThreadPending.sessionId, ok: false,
      code: typeof msg.code === 'string' ? msg.code : msg.type,
      message: typeof msg.message === 'string' ? msg.message : 'Could not start a new thread.',
    } });
    return;
  }

  const failedRestorePending = get().failedRestoreActionPending;
  const recoveryError = ['error', 'server_error', 'session_error', 'rate_limited'].includes(msg.type);
  const actionError = failedRestorePending && msg.requestId === failedRestorePending.requestId && recoveryError;
  if (recoveryError && (get().failedRestoresLoading || actionError)) {
    set({ failedRestoresLoading: false });
    if (msg.type === 'rate_limited') {
      const delay = typeof msg.retryAfterMs === 'number' && Number.isFinite(msg.retryAfterMs) ? Math.max(0, msg.retryAfterMs) : 1000;
      const socket = get().socket;
      set({ failedRestoresRetryAt: Date.now() + delay });
      setTimeout(() => { if (get().socket === socket) get().requestFailedRestores(); }, delay);
    }
  }
  if (actionError) {
    set({ failedRestoreActionPending: null, failedRestoreActionResult: {
      action: failedRestorePending.action, ok: false,
      count: failedRestorePending.totals?.count ?? 0, kept: failedRestorePending.totals?.kept ?? 0,
      failed: (failedRestorePending.totals?.failed ?? 0) + 1,
      code: typeof msg.code === 'string' ? msg.code : msg.type,
      message: typeof msg.message === 'string' ? msg.message : 'The recovery action could not be completed.',
    } });
    if (msg.type !== 'rate_limited') get().requestFailedRestores();
    return;
  }

  if (['error', 'server_error', 'session_error', 'rate_limited'].includes(msg.type) &&
      get().settleChatOpenError(msg.requestId, msg.type === 'rate_limited' ? msg.retryAfterMs : undefined)) return;

  if (runDispatch(_dispatchTable, msg, _dispatchAdapter)) return;

  // Dispatch to the handler map next — extracted, self-contained cases.
  const handler = HANDLERS[msg.type];
  if (handler) {
    handler(msg, get, set, ctx);
    return;
  }

  switch (msg.type) {

    case 'auth_ok': {
      markCredentialSuspect(credentialKey(ctx), null);
      // Reset replay flags — fresh auth means clean slate (#4493/#7497: clear
      // every per-session replay window so a reconnect doesn't leave a stale
      // one gating future activity bumps; `resetReplayReconcile` below IS that
      // clear now that the refcount is the only flag).
      // #5555.4 — clear any in-progress replay BASELINE (a rebuild that never
      // saw its history_replay_end before the socket dropped). Cursors are
      // intentionally RETAINED so this reconnect's replay can be incremental.
      resetReplayReconcile();
      // #5555.5 — a successful auth is the ONLY proof the link is healthy, so
      // reset the close/error-path backoff ladder here (not on socket-open). A
      // socket that opens but never authenticates keeps climbing the ladder.
      resetReconnectAttempt();
      // Pairing keeps its timeout until the post-handshake credential arrives.
      // Track this URL as successfully connected
      lastConnectedUrl = ctx.url;
      // #4766: full wire-shape decode lives in the shared parser
      // (handleAuthOk + parseConnectedClients). The dashboard assembles the
      // platform-specific `set()` patch from the parsed payload below.
      const auth = sharedAuthOk(msg);
      const clients = sharedParseConnectedClients(msg.connectedClients, auth.myClientId);

      // Keep the current credential until the post-auth bootstrap settles pairing.
      const effectiveToken = ctx.token;
      const settlement = new CredentialSettlement(ctx.token, auth, ctx.isPairing);
      credentialSettlements.set(ctx, settlement);
      if (!settlement.paired) clearHandshakeTimer();
      if (ctx.serverId === undefined) ctx.serverId = get().serverRegistry?.find(s => s.id === get().activeServerId && connectionMatchesEndpoint({ url: s.wsUrl, token: s.token }, ctx.url))?.id ?? null;
      if (!settlement.supported) {
        clearHandshakeTimer();
        setPendingPairingIdentityKey(null);
        set({ connectionPhase: 'disconnected', socket: null, userDisconnected: true, connectionError: 'This server must be updated before pairing this device.' });
        _pendingKeyPair = null;
        _pendingSalt = null;
        ctx.socket.close();
        break;
      }
      // #5356: exposure snapshot (non-loopback bind / public quick tunnel).
      // Read off the raw message — the auth_ok schema is passthrough and the
      // shared parser predates the field. Absent/malformed → null (no banner).
      const rawExposure = (msg as { exposure?: { lanBind?: unknown; quickTunnel?: unknown } }).exposure;
      const serverExposure =
        rawExposure && typeof rawExposure === 'object'
          ? { lanBind: rawExposure.lanBind === true, quickTunnel: rawExposure.quickTunnel === true }
          : null;

      // #5821: billing-canary snapshot seed from auth_ok. Validated via the
      // shared schema so a malformed/absent field → null (no banner). Live
      // changes arrive via the `billing_canary` broadcast handled below.
      const rawBillingCanary = (msg as { billingCanary?: unknown }).billingCanary;
      const billingCanarySeed = rawBillingCanary
        ? (BillingCanarySnapshotSchema.safeParse(rawBillingCanary).success
            ? BillingCanarySnapshotSchema.parse(rawBillingCanary)
            : null)
        : null;

      // #8268 — stale-bundle verdict. `auth_ok.dashboardBuildId` is the id of the
      // bundle the daemon serves NOW; the page's own id came from the HTML it loaded.
      const rawDashboardBuildId = (msg as { dashboardBuildId?: unknown }).dashboardBuildId;
      const staleBundle = isOwnDaemonUrl(ctx.url)
        ? detectStaleBundle({
            clientVersion: getClientVersion(),
            clientBuildId: getClientBuildId(),
            serverVersion: auth.serverVersion,
            serverBuildId: typeof rawDashboardBuildId === 'string' && rawDashboardBuildId ? rawDashboardBuildId : null,
          })
        : null;

      // On reconnect, preserve messages and terminal buffer
      const connectedState = {
        viewingCachedSession: false,
        wsUrl: ctx.url,
        apiToken: effectiveToken,
        claudeReady: false,
        serverMode: auth.serverMode,
        sessionCwd: auth.sessionCwd,
        defaultCwd: auth.defaultCwd,
        serverVersion: auth.serverVersion,
        latestVersion: auth.latestVersion,
        serverCommit: auth.serverCommit,
        serverProtocolVersion: auth.protocolVersion,
        serverResultTimeoutMs: auth.resultTimeoutMs,
        streamStallTimeoutMs: auth.streamStallTimeoutMs,
        streamingMessageId: null,
        myClientId: auth.myClientId,
        connectedClients: clients,
        connectionError: null as string | null,
        connectionRetryCount: 0,
        reconnectRetryAt: null,
        // #8268 — is this page a bundle from before the update this daemon is
        // running? Judged only against the daemon that served the page.
        staleBundle,
        // Clear shutdown / startup state on successful connect
        serverPhase: null,
        tunnelProgress: null,
        serverExposure,
        startupRestoreReport: null,
        billingCanary: billingCanarySeed,
        shutdownReason: null,
        restartEtaMs: null,
        restartingSince: null,
        webFeatures: auth.webFeatures,
        serverCapabilities: auth.serverCapabilities,
        // #6999: a fresh auth may present a different (possibly primary)
        // token — don't carry a stale "forbidden" verdict across reconnects.
        mcpConfigForbiddenNonPrimary: false,
      };
      if (ctx.isReconnect) {
        set(connectedState);
      } else {
        set({
          ...connectedState,
          // #5356: a fresh (non-reconnect) connection re-surfaces the
          // exposure banner; silent reconnects keep the user's dismissal.
          exposureBannerDismissed: false,
          // #5821: same for the billing banner — fresh connect re-surfaces it.
          billingBannerDismissed: false,
          // #7555 — `messages` / `terminalRawBuffer` moved into the
          // `createEmptyFlatSessionMirror()` spread inside the marked block
          // below (they are two of the twelve FLAT_SESSION_FIELDS).
          // `terminalBuffer` is connection-scoped, not a session mirror, so it
          // stays here.
          terminalBuffer: '',
          sessions: [],
          activeSessionId: null,
          // #7470 authok-reset-start — the roster wipe and everything scoped to
          // it, in one marked block. The marker opens above `sessionStates: {}`
          // itself (#7495) so the structural detector in
          // `session-destroy-prunes-pr-maps.test.ts` can see this removal is
          // accounted for.
          sessionStates: {},
          // The per-session PR/CI maps go with the roster this branch empties,
          // and this is a SITE rather than a case the removedIds prune covers. `removedIds` is a diff against
          // `Object.keys(sessionStates)` (store-core `buildSessionListPatches`),
          // so once the roster is empty there is nothing to diff: the next
          // `session_list` yields `removedIds = []`, the `removedIds.length > 0`
          // guard skips the prune block, and anything left here is permanently
          // unprunable for the life of the tab.
          //
          // Reached by Disconnect → Connect to the same server: `disconnect()`
          // clears `lastConnectedUrl` while preserving the session roster, so
          // `isReconnect = (lastConnectedUrl === url)` is false and this branch
          // runs. `scheduleRetry` re-entering `connect()` with `_retryCount > 0`
          // is a second route to it. Only the NON-reconnect branch clears — a
          // silent reconnect keeps `sessionStates`, so the snapshots it
          // describes are still true and blanking them would wipe a chip the
          // user is reading on every transient drop.
          sessionPrStatus: {},
          sessionPrStatusLoading: {},
          sessionPrStatusRequestedAt: {},
          sessionPrThreads: {},
          sessionPrThreadsLoading: {},
          // #7478 / #7483 — same reasoning, same site: this branch empties the
          // roster, so anything session-scoped left behind is unprunable for
          // the life of the tab. The seed is owed to a session that no longer
          // exists, and a "Cancelling…" key can never be acked on a connection
          // that no longer knows the session.
          pendingServerSeed: {},
          folderTrust: {},
          folderTrustPending: {},
          folderTrustError: {},
          folderTrustNotice: {},
          mcpConfigWarnings: {},
          cancellingActivityIds: new Set<string>(),
          // #7555 — the FLAT session mirror goes with the roster too, and for
          // the same mechanical reason one level over: those twelve fields hold
          // the ACTIVE session's value, `activeSessionId` is nulled two lines
          // up, and `updateSession` only re-writes them for a session that
          // EXISTS. So anything left here describes a session this branch just
          // deleted — a Stop button and a Working banner on a dashboard with no
          // session, until the user creates one.
          //
          // Only the NON-reconnect branch, exactly as above: a silent reconnect
          // keeps `sessionStates`, so its mirror still describes a live session
          // and blanking it would wipe the transcript the user is reading on
          // every transient drop. (`connectedState` above already re-resets
          // `claudeReady` / `streamingMessageId` on BOTH branches — a dropped
          // socket invalidates readiness and any in-flight stream id
          // regardless. This spread agrees with it.)
          ...createEmptyFlatSessionMirror(),
          // #8488 — the per-active-session panels (permission-audit history,
          // memory stack) go with the roster for the same reason: this branch
          // nulls `activeSessionId` and empties `sessionStates`, so any panel
          // data describes a session it just deleted. `auth_ok` is the first
          // frame on the new socket, so this cannot wipe the answer to a pull
          // sent on it. Non-reconnect only: a silent reconnect keeps its roster.
          ...createEmptySessionPanels(),
          // #7470 authok-reset-end
          customAgents: [],
        });
      }
      // #8268 — an update landed under this window. Reload now if that loses
      // nothing; otherwise the persistent "Chroxy was updated" banner (driven by
      // `staleBundle` above) is what the user acts on.
      if (staleBundle) handleStaleBundle(staleBundle);
      // #5555 — fold the static permission-mode enum out of auth_ok when the
      // server provided it, so we don't have to wait for the discrete
      // `available_permission_modes` burst frame. Older servers omit the field
      // (null) and the discrete frame still lands; new servers send both and
      // this just wins the race harmlessly (idempotent set).
      if (auth.availablePermissionModes) {
        const modes = auth.availablePermissionModes;
        // #8224 — filed under the provider the roster describes (null from an
        // older server → the untagged bucket, like the discrete frame).
        set((s) => ({
          permissionModesByProvider: mergePermissionModesByProvider(
            s.permissionModesByProvider,
            auth.availablePermissionModesProvider,
            modes,
          ),
        }));
      }

      // #5555 (auth_bootstrap) — when the server advertises the bootstrap
      // capability it pushes an `auth_bootstrap` burst frame carrying the
      // provider / slash-command / agent lists right after auth_ok. In that
      // case we SKIP the 3 connect-time list requests (they arrive unsolicited
      // in the burst). Older servers don't set the flag, so we request as
      // before. The list_* request paths stay live for post-connect refreshes.
      _serverWillBootstrap = auth.serverCapabilities.authBootstrap === true;
      const sendConnectListRequests = () => {
        if (_serverWillBootstrap) return;
        wsSend(ctx.socket, { type: 'list_providers' });
        wsSend(ctx.socket, { type: 'list_slash_commands' });
        wsSend(ctx.socket, { type: 'list_agents' });
      };

      // Start client-side heartbeat for dead connection detection
      startHeartbeat(ctx.socket);

      // #5614 — close the plaintext-auth_ok downgrade cell. If this connection is
      // PINNED, a non-`required` auth_ok is a downgrade attempt (a MITM forging a
      // plaintext auth_ok would otherwise skip the pin check that lives inside the
      // encryption branch below). Refuse BEFORE that branch — fail closed, same
      // terminal "identity refused" path as a signature mismatch. Unpinned
      // connections fall through and keep TOFU (encryption optional) as before.
      if (!enforceEncryptionGateOrRefuse(ctx, auth.encryption)) {
        _pendingKeyPair = null;
        _pendingSalt = null;
        break;
      }
      ctx.authReceived = true;

      // Initiate key exchange if server requires encryption
      if (auth.encryption === 'required') {
        // #5555 (eager key exchange) — the ephemeral keypair + salt were
        // already generated and sent WITH the auth message (socket.onopen →
        // prepareEagerKeyExchange), stashed on _pendingKeyPair / _pendingSalt.
        // If the server honoured the eager path it returns its public key in
        // auth_ok; derive the shared key immediately and start the burst a full
        // RTT earlier than the discrete handshake.
        //
        // #5555 follow-up (hardening) — `auth.serverPublicKey` is shared-parser
        // normalized (empty/non-string → null) but a non-empty MALFORMED value
        // (bad base64 / wrong length) still passes that filter and makes
        // `deriveSharedKey` throw. The discrete `key_exchange_ok` handler
        // guards against a bad key; mirror that here by wrapping the eager
        // derivation in try/catch and FALLING BACK to the discrete handshake
        // on any failure instead of letting the throw tear down the connection.
        let eagerEstablished = false;
        if (auth.serverPublicKey && _pendingKeyPair) {
          // #5536 — verify the server's signed exchange key against the pinned
          // (or pairing-time) identity BEFORE deriving the shared key. On a
          // mismatch this closes the socket + surfaces the refusal; abort.
          if (!verifyServerIdentityOrRefuse(ctx, auth.serverPublicKey, auth.serverKeySig, auth.newIdentityKey, auth.rotationCert)) {
            _pendingKeyPair = null;
            _pendingSalt = null;
            break;
          }
          try {
            const rawSharedKey = deriveSharedKey(auth.serverPublicKey, _pendingKeyPair.secretKey);
            const encryptionKey = _pendingSalt
              ? deriveConnectionKey(rawSharedKey, _pendingSalt)
              : rawSharedKey;
            _encryptionState = { sharedKey: encryptionKey, sendNonce: 0, recvNonce: 0 };
            _pendingKeyPair = null;
            _pendingSalt = null;
            eagerEstablished = true;
            console.log('[crypto] E2E encryption established (eager)');
            // Burst un-gated: server already activated encryption after auth_ok.
            sendConnectListRequests();
            resetClientVisibleMemo();
            if (typeof document !== 'undefined') {
              sendClientVisible(ctx.socket, document.visibilityState === 'visible');
            }
          } catch (err) {
            // Malformed eager key — discard any partial state and fall through
            // to the discrete handshake below (regenerating the keypair if the
            // eager attempt consumed it).
            console.warn('[crypto] Eager key derivation failed, falling back to discrete key_exchange', err);
            _encryptionState = null;
          }
        }
        if (!eagerEstablished) {
          // Fallback (old server / no eager key / eager derivation failed): the
          // keypair is still stashed from onopen — send the discrete
          // key_exchange. If onopen never ran (defensive) or the eager attempt
          // nulled it, regenerate so we never send an empty handshake.
          if (!_pendingKeyPair) {
            _pendingKeyPair = createKeyPair();
            _pendingSalt = generateConnectionSalt();
          }
          // Send key_exchange plaintext (before encryption is active)
          ctx.socket.send(JSON.stringify({ type: 'key_exchange', publicKey: _pendingKeyPair.publicKey, salt: _pendingSalt }));
          // Post-auth messages will be sent after key_exchange_ok arrives
        }
      } else {
        // No encryption — send post-auth messages immediately
        sendConnectListRequests();
        // #3671: server defaults visible=true on a fresh connect; sync if we
        // reconnected while the tab was hidden so completion pushes fire.
        resetClientVisibleMemo();
        if (typeof document !== 'undefined') {
          sendClientVisible(ctx.socket, document.visibilityState === 'visible');
        }
      }
      if (auth.encryption !== 'required' || _encryptionState) {
        applySettledCredential(ctx, settlement.authenticate(ctx.verifiedIdentityKey));
      }
      break;
    }

    case 'key_exchange_ok': {
      if (_pendingKeyPair) {
        const { publicKey: serverPublicKey, serverKeySig, newIdentityKey, rotationCert } = sharedKeyExchangeOk(msg);
        if (!serverPublicKey) {
          console.error('[crypto] Invalid publicKey in key_exchange_ok message', msg.publicKey);
          ctx.socket.close();
          set({ connectionPhase: 'disconnected', socket: null });
          _pendingKeyPair = null;
          _pendingSalt = null;
          break;
        }
        // #5536 — verify the server's signed exchange key against the pinned (or
        // pairing-time) identity BEFORE deriving the shared key. On a mismatch
        // this closes the socket + surfaces the refusal; abort the handshake.
        if (!verifyServerIdentityOrRefuse(ctx, serverPublicKey, serverKeySig, newIdentityKey, rotationCert)) {
          _pendingKeyPair = null;
          _pendingSalt = null;
          break;
        }
        const rawSharedKey = deriveSharedKey(serverPublicKey, _pendingKeyPair.secretKey);
        const encryptionKey = _pendingSalt
          ? deriveConnectionKey(rawSharedKey, _pendingSalt)
          : rawSharedKey;
        _encryptionState = { sharedKey: encryptionKey, sendNonce: 0, recvNonce: 0 };
        _pendingKeyPair = null;
        _pendingSalt = null;
        // #5721 (item 2) — defensive: auth_ok already cleared the handshake timer
        // (it always precedes this discrete round-trip), but clear again here so a
        // future reordering that makes the encryption sub-handshake the real
        // completion point can't leave a timer to fire spuriously. Idempotent.
        if (!credentialSettlements.get(ctx)?.paired) clearHandshakeTimer();
        console.log('[crypto] E2E encryption established');
        applySettledCredential(ctx, credentialSettlements.get(ctx)?.authenticate(ctx.verifiedIdentityKey) ?? null);
        // Now send the post-auth messages that were deferred. #5555: skip the
        // 3 list requests when the server advertised the auth_bootstrap
        // capability (the burst frame already carries that data, queued behind
        // encryption and decrypted once this handshake completes).
        if (!_serverWillBootstrap) {
          wsSend(ctx.socket, { type: 'list_providers' });
          wsSend(ctx.socket, { type: 'list_slash_commands' });
          wsSend(ctx.socket, { type: 'list_agents' });
        }
        // #3671: sync visibility once encryption is established (mirrors the
        // unencrypted auth_ok path above).
        resetClientVisibleMemo();
        if (typeof document !== 'undefined') {
          sendClientVisible(ctx.socket, document.visibilityState === 'visible');
        }
      }
      break;
    }

    case 'credential_invalidated': {
      const { reason: invalidReason } = sharedCredentialInvalidated(msg);
      const action = classifyCredentialNotice({
        encryptedFrame,
        authReceived: ctx.authReceived === true,
        encryptionInUse: getEncryptionState() !== null,
        reason: invalidReason,
      });
      // A plaintext notice is forgeable: before authentication, or while encryption is
      // in use, it is dropped; otherwise it only stops reconnecting (like a bare 4401).
      if (action === 'ignore') break;
      console.log(`[ws] credential invalidated by server (${invalidReason}, ${action})`);
      ctx.credentialNoticeReceived = true;
      bumpConnectionAttemptId();
      setDisconnectedAttemptId(connectionAttemptId);
      if (action === 'forget') {
        markCredentialSuspect(credentialKey(ctx), null);
        forgetCredential(ctx, get);
      } else {
        markCredentialSuspect(credentialKey(ctx), ctx.token);
      }
      set({
        connectionPhase: 'disconnected',
        // #9715: once the credential is forgotten, retrying cannot authenticate.
        // Name the existing recovery entries ahead of the layouts' Reconnect.
        credentialRecoveryRequired: action === 'forget',
        connectionError: action === 'forget'
          ? `${getWsCloseMessage(WS_CLOSE_CREDENTIAL_INVALID)}. In Servers, use “Have a code?” to pair again, or “Add server” to enter a new “Auth token”.`
          : getWsCloseMessage(WS_CLOSE_CREDENTIAL_INVALID),
        reconnectRetryAt: null,
      });
      try { ctx.socket.close(); } catch { /* already closing */ }
      break;
    }

    case 'auth_fail': {
      if (shouldForgetOnAuthFail(sharedAuthFail(msg).reason, getSuspectCredential(credentialKey(ctx)), ctx.token)) {
        // The token a previous authenticated connection ended on is now refused
        // outright by the server: that is the confirmation a close code is not.
        markCredentialSuspect(credentialKey(ctx), null);
        forgetCredential(ctx, get);
      }
      ctx.socket.close();
      set({ connectionPhase: 'disconnected', socket: null });
      if (!ctx.silent) {
        const { reason } = sharedAuthFail(msg);
        _adapters.alert.alert('Auth Failed', reason);
      }
      break;
    }

    case 'pair_fail': {
      // #5281 ③ PR 2 — pairing rejected (invalid/expired/already-used id, rate
      // limited, pairing disabled). The pendingPairingId was already consumed on
      // send. pairServer optimistically added a still-tokenless registry entry;
      // pairing failed before a session token was issued, so drop the dead entry.
      ctx.socket.close();
      set({ connectionPhase: 'disconnected', socket: null });
      const { reason } = sharedPairFail(msg, 'unknown');
      const failedServerId = get().activeServerId;
      // Capture the failed host BEFORE removing the optimistic entry, so the
      // approval-gated path below can re-open the request-pair flow for it.
      const failedEntry = failedServerId
        ? get().serverRegistry.find((s) => s.id === failedServerId)
        : undefined;
      if (failedEntry && !failedEntry.token) get().removeServer(failedServerId!);

      // #5513 (epic #5509) — the redeemed ?pair= link was approval-gated (a
      // Discord-delivered link). Possession of the link is never sufficient: the
      // device must REQUEST pairing and the host must approve it. Transparently
      // fall into the request-pair UX (RequestPairPanel) for the same host
      // instead of dead-ending on an alert. Old/other surfaces that don't read
      // pendingApprovalPairHost still see the legible reason via the alert below.
      if (reason === 'requires_approval' && failedEntry?.wsUrl) {
        set({ pendingApprovalPairHost: { name: failedEntry.name, wsUrl: failedEntry.wsUrl } });
        break;
      }

      if (!ctx.silent) {
        // Reason parse shared via store-core (#5454). The dashboard keeps its
        // plain `Pairing failed: <reason>` copy — the friendly
        // PAIR_FAIL_MESSAGES strings are QR-flow wording ("Scan the latest QR
        // code…") that doesn't fit this paste-a-pairing-URL surface.
        _adapters.alert.alert('Pairing Failed', `Pairing failed: ${reason}`);
      }
      break;
    }

    case 'server_mode': {
      const { mode } = sharedServerMode(msg);
      if (mode) {
        set({ serverMode: mode });
      } else {
        _adapters.alert.alert('Invalid Server Mode', `Ignoring invalid server_mode value: ${msg.mode}`);
      }
      break;
    }

    // --- Multi-session messages ---

    case 'session_list': {
      // #4767: centralised dispatch — store-core precomputes GC + new-session
      // ids + conversationId / cumulativeUsage / pendingShells patch maps;
      // the consumer applies them with platform-specific side-effects
      // (dashboard's activeModel lookup stays here; the #4639 isBusy → isIdle
      // DERIVATION moved into the builder as `isIdlePatches` in #7518, when the
      // mobile app adopted the same resync — only its APPLICATION is here).
      const initialActiveId = get().activeSessionId;
      const patches = sharedBuildSessionListPatches(
        msg,
        Object.keys(get().sessionStates),
        initialActiveId,
      );
      if (!patches) break;
      const {
        sessionList,
        removedIds,
        newSessionIds,
        declaredStatusPatches,
        decisionActivityPatches,
        isIdlePatches,
        conversationIdPatches,
        cumulativeUsagePatches,
        backgroundShellBuilders,
        busyStatePatches,
      } = patches;
      // GC persisted messages for sessions that dropped out of the list
      for (const id of removedIds) _liveTurnSessions.delete(id);
      for (const prevId of removedIds) {
        void clearPersistedSession(prevId);
        // #7456 — and the store-core replay state keyed to the same id. The
        // prune drops `sessionStates[prevId]` and its persisted messages just
        // below, so a retained replay window / live-arrival ledger would refer
        // to nothing at all.
        dropReplaySessionState(prevId);
      }
      // Batch in-memory cleanup into a single state update
      if (removedIds.length > 0) {
        // #7470 prune-block-start — everything this snapshot takes away, in one
        // marked block: the roster entries themselves, the Control Room
        // subtrees, and the seven per-session collections below.
        //
        // The marker opens HERE, above the roster removal, rather than just
        // above the prunes (#7495). The removal is what makes this a "the
        // session went away" SITE, and the structural detector in
        // `session-destroy-prunes-pr-maps.test.ts` is red on a roster removal
        // that no marker encloses — which is how a sixth site announces itself
        // instead of shipping unguarded the way the fifth did.
        const patch: Partial<ConnectionState> = {};
        const newStates = { ...get().sessionStates };
        for (const id of removedIds) {
          delete newStates[id];
        }
        patch.sessionStates = newStates;
        // #8703: an early-interrupt confirm aimed at a session that just left the
        // roster must not outlive it (Confirm would send to a dead session).
        const interruptTarget = get().pendingInterruptConfirm?.sessionId
        if (interruptTarget && removedIds.includes(interruptTarget)) {
          patch.pendingInterruptConfirm = null
        }
        // #5163: drop the Control Room activity tree for any session that
        // dropped out of the list so a closed session's tree doesn't linger.
        let nextActivity = get().activity;
        for (const id of removedIds) {
          nextActivity = clearSessionActivity(nextActivity, id);
        }
        if (nextActivity !== get().activity) patch.activity = nextActivity;
        // The per-session collections.
        //
        // Seven of them, all session-scoped, and until #7481 nothing removed an
        // entry when the session it describes went away: connection.ts's #6153
        // sweep resets the LOADING-shaped ones on a socket drop, but that is a
        // reconnect reset for a stranded control, not a lifecycle prune. A
        // long-lived tab therefore accumulated one full PR/CI snapshot per
        // session it had ever surveyed, for the life of the connection.
        //
        // Pruned HERE, beside `sessionStates` and `activity` above, because
        // this is where ONE session going away is observed — `destroySession`
        // only puts a frame on the wire; the server's next `session_list` is
        // what tells this tab the session is gone.
        //
        // It is NOT the only such path, and reading it as one is how PR #7481's
        // review found a fourth. `removedIds` is a diff against
        // `Object.keys(sessionStates)`, so this block only ever sees sessions
        // that are still in the roster when the snapshot lands. The three sites
        // that empty the roster WHOLESALE — `auth_ok`'s non-reconnect branch
        // above, and `forgetSession` / `_resetSessionMemory` in connection.ts —
        // leave nothing to diff, so each must clear these maps itself. So does
        // `session_timeout` below, which removes ONE id from the roster before
        // any snapshot can diff it out (#7495, the fifth). All five are held by
        // the SITES table in `session-destroy-prunes-pr-maps.test.ts`.
        //
        // Each map is assigned EXPLICITLY rather than looped over a list of
        // field names: a name list is the same hardcoded roster with the
        // compiler switched off, and a dropped entry in one reads as a missing
        // string instead of a missing statement. The roster is held honest by
        // `session-destroy-prunes-pr-maps.test.ts`, which extracts the family
        // from types.ts and asserts each member appears between these markers.
        //
        // `pruneSessionKeyedMap` returns the SAME reference when the map held
        // none of the removed ids, so this cannot churn `useShallow` consumers
        // on a snapshot that only removed a session they don't track.
        patch.sessionPrStatus = pruneSessionKeyedMap(get().sessionPrStatus, removedIds);
        patch.sessionPrStatusLoading = pruneSessionKeyedMap(get().sessionPrStatusLoading, removedIds);
        patch.sessionPrStatusRequestedAt = pruneSessionKeyedMap(get().sessionPrStatusRequestedAt, removedIds);
        patch.sessionPrThreads = pruneSessionKeyedMap(get().sessionPrThreads, removedIds);
        patch.sessionPrThreadsLoading = pruneSessionKeyedMap(get().sessionPrThreadsLoading, removedIds);
        // #7478 — the server-provided composer seed (#5553). Same exact-key
        // shape as the five above: `Record<sessionId, string>`. It is drained
        // only when App's create-confirm effect runs for that session, so a
        // session destroyed before the composer is touched leaves its seed
        // here, and this block is what removes it.
        patch.pendingServerSeed = pruneSessionKeyedMap(get().pendingServerSeed, removedIds);
        // Per-folder trust state, keyed by sessionId like the maps above.
        patch.folderTrust = pruneSessionKeyedMap(get().folderTrust, removedIds);
        patch.folderTrustPending = pruneSessionKeyedMap(get().folderTrustPending, removedIds);
        patch.folderTrustError = pruneSessionKeyedMap(get().folderTrustError, removedIds);
        patch.folderTrustNotice = pruneSessionKeyedMap(get().folderTrustNotice ?? {}, removedIds);
        patch.mcpConfigWarnings = pruneSessionKeyedMap(get().mcpConfigWarnings ?? {}, removedIds);
        // #7483 — the in-flight cancel_activity keys (#5277). A DIFFERENT
        // shape: a `Set` keyed `${sessionId}:${activityId}`, because activity
        // ids are only unique within a session. `pruneSessionKeyedMap` cannot
        // serve it — no member of the set is ever equal to a session id — so
        // it gets the Set/composite-key sibling, which anchors the match on
        // the first `:` rather than on a bare prefix.
        patch.cancellingActivityIds = pruneSessionScopedKeySet(get().cancellingActivityIds, removedIds);
        // #7470 prune-block-end
        // If the active session was removed, switch to next available
        if (initialActiveId && removedIds.includes(initialActiveId)) {
          const remaining = Object.keys(newStates);
          const nextId = remaining.length > 0 ? remaining[0] : null;
          patch.activeSessionId = nextId;
          if (nextId && newStates[nextId]) {
            const ss = newStates[nextId];
            patch.messages = ss.messages;
            patch.streamingMessageId = ss.streamingMessageId;
            patch.claudeReady = ss.claudeReady;
            patch.activeModel = ss.activeModel;
            patch.permissionMode = ss.permissionMode;
            patch.contextUsage = ss.contextUsage;
            patch.contextOccupancy = ss.contextOccupancy;
            patch.lastResultCost = ss.lastResultCost;
            patch.lastResultDuration = ss.lastResultDuration;
            patch.isIdle = ss.isIdle;
            // #5731 T2 / #7546 review — the flat `primaryClientId` (the
            // presence / "who is driving" badge) is the SAME adjacent-field
            // bleed as the panels below, one field over: `switchSession`
            // mirrors it on every active-session change, but this death path
            // synced the other flat fields without it, so the DEAD session's
            // owner survived onto the session that became active next. Mirror
            // switchSession's cached branch exactly — the next session's own
            // owner.
            patch.primaryClientId = ss.primaryClientId;
          } else {
            patch.messages = [];
            patch.streamingMessageId = null;
            patch.claudeReady = false;
            patch.activeModel = null;
            patch.permissionMode = null;
            patch.contextUsage = null;
            patch.contextOccupancy = null;
            patch.lastResultCost = null;
            patch.lastResultDuration = null;
            patch.isIdle = true;
            // #5731 T2 / #7546 review — no session remains, so clear the flat
            // owner (switchSession's else branch sets `primaryClientId: null`).
            patch.primaryClientId = null;
          }
          // #7546 / #7588 — the memory-stack + permission-audit panels are FLAT,
          // per-active-session pulls (#6996 / #6772). `switchSession` resets them on
          // every active-session change so the panel never renders the PREVIOUS
          // session's data against the new one; the active session dying here is
          // that same change, so take the SAME roster. Spread from
          // `createEmptySessionPanels()` rather than re-spelled: a hand copy
          // is exactly what #7546 found going missing. CONDITIONAL by
          // construction — this branch only runs when the removed id WAS the
          // active session, so a background-session prune leaves the panel the user
          // is looking at untouched.
          Object.assign(patch, createEmptySessionPanels());
        }
        set(patch);
      }
      // The owner roster carries the report on connect or a late startup
      // failure. Ordinary broadcasts must not clear an unread notice.
      const startupRestore = StartupRestoreReportSchema.safeParse(msg.startupRestoreReport);
      set({ sessions: sessionList, hasSessionList: true, ...(startupRestore.success ? { startupRestoreReport: startupRestore.data } : {}) });
      // #8981: hand any parked create-failure to the session we ended up on.
      for (const d of settleCreateFailures(
        sessionList.map((x) => x.sessionId),
        get().activeSessionId,
        (id) => !!get().sessionStates[id],
      )) {
        updateSession(d.sessionId, (ss) => ({ messages: [...ss.messages, d.chatMessage] }));
      }
      // Sync activeModel from session list to prevent dropdown reset.
      // session_list sends full model IDs (e.g. claude-sonnet-4-5-20250929) but the
      // dropdown uses short IDs (e.g. sonnet). Resolve against THAT SESSION's
      // provider roster (#7728) — resolving against whichever roster was
      // broadcast last could only ever match by coincidence on a mixed-provider
      // machine.
      const activeSessionId = get().activeSessionId;
      if (activeSessionId) {
        const activeSessionInfo = sessionList.find((s: { sessionId?: string }) => s.sessionId === activeSessionId);
        if (activeSessionInfo?.model) {
          const fullId = activeSessionInfo.model as string;
          const models = selectModelsForProvider(
            get().modelsByProvider,
            (activeSessionInfo as { provider?: string | null }).provider ?? null,
          ).models;
          const matched = models.find((m) => m.fullId === fullId || m.id === fullId);
          set({ activeModel: matched ? matched.id : fullId });
        }
      }
      // Initialize session state for any new sessions not yet tracked.
      //
      // #7529 — the shell is created EMPTY. `isIdle` is not written here, and
      // must not be: `updateSession` is the only writer that mirrors `isIdle`
      // into the dashboard's FLAT connection state (the value `App.tsx` reads
      // for `isBusy={!isIdle}` — the Send/Stop button and the Working banner),
      // and it only does so for the ACTIVE session. A direct assignment into
      // the fresh shell bypassed that mirror, and the #4639 resync loop below
      // then short-circuited on `ss.isIdle === desired` and returned before
      // writing anything — so a tab that restored `activeSessionId` before the
      // roster landed showed **Send** for a session the server said was
      // mid-turn. Measured, pre-fix: `{ shell: false, flat: true }`.
      //
      // `isIdlePatches` covers NEW and EXISTING ids alike, so the loop below
      // is sufficient on its own — one writer, one derivation. This is the
      // same conclusion the mobile app reached in #7518, where the bypassed
      // derivation was `activityState` instead of the flat mirror.
      if (newSessionIds.length > 0) {
        const currentStates = get().sessionStates;
        const newInitStates = { ...currentStates };
        for (const sid of newSessionIds) {
          if (!newInitStates[sid]) newInitStates[sid] = createEmptySessionState();
        }
        set({ sessionStates: newInitStates });
      }
      // #4639: resync `isIdle` against the snapshot's `isBusy` — for the
      // sessions just seeded above AND for existing ones. Without this, a
      // session that became busy on the server while the dashboard's local
      // handlers missed the flip (tab swap during a long turn, peer-tab
      // triggered the work, race between agent_busy and history_replay) shows
      // the wrong banner and the wrong Send/Stop button. The snapshot is the
      // source of truth.
      // Roster metadata restores attention for sessions this client has never viewed.
      for (const [sid, declaredStatus] of declaredStatusPatches) {
        updateSession(sid, () => ({ declaredStatus }));
      }
      let decisionActivity = get().activity;
      for (const [sid, lifetime] of decisionActivityPatches) {
        decisionActivity = reconcileSessionDecision(decisionActivity, sid, lifetime, declaredStatusPatches.get(sid));
      }
      if (decisionActivity !== get().activity) set({ activity: decisionActivity });
      const idleCandidates: string[] = [];
      for (const [sid, desiredIsIdle] of isIdlePatches) {
        const before = get().sessionStates[sid];
        if (!before) continue;
        // Some exits only publish a roster. Repeated idle snapshots alone
        // cannot start another query unless the first answer was busy.
        if (desiredIsIdle && before.streamingMessageId && (!before.isIdle || before.tabIdleCheck?.phase === 'busy')) {
          idleCandidates.push(sid);
        }
        // #8965 — an idle resync means no turn runs: drop any stream whose end was missed.
        if (desiredIsIdle) noteTurnEnded(sid);
        // #7529 — the short-circuit is on the SHELL, and the FLAT mirror is a
        // side effect of `updateSession`, so skipping the write also skips the
        // mirror. For the ACTIVE session that is observable: flat `isIdle` is
        // what `App.tsx` reads for `isBusy={!isIdle}`. Force the write when the
        // shell already agrees but the mirror does not.
        //
        // Reachable, not hypothetical (review finding): `_resetSessionMemory()`
        // — `switchServer` / `connectLocal` — and `forgetSession` clear
        // `sessions`, `sessionStates` and `activeSessionId`, but NOT the flat
        // `isIdle`, which keeps the previous server's busy session's `false`.
        // `switchServer` then restores `activeSessionId` from persistence
        // BEFORE the first `session_list`, so an idle session on the new server
        // lands `{ shell: true, flat: false }` — a Stop button and a Working
        // banner on an idle session. The mirror-image of the
        // `{ shell: false, flat: true }` this issue was filed for.
        //
        // How long it lasts, precisely, because the first draft of this comment
        // overstated it (review finding): `sendPostAuthInfo` sends `session_list`
        // and then `session_switched` in the SAME post-auth burst
        // (ws-history.js:773 → :871), and `handleSessionSwitched` re-syncs the
        // whole flat block — `isIdle` included — from the shell. So without this
        // force the mirror is stale from `session_list` until `session_switched`
        // a few frames later: a visible FLASH of the wrong Send/Stop button
        // (React renders between the two `onmessage` macrotasks), not a durable
        // wedge. Reproduced through the real handler:
        // `flat before session_switched = false | after = true`.
        //
        // The durable variants are the ones this loop cannot see — an active id
        // ABSENT from the snapshot (`session_switched` is sent only `if (entry)`,
        // ws-history.js:864, so nothing re-syncs it either), or an entry with no
        // boolean `isBusy`. Those are the reset's problem, not the consumer's,
        // and are filed as #7555.
        const flatMirrorStale =
          sid === get().activeSessionId && get().isIdle !== desiredIsIdle;
        updateSession(sid, (ss) => {
          const messages = desiredIsIdle ? finalizeThinkingStreams(ss.messages) : ss.messages;
          return ss.isIdle === desiredIsIdle && !flatMirrorStale && messages === ss.messages
            ? {} : { isIdle: desiredIsIdle, messages };
        });
      }
      if (idleCandidates.length && msg.requestId == null && msg.replayed !== true && typeof msg.historySeq !== 'number') {
        checkBackgroundStreams(ctx.socket, idleCandidates);
      }
      // Sync conversationId from session list into session states
      for (const [sid, cid] of conversationIdPatches) {
        if (!get().sessionStates[sid]) continue;
        updateSession(sid, (ss) =>
          ss.conversationId !== cid ? { conversationId: cid } : {}
        );
      }
      // #4073: seed cumulativeUsage from the snapshot so refreshing the
      // dashboard mid-session shows the running total without waiting
      // for the next session_usage event to land. listSessions on the
      // server emits the field with zero defaults when no result has
      // landed yet — `cumulativeUsage` is undefined only when an older
      // server omits it entirely. Six-field equality short-circuit lives
      // in store-core via {@link sharedCumulativeUsageEquals} (#4767).
      for (const [sid, snapshot] of cumulativeUsagePatches) {
        if (!get().sessionStates[sid]) continue;
        updateSession(sid, (ss) =>
          sharedCumulativeUsageEquals(ss.cumulativeUsage, snapshot)
            ? {}
            : { cumulativeUsage: snapshot }
        );
      }
      // #4307: seed pendingBackgroundShells from the snapshot so a
      // fresh tab / reconnect catches up to any sessions already
      // waiting on background work without needing the next
      // background_work_changed event to arrive. The
      // `handleBackgroundWorkChanged` builder does the
      // same-reference short-circuit so duplicate seeds don't
      // re-render. The field is optional on `SessionInfo` because
      // older servers omit it; treat `undefined` as "no waiting
      // work" (empty array passthrough).
      for (const [sid, builder] of backgroundShellBuilders) {
        if (!get().sessionStates[sid]) continue;
        updateSession(sid, (ss) => {
          const next = builder.applyTo(ss.pendingBackgroundShells);
          return next === ss.pendingBackgroundShells
            ? {}
            : { pendingBackgroundShells: next };
        });
      }
      // #8302: seed WHY the session is busy beside `isBusy`. `isBusy` merges
      // "mid-turn" with "idle but a background shell is still tracked", and the
      // activity chip needs the difference to say "Waiting on N background
      // shell(s)" instead of "Working". A session from an older server has no
      // patch here, so its current value is left alone (never overwritten with
      // a guess); `busyStateDiffers` is the no-op gate so a repeat snapshot does
      // not re-render.
      for (const [sid, patch] of busyStatePatches) {
        if (!get().sessionStates[sid]) continue;
        updateSession(sid, (ss) => {
          const next: Partial<SessionState> = sharedBusyStateDiffers(ss, patch) ? { ...patch } : {};
          // #9912: the daemon says a turn is running, so a 'turn' this client wrote
          // for a queued send is no longer its own to put back.
          if (patch.busyReason === 'turn') {
            const unmarked = clearBusyReasonTurnMarks(ss.queuedMessages);
            if (unmarked !== ss.queuedMessages) next.queuedMessages = unmarked;
          }
          return next;
        });
      }
      break;
    }

    // session_context — migrated to the shared store-core dispatch table (#5618)

    case 'monthly_budget': {
      // #5665 — machine-wide monthly programmatic-credit meter snapshot/event.
      // Sent on connect and after each programmatic-credit-billed turn. Store
      // the latest snapshot for the sidebar meter, and fire a one-time info
      // toast when the server reports a fresh threshold crossing
      // (justWarned/justExceeded — latched once per month server-side, so the
      // toast never spams turn-over-turn while over the threshold).
      const month = typeof msg.month === 'string' ? msg.month : null;
      if (month) {
        const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
        const numOrNull = (v: unknown): number | null =>
          v === null ? null : typeof v === 'number' && Number.isFinite(v) ? v : null;
        const spentUsd = num(msg.spentUsd);
        const budgetUsd = numOrNull(msg.budgetUsd);
        // #7377: the wire billing class, defensively narrowed — an older
        // server omits the field (or a malformed payload sends garbage),
        // and either way the meter must fall back to a neutral label rather
        // than assume a class it was never told.
        const billingClass: BillingClass | undefined =
          msg.billingClass === 'api-key' ||
          msg.billingClass === 'subscription' ||
          msg.billingClass === 'programmatic-credit'
            ? msg.billingClass
            : undefined;
        getStore().setState({
          monthlyBudget: {
            month,
            spentUsd,
            turnsBilled: num(msg.turnsBilled),
            budgetUsd,
            warningPercent: num(msg.warningPercent),
            percent: numOrNull(msg.percent),
            warning: msg.warning === true,
            exceeded: msg.exceeded === true,
            billingClass,
          },
        });
        const cap = budgetUsd != null ? `$${budgetUsd.toFixed(2)}` : '';
        const spent = `$${spentUsd.toFixed(2)}`;
        if (msg.justExceeded === true) {
          get().addInfoNotification(
            `Monthly programmatic-credit budget exceeded — ${spent}${cap ? ` of ${cap}` : ''} of your credit pool spent this month (chroxy-observed).`,
          );
        } else if (msg.justWarned === true) {
          const pct = numOrNull(msg.percent);
          get().addInfoNotification(
            `Monthly credit budget at ${pct != null ? `${Math.round(pct)}%` : 'the warning threshold'} — ${spent}${cap ? ` of ${cap}` : ''} spent this month (chroxy-observed).`,
          );
        }
      }
      break;
    }

    // session_activity — migrated to the shared store-core dispatch table
    // (#7518; runDispatch handles it before this switch). It was DASHBOARD-LOCAL
    // from #4639 until then, and the app's having no counterpart was a live false
    // negative: the server's JSONL replay heal is gated on the same `isRunning`
    // this ping publishes, so a session holding an un-polled background shell kept
    // a stale tool chip on mobile with nothing able to clear it (#7507). Lifting
    // rather than copying keeps ONE implementation. Behaviour is unchanged here —
    // explicit sessionId only, `hasSession` gate, same no-op short-circuit, and
    // the flat `isIdle` mirror still rides the adapter's `updateSession`.

    // conversation_id — migrated to the shared dispatch table (#5556)


    case 'evaluate_draft_result': {
      // #3068: route to the resolver registered by the matching evaluateDraft()
      // call. Drop on the floor if there's no waiter — the request was
      // cancelled or already timed out, so the late-arriving result is moot.
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : null;
      if (requestId) {
        const entry = _evaluatorPending.get(requestId);
        if (entry) {
          _evaluatorPending.delete(requestId);
          window.clearTimeout(entry.timeoutId);
          entry.resolve({
            verdict: msg.verdict as 'forward' | 'rewrite' | 'clarify' | undefined,
            rewritten: typeof msg.rewritten === 'string' ? msg.rewritten : null,
            clarification: typeof msg.clarification === 'string' ? msg.clarification : null,
            reasoning: typeof msg.reasoning === 'string' ? msg.reasoning : '',
            // #3100: forward optional `status` so the InputBar can branch on
            // 401 (auth) / 429 (rate-limit) / 5xx (service down) for the
            // recovery hint without parsing message text.
            error: msg.error as { code: string; message: string; status?: number } | undefined,
          });
        }
      }
      break;
    }

    case 'session_error': {
      // #9649: the server refuses to resume a conversation another process still
      // has open and says so with a code and the (lower-cased) conversation id.
      // Keyed on the code, never the text. Handled before the generic path so the
      // refusal lands in the read-only viewer instead of a self-dismissing toast.
      if (msg.code === 'CONVERSATION_IN_USE' && typeof msg.conversationId === 'string') {
        if (handleConversationInUse(msg, msg.conversationId, get, set)) return;
      }
      // A refused transcript request names the conversation it answers (the
      // server's TRANSCRIPT_UNAVAILABLE code + conversationId): end that viewer's
      // loading state with the server's reason now, rather than leaving it to the
      // inactivity timer to report a known failure as a timeout. Correlated by
      // the echoed id, never by message text; any other session_error is left to
      // the generic handling below.
      if (msg.code === 'TRANSCRIPT_UNAVAILABLE' && typeof msg.conversationId === 'string') {
        const failedId = msg.conversationId;
        endTranscriptFetch(failedId);
        clearTranscriptWatchdog(failedId);
        const viewer = get().transcriptViewer;
        if (viewer.conversationId === failedId && viewer.status === 'loading') {
          set({
            transcriptViewer: {
              ...viewer,
              status: 'error',
              unsupported: msg.reason === 'unsupported',
              // #7828: an `unsupported` provider gets a provider-specific message
              // (keyed on the stable `reason`, never the text); anything else, or an
              // untagged conversation, keeps the server's own reason.
              error: (msg.reason === 'unsupported' ? transcriptUnsupportedMessage(viewer.provider) : null)
                ?? (typeof msg.message === 'string' && msg.message ? msg.message : 'Could not load transcript.'),
            },
          });
        }
        return;
      }
      // Crash branch: flip session health + notify; non-crash branch: rewrite
      // SESSION_TOKEN_MISMATCH into the actionable bound-session hint (#2904)
      // and surface via toast/banner. Parser is shared via store-core; the
      // platform-specific surfaces (notification, alert, server error banner)
      // stay here.
      const parsed = sharedSessionError(msg, get().activeSessionId);
      // #9740: the create dialog's failure is the refusal that echoes the id of the
      // create this client sent — nothing else (a client notice, a warning, an
      // earlier error) is ever read as its failure. The toast below is unchanged.
      noteCreateRefusal(get, set, msg, parsed.message ?? '', true);
      // #5277: clear pending "cancelling" state so the ActivityTree button
      // recovers. CANCEL_ACTIVITY_FAILED echoes the exact sessionId+activityId;
      // SESSION_NOT_FOUND means the whole session is gone, so no cancel for it
      // can resolve — drop all of its pending cancels.
      if (parsed.code === 'CANCEL_ACTIVITY_FAILED' && typeof msg.sessionId === 'string' && typeof msg.activityId === 'string') {
        clearCancellingActivity(get, set, msg.sessionId, msg.activityId);
      } else if (parsed.code === 'SESSION_NOT_FOUND') {
        clearCancellingForSession(get, set, parsed.attemptedSessionId ?? undefined);
      } else if (parsed.code === 'SUMMARIZE_FAILED' && typeof msg.requestId === 'string') {
        // #5547: a failed summarize_session echoes the requestId — reject the
        // pending promise so the awaiting create-session flow surfaces the
        // (curated, leak-free) message. Return early: the generic toast below
        // would double-report; the caller decides how to surface it.
        rejectSummarizeRequest(msg.requestId, parsed.message || 'Could not summarize this session.');
        return;
      } else if (parsed.code === 'INTEGRATION_ACTION_FAILED' && typeof msg.repoPath === 'string') {
        // #5500/#5502: a failed integration action echoes the exact repoPath
        // (and action) — clear that row's pending state and surface the
        // reason inline (the generic branch below still raises the toast,
        // matching the CANCEL_ACTIVITY_FAILED precedent). Routed by the
        // echoed action so a rerun failure can't clear a reindex pending;
        // an unknown future action's failure touches neither bucket (the
        // generic toast below still fires).
        if (msg.action === 'repo_relay_rerun') {
          resolveRelayRerun(get, set, msg.repoPath, {
            error: parsed.message || 'Re-run failed.',
          });
        } else if (msg.action === 'repo_memory_reindex') {
          resolveReindex(get, set, msg.repoPath, {
            counts: null,
            error: parsed.message || 'Reindex failed.',
          });
        }
      } else if (parsed.code === 'ORCHESTRATION_ACTION_FAILED' && typeof msg.requestId === 'string') {
        // #6691 (S-3): a failed orchestration action echoes the requestId —
        // clear the pending entry and record the failure inline (the generic
        // toast below still fires, matching the INTEGRATION_ACTION_FAILED
        // precedent).
        const orchPending = { ...get().orchestrationPendingActions };
        if (msg.requestId in orchPending) {
          delete orchPending[msg.requestId];
          set({
            orchestrationPendingActions: orchPending,
            orchestrationActionResults: {
              ...get().orchestrationActionResults,
              [msg.requestId]: { ok: false, error: parsed.message || 'Orchestration action failed.', at: Date.now() },
            },
          });
        }
      } else if (
        (parsed.code === 'SCHEDULED_TASK_ACTION_FAILED'
          || parsed.code === 'SCHEDULED_TASK_INVALID'
          || parsed.code === 'SCHEDULED_TASK_NOT_FOUND'
          || parsed.code === 'SCHEDULER_FORBIDDEN_NON_PRIMARY_CLIENT'
          || parsed.code === 'SCHEDULER_FORBIDDEN_BOUND_CLIENT'
          || parsed.code === 'SCHEDULER_GATE_FAILED'
          || parsed.code === 'SCHEDULER_GATE_ENV_FORCED'
          || parsed.code === 'SCHEDULER_REGISTRY_UNAVAILABLE')
      ) {
        // #6871: every scheduled-task rejection echoes the requestId. Clear the
        // pending entry and record the reason so the panel shows WHY the mutation
        // did not apply — a scheduled task that silently failed to save is the
        // failure mode this panel exists to prevent. All of the surface's codes
        // are listed (not just the generic one) so an authority refusal or a
        // field-level validation error also releases the in-flight state instead
        // of leaving a button spinning forever. `scheduledTasksLoading` is cleared
        // too, since a rejected READ never produces the snapshot that would.
        //
        // #6871 review (S1): this branch no longer REQUIRES a string requestId.
        // It used to, and a rejected read echoed `requestId: null` (the read sent
        // none), so the whole branch was skipped and the Refresh spinner never
        // cleared. The read now mints a requestId, but the guard is still wrong
        // as a matter of shape: a scheduler-coded refusal is unambiguously about
        // this surface whether or not it correlates, so it must always release
        // the read. The per-requestId result recording stays conditional, since
        // that genuinely needs the correlation.
        const schedReqId = typeof msg.requestId === 'string' ? msg.requestId : null;
        settleSchedulerRequest(schedReqId);
        const schedPending = { ...get().scheduledTaskPendingActions };
        const hadPending = schedReqId !== null && schedReqId in schedPending;
        if (schedReqId !== null && hadPending) delete schedPending[schedReqId];
        set({
          scheduledTasksLoading: false,
          ...(schedReqId !== null && hadPending
            ? {
                scheduledTaskPendingActions: schedPending,
                scheduledTaskActionResults: {
                  ...get().scheduledTaskActionResults,
                  [schedReqId]: { ok: false, error: parsed.message || 'Scheduled-task action failed.', at: Date.now() },
                },
              }
            : {}),
          // Surface the refusal on the READ path too — a rejected read that just
          // silently stops spinning tells the operator nothing.
          ...(hadPending ? {} : { scheduledTasksError: parsed.message || 'The scheduled-task request was refused.' }),
        });
      } else if (parsed.code === 'CONTAINER_ACTION_FAILED' && typeof msg.environmentId === 'string') {
        // #6134: a failed containers_action echoes the exact environmentId
        // (and action) — clear that row's pending state and surface the reason
        // inline (the generic branch below still raises the toast, matching the
        // INTEGRATION_ACTION_FAILED precedent). status is null on failure.
        //
        // #7568: the #7562 live-session destroy refusal carries `reason:
        // 'live-sessions'` (LIVE_SESSIONS_REASON on the server). Record it on
        // the result so the Containers row can offer the `force` escalation
        // instead of a dead-end error — distinct from an operational
        // destroy-failed, which stays a plain error.
        resolveContainerAction(get, set, msg.environmentId, {
          action: typeof msg.action === 'string' ? msg.action : '',
          status: null,
          error: parsed.message || 'Container action failed.',
          liveSessions: msg.reason === 'live-sessions',
        });
      } else if (parsed.code === 'BYOK_POOL_ACTION_FAILED' && typeof msg.action === 'string') {
        // #6135: a failed byok_pool_action echoes the exact action (+ key for
        // recycle) — clear that target's pending state and surface the reason
        // inline (the generic branch below still raises the toast, matching the
        // CONTAINER_ACTION_FAILED precedent).
        resolveByokPoolAction(get, set, byokPoolActionTargetId(msg.action, typeof msg.key === 'string' ? msg.key : null), {
          action: msg.action,
          note: null,
          error: parsed.message || 'BYOK pool action failed.',
        });
      } else if (parsed.code === 'HOST_PRUNE_ACTION_FAILED' && typeof msg.kind === 'string') {
        // #6140: a failed host_prune_action echoes the exact kind — clear that
        // kind's pending state and surface the reason inline (the generic branch
        // below still raises the toast, matching the precedents).
        resolveHostPruneAction(get, set, msg.kind, {
          note: null,
          error: parsed.message || 'Host prune failed.',
        });
      } else if (parsed.code === 'SIMULATOR_ACTION_FAILED' && typeof msg.udid === 'string') {
        // #6136: a failed simulator_action echoes the exact udid (+ action) —
        // clear that device's pending state and surface the reason inline (the
        // generic branch below still raises the toast, matching the precedents).
        resolveSimulatorAction(get, set, msg.udid, {
          action: typeof msg.action === 'string' ? msg.action : '',
          note: null,
          error: parsed.message || 'Simulator action failed.',
        });
      } else if (parsed.code === 'EMULATOR_ACTION_FAILED' && (typeof msg.avd === 'string' || typeof msg.serial === 'string')) {
        // #6137: a failed emulator_action echoes the target (avd for boot,
        // serial for kill) — clear that target's pending state and surface the
        // reason inline (the generic branch below still raises the toast).
        const action = typeof msg.action === 'string' ? msg.action : '';
        const targetId = action === 'boot'
          ? (typeof msg.avd === 'string' ? msg.avd : '')
          : (typeof msg.serial === 'string' ? msg.serial : '');
        if (targetId) {
          resolveEmulatorAction(get, set, targetId, {
            action,
            note: null,
            error: parsed.message || 'Emulator action failed.',
          });
        }
      } else if (parsed.code === 'WSL_ACTION_FAILED' && typeof msg.distro === 'string') {
        // #6138: a failed wsl_action echoes the exact distro (+ action) — clear
        // that distro's pending state and surface the reason inline (the generic
        // branch below still raises the toast, matching the precedents).
        resolveWslAction(get, set, msg.distro, {
          action: typeof msg.action === 'string' ? msg.action : '',
          note: null,
          error: parsed.message || 'WSL action failed.',
        });
      }
      if (parsed.category === 'crash' && parsed.sessionPatch) {
        const crashedId = parsed.sessionPatch.sessionId;
        if (crashedId && get().sessionStates[crashedId]) {
          updateSession(crashedId, (ss) => ({
            health: 'crashed' as const,
            messages: finalizeThinkingStreams([...ss.messages]),
          }));
          pushSessionNotification(crashedId, 'error', 'Session crashed');
        }
      } else if (parsed.category === 'create_failed') {
        // #8981: a fresh session's start() was refused. Record it as a coded chat
        // error (the shared chip routing keys off `code`) and keep the toast.
        // The server destroys the failed session right after and the next session_list
        // drops it with its messages, so the entry is appended to the active session
        // now, or parked and settled onto the session the client lands on.
        const failed = sharedSessionCreateFailed(msg);
        if (failed) {
          const plan = planCreateFailure(
            failed.sessionId,
            get().activeSessionId,
            (id) => !!get().sessionStates[id],
          );
          if (plan.kind === 'now') {
            updateSession(plan.targetSessionId, (ss) => ({ messages: [...ss.messages, failed.chatMessage] }));
          } else if (plan.kind === 'defer' && failed.sessionId) {
            // The failed session is about to vanish with its messages; the
            // session_list that drops it settles this onto the session we land on.
            stashCreateFailure(failed.sessionId, failed.chatMessage);
          }
        }
        if (parsed.message) {
          _adapters.alert.alert('Session Error', parsed.message);
          get().addServerError(parsed.message);
        }
      } else if (parsed.code === 'SESSION_NOT_FOUND') {
        // #4982 — dashboard's persisted `activeSessionId` points at a
        // pre-restart session id that no longer exists after
        // `session-manager.restoreState()` regenerated ids on the daemon
        // side (#4979). Without clearing the stale id, the next user send
        // trips the same error in a loop and the operator stays wedged.
        //
        // The SessionNotFoundChip reads `sessionNotFoundError` from the
        // store and renders an actionable banner over the empty-state
        // pane. The toast still fires so the operator sees the immediate
        // signal too, but the loop stops because activeSessionId is gone
        // and the next send addresses a different (operator-picked) id.
        get().setSessionNotFoundError({
          attemptedSessionId: parsed.attemptedSessionId ?? null,
          message: parsed.message ?? 'Session not found.',
        });
        // #8488 — the active session is gone, so the per-active-session panels
        // (permission-audit history, memory stack) describe a session that no
        // longer exists: reset them in the same write as the id, like the two
        // death paths in `session_list` / `session_timeout` (#7588).
        set({ activeSessionId: null, ...createEmptySessionPanels() });
        if (parsed.message) {
          _adapters.alert.alert('Session Restarted', parsed.message);
          get().addServerError(parsed.message);
        }
      } else if (parsed.category === 'input_conflict') {
        // #5281 ①.3 — an expected "can't send right now" event, NOT a failure:
        // either another device's request is mid-flight, or this session is
        // still evaluating a previous draft. The generic branch below would
        // raise a modal alert + red serverError, which is the wrong register.
        // Instead: drop the stranded optimistic user message (its send was
        // rejected) + its thinking spinner, and surface a calm, transient
        // notice using the server's specific reason.
        //
        // sessionId resolution leans on the invariant that the dashboard only
        // ever sends to (and optimistically records on) its active session —
        // sendInput sets payload.sessionId = activeSessionId — so the echoed
        // sessionId is where the ghost lives. Revisit if a multi-session send
        // path is ever added.
        const conflictSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : get().activeSessionId;
        const rejectedId = typeof msg.clientMessageId === 'string' && msg.clientMessageId.length > 0
          ? msg.clientMessageId
          : null;
        // filterThinking drops the spinner immediately (no 5s safety-net wait);
        // the id filter removes the ghost send when the server echoed which
        // message it rejected — but ONLY the optimistic user_input at that id,
        // never a colliding message of another type.
        const dropGhost = (messages: ChatMessage[]) =>
          filterThinking(messages).filter(
            (m) => !(rejectedId && m.id === rejectedId && m.type === 'user_input'),
          );
        if (conflictSessionId && get().sessionStates[conflictSessionId]) {
          updateSession(conflictSessionId, (ss) => ({
            // #9035 — mark the refused send not-dispatched so the composer
            // recovery (App.tsx) returns its text; it never overwrites newer typing.
            inputDeliveries: rejectInputDeliveryForConflict(ss.inputDeliveries, rejectedId, parsed.message ?? undefined),
            messages: dropGhost(ss.messages),
            streamingMessageId: ss.streamingMessageId === 'pending' ? null : ss.streamingMessageId,
            // #6302 — the optimistic turn is being torn down (server rejected the
            // send); drop its owner alongside the 'pending' sentinel.
            ...(ss.streamingMessageId === 'pending' ? { pendingClientMessageId: null } : {}),
          }));
        } else {
          // Root-level (CLI single-session) store mode: addUserMessage put the
          // optimistic entry on the top-level messages/streamingMessageId, so
          // clean those instead of a per-session slot.
          set((state: ConnectionState) => ({
            messages: dropGhost(state.messages),
            streamingMessageId: state.streamingMessageId === 'pending' ? null : state.streamingMessageId,
          }));
        }
        // Prefer the server's specific reason (cross-device vs evaluator lock);
        // fall back to a variant-neutral notice for an older server.
        get().addInfoNotification(
          parsed.message || 'Your message wasn’t sent — the session is busy. Wait for it to finish, or interrupt the current run.',
        );
      } else if (parsed.message) {
        // #9649: an uncoded resume refusal (provider cannot resume, cwd not
        // allowed, createSession threw) carries no correlation, so the toast
        // stays; but a viewer waiting on its takeover has been answered, so it
        // shows the reason instead of timing out with a false "no answer".
        const waiting = get().transcriptViewer;
        // Every error ends the wait except a CONVERSATION_IN_USE refusal: reaching
        // this tail, that one is about a DIFFERENT conversation than the viewer's.
        if (waiting?.takeoverPending && msg.code !== 'CONVERSATION_IN_USE') {
          clearTakeoverTimer();
          set({ transcriptViewer: { ...waiting, takeoverPending: false, takeoverRefusal: parsed.message } });
        }
        _adapters.alert.alert('Session Error', parsed.message);
        get().addServerError(parsed.message);
      }
      break;
    }

    // session_stopped — migrated to the shared dispatch table (#5618 Batch 3;
    // handled by runDispatch before this switch). Sets stoppedAt/stoppedCode on
    // the target session (shared with the app) and fires the dashboard-specific
    // info toast (#4878) via the `addInfoNotification` adapter hook.

    // --- History replay ---

    case 'history_replay_start': {
      // #9892: a live delta still waiting for its flush timer belongs to the reply the
      // replay's snapshot is about to complete. Applied now it is part of the text the
      // snapshot is compared with (a prefix, so the snapshot extends it); applied after,
      // it would be appended a second time. Done before the replay's baseline is read.
      deltaFlusher.flushNow();
      // Parser is shared via store-core; flag mutation stays at this call
      // site (module-level state, not store state).
      const { fullHistory, sessionId: replayTargetId, latestSeq } = sharedHistoryReplayStart(
        msg,
        get().activeSessionId,
      );
      // #4493/#7497 — the per-session window is opened by `reconcileReplayStart`
      // below (refcounted, so overlapping replays compose). `replayTargetId`
      // falls back to activeSessionId via sharedHistoryReplayStart, matching
      // the gates' targetId resolution.
      // #5555.4 — DO NOT wipe messages here. For a full rebuild we record the
      // pre-replay baseline and keep the existing messages visible; the
      // authoritative replayed set is appended after the baseline and swapped
      // in atomically at history_replay_end (no blank flash). For a delta
      // replay (cursor honoured) this is purely append-only. `latestSeq` seeds
      // the cursor so an already-current empty replay still advances it.
      {
        // #7524 — the MESSAGES, not their length. The baseline the swap cuts at
        // is re-derived from these ids, so a mid-window removal (Stop dropping
        // the queued bubbles, `sendInterrupt` in connection.ts) moves the cut
        // instead of leaving it addressing the wrong element.
        const curMessages =
          (replayTargetId && get().sessionStates[replayTargetId]?.messages) || [];
        reconcileReplayStart(replayTargetId, fullHistory, curMessages, latestSeq, {
          // #8965 — captured now: the replay's own agent_idle frames flip isIdle.
          turnInFlight: !!replayTargetId && get().sessionStates[replayTargetId]?.isIdle === false,
        });
      }
      // Clear transient state — these events are not replayed from history,
      // so any surviving entries are stale from pre-disconnect
      // #7340: the `activeAgents` wipe targets `replayTargetId` (the session
      // this frame is actually replaying), NOT `activeSessionId`. It used to
      // use the latter, which was harmless only while no subagent outlived its
      // turn. `subscribe_sessions` replays every NEWLY-SUBSCRIBED background
      // session (server `session-handlers.js`), and both clients fire it for
      // all non-active sessions on every `session_list` — so on each reconnect
      // a burst of replays for sessions B, C, D each wiped the ACTIVE session
      // A's badge list, moments after A's own replay had correctly re-seeded
      // it. The server re-seeds by the replayed id, so keying the wipe to the
      // same id is what makes the pair a genuine snapshot replace.
      //
      // `replayTargetId` falls back to `activeSessionId` when the frame omits
      // `sessionId`, so the single-session case is unchanged. This mirrors what
      // #4909 did for `stoppedAt`/`stoppedCode` — in the APP's copy of this
      // case, which is where that block lives; the dashboard has no equivalent
      // block here because it clears `stoppedAt` in `connection.ts` instead.
      if (replayTargetId && get().sessionStates[replayTargetId]) {
        // `activeAgents?.length` — the old code read `ss.activeAgents.length`
        // unguarded and was safe only because `updateActiveSession` always
        // handed it the ACTIVE session, which is fully initialised. Targeting
        // the replayed session means it can now be handed a partially-built
        // state whose transient slices are still undefined.
        //
        // #7402 — `isPlanPending`/`planAllowedPrompts` are wiped here, on the
        // REPLAYED session, for the same KEYING reason as `activeAgents` (not
        // the guarding note above, which is about reading a partially-built
        // state). They used to be wiped via `updateActiveSession`, so the same
        // background-replay burst cancelled a pending plan approval the user
        // was looking at, on the very reconnect that was supposed to restore
        // it. #7340 moved `activeAgents` and deliberately left this alone to
        // keep its blast radius to the bug it was fixing; this is the
        // follow-up.
        //
        // #4466: activeTools is deliberately NOT wiped here. The earlier #4308
        // wipe rebuilt entries from replayed tool_start events with
        // startedAt = Date.now(), so the "Running <tool> · Ns" pill restarted
        // at 1s every time the user switched tabs. The in-flight set is
        // authoritative (carried in-memory, not derivable from history), so
        // keeping it intact preserves the elapsed-time clock. tool_result
        // events that fire during replay still correctly drop resolved entries
        // via sharedToolResult, and the dedup logic in sharedToolStart prevents
        // replayed tool_start events from re-adding tools already in
        // activeTools.
        updateSession(replayTargetId, (ss) => {
          const patch: Partial<SessionState> = {};
          if ((ss.activeAgents?.length ?? 0) > 0) patch.activeAgents = [];
          if (ss.isPlanPending) {
            patch.isPlanPending = false;
            patch.planAllowedPrompts = [];
          }
          return patch;
        });
      }
      break;
    }

    case 'history_replay_end':
      // Parser is shared via store-core; flag mutation stays here.
      const replayEnd = sharedHistoryReplayEnd(msg);
      // #4493/#7497 — the window is closed by `reconcileReplayEnd` below, which
      // DECREMENTS: with two replays of this session in flight the window stays
      // open until the last end. `endTargetId` falls back to activeSessionId to
      // mirror sharedHistoryReplayStart's resolution.
      {
        const endTargetId =
          (typeof msg.sessionId === 'string' && msg.sessionId) || get().activeSessionId;
        // #5555.4 — atomic swap for a full rebuild: replace messages with the
        // appended replayed tail in ONE update (old prefix dropped here, not at
        // start → no blank flash). reconcileReplayEnd also advances the cursor
        // from `latestSeq`. Returns null for a delta replay (nothing to swap).
        // #9021: undefined for an incomplete replay, so the cursor is not advanced.
        const endLatestSeq = replayEnd.cursorSeq;
        if (endTargetId && get().sessionStates[endTargetId]) {
          const endSession = get().sessionStates[endTargetId]!;
          // #8960 — hand over the live stream id so the swap keeps a response
          // that is still streaming (it is not in server history yet).
          const { swappedMessages, previousMessages } = reconcileReplayEnd(
            endTargetId,
            endSession.messages,
            endLatestSeq,
            {
              streamingMessageId: endSession.streamingMessageId,
              turnInFlight: endSession.isIdle === false,
              queuedMessageIds: (endSession.queuedMessages ?? [])
                .map((q) => q.clientMessageId)
                .filter((id): id is string => typeof id === 'string'),
            },
            replayEnd.resumeCursor,
          );
          // #10004: anchor carried refusals against the pre-rebuild prefix only. Newly
          // replayed rows were never neighbours of a missing bubble in the old list.
          const afterSwap = (swappedMessages ?? endSession.messages) as SessionState['messages'];
          const restored = restoreRefusedNotSent(
            afterSwap, (previousMessages ?? endSession.messages) as SessionState['messages'], endSession.inputDeliveries,
          );
          if (swappedMessages || restored !== endSession.messages) {
            updateSession(endTargetId, () => ({ messages: restored }));
          }
        } else {
          // Session vanished mid-replay — still settle the cursor.
          reconcileReplayEnd(endTargetId, [], endLatestSeq, {}, replayEnd.resumeCursor);
        }
        // #9024 — a replayed reply that recorded where tool calls interrupted its text
        // is laid out around those tool cards now the replay (and its swap) is over:
        // every tool row is held, the stale prefix is gone and nothing is inserted
        // while the replay's append provenance is still recorded. A delta replay ends
        // here too. (The dashboard's flat, no-session-state fallback has no
        // replay-end path, so a reply there stays one bubble.)
        if (endTargetId) {
          updateSession(endTargetId, (ss) => {
            const laidOut = layoutReplayedRepliesAtReplayEnd(endTargetId, ss.messages);
            return laidOut ? { messages: laidOut as SessionState['messages'] } : {};
          });
        }
        // #9795 — the follow-ups a Stop discarded come back from history one notice
        // each; join those of one Stop into the single "Not sent" notice now every
        // entry (and the swap) is in. A delta replay ends here too.
        if (endTargetId) {
          updateSession(endTargetId, (ss) => {
            const settled = settleReplayedDiscardNoticesAtReplayEnd(endTargetId, ss.messages);
            return settled ? { messages: settled as SessionState['messages'] } : {};
          });
        }
        // #6808 — a checkpoint restore parks "what this restore did" for the NEW
        // session. It was shown at session_switched; a full-history replay wipes
        // that, so re-append it here, AFTER the swap, and clear it.
        if (endTargetId) {
          updateSession(endTargetId, (ss) => {
            const withNotice = settlePendingRestoreNotice(endTargetId, ss.messages);
            return withNotice ? { messages: withNotice as SessionState['messages'] } : {};
          });
        }
        // #10392: the echo that retires a clarify card only reaches viewers of the
        // session, so one answered while this client was away shows up only here.
        // While another replay is open the list can hold the history twice; wait for the last end.
        if (endTargetId && !isSessionReplaying(endTargetId)) {
          updateSession(endTargetId, (ss) =>
            clarifyAnsweredInHistory(ss) ? { pendingEvaluatorClarify: null } : {});
        }
        // Mark replayed prompts as answered — the premise being that any prompt
        // in history has already been resolved by the server.
        //
        // The predicate, its three exclusions and the reasoning behind each now
        // live in ONE place: `sweepUnansweredPromptsAtReplayEnd` in store-core's
        // replay-reconcile.ts. Both clients carried byte-identical copies of it
        // through #7410 and #7419, which is the drift #7420 removed.
        //
        // What stays here is the KEYING. #7410 — keyed to `endTargetId`, NOT
        // `activeSessionId`. The predicate matches LIVE prompts as well as
        // historical ones, and `subscribe_sessions` replays every background
        // session, so keyed to the active session a BACKGROUND session's
        // replay-end stamped '(resolved)' on a permission approval the user was
        // looking at — on every multi-session reconnect. Fourth instance of this
        // mis-keying in this pair of files after #4909, #7340 and #7402.
        //
        // `endTargetId` already falls back to `activeSessionId` when the frame
        // omits `sessionId`, so the single-session case is unchanged; and
        // `updateSession` no-ops on an id with no state, which is the right
        // outcome for the "session vanished mid-replay" branch above.
        if (endTargetId) {
          updateSession(endTargetId, (ss) => {
            const swept = sweepUnansweredPromptsAtReplayEnd(endTargetId, ss.messages);
            return swept ? { messages: swept } : {};
          });
        }
      }
      break;

    // --- User input echoed from other clients ---

    case 'user_input': {
      // Server broadcasts user_input to all OTHER clients when someone sends a message.
      // Skip if it came from this client (we already show it via optimistic UI).
      const userInput = sharedUserInput(msg, get().myClientId, get().activeSessionId,
        (sessionId) => get().sessionStates[sessionId]?.messages ?? []);
      if (!userInput) break;
      // #8301: the daemon wrote this turn (the CI wake), not a person. Optional on
      // the wire: absent for typed input and for an older server.
      const fromDaemon = msg.source === 'daemon' || isServerAssignedMessageId(userInput.chatMessage.id);
      // Write user message to terminal buffer for Output view. `appendTerminalData`
      // writes to the ACTIVE session's buffer whatever session the input belongs
      // to, so a turn for a background session (a wake, or another client typing
      // there) must not put "> ..." into the session being looked at.
      // #9262: nor into a claude-tui session's live PTY mirror.
      if (userInput.content && userInput.sessionId === get().activeSessionId
        && !isClaudeTuiSession(get().sessions, userInput.sessionId)) {
        get().appendTerminalData(`\r\n\x1b[33m> ${userInput.content}\x1b[0m\r\n\r\n`);
      }
      // #3188: a remote client just answered (or otherwise sent a fresh
      // user_input for this session). Any locally-rendered evaluator
      // clarify prompt is now stale — clear it so two paired clients
      // don't both keep showing the question after one has responded.
      updateSession(userInput.sessionId, (ss) => {
        const patch: Partial<SessionState> = {
          messages: userInput.replaceId
            ? ss.messages.map((m) => m.id === userInput.replaceId ? userInput.chatMessage : m)
            : [...ss.messages, userInput.chatMessage],
        };
        // A daemon turn answers nothing: the server still holds the clarify
        // question, so the card must stay until a person responds to it.
        const pending = ss.pendingEvaluatorClarify;
        const isHeldInput = pending?.messageId === userInput.chatMessage.id
          && (pending.attempt === undefined || pending.attempt === userInput.chatMessage.attempt);
        if (pending && !fromDaemon && !isHeldInput) patch.pendingEvaluatorClarify = null;
        return patch;
      });
      break;
    }

    // --- Existing message handlers (now session-aware) ---

    case 'message': {
      // Use the shared resolver so trim / empty-string normalization stays
      // consistent with sharedMessageHandler and the rest of store-core.
      const targetId = resolveSessionId(msg, get().activeSessionId);
      // Resolve the cache used for replay-dedup (target session if known,
      // else the global message log).
      const targetState = targetId ? get().sessionStates[targetId] : null;
      // #5555.4 — during a FULL rebuild, dedup only against the appended replay
      // tail (replayDedupCache slices off the about-to-be-discarded prefix) so a
      // replayed entry isn't suppressed by an id in the prefix and then lost in
      // the swap. For delta replay / no rebuild this returns the whole array.
      const cached = replayDedupCache(
        targetId,
        targetState ? targetState.messages : get().messages,
      );
      // #4493 — dedup against history only when THIS message's session is
      // currently replaying. A module-wide boolean would suppress live
      // messages for session B while A replays. #7477 — asked of the replay
      // REFCOUNT, not the Set: the first of two overlapping ends deletes the
      // Set entry and replay #2 then re-appends its whole tail undeduped.
      const messageIsReplay = isSessionReplaying(targetId);
      // #5555.3 — advance this session's cursor as we apply a replayed entry.
      if (messageIsReplay) recordHistorySeq(targetId, (msg as { historySeq?: unknown }).historySeq);
      const result = sharedMessageHandler(msg, get().activeSessionId, messageIsReplay, cached);
      if (!result.shouldDispatch) {
        // #6630 / #8444: a replayed reasoning or response entry that is the fuller
        // copy of a bubble the client holds (its stream was cut off by a disconnect)
        // fills it in.
        const reconcile = result.reconcile;
        if (reconcile && targetId && get().sessionStates[targetId]) {
          updateSession(targetId, (ss) => applyMessageReconcileToSession(ss, reconcile));
        }
        break;
      }
      const newMsg = result.chatMessage;
      if (targetId && get().sessionStates[targetId]) {
        // #7577 — placeholder removal and message append are two different
        // replay-observer shapes. Combining them into one filtered append made
        // the positional provenance record unclassifiable, so one replayed
        // entry could disable ordering for the rest of the window. The replay
        // observer recognizes the exact terminal-placeholder removal, then the
        // ordinary trailing append is recordable.
        // Avoid the extra store update when there is no placeholder to remove.
        const hasThinkingPlaceholder = newMsg.id !== 'thinking'
          && get().sessionStates[targetId]!.messages.some((message) => message.id === 'thinking')
        if (hasThinkingPlaceholder) {
          updateSession(targetId, (ss) => ({
            messages: ss.messages.filter((message) => message.id !== 'thinking'),
          }));
        }
        // #8518: a replayed reasoning bubble that was recorded as belonging above a
        // tool row / the answer is rebuilt there, as the live one was.
        updateSession(targetId, (ss) => ({
          messages: result.thinkingPrecedes
            ? placeThinkingBubble(ss.messages, newMsg, result.thinkingPrecedes)
            : [...ss.messages, newMsg],
        }));
      } else if (result.thinkingPrecedes) {
        // #8532 N3: the flat fallback places a hinted reasoning bubble the same way
        // (same placement, same placeholder drop as addMessage); unhinted entries
        // keep going through addMessage below.
        set((state) => ({
          messages: placeThinkingBubble(
            state.messages.filter((m) => m.id !== 'thinking' || newMsg.id === 'thinking'),
            newMsg,
            result.thinkingPrecedes,
          ),
        }));
      } else {
        get().addMessage(newMsg);
      }
      // #7603 — the container-health state rides in on this same `error`
      // envelope. `containerLostPatch` is non-null only for the two container
      // codes and only for a LIVE message (store-core gates replay), so this
      // is a no-op for every other message. Applied from the SHARED parse, not
      // re-derived here — the app applies the identical patch.
      const containerLost = result.containerLostPatch;
      if (containerLost?.sessionId && get().sessionStates[containerLost.sessionId]) {
        updateSession(containerLost.sessionId, () => containerLost.patch);
      }
      // Surface rate limit / usage limit errors prominently (#616)
      if (result.isRateLimitError && result.errorContent) {
        _adapters.alert.alert('Usage Limit', result.errorContent);
      }
      break;
    }

    case 'result': {
      // Flush any buffered deltas before clearing streaming state
      deltaFlusher.flushNow();
      // Clean up permission boundary split tracking
      _postPermissionSplits.clear();
      _deltaIdRemaps.clear();
      const normalized = sharedResultUsage(msg, get().activeSessionId);
      const targetId = normalized.sessionId;
      const interrupted = isInterruptedResult(msg);
      // Resolve cost: server provides it for Claude; compute client-side for
      // sessions whose provider really cannot return a cost number (Codex,
      // Gemini). The provider gate is intentionally narrow — see
      // CLIENT_ESTIMATED_COST_PROVIDERS — so a new server-side priced
      // provider that just happens to emit `cost: null` momentarily (race,
      // edge case) doesn't get a wrong client-side estimate written into
      // its session state. The shared helper returns null when msg.cost
      // is missing/non-numeric; we fall back to client-side pricing only
      // when we have a usage payload AND the provider is on the list.
      // #4206: this list is also imported by status-tooltips.ts so the
      // "estimated client-side" tooltip wording can only diverge with an
      // explicit double edit.
      let resolvedCost: number | null = normalized.lastResultCost;
      if (resolvedCost === null && normalized.contextUsage) {
        const session = get().sessions.find(
          (s: SessionInfo) => s.sessionId === targetId,
        );
        const sessionModel = session?.model ?? null;
        const sessionProvider = session?.provider ?? null;
        if (sessionModel && sessionProvider && CLIENT_ESTIMATED_COST_PROVIDERS.has(sessionProvider)) {
          resolvedCost = calculateCost(
            sessionModel,
            normalized.contextUsage.inputTokens,
            normalized.contextUsage.outputTokens,
          );
        }
      }
      const resultPatch = {
        // #7603 — a completed turn is the positive proof the container works,
        // so it releases the container-lost banner. A turn whose container is
        // gone throws inside the SDK query loop and is surfaced from the CATCH
        // branch (sdk-session.js `_classifyContainerFailure`), so it never
        // reaches this path. Deliberately NOT keyed off `claude_ready` like
        // `stoppedAt` is: the server re-sends `claude_ready` on every reconnect
        // and session switch whenever `session.isReady` (ws-history
        // `sendSessionInfo`), and `isReady` describes the child process, not
        // the container — clearing on it would hide a still-broken container.
        ...clearContainerLostPatch(),
        streamingMessageId: null as string | null,
        contextUsage: normalized.contextUsage,
        // #6769: the occupancy snapshot PERSISTS across turns — only a result
        // that carries a new snapshot moves it (including DOWN after a
        // compaction). A result without one (older server, no-signal
        // provider, transient getContextUsage failure) keeps the last value
        // rather than blanking the meter.
        ...(normalized.contextOccupancy
          ? { contextOccupancy: normalized.contextOccupancy }
          : {}),
        lastResultCost: resolvedCost,
        lastResultDuration: normalized.lastResultDuration,
        // #9272/#10399: a stopped or interrupted turn is not "finished" — stamp
        // it for the unfocused-window notification. A REPLAYED result (history
        // replay, or the restore-time `interrupted` one) is an old turn's end and
        // must not mark the current one, mirroring handleResultUsage's own test.
        ...((interrupted || isStopTurnOutcome(normalized.turnOutcome?.outcome))
          && typeof msg.historySeq !== 'number' && msg.replayed !== true
          ? { lastTurnStoppedAt: Date.now() }
          : {}),
      };
      // #6627 — reconcile the queue against the result's authoritative queueLength
      // so a stale "Queued" bubble (from a dropped/late message_dequeued) self-heals
      // on this turn boundary. Null when the server sent no queueLength (older).
      const queueReconcile = handleResultQueueReconcile(msg, get().activeSessionId);
      // #10074 -- notify when a background session finishes a LIVE turn. The mark
      // survives `stream_end`; a replayed result never notifies and never consumes
      // it. Text follows how the turn ended (null = raise nothing, #9241/#10061).
      const replayedResult = msg.replayed === true || typeof msg.historySeq === 'number';
      const sawLiveTurn = !!targetId && !replayedResult && _liveTurnSessions.delete(targetId);
      const noticeText = turnCompletionNoticeText(msg.turnOutcome, msg.interrupted, msg.endedByStop);
      if (targetId && get().sessionStates[targetId] && sawLiveTurn && noticeText !== null) {
        pushSessionNotification(targetId, 'completed', noticeText, undefined, { interrupted });
      }
      if (targetId && get().sessionStates[targetId]) {
        // Force a new messages array reference so selectors detect the change,
        // even when flushPendingDeltas() was a no-op (timer already flushed).
        updateSession(targetId, (ss) => {
          // #4308 — `result` is a guaranteed turn boundary; any still-tracked
          // activeTools are a missed tool_result (server crash, dropped
          // broadcast) and must be dropped so the activity indicator can't
          // get stuck on a phantom "Running X". Mirror in agent_idle.
          //
          // #7515 — and it is UNCONDITIONAL. This clear carried a
          // `!isSessionReplaying(targetId)` replay gate from #4491 until
          // #7515 adjudicated the contradiction it created: the gate could
          // not change what the user sees, because `agent_idle` — which is
          // NOT replay-gated, anywhere — wipes `activeTools` on the very next
          // frame. `sendHistoryEntry` (packages/server/src/ws-history.js)
          // synthesizes one after EVERY replayed `result`, deliberately since
          // #4628, and `event-normalizer.js` appends one to every live
          // `result` just as unconditionally.
          //
          // That pairing is a PRODUCER-level guarantee, and only that. No
          // producer emits a `result` without an adjacent `agent_idle` — those
          // two are the only `result` producers, and the #7484 JSONL heal is
          // the only unpaired `agent_idle` producer. The TRANSPORT can still
          // split the pair: `ws-broadcaster.js`'s `_sendOneWithBackpressure`
          // DROPS a frame over the 1MB buffered threshold and keeps the socket
          // open (the live path sends the two as separate `broadcastToSession`
          // calls, ws-forwarding.js), and `ws-client-sender.js` latches
          // `_evicted` + `ws.close(4008)` post-send, which swallows the second
          // of `sendHistoryEntry`'s two `send()` calls. Benign either way, and
          // stated rather than glossed: the deleted gate only ever suppressed
          // the sweep DURING a replay, so an unpaired live `result` behaves
          // identically before and after — it just runs #4308 on a real turn
          // boundary — and the replay split ends in a close, whose reconnect
          // re-anchors the in-flight tool from the wire timestamp (#4607).
          //
          // So the gated and ungated branches had the same observable outcome
          // wherever the gate could act at all — the false-safety shape
          // docs/false-safety-guards.md catalogues.
          //
          // `agent_idle` OWNS the wipe. It has to: it is the only frame that
          // can clear a zombie "Running X" chip left by an orphan tool_start
          // (#4628), and on a JSONL-sourced full-history replay it is the only
          // frame that touches tool state at all (#7484/#7500 — a heal
          // emitted MID-window on purpose, which is why gating `agent_idle`
          // on the replay window was rejected rather than adopted).
          //
          // #4466's actual symptom — the "Running Bash · 1s" clock reset — is
          // NOT what this gate was holding back. History entries carry the
          // server-side `timestamp` stamped at append time, and
          // `sharedToolStart` re-anchors `startedAt` from it, so the elapsed
          // clock survives an empty activeTools set (#4607). Pinned by
          // "the wipe does not reset the elapsed clock…" in
          // message-handler.test.ts.
          // #6627 — self-heal a stale "Queued" bubble on the turn boundary.
          // LIVE results only: a REPLAYED result (on switch_session) carries a
          // stale queueLength that must not trim the current queue (mirrors the
          // activeTools replay guard below). Only patch queuedMessages when the
          // reconcile actually trimmed an orphan — reconcileQueueLength returns
          // the same array reference in the common in-sync case, so gating on
          // referential inequality avoids a needless write/rerender every turn.
          const currentQueue = ss.queuedMessages ?? [];
          const reconciledQueue =
            queueReconcile && !isSessionReplaying(targetId)
              ? queueReconcile.applyTo(currentQueue).queuedMessages
              : currentQueue;
          // #10113: a turn that ends with no stream_start leaves no empty placeholder or owner behind.
          // A result that precedes the daemon's acknowledgement of the pending send is the stopped
          // turn's: the faked turn survives it whole, 'pending' stream id included.
          // #10123: a Stop settled by the daemon's 5 s safety timer ends the turn with an `interrupted` result and no
          // `session_stopped`; the held follow-up still flushes into a restarted CLI, so mark it like #10121 does. A stall or
          // watchdog result, a crash and an agent's own cancel end the turn the same way and mark too, which is intended.
          const markedQueue = markOwnQueuedOnInterruptedResult(msg, reconciledQueue, ss.inputDeliveries) ?? reconciledQueue;
          const keepFake = holdsUnackedFakedTurn(ss);
          const retired = retirePendingPlaceholder(ss);
          const patch: Partial<SessionState> = {
            ...resultPatch,
            ...(keepFake ? { streamingMessageId: ss.streamingMessageId } : {}),
            ...(retired?.pendingClientMessageId === null ? { pendingClientMessageId: null } : {}),
            // #6756 — `result` is the guaranteed turn boundary; finalise any
            // thinking bubble whose own stream_end was dropped (mirrors the
            // activeTools orphan sweep below).
            // #7365 (review round 2) — mark the position-independent
            // turn-end (turn-boundaries.ts) on the same unconditional,
            // live-or-replayed path. Order doesn't matter here: finalizing a
            // thinking stream never changes WHICH message is last, only its
            // own `thinkingStreaming` field.
            // #7326 — marker BEFORE the boundary stamp, so the boundary lands on
            // the marker (the true end of the turn) rather than the bubble above it.
            messages: markTurnBoundary(appendTurnOutcomeMarker(finalizeThinkingStreams([...(retired?.messages ?? ss.messages)]), normalized.turnOutcome, replayDedupCache(targetId, ss.messages))),
            ...(markedQueue !== currentQueue ? { queuedMessages: markedQueue } : {}),
          };
          if (ss.activeTools.length > 0) patch.activeTools = [];
          return patch;
        });
      } else {
        set((s) => ({ ...resultPatch, messages: markTurnBoundary(appendTurnOutcomeMarker(finalizeThinkingStreams([...s.messages]), normalized.turnOutcome)) }));
      }
      break;
    }

    // available_models — migrated to the shared dispatch table (#5618 Batch 5a;
    // handled by runDispatch before this switch). Non-array payloads are a no-op
    // that preserves the existing rosters. #7728: the roster lands under the
    // broadcasting provider's key in `modelsByProvider` (one shared write; the
    // dashboard-only `extendModelsPatch` hook is retired).

    // confirm_permission_mode — migrated to the shared dispatch table (#5556)


    // agent_spawned / agent_completed / agent_event / background_work_changed /
    // plan_started — migrated to the shared dispatch table (#5556 slice 2)

    // plan_ready — migrated to the shared dispatch table (#5618; runDispatch). The
    // dashboard has no plan notification, so it omits the notifyPlanReady hook.

    // inactivity_warning — migrated to the shared dispatch table (#5556 slice 2)

    case 'permission_expired': {
      const { requestId: expiredRequestId, systemMessage: expiredSystemMsg } =
        sharedPermissionExpired(msg);
      if (expiredRequestId) {
        // #6559 — prune the pulled input for an expired prompt. Hoisted above the
        // alreadyAnswered early-return so both branches drop it (guarded copy-delete).
        set((s) => {
          if (!s.permissionInputs || !Object.prototype.hasOwnProperty.call(s.permissionInputs, expiredRequestId)) return {};
          const next = { ...s.permissionInputs };
          delete next[expiredRequestId];
          return { permissionInputs: next };
        });
        // If this request was already answered (via Allow/Deny/AllowSession, on
        // this client or another), this is the race condition from #2833 — the
        // server expired the prompt after we answered. Suppress the
        // "Expired — already handled" append so the UI does not surface it as an
        // error to the user.
        //
        // #7388: the gate is the SHARED `isPermissionRequestAnswered`, reading the
        // prompt's own `answered` decision token — the same signal the app uses,
        // so "was this already answered?" now has one implementation instead of
        // two that happened to agree. It previously read `resolvedPermissions`,
        // which (a) is dashboard-only, (b) is capped at 1000 entries so a long
        // session could evict the answer and resurrect the bug, and (c) cannot be
        // seeded by `FixtureInitialState`, which is why this path had no
        // cross-client contract coverage at all. Every OTHER read of
        // `resolvedPermissions` is untouched (PermissionPrompt's remount-durable
        // answered UI, ChildAgentEventList, ViewerPreWriteReview) — only this
        // gate moves.
        //
        // KNOWN LIMIT, and the condition that would make it a bug: a permission
        // with no `type:'prompt'` ChatMessage is invisible here. Child-agent
        // permissions are exactly that — they arrive as
        // `agent_event{eventType:'permission_request'}` and live in the parent
        // Task bubble's `childAgentEvents[]`, so `ChildAgentEventList`'s Allow
        // reaches `sendPermissionResponse` (setting `resolvedPermissions`) while
        // `markPromptAnsweredByRequestId` finds no message to stamp. It is not a
        // bug TODAY because no `permission_expired` ever reaches a child
        // requestId: byok-session relays the child's `permission_request` upward
        // (byok-session.js) but its FORWARDED set carries no `permission_expired`,
        // and `_expirePendingPermissions` fires on the CHILD session's own
        // bookkeeping. Relay child expiry upward and this gate goes silent on it
        // — stamp `answered` on the child row (or give it a real prompt message)
        // in the same change.
        const alreadyAnswered = isPermissionRequestAnswered(
          get().sessionStates,
          expiredRequestId,
          get().messages,
        );
        // #8374: a record that already ENDED without a user decision (`stopped`,
        // `expired`) is as immune to a late expiry as an answered one, but must not
        // be told "your response was already recorded" -- none was. A Stop that
        // beat a stale Allow from another device is exactly this race.
        if (!alreadyAnswered && hasPermissionOutcomeRecord(get().sessionStates, expiredRequestId, get().messages)) {
          const readStamp = Date.now();
          set((s) => ({
            sessionNotifications: s.sessionNotifications.map((n) =>
              n.requestId === expiredRequestId && n.readAt === undefined
                ? { ...n, readAt: readStamp }
                : n
            ),
          }));
          break;
        }
        if (alreadyAnswered) {
          // #5008 — drain the banner stack without dropping the row from the
          // widget's durable history. See handlePermissionResolved for the
          // full rationale; this branch handles the #2833 race where expiry
          // arrives after we already resolved locally. Single timestamp per
          // mutation — see handlePermissionResolved for the pattern source.
          const readStamp = Date.now();
          set((s) => ({
            sessionNotifications: s.sessionNotifications.map((n) =>
              n.requestId === expiredRequestId && n.readAt === undefined
                ? { ...n, readAt: readStamp }
                : n
            ),
          }));
          // #2839: surface a user-centric info toast confirming the
          // response was already recorded, without exposing the underlying
          // server-side expiration race as an error-like message.
          get().addInfoNotification(PERMISSION_ALREADY_ANSWERED_NOTICE);
          break;
        }
        console.warn(`[ws] Permission ${expiredRequestId} expired: ${msg.message}`);
        const expTargetId = (msg.sessionId as string) || get().activeSessionId;
        if (expTargetId && get().sessionStates[expTargetId]) {
          updateSession(expTargetId, (ss) => ({
            messages: ss.messages.map((m) =>
              m.requestId === expiredRequestId && m.type === 'prompt'
                // #7335: `expiresAt` is what actually retires the card, and until
                // now nothing moved it. Clearing `options` reads like it should,
                // but #2853 records that PermissionPrompt hardcodes its own
                // buttons and NEVER reads that array — the dashboard's
                // interactive gate is `requestId && expiresAt && !answered`
                // (useMessageRenderer), and the countdown is seeded from
                // `Math.max(0, expiresAt - Date.now())`. So an expired prompt
                // went on offering a working Allow for the rest of its five
                // minutes, with "(Expired …)" printed next to it.
                //
                // Stamp it to NOW, not 0: the renderer's gate gives up on a
                // falsy `expiresAt` and would drop the whole card, erasing the
                // record of a tool call nobody answered (#7353). Now the card
                // stays, reads "Timed out", and offers nothing.
                //
                // Setting `answered` instead would be wrong: that field is a
                // DECISION token (#6222/#6223) and no decision was made.
                //
                // This also retires the tab badge and the "jump to next pending"
                // target, both of which key off `isLivePermissionPrompt`'s
                // `expiresAt > now`.
                ? {
                    ...m,
                    content: `${m.content}\n${expiredSystemMsg.content}`,
                    options: undefined,
                    expiresAt: Date.now(),
                  }
                : m
            ),
          }));
        }
        // #5008 — drain banner without dropping widget history. Mark the
        // matching row read; the banner filter (`readAt === undefined`)
        // drops it and the widget keeps the entry as part of its durable
        // intervention history. Updates the original #1580 auto-dismiss
        // contract from "remove" to "mark-read-and-keep". Single timestamp
        // per mutation — see handlePermissionResolved for the pattern source.
        const readStamp = Date.now();
        set((s) => ({
          sessionNotifications: s.sessionNotifications.map((n) =>
            n.requestId === expiredRequestId && n.readAt === undefined
              ? { ...n, readAt: readStamp }
              : n
          ),
        }));
      }
      break;
    }

    case 'permission_timeout': {
      // #5454: the dashboard previously dropped this event on the floor while
      // the app handled it (the #2661 close-out flagged the gap). Not yet
      // emitted by the server (see the handler-coverage SYNTHETIC_TYPES
      // note) — wired up now for parity via the shared store-core handler so
      // both clients react identically when the server grows the emit side.
      const { requestId: timeoutRequestId, systemMessage: timeoutSystemMsg } =
        sharedPermissionTimeout(msg);
      if (timeoutRequestId) {
        // Mark the matching prompt as auto-denied. Scan all session states
        // first (the prompt may have been stored in any session — mirrors the
        // handlePermissionResolved all-sessions search), then fall back to
        // the flat messages array for sessions not in sessionStates.
        const timeoutUpdater = (ss: { messages: ChatMessage[] }) => ({
          messages: ss.messages.map((m) =>
            m.requestId === timeoutRequestId && m.type === 'prompt'
              ? { ...m, content: `${m.content}\n(Auto-denied — permission timed out)`, options: undefined }
              : m
          ),
        });
        const timeoutStates = get().sessionStates;
        let timeoutFound = false;
        for (const sid of Object.keys(timeoutStates)) {
          if (timeoutStates[sid]?.messages.some((m) => m.requestId === timeoutRequestId)) {
            updateSession(sid, timeoutUpdater);
            timeoutFound = true;
            break;
          }
        }
        if (!timeoutFound) {
          set({ messages: timeoutUpdater({ messages: get().messages }).messages });
        }
        // #5008 — drain the banner stack without dropping the row from the
        // NotificationsWidget's durable history: stamp `readAt` instead of
        // removing (see handlePermissionResolved for the pattern source).
        const readStamp = Date.now();
        set((s) => ({
          sessionNotifications: s.sessionNotifications.map((n) =>
            n.requestId === timeoutRequestId && n.readAt === undefined
              ? { ...n, readAt: readStamp }
              : n
          ),
        }));
        // #6559 — prune the pulled input for a timed-out prompt too.
        set((s) => {
          if (!s.permissionInputs || !Object.prototype.hasOwnProperty.call(s.permissionInputs, timeoutRequestId)) return {};
          const next = { ...s.permissionInputs };
          delete next[timeoutRequestId];
          return { permissionInputs: next };
        });
      }
      // Surface a dismissible error toast so the operator knows the
      // permission was auto-denied (wording comes from the shared handler so
      // the two clients stay in sync).
      get().addServerError(timeoutSystemMsg.content);
      break;
    }

    // permission_rules_updated — migrated to the shared dispatch table (#5556)


    // user_question — migrated to the shared dispatch table (#5618)

    case 'server_status': {
      // Handle structured startup phase events (phase field present)
      const phase = msg.phase as string | undefined;
      // #2836: 'tunnel_warming' is the current phase name. 'tunnel_verifying'
      // is accepted as a legacy alias — older servers may still emit it.
      if (phase === 'tunnel_warming' || phase === 'tunnel_verifying') {
        const attempt = typeof msg.attempt === 'number' ? msg.attempt : null;
        const maxAttempts = typeof msg.maxAttempts === 'number' ? msg.maxAttempts : null;
        set({
          serverPhase: 'tunnel_warming',
          tunnelProgress: attempt != null && maxAttempts != null ? { attempt, maxAttempts } : null,
        } as Partial<ConnectionState>);
        break;
      }
      if (phase === 'ready') {
        const readyPatch: Partial<ConnectionState> = {
          serverPhase: 'ready',
          tunnelProgress: null,
        };
        // #5356: a quick tunnel coming up mid-connection makes the server
        // publicly reachable — merge into the exposure snapshot so the
        // warning banner appears even when auth_ok predated the tunnel.
        if ((msg as { tunnelMode?: unknown }).tunnelMode === 'quick') {
          const prevExposure = get().serverExposure;
          readyPatch.serverExposure = {
            lanBind: prevExposure?.lanBind ?? false,
            quickTunnel: true,
          };
        }
        set(readyPatch);
        break;
      }

      // Legacy plain-message server_status (no phase field, or unknown phase)
      const { chatMessage: statusMsg } = sharedServerStatusLegacy(msg);
      const activeStatusId = get().activeSessionId;
      if (activeStatusId && get().sessionStates[activeStatusId]) {
        updateActiveSession((ss) => ({
          messages: [...ss.messages, statusMsg],
        }));
      } else {
        get().addMessage(statusMsg);
      }
      break;
    }

    // rate_limited (#6334) — migrated to the shared dispatch table (#5618;
    // runDispatch). Byte-identical active-session notice; no per-client hook.

    // --- Multi-client awareness ---

    case 'client_joined': {
      const joined = sharedClientJoined(msg, get().connectedClients);
      if (!joined) break;
      set({ connectedClients: joined.roster });
      const deviceLabel = joined.client.deviceName || 'A device';
      const joinMsg: ChatMessage = {
        id: nextMessageId('client'),
        type: 'system',
        content: `${deviceLabel} connected`,
        timestamp: Date.now(),
      };
      // Global event — broadcast to all sessions so any tab shows it (single setState)
      const joinSessionIds = Object.keys(get().sessionStates);
      if (joinSessionIds.length > 0) {
        set((state: ConnectionState) => {
          const newSessionStates: typeof state.sessionStates = {};
          for (const sid in state.sessionStates) {
            const ss = state.sessionStates[sid]!;
            newSessionStates[sid] = { ...ss, messages: [...ss.messages, joinMsg] };
          }
          const activeId = state.activeSessionId;
          const patch: Partial<ConnectionState> = { sessionStates: newSessionStates };
          if (activeId && newSessionStates[activeId]) {
            patch.messages = newSessionStates[activeId].messages;
          }
          return patch;
        });
      } else {
        get().addMessage(joinMsg);
      }
      break;
    }

    case 'client_left': {
      const left = sharedClientLeft(msg, get().connectedClients);
      if (!left) break;
      set({ connectedClients: left.roster });
      const leftLabel = left.departingClient?.deviceName || 'A device';
      const leftMsg: ChatMessage = {
        id: nextMessageId('client'),
        type: 'system',
        content: `${leftLabel} disconnected`,
        timestamp: Date.now(),
      };
      // Global event — broadcast to all sessions so any tab shows it (single setState)
      const leftSessionIds = Object.keys(get().sessionStates);
      if (leftSessionIds.length > 0) {
        set((state: ConnectionState) => {
          const newSessionStates: typeof state.sessionStates = {};
          for (const sid in state.sessionStates) {
            const ss = state.sessionStates[sid]!;
            newSessionStates[sid] = { ...ss, messages: [...ss.messages, leftMsg] };
          }
          const activeId = state.activeSessionId;
          const patch: Partial<ConnectionState> = { sessionStates: newSessionStates };
          if (activeId && newSessionStates[activeId]) {
            patch.messages = newSessionStates[activeId].messages;
          }
          return patch;
        });
      } else {
        get().addMessage(leftMsg);
      }
      break;
    }

    // primary_changed / session_role / client_focus_changed — migrated to the
    // shared dispatch table (#5618 Batch 4; handled by runDispatch before this
    // switch). The dashboard's flat presence state (myClientId / followMode /
    // switchSession) is reached through the getMyClientId / getFollowMode /
    // switchSession adapter hooks, so the three cases are now fully shared. The
    // dashboard omits setPrimaryClientId (no secondary presence store).

    case 'directory_listing': {
      // #8303: an id-tagged reply belongs to ONE request (the New Session
      // browsability probe) and never reaches the shared slot; an untagged one
      // (autocomplete, the picker, an older daemon) goes to the slot as before.
      const payload = sharedDirectoryListing(msg);
      const listingRequestId = typeof msg.requestId === 'string' && msg.requestId ? msg.requestId : null;
      routeDirectoryListing(
        listingRequestId,
        { ...payload, entries: payload.entries as DirectoryEntry[] },
        get()._directoryListingCallback,
      );
      break;
    }

    case 'git_repo_check_result': {
      const cb = get()._gitRepoCheckCallback;
      if (cb) cb(sharedGitRepoCheckResult(msg));
      break;
    }

    case 'file_listing': {
      const fileBrowserCb = get()._fileBrowserCallback;
      if (fileBrowserCb) {
        const payload = sharedFileListing(msg);
        fileBrowserCb({ ...payload, entries: payload.entries as FileEntry[] });
      }
      break;
    }

    case 'file_content': {
      const payload = { ...sharedFileContent(msg), ...(typeof msg.errorCode === 'string' ? { errorCode: msg.errorCode } : {}) };
      // #7363 (part 2) — a chat-open probe's reply never reaches the viewer.
      if (get().settleChatOpenProbe(payload)) break;
      const fileContentCb = get()._fileContentCallback;
      if (fileContentCb) {
        fileContentCb(payload);
      }
      break;
    }

    case 'diff_result': {
      const diffCb = get()._diffCallback;
      if (diffCb) {
        const payload = sharedDiffResult(msg);
        // payload.files is now typed as DiffFile[] from store-core (#3132).
        diffCb({
          files: payload.files,
          error: payload.error,
        });
      }
      break;
    }

    case 'git_status_result': {
      const gitStatusCb = get()._gitStatusCallback;
      if (gitStatusCb) {
        const payload = sharedGitStatusResult(msg);
        // payload arrays are now strongly typed from store-core (#3132).
        gitStatusCb({
          branch: payload.branch,
          staged: payload.staged,
          unstaged: payload.unstaged,
          untracked: payload.untracked,
          untrackedOutsideCwd: payload.untrackedOutsideCwd,
          error: payload.error,
        });
      }
      break;
    }

    // #6780 — git branches (read-only listing) + stage/unstage/commit
    // mutations. Same callback-then-invoke shape as diff_result /
    // git_status_result above; git_stage_result and git_unstage_result share
    // one callback since their payloads are identical (mirrors the app).
    case 'git_branches_result': {
      const gitBranchesCb = get()._gitBranchesCallback;
      if (gitBranchesCb) {
        const payload = sharedGitBranchesResult(msg);
        gitBranchesCb({
          branches: payload.branches,
          currentBranch: payload.currentBranch,
          error: payload.error,
        });
      }
      break;
    }

    case 'git_stage_result':
    case 'git_unstage_result': {
      const gitStageCb = get()._gitStageCallback;
      if (gitStageCb) {
        const payload = sharedGitStageResult(msg);
        gitStageCb({ error: payload.error });
      }
      break;
    }

    case 'git_commit_result': {
      const gitCommitCb = get()._gitCommitCallback;
      if (gitCommitCb) {
        const payload = sharedGitCommitResult(msg);
        gitCommitCb({
          hash: payload.hash,
          message: payload.message,
          error: payload.error,
        });
      }
      break;
    }

    // #6876 — in-app PR creation result. Dashboard-only (no store-core shared
    // dispatch): validate the wire payload via the protocol schema so a
    // malformed server can't poison the panel, then hand the parsed fields to
    // the GitPanel-armed callback. Same callback-then-invoke shape as
    // git_commit_result above.
    case 'git_create_pr_result': {
      const gitCreatePrCb = get()._gitCreatePrCallback;
      if (gitCreatePrCb) {
        const parsed = ServerGitCreatePrResultSchema.safeParse(msg);
        if (!parsed.success) {
          // eslint-disable-next-line no-console
          console.warn('git_create_pr_result: invalid payload from server', parsed.error.issues);
          // Still resolve the armed callback (with an error) rather than a bare
          // `break`: GitPanel clears `prSubmitting` only from the callback, so
          // swallowing an invalid payload would leave the Create-PR button stuck
          // spinning, unrecoverable without a remount. (#6934)
          gitCreatePrCb({
            url: null,
            number: null,
            branch: null,
            base: null,
            error: 'Received a malformed PR-creation response from the server',
            existingUrl: null,
          });
          break;
        }
        const payload = parsed.data;
        gitCreatePrCb({
          url: payload.url,
          number: payload.number,
          branch: payload.branch,
          base: payload.base,
          error: payload.error,
          // #6938 — the pre-existing PR's URL (structured field), set only on
          // the "PR already exists" error path.
          existingUrl: payload.existingUrl ?? null,
        });
      }
      break;
    }

    // slash_commands / agent_list / provider_list — migrated to the shared
    // dispatch table (#5618 Batch 2; handled by runDispatch before this switch).
    // The dashboard has no secondary conversation store and trusts the server
    // provider payload, so it supplies neither the `syncSecondaryInventory` nor
    // the `mapProviderList` adapter hook — the dispatch handlers perform the
    // plain flat-state write, exactly as these cases did. (auth_bootstrap, which
    // folds the same lists into one connect-time frame, was migrated in #5618
    // Batch 5b — see below.) file_list remains dashboard-only.

    case 'file_list': {
      const fileResult = sharedFileList(msg);
      set({ filePickerFiles: fileResult.files as FilePickerItem[] });
      break;
    }

    // auth_bootstrap / tunnel_url_changed — migrated to the shared dispatch table
    // (#5618 Batch 5b; handled by runDispatch before this switch). auth_bootstrap
    // applies the provider list (verbatim — dashboard omits mapProviderList) + the
    // session-scope-guarded slash/agent lists + the tunnel URL via the
    // applyRotatedTunnelUrl hook; tunnel_url_changed's apply rides on that hook
    // alone (consulting previousUrl to match the registry entry).

    case 'byok_credentials_status': {
      // #4052: server replies after refresh / set / clear. The masked
      // form is intentionally the only key-shaped string we ever store —
      // never the raw value, even transiently.
      // #4144: fileExists must flow through too — the stale-file notice
      // and the Remove button are both gated on it. Hand-picking fields
      // here silently dropped it before (caught by agent-review on
      // PR #4174).
      // #4141: validate the wire payload via the protocol Zod schema
      // instead of raw `as` casts. A malformed server can no longer
      // store `status: 'unknown'` into the store; safeParse failure
      // logs a warn and leaves the store unchanged.
      const parsed = ServerByokCredentialsStatusSchema.safeParse(msg);
      if (!parsed.success) {
        // eslint-disable-next-line no-console
        console.warn('byok_credentials_status: invalid payload from server', parsed.error.issues);
        break;
      }
      const payload = parsed.data;
      set({
        byokCredentialsStatus: {
          status: payload.status,
          source: payload.source,
          masked: payload.masked,
          reason: payload.reason,
          fileExists: payload.fileExists,
        },
      });
      break;
    }

    case 'credentials_status': {
      // #3855: generalized provider-credential snapshot. Emitted in reply to
      // get_credentials_status and broadcast after every set/delete. The
      // masked previews are the only key-shaped strings we ever store — never
      // a raw value. Validate the wire payload via the protocol Zod schema so
      // a malformed server can't poison the store.
      const parsed = ServerCredentialsStatusSchema.safeParse(msg);
      if (!parsed.success) {
        // eslint-disable-next-line no-console
        console.warn('credentials_status: invalid payload from server', parsed.error.issues);
        break;
      }
      const payload = parsed.data;
      set({
        credentialsStatus: {
          credentials: payload.credentials.map((c) => ({
            key: c.key,
            provider: c.provider,
            label: c.label,
            kind: c.kind,
            status: c.status,
            source: c.source,
            masked: c.masked,
            oauth: c.oauth,
          })),
          fileExists: payload.fileExists,
          fileError: payload.fileError ?? null,
        },
      });
      break;
    }

    case 'provider_connection': {
      // #9579: value-free reply to provider_connect / provider_disconnect /
      // provider_connection_status. A reply that settles a connect/disconnect
      // we sent re-requests `list_providers` so the session-create provider list
      // and the model picker follow the change without a reload.
      const parsed = ServerProviderConnectionSchema.safeParse(msg);
      if (!parsed.success) {
        // eslint-disable-next-line no-console
        console.warn('provider_connection: invalid payload from server', parsed.error.issues);
        break;
      }
      const payload = parsed.data;
      const prev = get().providerConnections?.[payload.provider];
      const settled = !!prev?.pendingRequestId && payload.requestId === prev.pendingRequestId;
      set((state) => ({
        providerConnections: {
          ...(state.providerConnections ?? {}),
          [payload.provider]: {
            connected: payload.connected,
            keySource: payload.keySource ?? null,
            modelCount: payload.modelCount ?? null,
            envOverrides: payload.envOverrides === true,
            warning: payload.warning ?? null,
            error: null,
            // A status reply must not clear an unrelated in-flight request.
            pendingRequestId: settled ? null : (prev?.pendingRequestId ?? null),
            pendingAction: settled ? null : (prev?.pendingAction ?? null),
          },
        },
      }));
      if (settled) get().fetchProviders();
      break;
    }

    case 'credential_test_result': {
      // #3855: per-key test outcome. Store keyed by credential key so each row
      // renders its own inline result.
      const parsed = ServerCredentialTestResultSchema.safeParse(msg);
      if (!parsed.success) {
        // eslint-disable-next-line no-console
        console.warn('credential_test_result: invalid payload from server', parsed.error.issues);
        break;
      }
      const payload = parsed.data;
      set((state) => ({
        credentialTestResults: {
          ...state.credentialTestResults,
          [payload.key]: {
            ok: payload.ok,
            error: payload.error,
            model: payload.model,
            latencyMs: payload.latencyMs,
          },
        },
      }));
      break;
    }

    // notification_prefs — migrated to the shared dispatch table (#5556 slice 2)

    // checkpoint_created / checkpoint_list — migrated to the shared dispatch
    // table (#5618 Batch 6; handled by runDispatch before this switch). The
    // dashboard has no secondary checkpoint store, so it omits the
    // syncSecondaryCheckpoints adapter hook (the app implements it).

    // session_restore_failed / session_persist_failed — migrated to the shared
    // dispatch table (#5618 Batch 3; handled by runDispatch before this switch).
    // Both surface the error via the `addServerError` adapter hook (the dashboard
    // forwards the message to its connection-store addServerError banner); the
    // shared handlers own the message construction + console.warn.

    // mcp_servers — migrated to the shared dispatch table (#5556 slice 2)

    // cost_update — migrated to the shared dispatch table (#5618 Batch 5a;
    // handled by runDispatch before this switch). The dashboard applies only the
    // shared per-session sessionCost patch (it omits the app's setCostUpdate
    // flat/cost-store mirror).

    // session_usage / session_cost_threshold_crossed / dev_preview /
    // dev_preview_stopped — migrated to the shared dispatch table (#5556 slice 2)

    // -- Web tasks (Claude Code Web) --

    // web_task_created / web_task_updated — migrated to the shared dispatch
    // table (#5556 slice 4). Both were the byte-identical `sharedWebTaskUpsert`
    // → filter-and-append upsert (identical to the app's), now run by the table
    // via `_dispatchAdapter.updateState` (functional flat-state update).

    case 'web_task_error': {
      const { taskId: errTaskId, errorMessage, chatMessageContent } = sharedWebTaskError(msg);
      if (errTaskId) {
        // Update task status to failed
        set((state: ConnectionState) => ({
          webTasks: state.webTasks.map((t) =>
            t.taskId === errTaskId
              ? { ...t, status: 'failed' as const, error: errorMessage, updatedAt: Date.now() }
              : t,
          ),
        }));
      }
      // Show error as system message in chat. Build the ChatMessage here so
      // its id + timestamp are allocated after the task state update above.
      const errorMsg: ChatMessage = {
        id: nextMessageId('web'),
        type: 'system',
        content: chatMessageContent,
        timestamp: Date.now(),
      };
      const activeSid = get().activeSessionId;
      if (activeSid && get().sessionStates[activeSid]) {
        updateActiveSession((ss) => ({
          messages: [...ss.messages, errorMsg],
        }));
      } else {
        get().addMessage(errorMsg);
      }
      break;
    }

    // search_results — migrated to the shared dispatch table (#5618; runDispatch).
    // The staleness gate reads searchQuery via getSearchQuery; the dashboard has no
    // searchError / conversation-store mirror, so it omits applySearchResultsExtras.

    case 'log_entry': {
      const { entry } = sharedLogEntry(msg);
      set((state: ConnectionState) => ({
        logEntries: [...state.logEntries, entry].slice(-500),
      }));
      break;
    }

    case 'shell_pending_approval': {
      // #6277 — a user-shell spawn this client requested is HELD pending the
      // host operator's out-of-band approval (`chroxy shell approve <id>`).
      // Surface a one-time info toast so the requester knows it isn't stuck; the
      // normal session_switched confirms on approval, a session_error
      // (SHELL_APPROVAL_DENIED) arrives on deny, and it simply times out on
      // expiry. Dashboard-only for v1; mobile parity is deferred.
      const approvalId = typeof msg.approvalId === 'string' ? msg.approvalId : '';
      getStore()
        .getState()
        .addInfoNotification(
          `Shell pending host approval — run \`chroxy shell approve ${approvalId}\` on the host machine`,
        );
      break;
    }

    case 'session_warning': {
      const { sessionId: warnSessionId, message, systemMessage: warningMsg } =
        sharedSessionWarning(msg);
      if (warnSessionId && get().sessionStates[warnSessionId]) {
        const prevActiveId = get().activeSessionId;
        // Add warning to the target session's messages
        set((state: ConnectionState) => {
          const sess = state.sessionStates[warnSessionId]!;
          return {
            sessionStates: {
              ...state.sessionStates,
              [warnSessionId]: {
                ...sess,
                messages: [...sess.messages, warningMsg],
              },
            },
          };
        });
        // Also show console warning if the session isn't currently active
        if (prevActiveId !== warnSessionId) {
          _adapters.alert.alert('Session Warning', message);
        }
      } else {
        get().addMessage(warningMsg);
      }
      break;
    }

    case 'session_timeout': {
      const { sessionId: timeoutSessionId, name } = sharedSessionTimeout(msg);
      _adapters.alert.alert('Session Closed', `Session "${name}" was closed due to inactivity.`);
      if (timeoutSessionId) {
        // #7470 timeout-reset-start — the FIFTH "the session went away" site
        // (#7495). The block covers everything this one takes away: the roster
        // entry, the Control Room subtree, and the seven per-session
        // collections.
        //
        // Mechanically it is the roster-wipe case one session at a time.
        // `removedIds` (store-core `buildSessionListPatches`) is a diff against
        // `Object.keys(sessionStates)`, and the delete below removes the id from
        // `sessionStates` HERE — so the next `session_list` has nothing to diff,
        // `removedIds` comes back `[]`, the prune block above is skipped, and
        // anything not cleared in THIS patch is unprunable for the life of the
        // tab. Same reasoning as `auth_ok` above and `forgetSession` /
        // `_resetSessionMemory` in connection.ts; the only difference is one id
        // rather than the whole roster.
        //
        // It shipped unguarded for a structural reason worth keeping in view:
        // the roster guard's FIELD axis is exhaustive (a new collection on
        // ConnectionState is red until every site cleans it) while its SITE axis
        // was a hand-written table of four, so a fifth caller turned nothing
        // red. The `roster removal sites` describe in
        // `session-destroy-prunes-pr-maps.test.ts` now derives the site axis
        // from these sources instead: a roster removal that no marker encloses
        // fails, naming the file and line.
        //
        // Clean up sessionStates entry for the destroyed session (#816)
        const { sessionStates, sessions } = get();
        const newStates = { ...sessionStates };
        delete newStates[timeoutSessionId];
        const newSessions = sessions.filter((s) => s.sessionId !== timeoutSessionId);
        const patch: Partial<ConnectionState> = { sessionStates: newStates, sessions: newSessions };
        // The one removed id, in the shape both pruners take.
        const removedIds = [timeoutSessionId];
        // #5163 — drop the Control Room activity tree for the timed-out session,
        // exactly as the session_list prune does. Without it the tree lingers for
        // a session the user can no longer select. `clearSessionActivity` returns
        // the SAME state when the session had no subtree, and the conditional
        // assign propagates that: an unconditional one re-renders every Control
        // Room subscriber on a value that did not change.
        const nextActivity = clearSessionActivity(get().activity, timeoutSessionId);
        if (nextActivity !== get().activity) patch.activity = nextActivity;
        // The seven session-scoped collections, assigned EXPLICITLY rather than
        // looped over a list of field names — see the session_list block above
        // for why, and for the two shapes: `pruneSessionKeyedMap` for the exact
        // `Record<sessionId, …>` keys, `pruneSessionScopedKeySet` for the
        // `${sessionId}:${activityId}` Set. Both return the SAME reference when
        // the collection held nothing for the removed id.
        patch.sessionPrStatus = pruneSessionKeyedMap(get().sessionPrStatus, removedIds);
        patch.sessionPrStatusLoading = pruneSessionKeyedMap(get().sessionPrStatusLoading, removedIds);
        patch.sessionPrStatusRequestedAt = pruneSessionKeyedMap(get().sessionPrStatusRequestedAt, removedIds);
        patch.sessionPrThreads = pruneSessionKeyedMap(get().sessionPrThreads, removedIds);
        patch.sessionPrThreadsLoading = pruneSessionKeyedMap(get().sessionPrThreadsLoading, removedIds);
        patch.pendingServerSeed = pruneSessionKeyedMap(get().pendingServerSeed, removedIds);
        // Per-folder trust state, keyed by sessionId like the maps above.
        patch.folderTrust = pruneSessionKeyedMap(get().folderTrust, removedIds);
        patch.folderTrustPending = pruneSessionKeyedMap(get().folderTrustPending, removedIds);
        patch.folderTrustError = pruneSessionKeyedMap(get().folderTrustError, removedIds);
        patch.folderTrustNotice = pruneSessionKeyedMap(get().folderTrustNotice ?? {}, removedIds);
        patch.mcpConfigWarnings = pruneSessionKeyedMap(get().mcpConfigWarnings ?? {}, removedIds);
        patch.cancellingActivityIds = pruneSessionScopedKeySet(get().cancellingActivityIds, removedIds);
        // #7470 timeout-reset-end
        // If the timed-out session was active, switch to next and sync flat fields (#816)
        if (get().activeSessionId === timeoutSessionId) {
          const remaining = Object.keys(newStates);
          const nextId = remaining.length > 0 ? remaining[0] : null;
          patch.activeSessionId = nextId;
          if (nextId && newStates[nextId]) {
            const ss = newStates[nextId];
            patch.messages = ss.messages;
            patch.streamingMessageId = ss.streamingMessageId;
            patch.claudeReady = ss.claudeReady;
            patch.activeModel = ss.activeModel;
            patch.permissionMode = ss.permissionMode;
            patch.contextUsage = ss.contextUsage;
            patch.contextOccupancy = ss.contextOccupancy;
            patch.lastResultCost = ss.lastResultCost;
            patch.lastResultDuration = ss.lastResultDuration;
            patch.isIdle = ss.isIdle;
            // #5731 T2 / #7546 review — mirror switchSession's cached branch:
            // the flat `primaryClientId` (presence / "who is driving" badge) is
            // the same adjacent-field bleed as the panels below. Without this
            // the timed-out session's owner survived onto the next session.
            patch.primaryClientId = ss.primaryClientId;
          } else {
            // No sessions remain — clear flat fields
            patch.messages = [];
            patch.streamingMessageId = null;
            patch.claudeReady = false;
            patch.activeModel = null;
            patch.permissionMode = null;
            patch.contextUsage = null;
            patch.contextOccupancy = null;
            patch.lastResultCost = null;
            patch.lastResultDuration = null;
            patch.isIdle = true;
            // #5731 T2 / #7546 review — clear the flat owner too (switchSession's
            // else branch sets `primaryClientId: null`).
            patch.primaryClientId = null;
          }
          // #7546 / #7588 — reset the FLAT memory-stack + permission-audit panels
          // from the same roster `switchSession` clears on any active-session change
          // (#6996 / #6772), so a timed-out session's memory stack / permission
          // history does not bleed onto the session that becomes active next.
          // CONDITIONAL by construction: only reached when the timed-out id WAS
          // the active session, so a background-session timeout leaves the
          // active panel alone.
          Object.assign(patch, createEmptySessionPanels());
        }
        set(patch);
        // Garbage-collect persisted messages for the deleted session (#797)
        void clearPersistedSession(timeoutSessionId);
        // #7456 — same for the store-core replay window / live-arrival ledger.
        dropReplaySessionState(timeoutSessionId);
      }
      break;
    }

    // -- Environment messages --
    case 'environment_list': {
      const { environments } = sharedEnvironmentList(msg);
      set({ environments: environments as EnvironmentInfo[] });
      // #7594: a refusal for an environment that has left the roster (destroyed
      // by someone else, or by the Force that followed) has nothing left to
      // escalate. Refusals for environments still listed are kept: this
      // broadcast says nothing about whether their sessions have gone.
      //
      // #8407: a listed environment whose roster is now EMPTY is the other way a
      // refusal goes stale — the sessions it named have exited, so "N live
      // sessions running" would be false. This list is a later reading than the
      // refusal, so dropping on it does not bring back the #7594 staleness (a
      // non-empty list still says nothing, and the refusal stays).
      const refusals = get().environmentDestroyRefusals;
      const listed = new Map((environments as EnvironmentInfo[]).map((e) => [e?.id, e] as const));
      const kept = Object.keys(refusals).filter((id) => {
        const env = listed.get(id);
        return env !== undefined && !(Array.isArray(env.sessions) && env.sessions.length === 0);
      });
      if (kept.length !== Object.keys(refusals).length) {
        set({ environmentDestroyRefusals: Object.fromEntries(kept.map((id) => [id, refusals[id]!])) });
      }
      // #8407: a destroy in flight ends when its environment leaves the roster.
      // One that is still listed stays pending: a Force ends the sessions first
      // and the server re-broadcasts as they go.
      const destroying = get().environmentDestroyingIds;
      if (destroying.size > 0) {
        const stillPending = new Set([...destroying].filter((id) => listed.has(id)));
        if (stillPending.size !== destroying.size) {
          for (const id of destroying) if (!stillPending.has(id)) cancelEnvironmentDestroyTimer(id);
          set({ environmentDestroyingIds: stillPending });
        }
      }
      break;
    }
    case 'failed_restores_list': {
      // #7625. Stored as the WHOLE message, like every sibling Control Room
      // survey snapshot: `generatedAt` drives the tab strip's staleness line
      // and its refetch, and `refused` rides inside so it can never disagree
      // with the rows it arrived with. Replaced wholesale rather than merged —
      // this is server truth, and merging would leave an entry a successful
      // retry removed on screen.
      //
      // `restores` is normalised to an array: the schema requires one, but a
      // malformed or hostile frame that skipped validation would otherwise
      // reach the renderer and throw at `.map`, blanking the whole tab rather
      // than showing one bad row.
      const snapshot = msg as unknown as ServerFailedRestoresListMessage;
      const restores = Array.isArray(snapshot.restores) ? snapshot.restores : [];
      // #8860: a history view whose entry is no longer parked (a retry won, or
      // the TTL pruned it) has nothing left to show or extend, so drop it. A
      // REFUSED reply carries an empty `restores` that says nothing about
      // existence, so it leaves the views alone.
      const priorViews = get().failedRestoreHistories ?? {};
      const histories =
        snapshot.refused === true
          ? priorViews
          : pruneHistoryViews(priorViews, new Set(restores.map((r) => r.sessionId)));
      set({
        failedRestores: {
          ...snapshot,
          restores,
        },
        failedRestoreHistories: histories,
        // Cleared on EVERY reply, refusal included — a refused survey that left
        // the flag set would disable its own Refresh button for good, since
        // refreshDisabled = loading || !connected and only a request clears it.
        failedRestoresLoading: false,
        ...(snapshot.refused !== true && Array.isArray(snapshot.restores) ? { failedRestoreActionAmbiguous: false } : {}),
      });
      break;
    }
    case 'failed_restore_history': {
      // #8860. The rule (open + waiting view, echoed offset, zero-length page =
      // end, error capture) is the shared `applyHistoryReply`, also used by
      // `archived_session_history`. The view is keyed by the id the daemon echoed.
      const reply = msg as unknown as ServerFailedRestoreHistoryMessage;
      const next = applyHistoryReply(get().failedRestoreHistories ?? {}, reply.sessionId, reply);
      if (next) set({ failedRestoreHistories: next });
      break;
    }
    case 'archived_sessions_list': {
      // Stored as the WHOLE message like failed_restores_list (`generatedAt`
      // drives survey staleness; `refused` and `policy` ride inside). `sessions`
      // is normalised to an array so a malformed frame cannot throw at `.map`.
      const snapshot = msg as unknown as ServerArchivedSessionsListMessage;
      const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
      // A view whose record is gone (deleted, aged out) has nothing left to
      // show; a REFUSED reply's empty list says nothing about existence.
      const priorViews = get().archivedSessionHistories ?? {};
      const histories =
        snapshot.refused === true
          ? priorViews
          : pruneHistoryViews(priorViews, new Set(sessions.map((r) => r.archiveId)));
      set({
        archivedSessions: { ...snapshot, sessions },
        archivedSessionHistories: histories,
        // Cleared on EVERY reply, refusal included, or a refused survey would
        // disable its own Refresh button for good.
        archivedSessionsLoading: false,
      });
      break;
    }
    case 'archived_session_history': {
      const reply = msg as unknown as ServerArchivedSessionHistoryMessage;
      const next = applyHistoryReply(get().archivedSessionHistories ?? {}, reply.archiveId, reply);
      if (next) set({ archivedSessionHistories: next });
      break;
    }
    case 'delete_archived_session_result': {
      const reply = msg as unknown as ServerDeleteArchivedSessionResultMessage;
      const id = typeof reply.archiveId === 'string' && reply.archiveId !== '' ? reply.archiveId : null;
      const pending = new Set(get().deletingArchiveIds);
      let views = get().archivedSessionHistories ?? {};
      const patch: Partial<ConnectionState> = {};
      if (id) {
        pending.delete(id);
        patch.deletingArchiveIds = pending;
      } else {
        // No id to correlate: this is the reply to a delete-all (a single delete's
        // reply always echoes its id). It settles the marker IT owns and no other:
        // a per-row delete still in flight keeps its "Deleting…" until its own
        // reply (or a socket drop, which clears them all) arrives.
        patch.deletingAllArchives = false;
      }
      // Success, or a record that is already gone: either way the view has
      // nothing left to show. A delete-all success empties every view.
      const gone = reply.ok === true || reply.code === 'ARCHIVED_SESSION_NOT_FOUND';
      if (gone) {
        if (id) {
          if (id in views) {
            views = { ...views };
            delete views[id];
            patch.archivedSessionHistories = views;
          }
        } else if (Object.keys(views).length > 0) {
          patch.archivedSessionHistories = {};
        }
      }
      patch.archiveDeleteError =
        reply.ok === true
          ? null
          : { archiveId: id ?? undefined, code: reply.code, message: reply.message, refused: reply.refused === true };
      set(patch);
      // The list is server truth: re-ask rather than splice rows out locally.
      // That includes a FAILED or PARTIAL delete (ok:false, e.g. the file could
      // not be unlinked): the views above were kept because the record may still
      // exist, and the fresh list is what shows which records actually remain
      // (and drops the views of the ones that did go). Only a refusal skips it:
      // the list would be refused too.
      if (reply.refused !== true) get().requestArchivedSessions();
      break;
    }
    case 'restore_archived_session_result': {
      // #8866. Settles the row's pending marker on EVERY reply (a refusal
      // included, or its buttons would stay disabled for good) and records the
      // outcome the row renders. The roster is server truth: a native restore
      // removed the record and a refused or stale one may mean it changed, so the
      // list is re-asked (a refusal excepted: it would be refused too). On
      // success the operator asked for this session, so switch to it; the
      // session list broadcast ran before this reply, and the named options are
      // the checkpoint-restore door for a session that may not be listed yet.
      const reply = msg as unknown as ServerRestoreArchivedSessionResultMessage;
      const id = typeof reply.archiveId === 'string' && reply.archiveId !== '' ? reply.archiveId : null;
      if (!id) break;
      const pending = new Set(get().restoringArchiveIds);
      pending.delete(id);
      // Read BEFORE the re-list below drops the row (a native restore removes it).
      const rowName = get().archivedSessions?.sessions?.find((r) => r.archiveId === id)?.name ?? undefined;
      set({
        restoringArchiveIds: pending,
        archiveRestoreResults: {
          ...get().archiveRestoreResults,
          [id]: {
            name: rowName,
            ok: reply.ok === true,
            mode: reply.mode,
            code: reply.code,
            message: reply.message,
            sessionId: reply.sessionId,
            seed: reply.seed,
            refused: reply.refused === true,
          },
        },
      });
      if (reply.refused !== true) get().requestArchivedSessions();
      if (reply.ok === true && typeof reply.sessionId === 'string' && reply.sessionId !== '') {
        get().switchSession(reply.sessionId, { allowUnlisted: true, allowStarting: true });
      }
      break;
    }
    case 'session_archive_policy_result': {
      // #8869. Settles the save marker on EVERY reply (a refusal included, or the
      // Save button would stay disabled for good). An ok reply, and a PARTIAL
      // purge (the policy change stood and `policy` is present), write the policy
      // the daemon reports into the snapshot, so every policy line follows; then
      // the list is re-asked because retention just ran (and a purge removed
      // rows) and the roster is server truth.
      const reply = msg as unknown as ServerSessionArchivePolicyResultMessage;
      const applied = reply.ok === true || reply.code === 'SESSION_ARCHIVE_PURGE_PARTIAL';
      const patch: Partial<ConnectionState> = {
        sessionArchivePolicySaving: false,
        sessionArchivePolicyError: reply.ok === true
          ? null
          : { code: reply.code, message: reply.message, refused: reply.refused === true },
      };
      const snapshot = get().archivedSessions;
      if (applied && reply.policy && snapshot && snapshot.refused !== true) {
        patch.archivedSessions = { ...snapshot, policy: reply.policy };
      }
      set(patch);
      if (applied) get().requestArchivedSessions();
      break;
    }
    case 'folder_trust_state': {
      // Whether this session folder's project settings are loaded. The server is
      // the authority; this is display state, replaced wholesale on every frame.
      const parsed = folderTrustEntryFromFrame(msg as unknown as ServerFolderTrustStateMessage);
      if (!parsed) break;
      // A note about this session's state ends when a later frame changes its status or `via`.
      const { [parsed.sessionId]: held, ...otherNotices } = get().folderTrustNotice ?? {};
      const kept = folderTrustNoticeAfterFrame(held, parsed.entry);
      set({
        folderTrust: { ...get().folderTrust, [parsed.sessionId]: parsed.entry },
        ...(held ? { folderTrustNotice: kept ? { ...otherNotices, [parsed.sessionId]: kept } : otherNotices } : {}),
      });
      break;
    }
    case 'folder_trust_result': {
      // Settles the in-flight marker on EVERY reply (a failure included, or the
      // button would stay disabled); a failure keeps its reason for the dialog.
      // The request is matched by its `requestId`, so a reply never settles a
      // newer request of the same session; a reply without one falls back to the
      // session it names.
      const reply = msg as unknown as ServerFolderTrustResultMessage;
      const pendingMap = get().folderTrustPending;
      const settled = findFolderTrustReplySession(pendingMap, reply);
      if (!settled) break;
      const { [settled]: _pending, ...pending } = pendingMap;
      const { [settled]: _error, ...errors } = get().folderTrustError;
      const { [settled]: _notice, ...notices } = get().folderTrustNotice ?? {};
      // Stopping trust in a main folder leaves worktrees that were approved on their own: say which.
      const directWorktrees = reply.ok === true ? folderTrustNoticeFromReply(reply.directWorktrees) : null;
      set({
        folderTrustPending: pending,
        folderTrustError: reply.ok === true ? errors : { ...errors, [settled]: reply.error || FOLDER_TRUST_FALLBACK_ERROR },
        folderTrustNotice: directWorktrees ? { ...notices, [settled]: directWorktrees } : notices,
      });
      break;
    }
    case 'failed_restore_new_thread_result': {
      const reply = msg as unknown as NonNullable<ConnectionState['failedRestoreNewThreadResult']> & { requestId?: string };
      const pending = get().failedRestoreNewThreadPending;
      if (!pending || reply.requestId !== pending.requestId || reply.sourceSessionId !== pending.sessionId) break;
      set({ failedRestoreNewThreadPending: null, failedRestoreNewThreadResult: reply });
      if (reply.ok && reply.sessionId) get().switchSession(reply.sessionId, { allowUnlisted: true, allowStarting: true });
      break;
    }
    case 'failed_restore_action_result': {
      const reply = msg as unknown as NonNullable<ConnectionState['failedRestoreActionResult']> & { requestId?: string; sessionId?: string };
      const pending = get().failedRestoreActionPending;
      // No uncorrelated reply may settle a newer action or restart a bulk.
      // A legacy server without correlation instead settles via timeout/refresh.
      if (!pending || get().failedRestoreActionAmbiguous || reply.action !== pending.action || reply.sessionId !== pending.sessionId) break;
      if (reply.requestId !== pending.requestId) break;
      const totals = {
        count: (pending.totals?.count ?? 0) + reply.count,
        // The server recounts previously kept entries on each bulk call.
        // They are never retried by this loop, so kept is a cumulative roster.
        kept: Math.max(pending.totals?.kept ?? 0, reply.kept ?? 0),
        failed: (pending.totals?.failed ?? 0) + (reply.ok ? 0 : 1),
      };
      set({ failedRestoreActionPending: null, failedRestoreActionResult: { ...reply, ...totals } });
      get().requestFailedRestores();
      if (pending.all && pending.action === 'discard' && reply.action === 'discard' && !reply.sessionId && reply.ok && !reply.code && !['archive_full', 'archive_busy', 'archive_copy_mismatch', 'archive_record_too_large'].includes(reply.reason ?? '') && (reply.remaining ?? 0) > 0) {
        get().sendFailedRestoreAction('discard', { all: true }, totals);
      } else if (pending.action === 'acknowledge' && pending.remainingTargets?.length && reply.ok) {
        get().sendFailedRestoreAction('acknowledge', { targets: pending.remainingTargets }, totals);
      }
      break;
    }
    case 'retry_failed_restore_result': {
      // #7625. The roster is server truth, so rather than patch it locally we
      // re-ask; a successful retry ALSO triggers a session_list broadcast, and
      // a re-failure arrives as a fresh session_restore_failed. The UI that
      // renders pending/outcome state lands with the Control Room tab.
      const ok = (msg as { ok?: boolean }).ok === true;
      const sessionId = (msg as { sessionId?: string }).sessionId;
      // Symmetric with the `restores` guard on the sibling message above, which
      // this originally lacked (Copilot, #7631 review). An absent or empty id
      // would `delete('')` — clearing nothing — and then write the outcome under
      // the empty-string key, leaving the REAL row spinning on "Retrying…"
      // forever with no way for the operator to retry it again.
      if (typeof sessionId !== 'string' || sessionId === '') break;
      const code = (msg as { code?: string }).code;
      const detail = (msg as { message?: string }).message;
      const pending = new Set(get().retryingRestoreIds);
      pending.delete(sessionId);
      set({
        retryingRestoreIds: pending,
        retryRestoreResults: { ...get().retryRestoreResults, [sessionId]: { ok, code, message: detail } },
      });
      // A SUCCESS re-asks for the roster rather than splicing the row out
      // locally: the server owns it, and a local prune would race the
      // authoritative reply that a successful retry already triggers. A FAILURE
      // leaves the row in place — it is still parked — and the recorded result
      // is what that row renders.
      if (ok) get().requestFailedRestores();
      break;
    }
    case 'environment_created':
    case 'environment_destroyed':
    case 'environment_info':
      // Handled implicitly via the environment_list broadcast that follows
      break;
    case 'environment_error': {
      // #7568: surface the failure to the operator instead of only logging it.
      // Before this, `environment_error` was a bare `console.error` — an
      // environment op that failed (image not allowed, destroy refused, backend
      // error) was invisible in the UI, so the operator saw nothing and could
      // not escalate.
      const { error, code, sessions, environmentId } = sharedEnvironmentError(msg);
      const isLiveSessions = code === 'ENVIRONMENT_HAS_LIVE_SESSIONS';
      // #8407: any answer ends the pending state. One that names an environment
      // frees that card; one that names none (the bound-client / not-enabled
      // gates) cannot be attributed, so it frees every card rather than strand
      // one disabled behind a reply that will never name it.
      if (get().environmentDestroyingIds.size > 0) {
        const next = new Set(get().environmentDestroyingIds);
        if (environmentId) { next.delete(environmentId); cancelEnvironmentDestroyTimer(environmentId); }
        else { next.clear(); cancelAllEnvironmentDestroyTimers(); }
        set({ environmentDestroyingIds: next });
      }
      // #7568 review: the live-sessions destroy refusal is a WARNING — the guard
      // did its job and nothing broke — so log it at warn level to match the UI
      // severity and keep error-level telemetry for real failures.
      (isLiveSessions ? console.warn : console.error)('[ws] Environment error:', error);
      if (isLiveSessions) {
        // #7562/#7568: the live-session destroy refusal is the actionable case.
        // NAME the sessions still running inside the environment so the operator
        // knows what the `force` escalation (offered in the EnvironmentPanel /
        // Containers destroy affordance) would tear down. A warning, not a red
        // error: the guard did its job, nothing broke, and the destroy simply
        // did not happen. The server's `error` message already lists the ids in
        // prose; the explicit `sessions` line is a belt-and-braces surface for a
        // future server that trims the prose.
        const ids = sessions ?? [];
        // #7594: record the refusal against the environment it NAMES. The panel
        // reveals its Force from this, not from its own `env.sessions` (which
        // only moves on an `environment_list` broadcast, and a refusal sends
        // none). Keyed by the payload's id so it works however stale the
        // panel's roster is. A refusal that names no environment cannot be
        // attributed to a card, so it stays toast-only.
        if (environmentId) {
          set({ environmentDestroyRefusals: { ...get().environmentDestroyRefusals, [environmentId]: ids } });
        }
        const namedLine =
          ids.length > 0
            ? ` Live session${ids.length === 1 ? '' : 's'}: ${ids.join(', ')}.`
            : '';
        get().addServerError(
          (error || 'This environment still has live sessions and was not destroyed.') + namedLine,
          undefined,
          'warning',
        );
      } else if (error || code) {
        // Every other environment failure (validation, image allowlist, backend
        // error) surfaces as a normal red error toast. Fall back to the `code`
        // when the server sends a coded refusal with NO prose `error`, so the
        // "surface instead of only log" intent holds for every shape — a
        // coded-but-messageless error must not silently vanish the way the
        // pre-#7568 console.error did (#7568 review). A truly empty payload (no
        // error AND no code — a malformed message with nothing to show) still
        // only logs.
        get().addServerError(error || `Environment operation failed (${code}).`);
      }
      break;
    }

    case 'error': {
      // Structured error response from a handler catch block.
      // Log it and surface it as a server error notification.
      // #4178: `fatal` is read off the typed parser return so dashboard
      // + app share a single normalised shape (no `msg.fatal` reach-in,
      // no per-client type guard, and a typo'd value can't silently
      // degrade severity).
      // #5039: `partialCost` carries the optional PR #5037 fold of
      // parent + Task subagent rounds completed before the error fired.
      // Pre-formatted with the shared helper so the dashboard toast and
      // mobile alert show identical wording.
      const { code: errCode, message: errMsg, fatal: errFatal, partialCost } = sharedError(msg);
      const partialCostLine = partialCost ? formatPartialCostLine(partialCost) : undefined;
      console.error(`[ws] Server handler error [${errCode}]: ${errMsg}`);
      // #8470: the server dropped a question answer this client sent. The card was
      // marked answered on send; retract that, in place, so it reads "not
      // delivered" instead of answered. Quiet when the card is found (the card
      // is the signal); a toast only when it is not, so the news is never lost.
      const notDelivered = handleQuestionNotDelivered(msg);
      if (notDelivered && endQuestionCard(notDelivered.toolUseId, 'notDelivered', get, set)) break;
      // #9582: another client's answer landed first and the card already shows it.
      if (notDelivered && isQuestionAnswerConfirmed(get().sessionStates, notDelivered.toolUseId, get().messages)) break;
      // #3588: clear any in-flight skill_trust_grant whose requestId
      // matches this error envelope so the SkillsPanel "Pending review"
      // row's disabled state lifts. Without this, an INVALID_AUTHOR /
      // TRUST_NOT_ENABLED / TRUST_FLUSH_FAILED response would leave the
      // Trust button stuck "approving" forever and the operator would
      // have no way to retry. The helper is a no-op when the requestId
      // belongs to some other handler's request.
      const errReqId = typeof msg.requestId === 'string' ? msg.requestId : null;
      if (errReqId) {
        clearPendingTrustGrantByRequestId(errReqId, get);
      }
      // #9826: a refused skill toggle is shown beside the skill in the panel,
      // not only in the toast below.
      if (errReqId && errCode === 'SKILL_TOGGLE_UNSUPPORTED') {
        const toggle = _pendingSkillToggles.get(errReqId);
        _pendingSkillToggles.delete(errReqId);
        const refusedSid = toggle?.sessionId ?? get().activeSessionId;
        if (toggle && refusedSid && get().sessionStates[refusedSid]) {
          updateSession(refusedSid, (state) => ({
            refusedSkillToggles: { ...(state.refusedSkillToggles || {}), [toggle.skillName]: errMsg },
          }));
        }
      } else if (errReqId) {
        _pendingSkillToggles.delete(errReqId);
      }
      // #6999: resolve any in-flight add_mcp_server / remove_mcp_server whose
      // requestId matches — a no-op when the error belongs to some other
      // handler's request (armMcpServerOpCallback / _resolvePendingMcpServerOp
      // are no-ops for an unrecognized requestId).
      // Capture the target before resolving consumes the correlation. A late
      // error must stay with that session even after the user switches away.
      // Timeout/eviction may already have consumed it; MCP errors can still
      // carry their target on the wire. Sessionless errors stay global.
      const mcpErrorSessionId = (errReqId ? _pendingMcpServerOps.get(errReqId)?.sessionId : undefined)
        ?? (errCode.startsWith('MCP_') && typeof msg.sessionId === 'string' ? msg.sessionId : undefined);
      if (errReqId) {
        _resolvePendingMcpServerOp(errReqId, { ok: false, code: errCode, message: errMsg });
      }
      // #6999: sticky "not the primary token" signal for the MCP add/remove
      // UI. Sourced from the actual rejection rather than a heuristic — see
      // ConnectionState.mcpConfigForbiddenNonPrimary's doc comment (types.ts)
      // for why there is no proactive wire flag to gate on instead. Set
      // regardless of whether a tracked op matched this requestId (defensive:
      // a future caller of add/remove that doesn't go through
      // armMcpServerOpCallback should still flip this).
      if (errCode === 'MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT') {
        set({ mcpConfigForbiddenNonPrimary: true });
      }
      // #9579: a refused/failed connect or disconnect echoes its requestId. Settle
      // the in-flight marker and keep the reason, which is already written to be
      // actionable (bad key, no credit, unreachable, wrong token).
      if (errReqId) {
        const connections = get().providerConnections ?? {};
        for (const [provider, entry] of Object.entries(connections)) {
          if (entry.pendingRequestId === errReqId) {
            set({
              providerConnections: {
                ...connections,
                [provider]: { ...entry, pendingRequestId: null, pendingAction: null, error: { code: errCode, message: errMsg } },
              },
            });
            break;
          }
        }
        // A refused status probe (a paired device) has no pending marker; surface
        // the refusal on the one provider that can be probed.
        if (errCode === 'PROVIDER_CONNECT_FORBIDDEN' && errReqId.startsWith('provider-status-')) {
          const cur = get().providerConnections?.['openrouter'];
          set({
            providerConnections: {
              ...(get().providerConnections ?? {}),
              openrouter: { ...emptyProviderConnection(cur), error: { code: errCode, message: errMsg } },
            },
          });
        }
      }
      // A trust change the daemon refused or could not apply arrives as an error
      // envelope (no `folder_trust_result`). It names no session, so every
      // in-flight marker settles and the reason shows on those sessions.
      const trustErrSession = findFolderTrustErrorSession(get().folderTrustPending, {
        requestId: errReqId || undefined,
        code: errCode,
        sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined,
      });
      if (trustErrSession) {
        const { [trustErrSession]: _pending, ...pending } = get().folderTrustPending;
        set({ folderTrustPending: pending, folderTrustError: { ...get().folderTrustError, [trustErrSession]: errMsg } });
      }
      // #6871 review round 2 (BLOCKING 2): there is deliberately NO scheduler
      // handling of INVALID_MESSAGE here.
      //
      // An earlier version called failAllSchedulerRequests() on this code, on the
      // premise that "the message you just sent was refused, so any outstanding
      // scheduler request is dead". That premise is false: INVALID_MESSAGE is a
      // GLOBAL frame — ws-server.js emits it for ANY client message that fails
      // ClientMessageSchema, carrying only `correlationId` + `details`, never a
      // `requestId`. So it cannot be attributed to the scheduler, and attributing
      // it anyway inverted the exact failure this panel exists to prevent: an
      // unrelated over-cap `add_mcp_server` would mark an in-flight scheduled-task
      // mutation as REJECTED (showing another surface's zod message as its own),
      // and because the success path only records a result while the requestId is
      // still pending, the genuine ack that followed recorded nothing — so the
      // modal never closed, the operator retried, and a DUPLICATE unattended task
      // was created. Reporting failure for work that actually happened is worse
      // than reporting nothing.
      //
      // The bounded watchdog in scheduledTaskRequests.ts already covers exactly
      // this case — an uncorrelatable rejection frame — and it cannot mis-attribute
      // because it only ever fires for a request the daemon never answered. Cancel
      // is never disabled, so the operator is not trapped meanwhile. Correlating
      // this frame would require a message type or requestId on the wire that
      // ws-server does not send.
      // #5711 (Gap 2, client half): roll back the optimistic set_model when the
      // server says it never applied (MODEL_NOT_APPLIED — e.g. a mid-turn
      // change). Without this the dropdown keeps showing a model the session
      // never switched to. Mirror handleModelChanged's session-vs-flat write so
      // the revert lands exactly where the optimistic update did.
      if (errCode === 'MODEL_NOT_APPLIED' && errReqId) {
        const revert = consumePendingModelRevert(errReqId);
        if (revert) {
          if (revert.sessionId && get().sessionStates[revert.sessionId]) {
            updateSession(revert.sessionId, () => ({ activeModel: revert.previousModel }));
          } else {
            set({ activeModel: revert.previousModel });
          }
        }
      }
      // #5716: roll back the optimistic set_permission_mode when the server says
      // it never applied (PERMISSION_MODE_NOT_APPLIED — mid-turn or no-op). Mirror
      // setPermissionMode's session-vs-flat optimistic write so the revert lands
      // exactly where the optimistic update did. Critical for a rejected switch to
      // 'auto'/bypass: without it the dropdown shows bypass the session never entered.
      if (errReqId) cancelPermissionModeNotice(errReqId);
      if (errCode === 'PERMISSION_MODE_NOT_APPLIED' && errReqId) {
        const revert = consumePendingPermissionModeRevert(errReqId);
        if (revert) {
          if (revert.sessionId && get().sessionStates[revert.sessionId]) {
            updateSession(revert.sessionId, () => ({ permissionMode: revert.previousMode }));
          } else {
            set({ permissionMode: revert.previousMode });
          }
        }
      }
      // #5731 T9: roll back the optimistic set_thinking_level when the server
      // says it never applied (THINKING_LEVEL_NOT_APPLIED — invalid level,
      // provider without thinking-level control, or a setThinkingLevel throw).
      // thinkingLevel is per-session only (no flat ConnectionState mirror, unlike
      // activeModel/permissionMode), so the revert writes to the session state —
      // matching setThinkingLevel's optimistic updateActiveSession write.
      if (errCode === 'THINKING_LEVEL_NOT_APPLIED' && errReqId) {
        const revert = consumePendingThinkingLevelRevert(errReqId);
        if (revert?.sessionId && get().sessionStates[revert.sessionId]) {
          updateSession(revert.sessionId, () => ({
            thinkingLevel: (revert.previousLevel ?? 'default') as SessionState['thinkingLevel'],
            ...(revert.previousEffective !== undefined ? { effectiveThinkingLevel: revert.previousEffective } : {}),
          }));
        }
      }
      // #3570: skill_trust_grant INVALID_AUTHOR carries a structured
      // `actualAuthor` field (#3568, locked by
      // ServerSkillTrustGrantInvalidAuthorSchema) when the per-author
      // resolve landed on a different community author than the caller
      // claimed. Branch on the structured field instead of regex-parsing
      // the (intentionally unstable) human-readable `message`, so the
      // user sees a concrete "owned by alice" hint rather than the bare
      // server text. Other INVALID_AUTHOR variants (empty `author`
      // validation) do not include `actualAuthor` and fall through to
      // the plain message — see schema comment.
      const actualAuthor = typeof msg.actualAuthor === 'string' && msg.actualAuthor.length > 0
        ? msg.actualAuthor
        : null;
      // #3587: when the original `skill_trust_grant` request is still
      // tracked client-side (#3587 registerTrustGrantRequest), pair the
      // `requestId` with its remembered `skillName` so we can offer a
      // one-click recovery. The error wire shape carries `requestId` but
      // NOT `skillName` (per ServerSkillTrustGrantInvalidAuthorSchema),
      // so this is the only correlation path. Always consume the entry
      // even if we don't end up rendering an action — the request is
      // resolved either way and we don't want stale entries piling up.
      // `requestId` may be null on the wire (per protocol nullable), so
      // be defensive about the type.
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : null;
      const pending = requestId !== null ? consumePendingTrustGrant(requestId) : null;
      let surfaced: string;
      let action: { label: string; onClick: () => void } | undefined;
      if (errCode === 'INVALID_AUTHOR' && actualAuthor !== null) {
        if (pending) {
          // We know the skillName and the corrected author — render an
          // actionable toast that re-issues skill_trust_grant on click.
          // The pending row for the real owner is still on the panel,
          // but a one-click retry is faster than scanning the list.
          const skillName = pending.skillName;
          surfaced = `Skill is owned by '${actualAuthor}', not '${pending.author}'. Try as ${actualAuthor}?`;
          action = {
            label: `Try as ${actualAuthor}`,
            onClick: () => {
              get().grantCommunitySkillTrust(skillName, actualAuthor);
            },
          };
        } else {
          // No tracked request (e.g. disconnect+reconnect dropped the
          // map, or a duplicate error fires after first consume). Fall
          // back to the #3570 text-only hint.
          surfaced = `Skill is owned by '${actualAuthor}'. Use the 'Trust ${actualAuthor}' button on the pending entry instead.`;
        }
      } else {
        surfaced = errMsg;
      }
      // #4148: non-fatal server signals (MAX_TOOL_ROUNDS_REACHED and any
      // future error envelope that sets fatal: false) render as warnings
      // — yellow toast, role=status, less alarming — instead of the
      // destructive red toast used for STREAM_ERROR / ABORT. The session
      // remains usable; the toast is informational. errCode-list lets us
      // keep the fatal: false check for future-proofing while still
      // catching codes that don't carry the flag.
      // #4178: `errFatal` is the typed (boolean | undefined) value from
      // sharedError. A typo on the wire ('fatal': 'false') resolves to
      // undefined, which falls back to the errCode-list — preserving
      // the loud red toast instead of silently degrading.
      const isNonFatal = errFatal === false || NON_FATAL_ERROR_CODES.has(errCode);
      const severity: 'error' | 'warning' = isNonFatal ? 'warning' : 'error';
      // #5039: thread the optional partial-cost sub-line through to the
      // store. addServerError keeps it undefined for every pre-#5037
      // error path so the existing toast layout is unchanged.
      noteCreateRefusal(get, set, msg, surfaced, severity === 'error');
      if (mcpErrorSessionId) {
        get().addServerError(surfaced, action, severity, partialCostLine, undefined, mcpErrorSessionId);
      } else {
        get().addServerError(surfaced, action, severity, partialCostLine);
      }
      break;
    }

    default: {
      // Log unknown message types when server protocol is newer (likely new features)
      const serverPV = getStore().getState().serverProtocolVersion;
      if (serverPV != null && serverPV > CLIENT_PROTOCOL_VERSION) {
        console.warn(`[ws] Unknown message type "${msg.type}" (server protocol v${serverPV}, client v${CLIENT_PROTOCOL_VERSION})`);
      }
      break;
    }
  }
}

/** @internal Exposed for testing only — same pattern as _testQueueInternals */
export const _testMessageHandler = {
  handle: handleMessage,
  setContext: (ctx: ConnectionContext) => { _connectionContext = ctx; },
  clearContext: () => { _connectionContext = null; },
};
