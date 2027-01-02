/**
 * WsHandlerContext — the role-scoped context handed to every WS message
 * handler (#5558).
 *
 * Before #5558 this was a flat ~31-field "god context": a summarize-handler
 * received the same surface as an input-handler, the real coupling graph was
 * invisible, and partial test mocks passed while silently omitting fields that
 * future code would read. The shape is now bucketed into five namespaces so a
 * handler's `ctx.transport` / `ctx.sessions` / `ctx.permissions` / `ctx.services`
 * / `ctx.runtime` reads declare what it actually couples to.
 *
 * This module is the SINGLE SOURCE OF TRUTH for the shape: the JSDoc typedef
 * below, the `CTX_NAMESPACES` list, and `assertCtxShape()` are all derived from
 * the same five buckets. Only two of those were ever COUPLED, though —
 * `nsCtx`'s `FIELD_TO_NS` and `assertCtxShape` both read `CTX_NAMESPACES`,
 * while the typedef was decorative and drifted silently (seven fields missing,
 * one present here but absent from the roster — #7403). They are now pinned
 * against each other by `tests/ws-handler-context-typedef-parity.test.js`.
 *
 * That pins TWO of the three sides. `assertCtxShape({deep: true})`, which
 * ws-server.js runs on its own `_handlerCtx` at construction, pins
 * roster ⊆ production. What is still unpinned is production ⊆ roster — a
 * getter added to ws-server.js's namespace literals but never added to
 * CTX_NAMESPACES is invisible to every check here. That is exactly how
 * `tokenManager` drifted for the whole life of #6006.
 *
 * ws-server.js builds the production ctx; tests build a
 * namespaced mock via `tests/test-helpers.js` and may run it through
 * `assertCtxShape()` so a partial mock fails loudly at construction instead of
 * at the first missing-field read deep inside a handler.
 *
 * No TypeScript in the server — the typedef exists purely for editor `@type`
 * hints in the handler modules (`/** @param {import('../ws-handler-context.js').WsHandlerContext} ctx *​/`).
 *
 * @typedef {Object} WsHandlerTransport
 * @property {(ws: any, msg: object) => void} send - Send one message to one client.
 * @property {(msg: object, filter?: (client: object) => boolean) => void} broadcast - Broadcast to all (optionally filtered) clients.
 * @property {(sessionId: string, msg: object, filter?: (client: object) => boolean) => void} broadcastToSession - Broadcast to clients subscribed to a session.
 * @property {() => void} broadcastSessionList - Re-send the session list to every authenticated client.
 * @property {(client: object, sessionId: string) => void} subscribeClient - Index-maintaining subscribe (#5563).
 * @property {(client: object, sessionId: string) => void} unsubscribeClient - Index-maintaining unsubscribe (#5563).
 * @property {(client: object, sessionId: string|null) => void} setActiveSession - Index-maintaining active-session set (#5563).
 * @property {(sessionId: string, clientId: string) => void} updatePrimary - First-input adoption: claim primary iff unclaimed, else no-op (#5563).
 * @property {(sessionId: string, clientId: string, opts?: {force?: boolean}) => {changed: boolean, rejected?: boolean, primaryClientId: string|undefined}} claimPrimary - Explicit claim / hand-off (force=true) for a session (#5563).
 * @property {(sessionId: string) => string|undefined} getPrimary - Current primary clientId for a session, or undefined (#5563).
 * @property {(sessionId: string, clientId: string) => boolean} isPrimary - True iff clientId is the session's primary (#5563).
 * @property {(sessionId: string) => void} clearPrimary - Vacate a session's primary slot, announcing the vacancy (#5563).
 * @property {(sessionId: string) => void} syncTerminalMirror - Re-evaluate the terminal-mirror coalescer gate for a session after its subscriber set changes (#5837).
 * @property {(ws: any, sessionId: string) => void} sendSessionInfo - Send a session_info envelope.
 * @property {(ws: any, sessionId: string) => void} replayHistory - Replay a session's history to a client.
 * @property {(ws: any, sessionId: string) => void} reseedActiveAgents - Re-assert a session's live subagents after a replay wiped the client's list (#7340).
 * @property {(ws: any, sessionId: string) => void} sendOutgoingQueueSnapshot - Tell a client what a live session's outgoing queue holds, after a replay's `history_replay_end` (#9734).
 * @property {(ws: any, sessionId: string) => void} resendPendingQuestions - Re-assert the AskUserQuestions a session is still blocked on, after a replay's `history_replay_end` let the client's sweep stamp them '(resolved)' (#7457).
 * @property {(ws: any, sessionId: string) => void} resendPendingPermissions - Re-assert the permission prompts a session is still blocked on, after a full-rebuild replay's `history_replay_end` swapped away the live card (#8328, #8340). Honours the session-bound-client guard (#8342).
 * @property {(client: object) => boolean} isConnectionAuthorized - True only while the connection is still authenticated AND the credential it authenticated with is still valid. Handlers call it after every await and before any side effect, because a suspended handler keeps its `client` after the connection has ended.
 * @property {Map} clients - WebSocket → client-state Map (the WsClientManager's Map).
 *
 * @typedef {Object} WsHandlerSessions
 * @property {object|null} sessionManager - The multi-session SessionManager (null in single-CLI mode).
 * @property {object|null} cliSession - The legacy single CLI session (null in multi-session mode).
 *
 * @typedef {Object} WsHandlerPermissions
 * @property {object} permissions - The permission handler (createPermissionHandler).
 * @property {object} permissionAudit - The PermissionAuditLog.
 * @property {Map} pendingPermissions - requestId → pending permission.
 * @property {Map} permissionSessionMap - requestId → sessionId routing.
 * @property {(requestId: string) => void} unregisterPermissionRoute - #5704 teardown hook.
 * @property {Map} questionSessionMap - toolUseId → sessionId routing.
 *
 * @typedef {Object} WsHandlerServices
 * @property {object|null} pushManager - Push-notification manager.
 * @property {object|null} pairingManager - Pairing/approval manager.
 * @property {object|null} checkpointManager - Checkpoint manager.
 * @property {object|null} tokenManager - Token lifecycle manager (revoke/rotate); null in --no-auth mode (#6006).
 * @property {object|null} devPreview - Dev-preview manager.
 * @property {object|null} webTaskManager - Background web-task manager.
 * @property {object|null} environmentManager - Container/environment manager.
 * @property {object|null} devicePreferences - Per-device active-session memory.
 * @property {object} fileOps - File-operations facade.
 * @property {object} config - Runtime config.
 * @property {object|null} skillsUsageRecorder - Per-skill usage aggregates (lives on SessionManager).
 * @property {(requestId: string, result: object) => void} resolvePairRequester - Resolve a pending pair request.
 * @property {(requestId: string, reason: string) => void} broadcastPairResolved - Fan-out a pair-resolved notice.
 * @property {object} shellApprovalStore - #6277 host-local user-shell approval store (always constructed on the production ctx; test mocks may pass null).
 * @property {object|null} repoEventStore - #5966 bounded RepoEventStore; null until the first GitHub-webhook delivery lazily creates it.
 * @property {{url: string|null, lanOnly: boolean, note: string|null}} webhookPayloadUrl - #6540 GitHub payload URL derived from the live origin (`deriveWebhookPayloadUrl`).
 * @property {object|null} repoWebhookDeliveries - #6540 in-memory recent-delivery ring; null until the first delivery.
 * @property {(value: string|null) => void} setWebhookSecretCache - #6540 refresh the in-process webhook-secret cache.
 * @property {object|null} orchestrationManager - #6691 OrchestrationManager; null while the feature is off.
 * @property {object|null} schedulerEngine - #6871 scheduled-task engine; null when scheduling is off.
 * @property {object|null} sessionCiWatcher - #7427 SessionCiWatcher, so an on-demand PR survey can arm the watch; null when `sessionCi.watch` is off.
 * @property {object|null} daemonUpdate - #8331 DaemonUpdateStatus (pending-update banner + restart-now / postpone request files); null when not wired.
 * @property {object} principalAuditor - Principal sign-in, refusal and read audit writer.
 * @property {object|null} principalStore - #9116: the agent-principal store (principal-store.js) behind the strict-primary `principal_admin_*` handlers. Null where none was built.
 * @property {boolean} authRequired - Whether sign-in is required; agent limits require authentication.
 * @property {object|null} principalJournal - #9118: the daemon-side normalized event journal (principal-journal.js) behind `principal_events_read`. Null where none was built.
 * @property {object|null} principalSubscriptions - #9118: the per-client journal subscriptions (principal-subscriptions.js) behind `principal_subscribe`. Null where none was built.
 * @property {(selector: string | { principalId?: string, label?: string, all?: true }, reason?: string) => void} endPrincipalConnections - #9116: end every connection of the principal(s) a selector names (a principalId, or S11's label / all) (credential_invalidated + close 4401); called after a revoke is acknowledged.
 * @property {(selector: { principalId?: string, label?: string, all?: true }) => object[]} drainPrincipalQueues - S11: drop principal-tagged queued work for a selector and return the dropped entries (empty until S9 builds the queue); the revoke and disable paths write one `dropped:<reason>` audit line per entry.
 *
 * @typedef {Object} WsHandlerRuntime
 * @property {boolean} draining - True while the server is draining for shutdown.
 * @property {string[]} projectsDirs - Per-provider projects dirs (computed fresh each access).
 * @property {Array<{provider: string, projectsDir: string}>} transcriptSources - The same dirs tagged with the owning provider (#7828).
 * @property {string[]} userAgentsDirs - Per-provider agents dirs (computed fresh each access).
 * @property {Map} evaluatorIterations - sessionId → stable auto-evaluator iteration counter (#3186/#3637).
 * @property {Map} pendingEvaluatorAwaits - sessionId → in-flight evaluator-await lock, shared by every message (#3636/#3666).
 * @property {Map} inputDedupRecords - sessionId → bounded clientMessageId acceptance records (#7822).
 *
 * @typedef {Object} WsHandlerContext
 * @property {WsHandlerTransport} transport
 * @property {WsHandlerSessions} sessions
 * @property {WsHandlerPermissions} permissions
 * @property {WsHandlerServices} services
 * @property {WsHandlerRuntime} runtime
 * @property {string} [correlationId] - Per-message id, spread on at dispatch time in ws-server.js.
 */

