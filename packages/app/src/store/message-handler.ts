import { InputStatusRecovery } from '@chroxy/store-core';
import { isWireMessage, getWsCloseMessage, WS_CLOSE_CREDENTIAL_INVALID, folderTrustEntryFromFrame, folderTrustNoticeFromReply, folderTrustNoticeAfterFrame, findFolderTrustReplySession, findFolderTrustErrorSession, FOLDER_TRUST_FALLBACK_ERROR, captureConnectionIdentity, connectionMatchesEndpoint, effectiveConnectionIdentity, CredentialSettlement, handleAuthBootstrap, STOP_NOT_SENT_ID_PREFIX, isStopNotSentNotice, type SettledCredential } from '@chroxy/store-core';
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
 */
import { retirePendingPlaceholder, holdsUnackedFakedTurn, markOwnQueuedOnInterruptedResult } from '@chroxy/store-core';
import { Alert, AppState, Platform } from 'react-native';
import {
  createKeyPair,
  deriveSharedKey,
  deriveConnectionKey,
  generateConnectionSalt,
  DIRECTION_CLIENT,
  DIRECTION_SERVER,
  type EncryptionState,
  type KeyPair,
  type EncryptedEnvelope,
} from '../utils/crypto';
import { registerForPushNotifications } from '../notifications';
import { stripAnsi, filterThinking, nextMessageId } from './utils';
import { appendServerError, isRestoreFailureSummary } from '../utils/restoreFailureNotices';
import {
  resolveSessionId,
  handleUserInput as sharedUserInput,
  handleMessage as sharedMessageHandler,
  // available_permission_modes / session_updated / confirm_permission_mode /
  // agent_busy / budget_resumed migrated to the shared dispatch table (#5556)
  handleClaudeReady as sharedClaudeReady,
  // #7603: shared release path for the container-lost state (see `case 'result'`).
  clearContainerLostPatch,
  // thinking_level_changed handled via the shared dispatch table (#7807;
  // runDispatch) — no local import needed.
  handleBudgetExceeded as sharedBudgetExceeded,
  // plan_started / inactivity_warning / dev_preview / dev_preview_stopped
  // migrated to the shared dispatch table (#5556 slice 2)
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
  // #7326 — the chip for a truncated / refused / stopped turn (turn-outcome-marker.ts).
  appendTurnOutcomeMarker,
  isInterruptedResult,
  handleAuthOk as sharedAuthOk,
  parseConnectedClients as sharedParseConnectedClients,
  handleAuthFail as sharedAuthFail,
  handleCredentialInvalidated as sharedCredentialInvalidated,
  shouldForgetOnAuthFail,
  classifyCredentialNotice,
  handleKeyExchangeOk as sharedKeyExchangeOk,
  handleServerMode as sharedServerMode,
  // checkpoint_created / checkpoint_list migrated to the shared dispatch table
  // (#5618 Batch 6); checkpoint_restored is not migrated in this batch — it
  // stays platform-local (here as a switch case; the dashboard via its
  // HANDLERS map), so this shared import remains.
  handleError as sharedError,
  handleSessionError as sharedSessionError,
  handleSessionCreateFailed as sharedSessionCreateFailed,
  planCreateFailure,
  stashCreateFailure,
  settleCreateFailures,
  clearPendingCreateFailures,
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
  isQuestionAnswerConfirmed,
  handlePermissionExpired as sharedPermissionExpired,
  // #7380 — one wording for the #2833 already-answered race, shared with the
  // dashboard (which surfaces the same words as an info toast).
  PERMISSION_ALREADY_ANSWERED_NOTICE,
  // #7388 — one predicate for "was this permission already answered?", shared
  // with the dashboard so the #2833 suppression cannot drift between clients.
  // Keys on a REAL user decision, not merely `answered` being set:
  // history_replay_end stamps '(resolved)' on prompts nobody answered (#7380).
  isPermissionRequestAnswered,
  hasPermissionOutcomeRecord,
  handlePermissionTimeout as sharedPermissionTimeout,
  // permission_rules_updated migrated to the shared dispatch table (#5556)
  // #5454 — remaining both-sides duplicates extracted into store-core
  handleTokenRotated as sharedTokenRotated,
  handlePairFail as sharedPairFail,
  // session_cost_threshold_crossed + notification_prefs migrated to the shared
  // dispatch table (#5556 slice 2) — notification_prefs's previously-inline
  // Zod parse now routes through the shared handleNotificationPrefs.
  // #5454 — pure core of the #554 stream-split block (permission_request)
  resolvePermissionStreamSplit,
  // directory_listing / file_listing / file_content / write_file_result —
  // migrated to the shared dispatch table (#5556 slice 3 / #5653).
  buildSessionListPatches as sharedBuildSessionListPatches,
  reconcileSessionDecision,
  cumulativeUsageEquals as sharedCumulativeUsageEquals,
  chunkSubscribeSessionIds as sharedChunkSubscribeSessionIds,
  SESSION_LIST_SUBSCRIBE_CHUNK_SIZE,
  handleSessionTimeout as sharedSessionTimeout,
  handleSessionWarning as sharedSessionWarning,
  handleSessionSwitched as sharedSessionSwitched,
  // diff_result / git_status_result / git_branches_result / git_stage_result /
  // git_unstage_result / git_commit_result — migrated to the shared dispatch
  // table (#5556 slice 3 / #5653).
  // agent_spawned / agent_completed / agent_event / background_work_changed /
  // mcp_servers / session_usage / web_task_list / web_feature_status migrated
  // to the shared dispatch table (#5556 slice 2)
  handleResultUsage as sharedResultUsage,
  handleResultQueueReconcile,
  handleServerError as sharedServerError,
  serverErrorEndsTurn,
  pendingTurnHasStarted,
  handleServerStatusLegacy as sharedServerStatusLegacy,
  // web_task_created / web_task_updated — migrated to the shared dispatch table
  // (#5556 slice 4); the app no longer imports the upsert helper directly.
  handleWebTaskError as sharedWebTaskError,
  applyOrphanDeltas,
  isActivityEvent,
  // #5163 (epic #5159) — Control Room cross-session activity reducer:
  // snapshot replace + self-healing delta upsert + terminal-retention prune.
  // The mobile MissionControlScreen (#5968 / #6245) and the dashboard panel
  // both consume this one implementation; #6246 wires the feeder here.
  applyActivitySnapshot,
  applyActivityDelta,
  // #5039: shared partial-cost line helper — the same one the dashboard
  // toast uses, so the mobile Alert and the dashboard sub-line can't
  // drift apart on copy/format.
  formatPartialCostLine,
  // #5515 (epic #5514): latency instrumentation primitives.
  RollingPercentiles,
  // #5556 (epic #5514): shared stateful EWMA RTT smoother.
  RttSmoother,
  // #5556 (epic #5514): shared delta-flusher wiring (accumulator + timer +
  // override) — the client supplies only its `applyDeltas` store mutation.
  createDeltaFlusher,
  // #6035: shared connection runtime — the heartbeat ping loop, pong-timeout
  // reaper, handshake-window timer, and pong RTT measurement (formerly the
  // byte-identical copy shared with the dashboard). The app injects its wsSend /
  // quality-write sink / owned RttSmoother / latency-log hook. Constants aliased
  // so the local `HEARTBEAT_INTERVAL_MS` / `HANDSHAKE_TIMEOUT_MS` exports
  // re-source them.
  createHeartbeatController,
  HEARTBEAT_INTERVAL_MS as SC_HEARTBEAT_INTERVAL_MS,
  HANDSHAKE_TIMEOUT_MS as SC_HANDSHAKE_TIMEOUT_MS,
  LATENCY_LOG_INTERVAL_MS as SC_LATENCY_LOG_INTERVAL_MS,
  // epic #5556, sub-item 3: shared client message dispatch table.
  // Pure-delegation cases that were byte-identical with the dashboard route
  // through this table; a miss falls through to the switch below unchanged.
  createDispatchTable,
  runDispatch,
  // #6861 — `#`-prefix quick-append ack: shared parser + confirmation formatter
  // (byte-identical wording with the dashboard).
  handleAppendMemoryResult as sharedAppendMemoryResult,
  formatMemoryAppendNotice,
  // #8224 — file a permission-mode roster under the provider it describes.
  mergePermissionModesByProvider,
  // #9035 — a refused input resolves its delivery record so the composer restores it.
  rejectInputDeliveryForConflict,
  utf16Prefix,
} from '@chroxy/store-core';
import type {
  DeltaFlusher,
  HeartbeatController,
  ClientStoreAdapter,
  DispatchCallbackName,
  DispatchCallbackPayload,
} from '@chroxy/store-core';
import { PROTOCOL_VERSION, turnCompletionNoticeText } from '@chroxy/protocol';
// #6246 — Control Room activity wire schemas. Validated defensively before the
// store-core reducer so a malformed payload is dropped, not crashed on (same
// pattern the dashboard feeder uses). Resolved via the jest moduleNameMapper
// `^@chroxy/protocol/schemas$` and the protocol package's `./schemas` export.
import { ServerActivitySnapshotSchema, ServerActivityDeltaSchema, ServerExternalSessionsSnapshotSchema, ServerPermissionInputSchema, ServerSessionPrStatusSchema } from '@chroxy/protocol/schemas';
import { hapticSuccess } from '../utils/haptics';
import type {
  ChatMessage,
  ConnectionContext,
  ConnectionState,
  CustomAgent,
  QueuedMessage,
  ServerError,
  SessionInfo,
  SessionNotification,
  SessionState,
  SlashCommand,
  ProviderInfo,
  ConversationSummary,
  SearchResult,
  PermissionRule,
  DirectoryListing,
} from './types';
import { createEmptySessionState } from './utils';
import { deriveActivityState } from './session-activity';
import { recordCachedStateOwner, repointCachedStateOwner, cachedStateBelongsToOtherIdentity } from './cached-state-owner';
import { clearPersistedSession, persistLastConversationId, loadLastConversationId } from './persistence';
import { liftRejectedCredential, markRejectedCredential } from './rejected-credential';
import { getCallback, takeCreateReply } from './imperative-callbacks';
import { attributeDirectoryListing } from './directory-listing-requests';
import type { CallbackName } from './imperative-callbacks';
import { useMultiClientStore } from './multi-client';
import { useWebStore } from './web';
import { useCostStore } from './cost';
import { useTerminalStore } from './terminal';
import { useNotificationStore } from './notifications';
import { useConversationStore } from './conversations';
import { useConnectionLifecycleStore } from './connection-lifecycle';
import { recordVerifiedLanCandidate } from '../utils/endpoint-selector';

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

/** @internal Exposed for testing only — resets the store reference to null. */
export function _testResetStore(): void {
  _store = null;
}

function getStore(): StoreApi {
  if (!_store) throw new Error('Store not initialized — call setStore() first');
  return _store;
}

// Re-export encrypt for wsSend (import is used inside the function)
import { encrypt, decrypt } from '../utils/crypto';

// ---------------------------------------------------------------------------
// EncryptionContext — E2E encryption state grouped into a sub-interface so
// it's reusable, discoverable, and resettable as a unit (#3049, phase 2 of
// #2662). Combines the post-handshake `EncryptionState` (sharedKey + nonces,
// imported via `../utils/crypto`, which re-exports the type from
// `@chroxy/store-core`) with the in-flight key-exchange fields
// (`pendingKeyPair`, `pendingSalt`) that the handshake produces and then
// drops once a shared key is derived.
// ---------------------------------------------------------------------------

export interface EncryptionContext {
  /** Post-handshake state: shared key + send/recv nonce counters. Null until handshake completes. */
  encryptionState: EncryptionState | null;
  /** Ephemeral X25519 keypair for the in-flight handshake. Cleared once the shared key is derived. */
  pendingKeyPair: KeyPair | null;
  /** Connection salt sent with the public key during the handshake. Cleared once the shared key is derived. */
  pendingSalt: string | null;
  /**
   * #9940 — whether THIS connection's `auth_ok` required E2E encryption. `null`
   * until `auth_ok` says (pre-auth, after a reset, or in a runtime that never
   * connected), so a delivery-critical sender can refuse a plaintext frame
   * whenever it cannot prove plaintext is what the server expects. See
   * `isEncryptionReadyForSend`.
   */
  encryptionRequired: boolean | null;
}

const INITIAL_ENCRYPTION_CONTEXT: EncryptionContext = {
  encryptionState: null,
  pendingKeyPair: null,
  pendingSalt: null,
  encryptionRequired: null,
};

// ---------------------------------------------------------------------------
// MessageHandlerContext — all resettable per-connection mutable state
//
// Grouping these here makes it possible to reset the entire handler state
// in one call (resetAllHandlerState) and paves the way for per-handler
// extraction in future refactoring steps.
// ---------------------------------------------------------------------------

interface MessageHandlerContext extends EncryptionContext {
  // History replay
  //
  // #4512 — per-session replay tracking (mirror of dashboard #4493) used to
  // live here as a `Set<string>`. #7497 removed it: the per-session replay
  // window is the REFCOUNT in store-core's replay-reconcile module, which both
  // clients already drive from the `history_replay_*` frames, and two maps
  // answering "is this session replaying" drifted in both directions. Read it
  // through `isSessionReplaying` below. The per-session scoping the Set existed
  // for is unchanged and still load-bearing: `replayHistory()` chunks over
  // `setImmediate`, so live broadcasts for session B interleave with A's
  // replay, and a per-connection boolean would suppress B's live activity.

  // Permission boundary message splitting (#554)
  postPermissionSplits: Set<string>;
  deltaIdRemaps: Map<string, string>;

  // #10054 — sessions with turn activity since their last live `result`
  // (any stream, tool, message, prompt or busy frame, or a busy session_list
  // entry). Removal retires the mark so a reused ID starts clean (#10062).
  // The next live `result` consumes the mark and raises "Task completed" for a
  // background session. Not `isIdle`: the server broadcasts
  // session_activity(isBusy: false) just before `result`, and
  // `streamingMessageId` is already cleared by stream_end. Not just a response
  // stream_start: most providers open one only when reply text arrives, so a
  // tool-only turn, a non-streamed reply, or a turn joined mid-way has none.
  liveTurnSessions: Set<string>;

  // Terminal write batching
  pendingTerminalWrites: string;
  terminalWriteTimer: ReturnType<typeof setTimeout> | null;

  // Client-side heartbeat + handshake timeout (#6035): the ping loop, the
  // pong-timeout reaper, the handshake-window timer, and the pong RTT
  // measurement now live in the shared `createHeartbeatController`
  // (store-core/connection-runtime), lifted from the byte-identical copy this
  // file shared with the dashboard. Lives on the context (one per connection)
  // so `resetAllHandlerState` tears it down by replacing the context, exactly
  // like the heartbeat fields it replaces.
  heartbeat: HeartbeatController<WebSocket>;
  // #5556: EWMA-smoothed RTT (replaces the inlined `ewmaRtt` accumulator).
  // Declared here (not inside the controller) because the delta-flusher also
  // reads `rttSmoother.value` for its adaptive interval.
  //
  // #7468: BOTH consumers reach it through the context (`ctx.rttSmoother`) —
  // the heartbeat controller at construction, the delta flusher lazily on each
  // schedule. They used to close over a `const` local to createDefaultContext
  // instead, which left this field with zero readers: a standing
  // `::warning::` from scripts/lint-write-only-ctx-fields.mjs, and
  // "replace the context, replace the smoother" true only at construction
  // rather than at the point of use.
  rttSmoother: RttSmoother;

  // Delta batching (#5556): the accumulator map + coalescing timer + adaptive
  // window now live inside the shared `createDeltaFlusher`. The hot path writes
  // into `deltaFlusher.pendingDeltas`; `applyDeltas` (the store mutation) is
  // the only platform-specific piece — see `createDefaultContext`.
  deltaFlusher: DeltaFlusher;

  // #5515 (epic #5514): latency instrumentation. `deltaServerTs` records the
  // server-stamped serverTs (and local recv time) of the OLDEST un-rendered
  // delta per messageId; on flush we measure serverTs→render (token-to-render)
  // and recv→render (client-side render cost) into the rolling buffers. See
  // store-core/latency-stats for the clock discipline.
  deltaServerTs: Map<string, { serverTs: number; recvAt: number }>;
  tokenToRender: RollingPercentiles;
  clientRender: RollingPercentiles;
  lastLatencyLogAt: number;

  // Message queue
  messageQueue: QueuedMessage[];

  // #5555 (auth_bootstrap) — set from auth_ok's `capabilities.authBootstrap`.
  // When true, the server pushes an `auth_bootstrap` burst frame carrying the
  // provider / slash-command / agent lists, so the connect-time list_* request
  // round trip is skipped (in BOTH the eager and discrete key-exchange paths).
  serverWillBootstrap: boolean;
  /** The first valid roster after auth starts a fresh restore-notice snapshot. */
  awaitingRestoreFailureRefresh: boolean;
}

function createDefaultContext(): MessageHandlerContext {
  const ctx: MessageHandlerContext = {
    ...INITIAL_ENCRYPTION_CONTEXT,
    postPermissionSplits: new Set<string>(),
    deltaIdRemaps: new Map<string, string>(),
    liveTurnSessions: new Set<string>(),
    pendingTerminalWrites: '',
    terminalWriteTimer: null,
    // #6035: the shared heartbeat + handshake controller, injected with the
    // app's platform-specific effects. Built below (after `ctx` exists) so its
    // `onLatencyLog` can gate on THIS context's shared `lastLatencyLogAt`
    // throttle cursor (the same cursor the delta-flush latency path uses).
    heartbeat: null as unknown as HeartbeatController<WebSocket>,
    // #7468: constructed inline — the context field is the sole holder, so
    // there is no local for a consumer to capture instead.
    rttSmoother: new RttSmoother(),
    // #5556: the flusher owns the accumulator + coalescing timer + adaptive
    // window, sizing it off this context's own RttSmoother. `applyDeltas` is
    // the app's session-only store mutation (no flat-`messages` fallback).
    // #7468: `ctx` is read INSIDE the arrow, which `createDeltaFlusher` calls
    // lazily on each schedule ("Read lazily on each schedule so the interval
    // tracks live RTT") — never during construction — so the self-reference is
    // resolved long after `ctx` is bound. Same shape as `onLatencyLog`'s
    // `ctx.lastLatencyLogAt` read below.
    deltaFlusher: createDeltaFlusher({
      getEwmaRtt: () => ctx.rttSmoother.value,
      applyDeltas: applyDeltaBatch,
    }),
    deltaServerTs: new Map<string, { serverTs: number; recvAt: number }>(),
    tokenToRender: new RollingPercentiles(200),
    clientRender: new RollingPercentiles(200),
    lastLatencyLogAt: 0,
    messageQueue: [],
    serverWillBootstrap: false,
    awaitingRestoreFailureRefresh: false,
  };
  ctx.heartbeat = createHeartbeatController({
    wsSend,
    // #7468: read off the context, not a local — this runs after `ctx` is
    // bound, so it is an ordinary property read.
    rttSmoother: ctx.rttSmoother,
    onPongQuality: (latencyMs, quality) => {
      useConnectionLifecycleStore.getState().setConnectionQuality(latencyMs, quality);
    },
    onLatencyLog: (line, pongRecvAt) => {
      // #5515: throttle the dev split log on the shared cursor (also used by
      // recordLatencySamples), so a streaming turn can't spam the console.
      if (pongRecvAt - ctx.lastLatencyLogAt >= LATENCY_LOG_INTERVAL_MS) {
        ctx.lastLatencyLogAt = pongRecvAt;
        console.log(line);
      }
    },
  });
  return ctx;
}

let _ctx: MessageHandlerContext = createDefaultContext();

// Session IDs can be reused after a full roster reset. A reconnect that
// retains the roster must also retain the marks for its live turns.
export function clearPendingCompletionMarks(): void {
  _ctx.liveTurnSessions.clear();
}

/**
 * Reset all resettable handler state to defaults.
 * Clears timers, drains buffers, and resets all per-connection flags.
 * Also resets the connection attempt tracking variables.
 */
export function resetAllHandlerState(): void {
  // Clear pending timers before overwriting
  if (_ctx.terminalWriteTimer) clearTimeout(_ctx.terminalWriteTimer);
  // #6035: the controller owns the heartbeat/pong/handshake timers — tear them
  // down through it (stopHeartbeat clears the interval + pong timeout; the
  // handshake clear cancels the handshake-window timer) before replacing ctx.
  _ctx.heartbeat.stopHeartbeat();
  _ctx.heartbeat.clearHandshakeTimer();
  _ctx.deltaFlusher.dispose();
  _ctx = createDefaultContext();
  // #7497 — replacing the context used to reset the replay flags for free (the
  // `replayingSessions` Set was a context field). The flag is module state in
  // store-core now, so the reset has to be explicit or this heavier reset would
  // clear STRICTLY LESS than `resetReplayFlags` does. Cursors are retained, for
  // the same reason they are there (#5555.3).
  resetReplayReconcile();
  _pendingPermissionModeRequests.clear();
  // Reset connection-attempt tracking (kept as export let for live-binding semantics)
  connectionAttemptId = 0;
  disconnectedAttemptId = -1;
  lastConnectedUrl = null;
  pendingPairingId = null;
}

/**
 * #5555 — normalize a raw provider list (from either the `provider_list`
 * response or the `auth_bootstrap` burst) into validated `ProviderInfo[]`.
 * Guards against misbehaving servers / malicious endpoints that might send
 * non-objects or objects without a string `name`, and preserves the
 * capabilities + auth/billing summary (#3404). Shared so the discrete and
 * bootstrap paths apply identical element validation.
 */
function mapProviderList(rawProviders: unknown[]): ProviderInfo[] {
  return rawProviders
    .filter(
      (p): p is { name: string; capabilities?: unknown; auth?: unknown; connections?: unknown } =>
        !!p &&
        typeof p === 'object' &&
        typeof (p as { name?: unknown }).name === 'string',
    )
    .map((p) => {
      const entry: ProviderInfo = { name: p.name };
      if (p.capabilities && typeof p.capabilities === 'object' && !Array.isArray(p.capabilities)) {
        entry.capabilities = p.capabilities as ProviderInfo['capabilities'];
      }
      if (p.auth && typeof p.auth === 'object' && !Array.isArray(p.auth)) {
        entry.auth = p.auth as ProviderInfo['auth'];
      }
      if (Array.isArray(p.connections)) {
        entry.connections = p.connections as ProviderInfo['connections'];
      }
      return entry;
    });
}

