import { fileReadErrorCode } from '@chroxy/protocol';
import { isWireMessage, reconnectConnectionIdentity, captureConnectionIdentity, connectionMatchesEndpoint, isSameDaemonEndpoint, type ConnectionIdentityTarget } from '@chroxy/store-core';
/**
 * Connection store — Zustand store managing WebSocket connection,
 * session state, and all server communication.
 *
 * This module was split from a single 2850-line file into:
 * - types.ts       — All shared interfaces and type definitions
 * - utils.ts       — Pure utility functions (stripAnsi, filterThinking, etc.)
 * - message-handler.ts — handleMessage() and module-level state
 * - connection.ts   — Store definition and actions (this file)
 *
 * Desktop web port: React Native / Expo dependencies replaced with browser APIs.
 */
import { isOwnArming, makeThinkingPlaceholder } from '@chroxy/store-core';
import type { PermissionEditedInput } from '@chroxy/store-core'
import { create } from 'zustand';
import { registerDirectoryListingRequest, clearDirectoryListingRequests } from './directory-listing-requests';
import { registerMcpResourceRead, cancelMcpResourceRead, clearMcpResourceReads } from './mcp-resource-reads';

// Re-export server registry types
export type { ServerEntry } from './types';

// Re-export all types for backward compatibility
export type {
  MessageAttachment,
  ToolResultImage,
  ChatMessage,
  ContextUsage,
  ModelInfo,
  SessionInfo,
  DirectoryEntry,
  DirectoryListing,
  FileEntry,
  FileListing,
  FileContent,
  DiffHunkLine,
  DiffHunk,
  DiffFile,
  DiffResult,
  AgentInfo,
  ConnectedClient,
  SessionHealth,
  SessionContext,
  McpServer,
  DevPreview,
  SessionState,
  ServerError,
  SessionNotification,
  SlashCommand,
  CustomAgent,
  ConnectionPhase,
  ConnectionContext,
  ConversationSummary,
  SearchResult,
  ConnectionState,
  RestoreCheckpointMode,
  TranscriptViewerState,
} from './types';

// Re-export utility functions for backward compatibility
export { stripAnsi, filterThinking, nextMessageId, createEmptySessionState } from './utils';

// Re-export loadConnection for backward compatibility (used by notifications.ts)
export { loadConnection, _testQueueInternals, _testMessageHandler } from './message-handler';
import { armTakeoverTimer, clearTakeoverTimer } from './takeover-timer';

// Import what we need internally
import type {
  ChatMessage,
  FileContent,
  ConnectionContext,
  ConnectionState,
  InputSettings,
  RestoreCheckpointMode,
  PermissionDecision,
  PermissionRule,
  ServerEntry,
  SessionInfo,
  SessionState,
  TranscriptViewerState,
  McpServerOpResult,
  McpConfigScope,
  McpServerConfigInput,
} from './types';
import {
  loadServerRegistry,
  addServerEntry,
  removeServerEntry,
  updateServerEntry,
  markServerConnected,
} from './server-registry';
import { armDaemonUpdateWatchdog, clearDaemonUpdateWatchdog } from './daemon-update-watchdog';
import { afterCreateSent } from './create-failure';
import { stripAnsi, filterThinking, nextMessageId, createEmptyConnectionScope, createEmptySessionPanels, createEmptyConnectionReadings, createEmptyDaemonSnapshots, emptyProviderConnection, createEmptyInFlightMarkers, getOwn, createEmptyFlatSessionMirror, createEmptySessionState, isSessionListed, isClaudeTuiSession } from './utils';
import { isSessionStarting, buildFolderTrustRequest, type FolderTrustRequestOptions, deriveStopDisabledReason, STOP_NOT_SENT_ID_PREFIX, isStopNotSentNotice } from '@chroxy/store-core';
import { registerSummarizeRequest, cancelSummarizeRequest, rejectAllSummarizeRequests } from './summarizeRequests';
import { armSchedulerRequest, failAllSchedulerRequests, SCHEDULER_DISCONNECT_ERROR } from './scheduledTaskRequests';
import { formatQuestionAnswerSummary } from '../utils/questionAnswerSummary';
import { getLocalConnectionToken } from '../utils/local-auth';
import { findConversation } from '../utils/findConversation';
import { isLocalDaemonUrl } from '../utils/daemon-origin';
import { buildAutoModeConfirmMessage } from '../lib/auto-mode-confirm';
import { hasInterruptibleWork, isAwaitingFirstOutput, isSessionBusy } from '../lib/session-busy';
import {
  setStore,
  wsSend,
  sendClientVisible,
  handleMessage,
  setConnectionContext,
  getConnectionContext,
  setEncryptionState,
  setPendingKeyPair,
  setPendingPairingIdentityKey,
  getPendingPairingIdentityKey,
  prepareEagerKeyExchange,
  getEncryptionState,
  connectionAttemptId,
  bumpConnectionAttemptId,
  disconnectedAttemptId,
  setDisconnectedAttemptId,
  markCredentialSuspect,
  credentialKey,
  lastConnectedUrl,
  setLastConnectedUrl,
  nextReconnectAttempt,
  resetReconnectAttempt,
  resetReplayFlags,
  clearPermissionSplits,
  clearTerminalWriteBatching,
  appendPendingTerminalWrite,
  stopHeartbeat,
  armHandshakeTimer,
  clearHandshakeTimer,
  clearDeltaBuffers,
  clearMessageQueue,
  enqueueMessage,
  removeBufferedInput,
  updateActiveSession,
  updateSession,
  clearSavedCredentials,
  loadConnection,
  CLIENT_PROTOCOL_VERSION,
  registerEvaluatorRequest,
  cancelEvaluatorRequest,
  rejectAllEvaluatorRequests,
  registerTrustGrantRequest,
  clearPendingTrustGrants,
  registerSkillToggleRequest,
  clearPendingSkillToggles,
  registerModelChangeRequest,
  clearPendingModelReverts,
  registerPermissionModeChangeRequest,
  registerThinkingLevelChangeRequest,
  clearPendingThinkingLevelReverts,
  clearPendingPermissionModeReverts,
  sendMcpServerOp,
  clearPendingMcpServerOps,
  beginTranscriptFetch,
  endTranscriptFetch,
  clearTranscriptWatchdog,
  resetTranscriptFetchTracking,
  armEnvironmentDestroyTimer,
  cancelAllEnvironmentDestroyTimers,
} from './message-handler';
import { cancelPermissionModeNotice } from './permission-mode-notice';
import type { EvaluatorResultPayload, ArchivePolicy } from './types';
// #6871: the scheduled-task create/update payload shape (wire contract).
import type { ScheduledTaskInput } from '@chroxy/protocol';
import { CLIENT_CAPABILITIES, DEFAULT_PROVIDER, INPUT_DATA_MAX_CHARS, isFolderPathWithinLimit } from '@chroxy/protocol';
import {
  migrateSessionDefaults,
  persistSessionDefault,
  clearSessionDefaultsNotice,
  DEFAULT_PROVIDER_KEY,
  DEFAULT_MODEL_KEY,
} from './session-defaults';
import {
  getWsCloseMessage,
  isCredentialInvalidClose,
  getHealthCheckErrorMessage,
  // #4853: runtime type-guard for `VoiceInputMode`. Used in
  // `loadSavedConnection` below to validate the persisted
  // localStorage blob — keyed off an exhaustive
  // `Record<VoiceInputMode, true>` in store-core, so adding a new mode
  // to the union cannot silently drop here the way a `===` chain would.
  isVoiceInputMode,
  // #4901: shared typed predicate for the AskUserQuestion freeform shape.
  // Replaces the inline 5-condition check that previously duplicated the
  // mobile store's detector (mobile migrated in #4875 / PR #4900). All
  // three call sites (mobile store, mobile screen, dashboard store) now
  // narrow off the same guard, and the `value is OtherFreeformAnswer`
  // narrowing lets the post-detection `as { otherLabel, freeformText }`
  // casts drop out.
  isFreeformAnswer,
  // #5163 (epic #5159): seed the Control Room activity state empty so the
  // reducer can apply snapshots/deltas immutably from the first message.
  createEmptyActivityState,
  // #5555.3 — per-session history cursors for delta replay, sent in `auth`.
  getHistoryCursors,
  // #5555.4 — hard-reset the replay reconcile state on explicit disconnect.
  resetReplayReconcile,
  // #5556 sub-item 4 — shared connect-flow orchestration: the retry ladder, the
  // probe → restart → connect decision tree, and the per-socket reconnect
  // dedup. The dashboard supplies its store writes / console give-up / registry
  // token re-resolution as callbacks. `resolveEndpoint` is the #5597/#5537
  // LAN/tunnel re-resolution seam (static today).
  runConnectAttempt,
  createReconnectScheduler,
  RECONNECT_MAX_RUNG,
  // #5621 — the shared retry-ladder defaults (was duplicated verbatim here).
  CONNECT_MAX_RETRIES,
  CONNECT_RETRY_DELAYS,
  // #8268 — the slower-tailed ladder for a client with no retry cap.
  UNCAPPED_RETRY_DELAYS,
  type ProbeResult,
  type ConnectEndpoint,
  // #5939 (epic #5935 ④): optimistic queued-message helpers for the
  // send-while-busy path + per-item cancel.
  enqueueOptimisticQueuedMessage,
  markQueuedCancelRequested,
  removeQueuedMessage,
  removeFollowUpBubble,
  // #7603: the one place the container-lost fields are cleared, shared with
  // the app so a dismiss means the same thing on both clients.
  clearContainerLostPatch,
  buildInputMessage,
  beginInputDelivery,
  cancelInputDelivery,
  deriveComposerReadiness,
  handleRateLimited,
  providerInputReadinessFallback,
  // #7411 — shared streaming/plan transient-state clear, single-sourced so
  // the app and dashboard onclose sweeps can't drift apart on this trio
  // again (the app's used to sweep only the active session).
  clearTransientSessionState as clearSharedTransientStreamAndPlanState,
} from '@chroxy/store-core';
import { decrypt, DIRECTION_SERVER } from './crypto';
import { beginHistoryRequest, settleHistoryViewsOnDrop, HISTORY_PAGE_SIZE } from './history-views';
// #5184: header cost-badge mode union, default, and runtime guard. Lives in
// a plain `lib/` module (no React dependency) so the store layer doesn't
// import a `.tsx` component; the type, the rehydrate validation, and the
// Settings select all share this one source of truth.
import {
  DEFAULT_COST_BADGE_MODE,
  isCostBadgeMode,
  type CostBadgeMode,
} from '../lib/cost-badge-mode';
import {
  loadPersistedState,
  loadSessionList,
  loadAllSessionMessages,
  persistSessionMessages,
  persistViewMode,
  persistActiveSession,
  persistSessionList,
  persistActiveServer,
  loadPersistedActiveServer,
  clearPersistedState,
  setServerScope,
  setCacheFailureSink,
} from './persistence';

const STORAGE_KEY_INPUT_SETTINGS = 'chroxy_input_settings';

// #5632 — post-handshake plaintext guard (consensus C3 / Adversary F1).
// Once E2E encryption is established (encState set), every server→client frame
// MUST arrive inside an `encrypted` envelope. The #5614 downgrade gate only
// protects the `auth_ok` handshake frame; without this guard a MITM could still
// inject a forged plaintext app frame AFTER the handshake and have the client
// act on it. We fail closed exactly like a decrypt failure (log + socket.close,
// no dispatch).
//
// Post-encState cleartext frames fall into three buckets, handled below:
//
//   1. auth_ok / key_exchange_ok — re-entry handshake frames. On a normal
//      connection these arrive while encState is still null, so they never hit
//      this guard. After encState is set, a plaintext copy is a forged
//      re-handshake attempt (a MITM replaying it re-enters the handshake state
//      machine and can clobber connectedClients / myClientId / UI state and
//      trigger a fresh key_exchange re-key — see message-handler.ts). We DROP
//      these silently (log + return, NO dispatch) rather than close, so a
//      forged frame cannot weaponise the guard into a DoS disconnect.
//
//   2. auth_fail / pair_fail — terminal handshake frames the server may
//      legitimately emit cleartext (e.g. a late rejection). These are safe to
//      dispatch — they only surface an error / tear the connection down — so
//      they stay allow-listed and flow through to handleMessage.
//
//   3. everything else (including `error`, which since #5632 the server now
//      sends ENCRYPTED post-handshake) — treated as a downgrade/injection
//      attempt: log + socket.close, no dispatch.
//
// (Encryption-disabled / plaintext sessions never set encState, so the guard is
// inert for them.)
const ENCRYPTED_PHASE_HANDSHAKE_DROP = new Set([
  'auth_ok',
  'key_exchange_ok',
]);
const ENCRYPTED_PHASE_PLAINTEXT_ALLOWLIST = new Set([
  'auth_fail',
  'pair_fail',
]);

/**
 * Tools eligible for session-scoped auto-approval via the "Allow for Session"
 * button (#2834). Mirrors packages/app/src/store/connection.ts:924 — kept in
 * sync intentionally; bash/exec/network tools intentionally excluded because
 * the server may reject blanket auto-allow rules for them.
 */
const RULE_ELIGIBLE_TOOLS = new Set(['Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep']);

/** Exported for tests and the PermissionPrompt component (#2834). */
export function isRuleEligibleTool(tool: string): boolean {
  return RULE_ELIGIBLE_TOOLS.has(tool);
}

/**
 * Whether a provider supports session-scoped permission rules (#3072).
 * Reads the `sessionRules` capability surfaced by the server's provider_list
 * message. Defaults to false when the provider is unknown so the UI fails
 * closed (don't surface an "Allow for Session" button that the server will
 * reject as "not supported by this provider").
 */
export function isRuleEligibleProvider(
  provider: string | null | undefined,
  availableProviders: { name: string; capabilities?: { sessionRules?: boolean } }[],
): boolean {
  if (!provider) return false;
  const info = availableProviders.find((p) => p.name === provider);
  return info?.capabilities?.sessionRules === true;
}

/**
 * Whether the active session's provider actually forwards a Deny's free-text
 * reason to the agent (#6888). Reads the `denyReason` capability surfaced by
 * the server's provider_list message (server.js `ProviderClass.capabilities`).
 * Mirrors isRuleEligibleProvider's shape/fail-closed default: an unknown or
 * capability-less provider reports false, so PermissionPrompt hides the
 * deny-reason textarea rather than showing an affordance the provider would
 * silently discard (legacy-CLI, claude-tui, Gemini, legacy codex `exec`, and
 * codex app-server until #6885 wires the RPC forwarding).
 */
export function isDenyReasonHonoredProvider(
  provider: string | null | undefined,
  availableProviders: { name: string; capabilities?: { denyReason?: boolean } }[],
): boolean {
  if (!provider) return false;
  const info = availableProviders.find((p) => p.name === provider);
  return info?.capabilities?.denyReason === true;
}

/**
 * Cap for `resolvedPermissions` to prevent unbounded growth over long sessions (#2838).
 * Exported for tests. LRU eviction: oldest insertion-order entry is dropped when
 * the map exceeds the cap. Re-resolving a requestId bumps it to the most-recent
 * position so repeated resolutions don't thrash eviction.
 */
export const RESOLVED_PERMISSIONS_CAP = 1000;

/**
 * Append `requestId -> decision` to `map`, honouring the cap.
 * Inputs are treated as immutable — a new object is returned. If the requestId
 * is already present we delete-then-reinsert so it becomes the newest entry
 * (recency-ordered, which is what `Object.keys` iteration preserves in modern JS).
 */
export function capResolvedPermissions<T>(
  map: Record<string, T>,
  requestId: string,
  decision: T,
  cap: number = RESOLVED_PERMISSIONS_CAP,
): Record<string, T> {
  const next: Record<string, T> = { ...map };
  // Drop existing entry so re-insertion moves it to the tail (recency bump).
  if (requestId in next) delete next[requestId];
  next[requestId] = decision;
  const keys = Object.keys(next);
  if (keys.length > cap) {
    const excess = keys.length - cap;
    for (let i = 0; i < excess; i++) {
      delete next[keys[i]!];
    }
  }
  return next;
}

/**
 * Wire ceiling for a permission response's free-text deny `reason` (#6773).
 * Mirrors the protocol schema (`PermissionResponseSchema.reason: z.string().max(2000)`,
 * packages/protocol/src/schemas/client.ts) and the server's `MAX_DENY_REASON_LEN`
 * (permission-manager.js `buildDenyMessage`). Exported so PermissionPrompt.tsx can cap
 * the textarea's `maxLength` to match — without a client-side bound an over-long
 * reason would be silently rejected by the wire schema, dropping the operator's deny.
 */
export const DENY_REASON_MAX_LENGTH = 2000;

/** Read a simple string setting from localStorage with fallback */
function loadPersistedSetting(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

// Stable empty arrays for getActiveSessionState() fallback.
// Inline [] creates new refs each call → useShallow detects false changes → infinite re-render.
const EMPTY_AGENTS: never[] = [];
const EMPTY_PROMPTS: never[] = [];
const EMPTY_MCP_SERVERS: never[] = [];
const EMPTY_DEV_PREVIEWS: never[] = [];
// #4308: stable empty reference for `activeTools` in the flat-state
// fallback. Same `useShallow` stability rationale as the others above.
const EMPTY_ACTIVE_TOOLS: never[] = [];
// #4307: stable empty reference for `pendingBackgroundShells` —
// same `useShallow` stability rationale as the others above.
const EMPTY_PENDING_BACKGROUND_SHELLS: never[] = [];
// #5431: stable empty reference for `transcriptBackgroundTasks` — same
// `useShallow` stability rationale as the others above.
const EMPTY_TRANSCRIPT_BACKGROUND_TASKS: never[] = [];
// #4653: stable empty reference for `interventions` — same `useShallow`
// stability rationale as the others above. SessionIntervention[] in the
// type system; never[] here because the array is provably empty and
// TypeScript widens `never[]` to any element type at the call site.
const EMPTY_INTERVENTIONS: never[] = [];
// #5937: stable empty outgoing-message queue for the flat-state fallback —
// same stable-reference rationale as the EMPTY_* constants above.
const EMPTY_QUEUED_MESSAGES: never[] = [];
const EMPTY_INPUT_DELIVERIES: Record<string, never> = {};

// #5555.5 — the close/error-path reconnect delay is no longer a fixed
// constant. Both handlers now climb the shared CONNECT_RETRY_DELAYS ladder
// (from @chroxy/store-core) via the module-level reconnectAttempt counter, which resets on
// `auth_ok`. See scheduleReconnect() below.

/**
 * #3605: Clear in-flight `pendingTrustGrants` arrays from every session.
 *
 * Per-session `pendingTrustGrants` (added in #3588/#3600) tracks the
 * `requestId` of any skill_trust_grant WS request that hasn't received its
 * matching ack/error yet. When the socket drops, the response will never
 * arrive — leaving the entry would keep the SkillsPanel "Trust" button
 * disabled/spinning indefinitely. The matching Map-based correlation in
 * `message-handler.ts` is cleared separately via `clearPendingTrustGrants()`.
 *
 * Returns the cleaned `sessionStates` record. Caller is responsible for
 * applying it via `set({ sessionStates: ... })`.
 */
function clearAllSessionPendingTrustGrants(
  prev: Record<string, SessionState>,
): Record<string, SessionState> {
  const cleaned: Record<string, SessionState> = {};
  for (const sid of Object.keys(prev)) {
    const ss = prev[sid];
    if (!ss) continue;
    // #9826: a skill-toggle refusal note describes the connection that was
    // refused; it does not outlive that connection.
    const clearGrants = Array.isArray(ss.pendingTrustGrants) && ss.pendingTrustGrants.length > 0;
    const clearRefused = ss.refusedSkillToggles !== undefined;
    if (clearGrants || clearRefused) {
      cleaned[sid] = {
        ...ss,
        ...(clearGrants ? { pendingTrustGrants: [] } : {}),
        ...(clearRefused ? { refusedSkillToggles: {} } : {}),
      };
    } else {
      cleaned[sid] = ss;
    }
  }
  return cleaned;
}

/**
 * #7411/#8148 — pure per-session patch shared by BOTH the socket-close
 * handler (transport drop) and the user-initiated `disconnect()` path. A
 * single function so the two sweeps can't drift apart on which fields count
 * as "transient" the way the app/dashboard onclose sweeps already drifted
 * once (#7411) — `disconnect()` nulls `socket.onclose` to suppress
 * auto-reconnect, so onclose's sweep never runs on a user-initiated
 * disconnect, and #8148 found `disconnect()` never got its own equivalent.
 *
 * Clears:
 * - `streamingMessageId`/`isPlanPending`/`planAllowedPrompts` — single
 *   sourced in `@chroxy/store-core` (`TRANSIENT_SESSION_SWEEP_FIELDS`),
 *   shared with the app.
 * - `tabIdleCheck` — only valid for this connection's background stream.
 * - `pendingEvaluatorClarify` — dashboard-only (#3188); the server re-fires
 *   `evaluator_clarify` on the next user_input cycle if the verdict is
 *   still clarify.
 * - `inactivityWarning` — the server does NOT replay `inactivity_warning`
 *   on reconnect (#3899), so a stale chip would otherwise point at nothing.
 * - `sessionRole`/`primaryClientId` — the server re-emits `session_role` on
 *   reconnect/tab-switch (#5623), so a null role in the meantime reads as
 *   "unclaimed" rather than a stale "Observing"/driver badge.
 *
 * Pure shape: returns `{}` when nothing needs clearing, so `updateSession`
 * (the only caller, via `sweepTransientSessionState` below) can skip the
 * store write for an already-clean session.
 */
function clearTransientSessionStatePatch(ss: SessionState): Partial<SessionState> {
  const patch: Partial<SessionState> = clearSharedTransientStreamAndPlanState(ss);
  if (ss.tabIdleCheck !== undefined) patch.tabIdleCheck = undefined;
  if (ss.pendingEvaluatorClarify) patch.pendingEvaluatorClarify = null;
  if (ss.inactivityWarning) patch.inactivityWarning = null;
  if (ss.sessionRole !== null) patch.sessionRole = null;
  if (ss.primaryClientId !== null) patch.primaryClientId = null;
  return patch;
}

/**
 * #7411/#8148 — sweep `clearTransientSessionStatePatch` across EVERY
 * session in the store. Used by both `socket.onclose` (transport drop) and
 * the user-initiated `disconnect()` — see `clearTransientSessionStatePatch`
 * for what it clears and why a single shared sweep (not a duplicated loop)
 * matters here.
 */
function sweepTransientSessionState(get: () => ConnectionState): void {
  for (const sid of Object.keys(get().sessionStates)) {
    updateSession(sid, clearTransientSessionStatePatch);
  }
}

/**
 * #7586 — is this in-flight marker already in its empty state? Shapes are the
 * ones `createEmptyInFlightMarkers()` holds: a `Set`, a plain keyed object, or a
 * boolean flag. Anything else (a field that has gone `null`/`undefined`) is
 * treated as empty, so it is never "fixed" into a different shape.
 */
function isEmptyInFlightMarker(value: unknown): boolean {
  if (value instanceof Set) return value.size === 0;
  if (typeof value === 'boolean') return !value;
  if (value !== null && typeof value === 'object') return Object.keys(value).length === 0;
  return true;
}

/**
 * #7586 — the store patch that empties every in-flight request marker that is
 * currently non-empty (`{}` when all already are).
 *
 * Shared by `socket.onclose` (transport drop) and, through the same factory,
 * `disconnect()` — which nulls `socket.onclose` to suppress auto-reconnect, so
 * the sweep never ran for a user-initiated Disconnect. Derived from
 * `createEmptyInFlightMarkers()` rather than naming each field, so a marker has
 * exactly one place to be added; and it returns only the fields that need
 * clearing so a drop on an idle tab writes nothing (these collections are read
 * through selectors, and handing every subscriber a fresh empty `Set` for a
 * value that did not change would re-render them for nothing).
 */
function staleInFlightMarkers(get: () => ConnectionState): Partial<ConnectionState> {
  const state = get() as unknown as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [key, empty] of Object.entries(createEmptyInFlightMarkers())) {
    if (!isEmptyInFlightMarker(state[key])) patch[key] = empty;
  }
  return patch as Partial<ConnectionState>;
}

/**
 * #8860 — a history page in flight when the socket drops can never be answered
 * on the dead one (both the failed-restore and the archive maps). The rule lives
 * in `settleHistoryViewsOnDrop`; this only applies it to each map. Returns `{}`
 * when nothing was pending, so an idle drop writes nothing.
 */
function settleHistoryViewsOnDropPatch(get: () => ConnectionState): Partial<ConnectionState> {
  const patch: Partial<ConnectionState> = {};
  const failed = settleHistoryViewsOnDrop(get().failedRestoreHistories ?? {});
  if (failed) patch.failedRestoreHistories = failed;
  const archived = settleHistoryViewsOnDrop(get().archivedSessionHistories ?? {});
  if (archived) patch.archivedSessionHistories = archived;
  return patch;
}

/**
 * #7592 — the module-level, connection-scoped trackers that live OUTSIDE the
 * store (in `message-handler.ts` / store-core) and so are not reached by any
 * `set({ … })` roster spread: the outgoing message queue, the replay baseline
 * AND history cursors, the in-flight transcript fetch (and its watchdog), the
 * un-flushed streaming delta buffers, and the batched terminal writes.
 *
 * Called by exactly the two entry points that END a connection to this server
 * for good: `disconnect()` and `_resetSessionMemory()` (the server-switch
 * path, which runs `disconnect()` only when the phase is not already
 * 'disconnected'). They were two hand-copied call lists that had already
 * drifted once (#7578's review caught `clearDeltaBuffers` /
 * `clearTerminalWriteBatching` missing from the second), so the set is one
 * function now. A tracker added here is torn down on both; nothing else may
 * name one of these calls inside either entry point
 * (`connection-scoped-trackers.test.ts` enforces that, and that a new
 * clear-/reset- call in `disconnect()` is classified rather than forgotten).
 *
 * Deliberately NOT called by `socket.onclose` / `onerror`: a transport drop
 * KEEPS the history cursors (that is what makes a tunnel-blip reconnect a delta
 * replay, #5555.3) and the queue (it drains on reconnect); `onclose` clears the
 * replay window alone via `resetReplayReconcile()` without `clearCursors`.
 */
function clearConnectionScopedTrackers(): void {
  clearMessageQueue();
  resetReplayReconcile({ clearCursors: true });
  resetTranscriptFetchTracking();
  clearDeltaBuffers();
  clearTerminalWriteBatching();
  // #8407: the destroy-in-flight markers go with the connection (the roster
  // spread); their safety timers go with them.
  cancelAllEnvironmentDestroyTimers();
  // #8303: id-correlated listing requests belong to the connection being torn down.
  clearDirectoryListingRequests();
  // #9649: the transcript viewer's takeover safety timer belongs to the
  // connection; `disconnect()` / `_resetSessionMemory()` then reset the slice itself.
  clearTakeoverTimer();
}

export const selectShowSession = (s: ConnectionState): boolean =>
  s.connectionPhase !== 'disconnected' || s.viewingCachedSession;

// Search request tracking — prevents stale timeout/response races
let searchNonce = 0;
let searchTimeoutId: ReturnType<typeof setTimeout> | undefined;

// #6863 — read-only transcript viewer. `request_conversation_transcript`
// (#6860) has no dedicated failure echo (a rejection arrives as a generic
// `session_error{message}` with no correlating id — a per-request correlation
// id needs a protocol change, tracked in #7007), so a fetch that goes SILENT
// surfaces a timeout error instead of spinning forever. The timer itself lives
// in message-handler.ts next to the frame path, because it is an INACTIVITY
// window that every arriving frame re-arms (armed here via
// `beginTranscriptFetch`'s callback, disarmed via `clearTranscriptWatchdog`).
const EMPTY_TRANSCRIPT_VIEWER: TranscriptViewerState = {
  conversationId: null,
  status: 'idle',
  messages: [],
  error: null,
  takeoverPending: false,
  takeoverRefusal: null,
};

// #9649 — the one place a `resume_conversation` request is built (the sidebar /
// welcome resume and the viewer's Take over both send it).
function buildResumePayload(conversationId: string, cwd?: string, provider?: string | null): Record<string, unknown> {
  const payload: Record<string, unknown> = { type: 'resume_conversation', conversationId };
  if (cwd) payload.cwd = cwd;
  // #9527: a listed Codex thread is taken over by the Codex provider.
  if (provider === 'codex') payload.provider = provider;
  return payload;
}

// #9649 — reset the viewer slice and disarm the takeover timer. `disconnect()` and
// `_resetSessionMemory()` disarm it through `clearConnectionScopedTrackers()`; this
// is for the resets that do not run that helper (`forgetSession`, closing the viewer).
function resetTranscriptViewer(): TranscriptViewerState {
  clearTakeoverTimer();
  return EMPTY_TRANSCRIPT_VIEWER;
}

// #6502 — monotonic read_file request nonce. The server echoes it back on the
// `file_content` reply so the file browser can drop replies from superseded
// requests (path-agnostic correlation), instead of tail-matching the path.
let fileContentRequestNonce = 0;

// #7363 (part 2) — the ONE open from chat that is waiting for its probe read.
// The probe uses its own id space (never a number, so it cannot equal a
// viewer id). A successful read becomes `lastFileContentRequestId` when its
// content is handed off; its reply is consumed before the panel's callback.
const CHAT_OPEN_ID_PREFIX = 'chat-open-';
const CHAT_OPEN_TIMEOUT_MS = 8000;
const CHAT_OPEN_MAX_RETRY_HINT_MS = 60 * 60 * 1000;
let chatOpenNonce = 0;
let pendingChatOpen: {
  id: string;
  path: string;
  line: number | undefined;
  written: string;
  sessionId: string | null;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

function clearPendingChatOpen(): void {
  if (pendingChatOpen) clearTimeout(pendingChatOpen.timer);
  pendingChatOpen = null;
}

/** One warning notice; skipped while it is still the newest one on screen (as `notSent()` does for Stop). */
function noticeOnce(state: { serverErrors: { message: string }[]; addServerError: ConnectionState['addServerError'] }, message: string): void {
  const shown = state.serverErrors;
  if (shown.length === 0 || shown[shown.length - 1]!.message !== message) {
    state.addServerError(message, undefined, 'warning');
  }
}

/** The person-readable reason for a refused chat open; never an absolute path the message did not contain. */
function chatOpenFailureMessage(written: string, serverError: string | null, errorCode?: string): string {
  const shown = `"${written}"`;
  const reason = serverError ?? '';
  const code = errorCode ?? fileReadErrorCode(serverError);
  if (code === 'not_found') return `Could not open ${shown}: file not found.`;
  if (code === 'is_directory') return `Could not open ${shown}: it is a folder, not a file.`;
  // The project-directory sentence only when the server said exactly that; any
  // other refusal (the config directory, ...) is "refused" and nothing more.
  if (code === 'outside_project') return `Could not open ${shown}: the server refused it (file reading is restricted to the project directory).`;
  if (code === 'access_denied') return `Could not open ${shown}: the server refused it.`;
  // Any other server text is used only when it names no path.
  if (reason && !/[\\/]/.test(reason) && reason.length <= 120) return `Could not open ${shown}: ${reason}.`;
  return `Could not open ${shown}: the server could not read it.`;
}

// #8485 — the ONE socket this store is currently speaking to (set when a socket
// is built, cleared by `disconnect()`). The store's own `socket` field is written
// at `auth_ok`, so it cannot answer "which socket is live" during a handshake,
// and `connect()` / `disconnect()` retiring only that field left a socket
// mid-handshake, or one whose handlers were only partly nulled, able to deliver
// frames into the NEXT connection's state. `onmessage` drops any frame whose
// socket is not this one, and `retireSocket` detaches the rest.
let liveSocket: WebSocket | null = null;

/**
 * #8485 — detach every handler from a superseded socket and close it. Nulls all
 * four (a socket still CONNECTING would otherwise open and send `auth`, and a
 * closing one would otherwise run `onclose`'s reconnect against the new
 * connection) BEFORE closing, so nothing the close itself fires reaches the store.
 */
function retireSocket(sock: WebSocket | null): void {
  if (!sock) return;
  sock.onopen = null;
  sock.onclose = null;
  sock.onerror = null;
  sock.onmessage = null;
  try { sock.close(); } catch { /* already closing */ }
}

// #5281 ③ PR 2 — one-shot pairing id for the next socket open. When set, the
// auth handshake sends `{type:'pair', pairingId}` instead of `{type:'auth',
// token}`; it's cleared right after that first send so a later reconnect uses
// the issued session token (captured from auth_ok), not the spent pairing id.
let pendingPairingId: string | null = null;
// #8331: how long a Restart now / Postpone may wait for its reply before the
// banner's buttons are released with an error.
const DAEMON_UPDATE_ACTION_TIMEOUT_MS = 15_000;
/** #8407: how long an unanswered destroy_environment keeps its card pending. */
const ENVIRONMENT_DESTROY_PENDING_TIMEOUT_MS = 30_000;
// #8331: the update banner's state describes ONE connection to ONE daemon. It is
// cleared on an explicit disconnect, on transport loss (onclose), and at the start
// of every new handshake (connect), because a reconnect can land on a DIFFERENT
// build (a manual rollback, a switched checkout) that will never send a replacement
// status frame to overwrite a stale "Restarting…" or "Updated to".
const EMPTY_DAEMON_UPDATE = { daemonUpdate: null, daemonUpdateAction: null, daemonUpdateConfirm: null, daemonUpdateError: null, startupRestoreReport: null } as const;

// Stable device ID persisted across sessions
const STORAGE_KEY_DEVICE_ID = 'chroxy_device_id';
let _cachedDeviceId: string | null = null;

function getDeviceId(): string {
  if (_cachedDeviceId) return _cachedDeviceId;
  try {
    const stored = localStorage.getItem(STORAGE_KEY_DEVICE_ID);
    if (stored) {
      _cachedDeviceId = stored;
      return stored;
    }
  } catch {
    // Storage not available
  }
  // Generate a new device ID
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  _cachedDeviceId = id;
  try {
    localStorage.setItem(STORAGE_KEY_DEVICE_ID, id);
  } catch {
    // Storage not available
  }
  return id;
}

function getDeviceInfo(): { deviceName: string | null; deviceType: 'phone' | 'tablet' | 'desktop' | 'unknown'; platform: string } {
  return {
    deviceName: 'Desktop Browser',
    deviceType: 'desktop' as const,
    platform: 'web',
  };
}

/**
 * #4543: stable per-device key used as the `notification_prefs.devices` map
 * key for THIS browser tab. Wraps `getDeviceId()` so the per-device UI can
 * read the key safely without panicking when storage is broken (private mode
 * + cookies disabled etc.). Returns `null` only when minting failed entirely
 * — UI gates on null to suppress a `devices[null]` patch. In practice we
 * always have a key (in-memory cache mints one even when localStorage write
 * fails), so null is a defensive belt-and-braces branch rather than a hot
 * path.
 *
 * Exported for tests so spec mocks can pin the key without poking localStorage.
 */
export function getCurrentDeviceKey(): string | null {
  try {
    const id = getDeviceId();
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

// Set server scope before store init so loadPersistedState reads scoped keys
const _initialServerId = loadPersistedActiveServer();
if (_initialServerId) setServerScope(_initialServerId);

// #8784 — a failed best-effort local cache write surfaces once as an info
// notice (the store is read lazily, so this is safe before it is created).
setCacheFailureSink((message) => useConnectionStore.getState().addInfoNotification(message));

// #5835 (PR2): true when the active session is claude-tui — its Output tab shows
// the live PTY mirror, so the synthetic prompt/answer terminal echoes must be
// suppressed (they'd inject a line at the altscreen cursor and corrupt the redraw).
function activeSessionIsClaudeTui(get: () => ConnectionState): boolean {
  const s = get();
  return isClaudeTuiSession(s.sessions, s.activeSessionId);
}

// #6939 — client-side timeout for the git one-shot request/reply callbacks
// (git_stage/git_unstage + git_commit + git_create_pr). GitPanel arms a
// one-shot callback and flips a busy flag (stagingInProgress / committing /
// prSubmitting) before sending the request. If the socket send succeeds but
// the daemon never replies (mid-flight disconnect, crash), the callback would
// stay armed and the button stuck spinning forever, unrecoverable without a
// remount. We arm a timer alongside the callback; on expiry, if the callback
// is still armed, we resolve it with a timeout-error result so GitPanel
// surfaces an error and clears its busy flag, then disarm. A real reply — or
// the not-connected send-failure path — both flow through setGit*Callback(null),
// which clears the timer. One shared mechanism (DRY), keyed by the store
// field name so stage/unstage + commit + create-PR all share it.
//
// #6954 — the same timer registry backs a disconnect/close/error fast-reject
// (clearGitOneshotCallbacks below): a dead socket means the daemon can never
// reply, so there's no reason to make the user wait out the full timeout.
export const GIT_ONESHOT_CALLBACK_TIMEOUT_MS = 30_000;

// Message handed to a still-armed callback when the daemon never replies —
// whether because the deadline elapsed or the socket dropped out from under it.
export const GIT_ONESHOT_TIMEOUT_ERROR = 'No response from the daemon — reconnect and try again';

type GitOneshotCallbackKey = '_gitStageCallback' | '_gitCommitCallback' | '_gitCreatePrCallback';

// The result type a given git one-shot callback key expects, derived directly
// from ConnectionState's field type (GitStageResult / GitCommitResult /
// GitCreatePrResult) rather than duplicated here — single source of truth.
// #6955 Copilot review: replaces the earlier `unknown`-typed
// `timeoutResult` param + `as ((result: unknown) => void)` cast in
// armGitOneshotCallback, which let a mismatched (key, result) pair through
// uncaught. With this, passing e.g. a GitCommitResult shape for
// `_gitStageCallback` is now a compile error.
type GitOneshotResult<K extends GitOneshotCallbackKey> =
  ConnectionState[K] extends ((result: infer R) => void) | null ? R : never;

// Module-level timer registry (mirrors `searchTimeoutId` above) — keeps raw
// timer handles out of the persisted store state.
const gitOneshotTimers: Record<GitOneshotCallbackKey, ReturnType<typeof setTimeout> | undefined> = {
  _gitStageCallback: undefined,
  _gitCommitCallback: undefined,
  _gitCreatePrCallback: undefined,
};

// Clear `key`'s pending timer (if any) and, if a callback is still armed,
// disarm it (null the store slot) and invoke it with `result`. Shared by the
// timeout path (armGitOneshotCallback's setTimeout, below) and the
// disconnect/close/error fast-reject path (clearGitOneshotCallbacks, below)
// so both go through the exact same one-shot / null-before-invoke contract:
// disarm BEFORE invoking so the callback's own setGit*Callback(null) is a
// harmless no-op and a later reply/timeout/disconnect can never double-fire it.
function disarmGitOneshotCallback<K extends GitOneshotCallbackKey>(
  set: (partial: Partial<ConnectionState>) => void,
  get: () => ConnectionState,
  key: K,
  result: GitOneshotResult<K>,
): void {
  const timer = gitOneshotTimers[key];
  if (timer !== undefined) {
    clearTimeout(timer);
    gitOneshotTimers[key] = undefined;
  }
  const armed = get()[key];
  if (!armed) return; // no callback armed (already resolved, or never armed)
  set({ [key]: null } as Partial<ConnectionState>);
  // TS can't fully distribute a generic conditional (infer) type over a
  // type-parameterized index access inside a generic function body — `armed`
  // and `result` are provably matched at every concrete call site (each
  // passes a literal key), so this narrows the otherwise-unresolvable
  // `ConnectionState[K]` to the same `GitOneshotResult<K>` used for `result`
  // above, rather than falling back to `unknown`.
  (armed as (result: GitOneshotResult<K>) => void)(result);
}

// Arm (cb non-null) or disarm (cb null) a git one-shot callback, managing its
// timeout in one place. Always clears any prior timer first, so re-arming or
// disarming is race-free. `timeoutResult` is the payload handed to a still-armed
// callback if the daemon never replies — its shape is inferred from `key`'s
// own callback type (GitStageResult / GitCommitResult / GitCreatePrResult), so
// a mismatched shape for the given key fails to compile.
function armGitOneshotCallback<K extends GitOneshotCallbackKey>(
  set: (partial: Partial<ConnectionState>) => void,
  get: () => ConnectionState,
  key: K,
  cb: ConnectionState[K],
  timeoutResult: GitOneshotResult<K>,
): void {
  const prev = gitOneshotTimers[key];
  if (prev !== undefined) {
    clearTimeout(prev);
    gitOneshotTimers[key] = undefined;
  }

  set({ [key]: cb } as Partial<ConnectionState>);

  if (!cb) return;

  gitOneshotTimers[key] = setTimeout(() => {
    gitOneshotTimers[key] = undefined;
    disarmGitOneshotCallback(set, get, key, timeoutResult);
  }, GIT_ONESHOT_CALLBACK_TIMEOUT_MS);
}

// #6871 review (S1) — release ONE scheduler mutation/gate pending entry with a
// failure reason. Used by the watchdog and the disconnect fast-reject, i.e. the
// paths where no reply will ever correlate the requestId, so the reply handler
// can never release it. Same shape as the reply-side release in
// message-handler.ts (drop the pending entry, record a terminal failed result),
// so the panel renders the reason inline exactly as it does for a server refusal
// instead of sitting on "Saving…". No-op if already released.
function releaseScheduledTaskRequest(
  set: (partial: Partial<ConnectionState>) => void,
  get: () => ConnectionState,
  requestId: string,
  reason: string,
): void {
  const pending = { ...get().scheduledTaskPendingActions };
  if (!(requestId in pending)) return;
  delete pending[requestId];
  set({
    scheduledTaskPendingActions: pending,
    scheduledTaskActionResults: {
      ...get().scheduledTaskActionResults,
      [requestId]: { ok: false, error: reason, at: Date.now() },
    },
  });
}

// #6954 — fast-reject every still-armed git one-shot callback (stage/unstage,
// commit, create-PR) on socket disconnect/close/error, mirroring the sibling
// rejectAllEvaluatorRequests / clearPendingTrustGrants / clearPendingModelReverts
// calls in the same onclose/onerror/disconnect() paths below. Without this, a
// mid-flight disconnect left GitPanel's busy flag (stagingInProgress /
// committing / prSubmitting) spinning for up to the full
// GIT_ONESHOT_CALLBACK_TIMEOUT_MS (30s) instead of clearing instantly with an
// error — a dead socket means the daemon really can never reply. Each
// callback gets the disconnect-shaped result matching its own type (the same
// result the timeout path would eventually send).
function clearGitOneshotCallbacks(
  set: (partial: Partial<ConnectionState>) => void,
  get: () => ConnectionState,
): void {
  disarmGitOneshotCallback(set, get, '_gitStageCallback', { error: GIT_ONESHOT_TIMEOUT_ERROR });
  disarmGitOneshotCallback(set, get, '_gitCommitCallback', {
    hash: null,
    message: null,
    error: GIT_ONESHOT_TIMEOUT_ERROR,
  });
  disarmGitOneshotCallback(set, get, '_gitCreatePrCallback', {
    url: null,
    number: null,
    branch: null,
    base: null,
    error: GIT_ONESHOT_TIMEOUT_ERROR,
  });
}

// #6863 — a dropped socket is the other terminal condition for an armed
// transcript fetch: the frames still owed to it (including its
// `history_replay_end`) can never arrive on this socket, so its interception
// tracking and inactivity watchdog are dropped here. A viewer still showing
// `loading` is failed explicitly rather than left to spin — the watchdog that
// would otherwise have surfaced it is gone with the tracking.
function abortTranscriptFetchesOnSocketDrop(
  set: (partial: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) => void,
  get: () => ConnectionState,
): void {
  resetTranscriptFetchTracking();
  if (get().transcriptViewer.status === 'loading') {
    set(state => ({
      transcriptViewer: {
        ...state.transcriptViewer,
        status: 'error',
        error: 'Connection lost before the transcript finished loading.',
      },
    }));
  }
}

type SocketCorrelationEndReason = 'closed' | 'errored' | 'disconnected' | 'replaced';

// The user-visible rejection strings, one row per way a socket's life ends. A
// new reason is a new row here, not a new inline literal in a handler.
const SOCKET_CORRELATION_END_MESSAGES: Record<SocketCorrelationEndReason, { evaluator: string; summarize: string }> = {
  closed: {
    evaluator: 'Connection closed before evaluator response arrived',
    summarize: 'Connection closed before the summary arrived',
  },
  errored: {
    evaluator: 'Connection errored before evaluator response arrived',
    summarize: 'Connection errored before the summary arrived',
  },
  disconnected: {
    evaluator: 'Disconnected before evaluator response arrived',
    summarize: 'Disconnected before the summary arrived',
  },
  replaced: {
    evaluator: 'Connection replaced before evaluator response arrived',
    summarize: 'Connection replaced before the summary arrived',
  },
};

/**
 * #9218 — the ONE definition of "this socket is gone, so every request that was
 * waiting on a reply from it can never be answered". Run by `socket.onclose`,
 * `socket.onerror`, `disconnect()` AND `connect()` when it replaces a live
 * socket: `retireSocket` nulls `onclose`/`onerror` before closing (#8485), so
 * without the `connect()` call a retarget (or any direct reconnect) left pending
 * requests to outlive their connection — spinners hanging until their timeouts,
 * stale correlations able to match a reply on the NEW socket.
 *
 * Add a new socket-scoped correlation (a pending-request map, a one-shot
 * callback, an in-flight spinner marker) HERE, not in one of the four callers.
 *
 * What belongs here is anything whose reply can only arrive on the socket that
 * just ended. What does NOT belong here, and stays in each caller, is the
 * caller's own lifecycle: the heartbeat / handshake timer / daemon-update
 * watchdog, `socket: null`, the transient per-session sweep, reconnect
 * scheduling, and `disconnect()`'s full connection-scope reset. Persisted data
 * (savedConnection, server registry, replay CURSORS) is never touched here.
 */
function clearSocketScopedCorrelations(
  set: (partial: Partial<ConnectionState> | ((s: ConnectionState) => Partial<ConnectionState>)) => void,
  get: () => ConnectionState,
  reason: SocketCorrelationEndReason,
): void {
  const messages = SOCKET_CORRELATION_END_MESSAGES[reason];
  // #7456 — the replay window and its live-arrival ledger are per-CONNECTION;
  // cursors are deliberately KEPT (they make the reconnect a delta replay).
  resetReplayReconcile();
  // #3068 / #5547: awaiters get a fast error instead of waiting out a timeout.
  rejectAllEvaluatorRequests(messages.evaluator);
  rejectAllSummarizeRequests(messages.summarize);
  // #3587: a stale toast action would call grantCommunitySkillTrust on a dead
  // socket; the revert maps likewise belong to the dead socket's replies.
  clearPendingTrustGrants();
  clearPendingSkillToggles();
  clearPendingModelReverts();
  clearPendingPermissionModeReverts();
  clearPendingThinkingLevelReverts();
  // #6975: a pending MCP resource read can only be answered on the socket that
  // asked, so its wait ends now (refused as "connection closed"), not at its deadline.
  clearMcpResourceReads();
  // #6954 / #6871 / #6999: git one-shots, scheduler requests and MCP server ops
  // fast-reject so their busy flags clear now, not after the full watchdog.
  clearGitOneshotCallbacks(set, get);
  failAllSchedulerRequests(SCHEDULER_DISCONNECT_ERROR);
  clearPendingMcpServerOps();
  abortTranscriptFetchesOnSocketDrop(set, get);
  // #3588 / #3605: the per-session pendingTrustGrants arrays.
  set({ sessionStates: clearAllSessionPendingTrustGrants(get().sessionStates) });
  // #7586: every in-flight request marker (the *Loading flags, restore retries,
  // PR/CI markers, ...). Stale snapshots and the `*Results` records are KEPT.
  const staleMarkers = staleInFlightMarkers(get);
  if (Object.keys(staleMarkers).length > 0) set(staleMarkers);
  // #8860: a history page in flight settles into an error.
  const settledHistories = settleHistoryViewsOnDropPatch(get);
  if (Object.keys(settledHistories).length > 0) set(settledHistories);
  // #8407: the destroy-in-flight markers are cleared above, so their safety
  // timers have nothing left to guard.
  cancelAllEnvironmentDestroyTimers();
}

/**
 * #7570 — the context-SWITCH teardown: everything that must happen, in this
 * order, before the tab is pointed at a DIFFERENT daemon (`serverId`), or at
 * the registry-less local one (`null`). One definition, run by `switchServer`,
 * `connectLocal` and `connectToServer`'s different-daemon branch, so a fourth
 * way of retargeting cannot grow its own subset of it.
 *
 * It is not "`_resetSessionMemory()` plus bookkeeping" — each step has a reason
 * for where it sits:
 *   1. `disconnect()` only when the phase is not 'disconnected'. What the guard
 *      protects is the SOCKET teardown (close, attempt-id bump, request
 *      correlations), which a socketless tab does not need. It must not be
 *      relied on for the STORE state: a FAILED CONNECT rests at 'disconnected'
 *      with the previous daemon's values intact, which is why step 3 spreads
 *      the connection-scoped roster itself (#7559).
 *   2. `setServerScope` BEFORE the reset — it flushes pending old-scope writes,
 *      and the reset's subscriber side-effects must then target the NEW scope.
 *   3. READ the new scope's persisted active session NOW, before the reset.
 *      The reset nulls `activeSessionId`, and the persistence subscriber answers
 *      that change with `persistActiveSession(null)` under the scope step 2 just
 *      moved to — removing the very key this step restores from. A read placed
 *      after the reset finds nothing whenever the outgoing tab had a session
 *      open (`disconnect()` preserves `activeSessionId`), which is the normal
 *      case (#8206 review).
 *   4. `_resetSessionMemory()` — the in-memory wipe: the session roster, the
 *      connection-scoped roster (`createEmptyConnectionScope()`), and the
 *      module-level trackers (message queue, replay cursors, transcript fetch,
 *      delta buffers, batched terminal writes). It does NOT clear persisted
 *      data on purpose: a switch KEEPS each server's cache in its own scope.
 *   5. Apply the active session read in step 3, so the first `session_list`
 *      resolves against what this tab last had open under the new scope.
 *
 * Takes `set`/`get` rather than closing over them, in the shape
 * `clearGitOneshotCallbacks` already uses, and calls the actions through
 * `get()` so a test that swaps `disconnect` / `_resetSessionMemory` into the
 * store observes them.
 */
function retargetToServer(
  set: (partial: Partial<ConnectionState>) => void,
  get: () => ConnectionState,
  serverId: string | null,
  keepCredentialRecovery = false,
): void {
  if (get().connectionPhase !== 'disconnected') {
    get().disconnect();
  }
  setServerScope(serverId);
  const persisted = loadPersistedState();
  get()._resetSessionMemory();
  set({ activeServerId: serverId, userDisconnected: false, credentialRecoveryRequired: keepCredentialRecovery });
  if (persisted.activeSessionId) {
    set({ activeSessionId: persisted.activeSessionId });
  }
}

/**
 * #7570 — the one definition of "the store last spoke to a different daemon",
 * shared by `connect()`'s url-differs self-clear and `connectToServer`'s
 * retarget branch. They asked the same question with two hand-written copies of
 * the same comparison, and nothing kept them agreeing: a loosened comparator in
 * one site alone passed every test (#8206 review, S2).
 *
 * `current` is the store's `wsUrl` (recorded at `auth_ok`, nulled by the
 * teardown): `null` means "never connected" — a fresh page, or right after a
 * teardown — and is NOT a different daemon. #9486: the comparison is the
 * canonical `isSameDaemonEndpoint` (case, default port, trailing slash), shared
 * with registry ownership matching and reconnect detection; real path/query/
 * scheme/port differences still count as different.
 */
function isDifferentDaemonUrl(current: string | null, target: string): boolean {
  return current !== null && !isSameDaemonEndpoint(current, target);
}

// Evaluate before retargeting clears the current server/endpoint state.
function shouldKeepCredentialRecovery(state: ConnectionState, serverId: string | null, url: string, token: string, pairingId: string | null): boolean {
  return state.credentialRecoveryRequired
    && serverId === state.activeServerId
    && !token && !pairingId
    && !isDifferentDaemonUrl(state.wsUrl, url);
}

/**
 * Send `trust_folder` / `untrust_folder` for a session and mark it in flight.
 * The marker clears on `folder_trust_result` (or the matching `error`).
 */
function sendFolderTrust(
  get: () => ConnectionState,
  set: (patch: Partial<ConnectionState>) => void,
  type: 'trust_folder' | 'untrust_folder',
  sessionId: string,
  reviewedDigest?: string,
  options: FolderTrustRequestOptions = {},
): boolean {
  const { socket, folderTrustPending, folderTrustError, folderTrustNotice, folderTrust } = get();
  if (!sessionId || !socket || socket.readyState !== WebSocket.OPEN) return false;
  if (folderTrustPending[sessionId]) return false;
  const requestId = `folder-trust-${nextMessageId()}`;
  // Approval is bound to the snapshot the owner reviewed: its digest and copy digest together.
  // Without a reviewed digest the latest state's own pair is used.
  const latest = folderTrust[sessionId];
  const digest = type === 'trust_folder' ? (reviewedDigest ?? latest?.digest) : undefined;
  const copyDigest = reviewedDigest === undefined ? latest?.copyDigest : options.copyDigest;
  const msg = buildFolderTrustRequest(type, sessionId, requestId, digest, { ...options, copyDigest });
  if (!msg) return false;
  if (!wsSend(socket, msg)) return false;
  const { [sessionId]: _cleared, ...errors } = folderTrustError;
  const { [sessionId]: _clearedNotice, ...notices } = folderTrustNotice ?? {};
  set({ folderTrustPending: { ...folderTrustPending, [sessionId]: requestId }, folderTrustError: errors, folderTrustNotice: notices });
  return true;
}

// #8265: bring the persisted New Session defaults to the current schema BEFORE
// the store reads them, so a legacy pin the user never deliberately chose
// (claude-cli / claude-tui / a versioned Claude model) is inherited instead.
const _sessionDefaults = migrateSessionDefaults();

/** Where `retryConnection` would reconnect, resolved from the store and the live socket context. */
type RetryTarget =
  | { kind: 'registry'; serverId: string }
  | { kind: 'direct'; ctx: ConnectionContext & { savedConnection: NonNullable<ConnectionContext['savedConnection']> } }
  | { kind: 'local'; token: string }
  | { kind: 'none' };

/**
 * The one place the retry branches are decided, shared by `retryConnection` and
 * `selectHasRetryTarget` so a control that offers a retry and the retry itself cannot
 * disagree (#9706). Order matters and is the order `retryConnection` always had:
 *
 *  1. An active registry server is the target. An id absent from the registry
 *     (a cross-tab edit, corrupt storage) is NOT a reason to fall through to
 *     local: that would be the wrong-target bug of #5284, so it resolves to none.
 *  2. An admitted direct/local dial owns its endpoint and current credential.
 *  3. Local same-origin, when the page has a token to connect with.
 */
function resolveRetryTarget(state: Pick<ConnectionState, 'activeServerId' | 'serverRegistry' | 'wsUrl'>): RetryTarget {
  if (state.activeServerId) {
    return state.serverRegistry.some(s => s.id === state.activeServerId)
      ? { kind: 'registry', serverId: state.activeServerId }
      : { kind: 'none' };
  }
  const ctx = getConnectionContext();
  if (ctx?.serverId === null && ctx.socket === liveSocket && ctx.savedConnection && connectionMatchesEndpoint(ctx.savedConnection, state.wsUrl ?? '')) {
    return { kind: 'direct', ctx: ctx as ConnectionContext & { savedConnection: NonNullable<ConnectionContext['savedConnection']> } };
  }
  // Forgetting a direct credential also removes its retry target. Do not then
  // fall through to a page token (which may be the same forgotten credential).
  if (ctx?.socket === liveSocket && ctx.savedConnection === null) return { kind: 'none' };
  const token = getLocalConnectionToken();
  return token === null ? { kind: 'none' } : { kind: 'local', token };
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  connectionPhase: 'disconnected',
  wsUrl: null,
  apiToken: null,
  socket: null,
  serverRegistry: loadServerRegistry(),
  activeServerId: _initialServerId,
  // True when this dashboard was served by a local daemon with a same-origin
  // token — i.e. a "this machine" connection is available alongside any remote
  // LAN servers in the registry. Lets the ServerPicker pin a local entry so the
  // user can switch local↔remote (desktop LAN-client, #5281 ①.2).
  hasLocalServer: typeof window !== 'undefined' && getLocalConnectionToken() !== null,
  serverMode: null,
  sessionCwd: null,
  defaultCwd: null,
  serverVersion: null,
  latestVersion: null,
  serverCommit: null,
  serverProtocolVersion: null,
  serverResultTimeoutMs: null,
  // #4497: server-advertised stream-stall inactivity window, threaded to
  // StreamStallChip for the humanised headline.
  streamStallTimeoutMs: null,
  sessions: [],
  hasSessionList: false,
  activeSessionId: null,
  // #7470 not-a-removal: the store's INITIAL empty roster, not a site where a
  // session goes away — nothing session-scoped exists yet to strand. Annotated
  // because the roster-removal detector in
  // `session-destroy-prunes-pr-maps.test.ts` is classify-or-fail: a
  // `sessionStates: {}` that is neither inside a `#7470 <site>-start/-end` span
  // nor annotated here is red.
  sessionStates: {},
  // #5163 (epic #5159): Control Room activity tree, fed by the store-core
  // reducer from activity_snapshot / activity_delta.
  activity: createEmptyActivityState(),
  cancellingActivityIds: new Set<string>(),
  // #5510 (epic #5509): pairing-approval primitive — outstanding pending pair
  // requests fanned out to this host surface. Empty until a pair_pending lands.
  pendingPairRequests: [],
  // #8331: daily-daemon update banner state. Null/empty until `daemon_update_status` lands.
  daemonUpdate: null,
  startupRestoreReport: null,
  daemonUpdateAction: null,
  daemonUpdateConfirm: null,
  daemonUpdateError: null,
  // #5513 (epic #5509): set when a redeemed ?pair= link is approval-gated so the
  // UI can transparently open the request-pair flow. Null otherwise.
  pendingApprovalPairHost: null,
  // #5175 (epic #5170): Host/Repo Status Control Room snapshot, fed by the
  // host_status_snapshot handler. Null until the first survey lands.
  hostStatus: null,
  hostStatusLoading: false,
  // #6471 (epic #6469): opt-in IDE workspace symbol table, fed by the
  // symbols_snapshot handler. Null until the first list_symbols reply lands.
  symbols: null,
  symbolsLoading: false,
  // #6867 (epic #6760): dashboard memory panel — merged CLAUDE.md stack, fed
  // by the memory_stack_result handler. Null until the panel's first request.
  memoryStackEntries: null,
  memoryStackFile: null,
  memoryStackError: null,
  memoryStackLoading: false,
  lastMemoryStackRequestId: null,
  // Mailbox (#5914 follow-up): Control Room "Mailbox" tab snapshot, fed by the
  // mailbox_status_snapshot handler. Null until the first survey lands.
  mailboxStatus: null,
  mailboxStatusLoading: false,
  // #5969 (epic #5422 phase 4): mission-control external sessions (read-only,
  // from /api/events), fed by the external_sessions_snapshot handler. Null
  // until the first survey lands.
  externalSessionsSnapshot: null,
  externalSessionsLoading: false,
  // #5966 (epic #5422 phase 5): Control Room repo-events pane, fed by the
  // repo_events_snapshot handler. Null until the first survey lands.
  repoEventsSnapshot: null,
  repoEventsLoading: false,
  // #7344: per-session pull-request / CI status, fed by the session_pr_status
  // handler. Empty until the first snapshot lands for a session.
  sessionPrStatus: {},
  sessionPrStatusLoading: {},
  sessionPrStatusRequestedAt: {},
  // #7430: per-session unresolved review-thread count, fed by the
  // session_pr_threads reply. Separate clock from sessionPrStatus above.
  sessionPrThreads: {},
  sessionPrThreadsLoading: {},
  // #6540 (item 3 of #6536): repo-events webhook-secret config surface, fed by
  // the github_webhook_config handler. Null until the first config reply lands.
  githubWebhookConfig: null,
  githubWebhookConfigLoading: false,
  // #6691 (S-3): orchestration Runs tab state (dashboard-only v1).
  orchestrationRuns: null,
  orchestrationRunsLoading: false,
  orchestrationRunDetails: {},
  orchestrationRunDetailLoading: new Set<string>(),
  orchestrationRunDetailErrors: {},
  orchestrationRunDetailStale: {},
  orchestrationPendingActions: {},
  orchestrationActionResults: {},
  selectedRunId: null,
  // #6871: scheduled-tasks panel state (dashboard-only; mobile parity later).
  scheduledTasks: null,
  scheduledTasksLoading: false,
  scheduledTasksError: null,
  scheduledTaskPendingActions: {},
  scheduledTaskActionResults: {},
  selectedScheduledTaskId: null,
  // #5553: per-repo session presets keyed by cwd, fed by session_preset_snapshot.
  sessionPresetSnapshots: {},
  // #5553: server-provided composer seeds keyed by sessionId (drained by App).
  pendingServerSeed: {},
  // #5253: Control Room self-hosted runner snapshot, fed by the
  // runner_status_snapshot handler. Null until the first survey lands.
  runnerStatus: null,
  runnerStatusLoading: false,
  // #6133 (epic #5530): Control Room containers & environments snapshot, fed by
  // the containers_status_snapshot handler. Null until the first survey lands.
  containersStatus: null,
  containersStatusLoading: false,
  // #6139 (epic #5530): Control Room per-repo runtime config snapshot, fed by
  // the repo_runtime_config_snapshot handler. Null until the first survey lands.
  repoRuntimeConfig: null,
  repoRuntimeConfigLoading: false,
  // #6135 (epic #5530): Control Room BYOK pool snapshot, fed by the
  // byok_pool_status_snapshot handler. Null until the first survey lands.
  byokPoolStatus: null,
  byokPoolStatusLoading: false,
  // #6140 (epic #5530): Control Room host prune snapshot, fed by the
  // host_prune_status_snapshot handler. Null until the first survey lands.
  hostPruneStatus: null,
  hostPruneStatusLoading: false,
  // #5499 (epic #5498): Control Room Integrations snapshot, fed by the
  // integration_status_snapshot handler. Null until the first survey lands.
  integrationStatus: null,
  integrationStatusLoading: false,
  // #5554 (epic #5159): Control Room Skills inventory snapshot, fed by the
  // skills_inventory_snapshot handler. Null until the first survey lands.
  skillsInventory: null,
  skillsInventoryLoading: false,
  // #5500: repo-memory Reindex action — in-flight repo paths + last outcome
  // per repo for inline display (same lifecycle as cancellingActivityIds).
  reindexingRepoPaths: new Set<string>(),
  reindexResults: {},
  // #6543 (IDE P3 feature B): pulled full redacted tool inputs keyed by requestId.
  permissionInputs: {},
  // #5502: relay Re-run pending/result buckets (separate from reindex).
  relayRerunningRepoPaths: new Set<string>(),
  relayRerunResults: {},
  // #6134: container lifecycle action — in-flight environment ids + last
  // outcome per environment for inline display (same lifecycle as reindex).
  containerActioningIds: new Set<string>(),
  containerActionResults: {},
  // #8407: Environments panel destroy in flight (plain or Force).
  environmentDestroyingIds: new Set<string>(),
  // #6135 slice 3: BYOK pool action — in-flight target ids + last outcome per
  // target for inline display (same lifecycle as containerActioningIds).
  byokPoolActioningIds: new Set<string>(),
  byokPoolActionResults: {},
  // #6140 slice 2: host prune action — in-flight kinds + last outcome per kind.
  hostPruneActioningIds: new Set<string>(),
  hostPruneActionResults: {},
  // #6136 (epic #5530): Control Room iOS simulator snapshot, fed by the
  // simulator_status_snapshot handler. Null until the first survey lands.
  simulatorStatus: null,
  simulatorStatusLoading: false,
  // #6136 slice 3: simulator action — in-flight udids + last outcome per udid.
  simulatorActioningIds: new Set<string>(),
  simulatorActionResults: {},
  // #6137: Control Room Android emulator snapshot, fed by the
  // emulator_status_snapshot handler. Null until the first survey lands.
  emulatorStatus: null,
  emulatorStatusLoading: false,
  // #6137: emulator action — in-flight targets (avd/serial) + last outcome.
  emulatorActioningIds: new Set<string>(),
  emulatorActionResults: {},
  // #6138: Control Room WSL2 distro snapshot, fed by the wsl_status_snapshot
  // handler. Null until the first survey lands.
  wslStatus: null,
  wslStatusLoading: false,
  // #6138: WSL action — in-flight distro names + last outcome per distro.
  wslActioningIds: new Set<string>(),
  wslActionResults: {},
  claudeReady: false,
  streamingMessageId: null,
  activeModel: null,
  availableProviders: [],
  environments: [],
  environmentDestroyRefusals: {},
  // #7625: null = never asked; a snapshot with restores: [] = asked, nothing failed.
  failedRestoreNewThreadPending: null,
  failedRestoreNewThreadResult: null,
  failedRestoreActionAmbiguous: false,
  failedRestoresRetryAt: 0,
  failedRestoreActionPending: null,
  failedRestoreActionResult: null,
  failedRestores: null,
  failedRestoresLoading: false,
  retryingRestoreIds: new Set<string>(),
  retryRestoreResults: {},
  failedRestoreHistories: {},
  // Provider-neutral session archive; null = never asked.
  archivedSessions: null,
  archivedSessionsLoading: false,
  archivedSessionHistories: {},
  deletingArchiveIds: new Set<string>(),
  deletingAllArchives: false,
  restoringArchiveIds: new Set<string>(),
  archiveRestoreResults: {},
  archiveDeleteError: null,
  sessionArchivePolicySaving: false,
  sessionArchivePolicyError: null,
  folderTrust: {},
  folderTrustPending: {},
  folderTrustError: {},
  folderTrustNotice: {},
  pairingRefreshedCount: 0,
  // #7728 — one roster per provider (see ConnectionState.modelsByProvider).
  modelsByProvider: {},
  permissionMode: null,
  permissionModesByProvider: {},
  myClientId: null,
  connectedClients: [],
  primaryClientId: null,
  followMode: false,
  activeTheme: loadPersistedSetting('chroxy_persist_theme', 'default'),
  // #8265: `defaultProvider` is the EFFECTIVE New Session provider and
  // `defaultProviderSource` says where it came from — a deliberate Settings
  // override ('user'), the connected daemon's default ('server', applied by
  // applyServerDefaultProvider) or the shared @chroxy/protocol fallback
  // ('builtin') until the daemon answers. `defaultModel` is '' to inherit the
  // provider's own default.
  defaultProvider: _sessionDefaults.provider ?? DEFAULT_PROVIDER,
  defaultProviderSource: _sessionDefaults.provider ? 'user' : 'builtin',
  serverDefaultProvider: null,
  defaultModel: _sessionDefaults.model,
  sessionDefaultsNotice: _sessionDefaults.notice,
  // #5184: header cost-badge display mode. Validated through the badge's
  // own `isCostBadgeMode` guard so a stale / corrupt localStorage value
  // falls back to the default instead of poisoning the union.
  costBadgeMode: (() => {
    const raw = loadPersistedSetting('chroxy_cost_badge_mode', DEFAULT_COST_BADGE_MODE)
    return isCostBadgeMode(raw) ? raw : DEFAULT_COST_BADGE_MODE
  })(),
  // #5206 — whether closing a session tab prompts a confirmation first.
  // Defaults to enabled (string 'true'); only an explicit 'false' disables it,
  // so a missing / corrupt value safely falls back to the protective default.
  confirmSessionClose: loadPersistedSetting('chroxy_confirm_session_close', 'true') !== 'false',
  // #4052: BYOK credentials state. Server-of-truth lives in
  // ~/.chroxy/credentials.json or ANTHROPIC_API_KEY env var; the dashboard
  // mirrors the resolved status (set/missing) + a masked preview. Updates
  // arrive via byok_credentials_status WS messages.
  byokCredentialsStatus: null,
  // #3855: generalized provider-credential state. Server-of-truth lives in
  // ~/.chroxy/credentials.json + env vars + OAuth detection; the dashboard
  // mirrors the masked status snapshot. The raw value is never stored.
  credentialsStatus: null,
  credentialTestResults: {},
  providerConnections: null,
  // #4542: per-category notification prefs. Server-of-truth lives in
  // ~/.chroxy/notification-prefs.json; the dashboard mirrors the latest
  // `notification_prefs` snapshot. The Settings panel sends
  // `notification_prefs_get` on open and `notification_prefs_set` on each
  // toggle — the server broadcasts the merged snapshot so other dashboards
  // / mobile clients stay in lockstep.
  notificationPrefs: null,
  // #4543: stable per-device key for THIS browser tab. Resolved once at
  // store init from the same localStorage id used in auth's `deviceInfo`,
  // so the dashboard always addresses the same `devices` map entry across
  // reconnects, tab refreshes, and process restarts.
  currentDeviceKey: getCurrentDeviceKey(),
  connectionError: null,
  credentialRecoveryRequired: false,
  connectionRetryCount: 0,
  reconnectUncapped: false,
  reconnectRetryAt: null,
  staleBundle: null,
  serverStartupLogs: null,
  latencyMs: null,
  connectionQuality: null,
  logEntries: [],
  serverErrors: [],
  createDialogId: null,
  createRecentIds: [],
  createInFlight: [],
  createConfirmedSessions: {},
  createFailures: [],
  infoNotifications: [],
  sessionNotifications: [],
  // #5665 — machine-wide monthly programmatic-credit meter; populated by the
  // server's `monthly_budget` event (on connect + after each billed turn).
  monthlyBudget: null,
  sessionNotFoundError: null,
  resolvedPermissions: {},
  dismissedExpiredPermissions: {},
  serverPhase: null,
  tunnelProgress: null,
  // #5356: exposure snapshot from auth_ok + banner dismissal flag.
  serverExposure: null,
  exposureBannerDismissed: false,
  // #5821: billing-canary snapshot from auth_ok / billing_canary + dismissal.
  billingCanary: null,
  billingBannerDismissed: false,
  shutdownReason: null,
  restartEtaMs: null,
  restartingSince: null,
  pendingPermissionConfirm: null,
  pendingInterruptConfirm: null,
  slashCommands: [],
  filePickerFiles: null,
  mcpResources: null,
  fileBrowserPendingOpen: null,
  workspaceSymbols: null,
  workspaceSymbolsLoading: false,
  symbolLocation: null,
  codeSearchResults: null,
  codeSearchLoading: false,
  referencesResult: null,
  referencesSymbol: '',
  referencesOpen: false,
  referencesLoading: false,
  permissionAudit: null,
  permissionAuditLoading: false,
  permissionAuditError: false,
  customAgents: [],
  agentDetail: null,
  checkpoints: [],
  _directoryListingCallback: null,
  _gitRepoCheckCallback: null,
  _fileBrowserCallback: null,
  _fileContentCallback: null,
  lastFileContentRequestId: null,
  _gitStatusCallback: null,
  _gitBranchesCallback: null,
  _gitStageCallback: null,
  _gitCommitCallback: null,
  _gitCreatePrCallback: null,
  _diffCallback: null,
  conversationHistory: [],
  conversationHistoryLoading: false,
  transcriptViewer: EMPTY_TRANSCRIPT_VIEWER,
  searchResults: [],
  searchLoading: false,
  searchQuery: '',
  contextUsage: null,
  contextOccupancy: null,
  lastResultCost: null,
  lastResultDuration: null,
  isIdle: true,
  inputSettings: {
    chatEnterToSend: true,
    terminalEnterToSend: false,
    voiceInputMode: 'continuous',
  },
  savedConnection: null,
  userDisconnected: false,
  viewingCachedSession: false,
  viewMode: 'chat',
  messages: [],
  terminalBuffer: '',
  terminalRawBuffer: '',
  _terminalWriteCallback: null,

  openDevPreview: (port: number) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) return false;
    const requestId = `preview-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const sent = wsSend(socket, { type: 'open_dev_preview', sessionId: activeSessionId, port, requestId });
    if (sent) updateSession(activeSessionId, ss => ({ devPreviewRequests: [...(ss.devPreviewRequests ?? []).filter(r => r.port !== port), { port, requestId, state: 'checking', reason: 'Request sent. Checking the local HTTP service.' }] }));
    return sent;
  },

  closeDevPreview: (port: number) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'close_dev_preview', port, sessionId: activeSessionId });
    }
  },

  // #5835 Phase 1 (PR2): opt in / out of a claude-tui session's live PTY mirror.
  // Only opted-in clients receive terminal_output (server-side filter), so this
  // is sent when the Output tab is shown for a claude-tui session and cleared on
  // leave. Best-effort — a closed socket just means no mirror until reconnect.
  subscribeTerminalMirror: (sessionId: string) => {
    const { socket } = get();
    if (sessionId && socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'terminal_subscribe', sessionId });
      // #6313: a (re)subscribe is exactly when the viewer may have missed frames
      // — a reconnect mid-stream, or a first subscribe that otherwise sees only
      // future bytes. Ask the server to force a fresh repaint so the grid is
      // current. Ordered after terminal_subscribe on the same socket, so the
      // client is in the subscriber set when the repaint bytes broadcast.
      wsSend(socket, { type: 'terminal_resync', sessionId });
    }
  },
  // #6313: manual "refresh terminal" — force the server to repaint the live PTY
  // when the viewer notices a desynced grid (a backpressure-dropped frame the
  // stateless raw-byte mirror can't otherwise recover). Best-effort.
  requestTerminalResync: (sessionId: string) => {
    const { socket } = get();
    if (sessionId && socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'terminal_resync', sessionId });
    }
  },
  unsubscribeTerminalMirror: (sessionId: string) => {
    const { socket } = get();
    if (sessionId && socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'terminal_unsubscribe', sessionId });
    }
  },

  // #5835 Phase 2: record the authoritative PTY grid size the server reported
  // for a session (terminal_size). Stored per-session so a tab switch shows the
  // right size immediately; the mirror renders at exactly this size, letterboxed.
  setTerminalSize: (sessionId: string, cols: number, rows: number) => {
    // Check BEFORE set(): a Zustand updater returning {} still produces a new
    // state object and notifies every subscriber (Copilot review) — so for an
    // unknown session or an unchanged size, skip the set() entirely. JS is
    // single-threaded with no await here, so the get()→set() read is race-free.
    const ss = get().sessionStates[sessionId];
    if (!ss) return;
    const prev = ss.terminalSize;
    if (prev && prev.cols === cols && prev.rows === rows) return;
    set((state) => ({
      sessionStates: {
        ...state.sessionStates,
        [sessionId]: { ...ss, terminalSize: { cols, rows } },
      },
    }));
  },

  // #5835 Phase 2: ask the server to resize a session's live PTY so the real TUI
  // uses the viewer's available pane. The server enforces the actual authority
  // (only the primary owner / sole viewer drives the shared PTY) and broadcasts
  // the applied size back as terminal_size, so this is a best-effort request — a
  // closed socket or an observer role simply means the size doesn't change.
  requestTerminalResize: (sessionId: string, cols: number, rows: number) => {
    const { socket } = get();
    if (sessionId && cols > 0 && rows > 0 && socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'terminal_resize', sessionId, cols, rows });
    }
  },

  // #5835 Phase 3: forward raw keystrokes to a session's live PTY (true remote
  // control). Best-effort — the server enforces the single-driver authority (only
  // the primary owner / sole viewer drives; an observer's keystroke is rejected
  // with input_conflict). The dashboard also gates locally on role, so an
  // observer's keys never reach here, avoiding per-keystroke input_conflict toasts.
  //
  // Chunk large payloads (Copilot review): a single keystroke is a few bytes, but
  // a bracketed paste fires one onData with the whole clipboard, which can exceed
  // TerminalInputSchema's 100k cap — the server would reject that frame and drop
  // the paste. Split into sub-cap frames (the PTY is an ordered byte stream, so
  // splitting is transparent), and never split a UTF-16 surrogate pair across a
  // boundary so an emoji at the seam can't corrupt into lone surrogates.
  sendTerminalInput: (sessionId: string, data: string) => {
    const { socket } = get();
    if (!sessionId || !data || !socket || socket.readyState !== WebSocket.OPEN) return;
    const MAX = 65536; // comfortably under TerminalInputSchema.data.max(100000)
    if (data.length <= MAX) {
      wsSend(socket, { type: 'terminal_input', sessionId, data });
      return;
    }
    let i = 0;
    while (i < data.length) {
      let end = Math.min(i + MAX, data.length);
      // If the boundary lands on a high surrogate, defer it to the next chunk so a
      // surrogate pair is never split (which would write lone surrogates to the PTY).
      if (end < data.length) {
        const code = data.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
      }
      wsSend(socket, { type: 'terminal_input', sessionId, data: data.slice(i, end) });
      i = end;
    }
  },

  // Web tasks (Claude Code Web)
  webFeatures: { available: false, remote: false, teleport: false },
  webTasks: [],

  // #3272: capability map populated from auth_ok. Empty until connected.
  serverCapabilities: {},

  // #6999: no verdict yet — never assume the MCP add/remove UI is forbidden
  // before an actual rejection (see the field's doc comment in types.ts).
  mcpConfigForbiddenNonPrimary: false,
  mcpConfigWarnings: {},

  launchWebTask: (prompt: string, cwd?: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'launch_web_task', prompt };
      if (cwd) payload.cwd = cwd;
      wsSend(socket, payload);
      return 'sent';
    }
    return false;
  },

  listWebTasks: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'list_web_tasks' });
    }
  },

  teleportWebTask: (taskId: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'teleport_web_task', taskId });
    }
  },

  viewCachedSession: () => {
    const { activeSessionId, sessionStates } = get();
    if (activeSessionId && (sessionStates[activeSessionId]?.messages.length ?? 0) > 0) {
      set({ viewingCachedSession: true });
    }
  },

  exitCachedSession: () => {
    set({ viewingCachedSession: false });
  },

  setFollowMode: (enabled: boolean) => {
    set({ followMode: enabled });
  },

  setTheme: (themeId: string) => {
    set({ activeTheme: themeId });
    try { localStorage.setItem('chroxy_persist_theme', themeId); } catch { /* noop */ }
  },

  // #8265: '' clears the override and goes back to inheriting the daemon's
  // default; any other value is a deliberate choice and is persisted.
  setDefaultProvider: (provider: string) => {
    const chosen = provider.trim();
    persistSessionDefault(DEFAULT_PROVIDER_KEY, chosen || null);
    if (chosen) {
      set({ defaultProvider: chosen, defaultProviderSource: 'user' });
    } else {
      const serverDefault = get().serverDefaultProvider;
      set({
        defaultProvider: serverDefault ?? DEFAULT_PROVIDER,
        defaultProviderSource: serverDefault ? 'server' : 'builtin',
      });
    }
  },

  setDefaultModel: (model: string) => {
    const chosen = model.trim();
    set({ defaultModel: chosen });
    persistSessionDefault(DEFAULT_MODEL_KEY, chosen || null);
  },

  dismissSessionDefaultsNotice: () => {
    set({ sessionDefaultsNotice: null });
    clearSessionDefaultsNotice();
  },

  // #5184: persist the header cost-badge display mode. Mirrors the
  // setTheme / setDefaultProvider pattern — immutable `set` + best-effort
  // localStorage write that swallows quota / private-mode failures.
  setCostBadgeMode: (mode: CostBadgeMode) => {
    set({ costBadgeMode: mode });
    try { localStorage.setItem('chroxy_cost_badge_mode', mode); } catch { /* noop */ }
  },

  // #5206 — toggle the session-close confirmation. Persisted as 'true'/'false'
  // strings to match the loadPersistedSetting string contract.
  setConfirmSessionClose: (enabled: boolean) => {
    set({ confirmSessionClose: enabled });
    try { localStorage.setItem('chroxy_confirm_session_close', enabled ? 'true' : 'false'); } catch { /* noop */ }
  },

  // #4052: BYOK credentials actions. The full key is never stored in the
  // store — only the masked preview from the server's reply. We never
  // round-trip the raw value back to the UI.
  //
  // #4559: each action returns a boolean indicating whether the WS message
  // actually went on the wire. `false` means the socket was closed and the
  // change was silently dropped before this PR — SettingsPanel now surfaces
  // an inline error so the user knows to retry after reconnect.
  refreshByokCredentialsStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'byok_get_credentials_status' });
      return true;
    }
    return false;
  },

  setByokCredentials: (anthropicApiKey: string): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'byok_set_credentials', anthropicApiKey });
      return true;
    }
    return false;
  },

  clearByokCredentials: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'byok_clear_credentials' });
      return true;
    }
    return false;
  },

  // #3855: generalized provider-credential actions. As with BYOK, the raw
  // value is sent on the wire but NEVER stored in the dashboard — the store
  // only mirrors the masked server reply. Each action returns whether the WS
  // message went on the wire (false = socket closed; caller surfaces an error).
  refreshCredentialsStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'get_credentials_status' });
      return true;
    }
    return false;
  },

  setCredential: (key: string, value: string): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'set_credential', key, value });
      return true;
    }
    return false;
  },

  deleteCredential: (key: string): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'delete_credential', key });
      return true;
    }
    return false;
  },

  // #9579: connect / disconnect / probe a UI-connectable provider (OpenRouter).
  // The apiKey is handed to the socket and nowhere else — the store keeps only the
  // value-free reply. Each returns whether the message went on the wire.
  connectProvider: (provider: string, apiKey: string): boolean => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `provider-connect-${nextMessageId()}`;
    // Only a send that went on the wire may mark the request pending, so a failed
    // send leaves nothing stuck and the caller keeps what the user typed.
    if (!wsSend(socket, { type: 'provider_connect', requestId, provider, apiKey })) return false;
    set((state) => ({
      providerConnections: {
        ...(state.providerConnections ?? {}),
        [provider]: { ...emptyProviderConnection(state.providerConnections?.[provider]), pendingRequestId: requestId, pendingAction: 'connect', error: null },
      },
    }));
    return true;
  },

  disconnectProvider: (provider: string): boolean => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `provider-disconnect-${nextMessageId()}`;
    if (!wsSend(socket, { type: 'provider_disconnect', requestId, provider })) return false;
    set((state) => ({
      providerConnections: {
        ...(state.providerConnections ?? {}),
        [provider]: { ...emptyProviderConnection(state.providerConnections?.[provider]), pendingRequestId: requestId, pendingAction: 'disconnect', error: null },
      },
    }));
    return true;
  },

  requestProviderConnectionStatus: (provider: string): boolean => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    return wsSend(socket, { type: 'provider_connection_status', requestId: `provider-status-${nextMessageId()}`, provider });
  },

  testCredential: (key: string): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'test_credential', key });
      return true;
    }
    return false;
  },

  // #5175 (epic #5170): request a Host/Repo Status survey from the server.
  // Sends a `host_status_request`; the reply is a single `host_status_snapshot`
  // handled into `hostStatus`. Flips `hostStatusLoading` so the Refresh button
  // can spin while the survey runs. Returns false (and does NOT set loading)
  // when the socket is closed so the Control Room can render a "not connected"
  // state rather than spinning forever.
  requestHostStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ hostStatusLoading: true });
      wsSend(socket, { type: 'host_status_request' });
      return true;
    }
    return false;
  },

  // Mailbox (#5914 follow-up): request a mailbox snapshot. Mirrors
  // requestHostStatus — sends `mailbox_status_request`, flips
  // `mailboxStatusLoading`, returns false (without setting loading) when the
  // socket is closed.
  requestMailboxStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ mailboxStatusLoading: true });
      wsSend(socket, { type: 'mailbox_status_request' });
      return true;
    }
    return false;
  },

  // #5969 (epic #5422 phase 4): request the live external-session snapshot for
  // mission control. Mirrors requestMailboxStatus — sends
  // `external_sessions_request`, flips `externalSessionsLoading`, returns false
  // (without setting loading) when the socket is closed.
  requestExternalSessions: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ externalSessionsLoading: true });
      wsSend(socket, { type: 'external_sessions_request' });
      return true;
    }
    return false;
  },

  // #5966 (epic #5422 phase 5): request the buffered repo-events snapshot for the
  // Control Room pane. Mirrors requestExternalSessions — sends
  // `repo_events_request`, flips `repoEventsLoading`, returns false (without
  // setting loading) when the socket is closed.
  requestRepoEvents: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ repoEventsLoading: true });
      wsSend(socket, { type: 'repo_events_request' });
      return true;
    }
    return false;
  },

  // #7344: request the session's pull-request / CI status. Session-scoped, so
  // unlike the host surveys above it needs a session id — the caller's, else the
  // active one. Wire-or-nothing, and (per #6310) the loading flag flips only
  // once wsSend has confirmed the frame actually went out: an optimistic flip on
  // a send that failed would disable the chip's Refresh with nothing in flight
  // to ever clear it.
  requestSessionPrStatus: (sessionId?: string, maxAgeMs?: number): boolean => {
    const { socket, activeSessionId } = get();
    const target = sessionId ?? activeSessionId;
    if (!target) return false;

    // #7344 (Copilot review): the App effect re-fires on every tab switch, so
    // without a bound, cycling tabs spawns a git + `gh pr list` pair per switch.
    // Suppressing repeats OUTRIGHT would be worse — a CI chip that never
    // re-checks shows yesterday's answer — so the AUTO caller passes a freshness
    // window and the manual Refresh passes none and always re-fetches.
    //
    // Keyed on when we last ASKED, on the client clock, not on the snapshot's
    // server-side `generatedAt`: this bounds request RATE, and comparing a
    // server timestamp against a client clock would make it a function of skew.
    if (typeof maxAgeMs === 'number') {
      const askedAt = get().sessionPrStatusRequestedAt[target];
      if (typeof askedAt === 'number' && Date.now() - askedAt < maxAgeMs) return false;
    }

    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (!wsSend(socket, { type: 'session_pr_status_request', sessionId: target })) return false;
    set({
      sessionPrStatusLoading: { ...get().sessionPrStatusLoading, [target]: true },
      sessionPrStatusRequestedAt: { ...get().sessionPrStatusRequestedAt, [target]: Date.now() },
    });
    return true;
  },

  // #7430: request the session PR's unresolved review-thread count. A SEPARATE
  // request from `requestSessionPrStatus` on purpose — the server needs a
  // GraphQL read for it, and the daemon-side CI sweep must never pay for it
  // (see the schema note). No freshness window here, unlike the status pull:
  // there is no automatic caller to bound, every caller is a click, and the
  // daemon throttles the read per session anyway.
  requestSessionPrThreads: (sessionId?: string): boolean => {
    const { socket, activeSessionId } = get();
    const target = sessionId ?? activeSessionId;
    if (!target) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    // #6310: the loading flag flips only once wsSend confirms the frame went
    // out — an optimistic flip on a failed send leaves a flag nothing clears.
    if (!wsSend(socket, { type: 'session_pr_threads_request', sessionId: target })) return false;
    set({ sessionPrThreadsLoading: { ...get().sessionPrThreadsLoading, [target]: true } });
    return true;
  },

  // #6540 (item 3 of #6536): request the GitHub webhook config (secret status +
  // payload URL + delivery readout) for the repo-events setup surface. Mirrors
  // requestRepoEvents — wire-or-nothing (loading flips only when the socket is
  // OPEN). The reply is a single `github_webhook_config` handled into
  // `githubWebhookConfig`.
  requestGithubWebhookConfig: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ githubWebhookConfigLoading: true });
      wsSend(socket, { type: 'github_webhook_config_request' });
      return true;
    }
    return false;
  },

  // #6540: set / rotate the GitHub webhook secret. The raw secret is sent once
  // and NEVER kept in the store. Host-authority gated server-side (a bound token
  // is rejected). The reply is a value-free `github_webhook_config` reflecting the
  // new state. Wire-or-nothing: returns false without flipping loading when the
  // socket is closed (the caller surfaces "not connected").
  setGithubWebhookSecret: (secret: string): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ githubWebhookConfigLoading: true });
      wsSend(socket, { type: 'github_webhook_set_secret', secret });
      return true;
    }
    return false;
  },

  // #6540: clear the stored GitHub webhook secret. Host-authority gated. Reply is
  // a `github_webhook_config` reflecting the cleared state.
  clearGithubWebhookSecret: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ githubWebhookConfigLoading: true });
      wsSend(socket, { type: 'github_webhook_clear_secret' });
      return true;
    }
    return false;
  },

  // #6691 (S-3): request the orchestration runs-list snapshot for the Runs tab.
  // Mirrors requestRepoEvents — wire-or-nothing (loading flips only when the
  // socket is OPEN).
  requestOrchestrationRuns: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ orchestrationRunsLoading: true });
      wsSend(socket, { type: 'orchestration_runs_request' });
      return true;
    }
    return false;
  },

  // #6691 (S-3): request one run's full detail snapshot. Also the resync path
  // when a delta seq gap marks the held detail stale. Clears the run's stale
  // flag/error on dispatch so the panel shows a clean loading state.
  requestOrchestrationRunDetail: (runId: string): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const loading = new Set(get().orchestrationRunDetailLoading);
      loading.add(runId);
      // NOTE: the stale flag is NOT cleared here — it marks a seq gap and must
      // persist (visible as "resyncing…") until a VALID snapshot lands (the
      // snapshot handler clears it). A previous error IS cleared: this is a
      // fresh attempt.
      const errors = { ...get().orchestrationRunDetailErrors };
      delete errors[runId];
      set({ orchestrationRunDetailLoading: loading, orchestrationRunDetailErrors: errors });
      // requestId encodes the target run so the degraded `run: null` reply can
      // be routed back to the right per-run error/loading slots.
      wsSend(socket, { type: 'orchestration_run_detail_request', runId, requestId: `detail:${runId}` });
      return true;
    }
    return false;
  },

  // #6691 (S-3): select a run in the Runs tab.
  selectRun: (runId: string | null): void => {
    set({ selectedRunId: runId });
  },

  // #6691 (S-3c): the mutating orchestration actions. All wire-or-nothing —
  // the pending entry is written ONLY after wsSend genuinely puts the message on
  // the wire (never queued offline), keyed by the requestId the server echoes on
  // the orchestration_action_ack / ORCHESTRATION_ACTION_FAILED session_error.
  startOrchestrationRun: (opts: {
    preset?: string; epicPrompt?: string; cwd: string; title?: string;
    budgetUsd?: number; autoApprovePlan?: boolean;
    roles?: Record<string, { provider: string; model: string }>;
  }): string | null => {
    const { socket } = get();
    if (!opts.cwd || (!opts.preset && !opts.epicPrompt)) return null;
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    const requestId = `orch-start-${nextMessageId()}`;
    const msg: Record<string, unknown> = { type: 'orchestration_run_start', cwd: opts.cwd, requestId };
    if (opts.preset) msg.preset = opts.preset;
    if (opts.epicPrompt) msg.epicPrompt = opts.epicPrompt;
    if (opts.title) msg.title = opts.title;
    // the wire schema is z.number().positive().finite() — only forward a real cap
    if (typeof opts.budgetUsd === 'number' && Number.isFinite(opts.budgetUsd) && opts.budgetUsd > 0) msg.budgetUsd = opts.budgetUsd;
    if (typeof opts.autoApprovePlan === 'boolean') msg.autoApprovePlan = opts.autoApprovePlan;
    if (opts.roles && Object.keys(opts.roles).length > 0) msg.roles = opts.roles;
    if (!wsSend(socket, msg)) return null;
    set({ orchestrationPendingActions: { ...get().orchestrationPendingActions, [requestId]: { kind: 'start', runId: '', at: Date.now() } } });
    return requestId;
  },

  sendOrchestrationGateResponse: (runId: string, gateId: string, decision: 'approve' | 'reject' | 'revise' | 'skip', note?: string, budgetUsd?: number): string | null => {
    const { socket } = get();
    if (!runId || !gateId) return null;
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    const requestId = `orch-gate-${nextMessageId()}`;
    const msg: Record<string, unknown> = { type: 'orchestration_gate_response', runId, gateId, decision, requestId };
    if (note) msg.note = note;
    // wire schema is z.number().positive().finite() — only forward a real cap
    if (typeof budgetUsd === 'number' && Number.isFinite(budgetUsd) && budgetUsd > 0) msg.budgetUsd = budgetUsd;
    if (!wsSend(socket, msg)) return null;
    set({ orchestrationPendingActions: { ...get().orchestrationPendingActions, [requestId]: { kind: 'gate_response', runId, gateId, at: Date.now() } } });
    return requestId;
  },

  sendOrchestrationRunAction: (runId: string, action: 'cancel'): string | null => {
    const { socket } = get();
    if (!runId) return null;
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    const requestId = `orch-action-${nextMessageId()}`;
    if (!wsSend(socket, { type: 'orchestration_run_action', runId, action, requestId })) return null;
    set({ orchestrationPendingActions: { ...get().orchestrationPendingActions, [requestId]: { kind: action, runId, at: Date.now() } } });
    return requestId;
  },

  // #6871: request the scheduled-tasks snapshot. `scheduledTasksLoading` is set
  // only AFTER wsSend confirms the request went on the wire — setting it first
  // would leave a permanent spinner on a closed/failed socket (#6308/#6309).
  //
  // #6871 review (S1): the read now carries a `requestId`. Without one the
  // server's refusal echoed `requestId: null`, the `session_error` branch (which
  // requires a string) took no action, and `scheduledTasksLoading` was never
  // cleared — Refresh stayed disabled reading "Refreshing…" forever with no
  // error shown, on the very surface whose contract says a button that spins
  // forever is its own kind of dishonest status. The watchdog is the backstop
  // for a reply that never arrives at all.
  requestScheduledTasks: (): boolean => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `sched-read-${nextMessageId()}`;
    if (!wsSend(socket, { type: 'scheduled_tasks_request', requestId })) return false;
    set({ scheduledTasksLoading: true, scheduledTasksError: null });
    armSchedulerRequest(requestId, (reason) => {
      set({ scheduledTasksLoading: false, scheduledTasksError: reason });
    });
    return true;
  },

  selectScheduledTask: (taskId: string | null): void => {
    set({ selectedScheduledTaskId: taskId });
  },

  // #6871: one entry point for all five mutations, mirroring the server's single
  // strict-primary-gated handler. Wire-or-nothing: the pending entry is written
  // only after a confirmed send, so a mutation that never left the browser is
  // never rendered as in-flight.
  sendScheduledTaskAction: (
    action: 'create' | 'update' | 'pause' | 'resume' | 'delete' | 'discard_unreadable',
    opts: { taskId?: string; task?: ScheduledTaskInput; handle?: string } = {},
  ): string | null => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    const taskId = opts.taskId ?? null;
    // #7079: a stored entry the loader refused is named by the opaque handle the
    // snapshot carried, never by an id (its own may be absent or over the wire
    // cap). The cap mirrors ScheduledTaskActionSchema.handle — an over-cap frame
    // would come back as an INVALID_MESSAGE carrying no requestId.
    const handle = opts.handle ?? null;
    if (action === 'discard_unreadable') {
      if (!handle || handle.length > 64) return null;
    } else if (action !== 'create' && !taskId) {
      // Guard the same pairings the server enforces, so an incomplete request is
      // not put on the wire just to come back as an error.
      return null;
    }
    if ((action === 'create' || action === 'update') && !opts.task) return null;
    const requestId = `sched-action-${nextMessageId()}`;
    const payload: Record<string, unknown> = { type: 'scheduled_task_action', action, requestId };
    if (action === 'discard_unreadable') payload.handle = handle;
    else if (taskId) payload.taskId = taskId;
    if (opts.task) payload.task = opts.task;
    if (!wsSend(socket, payload)) return null;
    set({
      scheduledTaskPendingActions: {
        ...get().scheduledTaskPendingActions,
        [requestId]: { kind: action, taskId, at: Date.now() },
      },
    });
    // #6871 review: bound the mutation too. A rejection frame carrying no
    // requestId (an over-cap INVALID_MESSAGE, a rate_limit, a drain-drop) can
    // never release this entry by correlation, and the form's submit button was
    // left reading "Saving…" indefinitely.
    armSchedulerRequest(requestId, (reason) => releaseScheduledTaskRequest(set, get, requestId, reason));
    return requestId;
  },

  // #6871: flip the PERSISTED gate. Tracked in the same pending map so the
  // toggle disables while in flight; the reply snapshot carries
  // `scheduler.restartRequired`, which the panel surfaces rather than implying
  // the running daemon changed behaviour.
  setSchedulerEnabled: (enabled: boolean): string | null => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    const requestId = `sched-gate-${nextMessageId()}`;
    if (!wsSend(socket, { type: 'set_scheduler_enabled', enabled, requestId })) return null;
    set({
      scheduledTaskPendingActions: {
        ...get().scheduledTaskPendingActions,
        [requestId]: { kind: enabled ? 'enable-gate' : 'disable-gate', taskId: null, at: Date.now() },
      },
    });
    // Same bound as the CRUD mutations — an unreleased gate entry leaves
    // Enable/Disable permanently disabled reading "Saving…".
    armSchedulerRequest(requestId, (reason) => releaseScheduledTaskRequest(set, get, requestId, reason));
    return requestId;
  },

  sendOrchestrationRunAnnotate: (runId: string, opts: { baselineSessionId?: string; verdictQuality?: string }): string | null => {
    const { socket } = get();
    if (!runId || (!opts.baselineSessionId && opts.verdictQuality === undefined)) return null;
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    const requestId = `orch-annotate-${nextMessageId()}`;
    const msg: Record<string, unknown> = { type: 'orchestration_run_annotate', runId, requestId };
    if (opts.baselineSessionId) msg.baselineSessionId = opts.baselineSessionId;
    if (opts.verdictQuality !== undefined) msg.verdictQuality = opts.verdictQuality;
    if (!wsSend(socket, msg)) return null;
    set({ orchestrationPendingActions: { ...get().orchestrationPendingActions, [requestId]: { kind: 'annotate', runId, at: Date.now() } } });
    return requestId;
  },

  // #6543 (IDE P3 feature B): pull the full redacted tool input for a pending
  // permission so the prompt can render a per-hunk pre-write diff. The reply is a
  // single `permission_input` handled into `permissionInputs[requestId]`. Returns
  // whether the request went on the wire (false = socket closed).
  requestPermissionInput: (requestId: string): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'get_permission_input', requestId });
      return true;
    }
    return false;
  },

  // #5553 — per-repo session preset surface. Each dispatches the matching
  // host-authority message; the server replies with a `session_preset_snapshot`
  // that lands in `sessionPresetSnapshots[cwd]`. Returns whether the message
  // went on the wire (false = socket closed).
  requestSessionPreset: (cwd: string): boolean => {
    const { socket } = get();
    if (!cwd || !isFolderPathWithinLimit(cwd) || !socket || socket.readyState !== WebSocket.OPEN) return false;
    wsSend(socket, { type: 'session_preset_get', cwd });
    return true;
  },
  setSessionPresetOverride: (cwd, preset): boolean => {
    const { socket } = get();
    if (!cwd || !socket || socket.readyState !== WebSocket.OPEN) return false;
    wsSend(socket, { type: 'session_preset_set', cwd, preset });
    return true;
  },
  approveSessionPreset: (cwd: string): boolean => {
    const { socket } = get();
    if (!cwd || !socket || socket.readyState !== WebSocket.OPEN) return false;
    wsSend(socket, { type: 'session_preset_approve', cwd });
    return true;
  },
  revokeSessionPreset: (cwd: string): boolean => {
    const { socket } = get();
    if (!cwd || !socket || socket.readyState !== WebSocket.OPEN) return false;
    wsSend(socket, { type: 'session_preset_revoke', cwd });
    return true;
  },
  takePendingServerSeed: (sessionId: string): string | null => {
    const map = get().pendingServerSeed;
    const seed = map[sessionId];
    if (typeof seed !== 'string' || seed.length === 0) return null;
    const next = { ...map };
    delete next[sessionId];
    set({ pendingServerSeed: next });
    return seed;
  },

  // #5510 (epic #5509): approve a pending pair request. Sends `pair_approve`
  // and optimistically drops the request from the local queue (the server also
  // retracts it via `pair_resolved` to every host surface). Returns false when
  // the socket is closed (the banner stays so the operator can retry once
  // reconnected). The verify code is never sent — the operator already compared
  // it out-of-band; only `requestId` travels.
  approvePairRequest: (requestId: string): boolean => {
    const { socket } = get();
    if (!requestId || !socket || socket.readyState !== WebSocket.OPEN) return false;
    wsSend(socket, { type: 'pair_approve', requestId });
    set((s) => ({ pendingPairRequests: s.pendingPairRequests.filter((p) => p.requestId !== requestId) }));
    return true;
  },

  // #5510: deny a pending pair request. Same optimistic-drop + wire-result
  // contract as approvePairRequest.
  denyPairRequest: (requestId: string): boolean => {
    const { socket } = get();
    if (!requestId || !socket || socket.readyState !== WebSocket.OPEN) return false;
    wsSend(socket, { type: 'pair_deny', requestId });
    set((s) => ({ pendingPairRequests: s.pendingPairRequests.filter((p) => p.requestId !== requestId) }));
    return true;
  },

  // #8331: ask the daemon to apply (restart-now) or hold off (postpone) the queued
  // update. The server decides authority and idleness; this only sends and tracks
  // the request. `confirmBusy` comes from the confirm dialog, never the banner.
  // A watchdog releases the buttons if the daemon never answers, so a dropped reply
  // cannot leave them disabled for the life of the page.
  requestDaemonUpdateAction: (action, target, opts): boolean => {
    const { socket, daemonUpdateAction } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || daemonUpdateAction) return false;
    const requestId = `daemon-update-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const msg: Record<string, unknown> = { type: 'daemon_update_action', action, target, requestId };
    if (opts?.confirmBusy === true) msg.confirmBusy = true;
    wsSend(socket, msg);
    set({ daemonUpdateAction: { requestId, action, target }, daemonUpdateError: null });
    armDaemonUpdateWatchdog(DAEMON_UPDATE_ACTION_TIMEOUT_MS, () => {
      if (get().daemonUpdateAction?.requestId === requestId) {
        set({ daemonUpdateAction: null, daemonUpdateError: 'The daemon did not answer. Check the connection and try again.' });
      }
    });
    return true;
  },
  cancelDaemonUpdateConfirm: (): void => {
    set({ daemonUpdateConfirm: null });
  },
  clearDaemonUpdateError: (): void => {
    set({ daemonUpdateError: null });
  },

  // #5513: clear the approval-gated redemption signal once the UI has consumed
  // it (opened the request-pair panel) so it doesn't re-trigger.
  clearPendingApprovalPairHost: (): void => {
    set({ pendingApprovalPairHost: null });
  },

  // #5253: request a self-hosted runner survey. Mirrors requestHostStatus —
  // flips runnerStatusLoading and sends a runner_status_request; the reply is a
  // single runner_status_snapshot handled into runnerStatus. Returns false (and
  // does NOT set loading) when the socket is closed.
  requestRunnerStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ runnerStatusLoading: true });
      wsSend(socket, { type: 'runner_status_request' });
      return true;
    }
    return false;
  },

  // #6133 (epic #5530): request a containers & environments survey. Mirrors
  // requestRunnerStatus — flips containersStatusLoading and sends a
  // containers_status_request; the reply is a single containers_status_snapshot
  // handled into containersStatus. Returns false (and does NOT set loading) when
  // the socket is closed.
  requestContainersStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ containersStatusLoading: true });
      wsSend(socket, { type: 'containers_status_request' });
      return true;
    }
    return false;
  },

  // #6139 (epic #5530): request a per-repo runtime config survey. Mirrors
  // requestContainersStatus — flips repoRuntimeConfigLoading and sends a
  // repo_runtime_config_request; the reply is a single
  // repo_runtime_config_snapshot handled into repoRuntimeConfig. Returns false
  // (and does NOT set loading) when the socket is closed.
  requestRepoRuntimeConfig: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ repoRuntimeConfigLoading: true });
      wsSend(socket, { type: 'repo_runtime_config_request' });
      return true;
    }
    return false;
  },

  // #6135 (epic #5530): request a BYOK pool survey. Mirrors
  // requestContainersStatus — flips byokPoolStatusLoading and sends a
  // byok_pool_status_request; the reply is a single byok_pool_status_snapshot
  // handled into byokPoolStatus. Returns false (and does NOT set loading) when
  // the socket is closed.
  // #7625: the failed-restore roster. Same survey shape as
  // requestByokPoolStatus — flip the loading flag, send, let the reply clear it.
  requestFailedRestores: (): boolean => {
    const { socket, failedRestoresRetryAt } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || Date.now() < failedRestoresRetryAt) {
      set({ failedRestoresLoading: false });
      return false;
    }
    set({ failedRestoresLoading: true });
    if (!wsSend(socket, { type: 'list_failed_restores' })) {
      set({ failedRestoresLoading: false });
      return false;
    }
    return true;
  },

  sendFailedRestoreNewThread: (sessionId, failureId, includeTranscript): boolean => {
    const { socket, serverCapabilities, failedRestoreNewThreadPending } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || serverCapabilities.failedRestoreNewThreadV1 !== true || failedRestoreNewThreadPending) return false;
    const requestId = `failed-restore-new-thread-${nextMessageId()}`;
    set({ failedRestoreNewThreadPending: { sessionId, failureId, requestId }, failedRestoreNewThreadResult: null });
    if (!wsSend(socket, { type: 'failed_restore_new_thread', sessionId, failureId, includeTranscript, requestId })) {
      set({ failedRestoreNewThreadPending: null, failedRestoreNewThreadResult: { sourceSessionId: sessionId, ok: false, message: 'Could not send the new-thread request. Check the connection and try again.' } });
      return false;
    }
    return true;
  },

  // Serialize recovery actions and batch generation-scoped acknowledgements.
  sendFailedRestoreAction: (action, target, totals): boolean => {
    const { socket, serverCapabilities, failedRestoreActionPending, failedRestoreActionAmbiguous } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || serverCapabilities.failedRestoreActions !== true || failedRestoreActionPending || failedRestoreActionAmbiguous) return false;
    const targets = 'targets' in target ? target.targets : undefined;
    if (targets && (!targets.length || action !== 'acknowledge')) return false;
    const batch = targets ? { targets: targets.slice(0, 200) } : target;
    const requestId = `failed-restore-${nextMessageId()}`;
    set({ failedRestoreActionPending: { action, sessionId: 'sessionId' in target ? target.sessionId : undefined, all: 'all' in target ? target.all : undefined, requestId, targets: targets?.slice(0, 200), remainingTargets: targets?.slice(200), totals }, ...(totals ? {} : { failedRestoreActionResult: null }) });
    if (!wsSend(socket, { type: 'failed_restore_action', action, ...batch, requestId })) {
      set({ failedRestoreActionPending: null });
      get().requestFailedRestores();
      return false;
    }
    return true;
  },

  // #7625: retry one parked failed restore; clear its previous inline result.
  sendRetryFailedRestore: (sessionId: string): boolean => {
    const { socket } = get();
    if (!sessionId) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const pending = new Set(get().retryingRestoreIds);
    pending.add(sessionId);
    const results = { ...get().retryRestoreResults };
    delete results[sessionId];
    set({ retryingRestoreIds: pending, retryRestoreResults: results });
    wsSend(socket, { type: 'retry_failed_restore', sessionId });
    return true;
  },

  // #8860: read-only history of a parked failed restore, 50 entries a page.
  // The view's presence in `failedRestoreHistories` IS its open state. The
  // request rule (one page in flight per id; offset from entries.length) is the
  // shared `beginHistoryRequest`, also used by the archive path below.
  requestFailedRestoreHistory: (sessionId: string, more = false): boolean => {
    const { socket } = get();
    if (!sessionId) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const begun = beginHistoryRequest(get().failedRestoreHistories ?? {}, sessionId, more);
    if (!begun) return false;
    set({ failedRestoreHistories: begun.views });
    wsSend(socket, { type: 'get_failed_restore_history', sessionId, offset: begun.offset, limit: HISTORY_PAGE_SIZE });
    return true;
  },

  closeFailedRestoreHistory: (sessionId: string): void => {
    const views = { ...(get().failedRestoreHistories ?? {}) };
    if (!(sessionId in views)) return;
    delete views[sessionId];
    set({ failedRestoreHistories: views });
  },

  // Provider-neutral session archive. Same survey shape as requestFailedRestores.
  requestArchivedSessions: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ archivedSessionsLoading: true });
      wsSend(socket, { type: 'list_archived_sessions' });
      return true;
    }
    return false;
  },

  requestArchivedSessionHistory: (archiveId: string, more = false): boolean => {
    const { socket } = get();
    if (!archiveId) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const begun = beginHistoryRequest(get().archivedSessionHistories ?? {}, archiveId, more);
    if (!begun) return false;
    set({ archivedSessionHistories: begun.views });
    wsSend(socket, { type: 'get_archived_session_history', archiveId, offset: begun.offset, limit: HISTORY_PAGE_SIZE });
    return true;
  },

  closeArchivedSessionHistory: (archiveId: string): void => {
    const views = { ...(get().archivedSessionHistories ?? {}) };
    if (!(archiveId in views)) return;
    delete views[archiveId];
    set({ archivedSessionHistories: views });
  },

  // Delete one record. Marks it pending and drops the previous error so a stale
  // failure cannot sit next to the attempt now in flight. A second delete of the
  // same id while one is pending is refused (nothing is sent twice).
  deleteArchivedSession: (archiveId: string): boolean => {
    const { socket } = get();
    if (!archiveId) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (get().deletingArchiveIds.has(archiveId)) return false;
    const pending = new Set(get().deletingArchiveIds);
    pending.add(archiveId);
    set({ deletingArchiveIds: pending, archiveDeleteError: null });
    wsSend(socket, { type: 'delete_archived_session', archiveId });
    return true;
  },

  // #8866. Marks the record pending and drops its previous outcome so a stale
  // result cannot sit beside the attempt now in flight. A second restore of the
  // same record while one is pending is refused (nothing is sent twice).
  restoreArchivedSession: (archiveId: string, mode: 'native' | 'new_thread'): boolean => {
    const { socket } = get();
    if (!archiveId) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (get().restoringArchiveIds.has(archiveId)) return false;
    if (!wsSend(socket, { type: 'restore_archived_session', archiveId, mode })) return false;
    const pending = new Set(get().restoringArchiveIds);
    pending.add(archiveId);
    const results = { ...get().archiveRestoreResults };
    delete results[archiveId];
    set({ restoringArchiveIds: pending, archiveRestoreResults: results });
    return true;
  },

  dismissArchiveRestoreResult: (archiveId: string): void => {
    const results = get().archiveRestoreResults ?? {};
    if (!(archiveId in results)) return;
    const next = { ...results };
    delete next[archiveId];
    set({ archiveRestoreResults: next });
  },

  deleteAllArchivedSessions: (): boolean => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    if (get().deletingAllArchives) return false;
    set({ deletingAllArchives: true, archiveDeleteError: null });
    wsSend(socket, { type: 'delete_archived_session', all: true });
    return true;
  },

  // Dashboard Settings → Session archive (#8869). Always sends the WHOLE policy
  // (the server requires all four fields). `purge` is the explicit "turn off and
  // also delete all archives" choice. Returns the requestId, or null (nothing
  // sent, no state change) when the socket is closed or a save is in flight.
  setSessionArchivePolicy: (policy: ArchivePolicy, opts: { purge?: boolean } = {}): string | null => {
    const { socket } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return null;
    if (get().sessionArchivePolicySaving) return null;
    const requestId = `archive-policy-${nextMessageId()}`;
    const msg: Record<string, unknown> = {
      type: 'set_session_archive_policy',
      enabled: policy.enabled,
      maxEntries: policy.maxEntries,
      maxAgeDays: policy.maxAgeDays,
      maxMegabytes: policy.maxMegabytes,
      requestId,
    };
    if (opts.purge === true) msg.purge = true;
    if (!wsSend(socket, msg)) return null;
    set({ sessionArchivePolicySaving: true, sessionArchivePolicyError: null });
    return requestId;
  },

  // Per-folder trust for project settings. The message names only the session:
  // the daemon resolves the folder from its own record and answers with
  // `folder_trust_result` (and a fresh `folder_trust_state`).
  trustFolder: (sessionId: string, digest?: string, options?: FolderTrustRequestOptions): boolean => sendFolderTrust(get, set, 'trust_folder', sessionId, digest, options),
  untrustFolder: (sessionId: string, scope?: 'copy' | 'main'): boolean =>
    sendFolderTrust(get, set, 'untrust_folder', sessionId, undefined, scope ? { scope, ...(scope === 'main' ? { target: 'main' as const } : {}) } : {}),

  requestByokPoolStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ byokPoolStatusLoading: true });
      wsSend(socket, { type: 'byok_pool_status_request' });
      return true;
    }
    return false;
  },

  // #6140 (epic #5530): request a host prune survey. Mirrors
  // requestByokPoolStatus — flips hostPruneStatusLoading and sends a
  // host_prune_status_request; the reply is a single host_prune_status_snapshot
  // handled into hostPruneStatus. Returns false (no loading) when the socket is
  // closed.
  requestHostPruneStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ hostPruneStatusLoading: true });
      wsSend(socket, { type: 'host_prune_status_request' });
      return true;
    }
    return false;
  },

  // #6136 (epic #5530): request an iOS simulator survey. Mirrors
  // requestHostPruneStatus — flips simulatorStatusLoading and sends a
  // simulator_status_request; the reply is a single simulator_status_snapshot
  // handled into simulatorStatus. Returns false (no loading) when the socket is
  // closed.
  requestSimulatorStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ simulatorStatusLoading: true });
      wsSend(socket, { type: 'simulator_status_request' });
      return true;
    }
    return false;
  },

  // #6137 (epic #5530): request an Android emulator survey. Mirrors
  // requestSimulatorStatus — flips emulatorStatusLoading and sends an
  // emulator_status_request; the reply is a single emulator_status_snapshot
  // handled into emulatorStatus. Returns false (no loading) when the socket is
  // closed.
  requestEmulatorStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ emulatorStatusLoading: true });
      wsSend(socket, { type: 'emulator_status_request' });
      return true;
    }
    return false;
  },

  // #6138 (epic #5530): request a WSL2 distro survey. Mirrors
  // requestEmulatorStatus — flips wslStatusLoading and sends a
  // wsl_status_request; the reply is a single wsl_status_snapshot handled into
  // wslStatus. Returns false (and does NOT set loading) when the socket is
  // closed.
  requestWslStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ wslStatusLoading: true });
      wsSend(socket, { type: 'wsl_status_request' });
      return true;
    }
    return false;
  },

  // #5499 (epic #5498): request an Integrations survey. Mirrors
  // requestRunnerStatus — flips integrationStatusLoading and sends an
  // integration_status_request; the reply is a single
  // integration_status_snapshot handled into integrationStatus. Returns false
  // (and does NOT set loading) when the socket is closed.
  requestIntegrationStatus: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ integrationStatusLoading: true });
      wsSend(socket, { type: 'integration_status_request' });
      return true;
    }
    return false;
  },

  // #5554 (epic #5159): request a Skills inventory survey. Mirrors
  // requestIntegrationStatus — flips skillsInventoryLoading and sends a
  // skills_inventory_request; the reply is a single skills_inventory_snapshot
  // handled into skillsInventory. Returns false (and does NOT set loading) when
  // the socket is closed.
  requestSkillsInventory: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ skillsInventoryLoading: true });
      wsSend(socket, { type: 'skills_inventory_request' });
      return true;
    }
    return false;
  },

  // #5500 (epic #5498): run the repo-memory Reindex action for one surveyed
  // repo. Clones the sendCancelActivity contract (#5277): tag the request
  // with an opaque requestId the server echoes on the integration_action_ack
  // / INTEGRATION_ACTION_FAILED session_error, and mark the repo pending
  // ONLY when the request is genuinely on the wire — reindex is deliberately
  // NOT queued offline (a reindex that drains seconds later would strand the
  // row "Reindexing…" with no ack ever arriving). The repo's previous inline
  // result is dropped so a stale "✓" can't sit next to the pending state.
  sendRepoMemoryReindex: (repoPath: string): boolean => {
    const { socket } = get();
    if (!repoPath || !socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `reindex-${nextMessageId()}`;
    const pending = new Set(get().reindexingRepoPaths);
    pending.add(repoPath);
    const results = { ...get().reindexResults };
    delete results[repoPath];
    set({ reindexingRepoPaths: pending, reindexResults: results });
    wsSend(socket, { type: 'integration_action', action: 'repo_memory_reindex', repoPath, requestId });
    return true;
  },

  // #5502 (epic #5498): re-run a FAILED repo-relay run for one surveyed repo.
  // Same contract as sendRepoMemoryReindex: pending state flips ONLY when the
  // message is genuinely on the wire (never queued offline — a re-run that
  // drains seconds later would strand the row "Re-running…" with no ack ever
  // arriving), and the repo's previous inline result is dropped so a stale
  // outcome can't sit next to the pending state. The runId is the databaseId
  // the snapshot surfaced; the server re-validates it before any exec.
  sendRepoRelayRerun: (repoPath: string, runId: number): boolean => {
    const { socket } = get();
    if (!repoPath || !Number.isInteger(runId) || runId < 0) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `relay-rerun-${nextMessageId()}`;
    const pending = new Set(get().relayRerunningRepoPaths);
    pending.add(repoPath);
    const results = { ...get().relayRerunResults };
    delete results[repoPath];
    set({ relayRerunningRepoPaths: pending, relayRerunResults: results });
    wsSend(socket, { type: 'integration_action', action: 'repo_relay_rerun', repoPath, runId, requestId });
    return true;
  },

  // #6134 (epic #5530): run a container lifecycle action (stop / restart /
  // destroy) for one surveyed environment. Same wire-or-nothing contract as
  // sendRepoMemoryReindex: tag the request with an opaque requestId the server
  // echoes on the `containers_action_ack` / CONTAINER_ACTION_FAILED
  // session_error, and mark the environment pending ONLY when the request is
  // genuinely on the wire — never queued offline (an action that drains
  // seconds later would strand the row mid-action with no ack arriving). The
  // environmentId is the survey's own id; the server re-validates it against
  // the live EnvironmentManager set before any exec. The row's previous inline
  // result is dropped so a stale outcome can't sit next to the pending state.
  // Destroy confirmation lives in the UI — this just sends.
  // #7568: `force` (destroy only) cascades — tear the live sessions down first,
  // then destroy the environment (the #7562 server policy). Only the Containers
  // row's live-session escalation sets it; the plain destroy sends NO `force`
  // field, so the initial destroy still hits the refusal and the operator makes
  // an explicit choice.
  sendContainersAction: (environmentId: string, action: 'stop' | 'restart' | 'destroy', force = false): boolean => {
    const { socket } = get();
    if (!environmentId) return false;
    if (action !== 'stop' && action !== 'restart' && action !== 'destroy') return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `container-action-${nextMessageId()}`;
    const pending = new Set(get().containerActioningIds);
    pending.add(environmentId);
    const results = { ...get().containerActionResults };
    delete results[environmentId];
    set({ containerActioningIds: pending, containerActionResults: results });
    const msg: Record<string, unknown> = { type: 'containers_action', action, environmentId, requestId };
    if (force && action === 'destroy') msg.force = true;
    wsSend(socket, msg);
    return true;
  },

  // #6135 slice 3 (epic #5530): run a BYOK pool mutating action. The pool is a
  // single process-wide singleton, so the target id keys the pending/result
  // state: 'drain' (pool-wide), 'recycle:<key>' (one bucket), 'resize'
  // (pool-wide). Same wire-or-nothing contract as sendContainersAction — tag the
  // request with a requestId the server echoes on the byok_pool_action_ack /
  // BYOK_POOL_ACTION_FAILED session_error, and mark the target pending ONLY when
  // the message is genuinely on the wire (never queued offline). For recycle the
  // bucket key is required and is the survey's own key — the server re-validates
  // it against the live pool's inspect() before any exec. For resize the caps are
  // passed through and the server clamps them to the configured ceiling. The
  // target's previous inline result is dropped so a stale outcome can't sit next
  // to the pending state. Drain/recycle confirmation lives in the UI.
  sendByokPoolAction: (
    action: 'drain' | 'recycle' | 'resize',
    opts?: { key?: string; maxPerKey?: number; maxTotal?: number },
  ): boolean => {
    const { socket } = get();
    if (action !== 'drain' && action !== 'recycle' && action !== 'resize') return false;
    if (action === 'recycle' && !opts?.key) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const targetId = action === 'recycle' ? `recycle:${opts!.key}` : action;
    const requestId = `byok-pool-action-${nextMessageId()}`;
    const pending = new Set(get().byokPoolActioningIds);
    pending.add(targetId);
    const results = { ...get().byokPoolActionResults };
    delete results[targetId];
    set({ byokPoolActioningIds: pending, byokPoolActionResults: results });
    const msg: Record<string, unknown> = { type: 'byok_pool_action', action, requestId };
    if (action === 'recycle') msg.key = opts!.key;
    if (action === 'resize') {
      if (typeof opts?.maxPerKey === 'number') msg.maxPerKey = opts.maxPerKey;
      if (typeof opts?.maxTotal === 'number') msg.maxTotal = opts.maxTotal;
    }
    wsSend(socket, msg);
    return true;
  },

  // #6140 slice 2 (epic #5530): run a host prune for one `kind`
  // (containers/images/all). The pending/result state is keyed by the kind. Same
  // wire-or-nothing contract as the sibling actions: tag with a requestId the
  // server echoes on the host_prune_action_ack / HOST_PRUNE_ACTION_FAILED
  // session_error, and mark the kind pending ONLY when the message is genuinely
  // on the wire. The server takes no target list — it re-surveys the chroxy-scoped
  // orphan set and removes only those ids. The kind's previous result is dropped
  // so a stale outcome can't sit beside the pending state. Confirmation lives in
  // the UI.
  sendHostPruneAction: (kind: 'containers' | 'images' | 'all'): boolean => {
    const { socket } = get();
    if (kind !== 'containers' && kind !== 'images' && kind !== 'all') return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `host-prune-action-${nextMessageId()}`;
    const pending = new Set(get().hostPruneActioningIds);
    pending.add(kind);
    const results = { ...get().hostPruneActionResults };
    delete results[kind];
    set({ hostPruneActioningIds: pending, hostPruneActionResults: results });
    wsSend(socket, { type: 'host_prune_action', kind, requestId });
    return true;
  },

  // #6136 slice 3 (epic #5530): boot / shut down an iOS simulator. The
  // pending/result state is keyed by the device `udid`. Same wire-or-nothing
  // contract as the sibling actions: tag with a requestId the server echoes on
  // the simulator_action_ack / SIMULATOR_ACTION_FAILED session_error, and mark
  // the udid pending ONLY when the message is genuinely on the wire. The server
  // re-surveys + re-validates the udid (lookup key, never a trusted target) and
  // state-gates the action. The udid's previous result is dropped so a stale
  // outcome can't sit beside the pending state. Non-destructive → no confirm.
  sendSimulatorAction: (action: 'boot' | 'shutdown', udid: string): boolean => {
    const { socket } = get();
    if (action !== 'boot' && action !== 'shutdown') return false;
    if (!udid) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `simulator-action-${nextMessageId()}`;
    const pending = new Set(get().simulatorActioningIds);
    pending.add(udid);
    const results = { ...get().simulatorActionResults };
    delete results[udid];
    set({ simulatorActioningIds: pending, simulatorActionResults: results });
    wsSend(socket, { type: 'simulator_action', action, udid, requestId });
    return true;
  },

  // #6137 (epic #5530): boot an AVD / kill a running Android emulator. The
  // pending/result state is keyed by the target (avd for boot, serial for kill).
  // Same wire-or-nothing contract as the sibling actions. Non-destructive → no
  // confirm. The server re-surveys + re-validates the target and state-gates it.
  sendEmulatorAction: (action: 'boot' | 'kill', opts: { avd?: string; serial?: string; headless?: boolean }): boolean => {
    const { socket } = get();
    if (action !== 'boot' && action !== 'kill') return false;
    const targetId = action === 'boot' ? opts?.avd : opts?.serial;
    if (!targetId) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `emulator-action-${nextMessageId()}`;
    const pending = new Set(get().emulatorActioningIds);
    pending.add(targetId);
    const results = { ...get().emulatorActionResults };
    delete results[targetId];
    set({ emulatorActioningIds: pending, emulatorActionResults: results });
    const msg: Record<string, unknown> = { type: 'emulator_action', action, requestId };
    if (action === 'boot') {
      msg.avd = opts.avd;
      if (opts.headless) msg.headless = true;
    } else {
      msg.serial = opts.serial;
    }
    wsSend(socket, msg);
    return true;
  },

  // #6138 (epic #5530): start / terminate a WSL2 distro. The pending/result
  // state is keyed by the distro name. Same wire-or-nothing contract as the
  // sibling actions. Non-destructive (no data loss) → no confirm. The server
  // re-surveys + re-validates the distro and state-gates it (start requires
  // Stopped, terminate requires Running).
  sendWslAction: (action: 'start' | 'terminate', distro: string): boolean => {
    const { socket } = get();
    if (action !== 'start' && action !== 'terminate') return false;
    if (!distro) return false;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `wsl-action-${nextMessageId()}`;
    const pending = new Set(get().wslActioningIds);
    pending.add(distro);
    const results = { ...get().wslActionResults };
    delete results[distro];
    set({ wslActioningIds: pending, wslActionResults: results });
    wsSend(socket, { type: 'wsl_action', action, distro, requestId });
    return true;
  },

  // #5547: request a server-side one-shot summary of a session's persisted
  // history. Returns a promise resolved by the `summarize_session_result`
  // handler (or rejected by the SUMMARIZE_FAILED session_error / a disconnect).
  // Not queued offline — if the socket is closed we reject immediately so the
  // caller's UI surfaces an error rather than awaiting a reply that never comes.
  summarizeSession: (sessionId: string): Promise<{ summary: string; truncated: boolean }> => {
    const { socket } = get();
    if (!sessionId || !socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Not connected — cannot summarize this session.'));
    }
    const requestId = `summarize-${nextMessageId()}`;
    return new Promise((resolve, reject) => {
      // #8086 (same class as evaluateDraft, found in the sweep for this issue):
      // attempt the send BEFORE arming the watchdog / pending-map entry. A send
      // that fails the OPEN→CLOSING TOCTOU (wsSend -> false, #6283) has no server
      // round-trip coming, so waiting out the full 5-minute watchdog and then
      // rejecting with a "timed out" message is wrong for something already known
      // to have failed synchronously. A send that THROWS (a serialization bug)
      // is not caught here: nothing has been armed yet, so the throw propagates
      // and the Promise constructor rejects with it.
      if (!wsSend(socket, { type: 'summarize_session', sessionId, requestId })) {
        reject(new Error('Not connected — cannot summarize this session.'));
        return;
      }
      // Watchdog: a one-shot model turn is slow (much longer than the evaluator
      // round-trip), so allow 5min — but never leave the entry pending forever
      // if the server stalls or drops the reply while the socket stays open.
      // cancelSummarizeRequest clears the entry; we reject the promise here.
      const timeoutId = setTimeout(() => {
        cancelSummarizeRequest(requestId);
        reject(new Error('Summary request timed out after 5 minutes.'));
      }, 5 * 60_000);
      registerSummarizeRequest(requestId, { resolve, reject, timeoutId });
    });
  },

  // #4542: notification-prefs round-trip. Requests the current snapshot
  // (on Settings panel open) or patches a single category. The server
  // shallow-merges over the categories map, so a single-key patch never
  // wipes the others.
  //
  // #4559: returns `true` when the WS message was sent, `false` when the
  // socket was closed (no-op). Callers MUST surface an inline error on
  // `false` — pre-#4559, a closed socket silently dropped the patch and
  // the user had no idea why the checkbox refused to stay flipped.
  refreshNotificationPrefs: (): boolean => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'notification_prefs_get' });
      return true;
    }
    return false;
  },

  // #4558: optimistic update. The user's toggle has to feel instant — on
  // a slow cellular → Cloudflare tunnel round-trip the prior server-of-truth
  // behaviour left the checkbox stationary for hundreds of milliseconds
  // until the broadcast landed. We patch `notificationPrefs` locally
  // BEFORE sending the WS message, then rely on the eventual
  // `notification_prefs` broadcast to reconcile — server wins, see the
  // handler in message-handler.ts case 'notification_prefs'.
  //
  // Edge cases:
  //   - notificationPrefs == null  → don't mint a synthetic snapshot. The
  //     UI gates on null and renders the loading hint, so the action only
  //     fires from a checkbox bound to a real snapshot. Still ship the WS
  //     message so the server's reply seeds the snapshot.
  //   - socket closed              → no optimistic patch either. Same
  //     server-of-truth contract as before — without a server to confirm,
  //     a local-only flip would never reconcile and would drift on the
  //     next reconnect snapshot. Return `false` so SettingsPanel can
  //     surface an inline error (#4559).
  setNotificationPrefsCategory: (category: string, enabled: boolean): boolean => {
    const { socket, notificationPrefs } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6310: send first and gate the optimistic mutation on wsSend. On the
      // OPEN→CLOSING TOCTOU window wsSend catches the InvalidStateError and
      // returns false; mutating then returning true would leave a phantom
      // "sent" toggle the server never received (fails closed, no local drift).
      if (!wsSend(socket, {
        type: 'notification_prefs_set',
        prefs: { categories: { [category]: enabled } },
      })) return false;
      if (notificationPrefs) {
        set({
          notificationPrefs: {
            ...notificationPrefs,
            categories: { ...notificationPrefs.categories, [category]: enabled },
          },
        });
      }
      return true;
    }
    return false;
  },

  // #4543: patch a per-device category override. The server's
  // setPrefs (push.js) shallow-merges the inner categories map per device
  // key, so a single-category patch leaves other categories under THIS
  // device — and every OTHER device's entry — untouched. Defensive guards:
  // - empty deviceKey → no-op (we never want a `devices[""]` entry).
  // - socket closed → no-op (the snapshot is the source of truth; we don't
  //   queue, matching `setNotificationPrefsCategory`).
  //
  // #4558: optimistic update — same rationale as setNotificationPrefsCategory.
  // The per-device row's mute checkbox flips immediately; the server's
  // broadcast reconciles. We mirror the server's shallow-merge semantics
  // in the local patch so other devices and other categories under THIS
  // device survive.
  //
  // #4559: returns `true` when sent, `false` for both no-op branches
  // (empty deviceKey OR closed socket). UI surfaces an inline error on
  // `false` for the closed-socket case (the empty-deviceKey branch only
  // fires from defensive paths that already gate on currentDeviceKey).
  setNotificationPrefsDevice: (deviceKey: string, category: string, enabled: boolean): boolean => {
    if (!deviceKey) return false;
    const { socket, notificationPrefs } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6310: gate the optimistic mutation on the send (closing-socket TOCTOU).
      if (!wsSend(socket, {
        type: 'notification_prefs_set',
        prefs: {
          devices: {
            [deviceKey]: { categories: { [category]: enabled } },
          },
        },
      })) return false;
      if (notificationPrefs) {
        const existingDevice = notificationPrefs.devices[deviceKey] ?? {};
        const existingCats = existingDevice.categories ?? {};
        set({
          notificationPrefs: {
            ...notificationPrefs,
            devices: {
              ...notificationPrefs.devices,
              [deviceKey]: {
                ...existingDevice,
                categories: { ...existingCats, [category]: enabled },
              },
            },
          },
        });
      }
      return true;
    }
    return false;
  },

  // #4564: drop an entire per-device entry by sending the null sentinel
  // (`devices: { [deviceKey]: null }`). The server's setPrefs interprets
  // null as "remove this token from the persisted devices map". This is the
  // only way to drain orphan entries left behind when an Expo push token
  // refreshes, the app reinstalls, or a browser tab loses its
  // localStorage device id — without it, the on-disk file grows forever.
  //
  // Defensive guards mirror setNotificationPrefsDevice:
  // - empty deviceKey → no-op (we refuse to ship a `devices[""]` patch).
  // - socket closed   → no-op AND no local mutation. An optimistic delete
  //   on a closed socket would never reconcile and would resurrect on the
  //   next reconnect snapshot, leaving the UI lying to the user.
  //
  // Optimistic local update mirrors setNotificationPrefsDevice: drop the
  // key from the local snapshot immediately so the Settings list row
  // disappears without waiting for the broadcast.
  deleteNotificationPrefsDevice: (deviceKey: string): boolean => {
    if (!deviceKey) return false;
    const { socket, notificationPrefs } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6310: gate the optimistic delete on the send (closing-socket TOCTOU) —
      // an optimistic row removal on a failed send would never reconcile.
      if (!wsSend(socket, {
        type: 'notification_prefs_set',
        prefs: { devices: { [deviceKey]: null } },
      })) return false;
      if (notificationPrefs) {
        const { [deviceKey]: _removed, ...rest } = notificationPrefs.devices;
        void _removed;
        set({
          notificationPrefs: {
            ...notificationPrefs,
            devices: rest,
          },
        });
      }
      return true;
    }
    return false;
  },

  // #4544: global quiet-hours window patch. `null` clears the window;
  // a full window object (start/end/timezone) sets it. The server
  // shallow-merges at the top level, so other fields (categories,
  // bypassCategories, devices) are preserved.
  //
  // #4558: optimistic update — local `quietHours` flips before the
  // broadcast lands so the editor's Save button doesn't visibly lag
  // behind the click.
  //
  // #4559: returns `false` when the socket is closed.
  setNotificationPrefsQuietHours: (window: { start: string; end: string; timezone: string } | null): boolean => {
    const { socket, notificationPrefs } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6310: gate the optimistic mutation on the send (closing-socket TOCTOU).
      if (!wsSend(socket, {
        type: 'notification_prefs_set',
        prefs: { quietHours: window },
      })) return false;
      if (notificationPrefs) {
        set({
          notificationPrefs: { ...notificationPrefs, quietHours: window },
        });
      }
      return true;
    }
    return false;
  },

  // #4544: global bypass-category list. The wire sends the full list as a
  // replacement (not a delta), so an empty array maps to "nothing
  // bypasses, not even errors". UI callers should always send the desired
  // final list — toggling one bypass on/off means re-sending the resulting
  // array.
  //
  // #4558: optimistic update — local `bypassCategories` flips before the
  // broadcast lands so the bypass checkboxes feel snappy.
  //
  // #4559: returns `false` when the socket is closed.
  setNotificationPrefsBypassCategories: (categories: string[]): boolean => {
    const { socket, notificationPrefs } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6310: gate the optimistic mutation on the send (closing-socket TOCTOU).
      if (!wsSend(socket, {
        type: 'notification_prefs_set',
        prefs: { bypassCategories: categories },
      })) return false;
      if (notificationPrefs) {
        set({
          notificationPrefs: { ...notificationPrefs, bypassCategories: categories },
        });
      }
      return true;
    }
    return false;
  },

  getActiveSessionState: () => {
    const { activeSessionId, sessionStates } = get();
    if (activeSessionId && sessionStates[activeSessionId]) {
      return sessionStates[activeSessionId];
    }
    // Fallback: construct from flat state.
    // IMPORTANT: use the module-level EMPTY_* constants (not inline [])
    // so useShallow sees stable references and avoids infinite re-renders.
    return {
      providerRuntimeInfo: null,
      messages: get().messages,
      streamingMessageId: get().streamingMessageId,
      // #6302 — the flat-state fallback has no active session, so no optimistic
      // pending turn owns it.
      pendingClientMessageId: null,
      inputDeliveries: EMPTY_INPUT_DELIVERIES,
      claudeReady: get().claudeReady,
      activeModel: get().activeModel,
      permissionMode: get().permissionMode,
      contextUsage: get().contextUsage,
      contextOccupancy: get().contextOccupancy,
      lastResultCost: get().lastResultCost,
      lastResultDuration: get().lastResultDuration,
      sessionCost: null,
      cumulativeUsage: null,
      costThresholdWarning: null,
      isIdle: true,
      lastClientActivityAt: null,
      health: 'healthy' as const,
      // #4879: parity with the BaseSessionState shape; no Stop has been
      // confirmed in the flat-state fallback (session_stopped only fires
      // for known sessions once session_list has populated sessionStates).
      stoppedAt: null,
      stoppedCode: null,
      // #7603: parity with the BaseSessionState shape. The container-lost
      // banner is driven from a real SessionState (the patch names a
      // sessionId); the flat-state fallback has no session to name.
      containerLostAt: null,
      containerReattachError: null,
      terminalRawBuffer: get().terminalRawBuffer,
      activeAgents: EMPTY_AGENTS,
      // #4308: parity with the BaseSessionState shape; no live tool tracking
      // in flat-state fallback (only populated once a real SessionState lands).
      activeTools: EMPTY_ACTIVE_TOOLS,
      // #4307: parity with the BaseSessionState shape; no live
      // background-shell tracking in the flat-state fallback.
      pendingBackgroundShells: EMPTY_PENDING_BACKGROUND_SHELLS,
      // #5431: parity — transcript-derived tasks only populate real
      // SessionStates (enriched claude_ready resolves a sessionId).
      transcriptBackgroundTasks: EMPTY_TRANSCRIPT_BACKGROUND_TASKS,
      scheduledWakeup: null,
      isPlanPending: false,
      planAllowedPrompts: EMPTY_PROMPTS,
      primaryClientId: null,
      // #5589 / #5281: null until the first session_role for this session
      // arrives (the UI treats null as unclaimed).
      sessionRole: null,
      conversationId: null,
      sessionContext: null,
      // #6791: no statusLine output in the flat-state fallback (only real
      // SessionStates receive statusline_output events).
      statusLine: null,
      mcpServers: EMPTY_MCP_SERVERS,
      devPreviews: EMPTY_DEV_PREVIEWS,
      selectedFilePath: null,
      thinkingLevel: 'default',
      // #3646: always-present, defaulted to `null` (parity with
      // createEmptySessionState).
      pendingEvaluatorClarify: null,
      // #3899: no warning is ever surfaced in the flat-state fallback;
      // inactivity_warning only arrives once SessionStates is populated.
      inactivityWarning: null,
      // #4653: no chroxy intervention is ever surfaced in the flat-state
      // fallback — intervention events are routed by sessionId, which only
      // populates after a session_list snapshot lands.
      interventions: EMPTY_INTERVENTIONS,
      // #5937: no queued message in the flat-state fallback — queue events are
      // routed by sessionId, which only populates after a session_list snapshot.
      queuedMessages: EMPTY_QUEUED_MESSAGES,
    };
  },

  loadSavedConnection: () => {
    const saved = loadConnection();
    if (saved) {
      set({ savedConnection: saved });
    }
    // Load persisted input settings
    try {
      const raw = localStorage.getItem(STORAGE_KEY_INPUT_SETTINGS);
      if (raw) {
        const parsed = JSON.parse(raw);
        // Validated, narrowed merge so a stray key in localStorage can't
        // shoehorn arbitrary state into the store. Each field is checked
        // independently because the persisted blob may pre-date #4785 and
        // not include `voiceInputMode`.
        const next: Partial<InputSettings> = {};
        if (typeof parsed.chatEnterToSend === 'boolean') next.chatEnterToSend = parsed.chatEnterToSend;
        if (typeof parsed.terminalEnterToSend === 'boolean') next.terminalEnterToSend = parsed.terminalEnterToSend;
        // #4853: runtime guard keyed off the same exhaustive
        // `Record<VoiceInputMode, true>` map the dashboard `SettingsPanel`
        // change handler uses (#4825). Replaces the previous hand-written
        // `===` chain that silently dropped any new mode added to the union.
        if (isVoiceInputMode(parsed.voiceInputMode)) {
          next.voiceInputMode = parsed.voiceInputMode;
        }
        if (Object.keys(next).length > 0) {
          set((state) => ({ inputSettings: { ...state.inputSettings, ...next } }));
        }
      }
    } catch {
      // Storage not available or corrupt — use defaults
    }
    // Load persisted session state (view mode, active session, session list)
    try {
      const persisted = loadPersistedState();
      const cachedSessions = loadSessionList();
      const updates: Partial<ReturnType<typeof get>> = {};
      if (persisted.viewMode) updates.viewMode = persisted.viewMode;
      if (persisted.activeSessionId) updates.activeSessionId = persisted.activeSessionId;
      if (cachedSessions.length > 0) updates.sessions = cachedSessions;
      if (Object.keys(updates).length > 0) set(updates);

      // Load cached messages for all sessions (not just active)
      const sessionIds = cachedSessions.map((s) => s.sessionId);
      if (persisted.activeSessionId && !sessionIds.includes(persisted.activeSessionId)) {
        sessionIds.push(persisted.activeSessionId);
      }
      if (sessionIds.length > 0) {
        const allMessages = loadAllSessionMessages(sessionIds);
        const sessionStates: Record<string, ReturnType<typeof createEmptySessionState>> = {};
        for (const [id, messages] of Object.entries(allMessages)) {
          if (messages.length > 0) {
            sessionStates[id] = { ...createEmptySessionState(), messages };
          }
        }
        if (Object.keys(sessionStates).length > 0) {
          set((state) => ({
            sessionStates: { ...state.sessionStates, ...sessionStates },
          }));
        }
      }
    } catch {
      // Persisted state unavailable — use defaults
    }
  },

  clearSavedConnection: () => {
    clearSavedCredentials();
    set({ savedConnection: null });
  },

  // Initial connection uses bounded retries (CONNECT_MAX_RETRIES) climbing the
  // fixed CONNECT_RETRY_DELAYS ladder ([1000,2000,3000,5000,8000]ms).
  // This prevents infinite loops on bad credentials or missing servers.
  // Auto-reconnect (socket.onclose) calls connect() with _retryCount=0, resetting
  // the retry budget — intentional, since established connections should recover
  // aggressively after transient drops (tunnel blips, server restarts, etc.).
  connect: (url: string, token: string, options?: { silent?: boolean; _retryCount?: number; _pairingId?: string; _identityTarget?: ConnectionIdentityTarget; _serverId?: string | null }) => {
    const _retryCount = options?._retryCount ?? 0;
    const silent = options?.silent ?? false;
    // #5281 ③ PR 2 — resolve the pairing id for THIS connect into the closure,
    // consuming the one-shot module global at the top of a fresh connect (NOT on
    // socket open). Consuming here means a pairing connect that never opens
    // (host down) or is superseded by another connect can't leak its armed id
    // into the next, unrelated connect's auth. Retries thread it forward via
    // `_pairingId` so a flaky-but-reachable daemon still pairs.
    const pairingId = _retryCount === 0
      ? (() => { const id = pendingPairingId; pendingPairingId = null; return id; })()
      : (options?._pairingId ?? null);

    const registry = get().serverRegistry;
    const selected = registry.find(s => s.id === get().activeServerId && connectionMatchesEndpoint({ url: s.wsUrl, token: s.token }, url));
    const ownedEntry = options?._serverId !== undefined
      ? registry.find(s => s.id === options._serverId)
      : selected ?? registry.find(s => connectionMatchesEndpoint({ url: s.wsUrl, token: s.token }, url));
    const ownedServerId = ownedEntry?.id ?? null;
    // A retry with the forgotten credential must keep recovery reachable until
    // a replacement credential is supplied or authentication succeeds.
    const keepCredentialRecovery = shouldKeepCredentialRecovery(get(), ownedServerId, url, token, pairingId);

    const ownedSaved = ownedEntry ? { url: ownedEntry.wsUrl, token: ownedEntry.token, pinnedIdentityKey: ownedEntry.pinnedIdentityKey } : get().savedConnection;
    const identityTarget = options?._identityTarget ?? captureConnectionIdentity(url, ownedSaved, getPendingPairingIdentityKey());
    setPendingPairingIdentityKey(null);
    let socketContext: ConnectionContext | null = null;

    // Detect if connecting to a different server — clear old session data + queue
    const currentUrl = get().wsUrl;
    // NOT gated on `_retryCount === 0`: `scheduleRetry` re-resolves the registry
    // endpoint (#5597) and re-enters here with `_retryCount > 0`, so an entry
    // repointed MID-LADDER dials a different daemon on a retry. The store `wsUrl`
    // stays A until `auth_ok` (and `forgetSession()` nulls it), so this fires once,
    // on the first attempt that dials a different URL, and never on later retries
    // or on a same-URL ladder (`wsUrl` is null or equal then).
    // A URL difference is the proxy for a daemon difference. A quick-tunnel
    // rotation (`applyRotatedTunnelUrlDashboard` repoints the entry to the SAME
    // daemon's new `wss://` URL) therefore lands here too: it already lost its
    // session list via `forgetSession()`, and now also its replay cursors, so the
    // first reconnect does a full replay instead of a delta one. Equivalent
    // spellings of one URL are #9486.
    if (isDifferentDaemonUrl(currentUrl, url)) {
      // #8207 — fail A's outstanding request correlations FIRST. Their callbacks
      // write A-request state (e.g. `scheduledTasksError`); run after the reset
      // below they would put an A error into B's freshly cleared state. The
      // later `if (existing) clearSocketScopedCorrelations(...)` then finds
      // nothing armed and is a no-op (the maps are already empty).
      if (get().socket) clearSocketScopedCorrelations(set, get, 'replaced');
      get().forgetSession();
      clearMessageQueue();
      // #8207 — `forgetSession()` leaves the connection-scoped roster, the replay
      // cursors and the module trackers alone, and a direct connect to another URL
      // (Tauri `server_ready`, the reconnect scheduler, the health-check retry)
      // reaches it without `retargetToServer`, which only fires when the server
      // ids differ. In-memory only: this runs no `clearPersistedState()` beyond
      // forgetSession's own, so what a switch keeps on disk is unchanged. wsUrl and
      // apiToken are re-recorded at `auth_ok`, after this.
      //
      // Persisted cache, by route (documented, not unified — #8207 item 4):
      //   - HERE (the automatic reconnect ladder INCLUDING a mid-ladder repoint on
      //     a retry attempt, health-check retry, Tauri `server_ready`):
      //     `forgetSession()` runs `clearPersistedState()`, so
      //     the persisted session list / messages cache is WIPED. This path
      //     has no server scope of its own to file the old cache under.
      //   - `retargetToServer` (manual Retry via `connectToServer`, `switchServer`,
      //     `connectLocal`): KEEPS the cache, because each server's cache lives
      //     in its own scope (`setServerScope`) and a switch back restores it.
      // A repointed entry therefore loses its cache on the ladder and keeps it
      // on manual Retry. `_resetSessionMemory()` below touches memory only.
      //
      // Which roster fields the post-auth burst re-seeds (so which of these
      // clears is the ONLY thing standing between B's UI and A's data): the
      // burst re-sends `auth_ok` (serverCapabilities, connectedClients),
      // `session_list`, `available_models` / `available_permission_modes` for
      // the active provider, and `auth_bootstrap` (availableProviders,
      // slashCommands, customAgents). NOT re-seeded, pulled on demand only:
      // permissionInputs, resolvedPermissions, dismissedExpiredPermissions,
      // webTasks, filePickerFiles, mcpResources, conversationHistory,
      // searchResults, checkpoints, environments, environmentDestroyRefusals,
      // infoNotifications, other providers' modelsByProvider /
      // permissionModesByProvider entries, and the replay cursors.
      get()._resetSessionMemory();
    }
    if (_retryCount === 0 && get().activeServerId !== ownedServerId) {
      retargetToServer(set, get, ownedServerId);
    }

    // Robust reconnect detection: check if we've successfully connected to this URL before
    const isReconnect = lastConnectedUrl !== null && isSameDaemonEndpoint(lastConnectedUrl, url);

    // New top-level connect call (not a retry) — bump attempt ID to cancel any pending retries
    if (_retryCount === 0) {
      bumpConnectionAttemptId();
    }
    const myAttemptId = connectionAttemptId;

    // Close any existing socket first. #8485: the store's `socket` is only set at
    // `auth_ok`, so also retire the live socket — one still mid-handshake is not
    // in the store yet but must not deliver into this connection.
    const { socket: existing } = get();
    // #9218 — `retireSocket` detaches onclose/onerror, so a store `socket` that is
    // replaced here never runs its own teardown. It is the only socket that can
    // carry correlations (every request SEND is gated on it; a mid-handshake
    // `liveSocket` is not yet in the store), so clear them now, BEFORE the new
    // socket is built. A null `existing` (first connect, a retry after onclose /
    // onerror already ran, after disconnect()) clears nothing: anything armed
    // while the store socket is null belongs to the NEXT connection. That is why
    // this gates on the store `socket`, not on `liveSocket` or on every connect:
    // git one-shot callbacks are ARMED independently of the socket (before the
    // send), so a callback armed while disconnected must survive the retry's
    // connect().
    if (existing) clearSocketScopedCorrelations(set, get, 'replaced');
    retireSocket(existing);
    if (liveSocket !== existing) retireSocket(liveSocket);
    liveSocket = null;
    // Every new socket must obtain its own session readiness snapshot, including
    // direct reconnects whose retired socket no longer runs onclose.
    sweepTransientSessionState(get);
    // #8268 — the daemon that served this page (or, in the desktop app, a loopback
    // daemon) is this machine's own process: an update restarts it for minutes, and
    // giving up there loses the session view after every update. Retry with no cap,
    // and show it. The mobile app's cap (#5698, #5725) is untouched, and so is the
    // cap for a registry server this page did not come from.
    const uncapped = isLocalDaemonUrl(url);
    // `uncapped` is recomputed for every attempt, not fixed for the ladder: each retry
    // (scheduleRetry) and each socket-close reconnect re-enters connect() with the
    // endpoint resolved for THAT attempt (#5597), so a registry entry repointed
    // mid-ladder is judged by its new URL on the next attempt.
    const maxConnectRetries = uncapped ? Infinity : CONNECT_MAX_RETRIES;
    const retryLadder = uncapped ? UNCAPPED_RETRY_DELAYS : CONNECT_RETRY_DELAYS;
    const phase = isReconnect || _retryCount > 0 ? 'reconnecting' : 'connecting';
    // Only clear connectionError on fresh user-initiated connections (not retries/reconnects)
    const errorPatch = _retryCount === 0 && !isReconnect && !keepCredentialRecovery ? { connectionError: null } : {};
    // #8331: a new handshake starts from a clean update banner (see EMPTY_DAEMON_UPDATE).
    clearDaemonUpdateWatchdog();
    set({ socket: null, connectionPhase: phase, hasSessionList: false, connectionRetryCount: _retryCount, reconnectUncapped: uncapped, reconnectRetryAt: null, credentialRecoveryRequired: keepCredentialRecovery, userDisconnected: false, ...EMPTY_DAEMON_UPDATE, ...errorPatch });

    if (_retryCount > 0) {
      console.log(`[ws] Connection attempt ${_retryCount + 1}/${uncapped ? 'unlimited' : CONNECT_MAX_RETRIES + 1}...`);
    }

    // #5597 — re-resolve the live endpoint (URL + token) for the active registry
    // server. Falls back to the closure-captured `url`/`token` for the local
    // same-origin target (no registry entry) or a stale/desynced active id, so
    // a manual local connect or a mid-edit registry never loses its endpoint.
    const resolveActiveEndpoint = (
      fallbackUrl: string,
      fallbackToken: string,
    ): ConnectEndpoint => {
      const sid = ownedServerId;
      fallbackToken = socketContext?.token ?? fallbackToken;
      if (!sid) return { url: fallbackUrl, token: fallbackToken };
      const entry = get().serverRegistry.find((s) => s.id === sid);
      if (!entry) return { url: fallbackUrl, token: fallbackToken };
      return { url: entry.wsUrl, token: entry.token || fallbackToken };
    };

    // #5556 sub-item 4 — the HTTP health check / restart-detect / retry-or-
    // give-up decision tree now lives in the shared `runConnectAttempt`. The
    // dashboard supplies the EFFECTS as callbacks (single-store `set()` writes,
    // the console give-up + clearSavedConnection, the `_pairingId`-threaded
    // recursion); the algorithm (which branch, when to retry, what delay) is
    // shared with the app. #5621 — consume the shared CONNECT_MAX_RETRIES /
    // CONNECT_RETRY_DELAYS defaults directly instead of re-declaring the ladder.
    void runConnectAttempt({
      attempt: _retryCount,
      maxRetries: maxConnectRetries,
      retryDelays: retryLadder,
      // #5597 seam — re-resolve the endpoint per attempt instead of dialing the
      // closure-captured URL/token forever. The dashboard already re-read the
      // registry TOKEN per reconnect (#5281); this mirrors that for the URL, so
      // a registry entry whose `wsUrl` was repointed mid-ladder (e.g. another
      // tab edited it, or a rotated endpoint was written back) is dialed on the
      // next health-check retry instead of the dead captured URL. Returns null
      // when superseded so the probe is skipped.
      resolveEndpoint: (): ConnectEndpoint | null =>
        myAttemptId !== connectionAttemptId ? null : resolveActiveEndpoint(url, token),
      isStale: () => myAttemptId !== connectionAttemptId,
      // The HTTP `/health` GET — root path (/) not /ws (GET /ws returns 404) —
      // with the 5s abort, mapped to a ProbeResult. #4771: the shared
      // getHealthCheckErrorMessage gives distinct copy for AbortError / HTTP
      // 4xx / 5xx / other instead of the raw status string.
      probe: async (endpoint): Promise<ProbeResult> => {
        const httpBase = endpoint.url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
        const httpUrl = new URL('/', httpBase).href;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        try {
          const res = await fetch(httpUrl, { method: 'GET', signal: controller.signal });
          // #8268 — without a cap a refused probe would retry for ever. A 401/403
          // is a gate in front of the daemon (a proxy, an access policy) that
          // retrying cannot lift, so it ends the ladder with the auth error.
          if (uncapped && (res.status === 401 || res.status === 403)) {
            return { kind: 'auth_failed', reason: getHealthCheckErrorMessage({ message: `HTTP ${res.status}` }) };
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          try {
            const body = await res.json();
            console.log('[ws] Health check response:', body.status ?? 'no status field');
            if (body.status === 'restarting') {
              const restartEtaMs = typeof body.restartEtaMs === 'number' ? body.restartEtaMs : null;
              return { kind: 'restarting', restartEtaMs };
            }
            // #6023: the supervisor exhausted its restart budget and is serving a
            // terminal-down health body (#6022/#6130). Stop the ladder now.
            if (body.status === 'down') {
              return { kind: 'terminal_down', reason: typeof body.reason === 'string' ? body.reason : 'supervisor_gave_up' };
            }
          } catch (err) {
            console.log('[ws] Health check body unreadable:', err instanceof Error ? err.message : String(err));
          }
          return { kind: 'ok' };
        } catch (err) {
          console.log(`[ws] Health check failed: ${err instanceof Error ? err.message : String(err)}`);
          return { kind: 'failed', reason: getHealthCheckErrorMessage(err as { name?: string; message?: string }) };
        } finally {
          clearTimeout(timeoutId);
        }
      },
      openSocket: () => {
        console.log('[ws] Health check passed, connecting WebSocket...');
        _connectWebSocket();
      },
      onRestarting: ({ restartEtaMs }) => {
        const currentState = get();
        set({
          connectionPhase: 'server_restarting',
          shutdownReason: currentState.shutdownReason ?? 'restart',
          restartEtaMs,
          restartingSince: currentState.restartingSince || Date.now(),
        });
        console.log(`[ws] Server is restarting, will retry (attempt ${_retryCount + 1}/${uncapped ? 'unlimited' : CONNECT_MAX_RETRIES + 1})`);
      },
      onProbeFailed: (reason) => {
        set({ connectionError: reason });
      },
      onTerminalDown: () => {
        // Superseded by a newer attempt — don't clobber it (parity with
        // scheduleRetry / onGaveUp + the app's onTerminalDown). Redundant with
        // store-core's synchronous isStale() today, but guards against a future
        // await sneaking in before this callback.
        if (myAttemptId !== connectionAttemptId) return;
        // #6023: supervisor gave up — latch the terminal server_down state
        // immediately instead of climbing the full retry ladder. The reconnect
        // banner / footer already render this phase; retryConnection() resets it.
        set({ connectionPhase: 'server_down', connectionError: 'Server appears to be down' });
        console.warn('[chroxy] Server appears to be down (supervisor gave up). Reconnect manually when it is back.');
      },
      scheduleRetry: (nextAttempt, delayMs) => {
        console.log(`[ws] Retrying in ${delayMs}ms...`);
        // #8268 — the banner's "retrying in Ns". Cleared when the attempt begins.
        set({ reconnectRetryAt: Date.now() + delayMs });
        setTimeout(() => {
          if (myAttemptId !== connectionAttemptId) return;
          // #5597 — re-resolve the registry endpoint so a repointed `wsUrl`
          // (or token) is dialed on the next attempt, not the dead captured one.
          const next = resolveActiveEndpoint(url, token);
          get().connect(next.url, next.token, { silent, _retryCount: nextAttempt, ...(pairingId ? { _pairingId: pairingId } : {}), _identityTarget: identityTarget, _serverId: ownedServerId });
        }, delayMs);
      },
      onRestartGaveUp: () => {
        set({ connectionPhase: 'disconnected', connectionError: 'Server restart timed out' });
        console.warn(`[chroxy] Connection Failed: The server is still restarting. Try again later.`);
      },
      onAuthFailed: ({ reason }) => {
        // Stop and show the error, after one probe instead of six, but KEEP the saved
        // connection (#8385). /health is unauthenticated, so a 401/403 is a proxy or
        // an access gate that a sign-in or a config change on the user's side can
        // lift — not proof the server is gone. The capped ladder's give-up still
        // clears it, because six refusals in a row is the stronger signal.
        set({ connectionPhase: 'disconnected', connectionError: reason, reconnectRetryAt: null });
        console.warn(`[chroxy] Connection Failed: ${reason}`);
      },
      onProbeGaveUp: () => {
        set({ connectionPhase: 'disconnected', connectionError: 'Could not reach server' });
        console.warn(`[chroxy] Connection Failed: Could not reach the Chroxy server. Make sure it's running.`);
        void get().clearSavedConnection();
      },
    });

    function _connectWebSocket() {
    // Reset encryption state for each new connection (forward secrecy)
    setEncryptionState(null);
    setPendingKeyPair(null);
    // #5721 (item 2) — clear any handshake timer left armed by a prior socket
    // BEFORE this attempt opens, so a reconnect that re-enters onopen can never
    // leak a second pending timer (the key leak-prevention site).
    clearHandshakeTimer();
    const socket = new WebSocket(url);
    liveSocket = socket;

    // #3624: shared reconnect scheduler used by both onclose and onerror.
    // Browsers fire `error` → `close` for the same transport drop, so without
    // dedupe we'd queue two setTimeouts for one underlying failure.
    //
    // Why a per-socket flag instead of phase-only dedupe (audit outcome):
    // `connectionPhase: 'reconnecting'` is overloaded — it covers BOTH "timer
    // just armed by this socket's failure" AND "mid-reconnect, a *new* socket
    // is auth-handshaking after a prior drop" (set by `connect()` when
    // `lastConnectedUrl === url`). If the new socket then fails, phase is
    // already 'reconnecting' so phase-only gating would short-circuit and no
    // fresh retry timer would arm — leaving the UI stuck. The per-socket flag
    // is bounded to this socket's lifetime: each new socket gets a fresh
    // scheduler with `reconnectScheduled = false`, so its failure can arm a
    // new timer regardless of the persistent global phase.
    //
    // First-write-wins on `connectionError`: both events carry equally generic
    // messages, so flipping mid-display would just be visual churn.
    // #5556 sub-item 4 — the per-socket dedup + ladder-advance + jittered-delay
    // mechanics now live in the shared `createReconnectScheduler`. The
    // dashboard keeps its PLATFORM guards (userDisconnected / stale-attempt) and
    // its phase/error writes in the `scheduleReconnect` WRAPPER below — the app
    // guards in its onclose/onerror callers, so the shared scheduler stays
    // guard-free and both clients converge on the same dedup+ladder core.
    //
    // The `reconnect` callback re-resolves the token from the registry (#5281
    // ③ PR 2): a paired connection started with an empty token; auth_ok wrote
    // the issued session token back to the registry, so the reconnect must use
    // that, not the stale captured (empty) token. The shared scheduler's own
    // stale-attempt guard covers the timer-fire boundary.
    const reconnectScheduler = createReconnectScheduler({
      nextRung: nextReconnectAttempt,
      // #5597 — re-resolve the registry endpoint (URL + token) on each socket-
      // close reconnect. Previously only the token was re-read (#5281); the URL
      // was the closure-captured one, so a registry entry whose `wsUrl` was
      // repointed kept re-dialing the dead URL up the whole ladder. Now both
      // come from the live active registry entry.
      reconnect: () => {
        const next = resolveActiveEndpoint(url, token);
        get().connect(next.url, next.token, { _identityTarget: reconnectConnectionIdentity(identityTarget, socketContext?.verifiedIdentityKey, socketContext?.savedConnection), _serverId: ownedServerId });
      },
      isStale: () => myAttemptId !== connectionAttemptId,
      retryDelays: retryLadder,
      // #5698 — stop the reconnect ladder after RECONNECT_MAX_RUNG rungs and go
      // terminal instead of spinning forever. A user-initiated retryConnection()
      // resets the counter (resetReconnectAttempt), so this is not permanent.
      // #8268 — except for the daemon that served this page: no cap there (see
      // `uncapped` above), which `undefined` here means.
      maxRung: uncapped ? undefined : RECONNECT_MAX_RUNG,
      onGaveUp: () => {
        if (myAttemptId !== connectionAttemptId) return; // superseded — don't clobber a newer attempt
        console.log('[ws] reconnect ladder exhausted — server appears down');
        set({
          connectionPhase: 'server_down',
          connectionError: 'Server appears to be down',
          reconnectRetryAt: null,
        });
      },
      onScheduled: (delayMs) => {
        if (myAttemptId !== connectionAttemptId) return;
        set({ reconnectRetryAt: Date.now() + delayMs });
      },
    });
    const scheduleReconnect = (
      reasonText: string,
      errorMessage: string | null,
    ): void => {
      // Platform guards run BEFORE the ladder advances, so a user-initiated
      // close / superseded attempt doesn't burn a rung (these used to live
      // inside scheduleReconnect's body — kept here verbatim).
      if (reconnectScheduler.scheduled) return;
      if (get().userDisconnected) return;
      if (disconnectedAttemptId === myAttemptId) return;
      // #5555.5 — climb the CONNECT_RETRY_DELAYS ladder (was a fixed 1.5s/2s). The
      // per-socket dedupe means a paired error → close drop advances the ladder
      // exactly once. The ladder resets on `auth_ok`, so a clean reconnect
      // starts back at the bottom (1s).
      const armed = reconnectScheduler.schedule();
      // #5698 — schedule() returns false here only when the ladder hit maxRung
      // (the top `scheduled` guard already handled the dedup case). onGaveUp has
      // set the terminal 'server_down' phase; don't overwrite it with
      // 'reconnecting'.
      if (!armed) return;
      console.log(`[ws] ${reasonText}, reconnecting...`);
      // #4771: `errorMessage === null` means the close code was 1000
      // (normal server-initiated close — see getWsCloseMessage). Match
      // the mobile app's behaviour and skip updating connectionError so
      // we don't show an "X" banner for a graceful close.
      set({
        connectionPhase: 'reconnecting',
        ...(errorMessage !== null ? { connectionError: errorMessage } : {}),
        connectionRetryCount: 0,
      });
    };

    socket.onopen = () => {
      // Include device info in auth for multi-client awareness
      const info = getDeviceInfo();
      const deviceId = getDeviceId();
      if (socket.readyState === WebSocket.OPEN) {
        const common = {
          protocolVersion: CLIENT_PROTOCOL_VERSION,
          deviceInfo: { deviceId, ...info },
          capabilities: CLIENT_CAPABILITIES.desktop,
        };
        // #5281 ③ PR 2 — pairing handshake when this connect carries a pairing
        // id (resolved into the closure at connect-start). Otherwise normal
        // token auth. A reconnect carries no pairing id, so it auths with the
        // session token written back to the registry in auth_ok.
        if (pairingId) {
          socketCtx.isPairing = true;
          socket.send(JSON.stringify({ type: 'pair', pairingId, ...common }));
        } else {
          // #5555 (eager key exchange) — generate this connection's ephemeral
          // keypair + salt now and send them WITH auth. If the server honours
          // the eager path it returns serverPublicKey in auth_ok and the
          // discrete key_exchange RTT is skipped; otherwise (old server /
          // encryption disabled) the fields are ignored and the auth_ok handler
          // falls back to the discrete handshake using the same stashed keypair.
          const eager = prepareEagerKeyExchange();
          // #5555.3 — send the per-session history cursors so the server
          // replays only entries newer than what we've already applied. Empty
          // on a first connect → omitted → full replay (old-client shape).
          const historyCursors = getHistoryCursors();
          socket.send(JSON.stringify({
            type: 'auth',
            token: socketCtx.token,
            ...common,
            eagerPublicKey: eager.publicKey,
            eagerSalt: eager.salt,
            ...(Object.keys(historyCursors).length > 0 ? { historyCursors } : {}),
          }));
        }
        // #5721 (item 2) — a handshake frame went out; arm the handshake timer.
        // If auth_ok / key_exchange_ok never completes the handshake within
        // HANDSHAKE_TIMEOUT_MS, fire: drop this half-open socket and hand off to
        // the SAME reconnect ladder a transport error uses (scheduleReconnect),
        // surfacing "Handshake failed — reconnecting" instead of a silent stall
        // until the transport gives up. The success clears live in the auth_ok /
        // key_exchange_ok handlers; teardown clears live in onclose/onerror/
        // disconnect and at the top of the next connect.
        armHandshakeTimer(() => {
          // Superseded by a newer attempt — ignore (mirrors the onclose/onerror
          // stale guard). The current attempt's timer is the only live one.
          if (myAttemptId !== connectionAttemptId) return;
          // Null ALL handlers before closing: onclose/onerror so this manual
          // close doesn't double-dispatch (scheduleReconnect owns recovery), AND
          // onmessage so a frame already queued/in-flight on this wedged socket
          // (a late auth_ok / key_exchange_ok) can't be delivered and mutate
          // store state after we've declared the handshake failed.
          socket.onclose = null;
          socket.onerror = null;
          socket.onmessage = null;
          try { socket.close(); } catch { /* already closing */ }
          scheduleReconnect('Handshake timed out', 'Handshake failed — reconnecting');
        });
      }
    };

    const socketCtx: ConnectionContext = { url, token, isReconnect, silent, socket, isPairing: !!pairingId, identityTarget, serverId: ownedServerId };
    socketContext = socketCtx;
    setConnectionContext(socketCtx);
    socket.onmessage = (event) => {
      // #8485 — a frame from a superseded socket (a switch, or a same-daemon
      // reconnect whose old socket delivers late) must neither dispatch nor touch
      // the NEW connection's encryption state: decrypting it below would advance
      // `recvNonce` and the failure path would close the wrong socket.
      if (socket !== liveSocket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isWireMessage(msg)) return;
      let encryptedFrame = false;
      // Decrypt incoming encrypted messages
      const encState = getEncryptionState();
      if (msg.type === 'encrypted' && encState) {
        if (typeof msg.d !== 'string' || typeof msg.n !== 'number') {
          console.error('[crypto] Invalid encrypted envelope structure:', msg);
          socket.close();
          return;
        }
        try {
          msg = decrypt({ type: 'encrypted', d: msg.d, n: msg.n }, encState.sharedKey, encState.recvNonce, DIRECTION_SERVER);
          setEncryptionState({ ...encState, recvNonce: encState.recvNonce + 1 });
          // The authenticated envelope consumes its nonce even if its body is
          // malformed, so the next valid encrypted frame can still be read.
          if (!isWireMessage(msg)) return;
          encryptedFrame = true;
        } catch (err) {
          console.error('[crypto] Decryption failed:', err);
          socket.close();
          return;
        }
      } else if (encState && ENCRYPTED_PHASE_HANDSHAKE_DROP.has(msg.type)) {
        // #5632 — a plaintext re-handshake frame (auth_ok / key_exchange_ok)
        // after encryption is established. A MITM replaying it re-enters the
        // handshake state machine and can clobber client/UI state or force a
        // re-key. DROP it silently (no dispatch, no close — closing would let a
        // forged frame DoS the connection).
        console.error('[crypto] Dropped plaintext handshake frame after encryption established:', msg.type);
        return;
      } else if (encState && !ENCRYPTED_PHASE_PLAINTEXT_ALLOWLIST.has(msg.type)) {
        // #5632 — encryption is active but this frame is NOT an `encrypted`
        // envelope and NOT a permitted terminal handshake frame. Treat it as a
        // downgrade/injection attempt and fail closed on the same path a decrypt
        // failure takes (log + close, no dispatch).
        console.error('[crypto] Rejected plaintext frame after encryption established:', msg.type);
        socket.close();
        return;
      }
      handleMessage(msg, socketCtx, encryptedFrame);
    };

    socket.onclose = (event?: CloseEvent) => {
      stopHeartbeat();

      // Stale socket from a previous connection attempt — ignore. EXCEPT the one a
      // `credential_invalidated` notice just ended: it advanced the attempt id to cancel
      // any armed retry, but its teardown below must still run.
      if (myAttemptId !== connectionAttemptId && !socketCtx.credentialNoticeReceived) return;

      // #5721 (item 2) — this attempt's socket closed; no handshake left to time.
      // Clear AFTER the stale guard so a late stale-socket close can't cancel the
      // CURRENT attempt's timer. (Idempotent if the handshake already completed.)
      clearHandshakeTimer();

      // #9218 — socket-scoped correlations (pending requests, one-shot
      // callbacks, in-flight markers, replay window) end with the socket; one
      // helper shared with onerror / disconnect() / connect()'s replacement.
      clearSocketScopedCorrelations(set, get, 'closed');

      const wasConnected = get().connectionPhase === 'connected' || socketCtx.authReceived === true;
      set({ socket: null });

      // #8331: the daily-daemon update banner is per connection; a reply to a
      // Restart now / Postpone can never arrive on the dead socket either.
      clearDaemonUpdateWatchdog();
      set({ ...EMPTY_DAEMON_UPDATE });
      // Clear transient streaming/plan state so stale UI doesn't persist
      clearPermissionSplits();
      // #5731 T4 / #8148: clear transient state for EVERY session, not just
      // the active one. A background tab mid-stream otherwise keeps its
      // `streamingMessageId` (a phantom "thinking" bubble), pending plan,
      // inactivity chip, or clarify question across the drop —
      // `handleSessionSwitched` then surfaces that stale state when the
      // user switches to the tab post-reconnect. Shared with the
      // user-initiated `disconnect()` path below via
      // `sweepTransientSessionState` (#8148) so the two sweeps can't drift
      // apart again the way the app/dashboard onclose sweeps once did
      // (#7411) — see `clearTransientSessionStatePatch` for what it clears.
      sweepTransientSessionState(get);

      // The server closed an AUTHENTICATED connection with the credential-invalid
      // code. A close code is not authenticated evidence (on a plain ws:// LAN link
      // an intermediary can inject one), so it only stops auto-reconnect and shows
      // the disconnected / pair-again state; the credential is kept so the user can
      // retry. The server's authenticated `credential_invalidated` notice (or a
      // later `auth_fail` invalid_token for this token) is what forgets it.
      // Advancing the attempt id also kills a retry that `onerror` armed first.
      if (socketCtx.credentialNoticeReceived) {
        // The notice already stopped reconnecting and set the phase and message.
        set({ connectionPhase: 'disconnected' });
      } else if (isCredentialInvalidClose(event?.code) && wasConnected && disconnectedAttemptId !== myAttemptId) {
        bumpConnectionAttemptId();
        setDisconnectedAttemptId(connectionAttemptId);
        markCredentialSuspect(credentialKey(socketCtx), socketCtx.token);
        set({
          connectionPhase: 'disconnected',
          connectionError: getWsCloseMessage(event!.code),
          reconnectRetryAt: null,
        });
      } else if (wasConnected && !get().userDisconnected && disconnectedAttemptId !== myAttemptId) {
        // #4771: surface close-code-specific copy via the shared mapping
        // — e.g. a 4008 backpressure eviction now reads "Connection
        // dropped — the server was overwhelmed, reconnecting" instead
        // of a generic "Connection lost". `event` is defensively
        // optional because legacy test harnesses invoke
        // `socket.onclose()` with no argument; production browser /
        // WebSocket implementations always pass a CloseEvent.
        //
        // `errorMessage` is forwarded as-is (including null) so a
        // graceful 1000 close doesn't paint a spurious error banner —
        // see the `errorMessage === null` branch in scheduleReconnect.
        // When `event.code` is missing entirely (legacy test mocks),
        // we fall back to the pre-refactor "Connection lost" copy so
        // the existing `MockWebSocket` assertions still pass.
        const code = event?.code;
        const closeMsg = typeof code === 'number' ? getWsCloseMessage(code) : 'Connection lost';
        scheduleReconnect(
          typeof code === 'number' ? `Connection lost (code ${code})` : 'Connection lost',
          closeMsg,
        );
      } else if (disconnectedAttemptId === myAttemptId || get().userDisconnected) {
        set({ connectionPhase: 'disconnected' });
      } else if (get().connectionPhase !== 'reconnecting') {
        // #3624: in error → close ordering, onerror has already transitioned
        // phase to 'reconnecting' and armed a retry timer. Clobbering to
        // 'disconnected' here would briefly flash the wrong status until
        // the timer fires — preserve 'reconnecting' so the UI stays
        // consistent through the retry.
        set({ connectionPhase: 'disconnected' });
      }
    };

    socket.onerror = () => {
      // Stale socket from a previous connection attempt — ignore
      if (myAttemptId !== connectionAttemptId) return;

      // #5721 (item 2) — the socket errored mid-handshake or after; cancel the
      // handshake timer so it can't also fire (scheduleReconnect's per-socket
      // dedupe would no-op the second one, but clearing keeps it tidy).
      clearHandshakeTimer();

      // #9218 — same shared teardown as onclose: an errored socket's pending
      // requests (and #3605's trust-grant correlations) can never be answered.
      clearSocketScopedCorrelations(set, get, 'errored');

      set({ socket: null });

      // #3624: auto-reconnect on unexpected WS error (skip if user
      // explicitly disconnected). scheduleReconnect's per-socket
      // `reconnectScheduled` flag short-circuits the close → error
      // ordering (onclose already armed the timer); the error → close
      // ordering is covered symmetrically by onclose's `wasConnected`
      // gate (handler defined above).
      scheduleReconnect('WebSocket error', 'Connection error');
    };
    } // end _connectWebSocket
  },

  disconnect: () => {
    // Bump attempt ID to cancel any pending health checks / retry timers
    bumpConnectionAttemptId();
    setDisconnectedAttemptId(connectionAttemptId);
    // Clear saved connection so ConnectScreen doesn't auto-reconnect
    setLastConnectedUrl(null);
    stopHeartbeat();
    // #5721 (item 2) — user-initiated disconnect: cancel any armed handshake
    // timer so it can't fire (and schedule a reconnect) after an explicit close.
    clearHandshakeTimer();
    // #9218 — the shared socket-scoped correlation teardown (we null
    // socket.onclose below to suppress auto-reconnect, so onclose's run never
    // happens on a user-initiated close).
    clearSocketScopedCorrelations(set, get, 'disconnected');
    clearDaemonUpdateWatchdog(); // #8331
    // #8485: null ALL the handlers (not just onclose) and also retire a socket
    // that never reached auth_ok — it is `liveSocket`, not the store's `socket`.
    const { socket } = get();
    retireSocket(socket);
    if (liveSocket !== socket) retireSocket(liveSocket);
    liveSocket = null;
    // Reset replay flags in case disconnect happened mid-replay
    resetReplayFlags();
    // #7592 — the module-level connection-scoped trackers, ONE helper shared
    // with `_resetSessionMemory()`: the in-flight transcript fetch + watchdog
    // (#6863: a stale conversationId must not intercept a later connection's
    // frames), the replay baseline AND history cursors (#5555.3/.4: an explicit
    // disconnect is a hard reset, so a later connect to a possibly different
    // server starts from a full replay; tunnel-blip RECONNECTS keep cursors —
    // they don't run disconnect(); auth_ok clears only the baseline), the
    // pending delta buffers, the batched terminal writes, and the outgoing
    // message queue.
    clearConnectionScopedTrackers();
    // Clear permission boundary split tracking
    clearPermissionSplits();
    // Clear encryption state (new connection = new keys = forward secrecy)
    setEncryptionState(null);
    setPendingKeyPair(null);
    // #8148: same sweep as socket.onclose (see `sweepTransientSessionState`'s
    // docstring). `disconnect()` nulls `socket.onclose` above to suppress
    // auto-reconnect, so onclose's sweep never runs on a user-initiated
    // disconnect — without this, a background session mid-stream (or with a
    // pending plan / clarify question / stale role) would keep that state
    // through the next connect. Must run BEFORE `cleanedSessionStates` below
    // is computed so this sweep's per-session writes land in the same final
    // `sessionStates` patch rather than being clobbered by it.
    sweepTransientSessionState(get);
    // #3588: clear in-flight skill_trust_grant requests per session.
    // The WS request would be stale on reconnect anyway, and a stuck
    // entry would leave the SkillsPanel "Pending review" Trust button
    // disabled with no way to retry across the disconnect boundary.
    // #3605: same cleanup also runs in onclose/onerror — see
    // clearAllSessionPendingTrustGrants() docstring.
    const cleanedSessionStates = clearAllSessionPendingTrustGrants(get().sessionStates);
    // Preserve messages, terminalBuffer, sessions, activeSessionId, sessionStates
    set({
      connectionPhase: 'disconnected',
      reconnectRetryAt: null,
      sessionStates: cleanedSessionStates,
      socket: null,
      serverMode: null,
      sessionCwd: null,
      defaultCwd: null,
      serverVersion: null,
      latestVersion: null,
      serverCommit: null,
      serverProtocolVersion: null,
      serverResultTimeoutMs: null,
      streamStallTimeoutMs: null,
      claudeReady: false,
      streamingMessageId: null,
      activeModel: null,
      // #7559 — the connection-scoped roster (permissionInputs, serverCapabilities,
      // permissionModesByProvider, environments, checkpoints, … and #7557's
      // infoNotifications), shared with `_resetSessionMemory` so a switchServer made
      // from an ALREADY-disconnected tab clears them too. These were sixteen literals
      // here; the reasons for each moved with them into `createEmptyConnectionScope()`.
      ...createEmptyConnectionScope(),
      // #7625 — the failed-restore roster. A named snapshot object, so the
      // Record/Set/array roster in `createEmptyConnectionScope()` does not
      // reach it; same mechanism as `transcriptViewer` — an explicit literal at
      // BOTH full-reset sites.
      //
      // Note this DEPARTS from the sibling survey snapshots, which are
      // deliberately kept across a drop so their "generated Nm ago" line can
      // signal staleness. This one is per-DAEMON in a way they are not: every
      // row carries an absolute host `cwd` and a session id from the old
      // server, and #7488 is the precedent for what happens when cwd-keyed
      // state is read against the wrong daemon. Back to `null` (not an empty
      // snapshot) so a reconnected tab reads "not asked yet" and re-requests.
      failedRestoreNewThreadResult: null,
      failedRestoreActionResult: null,
      failedRestores: null,
      failedRestoreHistories: {},
      archivedSessions: null,
      archivedSessionHistories: {},
      archiveDeleteError: null,
      archiveRestoreResults: {},
      sessionArchivePolicyError: null,
      // #7586 (supersedes #7572's two literals) — EVERY in-flight request marker:
      // the actioning-id sets, the reindex / relay re-run / retry paths, the
      // orchestration detail + pending-action markers, the survey *Loading flags,
      // the PR/CI request markers and `sessionPrStatusRequestedAt`. The socket's
      // `onclose` handler clears these on a transport drop because the reply can
      // never arrive on the dead socket; but a USER-initiated disconnect nulls
      // `socket.onclose` above to suppress auto-reconnect, so onclose never runs,
      // and a same-server Disconnect → Connect left a row stuck "actioning"
      // forever. The roster is `createEmptyInFlightMarkers()`, the same one
      // `socket.onclose` (via `staleInFlightMarkers`) and both full-reset sites
      // take, so the four cannot drift. Unlike the other nine #7557 collections
      // (records that stay TRUE of the same daemon across a Disconnect → Connect),
      // these are transient request markers, and the `*Results` records beside
      // them are deliberately NOT in it.
      ...createEmptyInFlightMarkers(),
      pairingRefreshedCount: 0,
      permissionMode: null,
      myClientId: null,
      primaryClientId: null,
      connectionError: null,
      credentialRecoveryRequired: false,
      connectionRetryCount: 0,
      latencyMs: null,
      connectionQuality: null,
      logEntries: [],
      serverErrors: [],
      sessionNotifications: [],
      serverPhase: null,
      tunnelProgress: null,
      // #5356: clear exposure on disconnect so a reconnect against a
      // different server can't show a stale banner.
      serverExposure: null,
      exposureBannerDismissed: false,
      // #8331: a disconnected dashboard cannot restart anything; the status is re-sent on auth.
      daemonUpdate: null,
      startupRestoreReport: null,
      daemonUpdateAction: null,
      daemonUpdateConfirm: null,
      daemonUpdateError: null,
      // #5821: clear billing canary on disconnect so a reconnect against a
      // different server can't show a stale billing banner.
      billingCanary: null,
      billingBannerDismissed: false,
      shutdownReason: null,
      restartEtaMs: null,
      restartingSince: null,
      // #8411 / #7588 — the object-shaped transient readings (pending permission
      // confirm, the IDE results, the references modal, the memory-read nonce) and the
      // active-session panels (permission-audit history, memory stack), from the ONE
      // pair of rosters `forgetSession` and `_resetSessionMemory` also spread. They
      // were literals here and at neither full-reset site, so a switchServer from an
      // already-disconnected tab carried them across. Per-field reasons live on the
      // factories (utils.ts). The panels' former #6772 / #6996 reconnect rationale
      // (the server-side data can differ after a reconnect, so clear and re-fetch)
      // is unchanged.
      ...createEmptyConnectionReadings(),
      ...createEmptySessionPanels(),
      _directoryListingCallback: null,
      _terminalWriteCallback: null,
      contextUsage: null,
      contextOccupancy: null,
      lastResultCost: null,
      lastResultDuration: null,
      webFeatures: { available: false, remote: false, teleport: false },
      // #6999: same reasoning — a reconnect may present a different
      // (possibly primary) token, so don't carry a stale "forbidden"
      // verdict past a user-initiated disconnect.
      mcpConfigForbiddenNonPrimary: false,
      mcpConfigWarnings: {},
      savedConnection: null,
      userDisconnected: true,
      viewingCachedSession: false,
      transcriptViewer: EMPTY_TRANSCRIPT_VIEWER,
      searchQuery: '',
    });
  },

  forgetSession: () => {
    setLastConnectedUrl(null);
    clearPersistedState();
    // #8407: the roster spread below clears the destroy-in-flight markers.
    cancelAllEnvironmentDestroyTimers();
    set({
      // #7586 — every in-flight request marker, from the ONE roster
      // `socket.onclose` and `disconnect()` also take. FIRST in the payload on
      // purpose: the session-keyed members (`sessionPr*Loading`,
      // `sessionPrStatusRequestedAt`, `cancellingActivityIds`) are ALSO spelled out
      // inside the #7470 marked block below, because the roster-removal-site guard
      // reads that block for them literally, and a spread placed after an explicit
      // key of the same name is a TS2783 error. The later literals win and are
      // identical, so the overlap is harmless.
      ...createEmptyInFlightMarkers(),
      // #8411 / #7588 — the object-shaped transient readings and the active-session
      // panels, the same pair `disconnect()` and `_resetSessionMemory` spread. A
      // direct `connect()` to another URL runs this action and then
      // `_resetSessionMemory()` (#8207), so an open references modal or a pending
      // file-open from the old daemon is cleared there as after a switch.
      ...createEmptyConnectionReadings(),
      ...createEmptySessionPanels(),
      // #7555 — `messages` and `terminalRawBuffer` used to be spelled out here.
      // They are two of the twelve FLAT_SESSION_FIELDS, so they now come from
      // the `createEmptyFlatSessionMirror()` spread inside the marked block
      // below, with the other ten. `terminalBuffer` is NOT one of them (it is
      // connection-scoped, not a mirror of any session) and stays here.
      terminalBuffer: '',
      sessions: [],
      activeSessionId: null,
      // #7470 forget-reset-start — the roster wipe and everything scoped to it,
      // in one marked block. The marker opens above `sessionStates: {}` itself
      // (#7495) so the structural detector in
      // `session-destroy-prunes-pr-maps.test.ts` can see this removal is
      // accounted for.
      sessionStates: {},
      // #5163: drop the Control Room tree on disconnect/forget — a fresh
      // connection re-seeds it from activity_snapshot on subscribe.
      activity: createEmptyActivityState(),
      // The per-session PR/CI maps go with the session roster this action
      // empties.
      //
      // Clearing them HERE is not belt-and-braces over the `session_list`
      // removedIds prune (message-handler.ts): it is the only thing that can
      // reach them. `removedIds` is a diff against `Object.keys(sessionStates)`,
      // and this block empties `sessionStates` in the same patch — so from the
      // next snapshot onwards there is nothing to diff, `removedIds` is `[]`,
      // and any entry left behind is permanently unprunable for the life of the
      // tab. Same mechanism at `_resetSessionMemory` below and at `auth_ok`'s
      // non-reconnect branch (message-handler.ts).
      //
      // Session ids carry no daemon namespace — they are 16 random bytes
      // (server/session-manager.js), so entropy is the ONLY thing separating
      // two servers' id spaces. That is ample (128 bits) and a collision is not
      // the hazard here; it is simply not a property worth leaning on when the
      // correct lifetime for these entries is "this connection".
      sessionPrStatus: {},
      sessionPrStatusLoading: {},
      sessionPrStatusRequestedAt: {},
      sessionPrThreads: {},
      sessionPrThreadsLoading: {},
      // #7478 — the server-provided composer seed (#5553) goes with them. A
      // seed left here is owed to a session this action just forgot, and the
      // next server's session of the same id would drain it into ITS composer.
      pendingServerSeed: {},
      folderTrust: {},
      folderTrustPending: {},
      folderTrustError: {},
      folderTrustNotice: {},
      mcpConfigWarnings: {},
      // #7483 — moved INSIDE these markers, unchanged in behaviour: this clear
      // predates #7470 (it is #5277's) and was already correct here. Its
      // position is what changed, so the roster guard in
      // session-destroy-prunes-pr-maps.test.ts can hold all four sites for it
      // in one table instead of covering three and trusting the fourth.
      cancellingActivityIds: new Set<string>(),
      // #7488 — the per-repo session presets, keyed by CWD. Not session-keyed,
      // which is what kept it out of every roster prune and is also what makes
      // it worse here: session ids are 16 random bytes, so entropy alone
      // separates two daemons' id spaces, and cwd paths have no such property.
      // `/home/user/project`, `/workspace` and `/Users/chris/Projects/chroxy`
      // are shared across machines routinely, so a preset fetched from server A
      // is very likely to be read against server B at the same path. What is
      // read is not a status chip: `ServerSessionPresetFull` carries the full
      // preamble + seed text and the preset's approval state, surfaced by the
      // per-repo drawer and the create-session modal disclosure — so the user
      // is shown one machine's preset content, and can approve and apply it,
      // believing it came from the daemon they are now connected to.
      //
      // NOT cleared at `auth_ok`'s non-reconnect branch, deliberately: that
      // branch is also reached by Disconnect → Connect to the SAME server, and
      // a preset for a cwd is still true there. The server-switch path reaches
      // it too, but `_resetSessionMemory` has already run by then. Every OTHER
      // route into that branch is covered not by a caller census but by
      // `connect()`'s own url-differs self-clear a few hundred lines up, which
      // calls THIS action — see the invariant cell in
      // session-preset-snapshots-lifecycle.test.ts (#7564 review).
      sessionPresetSnapshots: {},
      // #7555 — the FLAT session mirror: the twelve ConnectionState fields that
      // hold the ACTIVE session's value (`isIdle`, `claudeReady`, the context
      // meters, the transcript…). `activeSessionId` is nulled above and
      // `updateSession` only mirrors for a session that EXISTS, so anything
      // left here describes a session this action just forgot. One roster,
      // shared with `updateSession`'s mirror block, so the two cannot drift.
      ...createEmptyFlatSessionMirror(),
      // #7470 forget-reset-end
      // #5500 / #5502 / #6134-#6138: the reindex / relay re-run / container / BYOK /
      // host prune / simulator / emulator / WSL RESULT records go with the rest of
      // the connection-scoped Control Room state. Their pending markers are in the
      // shared in-flight roster spread below (#7586); the results are spelled out
      // here because they are records, not markers, and `disconnect()` keeps them.
      reindexResults: {},
      relayRerunResults: {},
      containerActionResults: {},
      byokPoolActionResults: {},
      hostPruneActionResults: {},
      simulatorActionResults: {},
      emulatorActionResults: {},
      wslActionResults: {},
      // #7557 — the orchestration / scheduled-task / credential-test family, plus
      // the pair-request queue and the daemon's startup log. Eleven
      // connection-scoped collections that were cleared by NOTHING on any path:
      // not here, not `_resetSessionMemory`, not `disconnect()`, not `auth_ok`.
      //
      // The hazard is the same WRONG VALUE class as #7478 / #7488, and the key
      // spaces are what make it reachable rather than theoretical. `runId`s are
      // minted per daemon and are not the 16 random bytes a session id is;
      // `credentialTestResults` is keyed by credential key (`anthropic`,
      // `openai`, …), identical on EVERY daemon by construction, so server A's
      // green "test passed" renders against server B where the credential may be
      // absent or wrong. `serverStartupLogs` is one daemon's startup output
      // rendered without provenance — the operator reads server A's failure
      // while looking at server B. `pendingPairRequests` is the sharpest: an
      // approve/deny prompt for a device that asked ANOTHER daemon to pair,
      // surfaced against the one you are connected to now.
      //
      // NOT cleared at `disconnect()`, and NOT at `auth_ok`'s non-reconnect
      // branch, both decided per field rather than by analogy: every one of them
      // is still TRUE of the same daemon across a Disconnect → Connect to the
      // SAME server, which is the branch `auth_ok` reaches. `disconnect()`
      // additionally drains `scheduledTaskPendingActions` into
      // `scheduledTaskActionResults` with a reason (`failAllSchedulerRequests`),
      // and clearing the results there would erase the explanation the panel is
      // meant to show. #7557
      orchestrationActionResults: {},
      orchestrationRunDetails: {},
      orchestrationRunDetailErrors: {},
      orchestrationRunDetailStale: {},
      // `orchestrationPendingActions` / `orchestrationRunDetailLoading` are the two
      // of the eleven that are in-flight MARKERS; they come from the shared roster
      // spread above (#7586).
      scheduledTaskPendingActions: {},
      scheduledTaskActionResults: {},
      credentialTestResults: {},
      pendingPairRequests: [],
      serverStartupLogs: null,
      // #7579 — the daemon-SNAPSHOT roster: the primaries (`orchestrationRuns`,
      // `scheduledTasks`, `credentialsStatus`, `byokCredentialsStatus`, their
      // selections and error) whose satellites are cleared just above, and the
      // Control Room survey readings. Without it a different-daemon `connect()`
      // (before #8207 this action was all it reached) showed server A's run list and
      // A's masked key previews beside B's empty satellites. Spread rather than
      // spelled out so this site and `_resetSessionMemory` cannot drift. NOT in
      // `disconnect()` and NOT in `auth_ok`'s non-reconnect branch — each member
      // is still true of the same daemon across a Disconnect → Connect; see
      // `createEmptyDaemonSnapshots()` for the per-field decisions.
      ...createEmptyDaemonSnapshots(),
      // #7625 — the failed-restore roster carries absolute host `cwd`s and
      // session ids from the old daemon. `disconnect()` and `_resetSessionMemory`
      // already null it; this site did not, though its own comment on the
      // `disconnect()` literal calls the pair "BOTH full-reset sites". The
      // transcript viewer is the same shape of omission: an overlay of a
      // conversation pulled from the old daemon, nulled by the other two.
      failedRestoreNewThreadResult: null,
      failedRestoreActionResult: null,
      failedRestores: null,
      failedRestoreHistories: {},
      archivedSessions: null,
      archivedSessionHistories: {},
      archiveDeleteError: null,
      archiveRestoreResults: {},
      sessionArchivePolicyError: null,
      transcriptViewer: resetTranscriptViewer(),
      // #8331: the queued update describes ONE daemon; never carry it to the next.
      daemonUpdate: null,
      startupRestoreReport: null,
      daemonUpdateAction: null,
      daemonUpdateConfirm: null,
      daemonUpdateError: null,
      wsUrl: null,
      apiToken: null,
      serverMode: null,
      sessionCwd: null,
      defaultCwd: null,
      serverVersion: null,
      latestVersion: null,
      serverCommit: null,
      serverProtocolVersion: null,
      serverResultTimeoutMs: null,
      streamStallTimeoutMs: null,
      viewingCachedSession: false,
    });
  },

  /** Reset in-memory session state without clearing persisted data.
   *  Used by switchServer to preserve the old server's cached data. */
  _resetSessionMemory: () => {
    setLastConnectedUrl(null);
    // #7578 — the module-level connection-scoped trackers that live in
    // message-handler.ts / store-core, not in the store roster spread below.
    // `disconnect()` clears ALL FIVE (via `clearConnectionScopedTrackers()`), but `switchServer` /
    // `connectLocal` run `disconnect()` only `if (connectionPhase !==
    // 'disconnected')`, and a FAILED CONNECT rests at exactly that phase with the
    // previous server's values intact — so a switch made from there reached
    // `_resetSessionMemory` alone and every one crossed into the next server.
    //   - The outgoing MESSAGE QUEUE is the filed leak: a prompt queued while
    //     disconnected (input / interrupt / permission_response / …) drained onto
    //     server B, executing one daemon's command against another's session.
    //   - The replay CURSORS are the same class: keyed per session id, they ride
    //     out in server B's `auth.historyCursors`, asserting "I have seen these
    //     sessions up to seq N" to a daemon that never sent them (#5555.3).
    //   - The in-flight TRANSCRIPT-FETCH tracking, likewise: a stale
    //     conversationId left armed would intercept a later, unrelated
    //     connection's frames (the reason `disconnect()` drops it, #6863).
    //   - The DELTA BUFFERS (un-flushed streaming deltas + their latency stamps)
    //     and the batched TERMINAL WRITES: server A's partial bytes, held on a
    //     ~tens-of-ms coalescing timer, would otherwise flush into server B's
    //     session. Narrow, but `disconnect()` tears them down for this exact
    //     reason and this action must mirror it (#7578 review).
    // This is the streaming/queue class only. `disconnect()` clears MORE than
    // the helper's five — the pending-operation correlations (trust grants, model /
    // permission-mode / thinking reverts, git one-shots, MCP ops, permission
    // splits) belong to the SOCKET teardown (`disconnect()` / onclose / onerror)
    // and are not mirrored here; the in-flight request marker STORE FIELDS (#7586)
    // are the `createEmptyInFlightMarkers()` spread below, shared with
    // `disconnect()` and onclose; and `clearPersistedState()` is deliberately NOT mirrored here because
    // `switchServer` KEEPS the old server's cached data on purpose. (`resetReplay
    // Flags()` in `disconnect()` is subsumed by the cursor reset above.)
    // These do NOT propagate to the reconnect paths — `retryConnection` and a
    // `connectToServer` aimed at the daemon the tab already talks to do NOT run
    // this action — so cursors stay retained and tunnel-blip delta replay is
    // unaffected; only the context-SWITCH paths reach here, all through
    // `retargetToServer`: `switchServer`, `connectLocal`, and (#7570) a
    // `connectToServer` whose `wsUrl` differs from the store's. The set is ONE
    // function shared with `disconnect()` (#7592), so it cannot drift from it.
    clearConnectionScopedTrackers();
    set({
      // #7586 — every in-flight request marker, from the ONE roster
      // `socket.onclose` and `disconnect()` also take. FIRST in the payload on
      // purpose: the session-keyed members (`sessionPr*Loading`,
      // `sessionPrStatusRequestedAt`, `cancellingActivityIds`) are ALSO spelled out
      // inside the #7470 marked block below, because the roster-removal-site guard
      // reads that block for them literally, and a spread placed after an explicit
      // key of the same name is a TS2783 error. The later literals win and are
      // identical, so the overlap is harmless.
      ...createEmptyInFlightMarkers(),
      // #7555 — `messages` and `terminalRawBuffer` used to be spelled out here.
      // They are two of the twelve FLAT_SESSION_FIELDS, so they now come from
      // the `createEmptyFlatSessionMirror()` spread inside the marked block
      // below, with the other ten. `terminalBuffer` is NOT one of them (it is
      // connection-scoped, not a mirror of any session) and stays here.
      terminalBuffer: '',
      sessions: [],
      activeSessionId: null,
      // #7470 switch-reset-start — the roster wipe and everything scoped to it,
      // in one marked block. The marker opens above `sessionStates: {}` itself
      // (#7495) so the structural detector in
      // `session-destroy-prunes-pr-maps.test.ts` can see this removal is
      // accounted for.
      sessionStates: {},
      // #5163: drop the Control Room tree on disconnect/forget — a fresh
      // connection re-seeds it from activity_snapshot on subscribe.
      activity: createEmptyActivityState(),
      // Same mechanism as forgetSession above: this block empties
      // `sessionStates`, which is the set `removedIds` diffs
      // against, so anything left behind here can never be pruned by a later
      // `session_list`. switchServer additionally KEEPS the old server's
      // persisted data on purpose, so leaving these would carry one server's
      // PR/CI readings into a session list drawn from another.
      sessionPrStatus: {},
      sessionPrStatusLoading: {},
      sessionPrStatusRequestedAt: {},
      sessionPrThreads: {},
      sessionPrThreadsLoading: {},
      // #7478 — and the composer seed. This is the SERVER SWITCH, where the
      // consequence is not retained memory but a WRONG VALUE: session ids are
      // minted per daemon, so a seed that outlives its server can be drained
      // against another server's session of the same id and pre-fill one
      // machine's composer with another machine's preset text. switchServer
      // KEEPS the old server's persisted data on purpose, which is what makes
      // that read reachable rather than theoretical.
      pendingServerSeed: {},
      folderTrust: {},
      folderTrustPending: {},
      folderTrustError: {},
      folderTrustNotice: {},
      mcpConfigWarnings: {},
      // #7483 — moved inside the markers, behaviour unchanged (see
      // forgetSession above for why).
      cancellingActivityIds: new Set<string>(),
      // #7488 — and the per-repo presets, keyed by CWD. This is the SERVER
      // SWITCH, where the key space is the whole problem: two machines share
      // `/home/user/project` routinely, so a preset fetched from server A is
      // read against server B at the same path — and `ServerSessionPresetFull`
      // carries the full preamble + seed text and the approval state, which the
      // per-repo drawer and the create-session modal disclosure surface as the
      // CURRENT daemon's. `switchServer` KEEPS the old server's persisted data
      // on purpose, which is what makes that read reachable rather than
      // theoretical. See forgetSession above for why `auth_ok` is exempt.
      sessionPresetSnapshots: {},
      // #7555 — same reasoning as forgetSession, one field class over: the flat
      // session mirror holds the PREVIOUS server's active session's `isIdle`,
      // `claudeReady`, meters and transcript, and `switchServer` then restores
      // `activeSessionId` from persistence BEFORE the first `session_list`. The
      // #7550 consumer-side force converges `isIdle` only, and only when the
      // snapshot has an opinion about that id; when the new server has no
      // session for it, `sendPostAuthInfo` sends no `session_switched` either
      // (ws-history.js — `if (entry)`), so nothing re-syncs the mirror at all.
      ...createEmptyFlatSessionMirror(),
      // #7470 switch-reset-end
      // #5500 / #5502 / #6134-#6138: the reindex / relay re-run / container / BYOK /
      // host prune / simulator / emulator / WSL RESULT records go with the rest of
      // the connection-scoped Control Room state. Their pending markers are in the
      // shared in-flight roster spread below (#7586); the results are spelled out
      // here because they are records, not markers, and `disconnect()` keeps them.
      reindexResults: {},
      relayRerunResults: {},
      containerActionResults: {},
      byokPoolActionResults: {},
      hostPruneActionResults: {},
      simulatorActionResults: {},
      emulatorActionResults: {},
      wslActionResults: {},
      // #7557 — the same eleven, at the SERVER SWITCH, which is where their key
      // spaces bite. See `forgetSession` above for the per-field adjudication.
      //
      // The hazard is the same WRONG VALUE class as #7478 / #7488, and the key
      // spaces are what make it reachable rather than theoretical. `runId`s are
      // minted per daemon and are not the 16 random bytes a session id is;
      // `credentialTestResults` is keyed by credential key (`anthropic`,
      // `openai`, …), identical on EVERY daemon by construction, so server A's
      // green "test passed" renders against server B where the credential may be
      // absent or wrong. `serverStartupLogs` is one daemon's startup output
      // rendered without provenance — the operator reads server A's failure
      // while looking at server B. `pendingPairRequests` is the sharpest: an
      // approve/deny prompt for a device that asked ANOTHER daemon to pair,
      // surfaced against the one you are connected to now.
      //
      // NOT cleared at `disconnect()`, and NOT at `auth_ok`'s non-reconnect
      // branch, both decided per field rather than by analogy: every one of them
      // is still TRUE of the same daemon across a Disconnect → Connect to the
      // SAME server, which is the branch `auth_ok` reaches. `disconnect()`
      // additionally drains `scheduledTaskPendingActions` into
      // `scheduledTaskActionResults` with a reason (`failAllSchedulerRequests`),
      // and clearing the results there would erase the explanation the panel is
      // meant to show. #7557
      orchestrationActionResults: {},
      orchestrationRunDetails: {},
      orchestrationRunDetailErrors: {},
      orchestrationRunDetailStale: {},
      // `orchestrationPendingActions` / `orchestrationRunDetailLoading` are the two
      // of the eleven that are in-flight MARKERS; they come from the shared roster
      // spread above (#7586).
      scheduledTaskPendingActions: {},
      scheduledTaskActionResults: {},
      credentialTestResults: {},
      pendingPairRequests: [],
      serverStartupLogs: null,
      // #7579 — the daemon-SNAPSHOT roster: the primaries (`orchestrationRuns`,
      // `scheduledTasks`, `credentialsStatus`, `byokCredentialsStatus`, their
      // selections and error) whose satellites are cleared just above, and the
      // Control Room survey readings. Without it a different-daemon `connect()`
      // (see `forgetSession`) showed server A's run list and
      // A's masked key previews beside B's empty satellites. Spread rather than
      // spelled out so this site and `_resetSessionMemory` cannot drift. NOT in
      // `disconnect()` and NOT in `auth_ok`'s non-reconnect branch — each member
      // is still true of the same daemon across a Disconnect → Connect; see
      // `createEmptyDaemonSnapshots()` for the per-field decisions.
      ...createEmptyDaemonSnapshots(),
      // #8331: the queued update describes ONE daemon; never carry it to the next.
      daemonUpdate: null,
      startupRestoreReport: null,
      daemonUpdateAction: null,
      daemonUpdateConfirm: null,
      daemonUpdateError: null,
      // #7559 — the connection-scoped roster, the SAME one `disconnect()` spreads.
      // `switchServer` / `connectLocal` call `disconnect()` only
      // `if (connectionPhase !== 'disconnected')`, and a FAILED CONNECT lands at
      // exactly that phase with the previous server's values fully populated — so
      // a switch made from there ran this action alone and all seventeen survived
      // into the next server's UI. Spreading the roster here is what makes the
      // clear unconditional on the switch paths; the phase guard is left alone,
      // because what it protects is the SOCKET teardown, not this. The module-
      // level buffers the guard ALSO skipped on a socketless tab — the outgoing
      // message queue (the #7573 review's C1), the replay cursors, the
      // transcript-fetch tracking, the delta buffers and the batched terminal
      // writes — are now all cleared at the top of this action (#7578), and the
      // transcript-viewer store slice below it; so the switch path now mirrors
      // `disconnect()`'s teardown for everything the guard skips. Keeping those
      // two lists in lockstep by hand is what follow-on #7592 removes.
      ...createEmptyConnectionScope(),
      // #8411 / #7588 — the object-shaped transient readings and the active-session
      // panels, from the ONE pair of rosters `disconnect()` and `forgetSession` also
      // spread. They were literals in `disconnect()` alone, so the same
      // already-disconnected-tab switch reached this action without them.
      ...createEmptyConnectionReadings(),
      ...createEmptySessionPanels(),
      // #7625 — the failed-restore roster. A named snapshot object, so the
      // Record/Set/array roster in `createEmptyConnectionScope()` does not
      // reach it; same mechanism as `transcriptViewer` — an explicit literal at
      // BOTH full-reset sites.
      //
      // Note this DEPARTS from the sibling survey snapshots, which are
      // deliberately kept across a drop so their "generated Nm ago" line can
      // signal staleness. This one is per-DAEMON in a way they are not: every
      // row carries an absolute host `cwd` and a session id from the old
      // server, and #7488 is the precedent for what happens when cwd-keyed
      // state is read against the wrong daemon. Back to `null` (not an empty
      // snapshot) so a reconnected tab reads "not asked yet" and re-requests.
      failedRestoreNewThreadResult: null,
      failedRestoreActionResult: null,
      failedRestores: null,
      failedRestoreHistories: {},
      archivedSessions: null,
      archivedSessionHistories: {},
      archiveDeleteError: null,
      archiveRestoreResults: {},
      sessionArchivePolicyError: null,
      // #7578 — the transcript viewer slice, the store-field sibling of the
      // transcript-fetch tracking cleared at the top. `disconnect()` resets it
      // (~L3251); `_resetSessionMemory` did not, so an open transcript from
      // server A stayed on screen after a disconnected-tab switch to server B —
      // and its `conversationId` is minted per daemon, meaningless there. Not a
      // Record/Set/array, so `createEmptyConnectionScope()`'s roster does not
      // reach it (it is a single `TranscriptViewerState`); this explicit literal
      // matches disconnect()'s value and mechanism.
      transcriptViewer: EMPTY_TRANSCRIPT_VIEWER,
      wsUrl: null,
      apiToken: null,
      serverMode: null,
      sessionCwd: null,
      defaultCwd: null,
      serverVersion: null,
      latestVersion: null,
      serverCommit: null,
      serverProtocolVersion: null,
      serverResultTimeoutMs: null,
      streamStallTimeoutMs: null,
      viewingCachedSession: false,
    });
  },

  setViewMode: (mode) => {
    set({ viewMode: mode });
    persistViewMode(mode);
  },

  addMessage: (message) => {
    set((state) => ({
      messages: [
        ...state.messages.filter((m) => m.id !== 'thinking' || message.id === 'thinking'),
        message,
      ],
    }));
  },


  addUserMessage: (text, attachments, opts) => {
    // Use the client-generated messageId as the ChatMessage id when provided
    // so the same id is shared between the optimistic entry, the server's
    // history record, and any live-echo broadcast. Reconnect replay can
    // then dedup by id instead of by (content, timestamp) equality.
    const messageId = opts?.clientMessageId || nextMessageId('user');
    const userMsg: ChatMessage = {
      id: messageId,
      type: 'user_input',
      content: text,
      timestamp: Date.now(),
      ...(attachments?.length ? { attachments } : undefined),
    };

    // #5939 (epic #5935 ④): send-while-busy QUEUES instead of starting a new
    // turn. The server holds the message in its outgoing queue and flushes it
    // on turn-complete (slice ①); here we add the optimistic user bubble but do
    // NOT fake a new turn — no thinking indicator, no streamingMessageId reset
    // (the live turn keeps its own) — and record the message id in the per-
    // session `queuedMessages` model so the bubble renders a "Queued" badge
    // (cleared by the server's message_dequeued on flush/cancel). The terminal
    // echo above still fires so the Output view stays consistent.
    if (opts?.queued) {
      const activeId = get().activeSessionId;
      if (activeId && get().sessionStates[activeId]) {
        updateActiveSession((ss) => ({
          // Do NOT filterThinking here: the in-progress turn may still be
          // showing its thinking indicator (e.g. streamingMessageId === 'pending',
          // sent but no stream_start yet). Stripping it would blank the current
          // turn's indicator just because the user queued a follow-up. Append the
          // queued bubble at the tail — after the existing thinking indicator,
          // which stays attributed to the live turn — so it reads as "queued
          // behind" rather than "now processing".
          messages: [...ss.messages, userMsg],
          // #8302: this path is taken whenever the session reads busy, which
          // includes "idle model held busy only by a background shell". There the
          // server dispatches the message at once (nothing to queue behind), so a
          // turn starts: stop saying "Waiting on N background shells". A genuine
          // mid-turn send ('turn') is already right and is left alone.
          ...(ss.busyReason === 'background-shells' ? { busyReason: 'turn' as const } : {}),
          queuedMessages: enqueueOptimisticQueuedMessage(ss.queuedMessages, {
            clientMessageId: messageId,
            text,
            queuedAt: Date.now(),
            // #9912: remember that THIS send wrote 'turn', so an acknowledgement that
            // no turn started for it (a typed /model the daemon applied) puts it back.
            busyReasonSetToTurn: ss.busyReason === 'background-shells',
          }),
        }));
      }
      return;
    }

    const thinkingMsg: ChatMessage = makeThinkingPlaceholder();

    // Write user message to terminal buffer for the Output view. #5835 (PR2):
    // skip this synthetic echo for claude-tui — its Output tab now shows the live
    // PTY mirror (alternate-screen), where injecting an echo at the cursor would
    // corrupt the redraw. The echo was only ever visible on the Output tab, which
    // is now claude-tui-only, so suppressing it for tui loses nothing elsewhere.
    if (text && !activeSessionIsClaudeTui(get)) {
      get().appendTerminalData(`\r\n\x1b[33m> ${text}\x1b[0m\r\n\r\n`);
    }

    const activeId = get().activeSessionId;
    // #9912: the session this optimistic turn belongs to, captured when it is armed.
    const armedSessionId = activeId && get().sessionStates[activeId] ? activeId : null;
    if (armedSessionId) {
      updateActiveSession((ss) => ({
        messages: [...filterThinking(ss.messages), userMsg, thinkingMsg],
        streamingMessageId: 'pending',
        // #8302: sending starts a turn, so the model is working. Without this an
        // idle session held busy by a background shell kept reading "Waiting on N
        // background shells" until the next session_list. Only when the server has
        // told us a reason at all (undefined = unknown, left unknown).
        ...(ss.busyReason !== undefined ? { busyReason: 'turn' as const } : {}),
        // #6302 — record WHICH send owns this 'pending' optimistic turn so a later
        // message_queued only retires it when its clientMessageId matches (the
        // owner check that protects this turn from another client's broadcast
        // queued send in a multi-client session). Flat-state fallback below has no
        // per-session owner (legacy PTY mode, single client) so it omits this.
        pendingClientMessageId: messageId,
      }));
    } else {
      set((state) => ({
        messages: [...filterThinking(state.messages), userMsg, thinkingMsg],
        streamingMessageId: 'pending',
      }));
    }

    // Safety net: if no stream_start arrives, clear pending state after 5 seconds.
    setTimeout(() => {
      if (armedSessionId) {
        // #9912: only THIS send's faked turn. A turn acknowledged and retired early
        // (an applied /model) can be followed within the window by another send whose
        // own 'pending' turn this timer must not clear, nor one in another session.
        const ss = get().sessionStates[armedSessionId];
        if (!ss || ss.streamingMessageId !== 'pending' || ss.pendingClientMessageId !== messageId) return;
        // #10113: a flush re-arms this same send's pending turn with its own placeholder
        // (the daemon queued the send behind a CLI start). That turn is not this timer's.
        if (!isOwnArming(ss.messages, thinkingMsg.pendingArm?.token)) return;
        updateSession(armedSessionId, (s) => ({
          messages: filterThinking(s.messages),
          streamingMessageId: null,
          pendingClientMessageId: null,
        }));
      } else {
        if (get().streamingMessageId !== 'pending') return;
        set((s) => ({
          messages: filterThinking(s.messages),
          streamingMessageId: null,
        }));
      }
    }, 5000);
  },

  // NOTE: `raw` WS messages don't carry sessionId — terminal data is always routed
  // to the active session's buffer. Background session output goes to the global
  // buffer only. This is a known protocol limitation; proper per-session routing
  // requires sessionId on raw messages (tracked in subscribe_sessions #1104).
  appendTerminalData: (data) => {
    const activeId = get().activeSessionId;
    set((state) => {
      const updates: Record<string, unknown> = {
        terminalBuffer: (state.terminalBuffer + stripAnsi(data)).slice(-50000),
        terminalRawBuffer: (state.terminalRawBuffer + data).slice(-100000),
      };
      // Also update per-session terminal buffer
      if (activeId && state.sessionStates[activeId]) {
        const ss = state.sessionStates[activeId];
        updates.sessionStates = {
          ...state.sessionStates,
          [activeId]: {
            ...ss,
            terminalRawBuffer: (ss.terminalRawBuffer + data).slice(-100000),
          },
        };
      }
      return updates;
    });
    // Forward raw data to xterm.js via batched write callback
    const cb = get()._terminalWriteCallback;
    if (cb) {
      appendPendingTerminalWrite(data);
    }
  },

  clearTerminalBuffer: () => {
    const activeId = get().activeSessionId;
    set((state) => {
      const base: Record<string, unknown> = { terminalBuffer: '', terminalRawBuffer: '' };
      if (activeId && state.sessionStates[activeId]) {
        base.sessionStates = {
          ...state.sessionStates,
          [activeId]: { ...state.sessionStates[activeId], terminalRawBuffer: '' },
        };
      }
      return base;
    });
    clearTerminalWriteBatching();
  },

  setTerminalWriteCallback: (cb) => {
    set({ _terminalWriteCallback: cb });
  },

  updateInputSettings: (settings) => {
    set((state) => {
      const updated = { ...state.inputSettings, ...settings };
      try { localStorage.setItem(STORAGE_KEY_INPUT_SETTINGS, JSON.stringify(updated)); } catch { /* ignore */ }
      return { inputSettings: updated };
    });
  },

  // #6861 — `#`-prefix composer quick-append. The server owns the target (the
  // session cwd's project CLAUDE.md), so we send only the note text. Like a file
  // mutation this is NOT offline-queued; the confirmation lands via the
  // `append_memory_result` ack (handled in message-handler.ts).
  appendMemory: (note: string) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const payload: Record<string, unknown> = { type: 'append_memory', text: note };
    if (activeSessionId) payload.sessionId = activeSessionId;
    return wsSend(socket, payload) ? 'sent' : false;
  },

  sendInput: (input, wireAttachments, options) => {
    // Check the expanded text before any wire, queue, or optimistic update so
    // every caller gets the same refusal and can retain its unsent input.
    if (input.length > INPUT_DATA_MAX_CHARS) {
      get().addServerError(
        `This message is too long to send (${input.length.toLocaleString('en-US')} characters with everything attached; the limit is ${INPUT_DATA_MAX_CHARS.toLocaleString('en-US')}). Shorten it or remove an attachment.`,
      );
      return false;
    }
    const { socket, activeSessionId, serverCapabilities, sessions } = get();

    // An older server would accept InputSchema's passthrough field and silently
    // drop the selected context. Gate before the optimistic user bubble so the
    // caller can keep the one-shot selection for an actionable retry.
    if (options?.context && serverCapabilities.inputContextV1 !== true) return false;

    const active = get().getActiveSessionState();
    const activeProvider = sessions.find(session => session.sessionId === activeSessionId)?.provider
    const readiness = deriveComposerReadiness(
      active.providerRuntimeInfo,
      providerInputReadinessFallback(activeProvider),
    )
    if (!readiness.canSend) return false

    // Generate a stable messageId once and use it for both the optimistic
    // UI entry and the wire payload. The server adopts it verbatim as the
    // history entry's messageId, which lets reconnect-replay dedup by id
    // instead of (content, timestamp) equality (issue #2902).
    const clientMessageId = options?.clientMessageId || nextMessageId('user');

    // #5939 / #5952: a send while the turn is in progress is QUEUED by the
    // server, not concurrently force-sent. Reflect that optimistically — render
    // the bubble with a "Queued" badge instead of faking a fresh turn.
    //
    // #5952: the busy signal must match EXACTLY what the InputBar shows as busy
    // (`isStreaming || isBusy` → `streamingMessageId !== null || isIdle === false`)
    // so there is no window where the input UI says "busy" (Stop visible, "Type
    // to send follow-up…") yet a send optimistically fakes a fresh turn. `isIdle`
    // is the server-authoritative working flag (#4639); `streamingMessageId`
    // additionally covers the optimistic pre-status window. Either ⇒ queue. The
    // server is authoritative regardless (it queues any mid-turn input and
    // reconciles via message_queued/message_dequeued), so this only keeps the
    // optimistic render honest.
    // #7335: extracted so this and the Auto-mode confirm can no longer drift.
    // `isSessionBusy` — NOT `hasInterruptibleWork` — is correct here: this
    // expression must keep mirroring the InputBar's own `isStreaming || isBusy`
    // (the #5952 invariant above), and a clause the InputBar does not have would
    // re-open exactly the gap that invariant closed. See lib/session-busy.
    const busy = isSessionBusy(active);

    // Show user message immediately (optimistic update + thinking indicator, or
    // a queued badge when busy). #6632: carry the caller-built MessageAttachment
    // previews (composer images → data: URIs, files → chips) onto the optimistic
    // bubble so the transcript shows what was attached.
    get().addUserMessage(input, options?.previewAttachments, { clientMessageId, queued: busy });

    const payload = buildInputMessage({
      input,
      sessionId: activeSessionId,
      attachments: wireAttachments,
      isVoice: options?.isVoice,
      clientMessageId,
      context: options?.context,
    });
    if (activeSessionId) {
      updateSession(activeSessionId, (session) => ({
        inputDeliveries: beginInputDelivery(
          session.inputDeliveries,
          clientMessageId,
          options?.context,
          Date.now(),
          activeSessionId,
        ),
      }));
    }
    let result: 'sent' | 'queued' | 'uncertain' | false;
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6283: socket.readyState can flip OPEN → CLOSING before this synchronous
      // send over a flaky tunnel, so wsSend can throw and return false. Fall
      // through to the offline queue so the frame retries on reconnect instead
      // of leaving a permanently 'sent'-looking bubble that never reached the
      // server.
      result = wsSend(socket, payload) ? 'sent' : (options?.context ? 'uncertain' : enqueueMessage('input', payload));
    } else {
      result = enqueueMessage('input', payload);
    }

    // #3188: clear the inline auto-evaluator clarify prompt once the
    // answer has actually gone over the wire (or been queued for a
    // pending reconnect). Clearing optimistically inside addUserMessage
    // would lose the question if the queue is full and the message is
    // dropped — the operator would be stuck without context to retry.
    //
    // #3899: same idea for an outstanding inactivity warning — once
    // the user's check-in has been sent or queued, dismiss the chip
    // so it doesn't linger while the agent processes the prefab.
    if ((result === 'sent' || result === 'queued') && activeSessionId) {
      const ss = get().sessionStates[activeSessionId];
      if (ss?.pendingEvaluatorClarify || ss?.inactivityWarning) {
        updateActiveSession((curr) => {
          const patch: Partial<SessionState> = {};
          if (curr.pendingEvaluatorClarify) patch.pendingEvaluatorClarify = null;
          if (curr.inactivityWarning) patch.inactivityWarning = null;
          return patch;
        });
      }
    }
    return result;
  },

  sendInterrupt: (sessionId?: string, options?: { confirmed?: boolean }) => {
    const { socket, activeSessionId } = get();
    // #5272: an explicit sessionId (Control Room drill-down) wins over the
    // active session, so an operator can interrupt a repo's session without
    // first making it active.
    const sid = sessionId ?? activeSessionId;
    // #9708: an interrupt is delivered now or not at all. Without an open socket it
    // is refused before anything else happens: it is not held for a reconnect (it
    // would land seconds later on a turn the person may no longer mean to end), the
    // confirm dialog is not opened for a Stop that cannot be sent, and nothing is
    // touched locally, so the turn and its queued follow-ups still look like what
    // they are on the daemon. The Stop button is disabled in this state; this is
    // what the other doors (Cmd+., the palette, the Control Room) get.
    // #9708: ONE answer for a Stop that was not sent, for every door (the composer's Stop and Escape,
    // Cmd+., the palette's Interrupt, the Control Room's Interrupt turn, the "Stop this turn?" dialog):
    // close a confirm dialog that can no longer send, and, when a turn really is running, say so with
    // the Stop sentence for the phase (a plain one when the phase is connected but the frame was
    // refused). A Stop pressed with nothing running stays silent, as it always was.
    const notSent = (): false => {
      if (get().pendingInterruptConfirm) set({ pendingInterruptConfirm: null });
      const running = sid ? get().sessionStates[sid] : undefined;
      if (running && hasInterruptibleWork(running, Date.now())) {
        const message = deriveStopDisabledReason(get().connectionPhase) ?? 'Stop was not sent. The turn may still be running.';
        // Repeated presses do not stack the same notice: skip it while it is still the newest one on screen.
        const shown = get().serverErrors;
        if (shown.length === 0 || shown[shown.length - 1]!.message !== message) {
          // #9844: its own id prefix is what the reconnect sweep finds it by.
          get().addServerError(message, undefined, 'warning', undefined, STOP_NOT_SENT_ID_PREFIX);
        }
      }
      return false;
    };
    if (!(socket && socket.readyState === WebSocket.OPEN)) return notSent();
    // #8703: the single door for every dashboard Stop (Escape, the Stop button,
    // Cmd+., the palette, the Control Room). Before the turn's first output a
    // Stop ends it before it starts, so ask first: park the target for the
    // dialog and send NOTHING (queue untouched) until it comes back confirmed.
    if (!options?.confirmed && sid) {
      const target = get().sessionStates[sid];
      if (target && isAwaitingFirstOutput(target)) {
        set({ pendingInterruptConfirm: { sessionId: sid } });
        return 'confirm';
      }
    }
    if (get().pendingInterruptConfirm) set({ pendingInterruptConfirm: null });
    const payload: Record<string, unknown> = { type: 'interrupt' };
    if (sid) payload.sessionId = sid;
    // #6308: wsSend returns false on a closing socket. Nothing has been touched
    // yet, so the turn keeps looking like the running turn it still is, and the
    // interrupt is not queued for later (#9708).
    if (!wsSend(socket, payload)) return notSent();
    // #5938/#9795 — Stop discards the outgoing queue on the daemon (server policy #5936),
    // and the daemon says so for each follow-up it discards: `message_dequeued` with
    // reason `interrupted` has been sent since the queue's first commit (#5941). So this
    // page does NOT guess at the press: nothing is removed, marked or cleared here, exactly as
    // on a page that is only watching. The `interrupted` frame marks the held bubble "Not
    // sent", takes it out of the queue and adds the one notice; a `flush` (the turn ended
    // first and the follow-up went to the model) leaves it an ordinary sent message; and a
    // reconnect reconciles through the queue snapshot.
    return 'sent';
  },

  dismissInterruptConfirm: () => {
    if (get().pendingInterruptConfirm) set({ pendingInterruptConfirm: null });
  },

  // #5272 (Control Room Phase 2a): cancel one in-flight activity node (a
  // subagent) by its entry id. The server's terminal activity_delta updates the
  // tree; a failure comes back as a session_error (surfaced by the existing
  // handler). cancel_activity is intentionally NOT queued offline — a cancel
  // that drains seconds later races the activity finishing — so we only mark the
  // node "cancelling" when the request is actually on the wire (#5277).
  sendCancelActivity: (activityId: string, sessionId?: string) => {
    const { socket, activeSessionId } = get();
    const sid = sessionId ?? activeSessionId;
    // #5277: tag the request with an opaque requestId the server echoes on the
    // cancel_activity_ack / CANCEL_ACTIVITY_FAILED so the dashboard can correlate.
    const requestId = `cancel-${nextMessageId()}`;
    const payload: Record<string, unknown> = { type: 'cancel_activity', activityId, requestId };
    if (sid) payload.sessionId = sid;
    if (sid && socket && socket.readyState === WebSocket.OPEN) {
      // #6308: send BEFORE marking the node "cancelling" — wsSend can throw and
      // return false on a closing socket, and marking first would strand the node
      // "Cancelling…" with no ack/failure ever arriving (the same hazard the offline
      // branch below avoids for non-queueable cancel_activity). Only mark once the
      // frame is genuinely on the wire.
      if (!wsSend(socket, payload)) return false;
      // Key by `${sessionId}:${activityId}` — activity ids (toolUseIds) are only
      // unique within a session, so a global activityId-only set would let one
      // session's cancel disable/clear another's identically-ided node (#5277).
      const cancelling = new Set(get().cancellingActivityIds);
      cancelling.add(`${sid}:${activityId}`);
      set({ cancellingActivityIds: cancelling });
      return 'sent';
    }
    return enqueueMessage('cancel_activity', payload);
  },

  // #5943 (epic #5935 ④): cancel one QUEUED send-while-busy follow-up by its
  // clientMessageId (the optimistic bubble id). Like cancel_activity, it is NOT
  // queued offline — a cancel that drains after a reconnect races the flush — so
  // it fires only on a live socket. Optimistically removes the local queued
  // entry so the badge clears immediately; the server's authoritative
  // message_dequeued(reason: 'cancelled') is idempotent with this removal.
  sendCancelQueued: (clientMessageId: string, sessionId?: string) => {
    const { socket, activeSessionId } = get();
    const sid = sessionId ?? activeSessionId;
    // #9955: an input still in the offline buffer (a send made while disconnected, held back
    // until `claude_ready`) never reached the daemon, so there is nothing to cancel there. Take
    // it out of the buffer so it can never be sent, and settle the page locally: the delivery
    // record is cancelled, the Queued entry and the bubble go (what a cancel the daemon
    // answers does). No `cancel_queued` frame goes out, and no snapshot speaks for this entry.
    if (removeBufferedInput(clientMessageId)) {
      if (sid && get().sessionStates[sid]) {
        updateSession(sid, (ss) => ({
          inputDeliveries: cancelInputDelivery(ss.inputDeliveries, clientMessageId),
          queuedMessages: removeQueuedMessage(ss.queuedMessages ?? [], clientMessageId),
          messages: removeFollowUpBubble(ss.messages, clientMessageId),
        }));
      }
      return 'sent';
    }
    if (!(socket && socket.readyState === WebSocket.OPEN)) return false;
    const payload: Record<string, unknown> = { type: 'cancel_queued', clientMessageId };
    if (sid) payload.sessionId = sid;
    // #6308: cancel_queued is NOT offline-queueable — send BEFORE the optimistic drop
    // and bail on a closing-socket failure (wsSend → false). Dropping first then
    // failing would strand the server's queued message (it flushes next turn) while
    // the local bubble is gone — an orphaned turn. Leaving it keeps the cancel retryable.
    if (!wsSend(socket, payload)) return false;
    // Optimistically remove from the TARGET session's queue (updateSession, not
    // updateActiveSession) so a future cross-session cancel — `sid` resolved
    // from an explicit sessionId rather than the active one — clears the right
    // queue, not whichever session happens to be active.
    // #9824: the bubble and its queue entry stay until the daemon answers. The daemon's
    // `message_dequeued` is the verdict: `cancelled` marks the bubble "Not sent" on every
    // page, and a Stop that got there first (`interrupted`) does the same, so the page
    // that pressed Cancel ends exactly as a second page and a rebuilt one do. Dropping the
    // bubble here, before the answer, made the pressing page differ from both. Only the
    // delivery record is cancelled now: a cancelled message must never be re-sent.
    if (sid && get().sessionStates[sid]) {
      // #9955: mark the entry as cancelled by the person. If the daemon never acknowledged
      // it (still 'pending') and answers this cancel with a snapshot that does not list it,
      // the snapshot reconcile removes it on that evidence; an uncancelled pending entry
      // (in flight) is still left alone.
      updateSession(sid, (ss) => ({
        inputDeliveries: cancelInputDelivery(ss.inputDeliveries, clientMessageId),
        queuedMessages: markQueuedCancelRequested(ss.queuedMessages ?? [], clientMessageId),
      }));
    }
    return 'sent';
  },

  // #3068 — manual prompt evaluator. Returns a Promise that resolves with the
  // evaluator's result when the server replies, or rejects on disconnect /
  // 60s timeout. The 60s ceiling is generous: an opus + thinking call plus
  // network typically finishes in 5-10s, but we don't want a hung request to
  // leak an entry into the pending Map indefinitely.
  evaluateDraft: (draft: string): Promise<EvaluatorResultPayload> => {
    const { socket, activeSessionId } = get();
    const requestId = `eval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    return new Promise<EvaluatorResultPayload>((resolve, reject) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        reject(new Error('Not connected to server'));
        return;
      }

      const payload: Record<string, unknown> = { type: 'evaluate_draft', draft, requestId };
      if (activeSessionId) payload.sessionId = activeSessionId;
      // #8086: attempt the send BEFORE arming the timeout / pending-map entry,
      // mirroring setPermissionMode (#6321) / sendMcpServerOp (#8085). A send that
      // fails the OPEN→CLOSING TOCTOU (wsSend -> false, #6283) has no server
      // round-trip coming, so waiting out the full 60s timeout and then rejecting
      // with the misleading "timed out" message is wrong for something already
      // known to have failed synchronously — reject immediately instead. A send
      // that THROWS (a serialization bug — #6283 keeps those loud) is not caught
      // here: nothing has been armed yet at this point, so the throw simply
      // propagates and the Promise constructor rejects with it — there is nothing
      // to roll back.
      if (!wsSend(socket, payload)) {
        reject(new Error('Not connected to server'));
        return;
      }

      const timeoutId = window.setTimeout(() => {
        cancelEvaluatorRequest(requestId);
        reject(new Error('Evaluator request timed out after 60s'));
      }, 60_000);

      registerEvaluatorRequest(requestId, { resolve, reject, timeoutId });
    });
  },

  sendPermissionResponse: (requestId: string, decision: PermissionDecision, editedInput?: PermissionEditedInput | null, reason?: string) => {
    const { socket } = get();
    // #5699 — refuse to answer a permission prompt while disconnected. A
    // permission request is NOT safely queueable: the server expires the pending
    // request when the socket drops, so the old `enqueueMessage` path either
    // dropped the answer or replayed it against a dead request — and
    // `markPermissionResolved` below would flip the prompt to "answered" even
    // though the server never received it. That's the #5699 silent-loss bug
    // (you tap Allow on a cached/disconnected session and nothing happens, but
    // the UI says you answered). Returning false leaves the prompt un-answered
    // and actionable; the answer buttons + keyboard shortcuts gate on `connected`
    // in PermissionPrompt.tsx (respond()) so the operator gets clear feedback
    // rather than a dead click.
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    // allowSession: wire decision is still 'allow' — session-scoped behaviour
    // is implemented client-side via a follow-up set_permission_rules message.
    // #6771 allowAlways: sent VERBATIM — the server persists a durable
    // per-project rule (permission-manager.js), no follow-up needed. (The schema
    // accepts 'allow' | 'allowAlways' | 'deny'.)
    const wireDecision = decision === 'allowSession' ? 'allow' : decision;
    // #6543 (feature B): the operator's per-hunk / command edits ride along on an
    // approve. Only sent when present (a plain Allow omits it); the server
    // whitelists which fields it can substitute (permission-manager.js
    // mergeEditedInput).
    // #6773: a free-text deny reason rides along on a deny only — the server
    // bounds + redacts it and feeds it back to the agent as the denial message.
    // Bounded here too (DENY_REASON_MAX_LENGTH, mirrors the server's
    // MAX_DENY_REASON_LEN / the wire schema's `.max(2000)`) so an over-long
    // reason can't be silently rejected by the wire schema and drop the deny.
    const trimmedReason = typeof reason === 'string' ? reason.trim().slice(0, DENY_REASON_MAX_LENGTH) : '';
    const payload = {
      type: 'permission_response',
      requestId,
      decision: wireDecision,
      // #8517: say WHICH allow this was, so the daemon's permission_resolved echo and
      // its journal name it too (a plain `allow` there grouped it with one-time
      // allows). A label only: the session rule is the set_permission_rules below.
      ...(decision === 'allowSession' ? { scope: 'session' } : {}),
      ...(editedInput && Object.keys(editedInput).length > 0 && wireDecision !== 'deny' ? { editedInput } : {}),
      ...(wireDecision === 'deny' && trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
    };
    // #6308: the socket can flip OPEN → CLOSING before this synchronous send (wsSend
    // → false). Bail BEFORE markPermissionResolved/markPromptAnswered — otherwise the
    // bubble flips to "answered" while the server never saw the frame and auto-denies
    // on timeout, exactly the #5699 silent-loss symptom this function's disconnected
    // guard above was written to prevent. Returning false keeps the prompt actionable.
    if (!wsSend(socket, payload)) return false;
    const result: 'sent' | 'queued' | false = 'sent';
    // Persist the decision in the store so PermissionPrompt renders its
    // answered state across remounts (#2833 — tab switch regression).
    get().markPermissionResolved(requestId, decision);
    // #6222: also mark the prompt ChatMessage `answered`. markPermissionResolved
    // only records the decision in the `resolvedPermissions` map — which flips
    // the bubble's answered UI but is NOT consulted by the shared pending-count
    // derivation (`isLivePermissionPrompt` keys on `m.answered`). Without this,
    // answering a permission FROM THE CHAT STREAM (the inline PermissionPrompt,
    // which calls only sendPermissionResponse) left the "N pending" header
    // indicator (#5667) and the dock badge (#6184) stuck. This makes
    // sendPermissionResponse the single choke point that clears the count for
    // every caller. Store the canonical decision TOKEN ('allow' | 'deny' |
    // 'allowSession'), not a display label — consumers treat `m.answered` as a
    // decision enum (App.tsx's gatedQuestionIds gate checks
    // `=== 'allow' | 'allowSession'`; PermissionPrompt/ChildAgentEventList map
    // the token to an "Allowed"/"Denied" label for display). Additive to the
    // bubble — PermissionPrompt reads answered from resolvedPermissions, not this.
    get().markPromptAnsweredByRequestId(requestId, decision);
    // Auto-switch to the session that owns this prompt (if different from active).
    // Prefer sessionNotifications lookup (covers prompts stored before sessionStates[sid] existed),
    // fall back to scanning sessionStates messages.
    const { activeSessionId, sessionStates, sessionNotifications } = get();
    const notifMatch = sessionNotifications.find((n) => n.requestId === requestId);
    const targetSid = notifMatch?.sessionId
      ?? Object.entries(sessionStates).find(([, ss]) => ss.messages.some((m) => m.requestId === requestId))?.[0];
    // #7466 — the owner id must still be a session the operator HAS. Both lookup
    // sources outlive the session: `sessionNotifications` is never pruned on
    // close, and `sessionStates` retains a closed session's transcript. Answering
    // a STALE prompt (session closed, or a daemon restart regenerated ids) used
    // to hand `switchSession` a dead id, leaving the SessionBar with every tab
    // unselected (`isActive: s.sessionId === activeSessionId` in App.tsx) and no
    // way back except clicking a tab.
    //
    // #7475 — the membership check that used to sit HERE now lives inside
    // `switchSession`, which is the choke point every caller shares. It was
    // deleted rather than kept as belt-and-braces on purpose: a second copy is
    // the thing that made three other call sites unguarded in the first place,
    // and the one that drifts is always the copy. The behaviour is unchanged and
    // is still pinned, by `permission-response-dead-session.test.ts` and by
    // cell 1 of `switch-session-membership.test.ts`.
    // #8875 — `allowStarting`: a session that is asking for permission is live; the
    // operator is answering it, so the starting refusal must not strand the answer.
    if (targetSid && targetSid !== activeSessionId) get().switchSession(targetSid, { allowStarting: true });
    // For allowSession: send a follow-up set_permission_rules to register
    // auto-approval for this tool. Skip tools the server won't accept as
    // auto-allow rules (execution/network tools). Mirrors the mobile app
    // pattern at packages/app/src/store/connection.ts:924 (#2834).
    if (decision === 'allowSession' && socket && socket.readyState === WebSocket.OPEN) {
      const sessionId = targetSid ?? activeSessionId;
      if (sessionId) {
        const ss = get().sessionStates[sessionId];
        const permMsg = ss?.messages.find((m) => m.requestId === requestId && m.type === 'prompt');
        const permissionTool = permMsg?.tool;
        if (permissionTool && RULE_ELIGIBLE_TOOLS.has(permissionTool)) {
          const currentRules = ss?.sessionRules ?? [];
          wsSend(socket, {
            type: 'set_permission_rules',
            sessionId,
            rules: [...currentRules, { tool: permissionTool, decision: 'allow' }],
          });
        }
      }
    }
    return result;
  },

  markPermissionResolved: (requestId: string, decision: PermissionDecision) => {
    set((state) => ({
      // #2838: cap map size to prevent unbounded growth across long sessions.
      resolvedPermissions: capResolvedPermissions(state.resolvedPermissions, requestId, decision),
    }));
  },

  dismissExpiredPermission: (requestId: string) => {
    set((state) => ({
      // Same LRU cap as resolvedPermissions (#2838): unbounded growth over a long run.
      dismissedExpiredPermissions: capResolvedPermissions<true>(state.dismissedExpiredPermissions, requestId, true),
    }));
  },

  // #6772/#6829 — replace the active session's session-scoped rule set (the
  // SettingsPanel "Session Rules" viewer's remove / clear-all). Strips the
  // client-only `persist` marker — the server's PermissionRuleSchema accepts only
  // { tool, decision }. Mirrors the mobile SettingsScreen action.
  setPermissionRules: (rules: PermissionRule[]) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) return;
    const bare = rules.map((r) => ({ tool: r.tool, decision: r.decision }));
    wsSend(socket, { type: 'set_permission_rules', sessionId: activeSessionId, rules: bare });
  },

  // #6772/#6829 — replace the active session's DURABLE per-project rule set
  // (remove a persistent rule by sending the reduced list, or clear all with []).
  // Session rules are left untouched: we re-send the current sessionRules so the
  // server's single set_permission_rules handler doesn't clobber them. Mirrors the
  // mobile SettingsScreen action.
  setProjectPermissionRules: (projectRules: PermissionRule[]) => {
    const { socket, activeSessionId, sessionStates } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) return;
    const ss = sessionStates[activeSessionId];
    const bare = (rs?: PermissionRule[]) => (rs ?? []).map((r) => ({ tool: r.tool, decision: r.decision }));
    wsSend(socket, {
      type: 'set_permission_rules',
      sessionId: activeSessionId,
      rules: bare(ss?.sessionRules),
      projectRules: bare(projectRules),
    });
  },

  // #6824 — enable/disable an already-configured MCP server for the active
  // session (BYOK lane). Broadcast-driven: the server re-emits `mcp_servers`
  // with the new per-server status on success, which drives the SidebarMcpView
  // toggle to the truth (no optimistic store mutation → no stale state to roll
  // back on a rejection). A `requestId` is attached so a rejection correlates
  // in the server log; capability rejections never reach here because the
  // toggle is gated on `server.canToggle`. No-op when the socket is closed or
  // there is no active session — mirrors setPermissionRules' silent guard.
  setMcpServerEnabled: (server: string, enabled: boolean) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) return;
    const requestId = `set-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    wsSend(socket, {
      type: 'set_mcp_server_enabled',
      sessionId: activeSessionId,
      server,
      enabled,
      requestId,
    });
  },

  // #6822 — submit a pasted OAuth authorization code for a remote MCP server that
  // reported `oauth-required` (BYOK lane). Broadcast-driven: the server redeems
  // the code, reconnects the server authenticated, and re-emits `mcp_servers`
  // with the new status (which drives SidebarMcpView back to `connected` or, on
  // failure, leaves it `oauth-required`). A `requestId` correlates a rejection
  // in the server log. No-op when the socket is closed or there is no active
  // session — mirrors setMcpServerEnabled's silent guard. The code is never
  // stored client-side.
  submitMcpAuthCode: (server: string, code: string) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) return;
    if (!code || !code.trim()) return;
    const requestId = `mcp-auth-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    wsSend(socket, {
      type: 'submit_mcp_auth_code',
      sessionId: activeSessionId,
      server,
      code: code.trim(),
      requestId,
    });
  },

  // #6999 — add a brand-new MCP server to the active session's config (BYOK
  // lane; server-side strict-primary gated — `client.isPrimaryToken === true`
  // — MCP_CONFIG_FORBIDDEN_NON_PRIMARY_CLIENT otherwise — and requires the
  // daemon's first-use spawn-trust prompt before the server is actually
  // spawned, whatever the response). There is no dedicated result type on
  // this request: `callback` fires exactly once via sendMcpServerOp's
  // four-way race (a matching `error`, a stamped `mcp_servers` receipt or
  // legacy list containing `name`, a timeout, or an immediate NOT_CONNECTED when
  // the send itself fails the OPEN→CLOSING TOCTOU — #7029, see
  // message-handler.ts), so a submit button's spinner always clears.
  // `config` is never logged anywhere in this path — it may carry secrets in
  // `env`/`headers`.
  addMcpServer: (
    name: string,
    config: McpServerConfigInput,
    scope: McpConfigScope,
    callback: (result: McpServerOpResult) => void,
  ) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) {
      callback({ ok: false, code: 'NOT_CONNECTED', message: 'Not connected to the daemon.' });
      return;
    }
    const requestId = `add-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    sendMcpServerOp(
      socket,
      requestId,
      { op: 'add', name, sessionId: activeSessionId },
      { type: 'add_mcp_server', sessionId: activeSessionId, name, config, scope, requestId },
      callback,
    );
  },

  // #6999 — permanently remove a configured MCP server from the active
  // session's config (BYOK lane; same strict-primary gate as addMcpServer).
  // Same four-way `callback` resolution (see addMcpServer above), but success
  // is the `mcp_servers` copy the daemon stamps with this request's `requestId`
  // and sends only to this socket (#8561): a successful remove can leave `name`
  // in the list (removing the in-effect definition promotes the one it
  // shadowed), so absence from the list is not required. An older daemon that
  // does not stamp is still resolved by an unstamped list without `name`.
  removeMcpServer: (
    name: string,
    scope: McpConfigScope,
    callback: (result: McpServerOpResult) => void,
  ) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) {
      callback({ ok: false, code: 'NOT_CONNECTED', message: 'Not connected to the daemon.' });
      return;
    }
    const requestId = `remove-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    sendMcpServerOp(
      socket,
      requestId,
      { op: 'remove', name, sessionId: activeSessionId },
      { type: 'remove_mcp_server', sessionId: activeSessionId, name, scope, requestId },
      callback,
    );
  },

  // #6772 — pull the permission audit history for the active session. Sets the
  // loading flag; the reply (`permission_audit_result`) lands in `permissionAudit`
  // (handlePermissionAuditResult). The server filters by sessionId when provided.
  queryPermissionAudit: () => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    set({ permissionAuditLoading: true, permissionAuditError: false });
    const msg: Record<string, unknown> = { type: 'query_permission_audit' };
    if (activeSessionId) msg.sessionId = activeSessionId;
    wsSend(socket, msg);
  },

  sendUserQuestionResponse: (
    answer: string | Record<string, string | string[]> | { otherLabel: string; freeformText: string },
    toolUseId?: string,
  ) => {
    const { socket, activeSessionId, sessionStates } = get();
    // #4604 Chunk B / #4621 / #4651 / #4735 — split the wire payload by call shape:
    // - string `answer`: legacy single-question / free-text path. Wire
    //   shape stays `{ type, answer, toolUseId? }` so older servers
    //   keep working without schema migration.
    // - Record `answer`: multi-question form. Populate the `answers`
    //   field (`UserQuestionResponseSchema` accepts
    //   `Record<string, string | string[]>` per #4621) AND a string
    //   `answer` summary so a server running an older build that only
    //   reads `answer` falls through to its default-to-option-1 path
    //   (a noisy WARN in chroxy.log) instead of stalling the form.
    //   Multi-select values flow through as native arrays — the
    //   summary helper flattens them to comma-joined labels so the
    //   string-only `answer` field stays readable.
    //
    //   Delegate to `formatQuestionAnswerSummary` so the legacy
    //   JSON-stringified array envelope (pre-#4621 wire: a single
    //   value like `'["App","Tests"]'` for multi-select) is also
    //   flattened here — otherwise the terminal echo + the required
    //   string `answer` field can leak `["App","Tests"]` JSON syntax
    //   when mixed-version rehydrated state replays an old answersMap.
    //   The helper detects array-shaped values AND JSON-stringified
    //   arrays and renders both the same way (comma-joined labels).
    // - {otherLabel, freeformText} (#4651): single-question Other path.
    //   `answer` carries the Other option's label so the server can
    //   resolve it to a 1-indexed digit; `freeformText` carries the
    //   typed text so the server can drive a two-stage TUI write
    //   (digit → text-input prompt → freeform text + Enter). Older
    //   servers that ignore `freeformText` fall through to the legacy
    //   path and type the label literally — a clean degradation.
    // Copilot review (#4753): tighten the freeform-shape detection to
    // avoid misclassifying a multi-question Record whose question keys
    // happen to be literally "freeformText" and "otherLabel" (rare, but
    // possible if the model phrases a question that way). The freeform
    // shape is an object with EXACTLY those two keys AND both string
    // values — anything else falls through to the multi-question path.
    //
    // #4901: the shape check now lives in `@chroxy/store-core/freeform-answer`
    // (single source of truth, mobile already migrated in #4875 / PR #4900).
    // The `value is OtherFreeformAnswer` narrowing means the post-detection
    // accesses (`answer.otherLabel`, `answer.freeformText`) no longer need
    // `as { otherLabel: string; freeformText: string }` casts.
    const freeform = isFreeformAnswer(answer);
    const isMultiAnswer = !freeform && typeof answer !== 'string';
    let answerSummary: string;
    if (freeform) {
      answerSummary = answer.freeformText;
    } else {
      // Delegate to the shared summary helper so multi-question Records
      // (and the legacy JSON-stringified array envelope from #4621) both
      // render consistently — comma-joined labels for multi-select, no
      // leaked JSON syntax in the terminal echo or wire `answer` field.
      answerSummary = formatQuestionAnswerSummary(
        answer as string | Record<string, string | string[]>,
      );
    }
    const payload: Record<string, unknown> = { type: 'user_question_response', answer: freeform
      ? answer.otherLabel
      : answerSummary };
    if (isMultiAnswer) {
      payload.answers = answer;
    }
    if (freeform) {
      payload.freeformText = answer.freeformText;
    }
    if (toolUseId) payload.toolUseId = toolUseId;
    // #4296: echo the resolved answer to the terminal buffer so the Output
    // tab shows a visible "User answered: X" line between the AskUserQuestion
    // tool_input JSON and the next event. Cyan (\x1b[36m) distinguishes the
    // line from yellow user-prompt echoes (\x1b[33m in sendInput). Skipped
    // for empty answers — nothing meaningful to render. Fires before the
    // wire send so the echo is present even when the socket queues.
    // #5835 (PR2): suppress for claude-tui — same reason as the prompt echo
    // above (the live PTY mirror must not get a synthetic line at its cursor).
    if (answerSummary && !activeSessionIsClaudeTui(get)) {
      get().appendTerminalData(`\r\n\x1b[36m> User answered: ${answerSummary}\x1b[0m\r\n`);
    }
    // #4312: optimistically flip the active session into "running" so the
    // ActivityIndicator + per-session busy dot light up immediately on
    // answer-send, matching the symmetry of sendInput. Without this, the
    // dashboard reads idle in the gap between answer-send and the next
    // server-emitted stream/tool event, making the answer look dropped.
    // Once a server event arrives, the bump is a no-op (server is
    // authoritative); the timestamp is overwritten in dispatch-activity.
    //
    // #4465: also drop the matching activeTools entry. In TUI sessions,
    // claude TUI may not emit PostToolUse for some AskUserQuestion shapes
    // (v0.9.12 empirical), so the server never sends tool_result and the
    // dashboard's footer pill ticks `Running AskUserQuestion · Nm Ns`
    // indefinitely. Drop the entry optimistically when the user answers
    // so the pill clears within ~1s of the answer landing. If the server
    // does later emit tool_result for the same toolUseId, sharedToolResult
    // is idempotent on missing entries — no double-clear, no re-append.
    //
    // Skipped when toolUseId is absent (free-text question prompts that
    // didn't carry a tool pairing) so the server stays authoritative for
    // any in-flight tools.
    if (activeSessionId && sessionStates[activeSessionId]) {
      updateActiveSession((ss) => {
        const patch: Partial<typeof ss> = {
          isIdle: false,
          lastClientActivityAt: Date.now(),
        };
        if (toolUseId) {
          patch.activeTools = ss.activeTools.filter(t => t.toolUseId !== toolUseId);
          // #4499: also patch the matching `tool_use` ChatMessage in
          // messages[] so the messages-walk fallback
          // (ActivityIndicator.findInFlightToolUse) stops surfacing the
          // unresolved AskUserQuestion the moment activeTools is empty.
          // Without this patch the walk picks it back up (toolResult is
          // undefined because PostToolUse never fired in the TUI case) and
          // the "Running AskUserQuestion · Ns" pill re-appears via the
          // fallback path immediately after the activeTools clear.
          //
          // Sentinel `'(resolved by user)'` mirrors the answered-bubble
          // semantic and is not interpreted as content by any renderer —
          // only the existence-check in findInFlightToolUse matters.
          // sharedToolResult will OVERWRITE this if the server eventually
          // does emit tool_result for the same toolUseId; we never lose
          // server data, only fill in the gap.
          let patched = false;
          const nextMessages = ss.messages.map(m => {
            if (m.id === toolUseId && m.type === 'tool_use' && m.toolResult === undefined) {
              patched = true;
              return { ...m, toolResult: '(resolved by user)' };
            }
            return m;
          });
          if (patched) patch.messages = nextMessages;
        }
        return patch;
      });
    }
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6308: wsSend can return false on a closing socket; fall through to the
      // offline queue so the answer retries on reconnect rather than reporting a
      // 'sent' that never reached the server while the optimistic isIdle/activeTools
      // flips above already make the form look resolved.
      if (wsSend(socket, payload)) return 'sent';
    }
    return enqueueMessage('user_question_response', payload);
  },

  markPromptAnswered: (messageId: string, answer: string) => {
    const { activeSessionId, sessionStates } = get();
    const now = Date.now();

    if (activeSessionId && sessionStates[activeSessionId]) {
      updateActiveSession((ss) => ({
        messages: ss.messages.map((m) =>
          m.id === messageId ? { ...m, answered: answer, answeredAt: now } : m
        ),
      }));
    } else {
      set((state) => ({
        messages: state.messages.map((m) =>
          m.id === messageId ? { ...m, answered: answer, answeredAt: now } : m
        ),
      }));
    }
  },

  markPromptAnsweredByRequestId: (requestId: string, answer: string) => {
    const { sessionStates } = get();
    const now = Date.now();

    // Search all sessions (cross-session banners may answer prompts in background sessions)
    for (const [sid, ss] of Object.entries(sessionStates)) {
      if (ss.messages.some((m) => m.requestId === requestId)) {
        set((state) => ({
          sessionStates: {
            ...state.sessionStates,
            [sid]: {
              ...state.sessionStates[sid]!,
              messages: state.sessionStates[sid]!.messages.map((m) =>
                m.requestId === requestId ? { ...m, answered: answer, answeredAt: now } : m
              ),
            },
          },
        }));
        return;
      }
    }

    // Fallback: check legacy flat messages
    set((state) => ({
      messages: state.messages.map((m) =>
        m.requestId === requestId ? { ...m, answered: answer, answeredAt: now } : m
      ),
    }));
  },

  setModel: (model: string) => {
    const { socket, activeSessionId } = get();
    // #5711: remember the model we're switching FROM so a server
    // MODEL_NOT_APPLIED rejection (e.g. a mid-turn no-op, #5696) can roll the
    // optimistic update below back, instead of leaving the dropdown showing a
    // model the session never actually switched to.
    const previousModel = (activeSessionId && get().sessionStates[activeSessionId])
      ? (get().sessionStates[activeSessionId]!.activeModel ?? null)
      : (get().activeModel ?? null);
    if (socket && socket.readyState === WebSocket.OPEN) {
      // Correlate the optimistic update with the server's ack/rejection. The
      // requestId rides set_model's passthrough schema; the server echoes it on
      // a MODEL_NOT_APPLIED error so the handler can revert the right request.
      const requestId = `set-model-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const payload: Record<string, unknown> = { type: 'set_model', model, requestId };
      if (activeSessionId) payload.sessionId = activeSessionId;
      // #8086: gate the pending registration AND the optimistic update below on
      // wsSend's return, mirroring setPermissionMode (#6321) / setNotificationPrefsCategory
      // (#6310) — if wsSend returns false (the OPEN→CLOSING TOCTOU, #6283) there is no
      // server round-trip coming, so a MODEL_NOT_APPLIED rejection can never arrive to
      // revert the dropdown. Bailing here keeps a failed send from leaving a phantom
      // activeModel the session never switched to, or an orphaned pending revert entry
      // with no timeout backstop (registerModelChangeRequest's map only clears on a
      // matching error, disconnect, or 16-entry FIFO eviction).
      if (!wsSend(socket, payload)) return;
      registerModelChangeRequest(requestId, { sessionId: activeSessionId, previousModel });
    }
    // Mirror the optimistic-update pattern from setPermissionMode (#3693)
    // so the controlled <select> doesn't briefly snap back to the prior
    // value while waiting for the server's `model_changed` broadcast. With
    // NO open socket we keep this offline behavior: still flip locally (no
    // round-trip is pending, so nothing to register).
    if (activeSessionId && get().sessionStates[activeSessionId]) {
      updateActiveSession(() => ({ activeModel: model }));
    } else {
      set({ activeModel: model });
    }
  },

  setPermissionMode: (mode: string) => {
    const { socket, activeSessionId } = get();
    // `auto` (bypass-permissions) is destructive — confirm before sending.
    // window.confirm is synchronous and avoids the missing-modal gap that
    // previously left the dropdown stuck on the prior selection (#3693).
    // Confirmed BEFORE updating any state so a cancel leaves the mode untouched.
    if (mode === 'auto') {
      // #5609: word the confirm to match the ACTUAL consequence for the
      // active session's provider. On CLI a mid-turn switch interrupts the
      // running turn (subprocess respawn — the #3729 panic-button); on SDK/TUI
      // it applies in-place. Sourced from the provider capability so the copy
      // never silently differs from what actually happens.
      const state = get();
      const activeSession = activeSessionId
        ? state.sessions.find((s) => s.sessionId === activeSessionId)
        : undefined;
      const activeProvider = activeSession?.provider ?? null;
      const caps = state.availableProviders.find(
        (p) => p.name === activeProvider,
      )?.capabilities;
      // Bind the guarantee to the active provider itself. The mode roster can
      // briefly still describe the previous session during a session switch.
      const enforcement = caps?.permissionFloor === true ? 'chroxy' : 'unknown';
      // #7335: ask the ONE busy predicate, not `!!streamingMessageId`. The
      // #554 stream-split CLEARS streamingMessageId when a permission prompt
      // arrives, so the old read reported "nothing in flight" for a session
      // PAUSED on a prompt — and being prompted is exactly why a user reaches
      // for "skip all prompts". The benign copy was therefore shown in the one
      // state where confirming silently kills the turn on claude-cli.
      const isBusy = hasInterruptibleWork(get().getActiveSessionState(), Date.now());
      const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(
            buildAutoModeConfirmMessage({
              interruptsTurn: caps?.interruptsTurnOnAutoSwitch,
              isBusy,
              enforcement,
            }),
          )
        : true;
      if (!ok) return { status: 'declined' };
    }
    // #5716: remember the mode we're switching FROM, keyed by a requestId the
    // server echoes on a PERMISSION_MODE_NOT_APPLIED rejection, so the error
    // handler can roll the optimistic update below back instead of leaving the
    // dropdown showing a mode the session never entered (a phantom bypass is the
    // dangerous case). Read the live optimistic target, mirroring the write below.
    const previousMode = (activeSessionId && get().sessionStates[activeSessionId])
      ? (get().sessionStates[activeSessionId]!.permissionMode ?? null)
      : (get().permissionMode ?? null);
    const requestId = `set-perm-mode-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Send with confirmed:true for `auto` so the server skips its own confirmation
    // round-trip and broadcasts `permission_mode_changed` directly.
    const payload: Record<string, unknown> = mode === 'auto'
      ? { type: 'set_permission_mode', mode, confirmed: true, requestId, requestAck: true }
      : { type: 'set_permission_mode', mode, requestId, requestAck: true };
    if (activeSessionId) payload.sessionId = activeSessionId;
    // #6321: when the socket is OPEN we attempt the send and gate the pending
    // registration on its result — if wsSend returns false (the OPEN→CLOSING TOCTOU
    // #6293/#6308/#6310 harden against) there's no server round-trip, so a
    // PERMISSION_MODE_NOT_APPLIED rejection never arrives to revert. Bailing keeps a
    // failed send from leaving a phantom permissionMode (a phantom `auto`/bypass is
    // the dangerous case) or an orphaned pending request. With NO open socket we
    // keep the #3693 offline behavior: still flip locally so the controlled
    // <select> reflects the choice (no round-trip is pending, so nothing to register).
    let sent = false;
    if (socket && socket.readyState === WebSocket.OPEN) {
      if (!wsSend(socket, payload)) return { status: 'failed' };
      sent = true;
      registerPermissionModeChangeRequest(requestId, { sessionId: activeSessionId, previousMode });
    }
    // Optimistically update local state so the controlled `<select>`
    // doesn't snap back to the prior value before the server's
    // `permission_mode_changed` broadcast lands (#3693). Idempotent — the
    // broadcast will re-set the same value when it arrives.
    if (activeSessionId && get().sessionStates[activeSessionId]) {
      updateActiveSession(() => ({ permissionMode: mode }));
    } else {
      set({ permissionMode: mode });
    }
    return sent
      ? { status: 'sent', requestId }
      : { status: 'failed' };
  },

  setThinkingLevel: (level: string | null) => {
    const { socket, activeSessionId } = get();
    // #5731 T9: remember the level we're switching FROM, keyed by a requestId the
    // server echoes on a THINKING_LEVEL_NOT_APPLIED rejection, so the error
    // handler can roll the optimistic update below back instead of leaving the
    // dropdown showing a level the session never entered. Read the live value,
    // mirroring the optimistic write below. (Sibling of setModel/setPermissionMode.)
    const previousLevel = (activeSessionId && get().sessionStates[activeSessionId])
      ? (get().sessionStates[activeSessionId]!.thinkingLevel ?? 'default')
      : 'default';
    // #8700: the provider's last report described the OLD level. Left in place
    // beside the new request it reads as a mismatch for the round trip, so it is
    // cleared to unknown with the optimistic write (the server's frame then says
    // what is current) and restored if the change is rejected. Undefined = this
    // session has no report, and nothing is cleared.
    const previousEffective = (activeSessionId && get().sessionStates[activeSessionId])
      ? get().sessionStates[activeSessionId]!.effectiveThinkingLevel
      : undefined;
    const requestId = `set-thinking-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'set_thinking_level', level, requestId };
      if (activeSessionId) payload.sessionId = activeSessionId;
      // #8086: gate the pending registration AND the optimistic update below on
      // wsSend's return (sibling of setModel above / setPermissionMode #6321) — a
      // send that fails the OPEN→CLOSING TOCTOU (#6283) has no server round-trip
      // coming, so a THINKING_LEVEL_NOT_APPLIED rejection never arrives to revert.
      // Bail before arming anything so the dropdown doesn't show a phantom level.
      if (!wsSend(socket, payload)) return;
      registerThinkingLevelChangeRequest(requestId, { sessionId: activeSessionId, previousLevel, previousEffective });
    }
    // Optimistically update the active session's thinking level so the controlled
    // `<select>` doesn't snap back to the prior value before the server's
    // `thinking_level_changed` broadcast lands. Idempotent — the broadcast
    // re-sets the same value when it arrives. thinkingLevel is per-session only.
    // #7786: a CLEAR (`level: null`) has no level to apply optimistically — what
    // the session falls back to is the provider's to say, so the dropdown keeps
    // showing the current level until the server's `thinking_level_changed`
    // names the resolved one. A rejection restores `previousLevel`, which is
    // already what is showing.
    if (level !== null && activeSessionId && get().sessionStates[activeSessionId]) {
      updateActiveSession(() => ({
        thinkingLevel: level as SessionState['thinkingLevel'],
        ...(previousEffective !== undefined ? { effectiveThinkingLevel: null } : {}),
      }));
    }
  },

  // #3185: per-session promptEvaluator toggle. Strict-boolean payload
  // matches the server's validation; `sessionId` is passed when present
  // so the toggle targets the active session in multi-session mode.
  setPromptEvaluator: (value: boolean) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'set_prompt_evaluator', value };
      if (activeSessionId) payload.sessionId = activeSessionId;
      wsSend(socket, payload);
    }
  },

  // #3805: per-session Chroxy context hint toggle. Strict-boolean payload
  // matches the server's validation; `sessionId` is passed when present
  // so the toggle targets the active session in multi-session mode.
  setChroxyContextHint: (value: boolean) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'set_chroxy_context_hint', value };
      if (activeSessionId) payload.sessionId = activeSessionId;
      wsSend(socket, payload);
    }
  },

  // #4660: per-session preamble setter. String payload matches the
  // server's validation; `sessionId` is passed when present so the
  // setter targets the active session in multi-session mode. Server
  // trims + caps the value and broadcasts `session_preamble_changed`
  // back — no optimistic update so the rendered text matches what
  // the server actually injects.
  setSessionPreamble: (value: string) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'set_session_preamble', value };
      if (activeSessionId) payload.sessionId = activeSessionId;
      wsSend(socket, payload);
    }
  },

  // #3209: skills runtime API
  requestListSkills: () => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'list_skills' };
      if (activeSessionId) payload.sessionId = activeSessionId;
      wsSend(socket, payload);
    }
  },

  activateSkill: (skillName: string) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #9826: the requestId pairs a SKILL_TOGGLE_UNSUPPORTED refusal to this skill.
      const requestId = `skill-toggle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const payload: Record<string, unknown> = { type: 'skill_activate', skillName, requestId };
      if (activeSessionId) payload.sessionId = activeSessionId;
      if (!wsSend(socket, payload)) return;
      registerSkillToggleRequest(requestId, { skillName, sessionId: activeSessionId ?? null });
      // A fresh attempt replaces the previous refusal note for this skill.
      if (activeSessionId && get().sessionStates[activeSessionId]?.refusedSkillToggles?.[skillName] !== undefined) {
        updateActiveSession((ss) => {
          const next = { ...(ss.refusedSkillToggles || {}) };
          delete next[skillName];
          return { refusedSkillToggles: next };
        });
      }
    }
  },

  deactivateSkill: (skillName: string) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #9826: the requestId pairs a SKILL_TOGGLE_UNSUPPORTED refusal to this skill.
      const requestId = `skill-toggle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const payload: Record<string, unknown> = { type: 'skill_deactivate', skillName, requestId };
      if (activeSessionId) payload.sessionId = activeSessionId;
      if (!wsSend(socket, payload)) return;
      registerSkillToggleRequest(requestId, { skillName, sessionId: activeSessionId ?? null });
      // A fresh attempt replaces the previous refusal note for this skill.
      if (activeSessionId && get().sessionStates[activeSessionId]?.refusedSkillToggles?.[skillName] !== undefined) {
        updateActiveSession((ss) => {
          const next = { ...(ss.refusedSkillToggles || {}) };
          delete next[skillName];
          return { refusedSkillToggles: next };
        });
      }
    }
  },

  // #3270/#3235: re-trust a skill whose hash mismatched the trust store.
  // Server resolves the skill via the bound session's loaded list (or
  // filesystem fallback for block-mode-filtered skills), calls
  // SkillsTrustStore.acceptHash + flush, and broadcasts
  // `skill_trust_accepted` which the message-handler uses to clear
  // `mismatchedSkillNames`. Errors come back via the standard `error`
  // envelope (TRUST_NOT_ENABLED / TRUST_FLUSH_FAILED / SKILL_NOT_FOUND).
  // `requestId` lets a future UX correlate a specific click to the
  // resulting broadcast or error.
  acceptSkillTrust: (skillName: string) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const requestId = `accept-trust-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const payload: Record<string, unknown> = { type: 'skill_trust_accept', skillName, requestId };
      if (activeSessionId) payload.sessionId = activeSessionId;
      wsSend(socket, payload);
    }
  },

  // #3298: grant first-activation trust to a community skill author.
  // Server wires communityTrustChecker + grantCommunityTrust in
  // BaseSession._loadSkills, reloads skills, and broadcasts
  // skill_trust_granted (removes pending row) + skill_trust_grant_ok
  // (ack to requesting client).
  // #3588: track the in-flight requestId on the active session's
  // `pendingTrustGrants` so the SkillsPanel "Pending review" row can
  // render an in-flight state (disabled Trust button + spinner). The
  // entry is cleared by the message-handler on EITHER skill_trust_grant_ok
  // (success) OR an `error` envelope whose requestId matches — without
  // this, an INVALID_AUTHOR / TRUST_NOT_ENABLED / TRUST_FLUSH_FAILED
  // response would leave the row stuck "approving" with no way to retry.
  grantCommunitySkillTrust: (skillName: string, author: string) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const requestId = `trust-grant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const payload: Record<string, unknown> = {
        type: 'skill_trust_grant',
        skillName,
        author,
        scope: 'author',
        requestId,
      };
      if (activeSessionId) payload.sessionId = activeSessionId;
      // #8086: gate BOTH the pending-request registration and the in-flight row
      // tracking on wsSend's return, mirroring setPermissionMode (#6321) — this map
      // has no timeout backstop at all (unlike evaluateDraft's 60s or the MCP op's
      // 15s), so a failed send used to leave the SkillsPanel row "approving"
      // permanently rather than for a bounded window. Bail before arming anything
      // so a request that never reached the daemon never renders as in-flight.
      if (!wsSend(socket, payload)) return;
      // #3587: remember the request locally so the message-handler can
      // pair the resulting INVALID_AUTHOR error (if any) with the
      // original `skillName` and offer a "Try as <actualAuthor>" toast
      // action. The wire error doesn't echo `skillName`, so client-side
      // tracking is the only correlation path. Cleared on success ack
      // (`skill_trust_grant_ok`) or on error processing.
      registerTrustGrantRequest(requestId, { skillName, author });
      // Track the in-flight grant so the panel can disable the row.
      // Only track when the message has a session to bind to — otherwise
      // there's no SkillsPanel surface to show feedback on anyway.
      if (activeSessionId && get().sessionStates[activeSessionId]) {
        updateActiveSession((ss) => {
          const existing = Array.isArray(ss.pendingTrustGrants) ? ss.pendingTrustGrants : [];
          // Defensive de-dupe: identical (skillName, author) shouldn't
          // queue twice — collapse to the latest requestId so the
          // success/error correlation always lands on a live entry.
          const filtered = existing.filter(
            g => !(g.skillName === skillName && g.author === author),
          );
          return { pendingTrustGrants: [...filtered, { requestId, skillName, author }] };
        });
      }
    }
  },

  confirmPermissionMode: (mode: string) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'set_permission_mode', mode, confirmed: true };
      if (activeSessionId) payload.sessionId = activeSessionId;
      wsSend(socket, payload);
    }
    set({ pendingPermissionConfirm: null });
  },

  cancelPermissionConfirm: () => {
    set({ pendingPermissionConfirm: null });
  },

  resize: (cols, rows) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: Record<string, unknown> = { type: 'resize', cols, rows };
      if (activeSessionId) payload.sessionId = activeSessionId;
      wsSend(socket, payload);
    }
  },

  // Directory listing

  setDirectoryListingCallback: (cb) => {
    set({ _directoryListingCallback: cb });
  },

  // #8303: a listing request answered ONLY to its own callback (matched by the
  // echoed requestId), never through the shared slot. Returns a cancel that
  // drops the registration; nothing is sent (and nothing stays registered) when
  // the socket is not open or the daemon does not advertise
  // `directoryListingRequestIdV1`: an older daemon would answer untagged, and an
  // untagged reply goes to the shared slot, where an error wipes autocomplete's
  // suggestions. No request, no registration, and the caller simply gets no answer.
  requestDirectoryListingFor: (path: string, requestId: string, cb, onNotSent) => {
    const { socket, serverCapabilities } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) { onNotSent?.(); return () => {}; }
    if (serverCapabilities.directoryListingRequestIdV1 !== true) return () => {};
    // #9797: a path over the daemon's limit would only be refused; send nothing,
    // and tell the caller it was not sent.
    if (!isFolderPathWithinLimit(path)) { onNotSent?.(); return () => {}; }
    const cancel = registerDirectoryListingRequest(requestId, cb);
    if (!wsSend(socket, { type: 'list_directory', path, requestId })) { cancel(); onNotSent?.(); }
    return cancel;
  },

  requestDirectoryListing: (path?: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #9797: a path over the daemon's limit would only be refused; send nothing.
      if (path && !isFolderPathWithinLimit(path)) return;
      const msg: Record<string, string> = { type: 'list_directory' };
      if (path) msg.path = path;
      wsSend(socket, msg);
    }
  },

  // #8972 — git-repo check for the New Session worktree switch

  setGitRepoCheckCallback: (cb) => {
    set({ _gitRepoCheckCallback: cb });
  },

  requestGitRepoCheck: (path: string, requestId: string) => {
    const { socket } = get();
    if (!isFolderPathWithinLimit(path)) return; // #9797
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'check_git_repo', path, requestId });
    }
  },

  // File browser

  setFileBrowserCallback: (cb) => {
    set({ _fileBrowserCallback: cb });
  },

  setFileContentCallback: (cb) => {
    set({ _fileContentCallback: cb });
  },

  requestFileListing: (path?: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, string> = { type: 'browse_files' };
      if (path) msg.path = path;
      wsSend(socket, msg);
    }
  },

  requestFileContent: (path: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6502 — stamp each request with a fresh nonce and record it as the
      // latest in-flight read. The file_content handler drops any reply whose
      // echoed requestId isn't this one (a superseded read).
      const requestId = String(++fileContentRequestNonce);
      set({ lastFileContentRequestId: requestId });
      wsSend(socket, { type: 'read_file', path, requestId });
    }
  },

  // #6472 (epic #6469) — request the opt-in IDE symbol table. The server is
  // fail-closed when features.ide is off, so the UI gates the affordance on
  // serverCapabilities.ide (never spin symbolsLoading waiting on a reply that
  // won't come). `path` scopes the scan to one file/dir; omitted ⇒ whole workspace.
  requestSymbols: (path?: string) => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ symbolsLoading: true });
      const msg: Record<string, unknown> = { type: 'list_symbols' };
      if (path) msg.path = path;
      if (activeSessionId) msg.sessionId = activeSessionId;
      wsSend(socket, msg);
    }
  },

  // #7363 (part 2) — open a path named in chat: ask the server first, move the
  // view only on success. See `pendingChatOpen` above.
  openFileFromChat: (path: string, line: number | undefined, written: string) => {
    const notify = (message: string) => noticeOnce(get(), message);
    clearPendingChatOpen();
    const { socket, activeSessionId } = get();
    const nonce = ++chatOpenNonce;
    const id = `${CHAT_OPEN_ID_PREFIX}${nonce}`;
    if (!(socket && socket.readyState === WebSocket.OPEN) || !wsSend(socket, { type: 'read_file', path, requestId: id })) {
      notify(`Could not open "${written}": not connected.`);
      return;
    }
    const timer = setTimeout(() => {
      if (pendingChatOpen?.id !== id) return;
      const sameSession = get().activeSessionId === pendingChatOpen.sessionId;
      pendingChatOpen = null;
      if (sameSession) notify(`Could not open "${written}": the server did not answer.`);
    }, CHAT_OPEN_TIMEOUT_MS);
    pendingChatOpen = { id, path, line, written, sessionId: activeSessionId, timer };
  },

  // #7363 (part 2) — called by the `file_content` handler before the panel's
  // callback. True when the reply belongs to a chat-open probe (current or
  // superseded): it is then consumed and the panel never sees it.
  settleChatOpenProbe: (content) => {
    const id = content.requestId;
    if (typeof id !== 'string' || !id.startsWith(CHAT_OPEN_ID_PREFIX)) return false;
    const pending = pendingChatOpen;
    if (!pending || pending.id !== id) return true; // superseded, dropped or timed out: ignored
    clearPendingChatOpen();
    // A reply that arrives after a session switch opens nothing under the other session's folder.
    if (get().activeSessionId !== pending.sessionId) return true;
    if (content.error) {
      noticeOnce(get(), chatOpenFailureMessage(pending.written, content.error, content.errorCode));
      return true;
    }
    set({ lastFileContentRequestId: id });
    get().openFileInBrowser(pending.path, pending.line, content);
    return true;
  },

  // Correlated refusals are consumed before the generic error/toast handlers.
  // Late and superseded replies are consumed too, just like file_content.
  settleChatOpenError: (requestId, retryAfterMs) => {
    if (typeof requestId !== 'string' || !requestId.startsWith(CHAT_OPEN_ID_PREFIX)) return false;
    const pending = pendingChatOpen;
    if (!pending || pending.id !== requestId) return true;
    clearPendingChatOpen();
    if (get().activeSessionId === pending.sessionId) {
      const message = `Could not open "${pending.written}": the server refused it.`;
      // Omit excessive waits. Clamping would tell the user to retry too soon.
      const showRetryHint = typeof retryAfterMs === 'number'
        && retryAfterMs > 0 && retryAfterMs <= CHAT_OPEN_MAX_RETRY_HINT_MS;
      noticeOnce(get(), showRetryHint
        ? handleRateLimited({ message, retryAfterMs }).chatMessage.content
        : message);
    }
    return true;
  },

  // #6473 — open a file in the FileBrowserPanel viewer. Persist the selection,
  // switch to the Files view, and bump fileBrowserPendingOpen so the panel opens
  // it even when the view is already mounted. Used by Cmd+P quick-open.
  openFileInBrowser: (path: string, line?: number, content?: FileContent) => {
    // #9750 — an explicit open is the latest intent: a chat-open probe still in
    // flight must not settle later and override it. (A probe's own success
    // clears itself before it calls here, so this is a no-op for that path.)
    clearPendingChatOpen();
    const { activeSessionId, sessionStates, setViewMode } = get();
    if (activeSessionId && sessionStates[activeSessionId]) {
      set({
        sessionStates: {
          ...sessionStates,
          [activeSessionId]: { ...sessionStates[activeSessionId], selectedFilePath: path },
        },
      });
    }
    set((s) => ({ fileBrowserPendingOpen: { sessionId: activeSessionId, path, line, ...(content ? { content } : {}), nonce: (s.fileBrowserPendingOpen?.nonce ?? 0) + 1 } }));
    setViewMode('files');
  },

  // #6476 — request the whole-workspace symbol table (no path scope) for the
  // symbol-search modal. Fail-closed server-side when features.ide is off; the UI
  // gates the affordance on serverCapabilities.ide.
  requestWorkspaceSymbols: () => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ workspaceSymbolsLoading: true });
      const msg: Record<string, unknown> = { type: 'list_symbols' };
      if (activeSessionId) msg.sessionId = activeSessionId;
      wsSend(socket, msg);
    }
  },

  // #6475 — go-to-definition: resolve a clicked symbol name to its declaration.
  // The reply (`symbol_location`) lands in `symbolLocation`; FileBrowserPanel
  // reacts to jump there or surface a transient 'not found'.
  requestResolveSymbol: (symbol: string, file?: string) => {
    const trimmed = typeof symbol === 'string' ? symbol.trim() : '';
    if (!trimmed) return;
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, unknown> = { type: 'resolve_symbol', symbol: trimmed };
      if (file) msg.file = file;
      if (activeSessionId) msg.sessionId = activeSessionId;
      wsSend(socket, msg);
    }
  },

  // #6474 — find-in-project content grep. The reply (`code_search_results`) lands in
  // `codeSearchResults`; the Cmd+Shift+F palette renders it.
  requestSearchContent: (query: string) => {
    const trimmed = typeof query === 'string' ? query.trim() : '';
    if (trimmed.length < 2) return;
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ codeSearchLoading: true });
      const msg: Record<string, unknown> = { type: 'search_content', query: trimmed };
      if (activeSessionId) msg.sessionId = activeSessionId;
      wsSend(socket, msg);
    }
  },

  // #6477 — find-all-references for a clicked symbol. Opens the references palette
  // and clears any stale result; the reply (`references_result`) lands in
  // `referencesResult`.
  requestFindReferences: (symbol: string, file?: string) => {
    const trimmed = typeof symbol === 'string' ? symbol.trim() : '';
    if (!trimmed) return;
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      set({ referencesSymbol: trimmed, referencesOpen: true, referencesLoading: true, referencesResult: null });
      const msg: Record<string, unknown> = { type: 'find_references', symbol: trimmed };
      if (file) msg.file = file;
      if (activeSessionId) msg.sessionId = activeSessionId;
      wsSend(socket, msg);
    }
  },

  // #6867 (epic #6760): request the effective merged CLAUDE.md memory stack
  // for the dashboard memory panel. Mirrors requestHostStatus — sends
  // `memory_read`, flips memoryStackLoading, returns false (without setting
  // loading) when the socket is closed so the panel can render a "not
  // connected" state rather than spinning forever.
  //
  // #6996 review — the request now carries the active sessionId explicitly
  // (MemoryReadSchema has supported it since #6864; the server's
  // resolveSession() already prefers a client-supplied sessionId over the
  // implicit client.activeSessionId fallback) rather than leaving resolution
  // entirely implicit, plus a fresh requestId nonce (mirrors requestFileContent's
  // #6502 pattern) so handleMemoryStackResult can drop a reply superseded by
  // a later request — e.g. a rapid session switch firing a second
  // memory_read before the first one's answer lands.
  requestMemoryRead: (): boolean => {
    const { socket, activeSessionId } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const requestId = `memory-read-${nextMessageId()}`;
      set({ memoryStackLoading: true, memoryStackError: null, lastMemoryStackRequestId: requestId });
      const msg: Record<string, unknown> = { type: 'memory_read', requestId };
      if (activeSessionId) msg.sessionId = activeSessionId;
      wsSend(socket, msg);
      return true;
    }
    return false;
  },

  // Git status

  setGitStatusCallback: (cb) => {
    set({ _gitStatusCallback: cb });
  },

  requestGitStatus: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'git_status' });
    }
  },

  // #6780 — git branches (read-only listing). The wire message and its
  // git_branches_result reply already existed server-side (createGitOps) and
  // app-side; the dashboard simply had no handler for it (protocol comment,
  // packages/protocol/src/schemas/server/file-ops.ts).
  setGitBranchesCallback: (cb) => {
    set({ _gitBranchesCallback: cb });
  },

  requestGitBranches: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'git_branches' });
    }
  },

  // #6780 — stage/unstage mutations. Mirrors the app's requestGitStage /
  // requestGitUnstage (packages/app/src/store/connection.ts): both return
  // false when the socket is closed so GitPanel can surface a "not
  // connected" error instead of leaving its spinner stuck forever (#6288).
  // #6955 — arm (or clear) a client-side timeout alongside the one-shot
  // callback so a never-arriving git_stage_result/git_unstage_result can't
  // strand GitPanel's stagingInProgress flag (same failure mode + mechanism
  // as the commit/create-PR flows below).
  setGitStageCallback: (cb) => {
    armGitOneshotCallback(set, get, '_gitStageCallback', cb, {
      error: GIT_ONESHOT_TIMEOUT_ERROR,
    });
  },

  requestGitStage: (paths) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      return wsSend(socket, { type: 'git_stage', files: paths });
    }
    return false;
  },

  requestGitUnstage: (paths) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      return wsSend(socket, { type: 'git_unstage', files: paths });
    }
    return false;
  },

  // #6780 — commit mutation. Same not-connected-guard rationale as stage/unstage.
  // #6939 — arm (or clear) a client-side timeout alongside the one-shot callback
  // so a never-arriving git_commit_result can't strand GitPanel's committing flag.
  setGitCommitCallback: (cb) => {
    armGitOneshotCallback(set, get, '_gitCommitCallback', cb, {
      hash: null,
      message: null,
      error: GIT_ONESHOT_TIMEOUT_ERROR,
    });
  },

  requestGitCommit: (message) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      return wsSend(socket, { type: 'git_commit', message });
    }
    return false;
  },

  // #6876 — in-app PR creation. The server pushes the current branch (if needed)
  // and shells out to `gh pr create`, replying with git_create_pr_result. Same
  // not-connected guard as stage/commit so GitPanel can surface an error instead
  // of leaving a spinner stuck.
  // #6939 — arm (or clear) a client-side timeout alongside the one-shot callback
  // so a never-arriving git_create_pr_result can't strand GitPanel's prSubmitting
  // flag (same failure mode + mechanism as the commit flow above).
  setGitCreatePrCallback: (cb) => {
    armGitOneshotCallback(set, get, '_gitCreatePrCallback', cb, {
      url: null,
      number: null,
      branch: null,
      base: null,
      error: GIT_ONESHOT_TIMEOUT_ERROR,
    });
  },

  requestGitCreatePr: (params) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, unknown> = { type: 'git_create_pr', title: params.title };
      if (params.body) msg.body = params.body;
      if (params.base) msg.base = params.base;
      if (params.draft) msg.draft = params.draft;
      return wsSend(socket, msg);
    }
    return false;
  },

  // Diff viewer

  setDiffCallback: (cb) => {
    set({ _diffCallback: cb });
  },

  requestDiff: (base?: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, string> = { type: 'get_diff' };
      if (base) msg.base = base;
      wsSend(socket, msg);
    }
  },

  fetchProviders: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'list_providers' });
    }
  },

  fetchSlashCommands: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'list_slash_commands' });
    }
  },

  fetchFileList: (query?: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, string> = { type: 'list_files' };
      if (query) msg.query = query;
      wsSend(socket, msg);
    }
  },

  fetchCustomAgents: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'list_agents' });
    }
  },

  // #6777: ask for one custom agent's definition. The request carries a fresh
  // nonce and the active session; `agentDetail` records both so handleAgentDetail
  // can drop a reply that is not for the latest request. Returns false when the
  // socket is not open.
  requestAgentDetail: (name, source): boolean => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const requestId = `agent-detail-${nextMessageId()}`;
    set({ agentDetail: { requestId, name, source, sessionId: activeSessionId, status: 'loading' } });
    const msg: Record<string, unknown> = { type: 'get_agent_detail', name, source, requestId };
    if (activeSessionId) msg.sessionId = activeSessionId;
    wsSend(socket, msg);
    return true;
  },

  clearAgentDetail: () => {
    set({ agentDetail: null });
  },

  // #6975: ask the daemon for one MCP resource's text. The wait is registered
  // under a fresh request id and the active session (see mcp-resource-reads.ts);
  // `onSettled` runs once, with the text or a refusal, and never for a wait the
  // caller cancels. Returns null (and sends nothing) when there is no open
  // socket or no active session.
  requestMcpResourceRead: ({ server, uri }, onSettled) => {
    const { socket, activeSessionId } = get();
    if (!socket || socket.readyState !== WebSocket.OPEN || !activeSessionId) return null;
    const requestId = `mcp-resource-${nextMessageId()}`;
    registerMcpResourceRead(requestId, activeSessionId, onSettled);
    if (!wsSend(socket, { type: 'mcp_resource_read', server, uri, requestId, sessionId: activeSessionId })) {
      cancelMcpResourceRead(requestId);
      return null;
    }
    return { requestId, sessionId: activeSessionId };
  },

  cancelMcpResourceRead: (requestId) => {
    cancelMcpResourceRead(requestId);
  },

  // Session actions

  // #5589 / #5281 — explicitly request primary (driver) ownership of a session.
  // `force: true` overrides the current owner (operator-driven take-over);
  // without it a claim another device holds is rejected with a PRIMARY_HELD
  // `session_error` (input_conflict), surfaced as a calm notice. The resulting
  // `session_role` broadcast is the authoritative role update.
  claimPrimary: (sessionId: string, options?: { force?: boolean }) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, {
        type: 'claim_primary',
        sessionId,
        ...(options?.force ? { force: true } : {}),
      });
    }
  },

  switchSession: (sessionId: string, options?: { allowUnlisted?: boolean; allowStarting?: boolean }): boolean => {
    const { socket, activeSessionId, sessions } = get();

    if (sessionId === activeSessionId) return true;
    // #6761 — a pending permission-mode-cycle notice belongs to the session it
    // was pressed on; leaving it drops the notice.
    cancelPermissionModeNotice();

    // #7475 — THE membership check. #7472 proved the mechanism (an id absent
    // from `sessions` makes `SessionBar` render every tab unselected, because
    // `isActive` is purely `s.sessionId === activeSessionId`) and fixed it at ONE
    // call site. The check belongs here instead: `switchSession` is the single
    // door every caller goes through, and a per-call-site copy is the
    // "guard wired to only some of its callers" family in
    // docs/false-safety-guards.md (#7262) — correct for every input it sees, and
    // never reached by the rest.
    //
    // `sessions` is the roster the tab strip renders from, and it is the ONLY
    // correct source. `sessionStates` is not a substitute even though it looks
    // like one: it retains a closed session's transcript, which is exactly how
    // `client_focus_changed`'s `adapter.hasSession()` gate (backed by
    // `sessionStates`) let follow-mode walk onto a dead session while appearing
    // to be guarded.
    //
    // `allowUnlisted` is the deliberate second door, not an escape hatch. The
    // checkpoint-restore path switches to a session the server has just created
    // and re-homed us onto, BEFORE `session_list` reports it; refusing there
    // would strand every restore. Making it an explicit named option means each
    // opt-out is a decision someone wrote down, and `grep allowUnlisted` lists
    // them all.
    // #7516 — the membership predicate is now a NAMED shared helper rather than
    // an inline `.some()`, because the two operator-clicked notification
    // surfaces have to ask the identical question at render time to avoid
    // drawing a jump this door will refuse. Same function, same array, so
    // "looks clickable" and "will work" cannot disagree.
    if (!options?.allowUnlisted && !isSessionListed(sessions, sessionId)) {
      // Not a warning: this is reachable through ordinary use (a stale
      // orchestration node, a peer focusing a session we have already closed),
      // and the honest UI response is to do nothing rather than to log noise.
      return false;
    }

    // #8875 — a session whose provider `start()` has not settled (`starting: true`
    // on its `session_list` row, #8874) is listed but not ready: opening it lands
    // the operator on a session that cannot take input yet. The operator doors
    // (tabs, Cmd+N / tab-cycle, notifications, palette, orchestration) all funnel
    // through here, so the refusal lives in this ONE door rather than in each
    // caller (#7262). The opt-outs are named like `allowUnlisted`, so
    // `grep allowStarting` lists every decision to open one anyway: follow-mode
    // (a peer already focused it) and the permission auto-switch (a session that
    // is asking for permission is live; the operator is answering it).
    // `allowUnlisted` (checkpoint restore) bypasses the whole roster reading,
    // `starting` included — the restored session is not on the roster yet.
    if (!options?.allowUnlisted && !options?.allowStarting && isSessionStarting(sessions, sessionId)) {
      return false;
    }

    // #4982 — operator picked a live session, so the lost-id banner from
    // the prior SESSION_NOT_FOUND is no longer relevant. Clear it here so
    // a stale banner doesn't outlive the resolution.
    if (get().sessionNotFoundError) set({ sessionNotFoundError: null });

    // #7588 — the per-active-session panels (the #6772 permission-audit history and
    // the #6996 memory stack, with their loading + error flags) reset in ONE place,
    // `createEmptySessionPanels()`, which every other active-session change in
    // message-handler.ts and the full-reset sites take too (#8488). Both branches
    // below run after this, so the switch is unconditional. The `session_switched`
    // echo of THIS switch arrives with an equal id and deliberately does not clear
    // again (`handleSessionSwitched`), so a pull answered in between survives.
    // Clearing on every switch is what stops the Settings "Permission history" view
    // and the MemoryPanel (whose `entries === null` mount-guard would otherwise
    // never re-fire) rendering the PREVIOUS session's data against the new one, and
    // the loading/error flags reset so an in-flight pull for the old session cannot
    // wedge the button.
    // `lastMemoryStackRequestId` is deliberately left alone: nulling it would make
    // the old session's in-flight reply apply (see the factory).
    set(createEmptySessionPanels());

    // Optimistically switch to cached state + mark notifications for target
    // session as read. #4890 — pre-widget we filtered the target session's
    // alerts out entirely, but the new Slack-style widget needs the entries
    // to persist as acknowledged history; the banners stack filters by
    // `readAt === undefined` at render time so the visual behaviour
    // (banners vanish on switch) is unchanged.
    const { sessionStates } = get();
    const cached = sessionStates[sessionId];
    const switchReadStamp = Date.now();
    const filteredNotifications = get().sessionNotifications.map((n) =>
      n.sessionId === sessionId && n.readAt === undefined
        ? { ...n, readAt: switchReadStamp }
        : n,
    );
    if (cached) {
      set({
        activeSessionId: sessionId,
        // A send before session_switched can reuse the previous stream ID.
        // Retire its background check as part of the optimistic switch.
        ...(cached.tabIdleCheck && {
          sessionStates: { ...sessionStates, [sessionId]: { ...cached, tabIdleCheck: undefined } },
        }),
        messages: cached.messages,
        streamingMessageId: cached.streamingMessageId,
        claudeReady: cached.claudeReady,
        activeModel: cached.activeModel,
        permissionMode: cached.permissionMode,
        contextUsage: cached.contextUsage,
        contextOccupancy: cached.contextOccupancy,
        lastResultCost: cached.lastResultCost,
        lastResultDuration: cached.lastResultDuration,
        isIdle: cached.isIdle,
        // #5731 T2: mirror the per-session primary-owner into the flat slot too.
        // `primaryClientId` is a FLAT ConnectionState field (the presence/"who's
        // driving" badge reads it flat), so omitting it here left the PREVIOUS
        // session's owner bleeding into the newly-selected session's UI until a
        // `primary_changed`/`session_role` re-synced it — cross-session bleed.
        // (thinkingLevel / sessionRole are per-session-read from sessionStates,
        // not flat, so they don't bleed through the flat slot.)
        primaryClientId: cached.primaryClientId,
        sessionNotifications: filteredNotifications,
      });
    } else {
      // No cached state yet — still switch the active session so the UI responds.
      // Messages will arrive from the server via session_switched/stream_start once the
      // switch_session WS message is processed.
      // Reset all session-scoped fields so the previous session's values don't bleed through
      // during the server round-trip.
      //
      // #4639: seed `isIdle` from the most-recent `session_list` snapshot
      // (where the server reports `isBusy` per session) instead of hardcoding
      // `true`. Without this, clicking a tab whose session is still in-flight
      // on the server would silently drop the Working banner and the Stop
      // button until the next server event lands.
      const sessionInfo = get().sessions.find((s) => s.sessionId === sessionId);
      const seedIsIdle = typeof sessionInfo?.isBusy === 'boolean' ? !sessionInfo.isBusy : true;
      set({
        activeSessionId: sessionId,
        messages: [],
        streamingMessageId: null,
        claudeReady: false,
        activeModel: null,
        permissionMode: null,
        contextUsage: null,
        contextOccupancy: null,
        lastResultCost: null,
        lastResultDuration: null,
        isIdle: seedIsIdle,
        // #5731 T2: reset the flat primary-owner so the previous session's owner
        // doesn't bleed through during the server round-trip (cross-session
        // bleed). Re-syncs from primary_changed/session_role once the switch
        // lands. (thinkingLevel / sessionRole are per-session-read, not flat.)
        primaryClientId: null,
        sessionNotifications: filteredNotifications,
      });
    }

    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'switch_session', sessionId });
    }
    // #7475 — report whether the switch happened, for the same reason
    // `createSession` reports whether the create was sent (#6285, below): a
    // caller that latches a "Switching…" state on a call that did nothing wedges
    // its UI forever. App.tsx's `isSwitchingSession` blanks the ENTIRE content
    // area and only clears on an `activeSessionId` change, so a refused switch
    // that still latched it would leave the dashboard showing a switching
    // placeholder with no way out but clicking another tab — the same class of
    // wedge this issue is about, reintroduced by its own fix.
    return true;
  },

  // #6285 — return whether the create request actually went on the wire. When
  // the socket is closed the create is a silent no-op, so the caller must NOT
  // latch its "Creating…" spinner (it would wedge forever — nothing arrives to
  // clear it). Mirrors revokeToken's not-open guard: false = nothing sent.
  createSession: ({ name, nameExplicit, cwd, provider, connectionId, model, permissionMode, worktree, environmentId, skipPermissions, codexSandbox }): string | null => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #9740: tag the create with a correlation id (#7977 — the server echoes it
      // on every `session_error` for this create) so a caller can tell its own
      // failure from any other notice; the id is returned to the caller.
      const requestId = `create-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const msg: Record<string, unknown> = { type: 'create_session', requestId };
      if (name) msg.name = name;
      if (name && nameExplicit === true) msg.nameExplicit = true;
      if (cwd) msg.cwd = cwd;
      if (provider) msg.provider = provider;
      if (connectionId) msg.connectionId = connectionId;
      if (model) msg.model = model;
      if (permissionMode) msg.permissionMode = permissionMode;
      if (worktree) msg.worktree = true;
      if (environmentId) msg.environmentId = environmentId;
      // #6689: per-session Codex sandbox mode. Only forwarded when the caller
      // (the create-session modal, for a codex session) passes it — non-codex
      // providers omit it and the server ignores it if present. The wire schema
      // rejects any value outside CODEX_SANDBOX_MODES.
      if (codexSandbox) msg.codexSandbox = codexSandbox;
      // #4208: TUI-only opt-in to claude --dangerously-skip-permissions.
      // Forward whenever the caller passes a strict boolean so an explicit
      // `false` can override a server-wide `defaultSkipPermissions: true`
      // on a per-session basis. Only `undefined` (caller omitted the field)
      // falls through to the SessionManager default (which respects
      // `chroxy start --dangerously-skip-permissions` via #4209).
      if (typeof skipPermissions === 'boolean') msg.skipPermissions = skipPermissions;
      if (!wsSend(socket, msg)) {
        console.warn('[chroxy] createSession: send failed — create request not sent');
        return null;
      }
      set(afterCreateSent(get(), requestId));
      return requestId;
    }
    console.warn('[chroxy] createSession: socket not open — create request not sent');
    return null;
  },

  setDialogCreateId: (id) => set({ createDialogId: id }),

  // #6006 — operator panic button. Ask the server to immediately revoke the
  // current API token: it severs live user-shells and forces every connection
  // (including this one) to re-authenticate with the new token. Primary-token
  // only; the server rejects non-primary clients with NOT_AUTHORIZED, but the
  // UI also gates the affordance on the `tokenRevoke` capability so a paired
  // device never sees the button.
  revokeToken: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'revoke_token' });
    } else {
      // Destructive op: don't fail silently. A closing/closed socket is
      // plausible exactly when an operator panics, so surface it instead of
      // leaving them thinking the token was revoked.
      console.warn('[chroxy] revokeToken: socket not open — revoke request not sent');
    }
  },

  destroySession: (sessionId: string, force?: boolean) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #5710 — force confirms interrupting a busy session only.
      wsSend(socket, {
        type: 'destroy_session', sessionId, requireCleanWorktree: true, keepIsolatedWorktree: true,
        ...(force && { force: true }),
      });
    }
  },

  renameSession: (sessionId: string, name: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'rename_session', sessionId, name });
    }
  },

  // Environment actions
  requestEnvironments: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'list_environments' });
    }
  },

  createEnvironment: (opts) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, unknown> = {
        type: 'create_environment',
        name: opts.name,
        cwd: opts.cwd,
      };
      if (opts.image) msg.image = opts.image;
      if (opts.memoryLimit) msg.memoryLimit = opts.memoryLimit;
      if (opts.cpuLimit) msg.cpuLimit = opts.cpuLimit;
      wsSend(socket, msg);
    }
  },

  // #7568: `force` cascades — destroy the live sessions attached to this
  // environment, then the environment (the #7562 server policy). Only the
  // explicit force path (the EnvironmentPanel's live-session confirm) sets it;
  // the plain destroy sends NO `force` field, so an accidental caller cannot
  // wipe out running sessions.
  destroyEnvironment: (environmentId: string, force = false) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, unknown> = { type: 'destroy_environment', environmentId };
      if (force) msg.force = true;
      // #7594: a fresh attempt supersedes the last refusal — the daemon's next
      // answer (a refusal again, or the destroy) is the one to act on.
      //
      // #8407: nothing below changes unless the frame actually went out — a
      // failed send must not show "Destroying…" for a request the daemon never
      // saw, nor drop the refusal that still offers the operator a retry.
      if (!wsSend(socket, msg)) return;
      get().dismissEnvironmentDestroyRefusal(environmentId);
      // #8407: mark the attempt in flight so the card shows a pending state
      // rather than reverting to a clickable Destroy. The answer clears it
      // (message-handler); the timeout is the fallback for a reply that never
      // names this id, so a lost frame cannot strand the card disabled. One
      // timer per id: a re-armed attempt cancels the previous deadline.
      set({ environmentDestroyingIds: new Set(get().environmentDestroyingIds).add(environmentId) });
      armEnvironmentDestroyTimer(environmentId, ENVIRONMENT_DESTROY_PENDING_TIMEOUT_MS, () => {
        if (!get().environmentDestroyingIds.has(environmentId)) return;
        const next = new Set(get().environmentDestroyingIds);
        next.delete(environmentId);
        set({ environmentDestroyingIds: next });
      });
    }
  },

  dismissEnvironmentDestroyRefusal: (environmentId: string) => {
    const refusals = get().environmentDestroyRefusals;
    // #8407: own-key check — `in` also answers for `constructor` & co.
    if (getOwn(refusals, environmentId) === undefined) return;
    const next = { ...refusals };
    delete next[environmentId];
    set({ environmentDestroyRefusals: next });
  },

  dismissContainerActionResult: (environmentId: string) => {
    const results = get().containerActionResults;
    if (getOwn(results, environmentId) === undefined) return;
    const next = { ...results };
    delete next[environmentId];
    set({ containerActionResults: next });
  },

  fetchConversationHistory: () => {
    const { socket } = get();
    if (get().connectionPhase === 'connected' && socket && socket.readyState === WebSocket.OPEN) {
      set({ conversationHistoryLoading: true });
      wsSend(socket, { type: 'list_conversations' });
      // Safety timeout — clear loading state if server never responds
      setTimeout(() => {
        if (get().conversationHistoryLoading) {
          set({ conversationHistoryLoading: false });
        }
      }, 10_000);
    } else {
      // Ensure loading state is cleared when not connected
      set({ conversationHistoryLoading: false });
    }
  },

  resumeConversation: (conversationId: string, cwd?: string, provider?: string | null) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, buildResumePayload(conversationId, cwd, provider));
    }
  },

  // #6863 (epic #6765) — read-only transcript viewer. Sends
  // `request_conversation_transcript` (#6860): the server reads a CLOSED
  // conversation's history straight off disk and streams it back via the
  // shared history-replay frames — no SessionManager entry, no provider
  // spawn. `beginTranscriptFetch` registers the conversationId BEFORE the
  // send so message-handler.ts's interception guard is armed the instant a
  // reply could arrive (see applyTranscriptFrame's doc comment there).
  requestConversationTranscript: (conversationId: string, cwd?: string, provider?: string | null) => {
    const { socket } = get();
    // #7828: a Retry re-sends by id alone; keep the provider this viewer was
    // opened with rather than silently dropping it.
    const prior = get().transcriptViewer;
    const effectiveProvider = provider ?? (prior.conversationId === conversationId ? prior.provider ?? null : null);
    set({
      transcriptViewer: {
        conversationId,
        status: 'loading',
        messages: [],
        error: null,
        provider: effectiveProvider,
        takeoverPending: false,
        takeoverRefusal: null,
      },
    });
    // #9649: a new fetch ends any takeover wait for the conversation shown before.
    clearTakeoverTimer();
    // The inactivity watchdog is armed by the same call that arms
    // interception, and every arriving frame restarts its window (see
    // message-handler.ts). It fires ONLY when the stream is genuinely silent,
    // so a large transcript that legitimately takes longer than the window to
    // finish streaming is never mislabeled an error. Note this callback does
    // NOT end the fetch: a timed-out id stays armed so any frames still on the
    // wire keep being intercepted instead of leaking into live session state.
    beginTranscriptFetch(conversationId, (timedOutId: string) => {
      const state = get();
      if (state.transcriptViewer.conversationId === timedOutId && state.transcriptViewer.status === 'loading') {
        set({
          transcriptViewer: { ...state.transcriptViewer, status: 'error', error: 'Timed out loading transcript.' },
        });
      }
    });
    const isOpen = !!socket && socket.readyState === WebSocket.OPEN;
    const payload: Record<string, unknown> = { type: 'request_conversation_transcript', conversationId };
    if (cwd) payload.cwd = cwd;
    // #7828: name the provider's store to read; the server never guesses one.
    if (effectiveProvider) payload.provider = effectiveProvider;
    // #6308/#6309 — wsSend's return value MUST be checked at every
    // side-effecting call site; a false result (queued/dropped, not an open
    // socket write) must not leave the viewer stuck in `loading`.
    const sent = isOpen && socket ? wsSend(socket, payload) : false;
    if (!sent) {
      // Nothing reached the wire, so nothing can arrive for this request —
      // this is the one path that may safely settle the fetch and disarm the
      // watchdog immediately.
      endTranscriptFetch(conversationId);
      clearTranscriptWatchdog(conversationId);
      if (get().transcriptViewer.conversationId === conversationId) {
        set(state => ({
          transcriptViewer: { ...state.transcriptViewer, status: 'error', error: 'Not connected to server.' },
        }));
      }
      return;
    }
  },

  closeTranscriptViewer: () => {
    // Closing stops RENDERING, not INTERCEPTING. The conversationId stays in
    // message-handler.ts's pending set until its own `history_replay_end`
    // (or a socket drop / reset), because frames that arrive after a
    // mid-stream disarm are NOT inert — a `message` would land in the flat
    // `messages` list as live chat, and a late `history_replay_start` would
    // wipe the live session's `activeAgents` and cancel a pending plan
    // approval (`isPlanPending` / `planAllowedPrompts`). With the id still
    // armed, `applyTranscriptFrame` sees no matching displayed viewer and
    // discards the frame. The watchdog IS disarmed: no error may surface for
    // a viewer the user has already closed.
    const current = get().transcriptViewer;
    if (current.conversationId) clearTranscriptWatchdog(current.conversationId);
    set({ transcriptViewer: resetTranscriptViewer() });
  },

  // #9649 — the read-only viewer's "Take over": resume the conversation it
  // shows, with the cwd and provider its list entry carries (a Codex thread must
  // say `codex`, exactly as `resumeConversation` sends it). The outcome is a
  // `session_switched` (the viewer closes) or a coded `CONVERSATION_IN_USE`
  // refusal (shown in the viewer); a 30 s timer covers neither arriving.
  takeOverViewedConversation: () => {
    const viewer = get().transcriptViewer;
    const viewedId = viewer.conversationId;
    if (!viewedId || viewer.takeoverPending) return;
    const listed = findConversation(get().conversationHistory, viewedId, viewer.provider);
    const payload = buildResumePayload(viewedId, listed?.cwd ?? undefined, listed?.provider ?? viewer.provider);
    const { socket } = get();
    // wsSend's result must be checked: a false return reached no wire, so
    // nothing can answer and the viewer must not wait on it.
    const sent = !!socket && socket.readyState === WebSocket.OPEN ? wsSend(socket, payload) : false;
    if (!sent) {
      clearTakeoverTimer();
      set({ transcriptViewer: { ...viewer, takeoverPending: false, takeoverRefusal: 'Not connected to server.' } });
      return;
    }
    set({ transcriptViewer: { ...viewer, takeoverPending: true, takeoverRefusal: null } });
    armTakeoverTimer(() => {
      const now = get().transcriptViewer;
      if (now.takeoverPending && now.conversationId === viewedId) {
        set({ transcriptViewer: { ...now, takeoverPending: false, takeoverRefusal: 'No answer from the server. Try again.' } });
      }
    });
  },

  searchConversations: (query: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const nonce = ++searchNonce;
      set({ searchLoading: true, searchResults: [], searchQuery: query });
      wsSend(socket, { type: 'search_conversations', query });
      // Timeout to clear loading if no response in 15s
      clearTimeout(searchTimeoutId);
      searchTimeoutId = setTimeout(() => {
        if (searchNonce === nonce && get().searchLoading) set({ searchLoading: false });
      }, 15000);
    }
  },

  clearSearchResults: () => {
    set({ searchResults: [], searchLoading: false, searchQuery: '' });
  },

  requestFullHistory: (sessionId?: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, string> = { type: 'request_full_history' };
      if (sessionId) msg.sessionId = sessionId;
      wsSend(socket, msg);
    }
  },

  createCheckpoint: (name?: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      const msg: Record<string, string> = { type: 'create_checkpoint' };
      if (name) msg.name = name;
      wsSend(socket, msg);
    }
  },

  listCheckpoints: () => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'list_checkpoints' });
    }
  },

  restoreCheckpoint: (checkpointId: string, mode?: RestoreCheckpointMode) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      // #6767: only send `mode` when the caller picked a non-default one, so the
      // wire stays identical to pre-#6767 for the common 'both' path.
      const msg: { type: 'restore_checkpoint'; checkpointId: string; mode?: RestoreCheckpointMode } = {
        type: 'restore_checkpoint',
        checkpointId,
      };
      if (mode && mode !== 'both') msg.mode = mode;
      wsSend(socket, msg);
    }
  },

  deleteCheckpoint: (checkpointId: string) => {
    const { socket } = get();
    if (socket && socket.readyState === WebSocket.OPEN) {
      wsSend(socket, { type: 'delete_checkpoint', checkpointId });
    }
  },

  clearPlanState: () => {
    updateActiveSession(() => ({
      isPlanPending: false,
      planAllowedPrompts: [],
    }));
  },

  clearLogEntries: () => {
    set({ logEntries: [] });
  },

  addServerError: (message, action, severity, partialCostLine, idPrefix, sessionId) => {
    const now = Date.now();
    const err = {
      id: nextMessageId(idPrefix ?? 'info'),
      category: 'general' as const,
      message,
      recoverable: true,
      timestamp: now,
      // #3587: optional inline recovery action (e.g. "Try as alice").
      // Only attached when the caller has enough context to offer a
      // one-click retry — undefined for the common path so the toast
      // renders message-only as before.
      ...(action ? { action } : {}),
      // #4148: severity differentiates non-fatal warnings (e.g.
      // MAX_TOOL_ROUNDS_REACHED) from destructive STREAM_ERROR / ABORT.
      // Defaults to 'error' when unset — existing call sites unchanged.
      ...(severity ? { severity } : {}),
      // #5039: optional partial-cost sub-line surfaced under the main
      // message when PR #5037 folded parent + Task subagent rounds onto
      // the error envelope. Only attached when the caller has a
      // non-empty pre-formatted line — undefined for every error path
      // that doesn't carry partials so the toast renders message-only.
      ...(partialCostLine ? { partialCostLine } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    set((state) => ({
      serverErrors: [...state.serverErrors, err].slice(-10),
    }));
  },

  dismissServerError: (id: string) => {
    set((state) => ({
      serverErrors: state.serverErrors.filter((e) => e.id !== id),
    }));
  },

  // #5356: dismiss the exposure warning banner for this connection.
  dismissExposureBanner: () => {
    set({ exposureBannerDismissed: true });
  },

  // #5821: dismiss the billing warning banner for this connection. A later
  // billing_canary broadcast with a CHANGED warning set re-surfaces it.
  dismissBillingBanner: () => {
    set({ billingBannerDismissed: true });
  },

  addInfoNotification: (message: string) => {
    const now = Date.now();
    const notification = {
      id: nextMessageId('info-notif'),
      category: 'general' as const,
      message,
      recoverable: true,
      timestamp: now,
    };
    set((state) => ({
      infoNotifications: [...state.infoNotifications, notification].slice(-10),
    }));
  },

  dismissInfoNotification: (id: string) => {
    const { infoNotifications } = get();
    if (!infoNotifications.some((e) => e.id === id)) {
      return;
    }
    set({
      infoNotifications: infoNotifications.filter((e) => e.id !== id),
    });
  },

  dismissSessionNotification: (id: string) => {
    set((state) => ({
      sessionNotifications: state.sessionNotifications.filter((n) => n.id !== id),
    }));
  },

  // #4890 — Slack-style intervention notifications widget. `read` (a
  // timestamp) is distinct from `dismiss` (removal). Reading means the
  // operator explicitly acknowledged the alert — clicking a widget row,
  // hitting the per-row "mark as read" button, "Mark all read", or
  // switching to the alert's session via any session-switch path. Opening
  // the widget panel by itself does NOT mark notifications read; only the
  // explicit per-row / bulk / session-switch actions do. Once stamped, the
  // alert stops counting toward the unread badge but remains in the
  // widget's history list. Idempotent: a second mark-read keeps the first
  // timestamp so re-opens don't masquerade as fresh acknowledges.
  markSessionNotificationRead: (id: string) => {
    set((state) => ({
      sessionNotifications: state.sessionNotifications.map((n) =>
        n.id === id && n.readAt === undefined
          ? { ...n, readAt: Date.now() }
          : n,
      ),
    }));
  },

  markAllSessionNotificationsRead: () => {
    const now = Date.now();
    set((state) => ({
      sessionNotifications: state.sessionNotifications.map((n) =>
        n.readAt === undefined ? { ...n, readAt: now } : n,
      ),
    }));
  },

  // #4982 — SessionNotFoundChip banner state setters. message-handler sets
  // the value from `session_error{code:'SESSION_NOT_FOUND'}` (and also
  // clears activeSessionId in the same set call to break the resend loop).
  // Dismiss clears the banner; switchSession also clears it (see the
  // explicit clear in switchSession below).
  setSessionNotFoundError: (err) => {
    set({ sessionNotFoundError: err });
  },
  dismissSessionNotFoundError: () => {
    set({ sessionNotFoundError: null });
  },

  // #7603 — manual escape from the container-lost banner. The state is
  // otherwise released only by a completed turn (`result`), which is the one
  // positive proof the container works again; a user who has already dealt
  // with the outage out-of-band shouldn't have to run a turn to clear it.
  // Uses the shared `clearContainerLostPatch()` so the dismiss and the
  // turn-completion path cannot clear different field sets.
  dismissContainerLost: (sessionId: string) => {
    if (!get().sessionStates[sessionId]) return;
    updateSession(sessionId, () => clearContainerLostPatch());
  },

  // Multi-server registry actions
  addServer: (name: string, wsUrl: string, token: string): ServerEntry => {
    const [updated, entry] = addServerEntry(get().serverRegistry, name, wsUrl, token);
    set({ serverRegistry: updated });
    return entry;
  },

  removeServer: (serverId: string) => {
    const updated = removeServerEntry(get().serverRegistry, serverId);
    // If removing the active server, disconnect
    if (get().activeServerId === serverId) {
      get().disconnect();
      set({ activeServerId: null });
    }
    set({ serverRegistry: updated });
  },

  updateServer: (serverId: string, patch: Partial<Pick<ServerEntry, 'name' | 'wsUrl' | 'token' | 'pinnedIdentityKey'>>) => {
    const updated = updateServerEntry(get().serverRegistry, serverId, patch);
    set({ serverRegistry: updated });
  },

  /**
   * Switch to a different server — disconnects current, clears session state,
   * then connects fresh. Use for user-initiated server changes.
   */
  switchServer: (serverId: string) => {
    // An empty saved ID would select the local cache. Local selection uses null.
    if (serverId === '') return;
    const server = get().serverRegistry.find(s => s.id === serverId);
    if (!server) return;
    // No-op if already connected to this server
    if (serverId === get().activeServerId && get().connectionPhase === 'connected') return;
    // Disconnect, switch persistence scope, reset in-memory state, restore the
    // new scope's persisted active session — the shared context-switch teardown.
    retargetToServer(set, get, serverId, shouldKeepCredentialRecovery(get(), serverId, server.wsUrl, server.token, pendingPairingId));
    // Connect to the new server
    get().connect(server.wsUrl, server.token);
  },

  /**
   * Reconnect to a known server without clearing session state.
   * Use for auto-reconnect on startup or after transient disconnects.
   *
   * #7570 — "without clearing session state" holds for the SAME daemon:
   * `retryConnection` and the startup auto-connect both pass the active server.
   * When `serverId`'s `wsUrl` is not the one the store last connected to, this is
   * a context SWITCH however it was reached, and it runs the same teardown as
   * `switchServer` — otherwise the connection-scoped roster (`serverCapabilities`,
   * `permissionModesByProvider`, `environments`, `checkpoints`, …) crosses to the
   * other daemon, because `connect()`'s url-differs self-clear runs
   * `forgetSession()`, which does not clear it. A roster crossing to a DIFFERENT
   * daemon needs `activeServerId` to move without `switchServer` (the registry
   * edited in another tab, corrupt storage) and is not reachable today; the
   * branch itself is: a Retry after a #5555 tunnel-URL rotation passes the active
   * server with a repointed `wsUrl`.
   *
   * The test is `isDifferentDaemonUrl`, the predicate `connect()`'s own
   * self-clear uses for the same question: the target's `wsUrl` against the
   * store's. `wsUrl` is recorded at `auth_ok` and nulled by the teardown, so
   * `null` means "never connected" (a fresh page's startup auto-connect, which
   * must keep the cache it just hydrated) and is not a different daemon. A
   * registry entry repointed to a rotated tunnel URL reads as different —
   * `connect()` always treated it so — and takes the full teardown instead of the
   * lighter `forgetSession()`; that keeps the persisted cache and restores the
   * active session, where the self-clear wiped both.
   */
  connectToServer: (serverId: string) => {
    if (serverId === '') return;
    const server = get().serverRegistry.find(s => s.id === serverId);
    if (!server) return;
    if (isDifferentDaemonUrl(get().wsUrl, server.wsUrl)) {
      retargetToServer(set, get, serverId);
    } else {
      setServerScope(serverId);
      set({ activeServerId: serverId, credentialRecoveryRequired: get().credentialRecoveryRequired && get().activeServerId === serverId });
    }
    get().connect(server.wsUrl, server.token);
  },

  /**
   * Connect to the local same-origin daemon ("this machine"). Mirrors
   * switchServer but for the registry-less local target (scope `null`), so a
   * desktop/LAN-client user can switch back from a remote LAN server to their
   * own host. No-op when no same-origin token is available. (#5281 ①.2)
   */
  connectLocal: () => {
    const token = getLocalConnectionToken();
    if (token === null) return;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = `${proto}://${window.location.host}/ws`;
    // Already on local and connected — nothing to do.
    if (get().activeServerId === null && get().connectionPhase === 'connected') return;
    // Same teardown as switchServer, with the persistence scope switched to
    // local (null).
    retargetToServer(set, get, null);
    get().connect(wsUrl, token);
  },

  /**
   * Reconnect to the *active* server — registry server when `activeServerId` is
   * set, else the local same-origin daemon. The manual "Retry" affordance must
   * target whatever we were connected to; building the URL from
   * `window.location.host` unconditionally (the old App-level handler) silently
   * reconnected a dropped remote LAN session to the *local* daemon instead
   * (#5284). Unlike switchServer/connectLocal this preserves session state — a
   * retry resumes the same connection rather than switching contexts, so it
   * reuses connectToServer's no-reset reconnect for the registry case. (That
   * reconnect is no-reset only while the target is the daemon the store last
   * connected to; a repointed `wsUrl` takes the switch teardown — #7570.)
   */
  retryConnection: () => {
    // #5698 — a user-initiated retry starts a fresh reconnect ladder. Without
    // this, retrying from the terminal 'server_down' state would immediately
    // re-exhaust the (still-maxed) counter and give up again on the first failure.
    resetReconnectAttempt();
    const target = resolveRetryTarget(get());
    if (target.kind === 'registry') {
      get().connectToServer(target.serverId);
    } else if (target.kind === 'direct') {
      const { ctx } = target;
      get().connect(ctx.savedConnection.url, ctx.token, {
        _identityTarget: reconnectConnectionIdentity(ctx.identityTarget ?? captureConnectionIdentity(ctx.url, ctx.savedConnection, null), ctx.verifiedIdentityKey, ctx.savedConnection),
        _serverId: null,
      });
    } else if (target.kind === 'local') {
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      get().connect(`${proto}://${window.location.host}/ws`, target.token);
    }
  },

  /**
   * Add a server from a pairing URL and connect via the ephemeral pairing
   * handshake — no permanent token typed (#5281 ③ PR 2). The entry starts with
   * an empty token; the session token issued in `auth_ok` replaces it (handled
   * in the auth_ok message handler) so reconnects authenticate normally. A
   * `pair_fail` clears the armed pairing id and surfaces the reason.
   */
  pairServer: (name: string, wsUrl: string, pairingId: string, identityKey?: string): ServerEntry => {
    const entry = get().addServer(name, wsUrl, '');
    pendingPairingId = pairingId;
    // #5536 — capture the daemon's identity (from the trusted pairing URL `idk=`)
    // for this pairing attempt. Verified against the server's signed exchange key
    // on the first handshake and pinned on success (key_exchange / auth_ok).
    setPendingPairingIdentityKey(identityKey ?? null);
    get().switchServer(entry.id);
    return entry;
  },
}));

/**
 * Selector: `retryConnection()` has somewhere to reconnect to. The Reconnect
 * control in the Disconnected state renders only where this holds, so the button
 * is never one that silently does nothing (#9706). Read it through
 * `useConnectionStore(selectHasRetryTarget)` so the answer follows `activeServerId`,
 * the registry and `wsUrl`. The resolver also reads the live socket and the
 * connection context (module state); every transition of those is followed by a
 * store update in the same turn, which re-runs this selector.
 */
export const selectHasRetryTarget = (s: Pick<ConnectionState, 'activeServerId' | 'serverRegistry' | 'wsUrl'>): boolean =>
  resolveRetryTarget(s).kind !== 'none';

// Type for the store API used by message-handler
type StoreApi = {
  getState: () => ConnectionState;
  setState: (s: Partial<ConnectionState> | ((state: ConnectionState) => Partial<ConnectionState>)) => void;
};

// Wire up the store reference synchronously now that create() has returned
setStore({
  getState: useConnectionStore.getState,
  setState: useConnectionStore.setState as StoreApi['setState'],
});

/**
 * #9844: the "Stop was not sent" notice describes the outage it was raised in, so it goes when the
 * connection comes back (as in the mobile app, #9732). Found by its own id prefix; every other
 * notice is left alone. Installed once at startup, below.
 */
let stopNotSentSweepInstalled = false;
export function installStopNotSentSweep(): void {
  if (stopNotSentSweepInstalled) return;
  stopNotSentSweepInstalled = true;
  useConnectionStore.subscribe((state, prev) => {
    if (state.connectionPhase !== 'connected' || prev.connectionPhase === 'connected') return;
    const kept = state.serverErrors.filter((e) => !isStopNotSentNotice(e));
    if (kept.length !== state.serverErrors.length) useConnectionStore.setState({ serverErrors: kept });
  });
}
installStopNotSentSweep();

// Track server connection status — mark registry entry as connected + persist active server ID
let _prevConnectionPhase: string | null = null;
let _prevActiveServerId: string | null = null;
useConnectionStore.subscribe((state) => {
  const wasConnected = _prevConnectionPhase === 'connected';
  _prevConnectionPhase = state.connectionPhase;
  if (state.connectionPhase === 'connected' && !wasConnected) {
    if (state.activeServerId) {
      const updated = markServerConnected(state.serverRegistry, state.activeServerId);
      useConnectionStore.setState({ serverRegistry: updated });
    }
  }

  // Persist active server ID changes
  if (state.activeServerId !== _prevActiveServerId) {
    _prevActiveServerId = state.activeServerId;
    persistActiveServer(state.activeServerId);
  }
});

// Persist session messages, active session, session list when they change
let _prevActiveSessionId: string | null = null;
// #9699: compare the messages array by reference, not its length: a bubble flipping to
// "Not sent", a streamed delta or an edit changes content without changing the count.
// The store replaces the array on every change, so this is O(1) per session per update.
const _prevMessageRefs: Record<string, unknown[]> = {};
let _prevSessions: SessionInfo[] = [];
useConnectionStore.subscribe((state) => {
  // Persist active session ID changes
  if (state.activeSessionId !== _prevActiveSessionId) {
    // Flush messages for the previous session before switching (avoids losing debounced writes)
    if (_prevActiveSessionId) {
      const prevSs = state.sessionStates[_prevActiveSessionId];
      if (prevSs) {
        persistSessionMessages(_prevActiveSessionId, prevSs.messages);
        _prevMessageRefs[_prevActiveSessionId] = prevSs.messages;
      }
    }
    _prevActiveSessionId = state.activeSessionId;
    persistActiveSession(state.activeSessionId);
  }

  // Persist messages for ALL sessions with changed message counts (not just active)
  for (const [sessionId, ss] of Object.entries(state.sessionStates)) {
    const prev = _prevMessageRefs[sessionId];
    if (ss.messages !== prev && !(prev === undefined && ss.messages.length === 0)) {
      _prevMessageRefs[sessionId] = ss.messages;
      persistSessionMessages(sessionId, ss.messages);
    }
  }
  // Drop references for sessions that are gone (removed, logout, scope reset) so their
  // message arrays, image data included, are not retained.
  for (const sessionId of Object.keys(_prevMessageRefs)) {
    if (!(sessionId in state.sessionStates)) delete _prevMessageRefs[sessionId];
  }

  // Persist session list when it changes (reference equality — catches renames, model changes, etc.)
  if (state.sessions !== _prevSessions) {
    _prevSessions = state.sessions;
    if (state.sessions.length > 0) {
      persistSessionList(state.sessions);
    }
  }
});

// Reconnect or refresh on tab/window visibility change
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    const state = useConnectionStore.getState();
    const { socket, connectionPhase, wsUrl, apiToken, activeSessionId, sessionStates } = state;
    const visible = document.visibilityState === 'visible';

    // #3671: tell the server which side of the visible/hidden edge we're on
    // so completion pushes don't get suppressed when the dashboard tab is in
    // the background. Server defaults visible=true on every fresh connect, so
    // sending only on edge transitions (memoised in sendClientVisible) is
    // enough — no spam during quick alt-tab cycles.
    sendClientVisible(socket, visible);

    if (visible) {
      if (connectionPhase === 'server_down') {
        // #5698 — the reconnect ladder gave up while the tab was hidden (e.g. the
        // laptop slept through the whole backoff budget). The server is very
        // likely fine now, so a wake is the natural moment to try again. Reuse
        // the manual-retry path (resets the ladder + reconnects) so the user
        // doesn't have to hunt for the Reconnect button after every sleep.
        console.log('[ws] Tab became visible while server_down — retrying');
        state.retryConnection();
      } else if (connectionPhase === 'connected' && socket && socket.readyState !== WebSocket.OPEN && wsUrl && apiToken !== null) {
        console.log('[ws] Tab became visible, socket stale — reconnecting');
        state.connect(wsUrl, apiToken);
      } else if (connectionPhase === 'connected' && activeSessionId && sessionStates[activeSessionId]) {
        // Force messages array reference bump so React re-renders any
        // content that accumulated while the tab was in the background.
        // Chrome throttles setTimeout in hidden tabs, so delta flushes
        // may have been delayed — the data is in the store but the UI
        // may show stale DOM.
        const ss = sessionStates[activeSessionId];
        useConnectionStore.setState({ messages: [...ss.messages] });
      }
    }
  });
}

// One bounded timer follows the pending marker, so every settlement/reset/socket
// close cancels it. A lost reply must not disable recovery controls indefinitely.
let failedRestoreActionTimer: ReturnType<typeof setTimeout> | null = null;
useConnectionStore.subscribe((state, previous) => {
  if (state.failedRestoreActionPending === previous.failedRestoreActionPending) return;
  if (failedRestoreActionTimer !== null) clearTimeout(failedRestoreActionTimer);
  failedRestoreActionTimer = null;
  const pending = state.failedRestoreActionPending;
  if (!pending) return;
  failedRestoreActionTimer = setTimeout(() => {
    if (useConnectionStore.getState().failedRestoreActionPending !== pending) return;
    useConnectionStore.setState({
      failedRestoreActionPending: null,
      failedRestoreActionAmbiguous: useConnectionStore.getState().serverCapabilities.failedRestoreActionRequestIdV1 !== true,
      failedRestoreActionResult: { action: pending.action, ok: false, count: pending.totals?.count ?? 0, kept: pending.totals?.kept ?? 0, failed: (pending.totals?.failed ?? 0) + 1, code: 'FAILED_RESTORE_ACTION_TIMEOUT', message: 'The recovery action timed out. Refresh and try again.' },
    });
    useConnectionStore.getState().requestFailedRestores();
  }, 30_000);
});

// Roster reads also settle when the send succeeds but no reply arrives.
let failedRestoreRosterTimer: ReturnType<typeof setTimeout> | null = null;
useConnectionStore.subscribe((state, previous) => {
  if (state.socket !== previous.socket || (state.connectionPhase !== previous.connectionPhase && state.connectionPhase !== 'connected')) {
    useConnectionStore.setState({ failedRestoreNewThreadPending: null, failedRestoreNewThreadResult: null, failedRestoreActionPending: null, failedRestoresRetryAt: 0, failedRestoreActionAmbiguous: false, failedRestoresLoading: false });
    return;
  }
  if (state.failedRestoresLoading === previous.failedRestoresLoading) return;
  if (failedRestoreRosterTimer !== null) clearTimeout(failedRestoreRosterTimer);
  failedRestoreRosterTimer = null;
  if (state.failedRestoresLoading) failedRestoreRosterTimer = setTimeout(() => {
    useConnectionStore.setState({ failedRestoresLoading: false });
  }, 30_000);
});

// Leave delivery margin beyond the server's 30s startup-settlement wait.
// Correlation keeps stale replies from selecting an unrelated session.
let failedRestoreNewThreadTimer: ReturnType<typeof setTimeout> | null = null;
useConnectionStore.subscribe((state, previous) => {
  if (state.failedRestoreNewThreadPending === previous.failedRestoreNewThreadPending) return;
  if (failedRestoreNewThreadTimer !== null) clearTimeout(failedRestoreNewThreadTimer);
  failedRestoreNewThreadTimer = null;
  const pending = state.failedRestoreNewThreadPending;
  if (!pending) return;
  failedRestoreNewThreadTimer = setTimeout(() => {
    if (useConnectionStore.getState().failedRestoreNewThreadPending !== pending) return;
    useConnectionStore.setState({ failedRestoreNewThreadPending: null, failedRestoreNewThreadResult: {
      sourceSessionId: pending.sessionId, ok: false, code: 'FAILED_RESTORE_NEW_THREAD_TIMEOUT',
      message: 'The new-thread request timed out. Check the session list before trying again; the new session may still be starting.',
    } });
  }, 60_000);
});