/**
 * The five role namespaces and the keys each must carry. Single source of
 * truth for `assertCtxShape`; ws-server.js's `_handlerCtx` and the test mock
 * builder are both asserted against this so they cannot silently drift.
 *
 * Optional, cross-cutting test-injection seams (e.g. `ctx.evaluateDraft`,
 * `ctx.summarizeSession`, `ctx.scanConversations`, `ctx.resolveRepoSet`,
 * `ctx.surveyRunners`, `ctx.realpath`) are
 * deliberately NOT listed here — they are optional DI hooks read with
 * `ctx?.X ?? defaultX` and never present on the production ctx.
 *
 * @type {Record<string, string[]>}
 */
export const CTX_NAMESPACES = {
  transport: [
    'send',
    'broadcast',
    'broadcastToSession',
    'broadcastSessionList',
    'subscribeClient',
    'unsubscribeClient',
    'setActiveSession',
    'updatePrimary',
    'claimPrimary',
    'getPrimary',
    'isPrimary',
    'clearPrimary',
    'syncTerminalMirror',
    'sendSessionInfo',
    'replayHistory',
    'reseedActiveAgents',
    'resendPendingQuestions',
    'sendOutgoingQueueSnapshot',
    'resendPendingPermissions',
    'isConnectionAuthorized',
    'clients',
  ],
  sessions: [
    'sessionManager',
    'cliSession',
  ],
  permissions: [
    'permissions',
    'permissionAudit',
    'pendingPermissions',
    'permissionSessionMap',
    'unregisterPermissionRoute',
    'questionSessionMap',
  ],
  services: [
    'pushManager',
    'pairingManager',
    'checkpointManager',
    // #6006: the token lifecycle manager, exposed so the primary-gated
    // `revoke_token` handler can fire the operator panic button. Null under
    // --no-auth. It was on the production ctx and in the typedef but NOT in
    // this roster (#7403) — so `assertCtxShape({deep:true})` never required it
    // and `nsCtx()` never routed it. The typedef was the correct side.
    'tokenManager',
    'devPreview',
    'webTaskManager',
    'environmentManager',
    'devicePreferences',
    'fileOps',
    'config',
    'skillsUsageRecorder',
    'resolvePairRequester',
    'broadcastPairResolved',
    // #6277: host-local user-shell approval store; the create gate holds a
    // spawn here when userShell.requireApproval is on. Null in test ctx mocks.
    'shellApprovalStore',
    // #5966: bounded RepoEventStore drained by the Control Room repo-events
    // survey. Null until the first GitHub-webhook delivery lazily creates it.
    'repoEventStore',
    // #6540: repo-events webhook-secret config surface. `webhookPayloadUrl`
    // derives the GitHub payload URL from the live origin; `repoWebhookDeliveries`
    // is the in-memory recent-delivery ring (null until the first delivery);
    // `setWebhookSecretCache` refreshes the in-process secret cache on a
    // set/rotate/clear.
    'webhookPayloadUrl',
    'repoWebhookDeliveries',
    'setWebhookSecretCache',
    // #6691: the OrchestrationManager (delegation harness). Present only when
    // the orchestration feature is enabled and the engine is wired (E-4); the
    // handlers (S-2) treat an absent manager as "engine not running".
    'orchestrationManager',
    // #6871: the SchedulerEngine. NULL whenever the scheduled-execution gate is
    // closed (buildSchedulerEngine returns null), which is the DEFAULT — so the
    // scheduled-tasks handlers must treat absence as "nothing is armed" and
    // report it, never as "fine". The registry itself lives on the
    // SessionManager and exists either way, so tasks are still readable and
    // editable with no engine present.
    'schedulerEngine',
    // #7427: the SessionCiWatcher (#7426). The `session_pr_status_request`
    // handler hands its survey snapshot to `observe()`, so a dashboard pull ARMS
    // the watch instead of waiting on the sweep's five-minute discovery pass.
    // NULL whenever `sessionCi.watch` is off — the handler treats absence as
    // "nothing to arm" and its reply is unaffected either way.
    'sessionCiWatcher',
    // #8331: the DaemonUpdateStatus module (daemon-update-status.js) behind the
    // dashboard's "update ready" banner. NULL in tests and wherever server-cli did
    // not build one; the `daemon_update_action` handler reports that as
    // UNAVAILABLE rather than pretending an update can be applied.
    'daemonUpdate',
    // #9116: the agent-principal store (principal-store.js) behind the strict-primary
    // `principal_admin_*` handlers, and the call that ends a revoked principal's
    // connections (4401). Null / absent where server-cli built no store.
    'principalStore',
    'authRequired',
    'principalAuditor',
    'endPrincipalConnections',
    // S11: drops principal-tagged queued work for a selector and returns the dropped
    // entries (empty until S9 builds the queue); the revoke / disable paths audit each one.
    'drainPrincipalQueues',
    // #9118: the agent principal's read path (S3): the event journal and the per-client
    // subscriptions to it. Null where server-cli built none; the `principal_*` read
    // handlers then refuse rather than pretend there is history.
    'principalJournal',
    'principalSubscriptions',
  ],
  runtime: [
    'draining',
    'projectsDirs',
    'transcriptSources',
    'userAgentsDirs',
    'evaluatorIterations',
    'pendingEvaluatorAwaits',
    'inputDedupRecords',
  ],
}