// ---------------------------------------------------------------------------
// E2E encryption state — reset on every new connection
// ---------------------------------------------------------------------------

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
export function wsSend(socket: WebSocket, payload: Record<string, unknown>): boolean {
  // Serialize/encrypt OUTSIDE the try so a JSON/crypto bug still throws loudly
  // (it's a real defect, not a transient send failure) rather than being
  // swallowed, logged as a "send threw", and re-queued forever. The nonce is
  // consumed for THIS frame here but only advanced after a successful send. (#6283)
  const data = _ctx.encryptionState
    ? JSON.stringify(
        encrypt(
          JSON.stringify(payload),
          _ctx.encryptionState.sharedKey,
          _ctx.encryptionState.sendNonce,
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
  if (_ctx.encryptionState) _ctx.encryptionState.sendNonce++;
  return true;
}

/**
 * #9940 — true when a frame handed to `wsSend` now would go out the way the
 * server expects: encrypted (a shared key is established), or plaintext on a
 * connection whose `auth_ok` said encryption is NOT required.
 *
 * Fails closed in every other state — pre-auth, the key exchange still in
 * flight, an encryption context reset under a still-referenced socket, or a
 * JS runtime (cold start from a notification action) whose crypto state was
 * never hydrated. In those states `wsSend` would put a plaintext frame on the
 * wire; an encryption-required server closes the socket on it (1008) and the
 * frame is never processed, so a caller that reported it delivered would lie.
 */
export function isEncryptionReadyForSend(): boolean {
  if (_ctx.encryptionState) return true;
  return _ctx.encryptionRequired === false;
}

/** @internal Test-only: model what this connection's `auth_ok` said about encryption. */
export function _testSetEncryptionRequired(required: boolean | null): void {
  _ctx.encryptionRequired = required;
}

/**
 * Canonical "send a WS frame iff the socket is open" helper.
 *
 * Collapses the `const { socket } = get(); if (socket && socket.readyState ===
 * WebSocket.OPEN) { wsSend(socket, payload) }` boilerplate repeated across the
 * connection store and file-operations store into one place (#5652). Reads the
 * live socket from the connection store (set via setStore), so callers never
 * have to thread it through.
 *
 * Returns `true` when the frame was sent (socket open), `false` when it was a
 * no-op (no socket / not OPEN). Most callers ignore the result (a silent no-op
 * on a closed socket is the existing behavior); the few that surface an error or
 * return a status on the closed path read the boolean.
 */
export function sendIfOpen(payload: Record<string, unknown>): boolean {
  // Treat an uninitialized store the same as "socket not open": the store
  // hasn't been wired yet (file-operations.ts imports this directly, so it
  // can be called before setStore() runs).  Return false — no send, no throw.
  if (!_store) return false;
  const socket = getStore().getState().socket;
  if (socket && socket.readyState === WebSocket.OPEN) {
    // #6288 — propagate wsSend's boolean rather than assuming OPEN ⇒ sent. The
    // socket can flip to CLOSING between the readyState check and the synchronous
    // send (the TOCTOU window wsSend guards), so wsSend may swallow an
    // InvalidStateError and return false. Callers that gate on this result
    // (Git/File ops) must see that false, or they arm a callback/spinner that
    // never resolves.
    return wsSend(socket, payload);
  }
  return false;
}

// #3672: treat iOS `inactive` as visible. `inactive` is a transient state for
// app-switcher gesture, control-center pulldown, biometric prompt, incoming
// call, and the brief moment between unlock and foreground promotion — the
// user is still right there with the phone. Treating it as not-visible flips
// the server to visible=false and arms a completion push notification, so
// the user gets a phantom buzz for a session they were just watching.
// Android never emits `inactive` (only `active` / `background`), so the
// platform check is belt-and-braces rather than load-bearing.
export function isVisibleAppState(state: string): boolean {
  if (state === 'active') return true;
  if (state === 'inactive' && Platform.OS === 'ios') return true;
  return false;
}

// #3404: edge-trigger memoisation for client_visible. Initialised to true to
// match the server's per-connection default — a freshly authenticated socket
// sees visible=true server-side until the app says otherwise, so the memo
// starts there and we only emit when the local state diverges. Reset by
// resetClientVisibleMemo() on every fresh connect.
let _lastSentVisible: boolean = true;

export function resetClientVisibleMemo(): void {
  _lastSentVisible = true;
}

/**
 * Send the current app foreground/background state to the server. The server
 * uses this to gate completion push notifications: a backgrounded client whose
 * WS socket is still alive must not be treated as an active viewer
 * (otherwise the OS keepalive grace period suppresses the push).
 *
 * Skipped when:
 *   - socket isn't open
 *   - desired state matches the last value we sent (idempotent)
 *   - E2E key exchange is mid-handshake (pendingKeyPair set, encryptionState
 *     not yet established) — sending plaintext during that window would be
 *     rejected by the server with code 1008 (Key exchange required) and
 *     trigger a reconnect loop on flaky networks.
 */
export function sendClientVisible(socket: WebSocket | null, visible: boolean): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  if (_lastSentVisible === visible) return;
  if (_ctx.pendingKeyPair !== null && _ctx.encryptionState === null) return;
  _lastSentVisible = visible;
  wsSend(socket, { type: 'client_visible', visible });
}

// ---------------------------------------------------------------------------
// Bound-session mismatch Alert helper
//
// Both `session_error` (#2904) and `web_task_error` (#2944) surface the same
// actionable Alert when the server reports a SESSION_TOKEN_MISMATCH with a
// bound session name attached. The body copy differs slightly between the two
// surfaces (chat vs. web tasks) but the title, button layout, and the
// disconnect/clearSavedConnection side-effects are identical. Centralising
// here keeps the Disconnect behaviour in lockstep across surfaces (#3022).
// ---------------------------------------------------------------------------
function showBoundSessionMismatchAlert(bodyText: string): void {
  Alert.alert(
    'Device paired to one session',
    bodyText,
    [
      { text: 'OK', style: 'cancel' },
      {
        text: 'Disconnect',
        style: 'destructive',
        onPress: () => {
          // Close the active socket, reset in-memory state AND
          // forget the stored credentials — otherwise ConnectScreen
          // auto-reconnects with the same bound token and the user
          // is stuck. `clearSavedCredentials` alone is a SecureStore
          // wipe; it doesn't touch the live socket. `disconnect()`
          // handles the socket + in-memory state;
          // `clearSavedConnection()` wipes storage + state.
          const s = getStore().getState();
          try { s.disconnect(); } catch { /* best-effort */ }
          const clearSaved = (s as unknown as { clearSavedConnection?: () => Promise<void> }).clearSavedConnection;
          if (typeof clearSaved === 'function') {
            clearSaved.call(s).catch(() => {});
          }
        },
      },
    ],
  );
}

// ---------------------------------------------------------------------------
// Pending set_permission_mode requests
//
// Tracks in-flight `set_permission_mode` requests by `requestId` so that a
// `CAPABILITY_NOT_SUPPORTED` rejection from the server can be matched back to
// the originating call and used to revert the optimistic UI state. Entries
// are cleared when the matching `permission_mode_changed` broadcast arrives
// or when the rejection is processed in the `error` case below.
// ---------------------------------------------------------------------------
interface PendingPermissionModeRequest {
  sessionId: string | null;
  previousMode: string | null;
  requestedMode: string;
}
const _pendingPermissionModeRequests = new Map<string, PendingPermissionModeRequest>();

export function registerPendingPermissionModeRequest(
  requestId: string,
  entry: PendingPermissionModeRequest,
): void {
  _pendingPermissionModeRequests.set(requestId, entry);
}

export function takePendingPermissionModeRequest(
  requestId: string,
): PendingPermissionModeRequest | undefined {
  const entry = _pendingPermissionModeRequests.get(requestId);
  if (entry) _pendingPermissionModeRequests.delete(requestId);
  return entry;
}

export function clearPendingPermissionModeRequestsForSession(sessionId: string | null): void {
  for (const [reqId, entry] of _pendingPermissionModeRequests) {
    if (entry.sessionId === sessionId) _pendingPermissionModeRequests.delete(reqId);
  }
}

/** @internal Exposed for testing only */
export function _testClearPendingPermissionModeRequests(): void {
  _pendingPermissionModeRequests.clear();
}

// ---------------------------------------------------------------------------
// Connection context (set by connect(), read by handleMessage)
// ---------------------------------------------------------------------------
let _connectionContext: ConnectionContext | null = null;
const credentialSettlements = new WeakMap<ConnectionContext, CredentialSettlement>();

function adoptReconnectToken(ctx: ConnectionContext, token: string): void {
  ctx.token = token;
}

function applySettledCredential(ctx: ConnectionContext, credential: SettledCredential | null, rotation = false): void {
  if (!credential) return;
  clearHandshakeTimer();
  adoptReconnectToken(ctx, credential.token);
  useConnectionLifecycleStore.getState().setConnectionDetails(ctx.url, credential.token);
  ctx.savedConnection = persistVerifiedConnection(rotation ? ctx.savedConnection?.url ?? ctx.url : ctx.url, credential.token, credential.pin, ctx.savedConnection);
  getStore().setState({ socket: ctx.socket });
  useConnectionLifecycleStore.getState().setConnectionPhase('connected');
  flushPushRegistration(ctx);
}

export function setConnectionContext(ctx: ConnectionContext | null): void {
  _connectionContext = ctx;
}

export function getConnectionContext(): ConnectionContext | null {
  return _connectionContext;
}

function identityTargetFor(ctx: ConnectionContext) {
  if (!ctx.identityTarget) {
    ctx.identityTarget = captureConnectionIdentity(ctx.url, useConnectionLifecycleStore.getState().savedConnection, pendingPairingIdentityKey);
    ctx.savedConnection = ctx.identityTarget.savedConnection;
  }
  return ctx.identityTarget;
}


// ---------------------------------------------------------------------------
// Encryption state accessors
// ---------------------------------------------------------------------------
export function getEncryptionState(): EncryptionState | null {
  return _ctx.encryptionState;
}

export function setEncryptionState(state: EncryptionState | null): void {
  _ctx.encryptionState = state;
}

export function getPendingKeyPair(): KeyPair | null {
  return _ctx.pendingKeyPair;
}

export function setPendingKeyPair(kp: KeyPair | null): void {
  _ctx.pendingKeyPair = kp;
}

/** #6446 — read the in-flight handshake salt, so a reset can be asserted directly. */
export function getPendingSalt(): string | null {
  return _ctx.pendingSalt;
}

/**
 * #5555 (eager key exchange) — generate this connection's ephemeral X25519
 * keypair + per-connection salt and stash them on the handler context so they
 * can be sent WITH the `auth` message (in `socket.onopen`). Returns the public
 * key + salt to inline into auth.
 *
 * The discrete `key_exchange_ok` / fallback handler reads the same
 * `_ctx.pendingKeyPair` + `_ctx.pendingSalt`, so if the server omits
 * `serverPublicKey` from auth_ok (old server, encryption disabled, eager
 * derivation failed) the client still has everything it needs to fall back to
 * the discrete handshake without regenerating keys. Crypto is identical to the
 * discrete path — only the send timing changes.
 */
export function prepareEagerKeyExchange(): { publicKey: string; salt: string } {
  _ctx.pendingKeyPair = createKeyPair();
  _ctx.pendingSalt = generateConnectionSalt();
  return { publicKey: _ctx.pendingKeyPair.publicKey, salt: _ctx.pendingSalt };
}

/**
 * Reset the E2E encryption context (post-handshake `encryptionState` AND the
 * in-flight handshake material `pendingKeyPair` + `pendingSalt`) to its initial
 * state, as a UNIT — for forward secrecy on every new connection.
 *
 * #6446: callers previously reset `encryptionState` + `pendingKeyPair`
 * field-by-field and MISSED `pendingSalt`. Resetting through the grouped
 * `INITIAL_ENCRYPTION_CONTEXT` (the same object `createDefaultContext` spreads)
 * clears every field — and any field a future handshake adds to
 * `EncryptionContext` — so nothing can silently survive a reconnect or a server
 * switch. This is deliberately narrow: it does NOT tear down timers / heartbeat
 * / connection-attempt counters (that is the heavier `resetAllHandlerState`).
 */
export function resetEncryptionContext(): void {
  Object.assign(_ctx, INITIAL_ENCRYPTION_CONTEXT);
}

// ---------------------------------------------------------------------------
// Connection attempt tracking
// These are kept as export let (not in _ctx) to preserve ES module live-binding
// semantics: connection.ts snapshots the value and later compares against the
// live export to detect stale connection attempts.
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
 * #9600 — forget a credential the server rejected. The 'forget' marker is persisted
 * BEFORE the wipe starts, so a kill (or a failed delete) mid-wipe still leaves the
 * record blocked; a failed wipe restores the block (clearSavedConnection).
 */
function forgetRejectedToken(get: () => { clearSavedConnection?: () => Promise<void> }, token: string): void {
  // The wipe starts synchronously (so Forget's state reset precedes the caller's error
  // banner) but clearSavedConnection awaits the marker write before it deletes.
  void markRejectedCredential(token, 'forget');
  void Promise.resolve(get().clearSavedConnection?.()).catch(() => {
    // Record survives and stays blocked; the marker is retried at startup.
  });
}

/**
 * Forget the saved connection only if it is the one this connection used (same
 * token, and the url or tunnel url it connected to), so a notice for an old
 * connection can never wipe a connection saved since.
 */
function forgetSavedConnectionFor(ctx: ConnectionContext, get: () => { clearSavedConnection?: () => Promise<void> }): boolean {
  const saved = useConnectionLifecycleStore.getState().savedConnection;
  if (!saved || saved.token !== ctx.token) return false;
  // The saved record is this connection's if it points at the url the socket dialled, or
  // is the very record this connection holds: a live tunnel rotation repoints the saved
  // url/tunnelUrl (and ctx.savedConnection with it) while ctx.url stays on the old tunnel.
  const own = ctx.savedConnection;
  const sameRecord = !!own && own.token === saved.token && own.url === saved.url;
  if (!sameRecord && saved.url !== ctx.url && saved.tunnelUrl !== ctx.url) return false;
  forgetRejectedToken(get, saved.token);
  return true;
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
/** #9595 — shown when the server rejects this device's saved credential. */
export const NOT_PAIRED_MESSAGE = 'This device is no longer paired. Scan the QR code on your Mac to pair again.';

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

// Pending pairing ID — set when connecting via QR pairing flow, cleared after auth_ok
export let pendingPairingId: string | null = null;

export function setPendingPairingId(id: string | null): void {
  pendingPairingId = id;
}

// #5536 — the daemon's E2E identity public key captured from the trusted pairing
// channel (QR / pairing-code `idk=`) for THIS connection attempt, not yet
// committed as the pin. The key-exchange handler verifies the server's signed
// exchange key against it and pins it on first successful connect. Cleared once
// consumed (a successful pin / auth_ok) so it never leaks into the next dial.
export let pendingPairingIdentityKey: string | null = null;

export function setPendingPairingIdentityKey(key: string | null): void {
  pendingPairingIdentityKey = key;
}

// ---------------------------------------------------------------------------
// History replay flags
// ---------------------------------------------------------------------------
export function resetReplayFlags(): void {
  // #7477 — the replay FLAG is the refcount (see `isSessionReplaying`), so
  // resetting the flags has to reset that or this clears nothing at all while
  // reading as a full reset. The one production caller (connection.ts's
  // disconnect) already runs `resetReplayReconcile({ clearCursors: true })`
  // immediately below, separated only by comment lines, so this is a no-op
  // there and closes the gap for every test-hygiene caller that only knows
  // about this function.
  // Cursors are deliberately NOT dropped here: they are what makes the next
  // reconnect a delta replay (#5555.3), and the hard-disconnect path asks for
  // them explicitly.
  resetReplayReconcile();
}

/**
 * Is a history replay in flight for this session — the ONE question every
 * replay-state gate in this file asks (#7477 review, #7497).
 *
 * There used to be a `_ctx.replayingSessions` Set beside this, and it carried
 * membership where a COUNT is needed: the server routinely has
 * two replays of one session in flight (`subscribe_sessions` + `switch_session`,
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
 *     while replay #2 was still streaming history — the #3758/#4512 activity
 *     bump reset "last activity Ns ago" and dismissed the "Agent quiet for 46m"
 *     chip on a REPLAYED event, the #6627 queue reconcile trimmed the live
 *     queue against a stale `queueLength`, and the #4889 continuation split
 *     invented a `-cont-` bubble that never existed in the turn;
 *   - after a `session_list` prune or a `session_timeout` the Set said
 *     "replaying" forever. `dropReplaySessionState` clears the refcount and
 *     cannot reach a connection-local Set, and the `history_replay_end` that
 *     would have deleted the entry is never coming — the session is gone.
 *
 * The Set had no teardown of its own on either path, so keeping both maps meant
 * one more place they had to be kept in step. There is now one map.
 */
function isSessionReplaying(sessionId: string | null | undefined): boolean {
  return getReplayWindowDepth(sessionId) > 0;
}

// ---------------------------------------------------------------------------
// Permission boundary message splitting (#554)
// ---------------------------------------------------------------------------
export function clearPermissionSplits(): void {
  _ctx.postPermissionSplits.clear();
  _ctx.deltaIdRemaps.clear();
}

// ---------------------------------------------------------------------------
// Terminal write batching
// ---------------------------------------------------------------------------
export function flushTerminalWrites(): void {
  _ctx.terminalWriteTimer = null;
  if (_ctx.pendingTerminalWrites.length === 0) return;
  const data = _ctx.pendingTerminalWrites;
  _ctx.pendingTerminalWrites = '';
  const cb = getCallback('terminalWrite');
  if (cb) cb(data);
}

export function appendPendingTerminalWrite(data: string): void {
  _ctx.pendingTerminalWrites += data;
  if (!_ctx.terminalWriteTimer) {
    _ctx.terminalWriteTimer = setTimeout(flushTerminalWrites, 50);
  }
}

export function clearTerminalWriteBatching(): void {
  if (_ctx.terminalWriteTimer) {
    clearTimeout(_ctx.terminalWriteTimer);
    _ctx.terminalWriteTimer = null;
  }
  _ctx.pendingTerminalWrites = '';
}

// ---------------------------------------------------------------------------
// Client-side heartbeat
// ---------------------------------------------------------------------------
/**
 * Max session IDs per subscribe_sessions message (must match server
 * SubscribeSessionsSchema .max(20)). Re-exported from
 * `@chroxy/store-core`'s {@link SESSION_LIST_SUBSCRIBE_CHUNK_SIZE} so the
 * app and dashboard can't drift apart (#4767).
 */
export const SUBSCRIBE_SESSIONS_CHUNK_SIZE = SESSION_LIST_SUBSCRIBE_CHUNK_SIZE;
// Exported (#5633) so the AppState resume handler can use the real heartbeat
// cadence as its "was the app backgrounded long enough for the socket to have
// silently died?" threshold, rather than hardcoding a separate magic number
// that could drift from this one. #6035: re-sourced from store-core so the app
// and dashboard can't drift.
export const HEARTBEAT_INTERVAL_MS = SC_HEARTBEAT_INTERVAL_MS;
// #5515 (epic #5514): throttle the dev latency readout so a streaming turn
// can't spam the console — one line every few seconds is enough to watch the
// numbers move when flush intervals are tuned. Shared with recordLatencySamples
// (the delta-flush latency path) via the same throttle window (#6035).
const LATENCY_LOG_INTERVAL_MS = SC_LATENCY_LOG_INTERVAL_MS;

// #5516 (epic #5514): adaptive delta-flush interval. Production reads the
// current EWMA RTT and adapts (16-33ms cheap → 100ms poor) via
// `resolveDeltaFlushMs` inside the shared flusher. Tests pin it to a constant by
// calling `setDeltaFlushIntervalOverride(N)`; `null` (the default) restores
// adaptive behavior. #5556: now delegates to the flusher's own override.
export function setDeltaFlushIntervalOverride(ms: number | null): void {
  _ctx.deltaFlusher.setIntervalOverride(ms);
}

// #6035: the heartbeat ping loop, the pong-timeout reaper, the handshake-window
// timer, and the pong RTT measurement live in the shared
// `createHeartbeatController` on the context. These exported wrappers delegate
// to it so connection.ts's call sites and the test suites keep the same
// `startHeartbeat`/`stopHeartbeat`/`armHandshakeTimer`/`clearHandshakeTimer`
// contract.
export function stopHeartbeat(): void {
  _ctx.heartbeat.stopHeartbeat();
}

export function startHeartbeat(socket: WebSocket): void {
  _ctx.heartbeat.startHeartbeat(socket);
}

// #5962 (#5721 parity) — client-side handshake timeout budget (re-exported from
// store-core so connection.ts and the tests can read it). The heartbeat does
// NOT start until auth_ok is processed, so the handshake window had no liveness
// coverage before this timer; it hands off to the reconnect ladder ("Handshake
// failed — reconnecting") instead of a silent stall.
export const HANDSHAKE_TIMEOUT_MS = SC_HANDSHAKE_TIMEOUT_MS;

export function armHandshakeTimer(onTimeout: () => void): void {
  _ctx.heartbeat.armHandshakeTimer(onTimeout);
}

export function clearHandshakeTimer(): void {
  _ctx.heartbeat.clearHandshakeTimer();
}

function _onPong(serverTs?: number): void {
  _ctx.heartbeat.handlePong(serverTs);
}

// ---------------------------------------------------------------------------
// Delta batching
// ---------------------------------------------------------------------------
// #5556: the store-mutation half of the old `flushPendingDeltas`. The shared
// flusher owns the accumulator/timer and snapshots+clears `pendingDeltas`, then
// hands us the batch. App-side this writes session state only (no flat-
// `messages` fallback). `flushNow()`/`schedule()` invoke this via the flusher.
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
      // ported to app in #3168, extracted to canonical helper in #3176).
      const finalMessages = updatedMessages;
      applyOrphanDeltas(finalMessages, deltas, matched, _ctx.deltaIdRemaps);
      newSessionStates = {
        ...newSessionStates,
        [sessionId]: { ...sessionState, messages: finalMessages },
      };
      if (sessionId === state.activeSessionId) {
        getStore().setState({ sessionStates: newSessionStates });
        flatUpdated = true;
      }
    } else {
      // No session context — apply to active session
      const activeId = state.activeSessionId;
      if (activeId && newSessionStates[activeId]) {
        const ss = newSessionStates[activeId];
        const matched = new Set<string>();
        const updatedMessages = ss.messages.map((m) => {
          const d = deltas.get(m.id);
          if (d && m.type === 'response') {
            matched.add(m.id);
            return { ...m, content: m.content + d };
          }
          return m;
        });
        // Same orphan-create safety net as the sessionStates branch above
        // (canonical helper extracted in #3176).
        const finalMessages = updatedMessages;
        applyOrphanDeltas(finalMessages, deltas, matched, _ctx.deltaIdRemaps);
        newSessionStates = {
          ...newSessionStates,
          [activeId]: { ...ss, messages: finalMessages },
        };
        getStore().setState({ sessionStates: newSessionStates });
        flatUpdated = true;
      }
    }
  }

  if (!flatUpdated) {
    getStore().setState({ sessionStates: newSessionStates });
  }

  // #5515 (epic #5514): the store write above is the render trigger; sample
  // latency for the message ids we just flushed. serverTs→render is the
  // headline token-to-render number (wall-clock both ends but measured as one
  // delta against the local recv, see below); recv→render is the pure client
  // cost. Each id's stamp is consumed once so the next flush window restamps.
  recordLatencySamples(updates.keys());
}

// #5515: measure token-to-render for the flushed message ids and feed the
// rolling p50/p95 buffers, emitting a throttled dev log. Pulled out of
// flushPendingDeltas so the hot path stays readable and it can be unit-tested.
//
// Clock note: `serverTs` is the server's wall-clock stamp and `now`/`recvAt`
// are the client's. A raw serverTs→now subtraction is skew-prone, so we report
// it as APPROXIMATE token-to-render and pair it with recv→render (same client
// clock, skew-free) as the trustworthy client-render cost. We do NOT derive
// one-way transport numbers from this subtraction — those come from the
// RTT-split path in _onPong.
function recordLatencySamples(messageIds: Iterable<string>): void {
  const now = Date.now();
  let sampled = false;
  for (const id of messageIds) {
    const stamp = _ctx.deltaServerTs.get(id);
    if (!stamp) continue;
    _ctx.deltaServerTs.delete(id);
    _ctx.tokenToRender.add(now - stamp.serverTs);
    _ctx.clientRender.add(now - stamp.recvAt);
    sampled = true;
  }
  if (!sampled) return;
  if (now - _ctx.lastLatencyLogAt < LATENCY_LOG_INTERVAL_MS) return;
  _ctx.lastLatencyLogAt = now;
  const ttr = _ctx.tokenToRender.summary();
  const cr = _ctx.clientRender.summary();
  console.log(
    `[latency] token→render(~approx, wall-clock) n=${ttr.count} p50=${ttr.p50}ms p95=${ttr.p95}ms | ` +
    `client-render n=${cr.count} p50=${cr.p50}ms p95=${cr.p95}ms`
  );
}

export function clearDeltaBuffers(): void {
  // #5556: the flusher cancels its timer and drops the accumulator (teardown,
  // not flush — these deltas belong to a connection that's going away).
  _ctx.deltaFlusher.clear();
  // #5515: drop any un-flushed latency stamps so they can't survive a reset
  // and pollute the next session's token-to-render window.
  _ctx.deltaServerTs.clear();
}

// ---------------------------------------------------------------------------
// Message queue: buffer messages while disconnected, drain on reconnect
// ---------------------------------------------------------------------------
const QUEUE_TTLS: Record<string, number> = {
  input: 60_000,
};
const QUEUE_MAX_SIZE = 10;
// #5699: permission_response / user_question_response are NOT queueable — the
// server expires the pending request the moment the socket drops, so a queued
// answer would drain into the void on reconnect while the UI could appear to
// have answered. They are refused at the call sites (sendPermissionResponse /
// sendUserQuestionResponse return false when disconnected); excluding them here
// is the defense-in-depth backstop so no future enqueue path can re-introduce
// the silent-loss bug.
const QUEUE_EXCLUDED = new Set([
  'set_model',
  'set_permission_mode',
  'mode',
  'resize',
  'permission_response',
  'user_question_response',
  // #9732: an interrupt is delivered now or not at all (#9708). Held for a reconnect it would
  // land seconds later on a turn the person may no longer mean to end, and until it landed the
  // turn would still be running on the daemon. `sendInterrupt` refuses it; this keeps any
  // future path from queueing one.
  'interrupt',
]);

/**
 * #5633: surface a queue failure to the user as a system message in the
 * transcript, matching how the existing "Message queued — waiting for
 * reconnection..." feedback is rendered in SessionScreen. Silently dropping
 * queued input here (an overflow or an expiry; an interrupt is never queued)
 * is exactly the "I sent it and nothing happened" class
 * of bug we're fixing — the user must see that the action did not land.
 *
 * The notice is routed to the session the dropped action belonged to
 * (`targetSessionId`, read off the queued payload's `sessionId`) rather than
 * whatever session happens to be active now. If the user switched sessions
 * while disconnected, the notice must land in the transcript they were typing
 * into — not the one they're looking at. Falls back to the active session
 * (`addMessage`) only when the payload carried no usable `sessionId`.
 */
function notifyQueueFailure(content: string, targetSessionId?: string | null): void {
  try {
    const noticeMsg: ChatMessage = {
      id: nextMessageId('queue-drop'),
      type: 'system',
      content,
      timestamp: Date.now(),
    };
    if (targetSessionId && getStore().getState().sessionStates[targetSessionId]) {
      updateSession(targetSessionId, (ss) => ({
        messages: [...ss.messages, noticeMsg],
      }));
    } else {
      // No (live) target session — fall back to the active session. addMessage
      // targets the active session; if there's no active session the failure
      // can't be surfaced inline, but never let feedback throw into the
      // send/drain path.
      getStore().getState().addMessage(noticeMsg);
    }
  } catch {
    // Never let feedback throw into the send/drain path.
  }
}

/**
 * #9732: tell the person a Stop was not sent. A server-error notice rather than a transcript row:
 * pressing Stop changes nothing in the conversation (#9795), so the notice must not either.
 * Repeated presses do not stack the same notice: it is skipped while it is still the newest.
 */
export function notifyStopNotSent(message: string, sessionId: string): void {
  const shown = getStore().getState().serverErrors;
  if (shown.length > 0 && shown[shown.length - 1]!.message === message) return;
  // Its own id prefix is the marker the reconnect sweep below finds it by.
  const serverError: ServerError = {
    id: nextMessageId(STOP_NOT_SENT_ID_PREFIX),
    category: 'session',
    message,
    recoverable: true,
    timestamp: Date.now(),
    sessionId,
  };
  getStore().setState((state: ConnectionState) => ({
    serverErrors: [...state.serverErrors, serverError].slice(-10),
  }));
  useNotificationStore.getState().addServerError(serverError);
}

/**
 * #9732: the "Stop was not sent" notice describes the outage it was raised in, so it goes when the
 * connection comes back. Found by its own id prefix; every other notice is left alone.
 */
function clearStopNotSentNotices(): void {
  if (!_store) return;
  const isMine = (e: ServerError) => isStopNotSentNotice(e);
  const store = getStore();
  if (store.getState().serverErrors.some(isMine)) {
    store.setState((state: ConnectionState) => ({ serverErrors: state.serverErrors.filter((e) => !isMine(e)) }));
  }
  const notifications = useNotificationStore.getState();
  for (const e of notifications.serverErrors) if (isMine(e)) notifications.dismissServerError(e.id);
}

let stopNotSentSweepInstalled = false;

/** Sweep the Stop-not-sent notice when the connection comes back. Call once at startup (not at import). */
export function installStopNotSentSweep(): void {
  if (stopNotSentSweepInstalled) return;
  stopNotSentSweepInstalled = true;
  useConnectionLifecycleStore.subscribe((state, prev) => {
    if (state.connectionPhase === 'connected' && prev.connectionPhase !== 'connected') clearStopNotSentNotices();
  });
}

/** Read the `sessionId` off a queued payload, if it carries one (#5633). */
function payloadSessionId(payload: unknown): string | null {
  if (payload && typeof payload === 'object') {
    const sid = (payload as Record<string, unknown>).sessionId;
    if (typeof sid === 'string' && sid.length > 0) return sid;
  }
  return null;
}

/**
 * #5699 — mirror the count of queued *user input* into the store so the
 * reconnect banner + manual-disconnect warning can react to it. Counts only
 * `input` entries (the only kind that can be queued since #9732, but the filter
 * keeps a future control signal from inflating "1 unsent message queued"). No-op
 * when the store isn't wired yet (early enqueue / unit fixtures).
 */
function syncQueueCount(): void {
  if (!_store) return;
  const count = _ctx.messageQueue.reduce((n, m) => (m.type === 'input' ? n + 1 : n), 0);
  _store.setState({ queuedMessageCount: count });
}

export function enqueueMessage(type: string, payload: unknown): 'queued' | false {
  if (QUEUE_EXCLUDED.has(type)) return false;
  const maxAge = QUEUE_TTLS[type];
  if (!maxAge) return false;
  if (_ctx.messageQueue.length >= QUEUE_MAX_SIZE) {
    // #5633: the queue is full — the 11th+ message would otherwise be dropped
    // silently with sendInput still reporting nothing actionable. Tell the user,
    // in the transcript the dropped action belonged to (not just whatever's
    // active now).
    console.warn(`[queue] Queue full (${QUEUE_MAX_SIZE}) — dropping ${type}`);
    notifyQueueFailure(
      `Couldn't queue your message — too many pending while disconnected (max ${QUEUE_MAX_SIZE}). Please resend after reconnecting.`,
      payloadSessionId(payload),
    );
    return false;
  }
  _ctx.messageQueue.push({ type, payload, queuedAt: Date.now(), maxAge });
  console.log(`[queue] Queued ${type} (${_ctx.messageQueue.length}/${QUEUE_MAX_SIZE})`);
  syncQueueCount();
  return 'queued';
}

export function drainMessageQueue(socket: WebSocket): void {
  if (_ctx.messageQueue.length === 0) return;
  const now = Date.now();
  const valid: QueuedMessage[] = [];
  const expired: QueuedMessage[] = [];
  for (const m of _ctx.messageQueue) {
    if (now - m.queuedAt >= m.maxAge) expired.push(m);
    else if (!isCancelledInput(m)) valid.push(m);
  }
  _ctx.messageQueue.length = 0;
  syncQueueCount(); // queue emptied on drain — clear the reactive count (#5699)

  // #5633: a queued message can expire before a longer backoff completes. That
  // drop was invisible; surface any expired entry so the user knows it didn't land.
  if (expired.length > 0) {
    console.warn(`[queue] Dropping ${expired.length} expired queued message(s) on drain`);
    // #5633: route each expiry notice to the session the dropped action
    // belonged to (the queued payload's `sessionId`) — if the user switched
    // sessions while reconnecting, the notice must land in the transcript they
    // were typing into, not the one now active.
    const expiredOther = expired[0];
    if (expiredOther) {
      notifyQueueFailure(
        'A queued message expired before reconnecting and was not sent — please resend.',
        payloadSessionId(expiredOther.payload),
      );
    }
  }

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
  const buf = _ctx.messageQueue;
  const before = buf.length;
  const kept = buf.filter((m) => inputFrameId(m) !== clientMessageId);
  if (kept.length === before) return false;
  buf.length = 0;
  buf.push(...kept);
  syncQueueCount();
  return true;
}

export function clearMessageQueue(): void {
  _ctx.messageQueue.length = 0;
  syncQueueCount(); // #5699
}

/** @internal Exposed for testing only */
export const _testQueueInternals = {
  getQueue: () => _ctx.messageQueue,
  enqueue: enqueueMessage,
  drain: drainMessageQueue,
  clear: () => { _ctx.messageQueue.length = 0; },
};

// ---------------------------------------------------------------------------
// Session update helpers
// ---------------------------------------------------------------------------

/** Each session's in-flight trust request id, for the shared reply/error matchers. */
function trustPendingBySession(): Record<string, string> {
  const states = getStore().getState().sessionStates;
  const out: Record<string, string> = {};
  for (const id of Object.keys(states)) {
    const pending = states[id]?.folderTrustPendingRequestId;
    if (pending) out[id] = pending;
  }
  return out;
}

/**
 * Update any session's state by ID. sessionStates is the single source of truth.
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
  // Auto-derive activity state from session state changes
  const newActivity = deriveActivityState(
    {
      isIdle: updated.isIdle,
      streamingMessageId: updated.streamingMessageId,
      isPlanPending: updated.isPlanPending,
    },
    current.activityState,
  );
  if (newActivity.state !== updated.activityState?.state || newActivity.startedAt !== updated.activityState?.startedAt) {
    updated.activityState = newActivity;
  }
  const newSessionStates = { ...state.sessionStates, [sessionId]: updated };
  getStore().setState({ sessionStates: newSessionStates });
}

/** Get messages for a target session (or active session if no target). */
function getSessionMessages(targetId: string | null | undefined): ChatMessage[] {
  const state = getStore().getState();
  const id = targetId || state.activeSessionId;
  if (id && state.sessionStates[id]) return state.sessionStates[id].messages;
  return [];
}

/** Helper to update the active session's state. */
export function updateActiveSession(updater: (session: SessionState) => Partial<SessionState>): void {
  const state = getStore().getState();
  const activeId = state.activeSessionId;
  if (activeId) updateSession(activeId, updater);
}

// ---------------------------------------------------------------------------
// Shared dispatch table (epic #5556, sub-item 3)
//
// Pure-delegation message cases that were byte-identical with the dashboard's
// handler are owned by the store-core table. `handleMessage` runs the table
// first; a miss falls through to the switch below, so the remaining (and
// genuinely divergent) cases stay exactly where they were.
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
  // migrated to the shared dispatch table. The app writes to BOTH the connection
  // store and its secondary useTerminalStore (the dashboard omits the latter) —
  // folding the prior switch cases' two writes into this one adapter primitive.
  appendTerminalData: (data) => {
    getStore().getState().appendTerminalData(data);
    useTerminalStore.getState().appendTerminalData(data);
  },
  getSessions: () => getStore().getState().sessions,
  // #5618 Batch 6 — checkpoint_created reads the prior flat list to append.
  getCheckpoints: () => getStore().getState().checkpoints,
  // #5618 — user_question raises a background-session notification via the
  // app's own helper (which also mirrors the row into the mobile push store).
  pushSessionNotification: (sessionId, eventType, message) =>
    pushSessionNotification(sessionId, eventType, message),
  // #5618 — permission_mode_changed clears the app's pending optimistic-revert
  // tracker for the broadcast's target session (the dashboard has no equivalent
  // per-session tracker and omits this hook).
  clearPendingPermissionModeRequests: (sessionId) =>
    clearPendingPermissionModeRequestsForSession(sessionId),
  // #5618 — budget_warning (and future notice types) surface a transient alert
  // via the app's React-Native Alert.
  alert: (title, message) => Alert.alert(title, message),
  // #5618 — plan_ready raises the app's 'plan' background-session notification
  // (the dashboard has no equivalent surface and omits this hook).
  notifyPlanReady: (sessionId) =>
    pushSessionNotification(sessionId, 'plan', 'Plan ready for approval'),
  // #5618 — server_shutdown mirrors the shutdown patch into the app's mobile
  // notification store (the dashboard omits this hook).
  applyShutdownNotification: (payload) =>
    useNotificationStore
      .getState()
      .setShutdown(payload.shutdownReason, payload.restartEtaMs, payload.restartingSince),
  // #5618 — checkpoint_restored auto-switches with the app's no-notify/no-haptic
  // options (the server already re-homed this client; an auto-switch shouldn't buzz).
  switchToRestoredSession: (sessionId) =>
    // #8875 — `allowStarting`: the server just re-homed us onto the restored session.
    getStore().getState().switchSession(sessionId, { serverNotify: false, haptic: false, allowStarting: true }),
  // #5618 — conversations_list clears the app-only conversationHistoryError flag and
  // mirrors the list into the secondary conversation store (the dashboard omits this).
  applyConversationsListExtras: (conversations) => {
    getStore().setState({ conversationHistoryError: null });
    useConversationStore.getState().setConversationHistory(conversations as ConversationSummary[]);
  },
  // #5618 — search_results staleness gate reads the live flat searchQuery.
  getSearchQuery: () => getStore().getState().searchQuery,
  // #5618 — search_results clears the app-only searchError flag and mirrors the
  // results (with the live query) into the secondary conversation store (dashboard omits).
  applySearchResultsExtras: (results) => {
    getStore().setState({ searchError: null });
    useConversationStore
      .getState()
      .setSearchResults(results as SearchResult[], getStore().getState().searchQuery);
  },
  // #5653 — file-ops / git wrapper cases route through the shared dispatch
  // table; the app supplies its module-level imperative-callback registry so
  // the parsed payload reaches the UI's registered callback exactly as the
  // prior `getCallback(name) → shared*(msg) → cb(...)` switch arms did. The
  // store-core handler narrows to a loose `(payload) => void`; the registered
  // callback's concrete type (e.g. `(listing: DirectoryListing) => void`) is
  // structurally compatible since the parsed payload is a superset.
  getCallback: (name: DispatchCallbackName) => {
    // #9951: every directory_listing reply is attributed to its request, even
    // when no picker is listening, so an untagged reply that arrives while the
    // picker is closed still retires its own request instead of being mistaken
    // for the next one.
    if (name === 'directoryListing') {
      return ((payload: DispatchCallbackPayload) => {
        const cb = getCallback('directoryListing');
        if (!cb) {
          attributeDirectoryListing(payload as unknown as DirectoryListing);
          return;
        }
        cb(attributeDirectoryListing(payload as unknown as DirectoryListing));
      }) as (payload: DispatchCallbackPayload) => void;
    }
    return getCallback(name as CallbackName) as
      | ((payload: DispatchCallbackPayload) => void)
      | null;
  },
  // #5618 Batch 2 — slash_commands / agent_list also mirror into the app's
  // secondary conversation store for the composer UI, exactly as the prior
  // inline `useConversationStore.getState().setSlashCommands(...)` /
  // `setCustomAgents(...)` did. The dashboard omits this hook (no secondary store).
  syncSecondaryInventory: (kind, list) => {
    if (kind === 'slashCommands') {
      useConversationStore.getState().setSlashCommands(list as SlashCommand[]);
    } else {
      useConversationStore.getState().setCustomAgents(list as CustomAgent[]);
    }
  },
  // #5618 Batch 6 — checkpoint_created / checkpoint_list also mirror into the
  // app's secondary conversation store (its checkpoint timeline UI), exactly as
  // the prior inline `useConversationStore.getState().addCheckpoint(...)` /
  // `setCheckpoints(...)` did. The dashboard omits this hook (no secondary store).
  syncSecondaryCheckpoints: (op) => {
    if (op.kind === 'append') {
      useConversationStore.getState().addCheckpoint(op.checkpoint);
    } else {
      useConversationStore.getState().setCheckpoints(op.checkpoints);
    }
  },
  // #5618 Batch 2 — the app tightens provider_list elements via mapProviderList
  // before the flat-state write (drops nameless/non-object entries). The
  // dashboard omits this hook and writes the server payload verbatim.
  mapProviderList: (providers) => mapProviderList(providers),
  // #8188: display metadata, never a persisted selection or creation override.
  // Shared dispatch calls this only for a validated nonblank advertisement;
  // absent fields keep the current connection's value until transport reset.
  applyServerDefaultProvider: (name) => getStore().setState({ serverDefaultProvider: name }),
  // #5618 Batch 3 — error-sink for session_restore_failed / session_persist_failed.
  // The app builds a structured ServerError, ring-caps the flat `serverErrors`
  // list, and mirrors into the mobile notification store. (The id prefix is now a
  // unified server-error prefix rather than the prior per-case restore/persist
  // prefixes — ids stay unique; the prefix is cosmetic, not used for render/dedup.)
  addServerError: (message, opts) => {
    const serverError: ServerError = {
      id: nextMessageId('server-error'),
      // opts.category is the closed ServerErrorCategory union (typed at the hook),
      // so no cast is needed — fall back to 'general' when the caller omits it.
      category: opts?.category ?? 'general',
      message,
      recoverable: opts?.recoverable ?? true,
      timestamp: Date.now(),
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts?.errorCode ? { errorCode: opts.errorCode } : {}),
    };
    // #10322: a summary from this connection replaces the old snapshot itself, so a
    // later roster must not treat it as stale (e.g. after a rejected first roster).
    if (isRestoreFailureSummary(serverError)) _ctx.awaitingRestoreFailureRefresh = false;
    getStore().setState((state: ConnectionState) => ({
      serverErrors: appendServerError(state.serverErrors, serverError),
    }));
    useNotificationStore.getState().addServerError(serverError);
  },
  // #5618 Batch 3 — the app deliberately shows NO info toast for session_stopped
  // (#4879 — the inline session banner carries the signal), so `addInfoNotification`
  // is OMITTED. The dashboard supplies it (its #4878 info toast).
  // #5618 Batch 4 — multi-client accessors for primary_changed / session_role /
  // client_focus_changed. The app reads presence state from its dedicated
  // useMultiClientStore (the dashboard reads flat state); these accessors hide
  // that divergence so the three cases are fully shared.
  getMyClientId: () => useMultiClientStore.getState().myClientId,
  getFollowMode: () => useMultiClientStore.getState().followMode,
  // #8875 — `allowStarting`: a peer already focused it, so follow-mode mirrors that.
  switchSession: (sessionId) => getStore().getState().switchSession(sessionId, { allowStarting: true }),
  setPrimaryClientId: (clientId) => useMultiClientStore.getState().setPrimaryClientId(clientId),
  // #5618 Batch 5a — cost_update's app-only mirror: flat totalCost/costBudget +
  // the useCostStore dual-write. (The shared per-session sessionCost patch is
  // applied by the dispatch handler.)
  // #7728 — available_models needs no hook on either client any more: the
  // provider tag is part of the shared `modelsByProvider` write. The comment
  // that used to sit here ("the app omits extendModelsPatch") was the bug
  // report — the app rendered whichever provider's roster arrived last.
  setCostUpdate: (totalCost, budget) => {
    getStore().setState({ totalCost, costBudget: budget } as Partial<ConnectionState>);
    useCostStore.getState().setCostUpdate(totalCost, budget);
  },
  // #5618 Batch 5b — repoint the persisted (SecureStore) tunnel endpoint after a
  // quick-tunnel rotation (tunnel_url_changed / auth_bootstrap). The app's apply
  // ignores previousUrl (the dashboard uses it to match the right registry entry).
  applyRotatedTunnelUrl: (url) => { applyRotatedTunnelUrl(url); },
};

const _dispatchTable = createDispatchTable<SessionState>();

// ---------------------------------------------------------------------------
// Input preview helper
// ---------------------------------------------------------------------------

/** Build a short preview string from a tool input object (max 120 chars). */
function truncateInput(input: Record<string, unknown>): string {
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v ? v : undefined;
  // For common tools, pick the most informative field
  const preview =
    str(input.command) ??
    str(input.file_path) ??
    str(input.pattern) ??
    str(input.content) ??
    str(input.query) ??
    '';
  if (preview.length > 120) return utf16Prefix(preview, 117) + '...';
  return preview || utf16Prefix(JSON.stringify(input), 120);
}

// ---------------------------------------------------------------------------
// Session notification helper
// ---------------------------------------------------------------------------

type SessionNotificationDetails = {
  tool?: string;
  description?: string;
  inputPreview?: string;
  interrupted?: boolean;
};

/**
 * Push a notification for a background session event.
 * Deduplicates by (sessionId, eventType) — replaces existing rather than stacking.
 */
function pushSessionNotification(
  sessionId: string,
  eventType: SessionNotification['eventType'],
  message: string,
  requestId?: string,
  extra?: SessionNotificationDetails,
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
    ...(extra?.tool ? { tool: extra.tool } : {}),
    ...(extra?.description ? { description: extra.description } : {}),
    ...(extra?.inputPreview ? { inputPreview: extra.inputPreview } : {}),
    ...(extra?.interrupted ? { interrupted: true } : {}),
  };
  getStore().setState((s) => {
    const filtered = s.sessionNotifications.filter(
      (n) => !(n.sessionId === sessionId && n.eventType === eventType),
    );
    return { sessionNotifications: [...filtered, notification] };
  });
  useNotificationStore.getState().addSessionNotification(notification);
}

// ---------------------------------------------------------------------------
// Push token registration
// ---------------------------------------------------------------------------

const pendingPushTokens = new WeakMap<ConnectionContext, string>();

function flushPushRegistration(ctx: ConnectionContext): void {
  const token = pendingPushTokens.get(ctx);
  if (!token) return;
  // The application socket is published only by completed admission.
  if (ctx !== _connectionContext || getStore().getState().socket !== ctx.socket || ctx.socket.readyState !== WebSocket.OPEN) return;
  pendingPushTokens.delete(ctx);
  wsSend(ctx.socket, { type: 'register_push_token', token });
  // Keep Settings bound to the device registration sent on this connection.
  getStore().setState({ pushToken: token });
  console.log('[push] Registered push token with server');
}

async function registerPushToken(ctx: ConnectionContext): Promise<void> {
  try {
    const token = await registerForPushNotifications();
    if (token) {
      pendingPushTokens.set(ctx, token);
      flushPushRegistration(ctx);
    }
  } catch (err) {
    console.log('[push] Push registration skipped:', err);
  }
}

// ---------------------------------------------------------------------------
// Connection persistence helpers
// ---------------------------------------------------------------------------
import * as SecureStore from 'expo-secure-store';
import type { SavedConnection } from '@chroxy/store-core';
import {
  decideKeyPinWithPairingIdentity,
  decodeEncryptionGate,
  isSameDaemonEndpoint,
} from '@chroxy/store-core';

// #9939 — the saved connection is ONE SecureStore item: a versioned JSON record
// holding url, token and every optional field. One `setItemAsync` is atomic, so a
// failed or interrupted write can never pair one server's URL with another
// server's token (or pin).
const STORAGE_KEY_CONNECTION = 'chroxy_saved_connection';
const SAVED_CONNECTION_VERSION = 1;
// Legacy (pre-#9939) layout: url, token and a #5518 metadata blob in three
// separate items. Read only to migrate an existing install; never written.
const LEGACY_KEY_URL = 'chroxy_last_url';
const LEGACY_KEY_TOKEN = 'chroxy_last_token';
const LEGACY_KEY_LAN_META = 'chroxy_last_lan_meta';

/** Optional dual-endpoint fields persisted alongside the legacy url+token. */
export type SavedConnectionExtras = Pick<
  SavedConnection,
  'lanUrl' | 'lanVerified' | 'tunnelUrl' | 'pinnedIdentityKey'
>;

let connectionStorageWrite: Promise<unknown> | null = null;

function serializeConnectionWrite<T>(write: () => Promise<T>): Promise<T> {
  // #9600 — a failed write rejects its own caller only; it must not poison the queue.
  const run = connectionStorageWrite ? connectionStorageWrite.catch(() => {}).then(write) : write();
  connectionStorageWrite = run;
  const settle = () => { if (connectionStorageWrite === run) connectionStorageWrite = null; };
  void run.then(settle, settle);
  return run;
}

/**
 * Copy the optional fields onto `conn`, validating types defensively: a
 * tampered/stale value must not flow unverified LAN state through to the
 * endpoint selector.
 */
function applySavedExtras(conn: SavedConnection, extras: Partial<Record<keyof SavedConnectionExtras, unknown>>): SavedConnection {
  if (typeof extras.lanUrl === 'string' && /^ws:\/\//i.test(extras.lanUrl)) conn.lanUrl = extras.lanUrl;
  if (extras.lanVerified === true && conn.lanUrl) conn.lanVerified = true;
  if (typeof extras.tunnelUrl === 'string' && extras.tunnelUrl) conn.tunnelUrl = extras.tunnelUrl;
  // #5536 — the pinned identity (base64 string).
  if (typeof extras.pinnedIdentityKey === 'string' && extras.pinnedIdentityKey) {
    conn.pinnedIdentityKey = extras.pinnedIdentityKey;
  }
  return conn;
}

/** Parse the single-item record; anything incomplete or unknown is no record. */
function parseSavedConnectionRecord(raw: string): SavedConnection | null {
  try {
    const rec = JSON.parse(raw) as Record<string, unknown> | null;
    if (!rec || typeof rec !== 'object' || rec.v !== SAVED_CONNECTION_VERSION) return null;
    if (typeof rec.url !== 'string' || !rec.url || typeof rec.token !== 'string' || !rec.token) return null;
    return applySavedExtras({ url: rec.url, token: rec.token }, rec);
  } catch {
    return null;
  }
}

function serializeSavedConnectionRecord(url: string, token: string, extras?: SavedConnectionExtras): string {
  // Only truthy optional fields are kept, so a fresh server (no LAN) can't
  // inherit old fields and a later load sees exactly what was saved.
  const rec: Record<string, unknown> = { v: SAVED_CONNECTION_VERSION, url, token };
  if (extras?.lanUrl) rec.lanUrl = extras.lanUrl;
  if (extras?.lanVerified) rec.lanVerified = true;
  if (extras?.tunnelUrl) rec.tunnelUrl = extras.tunnelUrl;
  if (extras?.pinnedIdentityKey) rec.pinnedIdentityKey = extras.pinnedIdentityKey;
  return JSON.stringify(rec);
}

/**
 * Read the legacy three-item layout as one record, or null when it cannot be
 * trusted. The old writer stored url, then token, then metadata, so an
 * interrupted write left the new URL beside the previous server's token and
 * metadata. Fail safe: a missing url or token, an unreadable metadata blob, or
 * metadata whose endpoints do not include the url is no record at all. A pair
 * with no metadata blob, or metadata naming no usable endpoint, carries nothing
 * to check the url against, so it cannot be told from a url written beside the
 * previous server's token; it is
 * `UNVERIFIABLE_LEGACY` and the caller discards it rather than trusting it.
 */
const UNVERIFIABLE_LEGACY = Symbol('unverifiable-legacy-connection');

async function readLegacyConnection(): Promise<SavedConnection | null | typeof UNVERIFIABLE_LEGACY> {
  const url = await SecureStore.getItemAsync(LEGACY_KEY_URL);
  const token = await SecureStore.getItemAsync(LEGACY_KEY_TOKEN);
  if (!url || !token) return null;
  const rawMeta = await SecureStore.getItemAsync(LEGACY_KEY_LAN_META);
  if (!rawMeta) return UNVERIFIABLE_LEGACY;
  let meta: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawMeta) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    meta = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  // Every legacy save set `url` to the endpoint it had just verified, which it
  // also recorded as `lanUrl` or `tunnelUrl`.
  const endpoints = [meta.lanUrl, meta.tunnelUrl].filter((e): e is string => typeof e === 'string' && !!e);
  // Metadata with no usable endpoint (pin-only, empty, wrong types) cannot bind
  // the url to the token, exactly like no metadata at all.
  if (endpoints.length === 0) return UNVERIFIABLE_LEGACY;
  if (!endpoints.some((e) => isSameDaemonEndpoint(e, url))) return null;
  return applySavedExtras({ url, token }, meta);
}