/**
 * The per-message handler ctx: the long-lived ctx spread with this message's
 * correlation id. The spread is shallow, so anything that must outlive one
 * message (a lock, a counter) has to live on a NESTED object (`ctx.runtime.*`),
 * never as a direct property of the ctx. ws-server.js dispatch and the tests
 * that exercise cross-message behaviour both build their ctx through this.
 *
 * @param {object} baseCtx
 * @param {string} correlationId
 * @returns {object}
 */
export function buildMessageCtx(baseCtx, correlationId) {
  return { ...baseCtx, correlationId }
}

/** All namespace names, in declaration order. */
export const CTX_NAMESPACE_NAMES = Object.keys(CTX_NAMESPACES)

/**
 * Assert that `ctx` carries every role namespace and that each namespace
 * object exists. By default this is SHALLOW — it checks the five namespace
 * objects are present (the common partial-mock failure: a test forgets an
 * entire bucket). Pass `{ deep: true }` to additionally assert every key
 * inside each namespace is present (used by the test-helper builder + its
 * unit test so a drifted mock fails at construction, not at first read).
 *
 * Throws a `TypeError` naming the first missing namespace/key so the failure
 * is self-explaining.
 *
 * @param {object} ctx - Candidate handler context.
 * @param {{deep?: boolean}} [options]
 * @returns {object} the same ctx (for chaining).
 */
export function assertCtxShape(ctx, { deep = false } = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError(`assertCtxShape: expected a ctx object, got ${ctx === null ? 'null' : typeof ctx}`)
  }
  for (const ns of CTX_NAMESPACE_NAMES) {
    const bucket = ctx[ns]
    if (!bucket || typeof bucket !== 'object') {
      throw new TypeError(
        `assertCtxShape: handler ctx is missing the '${ns}' namespace `
        + `(expected ctx.${ns} to be an object). Build it via test-helpers' nsCtx().`
      )
    }
    if (deep) {
      for (const key of CTX_NAMESPACES[ns]) {
        if (!(key in bucket)) {
          throw new TypeError(
            `assertCtxShape: ctx.${ns} is missing required key '${key}'. `
            + `If this is intentional, the key must still be present (set to null/undefined explicitly).`
          )
        }
      }
    }
  }
  return ctx
}