/**
 * Delete whichever legacy items are present (a migrated install has none, so
 * this costs no keychain write). Token first: a partial failure then leaves no
 * dialable legacy pair behind. Throws on a failed delete.
 */
async function deleteLegacyConnectionKeys(): Promise<void> {
  for (const key of [LEGACY_KEY_TOKEN, LEGACY_KEY_URL, LEGACY_KEY_LAN_META]) {
    if ((await SecureStore.getItemAsync(key)) !== null) await SecureStore.deleteItemAsync(key);
  }
}

/**
 * Move a legacy install to the single record. Runs inside the write queue so a
 * concurrent save cannot be overwritten by the older legacy data. Order: write
 * the record, then delete the legacy items. A crash before the write leaves the
 * legacy items for the next launch; a crash after it leaves a record that wins
 * over any legacy leftovers, which the next save or clear deletes.
 */
async function migrateLegacyConnection(): Promise<SavedConnection | null> {
  const raw = await SecureStore.getItemAsync(STORAGE_KEY_CONNECTION);
  if (raw !== null) return parseSavedConnectionRecord(raw);
  const legacy = await readLegacyConnection();
  if (legacy === UNVERIFIABLE_LEGACY) {
    // Never pair a url with a token we cannot prove belongs to it (it could be
    // a new server's url beside the old server's token). Drop the pair so it is
    // not retried every launch and the stale token does not linger; the user
    // re-pairs once.
    await deleteLegacyConnectionKeys().catch(() => {});
    return null;
  }
  if (!legacy) return null;
  try {
    await SecureStore.setItemAsync(STORAGE_KEY_CONNECTION, serializeSavedConnectionRecord(legacy.url, legacy.token, legacy));
  } catch {
    // Not migrated: the legacy items stay untouched and are retried next launch.
    return legacy;
  }
  await deleteLegacyConnectionKeys().catch(() => {});
  return legacy;
}

/**
 * Persist the connection record as one atomic SecureStore write. Rejects when
 * the write fails, so the caller can report it; the previous record then stays
 * whole.
 */
export async function saveConnection(
  url: string,
  token: string,
  extras?: SavedConnectionExtras,
): Promise<void> {
  return serializeConnectionWrite(async () => {
    await SecureStore.setItemAsync(STORAGE_KEY_CONNECTION, serializeSavedConnectionRecord(url, token, extras));
    // Legacy leftovers are ignored once the record exists; drop them if we can.
    await deleteLegacyConnectionKeys().catch(() => {});
  });
}

function warnSaveConnectionFailed(err: unknown): void {
  console.warn('[persist] Saved connection was not written:', err instanceof Error ? err.message : err);
}

export async function loadConnection(): Promise<SavedConnection | null> {
  try {
    const raw = await SecureStore.getItemAsync(STORAGE_KEY_CONNECTION);
    // The record, once present, is authoritative: never fall back to legacy items.
    if (raw !== null) return parseSavedConnectionRecord(raw);
    return await serializeConnectionWrite(migrateLegacyConnection);
  } catch {
    // Storage not available
  }
  return null;
}

/**
 * #5518 — persist the connection record after a SUCCESSFUL auth handshake.
 *
 * Folds the just-connected URL into the dual-endpoint record via
 * `recordVerifiedLanCandidate` (which sets `lanVerified` only for ws:// LAN URLs
 * and clears stale verification on token change), then writes it to both
 * SecureStore and the in-memory lifecycle store. Centralised so the auth_ok and
 * token_rotated sites share identical semantics.
 */
export function persistVerifiedConnection(
  connectedUrl: string,
  token: string,
  // #5536 — the pinned identity to persist with this record. Pass the newly
  // pinned key on a pin-on-first-use; omit to preserve whatever the prior
  // record carried (every reconnect re-runs this and must not drop the pin).
  pinnedIdentityKey?: string | null,
  ownedConnection?: SavedConnection | null,
): SavedConnection {
  const prev = useConnectionLifecycleStore.getState().savedConnection;
  const base: SavedConnection = ownedConnection ?? (connectionMatchesEndpoint(prev, connectedUrl) ? prev! : { url: connectedUrl, token });
  const next = recordVerifiedLanCandidate(base, connectedUrl, token);
  // `url` tracks the last-dialed endpoint for backward compat / manual flows.
  next.url = connectedUrl;
  // #5536 — a freshly pinned key wins; otherwise keep the prior record's pin.
  // recordVerifiedLanCandidate clears verification on token change but does not
  // touch pinnedIdentityKey, so an explicit token change does not silently drop
  // the pin — the identity is per-daemon, not per-token.
  if (pinnedIdentityKey) {
    next.pinnedIdentityKey = pinnedIdentityKey;
  }
  void saveConnection(next.url, next.token, {
    lanUrl: next.lanUrl,
    lanVerified: next.lanVerified,
    tunnelUrl: next.tunnelUrl,
    pinnedIdentityKey: next.pinnedIdentityKey,
  }).catch(warnSaveConnectionFailed);
  useConnectionLifecycleStore.getState().setSavedConnection(next);
  return next;
}

/**
 * #5555 (sub-item 7) — apply a rotated tunnel URL to the persisted connection.
 *
 * A quick-tunnel recovery rotated the public URL; the server pushed it (live,
 * via `tunnel_url_changed`) or re-advertised it (on reconnect, via the
 * `auth_bootstrap` burst's `tunnelUrl`). We repoint the saved record's
 * `tunnelUrl` to the new endpoint so the next reconnect dials it instead of the
 * dead URL — and because the record is SecureStore-backed, the fix survives an
 * app restart.
 *
 * `url` (the canonical "what to dial" field) is also repointed when it was the
 * old tunnel URL, so a tunnel-only record (no separate LAN endpoint) keeps
 * working. A `ws://` LAN `url` is left untouched — the rotation only concerns
 * the `wss://` tunnel endpoint.
 *
 * No-op when there is no saved connection, when the new URL equals the stored
 * one (idempotent re-advertisement on every reconnect), or when the new URL is
 * not a `wss://` URL (defensive — the server only rotates the tunnel endpoint).
 *
 * @param newTunnelUrl the rotated `wss://` endpoint
 * @returns true when the persisted record changed, false on a no-op
 */
export function applyRotatedTunnelUrl(newTunnelUrl: string): boolean {
  if (!newTunnelUrl || !/^wss:\/\//i.test(newTunnelUrl)) return false;
  const prev = useConnectionLifecycleStore.getState().savedConnection;
  if (!prev) return false;
  // A legacy record predating the `tunnelUrl` field carries its tunnel endpoint
  // only in `url` (a non-LAN `wss://` URL). Treat that as the implicit old
  // tunnel URL so the gates below still recognise + repoint it.
  const oldTunnelUrl =
    prev.tunnelUrl ?? (prev.url && /^wss:\/\//i.test(prev.url) ? prev.url : null);
  // Idempotent: the auth_bootstrap path re-advertises the URL on every connect,
  // so skip when nothing changed.
  if (oldTunnelUrl === newTunnelUrl && prev.url !== oldTunnelUrl) return false;
  const next: SavedConnection = { ...prev, tunnelUrl: newTunnelUrl };
  // Repoint the canonical dial URL only when it WAS the old tunnel endpoint
  // (a tunnel-only record, including a legacy `wss://` url). Never clobber a
  // verified ws:// LAN `url`.
  if (prev.url === oldTunnelUrl) {
    next.url = newTunnelUrl;
  }
  if (next.url === prev.url && next.tunnelUrl === prev.tunnelUrl) return false;
  // #9938 — the cached state's owner follows the rotation, so a cold start on the new URL is the same daemon.
  repointCachedStateOwner([oldTunnelUrl, prev.url], newTunnelUrl);
  void saveConnection(next.url, next.token, {
    lanUrl: next.lanUrl,
    lanVerified: next.lanVerified,
    tunnelUrl: next.tunnelUrl,
    pinnedIdentityKey: next.pinnedIdentityKey,
  }).catch(warnSaveConnectionFailed);
  useConnectionLifecycleStore.getState().setSavedConnection(next);
  if (_connectionContext?.token === next.token && connectionMatchesEndpoint(_connectionContext.savedConnection, prev.url)) _connectionContext.savedConnection = next;
  return true;
}

/**
 * Wipe the persisted connection URL + token from SecureStore.
 *
 * NOTE: Storage-only. This does NOT close the active WebSocket, reset in-memory
 * store state, or navigate the UI. Use the store-level `clearSavedConnection()`
 * for the full "forget this server" flow (storage + state), or `disconnect()`
 * to close the live socket + reset in-memory state.
 */
export async function clearSavedCredentials(opts?: { onlyIfToken?: string }): Promise<boolean> {
  let deleted = false;
  await serializeConnectionWrite(async () => {
    // #9600 — with `onlyIfToken`, re-check ownership inside the serialized write: a
    // pairing saved since the caller decided must survive. No-op (false) otherwise.
    if (opts?.onlyIfToken !== undefined) {
      // #9939 — the record is authoritative; legacy items count only before migration.
      const raw = await SecureStore.getItemAsync(STORAGE_KEY_CONNECTION);
      const current = raw !== null
        ? parseSavedConnectionRecord(raw)?.token ?? null
        : await SecureStore.getItemAsync(LEGACY_KEY_TOKEN);
      if (current !== opts.onlyIfToken) return;
    }
    // A failed delete throws: the record survives and the caller must know.
    // Legacy items first: were the record deleted first, a failure after it would
    // leave legacy items that the next load migrates back into a record.
    await deleteLegacyConnectionKeys();
    await SecureStore.deleteItemAsync(STORAGE_KEY_CONNECTION);
    deleted = true;
  });
  return deleted;
}

/**
 * #5536 — verify the server's signed ephemeral exchange key against the pinned
 * (or pairing-time) E2E identity before keying off it. Shared by BOTH handshake
 * paths (eager auth_ok and discrete key_exchange_ok).
 *
 * On REFUSE (server identity changed / MITM / pinned-but-unsigned downgrade) it
 * tears the socket down and writes a distinct, specific error so the UI shows a
 * "server identity changed" state — NOT a silent retry loop. Returns
 * `{ refused: true }` so the caller aborts the handshake without deriving a key.
 *
 * On CONNECT it returns the identity to PERSIST (`pinToPersist`): the
 * pairing-time key on a pin-on-first-use, or null to leave the existing record's
 * pin untouched. The caller passes that to `persistVerifiedConnection`.
 *
 * @returns `{ refused: false, pinToPersist }` to proceed, or `{ refused: true }`.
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
): { refused: false; pinToPersist: string | null } | { refused: true } {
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
    return { refused: true };
  }
  // Proceed — clear the pairing identity once it's been adopted (or wasn't
  // needed) and capture the pin to persist.
  //
  // NB: an if/else chain, NOT a switch — the protocol handler-coverage contract
  // (packages/protocol/tests/handler-coverage.test.js) statically greps this
  // file for `case '<x>':` and asserts every <x> is a ServerMessageType. A
  // switch over `decision.action` would surface 'connect'/'rotate-pin'/... as
  // bogus "uncovered message types". Same exhaustiveness, no false case hits.
  pendingPairingIdentityKey = null;
  if (decision.action === 'connect') {
    // Verified against an existing pin, or an old/unpinned daemon — leave the
    // stored record's pin untouched.
    ctx.verifiedIdentityKey = effectiveConnectionIdentity(target, decision);
    settleCachedStateOwner(ctx, ctx.verifiedIdentityKey, null);
    return { refused: false, pinToPersist: ctx.verifiedIdentityKey };
  }
  if (decision.action === 'pin-and-connect' || decision.action === 'rotate-pin') {
    // #5616 — TOFU first-use ('pin-and-connect') AND a forward-chained identity
    // rotation ('rotate-pin', where the old pinned identity signed the new one)
    // both persist the offered identity as the new pin. Without the explicit
    // 'rotate-pin' arm a rotation would connect but drop the new pin
    // (pinToPersist=null), silently failing to chain it forward (#5978).
    ctx.verifiedIdentityKey = effectiveConnectionIdentity(target, decision);
    // A rotation was signed by the pinned identity: the same daemon under a new key.
    settleCachedStateOwner(ctx, ctx.verifiedIdentityKey, decision.action === 'rotate-pin' ? target.pinnedIdentityKey : null);
    return { refused: false, pinToPersist: ctx.verifiedIdentityKey };
  }
  // Exhaustiveness guard (#5978): adding a KeyPinDecision variant without
  // handling it above is a compile error here. At runtime (e.g. a version-skew
  // discriminator that bypasses the compiler) fail CLOSED — refuse rather than
  // return the raw object, which has no `refused` field and would make callers
  // silently proceed without a pin.
  const _exhaustive: never = decision;
  void _exhaustive;
  return { refused: true };
}

/**
 * #9938 — the daemon's identity is settled (verified in the handshake, or none for
 * a legacy daemon): from here on the cache belongs to it. A cache known to belong
 * to a different identity is wiped first, before anything from this daemon lands.
 */
function settleCachedStateOwner(ctx: ConnectionContext, verifiedIdentityKey: string | null, continuesFrom: string | null): void {
  if (cachedStateBelongsToOtherIdentity(verifiedIdentityKey, continuesFrom)) {
    getStore().getState().discardCachedState();
  }
  recordCachedStateOwner(ctx.url, verifiedIdentityKey);
}

/**
 * #5614/#5536 — apply the loud, terminal "server identity refused" effects.
 * Shared by the signature/unsigned mismatch path and the plaintext-downgrade
 * gate so both surface identically (no silent retry, no fall-through to an
 * unencrypted session). setConnectionError(…, 0) clears the retry countdown so
 * the banner reads as a hard refusal. We do NOT clear the saved connection — the
 * user re-pairs to adopt the new identity, which overwrites the pin.
 */
function applyIdentityRefusal(ctx: ConnectionContext, reason: string, message: string): void {
  console.error(`[crypto] Server identity verification failed (${reason}) — refusing connection`);
  useConnectionLifecycleStore.getState().setConnectionPhase('disconnected');
  useConnectionLifecycleStore.getState().setConnectionError(message, 0);
  useConnectionLifecycleStore.getState().setUserDisconnected(true);
  if (!ctx.silent) {
    Alert.alert('Server Identity Changed', message);
  }
  try { ctx.socket.close(); } catch { /* already closing */ }
  // Every pre-auth teardown clears the server default with the socket (#9159).
  getStore().setState({ socket: null, serverDefaultProvider: null });
  // Consume the pairing identity so a subsequent dial doesn't reuse it.
  pendingPairingIdentityKey = null;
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
function enforceEncryptionGateOrRefuse(ctx: ConnectionContext, encryptionMode: string | null | undefined): boolean {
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
// handleMessage — main message dispatch
// ---------------------------------------------------------------------------

/**
 * #8470: end a question card without an answer, wherever it sits (any session's
 * transcript). Reports whether a card changed, so a caller can fall back to an
 * alert when no card holds the question.
 */
function endQuestionCard(toolUseId: string, kind: 'superseded' | 'notDelivered', get: () => ConnectionState): boolean {
  const hit = endQuestionInSessions(get().sessionStates, toolUseId, kind);
  if (!hit) return false;
  updateSession(hit.sessionId, () => ({ messages: hit.messages }));
  return true;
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

  // #3758 — bump lastClientActivityAt for activity-bearing events BEFORE the
  // per-case handler runs. Doing it here keeps the bump in one place instead
  // of threading it through every stream_*/tool_*/message handler below.
  // Resolves the target session the same way the case handlers do: explicit
  // msg.sessionId wins, otherwise activeSessionId.
  //
  // #3899 — same branch also dismisses an outstanding inactivity warning:
  // by definition the silence has ended, so the chip should disappear
  // without waiting for the user to dismiss it manually. Mirrors the
  // equivalent clear in packages/dashboard/src/store/message-handler.ts.
  //
  // #4492 — gate on the replay set (mobile's per-connection equivalent of
  // the dashboard's `_receivingHistoryReplay` module flag — see #4466 /
  // PR #4490). switch_session and reconnect both replay past events through
  // this handler via history_replay_start → events → history_replay_end,
  // and replayed tool_start / message / result is NOT fresh activity.
  // Without this gate, every reconnect or session switch:
  //   1) bumps lastClientActivityAt to Date.now(), so "Working… last
  //      activity Ns ago" resets to 1s no matter how idle the session was;
  //   2) wipes inactivityWarning, so the "Agent quiet for 46m 32s · Status
  //      update?" chip disappears without the user ever seeing it again.
  // Live activity events arriving after the LAST history_replay_end closes the
  // window still bump correctly — verified by the regression-guard test in
  // message-handler.test.ts.
  //
  // #4512 — gate per target session id, not a connection flag.
  // `replayHistory()` chunks over setImmediate, so live broadcasts from session
  // B can interleave with A's replay. A per-connection boolean would wrongly
  // suppress B's live activity bump for the duration of A's replay.
  //
  // #7497 — and per-session DEPTH, not membership: two forceFull replays of one
  // session overlap (`subscribe_sessions` + `switch_session`), and the Set this
  // used to read was deleted by the FIRST end. Replay #2's tail then bumped the
  // timestamp and dismissed the chip off REPLAYED events — #4492's own symptom,
  // in the interleave its gate did not cover.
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

  // #10054 — mark turn activity for the background completion notice, before
  // the shared table can consume agent_busy / session_activity. Deliberately
  // NOT gated on replay state: live frames interleave with a replay of their
  // own session, and a mark is only ever consumed by a LIVE result, which always
  // ends a real turn. A stale mark (from replayed frames, or a turn that ended
  // while disconnected) therefore pays out only on a genuine completion.
  // Closing frames (stream_end, tool_result) show something finished, not that
  // a turn is running, so they don't mark: SDK stall recovery can emit its
  // synthetic result and then, from the racing provider, stream_end and a
  // second result for the same turn, which must not notify twice.
  // Frames stamped as history (historySeq, or replayed) don't mark either: a
  // replay chunk landing between those two results would otherwise re-arm it.
  // Live frames never carry historySeq, so a live turn inside a replay still marks.
  if (msg.type !== 'result' && msg.type !== 'stream_end' && msg.type !== 'tool_result' &&
    typeof msg.historySeq !== 'number' && msg.replayed !== true && (
    isActivityEvent(msg.type) ||
    msg.type === 'agent_busy' ||
    (msg.type === 'session_activity' && msg.isBusy === true)
  )) {
    const targetId = (typeof msg.sessionId === 'string' && msg.sessionId) || get().activeSessionId;
    if (targetId) _ctx.liveTurnSessions.add(targetId);
  }
  // A phone that connects mid-turn may see no live frame before the result
  // (the turn's output so far arrives as replay); the snapshot says it's busy.
  if (msg.type === 'session_list' && Array.isArray(msg.sessions)) {
    for (const entry of msg.sessions as Array<Record<string, unknown>>) {
      if (entry && entry.isBusy === true && typeof entry.sessionId === 'string') {
        _ctx.liveTurnSessions.add(entry.sessionId);
      }
    }
  }

  // #5556 — shared dispatch table first. A hit handles the message and returns;
  // a miss falls through to the switch below, keeping migration incremental.
  if (msg.type === 'auth_bootstrap') {
    applySettledCredential(ctx, credentialSettlements.get(ctx)?.confirm(handleAuthBootstrap(msg).sessionToken, encryptedFrame) ?? null);
  }

  if (runDispatch(_dispatchTable, msg, _dispatchAdapter)) return;

  switch (msg.type) {
    case 'pong':
      _onPong(typeof msg.serverTs === 'number' ? msg.serverTs : undefined);
      return;

    case 'auth_ok': {
      markCredentialSuspect(credentialKey(ctx), null);
      liftRejectedCredential(ctx.token);
      // Direct auth completes here; pairing keeps its timeout until the
      // post-handshake bootstrap credential has been admitted.
      // Reset replay flags — fresh auth means clean slate (#4512/#7497: clear
      // every per-session replay window so a reconnect doesn't leave a stale
      // one gating future activity bumps; `resetReplayReconcile` below IS that
      // clear now that the refcount is the only flag).
      // #5555.4 — clear any in-progress replay BASELINE (a rebuild that never
      // saw history_replay_end before the socket dropped). Cursors are RETAINED
      // so this reconnect's replay can be incremental.
      resetReplayReconcile();
      // #5555.5 — a successful auth is the ONLY proof the link is healthy, so
      // reset the close/error-path backoff ladder here (not on socket-open). A
      // socket that opens but never authenticates keeps climbing the ladder.
      resetReconnectAttempt();
      if (!ctx.isReconnect) hapticSuccess();
      // Track this URL as successfully connected
      lastConnectedUrl = ctx.url;
      // #4766: full wire-shape decode lives in the shared parser
      // (handleAuthOk + parseConnectedClients). The shared handler narrows
      // serverMode to `'cli' | null` (#4810: the wire protocol only emits
      // `'cli'`; the `'terminal'` branch was removed).
      const auth = sharedAuthOk(msg);
      const authServerMode: 'cli' | null = auth.serverMode;
      const clients = sharedParseConnectedClients(msg.connectedClients, auth.myClientId);

      // Keep the current credential until the post-auth bootstrap settles pairing.
      const effectiveToken = ctx.token;
      const settlement = new CredentialSettlement(ctx.token, auth, ctx.isPairing);
      credentialSettlements.set(ctx, settlement);
      if (!settlement.paired) clearHandshakeTimer();
      if (!settlement.supported) {
        clearHandshakeTimer();
        setPendingPairingIdentityKey(null);
        useConnectionLifecycleStore.getState().setUserDisconnected(true);
        useConnectionLifecycleStore.getState().setConnectionPhase('disconnected');
        useConnectionLifecycleStore.getState().setConnectionError('This server must be updated before pairing this device.', 0);
        _ctx.pendingKeyPair = null;
        _ctx.pendingSalt = null;
        set({ socket: null, serverDefaultProvider: null });
        ctx.socket.close();
        break;
      }
      const connectedState = {
        viewingCachedSession: false,
        claudeReady: false,
        streamingMessageId: null,
        myClientId: auth.myClientId, // kept for backward compat; canonical source is useMultiClientStore
        connectedClients: clients, // kept for backward compat; canonical source is useMultiClientStore
        // Clear shutdown state on successful connect
        shutdownReason: null,
        restartEtaMs: null,
        restartingSince: null,
        webFeatures: auth.webFeatures,
        // #6543 (feature B): the server's advertised capability map (`{ ide, … }`),
        // parsed from `msg.capabilities` by the shared handleAuthOk. Gates the
        // mobile pre-write-diff review, mirroring the dashboard's serverCapabilities.
        serverCapabilities: auth.serverCapabilities,
      };
      if (ctx.isReconnect) {
        set(connectedState);
      } else {
        clearPendingCompletionMarks();
        set({
          ...connectedState,
          terminalBuffer: '',
          terminalRawBuffer: '',
          sessions: [],
          activeSessionId: null,
          sessionStates: {},
          customAgents: [],
        });
      }
      // Sync multi-client store (canonical source for multi-client state)
      useMultiClientStore.getState().setMyClientId(auth.myClientId);
      useMultiClientStore.getState().setConnectedClients(clients);
      // Sync connection lifecycle store
      useConnectionLifecycleStore.getState().setConnectionDetails(ctx.url, effectiveToken);
      // #5518 — surface the active transport on the connection-quality badge.
      // ws:// is the direct LAN path; wss:// is the tunnel.
      useConnectionLifecycleStore.getState().setActivePath(
        /^ws:\/\//i.test(ctx.url) ? 'lan' : 'tunnel',
      );
      useConnectionLifecycleStore.getState().setServerInfo({
        serverMode: authServerMode,
        serverVersion: auth.serverVersion,
        latestVersion: auth.latestVersion,
        serverCommit: auth.serverCommit,
        serverProtocolVersion: auth.protocolVersion,
        serverResultTimeoutMs: auth.resultTimeoutMs,
        // #4766: previously dropped on mobile — StreamStallChip couldn't
        // humanise the headline phrase without this. Dashboard already
        // threaded it; now the shared parser exposes it to both.
        streamStallTimeoutMs: auth.streamStallTimeoutMs,
        sessionCwd: auth.sessionCwd,
        // #4560: overwrite stale capabilities from a previous connection on
        // every auth_ok so a reconnect against a different (or older) server
        // can't have UI gates left enabled by previously-advertised flags.
        serverCapabilities: auth.serverCapabilities,
      });
      useConnectionLifecycleStore.getState().setConnectionError(null, 0);
      useConnectionLifecycleStore.getState().setUserDisconnected(false);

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
      _ctx.serverWillBootstrap = auth.serverCapabilities.authBootstrap === true;
      const sendConnectListRequests = () => {
        if (_ctx.serverWillBootstrap) return;
        wsSend(ctx.socket, { type: 'list_providers' });
        wsSend(ctx.socket, { type: 'list_slash_commands' });
        wsSend(ctx.socket, { type: 'list_agents' });
      };

      // Start client-side heartbeat for dead connection detection
      startHeartbeat(ctx.socket);

      // #5536 — pin to persist with the connection record on a successful eager
      // handshake (pin-on-first-use). Declared at case scope so the
      // persistVerifiedConnection call below (outside the encryption branch) can
      // read it. null = keep the existing record's pin (discrete path / reconnect).
      let eagerPinToPersist: string | null = null;
      // #5614 — close the plaintext-auth_ok downgrade cell. If this connection is
      // PINNED, a non-`required` auth_ok is a downgrade attempt (a MITM forging a
      // plaintext auth_ok would otherwise skip the pin check that lives inside the
      // encryption branch below). Refuse BEFORE that branch — fail closed, same
      // terminal "identity refused" path as a signature mismatch. Unpinned
      // connections fall through and keep TOFU (encryption optional) as before.
      if (!enforceEncryptionGateOrRefuse(ctx, auth.encryption)) {
        _ctx.pendingKeyPair = null;
        _ctx.pendingSalt = null;
        break;
      }
      ctx.authReceived = true;
      _ctx.awaitingRestoreFailureRefresh = true;
      // #9940 — record what this connection requires, so isEncryptionReadyForSend
      // can tell "plaintext is expected" from "the handshake is still in flight".
      _ctx.encryptionRequired = auth.encryption === 'required';
      // Initiate key exchange if server requires encryption
      if (auth.encryption === 'required') {
        useConnectionLifecycleStore.getState().setServerInfo({ isEncrypted: true });
        // #5555 (eager key exchange) — the ephemeral keypair + salt were
        // already generated and sent WITH the auth message (socket.onopen →
        // prepareEagerKeyExchange), stashed on _ctx.pendingKeyPair /
        // _ctx.pendingSalt. If the server honoured the eager path it returns
        // its public key in auth_ok; derive the shared key immediately and
        // start the burst a full RTT earlier than the discrete handshake.
        //
        // #5555 follow-up (hardening) — `auth.serverPublicKey` is shared-parser
        // normalized (empty/non-string → null) but a non-empty MALFORMED value
        // (bad base64 / wrong length) still passes that filter and makes
        // `deriveSharedKey` throw. The discrete `key_exchange_ok` handler
        // guards against a bad key; mirror that here by wrapping the eager
        // derivation in try/catch and FALLING BACK to the discrete handshake
        // on any failure instead of letting the throw tear down the connection.
        let eagerEstablished = false;
        if (auth.serverPublicKey && _ctx.pendingKeyPair) {
          // #5536 — verify the server's signed exchange key against the pinned
          // (or pairing-time) identity BEFORE deriving the shared key. On a
          // mismatch this closes the socket and surfaces the refusal; we abort
          // the handshake entirely (no key derived, no post-auth burst).
          const verdict = verifyServerIdentityOrRefuse(ctx, auth.serverPublicKey, auth.serverKeySig, auth.newIdentityKey, auth.rotationCert);
          if (verdict.refused) {
            _ctx.pendingKeyPair = null;
            _ctx.pendingSalt = null;
            break;
          }
          eagerPinToPersist = verdict.pinToPersist;
          try {
            const rawSharedKey = deriveSharedKey(auth.serverPublicKey, _ctx.pendingKeyPair.secretKey);
            const encryptionKey = _ctx.pendingSalt
              ? deriveConnectionKey(rawSharedKey, _ctx.pendingSalt)
              : rawSharedKey;
            _ctx.encryptionState = { sharedKey: encryptionKey, sendNonce: 0, recvNonce: 0 };
            _ctx.pendingKeyPair = null;
            _ctx.pendingSalt = null;
            eagerEstablished = true;
            console.log('[crypto] E2E encryption established (eager)');
            // Burst un-gated: server already activated encryption after auth_ok.
            sendConnectListRequests();
            resetClientVisibleMemo();
            sendClientVisible(ctx.socket, isVisibleAppState(AppState.currentState));
          } catch (err) {
            // Malformed eager key — discard any partial state and fall through
            // to the discrete handshake below (regenerating the keypair if the
            // eager attempt consumed it).
            console.warn('[crypto] Eager key derivation failed, falling back to discrete key_exchange', err);
            _ctx.encryptionState = null;
          }
        }
        if (!eagerEstablished) {
          // Fallback (old server / no eager key / eager derivation failed): the
          // keypair is still stashed from onopen — send the discrete
          // key_exchange so the server replies key_exchange_ok. If onopen never
          // ran (defensive) or the eager attempt nulled it, regenerate so we
          // never send an empty handshake.
          if (!_ctx.pendingKeyPair) {
            _ctx.pendingKeyPair = createKeyPair();
            _ctx.pendingSalt = generateConnectionSalt();
          }
          // Send key_exchange plaintext (before encryption is active)
          ctx.socket.send(JSON.stringify({ type: 'key_exchange', publicKey: _ctx.pendingKeyPair.publicKey, salt: _ctx.pendingSalt }));
          // Post-auth messages will be sent after key_exchange_ok arrives
        }
      } else {
        // #9938 — no handshake verification on this path (legacy daemon, unpinned):
        // the cache owner is URL-only.
        settleCachedStateOwner(ctx, null, null);
        // No encryption — send post-auth messages immediately
        sendConnectListRequests();
        useConnectionLifecycleStore.getState().setServerInfo({ isEncrypted: false });
        // #3404: server defaults visible=true on fresh connect; sync if we
        // reconnected while backgrounded so completion pushes still fire.
        resetClientVisibleMemo();
        sendClientVisible(ctx.socket, isVisibleAppState(AppState.currentState));
      }
      // Save for quick reconnect (use effectiveToken for pairing flow).
      // #5518: fold the just-completed handshake into the dual-endpoint record.
      // A successful auth against ctx.url with effectiveToken proves identity,
      // so if ctx.url is a ws:// LAN URL it becomes the *verified* LAN candidate
      // (the only kind we ever auto-prefer — see endpoint-selector.ts).
      // #5536: eagerPinToPersist carries a pin-on-first-use captured this
      // handshake (null on the discrete path / reconnect — that pin is written
      // in key_exchange_ok). Null leaves the existing record's pin intact.
      if (auth.encryption !== 'required' || _ctx.encryptionState) {
        applySettledCredential(ctx, settlement.authenticate(eagerPinToPersist));
      }
      // Register push token (async, non-blocking)
      void registerPushToken(ctx);
      break;
    }

    case 'key_exchange_ok': {
      // #5962 (#5721 parity) — defensive: auth_ok already cleared the handshake
      // timer (it precedes the discrete key-exchange round-trip), but clear again
      // so a future reordering that makes the encryption sub-handshake the real
      // completion point can't leave a timer to fire spuriously. Idempotent.
      if (!credentialSettlements.get(ctx)?.paired) clearHandshakeTimer();
      if (_ctx.pendingKeyPair) {
        const { publicKey: serverPublicKey, serverKeySig, newIdentityKey, rotationCert } = sharedKeyExchangeOk(msg);
        if (!serverPublicKey) {
          console.error('[crypto] Invalid publicKey in key_exchange_ok message', msg.publicKey);
          ctx.socket.close();
          set({ socket: null, serverDefaultProvider: null });
          useConnectionLifecycleStore.getState().setConnectionPhase('disconnected');
          _ctx.pendingKeyPair = null;
          _ctx.pendingSalt = null;
          break;
        }
        // #5536 — verify the server's signed exchange key against the pinned (or
        // pairing-time) identity BEFORE deriving the shared key. On a mismatch
        // this closes the socket + surfaces the refusal; abort the handshake.
        const verdict = verifyServerIdentityOrRefuse(ctx, serverPublicKey, serverKeySig, newIdentityKey, rotationCert);
        if (verdict.refused) {
          _ctx.pendingKeyPair = null;
          _ctx.pendingSalt = null;
          break;
        }
        const rawSharedKey = deriveSharedKey(serverPublicKey, _ctx.pendingKeyPair.secretKey);
        const encryptionKey = _ctx.pendingSalt
          ? deriveConnectionKey(rawSharedKey, _ctx.pendingSalt)
          : rawSharedKey;
        _ctx.encryptionState = { sharedKey: encryptionKey, sendNonce: 0, recvNonce: 0 };
        _ctx.pendingKeyPair = null;
        _ctx.pendingSalt = null;
        console.log('[crypto] E2E encryption established');
        applySettledCredential(ctx, credentialSettlements.get(ctx)?.authenticate(verdict.pinToPersist) ?? null);
        // Now send the post-auth messages that were deferred. #5555: skip the
        // 3 list requests when the server advertised the auth_bootstrap
        // capability (the burst frame already carries that data, queued behind
        // encryption and decrypted once this handshake completes).
        if (!_ctx.serverWillBootstrap) {
          wsSend(ctx.socket, { type: 'list_providers' });
          wsSend(ctx.socket, { type: 'list_slash_commands' });
          wsSend(ctx.socket, { type: 'list_agents' });
        }
        // #3404: sync visibility once encryption is established (mirrors the
        // unencrypted auth_ok path above).
        resetClientVisibleMemo();
        sendClientVisible(ctx.socket, isVisibleAppState(AppState.currentState));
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
        // A saved record that is not this connection's is left alone, but the token stays
        // suspect so a later auth_fail can still forget it.
        if (!forgetSavedConnectionFor(ctx, get)) markCredentialSuspect(credentialKey(ctx), ctx.token);
      } else {
        markCredentialSuspect(credentialKey(ctx), ctx.token);
      }
      useConnectionLifecycleStore.getState().setConnectionPhase('disconnected');
      useConnectionLifecycleStore.getState().setConnectionError(getWsCloseMessage(WS_CLOSE_CREDENTIAL_INVALID) ?? '', 0);
      try { ctx.socket.close(); } catch { /* already closing */ }
      break;
    }

    case 'auth_fail': {
      const failedReason = sharedAuthFail(msg).reason;
      // #9595 — only a rejection of the SAVED credential means "no longer paired"; a
      // mistyped manual-entry token keeps the ordinary failure Alert.
      const savedBefore = useConnectionLifecycleStore.getState().savedConnection;
      // ctx.savedConnection is the record THIS dial belongs to (URL-matched), so a rejection
      // by a different host never blocks the saved token. A plaintext auth_fail on a socket
      // that already authenticated is forgeable, so it never marks the token dead.
      const wasSavedToken = !!ctx.token && ctx.authReceived !== true
        && ctx.savedConnection?.token === ctx.token && savedBefore?.token === ctx.token;
      let forgetStarted = false;
      if (shouldForgetOnAuthFail(failedReason, getSuspectCredential(credentialKey(ctx)), ctx.token)) {
        // The token a previous authenticated connection ended on is now refused
        // outright by the server: that is the confirmation a close code is not.
        markCredentialSuspect(credentialKey(ctx), null);
        forgetStarted = forgetSavedConnectionFor(ctx, get);
      }
      ctx.socket.close();
      set({ socket: null, serverDefaultProvider: null });
      useConnectionLifecycleStore.getState().setConnectionPhase('disconnected');
      // Surface the failure reason so the banner appears even on silent
      // (auto-)reconnect attempts where no Alert is shown (#2770).
      const { reason: authFailReason } = sharedAuthFail(msg);
      const lifecycle = useConnectionLifecycleStore.getState();
      // #9595 — `invalid_token` on a saved (non-pairing) credential is the server
      // saying this device is no longer paired. Stop for good after this first
      // rejection: cancel any scheduled retry and remember the dead token so no
      // reconnect path re-dials it. A `rate_limited` that follows a rejection of
      // the SAME token is a symptom of retrying a dead credential, never the
      // headline.
      const deadToken = !ctx.isPairing && authFailReason === 'invalid_token' && wasSavedToken ? ctx.token : null;
      const alreadyRejected = !!ctx.token && lifecycle.rejectedCredentialToken === ctx.token;
      if (deadToken || (authFailReason === 'rate_limited' && alreadyRejected)) {
        // Block only while the saved record still exists (the suspect path above may have
        // forgotten it already, leaving nothing to block).
        // A forget already in flight owns the 'forget' marker: never overwrite it with a plain block.
        if (deadToken && !forgetStarted && lifecycle.savedConnection?.token === deadToken) void markRejectedCredential(deadToken);
        bumpConnectionAttemptId();
        setDisconnectedAttemptId(connectionAttemptId);
        lifecycle.setConnectionError(NOT_PAIRED_MESSAGE, 0);
        break;
      }
      lifecycle.setConnectionError(
        authFailReason === 'rate_limited'
          ? 'Too many connection attempts. Wait a minute, then try again.'
          : `Auth failed: ${authFailReason}`,
        0,
      );
      if (!ctx.silent) {
        Alert.alert(authFailReason === 'rate_limited' ? 'Please wait' : 'Auth Failed', authFailReason === 'rate_limited' ? 'Too many connection attempts. Wait a minute, then try again.' : authFailReason);
      }
      break;
    }

    case 'pair_fail': {
      ctx.socket.close();
      set({ socket: null, serverDefaultProvider: null });
      useConnectionLifecycleStore.getState().setConnectionPhase('disconnected');
      if (!ctx.silent) {
        // Reason parse + friendly QR-flow copy shared via store-core (#5454).
        const { alertMessage } = sharedPairFail(msg, 'pairing_failed');
        Alert.alert('Pairing Failed', alertMessage);
      }
      break;
    }

    case 'server_mode': {
      // #4810: shared handler narrows `mode` to `'cli' | null` (the wire
      // protocol only ever emits `'cli'`; previously the handler also
      // accepted `'terminal'` but that branch was unreachable).
      const { mode } = sharedServerMode(msg);
      useConnectionLifecycleStore.getState().setServerInfo({ serverMode: mode });
      // Force chat view in CLI mode (no terminal available)
      if (mode === 'cli' && get().viewMode === 'terminal') {
        set({ viewMode: 'chat' });
      }
      break;
    }

    // --- Multi-session messages ---

    case 'session_list': {
      // #4767: centralised dispatch — store-core precomputes GC + new-session
      // ids + conversationId / cumulativeUsage / pendingShells patch maps;
      // the consumer applies them with platform-specific side-effects
      // (clearPersistedSession, loadLastConversationId auto-resume, etc.).
      const initialActiveId = get().activeSessionId;
      const patches = sharedBuildSessionListPatches(
        msg,
        Object.keys(get().sessionStates),
        initialActiveId,
      );
      if (!patches) break;
      if (_ctx.awaitingRestoreFailureRefresh) {
        _ctx.awaitingRestoreFailureRefresh = false;
        // #10322: sendPostAuthInfo sends session_list BEFORE its restore notices
        // (one summary, one individual, or nothing). Retire the old coded snapshot
        // here, even with no active session/history replay. Later lists and live
        // failures are not refresh boundaries. Device acknowledgements stay intact.
        // Touch the stores only when a summary is present (no new state otherwise).
        const withoutSummaries = (errors: ServerError[] | undefined) =>
          errors?.some(isRestoreFailureSummary) ? { serverErrors: errors.filter((e) => !isRestoreFailureSummary(e)) } : {};
        set((state) => withoutSummaries(state.serverErrors));
        useNotificationStore.setState((state) => withoutSummaries(state.serverErrors));
      }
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
        subscribeChunks,
      } = patches;
      // Auto-resume on server restart: if reconnecting and server has no sessions,
      // restore the last active conversation so user doesn't have to navigate History.
      if (sessionList.length === 0 && ctx.isReconnect) {
        // This path returns before the roster is applied, so nothing settles a
        // parked create-failure here; drop it (the Alert already surfaced it).
        clearPendingCreateFailures();
        void (async () => {
          const snapSocket = ctx.socket;
          const lastId = await loadLastConversationId();
          if (!lastId) return;
          if (snapSocket && snapSocket.readyState === WebSocket.OPEN) {
            console.log('[ws] Server restarted with no sessions — auto-resuming last conversation');
            wsSend(snapSocket, { type: 'resume_conversation', conversationId: lastId });
          }
        })();
        break;
      }
      // GC persisted messages for sessions that dropped out of the list
      for (const prevId of removedIds) {
        _ctx.liveTurnSessions.delete(prevId);
        void clearPersistedSession(prevId);
        // #7456 — and the store-core replay state keyed to the same id. The
        // prune drops `sessionStates[prevId]` and its persisted messages just
        // below, so a retained replay window / live-arrival ledger would refer
        // to nothing at all.
        dropReplaySessionState(prevId);
      }
      // Batch in-memory cleanup into a single state update
      if (removedIds.length > 0) {
        const patch: Partial<ConnectionState> = {};
        const newStates = { ...get().sessionStates };
        for (const id of removedIds) {
          delete newStates[id];
        }
        patch.sessionStates = newStates;
        // If the active session was removed, switch to next available
        if (initialActiveId && removedIds.includes(initialActiveId)) {
          const remaining = Object.keys(newStates);
          const nextId = remaining.length > 0 ? remaining[0] : null;
          patch.activeSessionId = nextId;
        }
        set(patch);
      }
      set({ sessions: sessionList });
      // #8981: hand any parked create-failure to the session we ended up on.
      for (const d of settleCreateFailures(
        sessionList.map((x) => x.sessionId),
        get().activeSessionId,
        (id) => !!get().sessionStates[id],
      )) {
        updateSession(d.sessionId, (ss) => ({ messages: [...ss.messages, d.chatMessage] }));
      }
      // Initialize session state for any new sessions not yet tracked.
      //
      // #7518 — the fresh shell keeps its default `isIdle: true`; the resync
      // below is what applies the snapshot's `isBusy` to it, INCLUDING for a
      // brand-new entry (`isIdlePatches` is not filtered to existing sessions).
      // Writing `isIdle` straight into the shell would bypass the
      // `activityState` derivation `updateSession` performs, and the resync
      // would then short-circuit on `ss.isIdle === desired` — leaving a session
      // that reads busy whose chat lozenge still says idle. One writer, one
      // derivation.
      //
      // This was a deliberate divergence from the dashboard's #4639 seed until
      // #7529, which found the same defect there against a different derivation
      // (the FLAT `isIdle` mirror) and removed that seed too. The two clients
      // now agree.
      if (newSessionIds.length > 0) {
        const currentStates = get().sessionStates;
        const newStates = { ...currentStates };
        for (const sid of newSessionIds) {
          if (!newStates[sid]) {
            newStates[sid] = createEmptySessionState();
          }
        }
        set({ sessionStates: newStates });
      }
      // #7518: resync `isIdle` on EXISTING session states against the snapshot
      // (the #4639 resync the dashboard has had since then; the app had NEITHER
      // this nor `session_activity`, so `agent_idle` was its only `isIdle`
      // writer). That mattered because the server's JSONL full-history replay
      // suppresses its synthesized `agent_idle` while `isSessionBusy` reports the
      // session live — and "live" includes an un-polled
      // `Bash(run_in_background: true)` shell whose turn already ended. On the
      // dashboard the next `session_list` / `session_activity` corrects that; on
      // mobile nothing did, so a stale tool chip survived until the shell was
      // polled, the session was destroyed, or the 4h hard quiesce reaped it
      // (#7507). Sessions whose entry omits `isBusy` are absent from the map, so
      // an older server leaves the local value alone.
      //
      // `isIdle` ONLY. `agent_idle` also clears `streamingMessageId` +
      // `activeTools` because it is a turn BOUNDARY; a snapshot resync is not,
      // and widening it here would fight #7500's replay synthesis and #7508's
      // pending-question resend for state they own.
      // Roster metadata restores attention for sessions this client has never viewed.
      for (const [sid, declaredStatus] of declaredStatusPatches) {
        updateSession(sid, () => ({ declaredStatus }));
      }
      let decisionActivity = get().activity;
      for (const [sid, lifetime] of decisionActivityPatches) {
        decisionActivity = reconcileSessionDecision(decisionActivity, sid, lifetime, declaredStatusPatches.get(sid));
      }
      if (decisionActivity !== get().activity) set({ activity: decisionActivity });
      for (const [sid, desiredIsIdle] of isIdlePatches) {
        if (!get().sessionStates[sid]) continue;
        // #8965 — an idle resync means no turn runs: drop any stream whose end was missed.
        if (desiredIsIdle) noteTurnEnded(sid);
        updateSession(sid, (ss) => {
          const messages = desiredIsIdle ? finalizeThinkingStreams(ss.messages) : ss.messages;
          return ss.isIdle === desiredIsIdle && messages === ss.messages
            ? {} : { isIdle: desiredIsIdle, messages };
        });
      }
      // Sync conversationId from session list into session states
      for (const [sid, cid] of conversationIdPatches) {
        if (!get().sessionStates[sid]) continue;
        updateSession(sid, (ss) =>
          ss.conversationId !== cid ? { conversationId: cid } : {}
        );
      }
      // #4074: seed cumulativeUsage from the snapshot so re-opening the
      // mobile app mid-session shows the running cost in the header
      // without waiting for the next session_usage event. Same pattern
      // as the dashboard (#4073). Six-field equality short-circuit lives
      // in store-core via {@link sharedCumulativeUsageEquals} (#4767).
      for (const [sid, snapshot] of cumulativeUsagePatches) {
        if (!get().sessionStates[sid]) continue;
        updateSession(sid, (ss) =>
          sharedCumulativeUsageEquals(ss.cumulativeUsage, snapshot)
            ? {}
            : { cumulativeUsage: snapshot }
        );
      }
      // #4307: seed pendingBackgroundShells from the snapshot so the
      // app catches up on any sessions already waiting on background
      // work without waiting for the next `background_work_changed`
      // event. The shared handler's reference-equality short-circuit
      // suppresses no-op re-renders.
      for (const [sid, builder] of backgroundShellBuilders) {
        if (!get().sessionStates[sid]) continue;
        updateSession(sid, (ss) => {
          const next = builder.applyTo(ss.pendingBackgroundShells);
          return next === ss.pendingBackgroundShells
            ? {}
            : { pendingBackgroundShells: next };
        });
      }
      // Persist the active session's conversationId for auto-resume on server restart.
      // Use the activeSessionId if set, otherwise fall back to the first session in the list.
      const resolvedActiveId = get().activeSessionId ?? (sessionList[0]?.sessionId ?? null);
      const activeSessionEntry = resolvedActiveId
        ? sessionList.find((s) => s.sessionId === resolvedActiveId)
        : null;
      const activeConversationId = activeSessionEntry?.conversationId ?? null;
      if (activeConversationId) {
        void persistLastConversationId(activeConversationId);
      }
      // Subscribe to all non-active sessions so we receive their events
      // (permissions, plan approvals, errors) in real-time. Use the
      // precomputed chunks when the active id didn't change; otherwise
      // (active was removed and reassigned above) recompute against the
      // final active id via the shared chunk helper.
      const finalActiveId = get().activeSessionId;
      const effectiveChunks =
        finalActiveId === initialActiveId
          ? subscribeChunks
          : sharedChunkSubscribeSessionIds(sessionList, finalActiveId);
      if (effectiveChunks.length > 0) {
        const sock = get().socket;
        if (sock && sock.readyState === WebSocket.OPEN) {
          for (const chunk of effectiveChunks) {
            wsSend(sock, { type: 'subscribe_sessions', sessionIds: chunk });
          }
        }
      }
      break;
    }

    // session_updated — migrated to the shared dispatch table (#5556)


    case 'subscriptions_updated': {
      // Server confirms which sessions we're subscribed to — log for debugging
      const subIds = Array.isArray(msg.subscribedSessionIds) ? msg.subscribedSessionIds : [];
      if (__DEV__) {
        console.log('[ws] subscriptions_updated:', subIds.length, 'sessions');
      }
      break;
    }

    // session_context — migrated to the shared store-core dispatch table (#5618)

    case 'session_switched': {
      const switched = sharedSessionSwitched(msg);
      if (!switched) break;
      if (typeof msg.requestId === 'string') takeCreateReply(msg.requestId)?.('created');
      const { newSessionId: sessionId, conversationId: switchConvId } = switched;
      set((state: ConnectionState) => {
        // Initialize session state if it doesn't exist
        const sessionStates = { ...state.sessionStates };
        if (!sessionStates[sessionId]) {
          sessionStates[sessionId] = createEmptySessionState();
        }
        // Update conversationId if provided
        if (switchConvId) {
          sessionStates[sessionId] = { ...sessionStates[sessionId], conversationId: switchConvId };
        }
        return {
          activeSessionId: sessionId,
          sessionStates,
        };
      });
      // #6808 — a checkpoint restore parks "what this restore did" for the session it
      // opened. Show it now: that session's history is empty, so the server may send
      // NO replay (nothing would ever append it). It stays parked for the replay-end
      // re-append in case a full-history replay follows and wipes this.
      updateSession(sessionId, (ss) => {
        const withNotice = applyPendingRestoreNotice(sessionId, ss.messages);
        return withNotice ? { messages: withNotice as SessionState['messages'] } : {};
      });
      // Refresh slash commands (project commands may differ per session cwd)
      get().fetchSlashCommands();
      // Refresh agents (project agents may differ per session cwd)
      get().fetchCustomAgents();
      break;
    }

    // conversation_id — migrated to the shared dispatch table (#5556)


    case 'session_error': {
      if (typeof msg.requestId === 'string') takeCreateReply(msg.requestId)?.('declined');
      // Crash branch: flip session health + notify; non-crash branch: special-
      // case SESSION_TOKEN_MISMATCH with the platform-native disconnect flow,
      // otherwise show a generic Alert. Parser is shared via store-core; the
      // shared `message` field uses the dashboard's wording, but the app's
      // disconnect modal phrases the bound-session hint slightly differently
      // (mentions "from the desktop") — keep that wording at the call site.
      const parsed = sharedSessionError(msg, get().activeSessionId);
      if (parsed.category === 'crash' && parsed.sessionPatch) {
        const crashedId = parsed.sessionPatch.sessionId;
        if (crashedId && get().sessionStates[crashedId]) {
          // #8931 — a crash ends that session's turn; settle any open thinking
          // bubble like `result` does so an empty one stops animating.
          updateSession(crashedId, (ss) => ({
            health: 'crashed' as const,
            messages: finalizeThinkingStreams([...ss.messages]),
          }));
          pushSessionNotification(crashedId, 'error', 'Session crashed');
        }
      } else if (parsed.category === 'input_conflict') {
        // #5281 ①.3 / #5589 — an expected "can't send / can't claim right now"
        // event, NOT a failure: either another device's request is mid-flight,
        // this session is still evaluating a previous draft, or a `claim_primary`
        // was rejected because another device holds it (code PRIMARY_HELD). The
        // generic Alert below would be the wrong register (loud modal). Instead:
        // drop the stranded optimistic user message (its send was rejected) +
        // its thinking spinner, and append a calm inline system notice.
        const conflictSessionId =
          typeof msg.sessionId === 'string' ? msg.sessionId : get().activeSessionId;
        const rejectedId =
          typeof msg.clientMessageId === 'string' && msg.clientMessageId.length > 0
            ? msg.clientMessageId
            : null;
        const noticeText =
          parsed.message ||
          'Your message wasn’t sent — the session is busy. Wait for it to finish, or interrupt the current run.';
        const noticeMsg: ChatMessage = {
          id: nextMessageId('input-conflict'),
          type: 'system',
          content: noticeText,
          timestamp: Date.now(),
        };
        const dropGhost = (messages: ChatMessage[]) =>
          filterThinking(messages).filter(
            (m) => !(rejectedId && m.id === rejectedId && m.type === 'user_input'),
          );
        if (conflictSessionId && get().sessionStates[conflictSessionId]) {
          updateSession(conflictSessionId, (ss) => ({
            // #9035 — mark the refused send not-dispatched so the composer
            // recovery (SessionScreen) returns its text; it never overwrites newer typing.
            inputDeliveries: rejectInputDeliveryForConflict(ss.inputDeliveries, rejectedId, parsed.message ?? undefined),
            messages: [...dropGhost(ss.messages), noticeMsg],
            streamingMessageId:
              ss.streamingMessageId === 'pending' ? null : ss.streamingMessageId,
            // #6302 — clear the pending-turn owner alongside the sentinel so a
            // stale owner can't mis-gate a later reconcile (parity with the
            // dashboard's input_conflict teardown).
            pendingClientMessageId:
              ss.streamingMessageId === 'pending' ? null : ss.pendingClientMessageId,
          }));
        } else {
          get().addMessage(noticeMsg);
        }
      } else if (parsed.category === 'create_failed') {
        // #8981: a fresh session's start() was refused. Record it as a coded chat
        // error (the shared chip routing keys off `code`) and keep the Alert.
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
        Alert.alert('Session Error', parsed.message ?? 'Unknown error');
      } else if (parsed.category !== 'crash') {
        if (parsed.code === 'SESSION_TOKEN_MISMATCH' && parsed.boundSessionName) {
          showBoundSessionMismatchAlert(
            `This device is paired to session "${parsed.boundSessionName}" and can only talk to that session. To create or open other sessions, disconnect and scan a fresh QR code from the desktop.`,
          );
        } else {
          Alert.alert('Session Error', parsed.message ?? 'Unknown error');
        }
      }
      break;
    }

    // session_stopped — migrated to the shared dispatch table (#5618 Batch 3;
    // handled by runDispatch before this switch). Sets stoppedAt/stoppedCode on
    // the target session; the app deliberately shows NO toast (#4879), so it
    // omits the `addInfoNotification` adapter hook the dashboard supplies.

    // --- History replay ---

    case 'history_replay_start': {
      // #9892: a live delta still waiting for its flush timer belongs to the reply the
      // replay's snapshot is about to complete. Applied now it is part of the text the
      // snapshot is compared with (a prefix, so the snapshot extends it); applied after,
      // it would be appended a second time. Done before the replay's baseline is read.
      _ctx.deltaFlusher.flushNow();
      // Parser is shared via store-core; flag mutation stays at this call
      // site (module-level _ctx state, not store state).
      const { fullHistory, sessionId: replayTargetId, latestSeq } = sharedHistoryReplayStart(
        msg,
        get().activeSessionId,
      );
      // #4512/#7497 — the per-session window is opened by `reconcileReplayStart`
      // below (refcounted, so overlapping replays compose). `replayTargetId`
      // falls back to activeSessionId via sharedHistoryReplayStart, matching
      // the gates' targetId resolution.
      // #5555.4 — DO NOT wipe messages here. Full rebuild keeps the existing
      // messages visible and records a baseline; the authoritative replayed set
      // is appended and swapped in atomically at history_replay_end (no blank
      // flash). Delta replay (cursor honoured) is purely append-only.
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
      // `sessionId`, so the single-session case is unchanged. This mirrors the
      // #4909 block below, which made exactly this move for
      // `stoppedAt`/`stoppedCode` and explained why.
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
      // #4909 — `session_stopped` is a transient event NOT recorded into
      // per-session history (#4868 wire path), so it isn't replayed on
      // reconnect. But the client-side `stoppedAt`/`stoppedCode` derived
      // state survives the WebSocket teardown in Zustand store memory and
      // the strip flashes back into view until activity resumes. Clear
      // it on history replay (the canonical "reconnect handshake" event)
      // for the same reason the transient `activeAgents`/`isPlanPending`
      // are cleared above. Targets `replayTargetId` (per-session) rather
      // than activeSessionId so a background session reconnecting also
      // sheds its stale marker.
      if (replayTargetId && get().sessionStates[replayTargetId]) {
        updateSession(replayTargetId, (ss) => {
          if (ss.stoppedAt == null && ss.stoppedCode == null) return {};
          return { stoppedAt: null, stoppedCode: null };
        });
      }
      break;
    }

    case 'history_replay_end':
      // Parser is shared via store-core.
      // #4512/#7497 — the window is closed by `reconcileReplayEnd` below, which
      // DECREMENTS: with two replays of this session in flight the window stays
      // open until the last end. `endTargetId` falls back to activeSessionId to
      // mirror sharedHistoryReplayStart's resolution.
      const replayEnd = sharedHistoryReplayEnd(msg);
      {
        const endTargetId =
          (typeof msg.sessionId === 'string' && msg.sessionId) || get().activeSessionId;
        // #5555.4 — atomic swap for a full rebuild: replace messages with the
        // appended replayed tail in ONE update (no blank flash). reconcileReplayEnd
        // also advances the cursor from `latestSeq`; returns null for delta replay.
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
      const userInput = sharedUserInput(msg, get().myClientId, get().activeSessionId, getSessionMessages);
      if (!userInput) break;
      updateSession(userInput.sessionId, (ss) => ({
        messages: userInput.replaceId
          ? ss.messages.map((m) => m.id === userInput.replaceId ? userInput.chatMessage : m)
          : [...ss.messages, userInput.chatMessage],
      }));
      break;
    }

    // --- Existing message handlers (now session-aware) ---

    case 'message': {
      // Use the shared resolver so trim / empty-string normalization stays
      // consistent with sharedMessageHandler and the rest of store-core.
      const targetId = resolveSessionId(msg, get().activeSessionId);
      // #5555.4 — during a full rebuild, dedup only against the appended replay
      // tail so a replayed entry isn't suppressed by an id in the discarded
      // prefix and lost in the swap. Delta replay / no rebuild → whole array.
      const cached = replayDedupCache(targetId, getSessionMessages(targetId));
      // #4512 — dedup against history only when THIS message's session is
      // currently replaying. A per-connection boolean would suppress live
      // messages for session B while A replays. #7477 — asked of the replay
      // REFCOUNT, not the Set: the first of two overlapping ends deletes the
      // Set entry and replay #2 then re-appends its whole tail undeduped.
      const messageIsReplay = isSessionReplaying(targetId);
      // #5555.3 — advance the cursor for replayed entries.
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
      const effectiveId = (targetId && get().sessionStates[targetId]) ? targetId : get().activeSessionId;
      if (effectiveId && get().sessionStates[effectiveId]) {
        // #7577 — keep the replay observer's two known shapes separate: first
        // remove the optimistic placeholder, then record the trailing append.
        // The observer recognizes the exact terminal-placeholder removal; a
        // filtered append combines both and invalidates the positional record.
        // Most messages have no placeholder, so only pay for the second update
        // when needed.
        const hasThinkingPlaceholder = newMsg.id !== 'thinking'
          && get().sessionStates[effectiveId]!.messages.some((message) => message.id === 'thinking');
        if (hasThinkingPlaceholder) {
          updateSession(effectiveId, (ss) => ({
            messages: ss.messages.filter((message) => message.id !== 'thinking'),
          }));
        }
        // #8518: a replayed reasoning bubble that was recorded as belonging above a
        // tool row / the answer is rebuilt there, as the live one was.
        updateSession(effectiveId, (ss) => ({
          messages: result.thinkingPrecedes
            ? placeThinkingBubble(ss.messages, newMsg, result.thinkingPrecedes)
            : [...ss.messages, newMsg],
        }));
      }
      // #7603 — the container-health state rides in on this same `error`
      // envelope. `containerLostPatch` is non-null only for the two container
      // codes and only for a LIVE message (store-core gates replay), so this is
      // a no-op for every other message. Applied from the SHARED parse, not
      // re-derived here — the dashboard applies the identical patch.
      //
      // Targets the patch's OWN sessionId rather than `effectiveId`: the
      // message-append above falls back to the active session so a bubble is
      // never dropped, but bannering a session whose container is fine would be
      // a lie. No fallback, no banner.
      const containerLost = result.containerLostPatch;
      if (containerLost?.sessionId && get().sessionStates[containerLost.sessionId]) {
        updateSession(containerLost.sessionId, () => containerLost.patch);
      }
      // Surface rate limit / usage limit errors prominently (#616)
      if (result.isRateLimitError && result.errorContent) {
        Alert.alert('Usage Limit', result.errorContent);
      }
      break;
    }

    case 'stream_start': {
      // #6756 — a thinking stream_start opens a reasoning bubble on a distinct
      // id. Route to the thinking handler (does NOT touch streamingMessageId —
      // the 'pending' sentinel / response stream own the turn's busy state).
      if (msg.thinking === true) {
        const thinkingTargetId = (msg.sessionId as string) || get().activeSessionId;
        if (thinkingTargetId && get().sessionStates[thinkingTargetId]) {
          updateSession(thinkingTargetId, (ss) => {
            const out = sharedThinkingStart(msg, get().activeSessionId, ss.messages);
            if (!out.isNewMessage || !out.newMessage) return {};
            return { messages: placeThinkingBubble(filterThinking(ss.messages), out.newMessage, out.precedes) };
          });
        }
        break;
      }
      const targetId = (msg.sessionId as string) || get().activeSessionId;
      if (targetId && get().sessionStates[targetId]) {
        updateSession(targetId, (ss) => {
          const out = sharedStreamStart(msg, get().activeSessionId, ss.messages);
          if (out.remap) {
            _ctx.deltaIdRemaps.set(out.remap.from, out.remap.to);
          }
          if (!out.isNewMessage) {
            // Reuse existing response message (reconnect replay dedup). #6302 —
            // the 'pending' sentinel has now been adopted by a real stream id, so
            // null the faked-fresh-turn owner to keep the invariant (owner is
            // non-null only while streamingMessageId === 'pending').
            return { streamingMessageId: out.streamingMessageId, pendingClientMessageId: null };
          }
          // #5938 — insert the new assistant message BEFORE any trailing queued
          // follow-up bubbles. A message queued during the pending window (before
          // this stream_start) was appended at the end; without this it would sit
          // ABOVE the response it precedes (wrong chronology) and stay there after
          // flush. Queue-aware only: with no queued bubbles the index is the array
          // end, so the result is byte-identical to the plain append.
          const base = filterThinking(ss.messages);
          const queuedIdSet = new Set(
            (ss.queuedMessages ?? [])
              .map((q) => q.clientMessageId)
              .filter((id): id is string => !!id),
          );
          let insertAt = base.length;
          while (insertAt > 0 && queuedIdSet.has(base[insertAt - 1].id)) insertAt--;
          return {
            streamingMessageId: out.streamingMessageId,
            // #6302 — real id adopts the turn; clear the faked-fresh-turn owner.
            pendingClientMessageId: null,
            messages: [...base.slice(0, insertAt), out.newMessage!, ...base.slice(insertAt)],
          };
        });
      }
      break;
    }

    case 'stream_delta': {
      // #6756 — a thinking stream_delta accumulates reasoning content onto the
      // thinking bubble (lazy-created if its stream_start was missed).
      if (msg.thinking === true) {
        const payload = sharedThinkingDelta(msg, get().activeSessionId);
        if (payload) {
          const thinkingTargetId = payload.sessionId;
          if (thinkingTargetId && get().sessionStates[thinkingTargetId]) {
            updateSession(thinkingTargetId, (ss) => {
              const next = payload.applyTo(ss.messages);
              return next === ss.messages ? {} : { messages: next };
            });
          }
        }
        break;
      }
      // #5515 (epic #5514): record the server-stamped serverTs and the local
      // recv time of the OLDEST un-rendered delta for this messageId, so
      // flushPendingDeltas can measure token-to-render. First-write-wins until
      // the next flush clears it (mirrors the server's per-flush emit stamp).
      if (typeof msg.messageId === 'string') {
        const sTs = typeof msg.serverTs === 'number' ? msg.serverTs : null;
        if (sTs !== null && !_ctx.deltaServerTs.has(msg.messageId)) {
          _ctx.deltaServerTs.set(msg.messageId, { serverTs: sTs, recvAt: Date.now() });
        }
      }
      // #4981 — thin wrapper over `sharedStreamDelta`. The platform-neutral
      // hot path (post-permission split, single-hop defensive remap, post-tool
      // continuation split with the #4999/#5014 sentence gate and #4975
      // mid-word peel, buffered append + 100ms flush) lives in store-core.
      // The app has no terminal-data write and no flat-
      // `messages` fallback (it only operates on `sessionStates`), so those
      // context hooks are no-ops / session-only here.
      sharedStreamDelta(msg, {
        activeSessionId: get().activeSessionId,
        pendingDeltas: _ctx.deltaFlusher.pendingDeltas,
        deltaIdRemaps: _ctx.deltaIdRemaps,
        postPermissionSplits: _ctx.postPermissionSplits,

        getSessionMessages: (sessionId) =>
          sessionId && get().sessionStates[sessionId]
            ? get().sessionStates[sessionId].messages
            : null,
        // The app has no flat-messages fallback in this handler; an empty
        // array keeps the shared fn's flat branches inert.
        getFlatMessages: () => [],

        // No terminal view on the app side.
        appendTerminalDelta: () => {},
        // #4297 / #6630: claude-tui opens its response stream at the START of a
        // turn and delivers the text in one burst at the end, so the empty slot
        // sits above every tool the turn ran. Move it to the end on its first
        // delta, as the dashboard does -- otherwise the wrap-up reads ABOVE the
        // tools it summarises here, while a session switch or reload (which
        // records the response when the stream ends) puts it below them. The
        // shared helper gates on an empty response, so a replayed response is
        // never shifted. Session-backed targets only (no flat fallback).
        reorderEmptyResponseSlot: (deltaId, capturedSessionId) => {
          if (!capturedSessionId || !get().sessionStates[capturedSessionId]) return;
          const moved = moveEmptyResponseSlotToEnd(get().sessionStates[capturedSessionId].messages, deltaId);
          if (moved) updateSession(capturedSessionId, () => ({ messages: moved }));
        },

        // Append a fresh response slot + set streamingMessageId. Resolve the
        // effective session the way the app originally did: prefer the passed
        // target when it has state, else fall back to the active session
        // (matches the permission-split `effectiveSplitId` / defensive-suffix
        // `effectiveDeltaId` resolution). Only writes when a session-backed
        // target exists — the app has no flat fallback.
        appendResponseSlot: (targetSessionId, slot, opts) => {
          const eff = (targetSessionId && get().sessionStates[targetSessionId])
            ? targetSessionId
            : get().activeSessionId;
          if (!eff || !get().sessionStates[eff]) return;
          if (opts?.onlyIfAbsent
              && get().sessionStates[eff].messages.some((m) => m.id === slot.id)) {
            return;
          }
          updateSession(eff, (ss) => ({
            streamingMessageId: slot.id,
            messages: [...ss.messages, slot],
          }));
        },

        // Peel `count` trailing chars off the flushed content of the response
        // slot at `deltaId`. Session-only (the cont-split only fires for the
        // app when session state backs the resolved messages).
        peelSlotContent: (targetSessionId, deltaId, count) => {
          if (!targetSessionId || !get().sessionStates[targetSessionId]) return;
          updateSession(targetSessionId, (ss) => ({
            messages: ss.messages.map((m) =>
              m.id === deltaId && m.type === 'response'
                ? { ...m, content: m.content.slice(0, m.content.length - count) }
                : m
            ),
          }));
        },

        // #5556 — arm the shared coalescing window (adaptive interval; was a
        // fixed 100ms). Memoized bubbles (step 1) make the tighter flush cheap:
        // only the tail re-renders. First-arm-wins inside the flusher.
        scheduleFlush: () => {
          _ctx.deltaFlusher.schedule();
        },
      });
      break;
    }

    case 'stream_end':
      // #6756 — a thinking stream_end finalises the reasoning bubble's label
      // ("Thinking…" → "Thought") without touching the response stream state.
      if (msg.thinking === true) {
        const payload = sharedThinkingEnd(msg, get().activeSessionId);
        const thinkingTargetId = payload.sessionId;
        if (thinkingTargetId && get().sessionStates[thinkingTargetId]) {
          updateSession(thinkingTargetId, (ss) => {
            const next = payload.applyTo(ss.messages);
            return next === ss.messages ? {} : { messages: next };
          });
        }
        break;
      }
      // Flush any buffered deltas immediately before clearing streaming state
      _ctx.deltaFlusher.flushNow();
      {
        const out = sharedStreamEnd(msg, get().activeSessionId);
        // Clean up permission boundary split tracking. messageId is null for
        // malformed payloads (non-string msg.messageId) — skip cleanup then.
        if (out.messageId !== null) {
          _ctx.postPermissionSplits.delete(out.messageId);
          _ctx.deltaIdRemaps.delete(out.messageId);
        }
        const targetId = out.sessionId;
        if (targetId && get().sessionStates[targetId]) {
          // Force a new messages array reference so selectors detect the change,
          // even when flushPendingDeltas() was a no-op (timer already flushed).
          // #6756 — turn-boundary backstop: finalise any thinking bubble whose
          // own thinking stream_end was dropped so it can't be stuck on
          // "Thinking…".
          updateSession(targetId, (ss) => ({
            streamingMessageId: null,
            messages: finalizeThinkingStreams([...ss.messages]),
          }));
        } else {
          updateActiveSession((ss) => ({
            streamingMessageId: null,
            messages: finalizeThinkingStreams([...ss.messages]),
          }));
        }
      }
      break;

    case 'tool_start': {
      const targetId = (msg.sessionId as string) || get().activeSessionId;
      // #5555.4 — scope dedup to the appended replay tail during a full rebuild
      // (see the `message` case for rationale).
      const cached = replayDedupCache(targetId, getSessionMessages(targetId));
      // #4512 — dedup against the cached history only when THIS message's
      // session is currently replaying. A per-connection boolean would
      // wrongly suppress live tool_start broadcasts for session B while A
      // is replaying. #7477 — the refcount, not the Set: see
      // `isSessionReplaying`. The #2901 tool dedup is exposed by the overlap
      // window exactly as the `message` one is.
      const toolStartIsReplay = isSessionReplaying(targetId);
      // #5555.3 — advance the cursor for replayed tool_start entries.
      if (toolStartIsReplay) recordHistorySeq(targetId, (msg as { historySeq?: unknown }).historySeq);
      const result = sharedToolStart(
        msg,
        get().activeSessionId,
        toolStartIsReplay,
        cached,
      );
      if (!result.shouldDispatch || !result.chatMessage) {
        // #8455: a replayed start for a card held without its input fills it in.
        const reconcile = result.reconcile;
        if (reconcile && result.sessionId && get().sessionStates[result.sessionId]) {
          updateSession(result.sessionId, (ss) => applyMessageReconcileToSession(ss, reconcile));
        }
        break;
      }
      const toolMsg = result.chatMessage;
      const effectiveId = (result.sessionId && get().sessionStates[result.sessionId])
        ? result.sessionId
        : get().activeSessionId;
      if (effectiveId && get().sessionStates[effectiveId]) {
        updateSession(effectiveId, (ss) => {
          const patch: Partial<SessionState> = {
            messages: [...ss.messages, toolMsg],
          };
          // If the turn opened with a tool (no preamble text → no stream_start),
          // streamingMessageId is still 'pending' from sendInput. The 5-second
          // safety timer in sendInput would clear it, hiding the stop button
          // for the rest of the tool execution. Bump it to the tool bubble's
          // id (already normalized by sharedToolStart — falls back to a
          // synthesized id when msg.messageId is missing) so the timer
          // no-ops; the next stream_start will overwrite with the response id.
          if (ss.streamingMessageId === 'pending') {
            patch.streamingMessageId = toolMsg.id;
            // #6302 — a tool-led turn just adopted the 'pending' sentinel with a
            // real id, so clear the faked-fresh-turn owner (it never queued).
            patch.pendingClientMessageId = null;
          }
          return patch;
        });
      }
      break;
    }

    case 'tool_input_delta': {
      // #4081: accumulate the partialJson chunk onto the matching
      // tool_use bubble's `toolInputPartial`. sharedToolInputDelta
      // validates the wire payload, resolves sessionId, and returns an
      // applyTo that no-ops when the tool_use can't be found (mirrors
      // tool_result below). Permission-pending suppression lives on the
      // server (#4080) — by the time a delta reaches the client the
      // bubble is the live target.
      const result = sharedToolInputDelta(msg, get().activeSessionId);
      if (!result) break;
      const effectiveId = (result.sessionId && get().sessionStates[result.sessionId])
        ? result.sessionId
        : get().activeSessionId;
      if (effectiveId && get().sessionStates[effectiveId]) {
        updateSession(effectiveId, (ss: SessionState) => {
          const updated = result.applyTo(ss.messages);
          if (updated === ss.messages) return {};
          return { messages: updated };
        });
      }
      break;
    }

    case 'tool_result': {
      const result = sharedToolResult(msg, get().activeSessionId);
      if (!result) break;
      const effectiveId = (result.sessionId && get().sessionStates[result.sessionId])
        ? result.sessionId
        : get().activeSessionId;
      if (effectiveId && get().sessionStates[effectiveId]) {
        updateSession(effectiveId, (ss: SessionState) => {
          const updated = result.applyTo(ss.messages);
          if (updated === ss.messages) return {};
          return { messages: updated };
        });
      }
      break;
    }

    case 'result': {
      // History is told by the result itself: `replayed: true` (#8965), or
      // `historySeq`, which appears only on replayed entries (older daemons).
      const replayedResult = msg.replayed === true || typeof msg.historySeq === 'number';
      // #9241: a turn stopped before any reply is not a success to buzz about.
      // #10078/#10399: either interruption signal suppresses the buzz, even
      // when an explicit outcome takes precedence over the flag for notice text.
      if (
        !replayedResult
        && msg.turnOutcome !== 'stopped_before_output'
        && msg.turnOutcome !== 'interrupted'
        && msg.endedByStop !== true
        && msg.interrupted !== true
      ) hapticSuccess();
      // Flush any buffered deltas before clearing streaming state
      _ctx.deltaFlusher.flushNow();
      // Clean up permission boundary split tracking
      _ctx.postPermissionSplits.clear();
      _ctx.deltaIdRemaps.clear();
      const normalized = sharedResultUsage(msg, get().activeSessionId);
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
        // compaction). A result without one keeps the last value rather than
        // blanking the meter.
        ...(normalized.contextOccupancy
          ? { contextOccupancy: normalized.contextOccupancy }
          : {}),
        lastResultCost: normalized.lastResultCost,
        lastResultDuration: normalized.lastResultDuration,
      };
      const targetId = normalized.sessionId;
      // #6627 — reconcile the queue against the result's authoritative queueLength
      // so a stale "Queued" bubble (from a dropped/late message_dequeued) self-heals
      // on this turn boundary. Null when the server sent no queueLength (older).
      const queueReconcile = handleResultQueueReconcile(msg, get().activeSessionId);
      // #10054 — notify when a background session just finished a turn with
      // live activity. The wire ends a turn with stream_end ->
      // session_activity(isBusy: false) -> result -> agent_idle, so neither
      // `streamingMessageId` nor `isIdle` still says "in a turn" here; the
      // live-turn mark does. Only a LIVE result consumes it, so a historical
      // result replayed mid-turn (session switch, reconnect) leaves the current
      // turn's mark for its own result. History is told by the result itself,
      // not the replay window: a live result can interleave with a replay of
      // its own session. `replayed: true` marks history (#8965); `historySeq`
      // appears only on replayed entries, which covers a daemon from before
      // that flag. A turn stopped before any reply completed nothing (#9241,
      // as the haptic above).
      const liveResult = !!targetId && !replayedResult;
      const sawLiveTurn = liveResult && _ctx.liveTurnSessions.delete(targetId);
      // #10061: the text follows how the turn ended (null = raise nothing).
      const noticeText = turnCompletionNoticeText(msg.turnOutcome, msg.interrupted, msg.endedByStop);
      if (targetId && sawLiveTurn && noticeText !== null) {
        pushSessionNotification(targetId, 'completed', noticeText, undefined, { interrupted: isInterruptedResult(msg) });
      }
      {
        const effectiveId = (targetId && get().sessionStates[targetId]) ? targetId : get().activeSessionId;
        if (effectiveId && get().sessionStates[effectiveId]) {
          // Force a new messages array reference so selectors detect the change,
          // even when flushPendingDeltas() was a no-op (timer already flushed).
          updateSession(effectiveId, (ss) => {
            // #6627 — reconcile the queue on the turn boundary so a stale "Queued"
            // bubble (dropped/late message_dequeued) self-heals. Apply only for a
            // LIVE, OWN-session result: skip during replay (stale queueLength) and
            // when effectiveId fell back to the active session (effectiveId !==
            // targetId → the queueLength is from a different session) — matching
            // the dashboard's targetId-scoped gate. Only patch queuedMessages when
            // the reconcile actually trimmed an orphan (referential no-op otherwise
            // → no needless write/rerender every turn).
            const currentQueue = ss.queuedMessages ?? [];
            const reconciledQueue =
              queueReconcile && effectiveId === targetId && !isSessionReplaying(effectiveId)
                ? queueReconcile.applyTo(currentQueue).queuedMessages
                : currentQueue;
            // #10113: a turn that ends with no stream_start leaves no empty placeholder or owner behind.
            // A result that precedes the daemon's acknowledgement of the pending send is the stopped
            // turn's: the faked turn survives it whole, 'pending' stream id included.
            // #10123: a Stop settled by the daemon's 5 s safety timer ends the turn with an `interrupted` result and no
            // `session_stopped`; the held follow-up still flushes into a restarted CLI, so mark it like #10121 does. A stall or
            // watchdog result, a crash and an agent's own cancel end the turn the same way and mark too, which is intended.
            const markedQueue = effectiveId === targetId
              ? (markOwnQueuedOnInterruptedResult(msg, reconciledQueue, ss.inputDeliveries) ?? reconciledQueue)
              : reconciledQueue;
            const keepFake = holdsUnackedFakedTurn(ss);
            const retired = retirePendingPlaceholder(ss);
            return {
              ...resultPatch,
              ...(keepFake ? { streamingMessageId: ss.streamingMessageId } : {}),
              ...(retired?.pendingClientMessageId === null ? { pendingClientMessageId: null } : {}),
              // #6756 — `result` is the guaranteed turn boundary; finalise any
              // thinking bubble whose own stream_end was dropped.
              // #7326 — a turn that was truncated / refused / stopped gets a chip.
              messages: appendTurnOutcomeMarker(finalizeThinkingStreams([...(retired?.messages ?? ss.messages)]), normalized.turnOutcome, replayDedupCache(effectiveId, ss.messages)),
              ...(markedQueue !== currentQueue ? { queuedMessages: markedQueue } : {}),
            };
          });
        }
      }
      break;
    }

    // #5618 — model_changed migrated to the shared store-core dispatch table
    // (runDispatch handles it before this switch). Removed from here.

    // available_models — migrated to the shared dispatch table (#5618 Batch 5a;
    // handled by runDispatch before this switch). Non-array payloads are a no-op
    // that preserves the existing rosters. #7728: the roster lands under the
    // broadcasting provider's key in `modelsByProvider`, the same write the
    // dashboard gets.


    // permission_mode_changed — migrated to the shared dispatch table (#5618;
    // runDispatch). Now uses targetId-direct resolution (Decision A) instead of the
    // app's prior effectiveId-retry; the app's clearPendingPermissionModeRequests is
    // preserved via the _dispatchAdapter hook, and pendingPermissionConfirm is cleared
    // via setState. Behaviour is unchanged in normal operation (sessionStates always
    // holds the target session) — see dispatchPermissionModeChanged for the rationale.

    // confirm_permission_mode — migrated to the shared dispatch table (#5556)


    // available_permission_modes — migrated to the shared dispatch table (#5556)


    // raw — migrated to the shared dispatch table (#6449 slice 1; runDispatch
    // handles it before this switch, via the appendTerminalData adapter hook).

    // terminal_output — migrated to the shared dispatch table (#6449 slice 1).
    // The live-PTY active-session guard (drop a stale frame whose sessionId isn't
    // the active session) now lives in dispatchTerminalOutput, byte-identical.

    case 'claude_ready': {
      const patch = sharedClaudeReady();
      const targetId = resolveSessionId(msg, get().activeSessionId);
      {
        const effectiveId = (targetId && get().sessionStates[targetId]) ? targetId : get().activeSessionId;
        if (effectiveId && get().sessionStates[effectiveId]) {
          updateSession(effectiveId, () => patch);
        }
      }
      // Drain queued messages on reconnect
      const readySocket = get().socket;
      if (readySocket && readySocket.readyState === WebSocket.OPEN) {
        drainMessageQueue(readySocket);
      }
      break;
    }

    // agent_idle — migrated to the shared dispatch table (#5618; handled by
    // runDispatch before this switch). The app has no flat idle fallback (it
    // derives isIdle from the active session), so it omits the
    // applyNoSessionFallback adapter hook — behaviour unchanged.

    // agent_busy — migrated to the shared dispatch table (#5556)


    // agent_spawned / agent_completed / agent_event / background_work_changed /
    // plan_started — migrated to the shared dispatch table (#5556 slice 2)

    // plan_ready — migrated to the shared dispatch table (#5618; runDispatch). The
    // app's plan session-notification rides the optional notifyPlanReady adapter hook.

    // inactivity_warning — migrated to the shared dispatch table (#5556 slice 2)

    // raw_background — migrated to the shared dispatch table (#6449 slice 1).

    case 'permission_request': {
      const permPayload = sharedPermissionRequest(msg);
      // Skip malformed messages with missing/non-string requestId — without
      // this, we'd insert a prompt with `requestId === null` (the handler
      // contract) and the cast on the next line would mask the issue.
      if (!permPayload.requestId) break;
      // Split streaming response at permission boundary (#554). The pure
      // split/remap-resolution core is shared via store-core (#5454); the
      // side effects below keep their original order.
      {
        const permTargetId = permPayload.sessionId || get().activeSessionId;
        const permSs = permTargetId ? get().sessionStates[permTargetId] : null;
        const currentStreamId = permSs ? permSs.streamingMessageId : null;
        const split = resolvePermissionStreamSplit(currentStreamId, _ctx.deltaIdRemaps);
        if (split) {
          _ctx.deltaFlusher.flushNow();
          _ctx.postPermissionSplits.add(split.serverStreamId);
          const clearTarget = permTargetId || get().activeSessionId;
          if (clearTarget && get().sessionStates[clearTarget]) {
            updateSession(clearTarget, () => ({ streamingMessageId: null }));
          }
        }
      }
      const permRequestId = permPayload.requestId;
      // #3072: only expose "Allow for Session" when the active session's
      // provider supports session-scoped permission rules. Without this gate,
      // tapping the option on codex/gemini/claude-cli sessions hits a server
      // "not supported" error.
      const permTargetId = permPayload.sessionId || get().activeSessionId;
      // #5693 containment: a permission MAPPED to a session must surface in THAT
      // session's transcript, never whatever tab is focused. If the owning
      // session isn't loaded on this client yet, create its empty state — which
      // is tab-invisible (tabs come from `sessions`, not `sessionStates`) — so
      // the prompt routes home instead of being dropped or injected into the
      // active session. Unmapped prompts (no wire sessionId) intentionally stay
      // in the active session (still answerable, not mislabeled — originSessionId
      // stays undefined).
      const ownerSessionId = permPayload.sessionId;
      if (ownerSessionId && !get().sessionStates[ownerSessionId]) {
        set((state) => ({
          sessionStates: { ...state.sessionStates, [ownerSessionId]: createEmptySessionState() },
        }));
      }
      const permSession = permTargetId
        ? get().sessions.find((s) => s.sessionId === permTargetId)
        : null;
      const permProvider = permSession?.provider ?? null;
      const providerSupportsRules =
        !!permProvider &&
        get().availableProviders.find((p) => p.name === permProvider)?.capabilities?.sessionRules === true;
      const newOptions = [
        { label: 'Allow', value: 'allow' },
        { label: 'Deny', value: 'deny' },
        ...(providerSupportsRules ? [{ label: 'Allow for Session', value: 'allowSession' }] : []),
        // #6771 — "Always allow (project)" persists a durable per-project rule
        // (server-side), gated on the same session-rule provider support.
        ...(providerSupportsRules ? [{ label: 'Always allow (project)', value: 'allowAlways' }] : []),
      ];
      const newExpiresAt = permPayload.remainingMs !== null ? Date.now() + permPayload.remainingMs : undefined;

      const targetMessages = getSessionMessages(permTargetId);
      const existingIdx = targetMessages.findIndex(
        (m) => m.requestId === permRequestId && m.type === 'prompt'
      );
      // #8348: a durable outcome record for this requestId means the prompt is
      // OVER (the server only records one once it has ended), so a request frame
      // for it is stale and must not turn the record back into a pending card —
      // or raise a notification for a prompt nobody can answer.
      if (existingIdx !== -1 && targetMessages[existingIdx]?.permissionOutcome) break;

      if (existingIdx !== -1) {
        const updater = (ss: { messages: ChatMessage[] }) => ({
          messages: ss.messages.map((m) =>
            m.requestId === permRequestId && m.type === 'prompt'
              ? reviveHeldPrompt(m, { answered: undefined, options: newOptions, expiresAt: newExpiresAt, floored: permPayload.floored ?? undefined, ...(permPayload.toolUseId ? { permissionToolUseId: permPayload.toolUseId } : {}) })
              : m
          ),
        });
        {
          const effectiveId = (permTargetId && get().sessionStates[permTargetId]) ? permTargetId : get().activeSessionId;
          if (effectiveId && get().sessionStates[effectiveId]) {
            updateSession(effectiveId, updater);
          }
        }
      } else {
        const permMsg: ChatMessage = {
          id: nextMessageId('perm'),
          type: 'prompt',
          // Render only the tool name when description is missing; otherwise
          // combine `"<tool>: <description>"`. Falls back to a generic label
          // when neither is available. Fixes the "Tool: undefined" string
          // that the prior `${tool}: ${description}` template produced (#3122).
          content: permPayload.tool
            ? (permPayload.description
                ? `${permPayload.tool}: ${permPayload.description}`
                : permPayload.tool)
            : (permPayload.description || 'Permission required'),
          tool: permPayload.tool ?? undefined,
          requestId: permRequestId,
          toolInput: permPayload.input ?? undefined,
          // #8357: pairs an AskUserQuestion permission with its question card.
          permissionToolUseId: permPayload.toolUseId ?? undefined,
          options: newOptions,
          expiresAt: newExpiresAt,
          timestamp: Date.now(),
          // #5667 — record the OWNING session (the wire sessionId) so the
          // prompt can be labelled. Not `permTargetId`: that falls back to the
          // active session for unmapped/legacy requests and would mislabel them.
          // Undefined when the request maps to no session.
          originSessionId: permPayload.sessionId ?? undefined,
          // #7974 — the permission floor's verdict (#7971); only `true` renders a marker.
          floored: permPayload.floored ?? undefined,
        };
        {
          const effectiveId = (permTargetId && get().sessionStates[permTargetId]) ? permTargetId : get().activeSessionId;
          if (effectiveId && get().sessionStates[effectiveId]) {
            updateSession(effectiveId, (ss) => ({
              messages: [...ss.messages, permMsg],
            }));
          }
        }
      }
      if (permTargetId) {
        const toolName = permPayload.tool ?? undefined;
        const toolDesc = toolName ?? 'Permission needed';
        const toolDescription = permPayload.description ?? undefined;
        const inputPreview = permPayload.input
          ? truncateInput(permPayload.input)
          : undefined;
        pushSessionNotification(permTargetId, 'permission', toolDesc, permRequestId, {
          tool: toolName,
          description: toolDescription,
          inputPreview,
        });
      }
      break;
    }

    case 'permission_resolved': {
      // Another client resolved this permission — dismiss the prompt on this client.
      // The permission_request may have been stored in ANY session state (whichever tab
      // was active when it arrived), so search all session states for the matching requestId.
      const resolved = sharedPermissionResolved(msg);
      const { requestId: resolvedRequestId } = resolved;
      // #8470: the question variant. Only a SUPERSEDED question is announced
      // (nobody answered it, so no round-trip will dismiss its card).
      if (!resolvedRequestId && resolved.toolUseId && resolved.reason === QUESTION_SUPERSEDED_REASON) {
        endQuestionCard(resolved.toolUseId, 'superseded', get);
        break;
      }
      // #9582: a question answered (on this device or another). Every client
      // watching the session marks its card answered with the answer that landed.
      if (!resolvedRequestId && resolved.toolUseId && resolved.reason === QUESTION_ANSWERED_REASON) {
        const hit = answerQuestionInSessions(
          get().sessionStates, resolved.toolUseId, resolved, Date.now(),
          typeof msg.sessionId === 'string' ? msg.sessionId : null,
        );
        if (hit) updateSession(hit.sessionId, () => ({ messages: hit.messages }));
        break;
      }
      if (resolvedRequestId) {
        // #8374: a prompt Stop cancelled becomes a `stopped` record, not an
        // answered deny. Shared with the dashboard, so the two cannot disagree.
        const updater = (ss: { messages: ChatMessage[] }) => ({
          messages: ss.messages.map((m) =>
            m.requestId === resolvedRequestId && m.type === 'prompt'
              ? applyPermissionResolved(m, resolved, Date.now())
              : m
          ),
        });
        // Search all session states for the permission prompt
        const states = get().sessionStates;
        for (const sid of Object.keys(states)) {
          if (states[sid]?.messages.some((m) => m.requestId === resolvedRequestId)) {
            updateSession(sid, updater);
            break;
          }
        }
        // Auto-dismiss matching notification banner
        set((s) => ({
          sessionNotifications: (s.sessionNotifications ?? []).filter(
            (n) => n.requestId !== resolvedRequestId
          ),
        }));
        // #6559 — prune the pulled pre-write-diff input for this now-resolved
        // prompt. permissionInputs is append-only otherwise and grows unbounded
        // over a long session. Guard the copy-delete so a prompt that never
        // pulled input (the common case) doesn't churn a new object.
        set((s) => {
          if (!s.permissionInputs || !Object.prototype.hasOwnProperty.call(s.permissionInputs, resolvedRequestId)) return {};
          const next = { ...s.permissionInputs };
          delete next[resolvedRequestId];
          return { permissionInputs: next };
        });
      }
      break;
    }

    case 'permission_expired': {
      const { requestId: expiredRequestId, systemMessage: expiredSystemMsg } =
        sharedPermissionExpired(msg);
      if (expiredRequestId) {
        // #7380 — the #2833 race, which #7375 made routine. `permission_expired`
        // no longer fires only on the five-minute timeout: it now fires whenever
        // a claude-cli turn dies (mode switch, model switch, Stop, crash). So the
        // window between "user taps Allow" and "server expires the prompt" is hit
        // often, and on a phone over a cellular tunnel it is wide.
        //
        // Without this gate the app appended "(Expired — this permission was
        // already handled or timed out)" to a prompt the user DID answer
        // successfully, and gave no sign their tap had landed.
        //
        // The signal is the prompt's own `answered` decision token (#6222/#6223),
        // set synchronously by `markPromptAnsweredByRequestId` the moment
        // `sendPermissionResponse` puts the frame on the wire — so it is always
        // present before any server reply can arrive.
        //
        // #7388: the scan itself now lives in store-core and the DASHBOARD calls
        // the same function, so this question has one implementation rather than
        // two that happened to agree. See `isPermissionRequestAnswered` for why
        // it is `isPermissionDecision` and not a defined-check (the
        // `history_replay_end` '(resolved)' placeholder), and why it walks every
        // session (the push-notification path answers background prompts).
        //
        // No third argument: the app has no flat message list — `addMessage`
        // writes into the ACTIVE session (connection.ts), so sessionStates is
        // the whole universe here. The dashboard, which does have one and stamps
        // `answered` into it, passes it.
        const alreadyAnswered = isPermissionRequestAnswered(get().sessionStates, expiredRequestId);
        // #8374: a record that already ENDED without a user decision (`stopped`,
        // `expired`) is as immune to a late expiry as an answered one, but must not
        // be told "your response was already recorded" -- none was. A Stop that
        // beat a stale Allow from another device is exactly this race.
        const alreadyEnded = !alreadyAnswered && hasPermissionOutcomeRecord(get().sessionStates, expiredRequestId);
        if (alreadyEnded) {
          // Nothing to decorate and nothing to say; the shared tail below still
          // drains the banner and the pulled input.
        } else if (!alreadyAnswered) {
          console.warn(`[ws] Permission ${expiredRequestId} expired: ${msg.message}`);
          const expTargetId = (msg.sessionId as string) || get().activeSessionId;
          if (expTargetId && get().sessionStates[expTargetId]) {
            updateSession(expTargetId, (ss) => ({
              messages: ss.messages.map((m) =>
                m.requestId === expiredRequestId && m.type === 'prompt'
                  ? {
                      ...m,
                      content: `${m.content}\n${expiredSystemMsg.content}`,
                      options: undefined,
                      // #7335's mobile half, which that issue fixed only on the
                      // dashboard. `expiresAt` is what actually retires a prompt:
                      // `isLivePermissionPrompt` requires `expiresAt > now`, and
                      // clearing `options` does not touch it. So an expired prompt
                      // went on counting as pending for the rest of its five
                      // minutes — SessionPicker's badge and usePermissionAnnouncer
                      // both key on that predicate.
                      //
                      // Stamped to NOW rather than 0 for the dashboard's reason:
                      // a falsy `expiresAt` makes the predicate give up entirely,
                      // erasing the record of a tool call nobody answered (#7353).
                      // `answered` is deliberately NOT set — it is a DECISION token
                      // and no decision was made.
                      expiresAt: Date.now(),
                    }
                  : m
              ),
            }));
          }
        } else {
          // Reassure rather than swallow. The dashboard raises an info toast
          // (#2839); the app has no toast mechanism by design (#4878/#4879) and
          // says it in the transcript instead — same words, from the shared
          // constant, because "the same reassurance" is only a fact if there is
          // one string.
          const noticeMsg: ChatMessage = {
            id: nextMessageId('system'),
            type: 'system',
            content: PERMISSION_ALREADY_ANSWERED_NOTICE,
            timestamp: Date.now(),
          };
          const noticeTargetId = (msg.sessionId as string) || get().activeSessionId;
          if (noticeTargetId && get().sessionStates[noticeTargetId]) {
            updateSession(noticeTargetId, (ss) => {
              // One turn death expires EVERY permission it was holding, so these
              // arrive in a burst and the notice is generic — N identical lines
              // says nothing the first one did not. The old in-place mutation
              // could not stack this way; appending can, so collapse a repeat.
              const last = ss.messages[ss.messages.length - 1];
              if (last?.type === 'system' && last.content === PERMISSION_ALREADY_ANSWERED_NOTICE) {
                return {};
              }
              return { messages: [...ss.messages, noticeMsg] };
            });
          } else {
            get().addMessage(noticeMsg);
          }
        }
        // Both branches drain the banner and the pulled input: the request is
        // over either way, so the row must not sit there offering buttons.
        // Auto-dismiss matching notification banner
        set((s) => ({
          sessionNotifications: (s.sessionNotifications ?? []).filter(
            (n) => n.requestId !== expiredRequestId
          ),
        }));
        // #6559 — prune the pulled input for an expired prompt too.
        set((s) => {
          if (!s.permissionInputs || !Object.prototype.hasOwnProperty.call(s.permissionInputs, expiredRequestId)) return {};
          const next = { ...s.permissionInputs };
          delete next[expiredRequestId];
          return { permissionInputs: next };
        });
      }
      break;
    }

    case 'permission_timeout': {
      const { requestId: timeoutRequestId, systemMessage: timeoutSystemMsg } =
        sharedPermissionTimeout(msg);
      // Mark matching prompt as timed-out — scan all session states (the prompt may have
      // been stored in any session, mirroring the permission_resolved all-sessions search)
      if (timeoutRequestId) {
        const timeoutUpdater = (ss: { messages: ChatMessage[] }) => ({
          messages: ss.messages.map((m) =>
            m.requestId === timeoutRequestId && m.type === 'prompt'
              ? { ...m, content: `${m.content}\n(Auto-denied — permission timed out)`, options: undefined }
              : m
          ),
        });
        const allStates = get().sessionStates;
        for (const sid of Object.keys(allStates)) {
          if (allStates[sid]?.messages.some((m) => m.requestId === timeoutRequestId)) {
            updateSession(sid, timeoutUpdater);
            break;
          }
        }
        // Auto-dismiss matching notification banner from both stores
        set((s) => ({
          sessionNotifications: (s.sessionNotifications ?? []).filter(
            (n) => n.requestId !== timeoutRequestId
          ),
        }));
        const notifState = useNotificationStore.getState();
        notifState.sessionNotifications
          .filter((n) => n.requestId === timeoutRequestId)
          .forEach((n) => notifState.dismissSessionNotification(n.id));
        // #6559 — prune the pulled input for a timed-out prompt too.
        set((s) => {
          if (!s.permissionInputs || !Object.prototype.hasOwnProperty.call(s.permissionInputs, timeoutRequestId)) return {};
          const next = { ...s.permissionInputs };
          delete next[timeoutRequestId];
          return { permissionInputs: next };
        });
      }
      // Show a dismissible server error banner so users know the permission was auto-denied
      // (system message text comes from the shared handler so wording stays in sync)
      const timeoutError: ServerError = {
        id: nextMessageId('permission_timeout'),
        category: 'permission',
        message: timeoutSystemMsg.content,
        recoverable: true,
        timestamp: Date.now(),
      };
      set((state: ConnectionState) => ({
        serverErrors: [...state.serverErrors, timeoutError].slice(-10),
      }));
      useNotificationStore.getState().addServerError(timeoutError);
      break;
    }

    // permission_rules_updated — migrated to the shared dispatch table (#5556)


    // user_question — migrated to the shared dispatch table (#5618)

    case 'server_status': {
      // Ignore structured startup phase events (phase field) — only the dashboard uses these
      if (typeof msg.phase === 'string') break;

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

    // #6861 — `#`-prefix quick-append ack. Append a system confirmation (or the
    // error) to the active session transcript, naming the file it landed in.
    // Byte-identical wording with the dashboard via formatMemoryAppendNotice.
    case 'append_memory_result': {
      const noticeMsg: ChatMessage = {
        id: nextMessageId('memory'),
        type: 'system',
        content: formatMemoryAppendNotice(sharedAppendMemoryResult(msg)),
        timestamp: Date.now(),
      };
      const activeMemId = get().activeSessionId;
      if (activeMemId && get().sessionStates[activeMemId]) {
        updateActiveSession((ss) => ({ messages: [...ss.messages, noticeMsg] }));
      } else {
        get().addMessage(noticeMsg);
      }
      break;
    }

    // rate_limited (#6334) — migrated to the shared dispatch table (#5618;
    // runDispatch). Byte-identical active-session notice; no per-client hook.

    // server_shutdown — migrated to the shared dispatch table (#5618; runDispatch).
    // The app's setShutdown notification rides the optional applyShutdownNotification hook.

    // --- Multi-client awareness ---

    case 'client_joined': {
      const joined = sharedClientJoined(msg, get().connectedClients);
      if (!joined) break;
      useMultiClientStore.getState().addClient(joined.client);
      set({ connectedClients: joined.roster });
      const deviceLabel = joined.client.deviceName || 'A device';
      const joinMsg: ChatMessage = {
        id: nextMessageId('client'),
        type: 'system',
        content: `${deviceLabel} connected`,
        timestamp: Date.now(),
      };
      const joinActiveId = get().activeSessionId;
      if (joinActiveId && get().sessionStates[joinActiveId]) {
        updateActiveSession((ss) => ({
          messages: [...ss.messages, joinMsg],
        }));
      } else {
        get().addMessage(joinMsg);
      }
      break;
    }

    case 'client_left': {
      const left = sharedClientLeft(msg, get().connectedClients);
      if (!left) break;
      // Keep the multi-client side store in sync (its removeClient also returns
      // the departing entry, but we trust the shared handler's lookup).
      useMultiClientStore.getState().removeClient(left.clientId);
      set({ connectedClients: left.roster });
      const leftLabel = left.departingClient?.deviceName || 'A device';
      const leftMsg: ChatMessage = {
        id: nextMessageId('client'),
        type: 'system',
        content: `${leftLabel} disconnected`,
        timestamp: Date.now(),
      };
      const leftActiveId = get().activeSessionId;
      if (leftActiveId && get().sessionStates[leftActiveId]) {
        updateActiveSession((ss) => ({
          messages: [...ss.messages, leftMsg],
        }));
      } else {
        get().addMessage(leftMsg);
      }
      break;
    }

    // primary_changed / session_role / client_focus_changed — migrated to the
    // shared dispatch table (#5618 Batch 4; handled by runDispatch before this
    // switch). The app's multi-client presence state (useMultiClientStore) is
    // reached through the getMyClientId / getFollowMode / switchSession /
    // setPrimaryClientId adapter hooks, so the three cases are now fully shared.

    // directory_listing / file_listing / file_content / write_file_result /
    // diff_result / git_status_result / git_branches_result / git_stage_result /
    // git_unstage_result / git_commit_result — migrated to the shared dispatch
    // table (#5556 slice 3 / #5653). Each was the same `getCallback(name) →
    // shared*(msg) → cb(payload)` wrapper; the table now parses and invokes the
    // imperative callback via `_dispatchAdapter.getCallback`.

    // slash_commands / agent_list / provider_list — migrated to the shared
    // dispatch table (#5618 Batch 2; handled by runDispatch before this switch).
    // The app's secondary-conversation-store mirror (slash/agents) and
    // mapProviderList tightening now ride on the `syncSecondaryInventory` /
    // `mapProviderList` adapter hooks (auth_bootstrap, which folds the same lists
    // into one connect-time frame, was migrated in #5618 Batch 5b — see below).

    // auth_bootstrap / tunnel_url_changed — migrated to the shared dispatch table
    // (#5618 Batch 5b; handled by runDispatch before this switch). auth_bootstrap
    // reuses the Batch 2 mapProviderList + syncSecondaryInventory hooks and the
    // new applyRotatedTunnelUrl hook (session-scope guard preserved);
    // tunnel_url_changed's apply rides on applyRotatedTunnelUrl alone.

    // session_restore_failed / session_persist_failed — migrated to the shared
    // dispatch table (#5618 Batch 3; handled by runDispatch before this switch).
    // Both surface a recoverable error via the `addServerError` adapter hook (the
    // app builds the structured ServerError + ring + notification-store mirror);
    // the shared handlers own the message construction + console.warn.

    // checkpoint_created / checkpoint_list — migrated to the shared dispatch
    // table (#5618 Batch 6; handled by runDispatch before this switch). The
    // app's secondary conversation-store mirror (addCheckpoint / setCheckpoints)
    // now rides on the `syncSecondaryCheckpoints` adapter hook below; the
    // dashboard omits that hook (no secondary checkpoint store).

    // checkpoint_restored — migrated to the shared dispatch table (#5618; runDispatch).
    // The auto-switch (with the app's no-notify/no-haptic opts) rides the required
    // switchToRestoredSession adapter hook.

    // mcp_servers — migrated to the shared dispatch table (#5556 slice 2)

    // cost_update — migrated to the shared dispatch table (#5618 Batch 5a;
    // handled by runDispatch before this switch). The shared per-session
    // sessionCost patch runs in the table; the app's flat totalCost/costBudget +
    // useCostStore dual-write ride on the `setCostUpdate` adapter hook.

    // session_usage / session_cost_threshold_crossed — migrated to the shared
    // dispatch table (#5556 slice 2)

    // budget_warning — migrated to the shared dispatch table (#5618; runDispatch).
    // The alert rides the new adapter.alert primitive; routing is byte-identical.

    case 'budget_exceeded': {
      const { exceededMessage, systemMessage } = sharedBudgetExceeded(msg);
      const targetId = resolveSessionId(msg, get().activeSessionId);
      // Show alert with "Resume" option to override the pause
      Alert.alert('Budget Exceeded', `${exceededMessage}\n\nNew messages are paused.`, [
        { text: 'OK', style: 'cancel' },
        {
          text: 'Resume',
          onPress: () => {
            const socket = get().socket;
            if (socket && targetId) {
              wsSend(socket, { type: 'resume_budget', sessionId: targetId });
            }
          },
        },
      ]);
      if (targetId && get().sessionStates[targetId]) {
        updateSession(targetId, (ss) => ({
          messages: [...ss.messages, systemMessage],
        }));
      } else {
        get().addMessage(systemMessage);
      }
      break;
    }

    // budget_resumed — migrated to the shared dispatch table (#5556)


    // dev_preview / dev_preview_stopped — migrated to the shared dispatch
    // table (#5556 slice 2)

    // -- Web tasks (Claude Code Web) --

    // web_feature_status — migrated to the shared dispatch table (#5556 slice 2)

    // web_task_created / web_task_updated — migrated to the shared dispatch
    // table (#5556 slice 4). Both were the byte-identical `sharedWebTaskUpsert`
    // → filter-and-append upsert; the table now runs it via
    // `_dispatchAdapter.updateState` (functional flat-state update).

    case 'web_task_error': {
      const {
        taskId: errTaskId,
        errorMessage,
        chatMessageContent,
        code,
        boundSessionName,
      } = sharedWebTaskError(msg);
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
      // For bound-session mismatches, surface the same actionable Alert used
      // by session_error (#2944). When boundSessionName is present the user
      // needs to know why the action was rejected and how to fix it. We
      // short-circuit BEFORE building the ChatMessage so no message id /
      // timestamp is allocated for an event that won't be dispatched.
      if (code === 'SESSION_TOKEN_MISMATCH' && boundSessionName) {
        showBoundSessionMismatchAlert(
          `This device is paired to session "${boundSessionName}" and can only perform web tasks in that session. To use other sessions, disconnect and scan a fresh QR code from the desktop.`,
        );
        break;
      }
      // Otherwise show the error as a system message in chat. Build the
      // ChatMessage here so its id + timestamp are allocated after the task
      // state update above.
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

    // web_task_list — migrated to the shared dispatch table (#5556 slice 2)

    // conversations_list — migrated to the shared dispatch table (#5618; runDispatch).
    // The app's error-clear + useConversationStore mirror ride the optional
    // applyConversationsListExtras adapter hook.

    // search_results — migrated to the shared dispatch table (#5618; runDispatch).
    // The staleness gate reads searchQuery via getSearchQuery; the app's searchError
    // clear + useConversationStore mirror ride the optional applySearchResultsExtras hook.

    // notification_prefs — migrated to the shared dispatch table (#5556 slice
    // 2). The app previously hand-maintained a byte-identical inline Zod parse
    // (same ServerNotificationPrefsSchema + bypassCategories spread); it now
    // routes through the shared handleNotificationPrefs like the dashboard.

    case 'server_error': {
      const { serverError, chatMessage: errorMsg } = sharedServerError(msg);
      set((state: ConnectionState) => ({
        serverErrors: [...state.serverErrors, serverError].slice(-10),
      }));
      useNotificationStore.getState().addServerError(serverError);
      // #3141: scoped routing for session-tagged server errors. Mirrors the
      // dashboard's handler. Order: explicit `serverError.sessionId` →
      // active session → notification-only fallback.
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
            // #6302 — clearing the stream tears down any faked-fresh turn; drop its
            // owner so a stale id can't linger past the 'pending' window.
            pendingClientMessageId: null,
          }));
        } else {
          updateSession(errTargetId, (ss) => ({
            messages: [...ss.messages, errorMsg],
          }));
        }
      } else {
        // No session context on app — the error is already surfaced via
        // `useNotificationStore.addServerError` and the unrecoverable Alert
        // below. App's ConnectionState has no top-level `messages` array
        // to fall back to (unlike the dashboard).
      }
      if (!serverError.recoverable) {
        Alert.alert('Server Error', serverError.message);
      }
      break;
    }

    case 'push_token_error': {
      const rawPushError = typeof msg.message === 'string' ? stripAnsi(msg.message as string) : '';
      const errMessage = rawPushError.trim().length > 0 ? rawPushError.trim() : 'Push token registration failed';
      console.warn('[push] Push token error from server:', errMessage);
      break;
    }

    case 'token_rotated': {
      // Token parse shared via store-core (#5454); persistence/re-auth side
      // effects stay platform-specific.
      const { token: newToken } = sharedTokenRotated(msg);
      if (!credentialSettlements.get(ctx)?.isSettled) break;
      if (newToken) {
        // Server sent the new token — update stored credentials seamlessly.
        // #5518: a token change invalidates any prior LAN verification (it was
        // earned by the old credential), so persistVerifiedConnection clears it.
        console.log('[ws] Server token rotated — updating stored token');
        applySettledCredential(ctx, credentialSettlements.get(ctx)?.rotate(newToken) ?? null, true);
      } else {
        // Legacy: server didn't include new token — disconnect and prompt re-auth
        console.log('[ws] Server token rotated — re-authentication required');
        // #9600: the rotated-away token is dead; a failed wipe must not leave it dialable.
        const rotatedAway = useConnectionLifecycleStore.getState().savedConnection?.token;
        if (rotatedAway) forgetRejectedToken(get, rotatedAway);
        else void get().clearSavedConnection().catch(() => {});
        get().disconnect();
        setTimeout(() => {
          Alert.alert(
            'Token Rotated',
            'The server API token has been rotated. Please re-scan the QR code or re-enter the new token to reconnect.',
            [{ text: 'OK' }],
          );
        }, 100);
      }
      break;
    }

    case 'session_warning': {
      const { sessionId: warnSessionId, sessionName, remainingMs } = sharedSessionWarning(msg);

      // Set timeout warning state for the banner UI
      const warningData = {
        sessionId: warnSessionId || '',
        sessionName,
        remainingMs,
        receivedAt: Date.now(),
      };
      set({ timeoutWarning: warningData });
      useNotificationStore.getState().setTimeoutWarning(warningData);
      break;
    }

    case 'session_timeout': {
      const { sessionId: timeoutSessionId, name } = sharedSessionTimeout(msg);
      Alert.alert('Session Closed', `Session "${name}" was closed due to inactivity.`);
      if (timeoutSessionId) {
        // Clean up sessionStates entry for the destroyed session (#816)
        _ctx.liveTurnSessions.delete(timeoutSessionId);
        const { sessionStates, sessions } = get();
        const newStates = { ...sessionStates };
        delete newStates[timeoutSessionId];
        const newSessions = sessions.filter((s) => s.sessionId !== timeoutSessionId);
        const patch: Partial<ConnectionState> = { sessionStates: newStates, sessions: newSessions };
        // If the timed-out session was active, switch to next available
        if (get().activeSessionId === timeoutSessionId) {
          const remaining = Object.keys(newStates);
          patch.activeSessionId = remaining.length > 0 ? remaining[0] : null;
        }
        set(patch);
        // Garbage-collect persisted messages for the deleted session (#797)
        void clearPersistedSession(timeoutSessionId);
        // #7456 — same for the store-core replay window / live-arrival ledger.
        dropReplaySessionState(timeoutSessionId);
      }
      break;
    }

    case 'folder_trust_state': {
      // Whether this session folder's project settings are loaded. The daemon is the
      // authority; the entry is display state, replaced wholesale on every frame.
      // A frame for a session this client does not know is dropped: the entry lives
      // on the session, and keeping one for an id with no session would leak it past
      // the session's removal. The daemon re-sends the frame on ready, subscribe and
      // switch, so a session that appears later gets its entry then.
      const parsed = folderTrustEntryFromFrame(msg as unknown as Parameters<typeof folderTrustEntryFromFrame>[0]);
      if (!parsed) break;
      // A note about this session's state ends when a later frame changes its status or `via`.
      updateSession(parsed.sessionId, (ss) => ({
        folderTrust: parsed.entry,
        ...(ss.folderTrustNotice ? { folderTrustNotice: folderTrustNoticeAfterFrame(ss.folderTrustNotice, parsed.entry) } : {}),
      }));
      break;
    }

    case 'folder_trust_result': {
      // Settles the in-flight marker on EVERY reply (a failure included, or the
      // buttons would stay disabled); a failure keeps its reason for the dialog and
      // a success clears the last one. Matched by `requestId`, so a reply never
      // settles a newer request of the same session; a reply without one falls back
      // to the session it names.
      const reply = msg as unknown as { requestId?: string; sessionId?: string; ok?: boolean; error?: string; directWorktrees?: string[] };
      const settled = findFolderTrustReplySession(trustPendingBySession(), reply);
      if (!settled) break;
      updateSession(settled, () => ({
        folderTrustPendingRequestId: null,
        folderTrustError: reply.ok === true ? null : (reply.error || FOLDER_TRUST_FALLBACK_ERROR),
        // Stopping trust in a main folder leaves worktrees that were approved on their own: say which.
        folderTrustNotice: reply.ok === true ? folderTrustNoticeFromReply(reply.directWorktrees) : null,
      }));
      break;
    }

    case 'error': {
      // Structured error response from a handler catch block.
      // Log it and surface a modal alert so the user knows something failed.
      // #5039: `partialCost` carries the optional PR #5037 fold of parent
      // + Task subagent rounds completed before the error fired. When
      // present, append the pre-formatted sub-line to the Alert body so
      // the user sees what the failed turn cost — same wording as the
      // dashboard toast sub-line.
      const {
        code: errCode,
        message: errMsg,
        requestId: errRequestId,
        partialCost,
      } = sharedError(msg);
      const partialCostLine = partialCost ? formatPartialCostLine(partialCost) : null;
      // Build the Alert body once so the permission-mode branch below and
      // the generic fallback both surface the partial-cost line.
      const alertBody = partialCostLine ? `${errMsg}\n\n${partialCostLine}` : errMsg;
      // #8237: console.error/warn raise React Native's LogBox overlay in dev, a
      // sticky toast over the composer that cannot be repositioned. Every error
      // reaching this branch is already shown to the user by an Alert below (or a
      // question card), so in dev log at info level to report the event once.
      // Release builds have no LogBox, so keep console.error there (searchable).
      const handlerErrorLine = `[ws] Server handler error [${errCode}]: ${errMsg}`;
      if (__DEV__) console.log(handlerErrorLine);
      else console.error(handlerErrorLine);

      // #8470: the server dropped a question answer this client sent. The card was
      // marked answered on send; retract that, in place, so it reads "not
      // delivered". The card is the signal when it is found; the generic alert
      // below only when it is not, so the news is never lost.
      const notDelivered = handleQuestionNotDelivered(msg);
      if (notDelivered && endQuestionCard(notDelivered.toolUseId, 'notDelivered', get)) break;
      // #9582: another device's answer landed first and the card already shows it.
      if (notDelivered && isQuestionAnswerConfirmed(get().sessionStates, notDelivered.toolUseId)) break;

      // A trust change the daemon refused or could not apply arrives as an error
      // envelope (no `folder_trust_result`). The banner / dialog shows the reason, so
      // the generic alert is not raised on top of it.
      const trustErrSession = findFolderTrustErrorSession(trustPendingBySession(), {
        requestId: errRequestId || undefined,
        code: errCode,
        sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined,
      });
      if (trustErrSession && get().sessionStates[trustErrSession]) {
        updateSession(trustErrSession, () => ({ folderTrustPendingRequestId: null, folderTrustError: errMsg || FOLDER_TRUST_FALLBACK_ERROR }));
        break;
      }

      // Match against an in-flight set_permission_mode request — if the
      // requestId lines up, revert the optimistic UI state and show a
      // targeted message instead of the generic "Server Error" alert.
      if (errRequestId) {
        const pending = takePendingPermissionModeRequest(errRequestId);
        if (pending) {
          // Only revert when the current mode still matches what THIS
          // request optimistically applied. Guards against out-of-order
          // rejections clobbering a newer optimistic selection (e.g. user
          // taps A→B→C, A's rejection arrives after C's optimistic apply —
          // we must not revert C's state to A's previousMode).
          if (pending.sessionId) {
            const currentSession = get().sessionStates[pending.sessionId];
            if (
              currentSession &&
              currentSession.permissionMode === pending.requestedMode
            ) {
              updateSession(pending.sessionId, () => ({ permissionMode: pending.previousMode }));
            }
          }
          // Always clear any visible confirmation prompt so the UI doesn't
          // leave an orphaned "Are you sure?" sheet open after rejection.
          set({ pendingPermissionConfirm: null });

          if (errCode === 'CAPABILITY_NOT_SUPPORTED') {
            // The targeted "Permission Mode Unavailable" alert uses its
            // own fallback copy when errMsg is empty; the partial-cost
            // line stays appended either way.
            const permissionBody = errMsg || 'This provider does not support permission mode switching.';
            Alert.alert(
              'Permission Mode Unavailable',
              partialCostLine ? `${permissionBody}\n\n${partialCostLine}` : permissionBody,
            );
            break;
          }
          // Other error codes targeting the same in-flight request still
          // need to surface — fall through to the generic alert below so
          // the user knows the mode change failed.
        }
      }

      Alert.alert('Server Error', alertBody);
      break;
    }

    // #5163 (epic #5159) / #6246 — Control Room `activity_snapshot`: REPLACE the
    // target session's activity tree with the snapshot's entries via the
    // store-core reducer. Emitted on subscribe / resync so a late-joining or
    // reconnecting client reaches canonical state in one message. The wire shape
    // is validated with the protocol Zod schema (same defensive pattern as the
    // dashboard feeder) so a malformed payload is dropped rather than crashing
    // the reducer. `applyActivitySnapshot` always builds a fresh state, so the
    // `next === prev` guard below is a harmless defensive no-op here (it's the
    // live short-circuit for activity_delta, whose reducer returns the SAME ref
    // on a no-op); kept for symmetry with the delta case + the dashboard feeder.
    // This makes #6245's read-only MissionControlScreen go live.
    // #6543 (IDE P3 feature B) — `permission_input`: store the pulled full
    // (secret-redacted) tool input keyed by requestId so the mobile permission
    // prompt can build a per-hunk pre-write diff. Zod-validated (drop-on-
    // malformed). Both `found:true` (carries `input`/`tool`) and `found:false`
    // (carries `error`) are stored — the UI distinguishes "not fetched" (absent)
    // from "unavailable" (found:false). Mirrors the dashboard handler.
    case 'permission_input': {
      const parsed = ServerPermissionInputSchema.safeParse(msg);
      if (!parsed.success) return;
      set({ permissionInputs: { ...get().permissionInputs, [parsed.data.requestId]: parsed.data } });
      return;
    }

    // #9529 — read-only survey of Claude Code / Codex sessions running outside
    // Chroxy. REPLACE the stored snapshot; Zod-validated, drop-on-malformed. A
    // refusal (session-bound token) arrives as `error` + empty sessions and is
    // stored so the screen can explain it instead of showing an empty list.
    case 'external_sessions_snapshot': {
      const parsed = ServerExternalSessionsSnapshotSchema.safeParse(msg);
      if (!parsed.success) return;
      set({ externalSessionsSnapshot: parsed.data });
      return;
    }

    case 'session_pr_status': {
      const parsed = ServerSessionPrStatusSchema.safeParse(msg);
      if (!parsed.success || !parsed.data.sessionId) return;
      updateSession(parsed.data.sessionId, () => ({ prStatus: parsed.data }));
      return;
    }

    case 'activity_snapshot': {
      const parsed = ServerActivitySnapshotSchema.safeParse(msg);
      if (!parsed.success) return;
      const prev = get().activity;
      const messages = get().sessionStates[parsed.data.sessionId]?.messages ?? [];
      const next = applyActivitySnapshot(prev, parsed.data, undefined, messages);
      if (next === prev) return;
      set({ activity: next });
      return;
    }

    // #5163 (epic #5159) / #6246 — Control Room `activity_delta`: upsert the
    // carried entry into its session by id. `op` is advisory — the full entry
    // drives the result, so a dropped earlier delta is self-healed by the next
    // one. Validated + `next === prev` no-op-short-circuited like the snapshot
    // case above.
    case 'activity_delta': {
      const parsed = ServerActivityDeltaSchema.safeParse(msg);
      if (!parsed.success) return;
      const prev = get().activity;
      const messages = get().sessionStates[parsed.data.sessionId]?.messages ?? [];
      const next = applyActivityDelta(prev, parsed.data, undefined, messages);
      if (next === prev) return;
      set({ activity: next });
      // #6248 — a delta is a genuine live state change (a background shell /
      // subagent / tool started, progressed, or ended), so it counts as
      // activity: bump `lastClientActivityAt` and clear any `inactivityWarning`
      // for the delta's session, mirroring the dashboard feeder + the app's
      // `isActivityEvent` bump (activity_delta isn't in ACTIVITY_EVENT_TYPES, so
      // it's done here). Gated on `isSessionReplaying` exactly like that bump so
      // a session-switch history replay doesn't reset the "Working… last
      // activity Ns ago" timestamp (#4512 / #7497). activity_snapshot deliberately does NOT bump —
      // it's a full-state resync on subscribe/reconnect, not fresh work.
      const deltaSid = parsed.data.sessionId;
      if (get().sessionStates[deltaSid] && !isSessionReplaying(deltaSid)) {
        updateSession(deltaSid, (ss) => {
          const patch: Partial<SessionState> = { lastClientActivityAt: Date.now() };
          if (ss.inactivityWarning) patch.inactivityWarning = null;
          return patch;
        });
      }
      return;
    }

    default: {
      // Log unknown message types when server protocol is newer (likely new features)
      const serverPV = useConnectionLifecycleStore.getState().serverProtocolVersion;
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
